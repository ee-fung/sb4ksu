#!/usr/bin/env python3
import os
import re
import sys

CJK = r"\u3000-\u303f\u4e00-\u9fff\uff00-\uffef"
PUNCT_END = "。！？：；"
LIST_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")


def rendered(line: str) -> str:
    line = re.sub(r"!\[[^\]]*\]\([^)]*\)", "◎", line)
    line = re.sub(r"!\[[^\]]*\]\[[^\]]*\]", "◎", line)
    line = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line)
    line = re.sub(r"\[([^\]]*)\]\[[^\]]*\]", r"\1", line)
    line = re.sub(r"`([^`]*)`", r"\1", line)
    line = re.sub(r"<([a-zA-Z][a-zA-Z0-9+.-]*:[^>]*)>", r"\1", line)
    line = re.sub(r"</?[A-Za-z][^>]*>", "◎", line)
    return re.sub(r"[*_~]{1,3}", "", line)


def lint(path: str, readme: bool = True) -> list[str]:
    lines = open(path, encoding="utf-8").read().splitlines()
    problems: list[str] = []
    repo = os.path.dirname(os.path.abspath(path))

    prose: list[tuple[int, str]] = []
    in_fence = False
    for i, line in enumerate(lines, 1):
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            prose.append((i, line))

    h1 = [(i, l) for i, l in prose if l.startswith("# ")]
    if readme:
        if not h1:
            problems.append(f"{path}: 缺少一级标题")
        elif not h1[0][1][2:].strip():
            problems.append(f"{path}:{h1[0][0]}: R1 一级标题为空")

        h2 = [(i, l) for i, l in prose if l.startswith("## ")]
        if not h2 or h2[-1][1].strip() != "## 许可":
            problems.append(f"{path}: 最后一个二级章节应为 `## 许可`")
        if not os.path.exists(os.path.join(repo, "LICENSE")):
            problems.append(f"{path}: LICENSE 文件不存在")

    for i, line in prose:
        stripped = line.strip()
        if not stripped:
            continue
        code = re.sub(r"`[^`]*`", "◎", line)

        for _ in re.finditer(rf"([{CJK}])\s+([A-Za-z0-9])|([A-Za-z0-9])\s+([{CJK}])", rendered(line)):
            problems.append(f"{path}:{i}: R4 中文与英文、数字之间不应有空格：`{stripped[:60]}`")

        if stripped.startswith("#") and stripped[-1] in "。，、；：！？,.;:!?":
            problems.append(f"{path}:{i}: R5 标题不应以标点结尾：`{stripped}`")

        if LIST_RE.match(line) and code.rstrip()[-1] in "。，；：,;:":
            problems.append(f"{path}:{i}: R6 列表项不应以标点结尾：`{stripped[:60]}`")

        if (not stripped.startswith(("#", "-", "*", "+", ">", "|", "!"))
                and not LIST_RE.match(line)
                and len(code.strip()) >= 20
                and code.rstrip()[-1] not in PUNCT_END + ")）」"):
            problems.append(f"{path}:{i}: R7 段落应以标点结尾：`{stripped[:60]}`")

        linked = re.sub(r"\[[^\]]*\]\([^)]*\)", "◎", code)
        for m in re.finditer(r"https?://[^\s)\]<>\u3000-\u303f]+",
                             linked):
            problems.append(
                f"{path}:{i}: R9 网址要包成 [文字]({m.group(0)[:24]}…)：`{stripped[:60]}`")

        if '"' in code or "'" in code:
            problems.append(f"{path}:{i}: R11 引号用中文弯引号，不用英文直引号：`{stripped[:60]}`")

        for m in re.finditer(r"`([^`]*)`", line):
            if re.search(r"[\u4e00-\u9fff]", m.group(1)):
                problems.append(f"{path}:{i}: R10 行内代码里有中文，改用引号：`{m.group(1)[:30]}`")

        for m in re.finditer(r"\[([^\]]*)\]\([^)]*\)", line):
            if "`" in m.group(1):
                problems.append(
                    f"{path}:{i}: R12 链接文字不要用行内代码：[{m.group(1)[:30]}](…)")

        for m in re.finditer(r"\[[^\]]*\]\(([^)\s]+)\)", code):
            target = m.group(1).split("#", 1)[0].split("?", 1)[0]
            if not target or re.match(r"[a-zA-Z][a-zA-Z0-9+.-]*:", target) or target.startswith("/"):
                continue
            if not os.path.exists(os.path.join(repo, target)):
                problems.append(f"{path}:{i}: R13 链接指向不存在的文件：[{target}]({target})")

        if not stripped.startswith(("|", "#")):
            for m in re.finditer(r"`([\w./-]+\.(?:md|sh|py|txt|java|xml))`", code):
                target = m.group(1)
                if not os.path.exists(os.path.join(repo, target)):
                    continue
                if f"[`{target}`]" not in line and f"[{target}]" not in line:
                    problems.append(f"{path}:{i}: R8 仓库内文件应写成链接：[{target}]({target})")

    return problems


def main(argv: list[str]) -> int:
    args = argv[1:]
    readme_only = True
    if args and args[0] == "--all-docs":
        readme_only = False
        args = args[1:]
    paths = args or ["README.md"]
    problems: list[str] = []
    for p in paths:
        if os.path.exists(p):
            problems += lint(p, readme=(readme_only or os.path.basename(p) == "README.md"))
        else:
            problems.append(f"{p}: 文件不存在")
    for p in problems:
        print(p)
    print(f"# summary readme_lint checked={len(paths)} problems={len(problems)}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
