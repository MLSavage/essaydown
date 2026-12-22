# Phase 4 review — Claude

Reviewer: Claude Opus 5.5 (claude-opus-5-5), attempt r3. Scope set by 4.5.r3a (DECISIONS #041 D1): confirm (1) Claude r2 finding 1 is fixed by 4.33 on the product's argv, and (2) the r2, r1 and r0 dispositions in docs/V1.1-BACKLOG.md are present with their triggers. Blockers only. Inputs:
- docs/PRD.md: §7 phase 4 row; §8 phase 4 (4.5.r3a, 4.33, 4.34, 4.verify.r3.g1).
- docs/RUNNER-SPEC.md; docs/lessons.md.
- docs/DECISIONS.md #025 and #review-4-r2; docs/V1.1-BACKLOG.md lines 212, 219–222.
- `git diff 8aba511bdd4060a59413c4e9bf03e4782fd2983b...36796e8cf8032b6ee68bbc2492ce1429f2c22ebd`, read for 4.33 (`git show 9c4648c`) and 4.34 (`git show cee34af`).
- CI evidence: /logs/ci/4.verify.r3.g1h/accepted.json and accepted/ (= a1: run.json, result.json, test-logs/, e2e-shell/, export-validation/, tauri-build/, workflow.log); /logs/ci/4.verify.r2h/accepted/test-logs/ and /logs/ci/3.verify.r3.g2h/accepted/ for the coverage and count baselines.
- /logs/state/summary.md; /logs/tasks/ listing.
- Files read under /logs/reviews/: /logs/reviews/4/r3/{implementation_sha,phase_base_sha,verification_sha,verifier_id}, /logs/reviews/4/r2/claude/report.md and /logs/reviews/4/r2/claude/transcript.log (only to recover my r2 probe script). I read no sibling directory of this attempt.

Cold build: a scratch local clone at implementation_sha (/scratch/claude, `git rev-parse HEAD` = 36796e8…). Commands run:
- `pnpm install --frozen-lockfile` (rc 0)
- `pnpm lint` (rc 0)
- `pnpm test` (rc 1: one timeout, see the counts below)
- `pnpm vitest run packages/core/test/apply-move-block.test.ts` (rc 0)
- `cargo test` (rc 0)
- My r2 finding-1 reproduction, run once: a temporary `tests/zz-r3-probe.test.ts` drives `exportDocument` through a stub IO to capture the `title` the IPC receives. It runs `pandoc` with export.rs `pandoc_args` for `epub` (the source on stdin, the title token appended as export.rs:180–183 does), then `epubcheck` and `unzip -p … EPUB/content.opf`. The file was deleted afterwards, and `git status --short` in the scratch clone is empty.

## Gate table

| Criterion (from PRD §7) | Result (pass / fail / unverifiable) | Evidence (command + output line, or file:line) |
|---|---|---|
| Step 7: the DOCX of the fixture essay passes its validator (3 OSes) | pass | `export-validation-{ubuntu,macos,windows}-latest/unzip-t.txt`: "No errors detected in compressed data of …essay-fixture.docx." on all three |
| Step 7: the PDF passes its validator | pass | `pdfinfo.txt` "Pages: 10" on all three; on ubuntu, poppler also prints "Syntax Error: Suspects object is wrong type (boolean)" (disposition C16, line 212, premise still true) |
| Step 7: the HTML passes its validator | pass | `html-validate.txt` is 0 bytes on all three (no findings). The CI argv lacks `--embed-resources`, so the product's own HTML rests on e2e `export.spec.ts` (16/16 spec files, below); this is disposition `[review-4-r1, CI export-validation argv drift]`, and `commands.txt` confirms its premise still holds |
| Step 7: the EPUB passes its validator | pass | `epubcheck.txt` "Messages: 0 fatals / 0 errors / 0 warnings / 0 infos" on all three |
| PDF has headings, table, image, code block | pass | `pdfimages-list.txt`: 2 images (page 4, 320×240 rgb; page 5, 320×240 gray) on all three. `grep -ac` on `pdftotext.txt`, each 1 on all three: heading "Lewis Waterman and the Capillary Feed", table cell "Injection-molded resin", code-block line "top channel: ink flows down" |
| Accepted artifacts are the ones the gate recorded | pass | `accepted.json` sha 36796e8… = implementation_sha, conclusion success (result.json), 4 artifacts (test-logs, e2e-shell, export-validation, tauri-build). Every in-artifact `sha256.txt` digest matches `sha256sum essay-fixture.*` on all three OSes. The artifact-zip digests in accepted.json cannot be recomputed from the extracted tree, so that layer is unverifiable here |
| e2e on the app route, spec count read from the directory | pass | `ls e2e/shell/test/*.spec.ts` = 16; `e2e-shell-{ubuntu,macos,windows}-latest/e2e-shell.log`: "Spec Files: 16 passed, 16 total (100% completed)" on all three |
| r3 scope (1): Claude r2 finding 1 is fixed by 4.33 | pass | probe output (pandoc 3.11, product argv): `title:` + `tags:`/`- essay` → title sent "r3-probe", dc:title "r3-probe", epubcheck 0 errors; `title: ""` + same → same; `title: ~` + same → same; `"title":` → same; `title: Real` + same → title sent undefined, dc:title "Real", 0 errors. Predicate: entry `{reason:"malformed", value:""\|"\"\""\|"~"\|"Real"}`, `hasPandocReadableTitle` false/false/false/false/true (sidecar.ts `readFrontMatter` malformed branch + `hasPandocReadableTitle` blank/quoted/null rules, 4.33) |
| r3 scope (2): r2/r1/r0 dispositions present with triggers | pass | V1.1-BACKLOG.md:221 `[review-4-r2, pandoc-unparseable block]` (trigger: a YAML reader in core, a user report, or before export is declared done / first public release); :222 `[review-4-r2, empty block-scalar title]` (joined to :219); :219 `[review-4-r1, block-scalar title]`; :220 `[review-4-r1, CI export-validation argv drift]`; :212 `[review-4-r0, dispositions]` C9–C16, G3–G12, each with a trigger. No premise was found false |
| Full suite green at implementation_sha | pass | CI ubuntu `test.log` "Tests 8929 passed (8929)", "Test Files 83 passed (83)"; `cargo-test.log` 129 passed / 0 failed. Cold build: lint rc 0, cargo test 129/0 |

## Test counts and coverage

- Vitest: CI 8929 passed / 0 failed (83 files). Cold build: 8928 passed / 1 failed. The failure is `packages/core/test/apply-move-block.test.ts` › "applyMoveBlock(state, i, i) re-serialises every fixture byte-identically…", which timed out at 5441 ms against the 5000 ms default under full-suite load on 10 cores. Rerun alone, the file gives 6/6 and that case takes 747 ms. This is a load-sensitive timeout, not a behaviour failure; it is not reported as a finding under r3's blockers-only scope.
- cargo test: 129 passed / 0 failed in CI and in the cold build.
- e2e (WebdriverIO, CI): 16/16 spec files on ubuntu (wry), macOS (webkit) and Windows (msedge).
- Coverage delta: `All files` line statements is 75.94 at this SHA (CI ubuntu), 75.87 at 4.verify.r2h, and 99.48 at Phase 3's last accepted gate (3.verify.r3.g2h, 1508473, an ancestor of the phase base). The drop from 99.48 comes from 4.10 widening the measured set to `apps/desktop/src`, not from lost tests. r2 → r3 is +0.07.

## Findings (≤ 20, most severe first)

Severity, rated by the consequence for the gate's criterion and never by the size of the fix (DECISIONS #review-1-r1): **blocker** — a gate criterion is not met, or wrong output reaches the user silently (example: Copy Markdown puts stale text on the clipboard and reports "Copied"); **should-fix** — a defect or a missing guard the phase should not close with, while the criterion still holds or the path is not the gate's own instrument (example: a redo chord bound under two names with no test that reads the binding table, so deleting one name stays green); **nit** — wording, citations, style, or an assertion with no behaviour behind it (example: `expect(checked).toBe(Object.keys(index).length)` where both sides are the same list). Mark a should-fix **Required** when the reconciliation should fail without it.

None. My r2 finding-1 reproduction no longer reproduces on the product's argv (gate table, row "r3 scope (1)"). No disposition's premise is false. Under 4.5.r3a's scope, should-fix and nit items are not reported.

## Three riskiest things

1. Pandoc's YAML reader and the app's line grammar can still disagree on blocks pandoc rejects outright, or on a `title:` whose value is a column-0 list (G4 reports `value: null` → readable → no stem). In those cases the EPUB title is pandoc's to decide, and nothing in the product checks `dc:title` after export. This is recorded as `[review-4-r2, pandoc-unparseable block]` with a pre-release trigger; I did not probe it, because r3 allows no new probe.
2. CI's export-validation step still builds its own pandoc argv (`commands.txt`: HTML without `--embed-resources`, EPUB with `--metadata lang=en` that export.rs does not send). So the §7 validator artifacts are not the product's bytes, and the product route is proven only by e2e `export.spec.ts` and `packages/export/test/integration.test.ts`. This is recorded as `[review-4-r1, CI export-validation argv drift]`.
3. Two timing-based tests:
   - 4.34 replaced a fixed pause with an mtime witness (`autosave.spec.ts`, `statSync(...).mtimeMs > mtimeBeforeSave`). On a filesystem with coarse mtime granularity, a save within the same tick fails the spec without any product fault.
   - The cold-build timeout in `apply-move-block.test.ts` shows that corpus-wide identity tests sit near vitest's 5 s default under load. Either can turn a later gate red for no product reason.

## Class-level lessons (for docs/lessons.md)

- LESSON: a corpus-wide identity test that took 0.75 s alone timed out at 5.4 s under the full suite on a 10-core container. The default 5 s per-test timeout is a load budget, not a behaviour bound → give every corpus-wide `it` an explicit timeout sized from its isolated run (×10). Never read a full-suite timeout as a red without rerunning the file alone.
- LESSON: the artifact digests in accepted.json are over the downloaded zips, and the evidence tree keeps only the extracted files, so a reviewer cannot re-verify them → have the gate also record per-file sha256 for each extracted file (or keep the zip), so "verify artifact digests" is a command rather than a citation.
