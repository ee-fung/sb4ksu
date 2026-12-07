// 图标 markup 取自 lucide-static v0.556.0（ISC 授权，https://lucide.dev）。
const ICONS = {
  house:
    '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />' +
    '<path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />',
  settings:
    '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />' +
    '<circle cx="12" cy="12" r="3" />',
};

const PAGES = [
  { id: "home", title: "首页", icon: "house", view: "view-home" },
  { id: "settings", title: "设置", icon: "settings", view: "view-settings" },
  { id: "logs", title: "日志", view: "view-logs", sub: true },
  { id: "webui", title: "WebUI", view: "view-webui", sub: true },
];

const SVG_NS = "http://www.w3.org/2000/svg";

const nav = { current: "home", pushed: false, popWaiter: null, queue: Promise.resolve() };

function pageById(id) {
  return PAGES.find((page) => page.id === id);
}

function viewOf(page) {
  return document.getElementById(page.view);
}

function icon(name) {
  const markup = ICONS[name];
  if (!markup) throw new Error(`unknown icon: ${name}`);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "tab-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = markup;
  return svg;
}

function renderNav() {
  const bar = document.getElementById("tabbar");
  for (const page of PAGES) {
    const title = viewOf(page).querySelector("h1");
    if (title) title.textContent = page.title;
    if (page.sub) continue;
    const item = document.createElement("button");
    item.type = "button";
    item.className = "tab";
    item.dataset.page = page.id;
    item.setAttribute("aria-label", page.title);
    item.append(icon(page.icon));
    item.addEventListener("click", () => go(page.id));
    bar.append(item);
  }
}

function markNav() {
  const page = pageById(nav.current);
  for (const item of document.querySelectorAll(".tab")) {
    if (item.dataset.page === nav.current) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  document.body.dataset.sub = page.sub ? "true" : "false";
}

function show(id) {
  for (const page of PAGES) viewOf(page).hidden = page.id !== id;
}

function slide(from, to) {
  const dir = PAGES.indexOf(to) > PAGES.indexOf(from) ? 1 : -1;
  for (const page of PAGES) {
    const view = viewOf(page);
    view.hidden = page.id !== from.id && page.id !== to.id;
    view.classList.remove("leaving");
    view.style.transform = "";
    for (const animation of view.getAnimations()) animation.cancel();
  }
  const leaving = viewOf(from);
  const entering = viewOf(to);
  leaving.classList.add("leaving");
  leaving.style.transform = `translateX(${-dir * 100}%)`;
  const timing = {
    duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 280,
    easing: "cubic-bezier(.2, .8, .2, 1)",
  };
  const out = leaving.animate(
    [
      { transform: "translateX(0)", visibility: "visible" },
      { transform: leaving.style.transform, visibility: "hidden" },
    ],
    timing,
  );
  out.id = "view-out";
  const incoming = entering.animate(
    [{ transform: `translateX(${dir * 100}%)` }, { transform: "translateX(0)" }],
    timing,
  );
  incoming.id = "view-in";
}

function syncHistory(id) {
  if (id === "home") {
    if (!nav.pushed) return undefined;
    nav.pushed = false;
    return new Promise((resolve) => {
      nav.popWaiter = resolve;
      history.back();
    });
  }
  if (nav.pushed) {
    history.replaceState({ page: id }, "", "#" + id);
  } else {
    nav.pushed = true;
    history.pushState({ page: id }, "", "#" + id);
  }
  return undefined;
}

export function go(id) {
  const next = pageById(id);
  if (!next || next.id === nav.current) return;
  const from = pageById(nav.current);
  nav.current = next.id;
  slide(from, next);
  markNav();
  document.dispatchEvent(new CustomEvent("sb:view", { detail: { id: next.id, from: from.id } }));
  nav.queue = nav.queue.then(() => syncHistory(next.id));
}

function onPopState() {
  if (nav.popWaiter) {
    const done = nav.popWaiter;
    nav.popWaiter = null;
    done();
    return;
  }
  // 首页没有我们压的记录，WebView 自己退出。
  if (nav.current !== "home") {
    nav.pushed = false;
    go("home");
  }
}

function boot() {
  renderNav();
  const start = pageById(location.hash.slice(1)) || pageById("home");
  const prior = history.state;
  const resumed = start.id !== "home" && prior && prior.page === start.id;
  if (resumed) {
    nav.pushed = true;
  } else {
    history.replaceState({ page: "home" }, "", location.pathname + location.search);
    if (start.id !== "home") {
      nav.pushed = true;
      history.pushState({ page: start.id }, "", "#" + start.id);
    }
  }
  nav.current = start.id;
  show(start.id);
  markNav();
  document.dispatchEvent(new CustomEvent("sb:view", { detail: { id: start.id, from: null } }));
}

window.addEventListener("popstate", onPopState);
document.addEventListener("DOMContentLoaded", boot);
