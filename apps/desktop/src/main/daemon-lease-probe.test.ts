import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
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
  isDaemonInstanceLeaseHeld,
  probeDaemonInstanceLeaseState,
  probeInstanceLeaseLock,
  type LeaseFlockProbeExecFileSync,
} from "./daemon-lease-probe.js";
import type { ProcessInspectExecFileSync } from "./daemon-process-exit.js";

describe("daemon-lease-probe", () => {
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

  it.skipIf(process.platform !== "linux")(
    "detects live OS flock on daemon-instance.lock via /proc/locks even without owner.json (R2-P2-1)",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "lx-flock-probe-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const lockPath = path.join(dir, "daemon-instance.lock");
      const readyPath = path.join(dir, "locked.ready");
      const holder = spawn(
        "python3",
        [
          "-c",
          `import fcntl, os, time, sys
f = open(sys.argv[1], "wb")
fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
open(sys.argv[2], "w").write("1")
time.sleep(30)
`,
          lockPath,
          readyPath,
        ],
        { stdio: "ignore" },
      );
      cleanups.push(() => {
        try {
          holder.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      });

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          readFileSync(readyPath);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      expect(isDaemonInstanceLeaseHeld(dir)).toBe(true);

      const exitDone = new Promise<void>((resolve) =>
        holder.once("exit", () => resolve()),
      );
      holder.kill("SIGKILL");
      await exitDone;
      expect(isDaemonInstanceLeaseHeld(dir)).toBe(false);
    },
  );

  it("treats macOS flock state as authoritative over missing or stale 1970 owner.json (R3-P2-1, R3-P2-2)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-darwin-lease-r3-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, "daemon-instance.lock");
    writeFileSync(lockPath, "");
    const sleepPid = spawnUnrelatedChild();

    // (a) Missing owner.json + active macOS flock (perl exit 1) -> lease IS held.
    const lockedPerl: LeaseFlockProbeExecFileSync = (_file, _args, opts) => {
      expect(opts.windowsHide).toBe(true);
      const err = new Error("flock held") as NodeJS.ErrnoException & {
        status?: number;
      };
      err.status = 1;
      throw err;
    };
    expect(
      probeInstanceLeaseLock(dir, {
        platform: "darwin",
        flockExecFile: lockedPerl,
      }),
    ).toBe("held");
    expect(
      isDaemonInstanceLeaseHeld(dir, undefined, {
        platform: "darwin",
        flockExecFile: lockedPerl,
      }),
    ).toBe(true);

    // (b) Stale 1970 owner.json pointing at unrelated live process + unlocked macOS flock (perl exit 0)
    // -> OS lock state is authoritative: lease is NOT held.
    const ownerDir = path.join(dir, "daemon.lock");
    mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(ownerDir, "owner.json"),
      JSON.stringify({
        pid: sleepPid,
        processGroupId: sleepPid,
        startTime: "1970-01-01T00:00:00Z",
        nonce: "stale-1970-nonce",
      }),
    );
    const unlockedPerl: LeaseFlockProbeExecFileSync = () => "";
    expect(
      probeInstanceLeaseLock(dir, {
        platform: "darwin",
        flockExecFile: unlockedPerl,
      }),
    ).toBe("free");
    expect(
      isDaemonInstanceLeaseHeld(
        dir,
        { pid: sleepPid, nonce: "stale-1970-nonce" },
        { platform: "darwin", flockExecFile: unlockedPerl },
      ),
    ).toBe(false);

    // (c) Even with NO daemon-instance.lock on disk, stale 1970 owner.json pointing at live /bin/sleep
    // MUST NOT report lease held.
    rmSync(lockPath, { force: true });
    const fakeSleepPs: ProcessInspectExecFileSync = (_file, args) => {
      const tail = args.includes("uid=,stat=,lstart=,comm=")
        ? "/bin/sleep"
        : "/bin/sleep 60";
      return `  501 S    Tue Dec 29 09:49:49 2026 ${tail}\n`;
    };
    expect(
      isDaemonInstanceLeaseHeld(
        dir,
        { pid: sleepPid, nonce: "stale-1970-nonce" },
        {
          platform: "darwin",
          executablePath: "/tmp/linger-computer-daemon",
          processExecFile: fakeSleepPs,
        },
      ),
    ).toBe(false);
  });

  it("never treats unknown POSIX lock probes as free and passes -- before lockPath (R4-P2-1, R4-Nit-1)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lx-darwin-unknown-r4-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, "daemon-instance.lock");
    writeFileSync(lockPath, "");

    const seenArgs: Array<readonly string[]> = [];
    let attempt = 0;
    const flakyPerl: LeaseFlockProbeExecFileSync = (_file, args, opts) => {
      expect(opts.windowsHide).toBe(true);
      seenArgs.push(args);
      attempt += 1;
      if (attempt === 1) {
        const err = new Error("ETIMEDOUT") as NodeJS.ErrnoException;
        err.code = "ETIMEDOUT";
        throw err;
      }
      if (attempt === 2) {
        const err = new Error("probe err") as NodeJS.ErrnoException & {
          status?: number;
        };
        err.status = 2;
        throw err;
      }
      if (attempt === 3) {
        const err = new Error("flock held") as NodeJS.ErrnoException & {
          status?: number;
        };
        err.status = 1;
        throw err;
      }
      return "";
    };

    // Attempt 1 (ETIMEDOUT) and Attempt 2 (exit 2): unknown, NEVER treated as free.
    expect(
      probeDaemonInstanceLeaseState(dir, undefined, {
        platform: "darwin",
        flockExecFile: flakyPerl,
      }),
    ).toBe("unknown");
    expect(
      isDaemonInstanceLeaseHeld(dir, undefined, {
        platform: "darwin",
        flockExecFile: flakyPerl,
      }),
    ).toBe(true);
    // Attempt 3 (exit 1): held.
    expect(
      probeDaemonInstanceLeaseState(dir, undefined, {
        platform: "darwin",
        flockExecFile: flakyPerl,
      }),
    ).toBe("held");
    // Attempt 4 (exit 0): free.
    expect(
      probeDaemonInstanceLeaseState(dir, undefined, {
        platform: "darwin",
        flockExecFile: flakyPerl,
      }),
    ).toBe("free");

    expect(seenArgs.length).toBe(4);
    for (const args of seenArgs) {
      expect(args[0]).toBe("-e");
      expect(args[2]).toBe("--");
      expect(args[3]).toBe(lockPath);
    }

    // Exit 3 (ENOENT race in Perl) maps to absent -> free when owner.json is absent.
    const enoentPerl: LeaseFlockProbeExecFileSync = () => {
      const err = new Error("enoent") as NodeJS.ErrnoException & {
        status?: number;
      };
      err.status = 3;
      throw err;
    };
    expect(
      probeInstanceLeaseLock(dir, {
        platform: "darwin",
        flockExecFile: enoentPerl,
      }),
    ).toBe("absent");
  });

  it.skipIf(process.platform === "win32")(
    "probes unlocked mode 0400 legacy daemon.lock as free via real Perl flock without EBADF false held (R4-P2-2, R4-Nit-1)",
    async () => {
      const parent = mkdtempSync(path.join(os.tmpdir(), "lx-perl-flock-r4-"));
      const dir = path.join(parent, "-dash-state");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const legacyLock = path.join(dir, "daemon.lock");
      writeFileSync(legacyLock, "legacy\n", { mode: 0o400 });
      chmodSync(legacyLock, 0o400);
      cleanups.push(() => {
        try {
          chmodSync(legacyLock, 0o600);
        } catch {
          // Ignore cleanup errors.
        }
        rmSync(parent, { recursive: true, force: true });
      });

      const realPerlExec: LeaseFlockProbeExecFileSync = (file, args, opts) =>
        execFileSync(file, args, opts);

      // Unlocked mode 0400 legacy daemon.lock MUST return "free" (exit 0, not EBADF exit 1).
      expect(
        probeInstanceLeaseLock(dir, {
          platform: "darwin",
          flockExecFile: realPerlExec,
        }),
      ).toBe("free");
      expect(
        probeDaemonInstanceLeaseState(dir, undefined, {
          platform: "darwin",
          flockExecFile: realPerlExec,
        }),
      ).toBe("free");
      if (process.platform === "darwin") {
        expect(probeInstanceLeaseLock(dir)).toBe("free");
      }

      // Hold a real exclusive flock on the mode 0400 file from a child process -> MUST return "held".
      const holder = spawn(
        "/usr/bin/perl",
        [
          "-e",
          "use strict; use Fcntl ':flock'; $|=1; open(my $fh, '<', $ARGV[0]) or die $!; flock($fh, LOCK_EX) or die $!; print \"LOCKED\\n\"; <STDIN>;",
          "--",
          legacyLock,
        ],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      cleanups.push(() => {
        try {
          holder.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      });
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once("data", () => resolve());
        holder.once("exit", (code) =>
          reject(new Error(`flock holder exited early: ${String(code)}`)),
        );
      });

      expect(
        probeInstanceLeaseLock(dir, {
          platform: "darwin",
          flockExecFile: realPerlExec,
        }),
      ).toBe("held");
      if (process.platform === "darwin") {
        expect(probeInstanceLeaseLock(dir)).toBe("held");
      }

      // Release lock -> immediately returns "free" again.
      const holderExited = new Promise<void>((resolve) =>
        holder.once("exit", () => resolve()),
      );
      holder.stdin.end();
      await holderExited;
      expect(
        probeInstanceLeaseLock(dir, {
          platform: "darwin",
          flockExecFile: realPerlExec,
        }),
      ).toBe("free");

      // Unreadable mode 0000 lock file (non-root) MUST return "unknown" (exit 2), NEVER false "held".
      if (process.geteuid?.() !== 0) {
        const unreadableLock = path.join(dir, "daemon-instance.lock");
        writeFileSync(unreadableLock, "", { mode: 0o600 });
        chmodSync(unreadableLock, 0o000);
        cleanups.push(() => {
          try {
            chmodSync(unreadableLock, 0o600);
          } catch {
            // Ignore cleanup errors.
          }
        });
        expect(
          probeInstanceLeaseLock(dir, {
            platform: "darwin",
            flockExecFile: realPerlExec,
          }),
        ).toBe("unknown");
        expect(
          probeDaemonInstanceLeaseState(dir, undefined, {
            platform: "darwin",
            flockExecFile: realPerlExec,
          }),
        ).toBe("unknown");
      }
    },
  );
});
