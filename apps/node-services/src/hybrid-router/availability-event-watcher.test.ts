import { execFileSync } from "node:child_process";
import EventEmitter from "node:events";
import fs from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  watchAvailabilityEventFile,
  type ValidatedAvailabilityPushEvent,
} from "./index.js";

const fsPromiseHooks = vi.hoisted(() => ({
  swapParentOutAndBack: undefined as
    | {
        readonly matchPath: string;
        swappedOut: boolean;
        readonly beforeLstat: () => void;
        readonly afterOpen: () => void;
      }
    | undefined,
  reset(): void {
    this.swapParentOutAndBack = undefined;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: new Proxy(actual.lstat, {
      apply(target, thisArg, argArray) {
        const hook = fsPromiseHooks.swapParentOutAndBack;
        if (
          hook &&
          !hook.swappedOut &&
          String(argArray[0]) === hook.matchPath
        ) {
          hook.swappedOut = true;
          hook.beforeLstat();
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    open: new Proxy(actual.open, {
      async apply(target, thisArg, argArray) {
        const hook = fsPromiseHooks.swapParentOutAndBack;
        if (hook && hook.swappedOut && String(argArray[0]) === hook.matchPath) {
          fsPromiseHooks.swapParentOutAndBack = undefined;
          try {
            return await Reflect.apply(target, thisArg, argArray);
          } finally {
            hook.afterOpen();
          }
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
  };
});

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "hybrid-router-watcher-sec-"),
  );
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({
    service: "hybrid-router-watcher-test",
    level: "off",
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${String(timeoutMs)}ms: ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`Timed out after ${String(timeoutMs)}ms: ${description}`),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function unblockFifoReaderBestEffort(fifoPath: string): void {
  try {
    const fd = fs.openSync(
      fifoPath,
      fs.constants.O_WRONLY | (fs.constants.O_NONBLOCK ?? 0),
    );
    fs.closeSync(fd);
  } catch {
    // Ignore ENXIO/ENOENT when no blocked reader exists.
  }
}

afterEach(async () => {
  fsPromiseHooks.reset();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("availability-event-watcher hardening (O_NONBLOCK, activeRead serialization, ancestor/hardlink confinement)", () => {
  it("delivers benign single-link regular JSON updates including rapid consecutive rereads and nonexistent leaf parent dirs", async () => {
    const baseDir = await makeTempDir();
    const nestedDir = path.join(baseDir, "state", "sub");
    const signalFile = path.join(nestedDir, "memory-arbiter-event.json");
    const received: ValidatedAvailabilityPushEvent[] = [];

    const watcher = watchAvailabilityEventFile({
      filePath: signalFile,
      logger: silentLogger(),
      onEvent: (event) => {
        received.push(event);
      },
    });

    try {
      expect(fs.existsSync(nestedDir)).toBe(true);

      for (const seq of [1, 2, 3]) {
        const tmpFile = path.join(nestedDir, `tmp-${String(seq)}.json`);
        await writeFile(
          tmpFile,
          JSON.stringify({
            kind:
              seq % 2 === 1 ? "memory_arbiter_yield" : "memory_arbiter_resume",
            eventSeq: seq,
            updatedAtMs: 1_000 + seq * 10,
          }),
          "utf8",
        );
        await rename(tmpFile, signalFile);
      }

      await waitForCondition(
        () => received.some((event) => event.eventSeq === 3),
        1_500,
        "delivery of latest rapid consecutive eventSeq=3",
      );
      expect(received.at(-1)?.eventSeq).toBe(3);
      expect(received.at(-1)?.kind).toBe("memory_arbiter_yield");
    } finally {
      await withTimeout(watcher.stop(), 1_000, "benign watcher.stop()");
    }
  });

  it("preserves activeRead across re-entrant triggerRead calls so stop() awaits the real in-flight read", async () => {
    const dir = await makeTempDir();
    const signalFile = path.join(dir, "memory-arbiter-event.json");
    await writeFile(
      signalFile,
      JSON.stringify({
        kind: "memory_arbiter_yield",
        eventSeq: 1,
        updatedAtMs: 1_000,
      }),
      "utf8",
    );

    let capturedListener:
      | ((eventType: string, filename: string | Buffer | null) => void)
      | undefined;
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      unref: vi.fn(),
    });
    vi.spyOn(fs, "watch").mockImplementation(((
      _filename: fs.PathLike,
      listener?: (eventType: string, filename: string | Buffer | null) => void,
    ) => {
      capturedListener = listener;
      return fakeWatcher as unknown as fs.FSWatcher;
    }) as typeof fs.watch);

    const watcher = watchAvailabilityEventFile({
      filePath: signalFile,
      logger: silentLogger(),
      onEvent: () => undefined,
    });

    try {
      expect(capturedListener).toBeTypeOf("function");

      // Fire a re-entrant watch notification while the initial read is still in flight
      // on the libuv threadpool; triggerRead() must set rereadPending without clobbering activeRead.
      capturedListener?.("change", path.basename(signalFile));

      let stopSettled = false;
      const stopPromise = watcher.stop().then(() => {
        stopSettled = true;
      });

      // Drain microtasks without yielding to the libuv I/O completion phase.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(stopSettled).toBe(false);
      await withTimeout(stopPromise, 1_000, "serialized watcher.stop()");
      expect(stopSettled).toBe(true);
    } finally {
      await withTimeout(watcher.stop(), 1_000, "cleanup watcher.stop()");
    }
  });

  describe.skipIf(process.platform === "win32")(
    "POSIX symlink, hardlink, and mkfifo confinement",
    () => {
      it("rejects leaf symlinks, symlinked parent directories, and nonexistent paths beneath symlinked ancestors", async () => {
        const baseDir = await makeTempDir();
        const outsideDir = path.join(baseDir, "outside");
        const realDir = path.join(baseDir, "real");
        await mkdir(outsideDir, { recursive: true });
        await mkdir(realDir, { recursive: true });

        const outsideFile = path.join(outsideDir, "memory-arbiter-event.json");
        await writeFile(
          outsideFile,
          JSON.stringify({
            kind: "memory_arbiter_yield",
            eventSeq: 10,
            updatedAtMs: 2_000,
          }),
          "utf8",
        );

        // 1. Leaf symlink inside a real parent directory.
        const leafSymlink = path.join(realDir, "memory-arbiter-event.json");
        await symlink(outsideFile, leafSymlink);
        const leafEvents: ValidatedAvailabilityPushEvent[] = [];
        const leafWatcher = watchAvailabilityEventFile({
          filePath: leafSymlink,
          logger: silentLogger(),
          onEvent: (event) => leafEvents.push(event),
        });

        // 2. Symlinked parent directory pointing outside.
        const linkedParent = path.join(baseDir, "state-link");
        await symlink(outsideDir, linkedParent);
        const linkedParentSignal = path.join(
          linkedParent,
          "memory-arbiter-event.json",
        );
        const parentEvents: ValidatedAvailabilityPushEvent[] = [];
        const parentWatcher = watchAvailabilityEventFile({
          filePath: linkedParentSignal,
          logger: silentLogger(),
          onEvent: (event) => parentEvents.push(event),
        });

        // 3. Nonexistent subdirectory under a symlinked ancestor (must NOT mkdir through symlink).
        const nestedUnderSymlink = path.join(
          linkedParent,
          "should-not-be-created",
          "memory-arbiter-event.json",
        );
        const nestedEvents: ValidatedAvailabilityPushEvent[] = [];
        const nestedWatcher = watchAvailabilityEventFile({
          filePath: nestedUnderSymlink,
          logger: silentLogger(),
          onEvent: (event) => nestedEvents.push(event),
        });

        try {
          await new Promise((resolve) => setTimeout(resolve, 60));

          // Mutate the outside file atomically to verify fs.watch was not attached through symlink.
          const outsideTmp = path.join(outsideDir, "outside.tmp.json");
          await writeFile(
            outsideTmp,
            JSON.stringify({
              kind: "memory_arbiter_yield",
              eventSeq: 11,
              updatedAtMs: 2_100,
            }),
            "utf8",
          );
          await rename(outsideTmp, outsideFile);
          await new Promise((resolve) => setTimeout(resolve, 60));

          expect(leafEvents).toEqual([]);
          expect(parentEvents).toEqual([]);
          expect(nestedEvents).toEqual([]);
          expect(
            fs.existsSync(path.join(outsideDir, "should-not-be-created")),
          ).toBe(false);
        } finally {
          await Promise.all([
            withTimeout(leafWatcher.stop(), 1_000, "leafWatcher.stop()"),
            withTimeout(parentWatcher.stop(), 1_000, "parentWatcher.stop()"),
            withTimeout(nestedWatcher.stop(), 1_000, "nestedWatcher.stop()"),
          ]);
        }
      });

      it("rejects hard-linked signal files (nlink > 1) and accepts restored single-link regular files", async () => {
        const dir = await makeTempDir();
        const outsideTarget = path.join(dir, "hardlink-source.json");
        const signalFile = path.join(dir, "memory-arbiter-event.json");
        await writeFile(
          outsideTarget,
          JSON.stringify({
            kind: "memory_arbiter_yield",
            eventSeq: 20,
            updatedAtMs: 3_000,
          }),
          "utf8",
        );
        await link(outsideTarget, signalFile);
        const linkStat = await lstat(signalFile, { bigint: true });
        expect(linkStat.nlink).toBe(2n);

        const received: ValidatedAvailabilityPushEvent[] = [];
        const watcher = watchAvailabilityEventFile({
          filePath: signalFile,
          logger: silentLogger(),
          onEvent: (event) => received.push(event),
        });

        try {
          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(received).toEqual([]);

          // Replace with a single-link regular JSON file -> must deliver cleanly.
          const tmpFile = path.join(dir, "fresh.tmp.json");
          await writeFile(
            tmpFile,
            JSON.stringify({
              kind: "memory_arbiter_resume",
              eventSeq: 21,
              updatedAtMs: 3_100,
            }),
            "utf8",
          );
          await rename(tmpFile, signalFile);

          await waitForCondition(
            () => received.some((event) => event.eventSeq === 21),
            1_500,
            "delivery of single-link replacement eventSeq=21",
          );
          expect(received.length).toBeGreaterThanOrEqual(1);
          expect(received.every((event) => event.eventSeq === 21)).toBe(true);
        } finally {
          await withTimeout(watcher.stop(), 1_000, "hardlink watcher.stop()");
        }
      });

      it("never blocks on direct mkfifo or rapid TOCTOU regular-to-mkfifo swaps and still delivers restored regular JSON", async () => {
        const dir = await makeTempDir();
        const signalFile = path.join(dir, "memory-arbiter-event.json");
        const fifoStaging = path.join(dir, "trap.fifo");
        const decoyJson = path.join(dir, "decoy.json");
        const fifoBackup = path.join(dir, "trap.fifo.bak");

        execFileSync("mkfifo", [signalFile], { windowsHide: true });

        const received: ValidatedAvailabilityPushEvent[] = [];
        const watcher = watchAvailabilityEventFile({
          filePath: signalFile,
          logger: silentLogger(),
          onEvent: (event) => received.push(event),
        });

        try {
          // 1. Direct mkfifo at startup must not block or deliver events.
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(received).toEqual([]);

          // Move FIFO to staging and prepare a regular decoy JSON for rapid TOCTOU swapping.
          await rename(signalFile, fifoStaging);
          await writeFile(
            decoyJson,
            JSON.stringify({
              kind: "memory_arbiter_yield",
              eventSeq: 30,
              updatedAtMs: 4_000,
            }),
            "utf8",
          );

          // 2. Rapidly race regular JSON <-> real mkfifo at signalFile across OS threads
          // while the watcher reads, hitting the lstat -> open TOCTOU window deterministically.
          let capturedListener: fs.WatchListener<string> | undefined;
          const realWatch = fs.watch.bind(fs);
          vi.spyOn(fs, "watch").mockImplementation(
            (filename: fs.PathLike, listener?: fs.WatchListener<string>) => {
              capturedListener = listener;
              return listener
                ? realWatch(filename, listener)
                : realWatch(filename);
            },
          );

          const raceReceived: ValidatedAvailabilityPushEvent[] = [];
          const raceWatcher = watchAvailabilityEventFile({
            filePath: signalFile,
            logger: silentLogger(),
            onEvent: (event) => raceReceived.push(event),
          });

          const workerScript = `
            const fs = require("node:fs");
            const { parentPort, workerData } = require("node:worker_threads");
            const { decoyJson, fifoStaging, signalFile, durationMs } = workerData;
            parentPort.postMessage("ready");
            const deadline = Date.now() + durationMs;
            while (Date.now() < deadline) {
              try { fs.renameSync(decoyJson, signalFile); } catch {}
              try { fs.renameSync(signalFile, decoyJson); } catch {}
              try { fs.renameSync(fifoStaging, signalFile); } catch {}
              try { fs.renameSync(signalFile, fifoStaging); } catch {}
            }
          `;
          const raceWorker = new Worker(workerScript, {
            eval: true,
            workerData: {
              decoyJson,
              fifoStaging,
              signalFile,
              durationMs: 250,
            },
          });

          let pumping = false;
          const schedulePump = (): void => {
            if (!pumping) return;
            capturedListener?.("rename", path.basename(signalFile));
            setImmediate(schedulePump);
          };
          const workerDone = new Promise<void>((resolve, reject) => {
            raceWorker.once("message", () => {
              pumping = true;
              schedulePump();
            });
            raceWorker.once("exit", (code) => {
              if (code === 0) resolve();
              else
                reject(
                  new Error(`raceWorker exited with code ${String(code)}`),
                );
            });
            raceWorker.once("error", reject);
          });

          try {
            await withTimeout(workerDone, 5_000, "mkfifo TOCTOU swap worker");
          } finally {
            pumping = false;
          }

          // Keep fifoBackup linked until finally so a blocked before-fix reader
          // can be unblocked cleanly on failure instead of stranding a libuv thread.
          if (fs.existsSync(fifoStaging)) {
            await rename(fifoStaging, fifoBackup);
          } else if (fs.existsSync(signalFile)) {
            const st = await lstat(signalFile);
            if (st.isFIFO()) {
              await rename(signalFile, fifoBackup);
            } else {
              await unlink(signalFile);
            }
          }

          // 3. Restore a fresh single-link regular JSON event and confirm delivery + prompt stop().
          const restoredTmp = path.join(dir, "restored.tmp.json");
          await writeFile(
            restoredTmp,
            JSON.stringify({
              kind: "memory_arbiter_resume",
              eventSeq: 99,
              updatedAtMs: 4_500,
            }),
            "utf8",
          );
          await rename(restoredTmp, signalFile);
          capturedListener?.("rename", path.basename(signalFile));

          try {
            await waitForCondition(
              () => raceReceived.some((event) => event.eventSeq === 99),
              1_500,
              "delivery of restored eventSeq=99 after mkfifo TOCTOU race",
            );
            await withTimeout(
              raceWatcher.stop(),
              500,
              "raceWatcher.stop() after mkfifo TOCTOU",
            );
          } finally {
            unblockFifoReaderBestEffort(signalFile);
            unblockFifoReaderBestEffort(fifoStaging);
            unblockFifoReaderBestEffort(fifoBackup);
            await withTimeout(
              raceWatcher.stop(),
              1_000,
              "raceWatcher cleanup stop()",
            ).catch(() => undefined);
          }
          await withTimeout(watcher.stop(), 500, "mkfifo watcher.stop()");
        } finally {
          unblockFifoReaderBestEffort(signalFile);
          unblockFifoReaderBestEffort(fifoStaging);
          unblockFifoReaderBestEffort(fifoBackup);
          await withTimeout(
            watcher.stop(),
            1_000,
            "mkfifo cleanup watcher.stop()",
          ).catch(() => undefined);
        }
      });

      it("rejects post-init TOCTOU parent directory swap to a symlinked outside directory", async () => {
        const baseDir = await makeTempDir();
        const watchedParent = path.join(baseDir, "state");
        const movedParent = path.join(baseDir, "state.old");
        const outsideDir = path.join(baseDir, "outside");
        await mkdir(watchedParent, { recursive: true });
        await mkdir(outsideDir, { recursive: true });

        const signalFile = path.join(
          watchedParent,
          "memory-arbiter-event.json",
        );
        const outsideSignal = path.join(
          outsideDir,
          "memory-arbiter-event.json",
        );
        await writeFile(
          outsideSignal,
          JSON.stringify({
            kind: "memory_arbiter_yield",
            eventSeq: 40,
            updatedAtMs: 5_000,
          }),
          "utf8",
        );

        let capturedListener:
          | ((eventType: string, filename: string | Buffer | null) => void)
          | undefined;
        const fakeWatcher = Object.assign(new EventEmitter(), {
          close: vi.fn(),
          unref: vi.fn(),
        });
        vi.spyOn(fs, "watch").mockImplementation(((
          _filename: fs.PathLike,
          listener?: (
            eventType: string,
            filename: string | Buffer | null,
          ) => void,
        ) => {
          capturedListener = listener;
          return fakeWatcher as unknown as fs.FSWatcher;
        }) as typeof fs.watch);

        const received: ValidatedAvailabilityPushEvent[] = [];
        const watcher = watchAvailabilityEventFile({
          filePath: signalFile,
          logger: silentLogger(),
          onEvent: (event) => received.push(event),
        });

        try {
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(received).toEqual([]);

          // Swap watchedParent -> symlink to outsideDir after watcher startup.
          await rename(watchedParent, movedParent);
          await symlink(outsideDir, watchedParent);

          capturedListener?.("change", path.basename(signalFile));
          await new Promise((resolve) => setTimeout(resolve, 60));

          expect(received).toEqual([]);
        } finally {
          await withTimeout(
            watcher.stop(),
            1_000,
            "post-init parent swap watcher.stop()",
          );
        }
      });

      it("rejects parent swap-out-and-back TOCTOU window via post-open lstat (dev, ino) parity check", async () => {
        const baseDir = await makeTempDir();
        const watchedParent = path.join(baseDir, "state");
        const movedParent = path.join(baseDir, "state.saved");
        const outsideDir = path.join(baseDir, "outside");
        await mkdir(watchedParent, { recursive: true });
        await mkdir(outsideDir, { recursive: true });

        const signalFile = path.join(
          watchedParent,
          "memory-arbiter-event.json",
        );
        const outsideSignal = path.join(
          outsideDir,
          "memory-arbiter-event.json",
        );
        // Seed a benign file in watchedParent so pre-open lstat succeeds, and
        // a distinct attacker payload in outsideDir with a different inode.
        await writeFile(
          signalFile,
          JSON.stringify({
            kind: "memory_arbiter_resume",
            eventSeq: 1,
            updatedAtMs: 1_000,
          }),
          "utf8",
        );
        await writeFile(
          outsideSignal,
          JSON.stringify({
            kind: "memory_arbiter_yield",
            eventSeq: 666,
            updatedAtMs: 9_999,
          }),
          "utf8",
        );

        let capturedListener:
          | ((eventType: string, filename: string | Buffer | null) => void)
          | undefined;
        const fakeWatcher = Object.assign(new EventEmitter(), {
          close: vi.fn(),
          unref: vi.fn(),
        });
        vi.spyOn(fs, "watch").mockImplementation(((
          _filename: fs.PathLike,
          listener?: (
            eventType: string,
            filename: string | Buffer | null,
          ) => void,
        ) => {
          capturedListener = listener;
          return fakeWatcher as unknown as fs.FSWatcher;
        }) as typeof fs.watch);

        // Make pre-open lstat see the outside inode by swapping right before
        // open AND restoring watchedParent immediately after open returns the
        // real FileHandle for outsideSignal (so post-open verifyParentConfinement
        // sees the restored original parent directory).
        let swapOutCount = 0;
        let swapBackCount = 0;
        const received: ValidatedAvailabilityPushEvent[] = [];

        const watcher = watchAvailabilityEventFile({
          filePath: signalFile,
          logger: silentLogger(),
          onEvent: (event) => received.push(event),
        });

        try {
          await waitForCondition(
            () => received.some((event) => event.eventSeq === 1),
            1_000,
            "initial benign eventSeq=1 delivery",
          );
          received.length = 0;

          // Reproduce the exact parent swap-out-and-back TOCTOU window:
          // 1. Pre-open verifyParentConfinement passes on real watchedParent.
          // 2. Before pre-open lstat(signalFile), swap watchedParent -> symlink(outsideDir).
          //    Both pre-open lstat and open(O_NOFOLLOW) traverse the parent symlink
          //    to outsideSignal, so fdStat matches preStat.
          // 3. Immediately after open() returns the outside FileHandle, restore
          //    watchedParent to the original real directory so post-open
          //    verifyParentConfinement sees the pinned (dev, ino) again.
          // Post-open lstat(signalFile) (dev, ino) parity MUST reject the FD.
          fsPromiseHooks.swapParentOutAndBack = {
            matchPath: signalFile,
            swappedOut: false,
            beforeLstat: () => {
              swapOutCount += 1;
              fs.renameSync(watchedParent, movedParent);
              fs.symlinkSync(outsideDir, watchedParent);
            },
            afterOpen: () => {
              swapBackCount += 1;
              fs.unlinkSync(watchedParent);
              fs.renameSync(movedParent, watchedParent);
            },
          };

          capturedListener?.("change", path.basename(signalFile));
          await new Promise((resolve) => setTimeout(resolve, 100));

          expect(swapOutCount).toBe(1);
          expect(swapBackCount).toBe(1);
          expect(received.some((event) => event.eventSeq === 666)).toBe(false);
        } finally {
          fsPromiseHooks.reset();
          await withTimeout(
            watcher.stop(),
            1_000,
            "swap-out-and-back watcher.stop()",
          );
        }
      });
    },
  );
});
