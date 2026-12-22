import { sidecarCopyPathFor } from "./paths";
import type { SidecarRefusal } from "./sidecar-sync";

export type ConfirmReplaceSidecarProps = {
  refusal: SidecarRefusal;
  /** The open essay's workspace-relative path. */
  docPath: string;
  onCancel: () => void;
  onConfirm: () => void;
};

/**
 * Asks before a sidecar the app cannot read is copied and replaced (task 6.12). What it says depends
 * on two facts of the refusal: whether the app holds what the file held (`held`), which decides what
 * can be lost, and whether the file is damaged or only of another version or shape (`problem`),
 * which is never called damaged. Focus starts on Cancel, so a key typed for the essay lands there.
 */
export default function ConfirmReplaceSidecar({ refusal, docPath, onCancel, onConfirm }: ConfirmReplaceSidecarProps) {
  const { path, held } = refusal;
  const damaged = refusal.problem === "damaged";
  const theFile = damaged ? "the damaged file" : "that file";
  return (
    <div className="confirm-delete-overlay" role="dialog" aria-modal="true" data-testid="confirm-replace-sidecar">
      <div className="confirm-delete-dialog replace-sidecar-dialog">
        <p>
          <strong>{damaged ? "Replace the damaged file?" : "Replace the file this version cannot read?"}</strong>
        </p>
        <p>
          {damaged
            ? `${path} is damaged.`
            : `${path} is a file this version of Essay Down cannot read. A newer version may have written it.`}{" "}
          Essay Down cannot save your questions, rewrites and notes until it is replaced.
        </p>
        <p data-testid="replace-sidecar-lost">
          {held
            ? "What may be lost: only what another program added to that file. Essay Down still holds the questions, rewrites and notes it loaded, and your changes to them."
            : `What is lost from the app: Essay Down could not read this file when it opened the essay. Earlier questions, rewrites, saved variants and unplaced notes are only in ${theFile}, and will no longer show in the app.`}
        </p>
        <p data-testid="replace-sidecar-kept">
          {`What is kept: your essay, ${docPath}, is not touched. `}
          {held
            ? `The questions, rewrites and notes in the app are saved in a new ${path}.`
            : `Any questions, rewrites and notes you added since opening it are saved in a new ${path}.`}
        </p>
        <p data-testid="replace-sidecar-copy">
          {`First, ${theFile} is copied to ${sidecarCopyPathFor(path)}, or to the next free number if that name is taken. No existing file is overwritten. If the copy cannot be made, nothing is changed.`}
        </p>
        <div className="confirm-delete-buttons">
          <button type="button" data-testid="replace-sidecar-cancel" autoFocus onClick={onCancel}>
            Cancel
          </button>
          <button type="button" data-testid="replace-sidecar-confirm" onClick={onConfirm}>
            Keep a Copy and Replace
          </button>
        </div>
      </div>
    </div>
  );
}
