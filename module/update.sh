#!/system/bin/sh

case $0 in
    */*) MODDIR=${0%/*} ;;
    *) MODDIR=. ;;
esac

# 公开命令表的唯一出口：参数不对与命令不认识都从这里退出 2。
usage() {
    printf 'usage: %s {version|state|check|apply|rollback}\n' "$0" >&2
    exit 2
}

[ "$#" -eq 1 ] || usage
case $1 in
    version|state|check|apply|rollback) ;;
    *) usage ;;
esac

SING_BOX_DATA=${SING_BOX_DATA:-/data/adb/sb4ksu}
SING_BOX_BUSYBOX=${SING_BOX_BUSYBOX:-/data/adb/ksu/bin/busybox}
export SING_BOX_DATA SING_BOX_BUSYBOX
exec "$SING_BOX_BUSYBOX" sh -o standalone "$MODDIR/sing-box/update.sh" "$1"
