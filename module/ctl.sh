#!/system/bin/sh

case $0 in
    */*) MODDIR=${0%/*} ;;
    *) MODDIR=. ;;
esac

# 公开命令表的唯一出口：参数不对与命令不认识都从这里退出 2。
usage() {
    printf 'usage: %s {start|stop|restart|status|startup-log}\n' "$0" >&2
    exit 2
}

[ "$#" -eq 1 ] || usage
case $1 in
    start|stop|restart|status|startup-log) ;;
    *) usage ;;
esac

SING_BOX_DATA=${SING_BOX_DATA:-/data/adb/sb4ksu}
SING_BOX_STARTUP_LOG=${SING_BOX_STARTUP_LOG:-$SING_BOX_DATA/run/startup.log}
SING_BOX_BUSYBOX=${SING_BOX_BUSYBOX:-/data/adb/ksu/bin/busybox}
export SING_BOX_DATA SING_BOX_STARTUP_LOG SING_BOX_BUSYBOX
exec "$SING_BOX_BUSYBOX" sh -o standalone "$MODDIR/sing-box/service.sh" "$1"
