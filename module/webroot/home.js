import { CTL, hasKsu, run } from "./bridge.js";
import { go } from "./app.js";
import { renderLog } from "./logcolor.js";

const el = {
  dot: document.getElementById("dot"),
  state: document.getElementById("state"),
  meta: document.getElementById("meta"),
  start: document.getElementById("btnStart"),
  stop: document.getElementById("btnStop"),
  openWebui: document.getElementById("btnOpenWebUI"),
  openLogs: document.getElementById("btnOpenLogs"),
  dialog: document.getElementById("failureDialog"),
  title: document.getElementById("failureTitle"),
  error: document.getElementById("startError"),
  failureLog: document.getElementById("failureLog"),
};

const located = Boolean(CTL);
const ui = {
  status: { state: "unknown", detail: "" },
  busy: null,
};

const BUSY_TEXT = { start: "正在启动", stop: "正在停止", restart: "正在重启" };

let timer = null;

function parseStatus(text) {
  if (/^state=stopped\s*$/.test(text)) return { state: "stopped" };
  const match = text.match(/^state=running\s+pid=(\d+)\s+uptime=(\S+)\s*$/);
  if (!match) return null;
  return {
    state: "running",
    pid: Number(match[1]),
    uptime: match[2],
  };
}

function humanUptime(token) {
  const match = /^(?:(\d+)-)?(\d{2}):(\d{2}):(\d{2})$/.exec(token);
  if (!match) return token;
  const shown = [
    [Number(match[1] ?? 0), "天"],
    [Number(match[2]), "小时"],
    [Number(match[3]), "分钟"],
  ]
    .filter(([value]) => value > 0)
    .slice(0, 2);
  if (!shown.length) return "少于1分钟";
  return shown.map(([value, unit]) => value + " " + unit).join(" ");
}

function runningText() {
  return "PID " + ui.status.pid + " · " + humanUptime(ui.status.uptime);
}

function stateView(running) {
  if (ui.busy !== null) return { dot: "busy", text: BUSY_TEXT[ui.busy], meta: "" };
  if (ui.status.state === "unknown") {
    return { dot: "unknown", text: "状态未知", meta: ui.status.detail || "读不到核心状态" };
  }
  return {
    dot: running ? "on" : "off",
    text: running ? "运行中" : "已停止",
    meta: running ? runningText() : "核心未启动",
  };
}

function render() {
  if (!located) {
    el.dot.className = "dot unknown";
    el.state.textContent = "定位失败";
    el.meta.textContent = "拿不到模块目录";
    el.start.textContent = "启动";
    el.start.disabled = true;
    el.stop.hidden = true;
    el.stop.disabled = true;
    el.openWebui.hidden = true;
    el.openWebui.disabled = true;
    return;
  }
  const running = ui.status.state === "running";
  const busy = ui.busy !== null;
  const view = stateView(running);
  el.dot.className = "dot " + view.dot;
  el.state.textContent = view.text;
  el.meta.textContent = view.meta;
  el.start.textContent = running ? "重启" : "启动";
  el.stop.hidden = !running;
  el.openWebui.hidden = !running;
  el.start.disabled = busy;
  el.stop.disabled = busy;
  // 核心正在死/重启时 dashboard 必打不开，过渡期一并锁上。
  el.openWebui.disabled = busy;
}

async function refresh() {
  if (ui.busy) return;
  if (!located) {
    render();
    return;
  }
  const result = await run(CTL + " status");
  const body = (result.out || result.err).trim();
  const status = result.code === 0 ? parseStatus(body) : null;
  ui.status = status || { state: "unknown", detail: body };
  render();
}

async function readLog() {
  const result = await run(CTL + " startup-log");
  return result.out || result.err;
}

async function act(verb) {
  if (ui.busy || !located) return;
  ui.busy = verb;
  render();
  // ksu.exec 的回调版在 JavaBridge 线程上同步跑完命令才返回，期间 JS 线程冻结、
  // 没有绘制机会；先让出一帧，否则过渡态会被命令结束后的终态直接覆盖。
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const result = await run(CTL + " " + verb);
    if (result.code !== 0 && (verb === "start" || verb === "restart")) {
      el.title.textContent = verb === "restart" ? "重启失败" : "启动失败";
      el.error.textContent = (result.out || result.err).trim();
      renderLog(el.failureLog, await readLog());
      el.dialog.showModal();
    } else {
      const msg = (result.out || result.err).trim();
      if (msg && !msg.startsWith("state=") && hasKsu()) ksu.toast(msg.split("\n").pop());
    }
  } finally {
    ui.busy = null;
    await refresh();
    render();
  }
}

function poll(on) {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (!on) return;
  refresh();
  timer = setInterval(refresh, 5000);
}

el.start.addEventListener("click", () => {
  act(ui.status.state === "running" ? "restart" : "start");
});
el.stop.addEventListener("click", () => act("stop"));
el.openWebui.addEventListener("click", () => go("webui"));
el.openLogs.addEventListener("click", () => go("logs"));
document.addEventListener("sb:view", (event) => poll(event.detail.id === "home"));

render();