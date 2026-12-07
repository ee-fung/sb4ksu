#!/system/bin/sh

# 更新 worker。检查、下载、替换、回滚都在 nohup 后台跑，进度写状态文件，
# WebUI 只轮询 state：桥会在自己的线程上同步等命令结束，长任务不能占着它。
#
# 状态文件是唯一进度协议，取值是一个闭集，每个值对应界面唯一一种呈现：
#   idle checking update-available up-to-date check-failed
#   downloading installing updated download-failed update-failed
#   rolling-back rolled-back rollback-failed
# 记录形如 state=... / target=... / resume=... / version=... / error=...，
# 先写 .tmp 再 mv，读的一方永远看不到半条记录。

case $0 in
    */*) HERE=${0%/*} ;;
    *) HERE=. ;;
esac
[ -n "${SING_BOX_DATA:-}" ] || { printf 'error=no-data-dir\n'; exit 1; }
# shellcheck source=/dev/null
. "$HERE/update-source.sh"

DATA=$SING_BOX_DATA
BIN=$DATA/bin/sing-box
BACKUP=$DATA/bin/sing-box.bak
CONF=$DATA/config.json
RUN=$DATA/run
WORK=$RUN/update
STATE=$RUN/update.state
LOCK=$RUN/update.lock
LOG=$RUN/update.log
CTL=$HERE/../ctl.sh
WGET_TIMEOUT=30
REASON=
TARGET=
RESUME=0
NEW=

# 子进程不能继承 fd 8：核心是 nohup 起来的长命进程，拿走更新锁会让下次更新永远 busy。
ctl() {
    "$SING_BOX_BUSYBOX" sh -o standalone "$CTL" "$@" 8>&-
}

write_state() {
    printf 'state=%s\n' "$1" > "$STATE.tmp" || return 1
    shift
    for field in "$@"; do
        printf '%s\n' "$field" >> "$STATE.tmp" || return 1
    done
    mv "$STATE.tmp" "$STATE"
}

read_state() {
    STATE_NAME=
    STATE_TARGET=
    STATE_RESUME=0
    [ -f "$STATE" ] || return 0
    while IFS='=' read -r key value; do
        case $key in
            state) STATE_NAME=$value ;;
            target) STATE_TARGET=$value ;;
            resume) STATE_RESUME=$value ;;
        esac
    done < "$STATE"
}

# 二进制自报的版本。首行格式不对就返回非零，不打印版本。
binary_version() {
    line=$("$1" version 2>/dev/null | head -n 1)
    case $line in
        'sing-box version '*) ;;
        *) return 1 ;;
    esac
    line=${line#sing-box version }
    printf '%s\n' "${line%% *}"
}

# 磁盘上已安装二进制的版本，不是最后一次启动成功的版本。
installed_version() {
    [ -x "$BIN" ] || return 0
    binary_version "$BIN"
}

# 响应头和报错可能是几百 KB 的一整行，busybox 的正则引擎在这种输入上会灾难性回溯。
# 先 substr 截到 512 字节再匹配，正则永远只看短串；行数也封顶。
last_error() {
    awk '{ s = substr($0, 1, 512); if (s ~ /[^ \t]/) line = s } END { print line }'
}

latest_tag() {
    awk '
        NR > 200 { exit }
        {
            line = tolower(substr($0, 1, 512))
            sub(/^[ \t]+/, "", line)
            if (index(line, "location: ") != 1) next
            n = split(line, part, "/")
            print part[n]
            exit
        }
    ' "$1" | tr -d '\r'
}

valid_version() {
    case $1 in
        ''|*[!0-9.]*|.*|*.|*..*) return 1 ;;
    esac
    return 0
}

version_gt() {
    left=$1 right=$2
    while [ -n "$left$right" ]; do
        a=${left%%.*} b=${right%%.*}
        [ "$a" -gt "$b" ] && return 0
        [ "$a" -lt "$b" ] && return 1
        case $left in *.*) left=${left#*.} ;; *) left= ;; esac
        case $right in *.*) right=${right#*.} ;; *) right= ;; esac
    done
    return 1
}

# 两边都是纯数字点分版本才比大小；读不到当前版本时一律当作有新版。
newer() {
    if valid_version "$1" && valid_version "$2"; then
        version_gt "$1" "$2"
        return
    fi
    return 0
}

launch() {
    mkdir -p "$RUN" || { printf 'error=run-unwritable path=%s\n' "$RUN"; return 1; }
    exec 8>> "$LOCK"
    flock -n 8 || { printf 'error=busy\n'; return 1; }
    read_state
    case $1 in
        check) write_state checking || return 1 ;;
        apply)
            [ "$STATE_NAME" = update-available ] || { printf 'error=no-update\n'; return 1; }
            write_state downloading "target=$STATE_TARGET" || return 1
            ;;
        rollback)
            # 更新前的启停意图存在上一条记录里，初态不能把它抹掉。
            write_state rolling-back "resume=$STATE_RESUME" || return 1
            ;;
    esac
    # fd 8 随 fork 交给 worker，锁到 worker 退出才释放，启动者先退出不放锁。
    nohup "$SING_BOX_BUSYBOX" sh -o standalone "$0" "$1" job >> "$LOG" 2>&1 &
    cat "$STATE"
}

check_job() {
    rm -rf "$WORK"
    mkdir -p "$WORK" || { write_state check-failed "error=work-unwritable path=$WORK"; return; }
    wget -S -T "$WGET_TIMEOUT" -O /dev/null "$UPDATE_LATEST_URL" 2> "$WORK/headers"
    code=$?
    tag=$(latest_tag "$WORK/headers")
    latest=${tag#v}
    case $tag in v*) ;; *) latest= ;; esac
    if ! valid_version "$latest"; then
        err=$(last_error < "$WORK/headers")
        write_state check-failed "error=${err:-wget-exit=$code}"
        return
    fi
    if newer "$latest" "$(installed_version)"; then
        write_state update-available "target=$latest"
    else
        write_state up-to-date
    fi
}

fetch() {
    arch=$(update_arch)
    if [ -z "$arch" ]; then
        REASON="arch-unsupported $(uname -m)"
        return 1
    fi
    url=$(update_url "$TARGET" "$arch")
    if ! wget -T "$WGET_TIMEOUT" -O "$WORK/pkg.tar.gz" "$url" 2> "$WORK/wget.log"; then
        REASON=$(last_error < "$WORK/wget.log")
        [ -n "$REASON" ] || REASON=download-failed
        return 1
    fi
    mkdir -p "$WORK/x"
    if ! tar -xzf "$WORK/pkg.tar.gz" -C "$WORK/x" 2> "$WORK/tar.log"; then
        REASON="unpack-failed $(last_error < "$WORK/tar.log")"
        return 1
    fi
    NEW=$(find "$WORK/x" -type f -name sing-box | head -n 1)
    if [ -z "$NEW" ] || ! chmod 0755 "$NEW"; then
        REASON=package-missing-core
        return 1
    fi
    if ! got=$(binary_version "$NEW"); then
        REASON=package-not-runnable
        return 1
    fi
    # 包是外部输入，装上去之前先确认它就是要装的那个版本。否则成功框会报假版本。
    if [ "$got" != "$TARGET" ]; then
        REASON="package-version-mismatch version=$got want=$TARGET"
        return 1
    fi
    return 0
}

# 备份属于替换前的准备：这一阶段失败核心分毫不动，也就没有可回滚的东西。
backup_core() {
    if [ ! -x "$BIN" ]; then
        REASON="core-missing path=$BIN"
        return 1
    fi
    if ! cp "$BIN" "$BACKUP"; then
        REASON="backup-failed path=$BACKUP"
        return 1
    fi
    return 0
}

install() {
    write_state installing "target=$TARGET" "resume=$RESUME"
    if [ "$RESUME" = 1 ]; then
        if ! out=$(ctl stop); then
            REASON=$(printf '%s\n' "$out" | last_error)
            return 1
        fi
    fi
    if ! mv "$NEW" "$BIN"; then
        REASON="replace-failed path=$BIN"
        return 1
    fi
    if [ "$RESUME" = 1 ]; then
        out=$(ctl start)
        code=$?
    else
        out=$("$BIN" check --disable-color -D "$DATA" -c "$CONF" 2>&1)
        code=$?
    fi
    if [ "$code" -ne 0 ]; then
        REASON=$(printf '%s\n' "$out" | last_error)
        [ -n "$REASON" ] || REASON=start-failed
        return 1
    fi
    return 0
}

apply_job() {
    read_state
    TARGET=$STATE_TARGET
    RESUME=0
    case $(ctl status) in 'state=running'*) RESUME=1 ;; esac
    rm -rf "$WORK"
    mkdir -p "$WORK"
    if ! fetch || ! backup_core; then
        write_state download-failed "target=$TARGET" "error=$REASON"
    elif ! install; then
        write_state update-failed "target=$TARGET" "resume=$RESUME" "error=$REASON"
    else
        write_state updated "target=$TARGET"
    fi
    rm -rf "$WORK"
}

rollback_job() {
    read_state
    RESUME=$STATE_RESUME
    if [ ! -f "$BACKUP" ]; then
        write_state rollback-failed "error=backup-missing path=$BACKUP"
        return
    fi
    if ! out=$(ctl stop); then
        write_state rollback-failed "error=$(printf '%s\n' "$out" | last_error)"
        return
    fi
    if ! cp "$BACKUP" "$BIN.rollback" || ! chmod 0755 "$BIN.rollback" || ! mv "$BIN.rollback" "$BIN"; then
        write_state rollback-failed "error=restore-failed path=$BIN"
        return
    fi
    if [ "$RESUME" = 1 ]; then
        if ! out=$(ctl start); then
            write_state rollback-failed "error=$(printf '%s\n' "$out" | last_error)"
            return
        fi
    fi
    write_state rolled-back "version=$(installed_version)"
}

if [ "${2:-}" = job ]; then
    case $1 in
        check) check_job ;;
        apply) apply_job ;;
        rollback) rollback_job ;;
    esac
    exit 0
fi

case $1 in
    version) printf 'version=%s\n' "$(installed_version)" ;;
    state)
        if [ -f "$STATE" ]; then cat "$STATE"; else printf 'state=idle\n'; fi
        ;;
    check|apply|rollback) launch "$1" ;;
esac
