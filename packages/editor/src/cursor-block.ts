import type { Root } from "mdast";
import { Fragment, type Node as PMNode } from "prosemirror-model";
import { LINE_ENDING, keptCharacters, mdastToPM, schema } from "./schema.js";

/**
 * Where a ProseMirror position sits in document terms (Rewrite mode, task 3.4): the index of the
 * top-level block that contains it, and — when that block is a paragraph — the offset into the
 * paragraph's plain text as `core`'s `paragraphText` counts it, which is what sentence ranges
 * index.
 *
 * `block` counts the mdast root's children minus the `yaml` front matter (`mdastToPM` leaves it out
 * of the doc); {@link caretBlock} adds it back.
 */
export interface CursorBlock {
  readonly block: number;
  /** Plain-text offset of the position in its top-level paragraph; null for any other block. */
  readonly offset: number | null;
}

/**
 * The document a cursor is a position in, and the root that document shows (task 6.9). The rendered
 * view's document is the live one: it holds the empty paragraphs Enter-Enter opened and the
 * whitespace typed at a block's edges, and the root holds neither, so a document rebuilt from the
 * root puts every later block somewhere else.
 */
export interface CursorDocument {
  readonly doc: PMNode;
  readonly root: Root;
  /**
   * `pmToMdastWithSources`' list for `doc` when `root` was converted **from** it (a committed
   * edit): the doc block of each root child. Null when `doc` was built **from** `root` (a document
   * opened, an undo, a mode mutation): one block per child, every character kept.
   */
  readonly sources: readonly number[] | null;
}

/**
 * The plain text an inline leaf stands for, as `paragraphText` reads its mdast twin: an image's
 * alt, inline html's raw value, a hard break's single space.
 */
function leafText(leaf: PMNode): string {
  if (leaf.type.name === "image") return (leaf.attrs.alt as string | null) ?? "";
  if (leaf.type.name === "raw_inline") return leaf.attrs.value as string;
  return " ";
}

/**
 * {@link CursorBlock} of `position` in `doc`, or null when the position is outside the doc or in a
 * block the root does not hold. **That is the one rule for a caret in a paragraph with no Markdown
 * (empty, or only whitespace): it is in no block, never in a neighbour**, so the mode panels show
 * no active block until something is typed there. An empty paragraph nested in a list or a
 * quotation is still inside that block.
 *
 * **Ownership of the positions between blocks:** a position between two top-level blocks belongs to
 * the block before it, and the document's first position to the first block. The view reports one
 * only when a whole block is selected (a rule, a raw box), and `selection.head` is then the
 * position after it.
 *
 * `sources` is {@link CursorDocument.sources}. With it, the offset counts the characters the
 * conversion kept ({@link keptCharacters}), so whitespace it strips at the paragraph's edges is not
 * counted: a position inside it is the next kept character's, or the paragraph's end.
 */
export function cursorBlock(
  doc: PMNode,
  position: number,
  sources: readonly number[] | null = null,
): CursorBlock | null {
  if (!Number.isInteger(position) || position < 0 || position > doc.content.size) return null;
  const $pos = doc.resolve(position);
  const live = $pos.depth === 0 ? Math.max($pos.index(0) - 1, 0) : $pos.index(0);
  const block = sources === null ? live : sources.indexOf(live);
  if (block === -1) return null;
  if ($pos.depth !== 1 || $pos.parent.type !== schema.nodes.paragraph) return { block, offset: null };
  let content = $pos.parent.content;
  let end = $pos.parentOffset;
  if (sources !== null) {
    const kept = keptCharacters(content.content, LINE_ENDING);
    content = Fragment.from(kept.nodes);
    end = kept.offsetOf(end);
  }
  return { block, offset: content.textBetween(0, end, "", leafText).length };
}

/** The caret's block as an index into the root's children, front matter counted. */
export interface CaretBlock {
  readonly at: number;
  /** {@link CursorBlock.offset}. */
  readonly offset: number | null;
}

/** The part of the document store {@link caretBlock} reads. */
export interface CaretState {
  readonly document: { readonly root: Root };
  readonly cursor: number | null;
  readonly cursorDocument: CursorDocument | null;
}

/**
 * The block of the store's root that holds the rendered view's caret, or null when there is none:
 * no view has reported a caret, or it is in a paragraph the root does not hold (the rule in
 * {@link cursorBlock}). The one lookup Rewrite and Reorder make (task 6.9).
 *
 * The cursor is resolved in the document it was reported with. When the root has moved on without
 * the rendered view — an edit or a mode change made while the source view is mounted — that
 * document no longer says which child is which, and the cursor is resolved in one rebuilt from the
 * root, as before: the source view's caret not driving the panels is a recorded cut
 * (docs/V1.1-BACKLOG.md `[3.19, …]`).
 */
export function caretBlock({ document: { root }, cursor, cursorDocument }: CaretState): CaretBlock | null {
  if (cursor === null) return null;
  const { doc, sources } =
    cursorDocument?.root === root ? cursorDocument : { doc: mdastToPM(root).doc, sources: null };
  const found = cursorBlock(doc, cursor, sources);
  if (found === null) return null;
  const at = found.block + (root.children[0]?.type === "yaml" ? 1 : 0);
  // An empty root's document still holds one empty paragraph, which is no child of it.
  return at < root.children.length ? { at, offset: found.offset } : null;
}
