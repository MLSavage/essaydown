import type { Root } from "mdast";
import { emptySidecar, parseSidecar, refresh, type Sidecar } from "@essaydown/core";

/**
 * Why a sidecar's text cannot be used (task 6.12). `damaged` is text that is not JSON. `unsupported`
 * is well-formed JSON of another version or shape, which a newer Essay Down may have written, so it
 * is never called damaged.
 */
export type SidecarProblem = "damaged" | "unsupported";

/** A sidecar's text, read: the sidecar, or what is wrong with it. */
export type SidecarReading =
  | { readonly sidecar: Sidecar; readonly problem: null }
  | { readonly sidecar: null; readonly problem: SidecarProblem };

export function readSidecarText(raw: string): SidecarReading {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { sidecar: null, problem: "damaged" };
  }
  try {
    return { sidecar: parseSidecar(value), problem: null };
  } catch {
    return { sidecar: null, problem: "unsupported" };
  }
}

/** The sidecar a document opens with: `raw`'s own, or the empty one when there is none to read. */
export function sidecarAtOpen(raw: string | null): Sidecar {
  return (raw === null ? null : readSidecarText(raw).sidecar) ?? emptySidecar();
}

/**
 * A save that left the sidecar alone because the app cannot read the file on disk (task 6.12): what
 * the action beside the error, and its dialog, are about.
 */
export interface SidecarRefusal {
  /** The sidecar's workspace-relative path. */
  readonly path: string;
  /** The file's text as that save read it; the replacement goes ahead only over these bytes. */
  readonly raw: string;
  readonly problem: SidecarProblem;
  /**
   * True when the app holds what the file held: it read it at open or at a later save, or there was
   * no file then. False when the file could not be read at open and no save has read or written it
   * since, so its contents never reached the app.
   */
  readonly held: boolean;
  /** The error line shown beside the action. */
  readonly message: string;
}

export function refusalMessage(path: string, problem: SidecarProblem): string {
  const why =
    problem === "damaged"
      ? "the file on disk is damaged"
      : "the file on disk is one this version of Essay Down cannot read";
  return `${path} was not saved: ${why}. The essay itself was saved.`;
}

/** A refusal as the error a save rejects with. */
export class SidecarRefused extends Error {
  constructor(readonly refusal: SidecarRefusal) {
    super(refusal.message);
    this.name = "SidecarRefused";
  }
}

/**
 * The write-time half of the sidecar's autosave (task 2.19, DECISIONS #review-2-r0 U5): decides,
 * immediately before every sidecar write, whether the pane's own in-memory sidecar or the file
 * currently on disk is the one to write. `watch.rs` reports `.md` paths only, so a sidecar written
 * by another process between two saves is never seen by the file watcher — only a fresh read at
 * write time catches it.
 */
export interface SidecarWrite {
  readonly action: "write";
  readonly sidecar: Sidecar;
  /**
   * The sidecar the choice was made against (the pane's own, as the save read it), and whether the
   * disk's sidecar won over it — then `sidecar` is the disk's, to be adopted by the pane's owner.
   */
  readonly basis: Sidecar;
  readonly adopted: boolean;
}

export interface SidecarSkip {
  readonly action: "skip";
  readonly error: unknown;
  readonly problem: SidecarProblem;
}

export type SidecarWriteChoice = SidecarWrite | SidecarSkip;

/**
 * `knownRaw` is the sidecar's raw JSON text as the pane last read or wrote it (null when it has
 * none); `diskRaw` is a fresh read of the file, taken immediately before this call. `inMemory` is
 * the pane's own sidecar, refreshed against `root` (the document as it stands at this save).
 *
 * Disk unchanged since `knownRaw` means nobody else touched the file since this pane last knew its
 * contents: the pane's own edit is current, and its in-memory sidecar wins. Disk changed to
 * something this pane did not write: PRD §6.2 says the sidecar wins over the pane's copy, so the
 * disk's content is taken (and adopted by the pane's owner, {@link SidecarBaseline.wrote}), re-attached to `root`
 * so its anchors resolve against the document as it stands now — not the stale in-memory copy from
 * `loadDocument`. Disk changed to something that does not parse is never adopted, and never
 * overwritten: the caller reports it and skips the write, leaving the file as the only copy of
 * whatever it holds.
 */
export function chooseSidecarForWrite(
  knownRaw: string | null,
  diskRaw: string | null,
  inMemory: Sidecar,
  root: Root,
): SidecarWriteChoice {
  if (diskRaw !== null) {
    const disk = readSidecarText(diskRaw);
    if (disk.sidecar === null) {
      return { action: "skip", error: new Error(disk.problem), problem: disk.problem };
    }
    if (diskRaw !== knownRaw) {
      return { action: "write", sidecar: refresh(disk.sidecar, root), basis: inMemory, adopted: true };
    }
  }
  return ownSidecarWrite(inMemory, root);
}

/** The write of the pane's own sidecar: what a save makes of an unchanged disk, and what the user
 * confirms over a file the app cannot read (task 6.12). */
export function ownSidecarWrite(inMemory: Sidecar, root: Root): SidecarWrite {
  return { action: "write", sidecar: refresh(inMemory, root), basis: inMemory, adopted: false };
}

/**
 * The owner of the pane's parsed sidecar. Since task 3.2 that is the document store: the Outline's
 * question and topic fields edit the sidecar through the store (one undo step each), so the store's
 * present sidecar is what every save writes, and a sidecar adopted from the disk has to land there
 * too or the next save would write the store's stale copy over it (DECISIONS #review-2-r1 U5,
 * backlog `[review-2-r1, sidecar baseline vs store]`).
 */
export interface SidecarOwner {
  /** The sidecar the document currently has. */
  current(): Sidecar;
  /** Make `sidecar` the document's sidecar; external state, so not an edit. */
  adopt(sidecar: Sidecar): void;
}

/**
 * The pane's sidecar baseline (tasks 2.23, 3.2, DECISIONS #review-2-r1 U5): the raw JSON text the
 * pane last read or wrote, moved in the same synchronous step as the parsed sidecar it stands for.
 * 2.19 moved the raw text after a write but built the next write from a stale sidecar, so the
 * second save after an external write found the disk equal to the raw baseline and wrote the stale
 * copy over the values it had just adopted. The parsed half lives in the {@link SidecarOwner}; this
 * holds the raw half and moves both in {@link wrote}.
 */
export interface SidecarBaseline {
  /**
   * `chooseSidecarForWrite` with this baseline's raw text. `inMemory` is the owner's sidecar as
   * the save read it, in the same synchronous step as the root it writes.
   */
  choose(diskRaw: string | null, root: Root, inMemory: Sidecar): SidecarWriteChoice;
  /**
   * After `write_sidecar` resolves: the bytes written become the raw baseline, and an adopted
   * disk sidecar becomes the owner's — unless the owner's sidecar moved since the choice (an
   * in-app edit made during the write), which is then kept and written by the save it scheduled.
   */
  wrote(raw: string, choice: SidecarWrite): void;
  /** {@link SidecarRefusal.held}: whether the baseline is a text the app read or wrote. */
  readonly held: boolean;
}

export function createSidecarBaseline(initialRaw: string | null, owner: SidecarOwner): SidecarBaseline {
  let raw = initialRaw;
  let held = initialRaw === null || readSidecarText(initialRaw).problem === null;
  return {
    get held() {
      return held;
    },
    choose: (diskRaw, root, inMemory) => chooseSidecarForWrite(raw, diskRaw, inMemory, root),
    wrote: (nextRaw, choice) => {
      raw = nextRaw;
      held = true;
      if (choice.adopted && owner.current() === choice.basis) owner.adopt(choice.sidecar);
    },
  };
}
