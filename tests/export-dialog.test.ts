import { describe, expect, it, vi } from "vitest";
import ExportDialog from "../apps/desktop/src/workspace/ExportDialog.js";
import { exportProblem, type ExportIO } from "../apps/desktop/src/workspace/export-sync.js";
import { Panel, textOf } from "./panel-harness.js";

// By path, as in document-sync.test.ts: `@tauri-apps/api` is the desktop app's own dependency.
vi.mock("../apps/desktop/node_modules/@tauri-apps/api/event.js", () => ({ listen: async () => () => {} }));

/** Task 6.13: what the export dialog says when pandoc cannot read the front matter. */
const PANDOC = "Error parsing YAML metadata at (line 1, column 1):\nYAML parse exception at line 1, column 7";

/** The dialog after its Export button ran against a command that rejects with `error`. */
async function dialogAfter(error: unknown): Promise<{ panel: Panel; closed: () => number; revealed: () => number }> {
  let closed = 0;
  let revealed = 0;
  const io: ExportIO = {
    flush: async () => "clean",
    readDoc: async () => "---\ntitle: - a\n---\n\nBody.\n",
    runExport: async () => Promise.reject(error),
    reveal: async () => {
      revealed += 1;
    },
  };
  const panel = new Panel(ExportDialog as never, {
    io,
    docPath: "a.md",
    onClose: () => {
      closed += 1;
    },
    onWarning: () => undefined,
  });
  panel.fire(panel.all("export-run")[0]!, "onClick");
  await vi.waitFor(() => {
    panel.render();
    expect(panel.all("export-run")[0]?.props.disabled).toBe(false);
    expect(panel.all("export-error")).toHaveLength(1);
  });
  return { panel, closed: () => closed, revealed: () => revealed };
}

describe("the export dialog when pandoc cannot read the front matter", () => {
  it("says where the problem is, that nothing was exported and what to do, with pandoc's line below", async () => {
    // Tauri rejects with the command's serialised error: a bare string.
    const { panel, closed, revealed } = await dialogAfter(`FrontMatter:${PANDOC}`);
    const message = textOf(panel.all("export-error")[0]!);
    for (const words of ["front matter", "top of the essay", "---", "Nothing was exported", "Cmd+/", "export again"]) {
      expect(message).toContain(words);
    }
    expect(message).not.toContain("YAML");
    expect(message).not.toContain("FrontMatter:");
    expect(textOf(panel.all("export-error-detail")[0]!)).toBe(PANDOC);
    expect(closed()).toBe(0);
    expect(revealed()).toBe(0);
  });

  it("shows any other error as it did before, with no detail", async () => {
    const { panel } = await dialogAfter("Pandoc:Some(43):typst failed");
    expect(textOf(panel.all("export-error")[0]!)).toBe("Pandoc:Some(43):typst failed");
    expect(panel.all("export-error-detail")).toHaveLength(0);
  });

  it("reads an Error's message, and only a prefix marks a front-matter problem", () => {
    expect(exportProblem(new Error("no window"))).toEqual({ message: "no window", detail: null });
    expect(exportProblem("Spawn:FrontMatter:x")).toEqual({ message: "Spawn:FrontMatter:x", detail: null });
    expect(exportProblem(new Error(`FrontMatter:${PANDOC}`)).detail).toBe(PANDOC);
  });
});

/** Task 6.14: what the dialog says when the output cannot be saved where it was asked for. */
describe("the export dialog when the output folder cannot be written", () => {
  it.each([
    ["notes/drafts", 'the folder "notes/drafts"'],
    [".", "the folder you opened"],
  ])("names the folder %s and says what to do, with no raw error", async (folder, named) => {
    const { panel, closed, revealed } = await dialogAfter(`OutputFolder:${folder}`);
    const message = textOf(panel.all("export-error")[0]!);
    for (const words of ["Nothing was exported", "not allowed to save", named, "Output path", "export again"]) {
      expect(message).toContain(words);
    }
    expect(message).not.toContain("OutputFolder:");
    expect(panel.all("export-error-detail")).toHaveLength(0);
    expect(closed()).toBe(0);
    expect(revealed()).toBe(0);
  });
});
