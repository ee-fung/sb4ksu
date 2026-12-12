#!/usr/bin/env python3
"""模块 zip 的权限位必须显式写入：安装器按 zip 里的 mode 还原可执行位。"""
import os
import stat
import sys
import zipfile

sys.dont_write_bytecode = True

import manifest


def add_tree(zf, root, prefix=""):
    for entry in sorted(os.listdir(root)):
        full = os.path.join(root, entry)
        rel = os.path.join(prefix, entry) if prefix else entry
        if os.path.isdir(full):
            add_tree(zf, full, rel)
            continue
        info = zipfile.ZipInfo(rel)
        info.external_attr = (stat.S_IFREG | manifest.mode_for(rel)) << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        with open(full, "rb") as f:
            zf.writestr(info, f.read())


def main():
    if len(sys.argv) != 3:
        sys.exit("用法: pack.py <构建目录> <输出zip>")
    build, out = sys.argv[1], sys.argv[2]
    if os.path.exists(out):
        os.remove(out)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        add_tree(zf, build)
    print(out)


if __name__ == "__main__":
    main()
