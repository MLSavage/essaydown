import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Root } from "mdast";
import { emptySidecar, paragraphText, parse } from "@essaydown/core";
import { splitBlock } from "prosemirror-commands";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState, NodeSelection, Selection, TextSelection, type Transaction } from "prosemirror-state";
import { caretBlock } from "../src/cursor-block.js";
import { editorPlugins } from "../src/input.js";
import { mdastToPM, pmToMdast, schema } from "../src/schema.js";
import { bindProseMirror, createDocumentStore, type BoundView } from "../src/store.js";

/**
 * Task 6.9 (backlog `[review-3-r0, dispositions]` C4 = Sol 4): the block Rewrite and Reorder act on
 * is the one holding the caret in the document the user sees, empty paragraphs included. Every case
 * runs through the store and the rendered view's binding, and asks {@link caretBlock}, which is the
 * one lookup both panels make.
 *
 * The rule for a caret in a paragraph with no Markdown (empty, or only whitespace): there is no
 * active block, never a neighbour.
 */

const FIXTURES = fileURLToPath(new URL("../../../fixtures/markdown", import.meta.url));
const NAMES = Object.keys(
  JSON.parse(readFileSync(`${FIXTURES}/index.json`, "utf8")) as Record<string, unknown>,
).sort();
const fixture = (name: string): string => readFileSync(`${FIXTURES}/${name}`, "utf8");

class FakeView implements BoundView {
  state: EditorState;

  constructor(root: Root) {
    this.state = EditorState.create({ doc: mdastToPM(root).doc, plugins: editorPlugins() });
  }

  updateState(state: EditorState): void {
    this.state = state;
  }
}

function open(markdown: string) {
  const root = parse(markdown);
  const store = createDocumentStore(root, emptySidecar());
  const view = new FakeView(root);
  const binding = bindProseMirror(store, view);
  return {
    store,
    view,
    binding,
    root: (): Root => store.getState().document.root,
    resolved: () => caretBlock(store.getState()),
    edit(change: (tr: Transaction) => Transaction): void {
      binding.dispatch(change(view.state.tr));
    },
    caret(pos: number): void {
      binding.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
    },
    enter(): void {
      splitBlock(view.state, binding.dispatch);
    },
    type(text: string): void {
      for (const character of text) binding.dispatch(view.state.tr.insertText(character));
    },
  };
}

type Opened = ReturnType<typeof open>;

const empties = (count: number): PMNode[] => Array.from({ length: count }, () => schema.node("paragraph"));

/** Each top-level block of the live document that is not an empty paragraph, with its position. */
function blocksIn(doc: PMNode): { node: PMNode; pos: number }[] {
  const out: { node: PMNode; pos: number }[] = [];
  doc.forEach((node, pos) => {
    if (node.type !== schema.nodes.paragraph || node.content.size > 0) out.push({ node, pos });
  });
  return out;
}

/** What the converter makes of one live top-level block alone; undefined when it drops it. */
function alone(node: PMNode): unknown {
  return pmToMdast({ doc: schema.node("doc", null, [node]), frontMatter: null }).children[0];
}

/** The selections a user can have in the block at `pos`: a caret at its first and last text
 * position, or, for a block with no text position, the block itself selected. */
function selectionsIn(doc: PMNode, node: PMNode, pos: number): Selection[] {
  const carets: number[] = [];
  if (node.isTextblock) carets.push(pos + 1, pos + 1 + node.content.size);
  node.descendants((child, at) => {
    if (child.isTextblock) carets.push(pos + 1 + at + 1, pos + 1 + at + 1 + child.content.size);
    return true;
  });
  if (carets.length === 0) return [NodeSelection.create(doc, pos)];
  return [Math.min(...carets), Math.max(...carets)].map((at) => TextSelection.create(doc, at));
}

/** Assert, for a caret in every block of the live document, that the resolved block is that block. */
function expectEveryBlockResolved(context: Opened, label: string): number {
  const doc = context.view.state.doc;
  const root = context.root();
  const shift = root.children[0]?.type === "yaml" ? 1 : 0;
  let at = shift;
  let asked = 0;
  for (const { node, pos } of blocksIn(doc)) {
    const own = alone(node);
    for (const selection of selectionsIn(doc, node, pos)) {
      context.edit((tr) => tr.setSelection(selection));
      const resolved = context.resolved();
      expect(resolved?.at ?? null, `${label}: caret ${selection.head}`).toBe(own === undefined ? null : at);
      if (resolved !== null) expect(root.children[resolved.at], label).toEqual(own);
      asked += 1;
    }
    if (own !== undefined) at += 1;
  }
  expect(at, `${label}: every block of the root was asked about`).toBe(root.children.length);
  return asked;
}

const KINDS = [
  { kind: "paragraph", markdown: "Target one. Target two." },
  { kind: "heading", markdown: "## Target one" },
  { kind: "list", markdown: "- First item\n- Target one" },
  { kind: "blockquote", markdown: "> Target one. Target two." },
] as const;

describe("caretBlock: the block holding the caret, whatever empty paragraphs are open", () => {
  for (const { kind, markdown } of KINDS) {
    for (const count of [1, 2, 3]) {
      for (const place of ["above", "between", "below"] as const) {
        it(`${count} empty paragraph(s) ${place}, caret in a ${kind}`, () => {
          const context = open(`Above.\n\nNext.\n\n${markdown}\n\nBelow.\n\nLast.\n`);
          const starts = blocksIn(context.view.state.doc).map(({ pos }) => pos);
          const at = { above: starts[0], between: starts[2], below: starts[3] }[place];
          context.edit((tr) => tr.insert(at, empties(count)));
          let target = -1;
          context.view.state.doc.descendants((node, pos) => {
            if (node.isText && node.text?.includes("Target") === true) target = pos;
            return true;
          });
          for (const offset of [0, 4, "Target one".length]) {
            context.caret(target + offset);
            const resolved = context.resolved();
            expect(resolved?.at).toBe(2);
            expect(context.root().children[2].type).toBe(kind);
            expect(resolved?.offset).toBe(kind === "paragraph" ? offset : null);
          }
          expectEveryBlockResolved(context, kind);
        });
      }
    }
  }

  it("Enter, Enter, type: the typed paragraph is the resolved one, below front matter too", () => {
    for (const [front, shift] of [["", 0], ["---\ntitle: T\n---\n\n", 1]] as const) {
      const context = open(`${front}One.\n\nTwo.\n`);
      context.caret(1 + "One.".length);
      context.enter();
      context.enter();
      context.type("New.");
      expect(context.resolved()).toEqual({ at: 1 + shift, offset: 4 });
      expect(context.root().children[1 + shift]).toMatchObject({ children: [{ value: "New." }] });
    }
  });

  it("an empty paragraph is no active block, wherever it is, until something is typed in it", () => {
    const context = open("One.\n\nTwo.\n");
    context.edit((tr) => tr.insert(tr.doc.content.size, empties(1)).insert(6, empties(2)).insert(0, empties(1)));
    const seen: number[] = [];
    context.view.state.doc.forEach((node, pos) => {
      if (node.content.size === 0) seen.push(pos + 1);
    });
    expect(seen).toHaveLength(4);
    for (const pos of seen) {
      context.caret(pos);
      expect(context.resolved(), `caret ${pos}`).toBeNull();
    }
    context.caret(seen[1]);
    context.type(" ");
    expect(context.resolved(), "only whitespace").toBeNull();
    context.type("x");
    expect(context.resolved()).toEqual({ at: 1, offset: 1 });
  });

  it("a blank document has no active block; an empty paragraph in a list item is in its list", () => {
    expect(open("").resolved()).toBeNull();
    const context = open("One.\n\n- a\n");
    context.caret(10);
    context.enter();
    expect(context.view.state.selection.$head.parent.content.size).toBe(0);
    expect(context.view.state.selection.$head.depth).toBeGreaterThan(1);
    expect(context.resolved()).toEqual({ at: 1, offset: null });
  });
});

describe("caretBlock: the document the cursor is resolved in", () => {
  it("whitespace typed at a paragraph's edges is not counted, and moves no later block", () => {
    const context = open("One. Two.\n\nThree. Four.\n");
    context.caret(1);
    context.type("   ");
    context.caret(1 + "   One. Two.".length);
    context.type("  ");
    const offsets = [0, 3, 4, 8, 12, 14].map((inner) => {
      context.caret(1 + inner);
      return context.resolved();
    });
    expect(offsets.map((one) => one?.at)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(offsets.map((one) => one?.offset)).toEqual([0, 0, 1, 5, 9, 9]);
    const next = context.view.state.doc.child(0).nodeSize + 1;
    context.caret(next + "Three. ".length);
    expect(context.resolved()).toEqual({ at: 1, offset: "Three. ".length });
  });

  it("a selected block with no text is that block: first, middle and last, empty paragraphs around it", () => {
    const context = open("---\n\nOne.\n\n<div>x</div>\n\nTwo.\n\n***\n");
    context.edit((tr) => blocksIn(tr.doc).reduceRight((next, { pos }) => next.insert(pos, empties(2)), tr));
    const seen: (number | undefined)[] = [];
    for (const { node, pos } of blocksIn(context.view.state.doc)) {
      if (node.isTextblock) continue;
      context.edit((tr) => tr.setSelection(NodeSelection.create(tr.doc, pos)));
      seen.push(context.resolved()?.at);
    }
    expect(seen).toEqual([0, 2, 4]);
  });

  it("a document just opened keeps a whitespace-only paragraph its bytes spell, and it is a block", () => {
    const context = open("One.\n\n&#32;\n\nTwo.\n");
    expect(context.root().children).toHaveLength(3);
    context.caret(context.view.state.doc.content.size - 1);
    expect(context.resolved()).toEqual({ at: 2, offset: 4 });
    // The first edit commits a root without it; the same caret is then in the block before.
    context.type("x");
    expect(context.root().children).toHaveLength(2);
    expect(context.resolved()).toEqual({ at: 1, offset: 5 });
  });

  it("an undo and a mode mutation hand the panels the pulled document with the pulled caret", () => {
    const context = open("One.\n\nTwo.\n\nThree.\n");
    context.caret(1 + "One.".length);
    context.enter();
    context.enter();
    context.type("New.");
    context.store.getState().dispatch((state) => ({
      ...state,
      root: { ...state.root, children: state.root.children.slice(0, 3) },
    }));
    expect(context.store.getState().cursorDocument).toMatchObject({ doc: context.view.state.doc, sources: null });
    expect(context.store.getState().cursorDocument?.root).toBe(context.root());
    expectEveryBlockResolved(context, "after a mutation");
    context.store.getState().undo();
    expect(context.store.getState().cursorDocument?.root).toBe(context.root());
    expectEveryBlockResolved(context, "after an undo");
  });

  it("with the rendered view gone, its caret's block holds until the root moves on without it", () => {
    const context = open("One.\n\nTwo.\n\nThree.\n");
    context.caret(1 + "One.".length);
    context.enter();
    context.enter();
    context.type("New.");
    context.binding.destroy();
    expect(context.resolved()).toEqual({ at: 1, offset: 4 });
    // A shorter root from the source view: the cursor is past its rebuilt document, so no block.
    context.store.getState().commit(parse("A.\n"), emptySidecar());
    expect(context.resolved()).toBeNull();
    context.store.getState().commit(parse("A longer paragraph.\n"), emptySidecar());
    expect(context.resolved()?.at).toBe(0);
  });

  it("a cursor reported without a document is resolved in the root's own; none reported is no block", () => {
    const store = createDocumentStore(parse("One.\n\nTwo.\n"), emptySidecar());
    expect(caretBlock(store.getState())).toBeNull();
    store.getState().setCursor(8);
    expect(caretBlock(store.getState())).toEqual({ at: 1, offset: 1 });
  });
});

/** The corpus leg's document: an empty paragraph typed before every top-level block, then the
 * first character of every block deleted, each as one transaction over the whole document. */
function openWithFirstCharactersDeleted(name: string): Opened {
  const context = open(fixture(name));
  const blocks = blocksIn(context.view.state.doc);
  context.edit((tr) => blocks.reduceRight((next, { pos }) => next.insert(pos, empties(1)), tr));
  context.edit((tr) => {
    const cuts: { from: number; to: number }[] = [];
    for (const { node, pos } of blocksIn(tr.doc)) {
      let cut = false;
      tr.doc.nodesBetween(pos, pos + node.nodeSize, (child, at) => {
        if (!cut && child.isText) {
          cuts.push({ from: at, to: at + [...(child.text as string)][0].length });
          cut = true;
        }
        return !cut;
      });
    }
    return cuts.reduceRight((next, { from, to }) => next.delete(from, to), tr);
  });
  return context;
}

/** The typing leg is split into this many tests so that each stays well inside the time limit. */
const SHARES = [0, 1, 2, 3] as const;

/** Every position of every paragraph in one share: paragraph i belongs to share i mod the count. */
function typingPositions(doc: PMNode, share: number): { node: PMNode; pos: number; inner: number }[] {
  return blocksIn(doc)
    .filter(({ node }) => node.type === schema.nodes.paragraph)
    .filter((_, index) => index % SHARES.length === share)
    .flatMap(({ node, pos }) =>
      Array.from({ length: node.content.size + 1 }, (_, inner) => ({ node, pos, inner })),
    );
}

describe("caretBlock over the corpus, seeded from the writing surface", () => {
  it.each(NAMES)("an empty paragraph typed before every top-level block: %s", (name) => {
    const context = open(fixture(name));
    const blocks = blocksIn(context.view.state.doc);
    context.edit((tr) => blocks.reduceRight((next, { pos }) => next.insert(pos, empties(1)), tr));
    const asked = expectEveryBlockResolved(context, name);
    expect(asked).toBeGreaterThanOrEqual(blocks.length);
  });

  it.each(NAMES)("then the first character of every block deleted: %s", (name) => {
    expectEveryBlockResolved(openWithFirstCharactersDeleted(name), name);
  });

  // The offset names the character it names in the root: a character typed at the caret is found
  // there in the paragraph's plain text (or, past the last kept character, at its end).
  for (const share of SHARES) {
    it.each(NAMES)(`and typed at every position of paragraph share ${share + 1} of ${SHARES.length}: %s`, (name) => {
      const context = openWithFirstCharactersDeleted(name);
      const root = context.root();
      for (const { node, pos, inner } of typingPositions(context.view.state.doc, share)) {
        context.caret(pos + 1 + inner);
        const resolved = context.resolved();
        if (resolved === null) continue;
        const paragraph = root.children[resolved.at];
        if (paragraph.type !== "paragraph") throw new Error(`${name}: not a paragraph`);
        const typed = alone(EditorState.create({ doc: node }).tr.insertText("\uE000", inner).doc);
        const index = paragraphText(typed as typeof paragraph).indexOf("\uE000");
        expect(resolved.offset, `${name}: ${pos + 1 + inner}`).toBe(Math.min(index, paragraphText(paragraph).length));
      }
    });
  }

  it.each(NAMES)("the shares hold every paragraph and position of the document, each once: %s", (name) => {
    const doc = openWithFirstCharactersDeleted(name).view.state.doc;
    const paragraphs: number[] = [];
    const positions: number[] = [];
    doc.forEach((node, pos) => {
      if (node.type !== schema.nodes.paragraph || node.content.size === 0) return;
      paragraphs.push(pos);
      for (let inner = 0; inner <= node.content.size; inner += 1) positions.push(pos + 1 + inner);
    });
    const shared = SHARES.flatMap((share) => typingPositions(doc, share));
    const ascending = (a: number, b: number): number => a - b;
    expect([...new Set(shared.map(({ pos }) => pos))].sort(ascending)).toEqual(paragraphs);
    expect(shared.map(({ pos, inner }) => pos + 1 + inner).sort(ascending)).toEqual(positions);
  });
});
