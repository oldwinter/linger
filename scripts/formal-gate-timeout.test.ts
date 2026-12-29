import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  spawnFormalProcess,
  terminateProcessTree,
} from "./formal/process-spawn.mjs";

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
        execPath: process.execPath,
        timeoutMs: 150,
        spawnImpl: (
          command: string,
          args: string[],
          options: Record<string, unknown>,
        ) => {
          if (command === "taskkill") {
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
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        timeoutMs: 40,
        spawnImpl: (command: string) => {
          if (command === "taskkill") {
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
        "  timeoutMs: 80,",
        "  spawnImpl: (cmd) => {",
        '    if (cmd === "taskkill") {',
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
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        timeoutMs: 150,
        spawnImpl: (command: string) => {
          if (command === "taskkill") {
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
