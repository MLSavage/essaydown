import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { clickCentreOf, reloadPage } from "../test/routes.js";
import { outFolder, writeResult } from "./out.js";

// Task 6.2: essay-fixture in rendered view, one screenshot per screenful, top to bottom. A
// WebDriver screenshot holds the viewport alone, so the pane is scrolled between shots.
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
const FIXTURES = fileURLToPath(new URL("../../../fixtures/markdown", import.meta.url));
const FILE = "essay-fixture.md";

/** Scrolls the editor's scrolling ancestor to screenful `index` and says how many there are. */
async function showScreenful(index: number): Promise<{ screenfuls: number; top: number }> {
  return browser.execute(
    (editorSel, at) => {
      let pane: Element | null = document.querySelector(editorSel);
      while (pane !== null && !(pane.scrollHeight > pane.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(pane).overflowY))) {
        pane = pane.parentElement;
      }
      const target = pane ?? document.scrollingElement!;
      const step = target.clientHeight;
      target.scrollTop = at * step;
      return { screenfuls: Math.ceil(target.scrollHeight / step), top: target.scrollTop };
    },
    EDITOR,
    index,
  );
}

describe("essay-fixture in the rendered view (task 6.2)", () => {
  it("is captured from top to bottom", async function () {
    this.timeout(120000);
    const workspace = mkdtempSync(join(tmpdir(), "essaydown-screenshots-"));
    copyFileSync(join(FIXTURES, FILE), join(workspace, FILE));
    cpSync(join(FIXTURES, "assets"), join(workspace, "assets"), { recursive: true });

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
            document.querySelector(editorSel) !== null,
          FILE,
          EDITOR,
        ),
      { timeout: 15000, interval: 50, timeoutMsg: `${FILE} never opened` },
    );
    await clickCentreOf('[data-testid="mode-produce"]');
    await browser.waitUntil(
      () =>
        browser.execute(
          () => document.querySelector('[data-testid="app-shell"]')?.getAttribute("data-mode") === "produce",
        ),
      { timeout: 5000, interval: 50, timeoutMsg: "Produce mode never showed" },
    );
    // An image that does not load is itself a finding, so it is waited for and then recorded.
    await browser
      .waitUntil(
        () =>
          browser.execute(
            (editorSel) => Array.from(document.querySelectorAll<HTMLImageElement>(`${editorSel} img:not(.ProseMirror-separator)`)).every((i) => i.complete),
            EDITOR,
          ),
        { timeout: 15000, interval: 100 },
      )
      .catch(() => undefined);
    const page = await browser.execute(
      (editorSel) => ({
        userAgent: navigator.userAgent,
        width: innerWidth,
        height: innerHeight,
        devicePixelRatio,
        font: getComputedStyle(document.querySelector(editorSel)!).fontFamily,
        images: Array.from(document.querySelectorAll<HTMLImageElement>(`${editorSel} img:not(.ProseMirror-separator)`), (image) => ({
          alt: image.alt,
          naturalWidth: image.naturalWidth,
        })),
      }),
      EDITOR,
    );

    const { screenfuls } = await showScreenful(0);
    assert.ok(screenfuls > 1, "essay-fixture fits one screenful, so the scrolling pane was not found");
    const shots: { file: string; top: number }[] = [];
    for (let index = 0; index < screenfuls; index += 1) {
      const { top } = await showScreenful(index);
      await browser.pause(200);
      const file = `essay-fixture-${String(index + 1).padStart(2, "0")}.png`;
      await browser.saveScreenshot(join(outFolder(), file));
      assert.ok(statSync(join(outFolder(), file)).size > 0, `${file} is empty`);
      shots.push({ file, top });
    }
    writeResult("screenshots.json", { ...page, shots });
    console.log(`[screenshots] ${shots.length} of essay-fixture; images ${JSON.stringify(page.images.map((i) => i.naturalWidth))}`);
  });
});
