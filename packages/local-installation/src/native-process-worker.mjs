// Persistent owner of one native service group. Only redacted lines reach disk.
import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { renameRetrying } from "./fs-retry.ts";
import { POSTGRES_DISK_FULL } from "./postgres-space.ts";
import {
  openRotatingNativeLog,
  validNativeLogRotation,
} from "./native-log-rotation.ts";
import { lineRedactor } from "./redaction.ts";
import {
  nativeLeaseProcesses,
  nativeProcessIdentity,
} from "./native-process-identity.ts";
import {
  WITHOUT_ADMINISTRATORS_SCRIPT,
  windowsCommandLine,
} from "./windows-restricted-token.ts";

const file = process.argv[2];
// Absent for a service nothing restarts; native-process.ts sets the values.
const validRestart = (policy) =>
  policy === undefined ||
  (policy !== null &&
    typeof policy === "object" &&
    Array.isArray(policy.delaysMs) &&
    policy.delaysMs.length > 0 &&
    policy.delaysMs.every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) &&
    [policy.windowMs, policy.limit, policy.armAfterMs].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ));
/**
 * Ends what an exited service left running under this lease, SIGTERM first
 * and SIGKILL after five seconds, rechecking each process's lease right
 * before signalling it. Windows links descendants only through their
 * parent, so there the exited service's are already out of reach.
 */
async function endLeftovers(lease, shouldStop) {
  if (process.platform === "win32") return;
  const deadline = Date.now() + 7_000;
  for (let signal = "SIGTERM"; ; ) {
    if (shouldStop?.()) return;
    const owned = await nativeLeaseProcesses(lease).catch(() => []);
    if (!owned.length || Date.now() >= deadline) return;
    for (const { pid, birth } of owned) {
      if (shouldStop?.()) return;
      if ((await nativeProcessIdentity(pid, lease, false)) === birth)
        try {
          process.kill(pid, signal);
        } catch {
          // Already gone.
        }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (Date.now() >= deadline - 2_000) signal = "SIGKILL";
  }
}
// Windows reports neither owner nor mode bits; the native directory ACL,
// repaired by privateDirectory, is what keeps these files private there.
const privateOwner = (info) =>
  process.platform === "win32" ||
  (info.uid === process.getuid?.() && !(info.mode & 0o077));
let output;
let logClosed = false;
const closeLog = () => {
  if (logClosed || !output) return;
  logClosed = true;
  output.close();
};
const notifyParent = (message) => {
  if (!process.connected || typeof process.send !== "function") return;
  try {
    process.send(message, () => {
      // Parent may have disconnected or aborted before receiving the message.
    });
  } catch {
    // Ignore ERR_IPC_DISCONNECTED / ERR_IPC_CHANNEL_CLOSED / EPIPE.
  }
};
let parentDisconnected = !process.connected;
process.on("disconnect", () => {
  parentDisconnected = true;
});
try {
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let job;
  try {
    const info = await input.stat();
    if (!info.isFile() || !privateOwner(info))
      throw new Error("Unsafe native job");
    job = JSON.parse(await input.readFile("utf8"));
  } finally {
    await input.close();
  }
  await rm(file, { force: true });
  if (
    typeof job.executable !== "string" ||
    !Array.isArray(job.args) ||
    job.args.some((value) => typeof value !== "string") ||
    typeof job.cwd !== "string" ||
    typeof job.log !== "string" ||
    typeof job.name !== "string" ||
    !/^[a-z-]+$/.test(job.name) ||
    !validRestart(job.restart) ||
    !validNativeLogRotation(job.logRotation) ||
    !job.env ||
    job.env.LINGER_NATIVE_PROCESS_LEASE !==
      process.env.LINGER_NATIVE_PROCESS_LEASE ||
    !Array.isArray(job.redactions) ||
    ![undefined, true].includes(job.withoutAdministrators)
  )
    throw new Error("Invalid native job");
  output = openRotatingNativeLog({
    file: job.log,
    serviceName: job.name,
    isPrivateOwner: privateOwner,
    ...(job.logRotation
      ? {
          maxBytes: job.logRotation.maxBytes,
          maxRotations: job.logRotation.maxRotations,
        }
      : {}),
  });
  const secrets = job.redactions
    .filter((value) => typeof value === "string" && value.length)
    .sort((a, b) => b.length - a.length);
  const append = (line) => output.append(line);
  let diskFullAt;
  const streams = [0, 1].map((index) =>
    lineRedactor((line) => {
      if (
        job.name === "postgres" &&
        index === 1 &&
        line.startsWith("[linger-pg:53100] ")
      )
        diskFullAt = Date.now();
      for (const secret of secrets)
        line = line.replaceAll(secret, "[REDACTED]");
      append(line);
    }),
  );
  // One grep-friendly line per supervisor decision, beside the service's own.
  const note = (text) => append(`[linger-supervisor] ${job.name} ${text}\n`);
  const lease = process.env.LINGER_NATIVE_PROCESS_LEASE;
  // The installer writes this file before it signals an intended stop
  // (stopNativeProcess), so an exit it caused is never restarted.
  const stopRequest = file.replace(/\.job$/, ".stop");
  const jobDir = path.dirname(file);
  // Reserve an empty directory entry while there is space. Publishing the
  // cause must not depend on appending to postgres.log or allocating data.
  const marker = path.join(jobDir, POSTGRES_DISK_FULL);
  // Keep the two names the same byte length even on a completely full volume.
  const reserve = path.join(jobDir, "postgres.disk-okay");
  const resetSpaceMarker = async () => {
    try {
      await renameRetrying(marker, reserve, { timeoutMs: 100 });
    } catch {
      try {
        const handle = await open(reserve, "wx", 0o600);
        await handle.close();
      } catch {
        // Already reserved or storage is unavailable. Never block a launch.
      }
    }
  };
  const logDir = path.dirname(job.log);
  const stopRequested = () => existsSync(stopRequest);
  const shouldShutdownOnTerm = () =>
    stopRequested() || !existsSync(jobDir) || !existsSync(logDir);
  let activeRun;
  let cancelBackoff;
  let termRequested = false;
  let termCleanupPromise;
  let forceCleanupTimer;
  const isChildAlive = () =>
    Boolean(
      activeRun?.child &&
      activeRun.child.exitCode === null &&
      activeRun.child.signalCode === null,
    );
  const terminateTreeAndExit = () => {
    if (termCleanupPromise) return termCleanupPromise;
    termCleanupPromise = (async () => {
      clearTimeout(forceCleanupTimer);
      if (isChildAlive()) {
        try {
          activeRun.child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      await endLeftovers(lease);
      for (const stream of streams) stream.flush();
      closeLog();
      process.exit(0);
    })();
    return termCleanupPromise;
  };
  // Stay group leader during normal detached operation, but cleanly terminate
  // the child group and exit on SIGTERM when .stop exists or the job/log
  // directory has been removed so orphaned workers never leak indefinitely.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {
    if (!shouldShutdownOnTerm()) return;
    termRequested = true;
    cancelBackoff?.();
    if (isChildAlive()) {
      try {
        activeRun.child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      if (!forceCleanupTimer) {
        forceCleanupTimer = setTimeout(() => {
          void terminateTreeAndExit();
        }, 2_000);
        forceCleanupTimer.unref?.();
      }
    } else {
      void terminateTreeAndExit();
    }
  });
  const restricted = job.withoutAdministrators && process.platform === "win32";
  const WINDOWS_TASKKILL_WAIT_MS = 2_000;
  const STDIO_DRAIN_AFTER_EXIT_MS = 1_000;
  const WINDOWS_STOP_RETRY_MS = 1_000;
  let stopObserved = false;
  const launch = () => {
    const child = restricted
      ? spawn(
          path.win32.join(
            process.env.SystemRoot || "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(WITHOUT_ADMINISTRATORS_SCRIPT, "utf16le").toString(
              "base64",
            ),
          ],
          { cwd: job.cwd, env: job.env, windowsHide: true },
        )
      : spawn(job.executable, job.args, {
          cwd: job.cwd,
          env: job.env,
          // This detached supervisor has no console, so on Windows the service
          // would open a visible one that air, PowerShell and go then share.
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
    let exitedSettled = false;
    let exitResult = null;
    let drainTimer;
    let resolveExited;
    const finishExited = (result) => {
      if (exitedSettled) return;
      exitedSettled = true;
      clearTimeout(drainTimer);
      drainTimer = undefined;
      resolveExited(result);
    };
    // A surviving grandchild holding inherited stdout/stderr pipes prevents
    // Node's `close` event from firing even after `child` has exited. Bound
    // post-exit stdio drain on every platform so the supervisor flushes,
    // records the exit, cleans up leased descendants, and restarts or exits
    // instead of hanging indefinitely.
    const scheduleDrainAfterExit = () => {
      if (exitedSettled || exitResult === null || drainTimer !== undefined)
        return;
      drainTimer = setTimeout(() => {
        if (exitedSettled) return;
        note(`stdio drain timeout after exit pid=${child.pid ?? "unknown"}`);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishExited(exitResult);
      }, STDIO_DRAIN_AFTER_EXIT_MS);
    };
    const run = {
      child,
      startedAt: Date.now(),
      hasExited: () => exitResult !== null || exitedSettled,
      onStopRequested: scheduleDrainAfterExit,
      spawned: new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      exited: new Promise((resolve) => {
        resolveExited = resolve;
        child.once("error", () =>
          finishExited({ code: null, signal: null, exitedAt: Date.now() }),
        );
        child.once("exit", (code, signal) => {
          exitResult = { code, signal, exitedAt: Date.now() };
          scheduleDrainAfterExit();
        });
        child.once("close", (code, signal) =>
          finishExited({
            code,
            signal,
            exitedAt: exitResult?.exitedAt ?? Date.now(),
          }),
        );
      }),
    };
    if (restricted) {
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify(windowsCommandLine(job.executable, job.args)),
      );
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => streams[0].write(chunk));
    child.stderr.on("data", (chunk) => streams[1].write(chunk));
    return run;
  };
  if (job.name === "postgres") await resetSpaceMarker();
  let run = launch();
  activeRun = run;
  await run.spawned;
  notifyParent("ready");
  note(`started pid=${run.child.pid}`);
  const policy = job.restart;
  const exits = [];
  let armed = false;
  let spaceBlocked = false;
  let stopDone;
  let stopReason;
  const killDirectChild = (child) => {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  };
  const stopChildOnWindows = (child) => {
    if (!child.pid) return Promise.resolve();
    note(`stopping pid=${child.pid} reason=stop_requested`);
    const taskkill = path.win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        if (settled) return;
        try {
          killer.kill();
        } catch {
          // Already exited.
        }
        if (child.exitCode === null && child.signalCode === null)
          killDirectChild(child);
        finish();
      }, WINDOWS_TASKKILL_WAIT_MS);
      timer.unref();
      killer.once("error", () => {
        if (settled) return;
        killDirectChild(child);
        finish();
      });
      killer.once("close", (exitCode) => {
        if (settled) return;
        if (
          exitCode !== 0 &&
          child.exitCode === null &&
          child.signalCode === null
        )
          killDirectChild(child);
        finish();
      });
    });
  };
  for (;;) {
    // On Windows an unelevated stop cannot signal an elevated supervisor or
    // its children, so poll the lease-keyed `.stop` file and end the child
    // tree with our own token. Keep polling until the child exits so a retry
    // that rewrites `.stop` (or a lingering `.stop`) can re-invoke tree kill.
    let stopPoll;
    let stopInFlight = false;
    let lastStopAttemptAt = 0;
    let stopFileAbsentSinceAttempt = false;
    if (process.platform === "win32") {
      stopPoll = setInterval(() => {
        if (!stopRequested()) {
          if (lastStopAttemptAt > 0) stopFileAbsentSinceAttempt = true;
          return;
        }
        stopObserved = true;
        run.onStopRequested();
        if (stopInFlight || run.hasExited()) return;
        const now = Date.now();
        if (
          lastStopAttemptAt > 0 &&
          !stopFileAbsentSinceAttempt &&
          now - lastStopAttemptAt < WINDOWS_STOP_RETRY_MS
        )
          return;
        stopInFlight = true;
        stopFileAbsentSinceAttempt = false;
        lastStopAttemptAt = now;
        stopDone = stopChildOnWindows(run.child).finally(() => {
          stopInFlight = false;
        });
      }, 250);
      stopPoll.unref();
    }
    // A short-lived retry may fail for a secondary reason. Keep the original
    // marker visible until a replacement survives the startup window.
    let resetTimer;
    let resetting;
    if (spaceBlocked && policy) {
      resetTimer = setTimeout(() => {
        if (!run.hasExited() && diskFullAt === undefined) {
          spaceBlocked = false;
          resetting = resetSpaceMarker();
        }
      }, policy.armAfterMs);
      resetTimer.unref();
    }
    const { code, signal, exitedAt } = await run.exited;
    clearTimeout(resetTimer);
    if (resetting) await resetting;
    if (stopPoll) clearInterval(stopPoll);
    if (stopDone) await stopDone;
    for (const stream of streams) stream.flush();
    // Anchor uptime, first-run arming, and crash-window timestamps to the
    // child's actual exit time rather than post-exit stdio drain completion.
    const exitTime = exitedAt ?? Date.now();
    // A disk-full query hours ago must not explain an unrelated exit.
    const diskFull =
      code !== 0 &&
      !termRequested &&
      !stopObserved &&
      !stopRequested() &&
      diskFullAt !== undefined &&
      exitTime - diskFullAt <= (policy?.windowMs ?? 60_000);
    if (diskFull) {
      spaceBlocked = true;
      await renameRetrying(reserve, marker, { timeoutMs: 100 }).catch(() => {});
    } else if (code === 0 && spaceBlocked) {
      spaceBlocked = false;
      await resetSpaceMarker();
    }
    const uptimeMs = Math.max(0, exitTime - run.startedAt);
    const exit = `exited code=${code} signal=${signal} uptime_ms=${uptimeMs}${diskFull ? " cause=ENOSPC" : ""}`;
    // A service that never came up is a startup failure the installer
    // reports; restarts begin once it has run for a while.
    armed ||= !!policy && uptimeMs >= policy.armAfterMs;
    let reason;
    if (termRequested) reason = "stop_requested";
    else if (!policy) reason = "not_supervised";
    else if (stopObserved || stopRequested()) reason = "stop_requested";
    else if (!armed) reason = "startup";
    else {
      exits.push(exitTime);
      while (exits[0] <= exitTime - policy.windowMs) exits.shift();
      if (exits.length >= policy.limit) reason = "crash_loop";
    }
    if (reason) {
      stopReason = reason;
      note(`${exit} restart=no reason=${reason}`);
      if (reason === "crash_loop")
        note(
          `gave up restarting after ${exits.length} exits within ${policy.windowMs} ms`,
        );
      break;
    }
    const wait =
      policy.delaysMs[Math.min(exits.length, policy.delaysMs.length) - 1];
    note(`${exit} restarting_in_ms=${wait}`);
    const waitUntil = Date.now() + wait;
    // End what the exited service left running immediately so stale
    // descendants cannot keep holding ports or serving broken state during
    // restart backoff.
    await endLeftovers(lease, () => termRequested || stopRequested());
    diskFullAt = undefined;
    if (termRequested || stopRequested()) {
      stopReason = "stop_requested";
      note("restart cancelled reason=stop_requested");
      break;
    }
    // Poll briefly for `.stop` during the remaining restart delay so an
    // intended stop cancels and exits cleanly without waiting for the full
    // backoff window.
    while (!termRequested && !stopRequested()) {
      const remaining = waitUntil - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => {
        const timer = setTimeout(
          () => {
            cancelBackoff = undefined;
            resolve();
          },
          Math.min(remaining, 50),
        );
        cancelBackoff = () => {
          clearTimeout(timer);
          cancelBackoff = undefined;
          resolve();
        };
      });
    }
    if (termRequested || stopRequested()) {
      stopReason = "stop_requested";
      note("restart cancelled reason=stop_requested");
      break;
    }
    // Re-check leased leftovers once more right before relaunch.
    await endLeftovers(lease, () => termRequested || stopRequested());
    if (termRequested || stopRequested()) {
      stopReason = "stop_requested";
      note("restart cancelled reason=stop_requested");
      break;
    }
    run = launch();
    activeRun = run;
    try {
      await run.spawned;
      note(`restarted pid=${run.child.pid} attempt=${exits.length}`);
    } catch (error) {
      note(`restart failed error=${error?.code ?? "unknown"}`);
    }
  }
  if (stopReason === "startup" || stopReason === "crash_loop") {
    // A supervised service that failed startup or exhausted its restart limit
    // must not leave orphaned leased descendants alive behind a dead wrapper.
    await endLeftovers(lease, () => termRequested || stopRequested());
  }
  if (termRequested) {
    await terminateTreeAndExit();
  }
  if (stopReason === "stop_requested" || stopObserved || stopRequested()) {
    // Once `.stop` is on disk, `stopNativeProcess` owns stopping every leased
    // descendant (including separate groups on POSIX and the full tree on
    // Windows), so flush and exit immediately instead of running a slow
    // process-table scan before exiting.
    closeLog();
    process.exit(0);
  }
  const waitForParentDisconnectOrExit = () => {
    if (
      parentDisconnected ||
      !process.connected ||
      termRequested ||
      stopRequested()
    ) {
      closeLog();
      process.exit(0);
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadlineTimer);
      clearInterval(stopTimer);
      process.off("disconnect", finish);
      closeLog();
      process.exit(0);
    };
    process.once("disconnect", finish);
    const stopTimer = setInterval(() => {
      if (
        parentDisconnected ||
        !process.connected ||
        termRequested ||
        stopRequested()
      ) {
        finish();
      }
    }, 50);
    stopTimer.unref?.();
    const deadlineTimer = setTimeout(finish, 30_000);
    deadlineTimer.unref?.();
  };
  const check = async () => {
    if (termRequested || stopRequested()) {
      closeLog();
      process.exit(0);
    }
    try {
      // Air and other watchers create new groups. Their inherited lease
      // keeps ownership provable even after their original parent exits.
      if (!(await nativeLeaseProcesses(lease)).length) {
        waitForParentDisconnectOrExit();
        return;
      }
    } catch {
      /* Keep the owner alive when group membership is uncertain. */
    }
    setTimeout(check, 100);
  };
  void check();
} catch {
  notifyParent("failed");
  closeLog();
  process.exit(1);
}
