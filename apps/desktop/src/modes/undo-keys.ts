import { useEffect } from "react";
import type { DocumentStore } from "@essaydown/editor";

/**
 * The `<input>` types a user types text into, and so the ones with an undo of their own. Every other
 * type (checkbox, radio, button, range, color, file, the date and time pickers, …) has no text to
 * undo, so the chord steps the store from it. `input.type` reads `"text"` for a missing, unknown or
 * unsupported type, so those are covered by `"text"`.
 */
const TEXT_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "text",
  "search",
  "tel",
  "url",
  "email",
  "password",
  "number",
]);

/**
 * What marks an open dialog, and with it the essay as out of reach of the chord: the settings,
 * export and delete-confirmation overlays carry `role="dialog"`, and the file tree's inline rename
 * field carries `data-dialog`. Read from the page at each press, so it cannot outlive what is
 * rendered; a new dialog takes part by carrying either.
 */
export const DIALOG_SELECTOR = '[role="dialog"], [data-dialog]';

/** The part of a keydown's target this module reads. */
interface Target {
  readonly tagName?: string;
  readonly type?: string;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  closest?(selector: string): unknown;
}

/** Whether `target` undoes its own text: a text-entry input or a textarea, unless read-only, or anything editable. */
function hasOwnTextUndo(target: Target | null): boolean {
  if (target === null) return false;
  if (target.isContentEditable === true) return true;
  if (target.readOnly === true) return false;
  return target.tagName === "TEXTAREA" || (target.tagName === "INPUT" && TEXT_ENTRY_TYPES.has(target.type ?? ""));
}

/**
 * Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z, wherever focus is — after a sidebar action it is on a button, or
 * on nothing. Two listeners on `page`:
 *
 * - The capture one runs before anything at the focused element. While a dialog is open it stops the
 *   chord there, so neither the editors' own keymaps nor the browser's undo reaches the essay behind
 *   the dialog. A text field inside the dialog keeps the chord, and with it its native undo.
 * - The bubble one steps the store once. The editor's own keymap has already handled the chord when
 *   the editor has focus and has marked the event handled, and a control with its own text undo keeps
 *   it, so neither of those steps the store twice.
 *
 * `store` is null while no document is open. Returns the removal of both listeners.
 */
export function installUndoKeys(page: Document, store: DocumentStore | null, mac: boolean): () => void {
  function isChord(event: KeyboardEvent): boolean {
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    return mod && !event.altKey && event.key.toLowerCase() === "z";
  }

  function holdForDialog(event: KeyboardEvent): void {
    if (!isChord(event) || page.querySelector(DIALOG_SELECTOR) === null) return;
    const target = event.target as Target | null;
    if (hasOwnTextUndo(target) && (target?.closest?.(DIALOG_SELECTOR) ?? null) !== null) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function step(event: KeyboardEvent): void {
    if (event.defaultPrevented || store === null || !isChord(event)) return;
    if (hasOwnTextUndo(event.target as Target | null)) return;
    event.preventDefault();
    if (event.shiftKey) store.getState().redo();
    else store.getState().undo();
  }

  page.addEventListener("keydown", holdForDialog, true);
  page.addEventListener("keydown", step);
  return () => {
    page.removeEventListener("keydown", holdForDialog, true);
    page.removeEventListener("keydown", step);
  };
}

/**
 * {@link installUndoKeys} on the window's document. Mounted once, by the component that owns the
 * modes (App.tsx), so all four modes have the chord.
 */
export function useStoreUndoKeys(store: DocumentStore | null, mac: boolean): void {
  useEffect(() => installUndoKeys(window.document, store, mac), [mac, store]);
}
