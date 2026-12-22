import { useMemo, useState, type CSSProperties } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { applyOutlineDrop, outlineDrop, outlineOf, type DocumentState, type OutlineItem } from "@essaydown/core";
import type { DocumentStore } from "@essaydown/editor";
import { ItemMovedError, SECTION, findItem, onItems, pickItem, rowIds, type PickedItem } from "../modes/items";
import { useActions } from "../modes/use-actions";
import { isNestDrag, useDocumentState } from "./outline-view";

interface Props {
  readonly store: DocumentStore;
}

/** The drag in progress: the section picked up, and the row it is over (its id), if any. */
interface Drag {
  readonly from: PickedItem<number>;
  readonly over: string | null;
  readonly nest: boolean;
}

/**
 * Outline mode's left-sidebar section tree (PRD §6.3, task 3.2): one row per section, indented by
 * depth. Dragging a row's handle onto another row reorders the section beside it, at that row's
 * depth; dragging it there and to the right by `NEST_OFFSET_PX` or more nests it as that row's last
 * child (`core/outline.ts`'s `outlineDrop`). A drop is one store mutation, so one undo step holding
 * the moved Markdown and the sidecar anchors that moved with it (§6.5).
 *
 * Pointer and keyboard both drive it (`@dnd-kit/core`'s sensors: the handle takes Space or Enter to
 * pick up, arrows to move, Space or Enter to drop). A pointer drag starts after 4 px of movement,
 * so a click on the handle is not a drag.
 *
 * The section is named when it is picked up and the row it lands on when it is dropped, and both are
 * found again in the settled document (`modes/items.ts`): a burst typed in the source view may be
 * committed during the drag or by the drop itself. A drop that finds either of them gone or
 * ambiguous changes nothing and says so here.
 */
export default function OutlineTree({ store }: Props) {
  const document = useDocumentState(store);
  const items = useMemo(() => outlineOf(document), [document]);
  const ids = useMemo(() => rowIds("section", items.map((item) => item.text)), [items]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const { error, run } = useActions(store);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor),
  );

  /** The section row `id` shows, named in the document on screen. */
  const picked = (id: string | number): PickedItem<number> => pickItem(SECTION, document, items[ids.indexOf(String(id))]?.index);

  const onDragStart = (event: DragStartEvent): void =>
    setDrag({ from: picked(event.active.id), over: null, nest: false });

  const onDragMove = (event: DragMoveEvent): void => {
    if (drag === null) return;
    setDrag({ ...drag, over: event.over === null ? null : String(event.over.id), nest: isNestDrag(event.delta.x) });
  };

  const onDragEnd = (event: DragEndEvent): void => {
    setDrag(null);
    if (drag === null || event.over === null || event.over.id === event.active.id) return;
    const nest = isNestDrag(event.delta.x);
    run(onItems([drag.from, picked(event.over.id)], (state, from, over) => applyOutlineDrop(state, from, over, nest)));
  };

  /** The row the drag would drop on in the document on screen, or null when it would be refused. */
  const target = drag === null || drag.over === null ? null : allowedOver(drag.from, ids.indexOf(drag.over), drag.nest, document);

  return (
    <nav className="outline-tree" data-testid="outline-tree" aria-label="Sections">
      <div className="outline-tree-title">Sections</div>
      {error !== null && (
        <p className="outline-error" role="alert" data-testid="outline-tree-error">
          {error}
        </p>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
        onDragCancel={() => setDrag(null)}
      >
        <ul className="outline-tree-list">
          {items.map((item) => (
            <TreeRow
              key={ids[item.index]}
              id={ids[item.index]}
              item={item}
              drop={drag !== null && target === item.index ? (drag.nest ? "nest" : "beside") : null}
            />
          ))}
        </ul>
      </DndContext>
    </nav>
  );
}

/** `over` when section `from` may be dropped there in `state`; null when not, or when it is not found. */
function allowedOver(from: PickedItem<number>, over: number, nest: boolean, state: DocumentState): number | null {
  try {
    return outlineDrop(state.root, findItem(from, state), over, nest) === null ? null : over;
  } catch (failure) {
    if (failure instanceof ItemMovedError) return null;
    throw failure;
  }
}

interface RowProps {
  readonly id: string;
  readonly item: OutlineItem;
  readonly drop: "nest" | "beside" | null;
}

function TreeRow({ id, item, drop }: RowProps) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } = useDraggable({ id });
  const { setNodeRef: setDropRef } = useDroppable({ id });
  const style: CSSProperties = {
    paddingLeft: `${8 + (item.depth - 1) * 14}px`,
    transform: transform === null ? undefined : `translate3d(${transform.x}px, ${transform.y}px, 0)`,
    zIndex: isDragging ? 1 : undefined,
    position: isDragging ? "relative" : undefined,
  };
  return (
    <li
      ref={(node) => {
        setNodeRef(node);
        setDropRef(node);
      }}
      style={style}
      className={`outline-tree-row${drop === null ? "" : ` outline-tree-drop-${drop}`}${isDragging ? " outline-tree-dragging" : ""}`}
      data-testid="outline-tree-row"
      data-index={item.index}
      data-depth={item.depth}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className="outline-tree-handle"
        data-testid="outline-tree-handle"
        aria-label={`Drag ${item.text}`}
        {...attributes}
        {...listeners}
      >
        ⠿
      </button>
      <span className="outline-tree-text" title={item.text}>
        {item.text}
      </span>
    </li>
  );
}
