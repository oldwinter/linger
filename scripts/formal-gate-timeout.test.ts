import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { spawnRecorder } from "./formal/crosscheck-runner.mjs";
import {
  computeWin32KillFallbackMs,
  quoteWindowsBatchToken,
  resolveFormalCommandLaunch,
  resolvePnpmJsEntrypoint,
  resolveWindowsComSpec,
  resolveWindowsTaskkill,
  spawnFormalProcess,
  terminateProcessTree,
} from "./formal/process-spawn.mjs";

const SYSTEM32_TASKKILL = "C:\\Windows\\System32\\taskkill.exe";

const PROCESS_SPAWN_URL = pathToFileURL(
  path.resolve(import.meta.dirname, "formal/process-spawn.mjs"),
).href;

class FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killSignals: Array<string | undefined> = [];
  private readonly killResult: boolean;

  constructor(pid?: number, killResult = true) {
    super();
    this.pid = pid;
    this.killResult = killResult;
  }

  kill(signal?: string): boolean {
    this.killSignals.push(signal);
    return this.killResult;
  }

  unref(): void {
    // No-op stub.
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "";
    return code === "EPERM";
  }
}

describe("formal process-spawn timeout ordering and standalone settlement", () => {
  it("keeps win32 root alive until delayed taskkill /T walks and kills both parent and grandchild", async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "linger-formal-win32-tree-"),
    );
    const grandPidPath = path.join(tempDir, "grand.pid");
    let rootPid: number | undefined;
    let grandPid: number | undefined;
    let rootAliveWhenTaskkillRan = false;
    let taskkillArgs: string[] = [];
    let taskkillOptions: Record<string, unknown> = {};
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 900)"], { stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(grandPidPath)}, String(grand.pid));`,
        "setTimeout(() => {}, 900);",
      ].join("\n");

      const started = Date.now();
      const result = await spawnFormalProcess(["node", "-e", parentScript], {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        execPath: process.execPath,
        timeoutMs: 150,
        spawnImpl: (
          command: string,
          args: string[],
          options: Record<string, unknown>,
        ) => {
          if (command === SYSTEM32_TASKKILL) {
            taskkillArgs = [...args];
            taskkillOptions = { ...options };
            const killer = new FakeChild(99999);
            setTimeout(() => {
              rootAliveWhenTaskkillRan =
                rootPid !== undefined && isPidAlive(rootPid);
              try {
                grandPid = Number(readFileSync(grandPidPath, "utf8").trim());
              } catch {
                grandPid = undefined;
              }
              if (grandPid && isPidAlive(grandPid)) {
                try {
                  process.kill(grandPid, "SIGKILL");
                } catch {
                  // Ignore already exited grandchild.
                }
              }
              if (rootPid && isPidAlive(rootPid)) {
                try {
                  process.kill(rootPid, "SIGKILL");
                } catch {
                  // Ignore already exited parent.
                }
              }
              killer.emit("close", 0);
            }, 20);
            return killer;
          }

          const realChild = spawn(command, args, {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          rootPid = realChild.pid;
          killSpy = vi.spyOn(realChild, "kill");
          return realChild;
        },
      });
      const elapsedMs = Date.now() - started;

      expect(result.timedOut).toBe(true);
      expect(elapsedMs).toBeLessThan(500);
      expect(rootPid).toBeGreaterThan(0);
      expect(taskkillArgs).toEqual(["/T", "/F", "/PID", String(rootPid)]);
      expect(taskkillOptions).toEqual({
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
      expect(rootAliveWhenTaskkillRan).toBe(true);
      expect(killSpy).toBeDefined();
      expect(killSpy).not.toHaveBeenCalled();
      expect(grandPid).toBeGreaterThan(0);

      const deadline = Date.now() + 200;
      while (
        Date.now() < deadline &&
        ((rootPid !== undefined && isPidAlive(rootPid)) ||
          (grandPid !== undefined && isPidAlive(grandPid)))
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(rootPid !== undefined && isPidAlive(rootPid)).toBe(false);
      expect(grandPid !== undefined && isPidAlive(grandPid)).toBe(false);
    } finally {
      for (const pid of [grandPid, rootPid]) {
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back to root child.kill(SIGKILL) when win32 taskkill exits non-zero, errors, or throws", async () => {
    for (const mode of ["nonzero", "error", "throw"] as const) {
      const targetChild = new FakeChild(5000);
      let killSignalsBeforeFailure: Array<string | undefined> = [];

      const result = await spawnFormalProcess(["pnpm", "--version"], {
        platform: "win32",
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          SystemRoot: "C:\\Windows",
        },
        timeoutMs: 40,
        spawnImpl: (command: string) => {
          if (command === SYSTEM32_TASKKILL || command === "taskkill") {
            killSignalsBeforeFailure = [...targetChild.killSignals];
            if (mode === "throw") {
              throw Object.assign(new Error("spawn ENOENT"), {
                code: "ENOENT",
              });
            }
            const killer = new FakeChild(5001);
            setTimeout(() => {
              if (mode === "error") {
                killer.emit(
                  "error",
                  Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
                );
              } else {
                killer.emit("close", 128);
              }
            }, 15);
            return killer;
          }
          return targetChild;
        },
      });

      expect(killSignalsBeforeFailure, mode).toEqual([]);
      expect(targetChild.killSignals, mode).toEqual(["SIGKILL"]);
      expect(result, mode).toEqual({
        stdout: "",
        stderr: "",
        output: "",
        exitCode: null,
        timedOut: true,
        error: undefined,
      });
    }
  });

  it("keeps settle timers refd so standalone Node top-level await exits 0 and prints timeout result", () => {
    for (const scenario of [
      { label: "linux", platform: "linux", taskkillHangs: false },
      {
        label: "win32-taskkill-error",
        platform: "win32",
        taskkillHangs: false,
      },
      { label: "win32-taskkill-hang", platform: "win32", taskkillHangs: true },
    ]) {
      const script = [
        'import { EventEmitter } from "node:events";',
        `import { spawnFormalProcess } from ${JSON.stringify(PROCESS_SPAWN_URL)};`,
        "const fakeChild = Object.assign(new EventEmitter(), {",
        "  pid: 98765,",
        "  stdout: new EventEmitter(),",
        "  stderr: new EventEmitter(),",
        "  kill: () => false,",
        "});",
        `const result = await spawnFormalProcess(["node", "-e", "0"], {`,
        `  platform: ${JSON.stringify(scenario.platform)},`,
        '  env: { SystemRoot: "C:\\\\Windows" },',
        "  timeoutMs: 80,",
        "  spawnImpl: (cmd) => {",
        '    if (cmd === "C:\\\\Windows\\\\System32\\\\taskkill.exe" || cmd === "taskkill") {',
        "      const killer = Object.assign(new EventEmitter(), { unref() {} });",
        ...(scenario.taskkillHangs
          ? []
          : ['      setTimeout(() => killer.emit("close", 128), 15);']),
        "      return killer;",
        "    }",
        "    return fakeChild;",
        "  },",
        "});",
        "process.stdout.write(JSON.stringify(result));",
      ].join("\n");

      const proc = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          encoding: "utf8",
          timeout: 5_000,
          windowsHide: true,
        },
      );

      expect(proc.error, scenario.label).toBeUndefined();
      expect(proc.stderr, scenario.label).toBe("");
      expect(proc.status, scenario.label).toBe(0);
      expect(JSON.parse(proc.stdout), scenario.label).toEqual({
        stdout: "",
        stderr: "",
        output: "",
        exitCode: null,
        timedOut: true,
      });
    }
  });

  it("terminates a hanging win32 taskkill helper process on fallback timeout and early cancel", async () => {
    const targetChild = new FakeChild(55555);
    let helperPid: number | undefined;
    let cancelHelperPid: number | undefined;

    try {
      const started = Date.now();
      const result = await spawnFormalProcess(["pnpm", "--version"], {
        platform: "win32",
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          SystemRoot: "C:\\Windows",
        },
        timeoutMs: 150,
        spawnImpl: (command: string) => {
          if (command === SYSTEM32_TASKKILL) {
            const realHelper = spawn(
              process.execPath,
              ["-e", "setTimeout(() => {}, 3000)"],
              {
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
              },
            );
            helperPid = realHelper.pid;
            return realHelper;
          }
          return targetChild;
        },
      });
      const elapsedMs = Date.now() - started;

      expect(result).toEqual({
        stdout: "",
        stderr: "",
        output: "",
        exitCode: null,
        timedOut: true,
        error: undefined,
      });
      expect(elapsedMs).toBeLessThan(600);
      expect(targetChild.killSignals).toEqual(["SIGKILL"]);
      expect(helperPid).toBeGreaterThan(0);

      const fallbackDeadline = Date.now() + 250;
      while (
        Date.now() < fallbackDeadline &&
        helperPid !== undefined &&
        isPidAlive(helperPid)
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(helperPid !== undefined && isPidAlive(helperPid)).toBe(false);

      const cancel = terminateProcessTree(new FakeChild(55556), {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        killFallbackMs: 2_000,
        spawnImpl: () => {
          const realHelper = spawn(
            process.execPath,
            ["-e", "setTimeout(() => {}, 3000)"],
            {
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            },
          );
          cancelHelperPid = realHelper.pid;
          return realHelper;
        },
      });
      expect(cancelHelperPid).toBeGreaterThan(0);
      cancel();

      const cancelDeadline = Date.now() + 250;
      while (
        Date.now() < cancelDeadline &&
        cancelHelperPid !== undefined &&
        isPidAlive(cancelHelperPid)
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(cancelHelperPid !== undefined && isPidAlive(cancelHelperPid)).toBe(
        false,
      );
    } finally {
      for (const pid of [helperPid, cancelHelperPid]) {
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
    }
  });
});

describe("formal process-spawn security hardening (PR #3165)", () => {
  it("enforces strict cmd.exe basename and rejects NTFS ADS or directory ComSpec values", () => {
    const rejectedComSpecs = [
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\attacker\\evil.exe",
      "C:\\attacker\\evil.cmd",
      "C:\\Windows\\System32",
      "C:\\Windows\\System32\\cmd.exe:stream",
      "C:\\Windows\\System32\\cmd.exe\\",
    ];
    for (const candidate of rejectedComSpecs) {
      expect(resolveWindowsComSpec({ ComSpec: candidate }), candidate).toBe(
        "C:\\Windows\\System32\\cmd.exe",
      );
    }

    expect(
      resolveWindowsComSpec({
        ComSpec: "C:\\attacker\\evil.exe",
        SystemRoot: "D:\\WinNT:stream",
        windir: "E:\\WinDir",
      }),
    ).toBe("E:\\WinDir\\System32\\cmd.exe");
    expect(resolveWindowsComSpec({ ComSpec: "D:\\Custom\\CMD.EXE" })).toBe(
      "D:\\Custom\\CMD.EXE",
    );
  });

  it("enforces platform-specific strict absolute npm_execpath rules and rejects relative, UNC, traversal, trailing-separator, and ADS values", () => {
    const alwaysFile = () => ({ isFile: () => true });
    const win32RejectedPaths = [
      "pnpm.cjs",
      "./pnpm.cjs",
      "\\\\attacker\\share\\pnpm.cjs",
      "//attacker/share/pnpm.cjs",
      "C:\\ok\\..\\..\\evil\\pnpm.cjs",
      "C:\\dir\\pnpm.cjs\\",
      "C:\\dir\\pnpm.cjs/",
      "C:\\dir\\pnpm.cjs:stream",
      "/evil/pnpm.cjs",
      "/dir:ads/pnpm.cjs",
    ];
    for (const candidate of win32RejectedPaths) {
      expect(
        resolvePnpmJsEntrypoint(
          { npm_execpath: candidate },
          { statSync: alwaysFile, platform: "win32" },
        ),
        `win32:${candidate}`,
      ).toBeUndefined();
    }

    const posixRejectedPaths = [
      "pnpm.cjs",
      "./pnpm.cjs",
      "//attacker/share/pnpm.cjs",
      "/tmp/../evil/pnpm.cjs",
      "/tmp/pnpm.cjs/",
      "/tmp/bad\\pnpm.cjs",
      "C:\\tools\\pnpm.cjs",
    ];
    for (const candidate of posixRejectedPaths) {
      expect(
        resolvePnpmJsEntrypoint(
          { npm_execpath: candidate },
          { statSync: alwaysFile, platform: "linux" },
        ),
        `linux:${candidate}`,
      ).toBeUndefined();
    }

    expect(
      resolvePnpmJsEntrypoint(
        { npm_execpath: "C:\\tools\\pnpm.cjs" },
        { statSync: alwaysFile, platform: "win32" },
      ),
    ).toBe("C:\\tools\\pnpm.cjs");
    expect(
      resolvePnpmJsEntrypoint(
        { npm_execpath: "/opt/homebrew/pnpm.cjs" },
        { statSync: alwaysFile, platform: "linux" },
      ),
    ).toBe("/opt/homebrew/pnpm.cjs");
    expect(
      resolvePnpmJsEntrypoint(
        { npm_execpath: "/opt/homebrew/pnpm.cjs" },
        { statSync: alwaysFile, platform: "darwin" },
      ),
    ).toBe("/opt/homebrew/pnpm.cjs");

    for (const posixPath of ["/evil/pnpm.cjs", "/dir:ads/pnpm.cjs"]) {
      const launch = resolveFormalCommandLaunch(["pnpm", "--version"], {
        platform: "win32",
        env: { npm_execpath: posixPath, SystemRoot: "C:\\Windows" },
        statSync: alwaysFile,
      });
      expect(launch.command, posixPath).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(launch.args, posixPath).toEqual([
        "/d",
        "/s",
        "/c",
        '"pnpm.cmd --version"',
      ]);
    }
  });

  it("resolves taskkill.exe from validated SystemRoot/windir and falls back once to taskkill on ENOENT", async () => {
    expect(resolveWindowsTaskkill({ SystemRoot: "D:\\WinNT" })).toBe(
      "D:\\WinNT\\System32\\taskkill.exe",
    );
    expect(
      resolveWindowsTaskkill({
        SystemRoot: ".\\relative",
        windir: "E:\\Windows",
      }),
    ).toBe("E:\\Windows\\System32\\taskkill.exe");
    expect(resolveWindowsTaskkill({ SystemRoot: "C:\\Windows:ads" })).toBe(
      SYSTEM32_TASKKILL,
    );

    const enoent = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    for (const mode of ["sync-throw", "async-error"] as const) {
      const invokedCommands: string[] = [];
      const targetChild = new FakeChild(6123);
      const result = await spawnFormalProcess(["pnpm", "--version"], {
        platform: "win32",
        env: { SystemRoot: "D:\\MissingWin" },
        timeoutMs: 40,
        spawnImpl: (command: string) => {
          invokedCommands.push(command);
          if (command === "D:\\MissingWin\\System32\\taskkill.exe") {
            if (mode === "sync-throw") {
              throw enoent;
            }
            const missingKiller = new FakeChild(undefined);
            queueMicrotask(() => {
              missingKiller.emit("error", enoent);
              missingKiller.emit("close", null);
            });
            return missingKiller;
          }
          if (command === "taskkill") {
            const fallbackKiller = new FakeChild(6124);
            queueMicrotask(() => {
              targetChild.emit("close", 1);
              fallbackKiller.emit("close", 0);
            });
            return fallbackKiller;
          }
          return targetChild;
        },
      });

      expect(result.timedOut, mode).toBe(true);
      expect(targetChild.killSignals, mode).toEqual([]);
      expect(invokedCommands, mode).toEqual([
        "D:\\MissingWin\\System32\\cmd.exe",
        "D:\\MissingWin\\System32\\taskkill.exe",
        "taskkill",
      ]);
    }
  });

  it("keeps safe bare batch executables unquoted while force-quoting /, +, :, and @ executables", () => {
    expect(quoteWindowsBatchToken("pnpm.cmd", { isExecutable: true })).toBe(
      "pnpm.cmd",
    );
    expect(
      quoteWindowsBatchToken("C:\\tools\\pnpm.cmd", { isExecutable: true }),
    ).toBe("C:\\tools\\pnpm.cmd");

    for (const exe of [
      "node_modules/.bin/tla.cmd",
      "C:/tools/pnpm.cmd",
      "echo+x.cmd",
      "echo:x.cmd",
      "@tool.cmd",
      ":label.cmd",
    ]) {
      expect(quoteWindowsBatchToken(exe, { isExecutable: true }), exe).toBe(
        `"${exe}"`,
      );
      const launch = resolveFormalCommandLaunch([exe, "arg1"], {
        platform: "win32",
        env: {},
      });
      expect(launch.args, exe).toEqual(["/d", "/s", "/c", `""${exe}" arg1"`]);
    }

    expect(quoteWindowsBatchToken("@linger/node-services")).toBe(
      "@linger/node-services",
    );
  });

  it("scales win32KillFallbackMs with >=100ms floor for short timeouts up to 2000ms for long runs", () => {
    expect(computeWin32KillFallbackMs(0)).toBe(0);
    expect(computeWin32KillFallbackMs(50)).toBe(100);
    expect(computeWin32KillFallbackMs(100)).toBe(100);
    expect(computeWin32KillFallbackMs(150)).toBe(150);
    expect(computeWin32KillFallbackMs(250)).toBe(250);
    expect(computeWin32KillFallbackMs(1_000)).toBe(250);
    expect(computeWin32KillFallbackMs(10_000)).toBe(500);
    expect(computeWin32KillFallbackMs(120_000)).toBe(2_000);
    expect(computeWin32KillFallbackMs(300_000)).toBe(2_000);
  });

  it("preserves uppercase SystemRoot C:\\WINDOWS when resolving and invoking taskkill.exe", async () => {
    const uppercaseTaskkill = "C:\\WINDOWS\\System32\\taskkill.exe";
    expect(resolveWindowsTaskkill({ SystemRoot: "C:\\WINDOWS" })).toBe(
      uppercaseTaskkill,
    );

    const invokedCommands: string[] = [];
    const targetChild = new FakeChild(6200);
    const result = await spawnFormalProcess(["pnpm", "--version"], {
      platform: "win32",
      env: { SystemRoot: "C:\\WINDOWS" },
      timeoutMs: 50,
      spawnImpl: (command: string) => {
        invokedCommands.push(command);
        if (command === uppercaseTaskkill) {
          const killer = new FakeChild(6201);
          queueMicrotask(() => {
            targetChild.emit("close", 1);
            killer.emit("close", 0);
          });
          return killer;
        }
        return targetChild;
      },
    });

    expect(result.timedOut).toBe(true);
    expect(targetChild.killSignals).toEqual([]);
    expect(invokedCommands).toEqual([
      "C:\\WINDOWS\\System32\\cmd.exe",
      uppercaseTaskkill,
    ]);
  });

  it("gives a 90ms taskkill helper room under timeoutMs=100 to kill both parent and grandchild cleanly", async () => {
    const tempDir = mkdtempSync(
      path.join(tmpdir(), "linger-formal-win32-floor-"),
    );
    const grandPidPath = path.join(tempDir, "grand.pid");
    let rootPid: number | undefined;
    let grandPid: number | undefined;
    let rootAliveWhenTaskkillRan = false;
    let killSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 900)"], { stdio: "inherit" });',
        `fs.writeFileSync(${JSON.stringify(grandPidPath)}, String(grand.pid));`,
        "setTimeout(() => {}, 900);",
      ].join("\n");

      const result = await spawnFormalProcess(["node", "-e", parentScript], {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        execPath: process.execPath,
        timeoutMs: 100,
        spawnImpl: (command: string, args: string[]) => {
          if (command === SYSTEM32_TASKKILL) {
            const killer = new FakeChild(99998);
            setTimeout(() => {
              rootAliveWhenTaskkillRan =
                rootPid !== undefined && isPidAlive(rootPid);
              try {
                grandPid = Number(readFileSync(grandPidPath, "utf8").trim());
              } catch {
                grandPid = undefined;
              }
              if (grandPid && isPidAlive(grandPid)) {
                try {
                  process.kill(grandPid, "SIGKILL");
                } catch {
                  // Ignore already exited grandchild.
                }
              }
              if (rootPid && isPidAlive(rootPid)) {
                try {
                  process.kill(rootPid, "SIGKILL");
                } catch {
                  // Ignore already exited parent.
                }
              }
              killer.emit("close", 0);
            }, 90);
            return killer;
          }

          const realChild = spawn(command, args, {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          rootPid = realChild.pid;
          killSpy = vi.spyOn(realChild, "kill");
          return realChild;
        },
      });

      expect(result.timedOut).toBe(true);
      expect(rootPid).toBeGreaterThan(0);
      expect(grandPid).toBeGreaterThan(0);
      expect(rootAliveWhenTaskkillRan).toBe(true);
      expect(killSpy).toBeDefined();
      expect(killSpy).not.toHaveBeenCalled();

      const deadline = Date.now() + 200;
      while (
        Date.now() < deadline &&
        ((rootPid !== undefined && isPidAlive(rootPid)) ||
          (grandPid !== undefined && isPidAlive(grandPid)))
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(rootPid !== undefined && isPidAlive(rootPid)).toBe(false);
      expect(grandPid !== undefined && isPidAlive(grandPid)).toBe(false);
    } finally {
      for (const pid of [grandPid, rootPid]) {
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("falls back once on double ENOENT and unrefs an abandoned primary taskkill helper at most once", async () => {
    const enoent = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

    for (const primaryMode of ["sync-throw", "async-error"] as const) {
      const invokedCommands: string[] = [];
      const targetChild = new FakeChild(6300);
      let primaryUnrefCount = 0;

      const result = await spawnFormalProcess(["pnpm", "--version"], {
        platform: "win32",
        env: { SystemRoot: "D:\\MissingWin" },
        timeoutMs: 40,
        spawnImpl: (command: string) => {
          invokedCommands.push(command);
          if (command === "D:\\MissingWin\\System32\\taskkill.exe") {
            if (primaryMode === "sync-throw") {
              throw enoent;
            }
            const primaryKiller = new FakeChild(undefined);
            primaryKiller.unref = () => {
              primaryUnrefCount += 1;
            };
            queueMicrotask(() => {
              primaryKiller.emit("error", enoent);
              primaryKiller.emit("close", null);
            });
            return primaryKiller;
          }
          if (command === "taskkill") {
            throw enoent;
          }
          return targetChild;
        },
      });

      expect(result, primaryMode).toEqual({
        stdout: "",
        stderr: "",
        output: "",
        exitCode: null,
        timedOut: true,
        error: undefined,
      });
      expect(invokedCommands, primaryMode).toEqual([
        "D:\\MissingWin\\System32\\cmd.exe",
        "D:\\MissingWin\\System32\\taskkill.exe",
        "taskkill",
      ]);
      expect(targetChild.killSignals, primaryMode).toEqual(["SIGKILL"]);
      if (primaryMode === "async-error") {
        expect(primaryUnrefCount).toBe(1);
      }
    }
  });

  it("forwards statSync and killProcessImpl through spawnRecorder", async () => {
    const pnpmJs = "C:\\Users\\ci\\pnpm\\dist\\pnpm.cjs";
    let statCalls = 0;
    const spawnedCommands: Array<{ command: string; args: string[] }> = [];
    const directRes = await spawnRecorder(["pnpm", "--version"], {
      platform: "win32",
      execPath: "C:\\node\\node.exe",
      env: { npm_execpath: pnpmJs },
      statSync: (candidate: string) => {
        statCalls += 1;
        return { isFile: () => candidate === pnpmJs };
      },
      spawnImpl: (command: string, args: string[]) => {
        spawnedCommands.push({ command, args });
        const child = new FakeChild(7001);
        queueMicrotask(() => child.emit("close", 0));
        return child;
      },
    });
    expect(directRes.exitCode).toBe(0);
    expect(statCalls).toBe(1);
    expect(spawnedCommands).toEqual([
      { command: "C:\\node\\node.exe", args: [pnpmJs, "--version"] },
    ]);

    const killedGroups: Array<{ pid: number; signal: string }> = [];
    const stubChild = new FakeChild(7002);
    const timeoutRes = await spawnRecorder(["node", "-e", "0"], {
      platform: "linux",
      timeoutMs: 60,
      spawnImpl: () => stubChild,
      killProcessImpl: (pid: number, signal: string) => {
        killedGroups.push({ pid, signal });
      },
    });
    expect(timeoutRes.timedOut).toBe(true);
    expect(killedGroups).toContainEqual({ pid: -7002, signal: "SIGTERM" });
    expect(killedGroups).toContainEqual({ pid: -7002, signal: "SIGKILL" });
  });
});
