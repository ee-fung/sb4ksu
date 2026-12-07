#!/usr/bin/env bash
check_commit_message() {
    local subject=$1 body=$2
    local types='feat|fix|docs|style|refactor|perf|test|build|ci|revert|chore'
    local pattern="^($types)(\([a-z0-9._-]+\))?!?: [A-Za-z0-9].*$"
    local max_length=72

    if [ "${#subject}" -gt "$max_length" ]; then
        printf 'commit-msg: 标题 %d 字符，超过 %d\n' "${#subject}" "$max_length" >&2
        return 1
    fi
    if [ -n "$body" ]; then
        printf 'commit-msg: 只写一行标题，不要正文与脚注（当前多了 %d 行）\n' \
            "$(printf '%s\n' "$body" | wc -l)" >&2
        printf '           破坏性变更用 !，例如 feat(scripts)!: drop the legacy flag\n' >&2
        return 1
    fi
    case "$subject" in
        *.) printf 'commit-msg: 标题不要以句号结尾：%s\n' "$subject" >&2; return 1 ;;
    esac
    if ! printf '%s' "$subject" | grep -Eq "$pattern"; then
        cat >&2 <<EOF
commit-msg: 标题不符合约定式提交：$subject

期望：<type>(<scope>)!: <description>
类型：$(printf '%s' "$types" | tr '|' ' ')
示例：feat(scripts): silence the shell install gate with one property
EOF
        return 1
    fi
}
