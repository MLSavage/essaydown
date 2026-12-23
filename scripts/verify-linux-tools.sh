#!/usr/bin/env bash
# verify-linux-tools.sh <file.AppImage|file.deb> <pinned pandoc> <pinned typst> — tasks 6.21
# and 6.25 (DECISIONS #075, #076). Unpacks the finished installer and fails unless the pandoc and
# typst in the app's own folder are byte-identical to the pinned files, and there is no second copy
# of either elsewhere. An AppImage unpacks itself, so it must be one this machine can run.
set -euo pipefail

installer="$(realpath "$1")"
pinned_pandoc="$(realpath "$2")"
pinned_typst="$(realpath "$3")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

case "$installer" in
  *.AppImage)
    chmod +x "$installer"
    (cd "$work" && "$installer" --appimage-extract >/dev/null)
    root="$work/squashfs-root"
    ;;
  *.deb)
    root="$work/root"
    dpkg-deb -x "$installer" "$root"
    ;;
  *)
    echo "not an .AppImage or a .deb: $installer" >&2
    exit 2
    ;;
esac

folder="$root/usr/libexec/essay-down"
fail=0
check() {
  local found="$folder/$1"
  if [ ! -f "$found" ]; then
    echo "missing from the installer: $1" >&2
    fail=1
  elif ! cmp "$2" "$found" >&2; then
    echo "not the pinned file: $1" >&2
    fail=1
  elif [ ! -x "$found" ]; then
    echo "not executable: $1" >&2
    fail=1
  else
    echo "$1 is the pinned file"
  fi
}
check pandoc "$pinned_pandoc"
check typst "$pinned_typst"

others="$(find "$root" \( -name pandoc -o -name typst \) ! -type d ! -path "$folder/pandoc" ! -path "$folder/typst")"
if [ -n "$others" ]; then
  echo "a second copy in the installer: $others" >&2
  fail=1
fi
exit "$fail"
