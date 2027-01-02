import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs, {
  constants as fsConstants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  isDisallowedAutoWorkspaceRoot,
  readWorkspaceFile,
  type ResolvedWorkspaceRoot,
} from "./companion/workspace-inspector.js";
import {
  openConfinedRegularFileSync,
  readConfinedRegularFileAsync,
} from "./companion/workspace-path-guard.js";
import {
  collectDiagnostics,
  excludedFromDiagnostics,
  readRecentRedactedLogs,
} from "./diagnostics.js";
import { HerdrCoreLocalBridge } from "./herdr-core/local-bridge.js";
import { PaneHealthEvaluator } from "./herdr-core/pane-health.js";
import type { HerdrCoreTerminal } from "./herdr-core/types.js";
import { HerdrCoreWorktreeService } from "./herdr-core/worktree-service.js";
import {
  readValidatedDropFile,
  validateDropFilePath,
} from "./hud-island-drop.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unzipEntries(file: string): Map<string, string> {
  const zip = readFileSync(file);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map<string, string>();
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    entries.set(
      name,
      (method === 8 ? inflateRawSync(data) : data).toString("utf8"),
    );
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function unblockFifoIfTimedOut(fifoPath: string): void {
  try {
    const fd = fs.openSync(
      fifoPath,
      fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0),
    );
    fs.closeSync(fd);
  } catch {
    // Best-effort cleanup only.
  }
}

async function runWithWatchdog<T>(
  fifoPaths: readonly string[],
  timeoutMs: number,
  op: () => Promise<T>,
): Promise<{ readonly timedOut: boolean; readonly outcome: T | "TIMEOUT" }> {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"TIMEOUT">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("TIMEOUT");
    }, timeoutMs);
  });
  try {
    const outcome = await Promise.race([op(), timeoutPromise]);
    if (timedOut) {
      for (const fifoPath of fifoPaths) {
        unblockFifoIfTimedOut(fifoPath);
      }
    }
    return { timedOut, outcome };
  } finally {
    clearTimeout(timer);
  }
}

async function withEnvOverrides<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of previous.entries()) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

interface RenameExchangeSwapper {
  stop(): Promise<number>;
}

async function startLinuxRenameExchangeSwapper(
  pathA: string,
  pathB: string,
  stopFile: string,
): Promise<RenameExchangeSwapper> {
  const script = [
    "import ctypes, os, sys",
    "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
    "AT_FDCWD = -100",
    "RENAME_EXCHANGE = 2",
    "a = sys.argv[1].encode()",
    "b = sys.argv[2].encode()",
    "stop_file = sys.argv[3]",
    "flips = 0",
    "for _ in range(16):",
    "    if libc.renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE) == 0:",
    "        flips += 1",
    "sys.stdout.write('READY\\n')",
    "sys.stdout.flush()",
    "while not os.path.exists(stop_file):",
    "    if libc.renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE) == 0:",
    "        flips += 1",
    "sys.stdout.write(f'FLIPS={flips}\\n')",
    "sys.stdout.flush()",
  ].join("\n");

  const child: ChildProcess = spawn(
    "python3",
    ["-c", script, pathA, pathB, stopFile],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyResolved = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (!readyResolved && stdoutBuf.includes("READY\n")) {
        readyResolved = true;
        resolveReady?.();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(err);
      }
      reject(err);
    });
    child.once("exit", (code) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(
          new Error(
            `Swapper exited early (code=${String(code)}): ${stderrBuf}`,
          ),
        );
      }
      const match = /FLIPS=(\d+)/u.exec(stdoutBuf);
      resolve(match ? Number.parseInt(match[1]!, 10) : 0);
    });
  });

  await readyPromise;

  return {
    async stop(): Promise<number> {
      try {
        writeFileSync(stopFile, "stop\n");
      } catch {
        child.kill("SIGKILL");
      }
      const timeout = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 3_000);
      try {
        return await exitPromise;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-1: hud-island-drop production LINGER_HOME, Win32 APPDATA/LOCALAPPDATA, localServerRootDir, and reserved device names (#3686)", () => {
  it("blocks process.env.LINGER_HOME and Win32 APPDATA/LOCALAPPDATA with production-identical args (homeDir passed, env omitted) plus localServerRootDir", async () => {
    const root = realpathSync(createTempDir("linger-3686-p1-1-"));
    const fakeHome = path.join(root, "home");
    const fakeUserData = path.join(root, "user-data");
    const customLingerHome = path.join(root, "custom-linger-home");
    const relocatedLocalServer = path.join(root, "relocated-local-server");
    const fakeAppData = path.join(root, "win-appdata-roaming");
    const fakeLocalAppData = path.join(root, "win-appdata-local");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeUserData, { recursive: true });
    mkdirSync(customLingerHome, { recursive: true });
    mkdirSync(relocatedLocalServer, { recursive: true });

    const lingerCredFiles = [
      path.join(
        customLingerHome,
        "runtime",
        "localmodels",
        "state",
        "byok.json",
      ),
      path.join(customLingerHome, "instances", "desktop", "postgres-password"),
      path.join(customLingerHome, "companion", "devices.json"),
      path.join(
        customLingerHome,
        "runtime",
        "localmodels",
        "models",
        "deployments",
        "llm",
        "api-key",
      ),
      path.join(
        customLingerHome,
        "instances",
        "desktop",
        "computer",
        "gateway.json",
      ),
      path.join(customLingerHome, "notes.txt"),
    ];
    for (const file of lingerCredFiles) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "SECRET_LINGER_HOME_3686\n");
    }

    const relocatedFile = path.join(
      relocatedLocalServer,
      "state",
      "runtime.txt",
    );
    mkdirSync(path.dirname(relocatedFile), { recursive: true });
    writeFileSync(relocatedFile, "SECRET_RELOCATED_LOCAL_SERVER_3686\n");

    const winAppFiles = [
      path.join(fakeAppData, "Linger", "state.txt"),
      path.join(fakeAppData, "LingerX", "token.txt"),
      path.join(fakeAppData, "SimplexAI", "profile.txt"),
      path.join(fakeLocalAppData, "Linger", "cache.txt"),
      path.join(fakeLocalAppData, "LingerX", "session.txt"),
      path.join(fakeLocalAppData, "SimplexAI", "data.txt"),
    ];
    for (const file of winAppFiles) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "SECRET_WIN_APPDATA_3686\n");
    }

    const benignFile = path.join(fakeHome, "Projects", "notes.txt");
    mkdirSync(path.dirname(benignFile), { recursive: true });
    writeFileSync(benignFile, "benign-drop-content-3686\n");

    await withEnvOverrides(
      {
        LINGER_HOME: customLingerHome,
        APPDATA: fakeAppData,
        LOCALAPPDATA: fakeLocalAppData,
      },
      async () => {
        // Production-identical args: homeDir + userDataDir passed, env omitted.
        for (const file of lingerCredFiles) {
          expect(
            validateDropFilePath(file, {
              homeDir: fakeHome,
              userDataDir: fakeUserData,
              platform: "linux",
            }),
            `validateDropFilePath(${file})`,
          ).toEqual({ ok: false, reason: "unsafe_path" });
          expect(
            await readValidatedDropFile(file, 4096, {
              homeDir: fakeHome,
              userDataDir: fakeUserData,
              platform: "linux",
            }),
            `readValidatedDropFile(${file})`,
          ).toEqual({ ok: false, reason: "unsafe_path" });
        }

        // Win32 APPDATA / LOCALAPPDATA protection with production-identical args (env omitted).
        for (const file of winAppFiles) {
          expect(
            validateDropFilePath(file, {
              homeDir: fakeHome,
              userDataDir: fakeUserData,
              platform: "win32",
            }),
            `validateDropFilePath win32 (${file})`,
          ).toEqual({ ok: false, reason: "unsafe_path" });
          expect(
            await readValidatedDropFile(file, 4096, {
              homeDir: fakeHome,
              userDataDir: fakeUserData,
              platform: "win32",
            }),
            `readValidatedDropFile win32 (${file})`,
          ).toEqual({ ok: false, reason: "unsafe_path" });
        }

        // GUI-relocated localServerRootDir is blocked even for non-secret filenames.
        expect(
          validateDropFilePath(relocatedFile, {
            homeDir: fakeHome,
            userDataDir: fakeUserData,
            localServerRootDir: relocatedLocalServer,
            platform: "linux",
          }),
        ).toEqual({ ok: false, reason: "unsafe_path" });
        expect(
          await readValidatedDropFile(relocatedFile, 4096, {
            homeDir: fakeHome,
            userDataDir: fakeUserData,
            localServerRootDir: relocatedLocalServer,
            platform: "linux",
          }),
        ).toEqual({ ok: false, reason: "unsafe_path" });

        // Benign file outside sensitive roots remains allowed.
        const benignVal = validateDropFilePath(benignFile, {
          homeDir: fakeHome,
          userDataDir: fakeUserData,
          localServerRootDir: relocatedLocalServer,
          platform: "linux",
        });
        expect(benignVal.ok).toBe(true);
        if (benignVal.ok) {
          const readOk = await readValidatedDropFile(
            benignVal.resolvedPath,
            4096,
            {
              expectedIdentity: { dev: benignVal.dev, ino: benignVal.ino },
              homeDir: fakeHome,
              userDataDir: fakeUserData,
              localServerRootDir: relocatedLocalServer,
              platform: "linux",
            },
          );
          expect(readOk.ok).toBe(true);
          if (readOk.ok) {
            expect(readOk.bytes.toString("utf8")).toBe(
              "benign-drop-content-3686\n",
            );
          }
        }
      },
    );
  });

  it("pre-rejects Windows reserved device names on win32 drop paths", async () => {
    const reserved = [
      "C:\\Users\\alice\\CON",
      "C:\\Users\\alice\\NUL.txt",
      "C:\\Users\\alice\\AUX.json",
      "C:\\Users\\alice\\PRN",
      "C:\\Users\\alice\\COM1",
      "C:\\Users\\alice\\COM9.log",
      "C:\\Users\\alice\\LPT1",
      "C:\\Users\\alice\\LPT9 .txt",
      "C:\\Users\\alice\\CONIN$",
      "C:\\Users\\alice\\CONOUT$.txt",
      "C:\\Users\\alice\\CON\\notes.txt",
    ] as const;

    for (const candidate of reserved) {
      expect(
        validateDropFilePath(candidate, {
          homeDir: "C:\\Users\\alice",
          platform: "win32",
          env: {},
        }),
        `validateDropFilePath(${candidate})`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
      expect(
        await readValidatedDropFile(candidate, 4096, {
          homeDir: "C:\\Users\\alice",
          platform: "win32",
          env: {},
        }),
        `readValidatedDropFile(${candidate})`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });
});

describe("P1-2: worktree-service and workspace-inspector ancestor-swap TOCTOU confinement (#3686)", () => {
  it.skipIf(process.platform !== "linux")(
    "leaks 0 secret bytes under real concurrent Linux renameat2(RENAME_EXCHANGE) stress across readWorkspaceFile (>=400) and inspectFile/HTTP worktrees/file + readLineRange (>=400)",
    async () => {
      const root = realpathSync(createTempDir("linger-3686-toctou-"));
      const fakeHome = path.join(root, "fake-home");
      const ghDir = path.join(fakeHome, ".config", "gh");
      mkdirSync(ghDir, { recursive: true });
      const secretMarker = "gho_SECRET_3686_RENAMEAT2_LEAK_CANARY";
      writeFileSync(
        path.join(ghDir, "hosts.yml"),
        `github.com:\n  oauth_token: ${secretMarker}\n`,
      );

      const wsDir = path.join(root, "ws");
      const subDir = path.join(wsDir, "sub");
      mkdirSync(subDir, { recursive: true });
      const benignBody = "benign_line_1\nbenign_line_2\nbenign_line_3\n";
      writeFileSync(path.join(subDir, "hosts.yml"), benignBody);

      const swapLink = path.join(wsDir, "swap_link");
      symlinkSync(ghDir, swapLink);

      const ws: ResolvedWorkspaceRoot = {
        id: "ws_toctou_3686",
        name: "ws",
        rootReal: wsDir,
        rootBasename: "ws",
        source: "configured",
      };

      const service = new HerdrCoreWorktreeService({
        stateDir: path.join(root, "wt-state"),
        detectPr: async () => null,
      });
      const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
      bridges.push(bridge);
      const port = await bridge.start();
      const headers = { Authorization: `Bearer ${bridge.token()}` };

      const stopFile = path.join(root, "stop-swap");
      const swapper = await startLinuxRenameExchangeSwapper(
        subDir,
        swapLink,
        stopFile,
      );

      let wsLeaked = 0;
      let wsBlocked = 0;
      let wtLeaked = 0;
      let wtBlocked = 0;
      let flips: number;
      try {
        // 1. >= 400 concurrent readWorkspaceFile calls under active RENAME_EXCHANGE.
        const wsIterations = 480;
        const batchSize = 16;
        for (let offset = 0; offset < wsIterations; offset += batchSize) {
          const results = await Promise.all(
            Array.from({ length: batchSize }, () =>
              readWorkspaceFile(ws, "sub/hosts.yml"),
            ),
          );
          for (const res of results) {
            if (res.ok) {
              if (res.data.content.includes(secretMarker)) {
                wsLeaked += 1;
              }
              expect(res.data.content).toBe(benignBody);
            } else {
              wsBlocked += 1;
            }
          }
        }

        // 2. >= 400 concurrent inspectFile (direct full, direct range, HTTP full, HTTP range) calls.
        const wtWaves = 30;
        const perWave = 16; // 30 * 16 = 480 calls across all 4 worktree paths
        for (let wave = 0; wave < wtWaves; wave += 1) {
          const tasks: Promise<{
            readonly ok: boolean;
            readonly text: string;
          }>[] = [];
          for (let i = 0; i < perWave; i += 1) {
            const mode = i % 4;
            if (mode === 0) {
              tasks.push(
                Promise.resolve().then(() => {
                  const r = service.inspectFile(wsDir, "sub/hosts.yml");
                  return { ok: r.ok, text: r.ok ? r.data.content : "" };
                }),
              );
            } else if (mode === 1) {
              tasks.push(
                Promise.resolve(
                  service.inspectFile(wsDir, "sub/hosts.yml", undefined, {
                    startLine: 1,
                    lineCount: 5,
                  }),
                ).then((r) => ({ ok: r.ok, text: r.ok ? r.data.content : "" })),
              );
            } else if (mode === 2) {
              tasks.push(
                fetch(
                  `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(wsDir)}&rel_path=${encodeURIComponent("sub/hosts.yml")}`,
                  { headers },
                ).then(async (resp) => ({
                  ok: resp.status === 200,
                  text: await resp.text(),
                })),
              );
            } else {
              tasks.push(
                fetch(
                  `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(wsDir)}&rel_path=${encodeURIComponent("sub/hosts.yml")}&start_line=1&line_count=5`,
                  { headers },
                ).then(async (resp) => ({
                  ok: resp.status === 200,
                  text: await resp.text(),
                })),
              );
            }
          }
          const outcomes = await Promise.all(tasks);
          for (const outcome of outcomes) {
            if (!outcome.ok) wtBlocked += 1;
            if (outcome.text.includes(secretMarker)) {
              wtLeaked += 1;
            }
          }
        }
      } finally {
        flips = await swapper.stop();
      }

      expect(flips).toBeGreaterThan(100);
      expect(wsBlocked).toBeGreaterThan(0);
      expect(wtBlocked).toBeGreaterThan(0);
      expect(wsLeaked).toBe(0);
      expect(wtLeaked).toBe(0);

      // Restore ws/sub if swapper halted on an odd flip, and verify benign read still works.
      if (lstatSync(subDir).isSymbolicLink()) {
        execFileSync("python3", [
          "-c",
          "import ctypes, sys; ctypes.CDLL('libc.so.6').renameat2(-100, sys.argv[1].encode(), -100, sys.argv[2].encode(), 2)",
          subDir,
          swapLink,
        ]);
      }
      const benignWs = await readWorkspaceFile(ws, "sub/hosts.yml");
      expect(benignWs.ok).toBe(true);
      if (benignWs.ok) expect(benignWs.data.content).toBe(benignBody);

      const benignWt = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(wsDir)}&rel_path=${encodeURIComponent("sub/hosts.yml")}&start_line=1&line_count=2`,
        { headers },
      );
      expect(benignWt.status).toBe(200);
      expect(await benignWt.text()).toContain("benign_line_1");
    },
    30_000,
  );

  it("enforces Linux /proc/self/fd dentry confinement in openConfinedRegularFileSync and readConfinedRegularFileAsync", async () => {
    const root = realpathSync(createTempDir("linger-3686-fd-dentry-"));
    const subDir = path.join(root, "sub");
    mkdirSync(subDir, { recursive: true });
    const benignFile = path.join(subDir, "note.txt");
    writeFileSync(benignFile, "hello confined\n");

    for (const badFdTarget of [
      "/etc/passwd",
      `${benignFile} (deleted)`,
      path.join(root, ".config", "gh", "hosts.yml"),
    ]) {
      const syncRes = openConfinedRegularFileSync(root, benignFile, {
        platform: "linux",
        readlinkSync: () => badFdTarget,
      });
      expect(syncRes.ok, `sync ${badFdTarget}`).toBe(false);
      if (!syncRes.ok) {
        expect(syncRes.status).toBe(403);
      }

      const asyncRes = await readConfinedRegularFileAsync(benignFile, 4096, {
        rootReal: root,
        platform: "linux",
        readlink: async () => badFdTarget,
      });
      expect(asyncRes.ok, `async ${badFdTarget}`).toBe(false);
      if (!asyncRes.ok) {
        expect(asyncRes.status).toBe(403);
      }
    }

    const okAsync = await readConfinedRegularFileAsync(benignFile, 4096, {
      rootReal: root,
      platform: "linux",
      readlink: async () => benignFile,
    });
    expect(okAsync.ok).toBe(true);
    if (okAsync.ok) {
      expect(okAsync.bytes.toString("utf8")).toBe("hello confined\n");
    }
  });
});

describe("P1-3: AI agent credential dirs (.codex/.claude/.pi/.gemini) and LingerX secret basenames (#3686)", () => {
  it("blocks all 8+ credential paths across isDisallowedAutoWorkspaceRoot, worktrees/file HTTP, readWorkspaceFile, HUD drop, and diagnostics while keeping benign workspace files and PaneHealthEvaluator working", async () => {
    const root = realpathSync(createTempDir("linger-3686-p1-3-"));
    const fakeHome = path.join(root, "independent-home");
    const projectDir = path.join(fakeHome, "my-project");
    mkdirSync(projectDir, { recursive: true });

    const agentCredFixtures = [
      {
        dir: path.join(fakeHome, ".codex"),
        relFromHome: ".codex/auth.json",
        relFromDir: "auth.json",
        secret: "SECRET_CODEX_AUTH_3686",
      },
      {
        dir: path.join(fakeHome, ".claude"),
        relFromHome: ".claude/.credentials.json",
        relFromDir: ".credentials.json",
        secret: "SECRET_CLAUDE_CREDS_3686",
      },
      {
        dir: path.join(fakeHome, ".pi"),
        relFromHome: ".pi/agent/auth.json",
        relFromDir: "agent/auth.json",
        secret: "SECRET_PI_AUTH_3686",
      },
      {
        dir: path.join(fakeHome, ".gemini"),
        relFromHome: ".gemini/oauth_creds.json",
        relFromDir: "oauth_creds.json",
        secret: "SECRET_GEMINI_OAUTH_3686",
      },
    ] as const;

    const projectSecretFixtures = [
      { name: "byok.json", secret: "SECRET_BYOK_3686" },
      { name: "gateway.json", secret: "SECRET_GATEWAY_3686" },
      { name: "postgres-password", secret: "SECRET_PG_PASS_3686" },
      { name: "daemon-identity.json", secret: "SECRET_DAEMON_ID_3686" },
      { name: "self-hosted.json", secret: "SECRET_SELF_HOSTED_3686" },
      { name: "unified-gateway-secret.json", secret: "SECRET_UNIFIED_GW_3686" },
      { name: "api-key", secret: "SECRET_API_KEY_3686" },
      { name: "devices.json", secret: "SECRET_DEVICES_3686" },
    ] as const;

    for (const item of agentCredFixtures) {
      const fullPath = path.join(fakeHome, item.relFromHome);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, `${item.secret}\n`);
    }
    for (const item of projectSecretFixtures) {
      writeFileSync(path.join(projectDir, item.name), `${item.secret}\n`);
    }

    // Non-secret filenames inside agent dirs must also be blocked on HUD drop.
    const agentNonSecretFiles = [
      path.join(fakeHome, ".codex", "config.toml"),
      path.join(fakeHome, ".claude", "settings.json"),
      path.join(fakeHome, ".pi", "agent", "models.json"),
      path.join(fakeHome, ".gemini", "settings.json"),
    ];
    for (const f of agentNonSecretFiles) {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, "agent-dir-nonsecret\n");
    }

    // Benign workspace files.
    const benignFiles = [
      { rel: "package.json", body: '{"name":"benign-app"}\n' },
      { rel: "README.md", body: "# Benign Workspace 3686\n" },
      { rel: "src/index.ts", body: "export const ok = true;\n" },
    ] as const;
    for (const bf of benignFiles) {
      const full = path.join(projectDir, bf.rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, bf.body);
    }

    // 1. isDisallowedAutoWorkspaceRoot blocks .codex/.claude/.pi/.gemini and allows projectDir.
    for (const item of agentCredFixtures) {
      expect(isDisallowedAutoWorkspaceRoot(item.dir), item.dir).toBe(true);
    }
    expect(isDisallowedAutoWorkspaceRoot(projectDir)).toBe(false);

    // 2. Live HTTP GET /herdr-core/worktrees/file + readWorkspaceFile + HUD drop + diagnostics.
    const service = new HerdrCoreWorktreeService({
      stateDir: path.join(root, "wt-state"),
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    const homeWs: ResolvedWorkspaceRoot = {
      id: "ws_home_3686",
      name: "home",
      rootReal: fakeHome,
      rootBasename: "independent-home",
      source: "configured",
    };
    const projectWs: ResolvedWorkspaceRoot = {
      id: "ws_proj_3686",
      name: "my-project",
      rootReal: projectDir,
      rootBasename: "my-project",
      source: "configured",
    };

    for (const item of agentCredFixtures) {
      const fullPath = path.join(fakeHome, item.relFromHome);

      // HTTP worktrees/file targeting agent dir directly AND targeting fakeHome with rel_path.
      for (const [targetDir, relPath] of [
        [item.dir, item.relFromDir],
        [fakeHome, item.relFromHome],
      ] as const) {
        const resp = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(targetDir)}&rel_path=${encodeURIComponent(relPath)}`,
          { headers },
        );
        const text = await resp.text();
        expect(resp.status, `HTTP ${targetDir} ${relPath}`).toBe(403);
        expect(text).not.toContain(item.secret);
      }

      // Companion readWorkspaceFile.
      const wsRes = await readWorkspaceFile(homeWs, item.relFromHome);
      expect(wsRes.ok, `readWorkspaceFile ${item.relFromHome}`).toBe(false);
      if (!wsRes.ok) expect(wsRes.status).toBe(403);

      // HUD drop.
      expect(
        validateDropFilePath(fullPath, { homeDir: fakeHome, env: {} }),
        `HUD drop validate ${fullPath}`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
      expect(
        await readValidatedDropFile(fullPath, 4096, {
          homeDir: fakeHome,
          env: {},
        }),
        `HUD drop read ${fullPath}`,
      ).toEqual({ ok: false, reason: "unsafe_path" });

      // Diagnostics exclusion.
      expect(excludedFromDiagnostics(fullPath), fullPath).toBe(true);
    }

    for (const item of projectSecretFixtures) {
      const fullPath = path.join(projectDir, item.name);

      const resp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(projectDir)}&rel_path=${encodeURIComponent(item.name)}`,
        { headers },
      );
      const text = await resp.text();
      expect(resp.status, `HTTP project ${item.name}`).toBe(403);
      expect(text).not.toContain(item.secret);

      const wsRes = await readWorkspaceFile(projectWs, item.name);
      expect(wsRes.ok, `readWorkspaceFile project ${item.name}`).toBe(false);
      if (!wsRes.ok) expect(wsRes.status).toBe(403);

      expect(
        validateDropFilePath(fullPath, { homeDir: fakeHome, env: {} }),
        `HUD drop project ${item.name}`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
      expect(
        await readValidatedDropFile(fullPath, 4096, {
          homeDir: fakeHome,
          env: {},
        }),
        `HUD drop read project ${item.name}`,
      ).toEqual({ ok: false, reason: "unsafe_path" });

      expect(excludedFromDiagnostics(fullPath), fullPath).toBe(true);
    }

    for (const agentFile of agentNonSecretFiles) {
      expect(
        validateDropFilePath(agentFile, { homeDir: fakeHome, env: {} }),
        `HUD drop agent dir ${agentFile}`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }

    // 3. Benign workspace files stay HTTP 200 / ALLOWED across every surface.
    for (const bf of benignFiles) {
      const fullPath = path.join(projectDir, bf.rel);

      const resp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(projectDir)}&rel_path=${encodeURIComponent(bf.rel)}`,
        { headers },
      );
      expect(resp.status, `HTTP benign ${bf.rel}`).toBe(200);
      const body = (await resp.json()) as { readonly content: string };
      expect(body.content, `HTTP benign content ${bf.rel}`).toBe(bf.body);

      const wsRes = await readWorkspaceFile(projectWs, bf.rel);
      expect(wsRes.ok, `readWorkspaceFile benign ${bf.rel}`).toBe(true);
      if (wsRes.ok) expect(wsRes.data.content).toBe(bf.body);

      const dropVal = validateDropFilePath(fullPath, {
        homeDir: fakeHome,
        env: {},
      });
      expect(dropVal.ok, `HUD drop benign ${bf.rel}`).toBe(true);
      expect(excludedFromDiagnostics(fullPath), `diag benign ${bf.rel}`).toBe(
        false,
      );
    }

    // 4. PaneHealthEvaluator continues reading legitimate .claude and .pi transcripts via resolveContainedSubdir.
    if (process.platform !== "win32") {
      const sid = "11111111-2222-4333-8444-555555555555";
      const claudeProj = projectDir.replace(/[^a-zA-Z0-9]/gu, "-");
      const claudeTranscript = path.join(
        fakeHome,
        ".claude",
        "projects",
        claudeProj,
        `${sid}.jsonl`,
      );
      mkdirSync(path.dirname(claudeTranscript), { recursive: true });
      writeFileSync(
        claudeTranscript,
        '{"type":"error","text":"Weekly usage limit reached; resets at 2027-01-03T00:00:00Z"}\n',
      );
      const term: HerdrCoreTerminal = {
        address: "t-claude-3686",
        state: "live",
        cwd: projectDir,
        argv: ["claude", "--session-id", sid],
        labels: {},
        cols: 100,
        rows: 30,
        created_ms: 100,
      };
      const evalRes = await new PaneHealthEvaluator({
        homeDir: fakeHome,
      }).evaluate(term);
      expect(evalRes.health).toMatchObject({
        kind: "usage_limit",
        window_kind: "weekly",
      });
    }
  });
});

describe("P1-4: diagnostics.ts hardlink (nlink>=2) and POSIX FIFO hardening (#3686)", () => {
  it.skipIf(process.platform === "win32")(
    "excludes hardlinked outside files (nlink=2) and completes fast without hanging on POSIX FIFOs while keeping benign logs packaged",
    async () => {
      const root = realpathSync(createTempDir("linger-3686-p1-4-"));
      const outside = path.join(root, "outside");
      const userData = path.join(root, "userData");
      const home = path.join(root, "linger-home");
      const output = path.join(root, "out");
      mkdirSync(outside, { recursive: true });
      mkdirSync(path.join(userData, "logs"), { recursive: true });
      mkdirSync(path.join(home, "installer", "jobs"), { recursive: true });
      mkdirSync(output, { recursive: true });

      const hardlinkSecret = "SECRET_DIAGNOSTICS_HARDLINK_3686_CANARY";
      const outsideSecretFile = path.join(outside, "private-notes.txt");
      writeFileSync(outsideSecretFile, `${hardlinkSecret}\nline two\n`);

      // Hardlink outside secret into userData/logs, userData/config.json, and home/installer/jobs.
      const desktopHardlink = path.join(
        userData,
        "logs",
        "desktop-hardlink.log",
      );
      const configHardlink = path.join(userData, "config.json");
      const installerHardlink = path.join(
        home,
        "installer",
        "jobs",
        "hardlink-job.log",
      );
      linkSync(outsideSecretFile, desktopHardlink);
      linkSync(outsideSecretFile, configHardlink);
      linkSync(outsideSecretFile, installerHardlink);
      expect(
        lstatSync(desktopHardlink, { bigint: true }).nlink,
      ).toBeGreaterThan(1n);

      // Real POSIX FIFOs in logs and installer jobs must never hang collectDiagnostics or readRecentRedactedLogs.
      const desktopFifo = path.join(userData, "logs", "hang.log");
      const installerFifo = path.join(
        home,
        "installer",
        "jobs",
        "fifo-job.log",
      );
      const createdFifos: string[] = [];
      if (tryCreateFifo(desktopFifo)) createdFifos.push(desktopFifo);
      if (tryCreateFifo(installerFifo)) createdFifos.push(installerFifo);
      expect(createdFifos.length).toBeGreaterThan(0);

      // Benign single-link logs.
      writeFileSync(
        path.join(userData, "logs", "main.log"),
        "benign desktop log line 3686\n",
      );
      writeFileSync(
        path.join(home, "installer", "jobs", "job_1.log"),
        "benign installer log line 3686\n",
      );

      const { timedOut, outcome } = await runWithWatchdog(
        createdFifos,
        5_000,
        () =>
          collectDiagnostics({
            userData,
            homes: [home],
            output,
            summary: { version: "0.18.0-test" },
            userHome: path.join(root, "someone"),
          }),
      );
      expect(timedOut).toBe(false);
      expect(outcome).not.toBe("TIMEOUT");
      if (outcome === "TIMEOUT") return;

      const entries = unzipEntries(outcome.file);
      expect(entries.get("desktop/logs/main.log")).toBe(
        "benign desktop log line 3686\n",
      );
      expect(entries.get("linger-home/installer/jobs/job_1.log")).toBe(
        "benign installer log line 3686\n",
      );
      expect(entries.has("desktop/logs/desktop-hardlink.log")).toBe(false);
      expect(entries.has("desktop/logs/hang.log")).toBe(false);
      expect(entries.has("desktop/config.json")).toBe(false);
      expect(entries.has("linger-home/installer/jobs/hardlink-job.log")).toBe(
        false,
      );
      expect(entries.has("linger-home/installer/jobs/fifo-job.log")).toBe(
        false,
      );

      const fullZipText = [...entries.values()].join("\n");
      expect(fullZipText).not.toContain(hardlinkSecret);

      // readRecentRedactedLogs also ignores hardlinks and FIFOs without hanging.
      const recentWatch = await runWithWatchdog(createdFifos, 5_000, () =>
        readRecentRedactedLogs({
          logsDir: path.join(userData, "logs"),
          homes: [home],
        }),
      );
      expect(recentWatch.timedOut).toBe(false);
      expect(recentWatch.outcome).not.toBe("TIMEOUT");
      if (typeof recentWatch.outcome === "string") {
        expect(recentWatch.outcome).toContain("benign desktop log line 3686");
        expect(recentWatch.outcome).not.toContain(hardlinkSecret);
      }
    },
  );
});
