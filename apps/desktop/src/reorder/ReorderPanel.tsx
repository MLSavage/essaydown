import { useMemo, useRef, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { Root } from "mdast";
import {
  applyMoveBlock,
  applyMoveSection,
  applyReorderSentences,
  blocksOf,
  normalizedText,
  outlineOf,
  rewriteCards,
  type DocumentState,
} from "@essaydown/core";
import { caretBlock, type DocumentStore } from "@essaydown/editor";
import { useDocumentState } from "../outline/outline-view";
import {
  BLOCK,
  ItemMovedError,
  SECTION,
  SENTENCE,
  onItems,
  pickItem,
  rowIds,
  type ItemKind,
  type PickedItem,
} from "../modes/items";
import { useStoreUndoKeys } from "../modes/undo-keys";
import { useActions } from "../modes/use-actions";

interface Props {
  readonly store: DocumentStore;
  /** Cmd (macOS) or Ctrl (elsewhere), as the mode chords and the editor's `Mod-` read it. */
  readonly mac: boolean;
}

/** The caret's top-level block and the blocks between the headings around it (its section's own). */
interface Focus {
  readonly at: number;
  readonly blocks: readonly number[];
}

function isHeading(root: Root, at: number): boolean {
  return root.children[at]?.type === "heading";
}

function focusOf(root: Root, at: number): Focus {
  const shift = root.children[0]?.type === "yaml" ? 1 : 0;
  let first = at;
  while (first > shift && !isHeading(root, first)) first -= 1;
  if (isHeading(root, first)) first += 1;
  let last = at;
  while (last + 1 < root.children.length && !isHeading(root, last + 1)) last += 1;
  const blocks: number[] = [];
  for (let index = first; index <= last; index += 1) blocks.push(index);
  return { at, blocks };
}

/** `state` with sentence `from` moved to where sentence `to` of the same paragraph is. */
function moveSentence(
  state: DocumentState,
  [at, from]: readonly [number, number],
  [target, to]: readonly [number, number],
): DocumentState {
  if (at !== target) throw new ItemMovedError("Those sentences are in two paragraphs now. Nothing was changed.");
  // Both places are sentences of the settled document's paragraph `at`, so its block and cards exist.
  const block = blocksOf(state.root).find((one) => one.path.length === 1 && one.path[0] === at);
  const cards = rewriteCards(state, at);
  if (block === undefined || cards === null) return state;
  const order = arrayMove(
    cards.map((_, index) => index),
    from,
    to,
  );
  return applyReorderSentences(state, block.contentId, order);
}

const PREVIEW_LENGTH = 90;

function preview(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`;
}

/**
 * Reorder mode's right sidebar (PRD §6.3, task 3.5): the sentence chips of the caret's paragraph,
 * the block cards of the caret's section (the blocks between the headings around it), and the
 * section tree of the whole essay. Each list is a `@dnd-kit/sortable` list in its own
 * `DndContext`, so an item drops only among its own kind.
 *
 * Pointer and keyboard both drive every list: a pointer drag starts after 4 px of movement on an
 * item's handle; the handle takes Space (or Enter) to pick up, arrows to move one item at a time
 * (`sortableKeyboardCoordinates`), Space (or Enter) to drop, Escape to cancel. A drop is one store
 * mutation — `applyReorderSentences`, `applyMoveBlock` or `applyMoveSection` from `core`, each of
 * which carries the sidecar's anchors with the moved item — so one undo step holding both the
 * Markdown and the sidecar (§6.5); Cmd/Ctrl+Z outside the editor steps the store like the editor's
 * keymap does.
 *
 * A drop onto the item's own place changes nothing and pushes nothing.
 *
 * An item is named when it is picked up and the one it lands on when it is dropped, and both are
 * found again in the settled document (`modes/items.ts`): a burst typed in the source view may be
 * committed during the drag or by the drop itself. A drop that finds either of them gone or
 * ambiguous changes nothing and says so here.
 */
export default function ReorderPanel({ store, mac }: Props) {
  const document = useDocumentState(store);
  const cursor = useSyncExternalStore(store.subscribe, () => store.getState().cursor);
  const cursorDocument = useSyncExternalStore(store.subscribe, () => store.getState().cursorDocument);
  const { error, run } = useActions(store);
  const focus = useMemo(() => {
    const caret = caretBlock({ document, cursor, cursorDocument });
    return caret === null ? null : focusOf(document.root, caret.at);
  }, [document, cursor, cursorDocument]);
  const sentences = useMemo(() => (focus === null ? null : rewriteCards(document, focus.at)), [document, focus]);
  const sections = useMemo(() => outlineOf(document), [document]);
  useStoreUndoKeys(store, mac);

  const dropSentence = (from: PickedItem<readonly [number, number]>, to: PickedItem<readonly [number, number]>): void => {
    run(onItems([from, to], moveSentence));
  };
  const dropBlock = (from: PickedItem<number>, to: PickedItem<number>): void => {
    run(onItems([from, to], (state, at, target) => applyMoveBlock(state, at, target)));
  };
  const dropSection = (from: PickedItem<number>, to: PickedItem<number>): void => {
    run(onItems([from, to], (state, at, target) => applyMoveSection(state, at, target)));
  };

  const chipIds = rowIds("chip", (sentences ?? []).map((sentence) => sentence.markdown));
  const blockTexts = (focus?.blocks ?? []).map((at) => normalizedText(document.root.children[at]));
  const blockIds = rowIds("block", blockTexts);
  const sectionIds = rowIds("section", sections.map((section) => section.text));

  return (
    <aside className="reorder-panel" data-testid="reorder-panel" aria-label="Reorder">
      <div className="reorder-header">
        <span className="reorder-title">Reorder</span>
      </div>
      {error !== null && (
        <p className="reorder-error" role="alert" data-testid="reorder-error">
          {error}
        </p>
      )}
      <section className="reorder-group" data-testid="reorder-sentences">
        <h3 className="reorder-group-title">Sentences</h3>
        {sentences === null || sentences.length === 0 ? (
          <p className="reorder-empty">Put the caret in a paragraph to reorder its sentences.</p>
        ) : (
          <SortableList
            kind={SENTENCE}
            state={document}
            ids={chipIds}
            places={sentences.map((sentence) => sentence.pos)}
            onDrop={dropSentence}
          >
            {sentences.map((sentence, index) => (
              <SortableItem
                key={chipIds[index]}
                id={chipIds[index]}
                testid="reorder-sentence"
                index={index}
                label={sentence.markdown}
              >
                {sentence.markdown}
              </SortableItem>
            ))}
          </SortableList>
        )}
      </section>
      <section className="reorder-group" data-testid="reorder-blocks">
        <h3 className="reorder-group-title">Paragraphs</h3>
        {focus === null || focus.blocks.length === 0 ? (
          <p className="reorder-empty">Put the caret in a section to reorder its paragraphs.</p>
        ) : (
          <SortableList kind={BLOCK} state={document} ids={blockIds} places={focus.blocks} onDrop={dropBlock}>
            {focus.blocks.map((at, row) => {
              const node = document.root.children[at];
              const text = preview(blockTexts[row]);
              return (
                <SortableItem
                  key={blockIds[row]}
                  id={blockIds[row]}
                  testid="reorder-block"
                  index={at}
                  kind={node.type}
                  label={text}
                >
                  {node.type !== "paragraph" && <span className="reorder-kind">{node.type}</span>}
                  {text}
                </SortableItem>
              );
            })}
          </SortableList>
        )}
      </section>
      <section className="reorder-group" data-testid="reorder-sections">
        <h3 className="reorder-group-title">Sections</h3>
        {sections.length === 0 ? (
          <p className="reorder-empty">This essay has no headings.</p>
        ) : (
          <SortableList
            kind={SECTION}
            state={document}
            ids={sectionIds}
            places={sections.map((section) => section.index)}
            onDrop={dropSection}
          >
            {sections.map((section) => (
              <SortableItem
                key={sectionIds[section.index]}
                id={sectionIds[section.index]}
                testid="reorder-section"
                index={section.index}
                depth={section.depth}
                label={section.text}
              >
                {section.text}
              </SortableItem>
            ))}
          </SortableList>
        )}
      </section>
    </aside>
  );
}

interface ListProps<P> {
  readonly kind: ItemKind<P>;
  /** The snapshot the rows were made from. */
  readonly state: DocumentState;
  /** The rows' ids and, one for one, the places of the items they show. */
  readonly ids: readonly string[];
  readonly places: readonly P[];
  /** A drop of one row on another, both named in the snapshot they were on screen in. */
  readonly onDrop: (from: PickedItem<P>, to: PickedItem<P>) => void;
  readonly children: ReactNode;
}

function SortableList<P>({ kind, state, ids, places, onDrop, children }: ListProps<P>) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  /** The item picked up: named then, because its row may be another's by the time of the drop. */
  const from = useRef<PickedItem<P> | null>(null);
  const picked = (id: string | number): PickedItem<P> => pickItem(kind, state, places[ids.indexOf(String(id))]);
  const onDragStart = (event: DragStartEvent): void => {
    from.current = picked(event.active.id);
  };
  const onDragEnd = (event: DragEndEvent): void => {
    if (from.current === null || event.over === null || event.over.id === event.active.id) return;
    onDrop(from.current, picked(event.over.id));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={onDragStart} onDragEnd={onDragEnd}>
      <SortableContext items={[...ids]} strategy={verticalListSortingStrategy}>
        <ol className="reorder-list">{children}</ol>
      </SortableContext>
    </DndContext>
  );
}

interface ItemProps {
  readonly id: string;
  readonly testid: string;
  readonly index: number;
  readonly label: string;
  readonly kind?: string;
  readonly depth?: number;
  readonly children: ReactNode;
}

function SortableItem({ id, testid, index, label, kind, depth, children }: ItemProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style: CSSProperties = {
    paddingLeft: depth === undefined ? undefined : `${8 + (depth - 1) * 14}px`,
    transform: transform === null ? undefined : `translate3d(${transform.x}px, ${transform.y}px, 0)`,
    transition,
    zIndex: isDragging ? 1 : undefined,
    position: isDragging ? "relative" : undefined,
  };
  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`reorder-item${isDragging ? " reorder-item-dragging" : ""}`}
      data-testid={testid}
      data-index={index}
      data-kind={kind}
      data-depth={depth}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className="reorder-handle"
        data-testid={`${testid}-handle`}
        aria-label={`Move ${label}`}
        {...attributes}
        {...listeners}
      >
        ⠿
      </button>
      <span className="reorder-text" data-testid={`${testid}-text`} title={label}>
        {children}
      </span>
    </li>
  );
}
