#!/usr/bin/env bash
# Builds MerMark.Editor_<version>_x86_64.flatpak from the checked-out tree.
# The committed manifest stays as it is (it points at a release tag, for Flathub);
# a copy of it with a local directory source is generated in the work directory.
set -euo pipefail

APP_ID=io.github.Vesperino.MerMarkEditor
FLATHUB_REPO=https://dl.flathub.org/repo/flathub.flatpakrepo
RUNTIME_REPO=https://flathub.org/repo/flathub.flatpakrepo
ARCH=x86_64

usage() {
  echo "Usage: $0 [--work-dir DIR] [--output-dir DIR] [--disable-rofiles-fuse]" >&2
  exit 2
}

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
work_dir="${XDG_CACHE_HOME:-$HOME/.cache}/mermark-flatpak"
output_dir=$PWD
builder_args=()

while [ $# -gt 0 ]; do
  case $1 in
    --work-dir) [ $# -ge 2 ] || usage; work_dir=$2; shift 2 ;;
    --output-dir) [ $# -ge 2 ] || usage; output_dir=$2; shift 2 ;;
    --disable-rofiles-fuse) builder_args+=(--disable-rofiles-fuse); shift ;;
    *) usage ;;
  esac
done

mkdir -p "$work_dir" "$output_dir"
work_dir=$(cd "$work_dir" && pwd -P)
output_dir=$(cd "$output_dir" && pwd -P)
case "$work_dir/" in
  "$repo_root"/*) echo "The work directory must be outside the source tree: $work_dir" >&2; exit 1 ;;
esac

version=$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' \
  "$repo_root/package.json")
bundle="$output_dir/MerMark.Editor_${version}_${ARCH}.flatpak"

# A clean copy of the sources: node_modules, build output and .git must not reach the build.
source_dir="$work_dir/source"
rm -rf "$source_dir"
mkdir -p "$source_dir"
if [ -e "$repo_root/.git" ]; then
  git -C "$repo_root" ls-files -z > "$work_dir/files.list"
  tar -C "$repo_root" --null -T "$work_dir/files.list" -cf - | tar -C "$source_dir" -xf -
  untracked=$(git -C "$repo_root" ls-files --others --exclude-standard)
  if [ -n "$untracked" ]; then
    printf 'Not part of the build (untracked files):\n%s\n' "$untracked" >&2
  fi
else
  tar -C "$repo_root" --exclude=./.git --exclude=./node_modules --exclude=./dist \
    --exclude=./src-tauri/target -cf - . | tar -C "$source_dir" -xf -
fi

manifest="$work_dir/$APP_ID.yml"
python3 -I - "$repo_root/flatpak/$APP_ID.yml" "$manifest" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
text, count = re.subn(
    r"^( *)- type: git\n(?:\1  .*\n)+",
    lambda m: f"{m[1]}- type: dir\n{m[1]}  path: source\n",
    text,
    flags=re.MULTILINE,
)
if count != 1:
    sys.exit(f"Expected exactly one git source in the manifest, found {count}")
open(sys.argv[2], "w", encoding="utf-8", newline="\n").write(text)
PY
cp "$repo_root/flatpak/cargo-sources.json" "$repo_root/flatpak/node-sources.json" "$work_dir/"

flatpak remote-add --user --if-not-exists flathub "$FLATHUB_REPO"

rm -f "$bundle"
# The repository is recreated so that it only holds this build; downloads stay in the state directory.
rm -rf "$work_dir/repo"
flatpak-builder --user --install-deps-from=flathub --assumeyes --force-clean --arch="$ARCH" \
  ${builder_args[@]+"${builder_args[@]}"} \
  --state-dir="$work_dir/state" --repo="$work_dir/repo" \
  "$work_dir/build" "$manifest"

flatpak build-bundle --arch="$ARCH" --runtime-repo="$RUNTIME_REPO" \
  "$work_dir/repo" "$bundle" "$APP_ID"

echo "Built $bundle"
