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
  parseWindowsProcessInspectOutput,
  probeAttachedProcessExit,
  readDaemonOwnerFile,
  type ProcessInspectExecFileSync,
} from "./daemon-process-exit.js";

function formatAnsicInTimeZone(epochMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    year: "numeric",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const get = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  const day = get("day").padStart(2, " ");
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("weekday")} ${get("month")} ${day} ${hour}:${get("minute")}:${get("second")} ${get("year")}`;
}

describe("daemon-process-exit", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  function spawnUnrelatedChild(): number {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const pid = child.pid!;
    cleanups.push(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    });
    return pid;
  }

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
    // Preserves literal trailing and path-component-leading ASCII spaces (R5-P1-1).
    expect(
      parseDarwinPsLine(
        "  501 S    Tue Dec 29 09:49:49 2026     /tmp/dir/linger-computer-daemon \n",
      ),
    ).toEqual({
      uid: 501,
      state: "S",
      startTime: "Tue Dec 29 09:49:49 2026",
      command: "/tmp/dir/linger-computer-daemon ",
    });
  });

  it("parses Windows process inspection JSON output cleanly", () => {
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":4242,"fileTime":"133800123456789012","exe":"C:\\\\Linger\\\\linger-computer-daemon.exe"}',
        4242,
      ),
    ).toEqual({
      pid: 4242,
      startTime: "windows:133800123456789012",
      executablePath: "C:\\Linger\\linger-computer-daemon.exe",
    });
    expect(parseWindowsProcessInspectOutput('{"missing":true}', 4242)).toBe(
      "esrch",
    );
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":9999,"fileTime":"133800123456789012","exe":"C:\\\\Linger\\\\daemon.exe"}',
        4242,
      ),
    ).toBeUndefined();
    // Fractional/malformed PIDs and lossy numeric fileTime must be rejected (R2-P1-2).
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":1234.5,"fileTime":"133800123456789012","exe":"C:\\\\Linger\\\\daemon.exe"}',
        1234,
      ),
    ).toBeUndefined();
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":"1234.5","fileTime":"133800123456789012","exe":"C:\\\\Linger\\\\daemon.exe"}',
        1234,
      ),
    ).toBeUndefined();
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":"1234abc","fileTime":"133800123456789012","exe":"C:\\\\Linger\\\\daemon.exe"}',
        1234,
      ),
    ).toBeUndefined();
    expect(
      parseWindowsProcessInspectOutput(
        '{"pid":1234,"fileTime":133800123456789012,"exe":"C:\\\\Linger\\\\daemon.exe"}',
        1234,
      ),
    ).toBeUndefined();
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

    // PID 1 and fractional PIDs must be rejected as unsafe (R2-P1-2).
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

    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: 1234.5,
        processGroupId: 1234,
        startTime: "1234567",
        nonce: "nonce-frac",
      }),
    );
    expect(readDaemonOwnerFile(dir)).toBeUndefined();
  });

  it("never authorizes signaling an unrelated live process on win32 from stale owner.json alone (R1-P1-2)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-win-stale-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const unrelatedPid = spawnUnrelatedChild();

    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: unrelatedPid,
        processGroupId: unrelatedPid,
        startTime: "windows:133800100000000000",
        nonce: "stale-win-nonce-1",
      }),
    );

    // Case 1: Live Windows OS inspection unavailable -> owner.json alone MUST NOT authorize signaling.
    const unverified = captureAttachedProcessIdentity(unrelatedPid, {
      platform: "win32",
      stateDirectory: dir,
      executablePath: "C:\\Linger\\linger-computer-daemon.exe",
    });
    expect(unverified).toMatchObject({
      pid: unrelatedPid,
      platform: "win32",
      osVerified: false,
    });
    expect(canSafelySignalAttachedProcess(unverified!)).toBe("skip");

    // Even a manually forged osVerified=true identity refuses to signal when live inspection fails.
    expect(
      canSafelySignalAttachedProcess({ ...unverified!, osVerified: true }),
    ).toBe("skip");

    // Case 2: Live Windows OS inspection reports an unrelated process (different creation time & exe).
    const unrelatedWinExec: ProcessInspectExecFileSync = () =>
      JSON.stringify({
        pid: unrelatedPid,
        fileTime: "133800999999999999",
        exe: "C:\\Windows\\System32\\sleep.exe",
      });
    expect(
      captureAttachedProcessIdentity(unrelatedPid, {
        platform: "win32",
        stateDirectory: dir,
        executablePath: "C:\\Linger\\linger-computer-daemon.exe",
        execFile: unrelatedWinExec,
      }),
    ).toBeUndefined();

    // Case 2b (R2-P1-2): Reused PID + SAME executable with conflicting owner.json FILETIME
    // MUST be rejected (no win32_process fallback!).
    const reusedSameExeWinExec: ProcessInspectExecFileSync = () =>
      JSON.stringify({
        pid: unrelatedPid,
        fileTime: "133800999999999999",
        exe: "C:\\Linger\\linger-computer-daemon.exe",
      });
    expect(
      captureAttachedProcessIdentity(unrelatedPid, {
        platform: "win32",
        stateDirectory: dir,
        executablePath: "C:\\Linger\\linger-computer-daemon.exe",
        execFile: reusedSameExeWinExec,
      }),
    ).toBeUndefined();

    // Case 3: Live Windows OS inspection positively matches creation time & executable -> authorizes signaling,
    // enforces exact 0-tick BigInt FILETIME equality post-capture (R2-P1-2), and fails closed on errors.
    let liveFileTime = "133800100000000000";
    let liveExe = "C:\\Linger\\linger-computer-daemon.exe";
    let shouldFail = false;
    const liveWinExec: ProcessInspectExecFileSync = (_file, _args, opts) => {
      expect(opts.windowsHide).toBe(true);
      if (shouldFail) throw new Error("Access denied");
      return JSON.stringify({
        pid: unrelatedPid,
        fileTime: liveFileTime,
        exe: liveExe,
      });
    };
    const verified = captureAttachedProcessIdentity(unrelatedPid, {
      platform: "win32",
      stateDirectory: dir,
      executablePath: "C:\\Linger\\linger-computer-daemon.exe",
      execFile: liveWinExec,
    });
    expect(verified).toMatchObject({
      pid: unrelatedPid,
      platform: "win32",
      osVerified: true,
      startTime: "windows:133800100000000000",
    });
    expect(
      canSafelySignalAttachedProcess(verified!, { execFile: liveWinExec }),
    ).toBe("signal");

    // Post-capture FILETIME delta of 1 tick or 9999 ticks MUST be rejected (0-tick tolerance, R2-P1-2).
    for (const driftedFileTime of [
      "133800100000000001",
      "133800100000009999",
    ]) {
      liveFileTime = driftedFileTime;
      expect(
        probeAttachedProcessExit(verified!, {
          deepCheck: true,
          execFile: liveWinExec,
        }),
      ).toBe(true);
      expect(
        canSafelySignalAttachedProcess(verified!, { execFile: liveWinExec }),
      ).toBe("exited");
    }
    liveFileTime = "133800100000000000";

    // If live inspection fails with access denied -> fail closed ("skip").
    shouldFail = true;
    expect(
      canSafelySignalAttachedProcess(verified!, { execFile: liveWinExec }),
    ).toBe("skip");

    // If OS reused the PID for sleep.exe -> report "exited" and never signal.
    shouldFail = false;
    liveFileTime = "133800999999999999";
    liveExe = "C:\\Windows\\System32\\sleep.exe";
    expect(
      probeAttachedProcessExit(verified!, {
        deepCheck: true,
        execFile: liveWinExec,
      }),
    ).toBe(true);
    expect(
      canSafelySignalAttachedProcess(verified!, { execFile: liveWinExec }),
    ).toBe("exited");
  });

  it("never authorizes signaling an unrelated live process on macOS when /bin/ps fails with EPERM (R1-P1-2)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-darwin-eperm-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const unrelatedPid = spawnUnrelatedChild();

    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: unrelatedPid,
        processGroupId: unrelatedPid,
        startTime: "Tue Dec 29 08:00:00 2026",
        nonce: "stale-darwin-nonce-1",
      }),
    );

    const epermPs: ProcessInspectExecFileSync = () => {
      const err = new Error("spawn EPERM") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    };

    const captured = captureAttachedProcessIdentity(unrelatedPid, {
      platform: "darwin",
      stateDirectory: dir,
      expectedUid: 501,
      execFile: epermPs,
    });
    expect(captured).toMatchObject({
      pid: unrelatedPid,
      platform: "darwin",
      osVerified: false,
    });
    // Stale owner.json + EPERM on /bin/ps MUST refuse to signal ("skip").
    expect(
      canSafelySignalAttachedProcess(captured!, { execFile: epermPs }),
    ).toBe("skip");
    // Even if previously osVerified, a subsequent /bin/ps EPERM MUST refuse to signal.
    expect(
      canSafelySignalAttachedProcess(
        { ...captured!, osVerified: true },
        { execFile: epermPs },
      ),
    ).toBe("skip");
  });

  it("pins LC_ALL=C and TZ=UTC on macOS /bin/ps so changing process.env.TZ does not falsely mark a live child exited (R1-P2-3)", () => {
    const originalTz = process.env.TZ;
    cleanups.push(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    const childPid = spawnUnrelatedChild();
    const fixedStartEpochMs = Date.UTC(2026, 11, 29, 7, 47, 53);
    const seenEnvs: Array<{ lcAll?: string; tz?: string }> = [];

    // Simulate real macOS /bin/ps -o lstart=,comm= which formats start time in options.env.TZ.
    const tzSensitivePs: ProcessInspectExecFileSync = (_file, args, opts) => {
      seenEnvs.push({ lcAll: opts.env?.LC_ALL, tz: opts.env?.TZ });
      const effectiveTz = opts.env?.TZ || process.env.TZ || "UTC";
      const formatted = formatAnsicInTimeZone(fixedStartEpochMs, effectiveTz);
      const isComm = args.includes("uid=,stat=,lstart=,comm=");
      const tail = isComm
        ? "/Applications/Linger.app/Contents/Resources/linger-computer-daemon"
        : "/Applications/Linger.app/Contents/Resources/linger-computer-daemon --config /tmp/c.json";
      return `  501 Ss   ${formatted} ${tail}\n`;
    };

    process.env.TZ = "America/Los_Angeles";
    const captured = captureAttachedProcessIdentity(childPid, {
      platform: "darwin",
      executablePath:
        "/Applications/Linger.app/Contents/Resources/linger-computer-daemon",
      expectedUid: 501,
      execFile: tzSensitivePs,
    });
    expect(captured).toBeDefined();
    expect(captured!.osVerified).toBe(true);
    expect(captured!.startTime).toBe("Tue Dec 29 07:47:53 2026");

    // Switching process.env.TZ to UTC and Asia/Shanghai must NOT break live identity verification.
    for (const nextTz of ["UTC", "Asia/Shanghai", "America/New_York"]) {
      process.env.TZ = nextTz;
      expect(
        probeAttachedProcessExit(captured!, {
          deepCheck: true,
          execFile: tzSensitivePs,
        }),
      ).toBe(false);
      expect(
        canSafelySignalAttachedProcess(captured!, { execFile: tzSensitivePs }),
      ).toBe("signal");
    }

    expect(seenEnvs.length).toBeGreaterThanOrEqual(7);
    for (const env of seenEnvs) {
      expect(env).toEqual({ lcAll: "C", tz: "UTC" });
    }
  });

  it("enforces strict Darwin executable verification and 0-second UTC timestamp reconciliation (R3-P1-1)", () => {
    const originalTz = process.env.TZ;
    cleanups.push(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });
    process.env.TZ = "Asia/Shanghai";

    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-darwin-r3-p1-1-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const livePid = spawnUnrelatedChild();

    const writeOwner = (startTime: string): void => {
      writeFileSync(
        path.join(lockDir, "owner.json"),
        JSON.stringify({
          pid: livePid,
          processGroupId: livePid,
          startTime,
          nonce: "r3-p1-1-nonce",
        }),
      );
    };

    // Live process started at 2026-12-29T09:49:49Z (= 17:49:49+08:00).
    let psComm = "/bin/sleep";
    let psCommand = "/bin/sleep 60";
    const psUtcLstart = "Tue Dec 29 09:49:49 2026";
    const fakeDarwinPs: ProcessInspectExecFileSync = (_file, args) => {
      const tail = args.includes("uid=,stat=,lstart=,comm=")
        ? psComm
        : psCommand;
      return `  501 S    ${psUtcLstart} ${tail}\n`;
    };

    // (a) Unrelated /bin/sleep MUST be rejected when expectedExecutablePath is /tmp/linger-computer-daemon,
    // even when owner.json timestamp matches to the exact second!
    writeOwner("2026-12-29T09:49:49Z");
    expect(
      captureAttachedProcessIdentity(livePid, {
        platform: "darwin",
        stateDirectory: dir,
        executablePath: "/tmp/linger-computer-daemon",
        expectedUid: 501,
        execFile: fakeDarwinPs,
      }),
    ).toBeUndefined();

    // Even a previously captured owner_file identity MUST NOT signal /bin/sleep.
    expect(
      canSafelySignalAttachedProcess(
        {
          pid: livePid,
          platform: "darwin",
          verification: "owner_file",
          osVerified: true,
          startTime: psUtcLstart,
          executablePath: "/tmp/linger-computer-daemon",
          expectedUid: 501,
        },
        { execFile: fakeDarwinPs },
      ),
    ).toBe("exited");

    // Now simulate the actual daemon binary at the exact same timestamp.
    psComm = "/tmp/linger-computer-daemon";
    psCommand = "/tmp/linger-computer-daemon --config /tmp/c.json";

    // (b) 1-second earlier timestamps (17:49:48+08:00, 09:49:48Z, or local ANSIC 17:49:48) MUST be rejected!
    for (const staleOneSecondOff of [
      "2026-12-29T09:49:48Z",
      "2026-12-29T17:49:48+08:00",
      "Tue Dec 29 17:49:48 2026",
    ]) {
      writeOwner(staleOneSecondOff);
      expect(
        captureAttachedProcessIdentity(livePid, {
          platform: "darwin",
          stateDirectory: dir,
          executablePath: "/tmp/linger-computer-daemon",
          expectedUid: 501,
          execFile: fakeDarwinPs,
        }),
      ).toBeUndefined();
    }

    // (c) Stale 09:49:49+08:00 (8 hours earlier) AND stale local ANSIC "Tue Dec 29 09:49:49 2026"
    // (equal to raw UTC text, 8 hours earlier in +08:00) AND ambiguous bare ISO MUST all be rejected!
    for (const staleWrongTz of [
      "2026-12-29T09:49:49+08:00",
      "Tue Dec 29 09:49:49 2026",
      "2026-12-29T09:49:49",
    ]) {
      writeOwner(staleWrongTz);
      expect(
        captureAttachedProcessIdentity(livePid, {
          platform: "darwin",
          stateDirectory: dir,
          executablePath: "/tmp/linger-computer-daemon",
          expectedUid: 501,
          execFile: fakeDarwinPs,
        }),
      ).toBeUndefined();
    }

    // (d) Exact RFC3339 UTC, RFC3339 +08:00, and Go local ANSIC (17:49:49 in +08:00) + matching exe -> accepted!
    for (const validTs of [
      "2026-12-29T09:49:49Z",
      "2026-12-29T17:49:49+08:00",
      "Tue Dec 29 17:49:49 2026",
    ]) {
      writeOwner(validTs);
      const captured = captureAttachedProcessIdentity(livePid, {
        platform: "darwin",
        stateDirectory: dir,
        executablePath: "/tmp/linger-computer-daemon",
        expectedUid: 501,
        execFile: fakeDarwinPs,
      });
      expect(captured).toBeDefined();
      expect(captured!.osVerified).toBe(true);
      expect(
        canSafelySignalAttachedProcess(captured!, { execFile: fakeDarwinPs }),
      ).toBe("signal");
    }
  });

  function setupDarwinExeFixture(prefix: string) {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lockDir = path.join(dir, "daemon.lock");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const livePid = spawnUnrelatedChild();
    const psUtcLstart = "Tue Dec 29 09:49:49 2026";
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        pid: livePid,
        processGroupId: livePid,
        startTime: "2026-12-29T09:49:49Z",
        nonce: `${prefix}nonce`,
      }),
    );
    const state = { comm: "", command: "" };
    const fakeDarwinPs: ProcessInspectExecFileSync = (_file, args) =>
      `  501 S    ${psUtcLstart} ${args.includes("uid=,stat=,lstart=,comm=") ? state.comm : state.command}\n`;
    const assertOutcomeBoth = (
      executablePath: string,
      expectedSignal: "exited" | "skip",
    ): void => {
      for (const opts of [
        { stateDirectory: dir },
        {} as Record<string, never>,
      ]) {
        expect(
          captureAttachedProcessIdentity(livePid, {
            platform: "darwin",
            ...opts,
            executablePath,
            expectedUid: 501,
            execFile: fakeDarwinPs,
          }),
        ).toBeUndefined();
      }
      for (const verification of ["owner_file", "ps_lstart"] as const) {
        const preCaptured = {
          pid: livePid,
          platform: "darwin" as const,
          verification,
          osVerified: true,
          startTime: psUtcLstart,
          executablePath,
          expectedUid: 501,
        };
        expect(
          probeAttachedProcessExit(preCaptured, {
            deepCheck: true,
            execFile: fakeDarwinPs,
          }),
        ).toBe(expectedSignal === "exited");
        expect(
          canSafelySignalAttachedProcess(preCaptured, {
            execFile: fakeDarwinPs,
          }),
        ).toBe(expectedSignal);
      }
    };
    const assertRejectedBoth = (executablePath: string): void =>
      assertOutcomeBoth(executablePath, "exited");
    const assertAmbiguousBoth = (executablePath: string): void =>
      assertOutcomeBoth(executablePath, "skip");
    return {
      dir,
      livePid,
      state,
      fakeDarwinPs,
      assertRejectedBoth,
      assertAmbiguousBoth,
    };
  }

  it("rejects Darwin binaries with spaces like 'linger-computer-daemon Helper' on both owner_file and ps_lstart paths (R4-P1-1)", () => {
    const f = setupDarwinExeFixture("lx-darwin-r4-p1-1-");
    const expectedBinary = "/tmp/dir/linger-computer-daemon";
    const helperBinary = "/tmp/dir/linger-computer-daemon Helper";
    f.state.comm = helperBinary;
    f.state.command = `${helperBinary} --type=renderer`;

    f.assertRejectedBoth(expectedBinary);

    const helperCaptured = captureAttachedProcessIdentity(f.livePid, {
      platform: "darwin",
      executablePath: helperBinary,
      expectedUid: 501,
      execFile: f.fakeDarwinPs,
    });
    expect(helperCaptured?.osVerified).toBe(true);
    expect(
      canSafelySignalAttachedProcess(helperCaptured!, {
        execFile: f.fakeDarwinPs,
      }),
    ).toBe("signal");

    // On macOS, interpreter command lines with whitespace after the script are
    // ambiguous (never signal, never falsely exited); single space-free script matches.
    f.state.comm = "/opt/homebrew/bin/node";
    f.state.command = "/opt/homebrew/bin/node /tmp/dir/daemon-old.mjs Helper";
    f.assertAmbiguousBoth("/tmp/dir/daemon-old.mjs");

    f.state.command = "/opt/homebrew/bin/node /tmp/dir/other-daemon.mjs";
    f.assertRejectedBoth("/tmp/dir/daemon-old.mjs");

    f.state.command = "/opt/homebrew/bin/node /tmp/dir/daemon-old.mjs";
    const scriptCaptured = captureAttachedProcessIdentity(f.livePid, {
      platform: "darwin",
      executablePath: "/tmp/dir/daemon-old.mjs",
      expectedUid: 501,
      execFile: f.fakeDarwinPs,
    });
    expect(scriptCaptured?.osVerified).toBe(true);
    expect(
      canSafelySignalAttachedProcess(scriptCaptured!, {
        execFile: f.fakeDarwinPs,
      }),
    ).toBe("signal");
  });

  it("preserves trailing space in Darwin comm= and rejects 'linger-computer-daemon ' on both owner_file and ps_lstart paths (R5-P1-1)", () => {
    const f = setupDarwinExeFixture("lx-darwin-r5-p1-1-");
    const expectedBinary = path.join(f.dir, "linger-computer-daemon");
    const trailingSpaceBinary = `${expectedBinary} `;
    f.state.comm = trailingSpaceBinary;
    f.state.command = `${trailingSpaceBinary} --config /tmp/c.json`;

    f.assertRejectedBoth(expectedBinary);

    const exactSpaceCaptured = captureAttachedProcessIdentity(f.livePid, {
      platform: "darwin",
      stateDirectory: f.dir,
      executablePath: trailingSpaceBinary,
      expectedUid: 501,
      execFile: f.fakeDarwinPs,
    });
    expect(exactSpaceCaptured?.osVerified).toBe(true);
    expect(
      canSafelySignalAttachedProcess(exactSpaceCaptured!, {
        execFile: f.fakeDarwinPs,
      }),
    ).toBe("signal");

    f.state.comm = "/tmp/node ";
    f.state.command = `/tmp/node  ${expectedBinary}`;
    f.assertRejectedBoth(expectedBinary);
  });

  it("treats whitespace-containing macOS interpreter command lines as ambiguous without mutable filesystem probing (R5-P1-2, R6-P1-1)", () => {
    const f = setupDarwinExeFixture("lx-darwin-r6-p1-1-");
    const expectedScript = path.join(f.dir, "linger-computer-daemon");
    writeFileSync(expectedScript, "#!/usr/bin/env node\n");
    const gatewayScript = `${expectedScript} --gateway-only`;
    const dashCopyScript = `${expectedScript} - Copy`;
    f.state.comm = "/opt/homebrew/bin/node";

    // R6 scenario 1 & 2: flattened "node <script> --gateway-only" is mathematically
    // ambiguous regardless of whether sibling "<script> --gateway-only" exists,
    // is created, or is renamed/deleted while running: capture=undefined,
    // probeAttachedProcessExit=false (never falsely exited), signal="skip" (never signal).
    f.state.command = `${f.state.comm} ${gatewayScript}`;
    f.assertAmbiguousBoth(expectedScript);

    writeFileSync(gatewayScript, "#!/usr/bin/env node\n");
    f.assertAmbiguousBoth(expectedScript);

    rmSync(gatewayScript, { force: true });
    f.assertAmbiguousBoth(expectedScript);

    // Other whitespace-containing flattened commands ("- Copy", trailing space,
    // extra flags) also fail closed as ambiguous without filesystem probing.
    f.state.command = `${f.state.comm} ${dashCopyScript}`;
    f.assertAmbiguousBoth(expectedScript);
    f.state.command = `${f.state.comm} ${expectedScript} `;
    f.assertAmbiguousBoth(expectedScript);

    // Zero-arg interpreter with no script arg or different space-free script -> mismatch ("exited").
    f.state.command = f.state.comm;
    f.assertRejectedBoth(expectedScript);
    f.state.command = `${f.state.comm} ${path.join(f.dir, "other-daemon")}`;
    f.assertRejectedBoth(expectedScript);

    // Exact space-free zero-arg "node <expectedScript>" -> unambiguous "match"
    // regardless of sibling files created on disk!
    writeFileSync(gatewayScript, "#!/usr/bin/env node\n");
    f.state.command = `${f.state.comm} ${expectedScript}`;
    const captured = captureAttachedProcessIdentity(f.livePid, {
      platform: "darwin",
      stateDirectory: f.dir,
      executablePath: expectedScript,
      expectedUid: 501,
      execFile: f.fakeDarwinPs,
    });
    expect(captured?.osVerified).toBe(true);
    expect(
      probeAttachedProcessExit(captured!, {
        deepCheck: true,
        execFile: f.fakeDarwinPs,
      }),
    ).toBe(false);
    expect(
      canSafelySignalAttachedProcess(captured!, { execFile: f.fakeDarwinPs }),
    ).toBe("signal");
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
      expect(byExe!.osVerified).toBe(true);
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
      expect(byOwner?.osVerified).toBe(true);

      // Mismatched executablePath MUST reject even when owner.json startTime matches (R3-P1-1).
      expect(
        captureAttachedProcessIdentity(childPid, {
          platform: "linux",
          stateDirectory: dir,
          executablePath: "/tmp/linger-computer-daemon",
        }),
      ).toBeUndefined();

      // Simulated PID reuse (different startTime): must treat original as exited and never signal.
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
