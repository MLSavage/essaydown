import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caretToEndOf, clickCentreOf, reloadPage, typeText } from "./routes.js";

// The way out when `<name>.essaydown.json` cannot be read (task 6.12), on a real file: the document
// cannot be switched away from, Cancel changes nothing, and confirming keeps a byte-identical copy,
// writes a sidecar the app can read and lets the switch through. The same constraints as
// undo-keys.spec.ts: every read is a `browser.execute`, every click a pointer action at a point.
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
const DAMAGED = '{"version":1,"title":"Th\u00e9irs",,\r\n';
const NEWER = '{"version":2,"title":"Theirs"}\n';
const question = (topicQuestion: string): string => `${JSON.stringify({ version: 1, topicQuestion })}\n`;

async function textOf(testid: string): Promise<string | null> {
  return browser.execute((id) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? null, testid);
}

async function waitForText(testid: string, test: (text: string | null) => boolean, what: string): Promise<string> {
  let last: string | null = null;
  await browser
    .waitUntil(async () => test((last = await textOf(testid))), { timeout: 10000, interval: 50 })
    .catch(() => assert.fail(`${what}; ${testid} reads ${JSON.stringify(last)}`));
  return last ?? "";
}

describe("a sidecar the app cannot read (task 6.12)", () => {
  let folder: string;
  const at = (name: string): string => join(folder, name);
  const bytes = (): Record<string, string> =>
    Object.fromEntries(readdirSync(folder).sort().map((name) => [name, readFileSync(at(name), "latin1")]));

  /** A fresh folder with `a.md`, its sidecar and `b.md`, opened on `a.md`. */
  async function openFresh(sidecar: string): Promise<void> {
    folder = mkdtempSync(join(tmpdir(), "essaydown-sidecar-"));
    writeFileSync(at("a.md"), "Hello\n");
    writeFileSync(at("a.essaydown.json"), sidecar);
    writeFileSync(at("b.md"), "Other\n");
    await browser.execute((key, value) => localStorage.setItem(key, value), STORAGE_KEY, JSON.stringify({ folder, file: "a.md" }));
    await reloadPage();
    // The folder's own name is not on the page, so the reload is known by the document's fresh text.
    await waitForText("current-content", (text) => text === "Hello\n", "a.md never opened");
    await waitForText("editor", (text) => text === "Hello", "the editor never showed a.md");
  }

  async function typeAndBeRefused(): Promise<void> {
    await caretToEndOf(EDITOR, `${EDITOR} p`);
    await typeText(EDITOR, "X");
    await waitForText("sidecar-refused", (text) => text !== null, "the save was never refused");
    assert.equal(readFileSync(at("a.md"), "utf8"), "HelloX\n");
  }

  async function switchToB(): Promise<void> {
    await clickCentreOf('[data-testid="tree-entry:b.md"]');
  }

  it("damaged while open: Cancel changes nothing, confirming keeps a copy and lets the switch through", async function () {
    this.timeout(90000);
    await openFresh(question("Loaded?"));
    writeFileSync(at("a.essaydown.json"), DAMAGED);
    await typeAndBeRefused();
    await switchToB();
    await waitForText("switch-waits", (text) => text?.startsWith("Not switched") === true, "the switch was not held");
    const before = bytes();

    await clickCentreOf('[data-testid="replace-sidecar"]');
    const words = await waitForText("confirm-replace-sidecar", (text) => text !== null, "the dialog never opened");
    for (const part of ["a.essaydown.json is damaged", "a.essaydown.copy-1.json", "only what another program added"]) {
      assert.ok(words.includes(part), `the dialog does not say '${part}': ${words}`);
    }
    assert.equal(
      await browser.execute(() => document.activeElement?.getAttribute("data-testid") ?? null),
      "replace-sidecar-cancel",
      "the dialog did not take focus on Cancel",
    );
    await clickCentreOf('[data-testid="replace-sidecar-cancel"]');
    await waitForText("confirm-replace-sidecar", (text) => text === null, "Cancel did not close the dialog");
    // Longer than the autosave's delay: nothing was scheduled either.
    await browser.pause(800);
    assert.deepEqual(bytes(), before);
    assert.equal(await textOf("current-file"), "a.md");

    await clickCentreOf('[data-testid="replace-sidecar"]');
    await waitForText("confirm-replace-sidecar", (text) => text !== null, "the dialog never reopened");
    await clickCentreOf('[data-testid="replace-sidecar-confirm"]');
    await waitForText("sidecar-note", (text) => text?.includes("a.essaydown.copy-1.json") === true, "no copy was reported");
    const after = bytes();
    assert.deepEqual(Object.keys(after), ["a.essaydown.copy-1.json", "a.essaydown.json", "a.md", "b.md"]);
    assert.equal(readFileSync(at("a.essaydown.copy-1.json"), "utf8"), DAMAGED);
    assert.equal(after["a.md"], before["a.md"]);
    assert.equal(after["b.md"], before["b.md"]);
    assert.equal(JSON.parse(readFileSync(at("a.essaydown.json"), "utf8")).topicQuestion, "Loaded?");
    await waitForText("error", (text) => text === null, "the error stayed after the replacement");

    await switchToB();
    await waitForText("current-file", (text) => text === "b.md", "the switch did not go through");
    assert.equal(readFileSync(at("a.md"), "utf8"), "HelloX\n");
  });

  it("a newer version's file when opened: its own words, and an existing copy is left alone", async function () {
    this.timeout(90000);
    await openFresh(NEWER);
    writeFileSync(at("a.essaydown.copy-1.json"), "earlier");
    await typeAndBeRefused();

    await clickCentreOf('[data-testid="replace-sidecar"]');
    const words = await waitForText("confirm-replace-sidecar", (text) => text !== null, "the dialog never opened");
    assert.ok(words.includes("this version of Essay Down cannot read"), words);
    assert.ok(words.includes("will no longer show in the app"), words);
    assert.doesNotMatch(words, /damaged/i);
    await clickCentreOf('[data-testid="replace-sidecar-confirm"]');
    await waitForText("sidecar-note", (text) => text?.includes("a.essaydown.copy-2.json") === true, "no copy was reported");
    assert.equal(readFileSync(at("a.essaydown.copy-1.json"), "utf8"), "earlier");
    assert.equal(readFileSync(at("a.essaydown.copy-2.json"), "utf8"), NEWER);
    assert.equal(readFileSync(at("a.md"), "utf8"), "HelloX\n");
    assert.equal(JSON.parse(readFileSync(at("a.essaydown.json"), "utf8")).version, 1);

    await switchToB();
    await waitForText("current-file", (text) => text === "b.md", "the switch did not go through");
  });
});
