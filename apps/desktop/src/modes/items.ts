import {
  format,
  resolvedSidecar,
  sectionsOf,
  sentenceMarkdown,
  sentencesOf,
  unattachedRewrites,
  type DocumentState,
} from "@essaydown/core";
import type { ModeMutation } from "@essaydown/editor";
import type { RootContent } from "mdast";

/**
 * How a panel action finds its item (task 6.10; docs/V1.1-BACKLOG.md `[review-3-r0, dispositions]`
 * C5). A panel shows the last committed snapshot, and the source view commits a burst up to one
 * window after it was typed, so an index read from the panel can name another item by the time the
 * store mutates: `dispatch` settles the burst first, and the burst timer can also fire while a drag
 * is under way.
 *
 * **The one rule.** A handler names its item with {@link pickItem}, from the snapshot the user saw
 * when they picked it. {@link onItems} looks for the same item in the snapshot the store settled to:
 *
 * - The snapshot the item list is read from is the very one it was picked in: the item is where it was.
 * - Anything else: the item is the one with the same text, provided that text named exactly one item
 *   when it was picked and names exactly one now. An item with a twin on either side is refused, even
 *   when one of the two has just gone, because the one left may be the other one.
 *
 * An item that is not found throws {@link ItemMovedError}, so the mutation pushes nothing.
 */

/** One item of a kind: the text that identifies it, and where it is. */
interface Item<P> {
  readonly key: string;
  readonly place: P;
}

/** A kind of item a panel lists. */
export interface ItemKind<P> {
  readonly noun: string;
  /** Every item of the kind in the document, not only the ones a panel shows. */
  readonly list: (state: DocumentState) => Item<P>[];
  /** The part of the snapshot `list` reads: while it is the same object, no item has moved. */
  readonly source: (state: DocumentState) => unknown;
}

/** An item as the user picked it: `place` in `state`, or undefined when it was on no row any more. */
export interface PickedItem<P> {
  readonly kind: ItemKind<P>;
  readonly state: DocumentState;
  readonly place: P | undefined;
}

export class ItemMovedError extends Error {}

/** A block's own Markdown, which no neighbour changes. */
function blockMarkdown(node: RootContent): string {
  return format({ type: "root", children: [node] });
}

/** A section, by its index in `sectionsOf`; identified by its heading's Markdown. */
export const SECTION: ItemKind<number> = {
  noun: "section",
  list: ({ root }) => sectionsOf(root).map((one, place) => ({ key: blockMarkdown(one.heading), place })),
  source: ({ root }) => root,
};

/** A top-level block, by its index in the root; identified by its Markdown. */
export const BLOCK: ItemKind<number> = {
  noun: "paragraph",
  list: ({ root }) => root.children.map((node, place) => ({ key: blockMarkdown(node), place })),
  source: ({ root }) => root,
};

/** A sentence of a top-level paragraph, by `[block, sentence]`; identified by its Markdown. */
export const SENTENCE: ItemKind<readonly [number, number]> = {
  noun: "sentence",
  list: ({ root }) =>
    root.children.flatMap((node, at) =>
      node.type !== "paragraph"
        ? []
        : sentencesOf(node).map(({ index }) => ({ key: sentenceMarkdown(node, index), place: [at, index] as const })),
    ),
  source: ({ root }) => root,
};

/** An unattached rewrite, by its index in the resolved sidecar's orphans; identified by its content. */
export const ORPHAN: ItemKind<number> = {
  noun: "unattached rewrite",
  list: (state) =>
    unattachedRewrites(state).map(({ index, entry }) => ({
      key: JSON.stringify([entry.anchor.hash, entry.anchor.text, entry.variants, entry.chosen, entry.history]),
      place: index,
    })),
  source: (state) => state,
};

/** A variant, by its sentence's place and its index in the entry; identified by both texts. */
export const VARIANT: ItemKind<readonly [number, number, number]> = {
  noun: "variant",
  list: (state) =>
    resolvedSidecar(state).rewrites.flatMap(({ anchor, variants }) =>
      variants.map((variant, index) => ({
        key: JSON.stringify([anchor.hash, variant.text, variant.createdAt]),
        place: [anchor.pos[0], anchor.pos[1], index] as const,
      })),
    ),
  source: (state) => state,
};

/** The item of `kind` at `place` in `state`, the snapshot the user picked it in. */
export function pickItem<P>(kind: ItemKind<P>, state: DocumentState, place: P | undefined): PickedItem<P> {
  return { kind, state, place };
}

/** Where the picked item is in `settled`, by the rule above. Throws {@link ItemMovedError}. */
export function findItem<P>({ kind, state, place }: PickedItem<P>, settled: DocumentState): P {
  const refuse = (why: string): never => {
    throw new ItemMovedError(`That ${kind.noun} ${why}. Nothing was changed.`);
  };
  if (place === undefined) return refuse("is no longer there");
  if (kind.source(state) === kind.source(settled)) return place;
  const before = kind.list(state);
  const picked = before.find((one) => String(one.place) === String(place));
  if (picked === undefined) return refuse("is no longer there");
  const same = (list: readonly Item<P>[]): Item<P>[] => list.filter((one) => one.key === picked.key);
  const now = same(kind.list(settled));
  if (now.length === 0) return refuse("has changed or is no longer there");
  if (now.length > 1 || same(before).length > 1) return refuse("reads the same as another one, and the document has just changed, so it is not clear which is meant");
  return now[0].place;
}

/**
 * The store mutation that finds every item of `items` in the snapshot it is given — the settled one,
 * because the store's `dispatch` settles before it calls a mutation — and hands their places on.
 */
export function onItems<P extends readonly unknown[]>(
  items: { readonly [K in keyof P]: PickedItem<P[K]> },
  mutation: (state: DocumentState, ...places: P) => DocumentState,
): ModeMutation {
  return (state) => mutation(state, ...(items.map((item) => findItem(item, state)) as unknown as P));
}

/**
 * Ids for the rows of a drag list, one per key, that follow a row when others come or go above it — a
 * React key and a `@dnd-kit` id, where an index would name another row. Equal keys are told apart
 * by their order, so an id is never an identity: a handler turns it back into a place with the list
 * it was made for, and {@link pickItem} takes it from there.
 */
export function rowIds(prefix: string, keys: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return keys.map((key) => {
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    return `${prefix}-${nth}-${key}`;
  });
}

/** A row that holds an unsent draft: its item's text and place, and the id the draft is kept under. */
export interface Row {
  readonly id: number;
  readonly key: string;
  readonly place: string;
}

/**
 * The next rows, each keeping the id of the previous row it continues, so that a draft stays
 * with its item:
 *
 * - the row with the same text, when that text names one row on both sides;
 * - else the row at the same place, when that one's text is nowhere in the document any more
 *   (`gone`) — the item was edited where it stands.
 *
 * Any other row is a new one. `gone` is asked only for a row the first rule left over.
 */
export function carryRows(
  previous: readonly Row[],
  next: readonly { readonly key: string; readonly place: string }[],
  gone: (key: string) => boolean,
): Row[] {
  const alone = (list: readonly { readonly key: string }[], key: string): boolean =>
    list.filter((one) => one.key === key).length === 1;
  let fresh = previous.reduce((most, row) => Math.max(most, row.id), -1) + 1;
  return next.map(({ key, place }) => {
    const same = previous.find((row) => row.key === key);
    const there = previous.find((row) => row.place === place);
    if (same !== undefined && alone(previous, key) && alone(next, key)) return { id: same.id, key, place };
    if (there !== undefined && (there.key === key || gone(there.key))) return { id: there.id, key, place };
    fresh += 1;
    return { id: fresh - 1, key, place };
  });
}
