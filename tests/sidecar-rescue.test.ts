import { beforeEach, describe, expect, it, vi } from "vitest";
import { format } from "../packages/core/src/format.js";
import { parse } from "../packages/core/src/parse.js";
import { emptySidecar, parseSidecar, type Sidecar } from "../packages/core/src/sidecar.js";
import { bindCodeMirror, type BoundSourceView, type DocumentStore } from "../packages/editor/src/index.js";
import { decideClose } from "../apps/desktop/src/workspace/close-guard.js";
import { createDocumentSync } from "../apps/desktop/src/workspace/document-sync.js";
import {
  createPaneSync,
  loadDocument,
  storeFor,
  type PaneSync,
  type SidecarReplacement,
} from "../apps/desktop/src/workspace/DocumentPane.js";
import { sidecarCopyPathFor, sidecarPathFor } from "../apps/desktop/src/workspace/paths.js";
import SidecarRescue from "../apps/desktop/src/workspace/SidecarRescue.js";
import type { SidecarRefusal } from "../apps/desktop/src/workspace/sidecar-sync.js";
import { Panel, textOf } from "./panel-harness.js";

/**
 * Task 6.12: the way out when `<name>.essaydown.json` cannot be read. The production save path and
 * the production error and dialog, over an in-memory disk; `set_sidecar_aside` is modelled by the
 * rules its Rust tests assert (workspace.rs).
 */

const ipc = vi.hoisted(() => ({
  files: new Map<string, string>(),
  /** Every command, in order. */
  log: [] as string[],
  /** A command's next call rejects with this. */
  fail: new Map<string, string>(),
  /** Runs inside a command's next call, before it acts. */
  during: new Map<string, () => void>(),
}));

vi.mock("../apps/desktop/node_modules/@tauri-apps/api/core.js", () => ({
  invoke: async (command: string, args: { path: string; contents: string; expected: string }) => {
    ipc.log.push(command);
    await Promise.resolve();
    ipc.during.get(command)?.();
    ipc.during.delete(command);
    const failure = ipc.fail.get(command);
    // Tauri rejects with the serialised error itself, a string.
    if (failure !== undefined) throw failure;
    const { files } = ipc;
    switch (command) {
      case "read_doc":
        return files.get(args.path);
      case "read_sidecar":
        return files.get(args.path) ?? null;
      case "write_doc":
      case "write_sidecar":
        files.set(args.path, args.contents);
        return null;
      case "set_sidecar_aside": {
        const bytes = files.get(args.path);
        if (bytes === undefined) throw "Io:NotFound";
        if (bytes !== args.expected) throw "ChangedOnDisk";
        let n = 1;
        const name = (): string => args.path.replace(/\.essaydown\.json$/, `.essaydown.copy-${n}.json`);
        while (files.has(name())) n += 1;
        files.set(name(), bytes);
        files.set(args.path, args.contents);
        return name();
      }
      default:
        throw new Error(`unexpected command ${command}`);
    }
  },
}));
vi.mock("../apps/desktop/node_modules/@tauri-apps/api/event.js", () => ({ listen: async () => () => {} }));

const DOC = "drafts/essay.md";
const SIDECAR = sidecarPathFor(DOC);
const COPY = "drafts/essay.essaydown.copy-1.json";
const DAMAGED = '{"version":1,"title":"Theirs",,';
const OTHER_VERSION = '{"version":2,"title":"Theirs"}';
const text = (sidecar: Sidecar): string => `${JSON.stringify(sidecar, null, 2)}\n`;
const GOOD = text({ ...emptySidecar(), topicQuestion: "Loaded?" });

interface Pane {
  readonly sync: PaneSync;
  store(): DocumentStore;
  refusal: SidecarRefusal | null;
  readonly errors: string[];
}

async function openPane(sidecarRaw: string | null, markdown = "Alpha.\n"): Promise<Pane> {
  ipc.files.set(DOC, markdown);
  if (sidecarRaw !== null) ipc.files.set(SIDECAR, sidecarRaw);
  const initial = await loadDocument(DOC);
  let store = storeFor(initial.text, initial.sidecar);
  let path = DOC;
  const subscribe = (): void => {
    const own = store;
    own.subscribe((state, previous) => {
      if (store === own) pane.sync.storeChanged(state, previous);
    });
  };
  const pane: Pane = {
    sync: createPaneSync(initial, {
      store: () => store,
      path: () => path,
      moved: (next) => (path = next),
      replaced: (next) => {
        store = next;
        subscribe();
      },
      banner: () => {},
      knownChanged: () => {},
      error: (message) => pane.errors.push(message),
      refused: (refusal) => (pane.refusal = refusal),
    }),
    store: () => store,
    refusal: null,
    errors: [],
  };
  subscribe();
  return pane;
}

/** An edit of the essay and of the sidecar, as the editor and the Outline make them. */
function edit(pane: Pane, markdown = "Alpha. Beta.\n", topicQuestion = "Mine?"): void {
  const state = pane.store().getState();
  state.commit(parse(markdown), { ...state.document.sidecar, topicQuestion });
}

/** The pane after a save the sidecar's bytes refused. */
async function refused(opened: string | null, onDisk: string): Promise<{ pane: Pane; refusal: SidecarRefusal }> {
  const pane = await openPane(opened);
  edit(pane);
  ipc.files.set(SIDECAR, onDisk);
  expect(await pane.sync.flush()).toBe("failed");
  if (pane.refusal === null) throw new Error("the save was not refused");
  return { pane, refusal: pane.refusal };
}

/** The error and its dialog, as App.tsx mounts them; `done` holds what each confirmation started. */
function rescue(pane: Pane, refusal: SidecarRefusal): { panel: Panel; done: Promise<SidecarReplacement>[] } {
  const done: Promise<SidecarReplacement>[] = [];
  const onReplace = (confirmed: SidecarRefusal): void => void done.push(pane.sync.replaceSidecar(confirmed));
  return { panel: new Panel(SidecarRescue as never, { refusal, docPath: DOC, onReplace }), done };
}

const click = (panel: Panel, testid: string): void => panel.fire(panel.all(testid)[0], "onClick");
const dialogText = (panel: Panel): string => textOf(panel.all("confirm-replace-sidecar")[0]);
const onDisk = (path = SIDECAR): Sidecar => parseSidecar(JSON.parse(ipc.files.get(path) ?? "null"));

beforeEach(() => {
  ipc.files.clear();
  ipc.log.length = 0;
  ipc.fail.clear();
  ipc.during.clear();
});

describe("the action beside the error", () => {
  it("is offered with the refused save, names the file, and starts nothing by itself", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    expect(refusal).toMatchObject({ path: SIDECAR, raw: DAMAGED, problem: "damaged", held: true });
    expect(pane.errors.at(-1)).toBe(refusal.message);
    expect(ipc.log).not.toContain("set_sidecar_aside");
    const { panel, done } = rescue(pane, refusal);
    expect(textOf(panel.all("sidecar-refused")[0])).toContain(refusal.message);
    expect(panel.all("confirm-replace-sidecar")).toEqual([]);
    const calls = ipc.log.length;
    click(panel, "replace-sidecar");
    expect(panel.all("confirm-replace-sidecar")).toHaveLength(1);
    expect(done).toEqual([]);
    expect(ipc.log).toHaveLength(calls);
  });

  it("Cancel makes no command call and changes no byte in memory or on disk", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const { panel, done } = rescue(pane, refusal);
    const before = { files: new Map(ipc.files), calls: ipc.log.length, document: pane.store().getState().document };
    click(panel, "replace-sidecar");
    click(panel, "replace-sidecar-cancel");
    expect(panel.all("confirm-replace-sidecar")).toEqual([]);
    await Promise.resolve();
    expect(done).toEqual([]);
    expect(ipc.log).toHaveLength(before.calls);
    expect(ipc.files).toEqual(before.files);
    expect(pane.store().getState().document).toBe(before.document);
    expect(pane.refusal).toBe(refusal);
    expect(pane.sync.sync.dirty).toBe(true);
  });

  it("confirming makes the copy, saves the app's own sidecar, and calls nothing that touches the essay", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const essay = ipc.files.get(DOC);
    const { panel, done } = rescue(pane, refusal);
    click(panel, "replace-sidecar");
    const calls = ipc.log.length;
    click(panel, "replace-sidecar-confirm");
    expect(panel.all("confirm-replace-sidecar")).toEqual([]);
    expect(done).toHaveLength(1);
    const outcome = await done[0];
    expect(outcome.replaced).toBe(true);
    expect(outcome.message).toContain(COPY);
    expect(ipc.log.slice(calls)).toEqual(["set_sidecar_aside"]);
    expect(ipc.files.get(COPY)).toBe(DAMAGED);
    expect(onDisk().topicQuestion).toBe("Mine?");
    expect(ipc.files.get(DOC)).toBe(essay);
    expect(pane.refusal).toBeNull();
  });

  it("asks about the bytes the dialog was opened on, even when a later save finds others", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const confirmed: SidecarRefusal[] = [];
    const props = { refusal, docPath: DOC, onReplace: (one: SidecarRefusal) => void confirmed.push(one) };
    const panel = new Panel(SidecarRescue as never, props);
    click(panel, "replace-sidecar");
    ipc.files.set(SIDECAR, OTHER_VERSION);
    await pane.sync.flush();
    props.refusal = pane.refusal as SidecarRefusal;
    panel.render();
    expect(props.refusal.raw).toBe(OTHER_VERSION);
    expect(dialogText(panel)).toContain(`${SIDECAR} is damaged.`);
    click(panel, "replace-sidecar-confirm");
    expect(confirmed).toEqual([refusal]);
  });
});

describe("the dialog's words", () => {
  const HELD = "What may be lost: only what another program added to that file.";
  const UNREAD =
    "Earlier questions, rewrites, saved variants and unplaced notes are only in";
  const OTHER = "this version of Essay Down cannot read";
  const cases = [
    { name: "damaged while open", opened: GOOD, raw: DAMAGED, says: HELD, never: UNREAD, damaged: true },
    { name: "damaged while open, no file at open", opened: null, raw: DAMAGED, says: HELD, never: UNREAD, damaged: true },
    { name: "damaged when opened", opened: DAMAGED, raw: DAMAGED, says: UNREAD, never: HELD, damaged: true },
    { name: "other version while open", opened: GOOD, raw: OTHER_VERSION, says: HELD, never: UNREAD, damaged: false },
    { name: "other version when opened", opened: OTHER_VERSION, raw: OTHER_VERSION, says: UNREAD, never: HELD, damaged: false },
    { name: "other shape", opened: GOOD, raw: "[]", says: HELD, never: UNREAD, damaged: false },
  ];

  it.each(cases)("$name", async ({ opened, raw, says, never, damaged }) => {
    const { pane, refusal } = await refused(opened, raw);
    const { panel } = rescue(pane, refusal);
    click(panel, "replace-sidecar");
    const words = dialogText(panel);
    expect(words).toContain(says);
    expect(words).not.toContain(never);
    for (const name of [SIDECAR, COPY, DOC]) expect(words).toContain(name);
    const everything = textOf(panel.all("sidecar-refused")[0]);
    if (damaged) {
      expect(words).toContain(`${SIDECAR} is damaged.`);
      expect(everything).not.toContain(OTHER);
    } else {
      expect(words).toContain(OTHER);
      expect(everything).not.toMatch(/damaged/i);
    }
  });

  it("the copy's name is the command's first and never a sidecar's", () => {
    expect(sidecarCopyPathFor(SIDECAR)).toBe(COPY);
    expect(COPY.endsWith(".essaydown.json")).toBe(false);
  });

  it("a file unread at open and repaired since is one the app holds, when it is damaged again", async () => {
    const { pane, refusal } = await refused(DAMAGED, DAMAGED);
    expect(refusal.held).toBe(false);
    ipc.files.set(SIDECAR, GOOD);
    expect(await pane.sync.flush()).toBe("saved");
    expect(pane.refusal).toBeNull();
    edit(pane, "Alpha. Gamma.\n");
    ipc.files.set(SIDECAR, DAMAGED);
    expect(await pane.sync.flush()).toBe("failed");
    expect(pane.refusal).toMatchObject({ held: true });
  });
});

describe.each([
  ["damaged while open", GOOD, DAMAGED],
  ["damaged when opened", DAMAGED, DAMAGED],
  ["other version", OTHER_VERSION, OTHER_VERSION],
])("after confirming: %s", (_name, opened, raw) => {
  async function confirmed(): Promise<{ pane: Pane; essay: string | undefined }> {
    const { pane, refusal } = await refused(opened, raw);
    const essay = ipc.files.get(DOC);
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(true);
    expect(ipc.files.get(DOC)).toBe(essay);
    expect(ipc.files.get(COPY)).toBe(raw);
    return { pane, essay };
  }

  it("flush is saved, so a switch and a close go through", async () => {
    const { pane, essay } = await confirmed();
    const result = await pane.sync.flush();
    expect(result).toBe("saved");
    expect(decideClose(result)).toEqual({ action: "destroy" });
    expect(ipc.files.get(DOC)).toBe(essay);
    expect(onDisk().topicQuestion).toBe("Mine?");
  });

  it("a rename goes through", async () => {
    const { pane, essay } = await confirmed();
    const move = vi.fn(async () => {
      for (const [from, to] of [[DOC, "drafts/new.md"], [SIDECAR, "drafts/new.essaydown.json"]]) {
        ipc.files.set(to, ipc.files.get(from) ?? "");
        ipc.files.delete(from);
      }
    });
    expect(await pane.sync.rename("drafts/new.md", move)).toEqual({ moved: true, result: "clean" });
    expect(move).toHaveBeenCalledTimes(1);
    expect(ipc.files.get("drafts/new.md")).toBe(essay);
  });

  it("the app's sidecar is still the source at the second save and after a reload", async () => {
    const { pane } = await confirmed();
    edit(pane, "Alpha. Beta. Gamma.\n", "Mine, again?");
    expect(await pane.sync.flush()).toBe("saved");
    expect(onDisk().topicQuestion).toBe("Mine, again?");
    expect((await loadDocument(DOC)).sidecar.topicQuestion).toBe("Mine, again?");
    expect(ipc.files.get(COPY)).toBe(raw);
  });
});

describe("the replacement", () => {
  it("an existing copy stays and the message names the one that was made", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    ipc.files.set(COPY, "earlier");
    const outcome = await pane.sync.replaceSidecar(refusal);
    expect(outcome.message).toContain("drafts/essay.essaydown.copy-2.json");
    expect(ipc.files.get(COPY)).toBe("earlier");
  });

  it.each([
    ["Io:PermissionDenied", "not allowed to write"],
    ["Io:StorageFull", "disk is full"],
    ["Io:Other", "Io:Other"],
  ])("%s: nothing changes, the reason is given and the action stays", async (error, reason) => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const before = new Map(ipc.files);
    ipc.fail.set("set_sidecar_aside", error);
    const outcome = await pane.sync.replaceSidecar(refusal);
    expect(outcome.replaced).toBe(false);
    expect(outcome.message).toContain(reason);
    expect(outcome.message).toContain("still where it was");
    expect(ipc.files).toEqual(before);
    expect(pane.refusal).toBe(refusal);
    expect(await pane.sync.flush()).toBe("failed");
  });

  it("bytes that changed to another unreadable file: not replaced, and asked again about the new bytes", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const essay = ipc.files.get(DOC);
    ipc.files.set(SIDECAR, OTHER_VERSION);
    const outcome = await pane.sync.replaceSidecar(refusal);
    expect(outcome.replaced).toBe(false);
    expect(ipc.files.get(SIDECAR)).toBe(OTHER_VERSION);
    expect(ipc.files.has(COPY)).toBe(false);
    expect(ipc.files.get(DOC)).toBe(essay);
    expect(pane.refusal).toMatchObject({ raw: OTHER_VERSION, problem: "unsupported" });
  });

  it.each([
    ["repaired", GOOD, "Loaded?"],
    ["removed", null, "Mine?"],
  ])("a file %s since: not replaced, and the ordinary save goes through", async (_name, now, question) => {
    const { pane, refusal } = await refused(GOOD.replace("Loaded?", "Before?"), DAMAGED);
    if (now === null) ipc.files.delete(SIDECAR);
    else ipc.files.set(SIDECAR, now);
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(false);
    expect(pane.refusal).toBeNull();
    expect(pane.sync.sync.dirty).toBe(false);
    expect(onDisk().topicQuestion).toBe(question);
    expect(ipc.files.has(COPY)).toBe(false);
  });

  it("typing still inside the source window is committed first, and saved after", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const essay = ipc.files.get(DOC);
    let buffer = "";
    const view: BoundSourceView = {
      get state() {
        return { doc: { toString: () => buffer, length: buffer.length } } as unknown as BoundSourceView["state"];
      },
      dispatch: (spec) => {
        buffer = (spec.changes as { insert: string }).insert;
      },
    };
    const binding = bindCodeMirror(pane.store(), view);
    buffer = "Alpha. Beta. Typed.\n";
    binding.change(buffer);
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(true);
    expect(format(pane.store().getState().document.root)).toBe(buffer);
    expect(ipc.files.get(DOC)).toBe(essay);
    expect(await pane.sync.flush()).toBe("saved");
    expect(ipc.files.get(DOC)).toBe(buffer);
  });

  it("an edit made during the call is kept, still unsaved, and written by the next save", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    ipc.during.set("set_sidecar_aside", () => edit(pane, "Alpha. Late.\n", "Late?"));
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(true);
    expect(onDisk().topicQuestion).toBe("Mine?");
    expect(pane.sync.sync.dirty).toBe(true);
    expect(await pane.sync.flush()).toBe("saved");
    expect(onDisk().topicQuestion).toBe("Late?");
  });

  it("after Reload dropped the edit, an essay in another Markdown style keeps its own bytes", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    const theirs = "*  Alpha\n*  Beta\n";
    expect(format(parse(theirs))).not.toBe(theirs);
    ipc.files.set(DOC, theirs);
    await pane.sync.sync.reload();
    expect(pane.sync.sync.dirty).toBe(false);
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(true);
    expect(await pane.sync.flush()).toBe("clean");
    expect(ipc.files.get(DOC)).toBe(theirs);
  });

  it("an essay closed meanwhile: no command runs", async () => {
    const { pane, refusal } = await refused(GOOD, DAMAGED);
    pane.sync.sync.dispose();
    const calls = ipc.log.length;
    expect((await pane.sync.replaceSidecar(refusal)).replaced).toBe(false);
    expect(ipc.log).toHaveLength(calls);
  });

  it("a rename that moved the files withdraws an offer that names the old path", async () => {
    const { pane } = await refused(GOOD, DAMAGED);
    await pane.sync.sync.reload();
    expect(pane.refusal).not.toBeNull();
    await pane.sync.rename("drafts/new.md", async () => void ipc.files.set("drafts/new.md", ipc.files.get(DOC) ?? ""));
    expect(pane.refusal).toBeNull();
  });
});

describe("a sidecar that cannot be read as text", () => {
  const reasons = [
    ["Io:PermissionDenied", "permissions"],
    ["Io:InvalidData", "UTF-8"],
    ["Io:Other", "Io:Other"],
  ] as const;

  it.each(reasons)("%s at a save: a message with the reason, and an earlier offer is withdrawn", async (error, reason) => {
    const { pane } = await refused(GOOD, DAMAGED);
    const before = new Map(ipc.files);
    ipc.fail.set("read_sidecar", error);
    expect(await pane.sync.flush()).toBe("failed");
    expect(pane.refusal).toBeNull();
    expect(pane.errors.at(-1)).toContain(`${SIDECAR} was not saved`);
    expect(pane.errors.at(-1)).toContain(reason);
    expect(ipc.files).toEqual(before);
  });

  it.each(reasons)("%s at open: the message names the file and the reason", async (error, reason) => {
    ipc.files.set(DOC, "Alpha.\n");
    ipc.fail.set("read_sidecar", error);
    const failure = await loadDocument(DOC).then(String, String);
    expect(failure).toContain(SIDECAR);
    expect(failure).toContain(reason);
    expect(ipc.log).toEqual(["read_doc", "read_sidecar"]);
  });
});

describe("DocumentSync.exclusive", () => {
  it("runs behind the write in flight, and its rejection reaches the caller and not the next save", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const sync = createDocumentSync(
      "a",
      {
        read: async () => "a",
        write: async () => {
          order.push("write starts");
          await held;
          order.push("write lands");
        },
      },
      { serialize: () => "a", reloaded() {}, conflicted() {}, knownChanged() {}, failed() {} },
      { setTimeout: () => 0, clearTimeout() {}, now: () => 0 },
    );
    sync.edited();
    const saving = sync.flush();
    await vi.waitFor(() => expect(order).toEqual(["write starts"]));
    const running = sync.exclusive(async () => {
      order.push("exclusive");
      throw new Error("refused");
    });
    const caught = running.catch((error: Error) => error.message);
    await Promise.resolve();
    expect(order).toEqual(["write starts"]);
    release();
    expect(await saving).toBe("saved");
    expect(await caught).toBe("refused");
    expect(order).toEqual(["write starts", "write lands", "exclusive"]);
    expect(await sync.flush()).toBe("clean");
  });
});
