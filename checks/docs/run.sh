#!/usr/bin/env bash
set -u
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$ROOT" || exit 1

pass=0 fail=0 skip=0
runner=()
if command -v markdownlint-cli2 >/dev/null 2>&1; then
    runner=(markdownlint-cli2)
elif command -v npx >/dev/null 2>&1; then
    runner=(npx -y markdownlint-cli2@0.15.0)
else
    printf 'skip: 没有 markdownlint-cli2，也没有 npx\n'
    skip=1
fi

mapfile -t files < <(git ls-files '*.md')
if [ "${#runner[@]}" -gt 0 ]; then
    if [ "${#files[@]}" -eq 0 ]; then
        printf 'ok: 没有 markdown 文件\n'
        pass=$((pass + 1))
    elif out=$("${runner[@]}" "${files[@]}" 2>&1); then
        pass=$((pass + 1)); printf 'ok: %d 份文档通过 markdownlint\n' "${#files[@]}"
    else
        fail=$((fail + 1))
        printf 'FAIL: markdownlint\n%s\n' "$out" | tail -30
    fi
fi

if out=$(python3 checks/docs/lint.py --all-docs "${files[@]}" 2>&1); then
    pass=$((pass + 1))
    printf 'ok: README 与 %d 份文档符合排版规则\n' "${#files[@]}"
else
    fail=$((fail + 1))
    printf '%s\n' "$out" | grep -v '^# summary' | head -20
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '# 自检\n' > "$tmp/LICENSE"
printf '# 自检\n\n见 https://example.com/foo 这里。\n' > "$tmp/bare.md"
printf '# 自检\n\n见[这里](https://example.com/foo)。\n' > "$tmp/linked.md"
if python3 checks/docs/lint.py --all-docs "$tmp/bare.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 裸网址没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 裸网址被拦下\n'
fi
if python3 checks/docs/lint.py --all-docs "$tmp/linked.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 包成链接的网址放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 包成链接的网址被误判\n'
fi
printf '# 自检\n\n见[https://example.com/foo](https://example.com/foo)。\n' > "$tmp/self.md"
if python3 checks/docs/lint.py --all-docs "$tmp/self.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 文字就是网址的链接放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 文字就是网址的链接被误判\n'
fi

printf '# 自检\n\n见[`LICENSE`](LICENSE)。\n' > "$tmp/coded.md"
if python3 checks/docs/lint.py --all-docs "$tmp/coded.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 链接文字里的行内代码没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 链接文字里的行内代码被拦下\n'
fi
printf '# 自检\n\n见[LICENSE](LICENSE)。\n' > "$tmp/plain.md"
if python3 checks/docs/lint.py --all-docs "$tmp/plain.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 不带反引号的链接放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 不带反引号的链接被误判\n'
fi

printf '# 自检\n\n见[这里](nowhere.md)。\n' > "$tmp/dead.md"
printf '# 自检\n' > "$tmp/alive-target.md"
if python3 checks/docs/lint.py --all-docs "$tmp/dead.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 死链没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 死链被拦下\n'
fi
printf '# 自检\n\n见[这里](alive-target.md)。\n' > "$tmp/alive.md"
if python3 checks/docs/lint.py --all-docs "$tmp/alive.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 指向存在的文件放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 指向存在的文件被误判\n'
fi

printf '# 自检\n\n啊 `a` 啊。\n' > "$tmp/span.md"
if python3 checks/docs/lint.py --all-docs "$tmp/span.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 行内代码两侧的中英文空格没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 行内代码两侧的中英文空格被拦下\n'
fi
printf '# 自检\n\n啊 [a](https://example.com) 啊。\n' > "$tmp/link.md"
if python3 checks/docs/lint.py --all-docs "$tmp/link.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 链接两侧的中英文空格没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 链接两侧的中英文空格被拦下\n'
fi
printf '# 自检\n\n啊 **a** 啊。\n' > "$tmp/bold.md"
if python3 checks/docs/lint.py --all-docs "$tmp/bold.md" >/dev/null 2>&1; then
    fail=$((fail + 1)); printf 'FAIL: 强调两侧的中英文空格没被拦下\n'
else
    pass=$((pass + 1)); printf 'ok: 强调两侧的中英文空格被拦下\n'
fi
printf '# 自检\n\n啊`a`啊。\n' > "$tmp/tight.md"
printf '# 自检\n\n啊[a](https://example.com)啊。\n' > "$tmp/tight-link.md"
if python3 checks/docs/lint.py --all-docs "$tmp/tight.md" "$tmp/tight-link.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 紧贴语法的中文放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 紧贴语法的中文被误判\n'
fi
printf '# 自检\n\n```\n啊 a 啊\n```\n' > "$tmp/fenced.md"
if python3 checks/docs/lint.py --all-docs "$tmp/fenced.md" >/dev/null 2>&1; then
    pass=$((pass + 1)); printf 'ok: 代码块内的空格放过\n'
else
    fail=$((fail + 1)); printf 'FAIL: 代码块内的空格被误判\n'
fi

printf '# summary pass=%d fail=%d skip=%d\n' "$pass" "$fail" "$skip"
[ "$fail" -eq 0 ]
