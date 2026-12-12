import { CTL, run } from "./bridge.js";
import { go } from "./app.js";
import { renderLog } from "./logcolor.js";

const EMPTY_NOTE = "空空如也";
const MISSING_MARK = "error=log-missing";
const MISSING_NOTE = "日志文件不存在：还没启动过，或启动日志已被删除";
const FAILED_NOTE = "读取失败：ctl.sh 没有输出错误信息";
const NO_CTL_NOTE = "定位失败：拿不到模块目录";
const MIN_VISIBLE_SPINNER_MS = 600;

const el = {
  back: document.getElementById("btnBack"),
  refresh: document.getElementById("btnRefresh"),
  body: document.getElementById("logBody"),
  notice: document.getElementById("logNotice"),
};

// follow 只在进入子页时置位。读完并渲染后滚到最新一行，刷新按钮不动阅读位置。
const ui = { busy: false, kind: "text", body: "读取中…", note: "", follow: false };

function logView(result) {
  const body = result.out || result.err;
  if (result.code !== 0 && body.startsWith(MISSING_MARK)) {
    return { kind: "error", body: body, note: MISSING_NOTE };
  }
  if (body !== "") {
    return { kind: result.code === 0 ? "text" : "error", body: body, note: "" };
  }
  if (result.code === 0) return { kind: "empty", body: "", note: EMPTY_NOTE };
  return { kind: "error", body: "", note: FAILED_NOTE };
}

function render() {
  el.refresh.disabled = ui.busy;
  el.refresh.setAttribute("aria-busy", String(ui.busy));
  renderLog(el.body, ui.body);
  el.body.dataset.kind = ui.kind;
  el.body.hidden = ui.body === "";
  el.notice.textContent = ui.note;
  el.notice.hidden = ui.note === "";
}

async function refreshLog() {
  if (ui.busy) return;
  if (!CTL) {
    ui.kind = "error";
    ui.body = "";
    ui.note = NO_CTL_NOTE;
    render();
    return;
  }
  ui.busy = true;
  render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const started = performance.now();
  try {
    const view = logView(await run(CTL + " startup-log"));
    ui.kind = view.kind;
    ui.body = view.body;
    ui.note = view.note;
  } finally {
    const left = MIN_VISIBLE_SPINNER_MS - (performance.now() - started);
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
    ui.busy = false;
    render();
    if (ui.follow) {
      ui.follow = false;
      el.body.scrollTop = el.body.scrollHeight;
    }
  }
}

el.back.addEventListener("click", () => go("home"));
el.refresh.addEventListener("click", refreshLog);
document.addEventListener("sb:view", (event) => {
  if (event.detail.id !== "logs") return;
  ui.follow = true;
  refreshLog();
});

render();