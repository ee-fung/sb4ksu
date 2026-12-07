const sbTheme = window.sbTheme;

const THEME_LABEL = { system: "跟随系统", light: "浅色", dark: "深色" };

const el = {
  themeRow: document.getElementById("rowTheme"),
  themeValue: document.getElementById("themeValue"),
  amoledRow: document.getElementById("rowAmoled"),
  dialog: document.getElementById("themeDialog"),
  options: document.getElementById("themeOptions"),
};

function render() {
  const mode = sbTheme.mode();
  el.themeValue.textContent = THEME_LABEL[mode];
  el.amoledRow.setAttribute("aria-checked", sbTheme.amoled() ? "true" : "false");
  for (const option of el.options.querySelectorAll("button")) {
    option.classList.toggle("is-current", option.dataset.mode === mode);
  }
}

// 点窗口自己的内边距时 target 也是 dialog，坐标判据才分得清。
function isOutsideWindow(event, rect) {
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

function choose(event) {
  const button = event.target.closest("button[data-mode]");
  if (!button) return;
  sbTheme.setMode(button.dataset.mode);
  render();
  el.dialog.close();
}

el.themeRow.addEventListener("click", () => el.dialog.showModal());
el.options.addEventListener("click", choose);
el.dialog.addEventListener("click", (event) => {
  if (!isOutsideWindow(event, el.dialog.getBoundingClientRect())) return;
  el.dialog.close();
});
el.amoledRow.addEventListener("click", () => {
  sbTheme.setAmoled(!sbTheme.amoled());
  render();
});
sbTheme.watch(render);
document.addEventListener("sb:view", (event) => {
  if (event.detail.id === "settings") render();
  else if (el.dialog.open) el.dialog.close();
});

render();