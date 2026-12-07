import { go } from "./app.js";

// 仪表盘由 sing-box 自带的 HTTP 服务提供。
const DASHBOARD_URL = "http://127.0.0.1:9090/dashboard/";
const PLACEHOLDER = "WebUI";
const FAILED_NOTE = "加载失败：仪表盘没有响应";

const el = {
  view: document.getElementById("view-webui"),
  back: document.getElementById("btnWebuiBack"),
  refresh: document.getElementById("btnWebuiRefresh"),
  title: document.querySelector("#view-webui h1"),
  notice: document.getElementById("webuiNotice"),
};

const ui = { phase: "idle", title: "", note: "" };
let inflight = null;

function render() {
  el.title.textContent = ui.title || PLACEHOLDER;
  el.notice.textContent = ui.note;
  el.notice.hidden = ui.note === "";
  el.refresh.disabled = ui.phase === "loading";
  el.refresh.setAttribute("aria-busy", String(ui.phase === "loading"));

  let frame = el.view.querySelector("iframe");
  if (ui.phase !== "ready") {
    if (frame) frame.remove();
    return;
  }
  if (!frame) {
    frame = document.createElement("iframe");
    frame.className = "web-frame";
    frame.src = DASHBOARD_URL;
    el.view.append(frame);
  }
  frame.title = ui.title || PLACEHOLDER;
}

async function readTitle(signal) {
  let response;
  try {
    response = await fetch(DASHBOARD_URL, { signal, cache: "no-store" });
  } catch (error) {
    if (signal.aborted) throw error;
    await fetch(DASHBOARD_URL, { mode: "no-cors", signal, cache: "no-store" });
    return "";
  }
  if (!response.ok) throw new Error("dashboard status " + response.status);
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  return page.title.trim();
}

async function load() {
  const controller = new AbortController();
  if (inflight) inflight.abort();
  inflight = controller;
  ui.phase = "loading";
  ui.note = "";
  render();
  let title;
  try {
    title = await readTitle(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return;
    inflight = null;
    ui.phase = "error";
    ui.title = "";
    ui.note = FAILED_NOTE;
    render();
    return;
  }
  if (controller.signal.aborted) return;
  inflight = null;
  ui.phase = "ready";
  ui.title = title;
  render();
}

function leave() {
  if (inflight) {
    inflight.abort();
    inflight = null;
  }
  ui.phase = "idle";
  ui.title = "";
  ui.note = "";
  render();
}

el.back.addEventListener("click", () => go("home"));
el.refresh.addEventListener("click", load);
document.addEventListener("sb:view", (event) => {
  if (event.detail.id === "webui") load();
  else if (event.detail.from === "webui") leave();
});

render();
