import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow } from "electron";

// Only check.swift launches this entry point, with a new profile per run.
const root = process.cwd();
const profile = join(root, "profile");
const marker = (name) => join(root, name);
let exiting = false;
let intentionalClose = false;
let windowClosed = false;
const fail = () => {
  if (!exiting) {
    exiting = true;
    app.exit(1);
  }
};
const unverified = () => {
  if (!exiting) {
    exiting = true;
    app.exit(2);
  }
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
app.on("render-process-gone", (_event, _webContents, details) => {
  if (!(intentionalClose && details?.reason === "clean-exit")) fail();
});
app.on("child-process-gone", (_event, details) => {
  if (!(intentionalClose && details?.reason === "clean-exit")) fail();
});
app.on("before-quit", (event) => {
  if (!intentionalClose) {
    event.preventDefault();
    unverified();
  }
});
app.on("window-all-closed", (event) => {
  if (!intentionalClose) {
    event.preventDefault();
    unverified();
  }
});
setTimeout(unverified, 35000).unref();

async function run() {
  if (
    process.env.HOME !== root ||
    process.env.CFFIXED_USER_HOME !== root ||
    app.commandLine.getSwitchValue("user-data-dir") !== profile ||
    !app.commandLine.hasSwitch("enable-sandbox") ||
    app.commandLine.hasSwitch("no-sandbox")
  )
    return unverified();
  app.enableSandbox();
  app.setPath("appData", profile);
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.setPath("crashDumps", profile);
  app.setAppLogsPath(join(profile, "logs"));
  await app.whenReady();
  const win = new BrowserWindow({
    width: 1050,
    height: 760,
    show: false,
    webPreferences: {
      partition: "migration-probe",
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  const web = win.webContents;
  win.on("closed", () => {
    windowClosed = true;
    if (!intentionalClose) unverified();
  });
  const allowed = ["index.html", "fixture.js"].map(
    (file) => pathToFileURL(marker(file)).href,
  );
  web.session.webRequest.onBeforeRequest(({ url }, reply) =>
    reply({ cancel: !allowed.includes(url) }),
  );
  web.session.setPermissionRequestHandler((_web, _permission, reply) =>
    reply(false),
  );
  web.session.setPermissionCheckHandler(() => false);
  web.session.on("will-download", (event) => event.preventDefault());
  web.setWindowOpenHandler(() => ({ action: "deny" }));
  web.on("will-navigate", (event) => event.preventDefault());
  await win.loadFile(marker("index.html"));
  const renderer = web.getOSProcessId();
  function destroyed() {
    return windowClosed || win.isDestroyed() || web.isDestroyed();
  }
  function isolated() {
    if (destroyed()) return false;
    try {
      return (
        app.getPath("userData") === profile &&
        app.getPath("sessionData") === profile &&
        !web.session.isPersistent() &&
        web.getURL() === allowed[0] &&
        web.getOSProcessId() === renderer &&
        BrowserWindow.getAllWindows().length === 1 &&
        app
          .getAppMetrics()
          .some(
            (p) =>
              p.pid === renderer && p.type === "Tab" && p.sandboxed === true,
          )
      );
    } catch {
      return false;
    }
  }
  function focusedIsolation() {
    try {
      return !destroyed() && isolated() && win.isFocused();
    } catch {
      return false;
    }
  }
  win.show();
  win.focus();

  async function waitForFocusedIsolation() {
    for (let i = 0; i < 80; i++) {
      if (focusedIsolation()) return true;
      await pause(25);
    }
    return false;
  }
  if (!(await waitForFocusedIsolation())) return unverified();

  async function verify(step, active, focus, presses = 1, filtered = false) {
    const args = JSON.stringify([active, focus, presses, filtered]);
    if (!focusedIsolation()) return unverified();
    let matched = false;
    for (let i = 0; i < 100; i++) {
      if (!focusedIsolation()) return unverified();
      try {
        matched = await web.executeJavaScript(`window.matchesPage(...${args})`);
      } catch (error) {
        if (destroyed()) return unverified();
        throw error;
      }
      if (matched) break;
      if (i === 99) {
        if (!focusedIsolation()) return unverified();
        return fail();
      }
      await pause(40);
    }
    if (!matched || !focusedIsolation()) return unverified();
    const receipt = marker(step);
    const temporary = marker(`${step}.${process.pid}.tmp`);
    writeFileSync(temporary, String(process.pid), { flag: "wx" });
    renameSync(temporary, receipt);
    for (let i = 0; i < 480; i++) {
      if (existsSync(marker(step + ".ack"))) break;
      if (!focusedIsolation()) return unverified();
      await pause(25);
    }
    if (!focusedIsolation()) return unverified();
    if (!existsSync(marker(step + ".ack"))) return fail();
  }

  // Input is delivered solely to this WebContents. Never post OS-wide keys.
  function key(keyCode, modifiers = []) {
    if (!focusedIsolation()) return unverified();
    try {
      web.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      if (keyCode === "Enter" || keyCode === "Space") {
        web.sendInputEvent({
          type: "char",
          keyCode: keyCode === "Enter" ? "\r" : " ",
        });
      }
      web.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    } catch (error) {
      if (destroyed()) return unverified();
      throw error;
    }
  }
  async function clickTab(id) {
    if (!focusedIsolation()) return unverified();
    let point;
    try {
      point = await web.executeJavaScript(`(() => {
        const tab = document.querySelector('button[role=tab][data-testid=data-migration-tab-${id}]');
        const rect = tab.getBoundingClientRect();
        const x = Math.floor(rect.x + rect.width / 2);
        const y = Math.floor(rect.y + rect.height / 2);
        return tab.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
      })()`);
    } catch (error) {
      if (destroyed()) return unverified();
      throw error;
    }
    if (!point) throw new Error("Tab not hit-testable");
    try {
      for (const type of ["mouseDown", "mouseUp"]) {
        if (!focusedIsolation()) return unverified();
        web.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
      }
    } catch (error) {
      if (destroyed()) return unverified();
      throw error;
    }
  }
  await verify("initial", "export", "", 0);
  await verify("AXPress-Control", "export", "control");
  key("Tab");
  key("Tab");
  await verify("Tab", "export", "import");
  key("Enter");
  await verify("Enter", "import", "import");
  key("Tab", ["shift"]);
  await verify("Shift-Tab", "import", "export");
  key("Space");
  await verify("Space", "export", "export");

  if (!focusedIsolation()) return unverified();
  try {
    await web.executeJavaScript(
      'document.querySelector("[data-testid=export-agent-search]").focus()',
    );
    if (!focusedIsolation()) return unverified();
    await web.insertText("zz-no-match");
  } catch (error) {
    if (destroyed()) return unverified();
    throw error;
  }
  if (!focusedIsolation()) return unverified();
  await verify("filtered", "export", "search", 1, true);
  key("Escape");
  await verify("restored", "export", "search");
  await verify("AXPress-Import", "import", "import");
  await clickTab("export");
  await verify("click-Export", "export", "export");
  await clickTab("import");
  await verify("click-Import", "import", "import");
  intentionalClose = true;
  win.close();
  app.quit();
}

run().catch(fail);
