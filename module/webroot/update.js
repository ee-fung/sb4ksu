import { UPDATE, hasKsu, run } from "./bridge.js";

const el = {
  row: document.getElementById("rowUpdate"),
  value: document.getElementById("updateValue"),
  dialog: document.getElementById("updateDialog"),
  versions: document.getElementById("updateVersions"),
  from: document.getElementById("updateFrom"),
  arrow: document.getElementById("updateArrow"),
  to: document.getElementById("updateTo"),
  status: document.getElementById("updateStatus"),
  progress: document.getElementById("updateProgress"),
  banner: document.getElementById("updateBanner"),
  toggle: document.getElementById("updateBannerToggle"),
  bannerText: document.getElementById("updateBannerText"),
  error: document.getElementById("updateError"),
  actions: document.getElementById("updateActions"),
  action: document.getElementById("updateAction"),
  dismiss: document.getElementById("updateDismiss"),
};

// 后台 worker 的状态到界面的唯一映射。表里没有的状态不开弹框，只改行态与 toast。
const PHASE = {
  "update-available": {
    kind: "confirm",
    versions: "both",
    action: "升级",
    tone: "primary",
    dismiss: "取消",
  },
  downloading: { kind: "progress", text: "下载中", versions: "both" },
  installing: { kind: "progress", text: "更新中", versions: "both" },
  updated: { kind: "done", text: "更新成功", versions: "target", action: "完成", tone: "primary" },
  "download-failed": { kind: "failed", banner: "下载失败", versions: "both", dismiss: "关闭" },
  "update-failed": {
    kind: "failed",
    banner: "更新失败",
    versions: "both",
    action: "回滚旧核心",
    dismiss: "关闭",
  },
  "rolling-back": { kind: "progress", text: "回滚中", versions: "none" },
  "rolled-back": {
    kind: "done",
    text: "已回滚到",
    inline: "version",
    versions: "none",
    action: "完成",
    tone: "primary",
  },
  "rollback-failed": {
    kind: "failed",
    text: "回滚失败",
    banner: "回滚失败",
    versions: "none",
    dismiss: "关闭",
  },
};
const KNOWN = new Set(["idle", "checking", "up-to-date", "check-failed", ...Object.keys(PHASE)]);
const RUNNING = new Set(["checking", "downloading", "installing", "rolling-back"]);
// 可能改过磁盘核心的终态：当前版本一律重读，回滚失败也可能已经写回了旧核心。
const RELOAD = new Set(["updated", "update-failed", "rolled-back", "rollback-failed"]);
const TOAST = {
  "update-available": "有新版本可用",
  "up-to-date": "已是最新版本",
  "check-failed": "检查失败",
};
const OPTIMISTIC = { check: "checking", apply: "downloading", rollback: "rolling-back" };
const LAUNCH_FAILED = {
  check: "check-failed",
  apply: "download-failed",
  rollback: "rollback-failed",
};
const POLL_MS = 500;

// available 只活在会话内存里，不落盘；installed 始终来自磁盘上的二进制。
let installed = "";
let available = null;
let wantConfirm = false;
let expanded = false;
let job = { state: "idle" };
let timer = null;

function text(node, value) {
  node.textContent = value || "";
}

function parseState(body) {
  const record = {};
  for (const line of body.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) record[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  if (KNOWN.has(record.state)) return record;
  return { state: "update-failed", error: body.trim() || "error=unknown-state" };
}

function renderRow() {
  // 磁盘已经追上会话里的新版时（更新成功、或替换后起不来）就该显示版本号。
  const newer = available && available !== installed ? "有新版本可用" : installed;
  text(el.value, (job.state === "checking" ? "检查中…" : newer) || "未知");
  el.row.disabled = RUNNING.has(job.state) || !UPDATE;
  el.row.setAttribute("aria-busy", job.state === "checking" ? "true" : "false");
}

function renderDialog(phase) {
  const failed = phase.kind === "failed";
  const both = phase.versions === "both";
  el.versions.hidden = phase.versions === "none";
  el.from.hidden = !both;
  // SVG 元素没有 hidden 这个 IDL 属性，只能改内容属性。
  el.arrow.toggleAttribute("hidden", !both);
  text(el.from, job.from || installed || "未知");
  text(el.to, job.target);
  el.to.className = failed ? "update-to bad" : "update-to";
  el.status.hidden = !phase.text;
  text(el.status, phase.inline ? phase.text + " " + (job[phase.inline] || "") : phase.text);
  el.progress.hidden = phase.kind !== "progress";
  el.banner.hidden = !failed;
  text(el.bannerText, phase.banner);
  text(el.error, job.error);
  el.error.hidden = !expanded;
  el.toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  el.actions.hidden = !phase.action && !phase.dismiss;
  el.action.hidden = !phase.action;
  el.action.className = phase.tone || "";
  el.dismiss.hidden = !phase.dismiss;
  text(el.action, phase.action);
  text(el.dismiss, phase.dismiss);
}

function render() {
  renderRow();
  const phase = PHASE[job.state];
  const open = phase && (job.state !== "update-available" || wantConfirm);
  if (!open) {
    if (el.dialog.open) el.dialog.close();
    return;
  }
  renderDialog(phase);
  if (!el.dialog.open) el.dialog.showModal();
}

function stopPoll() {
  if (timer === null) return;
  clearTimeout(timer);
  timer = null;
}

async function readVersion() {
  const result = await run(UPDATE + " version");
  const match = /^version=(.*)$/m.exec(result.out);
  return match ? match[1].trim() : "";
}

async function settle() {
  stopPoll();
  expanded = false;
  if (job.state === "update-available") available = job.target || null;
  else if (job.state === "up-to-date") available = null;
  if (RELOAD.has(job.state)) installed = await readVersion();
  wantConfirm = wantConfirm && job.state === "update-available";
  render();
  const toast = TOAST[job.state];
  if (toast && hasKsu()) ksu.toast(toast);
}

async function tick() {
  const result = await run(UPDATE + " state");
  const next = result.code === 0 ? parseState(result.out) : null;
  // from 是发起本次更新时磁盘上的版本，替换后 installed 会变，旧版号要留着。
  if (next) job = { ...next, from: job.from };
  if (RUNNING.has(job.state)) {
    render();
    timer = setTimeout(tick, POLL_MS);
    return;
  }
  await settle();
}

async function launch(kind) {
  stopPoll();
  expanded = false;
  job = { state: OPTIMISTIC[kind], target: available || "", from: installed };
  render();
  // ksu.exec 同步跑完才返回，先让出一帧，过渡态才有绘制机会。
  await new Promise((resolve) => setTimeout(resolve, 0));
  const result = await run(UPDATE + " " + kind);
  if (result.code !== 0) {
    job = {
      state: LAUNCH_FAILED[kind],
      target: available || "",
      from: installed,
      error: (result.out || result.err).trim(),
    };
    await settle();
    return;
  }
  timer = setTimeout(tick, POLL_MS);
}

function dismissDialog() {
  wantConfirm = false;
  job = { state: "idle" };
  render();
}

el.row.addEventListener("click", () => {
  if (!UPDATE || RUNNING.has(job.state)) return;
  wantConfirm = Boolean(available);
  launch("check");
});

el.action.addEventListener("click", () => {
  if (job.state === "update-available") {
    wantConfirm = false;
    launch("apply");
    return;
  }
  if (job.state === "update-failed") {
    launch("rollback");
    return;
  }
  dismissDialog();
});

el.dismiss.addEventListener("click", dismissDialog);
el.toggle.addEventListener("click", () => {
  expanded = !expanded;
  render();
});
// 进度框没有取消：完成前不许 Escape 关掉。
el.dialog.addEventListener("cancel", (event) => {
  if (RUNNING.has(job.state)) {
    event.preventDefault();
    return;
  }
  dismissDialog();
});

document.addEventListener("sb:view", async (event) => {
  if (event.detail.id !== "settings") {
    if (!RUNNING.has(job.state) && el.dialog.open) dismissDialog();
    return;
  }
  if (!UPDATE) return;
  installed = await readVersion();
  render();
});

render();
