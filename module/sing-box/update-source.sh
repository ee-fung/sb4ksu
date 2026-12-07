#!/system/bin/sh

# 更新源的唯一定义。换仓库、换渠道、换资产命名只改这个文件。
# 走网页端 releases/latest 的 302 拿最新 stable tag：api.github.com 未认证每 IP
# 每小时只有 60 次，共享出口 IP 的配额常被别人耗尽，检查会无故 403。

UPDATE_REPO=SagerNet/sing-box
# shellcheck disable=SC2034  # 使用方是 source 本文件的 update.sh
UPDATE_LATEST_URL=https://github.com/$UPDATE_REPO/releases/latest
UPDATE_DOWNLOAD_BASE=https://github.com/$UPDATE_REPO/releases/download

# uname -m 到资产里架构名的映射。
update_arch() {
    case $(uname -m) in
        aarch64) printf 'arm64\n' ;;
        armv7l|armv8l) printf 'armv7\n' ;;
        x86_64) printf 'amd64\n' ;;
        i686) printf '386\n' ;;
        *) return 1 ;;
    esac
}

# 资产名与下载 URL。版本号不带 v，tag 带 v。
update_asset() {
    printf 'sing-box-%s-android-%s.tar.gz\n' "$1" "$2"
}

update_url() {
    printf '%s/v%s/%s\n' "$UPDATE_DOWNLOAD_BASE" "$1" "$(update_asset "$1" "$2")"
}
