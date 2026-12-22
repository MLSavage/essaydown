import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caretToEndOf, clickCentreOf, dragBetween, MOD_KEY, pressModChord, reloadPage, typeText } from "./routes.js";

// Undo and redo outside the editor (task 6.11). Acceptance: in each mode, after New question and
// after an outline drop, without refocusing, undo then redo restore the exact bytes; and with a
// dialog open the chord changes nothing. New question and the drop are Outline's own, so for the
// other three modes the edit is made in Outline and the mode switched by its button, which leaves
// focus on the button and never back in the editor.
//
// The same constraints as modes.spec.ts: every read is a `browser.execute`, every click and drag a
// pointer action at a computed point (routes.ts), and the workspace is opened through the
// persisted-restore key and a reload. No text typed here has a letter twice in a row
// (outline.spec.ts: WebKitWebDriver drops the second of two identical consecutive key presses).
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
const MODES = ["outline", "produce", "rewrite", "reorder"] as const;
const DOC = "## Alpha\n\nAlpha text.\n\n## Beta\n\nBeta text.\n\n## Gamma\n\nGamma text.\n";
const ASKED = `${DOC}\n## Why now?\n`;
const DROPPED = "## Gamma\n\nGamma text.\n\n## Alpha\n\nAlpha text.\n\n## Beta\n\nBeta text.\n";

interface Readout {
  readonly mode: string | null;
  readonly markdown: string;
  readonly sidecar: string;
  readonly focusInEditor: boolean;
}

async function readout(): Promise<Readout> {
  return browser.execute((editorSel) => {
    const hook = (window as unknown as { __essaydown?: Record<string, () => unknown> }).__essaydown;
    if (hook === undefined) throw new Error("window.__essaydown is not installed");
    return {
      mode: document.querySelector('[data-testid="app-shell"]')?.getAttribute("data-mode") ?? null,
      markdown: hook.markdown() as string,
      sidecar: hook.sidecar() as string,
      focusInEditor: document.querySelector(editorSel)?.contains(document.activeElement) ?? false,
    };
  }, EDITOR);
}

async function exists(selector: string): Promise<boolean> {
  return browser.execute((sel) => document.querySelector(sel) !== null, selector);
}

async function waitFor(selector: string, present = true): Promise<void> {
  await browser.waitUntil(async () => (await exists(selector)) === present, {
    timeout: 10000,
    interval: 50,
    timeoutMsg: `${selector} never ${present ? "appeared" : "went away"}`,
  });
}

async function waitForMarkdown(expected: string, what: string): Promise<void> {
  let last = "";
  await browser
    .waitUntil(async () => (last = (await readout()).markdown) === expected, { timeout: 5000, interval: 50 })
    .catch(() => assert.equal(last, expected, what));
}

async function redo(): Promise<void> {
  await browser.keys([MOD_KEY, "Shift", "z"]);
}

let workspace: string;

/** A fresh copy of the document under its own name, opened in Outline. */
async function openFresh(file: string): Promise<string> {
  const path = join(workspace, file);
  writeFileSync(path, DOC);
  await browser.execute((key, value) => localStorage.setItem(key, value), STORAGE_KEY, JSON.stringify({ folder: workspace, file }));
  await reloadPage();
  await browser.waitUntil(
    () =>
      browser.execute(
        (name) =>
          document.querySelector('[data-testid="current-file"]')?.textContent === name &&
          document.querySelector('[data-testid="outline-panel"]') !== null &&
          "__essaydown" in window,
        file,
      ),
    { timeout: 15000, interval: 25, timeoutMsg: `${file} never opened with the Outline` },
  );
  return path;
}

async function newQuestion(question: string, expected: string): Promise<void> {
  await clickCentreOf('[data-testid="new-question"]');
  await typeText('[data-testid="new-question"]', question);
  await clickCentreOf('[data-testid="add-question"]');
  await waitForMarkdown(expected, `New question never appended '${question}'`);
}

/** Drags the third section's handle onto the first row, beside it. */
async function dropGammaFirst(): Promise<void> {
  const points = await browser.execute(() =>
    [
      '[data-testid="outline-tree-row"][data-index="2"] [data-testid="outline-tree-handle"]',
      '[data-testid="outline-tree-row"][data-index="0"]',
    ].map((selector) => {
      const box = (document.querySelector(selector) as Element).getBoundingClientRect();
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
    }),
  );
  await dragBetween(points[0], { x: points[0].x, y: points[1].y });
  await waitForMarkdown(DROPPED, "the drag never moved Gamma first");
}

/** From wherever the edit left focus: switch mode, then undo and redo back to the exact bytes. */
async function undoThenRedo(mode: (typeof MODES)[number], path: string, edited: string): Promise<void> {
  if (mode !== "outline") await clickCentreOf(`[data-testid="mode-${mode}"]`);
  const after = await readout();
  assert.equal(after.mode, mode);
  assert.equal(after.markdown, edited);
  assert.equal(after.focusInEditor, false, "the editor has focus, so this proves nothing");

  await pressModChord("z");
  await waitForMarkdown(DOC, `undo in ${mode} did not restore the document`);
  await redo();
  await waitForMarkdown(edited, `redo in ${mode} did not restore the edit`);
  assert.equal((await readout()).sidecar, after.sidecar, `undo then redo in ${mode} changed the sidecar`);
  await browser.waitUntil(() => readFileSync(path, "utf8") === edited, {
    timeout: 5000,
    interval: 50,
    timeoutMsg: `the redone document never reached the disk in ${mode}`,
  });
}

interface Dialog {
  readonly name: string;
  readonly shown: string;
  readonly open: (file: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

/** Every dialog the app has, opened as a user opens it (the tree row's context menu and F2 are
 * events the app handles itself, so they are dispatched on both legs). */
const DIALOGS: readonly Dialog[] = [
  {
    name: "settings",
    shown: '[data-testid="settings-dialog"]',
    // With the caret left in the editor, whose own keymap is the one to keep the chord from.
    open: async () => {
      await caretToEndOf(EDITOR, `${EDITOR} > p:nth-of-type(3)`);
      assert.equal((await readout()).focusInEditor, true, "the editor never took focus");
      await pressModChord(",");
    },
    close: () => clickCentreOf('[data-testid="settings-close"]'),
  },
  {
    name: "export",
    shown: '[data-testid="export-dialog"]',
    open: () => clickCentreOf('[data-testid="export-document"]'),
    close: () => clickCentreOf('[data-testid="export-cancel"]'),
  },
  {
    name: "delete confirmation",
    shown: '[data-testid="confirm-delete"]',
    open: async (file) => {
      await browser.execute((sel) => {
        document.querySelector(sel)?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      }, `[data-testid="tree-entry:${file}"]`);
      await waitFor('[data-testid="context-menu-delete"]');
      await clickCentreOf('[data-testid="context-menu-delete"]');
    },
    close: () => clickCentreOf('[data-testid="confirm-delete-cancel"]'),
  },
  {
    name: "rename",
    shown: '[data-testid="rename-input"]',
    open: async (file) => {
      await browser.execute((sel) => (document.querySelector(sel) as HTMLElement).focus(), `[data-testid="tree-entry:${file}"]`);
      await browser.keys(["F2"]);
    },
    close: async () => {
      await browser.keys(["Escape"]);
    },
  },
];

describe("undo and redo outside the editor (task 6.11)", () => {
  before(() => {
    workspace = mkdtempSync(join(tmpdir(), "essaydown-undo-keys-"));
  });

  for (const mode of MODES) {
    it(`${mode}: after New question and after an outline drop, undo then redo restore the exact bytes`, async function () {
      this.timeout(120000);
      const asked = await openFresh(`${mode}-asked.md`);
      await newQuestion("Why now?", ASKED);
      await undoThenRedo(mode, asked, ASKED);

      const dropped = await openFresh(`${mode}-dropped.md`);
      await clickCentreOf('[data-testid="mode-outline"]');
      await dropGammaFirst();
      await undoThenRedo(mode, dropped, DROPPED);
    });
  }

  for (const [index, dialog] of DIALOGS.entries()) {
    it(`with the ${dialog.name} dialog open the chord changes no byte`, async function () {
      this.timeout(90000);
      const file = `dialog-${index}.md`;
      await openFresh(file);
      // One step to take back and one to redo.
      await newQuestion("Why now?", ASKED);
      await newQuestion("And then?", `${ASKED}\n## And then?\n`);
      await pressModChord("z");
      await waitForMarkdown(ASKED, "the setup's undo did nothing");
      const before = await readout();

      await dialog.open(file);
      await waitFor(dialog.shown);
      for (const press of [() => pressModChord("z"), redo]) {
        await press();
        await browser.pause(200);
        const now = await readout();
        assert.equal(now.markdown, before.markdown);
        assert.equal(now.sidecar, before.sidecar);
      }

      await dialog.close();
      await waitFor(dialog.shown, false);
      await pressModChord("z");
      await waitForMarkdown(DOC, `the chord stayed dead after the ${dialog.name} dialog closed`);
    });
  }

  // A text field inside a dialog keeps its native undo. The browser's undo history is the page's,
  // not the field's, so an untouched field must not take back what was typed in the editor.
  it("a field in the export dialog does not undo the editor's typing", async function () {
    this.timeout(90000);
    await openFresh("native.md");
    await caretToEndOf(EDITOR, `${EDITOR} > p:last-child`);
    await typeText(EDITOR, " Qzv");
    const typed = DOC.replace("Gamma text.\n", "Gamma text. Qzv\n");
    await waitForMarkdown(typed, "the typing never reached the store");
    await clickCentreOf('[data-testid="export-document"]');
    await waitFor('[data-testid="export-dialog"]');
    await clickCentreOf('[data-testid="export-out-path"]');
    for (let press = 0; press < 3; press += 1) await pressModChord("z");
    await browser.pause(300);
    assert.equal((await readout()).markdown, typed);
    await clickCentreOf('[data-testid="export-cancel"]');
  });
});
