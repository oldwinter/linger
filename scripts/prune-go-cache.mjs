// Keeps Go's shared GOCACHE, golangci-lint's cache, and orphaned go-build*
// temporary directories bounded across concurrent local worktrees. Go's own
// cache trimmer enforces a 5-day TTL with no size cap, so heavy multi-worktree
// builds can otherwise grow unboundedly until the disk fills.
//
// Usage:
//   node scripts/prune-go-cache.mjs [--auto] [--dry-run] [--json]
//     [--max-mb 2048] [--lint-max-mb 512] [--min-age-minutes 15]
//     [--tmp-max-age-minutes 60] [--interval-minutes 15] [--no-tmp]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEX_SHARD_RE = /^[0-9a-f]{2}$/;
const CACHE_ENTRY_RE = /^[0-9a-f]{64}-[ad]$/;
const GO_BUILD_TMP_RE = /^go-build\d+$/;
const STALE_LOCK_MS = 10 * 60 * 1000;
const MIB = 1024 * 1024;

export const DEFAULT_GO_CACHE_MAX_MB = 2048;
export const DEFAULT_LINT_CACHE_MAX_MB = 512;
export const DEFAULT_TARGET_RATIO = 0.75;
export const DEFAULT_MIN_AGE_MINUTES = 15;
export const DEFAULT_TMP_MAX_AGE_MINUTES = 60;
export const DEFAULT_INTERVAL_MINUTES = 15;

function parsePositiveNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function resolveStateDir(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const xdg = env.XDG_CACHE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "linger");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData && path.isAbsolute(localAppData)) {
      return path.join(localAppData, "linger", "cache");
    }
  }
  const home = env.HOME?.trim() || homeDir;
  if (home && path.isAbsolute(home)) {
    return path.join(home, ".cache", "linger");
  }
  return path.join(os.tmpdir(), "linger-go-cache-prune");
}

export function resolveGoCacheDir(env = process.env) {
  const configured = env.GOCACHE?.trim();
  if (configured && configured !== "off") {
    return configured;
  }
  if (configured === "off") return undefined;
  try {
    const output = execFileSync("go", ["env", "GOCACHE"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output && output !== "off" ? output : undefined;
  } catch {
    return undefined;
  }
}

export function resolveGolangciLintCacheDir(
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
) {
  const configured = env.GOLANGCI_LINT_CACHE?.trim();
  if (configured) return configured;
  if (platform === "darwin") {
    const home = env.HOME?.trim() || homeDir;
    return home
      ? path.join(home, "Library", "Caches", "golangci-lint")
      : undefined;
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    return localAppData ? path.join(localAppData, "golangci-lint") : undefined;
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, "golangci-lint");
  }
  const home = env.HOME?.trim() || homeDir;
  return home ? path.join(home, ".cache", "golangci-lint") : undefined;
}

export function resolveTempRoots(
  env = process.env,
  platform = process.platform,
) {
  const candidates = [env.GOTMPDIR, env.TMPDIR, os.tmpdir()];
  if (platform !== "win32") {
    candidates.push("/tmp");
  }
  const seen = new Set();
  const roots = [];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    roots.push(resolved);
  }
  return roots;
}

/**
 * Evicts the oldest cache files (by mtime) from a Go-layout content-addressed
 * cache (`00`..`ff` shards holding `<64-hex>-a` / `<64-hex>-d` files) once the
 * total size exceeds `maxBytes`, bringing it down to `maxBytes * targetRatio`
 * while never touching entries modified within `minAgeMs`.
 */
export async function pruneShardedGoCache(
  cacheDir,
  {
    maxBytes,
    targetRatio = DEFAULT_TARGET_RATIO,
    minAgeMs = DEFAULT_MIN_AGE_MINUTES * 60 * 1000,
    dryRun = false,
    nowMs = Date.now(),
  },
) {
  const result = {
    cacheDir,
    exists: false,
    beforeBytes: 0,
    afterBytes: 0,
    freedBytes: 0,
    deletedFiles: 0,
    protectedRecentBytes: 0,
  };
  if (!cacheDir) return result;

  let topEntries;
  try {
    topEntries = await readdir(cacheDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return result;
    throw error;
  }

  const shardDirs = topEntries
    .filter((entry) => entry.isDirectory() && HEX_SHARD_RE.test(entry.name))
    .map((entry) => entry.name);
  if (shardDirs.length === 0) return result;

  result.exists = true;
  const entries = [];
  let totalBytes = 0;

  const SHARD_BATCH_SIZE = 16;
  for (let offset = 0; offset < shardDirs.length; offset += SHARD_BATCH_SIZE) {
    const batch = shardDirs.slice(offset, offset + SHARD_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (shard) => {
        const shardPath = path.join(cacheDir, shard);
        let names;
        try {
          names = await readdir(shardPath);
        } catch {
          return [];
        }
        const matched = names.filter((name) => CACHE_ENTRY_RE.test(name));
        const stats = await Promise.all(
          matched.map(async (name) => {
            const fullPath = path.join(shardPath, name);
            try {
              const info = await lstat(fullPath);
              if (!info.isFile()) return null;
              return {
                path: fullPath,
                isAction: name.endsWith("-a"),
                size: info.size,
                mtimeMs: info.mtimeMs,
              };
            } catch {
              return null;
            }
          }),
        );
        return stats.filter(Boolean);
      }),
    );
    for (const shardEntries of batchResults) {
      for (const entry of shardEntries) {
        totalBytes += entry.size;
        entries.push(entry);
      }
    }
  }

  result.beforeBytes = totalBytes;
  result.afterBytes = totalBytes;
  if (totalBytes <= maxBytes) return result;

  const targetBytes = Math.floor(
    maxBytes * Math.min(1, Math.max(0.1, targetRatio)),
  );
  const eligible = [];
  for (const entry of entries) {
    if (nowMs - entry.mtimeMs < minAgeMs) {
      result.protectedRecentBytes += entry.size;
      continue;
    }
    eligible.push(entry);
  }

  // Evict oldest entries first; unlink action entries (-a) before data blobs
  // (-d) on ties so lookups miss cleanly before the target blob disappears.
  eligible.sort((left, right) => {
    if (left.mtimeMs !== right.mtimeMs) return left.mtimeMs - right.mtimeMs;
    if (left.isAction !== right.isAction) return left.isAction ? -1 : 1;
    return left.path.localeCompare(right.path);
  });

  let remainingBytes = totalBytes;
  for (const entry of eligible) {
    if (remainingBytes <= targetBytes) break;
    if (!dryRun) {
      try {
        await rm(entry.path, { force: true });
      } catch {
        continue;
      }
    }
    remainingBytes -= entry.size;
    result.freedBytes += entry.size;
    result.deletedFiles += 1;
  }
  result.afterBytes = Math.max(0, remainingBytes);
  return result;
}

async function inspectSubtree(dirPath) {
  let bytes = 0;
  let newestMtimeMs = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let info;
    try {
      info = await lstat(current);
    } catch {
      continue;
    }
    if (info.mtimeMs > newestMtimeMs) newestMtimeMs = info.mtimeMs;
    if (info.isSymbolicLink()) continue;
    if (info.isFile()) {
      bytes += info.size;
      continue;
    }
    if (!info.isDirectory()) continue;
    let children;
    try {
      children = await readdir(current);
    } catch {
      continue;
    }
    for (const child of children) {
      stack.push(path.join(current, child));
    }
  }
  return { bytes, newestMtimeMs };
}

/**
 * Removes orphaned `go-build<digits>` directories owned by the current user
 * whose entire subtree has been untouched for at least `maxAgeMs`.
 */
export async function pruneOrphanedGoBuildTmpDirs(
  tmpRoots,
  {
    maxAgeMs = DEFAULT_TMP_MAX_AGE_MINUTES * 60 * 1000,
    dryRun = false,
    nowMs = Date.now(),
    uid = typeof process.getuid === "function" ? process.getuid() : undefined,
  } = {},
) {
  const result = {
    scannedRoots: tmpRoots,
    removedDirs: [],
    freedBytes: 0,
  };
  const seenDirs = new Set();

  for (const root of tmpRoots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!GO_BUILD_TMP_RE.test(entry.name)) continue;
      const fullPath = path.join(root, entry.name);
      if (seenDirs.has(fullPath)) continue;
      seenDirs.add(fullPath);

      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        continue;
      }
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (uid !== undefined && info.uid !== uid) continue;

      const { bytes, newestMtimeMs } = await inspectSubtree(fullPath);
      const effectiveMtime = Math.max(info.mtimeMs, newestMtimeMs);
      if (nowMs - effectiveMtime < maxAgeMs) continue;

      if (!dryRun) {
        try {
          await rm(fullPath, { recursive: true, force: true });
        } catch {
          continue;
        }
      }
      result.removedDirs.push(fullPath);
      result.freedBytes += bytes;
    }
  }
  return result;
}

const DEFAULT_LOCK_FS = {
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
};

function isSameStatIdentity(left, right) {
  if (!left || !right) return false;
  if (left.mtimeMs !== right.mtimeMs || left.size !== right.size) return false;
  if (
    typeof left.ino === "number" &&
    typeof right.ino === "number" &&
    left.ino !== 0 &&
    right.ino !== 0 &&
    left.ino !== right.ino
  ) {
    return false;
  }
  return true;
}

async function createExclusiveLockFile(lockPath, payload, nowMs, fsOps) {
  const handle = await fsOps.open(lockPath, "wx");
  let committed = false;
  try {
    await handle.writeFile(payload);
    if (typeof handle.utimes === "function") {
      const when = new Date(nowMs);
      await handle.utimes(when, when).catch(() => {});
    }
    committed = true;
  } finally {
    await handle.close().catch(() => {});
    if (!committed) {
      await fsOps.rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

export async function acquireNonBlockingLock(
  lockPath,
  nowMs,
  fsOps = DEFAULT_LOCK_FS,
) {
  const payload = `${process.pid}:${randomUUID()}\n`;
  try {
    await createExclusiveLockFile(lockPath, payload, nowMs, fsOps);
    return { lockPath, payload };
  } catch (error) {
    if (error?.code !== "EEXIST") return null;
  }

  let staleInfo;
  try {
    staleInfo = await fsOps.stat(lockPath);
  } catch {
    return null;
  }
  if (nowMs - staleInfo.mtimeMs < STALE_LOCK_MS) {
    return null;
  }

  // Serialize stale-lock recovery with an exclusive sidecar reap lock so two
  // concurrent processes observing the same stale lock cannot let Process B
  // unlink Process A's freshly created valid lock.
  const reapPath = `${lockPath}.reap`;
  const reapPayload = `${process.pid}:${randomUUID()}\n`;
  try {
    await createExclusiveLockFile(reapPath, reapPayload, nowMs, fsOps);
  } catch (error) {
    if (error?.code !== "EEXIST") return null;
    try {
      const reapInfo = await fsOps.stat(reapPath);
      if (nowMs - reapInfo.mtimeMs < STALE_LOCK_MS) {
        return null;
      }
      const retiredReap = `${reapPath}.stale.${process.pid}.${randomUUID()}`;
      await fsOps.rename(reapPath, retiredReap);
      await fsOps.rm(retiredReap, { force: true }).catch(() => {});
      await createExclusiveLockFile(reapPath, reapPayload, nowMs, fsOps);
    } catch {
      return null;
    }
  }

  try {
    const currentInfo = await fsOps.stat(lockPath);
    if (
      nowMs - currentInfo.mtimeMs < STALE_LOCK_MS ||
      !isSameStatIdentity(staleInfo, currentInfo)
    ) {
      return null;
    }
    const retiredLock = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    await fsOps.rename(lockPath, retiredLock);
    await fsOps.rm(retiredLock, { force: true }).catch(() => {});
    await createExclusiveLockFile(lockPath, payload, nowMs, fsOps);
    return { lockPath, payload };
  } catch {
    return null;
  } finally {
    await releaseNonBlockingLock(
      { lockPath: reapPath, payload: reapPayload },
      fsOps,
    );
  }
}

export async function releaseNonBlockingLock(lease, fsOps = DEFAULT_LOCK_FS) {
  if (!lease?.lockPath) return;
  try {
    const content = await fsOps.readFile(lease.lockPath, "utf8");
    if (content !== lease.payload) {
      return;
    }
    await fsOps.rm(lease.lockPath, { force: true });
  } catch {
    // Already removed or unreadable; never unlink another holder's lock.
  }
}

async function isRecentlyPruned(stampPath, intervalMs, nowMs) {
  if (intervalMs <= 0) return false;
  try {
    const info = await stat(stampPath);
    return nowMs - info.mtimeMs < intervalMs;
  } catch {
    return false;
  }
}

async function touchStamp(stampPath, nowMs) {
  const when = new Date(nowMs);
  try {
    await utimes(stampPath, when, when);
  } catch {
    await writeFile(stampPath, `${Math.trunc(nowMs / 1000)}\n`);
    await utimes(stampPath, when, when);
  }
}

export async function runPruneGoCache(options = {}) {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const auto = Boolean(options.auto);
  const dryRun = Boolean(options.dryRun);
  const pruneTmp = options.pruneTmp ?? true;

  if (auto && (env.CI === "true" || env.CI === "1")) {
    return { skipped: "ci", totalFreedBytes: 0 };
  }

  const stateDir = options.stateDir ?? resolveStateDir(env);
  const lockPath = path.join(stateDir, "go-cache-prune.lock");
  const stampPath = path.join(stateDir, "go-cache-prune.stamp");
  const intervalMs =
    parseNonNegativeNumber(options.intervalMinutes, DEFAULT_INTERVAL_MINUTES) *
    60 *
    1000;

  const lockFs = options._lockFs ?? DEFAULT_LOCK_FS;
  let lockLease = null;
  if (auto) {
    if (await isRecentlyPruned(stampPath, intervalMs, nowMs)) {
      return { skipped: "interval", totalFreedBytes: 0 };
    }
    await mkdir(stateDir, { recursive: true });
    lockLease = await acquireNonBlockingLock(lockPath, nowMs, lockFs);
    if (!lockLease) {
      return { skipped: "locked", totalFreedBytes: 0 };
    }
  }

  try {
    if (auto && (await isRecentlyPruned(stampPath, intervalMs, nowMs))) {
      return { skipped: "interval", totalFreedBytes: 0 };
    }
    const maxBytes =
      parsePositiveNumber(
        options.maxMb ?? env.LINGER_GO_CACHE_MAX_MB,
        DEFAULT_GO_CACHE_MAX_MB,
      ) * MIB;
    const lintMaxBytes =
      parsePositiveNumber(
        options.lintMaxMb ?? env.LINGER_GOLANGCI_LINT_CACHE_MAX_MB,
        DEFAULT_LINT_CACHE_MAX_MB,
      ) * MIB;
    const targetRatio = parsePositiveNumber(
      options.targetRatio,
      DEFAULT_TARGET_RATIO,
    );
    const minAgeMs =
      parseNonNegativeNumber(options.minAgeMinutes, DEFAULT_MIN_AGE_MINUTES) *
      60 *
      1000;
    const tmpMaxAgeMs =
      parseNonNegativeNumber(
        options.tmpMaxAgeMinutes,
        DEFAULT_TMP_MAX_AGE_MINUTES,
      ) *
      60 *
      1000;

    const goCacheDir =
      options.goCacheDir !== undefined
        ? options.goCacheDir
        : resolveGoCacheDir(env);
    const lintCacheDir =
      options.lintCacheDir !== undefined
        ? options.lintCacheDir
        : resolveGolangciLintCacheDir(env);

    const goCache = await pruneShardedGoCache(goCacheDir, {
      maxBytes,
      targetRatio,
      minAgeMs,
      dryRun,
      nowMs,
    });
    const lintCache = await pruneShardedGoCache(lintCacheDir, {
      maxBytes: lintMaxBytes,
      targetRatio,
      minAgeMs,
      dryRun,
      nowMs,
    });
    const tmp = pruneTmp
      ? await pruneOrphanedGoBuildTmpDirs(
          options.tmpRoots ?? resolveTempRoots(env),
          { maxAgeMs: tmpMaxAgeMs, dryRun, nowMs },
        )
      : { scannedRoots: [], removedDirs: [], freedBytes: 0 };

    if (auto && !dryRun) {
      await touchStamp(stampPath, nowMs);
    }

    return {
      skipped: null,
      dryRun,
      goCache,
      lintCache,
      tmp,
      totalFreedBytes:
        goCache.freedBytes + lintCache.freedBytes + tmp.freedBytes,
    };
  } finally {
    if (lockLease) {
      await releaseNonBlockingLock(lockLease, lockFs);
    }
  }
}

export function parseCliArgs(argv) {
  const options = {
    auto: false,
    dryRun: false,
    json: false,
    pruneTmp: true,
    verbose: false,
  };
  const nextValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--auto":
        options.auto = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--no-tmp":
        options.pruneTmp = false;
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--max-mb":
        options.maxMb = Number(nextValue(index, arg));
        index += 1;
        break;
      case "--lint-max-mb":
        options.lintMaxMb = Number(nextValue(index, arg));
        index += 1;
        break;
      case "--target-ratio":
        options.targetRatio = Number(nextValue(index, arg));
        index += 1;
        break;
      case "--min-age-minutes":
        options.minAgeMinutes = Number(nextValue(index, arg));
        index += 1;
        break;
      case "--tmp-max-age-minutes":
        options.tmpMaxAgeMinutes = Number(nextValue(index, arg));
        index += 1;
        break;
      case "--interval-minutes":
        options.intervalMinutes = Number(nextValue(index, arg));
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function formatMiB(bytes) {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2));
  const report = await runPruneGoCache(options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.skipped) {
    if (options.verbose) {
      process.stdout.write(`[prune-go-cache] skipped (${report.skipped})\n`);
    }
  } else if (!options.auto || report.totalFreedBytes > 0 || options.verbose) {
    const verb = report.dryRun ? "would free" : "freed";
    process.stdout.write(
      `[prune-go-cache] ${verb} ${formatMiB(report.totalFreedBytes)} ` +
        `(GOCACHE: ${formatMiB(report.goCache.beforeBytes)} -> ${formatMiB(report.goCache.afterBytes)}, ` +
        `golangci-lint: ${formatMiB(report.lintCache.beforeBytes)} -> ${formatMiB(report.lintCache.afterBytes)}, ` +
        `tmp go-build* dirs: ${report.tmp.removedDirs.length} / ${formatMiB(report.tmp.freedBytes)})\n`,
    );
  }
}
