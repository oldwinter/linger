import type { BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNodeError } from "@linger/service-kit";
import {
  activeDirectoryLockScope,
  comparablePath,
  UnsafeDirectoryError,
  withDirectoryLock,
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PathMatcher = (candidate: unknown) => boolean;

function createDeferred() {
  let resolve = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function patchHandleBigIntStat(
  handle: FileHandle,
  patch: Partial<Pick<BigIntStats, "nlink" | "dev" | "ino">>,
): void {
  const realStat = handle.stat.bind(handle);
  handle.stat = (async (opts?: { bigint?: boolean }) => {
    const stat = await realStat(opts as never);
    return typeof stat.nlink === "bigint"
      ? (Object.assign(
          Object.create(Object.getPrototypeOf(stat)),
          stat,
          patch,
        ) as BigIntStats)
      : stat;
  }) as typeof handle.stat;
}

async function trySymlinkDirectory(target: string, link: string) {
  try {
    const kind = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(target, link, kind);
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
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
  }
}

async function listTmpEntries(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
}

async function expectCleanQueueAndDir(dir: string): Promise<void> {
  expect(pendingMemoryRevisionQueueCount()).toBe(0);
  expect(await listTmpEntries(dir)).toEqual([]);
}

function makeErrno(code: string, message = `simulated ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

async function makeFixtureFileMatcher(filePath: string): Promise<PathMatcher> {
  const canonicalParent = await fs.realpath(path.dirname(filePath));
  const candidates = [
    path.resolve(filePath),
    path.join(canonicalParent, path.basename(filePath)),
  ];
  return (candidate) => {
    if (typeof candidate !== "string") return false;
    const target = comparablePath(path.resolve(candidate));
    return candidates.some((entry) => comparablePath(entry) === target);
  };
}

async function makeFixtureDirMatcher(
  dirs: readonly string[],
): Promise<PathMatcher> {
  const rawDirs: string[] = [];
  for (const dir of dirs) {
    rawDirs.push(path.resolve(dir));
    const canonical = await fs.realpath(dir).catch(() => undefined);
    if (canonical !== undefined) rawDirs.push(path.resolve(canonical));
  }
  return (candidate) => {
    if (typeof candidate !== "string") return false;
    const resolved = comparablePath(path.resolve(candidate));
    return rawDirs.some((rawDir) => {
      const dir = comparablePath(rawDir);
      const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      return resolved === dir || resolved.startsWith(prefix);
    });
  };
}

function spyFixtureRenames(
  matcher: PathMatcher,
  onMatch: (
    from: string,
    to: string,
    attempt: number,
    realRename: typeof fs.rename,
  ) => Promise<void>,
) {
  const realRename = fs.rename.bind(fs);
  let attempts = 0;
  const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (!matcher(to)) return realRename(from, to);
    attempts += 1;
    return onMatch(String(from), String(to), attempts, realRename);
  });
  return { attempts: () => attempts, restore: () => spy.mockRestore() };
}

function spyFixtureOpens(
  matcher: PathMatcher,
  onHandle?: (candidate: string, handle: FileHandle) => void,
) {
  const realOpen = fs.open.bind(fs);
  let active = false;
  let calls = 0;
  const spy = vi
    .spyOn(fs, "open")
    .mockImplementation(async (candidate, flags, mode) => {
      if (active && matcher(candidate)) calls += 1;
      const handle = await realOpen(candidate, flags, mode);
      if (onHandle && typeof candidate === "string" && matcher(candidate)) {
        onHandle(candidate, handle);
      }
      return handle;
    });
  return {
    setActive: (next: boolean) => {
      active = next;
    },
    count: () => calls,
    restore: () => spy.mockRestore(),
  };
}

function pauseFirstFixtureRename(
  matcher: PathMatcher,
  options?: {
    readonly throwOnFirst?: () => Error;
    readonly afterFirstRename?: () => Promise<void>;
  },
) {
  const entered = createDeferred();
  const gate = createDeferred();
  const spy = spyFixtureRenames(
    matcher,
    async (from, to, attempt, realRename) => {
      if (attempt !== 1) return realRename(from, to);
      entered.resolve();
      await gate.promise;
      if (options?.throwOnFirst) throw options.throwOnFirst();
      await realRename(from, to);
      if (options?.afterFirstRename) await options.afterFirstRename();
    },
  );
  return {
    entered: entered.promise,
    release: () => gate.resolve(),
    calls: spy.attempts,
    restore: () => {
      gate.resolve();
      spy.restore();
    },
  };
}

function observeRevisionQueueRegistrations(canonicalWorkspace: string) {
  const queueKey = comparablePath(
    path.join(canonicalWorkspace, MEMORY_REVISION_FILE),
  );
  const realMapSet = Map.prototype.set;
  let enqueues = 0;
  const waiters: Array<{ targetCount: number; resolve: () => void }> = [];

  const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key,
    value,
  ) {
    const result = realMapSet.call(this, key, value);
    if (key === queueKey) {
      enqueues += 1;
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (enqueues >= waiters[i]!.targetCount) {
          waiters.splice(i, 1)[0]!.resolve();
        }
      }
    }
    return result;
  });

  return {
    count: () => enqueues,
    waitForCount: async (targetCount: number) => {
      if (enqueues < targetCount) {
        await new Promise<void>((resolve) =>
          waiters.push({ targetCount, resolve }),
        );
      }
      // Yield one microtask so the waiter has suspended on `await previous`.
      await Promise.resolve();
    },
    restore: () => spy.mockRestore(),
  };
}

async function runQueuedPair<T1, T2>(params: {
  readonly canonicalWorkspace: string;
  readonly pause: {
    readonly entered: Promise<void>;
    readonly release: () => void;
    readonly restore: () => void;
  };
  readonly openDirs: readonly string[];
  readonly startFirst: () => Promise<T1>;
  readonly startSecond: () => Promise<T2>;
  readonly keepOpenTrackingAfterRelease?: boolean;
  readonly beforeRelease?: () => void;
  readonly onOpenHandle?: (candidate: string, handle: FileHandle) => void;
}) {
  const queue = observeRevisionQueueRegistrations(params.canonicalWorkspace);
  const opens = spyFixtureOpens(
    await makeFixtureDirMatcher(params.openDirs),
    params.onOpenHandle,
  );
  try {
    const firstPromise = params.startFirst();
    await params.pause.entered;
    opens.setActive(true);
    const secondPromise = params.startSecond();
    await queue.waitForCount(2);
    expect(pendingMemoryRevisionQueueCount()).toBe(1);
    expect(opens.count()).toBe(0);
    if (!params.keepOpenTrackingAfterRelease) opens.setActive(false);
    params.beforeRelease?.();
    params.pause.release();
    const [first, second] = await Promise.allSettled([
      firstPromise,
      secondPromise,
    ]);
    return {
      first,
      second,
      queuedOpens: opens.count(),
      enqueues: queue.count(),
    };
  } finally {
    opens.restore();
    params.pause.restore();
    queue.restore();
  }
}

function expectRejected(
  result: PromiseSettledResult<unknown>,
  matcher: (reason: unknown) => void,
): void {
  expect(result.status).toBe("rejected");
  if (result.status === "rejected") matcher(result.reason);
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

  it("serializes 16-way and 32-way concurrent markMemoryChanged calls with distinct ordered revisions and zero queue leaks", async () => {
    const workspace = path.join(root, "agent_serial");
    const target = path.join(workspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_serial");
    const isTarget = await makeFixtureFileMatcher(target);

    for (const concurrency of [16, 32] as const) {
      const waveInitialContent = await fs.readFile(target, "utf8");
      const waveInitialToken = waveInitialContent.split("\n")[0]!;
      let activeRenames = 0;
      let maxConcurrentRenames = 0;
      let observedQueueCountWhileActive = 0;
      const committedContents: string[] = [];
      const observedPreRenameDisk: string[] = [];

      const renameSpy = spyFixtureRenames(
        isTarget,
        async (from, to, _attempt, realRename) => {
          activeRenames += 1;
          maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
          observedQueueCountWhileActive = Math.max(
            observedQueueCountWhileActive,
            pendingMemoryRevisionQueueCount(),
          );
          try {
            const onDiskBefore = await fs.readFile(target, "utf8");
            const staged = await fs.readFile(from, "utf8");
            await new Promise<void>((resolve) => setImmediate(resolve));
            await realRename(from, to);
            observedPreRenameDisk.push(onDiskBefore);
            committedContents.push(staged);
          } finally {
            activeRenames -= 1;
          }
        },
      );
      try {
        await Promise.all(
          Array.from({ length: concurrency }, () =>
            markMemoryChanged(root, "agent_serial"),
          ),
        );
      } finally {
        renameSpy.restore();
      }

      expect(maxConcurrentRenames).toBe(1);
      expect(observedQueueCountWhileActive).toBe(1);
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
      expect(committedContents).toHaveLength(concurrency);

      const tokens: string[] = [];
      for (let i = 0; i < committedContents.length; i += 1) {
        const expectedPrev =
          i === 0 ? waveInitialContent : committedContents[i - 1]!;
        expect(observedPreRenameDisk[i]).toBe(expectedPrev);
        const [token, isoTimestamp] = committedContents[i]!.split("\n");
        expect(token).toMatch(UUID_RE);
        expect(Number.isFinite(Date.parse(isoTimestamp ?? ""))).toBe(true);
        tokens.push(token!);
      }
      expect(new Set(tokens).size).toBe(concurrency);
      expect(tokens).not.toContain(waveInitialToken);

      const finalContent = await fs.readFile(target, "utf8");
      expect(finalContent).toBe(committedContents.at(-1));
      expect(finalContent).not.toBe(waveInitialContent);
      await expectCleanQueueAndDir(workspace);
    }
  });

  it("normalizes aliased dataRoot paths onto one queue while allowing distinct workspaces to run concurrently", async () => {
    const aliasWorkspace = path.join(root, "agent_alias");
    const aliasTarget = path.join(aliasWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_alias");
    const canonicalAliasWorkspace = await fs.realpath(aliasWorkspace);
    const isAliasTarget = await makeFixtureFileMatcher(aliasTarget);

    const aliasRoots = [root, path.join(root, "agent_alias", "..")];
    const symlinkedRoot = path.join(outsideDir, "root-alias");
    if (await trySymlinkDirectory(root, symlinkedRoot)) {
      aliasRoots.push(symlinkedRoot);
    }
    const extraAliasPaths = new Set(
      aliasRoots.map((r) =>
        comparablePath(
          path.resolve(path.join(r, "agent_alias", MEMORY_REVISION_FILE)),
        ),
      ),
    );
    const matchesAnyAliasTarget: PathMatcher = (candidate) =>
      isAliasTarget(candidate) ||
      (typeof candidate === "string" &&
        extraAliasPaths.has(comparablePath(path.resolve(candidate))));

    // Deterministically prove aliased dataRoot callers enqueue behind paused caller 1.
    const aliasQueue = observeRevisionQueueRegistrations(
      canonicalAliasWorkspace,
    );
    const aliasPause = pauseFirstFixtureRename(matchesAnyAliasTarget);
    const aliasOpens = spyFixtureOpens(
      await makeFixtureDirMatcher([aliasWorkspace]),
    );
    try {
      const aliasFirst = markMemoryChanged(aliasRoots[0]!, "agent_alias");
      await aliasPause.entered;
      aliasOpens.setActive(true);
      const queuedCalls = aliasRoots
        .slice(1)
        .map((aliasRoot) => markMemoryChanged(aliasRoot, "agent_alias"));
      await aliasQueue.waitForCount(aliasRoots.length);
      expect(pendingMemoryRevisionQueueCount()).toBe(1);
      expect(aliasOpens.count()).toBe(0);
      aliasOpens.setActive(false);
      aliasPause.release();
      await Promise.all([aliasFirst, ...queuedCalls]);
      expect(aliasQueue.count()).toBe(aliasRoots.length);
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
    } finally {
      aliasOpens.restore();
      aliasPause.restore();
      aliasQueue.restore();
    }

    // 12-way concurrent burst across all aliased roots stays strictly serialized.
    let activeAliasRenames = 0;
    let maxAliasRenames = 0;
    const aliasRenameSpy = spyFixtureRenames(
      matchesAnyAliasTarget,
      async (from, to, _attempt, realRename) => {
        activeAliasRenames += 1;
        maxAliasRenames = Math.max(maxAliasRenames, activeAliasRenames);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await realRename(from, to);
        } finally {
          activeAliasRenames -= 1;
        }
      },
    );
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
      expect(await fs.readFile(aliasTarget, "utf8")).toBeTruthy();
      await expectCleanQueueAndDir(aliasWorkspace);
    } finally {
      aliasRenameSpy.restore();
    }

    // Distinct workspaces do not block one another.
    const targetA = path.join(root, "agent_one", MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_one");
    await markMemoryChanged(root, "agent_two");
    const parallelPause = pauseFirstFixtureRename(
      await makeFixtureFileMatcher(targetA),
    );
    try {
      const writeA = markMemoryChanged(root, "agent_one");
      await parallelPause.entered;
      expect(pendingMemoryRevisionQueueCount()).toBe(1);
      await markMemoryChanged(root, "agent_two");
      expect(pendingMemoryRevisionQueueCount()).toBe(1);
      parallelPause.release();
      await writeA;
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
    } finally {
      parallelPause.restore();
    }
  });

  it("isolates queue failures, preserves waiter AsyncLocalStorage lock context, and revalidates TOCTOU swaps", async () => {
    const realRealpath = fs.realpath.bind(fs);

    // 1. EIO on caller 1 releases deterministically queued caller 2 cleanly with waited-branch recheck.
    const faultWorkspace = path.join(root, "agent_fault");
    const faultTarget = path.join(faultWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_fault");
    const canonicalFaultWorkspace = await fs.realpath(faultWorkspace);
    const faultPause = pauseFirstFixtureRename(
      await makeFixtureFileMatcher(faultTarget),
      { throwOnFirst: () => makeErrno("EIO") },
    );
    let postReleaseRealpathChecks = 0;
    let trackRecheck = false;
    const faultRealpathSpy = vi
      .spyOn(fs, "realpath")
      .mockImplementation(async (candidate, options) => {
        if (
          trackRecheck &&
          typeof candidate === "string" &&
          comparablePath(path.resolve(candidate)) ===
            comparablePath(canonicalFaultWorkspace)
        ) {
          postReleaseRealpathChecks += 1;
        }
        return realRealpath(candidate, options as never);
      });
    try {
      const result = await runQueuedPair({
        canonicalWorkspace: canonicalFaultWorkspace,
        pause: faultPause,
        openDirs: [faultWorkspace],
        startFirst: () => markMemoryChanged(root, "agent_fault"),
        startSecond: () => markMemoryChanged(root, "agent_fault"),
        beforeRelease: () => {
          trackRecheck = true;
        },
      });
      expect(result.enqueues).toBe(2);
      expectRejected(result.first, (err) =>
        expect(err).toMatchObject({ code: "EIO" }),
      );
      expect(result.second.status).toBe("fulfilled");
      expect(faultPause.calls()).toBe(2);
      expect(postReleaseRealpathChecks).toBeGreaterThanOrEqual(2);
      await expectCleanQueueAndDir(faultWorkspace);
    } finally {
      faultRealpathSpy.mockRestore();
    }

    // 2. Queued waiter preserves its own AsyncLocalStorage lock context across queue waiting.
    const lockWorkspace = path.join(root, "agent_lock_iso");
    const lockTarget = path.join(lockWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_lock_iso");
    const canonicalLockWorkspace = await fs.realpath(lockWorkspace);
    const isLockTarget = await makeFixtureFileMatcher(lockTarget);

    const [lockA, lockB, lockC, lockD] = await Promise.all(
      ["lock-a", "lock-b", "lock-c", "lock-d"].map(async (name) => {
        const dir = path.join(root, name);
        await fs.mkdir(dir, { recursive: true });
        return { dir, canonical: await fs.realpath(dir) };
      }),
    );
    const trackedLocks = new Set(
      [lockA!, lockB!, lockC!, lockD!].map((e) => comparablePath(e.canonical)),
    );
    const compromiseCallbacks = new Map<string, (error: Error) => void>();
    const acquiredReleases: Array<() => Promise<void>> = [];
    const realLock = lockfile.lock.bind(lockfile);
    const lockSpy = vi
      .spyOn(lockfile, "lock")
      .mockImplementation(async (file, opts) => {
        const key = comparablePath(path.resolve(file));
        if (trackedLocks.has(key) && opts?.onCompromised) {
          compromiseCallbacks.set(key, opts.onCompromised);
        }
        const release = await realLock(file, opts);
        if (trackedLocks.has(key)) acquiredReleases.push(release);
        return release;
      });

    try {
      // 2a. Caller 1 compromises during temp sync -> caller 1 fails with 0 renames;
      //     queued caller 2 wakes up with lockB AsyncLocalStorage context and succeeds.
      const syncEntered = createDeferred();
      const syncGate = createDeferred();
      let pausedSyncOnce = false;
      const observedRenameScopes: Array<string | undefined> = [];
      const lockRenameSpy = spyFixtureRenames(
        isLockTarget,
        async (from, to, _attempt, realRename) => {
          observedRenameScopes.push(
            activeDirectoryLockScope()?.canonicalDirectory,
          );
          return realRename(from, to);
        },
      );
      try {
        const res = await runQueuedPair({
          canonicalWorkspace: canonicalLockWorkspace,
          pause: {
            entered: syncEntered.promise,
            release: () => syncGate.resolve(),
            restore: () => syncGate.resolve(),
          },
          openDirs: [lockWorkspace],
          onOpenHandle: (candidate, handle) => {
            if (!pausedSyncOnce && candidate.endsWith(".tmp")) {
              pausedSyncOnce = true;
              const realSync = handle.sync.bind(handle);
              handle.sync = async () => {
                await realSync();
                syncEntered.resolve();
                await syncGate.promise;
              };
            }
          },
          startFirst: () =>
            withDirectoryLock(lockA!.dir, () =>
              markMemoryChanged(root, "agent_lock_iso"),
            ),
          startSecond: () =>
            withDirectoryLock(lockB!.dir, async () => {
              await markMemoryChanged(root, "agent_lock_iso");
              return activeDirectoryLockScope()?.canonicalDirectory;
            }),
          beforeRelease: () => {
            compromiseCallbacks.get(comparablePath(lockA!.canonical))?.(
              new Error("caller-1 lock compromised"),
            );
          },
        });
        expect(res.enqueues).toBe(2);
        expectRejected(res.first, (err) =>
          expect((err as Error).message).toContain("caller-1 lock compromised"),
        );
        expect(res.second).toEqual({
          status: "fulfilled",
          value: lockB!.canonical,
        });
        expect(observedRenameScopes).toEqual([lockB!.canonical]);
        await expectCleanQueueAndDir(lockWorkspace);
      } finally {
        syncGate.resolve();
        lockRenameSpy.restore();
      }

      // 2b. Caller 2 lock compromises while queued behind healthy caller 1 ->
      //     caller 1 succeeds; caller 2 fails immediately on wake with 0 temp opens.
      const resB = await runQueuedPair({
        canonicalWorkspace: canonicalLockWorkspace,
        pause: pauseFirstFixtureRename(isLockTarget),
        openDirs: [lockWorkspace],
        keepOpenTrackingAfterRelease: true,
        startFirst: () =>
          withDirectoryLock(lockC!.dir, async () => {
            await markMemoryChanged(root, "agent_lock_iso");
            return activeDirectoryLockScope()?.canonicalDirectory;
          }),
        startSecond: () =>
          withDirectoryLock(lockD!.dir, () =>
            markMemoryChanged(root, "agent_lock_iso"),
          ),
        beforeRelease: () =>
          compromiseCallbacks.get(comparablePath(lockD!.canonical))?.(
            new Error("caller-2 lock compromised"),
          ),
      });
      expect(resB.enqueues).toBe(2);
      expect(resB.first).toEqual({
        status: "fulfilled",
        value: lockC!.canonical,
      });
      expectRejected(resB.second, (err) =>
        expect((err as Error).message).toContain("caller-2 lock compromised"),
      );
      expect(resB.queuedOpens).toBe(0);
      await expectCleanQueueAndDir(lockWorkspace);
    } finally {
      lockSpy.mockRestore();
      await Promise.all(
        acquiredReleases.map((release) => release().catch(() => undefined)),
      );
    }

    // 3. Hardlink planted on memory.revision while caller 2 is deterministically queued fails closed.
    const outsideSecret = path.join(outsideDir, "queued-secret.txt");
    await fs.writeFile(outsideSecret, "QUEUED_SECRET\n", "utf8");
    const toctouWorkspace = path.join(root, "agent_queued_toctou");
    const toctouTarget = path.join(toctouWorkspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_queued_toctou");
    const toctouRes = await runQueuedPair({
      canonicalWorkspace: await fs.realpath(toctouWorkspace),
      pause: pauseFirstFixtureRename(
        await makeFixtureFileMatcher(toctouTarget),
        {
          afterFirstRename: async () => {
            await fs.unlink(toctouTarget);
            await fs.link(outsideSecret, toctouTarget);
          },
        },
      ),
      openDirs: [toctouWorkspace],
      keepOpenTrackingAfterRelease: true,
      startFirst: () => markMemoryChanged(root, "agent_queued_toctou"),
      startSecond: () => markMemoryChanged(root, "agent_queued_toctou"),
    });
    expect(toctouRes.enqueues).toBe(2);
    expect(toctouRes.first.status).toBe("fulfilled");
    expectRejected(toctouRes.second, (err) =>
      expect(err).toBeInstanceOf(UnsafeDirectoryError),
    );
    expect(toctouRes.queuedOpens).toBe(0);
    expect(await fs.readFile(outsideSecret, "utf8")).toBe("QUEUED_SECRET\n");
    await expectCleanQueueAndDir(toctouWorkspace);

    // 4. Workspace swapped to a symlink while caller 2 is deterministically queued fails closed before staging a temp file.
    const swapOutside = path.join(outsideDir, "queued-dir-escape");
    await fs.mkdir(swapOutside, { recursive: true });
    const probeLink = path.join(root, "queued-dir-probe");
    if (await trySymlinkDirectory(swapOutside, probeLink)) {
      await fs.rm(probeLink, { recursive: true, force: true });
      const swapWorkspace = path.join(root, "agent_queued_swap");
      const swapTarget = path.join(swapWorkspace, MEMORY_REVISION_FILE);
      await markMemoryChanged(root, "agent_queued_swap");
      const swapRes = await runQueuedPair({
        canonicalWorkspace: await fs.realpath(swapWorkspace),
        pause: pauseFirstFixtureRename(
          await makeFixtureFileMatcher(swapTarget),
          {
            afterFirstRename: async () => {
              await fs.rm(swapWorkspace, { recursive: true, force: true });
              await trySymlinkDirectory(swapOutside, swapWorkspace);
            },
          },
        ),
        openDirs: [swapWorkspace, swapOutside],
        keepOpenTrackingAfterRelease: true,
        startFirst: () => markMemoryChanged(root, "agent_queued_swap"),
        startSecond: () => markMemoryChanged(root, "agent_queued_swap"),
      });
      expect(swapRes.enqueues).toBe(2);
      expect(swapRes.first.status).toBe("fulfilled");
      expectRejected(swapRes.second, (err) =>
        expect(err).toBeInstanceOf(UnsafeDirectoryError),
      );
      expect(swapRes.queuedOpens).toBe(0);
      expect(await fs.readdir(swapOutside)).toEqual([]);
      expect(pendingMemoryRevisionQueueCount()).toBe(0);
    }
  });

  it("recovers 16-way concurrent markMemoryChanged under simulated Win32 EPERM/EBUSY/EACCES bursts", async () => {
    const workspace = path.join(root, "agent_win32_burst");
    const target = path.join(workspace, MEMORY_REVISION_FILE);
    await markMemoryChanged(root, "agent_win32_burst");
    const before = await fs.readFile(target, "utf8");

    const transientCodes = ["EPERM", "EBUSY", "EACCES"] as const;
    const attemptsByTemp = new Map<string, number>();
    let activeRenames = 0;
    let maxConcurrentRenames = 0;
    let injectedFailures = 0;
    let completedWrites = 0;

    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    const renameSpy = spyFixtureRenames(
      await makeFixtureFileMatcher(target),
      async (from, to, _attempt, realRename) => {
        activeRenames += 1;
        maxConcurrentRenames = Math.max(maxConcurrentRenames, activeRenames);
        try {
          const attempt = (attemptsByTemp.get(from) ?? 0) + 1;
          attemptsByTemp.set(from, attempt);
          const requiredFailures = completedWrites === 0 ? 7 : 1;
          if (attempt <= requiredFailures) {
            injectedFailures += 1;
            throw makeErrno(
              transientCodes[injectedFailures % transientCodes.length]!,
            );
          }
          await realRename(from, to);
          completedWrites += 1;
        } finally {
          activeRenames -= 1;
        }
      },
    );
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
      renameSpy.restore();
      randomSpy.mockRestore();
    }

    expect(maxConcurrentRenames).toBe(1);
    expect(completedWrites).toBe(16);
    expect(injectedFailures).toBe(7 + 15);
    expect(await fs.readFile(target, "utf8")).not.toBe(before);
    await expectCleanQueueAndDir(workspace);
  });

  it("retries >5 transient Win32 rename errors with jitter, fails closed immediately on security/non-transient errors, and cleans up on exhaustion", async () => {
    expect(WINDOWS_RENAME_MAX_ATTEMPTS).toBeGreaterThanOrEqual(16);
    const realRename = fs.rename.bind(fs);
    const isInFixtures = await makeFixtureDirMatcher([root, outsideDir]);
    const runRenameFailCase = async (
      name: string,
      code: string,
      expectedAttempts: number,
      useTextWriter = false,
    ) => {
      const target = path.join(root, name);
      const spy = spyFixtureRenames(
        await makeFixtureFileMatcher(target),
        async () => {
          throw makeErrno(code);
        },
      );
      try {
        const op = useTextWriter
          ? writeAtomicTextFile(target, "payload\n", { rootDir: root })
          : writeAtomicJsonFile(target, { code }, root);
        await expect(op).rejects.toMatchObject({ code });
        expect(spy.attempts()).toBe(expectedAttempts);
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        spy.restore();
      }
    };

    await withPlatform("win32", async () => {
      // 1. Succeeds after 8 transient EPERM/EBUSY/EACCES failures (> old MAX_ATTEMPTS = 5).
      const transientTarget = path.join(root, "jitter-recover.json");
      const transientCodes = ["EPERM", "EBUSY", "EACCES"] as const;
      const randomValues = [0, 0.25, 0.5, 0.75, 1, 0.1, 0.9, 0.4];
      let randomIndex = 0;
      const randomSpy = vi
        .spyOn(Math, "random")
        .mockImplementation(() => randomValues[randomIndex++ % 8]!);
      const transientSpy = spyFixtureRenames(
        await makeFixtureFileMatcher(transientTarget),
        async (from, to, attempt, doRename) => {
          if (attempt <= 8) {
            throw makeErrno(transientCodes[(attempt - 1) % 3]!);
          }
          return doRename(from, to);
        },
      );
      try {
        await writeAtomicJsonFile(transientTarget, { recovered: true }, root);
        expect(transientSpy.attempts()).toBe(9);
        expect(randomSpy).toHaveBeenCalledTimes(8);
        expect(
          await readJsonFile<{ recovered: boolean }>(transientTarget, {
            rootDir: root,
          }),
        ).toEqual({ recovered: true });
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        transientSpy.restore();
        randomSpy.mockRestore();
      }

      // 2. Immediate fail-closed (1 rename attempt, 0 retries) on ELOOP and EIO, cleaning up .tmp.
      for (const fatalCode of ["ELOOP", "EIO"] as const) {
        await runRenameFailCase(`fatal-${fatalCode}.txt`, fatalCode, 1, true);
      }

      // 3. Rejects hardlinks, ADS paths, and symlinks with 0 fixture rename attempts and 0 .tmp leaks.
      const outsideSecret = path.join(outsideDir, "security-target.json");
      await fs.writeFile(outsideSecret, '{"secret":true}\n', "utf8");
      const hardlinkTarget = path.join(root, "hardlink-dest.json");
      await fs.link(outsideSecret, hardlinkTarget);

      let fixtureRenameCalls = 0;
      const noRenameSpy = vi
        .spyOn(fs, "rename")
        .mockImplementation(async (from, to) => {
          if (isInFixtures(from) || isInFixtures(to)) fixtureRenameCalls += 1;
          return realRename(from, to);
        });
      try {
        const badPaths = [
          hardlinkTarget,
          path.join(root, "ads.json:evil"),
          path.join(root, "ads.json::$DATA"),
        ];
        const symlinkTarget = path.join(root, "symlink-dest.json");
        if (await trySymlinkFile(outsideSecret, symlinkTarget)) {
          badPaths.push(symlinkTarget);
        }
        for (const badPath of badPaths) {
          await expect(
            writeAtomicJsonFile(badPath, { bad: true }, root),
          ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        }
        expect(fixtureRenameCalls).toBe(0);
        expect(await fs.readFile(outsideSecret, "utf8")).toBe(
          '{"secret":true}\n',
        );
        expect(await listTmpEntries(root)).toEqual([]);
      } finally {
        noRenameSpy.mockRestore();
      }

      // 4. Exhausted transient EPERM retries propagate EPERM and always remove the staged .tmp file.
      const fastRandomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        await runRenameFailCase(
          "exhaust-eperm.json",
          "EPERM",
          WINDOWS_RENAME_MAX_ATTEMPTS,
        );
      } finally {
        fastRandomSpy.mockRestore();
      }
    });

    // 5. Non-Windows POSIX never retries EPERM on rename and cleans up .tmp immediately.
    await withPlatform("linux", () =>
      runRenameFailCase("posix-eperm.json", "EPERM", 1),
    );
  });

  it("verifies Win32-safe nlink === 0n retry and unreplaced nlink === 0n rejection without open-handle rename", async () => {
    const realOpen = fs.open.bind(fs);

    await withPlatform("win32", async () => {
      const replaceTarget = path.join(root, "win32-replace-nlink0.json");
      await writeAtomicJsonFile(replaceTarget, { seq: 1 }, root);
      const isReplaceTarget = await makeFixtureFileMatcher(replaceTarget);
      const priorStat = await fs.lstat(replaceTarget, { bigint: true });

      let triggered = false;
      let openCalls = 0;
      const replaceSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          if (isReplaceTarget(candidate)) {
            openCalls += 1;
            if (!triggered) {
              triggered = true;
              await writeAtomicJsonFile(replaceTarget, { seq: 2 }, root);
              const handle = await realOpen(candidate, flags, mode);
              patchHandleBigIntStat(handle, {
                nlink: 0n,
                dev: priorStat.dev,
                ino: priorStat.ino,
              });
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
      const isStaleTarget = await makeFixtureFileMatcher(staleTarget);
      let staleOpenCalls = 0;
      const staleSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (isStaleTarget(candidate)) {
            staleOpenCalls += 1;
            patchHandleBigIntStat(handle, { nlink: 0n });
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
