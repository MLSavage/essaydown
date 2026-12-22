import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clickCentreOf, driverProvider, reloadPage } from "./routes.js";

// The app closing during a PDF export (task 6.14): the real process exits, which drops nothing, so
// `export.rs`'s `close_plugin` has to end pandoc and typst and remove the working folder. The close
// goes the way close.spec.ts explains: `tauri://close-requested` through the app's own IPC. A spec
// of its own, because the app is gone at its end.
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
// export_process.rs's PREFIX.
const WORK_FOLDER = "essaydown-pdf-work-";
const EARLIER = "an earlier export";

const workFolders = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith(WORK_FOLDER));

/** The names in the app's working folder, or none when it is not there (any more). */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(join(tmpdir(), folder));
  } catch {
    return [];
  }
}

describe("closing the app during a PDF export (task 6.14)", () => {
  it("removes the working folder, and leaves the essay's folder and an earlier PDF as they were", async function () {
    this.timeout(90000);
    const folder = mkdtempSync(join(tmpdir(), "essaydown-export-close-"));
    // typst needs several seconds for a code block of this length; the close comes while it runs.
    const essay = `# Essay\n\n\`\`\`\n${"let a = 1;\n".repeat(30000)}\`\`\`\n`;
    writeFileSync(join(folder, "a.md"), essay);
    writeFileSync(join(folder, "a.pdf"), EARLIER);
    await browser.execute(
      (key, value) => localStorage.setItem(key, value),
      STORAGE_KEY,
      JSON.stringify({ folder, file: "a.md" }),
    );
    await reloadPage();
    await browser.waitUntil(
      () =>
        browser.execute(
          (sel) =>
            document.querySelector('[data-testid="current-file"]')?.textContent === "a.md" && document.querySelector(sel) !== null,
          EDITOR,
        ),
      { timeout: 30000, interval: 50, timeoutMsg: "a.md never opened in the editor" },
    );
    const before = readdirSync(folder).sort();
    const others = workFolders();

    await clickCentreOf('[data-testid="export-document"]');
    await browser.waitUntil(
      () => browser.execute(() => document.querySelector('[data-testid="export-format-pdf"]') !== null),
      { timeout: 5000, interval: 50, timeoutMsg: "the export dialog never opened" },
    );
    await clickCentreOf('[data-testid="export-format-pdf"]');
    await clickCentreOf('[data-testid="export-run"]');
    let work = "";
    await browser.waitUntil(
      async () => {
        work = workFolders().find((name) => !others.includes(name)) ?? "";
        // typst's input is there: pandoc has started it.
        return work !== "" && namesIn(work).some((name) => name.endsWith(".typ"));
      },
      { timeout: 30000, interval: 20, timeoutMsg: "the export never made its working folder" },
    );
    assert.deepEqual(readdirSync(folder).sort(), before, "the export wrote into the essay's folder");

    // A moment after the script has returned: with nothing to save the app is gone at once, and on
    // the embedded leg the driver that has to answer this very call goes with it.
    await browser.execute(() => {
      const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      const close = { target: { kind: "Window", label: "main" }, event: "tauri://close-requested", payload: null };
      setTimeout(() => void internals.invoke("plugin:event|emit_to", close), 250);
    });
    await browser.waitUntil(async () => (await browser.getWindowHandles().catch(() => [])).length === 0, {
      timeout: 10000,
      interval: 25,
      timeoutMsg: "the window was not destroyed after close-requested",
    });
    // Much sooner than typst would have finished: the earlier PDF is still there to prove it.
    await browser.waitUntil(async () => !workFolders().includes(work), {
      timeout: 5000,
      interval: 25,
      timeoutMsg: `${work} is still there after the app closed`,
    });
    assert.deepEqual(readdirSync(folder).sort(), before);
    assert.equal(readFileSync(join(folder, "a.pdf"), "utf8"), EARLIER);
    assert.equal(readFileSync(join(folder, "a.md"), "utf8"), essay);

    // The embedded driver went with the app, so there is no session to end (close.spec.ts).
    if (driverProvider === "embedded") (browser as unknown as { sessionId: string | undefined }).sessionId = undefined;
  });
});
