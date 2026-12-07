#!/usr/bin/env bash
set -u
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$ROOT" || exit 1
. "$ROOT/checks/commit/validate.sh"

range=${RANGE:-}
if [ -z "$range" ]; then
    if git rev-parse --verify -q origin/main >/dev/null; then
        range="origin/main..HEAD"
    else
        range="HEAD"
    fi
fi
if ! git rev-list "$range" >/dev/null 2>&1; then
    printf '范围无法解析（%s），退化为只查 HEAD\n' "$range"
    range="HEAD"
fi

pass=0 fail=0
while IFS= read -r sha; do
    [ -n "$sha" ] || continue
    short=$(git log -1 --format=%h "$sha")
    subject=$(git log -1 --format=%s "$sha")
    body=$(git log -1 --format=%b "$sha")
    if diagnostic=$(check_commit_message "$subject" "$body" 2>&1); then
        pass=$((pass + 1)); printf 'ok   %s %s\n' "$short" "$subject"
    else
        fail=$((fail + 1)); printf 'FAIL %s %s\n%s\n' "$short" "$subject" "$diagnostic"
    fi
done < <(git rev-list "$range")

printf '范围 %s：%d 条合规，%d 条不合规\n' "$range" "$pass" "$fail"

if check_commit_message "feat(scripts): silence the gate" "" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok   正则接受合规样例\n'
else
    fail=$((fail + 1)); printf 'FAIL 正则连合规样例都不接受\n'
fi
if check_commit_message "feat: keep one line" "body line" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL 正文没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok   正文会被拦下\n'
fi
if check_commit_message "feat: keep one line" "" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok   空正文不受影响\n'
else
    fail=$((fail + 1)); printf 'FAIL 空正文被误判\n'
fi
if check_commit_message "update stuff" "" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL 正则接受了不合规样例\n'
else
    pass=$((pass + 1)); printf 'ok   正则拒绝不合规样例\n'
fi

hook="$ROOT/.githooks/commit-msg"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
expect_status() {
    local name=$1 expected=$2 file=$3 actual=0
    bash "$hook" "$file" >"$tmp/output" 2>&1 || actual=$?
    if [ "$actual" -eq "$expected" ]; then
        pass=$((pass + 1)); printf 'ok: %s\n' "$name"
    else
        fail=$((fail + 1))
        printf 'FAIL: %s，期望退出码 %d，实际 %d\n%s\n' \
            "$name" "$expected" "$actual" "$(cat "$tmp/output")"
    fi
}

printf 'feat: add a valid message\n' >"$tmp/valid"
printf 'feat(core)!: drop the old interface\n' >"$tmp/breaking"
printf 'update stuff\n' >"$tmp/invalid"
printf 'feat: end with a period.\n' >"$tmp/period"
printf 'feat: keep one line\n\n正文\n' >"$tmp/body"
printf '# 注释\n\nfeat: ignore comments\n' >"$tmp/comments"
printf 'feat: %066d\n' 0 >"$tmp/length-72"
printf 'feat: %067d\n' 0 >"$tmp/length-73"

expect_status '接受普通标题' 0 "$tmp/valid"
expect_status '接受带范围与破坏性标记的标题' 0 "$tmp/breaking"
expect_status '拒绝不符合约定式提交的标题' 1 "$tmp/invalid"
expect_status '拒绝以句号结尾的标题' 1 "$tmp/period"
expect_status '拒绝正文' 1 "$tmp/body"
expect_status '忽略注释与空行' 0 "$tmp/comments"
expect_status '接受 72 字标题' 0 "$tmp/length-72"
expect_status '拒绝 73 字标题' 1 "$tmp/length-73"

printf '# summary pass=%d fail=%d\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
