/**
 * Static Laravel support for projects the official Laravel LSP cannot boot
 * (Laravel 5–7 on PHP < 8.2): route names, controller actions and views are
 * resolved from source files, without starting PHP.
 *
 * Navigation is contributed through the editor's external definition/reference
 * providers, so Ctrl+B, ⌘-click and the declaration chooser work like LSP
 * targets. Unknown route/view/action strings become Problems diagnostics.
 */
import { EditorView, ViewPlugin } from "@codemirror/view";
import type { Extension, Text } from "@codemirror/state";
import {
  registerEditorContribution,
  registerExternalDefinitionProvider,
  registerExternalReferenceProvider,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { clearLaravelIndexes, laravelIndex, type LaravelIndex } from "./indexer";
import { diagnosticsAt, referenceAt, resolveAt } from "./resolve";

const supported = (ctx: EditorDocContext) => !ctx.virtual && (ctx.language === "php" || ctx.language === "blade");

function projectRoot(): string | null {
  const project = useProject.getState().project;
  return project?.trusted ? project.root : null;
}

async function indexFor(): Promise<LaravelIndex | null> {
  const root = projectRoot();
  if (!root) return null;
  const index = laravelIndex(root);
  await index.ensureBuilt();
  return index;
}

async function definition(ctx: EditorDocContext, text: Text, offset: number) {
  if (!supported(ctx)) return null;
  const index = await indexFor();
  if (!index) return null;
  const targets = await resolveAt(index, text.toString(), offset);
  return targets.length ? targets : null;
}

async function reference(ctx: EditorDocContext, text: Text, offset: number) {
  if (!supported(ctx)) return null;
  const index = await indexFor();
  if (!index) return null;
  return referenceAt(index, text.toString(), offset);
}

/** Debounced Laravel diagnostics for one editor; published like backend diagnostics. */
function diagnostics(ctx: EditorDocContext): Extension {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const run = async (view: EditorView) => {
    const index = await indexFor();
    if (!index || disposed) return;
    const items = await diagnosticsAt(index, view.state.doc.toString());
    if (!disposed) setFileDiagnostics(ctx.path, "Laravel", items);
  };
  const schedule = (view: EditorView) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run(view);
    }, 600);
  };
  return [
    ViewPlugin.define((view) => {
      schedule(view);
      return {
        destroy() {
          disposed = true;
          if (timer) clearTimeout(timer);
        },
      };
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) schedule(update.view);
    }),
  ];
}

export function activate(): () => void {
  const disposers = [
    registerExternalDefinitionProvider(definition),
    registerExternalReferenceProvider(reference),
    registerEditorContribution({
      id: "laravel.diagnostics",
      order: 90,
      extensions: (ctx) => (supported(ctx) ? diagnostics(ctx) : []),
    }),
  ];

  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) clearLaravelIndexes();
  });

  const offFs = onIdeEvent("fsChanged", (event) => {
    const root = projectRoot();
    if (!root) return;
    const prefix = `${root.replace(/\/+$/, "")}/`;
    const touched = [...event.created, ...event.modified, ...event.removed].some((path) => {
      if (!path.startsWith(prefix)) return false;
      const rel = path.slice(prefix.length);
      return rel.startsWith("routes/") || rel.startsWith("app/Http/Controllers/") || rel.startsWith("resources/views/");
    });
    if (touched) laravelIndex(root).invalidate();
  });

  return () => {
    disposers.reverse().forEach((d) => d());
    offProject();
    offFs();
  };
}
