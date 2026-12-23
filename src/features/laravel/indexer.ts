/**
 * A static, on-demand index of a Laravel project: route names/actions,
 * controllers and views. It reads files through the backend (works for remote
 * projects too) and never executes PHP, so it supports Laravel 5–7 projects
 * that the official Laravel LSP cannot boot on PHP 8.2.
 */
import { call, commands, type FileEntry, type Location } from "@/platform/ipc";
import {
  AUTH_ROUTES,
  DEFAULT_CONTROLLER_NAMESPACE,
  parseRouteFile,
  resolveControllerName,
  type ParsedFile,
  type ParsedRoute,
} from "./parser";

export interface LaravelFileSystem {
  readDir(path: string): Promise<FileEntry[]>;
  readText(path: string): Promise<string>;
}

const tauriFs: LaravelFileSystem = {
  readDir: (path) => call(commands.fsReadDir(path)),
  readText: (path) => call(commands.fsReadText(path)),
};

const join = (a: string, b: string) => `${a.replace(/\/+$/, "")}/${b.replace(/^\/+/, "")}`;
const MAX_FILES = 4000;

interface ControllerFile {
  classLine: number;
  classColumn: number;
  methods: Map<string, { line: number; column: number }>;
}

/** The parsed routes of the project and lookups over them. */
export class LaravelIndex {
  readonly root: string;
  private fs: LaravelFileSystem;
  private routesByName = new Map<string, { route: ParsedRoute; file: string }[]>();
  private parsedFiles = new Map<string, ParsedFile>();
  private controllers = new Map<string, ControllerFile | null>();
  private views: Map<string, string> | null = null;
  private building: Promise<void> | null = null;
  private built = false;

  constructor(root: string, fs: LaravelFileSystem = tauriFs) {
    this.root = root.replace(/\\/g, "/");
    this.fs = fs;
  }

  /** Builds the index once; concurrent callers share the work. */
  ensureBuilt(): Promise<void> {
    if (this.built) return Promise.resolve();
    this.building ??= this.build().finally(() => {
      this.building = null;
    });
    return this.building;
  }

  /** The index is stale after a watched file or project change. */
  invalidate(): void {
    this.built = false;
    this.building = null;
    this.routesByName.clear();
    this.parsedFiles.clear();
    this.controllers.clear();
    this.views = null;
  }

  private async build(): Promise<void> {
    const files = await this.collectFiles(join(this.root, "routes"), (name) => name.endsWith(".php"));
    let hasAuth = false;
    for (const file of files.slice(0, MAX_FILES)) {
      let text: string;
      try {
        text = await this.fs.readText(file);
      } catch {
        continue;
      }
      const parsed = parseRouteFile(text, file);
      this.parsedFiles.set(file, parsed);
      hasAuth ||= parsed.hasAuthRoutes;
      for (const route of parsed.routes) {
        if (route.name === null) continue;
        const list = this.routesByName.get(route.name) ?? [];
        list.push({ route, file });
        this.routesByName.set(route.name, list);
      }
    }
    if (hasAuth) {
      for (const auth of AUTH_ROUTES) {
        const route: ParsedRoute = {
          name: auth.name,
          uri: "",
          action: { controller: { controller: auth.controller, method: auth.method } },
          line: 0,
          column: 0,
        };
        const list = this.routesByName.get(auth.name) ?? [];
        list.push({ route, file: join(this.root, "routes/web.php") });
        this.routesByName.set(auth.name, list);
      }
    }
    this.built = true;
  }

  /** Whether a route file (or a named route) was found: a Laravel project. */
  hasData(): boolean {
    return this.parsedFiles.size > 0 || this.routesByName.size > 0;
  }

  hasRouteNames(): boolean {
    return this.routesByName.size > 0;
  }

  async hasViews(): Promise<boolean> {
    return (await this.ensureViews()).size > 0;
  }

  /** Locations of the controller action(s) defining a named route, else its route declaration. */
  async targetsForRouteName(name: string, preferDeclaration = false): Promise<Location[]> {
    await this.ensureBuilt();
    const entries = this.routesByName.get(name) ?? [];
    const out: Location[] = [];
    for (const entry of entries) {
      const controller = entry.route.action.controller;
      if (preferDeclaration) {
        out.push(this.declaration(entry.file, entry.route));
        continue;
      }
      if (!controller) {
        out.push(this.declaration(entry.file, entry.route));
        continue;
      }
      const target = await this.controllerTarget(controller.controller, controller.method);
      out.push(target ?? this.declaration(entry.file, entry.route));
    }
    return dedupe(out);
  }

  /** The declaration line of a named route (used when it has no controller, e.g. a closure). */
  async declarationForRouteName(name: string): Promise<Location[]> {
    return this.targetsForRouteName(name, true);
  }

  /** The declaration of a route defined at `line` of `file`. */
  declarationAt(file: string, line: number): Location | null {
    const parsed = this.parsedFiles.get(file);
    const route = parsed?.routes.find((r) => r.line === line);
    return route ? this.declaration(file, route) : null;
  }

  /** A controller method, or the class when `method` is empty. */
  async controllerTarget(controller: string, method: string | null): Promise<Location | null> {
    const file = this.controllerPath(controller);
    if (!file) return null;
    const parsed = await this.controller(file);
    if (!parsed) return null;
    if (!method) return this.location(file, parsed.classLine, parsed.classColumn, parsed.classColumn + 1);
    const found = parsed.methods.get(method);
    return found ? this.location(file, found.line, found.column, found.column + method.length) : null;
  }

  /** The file defining a view (`a.b` → `resources/views/a/b.blade.php`). */
  async viewTarget(name: string): Promise<Location | null> {
    const views = await this.ensureViews();
    const path = views.get(name) ?? views.get(name.replace(/\./g, "/"));
    return path ? { path, range: this.point(0, 0) } : null;
  }

  private declaration(file: string, route: ParsedRoute): Location {
    return this.location(file, route.line, route.column, route.column + `Route::`.length);
  }

  private location(path: string, line: number, column: number, endColumn: number): Location {
    return { path, range: { start: { line, col: column }, end: { line, col: endColumn } } };
  }

  private point(line: number, col: number) {
    return { start: { line, col }, end: { line, col } };
  }

  private controllerPath(fqcn: string): string | null {
    const name = fqcn.replace(/^\\/, "");
    if (name.startsWith(`${DEFAULT_CONTROLLER_NAMESPACE}\\`)) {
      const relative = name.slice(DEFAULT_CONTROLLER_NAMESPACE.length + 1).replace(/\\/g, "/");
      return join(this.root, `app/Http/Controllers/${relative}.php`);
    }
    if (name.startsWith("App\\")) {
      const relative = name.slice("App\\".length).replace(/\\/g, "/");
      return join(this.root, `app/${relative}.php`);
    }
    return null;
  }

  private async controller(file: string): Promise<ControllerFile | null> {
    const cached = this.controllers.get(file);
    if (cached !== undefined) return cached;
    let text: string;
    try {
      text = await this.fs.readText(file);
    } catch {
      this.controllers.set(file, null);
      return null;
    }
    const parsed = parseController(text);
    this.controllers.set(file, parsed);
    return parsed;
  }

  private async ensureViews(): Promise<Map<string, string>> {
    if (this.views) return this.views;
    const views = new Map<string, string>();
    const files = await this.collectFiles(join(this.root, "resources/views"), (name) => /\.(blade\.)?php$/i.test(name));
    for (const file of files.slice(0, MAX_FILES)) {
      const relative = file.slice(join(this.root, "resources/views").length + 1);
      const base = relative.replace(/\.blade\.php$/i, "").replace(/\.php$/i, "");
      views.set(base, file);
      views.set(base.replace(/\//g, "."), file);
    }
    this.views = views;
    return views;
  }

  private async collectFiles(dir: string, accept: (name: string) => boolean, depth = 6): Promise<string[]> {
    if (depth < 0) return [];
    let entries: FileEntry[];
    try {
      entries = await this.fs.readDir(dir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.kind === "dir") {
        if (entry.name === "vendor" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        out.push(...(await this.collectFiles(entry.path, accept, depth - 1)));
        if (out.length >= MAX_FILES) break;
      } else if (entry.kind === "file" && accept(entry.name)) {
        out.push(entry.path);
      }
    }
    return out;
  }
}

function parseController(text: string): ControllerFile {
  const methods = new Map<string, { line: number; column: number }>();
  let classLine = 0;
  let classColumn = 0;
  let classFound = false;
  const lines = text.split("\n");
  for (let line = 0; line < lines.length; line++) {
    const src = lines[line] ?? "";
    if (!classFound) {
      const cls = /\bclass\s+([A-Za-z_]\w*)/.exec(src);
      if (cls) {
        classFound = true;
        classLine = line;
        classColumn = cls.index + cls[0].indexOf(cls[1]!);
      }
    }
    const method = /\bfunction\s+&?([A-Za-z_]\w*)\s*\(/.exec(src);
    if (method) {
      methods.set(method[1]!, { line, column: method.index + method[0].indexOf(method[1]!) });
    }
  }
  return { classLine, classColumn, methods };
}

function dedupe(locations: readonly Location[]): Location[] {
  const seen = new Set<string>();
  return locations.filter((l) => {
    const key = `${l.path}:${l.range.start.line}:${l.range.start.col}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Indexes by project root; navigation reuses one index until the project changes. */
const indexes = new Map<string, LaravelIndex>();

export function laravelIndex(root: string, fs?: LaravelFileSystem): LaravelIndex {
  const key = root.replace(/\\/g, "/");
  let index = indexes.get(key);
  if (!index) {
    index = new LaravelIndex(key, fs);
    indexes.set(key, index);
  }
  return index;
}

/** Drops every cached project index (tests and project changes). */
export function clearLaravelIndexes(): void {
  indexes.clear();
}

/** Resolve a controller written in an `action('Ctrl@method')` call or a route file. */
export function controllerFromAction(
  value: string,
  uses: Map<string, string> = new Map(),
  namespace = "",
): { controller: string; method: string } | null {
  const at = value.lastIndexOf("@");
  const raw = at >= 0 ? value.slice(0, at) : value;
  const method = at >= 0 ? value.slice(at + 1) : "__invoke";
  if (!raw) return null;
  return { controller: resolveControllerName(raw, uses, namespace), method };
}

export type { ParsedFile, ParsedRoute };
