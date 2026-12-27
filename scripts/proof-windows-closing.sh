#!/usr/bin/env bash
# Temporary (DECISIONS #082, #084): runs the two tests of export_close_tests.rs and says whether this
# half shows what the proof needs. Exits 0 only when every run did.
#   old: closing FAILS at the folder, the other test passes
#   new: both pass
set -u
half="$1"
records="$2"
closing=export_close_tests::closing_the_app_removes_the_folder_of_an_export_another_program_is_still_in
other=export_close_tests::an_export_that_ends_does_not_wait_for_another_program_in_its_folder
runs=5
wrong=0
mkdir -p "$records"
summary="$records/summary.txt"
: > "$summary"

# passed | failed at the folder | something else
outcome() {
  if [ "$2" -eq 0 ] && grep -qF 'test result: ok. 1 passed; 0 failed' "$1"; then
    echo 'passed'
  elif [ "$2" -ne 0 ] && grep -qF 'test result: FAILED. 0 passed; 1 failed' "$1" &&
    grep -qF 'the folder is still there after the app closed' "$1"; then
    echo 'failed at the folder'
  else
    echo 'something else'
  fi
}

check() {
  local label="$1" name="$2" expected="$3" n log code got
  for n in $(seq "$runs"); do
    log="$records/$label-$n.txt"
    code=0
    cargo test -p desktop --lib -- --exact "$name" > "$log" 2>&1 || code=$?
    cat "$log"
    got="$(outcome "$log" "$code")"
    echo "$half code, $label, run $n: $got ($(grep -oE 'finished in [0-9.]+s' "$log" | tail -1)); must be: $expected" >> "$summary"
    [ "$got" = "$expected" ] || wrong=$((wrong + 1))
  done
}

case "$half" in
  old) check closing "$closing" 'failed at the folder' ;;
  new) check closing "$closing" 'passed' ;;
  *) echo "unknown half: $half"; exit 2 ;;
esac
check other "$other" 'passed'

echo "$half code: $wrong of $((2 * runs)) runs were not as the proof needs" >> "$summary"
cat "$summary"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo '```'; cat "$summary"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
[ "$wrong" -eq 0 ]
