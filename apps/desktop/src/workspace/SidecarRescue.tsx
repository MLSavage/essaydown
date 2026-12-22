import { useState } from "react";
import ConfirmReplaceSidecar from "./ConfirmReplaceSidecar";
import type { SidecarRefusal } from "./sidecar-sync";

export type SidecarRescueProps = {
  refusal: SidecarRefusal;
  /** `refusal` is about the essay as it was opened: no save was refused yet (task 6.20). */
  atOpen?: boolean;
  /** The message at open, kept under a later refused save's own; it says what the file holds. */
  note?: string | null;
  /** The open essay's workspace-relative path. */
  docPath: string;
  /** The user confirmed the dialog about this refusal. */
  onReplace: (confirmed: SidecarRefusal) => void;
};

/**
 * The error for a sidecar the app cannot read, with the way out beside it (task 6.12). The button
 * only opens the dialog, and the dialog's own confirmation is the one caller of `onReplace`.
 *
 * The dialog keeps the refusal it was opened with: a save that finds other bytes while it is open
 * changes the error behind it, and the command then refuses the bytes the user was not asked about.
 */
export default function SidecarRescue({ refusal, atOpen = false, note = null, docPath, onReplace }: SidecarRescueProps) {
  const [asked, setAsked] = useState<SidecarRefusal | null>(null);
  return (
    <div data-testid={atOpen ? "sidecar-unread" : "sidecar-refused"}>
      {refusal.message}{" "}
      <button type="button" data-testid="replace-sidecar" onClick={() => setAsked(refusal)}>
        {refusal.problem === "damaged" ? "Replace the damaged file…" : "Replace that file…"}
      </button>
      {note !== null && <div data-testid="sidecar-unread">{note}</div>}
      {asked !== null && (
        <ConfirmReplaceSidecar
          refusal={asked}
          docPath={docPath}
          onCancel={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            onReplace(asked);
          }}
        />
      )}
    </div>
  );
}
