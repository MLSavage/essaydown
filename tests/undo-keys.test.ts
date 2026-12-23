import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { keydownHandler } from "../packages/editor/node_modules/prosemirror-keymap";
import { emptySidecar, format, parse } from "../packages/core/src/index.js";
import { createDocumentStore, undoKeymap, type DocumentStore } from "../packages/editor/src/index.js";
import { isMacPlatform } from "../apps/desktop/src/modes/modes.js";
import { DIALOG_SELECTOR, installUndoKeys } from "../apps/desktop/src/modes/undo-keys.js";
import SettingsDialog from "../apps/desktop/src/settings/SettingsDialog.js";
import ConfirmDelete from "../apps/desktop/src/workspace/ConfirmDelete.js";
import ConfirmReplaceSidecar from "../apps/desktop/src/workspace/ConfirmReplaceSidecar.js";
import ExportDialog from "../apps/desktop/src/workspace/ExportDialog.js";
import FileTree from "../apps/desktop/src/workspace/FileTree.js";
import { Panel, type HostNode } from "./panel-harness.js";

/**
 * Task 6.11: undo and redo outside the editor, and never behind a dialog.
 *
 * This workspace has no DOM library, so a keydown is dispatched here in the browser's own order —
 * the document's capture listeners, then whatever the focused element runs (the editor's real
 * keymap, where the case needs it), then the document's bubble listeners — with `preventDefault`
 * and `stopPropagation` honoured.
 */

interface FocusTarget {
  readonly tagName: string;
  readonly type?: string;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  /** Whether the element is inside (or is) the open dialog. */
  readonly inDialog?: boolean;
}

interface Press {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  keyCode: number;
  target: unknown;
  defaultPrevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (event: KeyboardEvent) => void;

class Page {
  private listeners: { listener: Listener; capture: boolean }[] = [];
  dialog: () => unknown = () => null;

  readonly document = {
    addEventListener: (_type: string, listener: Listener, capture = false): void => {
      this.listeners.push({ listener, capture });
    },
    removeEventListener: (_type: string, listener: Listener, capture = false): void => {
      this.listeners = this.listeners.filter((one) => one.listener !== listener || one.capture !== capture);
    },
    querySelector: (selector: string): unknown => {
      expect(selector).toBe(DIALOG_SELECTOR);
      return this.dialog();
    },
  } as unknown as Document;

  get size(): number {
    return this.listeners.length;
  }

  press(target: FocusTarget | null, init: Partial<Press>, atTarget?: (event: Press) => void): Press {
    const event: Press = {
      key: "z",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      keyCode: 90,
      target:
        target === null ? null : { ...target, closest: () => (target.inDialog === true ? {} : null) },
      defaultPrevented: false,
      stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      ...init,
    };
    const run = (capture: boolean): void => {
      for (const one of this.listeners) if (one.capture === capture) one.listener(event as unknown as KeyboardEvent);
    };
    run(true);
    if (event.stopped) return event;
    atTarget?.(event);
    if (!event.stopped) run(false);
    return event;
  }
}

const TEXTS = ["One.\n", "Two.\n", "Three.\n"] as const;

/** A store holding three snapshots, showing the middle one, so a step either way is visible and a
 * double step is too. */
function storeAtMiddle(): DocumentStore {
  const store = createDocumentStore(parse("Zero.\n"), emptySidecar());
  for (const text of TEXTS) store.getState().commit(parse(text), store.getState().document.sidecar);
  store.getState().undo();
  return store;
}

const text = (store: DocumentStore): string => format(store.getState().document.root);
const BEFORE = TEXTS[0];
const MIDDLE = TEXTS[1];
const AFTER = TEXTS[2];

const input = (type: string, extra: Partial<FocusTarget> = {}): FocusTarget => ({ tagName: "INPUT", type, ...extra });

/** Every `<input>` type of the HTML standard, and whether the chord steps the store from it. */
const INPUT_TYPES: Readonly<Record<string, boolean>> = {
  button: true,
  checkbox: true,
  color: true,
  date: true,
  "datetime-local": true,
  email: false,
  file: true,
  hidden: true,
  image: true,
  month: true,
  number: false,
  password: false,
  radio: true,
  range: true,
  reset: true,
  search: false,
  submit: true,
  tel: false,
  text: false,
  time: true,
  url: false,
  week: true,
};

const TARGETS: readonly (readonly [string, FocusTarget | null, boolean])[] = [
  ...Object.entries(INPUT_TYPES).map(([type, steps]) => [`input type=${type}`, input(type), steps] as const),
  ["a read-only text input", input("text", { readOnly: true }), true],
  ["a button", { tagName: "BUTTON" }, true],
  ["the body", { tagName: "BODY" }, true],
  ["a select", { tagName: "SELECT" }, true],
  ["no target", null, true],
  ["a textarea", { tagName: "TEXTAREA" }, false],
  ["a read-only textarea", { tagName: "TEXTAREA", readOnly: true }, true],
  ["a contenteditable", { tagName: "DIV", isContentEditable: true }, false],
  ["a non-editable element", { tagName: "DIV", isContentEditable: false }, true],
];

const PLATFORMS = [
  ["macOS", "MacIntel", { metaKey: true }, { ctrlKey: true }],
  ["Windows", "Win32", { ctrlKey: true }, { metaKey: true }],
  ["Linux", "Linux x86_64", { ctrlKey: true }, { metaKey: true }],
] as const;

describe.each(PLATFORMS)("the chord on %s", (_name, platform, mod, other) => {
  const mac = isMacPlatform(platform);
  const install = (store: DocumentStore): Page => {
    const page = new Page();
    installUndoKeys(page.document, store, mac);
    return page;
  };

  it.each(TARGETS)("steps the store once or not at all from %s: undo", (_target, target, steps) => {
    const store = storeAtMiddle();
    const event = install(store).press(target, mod);
    expect(text(store)).toBe(steps ? BEFORE : MIDDLE);
    expect(event.defaultPrevented).toBe(steps);
  });

  it.each(TARGETS)("steps the store once or not at all from %s: redo", (_target, target, steps) => {
    const store = storeAtMiddle();
    const event = install(store).press(target, { ...mod, key: "Z", shiftKey: true });
    expect(text(store)).toBe(steps ? AFTER : MIDDLE);
    expect(event.defaultPrevented).toBe(steps);
  });

  it("ignores the other platform's modifier, both modifiers, Alt and another letter", () => {
    const store = storeAtMiddle();
    const page = install(store);
    const button = { tagName: "BUTTON" };
    page.press(button, other);
    page.press(button, { ...mod, ...other });
    page.press(button, { ...mod, altKey: true });
    page.press(button, { ...mod, key: "y" });
    page.press(button, {});
    expect(text(store)).toBe(MIDDLE);
  });
});

/**
 * `keydownHandler` from a copy of prosemirror-keymap loaded with `navigator.platform` set to
 * `platform`. The library reads it once, at load, to decide what `Mod-` means, so the statically
 * imported copy answers for the host alone. A new URL is a new module to Node's loader
 * (packages/editor/test/store.test.ts, `keymapOn`).
 */
async function keydownHandlerOn(platform: string): Promise<typeof keydownHandler> {
  const url = new URL("../packages/editor/node_modules/prosemirror-keymap/dist/index.js", import.meta.url);
  url.searchParams.set("platform", platform);
  vi.stubGlobal("navigator", { platform });
  try {
    const library = (await import(/* @vite-ignore */ url.href)) as { keydownHandler: typeof keydownHandler };
    return library.keydownHandler;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("one press never steps twice", () => {
  describe.each(PLATFORMS)("on %s", (_name, platform, mod) => {
    it.each([
      ["the editor", { tagName: "DIV", isContentEditable: true }],
      ["a control inside the editor", { tagName: "BUTTON" }],
    ] as const)("from %s, whose own keymap handled it", async (_from, target) => {
      const store = storeAtMiddle();
      const page = new Page();
      installUndoKeys(page.document, store, isMacPlatform(platform));
      // The editor's own handler, as ProseMirror runs it: a handled key is prevented.
      const handle = (await keydownHandlerOn(platform))(undoKeymap(store));
      let handled = 0;
      const editor = (event: Press): void => {
        if (!handle({} as never, event as never)) return;
        handled += 1;
        event.preventDefault();
      };
      page.press(target, mod, editor);
      expect(text(store)).toBe(BEFORE);
      page.press(target, { ...mod, shiftKey: true, key: "Z" }, editor);
      expect(text(store)).toBe(MIDDLE);
      // A keymap that ignored the chord would leave the step to the app's listener, and from a
      // control that reads the same as one step.
      expect(handled).toBe(2);
    });
  });

  it("with the listeners installed twice", () => {
    const store = storeAtMiddle();
    const page = new Page();
    installUndoKeys(page.document, store, false);
    installUndoKeys(page.document, store, false);
    page.press({ tagName: "BODY" }, { ctrlKey: true });
    expect(text(store)).toBe(BEFORE);
  });

  it("removes both listeners", () => {
    const store = storeAtMiddle();
    const page = new Page();
    const remove = installUndoKeys(page.document, store, false);
    expect(page.size).toBe(2);
    remove();
    expect(page.size).toBe(0);
  });

  it("does nothing, and keeps the key, with no document open", () => {
    const page = new Page();
    installUndoKeys(page.document, null, false);
    expect(page.press({ tagName: "BODY" }, { ctrlKey: true }).defaultPrevented).toBe(false);
  });
});

/** What `DIALOG_SELECTOR` matches, read off a rendered host tree. */
function dialogIn(panel: Panel): HostNode | null {
  return panel.where((node) => node.props.role === "dialog" || node.props["data-dialog"] !== undefined)[0] ?? null;
}

const none = (): void => undefined;
const settingsIO = {
  getSettings: async () => null,
  setSettings: async () => none(),
  hasCoachKey: async () => ({ present: false, backend: "keyring" }),
  log: none,
};
const treeProps = {
  nodes: [{ kind: "file", name: "a.md", path: "a.md", cloudOnly: false }],
  openPath: "a.md",
  selectedPath: null,
  renamingPath: null,
  tooltipPath: null,
  onSelect: none,
  onOpen: none,
  onToggleTooltip: none,
  onContextMenu: none,
  onCommitRename: none,
  onCancelRename: none,
  onStartRename: none,
};

/** Every dialog the app has, as the component that draws it. */
const DIALOGS: readonly (readonly [string, () => Panel])[] = [
  ["settings", () => new Panel(SettingsDialog as never, { io: settingsIO, onClose: none })],
  ["export", () => new Panel(ExportDialog as never, { io: {}, docPath: "a.md", onClose: none, onWarning: none })],
  ["delete confirmation", () => new Panel(ConfirmDelete as never, { path: "a.md", onCancel: none, onConfirm: none })],
  [
    "sidecar replacement",
    () => {
      const refusal = { path: "a.essaydown.json", raw: "{", problem: "damaged", held: true, message: "" };
      return new Panel(ConfirmReplaceSidecar as never, { refusal, docPath: "a.md", onCancel: none, onConfirm: none });
    },
  ],
  ["rename", () => new Panel(FileTree as never, { ...treeProps, renamingPath: "a.md" })],
];

describe.each(DIALOGS)("with the %s dialog open", (_name, render) => {
  const open = (): { store: DocumentStore; page: Page } => {
    const store = storeAtMiddle();
    const page = new Page();
    const panel = render();
    page.dialog = () => dialogIn(panel);
    installUndoKeys(page.document, store, false);
    return { store, page };
  };
  const chords = [{ ctrlKey: true }, { ctrlKey: true, shiftKey: true, key: "Z" }] as const;

  it("is marked as a dialog", () => {
    expect(dialogIn(render())).not.toBeNull();
  });

  it.each(chords)("changes no byte from anywhere, the editor's keymap included (%o)", (chord) => {
    const { store, page } = open();
    const handle = keydownHandler(undoKeymap(store));
    // Outside the dialog, the editor's keymap stands at the focused element, so a chord that reaches
    // it steps the store; inside the dialog the editor is never the keydown's target.
    let reached = 0;
    const editor = (event: Press): void => {
      reached += 1;
      if (handle({} as never, event as never)) event.preventDefault();
    };
    for (const [, target] of TARGETS) {
      page.press(target, chord, editor);
      if (target !== null) page.press({ ...target, inDialog: true }, chord);
      expect(text(store)).toBe(MIDDLE);
    }
    expect(reached).toBe(0);
  });

  it("leaves a text field inside the dialog its own undo", () => {
    const { page } = open();
    expect(page.press(input("text", { inDialog: true }), { ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it("takes the chord from a text field outside it, and from a non-text control inside it", () => {
    const { page } = open();
    expect(page.press(input("text"), { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(page.press(input("checkbox", { inDialog: true }), { ctrlKey: true }).defaultPrevented).toBe(true);
  });

  it("leaves every other key alone", () => {
    const { page } = open();
    expect(page.press({ tagName: "BODY" }, { ctrlKey: true, key: "a" }).stopped).toBe(false);
    expect(page.press({ tagName: "BODY" }, { key: "Escape" }).stopped).toBe(false);
  });
});

describe("no dialog", () => {
  it("is found in a file tree that is not renaming", () => {
    expect(dialogIn(new Panel(FileTree as never, treeProps))).toBeNull();
  });
});

describe("where it is mounted", () => {
  const src = fileURLToPath(new URL("../apps/desktop/src", import.meta.url));
  const callers = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .filter((name) => /(?<!function )useStoreUndoKeys\(/.test(readFileSync(`${src}/${name}`, "utf8")));

  it("is the component that owns the modes, once, and only with a document open", () => {
    expect(callers).toEqual(["App.tsx"]);
    const app = readFileSync(`${src}/App.tsx`, "utf8");
    expect(app.match(/useStoreUndoKeys\(.*\);/g)).toEqual([
      "useStoreUndoKeys(openDoc === null ? null : store, mac);",
    ]);
  });
});
