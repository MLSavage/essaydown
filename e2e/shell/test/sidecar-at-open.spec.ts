import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caretToEndOf, clickCentreOf, driverProvider, reloadPage, setRenameField, typeText } from "./routes.js";

// An essay opens beside a `<name>.essaydown.json` the app cannot read (task 6.20), on real files and
// through both callers in App.tsx: a click in the file tree, and the restore at launch. The message
// is on screen before any edit, and neither file's bytes, mode, inode or write time move — an atomic
// replacement by the same bytes would change the inode. The same constraints as
// sidecar-rescue.spec.ts: every read is a `browser.execute`, every click a pointer action at a point.
const STORAGE_KEY = "essaydown:lastWorkspace";
const EDITOR = '[data-testid="editor"] .ProseMirror';
const ESSAY = "Hello\n";

const CASES = [
  { name: "damaged", bytes: Buffer.from('{"version":1,"title":"Th\u00e9irs",,\r\n'), mode: 0o640, words: "is damaged" },
  { name: "wrong format", bytes: Buffer.from("[1]\n"), mode: 0o644, words: "does not have the contents Essay Down expects" },
  { name: "newer version", bytes: Buffer.from('{"version":2,"title":"Theirs"}\n'), mode: 0o644, words: "made by a newer version" },
  { name: "no permission", bytes: Buffer.from('{"version":1}\n'), mode: 0o000, words: "does not have permission" },
  { name: "not a text file", bytes: Buffer.from([0xff, 0xfe, 0x7b, 0x00]), mode: 0o644, words: "is not a text file" },
] as const;
type Case = (typeof CASES)[number];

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

describe("an essay beside a sidecar the app cannot read (task 6.20)", () => {
  let folder: string;
  const at = (name: string): string => join(folder, name);
  const facts = (): string[] =>
    ["a.md", "a.essaydown.json"].map((name) => {
      const { mode, ino, size, mtimeNs } = statSync(at(name), { bigint: true });
      return `${name} ${(mode & 0o777n).toString(8)} ${ino} ${size} ${mtimeNs}`;
    });

  function put(one: Case): void {
    folder = mkdtempSync(join(tmpdir(), "essaydown-unread-"));
    writeFileSync(at("a.md"), ESSAY);
    writeFileSync(at("b.md"), "Other\n");
    writeFileSync(at("a.essaydown.json"), one.bytes);
    chmodSync(at("a.essaydown.json"), one.mode);
  }

  /** True where a mode of 000 keeps nobody out: a root user, or Windows. */
  function readableAnyway(): boolean {
    try {
      readFileSync(at("a.essaydown.json"));
      return true;
    } catch {
      return false;
    }
  }

  async function launchOn(file: string): Promise<void> {
    await browser.execute((key, value) => localStorage.setItem(key, value), STORAGE_KEY, JSON.stringify({ folder, file }));
    await reloadPage();
    await waitForText("current-file", (text) => text === file, `${file} was not restored`);
  }

  async function open(file: string): Promise<void> {
    await clickCentreOf(`[data-testid="tree-entry:${file}"]`);
    await waitForText("current-file", (text) => text === file, `${file} never opened`);
  }

  /** The essay and the case's own message, and no other case's. */
  async function assertAnnounced(one: Case): Promise<void> {
    await waitForText("editor", (text) => text === "Hello", "the essay's text is not on screen");
    const message = await waitForText("sidecar-unread", (text) => text !== null, "no message was shown");
    for (const other of CASES) assert.equal(message.includes(other.words), other === one, `${other.name}: ${message}`);
    assert.ok(message.includes("a.essaydown.json"), message);
    assert.equal(await textOf("sidecar-refused"), null);
    const actions = await browser.execute(() => document.querySelectorAll('[data-testid="replace-sidecar"]').length);
    assert.equal(actions, one.name === "no permission" || one.name === "not a text file" ? 0 : 1);
  }

  function assertBytes(one: Case, essay: string, stem = "a"): void {
    chmodSync(at(`${stem}.essaydown.json`), 0o600);
    assert.deepEqual(readFileSync(at(`${stem}.essaydown.json`)), one.bytes);
    assert.equal(readFileSync(at(`${stem}.md`), "utf8"), essay);
  }

  /** A close request, as close.spec.ts makes one, and the window gone. */
  async function closeWindow(): Promise<void> {
    // Started from a timer: on the embedded leg the server is in the app, and the close ends both.
    await browser.execute(() => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      setTimeout(() => {
        void invoke("plugin:event|emit_to", {
          target: { kind: "Window", label: "main" },
          event: "tauri://close-requested",
          payload: null,
        });
      }, 50);
    });
    await browser.waitUntil(async () => (await browser.getWindowHandles().catch(() => [])).length === 0, {
      timeout: 10000,
      interval: 50,
      timeoutMsg: "the window was not destroyed after close-requested",
    });
  }

  for (const one of CASES) {
    it(`${one.name}: announced at a click and at launch, and no file changes`, async function () {
      this.timeout(60000);
      put(one);
      if (one.mode === 0 && readableAnyway()) {
        console.log("skipped: this user can read a file whose mode is 000, so there is no such case here");
        this.skip();
      }
      const before = facts();
      await launchOn("b.md");
      assert.equal(await textOf("sidecar-unread"), null, "a missing sidecar was announced");
      await open("a.md");
      await assertAnnounced(one);
      assert.deepEqual(facts(), before);

      await open("b.md");
      await waitForText("sidecar-unread", (text) => text === null, "the message outlived its essay");
      await open("a.md");
      await assertAnnounced(one);
      assert.deepEqual(facts(), before);

      await launchOn("a.md");
      await assertAnnounced(one);
      // Longer than the autosave's delay: nothing was scheduled either.
      await browser.pause(800);
      assert.deepEqual(facts(), before);
      // On the embedded leg the app is the WebDriver server, so only the last test can close it.
      if (driverProvider === "external") {
        await closeWindow();
        assert.deepEqual(facts(), before);
        await browser.reloadSession();
      }
      assertBytes(one, ESSAY);
    });
  }

  it("a good sidecar shows no message", async () => {
    put({ ...CASES[0], bytes: Buffer.from('{"version":1,"topicQuestion":"Theirs?"}\n') as (typeof CASES)[0]["bytes"] });
    await launchOn("a.md");
    await waitForText("editor", (text) => text === "Hello", "the essay's text is not on screen");
    assert.equal(await textOf("error"), null);
  });

  it("no permission, a question added: said once, the switch waits; readable again, both are kept", async function () {
    this.timeout(60000);
    const one = CASES[3];
    put(one);
    if (readableAnyway()) {
      console.log("skipped: this user can read a file whose mode is 000, so there is no such case here");
      this.skip();
    }
    const [, sidecar] = facts();
    await launchOn("a.md");
    await assertAnnounced(one);
    await clickCentreOf('[data-testid="mode-outline"]');
    await waitForText("outline-panel", (text) => text !== null, "the Outline never opened");
    await clickCentreOf('[data-testid="topic-question"]');
    await typeText('[data-testid="topic-question"]', "Mine?");
    await browser.keys(["Enter"]);
    const refused = await waitForText("error", (text) => text?.includes("are not saved") === true, "the save was not refused");
    assert.equal(refused.split("you added since opening the essay are not saved").length, 2, `said more than once: ${refused}`);
    assert.ok(refused.includes(one.words), refused);
    await clickCentreOf('[data-testid="tree-entry:b.md"]');
    await waitForText("switch-waits", (text) => text?.startsWith("Not switched") === true, "the switch was not held");
    assert.equal(facts()[1], sidecar);

    chmodSync(at("a.essaydown.json"), 0o600);
    await clickCentreOf('[data-testid="tree-entry:b.md"]');
    await waitForText("sidecar-refused", (text) => text?.includes("can be read now") === true, "the readable file was not announced");
    assert.equal(await textOf("current-file"), "a.md");
    assertBytes(one, ESSAY);
    await clickCentreOf('[data-testid="replace-sidecar"]');
    await waitForText("confirm-replace-sidecar", (text) => text !== null, "the dialog never opened");
    await clickCentreOf('[data-testid="replace-sidecar-confirm"]');
    await waitForText("error", (text) => text === null, "the message stayed after the replacement");
    assert.deepEqual(readFileSync(at("a.essaydown.copy-1.json")), one.bytes);
    assert.equal(JSON.parse(readFileSync(at("a.essaydown.json"), "utf8")).topicQuestion, "Mine?");
    await open("b.md");
    assert.equal(readFileSync(at("a.md"), "utf8"), ESSAY);
  });

  it("no permission: the essay is edited, saved, switched away from, renamed and closed; the file is left as it is", async function () {
    this.timeout(60000);
    const one = CASES[3];
    put(one);
    if (readableAnyway()) {
      console.log("skipped: this user can read a file whose mode is 000, so there is no such case here");
      this.skip();
    }
    const [, sidecar] = facts();
    await launchOn("a.md");
    await assertAnnounced(one);
    // The page ends above the message: it covers no part of the essay's pane.
    const gap = await browser.execute(() => {
      const bottom = document.querySelector('[data-testid="main"]')?.getBoundingClientRect().bottom ?? Infinity;
      return (document.querySelector('[data-testid="error"]')?.getBoundingClientRect().top ?? -Infinity) - bottom;
    });
    assert.ok(gap >= 0, `the message covers ${-gap} px of the essay's pane`);

    await caretToEndOf(EDITOR, `${EDITOR} p`);
    await typeText(EDITOR, "X");
    await browser.waitUntil(async () => readFileSync(at("a.md"), "utf8") === "HelloX\n", {
      timeout: 10000,
      interval: 50,
      timeoutMsg: "the edit was never saved",
    });
    await open("b.md");
    await open("a.md");
    await waitForText("sidecar-unread", (text) => text?.includes(one.words) === true, "the message did not come back");
    assert.equal(facts()[1], sidecar);

    await clickCentreOf('[data-testid="tree-entry:a.md"]');
    await browser.keys(["F2"]);
    await waitForText("rename-input", (text) => text !== null, "the rename field never opened");
    await setRenameField("c.md");
    await browser.keys(["Enter"]);
    await waitForText("current-file", (text) => text === "c.md", "the rename did not go through");
    await waitForText("sidecar-unread", (text) => text?.includes("c.essaydown.json") === true, "the message names the old file");
    assert.equal(statSync(at("c.essaydown.json")).mode & 0o777, 0);

    await closeWindow();
    assert.equal(statSync(at("c.essaydown.json")).mode & 0o777, 0);
    assertBytes(one, "HelloX\n", "c");
    // As close.spec.ts: the external leg relaunches; the embedded leg has no session left to end.
    if (driverProvider === "external") await browser.reloadSession();
    else (browser as unknown as { sessionId: string | undefined }).sessionId = undefined;
  });
});
