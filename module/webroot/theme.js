var KEY_THEME = "sb.theme";
var KEY_AMOLED = "sb.amoled";
var THEME_MODES = ["system", "light", "dark"];
var DARK_QUERY = "(prefers-color-scheme: dark)";
var memoryMode = null;
var memoryAmoled = null;

function themeRead(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

function themeWrite(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (e) {}
}

function themeMode() {
  if (memoryMode !== null) return memoryMode;
  const saved = themeRead(KEY_THEME);
  return THEME_MODES.indexOf(saved) >= 0 ? saved : "system";
}

function themeAmoled() {
  if (memoryAmoled !== null) return memoryAmoled;
  return themeRead(KEY_AMOLED) === "true";
}

function themeApply() {
  const root = document.documentElement;
  const current = themeMode();
  if (current === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", current);
  root.setAttribute("data-amoled", themeAmoled() ? "true" : "false");
}

function themeSetMode(next) {
  memoryMode = THEME_MODES.indexOf(next) >= 0 ? next : "system";
  themeWrite(KEY_THEME, memoryMode);
  themeApply();
}

function themeSetAmoled(on) {
  memoryAmoled = Boolean(on);
  themeWrite(KEY_AMOLED, memoryAmoled ? "true" : "false");
  themeApply();
}

function themeWatch(listener) {
  window.matchMedia(DARK_QUERY).addEventListener("change", listener);
}

window.sbTheme = {
  mode: themeMode,
  amoled: themeAmoled,
  setMode: themeSetMode,
  setAmoled: themeSetAmoled,
  watch: themeWatch,
};

themeApply();
