function modulePath(file) {
  try {
    const info = JSON.parse(ksu.moduleInfo());
    if (info.moduleDir) return info.moduleDir + "/" + file;
  } catch (e) {}
  return "";
}

const located = typeof ksu !== "undefined" && ksu.moduleInfo;

export const CTL = located ? modulePath("ctl.sh") : "";
// 更新走独立入口，ctl.sh 的命令语义不变。
export const UPDATE = located ? modulePath("update.sh") : "";

export function hasKsu() {
  return typeof ksu !== "undefined" && typeof ksu.exec === "function";
}

// 唯一的执行通道。命令的输出在 out，桥本身出错才落在 err，
// 失败时 ctl.sh 一定在 out 里给出一行诊断，所以界面不需要替它猜。
export function run(cmd) {
  return new Promise((resolve) => {
    const cb = "__cb" + Math.random().toString(36).slice(2);
    window[cb] = (code, out, err) => {
      delete window[cb];
      resolve({ code: Number(code), out: out || "", err: err || "" });
    };
    try {
      ksu.exec(cmd, cb);
    } catch (e) {
      delete window[cb];
      resolve({ code: 127, out: "", err: String(e) });
    }
  });
}
