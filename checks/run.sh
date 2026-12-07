#!/usr/bin/env bash
set -u

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONDONTWRITEBYTECODE=1
status=0 pass=0 fail=0 skip=0 errors=0
shopt -s nullglob

for t in "$ROOT"/checks/*/run.sh; do
    printf '== %s\n' "${t#"$ROOT"/}"
    out=$(cd "$ROOT" && bash "$t" 2>&1) || status=1
    printf '%s\n' "$out"
    line=$(printf '%s\n' "$out" |
        sed -n 's/.*# summary pass=\([0-9]*\) fail=\([0-9]*\)\( skip=\([0-9]*\)\)\{0,1\}.*/\1 \2 \4/p' |
        tail -1)
    if [ -n "$line" ]; then
        read -r p f s <<<"$line"
        pass=$((pass + p)); fail=$((fail + f)); skip=$((skip + ${s:-0}))
    else
        status=1; fail=$((fail + 1)); errors=$((errors + 1))
        printf '!! %s 没有打印 summary\n' "${t#"$ROOT"/}"
    fi
done

shopt -u nullglob
printf '\n# total pass=%d fail=%d skip=%d errors=%d\n' "$pass" "$fail" "$skip" "$errors"
exit "$status"
