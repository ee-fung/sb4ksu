#!/system/bin/sh

MODDIR=${0%/*}
exec "$MODDIR/ctl.sh" restart
