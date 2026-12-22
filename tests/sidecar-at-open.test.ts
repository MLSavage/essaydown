import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "../packages/core/src/parse.js";
import { applySetQuestion, applySetTopicQuestion } from "../packages/core/src/outline.js";
import { emptySidecar, parseSidecar, SIDECAR_VERSION, type Sidecar } from "../packages/core/src/sidecar.js";
import type { DocumentStore } from "../packages/editor/src/index.js";
import { decideClose } from "../apps/desktop/src/workspace/close-guard.js";
import { createPaneSync, loadDocument, storeFor, type PaneSync } from "../apps/desktop/src/workspace/DocumentPane.js";
import SidecarRescue from "../apps/desktop/src/workspace/SidecarRescue.js";
import { renameFailure, type SidecarNotice, type SidecarRefusal } from "../apps/desktop/src/workspace/sidecar-sync.js";
import { Panel, textOf } from "./panel-harness.js";

/**
 * Task 6.20: an essay opens beside a `<name>.essaydown.json` the app cannot read, says so at once,
 * and never writes that file by itself. The production load and save path over an in-memory disk;
 * the two callers in App.tsx and the real bytes and modes are e2e/shell/test/sidecar-at-open.spec.ts.
 */

const ipc = vi.hoisted(() => ({
  files: new Map<string, string>(),
  /** Files whose read rejects with this kind; their bytes in `files` are what must not change. */
  unreadable: new Map<string, string>(),
  log: [] as string[],
  /** Runs inside a command's next call, before it acts. */
  during: new Map<string, () => void>(),
}));

vi.mock("../apps/desktop/node_modules/@tauri-apps/api/core.js", () => ({
  invoke: async (command: string, args: { path: string; contents: string; expected: string }) => {
    ipc.log.push(command);
    await Promise.resolve();
    ipc.during.get(command)?.();
    ipc.during.delete(command);
    const { files, unreadable } = ipc;
    switch (command) {
      case "read_doc":
        return files.get(args.path);
      case "read_sidecar":
        if (unreadable.has(args.path)) throw unreadable.get(args.path);
        return files.get(args.path) ?? null;
      case "write_doc":
      case "write_sidecar":
        files.set(args.path, args.contents);
        return null;
      case "set_sidecar_aside": {
        const bytes = files.get(args.path);
        if (bytes === undefined) throw "Io:NotFound";
        if (bytes !== args.expected) throw "ChangedOnDisk";
        files.set(COPY, bytes);
        files.set(args.path, args.contents);
        return COPY;
      }
      default:
        throw new Error(`unexpected command ${command}`);
    }
  },
}));
vi.mock("../apps/desktop/node_modules/@tauri-apps/api/event.js", () => ({ listen: async () => () => {} }));

const DOC = "drafts/essay.md";
const SIDECAR = "drafts/essay.essaydown.json";
const COPY = "drafts/essay.essaydown.copy-1.json";
const NEW_DOC = "drafts/new.md";
const NEW_SIDECAR = "drafts/new.essaydown.json";
const ESSAY = "# Title\n\nAlpha.\n";
const EDITED = "# Title\n\nAlpha. Beta.\n";
const GOOD = `${JSON.stringify({ ...emptySidecar(), topicQuestion: "Theirs?" })}\n`;

interface Case {
  readonly name: string;
  readonly raw: string;
  /** The kind `read_sidecar` rejects with; absent when the text is read and rejected. */
  readonly error?: string;
  /** Words only this case's message has. */
  readonly words: string;
}

const TEXT_CASES: readonly Case[] = [
  { name: "damaged", raw: '{"version":1,,', words: "is damaged" },
  { name: "wrong format", raw: "[]", words: "does not have the contents Essay Down expects" },
  { name: "newer version", raw: `{"version":${SIDECAR_VERSION + 1}}`, words: "made by a newer version" },
];
const NO_TEXT_CASES: readonly Case[] = [
  { name: "no permission", raw: "secret", error: "Io:PermissionDenied", words: "does not have permission" },
  { name: "not a text file", raw: "\u0000binary", error: "Io:InvalidData", words: "is not a text file" },
  { name: "another read failure", raw: "?", error: "Io:IsADirectory", words: "could not be read (Io:IsADirectory)" },
];
const CASES = [...TEXT_CASES, ...NO_TEXT_CASES];

interface Pane {
  readonly sync: PaneSync;
  store(): DocumentStore;
  refusal: SidecarRefusal | null;
  notice: SidecarNotice | null;
  readonly errors: string[];
}

function put(one: Pick<Case, "raw" | "error"> | null, path = SIDECAR): void {
  ipc.files.delete(path);
  ipc.unreadable.delete(path);
  if (one === null) return;
  ipc.files.set(path, one.raw);
  if (one.error !== undefined) ipc.unreadable.set(path, one.error);
}

async function openPane(markdown = ESSAY): Promise<Pane> {
  ipc.files.set(DOC, markdown);
  const initial = await loadDocument(DOC);
  let store = storeFor(initial.text, initial.sidecar);
  let path = DOC;
  const seen: Omit<Pane, "sync" | "store"> = { refusal: null, notice: null, errors: [] };
  const sync = createPaneSync(initial, {
    store: () => store,
    path: () => path,
    moved: (next) => (path = next),
    replaced: (next) => {
      store = next;
      subscribe();
    },
    banner: () => {},
    knownChanged: () => {},
    error: (message) => seen.errors.push(message),
    refused: (refusal) => (seen.refusal = refusal),
    unread: (notice) => (seen.notice = notice),
  });
  const subscribe = (): void => {
    const own = store;
    own.subscribe((state, previous) => {
      if (store === own) sync.storeChanged(state, previous);
    });
  };
  subscribe();
  return Object.assign(seen, { sync, store: () => store });
}

/** The essay's text alone, as typing changes it. */
function type(pane: Pane, markdown = EDITED): void {
  const state = pane.store().getState();
  state.commit(parse(markdown), state.document.sidecar);
}

/** A section's question, through the Outline's own mutation; "" takes it back. */
const ask = (pane: Pane, question = "Mine?"): void =>
  pane.store().getState().dispatch((state) => applySetQuestion(state, 0, question));

const move = async (): Promise<void> => {
  for (const [from, to] of [
    [DOC, NEW_DOC],
    [SIDECAR, NEW_SIDECAR],
  ]) {
    const bytes = ipc.files.get(from);
    const error = ipc.unreadable.get(from);
    if (bytes !== undefined) put({ raw: bytes, error }, to);
    put(null, from);
  }
};

const saved = (path = SIDECAR): Sidecar => parseSidecar(JSON.parse(ipc.files.get(path) ?? "null"));
const writes = (): string[] => ipc.log.filter((command) => !command.startsWith("read_"));

beforeEach(() => {
  ipc.files.clear();
  ipc.unreadable.clear();
  ipc.log.length = 0;
  ipc.during.clear();
});

describe("at open", () => {
  it.each(CASES)("$name: the essay opens, with this case's message and no other's, and nothing is written", async (one) => {
    put(one);
    const pane = await openPane();
    expect(pane.store().getState().document.root).toEqual(parse(ESSAY));
    const message = pane.notice?.message ?? "";
    for (const other of CASES) expect(message.includes(other.words), other.name).toBe(other === one);
    for (const part of [SIDECAR, "The essay is open and is not affected", "are in that file and are not shown", "The file was not changed", "To see them, "]) {
      expect(message).toContain(part);
    }
    expect(message.includes("with the newer Essay Down")).toBe(one.name === "newer version");
    expect(await pane.sync.flush()).toBe("clean");
    expect(pane.errors).toEqual([]);
    expect(writes()).toEqual([]);
    expect(ipc.files.get(DOC)).toBe(ESSAY);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);
  });

  it.each([
    ["a good file", { raw: GOOD }],
    ["no file", null],
  ])("%s: no message", async (_name, one) => {
    put(one);
    const pane = await openPane();
    expect(pane.notice).toBeNull();
    expect(pane.refusal).toBeNull();
  });

  it.each([
    ["a version that is text", `{"version":"${SIDECAR_VERSION + 1}"}`],
    ["a version that is no integer", `{"version":${SIDECAR_VERSION + 0.5}}`],
    ["an older version", `{"version":${SIDECAR_VERSION - 1}}`],
    ["no version", "{}"],
    ["null", "null"],
    ["this version with a wrong list", `{"version":${SIDECAR_VERSION},"headings":1}`],
  ])("%s is a wrong format, not a newer version", async (_name, raw) => {
    put({ raw });
    expect((await openPane()).notice?.message).toContain(TEXT_CASES[1].words);
  });

  it.each(TEXT_CASES)("$name: 6.12's action stands beside the message, before any save", async (one) => {
    put(one);
    const pane = await openPane();
    const refusal = pane.notice?.refusal as SidecarRefusal;
    expect(refusal).toMatchObject({ path: SIDECAR, raw: one.raw, held: false });
    const panel = new Panel(SidecarRescue as never, { refusal, atOpen: true, docPath: DOC, onReplace: () => {} });
    expect(panel.all("sidecar-refused")).toEqual([]);
    panel.fire(panel.all("replace-sidecar")[0], "onClick");
    expect(textOf(panel.all("confirm-replace-sidecar")[0])).toContain("could not read this file when it opened the essay");
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(true);
    expect(ipc.files.get(COPY)).toBe(one.raw);
    expect(ipc.files.get(DOC)).toBe(ESSAY);
    expect(pane.notice).toBeNull();
    ask(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect(saved().headings).toHaveLength(1);
  });

  it.each(NO_TEXT_CASES)("$name: there is no action", async (one) => {
    put(one);
    expect((await openPane()).notice?.refusal).toBeNull();
  });
});

describe.each(NO_TEXT_CASES)("no text, $name", (one) => {
  it("edited, nothing added: save, switch and close go through, the file stays and so does the message", async () => {
    put(one);
    const pane = await openPane();
    const { notice } = pane;
    type(pane);
    const result = await pane.sync.flush();
    expect(result).toBe("saved");
    expect(decideClose(result)).toEqual({ action: "destroy" });
    expect(pane.notice).toEqual(notice);
    expect(pane.errors).toEqual([]);
    expect(writes()).toEqual(["write_doc"]);
    expect(ipc.files.get(DOC)).toBe(EDITED);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);
  });

  it("edited, nothing added: a rename moves both, and the message names the new file", async () => {
    put(one);
    const pane = await openPane();
    type(pane);
    expect(await pane.sync.rename(NEW_DOC, move)).toEqual({ moved: true, result: "clean" });
    expect(ipc.files.get(NEW_DOC)).toBe(EDITED);
    expect(ipc.files.get(NEW_SIDECAR)).toBe(one.raw);
    expect(pane.notice?.message).toContain(NEW_SIDECAR);
    expect(pane.notice?.message).not.toContain(SIDECAR);
  });

  it("a question added: save, switch, close and rename are refused, and the message says what is not saved", async () => {
    put(one);
    const pane = await openPane();
    type(pane);
    ask(pane);
    const result = await pane.sync.flush();
    expect(result).toBe("failed");
    expect(decideClose(result).action).toBe("stay");
    const message = pane.notice?.message ?? "";
    for (const part of [SIDECAR, one.words, "you added since opening the essay are not saved", "To save them, "]) {
      expect(message).toContain(part);
    }
    expect(pane.errors.at(-1)).toBe(message);
    expect(pane.refusal).toBeNull();
    const moving = vi.fn(move);
    expect(await pane.sync.rename(NEW_DOC, moving)).toEqual({ moved: false, result: "failed" });
    expect(moving).not.toHaveBeenCalled();
    expect(pane.store().getState().document.sidecar.headings).toHaveLength(1);
    expect(ipc.files.get(DOC)).toBe(EDITED);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);
  });

  it("a question added and taken back: the next save goes through, and the message at open returns", async () => {
    put(one);
    const pane = await openPane();
    const { notice } = pane;
    ask(pane);
    expect(await pane.sync.flush()).toBe("failed");
    ask(pane, "");
    expect(await pane.sync.flush()).toBe("saved");
    expect(pane.notice).toEqual(notice);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);
  });
});

describe.each(TEXT_CASES)("text the app rejects, $name", (one) => {
  it.each([false, true])("edited, question added %s: refused as in 6.12, and replacing lets everything through", async (added) => {
    put(one);
    const pane = await openPane();
    const { notice } = pane;
    type(pane);
    if (added) ask(pane);
    const result = await pane.sync.flush();
    expect(result).toBe("failed");
    expect(decideClose(result).action).toBe("stay");
    expect(pane.refusal).toMatchObject({ path: SIDECAR, raw: one.raw, held: false });
    expect(pane.refusal?.message).toContain(`${SIDECAR} was not saved`);
    expect(pane.notice).toEqual(notice);
    const moving = vi.fn(move);
    expect(await pane.sync.rename(NEW_DOC, moving)).toEqual({ moved: false, result: "failed" });
    expect(moving).not.toHaveBeenCalled();
    expect(ipc.files.get(DOC)).toBe(EDITED);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);

    expect((await pane.sync.replaceSidecar(pane.refusal as SidecarRefusal)).replaced).toBe(true);
    expect(pane.notice).toBeNull();
    expect(await pane.sync.rename(NEW_DOC, move)).toEqual({ moved: true, result: "clean" });
    expect(await pane.sync.flush()).toBe("clean");
    expect(saved(NEW_SIDECAR).headings).toHaveLength(added ? 1 : 0);
    expect(ipc.files.get(COPY)).toBe(one.raw);
  });

  it("not edited: a rename moves both, and the action is about the new name", async () => {
    put(one);
    const pane = await openPane();
    expect(await pane.sync.rename(NEW_DOC, move)).toEqual({ moved: true, result: "clean" });
    expect(ipc.files.get(NEW_SIDECAR)).toBe(one.raw);
    expect(pane.notice?.refusal?.path).toBe(NEW_SIDECAR);
  });

  it("the refused save's own words, with the message at open under them", async () => {
    put(one);
    const pane = await openPane();
    type(pane);
    await pane.sync.flush();
    const note = pane.notice?.message;
    const panel = new Panel(SidecarRescue as never, { refusal: pane.refusal, note, docPath: DOC, onReplace: () => {} });
    expect(textOf(panel.all("sidecar-refused")[0])).toContain(pane.refusal?.message);
    expect(textOf(panel.all("sidecar-unread")[0])).toBe(note);
    expect(panel.all("replace-sidecar")).toHaveLength(1);
  });

  it("no text any more, nothing added: a save goes through and the message gives today's reason", async () => {
    put(one);
    const pane = await openPane();
    put({ raw: one.raw, error: "Io:PermissionDenied" });
    type(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect(pane.notice?.message).toContain(NO_TEXT_CASES[0].words);
    expect(ipc.files.get(SIDECAR)).toBe(one.raw);
  });
});

describe.each([TEXT_CASES[0], NO_TEXT_CASES[0]])("readable later, $name at open", (one) => {
  it("nothing added: the save goes through, the file is left alone and the message says to open the essay again", async () => {
    put(one);
    const pane = await openPane();
    put({ raw: GOOD });
    type(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect(pane.notice?.message).toContain("can be read now");
    expect(pane.notice?.message).toContain("Open the essay again");
    // Undo and a further save cannot put the sidecar the essay opened with over the file.
    pane.store().getState().undo();
    expect(await pane.sync.flush()).toBe("saved");
    expect(ipc.files.get(SIDECAR)).toBe(GOOD);
    expect((await loadDocument(DOC)).sidecar.topicQuestion).toBe("Theirs?");
  });

  it("a question added: refused, both kept, and 6.12's action writes the user's beside a copy", async () => {
    put(one);
    const pane = await openPane();
    ask(pane);
    put({ raw: GOOD });
    expect(await pane.sync.flush()).toBe("failed");
    expect(pane.refusal).toMatchObject({ raw: GOOD, held: false });
    expect(pane.refusal?.message).toBe(pane.notice?.message);
    expect(pane.refusal?.message).toContain("you added since opening the essay are not saved");
    expect(ipc.files.get(SIDECAR)).toBe(GOOD);
    expect(pane.store().getState().document.sidecar.headings).toHaveLength(1);
    expect((await pane.sync.replaceSidecar(pane.refusal as SidecarRefusal)).replaced).toBe(true);
    expect(ipc.files.get(COPY)).toBe(GOOD);
    expect(saved().headings).toHaveLength(1);
    expect(pane.notice).toBeNull();
    // The second save and a reload still have it (DECISIONS U5).
    type(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect((await loadDocument(DOC)).sidecar.headings).toHaveLength(1);
  });

  it("a question added while the save is writing the essay is not dropped", async () => {
    put(one);
    const pane = await openPane();
    put({ raw: GOOD });
    type(pane);
    ipc.during.set("write_doc", () => ask(pane));
    expect(await pane.sync.flush()).toBe("failed");
    expect(pane.refusal?.raw).toBe(GOOD);
    expect(ipc.files.get(SIDECAR)).toBe(GOOD);
  });

  it("the file gone: an ordinary save makes a new one, and the message goes", async () => {
    put(one);
    const pane = await openPane();
    put(null);
    ask(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect(saved().headings).toHaveLength(1);
    expect(pane.notice).toBeNull();
  });
});

describe("no text at open", () => {
  it("text the app rejects later: nothing added saves, with the action; an added question is refused", async () => {
    put(NO_TEXT_CASES[0]);
    const pane = await openPane();
    put(TEXT_CASES[0]);
    type(pane);
    expect(await pane.sync.flush()).toBe("saved");
    expect(pane.notice?.refusal?.raw).toBe(TEXT_CASES[0].raw);
    ask(pane);
    expect(await pane.sync.flush()).toBe("failed");
    expect(pane.refusal?.raw).toBe(TEXT_CASES[0].raw);
    expect(ipc.files.get(SIDECAR)).toBe(TEXT_CASES[0].raw);
  });

  it("Reload drops the essay's edit and not the added question: a switch is still refused, until it is saved", async () => {
    put(NO_TEXT_CASES[0]);
    const pane = await openPane();
    ask(pane);
    expect(await pane.sync.flush()).toBe("failed");
    await pane.sync.sync.reload();
    expect(pane.sync.sync.dirty).toBe(false);
    expect(await pane.sync.flush()).toBe("failed");
    put(null);
    expect(await pane.sync.flush()).toBe("saved");
    expect(saved().headings).toHaveLength(1);
  });
});

describe("what counts as added", () => {
  const FRONT = "---\ntitle: One\nquestion: Why?\n---\n\nAlpha.\n";

  it("the essay's own front matter does not, at open, after it is edited, or after a reload of other text", async () => {
    put(NO_TEXT_CASES[0]);
    const pane = await openPane(FRONT);
    expect(pane.store().getState().document.sidecar.topicQuestion).toBe("Why?");
    type(pane, FRONT.replace("Why?", "How?").replace("One", "Two"));
    expect(await pane.sync.flush()).toBe("saved");
    ipc.files.set(DOC, FRONT);
    await pane.sync.sync.reload();
    type(pane, "Alpha.\n");
    expect(await pane.sync.flush()).toBe("saved");
  });

  it("front matter that came with a reload does not", async () => {
    put(NO_TEXT_CASES[0]);
    const pane = await openPane("Alpha.\n");
    ipc.files.set(DOC, FRONT);
    await pane.sync.sync.reload();
    expect(pane.store().getState().document.sidecar.topicQuestion).toBe("Why?");
    type(pane, FRONT.replace("Why?", "How?"));
    expect(await pane.sync.flush()).toBe("saved");
  });

  it("a topic question the essay cannot hold does, and one its front matter holds does not", async () => {
    put(NO_TEXT_CASES[0]);
    const without = await openPane();
    without.store().getState().dispatch((state) => applySetTopicQuestion(state, "Mine?"));
    expect(await without.sync.flush()).toBe("failed");
    const within = await openPane(FRONT);
    within.store().getState().dispatch((state) => applySetTopicQuestion(state, "Mine?"));
    expect(await within.sync.flush()).toBe("saved");
    expect(ipc.files.get(DOC)).toContain("Mine?");
  });
});

describe("the action at open, when the file changed since", () => {
  it.each([
    ["to other text the app rejects", TEXT_CASES[2], TEXT_CASES[2].words],
    ["to a file with no text", NO_TEXT_CASES[0], NO_TEXT_CASES[0].words],
    ["to a good file", { raw: GOOD }, "can be read now"],
    ["and is gone", null, null],
  ])("%s: not replaced, the essay is not written, and the message is about the file there now", async (_name, now, words) => {
    put(TEXT_CASES[0]);
    const pane = await openPane();
    const refusal = pane.notice?.refusal as SidecarRefusal;
    put(now);
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(false);
    expect(writes()).toEqual(["set_sidecar_aside"]);
    expect(ipc.files.get(SIDECAR)).toBe(now?.raw);
    if (words === null) expect(pane.notice).toBeNull();
    else expect(pane.notice?.message).toContain(words);
  });
});

it.each([
  ["Io:PermissionDenied", "not allowed to change its folder"],
  ["Io:AlreadyExists", "already exists"],
  ["PathOutsideWorkspace", "outside the open folder"],
  ["Io:Other", "Io:Other"],
])("a rename that fails with %s says why", (code, words) => {
  expect(renameFailure(DOC, code)).toContain(DOC);
  expect(renameFailure(DOC, code)).toContain(words);
});
