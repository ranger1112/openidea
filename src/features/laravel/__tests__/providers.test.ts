import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import {
  externalDefinitions,
  externalReferenceAt,
  registerExternalDefinitionProvider,
  registerExternalReferenceProvider,
  type EditorDocContext,
} from "@/editor/api";

const ctx: EditorDocContext = { doc: 1, path: "/p/a.php", language: "php", uiMode: "PHP", readOnly: false };
const text = Text.of(["route('x');"]);

describe("external navigation providers", () => {
  it("returns the first provider's definition targets", async () => {
    const off = registerExternalDefinitionProvider(async () => []);
    const off2 = registerExternalDefinitionProvider(async () => [
      { path: "/p/Target.php", range: { start: { line: 3, col: 1 }, end: { line: 3, col: 2 } } },
    ]);
    expect(await externalDefinitions(ctx, text, 0)).toEqual([
      { path: "/p/Target.php", range: { start: { line: 3, col: 1 }, end: { line: 3, col: 2 } } },
    ]);
    off();
    off2();
    expect(await externalDefinitions(ctx, text, 0)).toEqual([]);
  });

  it("returns a reference path", async () => {
    const off = registerExternalReferenceProvider(async () => ({ from: 0, to: 3, path: "/p/Target.php" }));
    expect(await externalReferenceAt(ctx, text, 0)).toEqual({ from: 0, to: 3, path: "/p/Target.php" });
    off();
    expect(await externalReferenceAt(ctx, text, 0)).toBeNull();
  });
});
