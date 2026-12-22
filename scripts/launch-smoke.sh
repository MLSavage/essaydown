#!/usr/bin/env bash
# launch-smoke.sh <marker file> <version> <command>... — task 6.1. Runs the command (an installed
# build) with `--launch-marker <marker file>` added, waits for the app to write the file, then stops
# what it started. Fails unless the file holds <version>. LAUNCH_SECONDS bounds the wait.
set -euo pipefail

marker="$1"
version="$2"
shift 2
rm -f "$marker"

set -m # the command gets its own process group, so what it starts can be stopped with it
"$@" --launch-marker "$marker" &
pid=$!
set +m

for _ in $(seq 1 "${LAUNCH_SECONDS:-90}"); do
  if [ -s "$marker" ]; then break; fi
  sleep 1
done
kill -- "-$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true

found="$(cat "$marker" 2>/dev/null || true)"
if [ "$found" != "$version" ]; then
  echo "launch-smoke: expected a launch marker holding $version, found '$found' ($*)" >&2
  exit 1
fi
echo "launch-smoke: $1 launched and wrote its marker ($found)"
