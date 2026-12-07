# 逸风的sing-box配置

适用于Arch Linux的sing-box配置和KernelSU模块。

## Arch Linux部署

运行以下命令：

```bash
sudo pacman -S --needed sing-box sing-geoip-rule-set sing-geosite-rule-set
sudo install -m 644 config.json /etc/sing-box/config.json
sudo sing-box check -D /var/lib -C /etc/sing-box
sudo systemctl enable --now sing-box
```

## KernelSU模块

安装包只包含模块脚本和WebUI。不包含核心、配置和规则集。

```bash
bash module/build.sh
```

安装`module/dist/sb4ksu-<version>.zip`后，手动部署这些文件：

- 核心：`/data/adb/sb4ksu/bin/sing-box`，权限`0755`
- 配置：`/data/adb/sb4ksu/config.json`
- 本地规则集（可选）：`/data/adb/sb4ksu/rule-set/`

KernelSU主线软重启会重放模块`service.sh`，模块调用`restart`替换旧核心。旧版KernelSU只重启zygote时不保证执行`service.sh`，此时使用完整重启。

手动控制命令位于模块目录的`ctl.sh`：

```bash
MODDIR=/data/adb/modules/sb4ksu
sh "$MODDIR/ctl.sh" start
sh "$MODDIR/ctl.sh" status
sh "$MODDIR/ctl.sh" stop
sh "$MODDIR/ctl.sh" startup-log
```

启动命令非零退出时，`startup-log`保存本次检查和早期运行诊断。启动成功只表示配置检查通过且进程存活，不代表代理可用。

WebUI设置页的「更新」卡片把核心更新到官方最新稳定版。替换前备份到`bin/sing-box.bak`，只在新核心真正启动成功后删除。更新失败不会自动回滚，需要在失败框里手动点「回滚旧核心」。

`tools/deploy.sh`把仓库里的模块文件同步到已连接的手机，需要adb与root。
先用 `--dry-run`查看哪些文件有差异，再不带参数执行同步。
它只同步模块的运行时文件，不重启核心，不碰配置与规则集。

## 参考

- [七尺宇的sing-box配置文件](https://github.com/qichiyuhub/rule)
- [KernelSU模块指南](https://kernelsu.org/guide/module.html)

## 许可

MIT，见[LICENSE](LICENSE)。
