const LEVEL_CLASS = {
  TRACE: "log-debug",
  DEBUG: "log-debug",
  INFO: "log-info",
  WARN: "log-warn",
  ERROR: "log-error",
  FATAL: "log-error",
  PANIC: "log-error",
};

// 等级只认行首，前缀覆盖 sing-box writePrefix 的两种时间格式。
const PREFIX =
  /^(?:[+-]\d{4} )?(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})? )?(TRACE|DEBUG|INFO|WARN|ERROR|FATAL|PANIC)(?=\[|\s|$)/;

function textNode(value) {
  return document.createTextNode(value);
}

function span(className, value) {
  const node = document.createElement("span");
  node.className = className;
  node.textContent = value;
  return node;
}

function lineNodes(line) {
  if (line.startsWith("error=")) return [span("log-error", line)];
  if (line.startsWith("warn=")) return [span("log-warn", line)];
  const match = PREFIX.exec(line);
  if (!match) return [textNode(line)];
  const labelAt = match[0].length - match[1].length;
  return [
    textNode(line.slice(0, labelAt)),
    span(LEVEL_CLASS[match[1]], match[1]),
    textNode(line.slice(match[0].length)),
  ];
}

export function renderLog(container, value) {
  const nodes = [];
  value.split("\n").forEach((line, index) => {
    if (index > 0) nodes.push(textNode("\n"));
    nodes.push(...lineNodes(line));
  });
  container.replaceChildren(...nodes);
}
