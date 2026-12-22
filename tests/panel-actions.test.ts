import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState as CMState, type TransactionSpec } from "../apps/desktop/node_modules/@codemirror/state";
import {
  applyAddVariant,
  applyMoveBlock,
  applyMoveSection,
  applyOutlineDrop,
  applyReorderSentences,
  applySetQuestion,
  blocksOf,
  emptySidecar,
  format,
  parse,
  type DocumentState,
  type Sidecar,
} from "../packages/core/src/index.js";
import { bindCodeMirror, createDocumentStore, type DocumentStore } from "../packages/editor/src/index.js";
import { mdastToPM, pmToMdast } from "../packages/editor/src/schema.js";
import OutlinePanel from "../apps/desktop/src/outline/OutlinePanel.js";
import OutlineTree from "../apps/desktop/src/outline/OutlineTree.js";
import {
  BLOCK,
  ItemMovedError,
  SECTION,
  SENTENCE,
  findItem,
  onItems,
  pickItem,
  type ItemKind,
} from "../apps/desktop/src/modes/items.js";
import ReorderPanel from "../apps/desktop/src/reorder/ReorderPanel.js";
import RewritePanel from "../apps/desktop/src/rewrite/RewritePanel.js";
import { Panel, textOf, type HostNode } from "./panel-harness.js";

/**
 * Task 6.10: a panel action right after typing in the source view acts on the item the user picked.
 *
 * Each case runs the production sequence: a real store, the production source binding with its
 * commit timer held by hand, and the real panel component, whose handlers are called as React and
 * `@dnd-kit` call them. Only `@dnd-kit`'s DOM half is replaced: its context renders its children and
 * its hooks hand back the id each row registered.
 */

/** The droppable ids registered since the last reset, in render order (the sentence cards). */
const dropped = vi.hoisted(() => ({ ids: [] as (string | number)[] }));

vi.mock("../apps/desktop/node_modules/@dnd-kit/core", () => ({
  DndContext: function DndContext({ children }: { children: unknown }) {
    return children;
  },
  KeyboardSensor: null,
  PointerSensor: null,
  closestCenter: null,
  useSensor: () => null,
  useSensors: () => [],
  useDraggable: ({ id }: { id: string }) => ({
    attributes: {},
    listeners: { "data-dnd-id": id },
    setNodeRef: () => undefined,
    setActivatorNodeRef: () => undefined,
    transform: null,
    isDragging: false,
  }),
  useDroppable: ({ id }: { id: string }) => {
    dropped.ids.push(id);
    return { setNodeRef: () => undefined, isOver: false };
  },
}));

vi.mock("../apps/desktop/node_modules/@dnd-kit/sortable", () => ({
  SortableContext: function SortableContext({ children }: { children: unknown }) {
    return children;
  },
  arrayMove: <T>(list: readonly T[], from: number, to: number): T[] => {
    const next = [...list];
    next.splice(to, 0, ...next.splice(from, 1));
    return next;
  },
  sortableKeyboardCoordinates: null,
  verticalListSortingStrategy: null,
  useSortable: ({ id }: { id: string }) => ({
    attributes: {},
    listeners: { "data-dnd-id": id },
    setNodeRef: () => undefined,
    setActivatorNodeRef: () => undefined,
    transform: null,
    transition: undefined,
    isDragging: false,
  }),
}));

const AT = "2026-12-22T00:00:00.000Z";
const APP = fileURLToPath(new URL("../apps/desktop/src", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../fixtures/markdown", import.meta.url));
const FIXTURE_NAMES = Object.keys(
  JSON.parse(readFileSync(`${FIXTURES}/index.json`, "utf8")) as Record<string, unknown>,
).sort();

class FakeSourceView {
  state = CMState.create({ doc: "" });
  dispatch(spec: TransactionSpec): void {
    this.state = this.state.update(spec).state;
  }
}

/** One open document in the source view, with one panel beside it. */
class Session {
  readonly store: DocumentStore;
  readonly panel: Panel;
  private readonly view = new FakeSourceView();
  private readonly binding;
  private timer: (() => void) | null = null;

  constructor(component: unknown, text: string, sidecar: Sidecar = emptySidecar(), caretIn: string | null = null) {
    const root = parse(text);
    this.store = createDocumentStore(root, sidecar);
    if (caretIn !== null) {
      const { doc } = mdastToPM(root);
      let end: number | null = null;
      doc.forEach((block, offset) => {
        // At the block's end, so a short heading typed above still leaves the caret inside it.
        if (end === null && block.textContent.includes(caretIn)) end = offset + block.nodeSize - 1;
      });
      if (end === null) throw new Error(`no block holds ${caretIn}`);
      this.store.getState().setCursor(end, { doc, root, sources: null });
    }
    this.binding = bindCodeMirror(this.store, this.view, {
      schedule: (run) => {
        this.timer = run;
        return () => {
          this.timer = null;
        };
      },
    });
    this.panel = new Panel(component as never, { store: this.store, mac: false });
    dropped.ids = [];
    this.panel.render();
  }

  /** Replace `from` with `to` in the source view, inside the coalescing window. */
  edit(from: string, to: string): void {
    const at = this.view.state.doc.toString().indexOf(from);
    if (at === -1) throw new Error(`the source does not hold ${from}`);
    this.view.dispatch({ changes: { from: at, to: at + from.length, insert: to } });
    this.binding.change(this.view.state.doc.toString());
    expect(this.timer, "the edit is still pending").not.toBeNull();
  }

  /** The window ends: the timer commits the burst, and the panel re-renders. */
  commit(): void {
    const run = this.timer;
    if (run === null) throw new Error("nothing is pending");
    run();
    this.refresh();
  }

  refresh(): void {
    dropped.ids = [];
    this.panel.render();
  }

  get markdown(): string {
    return format(this.store.getState().document.root);
  }

  /** The Markdown the source view shows. */
  get source(): string {
    return this.view.state.doc.toString();
  }

  get sidecar(): Sidecar {
    return this.store.getState().document.sidecar;
  }

  get alerts(): string[] {
    return this.panel.where((node) => node.props.role === "alert").map(textOf);
  }

  /** The id of the draggable row whose handle names `label`. */
  row(label: string, nth = 0): string {
    const handles = this.panel.where(
      (node) => "data-dnd-id" in node.props && String(node.props["aria-label"]).endsWith(` ${label}`),
    );
    if (handles[nth] === undefined) throw new Error(`no row ${nth} for ${label}`);
    return handles[nth].props["data-dnd-id"] as string;
  }

  /** The droppable id of the sentence card showing `text`. */
  card(text: string): string {
    this.refresh();
    const at = this.panel.all("rewrite-sentence-text").findIndex((node) => textOf(node).startsWith(text));
    if (at === -1) throw new Error(`no card for ${text}`);
    return String(dropped.ids[at]);
  }

  within(testid: string, holds: string, inner: string): HostNode {
    const row = this.panel.all(testid).find((node) => textOf(node).includes(holds));
    if (row === undefined) throw new Error(`no ${testid} holds ${holds}`);
    return this.panel.all(inner, [row])[0];
  }

  private dnd(id: string): Record<string, unknown> {
    const contexts = this.panel.components.filter((one) => one.name === "DndContext");
    // Reorder has one context per list; the ids' prefixes name the list.
    const lists = this.panel.components.filter((one) => one.name === "SortableContext");
    if (lists.length === 0) return contexts[0].props;
    const at = lists.findIndex((one) => (one.props.items as string[])[0]?.split("-")[0] === id.split("-")[0]);
    return contexts[at].props;
  }

  private send(handler: string, active: string, over: string | null, x: number): void {
    const run = this.dnd(active)[handler];
    if (typeof run === "function") {
      run({ active: { id: active }, over: over === null ? null : { id: over }, delta: { x, y: 0 } });
    }
    this.refresh();
  }

  start = (active: string): void => this.send("onDragStart", active, null, 0);
  move = (active: string, over: string, x = 0): void => this.send("onDragMove", active, over, x);
  end = (active: string, over: string | null, x = 0): void => this.send("onDragEnd", active, over, x);
}

const ESSAY = [
  "# Essay",
  "Opening line.",
  "## Alpha",
  "Alpha body.",
  "## Beta",
  "First thing here. Second thing here. Third thing here.",
  "Middle paragraph.",
  "Last paragraph.",
  "## Gamma",
  "Gamma body.",
];
const text = (blocks: readonly string[]): string => `${blocks.join("\n\n")}\n`;
const without = (blocks: readonly string[], ...gone: string[]): string[] => blocks.filter((one) => !gone.includes(one));
/** `blocks` with the heading and the paragraph of the "typed above" edits in place. */
const typed = (blocks: readonly string[], block: string): string[] =>
  blocks.flatMap((one) => (one === "Opening line." ? [block, one] : [one]));

const ORPHANED = "A sentence that is long gone from here.";

/** A sidecar with a variant on each of `sentences`, made in a document that holds them all. */
function withVariants(...sentences: string[]): Sidecar {
  const root = parse(text(sentences));
  return sentences.reduce(
    (state, sentence, index) => applyAddVariant(state, [index, 0], `Variant of: ${sentence}`, AT),
    { root, sidecar: emptySidecar() },
  ).sidecar;
}

/** The essay's own sidecar: a variant on "Second thing here." */
const SECOND = applyAddVariant({ root: parse(text(ESSAY)), sidecar: emptySidecar() }, [5, 1], "Other thing here.", AT).sidecar;

interface Handler {
  readonly file: string;
  /** The prop the handler is, and the store operation it ends in. */
  readonly handler: string;
  readonly operation: string;
  /** What the handler passes that names a place; none for the two that pass only text. */
  readonly passes: readonly string[];
  readonly gesture?: Gesture;
}

interface Gesture {
  readonly open: () => Session;
  /** Markdown of the item picked up, and of the one it is dropped on. */
  readonly picked: string;
  readonly over?: string;
  /** The pick-up is a text field taking focus, which settles the burst (so nothing is pending after it). */
  readonly field?: true;
  /** Run the gesture, calling `between` after the pick-up and before the drop or the commit. */
  readonly run: (session: Session, between: () => void) => void;
  /** The gesture landed: `source` is the Markdown the source view held when it ended. */
  readonly landed: (session: Session, above: string | null) => void;
}

const OUTLINE = "outline/OutlineTree.tsx";
const QUESTIONS = "outline/OutlinePanel.tsx";
const REORDER = "reorder/ReorderPanel.tsx";
const REWRITE = "rewrite/RewritePanel.tsx";

const above = (blocks: readonly string[], block: string | null): string =>
  text(block === null ? blocks : typed(blocks, block));

function drag(session: Session, from: string, to: () => string, between: () => void): void {
  const active = session.row(from);
  session.start(active);
  between();
  session.end(active, to());
}

/**
 * **Every handler of the four files that ends in a store operation.** The first test below reads
 * the four files for `apply…(` calls and fails when one is missing here.
 */
const HANDLERS: readonly Handler[] = [
  {
    file: OUTLINE,
    handler: "DndContext onDragEnd",
    operation: "applyOutlineDrop",
    passes: ["section dragged", "section dropped on"],
    gesture: {
      open: () => new Session(OutlineTree, text(ESSAY)),
      picked: "## Gamma",
      over: "## Alpha",
      run: (session, between) => drag(session, "Gamma", () => session.row("Alpha"), between),
      landed: (session, block) =>
        expect(session.markdown).toBe(
          above(
            without(ESSAY, "## Gamma", "Gamma body.").flatMap((one) =>
              one === "## Alpha" ? ["## Gamma", "Gamma body.", one] : [one],
            ),
            block,
          ),
        ),
    },
  },
  {
    file: QUESTIONS,
    handler: "QuestionField onCommit (section)",
    operation: "applySetQuestion",
    passes: ["section"],
    gesture: {
      field: true,
      open: () => new Session(OutlinePanel, text(ESSAY)),
      picked: "## Beta",
      run: (session, between) => {
        const field = (): HostNode => session.within("outline-section", "Beta", "question-field");
        session.panel.fire(field(), "onFocus");
        session.panel.fire(field(), "onChange", { currentTarget: { value: "Why Beta?" } });
        between();
        // The field the text is in, wherever its row is now.
        const holding = session.panel.all("question-field").find((node) => node.props.value === "Why Beta?");
        if (holding !== undefined) session.panel.fire(holding, "onKeyDown", { key: "Enter" });
      },
      landed: (session, block) => {
        expect(session.sidecar.headings.map((one) => [one.anchor.text, one.question])).toEqual([["Beta", "Why Beta?"]]);
        expect(session.markdown).toBe(above(ESSAY, block));
      },
    },
  },
  { file: QUESTIONS, handler: "QuestionField onCommit (topic)", operation: "applySetTopicQuestion", passes: [] },
  { file: QUESTIONS, handler: "form onSubmit", operation: "applyNewQuestion", passes: [] },
  {
    file: REORDER,
    handler: "sentences onDragEnd",
    operation: "applyReorderSentences",
    passes: ["sentence dragged", "sentence dropped on"],
    gesture: {
      open: () => new Session(ReorderPanel, text(ESSAY), SECOND, "Second thing"),
      picked: "Third thing here.",
      over: "First thing here.",
      run: (session, between) => drag(session, "Third thing here.", () => session.row("First thing here."), between),
      landed: (session, block) => {
        expect(session.markdown).toBe(
          above(ESSAY, block).replace(ESSAY[5], "Third thing here. First thing here. Second thing here."),
        );
        expect(session.sidecar.rewrites.map((one) => one.anchor.pos[1])).toEqual([2]);
      },
    },
  },
  {
    file: REORDER,
    handler: "blocks onDragEnd",
    operation: "applyMoveBlock",
    passes: ["block dragged", "block dropped on"],
    gesture: {
      open: () => new Session(ReorderPanel, text(ESSAY), emptySidecar(), "Second thing"),
      picked: "Last paragraph.",
      over: "Middle paragraph.",
      run: (session, between) => drag(session, "Last paragraph.", () => session.row("Middle paragraph."), between),
      landed: (session, block) =>
        expect(session.markdown).toBe(
          above(
            without(ESSAY, "Last paragraph.").flatMap((one) => (one === "Middle paragraph." ? ["Last paragraph.", one] : [one])),
            block,
          ),
        ),
    },
  },
  {
    file: REORDER,
    handler: "sections onDragEnd",
    operation: "applyMoveSection",
    passes: ["section dragged", "section dropped on"],
    gesture: {
      open: () => new Session(ReorderPanel, text(ESSAY), emptySidecar(), "Second thing"),
      picked: "## Gamma",
      over: "## Alpha",
      run: (session, between) => drag(session, "Gamma", () => session.row("Alpha"), between),
      landed: (session, block) =>
        expect(session.markdown).toBe(
          above(
            without(ESSAY, "## Gamma", "Gamma body.").flatMap((one) =>
              one === "## Alpha" ? ["## Gamma", "Gamma body.", one] : [one],
            ),
            block,
          ),
        ),
    },
  },
  {
    file: REWRITE,
    handler: "DndContext onDragEnd",
    operation: "applyReattach",
    passes: ["orphan dragged", "sentence dropped on"],
    gesture: {
      open: () => new Session(RewritePanel, text(ESSAY), withVariants(ORPHANED), "Second thing"),
      picked: "Second thing here.",
      run: (session, between) => {
        const active = session.row(ORPHANED);
        session.start(active);
        between();
        session.end(active, session.card("Second thing here."));
      },
      landed: (session, block) => {
        expect(session.sidecar.rewrites.map((one) => [one.anchor.text, one.variants[0].text])).toEqual([
          ["Second thing here.", `Variant of: ${ORPHANED}`],
        ]);
        expect(session.markdown).toBe(above(ESSAY, block));
      },
    },
  },
  {
    file: REWRITE,
    handler: "textarea onKeyDown and Add onClick",
    operation: "applyAddVariant",
    passes: ["sentence"],
    gesture: {
      field: true,
      open: () => new Session(RewritePanel, text(ESSAY), emptySidecar(), "Second thing"),
      picked: "Second thing here.",
      run: (session, between) => {
        const field = (): HostNode => session.within("rewrite-sentence", "Second thing here.", "rewrite-add");
        session.panel.fire(field(), "onFocus");
        session.panel.fire(field(), "onChange", { target: { value: "Another way." } });
        between();
        const holding = session.panel.all("rewrite-sentence").find((node) =>
          session.panel.all("rewrite-add", [node]).some((one) => one.props.value === "Another way."),
        );
        if (holding === undefined) return;
        session.panel.fire(session.panel.all("rewrite-add-button", [holding])[0], "onClick");
      },
      landed: (session, block) => {
        expect(session.sidecar.rewrites.map((one) => [one.anchor.text, one.variants[0].text])).toEqual([
          ["Second thing here.", "Another way."],
        ]);
        expect(session.markdown).toBe(above(ESSAY, block));
      },
    },
  },
  {
    file: REWRITE,
    handler: "Use this onClick",
    operation: "applyUseVariant",
    passes: ["sentence", "variant"],
    gesture: {
      open: () => new Session(RewritePanel, text(ESSAY), SECOND, "Second thing"),
      picked: "Second thing here.",
      run: (session, between) => {
        session.panel.fire(session.within("rewrite-sentence", "Second thing here.", "rewrite-variant-radio"), "onChange");
        between();
        const card = session.panel.all("rewrite-use").find((node) => node.props.disabled === false);
        if (card !== undefined) session.panel.fire(card, "onClick");
      },
      landed: (session, block) =>
        expect(session.markdown).toBe(above(ESSAY, block).replace("Second thing here.", "Other thing here.")),
    },
  },
  {
    file: REWRITE,
    handler: "Delete onClick",
    operation: "applyDeleteOrphan",
    passes: ["orphan"],
  },
];

const GESTURES = HANDLERS.flatMap((one) =>
  one.gesture === undefined ? [] : [[`${one.file} ${one.handler} (${one.operation})`, one.gesture] as const],
);
const ABOVE = ["## Typed above", "Typed above."];

beforeEach(() => {
  dropped.ids = [];
});

describe("the table of handlers", () => {
  it.each([OUTLINE, QUESTIONS, REORDER, REWRITE])("%s: every store operation it calls is a row", (file) => {
    const source = readFileSync(`${APP}/${file}`, "utf8").replace(/^import[\s\S]*?;$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const called = [...source.matchAll(/\b(apply[A-Z]\w*)\(/g)].map((match) => match[1]);
    expect(called.length).toBeGreaterThan(0);
    expect([...called].sort()).toEqual(HANDLERS.filter((one) => one.file === file).map((one) => one.operation).sort());
  });
});

describe.each(GESTURES)("%s", (_name, gesture) => {
  it("nothing typed: the action lands", () => {
    const session = gesture.open();
    gesture.run(session, () => undefined);
    gesture.landed(session, null);
    expect(session.alerts).toEqual([]);
  });

  it.each(ABOVE)("%s typed above before the pick-up, still pending", (block) => {
    const session = gesture.open();
    session.edit("Opening line.", `${block}\n\nOpening line.`);
    gesture.run(session, () => undefined);
    gesture.landed(session, block);
    expect(session.alerts).toEqual([]);
  });

  it.each(ABOVE)("%s typed above between the pick-up and the end, still pending", (block) => {
    const session = gesture.open();
    gesture.run(session, () => session.edit("Opening line.", `${block}\n\nOpening line.`));
    gesture.landed(session, block);
    expect(session.alerts).toEqual([]);
  });

  it.each(ABOVE)("%s typed above, and the burst timer commits between the pick-up and the end", (block) => {
    const session = gesture.open();
    gesture.run(session, () => {
      session.edit("Opening line.", `${block}\n\nOpening line.`);
      session.commit();
    });
    gesture.landed(session, block);
    expect(session.alerts).toEqual([]);
  });

  for (const role of ["picked", "over"] as const) {
    const item = gesture[role];
    if (item === undefined) continue;
    const refused = (from: string, to: string): void => {
      const session = gesture.open();
      const before = JSON.stringify(session.sidecar);
      const typeIt = (): void => session.edit(from, to);
      if (gesture.field !== true) typeIt();
      gesture.run(session, gesture.field === true ? typeIt : () => undefined);
      expect(session.markdown).toBe(session.source);
      expect(session.markdown).toBe(text(ESSAY).replace(from, to));
      expect(JSON.stringify({ ...session.sidecar, rewrites: session.sidecar.rewrites.length })).toBe(
        JSON.stringify({ ...JSON.parse(before), rewrites: JSON.parse(before).rewrites.length }),
      );
      expect(session.alerts).toHaveLength(1);
      expect(session.alerts[0]).toMatch(/Nothing was changed/);
    };

    it(`the item ${role} is gone: no byte changes, and the panel says so`, () => {
      refused(item, item.startsWith("##") ? "## Something else" : "Quite another sentence.");
    });

    it(`the item ${role} has a twin: no byte changes, and the panel says so`, () => {
      refused("Opening line.", `${item}\n\nOpening line.`);
    });
  }
});

/** Commit a pending edit and re-render, as the burst timer does. */
function commitEdit(session: Session, from: string, to: string): void {
  session.edit(from, to);
  session.commit();
}

describe("the rule's own cases", () => {
  // Two "Notes": the user picks the first, and the burst has just edited that one away. One is left,
  // and it is the other.
  const TWINS = ["# Essay", "Opening line.", "## Notes", "One.", "## Middle", "Two.", "## Notes", "Three."];

  it("a twin that was there at the pick-up is refused even when only one is left", () => {
    const session = new Session(OutlineTree, text(TWINS));
    session.edit("## Notes\n\nOne.", "## Was notes\n\nOne.");
    const active = session.row("Notes", 0);
    session.start(active);
    session.end(active, session.row("Essay"));
    expect(session.markdown).toBe(text(TWINS).replace("## Notes\n\nOne.", "## Was notes\n\nOne."));
    expect(session.alerts).toHaveLength(1);
  });

  it("with nothing typed, either twin is the one picked", () => {
    for (const [nth, moved] of [
      [0, ["# Essay", "Opening line.", "## Middle", "Two.", "## Notes", "One.", "## Notes", "Three."]],
      [1, ["# Essay", "Opening line.", "## Notes", "One.", "## Notes", "Three.", "## Middle", "Two."]],
    ] as const) {
      const session = new Session(OutlineTree, text(TWINS));
      const active = session.row("Notes", nth);
      session.start(active);
      session.end(active, session.row("Middle"));
      expect(session.markdown).toBe(text(moved));
      expect(session.alerts).toEqual([]);
    }
  });

  it("a refusal is cleared by the next action that goes through", () => {
    const session = new Session(OutlineTree, text(ESSAY));
    session.edit("Opening line.", "## Gamma\n\nOpening line.");
    drag(session, "Gamma", () => session.row("Alpha"), () => undefined);
    expect(session.alerts).toHaveLength(1);
    session.refresh();
    drag(session, "Beta", () => session.row("Alpha"), () => undefined);
    expect(session.alerts).toEqual([]);
  });

  it("two sentences the burst put in two paragraphs are not reordered", () => {
    const session = new Session(ReorderPanel, text(ESSAY), emptySidecar(), "Second thing");
    session.edit("here. Third", "here.\n\nThird");
    drag(session, "Third thing here.", () => session.row("First thing here."), () => undefined);
    expect(session.markdown).toBe(text(ESSAY).replace("here. Third", "here.\n\nThird"));
    expect(session.alerts).toEqual(["Those sentences are in two paragraphs now. Nothing was changed."]);
  });

  it("a row that has left the list by the time of the drop is refused", () => {
    const session = new Session(ReorderPanel, text(ESSAY), emptySidecar(), "Second thing");
    const [active, over] = [session.row("Last paragraph."), session.row("Middle paragraph.")];
    session.start(active);
    commitEdit(session, "Middle paragraph.", "Quite another one.");
    session.end(active, over);
    expect(session.markdown).toBe(text(ESSAY).replace("Middle paragraph.", "Quite another one."));
    expect(session.alerts).toHaveLength(1);
  });
});

describe("OutlineTree: the drop preview", () => {
  const marked = (session: Session): [string, string][] =>
    session.panel
      .all("outline-tree-row")
      .filter((node) => String(node.props.className).includes("outline-tree-drop-"))
      .map((node) => [
        textOf(session.panel.where((one) => one.props.className === "outline-tree-text", [node])[0]),
        String(node.props.className).replace(/.*outline-tree-drop-(\w+).*/, "$1"),
      ]);

  it.each([
    [0, "beside"],
    [60, "nest"],
  ])("stays on the row under the drag when the burst timer commits (dx %i, %s)", (dx, kind) => {
    const session = new Session(OutlineTree, text(ESSAY));
    const active = session.row("Gamma");
    session.start(active);
    session.move(active, session.row("Alpha"), dx);
    expect(marked(session)).toEqual([["Alpha", kind]]);
    session.edit("Opening line.", "## Typed above\n\nOpening line.");
    expect(marked(session)).toEqual([["Alpha", kind]]);
    session.commit();
    expect(marked(session)).toEqual([["Alpha", kind]]);
    session.move(active, session.row("Alpha"), dx);
    expect(marked(session)).toEqual([["Alpha", kind]]);
  });

  it("shows nothing over the dragged row, off the list, or once the dragged section is gone", () => {
    const session = new Session(OutlineTree, text(ESSAY));
    const active = session.row("Gamma");
    session.start(active);
    session.move(active, active);
    expect(marked(session)).toEqual([]);
    session.move(active, session.row("Alpha"));
    commitEdit(session, "## Gamma", "## Delta");
    expect(marked(session)).toEqual([]);
  });
});

describe("RewritePanel: Delete on an unattached entry", () => {
  /** "Second thing here." has the first entry and the unattached one is the second. */
  const both = (): Session => {
    const orphan = withVariants(ORPHANED).rewrites[0];
    return new Session(RewritePanel, text(ESSAY), { ...SECOND, rewrites: [...SECOND.rewrites, orphan] }, "Middle paragraph.");
  };
  const remove = (session: Session, holds: string): void =>
    session.panel.fire(session.within("rewrite-orphan", holds, "rewrite-orphan-delete"), "onClick");
  const left = (session: Session): string[] => [
    ...session.sidecar.rewrites.map((one) => one.anchor.text),
    ...session.sidecar.orphans.map((one) => ("anchor" in one.entry ? one.entry.anchor.text : "")),
  ];

  it("nothing typed: deletes that entry", () => {
    const session = both();
    remove(session, ORPHANED);
    expect(left(session)).toEqual(["Second thing here."]);
  });

  it("the burst leaves another entry unattached in front of it: deletes the one picked", () => {
    const session = both();
    session.edit("Second thing here.", "Quite unlike it, 42 zebras ran.");
    remove(session, ORPHANED);
    expect(left(session)).toEqual(["Second thing here."]);
    expect(session.alerts).toEqual([]);
  });

  it("the burst brings its sentence back: nothing is deleted, and the panel says so", () => {
    const session = both();
    session.edit("Opening line.", `Opening line.\n\n${ORPHANED}`);
    remove(session, ORPHANED);
    expect(left(session)).toEqual(["Second thing here.", ORPHANED]);
    expect(session.alerts).toHaveLength(1);
  });

  it("two entries that read the same: refused after a burst, and either one with nothing typed", () => {
    const orphan = withVariants(ORPHANED).rewrites[0];
    const open = (): Session => new Session(RewritePanel, text(ESSAY), { ...emptySidecar(), rewrites: [orphan, orphan] });
    const typedSession = open();
    typedSession.edit("Opening line.", "Opening lines.");
    remove(typedSession, ORPHANED);
    expect(left(typedSession)).toEqual([ORPHANED, ORPHANED]);
    expect(typedSession.alerts).toHaveLength(1);
    const still = open();
    remove(still, ORPHANED);
    expect(left(still)).toEqual([ORPHANED]);
  });
});

describe("a draft stays with its item", () => {
  /** The title of the row whose question field holds `draft`. */
  const holder = (session: Session, draft: string): string[] =>
    session.panel
      .all("outline-section")
      .filter((row) => session.panel.all("question-field", [row]).some((one) => one.props.value === draft))
      .map((row) => textOf(session.panel.all("outline-section-title", [row])[0]));
  const ask = (session: Session): void =>
    session.panel.fire(session.within("outline-section", "Beta", "question-field"), "onChange", {
      currentTarget: { value: "Why?" },
    });

  it("a question follows its section when a heading is committed above it, and a rename in place", () => {
    const session = new Session(OutlinePanel, text(ESSAY));
    ask(session);
    commitEdit(session, "Opening line.", "## Typed above\n\nOpening line.");
    expect(holder(session, "Why?")).toEqual(["Beta"]);
    commitEdit(session, "## Beta", "## Better");
    expect(holder(session, "Why?")).toEqual(["Better"]);
  });

  it("a question never lands in the row of a twin typed above it", () => {
    const session = new Session(OutlinePanel, text(ESSAY));
    ask(session);
    commitEdit(session, "Opening line.", "## Beta\n\nOpening line.");
    expect(holder(session, "Why?")).toEqual([]);
  });

  it("a field settles the burst when it takes focus, before anything is typed in it", () => {
    for (const [panel, field] of [
      [OutlinePanel, "question-field"],
      [OutlinePanel, "topic-question"],
      [RewritePanel, "rewrite-add"],
    ] as const) {
      const session = new Session(panel, text(ESSAY), emptySidecar(), "Second thing");
      session.edit("Opening line.", "Opening lines.");
      expect(session.markdown).toBe(text(ESSAY));
      session.panel.fire(session.panel.all(field)[0], "onFocus");
      expect(session.markdown).toBe(text(ESSAY).replace("Opening line.", "Opening lines."));
    }
  });

  const drafts = (session: Session, draft: string): string[] =>
    session.panel
      .all("rewrite-sentence")
      .filter((card) => session.panel.all("rewrite-add", [card]).some((one) => one.props.value === draft))
      .map((card) => textOf(session.panel.all("rewrite-sentence-text", [card])[0]));

  it("a variant draft follows its sentence, through an edit in place too", () => {
    const session = new Session(RewritePanel, text(ESSAY), emptySidecar(), "Second thing");
    session.panel.fire(session.within("rewrite-sentence", "Second thing", "rewrite-add"), "onChange", {
      target: { value: "Draft." },
    });
    commitEdit(session, "Second thing here.", "A new one. Second thing here.");
    expect(drafts(session, "Draft.")).toEqual(["Second thing here."]);
    commitEdit(session, "Second thing here.", "Second thing there.");
    expect(drafts(session, "Draft.")).toEqual(["Second thing there."]);
  });
});

/** The first, middle and last of `list`. */
function some<T>(list: readonly T[]): T[] {
  return [...new Set([0, list.length >> 1, list.length - 1])].flatMap((at) => (at in list ? [list[at]] : []));
}

describe("the rule over the corpus", () => {
  const stateOf = (markdown: string): DocumentState => ({ root: parse(markdown), sidecar: emptySidecar() });
  const canonical = new Map(FIXTURE_NAMES.map((name) => [name, format(parse(readFileSync(`${FIXTURES}/${name}`, "utf8")))]));
  const front = (state: DocumentState): number => (state.root.children[0]?.type === "yaml" ? 1 : 0);
  /** The document with a heading typed above everything but its front matter, as the source view commits it. */
  const typedAbove = (state: DocumentState): DocumentState => {
    const at = front(state);
    const { children } = state.root;
    const heading = { type: "heading" as const, depth: 2 as const, children: [{ type: "text" as const, value: "Typed above it all" }] };
    return stateOf(format({ ...state.root, children: [...children.slice(0, at), heading, ...children.slice(at)] }));
  };
  /** The first, middle and last item of `kind`, found again in `after` at `moved(place)`; a twin is refused. */
  function check<P>(kind: ItemKind<P>, before: DocumentState, after: DocumentState, moved: (place: P) => P): void {
    const items = kind.list(before);
    for (const { key, place } of some(items)) {
      const picked = pickItem(kind, before, place);
      expect(findItem(picked, before)).toBe(place);
      if (items.filter((one) => one.key === key).length > 1) {
        expect(() => findItem(picked, after)).toThrow(ItemMovedError);
      } else {
        expect(findItem(picked, after)).toEqual(moved(place));
      }
    }
  }

  it.each(FIXTURE_NAMES)("%s: a heading typed above moves every kind of item by one, and loses none", (name) => {
    const parsed = stateOf(canonical.get(name) as string);
    const after = typedAbove(parsed);
    const shift = front(parsed);
    const block = (at: number): number => (at < shift ? at : at + 1);
    // Picked in a parsed root, and in the root the rendered view commits.
    const { doc } = mdastToPM(parsed.root);
    const first = parsed.root.children[0];
    const edited = { ...parsed, root: pmToMdast({ doc, frontMatter: first?.type === "yaml" ? first : null }) };
    for (const before of [parsed, edited]) {
      check(SECTION, before, after, (index) => index + 1);
      check(BLOCK, before, after, block);
      check(SENTENCE, before, after, ([at, index]) => [block(at), index] as const);
    }
  });

  it.each(FIXTURE_NAMES)("%s: a block with a copy typed above it, or deleted, is refused", (name) => {
    const before = stateOf(canonical.get(name) as string);
    const { children } = before.root;
    const at = front(before) + ((children.length - front(before)) >> 1);
    // A document that is empty, or front matter alone, has no block to copy.
    if (children[at] === undefined) return expect(BLOCK.list(before).length).toBe(front(before));
    const lead = typedAbove(before).root.children.slice(0, front(before) + 1);
    const rest = children.slice(front(before));
    const copied = stateOf(format({ ...before.root, children: [...lead, children[at], ...lead.slice(-1), ...rest] }));
    const deleted = stateOf(format({ ...before.root, children: children.filter((_, index) => index !== at) }));
    const picked = pickItem(BLOCK, before, at);
    expect(() => findItem(picked, copied)).toThrow(/reads the same as another one/);
    expect(() => findItem(picked, deleted)).toThrow(/no longer there/);
  });

  it.each(FIXTURE_NAMES.flatMap((name) => [[name, "nothing typed"], [name, "a burst to settle"]] as const))(
    "%s, %s: a no-op action is byte-identical",
    (name, typing) => {
      const before = stateOf(canonical.get(name) as string);
      const settled = typing === "nothing typed" ? before : typedAbove(before);
      const bytes = format(settled.root);
      const same = <P>(kind: ItemKind<P>, act: (state: DocumentState, place: P) => DocumentState): void => {
        const items = kind.list(before);
        for (const { key, place } of some(items)) {
          if (settled !== before && items.filter((one) => one.key === key).length > 1) continue;
          expect(format(onItems([pickItem(kind, before, place)], act)(settled).root)).toBe(bytes);
        }
      };
      same(SECTION, (state, at) => applyOutlineDrop(state, at, at, false));
      same(SECTION, (state, at) => applyMoveSection(state, at, at));
      same(SECTION, (state, at) => applySetQuestion(state, at, ""));
      same(BLOCK, (state, at) => applyMoveBlock(state, at, at));
      same(SENTENCE, (state, [at]) => {
        const block = blocksOf(state.root).find((one) => one.path.length === 1 && one.path[0] === at);
        const count = SENTENCE.list(state).filter((one) => one.place[0] === at).length;
        return applyReorderSentences(state, block?.contentId ?? "", Array.from({ length: count }, (_, index) => index));
      });
    },
  );
});

describe("guards with no gesture of their own", () => {
  it("Use this: a variant that another writer's sidecar replaced under the panel is refused", () => {
    const session = new Session(RewritePanel, text(ESSAY), SECOND, "Second thing");
    session.panel.fire(session.within("rewrite-sentence", "Second thing here.", "rewrite-variant-radio"), "onChange");
    const button = session.within("rewrite-sentence", "Second thing here.", "rewrite-use");
    const [entry] = SECOND.rewrites;
    const replaced = { ...entry, variants: [{ text: "Not what was on screen.", createdAt: AT }] };
    session.store.getState().adoptSidecar({ ...SECOND, rewrites: [replaced] });
    session.panel.fire(button, "onClick");
    expect(session.markdown).toBe(text(ESSAY));
    expect(session.alerts).toEqual(["That variant has changed or is no longer there. Nothing was changed."]);
  });

  it("Use this: a variant another writer's sidecar moved down the list is still the one used", () => {
    const session = new Session(RewritePanel, text(ESSAY), SECOND, "Second thing");
    session.panel.fire(session.within("rewrite-sentence", "Second thing here.", "rewrite-variant-radio"), "onChange");
    const button = session.within("rewrite-sentence", "Second thing here.", "rewrite-use");
    const [entry] = SECOND.rewrites;
    const more = { ...entry, variants: [{ text: "Put in front.", createdAt: AT }, ...entry.variants] };
    session.store.getState().adoptSidecar({ ...SECOND, rewrites: [more] });
    session.panel.fire(button, "onClick");
    expect(session.markdown).toBe(text(ESSAY).replace("Second thing here.", "Other thing here."));
    expect(session.sidecar.rewrites[0].chosen).toBe(1);
  });

  it.each(GESTURES.filter(([, gesture]) => gesture.over !== undefined))(
    "%s: a twin committed above during the drag takes the row's id, and the drop is refused",
    (_name, gesture) => {
      const session = gesture.open();
      const from = gesture.picked.replace("## ", "");
      const active = session.row(from);
      session.start(active);
      // In front of the item itself, so the twin is in the same list.
      const between = ESSAY.includes(gesture.picked) ? "\n\n" : " ";
      commitEdit(session, gesture.picked, `${gesture.picked}${between}${gesture.picked}`);
      const typedText = session.markdown;
      session.end(active, session.row((gesture.over as string).replace("## ", "")));
      expect(session.markdown).toBe(typedText);
      expect(session.alerts).toHaveLength(1);
    },
  );

  it("an unattached entry is the one picked up, though another with its sentence takes its row's id", () => {
    const [orphan] = withVariants(ORPHANED).rewrites;
    const other = { ...orphan, variants: [{ text: "From elsewhere.", createdAt: AT }] };
    const session = new Session(RewritePanel, text(ESSAY), { ...emptySidecar(), rewrites: [orphan] }, "Second thing");
    const active = session.row(ORPHANED);
    session.start(active);
    session.store.getState().adoptSidecar({ ...emptySidecar(), rewrites: [other, orphan] });
    session.refresh();
    session.end(active, session.card("Second thing here."));
    expect(session.sidecar.rewrites.map((one) => one.variants)).toEqual([orphan.variants]);
    expect(session.sidecar.orphans).toHaveLength(1);
  });

  it("a place that was in no row at the pick-up is refused, in the same snapshot and in a later one", () => {
    const before = { root: parse(text(ESSAY)), sidecar: emptySidecar() };
    const after = { root: parse(text(ESSAY)), sidecar: emptySidecar() };
    expect(() => findItem(pickItem(BLOCK, before, undefined), before)).toThrow(ItemMovedError);
    expect(() => findItem(pickItem(BLOCK, before, ESSAY.length), after)).toThrow(ItemMovedError);
  });

  it("a draft does not pass to the sentence that takes its block's place while its own is still there", () => {
    const session = new Session(RewritePanel, text(ESSAY), emptySidecar(), "Middle paragraph.");
    session.panel.fire(session.panel.all("rewrite-add")[0], "onChange", { target: { value: "Draft." } });
    // The caret stays at its old position, which the typed text puts in another paragraph.
    commitEdit(session, "Middle paragraph.", "A long paragraph typed in front of it.\n\nMiddle paragraph.");
    expect(session.panel.all("rewrite-sentence-text").map(textOf)).toEqual(["A long paragraph typed in front of it."]);
    expect(session.panel.all("rewrite-add").map((node) => node.props.value)).toEqual([""]);
  });
});
