import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow } from "electron";

// Only check.swift launches this entry point, with a new profile per run.
const root = process.cwd();
const profile = join(root, "profile");
const marker = (name) => join(root, name);
const stop = () => app.exit(1);
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
app.on("render-process-gone", stop);
app.on("child-process-gone", stop);
setTimeout(stop, 35000).unref();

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
  if (!isolated()) return app.exit(2);
  win.show();
  win.focus();

  async function verify(step, active, focus, presses = 1, filtered = false) {
    const args = JSON.stringify([active, focus, presses, filtered]);
    for (let i = 0; i < 100; i++) {
      if (await web.executeJavaScript(`window.matchesPage(...${args})`)) break;
      if (i === 99) return stop();
      await pause(40);
    }
    if (!isolated() || !win.isFocused()) return app.exit(2);
    writeFileSync(marker(step), String(process.pid), { flag: "wx" });
    while (!existsSync(marker(step + ".ack"))) await pause(25);
    if (!isolated() || !win.isFocused()) return app.exit(2);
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
  win.close();
  app.quit();
}

run().catch(stop);
