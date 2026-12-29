import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  canSafelySignalAttachedProcess,
  captureAttachedProcessIdentity,
  parseDarwinPsLine,
  parseLinuxProcStat,
  probeAttachedProcessExit,
  readDaemonOwnerFile,
} from "./daemon-process-exit.js";

describe("daemon-process-exit", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it("parses Linux /proc/<pid>/stat including comm names containing spaces and parentheses", () => {
    const stat =
      "4321 (linger (daemon) v2) S 1 4321 4321 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 4 0 987654321 100 50";
    expect(parseLinuxProcStat(stat)).toEqual({
      state: "S",
      startTime: "987654321",
    });
    expect(parseLinuxProcStat("invalid")).toBeUndefined();
  });

  it("parses macOS ps lstart output and normalizes day padding whitespace", () => {
    const line =
      "  501 Ss   Tue Dec  9 15:47:53 2026 /Applications/Linger.app/Contents/Resources/linger-computer-daemon --config /tmp/c.json";
    expect(parseDarwinPsLine(line)).toEqual({
      uid: 501,
      state: "S",
      startTime: "Tue Dec 9 15:47:53 2026",
      command:
        "/Applications/Linger.app/Contents/Resources/linger-computer-daemon --config /tmp/c.json",
    });
    expect(parseDarwinPsLine("501 Z    Tue Dec 29 15:47:53 2026")).toEqual({
      uid: 501,
      state: "Z",
      startTime: "Tue Dec 29 15:47:53 2026",
      command: "",
    });
  });

  it("reads valid daemon.lock/owner.json and rejects malformed or unsafe pids", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-owner-read-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: 42424,
        processGroupId: 42424,
        startTime: "1234567",
        nonce: "nonce-abc",
      }),
    );
    expect(readDaemonOwnerFile(dir)).toEqual({
      ownerFilePath: path.join(lockDir, "owner.json"),
      pid: 42424,
      processGroupId: 42424,
      startTime: "1234567",
      nonce: "nonce-abc",
    });

    // PID 1 and self PID must be rejected as unsafe.
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: 1,
        processGroupId: 1,
        startTime: "1234567",
        nonce: "nonce-root",
      }),
    );
    expect(readDaemonOwnerFile(dir)).toBeUndefined();
  });

  it("verifies Windows owner.json ownership and refuses to signal once owner.json disappears or changes nonce", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-win-owner-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
      },
    );
    const childPid = child.pid!;
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    });

    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: childPid,
        processGroupId: childPid,
        startTime: "2026-12-29T08:00:00Z",
        nonce: "win-nonce-1",
      }),
    );

    const captured = captureAttachedProcessIdentity(childPid, {
      platform: "win32",
      stateDirectory: dir,
    });
    expect(captured).toMatchObject({
      pid: childPid,
      platform: "win32",
      verification: "owner_file",
      ownerNonce: "win-nonce-1",
    });
    expect(canSafelySignalAttachedProcess(captured!)).toBe("signal");

    // Once owner.json nonce changes (or disappears after lease release), signaling is skipped.
    rmSync(lockDir, { recursive: true, force: true });
    expect(canSafelySignalAttachedProcess(captured!)).toBe("skip");
  });

  it.skipIf(process.platform !== "linux")(
    "captures Linux process identity by owner.json/executable, rejects unrelated PIDs, and detects PID reuse via changed startTime",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "lx-linux-proc-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      );
      const childPid = child.pid!;
      cleanups.push(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      });

      // Without owner.json or matching executablePath, live PID must NOT be captured
      // (protects against fake test PIDs colliding with unrelated processes).
      expect(
        captureAttachedProcessIdentity(childPid, {
          platform: "linux",
          stateDirectory: dir,
        }),
      ).toBeUndefined();

      // Matching executablePath captures cleanly via proc_stat.
      const byExe = captureAttachedProcessIdentity(childPid, {
        platform: "linux",
        executablePath: process.execPath,
      });
      expect(byExe).toBeDefined();
      expect(byExe!.verification).toBe("proc_stat");
      expect(probeAttachedProcessExit(byExe!)).toBe(false);
      expect(canSafelySignalAttachedProcess(byExe!)).toBe("signal");

      // Matching owner.json startTime captures via owner_file.
      const parsedStat = parseLinuxProcStat(
        readFileSync(`/proc/${String(childPid)}/stat`, "utf8"),
      );
      expect(parsedStat).toBeDefined();
      const lockDir = path.join(dir, "daemon.lock");
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(lockDir, "owner.json"),
        JSON.stringify({
          pid: childPid,
          processGroupId: childPid,
          startTime: parsedStat!.startTime,
          nonce: "linux-nonce-1",
        }),
      );
      const byOwner = captureAttachedProcessIdentity(childPid, {
        platform: "linux",
        stateDirectory: dir,
      });
      expect(byOwner?.verification).toBe("owner_file");

      // Simulated PID reuse (different startTime): must treat original as exited and never signal!
      const reused = {
        ...byOwner!,
        startTime: `${parsedStat!.startTime}999`,
      };
      expect(probeAttachedProcessExit(reused)).toBe(true);
      expect(canSafelySignalAttachedProcess(reused)).toBe("exited");

      // Real exit is detected promptly.
      const exitedPromise = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      child.kill("SIGKILL");
      await exitedPromise;
      expect(probeAttachedProcessExit(byOwner!)).toBe(true);
      expect(canSafelySignalAttachedProcess(byOwner!)).toBe("exited");
    },
  );
});
