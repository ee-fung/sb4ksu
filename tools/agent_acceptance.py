#!/usr/bin/env python3
"""Collect one fresh-agent acceptance report from Pi and an isolated worktree.

Only successful Pi read tool calls count as repository file reads. Git diff
against the supplied base determines modified files. Bash file access is not
attributed and is reported as unsupported evidence.
"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path, PurePosixPath
import subprocess
import tempfile

PRODUCTION_PACKAGES = (
    "module/sing-box/",
    "module/webroot/",
    "module/",
)


def text_content(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            item.get("text", "")
            for item in content
            if isinstance(item, dict) and item.get("type") == "text"
        )
    return ""


def tool_calls(event):
    message = event.get("message", {})
    if event.get("type") != "message" or message.get("role") != "assistant":
        return []
    content = message.get("content", [])
    if not isinstance(content, list):
        return []
    return [item for item in content if item.get("type") == "toolCall"]


def repository_path(raw_path, cwd, worktree):
    path = Path(raw_path)
    if not path.is_absolute():
        path = cwd / path
    try:
        return path.resolve().relative_to(worktree).as_posix()
    except ValueError:
        return None


def read_session(session_path, worktree):
    worktree = worktree.resolve()
    task = None
    model = None
    start = None
    end = None
    cwd = worktree
    calls = {}
    results = {}
    bash_calls = 0

    with session_path.open(encoding="utf-8") as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"{session_path}:{number}: invalid JSON: {error.msg}") from error
            timestamp = event.get("timestamp")
            if timestamp:
                end = timestamp
            if event.get("type") == "session" and event.get("cwd"):
                cwd = Path(event["cwd"])
            if event.get("type") == "model_change" and model is None:
                model = event.get("modelId")
            message = event.get("message", {})
            if event.get("type") == "message" and message.get("role") == "user" and task is None:
                task = text_content(message.get("content"))
                start = timestamp
            if event.get("type") == "message" and message.get("role") == "toolResult":
                results[message.get("toolCallId")] = not message.get("isError", False)
            for call in tool_calls(event):
                name = call.get("name")
                if name == "bash":
                    bash_calls += 1
                if name != "read":
                    continue
                arguments = call.get("arguments", {})
                if isinstance(arguments, str):
                    arguments = json.loads(arguments)
                calls[call.get("id")] = {
                    "path": arguments.get("path"),
                    "timestamp": timestamp,
                }

    reads = {}
    missing_results = 0
    failed_results = 0
    for call_id, call in calls.items():
        if call_id not in results:
            missing_results += 1
            continue
        if not results[call_id]:
            failed_results += 1
            continue
        if not call["path"]:
            continue
        path = repository_path(call["path"], cwd, worktree)
        if path and path not in reads:
            reads[path] = call["timestamp"]

    unsupported = []
    if bash_calls:
        unsupported.append(
            "Bash tool calls are not inspected for file reads; any such reads are missing from repositoryFilesRead."
        )
    if missing_results:
        unsupported.append(f"{missing_results} read tool calls lack results and are excluded.")
    if failed_results:
        unsupported.append(f"{failed_results} failed read tool calls are excluded.")
    return {
        "task": task,
        "model": model,
        "startTimestamp": start,
        "endTimestamp": end,
        "reads": reads,
        "unsupportedEvidence": unsupported,
    }


def production_package(path):
    if path == PRODUCTION_PACKAGES[0].rstrip("/") or path.startswith(PRODUCTION_PACKAGES[0]):
        return PRODUCTION_PACKAGES[0]
    if path == PRODUCTION_PACKAGES[1].rstrip("/") or path.startswith(PRODUCTION_PACKAGES[1]):
        return PRODUCTION_PACKAGES[1]
    if path == PRODUCTION_PACKAGES[2].rstrip("/"):
        return PRODUCTION_PACKAGES[2]
    parts = PurePosixPath(path).parts
    if len(parts) == 2 and parts[0] == "module":
        return PRODUCTION_PACKAGES[2]
    return None


def normalize_owner(owner):
    path = PurePosixPath(owner)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError("owner must be a repository-relative path without '..'")
    normalized = str(path).rstrip("/")
    if not production_package(normalized):
        raise ValueError("owner must name a production file or package")
    return normalized


def modified_files(worktree, base):
    command = ["git", "diff", "--name-only", "--relative", "-z", base, "--"]
    result = subprocess.run(
        command,
        cwd=worktree,
        check=True,
        text=True,
        capture_output=True,
    )
    return sorted(path for path in result.stdout.split("\0") if path)


def seconds_between(start, end):
    if not start or not end:
        return None
    parse = lambda value: datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (parse(end) - parse(start)).total_seconds()


def collect(session_path, worktree, base, owner):
    owner = normalize_owner(owner)
    session = read_session(session_path, worktree)
    reads = session.pop("reads")
    owner_prefix = owner + "/"
    owner_reads = [
        timestamp
        for path, timestamp in reads.items()
        if path == owner or path.startswith(owner_prefix)
    ]
    first_owner_read = min(owner_reads) if owner_reads else None
    modified = modified_files(worktree, base)
    declared_package = production_package(owner)
    cross_package = [
        {"path": path, "package": production_package(path)}
        for path in modified
        if production_package(path) and not path.startswith(declared_package)
    ]
    return {
        **session,
        "owner": owner,
        "firstOwnerFileReadTimestamp": first_owner_read,
        "localizationSeconds": seconds_between(session["startTimestamp"], first_owner_read),
        "repositoryFilesRead": sorted(reads),
        "readFileCount": len(reads),
        "modifiedFiles": modified,
        "modifiedFileCount": len(modified),
        "crossPackageEdits": cross_package,
        "crossPackageEditCount": len(cross_package),
        "runCount": 1,
        "timingDispersion": "not applicable to one run",
        "base": base,
        "worktree": str(worktree.resolve()),
    }


def self_test():
    checks = 0
    with tempfile.TemporaryDirectory(prefix="agent-acceptance-test-") as temp:
        root = Path(temp)
        worktree = root / "worktree"
        worktree.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=worktree, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=worktree, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=worktree, check=True)
        for name in (
            "module/webroot/index.html",
            "module/sing-box/service.sh",
            "tests/lifecycle_test.py",
        ):
            path = worktree / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("base\n")
        subprocess.run(["git", "add", "."], cwd=worktree, check=True)
        subprocess.run(["git", "commit", "-qm", "base"], cwd=worktree, check=True)
        base = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=worktree, check=True, text=True, capture_output=True
        ).stdout.strip()

        events = [
            {"type": "session", "timestamp": "2026-01-01T00:00:00Z", "cwd": str(worktree)},
            {"type": "model_change", "timestamp": "2026-01-01T00:00:01Z", "modelId": "test-model"},
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:02Z",
                "message": {"role": "user", "content": "Fix the manual failure dialog."},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:03Z",
                "message": {"role": "assistant", "content": [
                    {"type": "toolCall", "id": "r1", "name": "read", "arguments": {"path": "PLAN.md"}},
                    {"type": "toolCall", "id": "r2", "name": "read", "arguments": {"path": "module/webroot/index.html"}},
                    {"type": "toolCall", "id": "b1", "name": "bash", "arguments": {"command": "cat tests/lifecycle_test.py"}},
                ]},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:04Z",
                "message": {"role": "toolResult", "toolCallId": "r1", "isError": False},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:05Z",
                "message": {"role": "toolResult", "toolCallId": "r2", "isError": False},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:06Z",
                "message": {"role": "assistant", "content": [
                    {"type": "toolCall", "id": "r3", "name": "read", "arguments": {"path": "module/webroot/index.html"}},
                    {"type": "toolCall", "id": "r4", "name": "read", "arguments": {"path": "/outside/private.txt"}},
                    {"type": "toolCall", "id": "r5", "name": "read", "arguments": {"path": "missing.txt"}},
                ]},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:07Z",
                "message": {"role": "toolResult", "toolCallId": "r3", "isError": False},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:08Z",
                "message": {"role": "toolResult", "toolCallId": "r4", "isError": False},
            },
            {
                "type": "message",
                "timestamp": "2026-01-01T00:00:09Z",
                "message": {"role": "toolResult", "toolCallId": "r5", "isError": True},
            },
        ]
        session = root / "session.jsonl"
        session.write_text("".join(json.dumps(event) + "\n" for event in events))
        (worktree / "module/webroot/index.html").write_text("fixed\n")
        (worktree / "module/sing-box/service.sh").write_text("out of scope\n")
        (worktree / "tests/lifecycle_test.py").write_text("test\n")
        report = collect(session, worktree, base, "module/webroot/index.html")
        assert report["task"] == "Fix the manual failure dialog."
        assert report["model"] == "test-model"
        assert report["startTimestamp"] == "2026-01-01T00:00:02Z"
        assert report["endTimestamp"] == "2026-01-01T00:00:09Z"
        assert report["firstOwnerFileReadTimestamp"] == "2026-01-01T00:00:03Z"
        assert report["localizationSeconds"] == 1
        assert report["repositoryFilesRead"] == ["PLAN.md", "module/webroot/index.html"]
        checks += 1
        assert report["modifiedFiles"] == [
            "module/sing-box/service.sh",
            "module/webroot/index.html",
            "tests/lifecycle_test.py",
        ]
        assert report["crossPackageEdits"] == [
            {"path": "module/sing-box/service.sh", "package": "module/sing-box/"}
        ]
        checks += 1
        root_report = collect(session, worktree, base, "module/")
        assert root_report["crossPackageEdits"] == []
        file_report = collect(session, worktree, base, "module/ctl.sh")
        assert file_report["crossPackageEdits"] == []
        checks += 1
        assert len(report["unsupportedEvidence"]) == 2
        assert "Bash" in report["unsupportedEvidence"][0]
        assert "missing.txt" not in report["repositoryFilesRead"]
        checks += 1

        shell_only = root / "shell-only.jsonl"
        shell_events = [event for event in events if event.get("type") != "message" or event.get("message", {}).get("role") != "assistant"]
        shell_only.write_text("".join(json.dumps(event) + "\n" for event in shell_events))
        shell_report = collect(shell_only, worktree, base, "module/webroot/")
        assert shell_report["repositoryFilesRead"] == []
        assert shell_report["firstOwnerFileReadTimestamp"] is None
        assert shell_report["localizationSeconds"] is None
        checks += 1

    help_text = build_parser().format_help()
    for option in ("--session", "--worktree", "--base", "--owner", "--self-test"):
        assert option in help_text
    checks += 1
    print(f"self-test passed: {checks} acceptance checks")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Example:\n"
            "  python3 tools/agent_acceptance.py --session /path/session.jsonl "
            "--worktree /path/worktree --base CANDIDATE_SHA "
            "--owner module/webroot/index.html\n\n"
            "The base must be the candidate commit used to create the isolated worktree. "
            "Git diff includes committed, staged, and unstaged tracked changes. "
            "Untracked files and shell-based file reads are not inferred."
        ),
    )
    parser.add_argument("--session", type=Path, help="Pi session JSONL for one fresh agent")
    parser.add_argument("--worktree", type=Path, help="isolated worktree used by that agent")
    parser.add_argument("--base", help="candidate Git commit that precedes the agent's changes")
    parser.add_argument("--owner", help="declared defect owner file or production package")
    parser.add_argument("--output", type=Path, help="write the JSON report here instead of stdout")
    parser.add_argument("--self-test", action="store_true", help="run focused tool tests and exit")
    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    missing = [name for name in ("session", "worktree", "base", "owner") if not getattr(args, name)]
    if missing:
        parser.error("required unless --self-test: " + ", ".join("--" + name for name in missing))
    try:
        report = collect(args.session, args.worktree, args.base, args.owner)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"agent acceptance failed: {error}\n")
    output = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    if args.output:
        args.output.write_text(output, encoding="utf-8")
    else:
        print(output, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
