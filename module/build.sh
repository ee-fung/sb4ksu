#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
module_dir=$PWD

MODULE_ID=sb4ksu
BUILD=build
DIST=dist

command -v python3 > /dev/null || { echo "缺少命令: python3" >&2; exit 1; }

version=$(grep '^version=' module.prop | cut -d= -f2)
if ! entries=$(python3 "$module_dir/../tools/manifest.py" list); then
  echo '错误：读取模块清单失败' >&2
  exit 1
fi

rm -rf "$BUILD"
mkdir -p "$BUILD"

while read -r rel mode; do
  mkdir -p "$BUILD/$(dirname "$rel")"
  cp "$rel" "$BUILD/$rel"
  chmod "$mode" "$BUILD/$rel"
done <<<"$entries"

mkdir -p "$DIST"
out="$DIST/$MODULE_ID-$version.zip"
rm -f "$out"

(cd "$BUILD" && python3 "$module_dir/../tools/pack.py" . "$module_dir/$out" > /dev/null)

rm -rf "$BUILD"

echo
echo "安装包: $module_dir/$out ($(du -h "$out" | cut -f1))"
python3 - "$out" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as zf:
    for i in zf.infolist():
        print("  %s  %s" % (oct(i.external_attr >> 16)[-3:], i.filename))
PY
