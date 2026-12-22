#!/usr/bin/env bash
# verify-dmg-arches.sh <file.dmg> — task 6.1 (DECISIONS #074). Mounts the finished .dmg and fails
# unless `lipo -info` lists both arm64 and x86_64 for every program in the app: the app itself,
# pandoc and typst. macOS only (hdiutil, lipo).
set -euo pipefail

dmg="$1"
mount="$(mktemp -d)"
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mount" >/dev/null
trap 'hdiutil detach "$mount" >/dev/null || true' EXIT

programs=0
fail=0
for tool in pandoc typst; do
  if ! ls "$mount"/*.app/Contents/MacOS/"$tool" >/dev/null 2>&1; then
    echo "missing from the app: $tool" >&2
    fail=1
  fi
done
for program in "$mount"/*.app/Contents/MacOS/*; do
  programs=$((programs + 1))
  info="$(lipo -info "$program")"
  echo "$info"
  # Only what follows the last ": " names architectures; the path before it may hold anything.
  architectures=" ${info##*: } "
  for arch in arm64 x86_64; do
    case "$architectures" in
      *" $arch "*) ;;
      *)
        echo "missing $arch: ${program##*/}" >&2
        fail=1
        ;;
    esac
  done
done
if [ "$programs" -lt 3 ]; then
  echo "expected the app, pandoc and typst; found $programs program(s)" >&2
  fail=1
fi
exit "$fail"
