#!/usr/bin/env python3
"""每行输出 "<相对路径> <四位八进制mode>"。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

MANIFEST = Path(__file__).resolve().parent / "module-files.json"
RUNTIME = "runtime"
INSTALL_ONLY = "install-only"


def load():
    data = json.loads(MANIFEST.read_text())
    for rel, kind in data["files"].items():
        if kind not in (RUNTIME, INSTALL_ONLY):
            raise ValueError(f"unknown manifest kind for {rel}: {kind}")
    return data


def mode_for(rel, data=None):
    rule = (data if data is not None else load())["mode_rule"]
    mode = (
        rule["executable_mode"]
        if rel.endswith(rule["executable_suffix"])
        else rule["default_mode"]
    )
    return int(mode, 8)


def entries(data=None):
    data = data if data is not None else load()
    return {rel: mode_for(rel, data) for rel in data["files"]}


def runtime_entries(data=None):
    data = data if data is not None else load()
    return {
        rel: mode_for(rel, data)
        for rel, kind in data["files"].items()
        if kind == RUNTIME
    }


def main():
    args = sys.argv[1:]
    if not args or args[0] != "list" or any(a != "--runtime" for a in args[1:]):
        sys.exit("用法: manifest.py list [--runtime]")
    table = runtime_entries() if "--runtime" in args[1:] else entries()
    for rel, mode in table.items():
        print(f"{rel} {mode:04o}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())