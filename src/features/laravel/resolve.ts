/**
 * Navigation from Laravel string references in PHP/Blade code:
 * `route('name')`, `action('Ctrl@method')`, `view('a.b')`, and the action
 * strings/arrays inside route declarations. The index is static (see
 * `indexer.ts`), so no PHP process is involved.
 */
import type { Diagnostic, Location, Pos } from "@/platform/ipc";
import { controllerFromAction, type LaravelIndex } from "./indexer";
import { parseRouteFile } from "./parser";

export interface StringSpan {
  from: number;
  to: number;
  value: string;
}

/** The quoted string literal containing `offset`, or null. */
export function stringAt(text: string, offset: number): StringSpan | null {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  let lineEnd = text.indexOf("\n", offset);
  if (lineEnd < 0) lineEnd = text.length;
  let quote: string | null = null;
  let open = -1;
  for (let i = lineStart; i < lineEnd; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) {
        if (offset >= open && offset <= i) return { from: open, to: i + 1, value: unescape(text.slice(open + 1, i)) };
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      open = i;
    }
  }
  return null;
}

function unescape(value: string): string {
  return value.replace(/\\(['"\\])/g, "$1");
}

interface CallBefore {
  name: string;
  open: number;
  staticRoute: boolean;
}

/** The call whose argument starts at `from`: the nearest unmatched `(` before it. */
export function callBefore(text: string, from: number): CallBefore | null {
  let depth = 0;
  const limit = Math.max(0, from - 500);
  for (let i = from - 1; i >= limit; i--) {
    const c = text[i]!;
    if (c === ")" || c === "]") depth++;
    else if (c === "(") {
      if (depth > 0) {
        depth--;
        continue;
      }
      const before = text.slice(Math.max(0, i - 80), i);
      const id = /([A-Za-z_]\w*)\s*$/.exec(before);
      if (!id) return null;
      const staticRoute = /Route::\s*$/.test(before.slice(0, id.index)) || /Route::\s*$/.test(before);
      return { name: id[1]!, open: i, staticRoute };
    } else if (c === ";" || c === "{" || c === "}") break;
  }
  return null;
}

function posAt(text: string, offset: number): Pos {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, col: offset - lineStart };
}

/** Locations for the Laravel reference at `offset`, or an empty list. */
export async function resolveAt(index: LaravelIndex, text: string, offset: number): Promise<Location[]> {
  const span = stringAt(text, offset);
  if (!span) return [];
  const value = span.value;
  const call = callBefore(text, span.from);
  const line = text.slice(0, span.from).split("\n").length - 1;

  if (call?.name === "route" && !call.staticRoute) {
    return index.targetsForRouteName(value);
  }
  if (call?.name === "action" && !call.staticRoute) {
    const ref = controllerFromAction(value);
    if (!ref) return [];
    const target = await index.controllerTarget(ref.controller, ref.method);
    return target ? [target] : [];
  }
  if (call?.name === "view" && !call.staticRoute) {
    const target = await index.viewTarget(value);
    return target ? [target] : [];
  }

  // An action string/array inside a route declaration in this file.
  const lineStart = text.lastIndexOf("\n", Math.max(0, span.from - 1)) + 1;
  const lineEndRaw = text.indexOf("\n", span.from);
  const lineText = text.slice(lineStart, lineEndRaw < 0 ? text.length : lineEndRaw);
  if (!/\bRoute::/.test(lineText)) return [];
  const parsed = parseRouteFile(text);
  const route = parsed.routes.find((r) => r.line === line && (r.action.controller || r.action.view));
  if (!route) return [];
  if (route.action.controller) {
    const target = await index.controllerTarget(route.action.controller.controller, route.action.controller.method);
    if (target) return [target];
  }
  if (route.action.view) {
    const target = await index.viewTarget(route.action.view);
    if (target) return [target];
  }
  return [];
}

/** The first target's path, for ⌘-click/document links. */
export async function referenceAt(index: LaravelIndex, text: string, offset: number) {
  const targets = await resolveAt(index, text, offset);
  const target = targets[0];
  const span = stringAt(text, offset);
  return target && span ? { from: span.from, to: span.to, path: target.path } : null;
}

/** Unknown route/view/action strings in `text`, as Problems/editor diagnostics. */
export async function diagnosticsAt(index: LaravelIndex, text: string): Promise<Diagnostic[]> {
  await index.ensureBuilt();
  if (!index.hasData()) return [];
  const out: Diagnostic[] = [];
  const source = blankComments(text);
  for (const call of helperCalls(source)) {
    let missing: string | null = null;
    if (call.name === "route") {
      if (!index.hasRouteNames()) continue;
      if (!(await index.targetsForRouteName(call.value)).length) missing = `Route [${call.value}] not found.`;
    } else if (call.name === "view") {
      // `vendor::view` names come from packages, whose view paths we cannot list.
      if (call.value.includes("::")) continue;
      if (!(await index.hasViews())) continue;
      if (!(await index.viewTarget(call.value))) missing = `View [${call.value}] not found.`;
    } else if (call.name === "action") {
      const ref = controllerFromAction(call.value);
      if (!ref) continue;
      if (!(await index.controllerTarget(ref.controller, ref.method)))
        missing = `Controller action [${call.value}] not found.`;
    }
    if (!missing) continue;
    const start = posAt(text, call.from);
    const end = posAt(text, call.to);
    out.push({ range: { start, end }, severity: "warning", message: missing, source: "Laravel", code: "laravel" });
    if (out.length >= 200) break;
  }
  return out;
}

/** Replaces comments with spaces, preserving every offset and line. */
function blankComments(src: string): string {
  const out = [...src];
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if ((c === "/" && src[i + 1] === "/") || c === "#") {
      while (i < src.length && src[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] !== "\n") out[i] = " ";
        i++;
      }
      if (i < src.length) {
        out[i] = " ";
        if (i + 1 < src.length) out[i + 1] = " ";
        i++;
      }
    }
  }
  return out.join("");
}

interface HelperCall {
  name: "route" | "view" | "action";
  value: string;
  from: number;
  to: number;
}

/** `route('x')`, `view('a.b')`, `action('Ctrl@m')` with a static first argument. */
function helperCalls(text: string): HelperCall[] {
  const out: HelperCall[] = [];
  const re = /\b(route|view|action)\s*\(/g;
  for (const m of text.matchAll(re)) {
    const index = m.index ?? 0;
    if (text.slice(Math.max(0, index - 2), index) === "->") continue;
    if (text.slice(Math.max(0, index - 2), index) === "::") continue;
    const open = index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    let quote: string | null = null;
    for (let i = open; i < text.length; i++) {
      const c = text[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    const span = firstArgString(text, open, close);
    if (!span) continue;
    out.push({ name: m[1] as HelperCall["name"], value: span.value, from: span.from, to: span.to });
  }
  return out;
}

/** The first argument of `( ... )` when it is exactly one string literal. */
function firstArgString(text: string, open: number, close: number): StringSpan | null {
  let start = open + 1;
  while (start < close && /\s/.test(text[start]!)) start++;
  if (text[start] !== "'" && text[start] !== '"') return null;
  const span = stringAt(text, start + 1);
  if (!span || span.from !== start) return null;
  let end = span.to;
  while (end < close && /\s/.test(text[end]!)) end++;
  if (end !== close && text[end] !== ",") return null;
  return span;
}
