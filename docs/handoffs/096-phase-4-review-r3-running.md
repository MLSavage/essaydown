# Handoff 096: Phase 4, 4.verify.r3.g1h ACCEPT, review attempt r3 running

Written 2026-10-11 by the principal (Opus 5.5) that continued from 095. Supersedes `095-phase-4-verify-r3h-gate-failed.md` (its content is in `phase/4` through the integrated planning commit `e5c1436`). Committed on `handoff/096`, cut from `phase/4` at `36796e8`; nothing is stacked under it. Read it with `git show handoff/096:docs/handoffs/096-phase-4-review-r3-running.md`.

## Current State

- **Branches.**
  - `phase/4` is at `36796e8` (`task(4.verify.r3.g1)`), above `cee34af` (`task(4.34)`) and `e5c1436` (`plan(plan.4.verify.r3h.r0)`, which carries handoff 095 and DECISIONS #069).
  - `origin/phase/4` is 3 behind (Michael pushed `7f0313c` this block). Michael: `git push origin phase/4`.
  - `main` is at `8aba511`.
- **Status at writing:** `Phase 4, 4.5.r3a running attempt 1, 4.5.r3b running attempt 1; last passed 4.verify.r3.g1h; gates open: none; plan requests: none; blocked: none`. `doctor` is clean; the host checkout is clean.
- **Passed this block:** `plan.4.verify.r3h.r0` (integrated as `e5c1436`), `4.34` (attempt 1), `4.verify.r3.g1` (attempt 1), `4.verify.r3.g1h` (ACCEPT a1, run 38129492689). `4.verify.r3h` is superseded.
- **Runner:** live in pane `essaydown:runner` (pid 8940, `node`), restarted after the gate ACCEPT. If it stops idle, restart it with:
  ```
  tmux send-keys -t essaydown:runner 'ralph/ralph.sh run --phase 4 2>&1 | tee -a .evidence/runner.log' Enter
  ```
- **Watcher:** stopped by this rotation. The raw count is 96; the last counted line is `HUMAN_GATE 4.verify.r3.g1h` (then `ROTATE-PRINCIPAL`, which the filter also counts if it is new: recount). Re-arm it as a persistent Monitor (30-minute cap), recounting `n` first:
  ```
  setopt nullglob; cd /Users/mlsavage/Developer/essaydown; start=275135; n=K; W=/tmp/essaydown-watch.txt; while true; do tail -n +"$start" .evidence/runner.log | grep -E "^(HUMAN_GATE|STUCK|NO-JOURNAL|NO-COMMIT|INTEGRATION-FAILED|CONFLICT|DOCTOR|ITERATIONS|PRINCIPAL|REPLAN|PLAN-GATE|STALE-CHECKOUT|REVIEW-SHA-MISMATCH|CLOSED|GATE-FAILED|ROTATE-PRINCIPAL|CLOSE-DRIFT|USAGE-LIMIT|WARN) |^<promise>COMPLETE|^\[ralph\] " > "$W" 2>/dev/null; c=$(wc -l < "$W"); if [ "$c" -gt "$n" ]; then tail -n +"$((n+1))" "$W" | cut -c1-400; n=$c; fi; sleep 30; done
  ```
- **Expected next stop:** `PRINCIPAL 4.5.r3d` once 4.5.r3a and 4.5.r3b finish → rotate; a fresh session runs the r3 reconciliation. `4.close` depends on `4.5.r3d`.

## Corrections

- **095, "Current State":** the runner is no longer idle at `PLAN-GATE`; the plan request integrated, and the repair chain passed. `origin/phase/4` is 3 behind, not 2.
- **095, "Next Steps" and `next-prompt.md` on `handoff/095`:** the expected repair was "every remaining pause, or at least :197/:207". The plan converts `:197` only (DECISIONS #069); `:207`, `:269` and `:313` keep the trigger.
- **The 4.22 task text and backlog line (V1.1-BACKLOG.md:211):** the claim that the sidecar's bytes differ after the save "because the edit changed the sentences" is false for a sidecar without anchors. The witness is the file's mtime (#069; 4.34's line in the backlog records it).

## Decisions

- **#069** (in `phase/4` via `e5c1436`): `4.verify.r3h` a1 is #066's debounce-margin class at `:197`, its fifth instance and the first on ubuntu. It is not lost text, so it is not Michael's decision. The repair is test-only: 4.34 adds `editOnDisk` plus a sidecar mtime poll at `:197`. The verifier is `4.verify.r3.g1` (+h). `4.5.r3a/b` are rewired onto `4.verify.r3.g1` and read `/logs/ci/4.verify.r3.g1h/accepted/`. `EXPECTED_COUNT` went from 430 to 433. Fable was briefed under PLAN-GATE; its answer was taken whole.
- **Backlog lines filed:**
  - `[4.34, autosave :197 at 600 ms on ubuntu, fifth instance …]`, written by 4.34.
  - `[plan.4.verify.r3h.r0, sentences-zero-width :268 per-fixture identity on the default budget]` (Windows, #047). Trigger: a reading at or above 4000 ms on ubuntu or macOS, or a second Windows timeout.
- **Runner deviations: none.**

## Gotchas

- **`[autosave]` readings at 4.verify.r3.g1h a1** (#066/#069; read them at 4.5.r3d):

  | OS | X | V |
  |---|---|---|
  | ubuntu | 501 ms | 501 ms |
  | macOS | 528 ms | 528 ms |
  | windows | 553 ms | 527 ms |

  All are green, and there is no green macOS reading above 600 ms, so there is no `saveDelayMs` question.
- **`sentences-zero-width :268` readings at r3.g1h** were not extracted. The reconciliation reads them from `.evidence/ci/4.verify.r3.g1h/a1/test-logs/*/test.log` against the new backlog trigger (4000 ms).
- **4.34's journal** records whether the adopted sidecar's bytes equalled the test's write. Check the journal line before citing the byte-identity claim in #review-4-r3.
- **Michael travels the week after 2026-10-10, and the Mini is powered off for the trip.** Never power off mid-gate or mid-review. The reviewers are running now.

## Next Steps

1. `status`, `doctor`, the unpushed count. Hand Michael `git push origin phase/4` if it is not 0.
2. Re-arm the watcher (`start=275135`, `n` recounted) and run a catch-up grep, in case the reviewers stopped while no session was watching.
3. Handle reviewer signals per `next-prompt.md`: `NO-JOURNAL`, a capped `STUCK`, or `USAGE-LIMIT` means a single-reviewer retry (#043, handoff 094).
4. `PRINCIPAL 4.5.r3d`: rotate. A fresh session runs the r3 reconciliation. In `.wt/4.5.r3d` it first runs `git cherry-pick handoff/096` (and any later handoff ref not yet in `phase/4`).

## Open Questions

- At the Phase 4 → 6 boundary: the `[review-4-r0, dispositions]` items with that trigger (G4–G12).
