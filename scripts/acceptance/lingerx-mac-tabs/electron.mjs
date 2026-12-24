import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Only check.swift launches this entry point, with a new profile per run.
// Plain Node supports --self-test for pure exit/guard classification tests.

export function classifyAckResult({ ackExists, focusedIsolated }) {
  if (!focusedIsolated || !ackExists) return "unverified";
  return "ok";
}

export function classifyTabHitTest({ hit, focusedIsolated }) {
  if (!focusedIsolated) return "unverified";
  if (!hit || typeof hit !== "object" || hit.reason === "env") {
    return "unverified";
  }
  if (
    hit.ok === true &&
    typeof hit.x === "number" &&
    typeof hit.y === "number"
  ) {
    return "click";
  }
  return "fail";
}

export function evaluateFocusedIsolation({
  destroyed,
  isolated,
  visible,
  minimized,
  focused,
}) {
  return (
    Boolean(!destroyed) &&
    Boolean(isolated) &&
    Boolean(visible) &&
    !minimized &&
    Boolean(focused)
  );
}

export function attachAppLifecycleHandlers({
  app,
  getState,
  markWindowClosed,
  onFail,
  onUnverified,
}) {
  app.on("render-process-gone", (_event, _webContents, details) => {
    const { intentionalClose, windowClosing, windowClosed } = getState();
    if (details?.reason === "clean-exit") {
      if (intentionalClose) return;
      if (windowClosing || windowClosed) {
        onUnverified();
        return;
      }
    }
    onFail();
  });
  app.on("child-process-gone", (_event, details) => {
    const { intentionalClose, windowClosing, windowClosed } = getState();
    if (details?.reason === "clean-exit") {
      if (intentionalClose) return;
      if (windowClosing || windowClosed) {
        onUnverified();
        return;
      }
    }
    onFail();
  });
  app.on("before-quit", (event) => {
    if (!getState().intentionalClose) {
      event?.preventDefault?.();
      onUnverified();
    }
  });
  // Electron emits window-all-closed with no event argument.
  app.on("window-all-closed", () => {
    markWindowClosed();
    if (!getState().intentionalClose) {
      onUnverified();
    }
  });
}

export function attachWindowLifecycleHandlers({
  win,
  getState,
  markWindowClosing,
  markWindowClosed,
  onUnverified,
}) {
  win.on("close", (event) => {
    markWindowClosing();
    if (!getState().intentionalClose) {
      event?.preventDefault?.();
      onUnverified();
    }
  });
  win.on("closed", () => {
    markWindowClosed();
    if (!getState().intentionalClose) {
      onUnverified();
    }
  });
}

function runSelfTests() {
  let passed = 0;

  // 1) Parent ack timeout and lost isolation must return unverified, never fail
  assert.equal(
    classifyAckResult({ ackExists: false, focusedIsolated: true }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyAckResult({ ackExists: false, focusedIsolated: false }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyAckResult({ ackExists: true, focusedIsolated: false }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyAckResult({ ackExists: true, focusedIsolated: true }),
    "ok",
  );
  passed++;

  // 2) Tab hit-test classification never reports environment failure as FAIL
  assert.equal(
    classifyTabHitTest({
      hit: { ok: false, reason: "occluded" },
      focusedIsolated: false,
    }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({
      hit: { ok: false, reason: "env" },
      focusedIsolated: true,
    }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({ hit: null, focusedIsolated: true }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({
      hit: { ok: true, x: 10, y: 20 },
      focusedIsolated: false,
    }),
    "unverified",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({
      hit: { ok: false, reason: "occluded" },
      focusedIsolated: true,
    }),
    "fail",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({
      hit: { ok: false, reason: "missing" },
      focusedIsolated: true,
    }),
    "fail",
  );
  passed++;
  assert.equal(
    classifyTabHitTest({
      hit: { ok: true, x: 42, y: 18 },
      focusedIsolated: true,
    }),
    "click",
  );
  passed++;

  // 3) focusedIsolation guard checks destroyed, isolated, visible, minimized, focused
  assert.equal(
    evaluateFocusedIsolation({
      destroyed: false,
      isolated: true,
      visible: true,
      minimized: false,
      focused: true,
    }),
    true,
  );
  passed++;
  for (const override of [
    { destroyed: true },
    { isolated: false },
    { visible: false },
    { minimized: true },
    { focused: false },
  ]) {
    assert.equal(
      evaluateFocusedIsolation({
        destroyed: false,
        isolated: true,
        visible: true,
        minimized: false,
        focused: true,
        ...override,
      }),
      false,
    );
    passed++;
  }

  // 4) Window close / window-all-closed / before-quit / process-gone exit classification
  const createHarness = () => {
    const fakeApp = new EventEmitter();
    const fakeWin = new EventEmitter();
    const state = {
      intentionalClose: false,
      windowClosing: false,
      windowClosed: false,
    };
    const outcomes = [];
    attachAppLifecycleHandlers({
      app: fakeApp,
      getState: () => state,
      markWindowClosed: () => {
        state.windowClosed = true;
      },
      onFail: () => outcomes.push("fail"),
      onUnverified: () => outcomes.push("unverified"),
    });
    attachWindowLifecycleHandlers({
      win: fakeWin,
      getState: () => state,
      markWindowClosing: () => {
        state.windowClosing = true;
      },
      markWindowClosed: () => {
        state.windowClosed = true;
      },
      onUnverified: () => outcomes.push("unverified"),
    });
    return { fakeApp, fakeWin, state, outcomes };
  };

  {
    const { fakeWin, state, outcomes } = createHarness();
    let prevented = false;
    fakeWin.emit("close", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(state.windowClosing, true);
    assert.deepEqual(outcomes, ["unverified"]);
    passed++;
  }
  {
    const { fakeWin, state, outcomes } = createHarness();
    state.intentionalClose = true;
    let prevented = false;
    fakeWin.emit("close", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.deepEqual(outcomes, []);
    passed++;
  }
  {
    const { fakeApp, state, outcomes } = createHarness();
    // Must not throw when Electron emits window-all-closed without an event arg.
    fakeApp.emit("window-all-closed");
    assert.equal(state.windowClosed, true);
    assert.deepEqual(outcomes, ["unverified"]);
    passed++;
  }
  {
    const { fakeApp, state, outcomes } = createHarness();
    state.intentionalClose = true;
    fakeApp.emit("window-all-closed");
    assert.deepEqual(outcomes, []);
    passed++;
  }
  {
    const { fakeApp, outcomes } = createHarness();
    let prevented = false;
    fakeApp.emit("before-quit", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.deepEqual(outcomes, ["unverified"]);
    passed++;
  }
  {
    const { fakeApp, state, outcomes } = createHarness();
    state.intentionalClose = true;
    let prevented = false;
    fakeApp.emit("before-quit", {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.deepEqual(outcomes, []);
    passed++;
  }
  {
    const { fakeApp, state, outcomes } = createHarness();
    state.windowClosing = true;
    fakeApp.emit("render-process-gone", {}, {}, { reason: "clean-exit" });
    fakeApp.emit("child-process-gone", {}, { reason: "clean-exit" });
    assert.deepEqual(outcomes, ["unverified", "unverified"]);
    passed++;
  }
  {
    const { fakeApp, outcomes } = createHarness();
    fakeApp.emit("render-process-gone", {}, {}, { reason: "crashed" });
    fakeApp.emit("child-process-gone", {}, { reason: "killed" });
    assert.deepEqual(outcomes, ["fail", "fail"]);
    passed++;
  }

  process.stdout.write(
    `Electron guard tests passed (${passed}). Electron NOT launched.\n`,
  );
}

if (
  !process.versions.electron &&
  process.argv.slice(2).length === 1 &&
  process.argv[2] === "--self-test"
) {
  runSelfTests();
} else if (process.versions.electron) {
  const { app, BrowserWindow } = await import("electron");

  const root = process.cwd();
  const profile = join(root, "profile");
  const marker = (name) => join(root, name);
  let exiting = false;
  let intentionalClose = false;
  let windowClosing = false;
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
  const getLifecycleState = () => ({
    intentionalClose,
    windowClosing,
    windowClosed,
  });

  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  attachAppLifecycleHandlers({
    app,
    getState: getLifecycleState,
    markWindowClosed: () => {
      windowClosed = true;
    },
    onFail: fail,
    onUnverified: unverified,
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
    if (exiting) return;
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
    attachWindowLifecycleHandlers({
      win,
      getState: getLifecycleState,
      markWindowClosing: () => {
        windowClosing = true;
      },
      markWindowClosed: () => {
        windowClosed = true;
      },
      onUnverified: unverified,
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
    try {
      await win.loadFile(marker("index.html"));
    } catch (error) {
      if (exiting || windowClosing || windowClosed || win.isDestroyed()) {
        return unverified();
      }
      throw error;
    }
    if (exiting) return;
    const renderer = web.getOSProcessId();
    function destroyed() {
      return (
        windowClosing || windowClosed || win.isDestroyed() || web.isDestroyed()
      );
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
    function safeWindowCheck(check, fallback = false) {
      try {
        return Boolean(check());
      } catch {
        return fallback;
      }
    }
    function focusedIsolation() {
      return evaluateFocusedIsolation({
        destroyed: destroyed(),
        isolated: isolated(),
        visible: safeWindowCheck(() => win.isVisible()),
        minimized: safeWindowCheck(() => win.isMinimized(), true),
        focused: safeWindowCheck(() => win.isFocused()),
      });
    }
    win.show();
    win.focus();

    async function waitForFocusedIsolation() {
      for (let i = 0; i < 80; i++) {
        if (exiting) return false;
        if (focusedIsolation()) return true;
        await pause(25);
      }
      return false;
    }
    if (!(await waitForFocusedIsolation())) return unverified();

    async function verify(step, active, focus, clicks, filtered = false) {
      if (exiting) return false;
      const args = JSON.stringify([active, focus, clicks, filtered]);
      if (!focusedIsolation()) {
        unverified();
        return false;
      }
      let matched = false;
      for (let i = 0; i < 100; i++) {
        if (exiting) return false;
        if (!focusedIsolation()) {
          unverified();
          return false;
        }
        try {
          matched = await web.executeJavaScript(
            `window.matchesPage(...${args})`,
          );
        } catch (error) {
          if (exiting || destroyed() || !focusedIsolation()) {
            unverified();
            return false;
          }
          throw error;
        }
        if (matched) break;
        // null means the renderer hasn't received the click yet. Never
        // poll away a mismatch after a repeat or at the settled checkpoint.
        if (
          i === 99 ||
          (matched === false && /^(repeat|settled)-/.test(step))
        ) {
          if (!focusedIsolation()) {
            unverified();
            return false;
          }
          fail();
          return false;
        }
        await pause(40);
      }
      if (exiting || !matched || !focusedIsolation()) {
        unverified();
        return false;
      }
      const receipt = marker(step);
      const temporary = marker(`${step}.${process.pid}.tmp`);
      writeFileSync(temporary, String(process.pid), { flag: "wx" });
      renameSync(temporary, receipt);
      for (let i = 0; i < 480; i++) {
        if (exiting) return false;
        if (existsSync(marker(step + ".ack"))) break;
        if (!focusedIsolation()) {
          unverified();
          return false;
        }
        await pause(25);
      }
      if (exiting) return false;
      const ackOutcome = classifyAckResult({
        ackExists: existsSync(marker(step + ".ack")),
        focusedIsolated: focusedIsolation(),
      });
      if (ackOutcome !== "ok") {
        unverified();
        return false;
      }
      return true;
    }

    // Input is delivered solely to this WebContents. Never post OS-wide keys.
    function key(keyCode, modifiers = []) {
      if (exiting) return false;
      if (!focusedIsolation()) {
        unverified();
        return false;
      }
      try {
        web.sendInputEvent({ type: "keyDown", keyCode, modifiers });
        if (keyCode === "Enter" || keyCode === "Space") {
          if (!focusedIsolation()) {
            unverified();
            return false;
          }
          web.sendInputEvent({
            type: "char",
            keyCode: keyCode === "Enter" ? "\r" : " ",
          });
        }
        if (!focusedIsolation()) {
          unverified();
          return false;
        }
        web.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        return true;
      } catch (error) {
        if (exiting || destroyed() || !focusedIsolation()) {
          unverified();
          return false;
        }
        throw error;
      }
    }
    async function clickTab(id) {
      if (exiting) return false;
      if (!focusedIsolation()) {
        unverified();
        return false;
      }
      let hit;
      try {
        hit = await web.executeJavaScript(`(() => {
          if (document.visibilityState !== "visible" || !document.hasFocus()) {
            return { ok: false, reason: "env" };
          }
          if (window.innerWidth <= 0 || window.innerHeight <= 0) {
            return { ok: false, reason: "env" };
          }
          const tab = document.querySelector('[role=group] > button[data-testid=data-migration-tab-${id}]');
          if (!tab) return { ok: false, reason: "missing" };
          const rect = tab.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) {
            return { ok: false, reason: "not-visible" };
          }
          const x = Math.floor(rect.x + rect.width / 2);
          const y = Math.floor(rect.y + rect.height / 2);
          if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
            return { ok: false, reason: "out-of-viewport" };
          }
          const target = document.elementFromPoint(x, y);
          return target && tab.contains(target)
            ? { ok: true, x, y }
            : { ok: false, reason: "occluded" };
        })()`);
      } catch (error) {
        if (exiting || destroyed() || !focusedIsolation()) {
          unverified();
          return false;
        }
        throw error;
      }
      if (exiting) return false;
      const hitOutcome = classifyTabHitTest({
        hit,
        focusedIsolated: focusedIsolation(),
      });
      if (hitOutcome === "unverified") {
        unverified();
        return false;
      }
      if (hitOutcome !== "click") {
        fail();
        return false;
      }
      try {
        for (const type of ["mouseDown", "mouseUp"]) {
          if (!focusedIsolation()) {
            unverified();
            return false;
          }
          web.sendInputEvent({
            type,
            x: hit.x,
            y: hit.y,
            button: "left",
            clickCount: 1,
          });
        }
        return true;
      } catch (error) {
        if (exiting || destroyed() || !focusedIsolation()) {
          unverified();
          return false;
        }
        throw error;
      }
    }
    if (!(await verify("initial", "export", "", 0))) return;
    if (!(await verify("AXPress-Control", "export", "control", 0))) return;
    if (!key("Tab")) return;
    if (!key("Tab")) return;
    if (!(await verify("Tab", "export", "import", 0))) return;
    if (!key("Enter")) return;
    if (!(await verify("Enter", "import", "import", 1))) return;
    if (!key("Tab", ["shift"])) return;
    if (!(await verify("Shift-Tab", "import", "export", 1))) return;
    if (!key("Space")) return;
    if (!(await verify("Space", "export", "export", 2))) return;

    if (!focusedIsolation()) return unverified();
    try {
      await web.executeJavaScript(
        'document.querySelector("[data-testid=export-agent-search]").focus()',
      );
      if (!focusedIsolation()) return unverified();
      await web.insertText("zz-no-match");
    } catch (error) {
      if (exiting || destroyed() || !focusedIsolation()) return unverified();
      throw error;
    }
    if (!focusedIsolation()) return unverified();
    if (!(await verify("filtered", "export", "search", 2, true))) return;
    if (!key("Escape")) return;
    if (!(await verify("restored", "export", "search", 2))) return;
    if (!(await verify("AXPress-Import", "import", "import", 3))) return;
    if (!(await verify("repeat-Import", "import", "import", 4))) return;
    await pause(500);
    if (!(await verify("settled-Import", "import", "import", 4))) return;
    if (!(await verify("AXPress-Export", "export", "export", 5))) return;
    if (!(await verify("repeat-Export", "export", "export", 6))) return;
    await pause(500);
    if (!(await verify("settled-Export", "export", "export", 6))) return;
    if (!(await clickTab("import"))) return;
    if (!(await verify("click-Import", "import", "import", 7))) return;
    if (!(await clickTab("export"))) return;
    if (!(await verify("click-Export", "export", "export", 8))) return;
    if (exiting || !focusedIsolation()) return unverified();
    intentionalClose = true;
    win.close();
    app.quit();
  }

  run().catch(() => {
    if (!exiting) fail();
  });
} else {
  process.exit(2);
}
