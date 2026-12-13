import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cmdClose,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  parseCliArgs,
  parseDurationMs,
  probeSession,
  startSessionServer,
} from "../.agents/skills/verify/scripts/playwright-browser-session.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const harnessDir = path.join(repoRoot, ".agents/skills/verify/scripts");
const sessionScriptUrl = pathToFileURL(
  path.join(harnessDir, "playwright-browser-session.mjs"),
).href;

function run(scriptName: string, args: string[]) {
  return spawnSync(
    process.execPath,
    [path.join(harnessDir, scriptName), ...args],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    },
  );
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  intervalMs = 20,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface StubBrowserOptions {
  closeBrowser?: () => Promise<void>;
  closeContext?: () => Promise<void>;
  browserProcess?: ChildProcess | null;
}

function createStubBrowser(options: StubBrowserOptions = {}) {
  const closeContext = vi.fn(options.closeContext ?? (async () => undefined));
  const closeBrowser = vi.fn(options.closeBrowser ?? (async () => undefined));
  const page = {
    url: () => "http://127.0.0.1:3000/rooms/test",
  };
  const context = {
    newPage: async () => page,
    close: closeContext,
  };
  const browser = {
    newContext: async () => context,
    close: closeBrowser,
    process: () => options.browserProcess ?? null,
    on: vi.fn(),
    off: vi.fn(),
  };
  return { browser, context, page, closeContext, closeBrowser };
}

interface ActiveCleanup {
  tempDirs: string[];
  shutdowns: Array<() => Promise<void>>;
  children: ChildProcess[];
}

const cleanup: ActiveCleanup = {
  tempDirs: [],
  shutdowns: [],
  children: [],
};

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-pw-session-test-"));
  cleanup.tempDirs.push(dir);
  return dir;
}

function trackChild(child: ChildProcess) {
  cleanup.children.push(child);
  return child;
}

function spawnStubDaemonProcess(options: {
  stateFile: string;
  idleTtlMs: number;
  watchdogIntervalMs: number;
  scriptPath?: string;
}) {
  const script = `
    import { startSessionServer } from ${JSON.stringify(sessionScriptUrl)};
    await startSessionServer({
      stateFile: ${JSON.stringify(options.stateFile)},
      idleTtlMs: ${JSON.stringify(options.idleTtlMs)},
      watchdogIntervalMs: ${JSON.stringify(options.watchdogIntervalMs)},
      ${options.scriptPath ? `scriptPath: ${JSON.stringify(options.scriptPath)},` : ""}
      launchBrowser: async () => ({
        newContext: async () => ({
          newPage: async () => ({ url: () => "about:blank" }),
          close: async () => undefined,
        }),
        close: async () => undefined,
        process: () => null,
      }),
      runCommand: async (_page, args) => args.join(" "),
    });
  `;
  return trackChild(
    spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }),
  );
}

afterEach(async () => {
  while (cleanup.shutdowns.length > 0) {
    const fn = cleanup.shutdowns.pop();
    await fn?.().catch(() => undefined);
  }
  while (cleanup.children.length > 0) {
    const child = cleanup.children.pop();
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  while (cleanup.tempDirs.length > 0) {
    const dir = cleanup.tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("verify skill harness", () => {
  it("verify-linger.mjs --help exits 0 and lists the isolated-stack commands", () => {
    const res = run("verify-linger.mjs", ["--help"]);
    expect(res.status).toBe(0);
    for (const command of [
      "up",
      "doctor",
      "sign-in",
      "browser",
      "api",
      "sql",
      "computer",
      "down",
    ]) {
      expect(res.stdout).toContain(command);
    }
  });

  it("verify-linger.mjs doctor without --run-id exits 2", () => {
    const res = run("verify-linger.mjs", ["doctor"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("doctor requires --run-id");
  });

  it("playwright-browser-session.mjs --help exits 0", () => {
    const res = run("playwright-browser-session.mjs", ["--help"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage: playwright-browser-session.mjs");
    expect(res.stdout).toContain("serve");
    expect(res.stdout).toContain("exec");
    expect(res.stdout).toContain("close");
    expect(res.stdout).toContain("--idle-ttl-ms");
    expect(res.stdout).toContain("--watchdog-interval-ms");
  });

  it("playwright-browser-session.mjs rejects an unknown command", () => {
    const res = run("playwright-browser-session.mjs", ["nope"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Unknown command");
  });

  it("playwright-browser-session.mjs requires --state-file for serve and close", () => {
    const serveRes = run("playwright-browser-session.mjs", ["serve"]);
    expect(serveRes.status).toBe(2);
    expect(serveRes.stderr).toContain("serve requires --state-file");

    const closeRes = run("playwright-browser-session.mjs", ["close"]);
    expect(closeRes.status).toBe(2);
    expect(closeRes.stderr).toContain("close requires --state-file");
  });
});

describe("playwright-browser-session daemon lifecycle", () => {
  it("parses idle TTL and watchdog intervals safely from CLI flags and env", () => {
    expect(DEFAULT_IDLE_TTL_MS).toBe(15 * 60 * 1000);
    expect(DEFAULT_WATCHDOG_INTERVAL_MS).toBe(15_000);

    // Invalid, empty, and negative values fall back instead of disabling TTL.
    expect(parseDurationMs(undefined, DEFAULT_IDLE_TTL_MS)).toBe(
      DEFAULT_IDLE_TTL_MS,
    );
    expect(parseDurationMs("", DEFAULT_IDLE_TTL_MS)).toBe(DEFAULT_IDLE_TTL_MS);
    expect(parseDurationMs("   ", DEFAULT_IDLE_TTL_MS)).toBe(
      DEFAULT_IDLE_TTL_MS,
    );
    expect(parseDurationMs("-500", DEFAULT_IDLE_TTL_MS)).toBe(
      DEFAULT_IDLE_TTL_MS,
    );
    expect(parseDurationMs("NaN", DEFAULT_IDLE_TTL_MS)).toBe(
      DEFAULT_IDLE_TTL_MS,
    );
    expect(parseDurationMs("Infinity", DEFAULT_IDLE_TTL_MS)).toBe(
      DEFAULT_IDLE_TTL_MS,
    );
    // Explicit 0 disables only when requested; huge numbers clamp to 32-bit timer max.
    expect(parseDurationMs("0", DEFAULT_IDLE_TTL_MS)).toBe(0);
    expect(parseDurationMs("999999999999", DEFAULT_IDLE_TTL_MS)).toBe(
      2_147_483_647,
    );

    const fromEnv = parseCliArgs(["serve", "--state-file", "/tmp/s.json"], {
      PLAYWRIGHT_SESSION_IDLE_TTL_MS: "45000",
      PLAYWRIGHT_SESSION_WATCHDOG_INTERVAL_MS: "5000",
    });
    expect(fromEnv.idleTtlMs).toBe(45_000);
    expect(fromEnv.watchdogIntervalMs).toBe(5_000);

    const fromFlags = parseCliArgs(
      [
        "serve",
        "--state-file=/tmp/s.json",
        "--idle-ttl-ms",
        "1200",
        "--watchdog-interval-ms=250",
      ],
      {
        PLAYWRIGHT_SESSION_IDLE_TTL_MS: "45000",
        PLAYWRIGHT_SESSION_WATCHDOG_INTERVAL_MS: "5000",
      },
    );
    expect(fromFlags.stateFile).toBe("/tmp/s.json");
    expect(fromFlags.idleTtlMs).toBe(1_200);
    expect(fromFlags.watchdogIntervalMs).toBe(250);
  });

  it("auto-shuts down after idle TTL expires and does not let /healthz reset TTL", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const stub = createStubBrowser();
    const logs: string[] = [];
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 250,
      watchdogIntervalMs: 0,
      launchBrowser: async () => stub.browser,
      log: (msg: string) => logs.push(msg),
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    expect(existsSync(stateFile)).toBe(true);

    // Passive /healthz probes report remaining idle time without resetting the timer.
    const probe1 = await fetch(`http://127.0.0.1:${session.port}/healthz`);
    expect(probe1.status).toBe(200);
    const body1 = (await probe1.json()) as {
      ok: boolean;
      pid: number;
      url: string;
      idle_ttl_ms: number;
      idle_remaining_ms: number;
    };
    expect(body1.ok).toBe(true);
    expect(body1.pid).toBe(process.pid);
    expect(body1.idle_ttl_ms).toBe(250);
    expect(body1.idle_remaining_ms).toBeLessThanOrEqual(250);

    await sleep(120);
    const probe2 = await fetch(`http://127.0.0.1:${session.port}/healthz`);
    if (probe2.ok) {
      const body2 = (await probe2.json()) as { idle_remaining_ms: number };
      expect(body2.idle_remaining_ms).toBeLessThan(body1.idle_remaining_ms);
    }

    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([{ code: 0, reason: "idle TTL expired" }]);
    expect(logs.some((line) => line.includes("idle TTL expired"))).toBe(true);
    expect(stub.closeContext).toHaveBeenCalledTimes(1);
    expect(stub.closeBrowser).toHaveBeenCalledTimes(1);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("resets idle TTL on active /cmd requests and never fires mid-command", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const stub = createStubBrowser();
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 250,
      watchdogIntervalMs: 0,
      launchBrowser: async () => stub.browser,
      runCommand: async (_page: unknown, args: string[]) => {
        if (args[0] === "slow") {
          await sleep(350);
          return "slow-complete";
        }
        return `ran:${args.join(" ")}`;
      },
      log: () => undefined,
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    const sendCmd = async (args: string[]) => {
      const res = await fetch(`http://127.0.0.1:${session.port}/cmd`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ args }),
      });
      return {
        status: res.status,
        body: (await res.json()) as { ok: boolean; stdout?: string },
      };
    };

    // Keep daemon alive past the initial 250ms window with periodic commands.
    await sleep(130);
    expect(await sendCmd(["ping", "1"])).toEqual({
      status: 200,
      body: { ok: true, stdout: "ran:ping 1" },
    });
    await sleep(160);
    expect(exits).toHaveLength(0);
    expect(await sendCmd(["ping", "2"])).toEqual({
      status: 200,
      body: { ok: true, stdout: "ran:ping 2" },
    });

    // A command taking 350ms (> 250ms TTL) must finish cleanly without mid-command shutdown.
    const slowPromise = sendCmd(["slow"]);
    await sleep(270);
    expect(exits).toHaveLength(0);
    const midHealth = (await (
      await fetch(`http://127.0.0.1:${session.port}/healthz`)
    ).json()) as { ok: boolean; idle_remaining_ms: number };
    expect(midHealth.ok).toBe(true);
    expect(midHealth.idle_remaining_ms).toBe(250);

    expect(await slowPromise).toEqual({
      status: 200,
      body: { ok: true, stdout: "slow-complete" },
    });
    expect(exits).toHaveLength(0);

    // Once idle after the slow command completes, TTL expires cleanly.
    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([{ code: 0, reason: "idle TTL expired" }]);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("shuts down via watchdog when stateFile is deleted", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const stub = createStubBrowser();
    const logs: string[] = [];
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 30,
      launchBrowser: async () => stub.browser,
      log: (msg: string) => logs.push(msg),
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    await rm(stateFile);
    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([{ code: 0, reason: "state file missing" }]);
    expect(logs.some((line) => line.includes("state file missing"))).toBe(true);
    expect(stub.closeBrowser).toHaveBeenCalledTimes(1);
  });

  it("shuts down via watchdog when stateFile PID changes without deleting new owner file", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const stub = createStubBrowser();
    const logs: string[] = [];
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 30,
      launchBrowser: async () => stub.browser,
      log: (msg: string) => logs.push(msg),
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    const replacement = {
      pid: process.pid + 99_999,
      port: 54_321,
      token: "new-daemon-token",
    };
    await writeFile(stateFile, JSON.stringify(replacement, null, 2));

    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([
      { code: 0, reason: "state file ownership changed" },
    ]);
    expect(
      logs.some((line) => line.includes("state file ownership changed")),
    ).toBe(true);
    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual(replacement);
  });

  it("shuts down via watchdog when the script/worktree path disappears", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const fakeScriptPath = path.join(dir, "playwright-browser-session.mjs");
    await writeFile(fakeScriptPath, "// stub worktree script\n");

    const stub = createStubBrowser();
    const logs: string[] = [];
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      scriptPath: fakeScriptPath,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 30,
      launchBrowser: async () => stub.browser,
      log: (msg: string) => logs.push(msg),
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    await rm(fakeScriptPath);
    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([{ code: 0, reason: "script path missing" }]);
    expect(logs.some((line) => line.includes("script path missing"))).toBe(
      true,
    );
    expect(existsSync(stateFile)).toBe(false);
  });

  it("handles explicit POST /close cleanly and rejects unauthorized close", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const stub = createStubBrowser();
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 0,
      launchBrowser: async () => stub.browser,
      log: () => undefined,
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });
    cleanup.shutdowns.push(async () => {
      await session.shutdown("test cleanup");
    });

    const unauthorized = await fetch(`http://127.0.0.1:${session.port}/close`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(unauthorized.status).toBe(401);
    expect(exits).toHaveLength(0);

    const closeRes = await fetch(`http://127.0.0.1:${session.port}/close`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(closeRes.status).toBe(200);
    expect(await closeRes.json()).toEqual({ ok: true });

    await waitFor(() => exits.length > 0, 2_000);
    expect(exits).toEqual([{ code: 0, reason: "close requested" }]);
    expect(stub.closeContext).toHaveBeenCalledTimes(1);
    expect(stub.closeBrowser).toHaveBeenCalledTimes(1);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("force-terminates a hanging browser process when browser.close() exceeds timeout", async () => {
    const dir = await makeTempDir();
    const stateFile = path.join(dir, "browser-session.json");
    const dummyBrowserProc = trackChild(
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: process.platform !== "win32",
        stdio: "ignore",
        windowsHide: true,
      }),
    );
    const dummyExited = new Promise<void>((resolve) => {
      dummyBrowserProc.once("exit", () => resolve());
    });

    const stub = createStubBrowser({
      browserProcess: dummyBrowserProc,
      closeBrowser: () => new Promise<void>(() => undefined),
    });
    const logs: string[] = [];
    const exits: Array<{ code: number; reason: string }> = [];

    const session = await startSessionServer({
      stateFile,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 0,
      shutdownTimeoutMs: 250,
      launchBrowser: async () => stub.browser,
      log: (msg: string) => logs.push(msg),
      onExit: (code: number, reason: string) => exits.push({ code, reason }),
      registerSignals: false,
    });

    const startedAt = Date.now();
    await session.shutdown("hang test");
    const elapsedMs = Date.now() - startedAt;

    await Promise.race([
      dummyExited,
      sleep(2_000).then(() => {
        throw new Error("Hanging browser process was not terminated");
      }),
    ]);

    expect(elapsedMs).toBeLessThan(1_500);
    expect(exits).toEqual([{ code: 0, reason: "hang test" }]);
    expect(
      logs.some((line) => line.includes("browser.close() timed out")),
    ).toBe(true);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("exits a real daemon subprocess with code 0 on idle TTL", async () => {
    const dir = await makeTempDir();
    const idleStateFile = path.join(dir, "idle-session.json");
    const idleChild = spawnStubDaemonProcess({
      stateFile: idleStateFile,
      idleTtlMs: 250,
      watchdogIntervalMs: 0,
    });
    let idleStderr = "";
    idleChild.stderr?.on("data", (chunk) => {
      idleStderr += String(chunk);
    });
    const idleExit = new Promise<number | null>((resolve) => {
      idleChild.once("exit", (code) => resolve(code));
    });

    await waitFor(() => existsSync(idleStateFile), 3_000);
    expect(await idleExit).toBe(0);
    expect(idleStderr).toContain("idle TTL expired");
    expect(existsSync(idleStateFile)).toBe(false);
  });

  it("closes a real daemon subprocess via CLI exec -- close and cleans up stale state files", async () => {
    const dir = await makeTempDir();
    const closeStateFile = path.join(dir, "close-session.json");
    const closeChild = spawnStubDaemonProcess({
      stateFile: closeStateFile,
      idleTtlMs: 60_000,
      watchdogIntervalMs: 50,
    });
    const closeExit = new Promise<number | null>((resolve) => {
      closeChild.once("exit", (code) => resolve(code));
    });

    await waitFor(async () => {
      if (!existsSync(closeStateFile)) return false;
      const state = JSON.parse(await readFile(closeStateFile, "utf8"));
      return await probeSession(state);
    }, 3_000);

    await execFileAsync(
      process.execPath,
      [
        path.join(harnessDir, "playwright-browser-session.mjs"),
        "exec",
        "--state-file",
        closeStateFile,
        "--",
        "close",
      ],
      { cwd: repoRoot, windowsHide: true },
    );
    expect(await closeExit).toBe(0);
    expect(existsSync(closeStateFile)).toBe(false);

    // Stale stateFile with dead PID is cleaned up safely by cmdClose.
    const staleStateFile = path.join(dir, "stale-session.json");
    await writeFile(
      staleStateFile,
      JSON.stringify({ pid: 999_999, port: 1, token: "stale" }),
    );
    await cmdClose(staleStateFile);
    expect(existsSync(staleStateFile)).toBe(false);
  });
});
