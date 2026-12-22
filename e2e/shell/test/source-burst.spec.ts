import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSidecar } from "../../../packages/core/src/sidecar.js";
import { caretAtText, clickCentreOf, dragBetween, pressModChord, reloadPage, typeText } from "./routes.js";

// Task 6.10: a panel action right after typing in the source view acts on the item the user picked.
// The source view commits a burst up to a second after it was typed, and "# " typed in front of the
// opening paragraph makes it a heading, so that commit moves every section below it down by one. In
// the first case it lands while the drag is held, which the case waits for; in the second the field's
// own focus settles it. tests/panel-actions.test.ts holds every handler and both timings.
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
const SOURCE = '[data-testid="source"] .cm-content';
const FILE = "burst.md";
const HEAD = "# Essay\n\nOpening line.\n\n";
const TYPED = "# Essay\n\n# Opening line.\n\n";
const ALPHA = "## Alpha\n\nAlpha body.\n";
const BETA = "## Beta\n\nBeta body.\n";
const GAMMA = "## Gamma\n\nGamma body.\n";
const QUESTION = "Who made it?";

async function hook(name: "markdown" | "sidecar"): Promise<string> {
  return browser.execute((key) => {
    const hooks = (window as unknown as { __essaydown?: Record<string, () => unknown> }).__essaydown;
    if (hooks === undefined) throw new Error("window.__essaydown is not installed");
    return hooks[key]() as string;
  }, name);
}

/** The index of the row of `testid` whose text holds `text`, as the page numbers it now. */
async function indexOf(testid: string, text: string): Promise<string> {
  const index = await browser.execute(
    (id, holds) =>
      Array.from(document.querySelectorAll(`[data-testid="${id}"]`))
        .find((row) => row.textContent?.includes(holds))
        ?.getAttribute("data-index") ?? null,
    testid,
    text,
  );
  assert.ok(index !== null, `no ${testid} shows ${text}`);
  return index;
}

async function handleOf(text: string): Promise<{ x: number; y: number }> {
  const selector = `[data-testid="outline-tree-row"][data-index="${await indexOf("outline-tree-row", text)}"]`;
  const point = await browser.execute((sel) => {
    const box = document.querySelector(`${sel} [data-testid="outline-tree-handle"]`)?.getBoundingClientRect();
    return box === undefined ? null : { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  }, selector);
  assert.ok(point !== null, `${text} has no handle`);
  return point;
}

/** The document opened in Outline mode, in the source view, with "# " just typed before "Opening line.". */
async function openAndType(workspace: string): Promise<void> {
  writeFileSync(join(workspace, FILE), [HEAD.trimEnd() + "\n", ALPHA, BETA, GAMMA].join("\n"));
  await browser.execute(
    (key, value) => localStorage.setItem(key, value),
    STORAGE_KEY,
    JSON.stringify({ folder: workspace, file: FILE }),
  );
  await reloadPage();
  await browser.waitUntil(
    () =>
      browser.execute(
        (name, editorSel) =>
          document.querySelector('[data-testid="current-file"]')?.textContent === name &&
          document.querySelector(editorSel) !== null &&
          document.querySelectorAll('[data-testid="outline-tree-row"]').length === 4 &&
          "__essaydown" in window,
        FILE,
        EDITOR,
      ),
    { timeout: 15000, interval: 25, timeoutMsg: `${FILE} never opened with the Outline` },
  );
  await caretAtText(EDITOR, `${EDITOR} > p`, 0);
  await pressModChord("/");
  await browser.waitUntil(
    () => browser.execute((sel) => document.activeElement === document.querySelector(sel) && document.activeElement !== null, SOURCE),
    { timeout: 5000, interval: 25, timeoutMsg: "the source view never took focus" },
  );
  await typeText(SOURCE, "# ");
}

describe("a panel action right after typing in the source view (task 6.10)", () => {
  let workspace: string;

  before(() => {
    workspace = mkdtempSync(join(tmpdir(), "essaydown-burst-"));
  });

  it("the burst commits during an Outline drag: the section picked up lands beside the row it is dropped on", async function () {
    this.timeout(90000);
    await openAndType(workspace);
    await dragBetween(await handleOf("Gamma"), await handleOf("Alpha"), async () => {
      await browser.waitUntil(async () => (await hook("markdown")).startsWith(TYPED), {
        timeout: 5000,
        interval: 50,
        timeoutMsg: "the burst never committed while the drag was held",
      });
      return handleOf("Alpha");
    });
    const expected = TYPED + [GAMMA, ALPHA, BETA].join("\n");
    let last = "";
    await browser.waitUntil(async () => (last = await hook("markdown")) === expected, {
      timeout: 5000,
      interval: 50,
      timeoutMsg: "the drop never moved Gamma in front of Alpha",
    }).catch((error: Error) => assert.equal(last, expected, error.message));
    await browser.waitUntil(() => readFileSync(join(workspace, FILE), "utf8") === expected, {
      timeout: 5000,
      interval: 50,
      timeoutMsg: "the moved section never reached the disk",
    });
  });

  it("a question typed straight after goes to the section its field was beside", async function () {
    this.timeout(90000);
    await openAndType(workspace);
    const field = `[data-testid="question-field"][data-index="${await indexOf("outline-section", "Beta")}"]`;
    await clickCentreOf(field);
    const focused = await browser.execute(() => document.activeElement?.getAttribute("data-testid") ?? null);
    assert.equal(focused, "question-field", "the question field did not keep the focus");
    await typeText('[data-testid="question-field"]', QUESTION);
    await browser.keys(["Enter"]);
    await browser.waitUntil(async () => parseSidecar(JSON.parse(await hook("sidecar"))).headings.length === 1, {
      timeout: 5000,
      interval: 50,
      timeoutMsg: "the question never reached the sidecar",
    });
    const [entry] = parseSidecar(JSON.parse(await hook("sidecar"))).headings;
    assert.deepEqual([entry.anchor.text, entry.question], ["Beta", QUESTION]);
    assert.equal(await hook("markdown"), TYPED + [ALPHA, BETA, GAMMA].join("\n"));
  });
});
