/**
 * Static Laravel route parser.
 *
 * Reads `routes/*.php` without running PHP, so it works for any Laravel / PHP
 * version (the official Laravel LSP executes the project and needs PHP 8.2+).
 * It understands the common route styles: verb routes with string or
 * `[Controller::class, 'method']` actions, `Route::group([...])`, fluent
 * `Route::prefix(...)->group(...)`, `Route::resource`, `Route::view`, and
 * `Auth::routes()`. Closures are routes without a controller target.
 */

export interface ControllerRef {
  /** Fully qualified class name, e.g. `App\Http\Controllers\Admin\ToolsController`. */
  controller: string;
  method: string;
}

export interface RouteAction {
  controller?: ControllerRef;
  /** View name from `Route::view('/x', 'a.b')`. */
  view?: string;
}

export interface ParsedRoute {
  /** Route name (`->name('x')`) or null. */
  name: string | null;
  uri: string;
  action: RouteAction;
  /** 0-based line in the parsed file. */
  line: number;
  /** 0-based column of the `Route::` call. */
  column: number;
}

export interface ParsedFile {
  routes: ParsedRoute[];
  /** `use` aliases of the route file: short name → fully qualified name. */
  uses: Map<string, string>;
  /** `Auth::routes()` appears in the file. */
  hasAuthRoutes: boolean;
}

export const DEFAULT_CONTROLLER_NAMESPACE = "App\\Http\\Controllers";

interface GroupContext {
  prefix: string;
  namespace: string;
  name: string;
}

const EMPTY_CONTEXT: GroupContext = { prefix: "", namespace: "", name: "" };

interface GroupStart extends GroupContext {
  /** Brace depth after the group's opening line. */
  depth: number;
}

const RESOURCE_METHODS = ["index", "create", "store", "show", "edit", "update", "destroy"] as const;
const API_RESOURCE_METHODS = ["index", "store", "show", "update", "destroy"] as const;

/** Removes `//`, `#` and block comments while keeping strings and line breaks. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        if (n !== undefined) out += n;
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Index of the matching `close`, or -1. Strings are skipped; comments are already removed. */
export function scanBalanced(src: string, openIndex: number, open = "(", close = ")"): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split a call's argument list at top-level commas. */
export function splitArgs(body: string): string[] {
  const out: string[] = [];
  let start = 0;
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(") round++;
    else if (c === ")") round--;
    else if (c === "[") square++;
    else if (c === "]") square--;
    else if (c === "{") curly++;
    else if (c === "}") curly--;
    else if (c === "," && round === 0 && square === 0 && curly === 0) {
      out.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = body.slice(start).trim();
  if (last) out.push(last);
  return out;
}

/** A plain single- or double-quoted string, or null (interpolation / concatenation / not a string). */
export function stringLiteral(arg: string | undefined): string | null {
  if (!arg) return null;
  const s = arg.trim();
  const quote = s[0];
  if (quote !== "'" && quote !== '"') return null;
  let out = "";
  for (let i = 1; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") {
      const n = s[i + 1];
      if (n === quote || n === "\\") {
        out += n;
        i++;
        continue;
      }
      out += c;
      continue;
    }
    if (c === quote) return s.slice(i + 1).trim() === "" ? out : null;
    if (quote === '"' && c === "$") return null;
    out += c;
  }
  return null;
}

/** Top-level items of `[...]`, or null when `arg` is not an array literal. */
export function arrayItems(arg: string | undefined): string[] | null {
  if (!arg) return null;
  const s = arg.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  return splitArgs(s.slice(1, -1));
}

/** `'key' => value` entries of a group options array. */
function assocStrings(arg: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const items = arrayItems(arg);
  if (!items) return out;
  for (const item of items) {
    const m = /^\s*(['"])(.*?)\1\s*=>\s*(.*)$/s.exec(item);
    if (!m) continue;
    const value = stringLiteral(m[3]);
    if (value !== null) out.set(m[2]!, value);
  }
  return out;
}

/** `Foo::class`, `\Foo\Bar::class` or a quoted class name. */
function classExpression(arg: string | undefined): string | null {
  if (!arg) return null;
  const s = arg.trim();
  const m = /^\\?([A-Za-z_][\w\\]*)::class$/.exec(s);
  if (m) return m[1]!;
  return stringLiteral(s);
}

/** Whether `text` starts with a closure (`function`, `static function`, `fn`). */
function isClosure(arg: string | undefined): boolean {
  return !!arg && /^\\?((static\s+)?function|fn)\b/.test(arg.trim());
}

/** Resolve a controller name written in a route file to a fully qualified class. */
export function resolveControllerName(raw: string, uses: Map<string, string>, groupNamespace: string): string {
  let name = raw.trim().replace(/^\\/, "");
  if (!name) return "";
  const first = name.split("\\")[0]!;
  if (!name.includes("\\")) {
    const alias = uses.get(name);
    if (alias) return alias;
  } else {
    const alias = uses.get(first);
    if (alias) name = `${alias}${name.slice(first.length)}`;
  }
  if (name.startsWith("App\\") || name.startsWith("Illuminate\\")) return name;
  const group = groupNamespace ? `${groupNamespace}\\` : "";
  return `${DEFAULT_CONTROLLER_NAMESPACE}\\${group}${name}`;
}

function parseAction(arg: string | undefined, uses: Map<string, string>, groupNamespace: string): RouteAction {
  if (!arg || isClosure(arg)) return {};
  const items = arrayItems(arg);
  if (items) {
    const cls = classExpression(items[0]);
    const method = stringLiteral(items[1]);
    if (cls && method) return { controller: { controller: resolveControllerName(cls, uses, groupNamespace), method } };
    return {};
  }
  const action = stringLiteral(arg);
  if (action !== null) {
    const at = action.lastIndexOf("@");
    const cls = at >= 0 ? action.slice(0, at) : action;
    const method = at >= 0 ? action.slice(at + 1) : "__invoke";
    return { controller: { controller: resolveControllerName(cls, uses, groupNamespace), method } };
  }
  const cls = classExpression(arg);
  if (cls) return { controller: { controller: resolveControllerName(cls, uses, groupNamespace), method: "__invoke" } };
  return {};
}

/** `use Foo\Bar;` and `use Foo\Bar as Baz;` aliases. */
export function parseUses(src: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of src.matchAll(/^\s*use\s+(?!function\b|const\b)([A-Za-z_][\w\\]*)(?:\s+as\s+([A-Za-z_]\w*))?\s*;/gm)) {
    const full = m[1]!;
    const alias = m[2] ?? full.split("\\").pop()!;
    out.set(alias, full);
  }
  return out;
}

function braceDelta(line: string): number {
  let delta = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "{") delta++;
    else if (c === "}") delta--;
  }
  return delta;
}

function joinPrefix(a: string, b: string): string {
  const parts = [a, b].map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
  return parts.join("/");
}

function joinName(a: string, b: string): string {
  return a + b;
}

interface GroupStartInfo extends GroupContext {
  /** Text after `group(` is a closure and the line opens a brace. */
  opens: boolean;
}

/** The options array literal right after a `(...` call's opening paren, if any. */
function groupOptions(line: string, open: number): Map<string, string> {
  let i = open + 1;
  while (i < line.length && /\s/.test(line[i]!)) i++;
  if (line[i] !== "[") return new Map();
  const close = scanBalanced(line, i, "[", "]");
  return close < 0 ? new Map() : assocStrings(line.slice(i, close + 1));
}

function parseGroupStart(line: string): GroupStartInfo | null {
  const groupAt = line.indexOf("Route::group(");
  if (groupAt >= 0) {
    const open = groupAt + "Route::group".length;
    const options = groupOptions(line, open);
    return {
      prefix: options.get("prefix") ?? "",
      namespace: options.get("namespace") ?? "",
      name: options.get("as") ?? "",
      opens: line.includes("{", open),
    };
  }
  const chainAt = line.indexOf("->group(");
  if (chainAt < 0) return null;
  const before = line.slice(0, chainAt);
  const open = chainAt + "->group".length;
  const options = groupOptions(line, open);
  const value = (re: RegExp) => {
    const m = re.exec(before);
    return m ? (m[2] ?? "") : "";
  };
  return {
    prefix: options.get("prefix") ?? value(/(?:Route::|->)prefix\(\s*(['"])(.*?)\1\s*\)/),
    namespace: options.get("namespace") ?? value(/(?:Route::|->)namespace\(\s*(['"])(.*?)\1\s*\)/),
    name: options.get("as") ?? value(/(?:Route::|->)name\(\s*(['"])(.*?)\1\s*\)/),
    opens: line.includes("{", open),
  };
}

/** The chained `->name('x')` of a route call, in the call text or the next few lines. */
function chainedName(lines: string[], callText: string, endLine: number, close: number): string | null {
  let text = callText.slice(close + 1);
  for (let i = endLine + 1; i < lines.length && i <= endLine + 3 && !text.includes(";"); i++) {
    text += `\n${lines[i] ?? ""}`;
  }
  const m = /->name\(\s*(['"])(.*?)\1\s*\)/.exec(text);
  return m ? m[2]! : null;
}

/** Call text starting at `open` in `lines[startLine]`, joined across lines until balanced. */
function joinedCall(lines: string[], startLine: number, open: number): { text: string; endLine: number } | null {
  let text = lines[startLine] ?? "";
  let end = scanBalanced(text, open);
  let endLine = startLine;
  while (end < 0 && endLine + 1 < lines.length && endLine - startLine < 8) {
    endLine++;
    text += `\n${lines[endLine] ?? ""}`;
    end = scanBalanced(text, open);
  }
  return end < 0 ? null : { text, endLine };
}

function resourceRoutes(
  verb: string,
  args: string[],
  ctx: GroupContext,
  uses: Map<string, string>,
  line: number,
  column: number,
): ParsedRoute[] {
  const resource = stringLiteral(args[0]);
  const controller = parseAction(args[1], uses, ctx.namespace).controller;
  if (!resource || !controller) return [];
  const methods = verb === "apiResource" ? API_RESOURCE_METHODS : RESOURCE_METHODS;
  return methods.map((method) => ({
    name: `${ctx.name}${resource}.${method}`,
    uri: joinPrefix(ctx.prefix, resource),
    action: { controller: { controller: controller.controller, method } },
    line,
    column,
  }));
}

/** All routes declared in one route file. */
export function parseRouteFile(text: string, file = ""): ParsedFile {
  void file;
  const clean = stripComments(text);
  const uses = parseUses(clean);
  const lines = clean.split("\n");
  const routes: ParsedRoute[] = [];
  const stack: GroupStart[] = [];
  let depth = 0;
  let hasAuthRoutes = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    while (stack.length && depth < stack[stack.length - 1]!.depth) stack.pop();
    const ctx = stack.length ? stack[stack.length - 1]! : EMPTY_CONTEXT;

    if (/\bAuth::routes\s*\(/.test(line)) hasAuthRoutes = true;

    const group = parseGroupStart(line);
    if (group) {
      stack.push({
        depth: depth + (group.opens ? 1 : 0),
        prefix: joinPrefix(ctx.prefix, group.prefix),
        namespace: group.namespace ? [ctx.namespace, group.namespace].filter(Boolean).join("\\") : ctx.namespace,
        name: joinName(ctx.name, group.name),
      });
      depth += braceDelta(line);
      continue;
    }

    const re = /\bRoute::(get|post|put|patch|delete|options|any|match|resource|apiResource|view|redirect)\s*\(/g;
    for (const m of line.matchAll(re)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const call = joinedCall(lines, i, open);
      if (!call) continue;
      const close = scanBalanced(call.text, open);
      if (close < 0) continue;
      const args = splitArgs(call.text.slice(open + 1, close));
      const verb = m[1]!;
      const named = chainedName(lines, call.text, call.endLine, close);
      const name = named === null ? null : joinName(ctx.name, named);
      const column = m.index ?? 0;
      const lineNo = i;

      if (verb === "resource" || verb === "apiResource") {
        routes.push(...resourceRoutes(verb, args, ctx, uses, lineNo, column));
        continue;
      }
      if (verb === "redirect") continue;

      const uriIndex = verb === "match" ? 1 : 0;
      const actionIndex = verb === "match" ? 2 : 1;
      const uri = stringLiteral(args[uriIndex]) ?? "";
      const action =
        verb === "view"
          ? { view: stringLiteral(args[actionIndex]) ?? undefined }
          : parseAction(args[actionIndex], uses, ctx.namespace);
      if (!action.controller && !action.view && name === null) continue;
      routes.push({ name, uri: joinPrefix(ctx.prefix, uri), action, line: lineNo, column });
    }

    depth += braceDelta(line);
  }

  return { routes, uses, hasAuthRoutes };
}

/** Default named routes installed by `Auth::routes()` in Laravel 6/7/8. */
export const AUTH_ROUTES: ReadonlyArray<{ name: string; controller: string; method: string }> = [
  { name: "login", controller: "App\\Http\\Controllers\\Auth\\LoginController", method: "showLoginForm" },
  { name: "logout", controller: "App\\Http\\Controllers\\Auth\\LoginController", method: "logout" },
  { name: "register", controller: "App\\Http\\Controllers\\Auth\\RegisterController", method: "showRegistrationForm" },
  {
    name: "password.request",
    controller: "App\\Http\\Controllers\\Auth\\ForgotPasswordController",
    method: "showLinkRequestForm",
  },
  {
    name: "password.email",
    controller: "App\\Http\\Controllers\\Auth\\ForgotPasswordController",
    method: "sendResetLinkEmail",
  },
  {
    name: "password.reset",
    controller: "App\\Http\\Controllers\\Auth\\ResetPasswordController",
    method: "showResetForm",
  },
  { name: "password.update", controller: "App\\Http\\Controllers\\Auth\\ResetPasswordController", method: "reset" },
];
