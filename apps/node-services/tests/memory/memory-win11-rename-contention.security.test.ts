import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNodeError } from "@linger/service-kit";
import {
  comparablePath,
  UnsafeDirectoryError,
} from "../../src/memory/filesystem-lock.js";
import {
  markMemoryChanged,
  MEMORY_REVISION_FILE,
  pendingMemoryRevisionQueueCount,
  readJsonFile,
  WINDOWS_RENAME_MAX_ATTEMPTS,
  writeAtomicJsonFile,
  writeAtomicTextFile,
} from "../../src/memory/fs-utils.js";
import { trySymlinkFile } from "./symlink-directory.js";

async function trySymlinkDirectory(
  target: string,
  link: string,
): Promise<boolean> {
  try {
    await fs.symlink(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      (isNodeError(error, "EPERM") || isNodeError(error, "EACCES"))
    ) {
      return false;
    }
    throw error;
  }
}

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(process, "platform", descriptor);
    }
  }
}

async function listTmpEntries(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [])).filter((name) =>
    name.endsWith(".tmp"),
  );
}

function makeErrno(code: string, message = `simulated ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

describe("Memory Win11 rename contention and revision serialization regressions (#3102)", () => {
  let root: string;
  let outsideDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-win11-3102-root-"));
    outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "memory-win11-3102-outside-"),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("serializes 16-way and 32-way concurrent markMemoryChanged calls with monotonic revisions and zero queue leaks", async () => {
    const workspace = path.join(root, "agent_serial");
    const target = path.join(workspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_serial");
    const initialContent = await fs.readFile(target, "utf8");
    const canonicalTarget = path.join(
      await fs.realpath(workspace),
      MEMORY_REVISION_FILE,
    );

    const realRename = fs.rename.bind(fs);

    for (const concurrency of [16, 32] as const) {
      let activeRenames = 0;
      let maxConcurrentRenames = 0;
      let observedQueueCountWhileActive = 0;
      const committedContents: string[] = [];

      const renameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          const toPath = path.resolve(String(to));
          if (
            toPath !== path.resolve(target) &&
            toPath !== path.resolve(canonicalTarget)
          ) {
            return realRename(from, to);
          }
          activeRenames += 1;
          maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
          observedQueueCountWhileActive = Math.max(
            observedQueueCountWhileActive,
            pendingMemoryRevisionQueueCount(),
          );
          try {
            const staged = await fs.readFile(String(from), "utf8");
            await new Promise<void>((resolve) => setImmediate(resolve));
            await realRename(from, to);
            committedContents.push(staged);
          } finally {
            activeRenames -= 1;
          }
        });

      try {
        await Promise.all(
          Array.from({ length: concurrency }, () =>
            markMemoryChanged(root, "agent_serial"),
          ),
        );
      } finally {
        renameSpy.mockRestore();
      }

      expect(maxConcurrentRenames).toBe(1);
      expect(observedQueueCountWhileActive).toBe(1);
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
      expect(committedContents).toHaveLength(concurrency);

      const tokens = committedContents.map((entry) => entry.split("\n")[0]!);
      const timestamps = committedContents.map((entry) =>
        Date.parse(entry.split("\n")[1]!),
      );
      expect(new Set(tokens).size).toBe(concurrency);
      for (let i = 1; i < timestamps.length; i += 1) {
        expect(timestamps[i]!).toBeGreaterThanOrEqual(timestamps[i - 1]!);
      }

      const finalContent = await fs.readFile(target, "utf8");
      expect(finalContent).toBe(committedContents.at(-1));
      expect(finalContent).not.toBe(initialContent);
      expect(await listTmpEntries(workspace)).toEqual([]);
    }
  });

  it("normalizes aliased dataRoot paths onto one queue while allowing distinct workspaces to run concurrently", async () => {
    const aliasWorkspace = path.join(root, "agent_alias");
    const aliasTarget = path.join(aliasWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_alias");

    const aliasRoots = [root, path.join(root, "agent_alias", "..")];
    const symlinkedRoot = path.join(outsideDir, "root-alias");
    if (await trySymlinkDirectory(root, symlinkedRoot)) {
      aliasRoots.push(symlinkedRoot);
    }

    const realRename = fs.rename.bind(fs);
    let activeAliasRenames = 0;
    let maxAliasRenames = 0;
    const aliasRenameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (path.basename(String(to)) !== MEMORY_REVISION_FILE) {
          return realRename(from, to);
        }
        const resolvedParent = await fs.realpath(path.dirname(String(to)));
        const canonicalAlias = await fs.realpath(aliasWorkspace);
        if (comparablePath(resolvedParent) !== comparablePath(canonicalAlias)) {
          return realRename(from, to);
        }
        activeAliasRenames += 1;
        maxAliasRenames = Math.max(maxAliasRenames, activeAliasRenames);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await realRename(from, to);
        } finally {
          activeAliasRenames -= 1;
        }
      });

    try {
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          markMemoryChanged(
            aliasRoots[index % aliasRoots.length]!,
            "agent_alias",
          ),
        ),
      );
      expect(maxAliasRenames).toBe(1);
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
      expect(await fs.readFile(aliasTarget, "utf8")).toBeTruthy();
    } finally {
      aliasRenameSpy.mockRestore();
    }

    // Distinct workspaces do not block one another.
    const workspaceA = path.join(root, "agent_one");
    const targetA = path.join(workspaceA, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_one");
    await markMemoryChanged(root, "agent_two");

    let enteredA = false;
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let notifyEnteredA: () => void = () => undefined;
    const enteredAPromise = new Promise<void>((resolve) => {
      notifyEnteredA = resolve;
    });

    const parallelSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) === path.resolve(targetA) && !enteredA) {
          enteredA = true;
          notifyEnteredA();
          await gateA;
        }
        return realRename(from, to);
      });

    try {
      const writeA = markMemoryChanged(root, "agent_one");
      await enteredAPromise;
      expect(pendingMemoryRevisionQueueCount()).toBe(1);

      // agent_two completes while agent_one is still paused inside fs.rename.
      await markMemoryChanged(root, "agent_two");
      expect(pendingMemoryRevisionQueueCount()).toBe(1);

      releaseA();
      await writeA;
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
    } finally {
      releaseA();
      parallelSpy.mockRestore();
    }
  });

  it("isolates queue failures, revalidates queued callers after TOCTOU swaps, and leaks zero map entries", async () => {
    const workspace = path.join(root, "agent_fault");
    const target = path.join(workspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_fault");

    const realRename = fs.rename.bind(fs);
    let callCount = 0;
    let notifyFaultEntered: () => void = () => undefined;
    const faultEntered = new Promise<void>((resolve) => {
      notifyFaultEntered = resolve;
    });
    let releaseFault: () => void = () => undefined;
    const faultGate = new Promise<void>((resolve) => {
      releaseFault = resolve;
    });
    const faultSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) !== path.resolve(target)) {
          return realRename(from, to);
        }
        callCount += 1;
        if (callCount === 1) {
          notifyFaultEntered();
          await faultGate;
          throw makeErrno("EIO");
        }
        return realRename(from, to);
      });

    try {
      const firstPromise = markMemoryChanged(root, "agent_fault");
      await faultEntered;
      const secondPromise = markMemoryChanged(root, "agent_fault");
      releaseFault();
      const [first, second] = await Promise.allSettled([
        firstPromise,
        secondPromise,
      ]);
      expect(first.status).toBe("rejected");
      if (first.status === "rejected") {
        expect(first.reason).toMatchObject({ code: "EIO" });
      }
      expect(second.status).toBe("fulfilled");
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
      expect(await listTmpEntries(workspace)).toEqual([]);
    } finally {
      releaseFault();
      faultSpy.mockRestore();
    }

    // Hardlink planted on memory.revision while caller 2 waits in the queue fails closed.
    const outsideSecret = path.join(outsideDir, "queued-secret.txt");
    await fs.writeFile(outsideSecret, "QUEUED_SECRET\n", "utf8");
    const toctouWorkspace = path.join(root, "agent_queued_toctou");
    const toctouTarget = path.join(toctouWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_queued_toctou");

    let firstCompleted = false;
    let notifyToctouEntered: () => void = () => undefined;
    const toctouEntered = new Promise<void>((resolve) => {
      notifyToctouEntered = resolve;
    });
    let releaseToctou: () => void = () => undefined;
    const toctouGate = new Promise<void>((resolve) => {
      releaseToctou = resolve;
    });
    const toctouSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) !== path.resolve(toctouTarget)) {
          return realRename(from, to);
        }
        if (!firstCompleted) {
          notifyToctouEntered();
          await toctouGate;
        }
        await realRename(from, to);
        if (!firstCompleted) {
          firstCompleted = true;
          await fs.unlink(toctouTarget);
          await fs.link(outsideSecret, toctouTarget);
        }
      });

    try {
      const firstPromise = markMemoryChanged(root, "agent_queued_toctou");
      await toctouEntered;
      const secondPromise = markMemoryChanged(root, "agent_queued_toctou");
      releaseToctou();
      const [first, second] = await Promise.allSettled([
        firstPromise,
        secondPromise,
      ]);
      expect(first.status).toBe("fulfilled");
      expect(second.status).toBe("rejected");
      if (second.status === "rejected") {
        expect(second.reason).toBeInstanceOf(UnsafeDirectoryError);
      }
      expect(await fs.readFile(outsideSecret, "utf8")).toBe("QUEUED_SECRET\n");
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
      expect(await listTmpEntries(toctouWorkspace)).toEqual([]);
    } finally {
      releaseToctou();
      toctouSpy.mockRestore();
    }

    // Workspace directory swapped to a symlink while caller 2 waits in the queue fails closed before staging a temp file.
    const swapOutside = path.join(outsideDir, "queued-dir-escape");
    await fs.mkdir(swapOutside, { recursive: true });
    const probeLink = path.join(root, "queued-dir-probe");
    if (await trySymlinkDirectory(swapOutside, probeLink)) {
      await fs.rm(probeLink, { recursive: true, force: true });
      const swapWorkspace = path.join(root, "agent_queued_swap");
      const swapTarget = path.join(swapWorkspace, MEMORY_REVISION_FILE);
      await markMemoryChanged(root, "agent_queued_swap");
      const canonicalSwapWorkspace = await fs.realpath(swapWorkspace);

      let swapped = false;
      let notifySwapEntered: () => void = () => undefined;
      const swapEntered = new Promise<void>((resolve) => {
        notifySwapEntered = resolve;
      });
      let releaseSwap: () => void = () => undefined;
      const swapGate = new Promise<void>((resolve) => {
        releaseSwap = resolve;
      });
      const swapSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.resolve(String(to)) !== path.resolve(swapTarget)) {
            return realRename(from, to);
          }
          if (!swapped) {
            notifySwapEntered();
            await swapGate;
          }
          await realRename(from, to);
          if (!swapped) {
            swapped = true;
            await fs.rm(swapWorkspace, { recursive: true, force: true });
            await trySymlinkDirectory(swapOutside, swapWorkspace);
          }
        });

      const realLstat = fs.lstat.bind(fs);
      const expectedLstatMatches =
        comparablePath(path.resolve(swapWorkspace)) ===
        comparablePath(path.resolve(canonicalSwapWorkspace))
          ? 2
          : 1;
      let lstatMatches = 0;
      let notifySecondQueued: () => void = () => undefined;
      const secondQueued = new Promise<void>((resolve) => {
        notifySecondQueued = resolve;
      });
      let watchSecondPreQueue = false;
      const lstatSpy = vi
        .spyOn(fs, "lstat")
        .mockImplementation(async (candidate, options) => {
          const stat = await realLstat(candidate, options as never);
          if (
            watchSecondPreQueue &&
            lstatMatches < expectedLstatMatches &&
            typeof candidate === "string" &&
            comparablePath(path.resolve(candidate)) ===
              comparablePath(path.resolve(canonicalSwapWorkspace))
          ) {
            lstatMatches += 1;
            if (lstatMatches === expectedLstatMatches) {
              setImmediate(notifySecondQueued);
            }
          }
          return stat;
        });

      try {
        const firstPromise = markMemoryChanged(root, "agent_queued_swap");
        await swapEntered;
        watchSecondPreQueue = true;
        const secondPromise = markMemoryChanged(root, "agent_queued_swap");
        await secondQueued;
        watchSecondPreQueue = false;
        const openSpy = vi.spyOn(fs, "open");
        try {
          releaseSwap();
          const [first, second] = await Promise.allSettled([
            firstPromise,
            secondPromise,
          ]);
          expect(first.status).toBe("fulfilled");
          expect(second.status).toBe("rejected");
          if (second.status === "rejected") {
            expect(second.reason).toBeInstanceOf(UnsafeDirectoryError);
          }
          expect(openSpy).not.toHaveBeenCalled();
        } finally {
          openSpy.mockRestore();
        }
        expect(await fs.readdir(swapOutside)).toEqual([]);
        expect(pendingMemoryRevisionQueueCount()).toBe(0);
      } finally {
        releaseSwap();
        lstatSpy.mockRestore();
        swapSpy.mockRestore();
      }
    }
  });

  it("recovers 16-way concurrent markMemoryChanged under simulated Win32 EPERM/EBUSY/EACCES bursts", async () => {
    const workspace = path.join(root, "agent_win32_burst");
    const target = path.join(workspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_win32_burst");
    const before = await fs.readFile(target, "utf8");

    const realRename = fs.rename.bind(fs);
    const transientCodes = ["EPERM", "EBUSY", "EACCES"] as const;
    const attemptsByTemp = new Map<string, number>();
    let activeRenames = 0;
    let maxConcurrentRenames = 0;
    let injectedFailures = 0;
    let completedWrites = 0;

    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    const renameSpy = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) !== path.resolve(target)) {
          return realRename(from, to);
        }
        activeRenames += 1;
        maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
        try {
          const tmpKey = String(from);
          const attempt = (attemptsByTemp.get(tmpKey) ?? 0) + 1;
          attemptsByTemp.set(tmpKey, attempt);
          const requiredFailures = completedWrites === 0 ? 7 : 1;
          if (attempt <= requiredFailures) {
            injectedFailures += 1;
            const code =
              transientCodes[injectedFailures % transientCodes.length]!;
            throw makeErrno(code);
          }
          await realRename(from, to);
          completedWrites += 1;
        } finally {
          activeRenames -= 1;
        }
      });

    try {
      await withPlatform("win32", async () => {
        await Promise.all(
          Array.from({ length: 16 }, () =>
            markMemoryChanged(root, "agent_win32_burst"),
          ),
        );
      });
      expect(randomSpy).toHaveBeenCalledTimes(7 + 15);
    } finally {
      renameSpy.mockRestore();
      randomSpy.mockRestore();
    }

    expect(maxConcurrentRenames).toBe(1);
    expect(completedWrites).toBe(16);
    expect(injectedFailures).toBe(7 + 15);
    expect(pendingMemoryRevisionQueueCount()).toBe(0);
    expect(await fs.readFile(target, "utf8")).not.toBe(before);
    expect(await listTmpEntries(workspace)).toEqual([]);
  });

  it("retries >5 transient Win32 rename errors with jitter, fails closed immediately on security/non-transient errors, and cleans up on exhaustion", async () => {
    expect(WINDOWS_RENAME_MAX_ATTEMPTS).toBeGreaterThanOrEqual(16);
    const realRename = fs.rename.bind(fs);

    await withPlatform("win32", async () => {
      // 1. Succeeds after 8 transient EPERM/EBUSY/EACCES failures (> old MAX_ATTEMPTS = 5).
      const transientTarget = path.join(root, "jitter-recover.json");
      const transientCodes = ["EPERM", "EBUSY", "EACCES"] as const;
      let transientAttempts = 0;
      const randomValues = [0, 0.25, 0.5, 0.75, 1, 0.1, 0.9, 0.4];
      let randomIndex = 0;
      const randomSpy = vi.spyOn(Math, "random").mockImplementation(() => {
        const value = randomValues[randomIndex % randomValues.length]!;
        randomIndex += 1;
        return value;
      });
      const transientSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "jitter-recover.json") {
            return realRename(from, to);
          }
          transientAttempts += 1;
          if (transientAttempts <= 8) {
            throw makeErrno(
              transientCodes[(transientAttempts - 1) % transientCodes.length]!,
            );
          }
          return realRename(from, to);
        });
      try {
        await writeAtomicJsonFile(transientTarget, { recovered: true }, root);
        expect(transientAttempts).toBe(9);
        expect(randomSpy).toHaveBeenCalledTimes(8);
        expect(
          await readJsonFile<{ recovered: boolean }>(transientTarget, {
            rootDir: root,
          }),
        ).toEqual({ recovered: true });
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        transientSpy.mockRestore();
        randomSpy.mockRestore();
      }

      // 2. Fails closed immediately (1 rename attempt, 0 retries) on ELOOP and EIO, cleaning up .tmp.
      for (const fatalCode of ["ELOOP", "EIO"] as const) {
        const fatalTarget = path.join(root, `fatal-${fatalCode}.txt`);
        let fatalAttempts = 0;
        const fatalSpy = vi
          .spyOn(fs, "rename")
          .mockImplementation(async (from, to) => {
            if (path.basename(String(to)) !== `fatal-${fatalCode}.txt`) {
              return realRename(from, to);
            }
            fatalAttempts += 1;
            throw makeErrno(fatalCode);
          });
        try {
          await expect(
            writeAtomicTextFile(fatalTarget, "payload\n", { rootDir: root }),
          ).rejects.toMatchObject({ code: fatalCode });
          expect(fatalAttempts).toBe(1);
          expect(await listTmpEntries(root)).toEqual([]);
        } finally {
          fatalSpy.mockRestore();
        }
      }

      // 3. Rejects hardlinks, ADS paths, and symlinks with 0 rename attempts and 0 .tmp leaks.
      const outsideSecret = path.join(outsideDir, "security-target.json");
      await fs.writeFile(outsideSecret, '{"secret":true}\n', "utf8");
      const hardlinkTarget = path.join(root, "hardlink-dest.json");
      await fs.link(outsideSecret, hardlinkTarget);

      const noRenameSpy = vi.spyOn(fs, "rename");
      try {
        await expect(
          writeAtomicJsonFile(hardlinkTarget, { bad: true }, root),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        await expect(
          writeAtomicJsonFile(
            path.join(root, "ads.json:evil"),
            { bad: true },
            root,
          ),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        await expect(
          writeAtomicJsonFile(
            path.join(root, "ads.json::$DATA"),
            { bad: true },
            root,
          ),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);

        const symlinkTarget = path.join(root, "symlink-dest.json");
        if (await trySymlinkFile(outsideSecret, symlinkTarget)) {
          await expect(
            writeAtomicJsonFile(symlinkTarget, { bad: true }, root),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        }
        expect(noRenameSpy).not.toHaveBeenCalled();
        expect(await fs.readFile(outsideSecret, "utf8")).toBe(
          '{"secret":true}\n',
        );
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        noRenameSpy.mockRestore();
      }

      // 4. Exhausted transient EPERM retries propagate EPERM and always remove the staged .tmp file.
      const exhaustTarget = path.join(root, "exhaust-eperm.json");
      let exhaustAttempts = 0;
      const fastRandomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
      const exhaustSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "exhaust-eperm.json") {
            return realRename(from, to);
          }
          exhaustAttempts += 1;
          throw makeErrno("EPERM");
        });
      try {
        await expect(
          writeAtomicJsonFile(exhaustTarget, { stuck: true }, root),
        ).rejects.toMatchObject({ code: "EPERM" });
        expect(exhaustAttempts).toBe(WINDOWS_RENAME_MAX_ATTEMPTS);
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        exhaustSpy.mockRestore();
        fastRandomSpy.mockRestore();
      }
    });

    // 5. Non-Windows POSIX never retries EPERM on rename and cleans up .tmp immediately.
    await withPlatform("linux", async () => {
      const posixTarget = path.join(root, "posix-eperm.json");
      let posixAttempts = 0;
      const posixSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (path.basename(String(to)) !== "posix-eperm.json") {
            return realRename(from, to);
          }
          posixAttempts += 1;
          throw makeErrno("EPERM");
        });
      try {
        await expect(
          writeAtomicJsonFile(posixTarget, { posix: true }, root),
        ).rejects.toMatchObject({ code: "EPERM" });
        expect(posixAttempts).toBe(1);
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        posixSpy.mockRestore();
      }
    });
  });

  it("verifies Win32-safe nlink === 0n retry and unreplaced nlink === 0n rejection without open-handle rename", async () => {
    const realOpen = fs.open.bind(fs);

    await withPlatform("win32", async () => {
      const replaceTarget = path.join(root, "win32-replace-nlink0.json");
      await writeAtomicJsonFile(replaceTarget, { seq: 1 }, root);
      const priorStat = await fs.lstat(replaceTarget, { bigint: true });

      let triggered = false;
      let openCalls = 0;
      const replaceSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "win32-replace-nlink0.json"
          ) {
            openCalls += 1;
            if (!triggered) {
              triggered = true;
              await writeAtomicJsonFile(replaceTarget, { seq: 2 }, root);
              const handle = await realOpen(candidate, flags, mode);
              const realStat = handle.stat.bind(handle);
              handle.stat = (async (opts?: { bigint?: boolean }) => {
                const stat = await realStat(opts as never);
                if (typeof stat.nlink === "bigint") {
                  return Object.assign(
                    Object.create(Object.getPrototypeOf(stat)),
                    stat,
                    { nlink: 0n, dev: priorStat.dev, ino: priorStat.ino },
                  );
                }
                return stat;
              }) as typeof handle.stat;
              return handle;
            }
          }
          return realOpen(candidate, flags, mode);
        });

      try {
        expect(
          await readJsonFile<{ seq: number }>(replaceTarget, { rootDir: root }),
        ).toEqual({ seq: 2 });
        expect(triggered).toBe(true);
        expect(openCalls).toBe(2);
      } finally {
        replaceSpy.mockRestore();
      }

      const staleTarget = path.join(root, "win32-stale-nlink0.json");
      await writeAtomicJsonFile(staleTarget, { seq: 1 }, root);
      let staleOpenCalls = 0;
      const staleSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "win32-stale-nlink0.json"
          ) {
            staleOpenCalls += 1;
            const realStat = handle.stat.bind(handle);
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const stat = await realStat(opts as never);
              if (typeof stat.nlink === "bigint") {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(stat)),
                  stat,
                  { nlink: 0n },
                );
              }
              return stat;
            }) as typeof handle.stat;
          }
          return handle;
        });

      try {
        await expect(
          readJsonFile(staleTarget, { rootDir: root }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(staleOpenCalls).toBe(1);
      } finally {
        staleSpy.mockRestore();
      }
    });
  });
});
