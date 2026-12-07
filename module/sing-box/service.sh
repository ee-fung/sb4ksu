#!/system/bin/sh

# 输出契约：成功只打印一行 state=...；失败打印行首为 error=... 的诊断并以非零退出。
# 诊断一律走 stdout（与启动日志内容同一条流），stderr 只留给外壳或桥自身的故障。

DATA=$SING_BOX_DATA
BIN=$DATA/bin/sing-box
BACKUP=$DATA/bin/sing-box.bak
CONF=$DATA/config.json
RUN=$DATA/run
PIDFILE=$RUN/sing-box.pid
PIDTMP=$PIDFILE.tmp
LOCK=$RUN/control.lock
LOG=$SING_BOX_STARTUP_LOG
TICK=${SING_BOX_TICK:-1}
USER_STOPPED=$RUN/user-stopped

case $0 in
    */*) HERE=${0%/*} ;;
    *) HERE=. ;;
esac
WATCHDOG=$HERE/watchdog.sh

birth() {
    awk '
        {
            sub(/.*\) /, "")
            starttime = $20
            if (starttime ~ /^[0-9]+$/) {
                print starttime
                found = 1
            }
            exit
        }
        END { if (!found) exit 1 }
    ' "/proc/$1/stat" 2>/dev/null
}

legacy_core() {
    [ -r "/proc/$1/cmdline" ] || return 1
    tr '\0' '\n' < "/proc/$1/cmdline" 2>/dev/null | grep -qxF "$BIN"
}

pid() {
    [ -r "$PIDFILE" ] || return 1
    IFS=' ' read -r p born extra < "$PIDFILE" || return 1
    case "$p" in ''|*[!0-9]*) return 1 ;; esac
    [ -z "${extra:-}" ] || return 1
    case "$born" in
        '') legacy_core "$p" || return 1 ;;
        *[!0-9]*) return 1 ;;
        *) [ "$(birth "$p")" = "$born" ] || return 1 ;;
    esac
    kill -0 "$p" 2>/dev/null || return 1
    printf '%s\n' "$p"
}

# 进程活了多久。toybox 的 ps 会在 -o etime= 之上垫一行空白表头，按行取字段永远是空的；
# 所以只认 /proc：stat 第 22 段是进程起始时刻的时钟滴答数，除以每秒滴答数再用开机秒数一减。
elapsed() {
    hz=$(getconf CLK_TCK) || return 1
    started=$(birth "$1") || return 1
    awk -v hz="$hz" -v started="$started" '
        NR == 1 {
            secs = int($1 - started / hz)
            days = int(secs / 86400)
            secs %= 86400
            if (days) {
                printf "%d-%02d:%02d:%02d\n", days, int(secs / 3600), int(secs % 3600 / 60), int(secs % 60)
            } else {
                printf "%02d:%02d:%02d\n", int(secs / 3600), int(secs % 3600 / 60), int(secs % 60)
            }
        }
    ' /proc/uptime 2>/dev/null
}

show_status() {
    if up=$(elapsed "$1"); then
        printf 'state=running pid=%s uptime=%s\n' "$1" "$up"
    else
        printf 'state=stopped\n'
    fi
}

status() {
    if p=$(pid); then
        show_status "$p"
    else
        printf 'state=stopped\n'
    fi
}

drop_firewall() {
    iptables -t nat -D OUTPUT -j sing-box-output >/dev/null 2>&1
    iptables -t nat -F sing-box-output >/dev/null 2>&1
    iptables -t nat -X sing-box-output >/dev/null 2>&1
    iptables -t filter -D INPUT -j sing-box-input >/dev/null 2>&1
    iptables -t filter -F sing-box-input >/dev/null 2>&1
    iptables -t filter -X sing-box-input >/dev/null 2>&1
}

drop_rules() {
    ip rule del pref 9000 >/dev/null 2>&1
    ip rule del pref 9010 >/dev/null 2>&1
    while ip rule del pref 9001 >/dev/null 2>&1; do :; done
}

reconcile() {
    drop_firewall
    drop_rules
}

fail_start() {
    line="error=$1 $2"
    printf '%s\n' "$line" >> "$LOG" 2>/dev/null
    printf '%s\n' "$line"
    return 1
}

write_pid() {
    printf '%s %s\n' "$1" "$2" > "$PIDTMP" && mv "$PIDTMP" "$PIDFILE"
}

mark_user_stopped() {
    [ "${SING_BOX_SKIP_USER_INTENT:-0}" = 1 ] && return 0
    printf '' > "$USER_STOPPED" 2>/dev/null
}

clear_user_stopped() {
    [ "${SING_BOX_SKIP_USER_INTENT:-0}" = 1 ] && return 0
    rm -f "$USER_STOPPED"
}

# 备份的唯一删除点：新核心真正启动成功。备份与磁盘上的核心一致说明替换还没发生，
# 这次起来的是旧核心，备份必须留着。
drop_backup() {
    [ -f "$BACKUP" ] || return 0
    cmp -s "$BIN" "$BACKUP"
    [ $? -eq 1 ] || return 0
    rm -f "$BACKUP"
}

ensure_watchdog() {
    [ "${SING_BOX_WATCHDOG:-1}" = 0 ] && return 0
    if [ -z "${SING_BOX_BUSYBOX:-}" ]; then
        printf 'warn=watchdog-unavailable reason=no-busybox\n' >> "$LOG" 2>/dev/null
        return 0
    fi
    nohup "$SING_BOX_BUSYBOX" sh -o standalone "$WATCHDOG" >> "$RUN/watchdog.log" 2>&1 9>&- &
}

start() {
    if [ "${SING_BOX_SKIP_USER_INTENT:-0}" = 1 ] && [ -e "$USER_STOPPED" ]; then
        printf 'state=stopped\n'
        return 0
    fi
    start_core
}

start_core() {
    if p=$(pid); then
        clear_user_stopped
        ensure_watchdog
        show_status "$p"
        return 0
    fi
    rm -f "$PIDFILE" "$PIDTMP"
    # 用 printf 而不是 :：
    # 重定向失败时特殊内建会直接杀掉整个脚本，连一行诊断都留不下来。
    printf '' > "$LOG" || { fail_start log-unwritable "log=$LOG"; return 1; }
    [ -x "$BIN" ] || { fail_start core-missing "core=$BIN"; return 1; }
    [ -r "$CONF" ] || { fail_start config-missing "config=$CONF"; return 1; }

    reconcile
    if ! "$BIN" check --disable-color -D "$DATA" -c "$CONF" >> "$LOG" 2>&1 9>&-; then
        fail_start config-invalid "config=$CONF"
        return 1
    fi

    nohup "$BIN" -D "$DATA" run --disable-color -c "$CONF" >> "$LOG" 2>&1 9>&- &
    p=$!
    if ! born=$(birth "$p"); then
        kill -KILL "$p" 2>/dev/null
        wait "$p" 2>/dev/null
        rm -f "$PIDFILE" "$PIDTMP" 2>/dev/null
        fail_start process-exited "pid=$p"
        return 1
    fi
    if ! write_pid "$p" "$born"; then
        kill -KILL "$p" 2>/dev/null
        wait "$p" 2>/dev/null
        rm -f "$PIDFILE" "$PIDTMP" 2>/dev/null
        fail_start pid-file-unwritable "pid=$p path=$PIDFILE"
        return 1
    fi
    marker=${SING_BOX_READY_MARKER:-sing-box started}
    limit=${SING_BOX_STARTUP_TIMEOUT:-30}
    n=0
    while kill -0 "$p" 2>/dev/null && ! grep -qF "$marker" "$LOG" 2>/dev/null && [ "$n" -lt "$limit" ]; do
        sleep "$TICK" 9>&-
        n=$((n + 1))
    done
    if ! kill -0 "$p" 2>/dev/null; then
        rm -f "$PIDFILE" "$PIDTMP"
        fail_start process-exited "pid=$p"
        return 1
    fi
    grep -qF "$marker" "$LOG" 2>/dev/null || printf 'warn=startup-timeout\n' >> "$LOG"
    clear_user_stopped
    drop_backup
    ensure_watchdog
    show_status "$p"
}

stop() {
    mark_user_stopped
    p=$(pid) || {
        rm -f "$PIDFILE" "$PIDTMP"
        reconcile
        printf 'state=stopped\n'
        return 0
    }
    kill -TERM "$p" 2>/dev/null
    n=0
    while kill -0 "$p" 2>/dev/null && [ "$n" -lt 5 ]; do
        sleep "$TICK" 9>&-
        n=$((n + 1))
    done
    if kill -0 "$p" 2>/dev/null; then
        kill -KILL "$p" 2>/dev/null
        sleep "$TICK" 9>&-
    fi
    if kill -0 "$p" 2>/dev/null; then
        clear_user_stopped
        printf 'error=stop-failed pid=%s\n' "$p"
        return 1
    fi
    rm -f "$PIDFILE" "$PIDTMP"
    reconcile
    printf 'state=stopped\n'
}

restart() {
    out=$(stop) || { printf '%s\n' "$out"; return 1; }
    start
}

case $1 in
    status) status ;;
    startup-log)
        [ -f "$LOG" ] || { printf 'error=log-missing log=%s\n' "$LOG"; exit 1; }
        tail -c 65536 "$LOG"
        ;;
    start|stop|restart)
        if ! mkdir -p "$RUN"; then
            printf 'error=run-unwritable path=%s\n' "$RUN"
            exit 1
        fi
        if ! printf '' >> "$LOCK"; then
            printf 'error=lock-unwritable path=%s\n' "$LOCK"
            exit 1
        fi
        exec 9>> "$LOCK"
        flock -n 9
        lock_status=$?
        case $lock_status in
            0) ;;
            127)
                printf 'error=lock-unavailable app=flock\n'
                exit 1
                ;;
            *)
                [ "$1" = stop ] || printf 'error=busy\n' >> "$LOG" 2>/dev/null
                printf 'error=busy\n'
                exit 1
                ;;
        esac
        case $1 in
            start) start ;;
            stop) stop ;;
            restart) restart ;;
        esac
        ;;
esac
