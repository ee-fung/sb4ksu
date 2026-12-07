#!/usr/bin/env bash
set -u
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$ROOT" || exit 1

if out=$(python3 tools/check.py 2>&1); then
    printf 'ok: 仓库结构规则通过\n'
    printf '# summary pass=1 fail=0 skip=0\n'
else
    printf 'FAIL: 仓库结构规则\n%s\n' "$out" | head -20
    printf '# summary pass=0 fail=1 skip=0\n'
    exit 1
fi