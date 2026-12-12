import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEBROOT = fileURLToPath(new URL("../module/webroot/", import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

async function serve(root) {
  const server = createServer(async (req, res) => {
    const name = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    const full = path.resolve(root, name);
    if (!full.startsWith(path.resolve(root) + path.sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const body = await readFile(full);
      res.writeHead(200, { "content-type": MIME[path.extname(full)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

let PAGE_URL;
let webrootServer;
test.beforeAll(async () => {
  webrootServer = await serve(WEBROOT);
  PAGE_URL = `${webrootServer.origin}/index.html`;
});
test.afterAll(async () => {
  await new Promise((resolve) => webrootServer.server.close(resolve));
});
const MANIFEST = JSON.parse(
  readFileSync(new URL("../tools/module-files.json", import.meta.url), "utf8"),
);
const WEBUI_FILES = Object.keys(MANIFEST.files)
  .filter((name) => name.startsWith("webroot/"))
  .map((name) => name.slice("webroot/".length));
const RUNNING = "state=running pid=4242 uptime=01:02:03";
const STOPPED = "state=stopped";
const SAMPLE_LOG = [
  "INFO[0000] sing-box check: started",
  "+0800 2026-03-04 10:20:30 INFO router: loaded geosite database",
  "2026-03-04 10:20:30 WARN router: outbound uses a deprecated field",
  "2026-03-04 10:20:30 ERROR router: failed to initialize outbound: missing server",
  "ERROR[0001] outbound/direct: dial failed",
  "FATAL[0002] core: fatal exit after listener closed",
  "PANIC[0003] core: panic recovered",
  "DEBUG[0000] inbound/tun: connection accepted",
  "TRACE[0000] dns: lookup example.org",
  "error=config-invalid config=/data/adb/sb4ksu/config.json",
  "warn=service stopped=1 startup=slow",
  "loading rule sets",
  "INFO[0004] message keeps ERROR and TRACE as plain words",
  "see https://example.org/INFO/ERROR for details",
  "",
].join("\n");
const SAMPLE_SPANS = [
  { text: "INFO", color: "info" },
  { text: "INFO", color: "info" },
  { text: "WARN", color: "warn" },
  { text: "ERROR", color: "error" },
  { text: "ERROR", color: "error" },
  { text: "FATAL", color: "error" },
  { text: "PANIC", color: "error" },
  { text: "DEBUG", color: "debug" },
  { text: "TRACE", color: "debug" },
  { text: "error=config-invalid config=/data/adb/sb4ksu/config.json", color: "error" },
  { text: "warn=service stopped=1 startup=slow", color: "warn" },
  { text: "INFO", color: "info" },
];
const LONG_LOG =
  Array.from({ length: 400 }, (_, n) => `INFO[${n}] line ${n}`).join("\n") + "\n";
const FAILURE_LOG = [
  "+0800 2026-03-04 10:20:30 INFO sing-box check: started",
  "+0800 2026-03-04 10:20:30 INFO router: loaded geosite database: 1283 codes",
  "+0800 2026-03-04 10:20:30 WARN router: outbound rule uses a deprecated field",
  "+0800 2026-03-04 10:20:30 ERROR router: failed to initialize outbound: missing server",
  "error=config-invalid config=/data/adb/sb4ksu/config.json",
  "",
].join("\n");
const DARK_LOG_COLORS = {
  fg: "rgb(230, 233, 239)",
  info: "rgb(86, 212, 221)",
  warn: "rgb(210, 153, 34)",
  error: "rgb(248, 81, 73)",
};
const LIGHT_LOG_COLORS = {
  fg: "rgb(28, 32, 36)",
  info: "rgb(14, 116, 144)",
  warn: "rgb(154, 103, 0)",
  error: "rgb(248, 81, 73)",
};

async function open(page, config = {}, url = PAGE_URL) {
  const errors = [];
  page.__browserErrors = errors;
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });

  await page.addInitScript((scenario) => {
    let status = scenario.status || "state=stopped";
    let statusIndex = 0;
    let logIndex = 0;
    // 更新 worker 的替身：磁盘版本 + 每个命令的状态序列，最后一次轮询后停在终态。
    const plan = scenario.update || {};
    const original = plan.version ?? "1.14.7";
    const target = plan.target ?? "1.14.8";
    let disk = original;
    let record = { state: "idle" };
    let queue = [];
    const checkRuns = (plan.checks || [plan.check || ["checking", "update-available"]]).slice();
    const stepsOf = {
      apply: ["downloading", "installing", "updated"],
      rollback: ["rolling-back", "rolled-back"],
    };
    const withTarget = new Set([
      "update-available", "downloading", "installing", "updated",
      "download-failed", "update-failed",
    ]);
    function updateFields(state) {
      const next = { state };
      if (withTarget.has(state)) next.target = target;
      if (state.endsWith("failed")) next.error = plan.error || "error=mock-failure";
      if (state === "rolled-back") next.version = original;
      return next;
    }
    function adopt(next) {
      record = next;
      if (next.state === "updated" || next.state === "update-failed") disk = target;
      if (next.state === "rolled-back") disk = original;
      // 旧核心已经写回磁盘，但它起不来：磁盘版本与回滚结果不再一致。
      if (next.state === "rollback-failed" && plan.restored) disk = original;
    }
    function updateExec(cmd) {
      if (cmd === "version") return { code: 0, out: `version=${disk}\n`, err: "" };
      if (cmd === "state") {
        if (queue.length) adopt(queue.shift());
        const body = Object.entries(record).map(([k, v]) => `${k}=${v}`).join("\n");
        return { code: 0, out: body + "\n", err: "" };
      }
      if (plan.failLaunch === cmd) return { code: 1, out: "error=busy\n", err: "" };
      const steps = cmd === "check"
        ? (checkRuns.length > 1 ? checkRuns.shift() : checkRuns[0])
        : (plan[cmd] || stepsOf[cmd]);
      adopt(updateFields(steps[0]));
      queue = steps.slice(1).map(updateFields);
      return { code: 0, out: "", err: "" };
    }
    window.__ksuCalls = [];
    window.__ksuToasts = [];
    window.__logXss = 0;
    window.ksu = {
      moduleInfo() {
        return scenario.moduleInfo ?? JSON.stringify({ moduleDir: "/module" });
      },
      toast(message) {
        window.__ksuToasts.push(message);
      },
      exec(command, callback) {
        const verb = command
          .replace("/module/ctl.sh ", "")
          .replace("/module/update.sh ", "update ");
        window.__ksuCalls.push({ verb, callback: Boolean(callback) });
        if (scenario.probeExec) {
          window.__execAtExecTime ??= window.__execAfterClickTask;
        }
        const delay = scenario.delays?.[verb] || 0;
        const finish = () => {
          let result;
          if (verb === "status") {
            if (scenario.statusSequence) {
              status = scenario.statusSequence[Math.min(statusIndex, scenario.statusSequence.length - 1)];
              statusIndex += 1;
            }
            result = { code: scenario.statusCode || 0, out: status, err: "" };
          } else if (verb === "startup-log") {
            // 每次读取取下一段，重进子页是否重读才可观察。
            const body = scenario.logSequence
              ? scenario.logSequence[Math.min(logIndex, scenario.logSequence.length - 1)]
              : scenario.log;
            logIndex += 1;
            result = {
              code: scenario.logCode || 0,
              out: body || "",
              err: scenario.logError || "",
            };
          } else if (verb.startsWith("update ")) {
            result = updateExec(verb.slice(7));
          } else {
            result = scenario.results?.[verb] || { code: 0, out: status, err: "" };
            if (result.nextStatus) status = result.nextStatus;
            if (result.code === 0 && result.out.includes("state=")) {
              status = result.out;
            }
          }
          window[callback](result.code, result.out || "", result.err || "");
        };
        // 真机上 ksu.exec 的回调在返回前就在 JS 线程上跑完了，只有测试显式设置的迟到才走定时器。
        if (delay) setTimeout(finish, delay);
        else finish();
        return "";
      },
    };
  }, config);
  await page.goto(url);
}

async function openPage(page, config = {}) {
  await open(page, config);
  await expect(page.locator("#state")).not.toHaveText("读取中");
}

async function settle(page) {
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
}

async function openSettings(page, config = {}) {
  await openPage(page, config);
  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await settle(page);
}

async function openLogs(page, config = {}) {
  await openPage(page, config);
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).not.toHaveText("读取中…");
  await settle(page);
}

async function calls(page) {
  return page.evaluate(() => window.__ksuCalls.map((call) => call.verb));
}

async function busyFrame(page) {
  return page.evaluate(() => {
    const probe = document.createElement("span");
    document.body.append(probe);
    const themed = (name) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const theme = { warn: themed("--warn"), ok: themed("--ok"), bad: themed("--bad") };
    probe.remove();
    const dot = document.getElementById("dot");
    const glyph = dot.querySelector("svg");
    const meta = document.getElementById("meta");
    const buttons = {};
    for (const id of ["btnStart", "btnStop", "btnOpenWebUI"]) {
      const node = document.getElementById(id);
      buttons[id] = {
        hidden: node.hidden,
        disabled: node.disabled,
        opacity: getComputedStyle(node).opacity,
      };
    }
    return {
      theme,
      dotClass: dot.className,
      dotColor: getComputedStyle(dot).color,
      dotBackground: getComputedStyle(dot).backgroundColor,
      glyphCount: dot.querySelectorAll("svg").length,
      glyphShown: glyph ? getComputedStyle(glyph).display !== "none" : false,
      spinning: dot
        .getAnimations()
        .some((animation) => animation.playState === "running"),
      state: document.getElementById("state").textContent,
      meta: meta.textContent,
      metaHeight: meta.getBoundingClientRect().height,
      metaMinHeight: parseFloat(getComputedStyle(meta).minHeight),
      buttons,
    };
  });
}

const BUSY_TEXT = { start: "正在启动", stop: "正在停止", restart: "正在重启" };

function expectBusyTransition(frame, verb, wasRunning) {
  expect(frame.dotClass, "dot class").toBe("dot busy");
  expect(frame.dotColor, "dot color").toBe(frame.theme.warn);
  expect(frame.dotBackground, "dot background").toBe("rgba(0, 0, 0, 0)");
  expect(frame.glyphCount, "dot glyph").toBe(1);
  expect(frame.glyphShown, "glyph visible").toBe(true);
  expect(frame.spinning, "dot spins").toBe(true);
  expect(frame.state).toBe(BUSY_TEXT[verb]);
  expect(frame.meta).toBe("");
  expect(frame.metaHeight, "meta 占位不塌行").toBeGreaterThanOrEqual(frame.metaMinHeight);
  expect(frame.buttons.btnStart.disabled).toBe(true);
  expect(frame.buttons.btnStop.disabled).toBe(true);
  expect(frame.buttons.btnOpenWebUI.disabled).toBe(true);
  expect(frame.buttons.btnStart.hidden).toBe(false);
  expect(frame.buttons.btnStop.hidden).toBe(!wasRunning);
  expect(frame.buttons.btnOpenWebUI.hidden).toBe(!wasRunning);
  for (const [id, button] of Object.entries(frame.buttons)) {
    if (!button.hidden) expect(button.opacity, `${id} fade`).toBe("0.3");
  }
}

async function logRender(page, selector) {
  return page.locator(selector).evaluate((root) => {
    const probe = document.createElement("span");
    document.body.append(probe);
    const themed = (name) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const theme = {
      fg: themed("--fg"),
      info: themed("--log-info"),
      warn: themed("--log-warn"),
      error: themed("--bad"),
    };
    probe.remove();
    const spans = [...root.querySelectorAll("span")].map((node) => ({
      text: node.textContent,
      color: getComputedStyle(node).color,
    }));
    return {
      theme: { ...theme, debug: theme.fg },
      spans,
      text: root.textContent,
      color: getComputedStyle(root).color,
    };
  });
}

function expectLogColors(rendered) {
  const expected = SAMPLE_SPANS.map((span) => ({
    text: span.text,
    color: rendered.theme[span.color],
  }));
  expect(rendered.spans).toEqual(expected);
  expect(rendered.theme.debug).toBe(rendered.theme.fg);
  expect(rendered.color).toBe(rendered.theme.fg);
}

async function visibleViews(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".view")]
      .filter((view) => !view.hidden && getComputedStyle(view).visibility !== "hidden")
      .map((view) => view.id),
  );
}

test.afterEach(async ({ page }, testInfo) => {
  const errors = page.__browserErrors || [];
  await writeFile(
    testInfo.outputPath("browser-errors.json"),
    `${JSON.stringify(errors, null, 2)}\n`,
  );
  const expected = page.__expectedErrors || [];
  const unexpected = errors.filter((text) => !expected.some((pattern) => pattern.test(text)));
  expect(unexpected).toEqual([]);
});

test("running state offers restart and stop and saves a host screenshot", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, { status: RUNNING });
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#btnStart")).toHaveText("重启");
  await expect(page.locator("#btnStop")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("host-running.png"),
    fullPage: true,
  });
});

test("home action buttons share the base card style with semantic text colors", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const readStyles = () =>
    page.evaluate(() => {
      const probe = document.createElement("span");
      document.body.append(probe);
      const themed = (name) => {
        probe.style.color = `var(${name})`;
        return getComputedStyle(probe).color;
      };
      const theme = {
        card: themed("--card"),
        line: themed("--line"),
        fg: themed("--fg"),
        accent: themed("--accent"),
        bad: themed("--bad"),
      };
      probe.remove();
      const styles = {};
      for (const id of ["btnStart", "btnStop", "btnOpenWebUI", "btnOpenLogs"]) {
        const node = document.getElementById(id);
        if (node.hidden) continue;
        const cs = getComputedStyle(node);
        styles[id] = {
          text: node.textContent,
          color: cs.color,
          background: cs.backgroundColor,
          borderColor: cs.borderTopColor,
          borderWidth: cs.borderTopWidth,
          radius: cs.borderRadius,
          fontWeight: cs.fontWeight,
          padding: cs.padding,
          width: node.getBoundingClientRect().width,
        };
      }
      return { theme, styles };
    });
  const expectBaseStyle = ({ theme, styles }) => {
    for (const [id, style] of Object.entries(styles)) {
      expect(style.background, `${id} background`).toBe(theme.card);
      expect(style.borderColor, `${id} border`).toBe(theme.line);
      expect(style.borderWidth, `${id} border width`).toBe("1px");
      expect(style.radius, `${id} radius`).toBe(styles.btnOpenLogs.radius);
      expect(style.fontWeight, `${id} weight`).toBe(styles.btnOpenLogs.fontWeight);
      expect(style.padding, `${id} padding`).toBe(styles.btnOpenLogs.padding);
    }
    if (styles.btnOpenWebUI) expect(styles.btnOpenWebUI.color).toBe(theme.fg);
    expect(styles.btnOpenLogs.color).toBe(theme.fg);
  };

  for (const scheme of ["dark", "light", "amoled"]) {
    await page.emulateMedia({ colorScheme: scheme === "light" ? "light" : "dark" });
    const amoled = () =>
      page.evaluate(() => document.documentElement.setAttribute("data-amoled", "true"));

    await openPage(page, { status: RUNNING });
    if (scheme === "amoled") await amoled();
    const running = await readStyles();
    expect(running.styles.btnStart.text).toBe("重启");
    expect(running.styles.btnStart.color).toBe(running.theme.accent);
    expect(running.styles.btnStop.color).toBe(running.theme.bad);
    expectBaseStyle(running);
    const widths = Object.values(running.styles).map((style) => style.width);
    expect(widths.every((width) => width === widths[0])).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`home-running-${scheme}.png`),
      fullPage: true,
    });

    await openPage(page, { status: STOPPED });
    if (scheme === "amoled") await amoled();
    const stopped = await readStyles();
    expect(stopped.styles.btnStart.text).toBe("启动");
    expect(stopped.styles.btnStart.color).toBe(stopped.theme.accent);
    expect(stopped.styles.btnStop).toBeUndefined();
    expect(stopped.styles.btnOpenWebUI).toBeUndefined();
    expectBaseStyle(stopped);
    await page.screenshot({
      path: testInfo.outputPath(`home-stopped-${scheme}.png`),
      fullPage: true,
    });
  }
});

test("nonzero start opens a dialog with StartError and that attempt's log", async ({ page }) => {
  await openPage(page, {
    status: STOPPED,
    log: "error=core-missing core=/data/adb/sb4ksu/bin/sing-box\n",
    results: {
      start: {
        code: 1,
        out: "error=core-missing core=/data/adb/sb4ksu/bin/sing-box\n",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#startError")).toHaveText(
    "error=core-missing core=/data/adb/sb4ksu/bin/sing-box",
  );
  await expect(page.locator("#failureLog")).toContainText("error=core-missing");
  expect(await calls(page)).toEqual(["status", "start", "startup-log", "status"]);
});

test("nonzero restart opens a dialog with StartError and that attempt's log", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    log: "error=config-invalid config=/data/adb/sb4ksu/config.json\n",
    results: {
      restart: {
        code: 1,
        out: "error=config-invalid config=/data/adb/sb4ksu/config.json\n",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#startError")).toHaveText(
    "error=config-invalid config=/data/adb/sb4ksu/config.json",
  );
  await expect(page.locator("#failureLog")).toContainText("error=config-invalid");
  expect(await calls(page)).toContain("restart");
});

test("successful manual commands refresh status without a dialog", async ({ page }) => {
  await openPage(page, {
    status: STOPPED,
    results: {
      start: { code: 0, out: RUNNING, err: "", nextStatus: RUNNING },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#btnStart")).toHaveText("重启");
  await expect(page.locator("#failureDialog")).not.toBeVisible();
  expect(await calls(page)).toEqual(["status", "start", "status"]);
});

test("successful restart refreshes a distinct running PID without a dialog", async ({ page }) => {
  const restarted = "state=running pid=4343 uptime=00:00:01";
  await openPage(page, {
    status: RUNNING,
    results: {
      restart: { code: 0, out: restarted, err: "", nextStatus: restarted },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#meta")).toContainText("PID 4343");
  await expect(page.locator("#meta")).not.toContainText("PID 4242");
  await expect(page.locator("#failureDialog")).not.toBeVisible();
  expect(await calls(page)).toEqual(["status", "restart", "status"]);
});

test("successful stop refreshes stopped state without a dialog", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    results: {
      stop: { code: 0, out: STOPPED, err: "", nextStatus: STOPPED },
    },
  });
  const stopButton = page.locator("#btnStop");
  await expect(stopButton).toBeVisible();
  await stopButton.click();
  await expect(page.locator("#state")).toHaveText("已停止");
  await expect(page.locator("#btnStart")).toHaveText("启动");
  await expect(stopButton).not.toBeVisible();
  await expect(page.locator("#failureDialog")).not.toBeVisible();
  expect(await calls(page)).toEqual(["status", "stop", "status"]);
});

test("log HTML is rendered as text in the failure dialog", async ({ page }) => {
  const payload = '<img src=x onerror="window.__logXss = 1">error=process-exited';
  await openPage(page, {
    status: STOPPED,
    log: payload,
    results: {
      start: {
        code: 1,
        out: "error=process-exited pid=4242",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#failureLog")).toHaveText(payload);
  await expect(page.locator("#failureLog img")).toHaveCount(0);
  expect(await page.evaluate(() => window.__logXss)).toBe(0);
});

// 回归锁：ksu.exec 回调版在真机上会同步阻塞 JS 线程到命令结束，busy 渲染后必须让出宏任务
// 再发起 exec，否则过渡态永远没有绘制机会（真机逐帧证据：绿点直接变红，黄帧为零）。
test("the busy state yields before the exec is issued", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    delays: { stop: 1000 },
    results: { stop: { code: 0, out: STOPPED, err: "", nextStatus: STOPPED } },
    probeExec: true,
  });
  await page.evaluate(() => {
    window.__execAfterClickTask = null;
    document.addEventListener(
      "click",
      () => {
        window.__execAfterClickTask = false;
        setTimeout(() => {
          window.__execAfterClickTask = true;
        }, 0);
      },
      true,
    );
  });
  await page.locator("#btnStop").click();
  expectBusyTransition(await busyFrame(page), "stop", true);
  await expect
    .poll(() => page.evaluate(() => window.__execAtExecTime))
    .toBe(true);
});

test("a command in flight turns the dot yellow and spins it", async ({ page }) => {
  const paths = [
    { verb: "stop", click: "#btnStop", from: RUNNING, to: STOPPED },
    { verb: "start", click: "#btnStart", from: STOPPED, to: RUNNING },
    { verb: "restart", click: "#btnStart", from: RUNNING, to: RUNNING },
  ];
  for (const route of paths) {
    const wasRunning = route.from === RUNNING;
    await openPage(page, {
      status: route.from,
      delays: { [route.verb]: 2000 },
      results: {
        [route.verb]: { code: 0, out: route.to, err: "", nextStatus: route.to },
      },
    });
    await page.locator(route.click).click();
    expectBusyTransition(await busyFrame(page), route.verb, wasRunning);
    await expect(page.locator("#state")).toHaveText(wasRunning && route.verb === "stop" ? "已停止" : "运行中");
    await expect(page.locator("#btnStart")).toBeEnabled();
  }
});

test("a finished restart lands on green running with a PID and live buttons", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    delays: { restart: 300 },
    results: {
      restart: {
        code: 0,
        out: "state=running pid=4343 uptime=00:00:01",
        err: "",
        nextStatus: "state=running pid=4343 uptime=00:00:01",
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#meta")).toContainText("PID 4343");
  const frame = await busyFrame(page);
  expect(frame.dotClass).toBe("dot on");
  expect(frame.dotBackground).toBe(frame.theme.ok);
  expect(frame.glyphShown).toBe(false);
  expect(frame.spinning).toBe(false);
  for (const [id, button] of Object.entries(frame.buttons)) {
    expect(button.disabled, id).toBe(false);
    expect(button.hidden, id).toBe(false);
    expect(button.opacity, `${id} fade`).toBe("1");
  }
});

test("a successful command does not toast the protocol line", async ({ page }) => {
  await openPage(page, {
    status: STOPPED,
    results: { start: { code: 0, out: RUNNING, err: "", nextStatus: RUNNING } },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#state")).toHaveText("运行中");
  expect(await page.evaluate(() => window.__ksuToasts)).toEqual([]);
});

test("a failed stop still toasts its diagnostic", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    results: { stop: { code: 1, out: "error=stop-failed pid=4242\n", err: "" } },
  });
  await page.locator("#btnStop").click();
  await expect
    .poll(() => page.evaluate(() => window.__ksuToasts))
    .toContain("error=stop-failed pid=4242");
});

test("a restart failure names the action, not the start phase", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    results: { restart: { code: 1, out: "error=stop-failed pid=4242\n", err: "" } },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#failureTitle")).toHaveText("重启失败");
  await expect(page.locator("#startError")).toHaveText("error=stop-failed pid=4242");
});

test("a failed start falls back to the stopped red dot and the existing dialog", async ({ page }) => {
  await openPage(page, {
    status: STOPPED,
    log: "error=core-missing\n",
    delays: { start: 300 },
    results: {
      start: {
        code: 1,
        out: "error=core-missing core=/data/adb/sb4ksu/bin/sing-box",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#state")).toHaveText("已停止");
  const frame = await busyFrame(page);
  expect(frame.dotClass).toBe("dot off");
  expect(frame.dotBackground).toBe(frame.theme.bad);
  expect(frame.glyphShown).toBe(false);
  expect(frame.meta).toBe("核心未启动");
  expect(frame.buttons.btnStart.disabled).toBe(false);
  await expect(page.locator("#failureDialog")).toBeVisible();
  await expect(page.locator("#startError")).toHaveText(
    "error=core-missing core=/data/adb/sb4ksu/bin/sing-box",
  );
});

test("an unresolved module dir keeps its diagnostic and dispatches nothing", async ({ page }) => {
  await openPage(page, { status: STOPPED, moduleInfo: "{}" });
  await expect(page.locator("#state")).toHaveText("定位失败");
  await page.locator("#btnStart").evaluate((node) => node.click());
  await settle(page);
  expect(await calls(page)).toEqual([]);
  await expect(page.locator("#state")).toHaveText("定位失败");
  await expect(page.locator("#meta")).toHaveText("拿不到模块目录");
  await expect(page.locator("#failureDialog")).not.toBeVisible();
});

test("reduced motion keeps the busy dot still and lets color and text carry the state", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openPage(page, {
    status: STOPPED,
    delays: { start: 2000 },
    results: { start: { code: 0, out: RUNNING, err: "", nextStatus: RUNNING } },
  });
  await page.locator("#btnStart").click();
  const frame = await busyFrame(page);
  expect(frame.dotClass).toBe("dot busy");
  expect(frame.dotColor).toBe(frame.theme.warn);
  expect(frame.state).toBe("正在启动");
  expect(frame.spinning).toBe(false);
  await expect(page.locator("#state")).toHaveText("运行中");
});

test("the busy card saves a host screenshot in dark and light", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const scheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await openPage(page, {
      status: RUNNING,
      delays: { restart: 4000 },
      results: { restart: { code: 0, out: RUNNING, err: "", nextStatus: RUNNING } },
    });
    await page.locator("#btnStart").click();
    await expect(page.locator("#state")).toHaveText("正在重启");
    expectBusyTransition(await busyFrame(page), "restart", true);
    await page.screenshot({
      path: testInfo.outputPath(`host-busy-${scheme}.png`),
      fullPage: true,
    });
  }
});

test("startup log panel is gone and the log view stays reachable", async ({ page }) => {
  await openPage(page, { status: STOPPED, log: "sing-box started\n" });
  await expect(page.locator("#btnStartupLog")).toHaveCount(0);
  await expect(page.locator("#startupLogPanel")).toHaveCount(0);
  const openLogs = page.locator("#btnOpenLogs");
  await expect(openLogs).toBeVisible();
  await expect(openLogs).toHaveText("日志");
  await openLogs.click();
  await expect(page.locator("#view-logs")).toBeVisible();
  await expect(page.locator("#logBody")).toContainText("sing-box started");
  expect(await calls(page)).toEqual(["status", "startup-log"]);
});

test("every ctl.sh call goes through the one bridge call", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    results: { stop: { code: 0, out: STOPPED, err: "", nextStatus: STOPPED } },
  });
  await page.locator("#btnStop").click();
  await expect(page.locator("#state")).toHaveText("已停止");
  const calls = await page.evaluate(() => window.__ksuCalls);
  expect(calls.map((call) => call.verb)).toEqual(["status", "stop", "status"]);
  expect(calls.every((call) => call.callback)).toBe(true);
});

test("status refresh never reads the log or opens a dialog", async ({ page }) => {
  await page.clock.install();
  await openPage(page, { status: STOPPED, log: "error=core-missing\n" });
  await page.clock.fastForward(5000);
  await expect.poll(async () => (await calls(page)).filter((verb) => verb === "status").length).toBe(2);
  expect(await calls(page)).not.toContain("startup-log");
  await expect(page.locator("#failureDialog")).not.toBeVisible();
});

test("a failed status read is unknown even on cold boot", async ({ page }) => {
  await openPage(page, { status: STOPPED, statusCode: 1 });
  await expect(page.locator("#state")).toHaveText("状态未知");
  await expect(page.locator("#state")).not.toHaveText("已停止");
});

test("an unreadable status line does not keep the last state", async ({ page }) => {
  await openPage(page, {
    statusSequence: [STOPPED, "state=running", "state=running"],
  });
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator('.tab[data-page="home"]').click();
  await expect(page.locator("#state")).toHaveText("状态未知");
  await expect(page.locator("#meta")).toHaveText("state=running");
});

test("the failure dialog keeps its close button and ignores outside clicks", async ({ page }) => {
  await openPage(page, {
    status: STOPPED,
    results: {
      start: {
        code: 1,
        out: "error=config-invalid config=/data/adb/sb4ksu/config.json",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  const dialog = page.locator("#failureDialog");
  await expect(dialog).toBeVisible();
  const close = dialog.locator("form button");
  await expect(close).toHaveCount(1);
  await expect(close).toHaveText("关闭");
  await page.mouse.click(10, 10);
  await expect(dialog).toBeVisible();
  await close.click();
  await expect(dialog).not.toBeVisible();
});

test("a running uptime reads in whole hours and minutes", async ({ page }) => {
  await openPage(page, { status: "state=running pid=73 uptime=02:37:46" });
  await expect(page.locator("#meta")).toHaveText("PID 73 · 2 小时 37 分钟");
});

test("a days-long uptime stops before the minutes", async ({ page }) => {
  await openPage(page, { status: "state=running pid=73 uptime=2-03:04:05" });
  await expect(page.locator("#meta")).toHaveText("PID 73 · 2 天 3 小时");
});

test("an uptime under a minute never reads zero", async ({ page }) => {
  await openPage(page, { status: "state=running pid=73 uptime=00:00:41" });
  await expect(page.locator("#meta")).toHaveText("PID 73 · 少于1分钟");
});

test("an uptime the page cannot read is shown as it came", async ({ page }) => {
  await openPage(page, { status: "state=running pid=73 uptime=garbage" });
  await expect(page.locator("#meta")).toHaveText("PID 73 · garbage");
});

test("manual failure saves a host dialog screenshot", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, {
    status: STOPPED,
    log: FAILURE_LOG,
    results: {
      start: {
        code: 1,
        out: "error=config-invalid config=/data/adb/sb4ksu/config.json",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("host-manual-failure-dialog.png"),
    fullPage: true,
  });
});

test("log view shows the runtime log and saves a host screenshot", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLogs(page, { log: "sing-box check: ok\nsing-box started\n" });
  await expect(page.locator("#logBody")).toContainText("sing-box started");
  await expect(page.locator("#logBody")).toHaveAttribute("data-kind", "text");
  await expect(page.locator("#logNotice")).not.toBeVisible();
  expect(await calls(page)).toEqual(["status", "startup-log"]);
  await page.screenshot({
    path: testInfo.outputPath("host-logs-running.png"),
    fullPage: true,
  });
});

test("log view shows an empty state instead of a blank page", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLogs(page, { log: "" });
  const notice = page.locator("#logNotice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("空空如也");
  await expect(page.locator("#logBody")).not.toBeVisible();
  await expect(page.locator("body")).not.toContainText("undefined");
  await page.screenshot({
    path: testInfo.outputPath("host-logs-empty.png"),
    fullPage: true,
  });
});

test("log view names a missing log file instead of an empty log", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openLogs(page, {
    log: "error=log-missing log=/data/adb/sb4ksu/run/startup.log\n",
    logCode: 1,
  });
  const notice = page.locator("#logNotice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("日志文件不存在");
  await expect(page.locator("#logBody")).toContainText(
    "log=/data/adb/sb4ksu/run/startup.log",
  );
  await page.screenshot({
    path: testInfo.outputPath("host-logs-missing.png"),
    fullPage: true,
  });
});

test("log view falls back to stderr when stdout is empty", async ({ page }) => {
  await openLogs(page, {
    log: "",
    logCode: 1,
    logError: "tail: can't open startup.log\n",
  });
  await expect(page.locator("#logBody")).toHaveText("tail: can't open startup.log\n");
  await expect(page.locator("#logBody")).toHaveAttribute("data-kind", "error");
  await expect(page.locator("#logNotice")).not.toBeVisible();
});

test("the log refresh yields before the exec is issued", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n", probeExec: true });
  await page.evaluate(() => {
    window.__execAtExecTime = null;
    document.addEventListener(
      "click",
      () => {
        window.__execAfterClickTask = false;
        setTimeout(() => {
          window.__execAfterClickTask = true;
        }, 0);
      },
      true,
    );
  });
  await page.locator("#btnRefresh").click();
  await expect.poll(() => page.evaluate(() => window.__execAtExecTime)).toBe(true);
});

test("refresh button reads startup-log a second time", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n" });
  expect(await calls(page)).toEqual(["status", "startup-log"]);
  await page.locator("#btnRefresh").click();
  await expect
    .poll(async () => (await calls(page)).filter((verb) => verb === "startup-log").length)
    .toBe(2);
  expect(await calls(page)).toEqual(["status", "startup-log", "startup-log"]);
});

test("refresh button is disabled and spins while the log is loading", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n", delays: { "startup-log": 500 } });
  const button = page.locator("#btnRefresh");
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("aria-busy", "true");
  const spinning = await page.locator("#btnRefresh svg").evaluate((node) =>
    node.getAnimations().some((animation) => animation.playState === "running"),
  );
  expect(spinning).toBe(true);
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute("aria-busy", "false");
  const settled = await page.locator("#btnRefresh svg").evaluate((node) =>
    node.getAnimations().some((animation) => animation.playState === "running"),
  );
  expect(settled).toBe(false);
});

test("a fast read keeps the spinner visible long enough to see", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n", delays: { "startup-log": 40 } });
  const button = page.locator("#btnRefresh");
  await button.click();
  await page.waitForTimeout(300);
  await expect(button).toBeDisabled();
  await expect(button).toHaveAttribute("aria-busy", "true");
  const spinning = await page.locator("#btnRefresh svg").evaluate((node) =>
    node.getAnimations().some((animation) => animation.playState === "running"),
  );
  expect(spinning).toBe(true);
  await expect(button).toBeEnabled();
  expect(await calls(page)).toEqual(["status", "startup-log", "startup-log"]);
});

test("log bar buttons are borderless icon-only buttons that follow the text color", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  const home = await page.locator("#btnStart").evaluate((node) => ({
    border: getComputedStyle(node).borderTopWidth,
    background: getComputedStyle(node).backgroundColor,
  }));
  expect(home.border).toBe("1px");
  expect(home.background).not.toBe("rgba(0, 0, 0, 0)");

  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).not.toHaveText("读取中…");
  for (const id of ["btnBack", "btnRefresh"]) {
    const button = page.locator(`#${id}`);
    await expect(button).toHaveAccessibleName(id === "btnBack" ? "返回" : "刷新");
    const shape = await button.evaluate((node) => {
      const icon = node.querySelector("svg");
      const cs = getComputedStyle(node);
      const title = getComputedStyle(node.closest(".bar").querySelector("h1"));
      const box = node.getBoundingClientRect();
      return {
        text: node.textContent.trim(),
        borderWidth: cs.borderWidth,
        background: cs.backgroundColor,
        color: cs.color,
        titleColor: title.color,
        viewBox: icon.getAttribute("viewBox"),
        fill: icon.getAttribute("fill"),
        stroke: icon.getAttribute("stroke"),
        strokeColor: getComputedStyle(icon).color,
        width: box.width,
        height: box.height,
      };
    });
    expect(shape.text).toBe("");
    expect(shape.borderWidth).toBe("0px");
    expect(shape.background).toBe("rgba(0, 0, 0, 0)");
    expect(shape.color).toBe(shape.titleColor);
    expect(shape.strokeColor).toBe(shape.titleColor);
    expect(shape.viewBox).toBe("0 0 24 24");
    expect(shape.fill).toBe("none");
    expect(shape.stroke).toBe("currentColor");
    expect(Math.round(shape.width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(shape.height)).toBeGreaterThanOrEqual(44);
  }
  // rotate-cw 单箭头是两条 path，双箭头 refresh-cw 是四条。
  await expect(page.locator("#btnRefresh svg path")).toHaveCount(2);
});

test("log view renders log HTML as text", async ({ page }) => {
  const payload = '<img src=x onerror="window.__logXss = 1">error=process-exited';
  await openLogs(page, { log: payload });
  await expect(page.locator("#logBody")).toHaveText(payload);
  await expect(page.locator("#logBody img")).toHaveCount(0);
  expect(await page.evaluate(() => window.__logXss)).toBe(0);
});

test("the log view colors native levels and module diagnostics", async ({ page }) => {
  await openLogs(page, { log: SAMPLE_LOG });
  const rendered = await logRender(page, "#logBody");
  expectLogColors(rendered);
  expect(rendered.text).toBe(SAMPLE_LOG);
});

test("the failure dialog colors its log like the log view", async ({ page }) => {
  await openLogs(page, {
    log: SAMPLE_LOG,
    results: {
      start: {
        code: 1,
        out: "error=config-invalid config=/data/adb/sb4ksu/config.json",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  const view = await logRender(page, "#logBody");
  await page.locator("#btnBack").click();
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  const dialog = await logRender(page, "#failureLog");
  expect(dialog.spans).toEqual(view.spans);
  expect(dialog.theme).toEqual(view.theme);
  expect(dialog.text).toBe(SAMPLE_LOG);
  expectLogColors(dialog);
});

test("log colors stay readable in dark, light and amoled", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openLogs(page, { log: SAMPLE_LOG });
  let rendered = await logRender(page, "#logBody");
  expect(rendered.theme).toMatchObject(DARK_LOG_COLORS);
  expectLogColors(rendered);

  await page.emulateMedia({ colorScheme: "light" });
  await openLogs(page, { log: SAMPLE_LOG });
  rendered = await logRender(page, "#logBody");
  expect(rendered.theme).toMatchObject(LIGHT_LOG_COLORS);
  expectLogColors(rendered);

  await page.emulateMedia({ colorScheme: "dark" });
  await openPage(page, { log: SAMPLE_LOG });
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator("#rowAmoled").click();
  await page.locator('.tab[data-page="home"]').click();
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).not.toHaveText("读取中…");
  rendered = await logRender(page, "#logBody");
  expect(rendered.theme).toMatchObject(DARK_LOG_COLORS);
  expectLogColors(rendered);

  await page.emulateMedia({ colorScheme: "light" });
  await openPage(page, { log: SAMPLE_LOG });
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="dark"]').click();
  await page.locator('.tab[data-page="home"]').click();
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).not.toHaveText("读取中…");
  rendered = await logRender(page, "#logBody");
  expect(rendered.theme).toMatchObject(DARK_LOG_COLORS);
  expectLogColors(rendered);
});

test("copying the log view keeps the original plain text", async ({ page }) => {
  await openLogs(page, { log: SAMPLE_LOG });
  const copied = await page.locator("#logBody").evaluate((root) => {
    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    selection.removeAllRanges();
    return text;
  });
  // 浏览器序列化选区时会吞掉末尾换行，这是复制行为，不是本次染色的行为。
  expect(copied).toBe(SAMPLE_LOG.replace(/\n$/, ""));
});

test("colored logs keep untrusted HTML as text on both surfaces", async ({ page }) => {
  const log = 'INFO[0000] <img src=x onerror="window.__logXss = 1">\nerror=<b>config-invalid</b>\n';
  await openLogs(page, {
    log,
    results: {
      start: {
        code: 1,
        out: "error=config-invalid config=/data/adb/sb4ksu/config.json",
        err: "",
        nextStatus: STOPPED,
      },
    },
  });
  const body = page.locator("#logBody");
  await expect(body.locator("img, b")).toHaveCount(0);
  await expect(body.locator("span.log-info")).toHaveCount(1);
  await expect(body.locator("span.log-error")).toHaveCount(1);
  expect(await body.evaluate((root) => root.textContent)).toBe(log);
  expect(await page.evaluate(() => window.__logXss)).toBe(0);

  await page.locator("#btnBack").click();
  await page.locator("#btnStart").click();
  await expect(page.locator("#failureDialog")).toBeVisible();
  const dialog = page.locator("#failureLog");
  await expect(dialog.locator("img, b")).toHaveCount(0);
  await expect(dialog.locator("span.log-info")).toHaveCount(1);
  await expect(dialog.locator("span.log-error")).toHaveCount(1);
  expect(await dialog.evaluate((root) => root.textContent)).toBe(log);
  expect(await page.evaluate(() => window.__logXss)).toBe(0);
});

test("log view never polls the log by itself", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n" });
  expect(await calls(page)).toEqual(["status", "startup-log"]);
  await page.clock.install();
  await page.clock.fastForward(60000);
  expect(await calls(page)).toEqual(["status", "startup-log"]);
});

test("reopening the log view reads the log again and shows what changed", async ({ page }) => {
  await openLogs(page, {
    logSequence: ["sing-box started\n", "sing-box started\ncore restarted\n"],
  });
  await expect(page.locator("#logBody")).toContainText("sing-box started");
  await page.locator("#btnBack").click();
  await expect(page.locator("#view-home")).toBeVisible();
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).toContainText("core restarted");
  expect(await calls(page)).toEqual(["status", "startup-log", "status", "startup-log"]);
});

test("entering the log view shows the newest line every time", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const body = page.locator("#logBody");
  const refresh = page.locator("#btnRefresh");
  const scroll = () =>
    body.evaluate((node) => ({
      overflow: node.scrollHeight - node.clientHeight,
      top: node.scrollTop,
    }));
  const expectBottom = async () => {
    const box = await scroll();
    expect(box.overflow, "日志比视口长才会滚").toBeGreaterThan(0);
    expect(Math.abs(box.overflow - box.top)).toBeLessThanOrEqual(1);
  };
  const reenter = async () => {
    await page.locator("#btnBack").click();
    await expect(page.locator("#view-home")).toBeVisible();
    await page.locator("#btnOpenLogs").click();
    await expect(refresh).toBeDisabled();
    await expect(refresh).toBeEnabled();
  };

  await openLogs(page, { log: LONG_LOG });
  await expectBottom();

  await body.evaluate((node) => {
    node.scrollTop = 0;
  });
  await reenter();
  await expectBottom();

  // 刷新只重读，不动阅读位置。
  await body.evaluate((node) => {
    node.scrollTop = 0;
  });
  await refresh.click();
  await expect(refresh).toBeDisabled();
  await expect(refresh).toBeEnabled();
  expect((await scroll()).top).toBe(0);
});

test("re-entering the log view mid-read still shows the newest line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, { log: LONG_LOG, delays: { "startup-log": 500 } });
  await page.locator("#btnOpenLogs").click();
  await page.locator("#btnBack").click();
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#btnRefresh")).toBeEnabled();
  const box = await page.locator("#logBody").evaluate((node) => ({
    overflow: node.scrollHeight - node.clientHeight,
    top: node.scrollTop,
  }));
  expect(box.overflow).toBeGreaterThan(0);
  expect(Math.abs(box.overflow - box.top)).toBeLessThanOrEqual(1);
});

test("the home card opens the log view and its back link returns home", async ({ page }) => {
  await openPage(page, { log: "sing-box started\n" });
  expect(await calls(page)).toEqual(["status"]);
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).toContainText("sing-box started");
  expect(await calls(page)).toEqual(["status", "startup-log"]);
  await page.locator("#btnBack").click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#state")).not.toHaveText("读取中");
  expect(await calls(page)).toEqual(["status", "startup-log", "status"]);
});

const DASHBOARD_URL = "http://127.0.0.1:9090/dashboard/";
const DASHBOARD_TITLE = "sing-box 仪表盘";

function dashboardDocument(title) {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<title>${title}</title></head><body>`,
    "<h1>仪表盘</h1>",
    '<button id="dashPing" type="button">ping</button>',
    '<output id="dashCount">0</output>',
    "<script>",
    'document.getElementById("dashPing").addEventListener("click", () => {',
    '  const out = document.getElementById("dashCount");',
    '  out.textContent = String(Number(out.textContent) + 1);',
    "});",
    "</script></body></html>",
  ].join("\n");
}

async function dashboard(page, options = {}) {
  const state = {
    hits: 0,
    title: options.title || DASHBOARD_TITLE,
    fail: Boolean(options.fail),
    delay: options.delay || 0,
  };
  await page.route(DASHBOARD_URL, async (route) => {
    state.hits += 1;
    if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
    if (state.fail) {
      await route.abort("connectionrefused");
      return;
    }
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
      body: dashboardDocument(state.title),
    });
  });
  return state;
}

test("the WebUI button shows only while the core runs", async ({ page }) => {
  await openPage(page, {
    status: RUNNING,
    results: { stop: { code: 0, out: STOPPED, err: "", nextStatus: STOPPED } },
  });
  const button = page.locator("#btnOpenWebUI");
  await expect(button).toBeVisible();
  await expect(page.locator("#btnStop")).toBeVisible();

  await page.locator("#btnStop").click();
  await expect(page.locator("#state")).toHaveText("已停止");
  await expect(button).not.toBeVisible();
  await expect(page.locator("#btnStop")).not.toBeVisible();
  await expect(page.locator("#btnOpenLogs")).toBeVisible();
});

test("the WebUI button is text only and sits left of the log button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, { status: RUNNING });
  const button = page.locator("#btnOpenWebUI");
  await expect(button).toHaveText("WebUI");
  const shape = await button.evaluate((node) => ({
    children: node.children.length,
    glyphs: node.querySelectorAll("svg, img").length,
  }));
  expect(shape.children).toBe(0);
  expect(shape.glyphs).toBe(0);

  const webui = await button.boundingBox();
  const logs = await page.locator("#btnOpenLogs").boundingBox();
  expect(webui.x).toBeLessThan(logs.x);
  expect(webui.x + webui.width).toBeLessThanOrEqual(logs.x);
  expect(Math.round(webui.y)).toBe(Math.round(logs.y));
});

test("the WebUI button opens a subpage with the log bar and no tabbar", async ({ page }) => {
  const state = await dashboard(page);
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui")).toBeVisible();
  await expect(page.locator("#tabbar")).not.toBeVisible();
  await expect(page.locator("#view-webui .bar")).toHaveCount(1);
  await expect(page.locator("#btnWebuiBack")).toHaveAccessibleName("返回");
  await expect(page.locator("#btnWebuiRefresh")).toHaveAccessibleName("刷新");
  for (const id of ["btnWebuiBack", "btnWebuiRefresh"]) {
    const button = page.locator(`#${id}`);
    const shape = await button.evaluate((node) => {
      const cs = getComputedStyle(node);
      const box = node.getBoundingClientRect();
      return {
        text: node.textContent.trim(),
        borderWidth: cs.borderWidth,
        background: cs.backgroundColor,
        width: box.width,
        height: box.height,
      };
    });
    expect(shape.text).toBe("");
    expect(shape.borderWidth).toBe("0px");
    expect(shape.background).toBe("rgba(0, 0, 0, 0)");
    expect(Math.round(shape.width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(shape.height)).toBeGreaterThanOrEqual(44);
  }
  await expect(page.locator("#view-webui iframe")).toHaveCount(1);
  await settle(page);
  await expect.poll(() => state.hits).toBe(2);
});

test("a failed title read leaves a reachable dashboard embedded", async ({ page }) => {
  let fetches = 0;
  page.__expectedErrors = [/^console: Failed to load resource: net::ERR_CONNECTION_REFUSED$/];
  await page.route(DASHBOARD_URL, async (route) => {
    if (route.request().resourceType() === "fetch") {
      fetches += 1;
      if (fetches === 1) return route.abort("connectionrefused");
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: "",
      });
    }
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: dashboardDocument(DASHBOARD_TITLE),
    });
  });
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui iframe")).toHaveCount(1);
  await expect(page.locator("#view-webui h1")).toHaveText("WebUI");
  await expect(page.locator("#webuiNotice")).not.toBeVisible();
  await expect(page.frameLocator("#view-webui iframe").locator("h1")).toHaveText("仪表盘");
});

test("the dashboard iframe is live and interactive", async ({ page }) => {
  await dashboard(page);
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  const dash = page.frameLocator("#view-webui iframe");
  await expect(dash.locator("h1")).toHaveText("仪表盘");
  await dash.locator("#dashPing").click();
  await expect(dash.locator("#dashCount")).toHaveText("1");
});

test("the dashboard title starts as WebUI and becomes the loaded document title", async ({ page }) => {
  await dashboard(page, { title: "新仪表盘", delay: 500 });
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui h1")).toHaveText("WebUI");
  await expect(page.locator("#view-webui h1")).toHaveText("新仪表盘");
});

test("refresh rechecks the dashboard, updates the title and reloads the iframe", async ({ page }) => {
  const state = await dashboard(page);
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  const dash = page.frameLocator("#view-webui iframe");
  await expect(dash.locator("#dashCount")).toHaveText("0");
  await dash.locator("#dashPing").click();
  await expect(dash.locator("#dashCount")).toHaveText("1");
  const before = state.hits;

  state.title = "刷新后的标题";
  await page.locator("#btnWebuiRefresh").click();
  await expect(page.locator("#view-webui h1")).toHaveText("刷新后的标题");
  await expect(dash.locator("#dashCount")).toHaveText("0");
  await expect.poll(() => state.hits).toBeGreaterThanOrEqual(before + 2);
  await expect(page.locator("#webuiNotice")).not.toBeVisible();
  await expect(page.locator("#btnWebuiRefresh")).toBeEnabled();
  await expect(page.locator("#btnWebuiRefresh")).toHaveAttribute("aria-busy", "false");
});

test("an unavailable dashboard shows a notice instead of the iframe", async ({ page }) => {
  await dashboard(page, { fail: true });
  page.__expectedErrors = [/^console: Failed to load resource: net::ERR_CONNECTION_REFUSED$/];
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  const notice = page.locator("#webuiNotice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("加载失败");
  await expect(page.locator("#view-webui iframe")).toHaveCount(0);
  await expect(page.locator("#view-webui h1")).toHaveText("WebUI");
  await expect(page.locator("#btnWebuiBack")).toBeEnabled();
  await expect(page.locator("#btnWebuiRefresh")).toBeEnabled();
  await expect(page.locator("#tabbar")).not.toBeVisible();
  await expect.poll(() => page.__browserErrors.length).toBeGreaterThan(0);
});

test("a dashboard stopped inside the subpage shows a notice after refresh", async ({ page }) => {
  const state = await dashboard(page);
  page.__expectedErrors = [/^console: Failed to load resource: net::ERR_CONNECTION_REFUSED$/];
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui iframe")).toHaveCount(1);

  state.fail = true;
  await page.locator("#btnWebuiRefresh").click();
  await expect(page.locator("#webuiNotice")).toContainText("加载失败");
  await expect(page.locator("#view-webui iframe")).toHaveCount(0);
  await expect(page.locator("#btnWebuiBack")).toBeEnabled();
  await page.locator("#btnWebuiBack").click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#tabbar")).toBeVisible();
});

test("back returns home, unloads the iframe and reentry loads afresh", async ({ page }) => {
  const state = await dashboard(page);
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui iframe")).toHaveCount(1);
  await expect(page.locator("#view-webui h1")).toHaveText(DASHBOARD_TITLE);

  await page.locator("#btnWebuiBack").click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#tabbar")).toBeVisible();
  await expect(page.locator("#view-webui iframe")).toHaveCount(0);
  const loaded = state.hits;

  await page.locator("#btnOpenWebUI").click();
  await expect(page.locator("#view-webui iframe")).toHaveCount(1);
  await expect.poll(() => state.hits).toBeGreaterThanOrEqual(loaded + 2);

  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#view-webui iframe")).toHaveCount(0);
});

test("leaving before the dashboard answers drops the pending load", async ({ page }) => {
  await dashboard(page, { delay: 400 });
  await openPage(page, { status: RUNNING });
  await page.locator("#btnOpenWebUI").click();
  await page.locator("#btnWebuiBack").click();
  await expect(page.locator("#view-home")).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.locator("#view-webui iframe")).toHaveCount(0);
  await expect(page.locator("#view-webui h1")).toHaveText("WebUI");
  await expect(page.locator("#webuiNotice")).not.toBeVisible();
  await expect(page.locator("#view-home")).toBeVisible();
});

async function themeState(page) {
  return page.evaluate(() => ({
    theme: document.documentElement.getAttribute("data-theme"),
    amoled: document.documentElement.getAttribute("data-amoled"),
    bg: getComputedStyle(document.body).backgroundColor,
    stored: {
      theme: localStorage.getItem("sb.theme"),
      amoled: localStorage.getItem("sb.amoled"),
    },
  }));
}

test("default follows the system and stores nothing", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openPage(page, { status: STOPPED });
  const state = await themeState(page);
  expect(state.theme).toBeNull();
  expect(state.amoled).toBe("false");
  expect(state.bg).toBe("rgb(15, 17, 21)");
  expect(state.stored).toEqual({ theme: null, amoled: null });
});

test("default follows a light system", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openPage(page, { status: STOPPED });
  const state = await themeState(page);
  expect(state.theme).toBeNull();
  expect(state.bg).toBe("rgb(246, 247, 249)");
});

test("forcing light beats a dark system and persists", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  await expect(page.locator("#themeDialog")).not.toBeVisible();
  const state = await themeState(page);
  expect(state.theme).toBe("light");
  expect(state.bg).toBe("rgb(246, 247, 249)");
  expect(state.stored.theme).toBe("light");
  await expect(page.locator("#themeValue")).toHaveText("浅色");
});

test("a theme choice applies even when the store rejects the write", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
  });
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="dark"]').click();
  const state = await themeState(page);
  expect(state.theme).toBe("dark");
  expect(state.bg).toBe("rgb(15, 17, 21)");
  await expect(page.locator("#themeValue")).toHaveText("深色");
});

test("forcing dark beats a light system and persists", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="dark"]').click();
  const state = await themeState(page);
  expect(state.theme).toBe("dark");
  expect(state.bg).toBe("rgb(15, 17, 21)");
  expect(state.stored.theme).toBe("dark");
});

test("amoled only repaints dark and stays inert in light", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);
  await page.locator("#rowAmoled").click();
  await expect(page.locator("#rowAmoled")).toHaveAttribute("aria-checked", "true");
  let state = await themeState(page);
  expect(state.amoled).toBe("true");
  expect(state.bg).toBe("rgb(0, 0, 0)");
  expect(state.stored.amoled).toBe("true");

  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  state = await themeState(page);
  expect(state.bg).toBe("rgb(246, 247, 249)");
  expect(state.stored.amoled).toBe("true");
  await expect(page.locator("#rowAmoled")).toHaveAttribute("aria-checked", "true");

  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="dark"]').click();
  state = await themeState(page);
  expect(state.bg).toBe("rgb(0, 0, 0)");
});

test("the theme dialog closes on a click outside its rect", async ({ page }) => {
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await expect(page.locator("#themeDialog")).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(page.locator("#themeDialog")).not.toBeVisible();
});

test("a click inside the theme dialog padding keeps it open", async ({ page }) => {
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await expect(page.locator("#themeDialog")).toBeVisible();
  const box = await page.locator("#themeDialog").boundingBox();
  await page.mouse.click(box.x + 4, box.y + 4);
  await expect(page.locator("#themeDialog")).toBeVisible();
});

test("choosing a theme still applies it and closes the dialog", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  await expect(page.locator("#themeDialog")).not.toBeVisible();
  expect((await themeState(page)).bg).toBe("rgb(246, 247, 249)");
});

test("the theme row shows an expand chevron that does not drift", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);

  const chevron = page.locator("#rowTheme svg");
  await expect(chevron).toHaveCount(1);
  await expect(chevron).toHaveAttribute("aria-hidden", "true");
  await expect(chevron).toHaveAttribute("viewBox", "0 0 24 24");
  await expect(chevron).toHaveAttribute("fill", "none");
  await expect(chevron).toHaveAttribute("stroke", "currentColor");
  await expect(chevron).toHaveCSS("color", "rgb(139, 147, 163)");

  async function valueToChevronGap() {
    const arrow = await chevron.boundingBox();
    const value = await page.locator("#themeValue").boundingBox();
    return arrow.x - (value.x + value.width);
  }

  await expect(page.locator("#themeValue")).toHaveText("跟随系统");
  const longLabelGap = await valueToChevronGap();

  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  await expect(page.locator("#themeValue")).toHaveText("浅色");
  await expect(chevron).toHaveCSS("color", "rgb(102, 112, 133)");
  const shortLabelGap = await valueToChevronGap();

  expect(longLabelGap).toBeGreaterThan(0);
  expect(shortLabelGap).toBeCloseTo(longLabelGap, 0);
});

test("the theme dialog has no close control", async ({ page }) => {
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await expect(page.locator("#themeDialog")).toBeVisible();
  await expect(page.locator("#themeDialog form")).toHaveCount(0);
  await expect(page.locator("#themeDialog button:not([data-mode])")).toHaveCount(0);
});

test("the theme sheet does not outlive the settings page", async ({ page }) => {
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await expect(page.locator("#themeDialog")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#themeDialog")).not.toBeVisible();
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.locator("#view-settings")).toBeVisible();
});

test("the choice survives a trip through every page", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  await page.locator("#rowAmoled").click();

  await page.locator('.tab[data-page="home"]').click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#state")).not.toHaveText("读取中");
  let state = await themeState(page);
  expect(state.theme).toBe("light");
  expect(state.amoled).toBe("true");
  expect(state.bg).toBe("rgb(246, 247, 249)");

  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#logBody")).not.toHaveText("读取中…");
  state = await themeState(page);
  expect(state.theme).toBe("light");
  expect(state.bg).toBe("rgb(246, 247, 249)");
});

test("bottom nav moves between home and settings without reloading", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  await page.evaluate(() => {
    window.__sameDocument = true;
  });
  const tabs = page.locator(".tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(0)).toHaveAccessibleName("首页");
  await expect(tabs.nth(0)).toHaveAttribute("aria-current", "page");
  await expect(tabs.nth(1)).toHaveAccessibleName("设置");
  await expect(tabs.nth(1)).not.toHaveAttribute("aria-current", "page");
  expect(await tabs.nth(0).evaluate((node) => node.textContent)).toBe("");

  await tabs.nth(1).click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await expect(tabs.nth(1)).toHaveAttribute("aria-current", "page");
  await expect(tabs.nth(0)).not.toHaveAttribute("aria-current", "page");
  expect(page.url()).toBe(`${PAGE_URL}#settings`);
  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);

  await tabs.nth(0).click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#state")).not.toHaveText("读取中");
  expect(page.url()).toBe(PAGE_URL);
  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
});

test("switching pages never reloads the document or flashes the home state", async ({ page }) => {
  await openPage(page, { status: RUNNING });
  await page.evaluate(() => {
    window.__sameDocument = true;
    window.__stateTexts = [];
    new MutationObserver(() => {
      window.__stateTexts.push(document.querySelector("#state").textContent);
    }).observe(document.querySelector("#state"), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  const meta = await page.locator("#meta").textContent();

  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await page.locator('.tab[data-page="home"]').click();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#meta")).toHaveText(meta);

  expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
  expect(await page.evaluate(() => window.__stateTexts)).not.toContain("读取中");
});

test("rapid nav taps settle on the last page with a single view left", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  const order = ["settings", "home", "settings", "home", "settings", "home", "settings"];
  await page.evaluate((ids) => {
    for (const id of ids) document.querySelector(`.tab[data-page="${id}"]`).click();
  }, order);

  await expect(page.locator("#view-settings")).toBeVisible();
  await expect.poll(() => visibleViews(page)).toEqual(["view-settings"]);
  expect(page.url()).toBe(`${PAGE_URL}#settings`);
  await expect(page.locator('.tab[data-page="settings"]')).toHaveAttribute("aria-current", "page");

  await page.locator('.tab[data-page="home"]').click();
  await expect.poll(() => visibleViews(page)).toEqual(["view-home"]);
});

test("leaving home pauses the status poll and coming back refreshes at once", async ({ page }) => {
  await page.clock.install();
  await openPage(page, { status: STOPPED });
  const statusReads = async () => (await calls(page)).filter((verb) => verb === "status").length;
  expect(await statusReads()).toBe(1);

  await page.locator('.tab[data-page="settings"]').click();
  await page.clock.fastForward(60000);
  expect(await statusReads()).toBe(1);

  await page.locator('.tab[data-page="home"]').click();
  await expect.poll(statusReads).toBe(2);
  await page.clock.fastForward(5000);
  await expect.poll(statusReads).toBe(3);
});

test("the system back key returns home from any page and leaves at home", async ({ page }) => {
  await openPage(page, { status: STOPPED });

  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  expect(page.url()).toBe(PAGE_URL);

  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#view-logs")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  expect(page.url()).toBe(PAGE_URL);

  // 首页没有我们压的历史项：再按一次返回键，WebView 自己退出。
  await page.goBack();
  await expect.poll(() => page.url()).not.toContain("index.html");
});

test("round trips through the nav never stack history under home", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  for (let round = 0; round < 3; round += 1) {
    await page.locator('.tab[data-page="settings"]').click();
    await expect(page.locator("#rowTheme")).toBeVisible();
    await page.locator('.tab[data-page="home"]').click();
    await expect(page.locator("#view-home")).toBeVisible();
  }
  await page.goBack();
  await expect.poll(() => page.url()).not.toContain("index.html");
});

test("a reload on a subpage keeps one back press per level", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await page.reload();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  expect(page.url()).toBe(PAGE_URL);
  await page.goBack();
  await expect.poll(() => page.url()).not.toContain("index.html");
});

test("a deep link opens its page and still backs out to home", async ({ page }) => {
  await open(page, { status: RUNNING }, `${PAGE_URL}#settings`);
  await expect(page.locator("#rowTheme")).toBeVisible();
  expect(await calls(page)).not.toContain("status");
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#state")).toHaveText("运行中");
});

test("the bottom nav is an icon-only floating pill with a fading highlight", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  const tabs = page.locator(".tab");
  await expect(tabs).toHaveCount(2);

  const shape = await tabs.nth(0).evaluate((node) => {
    const icon = node.querySelector("svg");
    return {
      text: node.textContent,
      icons: node.querySelectorAll("svg").length,
      paths: icon.querySelectorAll("path").length,
      data: icon.querySelector("path").getAttribute("d").length,
      viewBox: icon.getAttribute("viewBox"),
      fill: icon.getAttribute("fill"),
      stroke: icon.getAttribute("stroke"),
      strokeWidth: icon.getAttribute("stroke-width"),
    };
  });
  expect(shape.text).toBe("");
  expect(shape.icons).toBe(1);
  expect(shape.paths).toBeGreaterThan(0);
  expect(shape.data).toBeGreaterThan(0);
  expect(shape.viewBox).toBe("0 0 24 24");
  expect(shape.fill).toBe("none");
  expect(shape.stroke).toBe("currentColor");
  expect(shape.strokeWidth).toBe("2");

  const glyphs = await page.locator(".tab-icon").evaluateAll((nodes) =>
    nodes.map((node) => ({
      fill: getComputedStyle(node).fill,
      stroke: getComputedStyle(node).stroke,
      color: getComputedStyle(node.parentElement).color,
      shapes: node.querySelectorAll("path, circle").length,
    })),
  );
  expect(glyphs).toHaveLength(2);
  for (const glyph of glyphs) {
    expect(glyph.fill).toBe("none");
    expect(glyph.shapes).toBeGreaterThan(0);
    expect(glyph.stroke).toBe(glyph.color);
  }

  const rest = await tabs.nth(1).evaluate((node) => ({
    background: getComputedStyle(node).backgroundColor,
    duration: getComputedStyle(node).transitionDuration,
  }));
  expect(rest.duration).not.toBe("0s");

  await tabs.nth(1).click();
  const middle = await tabs.nth(1).evaluate((node) => {
    const item = node
      .getAnimations()
      .find((animation) => animation.transitionProperty === "background-color");
    if (!item) return null;
    item.currentTime = item.effect.getTiming().duration / 2;
    const color = getComputedStyle(node).backgroundColor;
    for (const animation of document.getAnimations()) animation.finish();
    return { color, settled: getComputedStyle(node).backgroundColor };
  });
  expect(middle).not.toBeNull();
  expect(middle.color).not.toBe(rest.background);
  expect(middle.color).not.toBe(middle.settled);
});

test("the tabbar floats above the page as an icon-only pill", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPage(page, { status: STOPPED });
  const bar = page.locator("#tabbar");
  await expect(bar).toBeVisible();
  const geometry = await bar.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return {
      position: getComputedStyle(node).position,
      width: box.width,
      left: box.left,
      right: box.right,
      bottom: box.bottom,
      viewport: { width: innerWidth, height: innerHeight },
      text: node.textContent,
    };
  });
  expect(geometry.position).toBe("fixed");
  expect(geometry.text).toBe("");
  expect(geometry.width).toBeLessThan(geometry.viewport.width);
  expect(geometry.left).toBeGreaterThan(0);
  expect(geometry.right).toBeLessThan(geometry.viewport.width);
  expect(geometry.bottom).toBeLessThan(geometry.viewport.height);
  await expect(bar.locator(".tab-icon")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "首页" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "设置" })).toHaveCount(1);
});

test("scrolled content clears the floating tabbar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 300 });
  await openPage(page, { status: RUNNING });

  async function contentBottom(view) {
    const box = await view.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      const last = node.lastElementChild.getBoundingClientRect();
      return { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, bottom: last.bottom };
    });
    expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
    return box.bottom;
  }

  const bar = await page.locator("#tabbar").boundingBox();
  expect(await contentBottom(page.locator("#view-home"))).toBeLessThanOrEqual(bar.y);

  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await settle(page);
  expect(await contentBottom(page.locator("#view-settings"))).toBeLessThanOrEqual(bar.y);
});

test("switching pushes the whole page sideways while the nav bar stays put", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  const barBefore = await page.locator("#tabbar").boundingBox();

  async function sample() {
    return page.evaluate(() => {
      const running = document.getAnimations();
      const names = running.map((item) => item.id).filter(Boolean).sort();
      for (const item of running) {
        item.pause();
        item.currentTime = item.effect.getTiming().duration / 2;
      }
      const views = [...document.querySelectorAll(".view")]
        .filter((view) => !view.hidden)
        .map((view) => {
          const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(view).transform);
          return { id: view.id, x: matrix ? Number(matrix[1].split(",")[4]) : 0 };
        });
      for (const item of running) item.finish();
      return { names, views };
    });
  }

  await page.locator('.tab[data-page="settings"]').click();
  const forward = await sample();
  expect(forward.names).toEqual(["view-in", "view-out"]);
  expect(forward.views.find((view) => view.id === "view-settings").x).toBeGreaterThan(0);
  expect(forward.views.find((view) => view.id === "view-home").x).toBeLessThan(0);
  await expect.poll(() => visibleViews(page)).toEqual(["view-settings"]);

  await page.locator('.tab[data-page="home"]').click();
  const backward = await sample();
  expect(backward.views.find((view) => view.id === "view-home").x).toBeLessThan(0);
  expect(backward.views.find((view) => view.id === "view-settings").x).toBeGreaterThan(0);
  await expect.poll(() => visibleViews(page)).toEqual(["view-home"]);

  const barAfter = await page.locator("#tabbar").boundingBox();
  expect(barAfter).toEqual(barBefore);
});

test("the log view keeps its own back link and no bottom nav", async ({ page }) => {
  await openLogs(page, { log: "sing-box started\n" });
  await expect(page.locator("#tabbar")).not.toBeVisible();
  await expect(page.locator("#btnBack")).toHaveAccessibleName("返回");
  await expect(page.locator(".tab")).toHaveCount(2);
});

// 松手点必须避开按钮：按下和松开落在同一个元素上就会合成一次 click，按钮真的
// 被点到了。松手点又得留在 dialog 矩形里，因为模态 backdrop 上的 click 会重定向到
// dialog 自身。
async function heldFrames(page, locator, release, duration = 220) {
  const rest = await locator.boundingBox();
  await page.mouse.move(rest.x + rest.width / 2, rest.y + rest.height / 2);
  await page.mouse.down();
  const frames = await locator.evaluate(
    (node, ms) =>
      new Promise((resolve) => {
        const seen = [];
        const start = performance.now();
        function tick() {
          const rect = node.getBoundingClientRect();
          seen.push({
            active: node.matches(":active"),
            transform: getComputedStyle(node).transform,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          });
          if (performance.now() - start < ms) requestAnimationFrame(tick);
          else resolve(seen);
        }
        requestAnimationFrame(tick);
      }),
    duration,
  );
  await page.mouse.move(release.x, release.y);
  await page.mouse.up();
  return { rest, frames };
}

async function expectNoPressShift(page, selector = "button", release = { x: 0, y: 0 }) {
  await settle(page);
  const buttons = page.locator(`${selector}:visible`);
  const count = await buttons.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index += 1) {
    const button = buttons.nth(index);
    const label = await button.evaluate((node) => node.id || node.textContent.trim());
    const { rest, frames } = await heldFrames(page, button, release);
    expect(frames.some((frame) => frame.active), `${label} was never pressed`).toBe(true);
    for (const frame of frames) {
      expect(frame.transform, `${label} while held`).toBe("none");
      expect(frame.width, `${label} width while held`).toBeCloseTo(rest.width, 1);
      expect(frame.height, `${label} height while held`).toBeCloseTo(rest.height, 1);
      expect(frame.x, `${label} x while held`).toBeCloseTo(rest.x, 1);
      expect(frame.y, `${label} y while held`).toBeCloseTo(rest.y, 1);
    }
  }
}

test("holding a button never changes its shape on any page", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  await expectNoPressShift(page);

  await page.locator('.tab[data-page="settings"]').click();
  await expect(page.locator("#rowTheme")).toBeVisible();
  await expectNoPressShift(page);

  await page.locator('.tab[data-page="home"]').click();
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#view-logs")).toBeVisible();
  await expectNoPressShift(page);

  await page.locator("#btnBack").click();
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator("#rowTheme").click();
  const dialog = page.locator("#themeDialog");
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  await expectNoPressShift(page, "#themeDialog button", { x: box.x + 4, y: box.y + 4 });
  await expect(dialog).toBeVisible();
});

function translateX(matrix) {
  const numbers = /matrix\(([^)]+)\)/.exec(matrix);
  return numbers ? Number(numbers[1].split(",")[4]) : 0;
}

function channels(color) {
  const numbers = /rgba?\(([^)]+)\)/.exec(color);
  return numbers ? numbers[1].split(",").slice(0, 3).map(Number) : [];
}

test("the amoled switch keeps its slide and repaint", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openSettings(page);

  const read = () =>
    page.evaluate(() => {
      const knob = document.querySelector("#rowAmoled .switch");
      return {
        knob: getComputedStyle(knob, "::after").transform,
        track: getComputedStyle(knob).backgroundColor,
      };
    });
  const rest = await read();

  await page.locator("#rowAmoled").click();
  const motion = await page.evaluate(() => {
    const knob = document.querySelector("#rowAmoled .switch");
    const own = () => document.getAnimations().filter((item) => item.effect.target === knob);
    const running = own().map((item) => ({
      property: item.transitionProperty,
      duration: item.effect.getTiming().duration,
    }));
    const sample = (property) => {
      const item = own().find((one) => one.transitionProperty === property);
      if (!item) return null;
      item.currentTime = item.effect.getTiming().duration / 2;
      return property === "transform"
        ? getComputedStyle(knob, "::after").transform
        : getComputedStyle(knob).backgroundColor;
    };
    const middle = { knob: sample("transform"), track: sample("background-color") };
    for (const item of own()) item.finish();
    return {
      running,
      middle,
      settled: {
        knob: getComputedStyle(knob, "::after").transform,
        track: getComputedStyle(knob).backgroundColor,
      },
    };
  });

  const properties = motion.running.map((item) => item.property).sort();
  expect(properties).toEqual(["background-color", "transform"]);
  for (const item of motion.running) expect(item.duration).toBeGreaterThan(0);

  expect(translateX(rest.knob)).toBe(0);
  expect(translateX(motion.middle.knob)).toBeGreaterThan(0);
  expect(translateX(motion.middle.knob)).toBeLessThan(18);
  expect(translateX(motion.settled.knob)).toBeCloseTo(18, 5);

  const from = channels(rest.track);
  const to = channels(motion.settled.track);
  const mid = channels(motion.middle.track);
  expect(to).toEqual([47, 129, 247]);
  for (let index = 0; index < 3; index += 1) {
    expect(mid[index]).toBeGreaterThan(Math.min(from[index], to[index]));
    expect(mid[index]).toBeLessThan(Math.max(from[index], to[index]));
  }
});

test("theme screenshots cover the three states", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await openSettings(page);
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("theme-light.png"), fullPage: true });
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="dark"]').click();
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("theme-dark.png"), fullPage: true });
  await page.locator("#rowAmoled").click();
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("theme-amoled.png"), fullPage: true });
});

test("log view screenshots cover the three states", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openLogs(page, { log: SAMPLE_LOG });
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("logs-dark.png"), fullPage: true });

  await page.locator("#btnBack").click();
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator("#rowAmoled").click();
  await page.locator('.tab[data-page="home"]').click();
  await page.locator("#btnOpenLogs").click();
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("logs-amoled.png"), fullPage: true });

  await page.locator("#btnBack").click();
  await page.locator('.tab[data-page="settings"]').click();
  await page.locator("#rowTheme").click();
  await page.locator('#themeOptions button[data-mode="light"]').click();
  await page.locator('.tab[data-page="home"]').click();
  await page.locator("#btnOpenLogs").click();
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("logs-light.png"), fullPage: true });
});

test("the busy log view is captured mid-spin", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openPage(page, { log: "sing-box started\n", delays: { "startup-log": 5000 } });
  await page.locator("#btnOpenLogs").click();
  await expect(page.locator("#btnRefresh")).toBeDisabled();
  await page.evaluate(() => {
    const spin = document.querySelector("#btnRefresh svg").getAnimations();
    for (const animation of document.getAnimations()) {
      if (!spin.includes(animation)) animation.finish();
    }
    for (const animation of spin) {
      animation.pause();
      animation.currentTime = 400;
    }
  });
  await page.screenshot({
    path: testInfo.outputPath("logs-busy.png"),
    fullPage: true,
    animations: "allow",
  });
});

test("the floating tabbar screenshot shows two lucide icons and no text", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await openPage(page, { status: RUNNING });
  await expect(page.locator("#state")).toHaveText("运行中");
  await expect(page.locator("#tabbar")).toHaveText("");
  await expect(page.locator(".tab-icon")).toHaveCount(2);
  await settle(page);
  await page.screenshot({ path: testInfo.outputPath("tabbar-home.png"), fullPage: true });
});

test("one manifest entry plus one view fragment is enough to add a page", async ({ page }) => {
  const dir = await mkdtemp(path.join(tmpdir(), "sb4ksu-extra-"));
  const site = await serve(dir);
  try {
    for (const name of WEBUI_FILES) {
      await copyFile(path.join(WEBROOT, name), path.join(dir, name));
    }
    const app = await readFile(path.join(dir, "app.js"), "utf8");
    await writeFile(
      path.join(dir, "app.js"),
      app.replace(
        "const PAGES = [",
        'const PAGES = [\n    { id: "extra", title: "额外", icon: "house", view: "view-extra" },',
      ),
    );
    const html = await readFile(path.join(dir, "index.html"), "utf8");
    await writeFile(
      path.join(dir, "index.html"),
      html.replace(
        "</main>",
        '  <section class="view" id="view-extra" hidden>\n' +
          '      <header class="title"><h1></h1></header>\n' +
          "    </section>\n  </main>",
      ),
    );

    await open(page, { status: STOPPED }, `${site.origin}/index.html`);
    const tabs = page.locator(".tab");
    await expect(tabs).toHaveCount(3);
    const extra = page.locator('.tab[data-page="extra"]');
    await expect(extra).toHaveAccessibleName("额外");

    await extra.click();
    await expect(page.locator("#view-extra")).toBeVisible();
    await expect(page.locator("#view-extra h1")).toHaveText("额外");
    await expect(extra).toHaveAttribute("aria-current", "page");
    await expect.poll(() => visibleViews(page)).toEqual(["view-extra"]);

    await page.locator('.tab[data-page="home"]').click();
    await expect.poll(() => visibleViews(page)).toEqual(["view-home"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
    const closed = new Promise((resolve) => site.server.close(resolve));
    site.server.closeAllConnections();
    await closed;
  }
});

async function openUpdate(page, config = {}) {
  await openSettings(page, config);
  await expect(page.locator("#updateValue")).toHaveText(config.update?.version ?? "1.14.7");
}

async function updateCalls(page) {
  return (await calls(page)).filter((verb) => verb.startsWith("update "));
}

async function confirmDialog(page, config = {}) {
  await openUpdate(page, config);
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateDialog")).toBeVisible();
  await expect(page.locator("#updateAction")).toHaveText("升级");
}

async function toasts(page) {
  return page.evaluate(() => window.__ksuToasts);
}

test("the update card sits under personalization and shows the installed version", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openUpdate(page);
  const cards = page.locator("#view-settings .card");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0).locator(".sheet-title")).toHaveText("个性化");
  await expect(cards.nth(1).locator(".sheet-title")).toHaveText("更新");
  await expect(page.locator("#rowUpdate .setting-label")).toHaveText("更新核心");
  const personal = await cards.nth(0).boundingBox();
  const update = await cards.nth(1).boundingBox();
  expect(update.y).toBeGreaterThanOrEqual(personal.y + personal.height);

  const chevron = page.locator("#rowUpdate svg");
  await expect(chevron).toHaveCount(1);
  await expect(chevron).toHaveAttribute("aria-hidden", "true");
  await expect(chevron).toHaveAttribute("viewBox", "0 0 24 24");
  await expect(chevron).toHaveAttribute("stroke", "currentColor");
  // 进设置页只读磁盘版本，不检查、不联网。
  expect(await updateCalls(page)).toEqual(["update version"]);
  await page.screenshot({ path: testInfo.outputPath("update-card.png"), fullPage: true });
});

test("opening home never runs an update command", async ({ page }) => {
  await openPage(page, { status: STOPPED });
  expect(await updateCalls(page)).toEqual([]);
});

test("a tap shows the checking state before the result", async ({ page }) => {
  await openUpdate(page, {
    update: { check: ["checking", "checking", "checking", "update-available"] },
  });
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("检查中…");
  await expect(page.locator("#rowUpdate")).toBeDisabled();
  await expect(page.locator("#rowUpdate")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await expect(page.locator("#rowUpdate")).toBeEnabled();
});

test("the first find only marks the row and toasts", async ({ page }) => {
  await openUpdate(page);
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await expect.poll(() => toasts(page)).toEqual(["有新版本可用"]);
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
});

test("the second tap opens the confirm dialog with both versions", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await confirmDialog(page);
  await expect(page.locator("#updateFrom")).toHaveText("1.14.7");
  await expect(page.locator("#updateTo")).toHaveText("1.14.8");
  await expect(page.locator("#updateDismiss")).toHaveText("取消");
  await expect(page.locator("#updateProgress")).not.toBeVisible();
  await expect(page.locator("#updateBanner")).not.toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("update-confirm.png"), fullPage: true });
});

test("cancelling keeps the row marked and closes the dialog", async ({ page }) => {
  await confirmDialog(page);
  await page.locator("#updateDismiss").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
});

test("confirming walks both progress phases and lands on success", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await confirmDialog(page, {
    update: { apply: ["downloading", "downloading", "installing", "installing", "updated"] },
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateStatus")).toHaveText("下载中");
  await expect(page.locator("#updateProgress")).toBeVisible();
  await expect(page.locator("#updateActions")).not.toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("update-progress.png"),
    fullPage: true,
    animations: "allow",
  });
  await expect(page.locator("#updateStatus")).toHaveText("更新中");
  await expect(page.locator("#updateStatus")).toHaveText("更新成功");
  await expect(page.locator("#updateProgress")).not.toBeVisible();
  await expect(page.locator("#updateTo")).toHaveText("1.14.8");
  await expect(page.locator("#updateFrom")).not.toBeVisible();
  await expect(page.locator("#updateArrow")).not.toBeVisible();
  await expect(page.locator("#updateAction")).toHaveText("完成");
  await page.screenshot({ path: testInfo.outputPath("update-success.png"), fullPage: true });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  await expect(page.locator("#updateValue")).toHaveText("1.14.8");
});

test("the progress dialog has no cancel and no background button", async ({ page }) => {
  await confirmDialog(page, {
    update: { apply: [...Array(8).fill("downloading"), "updated"] },
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateStatus")).toHaveText("下载中");
  await expect(page.locator("#updateDialog button:visible")).toHaveCount(0);
  await expect(page.locator("#updateDialog")).not.toContainText("后台运行");
  await page.keyboard.press("Escape");
  await expect(page.locator("#updateDialog")).toBeVisible();
  await expect(page.locator("#updateStatus")).toHaveText("更新成功", { timeout: 15000 });
});

test("an up to date check restores the version and toasts", async ({ page }) => {
  await openUpdate(page, { update: { check: ["checking", "up-to-date"] } });
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("1.14.7");
  await expect.poll(() => toasts(page)).toEqual(["已是最新版本"]);
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

test("a failed first check restores the version and toasts", async ({ page }) => {
  await openUpdate(page, { update: { check: ["checking", "check-failed"] } });
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("1.14.7");
  await expect.poll(() => toasts(page)).toEqual(["检查失败"]);
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

test("a failed recheck keeps the available mark", async ({ page }) => {
  await openUpdate(page, {
    update: { checks: [["checking", "update-available"], ["checking", "check-failed"]] },
  });
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await page.locator("#rowUpdate").click();
  await expect.poll(() => toasts(page)).toEqual(["有新版本可用", "检查失败"]);
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

test("a recheck that finds no update restores the version", async ({ page }) => {
  await openUpdate(page, {
    update: { checks: [["checking", "update-available"], ["checking", "up-to-date"]] },
  });
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("1.14.7");
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

const DOWNLOAD_ERROR = "wget: server returned error: HTTP/1.1 404 Not Found";

test("a download failure offers close only and keeps the core version", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await confirmDialog(page, {
    update: { apply: ["downloading", "download-failed"], error: DOWNLOAD_ERROR },
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateBanner")).toBeVisible();
  await expect(page.locator("#updateBannerText")).toHaveText("下载失败");
  await expect(page.locator("#updateError")).not.toBeVisible();
  await expect(page.locator("#updateAction")).not.toBeVisible();
  await expect(page.locator("#updateDismiss")).toHaveText("关闭");
  await expect(page.locator("#updateFrom")).toHaveText("1.14.7");
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await page.screenshot({ path: testInfo.outputPath("update-download-failed.png"), fullPage: true });
  await page.locator("#updateBannerToggle").click();
  await expect(page.locator("#updateBannerToggle")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#updateError")).toHaveText(DOWNLOAD_ERROR);
  await page.screenshot({
    path: testInfo.outputPath("update-download-failed-expanded.png"),
    fullPage: true,
  });
  await page.locator("#updateDismiss").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

const UPDATE_ERROR = "error=process-exited pid=4242";

async function updateFailure(page, config = {}) {
  await confirmDialog(page, {
    update: { apply: ["downloading", "installing", "update-failed"], error: UPDATE_ERROR, ...config },
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateBannerText")).toHaveText("更新失败");
}

test("an update failure offers a manual rollback and shows the new disk version", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await updateFailure(page);
  await expect(page.locator("#updateAction")).toHaveText("回滚旧核心");
  await expect(page.locator("#updateDismiss")).toHaveText("关闭");
  await expect(page.locator("#updateTo")).toHaveCSS("color", "rgb(248, 81, 73)");
  // 语义 A：磁盘已经是新版，当前版本就显示新版；弹框里仍留着更新前的旧版号。
  await expect(page.locator("#updateValue")).toHaveText("1.14.8");
  await expect(page.locator("#updateFrom")).toHaveText("1.14.7");
  await expect(page.locator("#updateTo")).toHaveText("1.14.8");
  await page.screenshot({ path: testInfo.outputPath("update-failed.png"), fullPage: true });
  await page.locator("#updateBannerToggle").click();
  await expect(page.locator("#updateError")).toHaveText(UPDATE_ERROR);
  await page.screenshot({
    path: testInfo.outputPath("update-failed-expanded.png"),
    fullPage: true,
  });
});

test("closing a failure dialog leaves no later rollback entry", async ({ page }) => {
  const available = ["checking", "update-available"];
  await updateFailure(page, {
    checks: [available, available, ["checking", "up-to-date"]],
  });
  await page.locator("#updateDismiss").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  await expect(page.locator("#view-settings")).not.toContainText("回滚");
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("1.14.8");
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  await expect(page.getByRole("button", { name: "回滚旧核心" })).toHaveCount(0);
});

test("rollback restores the old version and reports it", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await updateFailure(page, { rollback: ["rolling-back", "rolling-back", "rolled-back"] });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateStatus")).toHaveText("回滚中");
  await expect(page.locator("#updateProgress")).toBeVisible();
  await expect(page.locator("#updateStatus")).toHaveText("已回滚到 1.14.7");
  await expect(page.locator("#updateAction")).toHaveText("完成");
  await expect(page.locator("#updateBanner")).not.toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("update-rolled-back.png"), fullPage: true });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
});

test("a failed rollback offers close only", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await updateFailure(page, { rollback: ["rolling-back", "rollback-failed"] });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateStatus")).toHaveText("回滚失败");
  await expect(page.locator("#updateBannerText")).toHaveText("回滚失败");
  await expect(page.locator("#updateAction")).not.toBeVisible();
  await expect(page.locator("#updateDismiss")).toHaveText("关闭");
  await page.locator("#updateBannerToggle").click();
  await expect(page.locator("#updateError")).toHaveText(UPDATE_ERROR);
  await page.screenshot({
    path: testInfo.outputPath("update-rollback-failed-expanded.png"),
    fullPage: true,
  });
  await page.locator("#updateDismiss").click();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

test("a rollback that restores but cannot start shows the disk version", async ({ page }) => {
  const available = ["checking", "update-available"];
  await updateFailure(page, {
    rollback: ["rolling-back", "rollback-failed"],
    restored: true,
    checks: [available, available, ["checking", "up-to-date"]],
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateBannerText")).toHaveText("回滚失败");
  await expect(page.locator("#updateAction")).not.toBeVisible();
  await expect(page.locator("#updateDismiss")).toHaveText("关闭");
  // 语义 A：磁盘已经回到旧核心，行就不能再声称装着新版。
  await expect(page.locator("#updateValue")).toHaveText("有新版本可用");
  await page.locator("#updateDismiss").click();
  await page.locator("#rowUpdate").click();
  await expect(page.locator("#updateValue")).toHaveText("1.14.7");
});

test("a rejected launch still reports a failure instead of hanging", async ({ page }) => {
  await confirmDialog(page, { update: { failLaunch: "apply" } });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateBannerText")).toHaveText("下载失败");
  await page.locator("#updateBannerToggle").click();
  await expect(page.locator("#updateError")).toHaveText("error=busy");
  await expect(page.locator("#updateAction")).not.toBeVisible();
});

test("the error banner renders untrusted text as text", async ({ page }) => {
  const payload = '<img src=x onerror="window.__logXss = 1">error=process-exited';
  await confirmDialog(page, {
    update: { apply: ["downloading", "download-failed"], error: payload },
  });
  await page.locator("#updateAction").click();
  await expect(page.locator("#updateBannerText")).toHaveText("下载失败");
  await page.locator("#updateBannerToggle").click();
  await expect(page.locator("#updateError")).toHaveText(payload);
  await expect(page.locator("#updateError img")).toHaveCount(0);
  expect(await page.evaluate(() => window.__logXss)).toBe(0);
});

test("the update dialog reuses the card theme and the accent action", async ({ page }) => {
  await confirmDialog(page);
  const shape = await page.locator("#updateDialog").evaluate((node) => {
    const probe = document.createElement("span");
    document.body.append(probe);
    const themed = (name) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    const theme = { card: themed("--card"), line: themed("--line"), accent: themed("--accent") };
    probe.remove();
    const cs = getComputedStyle(node);
    const action = getComputedStyle(document.getElementById("updateAction"));
    const dismiss = getComputedStyle(document.getElementById("updateDismiss"));
    return {
      theme,
      background: cs.backgroundColor,
      border: cs.borderTopColor,
      radius: cs.borderRadius,
      actionColor: action.color,
      actionBackground: action.backgroundColor,
      dismissColor: dismiss.color,
    };
  });
  expect(shape.background).toBe(shape.theme.card);
  expect(shape.border).toBe(shape.theme.line);
  expect(shape.radius).toBe("12px");
  expect(shape.actionColor).toBe(shape.theme.accent);
  expect(shape.actionBackground).toBe(shape.theme.card);
  expect(shape.dismissColor).not.toBe(shape.theme.accent);
});

test("leaving settings closes a settled update dialog", async ({ page }) => {
  await confirmDialog(page);
  await page.goBack();
  await expect(page.locator("#view-home")).toBeVisible();
  await expect(page.locator("#updateDialog")).not.toBeVisible();
});

test("the update dialogs save light and dark screenshots", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const scheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await confirmDialog(page, {
      update: { apply: ["downloading", "installing", "update-failed"], error: UPDATE_ERROR },
    });
    await page.screenshot({
      path: testInfo.outputPath(`update-confirm-${scheme}.png`),
      fullPage: true,
    });
    await page.locator("#updateAction").click();
    await expect(page.locator("#updateBannerText")).toHaveText("更新失败");
    await page.locator("#updateBannerToggle").click();
    await expect(page.locator("#updateError")).toHaveText(UPDATE_ERROR);
    await page.screenshot({
      path: testInfo.outputPath(`update-failed-expanded-${scheme}.png`),
      fullPage: true,
    });
    await page.locator("#updateDismiss").click();
    await expect(page.locator("#updateDialog")).not.toBeVisible();
    await page.locator('.tab[data-page="home"]').click();
    await expect(page.locator("#view-home")).toBeVisible();
  }
});
