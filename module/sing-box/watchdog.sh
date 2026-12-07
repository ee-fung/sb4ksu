#!/system/bin/sh

case $0 in
    */*) MODDIR=${0%/*} ;;
    *) MODDIR=. ;;
esac

DATA=$SING_BOX_DATA
RUN=$DATA/run
CTL=$MODDIR/../ctl.sh
LOCK=$RUN/watchdog.lock
USER_STOPPED=$RUN/user-stopped
TICK=${SING_BOX_WATCHDOG_TICK:-1}
last=

SING_BOX_SKIP_USER_INTENT=1
export SING_BOX_SKIP_USER_INTENT

# Android 用 fwmark 掩码 0xffff 的规则发布默认路由表。
default_interface() {
    table=$(ip rule 2>/dev/null | awk '
        {
            for (i = 2; i < NF; i++) {
                if ($(i - 1) != "fwmark" || $i !~ /\/0xffff$/) continue
                for (j = i + 1; j < NF; j++) {
                    if ($j == "lookup") {
                        print $(j + 1)
                        exit
                    }
                }
            }
        }
    ')
    [ -n "$table" ] || return 0
    ip route show table "$table" default 2>/dev/null | awk '
        {
            for (i = 1; i < NF; i++) {
                if ($i == "dev") {
                    print $(i + 1)
                    exit
                }
            }
        }
    '
}

ctl() {
    "$SING_BOX_BUSYBOX" sh -o standalone "$CTL" "$@" 9>&-
}

running() {
    case $(ctl status 2>/dev/null) in
        'state=running'*) return 0 ;;
    esac
    return 1
}

poll() {
    if [ -e "$USER_STOPPED" ]; then
        last=
        return 0
    fi
    iface=$(default_interface)
    if [ -z "$iface" ]; then
        last=
        running && ctl stop
        return 0
    fi
    if [ -n "$last" ] && [ "$iface" != "$last" ]; then
        ctl restart && last=$iface
        return 0
    fi
    if ! running; then
        ctl start && last=$iface
        return 0
    fi
    last=$iface
}

main() {
    exec 9>> "$LOCK" || return 1
    flock -n 9 || return 0
    while :; do
        poll
        sleep "$TICK" 9>&-
    done
}

main
