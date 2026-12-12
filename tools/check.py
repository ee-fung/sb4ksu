#!/usr/bin/env python3
"""Repository rules for sing-box."""
from __future__ import annotations

import argparse
import json
import re
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True

import manifest

ROOT = Path(__file__).resolve().parents[1]
ZIP_ENTRIES = manifest.entries()
MODULE_TOOLING = {"build.sh"}
WEBUI = tuple(name for name in ZIP_ENTRIES if name.startswith("webroot/"))
LOGS_VIEW = "webroot/logs.js"
LOG_COLOR = "webroot/logcolor.js"
PUBLIC_COMMANDS = {"status", "start", "stop", "restart", "startup-log"}
UPDATE_COMMANDS = {"version", "state", "check", "apply", "rollback"}
# 入口适配器只转发，业务脚本不碰设备路径与桥。
ENTRY_SCRIPTS = {"module/ctl.sh", "module/update.sh"}
BUSINESS_SCRIPTS = {
    "module/sing-box/service.sh",
    "module/sing-box/update.sh",
    "module/sing-box/update-source.sh",
}
DASHBOARD_URL = "http://127.0.0.1:9090/dashboard/"
BUSINESS_BANNED = ("/data/adb", "ksu", "moduleInfo", "window", "document")
CTL_BANNED = ("iptables", "ip rule", "sleep ", "nohup ", "check -D")
# 特殊内建的重定向一失败就杀掉整个脚本，连一行诊断都留不下来。
SHELL_TRAPS = ((": >", "writes through a special builtin's redirection"),)
LEGACY_LOGS = ("ctl.log", "service.log", "action.log", "sing-box.log")
LOG_TOKENS = ("setInterval", "innerHTML", "ksu.readFile")
USAGE_LINE = "usage: %s {"
FORBIDDEN_TRACKED = (
    r"(^|/)(build|dist|__pycache__|node_modules|test-results|playwright-report|\.cache|\.idea|\.vscode)(/|$)",
    r"\.(log|tmp|pyc|pyo|swp|swo)$",
    r"(^|/)\.(DS_Store|Thumbs\.db)$",
    r"~$",
)
MAX_FUNCTION_LINES = 60
MAX_FUNCTION_BRANCHES = 12
MAX_FILE_LINES = 320
ALLOWED_MD = {"README.md"}


def check_zip_members(members):
    errors = []
    actual = {name: stat.S_IMODE(mode) for name, mode in members}
    for name in sorted(actual.keys() - ZIP_ENTRIES.keys()):
        errors.append(f"zip has forbidden entry: {name}")
    for name in sorted(ZIP_ENTRIES.keys() - actual.keys()):
        errors.append(f"zip is missing entry: {name}")
    for name, mode in ZIP_ENTRIES.items():
        if name in actual and actual[name] != mode:
            errors.append(f"zip entry has wrong mode {actual[name]:03o}: {name}")
    return errors


def check_zip(path):
    try:
        with zipfile.ZipFile(path) as archive:
            if archive.testzip() is not None:
                return [f"zip is corrupt: {path}"]
            members = [
                (item.filename, item.external_attr >> 16) for item in archive.infolist()
            ]
    except (OSError, zipfile.BadZipFile) as error:
        return [f"zip is unreadable: {path} ({error})"]
    return check_zip_members(members)


def check_tracked(paths):
    errors = []
    for path in paths:
        for pattern in FORBIDDEN_TRACKED:
            if re.search(pattern, path):
                errors.append(f"forbidden tracked path: {path}")
        if path.endswith(".md") and path not in ALLOWED_MD:
            errors.append(
                f"forbidden new Markdown file: {path}; allowed: "
                f"{', '.join(sorted(ALLOWED_MD))}"
            )
    return errors


def check_manifest_tree(paths, entries):
    errors = []
    prefix = "module/"
    actual = {p[len(prefix):] for p in paths if p.startswith(prefix)}
    expected = set(entries) | MODULE_TOOLING
    for name in sorted(actual - expected):
        errors.append(f"module file not in manifest: {name}")
    for name in sorted(expected - actual):
        errors.append(f"manifest file missing from tree: {name}")
    return errors


def check_manifest_files(entries, root=None):
    module = ROOT / "module" if root is None else root
    return [
        f"manifest file missing from tree: {name}"
        for name in sorted(set(entries) | MODULE_TOOLING)
        if not (module / name).is_file()
    ]


def check_installer_modes(text, entries):
    match = re.search(r"^for f in (.+); do$", text, re.MULTILINE)
    if not match:
        return ["installer has no chmod loop to compare with the manifest"]
    listed = set(match.group(1).split())
    expected = {rel for rel, mode in entries.items() if mode == 0o755} - {"customize.sh"}
    errors = []
    for name in sorted(listed - expected):
        errors.append(f"installer chmods a file outside the manifest executable set: {name}")
    for name in sorted(expected - listed):
        errors.append(f"installer misses a manifest executable: {name}")
    return errors


def tracked_files():
    output = subprocess.run(
        ["git", "ls-files"],
        cwd=ROOT,
        check=True,
        text=True,
        capture_output=True,
    ).stdout
    return output.splitlines()


def branch_points(text, tokens, words):
    count = 0
    for token in tokens:
        count += text.count(token)
    for word in words:
        count += len(re.findall(rf"(?<![\w$.-]){word}(?![\w$])", text))
    return count


def shell_functions(text):
    functions = []
    start = None
    for number, line in enumerate(text.splitlines(), 1):
        if start is None and re.match(r"^[A-Za-z_][A-Za-z0-9_]*\(\)\s*\{", line):
            start = number
        elif start is not None and line.strip() == "}":
            functions.append((start, number))
            start = None
    return functions


def shell_limits(text):
    errors = []
    for start, end in shell_functions(text):
        body = "\n".join(text.splitlines()[start - 1:end])
        lines = end - start + 1
        branches = branch_points(
            body,
            ("&&", "||"),
            ("if", "elif", "while", "until", "for", "case"),
        )
        if lines > MAX_FUNCTION_LINES:
            errors.append(f"shell function at line {start} has {lines} lines")
        if branches > MAX_FUNCTION_BRANCHES:
            errors.append(f"shell function at line {start} has {branches} branch points")
    return errors


def javascript_functions(text):
    depth = 0
    opens = []
    functions = []
    for number, line in enumerate(text.splitlines(), 1):
        before = depth
        if re.search(r"\bfunction\b|\b=>\s*\{", line):
            opens.append((number, before))
        depth += line.count("{") - line.count("}")
        while opens and depth <= opens[-1][1]:
            functions.append((opens.pop()[0], number))
    return functions


def javascript_limits(text):
    errors = []
    for start, end in javascript_functions(text):
        body = "\n".join(text.splitlines()[start - 1:end])
        lines = end - start + 1
        branches = branch_points(body, ("&&", "||", "?"), ("if", "for", "while", "case"))
        if lines > MAX_FUNCTION_LINES:
            errors.append(f"JavaScript function at line {start} has {lines} lines")
        if branches > MAX_FUNCTION_BRANCHES:
            errors.append(f"JavaScript function at line {start} has {branches} branch points")
    return errors


def check_entry_text(path, verb, text):
    expected = [
        "#!/system/bin/sh",
        "",
        "MODDIR=${0%/*}",
        f'exec "$MODDIR/ctl.sh" {verb}',
    ]
    if text.splitlines() != expected:
        return [f"entry script is not only a ctl.sh adapter: {path}"]
    return []


def check_entry(path, verb):
    return check_entry_text(path, verb, path.read_text())


def check_business(text):
    errors = []
    for token in BUSINESS_BANNED:
        if token in text:
            errors.append(f"business package uses adapter token {token}")
    return errors


def check_ctl(text):
    errors = []
    for token in CTL_BANNED:
        if token in text:
            errors.append(f"entry script has business or wait logic: {token}")
    if text.count(USAGE_LINE) != 1:
        errors.append("entry script must print its usage line from a single definition")
    return errors


def check_shell_traps(text):
    return [
        f"shell writes through a trap: {token} {hint}" for token, hint in SHELL_TRAPS
        if token in text
    ]


def check_exec_channel(text):
    if "ksu.exec(" in text:
        return ["WebUI bypasses the bridge with a direct ksu.exec call"]
    return []


def check_webui(text):
    errors = []
    calls = re.findall(r'CTL\s*\+\s*"([^"]*)"', text)
    dynamic = bool(re.search(r'CTL\s*\+\s*"\s*"\s*\+\s*verb', text))
    if not calls and not dynamic:
        errors.append("WebUI has no ctl.sh command call")
    for call in calls:
        verb = call.strip()
        if verb and verb not in PUBLIC_COMMANDS:
            errors.append(f"WebUI uses non-public command: {call}")
    for call in re.findall(r'UPDATE\s*\+\s*"([^"]*)"', text):
        verb = call.strip()
        if verb and verb not in UPDATE_COMMANDS:
            errors.append(f"WebUI uses non-public update command: {call}")
    for verb in re.findall(r'\bact\("([^"]+)"\)', text):
        if verb not in PUBLIC_COMMANDS:
            errors.append(f"WebUI uses non-public command: {verb}")
    for token in ("iptables", "ip rule", "/data/adb", "XMLHttpRequest"):
        if token in text:
            errors.append(f"WebUI bypasses ctl.sh: {token}")
    allowed = len(re.findall(
        rf'\bfetch\(\s*(?:"{re.escape(DASHBOARD_URL)}"|'
        rf"'{re.escape(DASHBOARD_URL)}'|DASHBOARD_URL)\s*[,)]",
        text,
    ))
    if text.count("fetch(") != allowed:
        errors.append("WebUI reads a URL outside the dashboard")
    return errors


def check_logs_page(text):
    errors = [
        f"log page must stay a manual read-only view: {token}"
        for token in LOG_TOKENS
        if token in text
    ]
    if 'CTL + " startup-log"' not in text:
        errors.append("log page has no startup-log call")
    return errors


def check_log_color(text):
    return [
        f"log colorizer must stay a manual read-only view: {token}"
        for token in LOG_TOKENS
        if token in text
    ]


def check_source(path, text):
    errors = []
    for name in LEGACY_LOGS:
        if name in text:
            errors.append(f"production source writes {name}: {path}")
    if re.search(r"\bCORE\b", text):
        errors.append(f"production source has CORE support: {path}")
    if "data/bin" in text:
        errors.append(f"production source deploys a bundled core: {path}")
    if "android-preview" in text:
        errors.append(f"production source references android-preview: {path}")
    return errors


def check_package(data):
    if "dependencies" in data:
        return ["package.json declares production dependencies"]
    return []


def self_test():
    checks = 0
    with tempfile.TemporaryDirectory(prefix="sing-box-zip-test-") as temp:
        bad = Path(temp) / "bad.zip"
        bad.write_text("not a zip")
        errors = check_zip(bad)
        assert errors and "zip is unreadable" in errors[0], errors
        errors = check_zip(Path(temp) / "missing.zip")
        assert errors and "zip is unreadable" in errors[0], errors
        checks += 1

    def assert_error(errors, text):
        nonlocal checks
        checks += 1
        assert errors and text in " ".join(errors), (text, errors)

    good = [
        entry
        for entry in ZIP_ENTRIES.items()
        if entry[0] in {"module.prop", "ctl.sh", "sing-box/service.sh"}
        or entry[0].startswith("webroot/")
    ]
    missing = [(name, mode) for name, mode in ZIP_ENTRIES.items() if name != "ctl.sh"]
    assert check_zip_members(list(ZIP_ENTRIES.items())) == []
    # 期望值从 good 的保留规则推导，新增模块文件不必再手抄一遍清单。
    absent = sorted(name for name, _ in missing if name not in dict(good))
    assert check_zip_members(good) == [
        f"zip is missing entry: {name}" for name in absent
    ]
    checks += 1
    assert ZIP_ENTRIES[LOGS_VIEW] == 0o644
    assert ZIP_ENTRIES["webroot/theme.js"] == 0o644
    assert_error(
        check_zip_members(
            [(n, m) for n, m in ZIP_ENTRIES.items() if n != "webroot/theme.css"]
        ),
        "zip is missing entry: webroot/theme.css",
    )
    assert_error(
        check_zip_members(
            [(n, 0o755 if n == "webroot/settings.js" else m) for n, m in ZIP_ENTRIES.items()]
        ),
        "zip entry has wrong mode 755: webroot/settings.js",
    )
    assert_error(
        check_zip_members(
            [(n, m) for n, m in ZIP_ENTRIES.items() if n != LOGS_VIEW]
        ),
        f"zip is missing entry: {LOGS_VIEW}",
    )
    assert_error(
        check_zip_members(
            [(n, 0o755 if n == LOGS_VIEW else m) for n, m in ZIP_ENTRIES.items()]
        ),
        f"zip entry has wrong mode 755: {LOGS_VIEW}",
    )
    assert_error(check_zip_members(good + [("data/bin/sing-box", 0o755)]), "forbidden entry")
    assert_error(check_zip_members(missing), "missing entry")
    wrong = [(name, 0o644 if mode != 0o644 else 0o755) for name, mode in ZIP_ENTRIES.items()]
    assert_error(check_zip_members(wrong), "wrong mode")
    checks += 1
    assert check_tracked(["README.md", "tools/check.py"]) == []

    assert_error(check_tracked(["build/core"]), "forbidden tracked path")
    assert_error(check_tracked(["notes.md"]), "forbidden new Markdown file")
    assert_error(check_tracked(["run/tmp.log"]), "forbidden tracked path")
    assert_error(check_tracked([".vscode/settings.json"]), "forbidden tracked path")
    assert_error(check_tracked(["test-results/host-running.png"]), "forbidden tracked path")
    assert_error(check_tracked(["playwright-report/index.html"]), "forbidden tracked path")
    checks += 1
    assert_error(check_tracked(["docs/notes.md"]), "forbidden new Markdown file")

    tree_paths = ["module/" + name for name in ZIP_ENTRIES] + [
        "module/" + name for name in MODULE_TOOLING
    ]
    checks += 1
    assert check_manifest_tree(tree_paths, ZIP_ENTRIES) == []
    assert_error(
        check_manifest_tree(tree_paths + ["module/webroot/new.js"], ZIP_ENTRIES),
        "module file not in manifest: webroot/new.js",
    )
    assert_error(
        check_manifest_tree(
            [p for p in tree_paths if p != "module/webroot/theme.js"], ZIP_ENTRIES
        ),
        "manifest file missing from tree: webroot/theme.js",
    )
    with tempfile.TemporaryDirectory(prefix="sing-box-tree-test-") as temp:
        tree = Path(temp)
        for name in set(ZIP_ENTRIES) | MODULE_TOOLING:
            target = tree / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("")
        assert check_manifest_files(ZIP_ENTRIES, tree) == []
        (tree / "webroot/theme.js").unlink()
        assert_error(
            check_manifest_files(ZIP_ENTRIES, tree),
            "manifest file missing from tree: webroot/theme.js",
        )
    checks += 1

    executables = sorted(
        n for n, m in ZIP_ENTRIES.items() if m == 0o755 and n != "customize.sh"
    )
    installer = "for f in " + " ".join(executables) + "; do\n"
    checks += 1
    assert check_installer_modes(installer, ZIP_ENTRIES) == []
    assert_error(
        check_installer_modes(installer.replace("ctl.sh ", ""), ZIP_ENTRIES),
        "installer misses a manifest executable: ctl.sh",
    )
    assert_error(
        check_installer_modes(installer.replace("for f in ", "for f in extra.sh "), ZIP_ENTRIES),
        "outside the manifest executable set: extra.sh",
    )
    assert_error(check_installer_modes("echo hi\n", ZIP_ENTRIES), "no chmod loop")

    checks += 1
    assert "customize.sh" not in manifest.runtime_entries()
    assert set(manifest.runtime_entries()) | {"customize.sh"} == set(ZIP_ENTRIES)
    assert manifest.mode_for("webroot/app.js") == 0o644
    assert manifest.mode_for("ctl.sh") == 0o755

    service = "\n".join(["#!/system/bin/sh", "", "MODDIR=${0%/*}", 'exec "$MODDIR/ctl.sh" restart'])
    assert_error(check_entry_text(Path("service.sh"), "stop", service), "ctl.sh adapter")
    checks += 1
    assert check_entry_text(Path("service.sh"), "restart", service) == []

    business = "DATA=$SING_BOX_DATA\n"
    assert_error(check_business(business + "/data/adb"), "/data/adb")
    assert_error(check_business(business + "ksu.exec"), "ksu")
    checks += 1
    assert check_business(business) == []

    clean_ctl = (
        "SING_BOX_DATA=${SING_BOX_DATA:-/data/adb/sb4ksu}\n"
        "printf 'usage: %s {start|stop}\\n' \"$0\" >&2\n"
    )
    assert_error(check_ctl(clean_ctl + "sleep 1"), "wait logic")
    assert_error(check_ctl(clean_ctl + "iptables -t nat -D"), "wait logic")
    assert_error(check_ctl(clean_ctl * 2), "single definition")
    checks += 1
    assert check_ctl(clean_ctl) == []

    assert_error(check_shell_traps(": > \"$LOG\" || return 1"), "special builtin")
    checks += 1
    assert check_shell_traps("printf '' > \"$LOG\" || return 1") == []

    assert_error(check_exec_channel("ksu.exec(cmd)"), "direct ksu.exec")
    checks += 1
    assert check_exec_channel("run(CTL + \" status\")") == []

    webui = 'run(CTL + " status")\nact("start")\n'
    assert_error(check_webui(webui + 'runSync(CTL + " debug")'), "non-public command")
    assert_error(check_webui(webui + 'run(UPDATE + " job")'), "non-public update command")
    checks += 1
    assert check_webui(webui + 'run(UPDATE + " state")\nrun(UPDATE + " " + kind)\n') == []
    assert check_webui(webui + f'fetch("{DASHBOARD_URL}")') == []
    assert check_webui(webui + "fetch(DASHBOARD_URL, options)") == []
    assert_error(
        check_webui(webui + 'fetch("http://127.0.0.1:9090/configs")'),
        "outside the dashboard",
    )
    assert_error(check_webui(webui + "new XMLHttpRequest()"), "XMLHttpRequest")
    assert_error(
        check_webui(webui + 'fetch(DASHBOARD_URL + "/configs")'),
        "outside the dashboard",
    )
    checks += 1
    assert check_webui(webui) == []

    logs = 'await run(CTL + " startup-log")\nel.body.textContent = body;\n'
    assert_error(check_logs_page(logs + "setInterval(poll, 5000)"), "setInterval")
    assert_error(check_logs_page(logs + "el.body.innerHTML = body"), "innerHTML")
    assert_error(check_logs_page(logs + "ksu.readFile(LOG)"), "ksu.readFile")
    assert_error(check_logs_page('el.body.textContent = body;\n'), "no startup-log call")
    checks += 1
    assert check_logs_page(logs) == []

    color = 'container.replaceChildren(...nodes);\n'
    assert_error(check_log_color(color + "setInterval(poll, 5000)"), "setInterval")
    assert_error(check_log_color(color + "node.innerHTML = line"), "innerHTML")
    assert_error(check_log_color(color + "ksu.readFile(LOG)"), "ksu.readFile")
    checks += 1
    assert check_log_color(color) == []

    source = 'LOG=$SING_BOX_STARTUP_LOG\n'
    assert_error(check_source(Path("x.sh"), source + "tail ctl.log"), "ctl.log")
    assert_error(check_source(Path("x.sh"), source + "CORE=x"), "CORE support")
    assert_error(check_source(Path("x.sh"), source + "android-preview/x"), "android-preview")
    checks += 1
    assert check_source(Path("x.sh"), source) == []

    assert_error(check_package({"dependencies": {"x": "1"}}), "production dependencies")
    checks += 1
    assert check_package({}) == []

    simple_shell = "run() {\n  printf state=stopped\n}\n"
    checks += 1
    assert shell_limits(simple_shell) == []
    long_shell = "run() {\n" + "\n".join(["  printf x"] * 61) + "\n}\n"
    assert_error(shell_limits(long_shell), "63 lines")
    branchy_shell = "run() {\n" + " && ".join(["true"] * 14) + "\n}\n"
    assert_error(shell_limits(branchy_shell), "13 branch points")

    simple_js = "function run() {\n  return 1;\n}\n"
    checks += 1
    assert javascript_limits(simple_js) == []
    long_js = "function run() {\n" + "\n".join(["  return 1;"] * 61) + "\n}\n"
    assert_error(javascript_limits(long_js), "63 lines")
    branchy_js = "function run() {\n  return " + " && ".join(["1"] * 14) + ";\n}\n"
    assert_error(javascript_limits(branchy_js), "13 branch points")

    print(f"self-test passed: {checks} rule checks")
    return []


def check_tree(zip_path=None):
    errors = []
    try:
        paths = tracked_files()
    except (OSError, subprocess.CalledProcessError) as error:
        detail = (getattr(error, "stderr", "") or str(error)).strip()
        return [f"repository tree is unavailable: {detail}"]
    errors += check_tracked(paths)
    manifest_errors = check_manifest_tree(paths, ZIP_ENTRIES)
    file_errors = check_manifest_files(ZIP_ENTRIES)
    errors += manifest_errors + file_errors
    if manifest_errors or file_errors:
        return errors
    errors += check_installer_modes(
        (ROOT / "module/customize.sh").read_text(), ZIP_ENTRIES
    )
    for path, verb in (
        ("module/service.sh", "restart"),
        ("module/action.sh", "restart"),
        ("module/uninstall.sh", "stop"),
    ):
        errors += check_entry(ROOT / path, verb)

    for path in (
        "module/ctl.sh",
        "module/update.sh",
        "module/sing-box/service.sh",
        "module/sing-box/update.sh",
        "module/sing-box/update-source.sh",
        "module/sing-box/watchdog.sh",
        "module/build.sh",
        "module/customize.sh",
    ):
        text = (ROOT / path).read_text()
        if len(text.splitlines()) > MAX_FILE_LINES:
            errors.append(f"production file exceeds {MAX_FILE_LINES} lines: {path}")
        errors += check_source(Path(path), text)
        errors += check_shell_traps(text)
        if path in ENTRY_SCRIPTS:
            errors += check_ctl(text)
        elif path in BUSINESS_SCRIPTS:
            errors += check_business(text)
            errors += shell_limits(text)
        elif path.endswith(".sh"):
            errors += shell_limits(text)

    webui = {name: (ROOT / "module" / name).read_text() for name in WEBUI}
    errors += check_webui("\n".join(webui.values()))
    errors += check_logs_page(webui[LOGS_VIEW])
    errors += check_log_color(webui[LOG_COLOR])
    for name, text in webui.items():
        path = ROOT / "module" / name
        if len(text.splitlines()) > MAX_FILE_LINES:
            errors.append(f"production file exceeds {MAX_FILE_LINES} lines: {path}")
        errors += check_source(path, text)
        if name.endswith((".html", ".js")):
            errors += javascript_limits(text)
        if name != "webroot/bridge.js":
            errors += check_exec_channel(text)

    if (ROOT / "package.json").exists():
        errors += check_package(json.loads((ROOT / "package.json").read_text()))
    if zip_path:
        errors += check_zip(zip_path)
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", type=Path, help="module ZIP to inspect")
    parser.add_argument("--self-test", action="store_true", help="run rule tests only")
    args = parser.parse_args()
    errors = self_test() if args.self_test else check_tree(args.zip)
    for error in errors:
        print(error)
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
