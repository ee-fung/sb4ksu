#!/system/bin/sh

DATA=/data/adb/sb4ksu

ui_print "- 安装 sb4ksu 模块"

for f in ctl.sh update.sh service.sh action.sh uninstall.sh sing-box/service.sh sing-box/watchdog.sh sing-box/update.sh sing-box/update-source.sh; do
    chmod 0755 "$MODPATH/$f"
done

mkdir -p "$DATA/bin" "$DATA/rule-set" "$DATA/run"
chmod 0755 "$DATA" "$DATA/bin" "$DATA/rule-set" "$DATA/run"

ui_print "- 控制脚本: $MODPATH/ctl.sh"
ui_print "- 核心路径: $DATA/bin/sing-box"
ui_print "- 配置路径: $DATA/config.json"
ui_print "- 规则集目录: $DATA/rule-set"
