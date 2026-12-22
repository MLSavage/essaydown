# Handoff 098: Phase 4 closed, container upgraded, Phase 6 task list waiting for Michael's approval

Written 2026-12-22 by the principal (Opus 5.6). Supersedes `097-phase-4-review-r3-reconciliation-pending.md`. On `phase/6`, written on the host checkout with the runner idle at the boundary (#017).

## Current State

- **Branches.** `main` = `279266a` (4.close). `phase/6` was cut there and holds the `origin/main` merge `92febbc` (#071), the rotate.md commit, and today's boundary commits. `origin/main` = `92febbc`, one merge commit ahead of local `main`; that is expected until `6.close`. Never pull `main`.
- **Runner:** idle, no locks, tmux window `essaydown:runner` at the shell. It starts only after Michael approves the task list. Restart command, after the planning commit: `tmux send-keys -t essaydown:runner 'ralph/ralph.sh run --phase 6 2>&1 | tee -a .evidence/runner.log' Enter`
- **Container:** new image built and suite-green (#072). The previous image is `essaydown-dev:pre-072`.
- **Watcher:** none armed. For the next run, count from the current end of `.evidence/runner.log`, and match `^ralph: ` and `Test timed out in` beside the stop signals: a close that fails on its suite prints `ralph: close N: suite failed`, which 096's filter misses.

## Corrections

- `docs/handoffs/next-prompt.md` before this commit described the r3 reconciliation. That is done.
- `[review-4-r3, expired …]` in the backlog listed two closed items as open; the `[phase-6-boundary, …]` line corrects it.

## Decisions

- #070 (principal on Opus 5.6), #071 (the README commit on `origin/main`), #review-4-r3 (PASS), #072 (Michael's six answers and the container upgrade).

## Gotchas

- **The container's Claude login has expired.** Michael runs `docker compose run --rm claude-login`. Then probe both models from the container with the runner's flags (`--model`, `--effort high`, `stream-json`), check that `transcriptHasDone` reads the answer, and close the open line in #072.
- macOS has no `timeout`: a host command that starts with it exits 127 and runs nothing.
- `git merge -F -` does not read stdin; pass a file.
- Michael's stop rule: if a budget test times out, stop and tell them; never change a test's time limit without asking.

## Task list put to Michael (rows are written only after they approve it)

New ids 6.7–6.16 run in one chain before 6.1 (6.7 depends on 4.close; 6.1 on 6.16), #059's shape. "Read" facts are from two read-only agents on 2026-12-22; "probed" ones were run by the principal in the container. Re-read each file before writing its row.

- **6.7 (sonnet) sentences-zero-width split.** `:268` takes 3.29's form: `describe.each(names)` over `it.each(paragraphs(markdown))`. No time limit raised, none added (Michael); the backlog line's "each under the family's `30_000`" is overruled. Same assertions, every paragraph still covered.
- **6.8 (sonnet) url-typing split.** `packages/editor/test/url-typing.test.ts:346`, essay-fixture. Same rule. The body types into every cell in one transaction, so the split is per table or per row and must keep the whole-document fixed-point assertion somewhere within the default budget.
- **6.9 (opus) panels act on the wrong block after blank lines** (C4). `store.cursor` is a position in the live document but is resolved in `mdastToPM(document.root).doc`, which drops empty paragraphs: RewritePanel.tsx:102→51, ReorderPanel.tsx:97→100. Pieces: `pmToMdastWithSources().sources`, `cursorMap(root, liveDoc)`, `cursorBlock`. The store holds no live doc. Reproduce first.
- **6.10 (opus) actions right after typing in the source view hit the wrong section** (C5, a second root cause). Indices are captured before `dispatch` settles: OutlineTree.tsx:55-65, OutlinePanel.tsx:78, ReorderPanel.tsx:118-144, RewritePanel.tsx:125-129, 237, 304, 368 (OutlinePanel:78 and RewritePanel:368 are not in the backlog line). Settling at drag start is too late: capture the item's identity, re-resolve after the settle, refuse if it is gone.
- **6.11 (sonnet) undo outside the editor.** undo-keys.ts:18 exempts every INPUT; only text-entry inputs should be exempt. The hook is mounted in RewritePanel:132 and ReorderPanel:107 only; mount once at App.tsx, remove those two. With a dialog open, the key must not undo the essay.
- **6.12 (opus) damaged `.essaydown.json`.** The essay's own save already succeeds (DocumentPane.tsx:197); only the sidecar write is refused. Only a document with unsaved changes is trapped. Shape: an explicit action, never automatic; a dialog in ConfirmDelete.tsx's pattern naming the file, what is lost and what is kept; Cancel changes nothing. On confirm the damaged file is moved, byte for byte, to a sibling name that does not exist yet, then the in-memory sidecar is written. Nothing is deleted and the `.md` is never written by the action. Two cases need different words: broken mid-session (memory holds everything) and broken at open (loadDocument substitutes an empty sidecar, DocumentPane.tsx:67-71, so earlier questions, rewrites, variants and unplaced items are only in the damaged file). A valid file of an unknown version is not "damaged". Existing guards 5–6c stay. An unreadable file (permissions, encoding) gives a clear message, no action.
- **6.13 (opus) EPUB title from pandoc** (lines 219, 221, 222). Probed, pandoc 3.11, `-f gfm -t json`, `.meta.title.t`: absent; MetaInlines (`Real`); MetaBlocks (`|`, `>`: flatten to one line and send as the title); MetaString `""` (`title: |` empty: send the stem); MetaList; MetaBool. Unreadable YAML: exit 64 from the probe and from the export alike, in every format, so the message names the front matter and pandoc's line. Probe in Rust between commands.rs:244 and :245; TS sends the stem as a fallback. If the probe fails for any other reason or takes too long, today's predicate decides and the export goes on. No timeout exists in export.rs; dropping the child loses the handle a kill needs. One task only: a STUCK goes to Michael, no planning commit.
- **6.14 (opus) PDF export from a folder that cannot be written** (C13). Probed: run pandoc from a fresh temporary directory with an absolute `-o` and `--resource-path=<doc dir>:<root>`; exit 0, both images, nothing left behind, root read-only. The document folder alone loses root-relative images. A list separator (`:` or `;`) in the path loses images (probed), so that case keeps today's route. PDF only; `outcome.out_path` stays relative; `--pdf-engine` stays the literal `typst`; Windows `\\?\` paths are unread. The output must be inside the workspace, so a wholly read-only workspace still cannot export: it gets a clear message in every format.
- **6.15 (sonnet) installers only as the PRD lists.** `bundle.targets` `["app","dmg","appimage","deb","msi"]`; `app` is needed by ci.yml:646. Drops the rpm, and the extra Windows NSIS installer `"all"` also builds. Closes 207.
- **6.16 (sonnet) tidy.** G4 (PRD architecture tree), G7–G12 where the text is not a passed task's row.
- **Row edits in the same planning commit.** 6.1: `--target universal-apple-darwin` for macOS (205); a bounded build per Linux bundle under #049 (207); a numeric MSI version, since `0.1.0-rc1` is probably refused by the MSI bundler (inferred; `bundle.windows.wix.version`), same for 6.3b's rc2. 6.verify: the listing clause 4.verify had, for every `6.verify` hard stop. ralph/EXPECTED_COUNT 433 → 443, then `sync-state` and a `--phase 6 --dry-run` that names 6.7 (#051).
- 209/218 (EPUB language is `C` under a `C` locale) name the Linux packaging task; they keep the `6.verify` hard stop.

## Next Steps

1. Finish the model check above.
2. When Michael approves or edits the list: write the rows in PRD §8 and `ralph/tasks.json`, record the approval in DECISIONS, then `validate-tasks`, `sync-state` and the dry run (#051).
3. Start the runner only on Michael's word.

## Open Questions

- Michael's approval of the list, including the split of the first bug into 6.9 and 6.10, and of `high` effort for Sonnet tasks.
