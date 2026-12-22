/**
 * `export`'s own IPC glue (task 4.3), as pure functions over injected I/O — the same split
 * `document-sync.ts` and `settings-sync.ts` use, so every rule here is a vitest case
 * (`tests/export-sync.test.ts`) rather than a WebdriverIO timing.
 *
 * `flush` settles the pending source burst before `readDoc` reads it (CLAUDE.md: a reader of the
 * document store that is not an editing surface settles the burst first) — the same rule
 * `App.tsx`'s `commitRename` already follows for its open-pane branch, and the same checked
 * outcome `flush` itself returns there (DECISIONS #review-2-r0 U1): `"conflict"` and `"failed"`
 * never reach `readDoc`/`runExport`/`reveal`, and are reported as `"not-saved"` instead of resolving
 * alike with a real export.
 *
 * `title` (DECISIONS #review-4-r0 U1, #review-4-r1 finding 1) is decided here, from the
 * just-settled bytes `readDoc` returns, never from a stale copy: the document's own front-matter
 * `title` always wins when pandoc's own YAML reader would give it a non-empty title string
 * (pandoc's `-M title=` would otherwise override it), so a title is sent only when
 * `hasPandocReadableTitle` says the front matter carries none — the file's own stem, the same
 * rule `outputPathFor` uses. A `title` key present but empty, blank, YAML-null or an empty flow
 * collection is not a title pandoc will read, so the stem is sent for it too.
 *
 * Since task 6.13 the `export` command asks pandoc itself which title it reads, and that answer is
 * the rule; the `title` sent from here is what it falls back to when pandoc gives no answer.
 */

import { hasPandocReadableTitle, parse, readFrontMatter } from "@essaydown/core";
import { stemOf } from "./paths";

export type ExportFlushResult = "clean" | "saved" | "conflict" | "failed";

export interface ExportOutcome {
  readonly outPath: string;
  readonly warning: string | null;
}

export interface ExportArgs {
  readonly path: string;
  readonly outPath: string;
  readonly format: string;
  readonly contents: string;
  /** Absent exactly when the document's own front matter already has a `title` (DECISIONS
   * #review-4-r0 U1); present as the document's own file stem otherwise. The command uses it only
   * when its own title probe gives no answer (task 6.13). */
  readonly title?: string;
}

export interface ExportIO {
  flush(): Promise<ExportFlushResult>;
  readDoc(path: string): Promise<string>;
  runExport(args: ExportArgs): Promise<ExportOutcome>;
  reveal(path: string): Promise<void>;
}

export type ExportResult =
  | { readonly status: "not-saved"; readonly flush: "conflict" | "failed" }
  | { readonly status: "exported"; readonly outcome: ExportOutcome };

/** `export.rs`'s `ExportError::FrontMatter`, as it is serialised: the prefix, then pandoc's words. */
const FRONT_MATTER_PREFIX = "FrontMatter:";

/** `ExportError::OutputFolder`, as it is serialised: the prefix, then the folder, relative to the
 * open one (`.` for that one itself). */
const OUTPUT_FOLDER_PREFIX = "OutputFolder:";

/** What the dialog says when an export failed: the message, and a detail to show below it. */
export interface ExportProblem {
  readonly message: string;
  readonly detail: string | null;
}

export function exportProblem(error: unknown): ExportProblem {
  const text = error instanceof Error ? error.message : String(error);
  if (text.startsWith(OUTPUT_FOLDER_PREFIX)) {
    const folder = text.slice(OUTPUT_FOLDER_PREFIX.length);
    const where = folder === "." ? "the folder you opened" : `the folder "${folder}"`;
    return {
      message:
        `Nothing was exported. Essay Down is not allowed to save the file in ${where}. Under Output path, choose ` +
        "another folder, or change the permissions of this folder and of the file in it, then export again.",
      detail: null,
    };
  }
  if (!text.startsWith(FRONT_MATTER_PREFIX)) return { message: text, detail: null };
  return {
    message:
      "Nothing was exported. The problem is in the front matter at the top of the essay: the lines between the " +
      "two --- lines. They cannot be read. To see them, close this window, click in the essay and press Cmd+/ " +
      "(Ctrl+/ on Windows and Linux). Most lines there should look like title: My essay, and every quotation mark " +
      "that is opened must be closed. Correct them, then export again.",
    detail: text.slice(FRONT_MATTER_PREFIX.length),
  };
}

/** The whole File → Export flow (task 4.3's description), independent of the dialog that drives
 * it: flush, read the just-settled bytes, spawn the sidecar, and reveal the output in the OS file
 * manager on success — whether or not pandoc warned about a missing image (lesson [4.0]: that
 * warning is carried on `outcome.warning`, never thrown, so it reaches here as a success). */
export async function exportDocument(
  io: ExportIO,
  docPath: string,
  outPath: string,
  format: string,
): Promise<ExportResult> {
  const flush = await io.flush();
  if (flush === "conflict" || flush === "failed") return { status: "not-saved", flush };
  const contents = await io.readDoc(docPath);
  const hasOwnTitle = hasPandocReadableTitle(readFrontMatter(parse(contents)).title);
  const title = hasOwnTitle ? undefined : stemOf(docPath);
  const outcome = await io.runExport({ path: docPath, outPath, format, contents, title });
  // Best-effort OS integration (there is no cross-desktop-environment reveal on Linux, `export.rs`'s
  // own comment): a reveal failure (no `xdg-open`, no file manager) is not an export failure — the
  // file pandoc wrote is not undone by it, so it never turns a successful export into a thrown one.
  try {
    await io.reveal(outcome.outPath);
  } catch {
    // intentionally ignored
  }
  return { status: "exported", outcome };
}
