import { useState } from "react";
import { carryRows, type Row } from "./items";

/**
 * The rows of a list whose items hold an unsent draft ({@link carryRows}): an item keeps its row,
 * and so its draft, while it moves or is edited in place.
 *
 * `gone` says whether a text is nowhere in the document any more. It is asked only when a row has
 * nothing else to continue.
 */
export function useRows(
  items: readonly { readonly key: string; readonly place: string }[],
  gone: (key: string) => boolean,
): readonly Row[] {
  const [rows, setRows] = useState<readonly Row[]>([]);
  const current =
    rows.length === items.length &&
    items.every(({ key, place }, at) => rows[at].key === key && rows[at].place === place);
  if (current) return rows;
  const next = carryRows(rows, items, gone);
  // React's "adjusting state when a prop changes": during render, never in an effect.
  setRows(next);
  return next;
}
