#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly ROOT
readonly LOCAL_DIR="$ROOT/module"
readonly REMOTE_DIR="/data/adb/modules/sb4ksu"
readonly STAGE_DIR="/data/local/tmp"

mapfile -t FILE_TABLE < <(python3 "$ROOT/tools/manifest.py" list --runtime)
readonly FILE_TABLE

DRY_RUN=0
ZIP_PATH=""
ADB=(adb)
declare -A REMOTE_HASH=()
CHANGED=()

die() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<EOF
用法: tools/deploy.sh [--dry-run] [--zip <安装包路径>]

把 module 的 ${#FILE_TABLE[@]} 个运行时文件同步到已连接手机的 /data/adb/modules/sb4ksu/。
只推送 md5 不同的文件，推送后复算校验。不重启核心，不创建远端目录，不碰配置与规则集。

选项:
  --dry-run       只做门禁与差异检测，打印将要改动的文件，不写设备
  --zip <路径>    额外校验该 ZIP（等价于 python3 tools/check.py --zip <路径>）
  -h, --help      显示本帮助

环境变量:
  ANDROID_SERIAL  指定设备序列号；不设置时要求恰好一台设备在线
EOF
}

parse_args() {
  while (($# > 0)); do
    case "$1" in
      --dry-run) DRY_RUN=1 ;;
      --zip)
        shift
        (($# > 0)) || die "--zip 需要一个安装包路径"
        ZIP_PATH=$1
        [[ $ZIP_PATH == /* ]] || ZIP_PATH=$PWD/$ZIP_PATH
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) die "未知参数：$1（--help 查看用法）" ;;
    esac
    shift
  done
  if [[ -n "${ANDROID_SERIAL:-}" ]]; then
    ADB+=(-s "$ANDROID_SERIAL")
  fi
}

gate_device() {
  command -v adb >/dev/null 2>&1 || die "找不到 adb，请安装 Android platform-tools 并加入 PATH"
  local online count
  online=$(adb devices | awk 'NR > 1 && $2 == "device" {print $1}')
  count=$(printf '%s\n' "$online" | grep -c . || true)
  if [[ -n "${ANDROID_SERIAL:-}" ]]; then
    grep -qxF "$ANDROID_SERIAL" <<<"$online" ||
      die "找不到设备 ${ANDROID_SERIAL}，请确认已连接并在手机上授权调试"
    return
  fi
  ((count > 0)) || die "没有设备在线，请连接手机并授权调试"
  ((count == 1)) ||
    die "有多台设备在线（$(tr '\n' ' ' <<<"$online")），请用 ANDROID_SERIAL 指定一台"
}

gate_root() {
  "${ADB[@]}" shell "su -c true" >/dev/null 2>&1 ||
    die "设备未授权 root，无法写入 ${REMOTE_DIR}"
}

gate_module() {
  "${ADB[@]}" shell "su -c 'test -d $REMOTE_DIR'" >/dev/null 2>&1 ||
    die "模块未安装，请先刷入 ZIP（${REMOTE_DIR} 不存在）"
}

gate_rules() {
  local output
  if ! output=$(cd "$ROOT" && python3 tools/check.py ${ZIP_PATH:+--zip "$ZIP_PATH"} 2>&1); then
    printf '%s\n' "$output" >&2
    die "仓库规则校验未通过，已拒绝部署"
  fi
}

collect_remote_hashes() {
  local paths=() entry output
  for entry in "${FILE_TABLE[@]}"; do
    paths+=("${entry% *}")
  done
  REMOTE_HASH=()
  output=$("${ADB[@]}" shell "su -c $(printf '%q' "cd $REMOTE_DIR && md5sum $(printf '%q ' "${paths[@]}")")" 2>/dev/null || true)
  while read -r hash path; do
    if [[ -n "$path" ]]; then
      REMOTE_HASH["$path"]=$hash
    fi
  done <<<"$output"
}

local_hash() {
  local rel=$1
  [[ -f "$LOCAL_DIR/$rel" ]] || die "本地文件缺失：$rel"
  md5sum "$LOCAL_DIR/$rel" | cut -d' ' -f1
}

collect_diff() {
  local entry rel hash
  CHANGED=()
  for entry in "${FILE_TABLE[@]}"; do
    rel=${entry% *}
    hash=$(local_hash "$rel")
    if [[ "${REMOTE_HASH[$rel]:-}" == "$hash" ]]; then
      printf 'SKIP %s\n' "$rel"
    else
      printf 'CHANGED %s\n' "$rel"
      CHANGED+=("$rel")
    fi
  done
  printf '%s changed, %s unchanged\n' "${#CHANGED[@]}" "$((${#FILE_TABLE[@]} - ${#CHANGED[@]}))"
}

mode_of() {
  local entry
  for entry in "${FILE_TABLE[@]}"; do
    if [[ "${entry% *}" == "$1" ]]; then
      printf '%s' "${entry##* }"
      return
    fi
  done
  die "白名单里没有 ${1}"
}

push_file() {
  local rel=$1 stage target inner
  stage="$STAGE_DIR/deploy-${rel##*/}"
  target="$REMOTE_DIR/$rel"
  "${ADB[@]}" push "$LOCAL_DIR/$rel" "$stage" >/dev/null || die "推送失败：$rel"
  inner=$(printf 'cp %q %q && chmod %q %q && chown %q %q && rm -f %q' \
    "$stage" "$target" "$(mode_of "$rel")" "$target" "0:0" "$target" "$stage")
  "${ADB[@]}" shell "su -c $(printf '%q' "$inner")" ||
    die "写入 ${target} 失败（cp/chmod/chown），临时文件留在 ${stage}"
}

sync_changed() {
  local rel
  for rel in "${CHANGED[@]}"; do
    push_file "$rel"
  done
}

verify_all() {
  local entry rel hash bad=0
  collect_remote_hashes
  for entry in "${FILE_TABLE[@]}"; do
    rel=${entry% *}
    hash=$(local_hash "$rel")
    if [[ "${REMOTE_HASH[$rel]:-}" == "$hash" ]]; then
      printf 'OK %s\n' "$rel"
    else
      printf 'MISMATCH %s\n' "$rel"
      bad=1
    fi
  done
  ((bad == 0)) || die "推送后校验失败，设备上的文件与仓库不一致"
}

main() {
  parse_args "$@"
  gate_device
  gate_root
  gate_module
  gate_rules
  collect_remote_hashes
  collect_diff
  if ((DRY_RUN)); then
    printf 'dry-run：以上差异未写入设备\n'
    exit 0
  fi
  sync_changed
  verify_all
}

main "$@"
