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
  if (details?.reason !== "clean-exit") fail();
});
app.on("child-process-gone", (_event, details) => {
  if (details?.reason !== "clean-exit") fail();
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
    return app.exit(2);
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
  function isolated() {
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
          (p) => p.pid === renderer && p.type === "Tab" && p.sandboxed === true,
        )
    );
  }
  win.show();
  win.focus();

  async function waitForFocusedIsolation() {
    for (let i = 0; i < 80; i++) {
      if (isolated() && win.isFocused()) return true;
      await pause(25);
    }
    return false;
  }
  if (!(await waitForFocusedIsolation())) return unverified();

  async function verify(step, active, focus, presses = 1, filtered = false) {
    const args = JSON.stringify([active, focus, presses, filtered]);
    if (!isolated() || !win.isFocused()) return unverified();
    for (let i = 0; i < 100; i++) {
      if (await web.executeJavaScript(`window.matchesPage(...${args})`)) break;
      if (i === 99) return fail();
      await pause(40);
    }
    if (!isolated() || !win.isFocused()) return unverified();
    const receipt = marker(step);
    const temporary = marker(`${step}.${process.pid}.tmp`);
    writeFileSync(temporary, String(process.pid), { flag: "wx" });
    renameSync(temporary, receipt);
    for (let i = 0; i < 480; i++) {
      if (existsSync(marker(step + ".ack"))) break;
      if (!isolated() || !win.isFocused()) return unverified();
      await pause(25);
    }
    if (!existsSync(marker(step + ".ack"))) return fail();
    if (!isolated() || !win.isFocused()) return unverified();
  }

  // Input is delivered solely to this WebContents. Never post OS-wide keys.
  function key(keyCode, modifiers = []) {
    web.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (keyCode === "Enter" || keyCode === "Space") {
      web.sendInputEvent({
        type: "char",
        keyCode: keyCode === "Enter" ? "\r" : " ",
      });
    }
    web.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  }
  async function clickTab(id) {
    const point = await web.executeJavaScript(`(() => {
      const tab = document.querySelector('button[role=tab][data-testid=data-migration-tab-${id}]');
      const rect = tab.getBoundingClientRect();
      const x = Math.floor(rect.x + rect.width / 2);
      const y = Math.floor(rect.y + rect.height / 2);
      return tab.contains(document.elementFromPoint(x, y)) ? {x, y} : null;
    })()`);
    if (!point) throw new Error("Tab not hit-testable");
    for (const type of ["mouseDown", "mouseUp"]) {
      web.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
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

  await web.executeJavaScript(
    'document.querySelector("[data-testid=export-agent-search]").focus()',
  );
  await web.insertText("zz-no-match");
  await verify("filtered", "export", "search", 1, true);
  key("Escape");
  await verify("restored", "export", "search");
  await verify("AXPress-Import", "import", "import");
  await clickTab("export");
  await verify("click-Export", "export", "export");
  await clickTab("import");
  await verify("click-Import", "import", "import");
  exiting = true;
  win.close();
  app.quit();
}

run().catch(fail);
