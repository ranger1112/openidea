import { describe, expect, it } from "vitest";
import type { FileEntry } from "@/platform/ipc";
import { LaravelIndex, type LaravelFileSystem } from "../indexer";
import { diagnosticsAt, resolveAt, stringAt } from "../resolve";

const ROUTES = `<?php
use App\\Http\\Controllers\\Admin\\ToolsController;

Route::get('/tools', [ToolsController::class, 'index'])->name('tools.index');
Route::get('/welcome', 'WelcomeController@show')->name('welcome');
Route::view('/about', 'pages.about');
`;

const TOOLS = `<?php
class ToolsController
{
    public function index() {}
}
`;

const WELCOME = `<?php
class WelcomeController
{
    public function show() {}
}
`;

function entry(name: string, path: string, kind: "file" | "dir"): FileEntry {
  return { name, path, kind, size: 0, mtimeMs: null, ignored: false, excluded: false, hidden: false };
}

function fakeFs(files: Record<string, string>): LaravelFileSystem {
  const dirs = new Map<string, FileEntry[]>();
  const ensure = (dir: string) => {
    if (!dirs.has(dir)) dirs.set(dir, []);
    return dirs.get(dir)!;
  };
  for (const [path, content] of Object.entries(files)) {
    void content;
    const parts = path.split("/");
    const name = parts.pop()!;
    const dir = parts.join("/") || "/";
    ensure(dir).push(entry(name, path, "file"));
    let parent = dir;
    while (parent !== "/" && parent !== "") {
      const parentName = parent.split("/").pop()!;
      const grand = parent.slice(0, parent.length - parentName.length - 1) || "/";
      ensure(grand).push(entry(parentName, parent, "dir"));
      parent = grand;
    }
  }
  return {
    readDir: async (path) => {
      const list = dirs.get(path);
      if (!list) throw new Error(`no dir ${path}`);
      return list;
    },
    readText: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`no file ${path}`);
      return text;
    },
  };
}

const FILES = {
  "/p/routes/web.php": ROUTES,
  "/p/app/Http/Controllers/Admin/ToolsController.php": TOOLS,
  "/p/app/Http/Controllers/WelcomeController.php": WELCOME,
  "/p/resources/views/pages/about.blade.php": "<h1>About</h1>",
};

async function index(): Promise<LaravelIndex> {
  const idx = new LaravelIndex("/p", fakeFs(FILES));
  await idx.ensureBuilt();
  return idx;
}

describe("Laravel index", () => {
  it("resolves a named route to its controller method", async () => {
    const targets = await (await index()).targetsForRouteName("tools.index");
    expect(targets).toHaveLength(1);
    expect(targets[0]?.path).toBe("/p/app/Http/Controllers/Admin/ToolsController.php");
    expect(targets[0]?.range.start.line).toBe(3);
  });

  it("resolves string controller actions", async () => {
    const targets = await (await index()).targetsForRouteName("welcome");
    expect(targets[0]).toMatchObject({
      path: "/p/app/Http/Controllers/WelcomeController.php",
      range: { start: { line: 3, col: 20 } },
    });
  });

  it("resolves views through dot notation", async () => {
    const target = await (await index()).viewTarget("pages.about");
    expect(target?.path).toBe("/p/resources/views/pages/about.blade.php");
  });
});

describe("Laravel string navigation", () => {
  it("turns route(), view() and action() strings into declarations", async () => {
    const idx = await index();
    const routeText = `<?php route('tools.index');`;
    const routeOffset = routeText.indexOf("tools.index");
    expect((await resolveAt(idx, routeText, routeOffset))[0]?.path).toBe(
      "/p/app/Http/Controllers/Admin/ToolsController.php",
    );

    const viewText = `<?php view('pages.about');`;
    expect((await resolveAt(idx, viewText, viewText.indexOf("pages.about")))[0]?.path).toBe(
      "/p/resources/views/pages/about.blade.php",
    );

    const actionText = `<?php action('App\\\\Http\\\\Controllers\\\\Admin\\\\ToolsController@index');`;
    const targets = await resolveAt(idx, actionText, actionText.indexOf("App"));
    expect(targets[0]?.path).toBe("/p/app/Http/Controllers/Admin/ToolsController.php");
  });

  it("navigates from a route file's array action", async () => {
    const idx = await index();
    const offset = ROUTES.indexOf("'index'");
    const targets = await resolveAt(idx, ROUTES, offset);
    expect(targets[0]).toMatchObject({
      path: "/p/app/Http/Controllers/Admin/ToolsController.php",
      range: { start: { line: 3 } },
    });
  });

  it("reports unknown route/view names", async () => {
    const idx = await index();
    const text = `<?php route('missing.route'); view('pages.missing');`;
    const diagnostics = await diagnosticsAt(idx, text);
    expect(diagnostics.map((d) => d.message)).toEqual([
      "Route [missing.route] not found.",
      "View [pages.missing] not found.",
    ]);
  });

  it("finds the string span at an offset", () => {
    const text = `<?php route('tools.index');`;
    const span = stringAt(text, text.indexOf("tools.index"));
    expect(span).toEqual({ from: text.indexOf("'tools"), to: text.indexOf("');") + 1, value: "tools.index" });
  });
});
