import {
  closeSync,
  constants as fsConstants,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
  type WriteStream,
} from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface FileLogger extends Logger {
  flush(): Promise<void>;
  flushSync(): void;
  close(): Promise<void>;
}

export interface FileLoggerOptions {
  readonly stderr?: boolean;
  readonly maxFileBytes?: number;
  readonly maxRotations?: number;
  readonly maxAgeDays?: number;
  readonly now?: () => Date;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ROTATIONS = 3;
const DEFAULT_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROTATION_RETRY_COOLDOWN_MS = 5_000;
const MAX_PENDING_ENTRIES = 4_096;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const LOG_FILE_RE = /^desktop-(\d{8})(?:\.([1-9]\d*))?\.log$/;
const ROTATING_TMP_RE = /^desktop-(\d{8})\.rotating\.tmp$/;

const appendNoFollowFlags = (): number =>
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_APPEND |
  (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0));

function appendPrivateNoFollowSync(file: string, payload: string): void {
  const fd = openSync(file, appendNoFollowFlags(), 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error(`Active log path is not a regular file: ${file}`);
    }
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

async function safeFileSizeAsync(file: string): Promise<number> {
  try {
    const info = await fsp.lstat(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function parseUtcDayMs(day: string): number | undefined {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(4, 6));
  const dayOfMonth = Number(day.slice(6, 8));
  const ms = Date.UTC(year, month - 1, dayOfMonth);
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== dayOfMonth
  ) {
    return undefined;
  }
  return ms;
}

function safeFileSize(file: string): number {
  try {
    const info = lstatSync(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

interface PendingLogEntry {
  readonly date: Date;
  readonly day: string;
  readonly payload: string;
  readonly bytes: number;
}

// JSON lines under <userData>/logs, local only. Never log credentials,
// cookies or channel bodies. Writes are buffered and flushed asynchronously
// to avoid blocking the Electron main thread on the hot path; call
// `flushSync()` on process exit to persist any remaining buffered records.
export function fileLogger(
  directory: string,
  options: FileLoggerOptions = {},
): FileLogger {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxRotations = options.maxRotations ?? DEFAULT_MAX_ROTATIONS;
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const now = options.now ?? (() => new Date());

  const activeLogPath = (day: string): string =>
    path.join(directory, `desktop-${day}.log`);
  const rotatedLogPath = (day: string, index: number): string =>
    path.join(directory, `desktop-${day}.${index}.log`);
  const stagingLogPath = (day: string): string =>
    path.join(directory, `desktop-${day}.rotating.tmp`);

  const pruneOldLogsSync = (date: Date): void => {
    try {
      const entries = readdirSync(directory, { withFileTypes: true });
      const todayUtcMs = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      );
      const cutoffMs = todayUtcMs - (maxAgeDays - 1) * DAY_MS;
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const tmpMatch = ROTATING_TMP_RE.exec(entry.name);
        if (tmpMatch) {
          if (parseUtcDayMs(tmpMatch[1]!) === undefined) continue;
          try {
            rmSync(path.join(directory, entry.name), { force: true });
          } catch {
            // Best-effort cleanup of stale rotation staging files.
          }
          continue;
        }
        const match = LOG_FILE_RE.exec(entry.name);
        if (!match) continue;
        const fileDayMs = parseUtcDayMs(match[1]!);
        if (fileDayMs === undefined) continue;
        const rotation = match[2] !== undefined ? Number(match[2]) : undefined;
        const expired = fileDayMs < cutoffMs;
        const excessRotation =
          rotation !== undefined && rotation > maxRotations;
        if (!expired && !excessRotation) continue;
        try {
          rmSync(path.join(directory, entry.name), { force: true });
        } catch {
          // Best-effort pruning; continue scanning other log files.
        }
      }
    } catch {
      // Logging must never take the app down.
    }
  };

  const pruneOldLogsAsync = async (date: Date): Promise<void> => {
    try {
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      const todayUtcMs = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      );
      const cutoffMs = todayUtcMs - (maxAgeDays - 1) * DAY_MS;
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const tmpMatch = ROTATING_TMP_RE.exec(entry.name);
        if (tmpMatch) {
          if (parseUtcDayMs(tmpMatch[1]!) === undefined) continue;
          await fsp
            .rm(path.join(directory, entry.name), { force: true })
            .catch(() => undefined);
          continue;
        }
        const match = LOG_FILE_RE.exec(entry.name);
        if (!match) continue;
        const fileDayMs = parseUtcDayMs(match[1]!);
        if (fileDayMs === undefined) continue;
        const rotation = match[2] !== undefined ? Number(match[2]) : undefined;
        const expired = fileDayMs < cutoffMs;
        const excessRotation =
          rotation !== undefined && rotation > maxRotations;
        if (!expired && !excessRotation) continue;
        await fsp
          .rm(path.join(directory, entry.name), { force: true })
          .catch(() => undefined);
      }
    } catch {
      // Logging must never take the app down.
    }
  };

  let initialized = false;
  let closed = false;
  let currentDay: string | undefined;
  let currentBytes = 0;
  let nextRotateAttemptMs = 0;
  const initialDate = now();

  const pending: PendingLogEntry[] = [];
  let pendingBytes = 0;
  let drainImmediate: NodeJS.Immediate | undefined;
  let drainPromise: Promise<void> | undefined;

  const seedDaySync = (date: Date, day: string): void => {
    currentDay = day;
    nextRotateAttemptMs = 0;
    pruneOldLogsSync(date);
    currentBytes = safeFileSize(activeLogPath(day));
  };

  const seedDayAsync = async (date: Date, day: string): Promise<void> => {
    currentDay = day;
    nextRotateAttemptMs = 0;
    await pruneOldLogsAsync(date);
    currentBytes = await safeFileSizeAsync(activeLogPath(day));
  };

  const rotateSync = (day: string): void => {
    const activeFile = activeLogPath(day);
    let activeInfo;
    try {
      activeInfo = lstatSync(activeFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        currentBytes = 0;
        return;
      }
      throw error;
    }
    if (!activeInfo.isFile()) {
      throw new Error(`Active log path is not a regular file: ${activeFile}`);
    }
    if (maxRotations === 0) {
      rmSync(activeFile, { force: true });
      currentBytes = 0;
      return;
    }

    // Move the active file to a same-directory staging path first so a locked
    // active file fails before any existing rotated backup is touched.
    const stagingFile = stagingLogPath(day);
    try {
      renameSync(activeFile, stagingFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        currentBytes = 0;
        return;
      }
      throw error;
    }

    try {
      for (let index = 1; index <= maxRotations; index += 1) {
        let info;
        try {
          info = lstatSync(rotatedLogPath(day, index));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (!info.isFile()) {
          throw new Error(`Rotated log slot is not a regular file: ${index}`);
        }
      }

      for (let index = maxRotations - 1; index >= 1; index -= 1) {
        try {
          renameSync(
            rotatedLogPath(day, index),
            rotatedLogPath(day, index + 1),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }

      renameSync(stagingFile, rotatedLogPath(day, 1));
      currentBytes = 0;
    } catch (error) {
      try {
        renameSync(stagingFile, activeFile);
      } catch {
        // Best-effort rollback; re-sync byte count from disk below.
      }
      currentBytes = safeFileSize(activeFile);
      throw error;
    }
  };

  const rotateAsync = async (day: string): Promise<void> => {
    const activeFile = activeLogPath(day);
    let activeInfo;
    try {
      activeInfo = await fsp.lstat(activeFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        currentBytes = 0;
        return;
      }
      throw error;
    }
    if (!activeInfo.isFile()) {
      throw new Error(`Active log path is not a regular file: ${activeFile}`);
    }
    if (maxRotations === 0) {
      await fsp.rm(activeFile, { force: true });
      currentBytes = 0;
      return;
    }

    const stagingFile = stagingLogPath(day);
    try {
      await fsp.rename(activeFile, stagingFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        currentBytes = 0;
        return;
      }
      throw error;
    }

    try {
      for (let index = 1; index <= maxRotations; index += 1) {
        let info;
        try {
          info = await fsp.lstat(rotatedLogPath(day, index));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (!info.isFile()) {
          throw new Error(`Rotated log slot is not a regular file: ${index}`);
        }
      }

      for (let index = maxRotations - 1; index >= 1; index -= 1) {
        try {
          await fsp.rename(
            rotatedLogPath(day, index),
            rotatedLogPath(day, index + 1),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }

      await fsp.rename(stagingFile, rotatedLogPath(day, 1));
      currentBytes = 0;
    } catch (error) {
      try {
        await fsp.rename(stagingFile, activeFile);
      } catch {
        // Best-effort rollback; re-sync byte count from disk below.
      }
      currentBytes = await safeFileSizeAsync(activeFile);
      throw error;
    }
  };

  const ensureInitializedAsync = async (): Promise<void> => {
    if (initialized) return;
    initialized = true;
    try {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    } catch {
      // Logging must never take the app down.
    }
    await seedDayAsync(initialDate, utcDay(initialDate));
  };

  const drainAsync = async (): Promise<void> => {
    await ensureInitializedAsync();
    let openHandle: fsp.FileHandle | undefined;
    let openDay: string | undefined;

    const closeHandle = async (): Promise<void> => {
      const handle = openHandle;
      openHandle = undefined;
      openDay = undefined;
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    };

    try {
      while (pending.length > 0) {
        const head = pending[0]!;
        if (head.day !== currentDay) {
          await closeHandle();
          try {
            await seedDayAsync(head.date, head.day);
          } catch {
            // Logging must never take the app down.
          }
        }
        if (
          currentBytes > 0 &&
          currentBytes + head.bytes > maxFileBytes &&
          head.date.getTime() >= nextRotateAttemptMs
        ) {
          await closeHandle();
          try {
            await rotateAsync(head.day);
            nextRotateAttemptMs = 0;
          } catch {
            nextRotateAttemptMs =
              head.date.getTime() + ROTATION_RETRY_COOLDOWN_MS;
          }
        }

        // Pop the first entry and coalesce subsequent same-day entries that fit
        // without crossing the rotation threshold into one async write syscall.
        const first = pending.shift()!;
        pendingBytes = Math.max(0, pendingBytes - first.bytes);
        let batchPayload = first.payload;
        let batchBytes = first.bytes;
        const targetDay = first.day;
        while (pending.length > 0) {
          const next = pending[0]!;
          if (next.day !== targetDay) break;
          if (currentBytes + batchBytes + next.bytes > maxFileBytes) break;
          pending.shift();
          pendingBytes = Math.max(0, pendingBytes - next.bytes);
          batchPayload += next.payload;
          batchBytes += next.bytes;
        }

        try {
          if (!openHandle || openDay !== targetDay) {
            await closeHandle();
            const handle = await fsp.open(
              activeLogPath(targetDay),
              appendNoFollowFlags(),
              0o600,
            );
            const info = await handle.stat();
            if (!info.isFile()) {
              await handle.close().catch(() => undefined);
              continue;
            }
            openHandle = handle;
            openDay = targetDay;
          }
          const buf = Buffer.from(batchPayload, "utf8");
          let offset = 0;
          while (offset < buf.length) {
            const { bytesWritten } = await openHandle.write(
              buf,
              offset,
              buf.length - offset,
            );
            if (bytesWritten <= 0) break;
            offset += bytesWritten;
          }
          currentBytes += offset;
        } catch {
          await closeHandle();
        }
      }
    } finally {
      await closeHandle();
    }
  };

  const startDrain = (): Promise<void> => {
    if (drainImmediate) {
      clearImmediate(drainImmediate);
      drainImmediate = undefined;
    }
    if (!drainPromise) {
      drainPromise = drainAsync().finally(() => {
        drainPromise = undefined;
        if (pending.length > 0 && !closed) {
          scheduleDrain();
        }
      });
    }
    return drainPromise;
  };

  const scheduleDrain = (): void => {
    if (drainPromise || drainImmediate) return;
    drainImmediate = setImmediate(() => {
      drainImmediate = undefined;
      void startDrain();
    });
    drainImmediate.unref?.();
  };

  const flushSync = (): void => {
    if (drainImmediate) {
      clearImmediate(drainImmediate);
      drainImmediate = undefined;
    }
    if (!initialized) {
      initialized = true;
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      } catch {
        // Logging must never take the app down.
      }
      seedDaySync(initialDate, utcDay(initialDate));
    }
    while (pending.length > 0) {
      const entry = pending.shift()!;
      pendingBytes = Math.max(0, pendingBytes - entry.bytes);
      try {
        if (entry.day !== currentDay) {
          seedDaySync(entry.date, entry.day);
        }
      } catch {
        // Logging must never take the app down.
      }
      if (
        currentBytes > 0 &&
        currentBytes + entry.bytes > maxFileBytes &&
        entry.date.getTime() >= nextRotateAttemptMs
      ) {
        try {
          rotateSync(entry.day);
          nextRotateAttemptMs = 0;
        } catch {
          nextRotateAttemptMs =
            entry.date.getTime() + ROTATION_RETRY_COOLDOWN_MS;
        }
      }
      try {
        appendPrivateNoFollowSync(activeLogPath(entry.day), entry.payload);
        currentBytes += entry.bytes;
      } catch {
        // Logging must never take the app down.
      }
    }
  };

  const flush = async (): Promise<void> => {
    while (!initialized || pending.length > 0 || drainPromise) {
      await startDrain();
    }
  };

  const close = async (): Promise<void> => {
    closed = true;
    await flush();
  };

  // Defer directory creation and startup retention pruning off the main
  // thread's synchronous cold-start path.
  scheduleDrain();

  const write =
    (level: string) =>
    (event: string, fields: Record<string, unknown> = {}): void => {
      const date = now();
      const ts = date.toISOString();
      const line = JSON.stringify({ ts, level, event, ...fields });
      const payload = `${line}\n`;
      if (options.stderr) process.stderr.write(payload);
      if (closed) return;
      const bytes = Buffer.byteLength(payload, "utf8");
      pending.push({ date, day: utcDay(date), payload, bytes });
      pendingBytes += bytes;
      while (
        pending.length > 1 &&
        (pending.length > MAX_PENDING_ENTRIES ||
          pendingBytes > MAX_PENDING_BYTES)
      ) {
        const dropped = pending.shift()!;
        pendingBytes = Math.max(0, pendingBytes - dropped.bytes);
      }
      scheduleDrain();
    };

  return {
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    flush,
    flushSync,
    close,
  };
}

export interface RotatingLogStreamOptions {
  readonly maxFileBytes?: number;
  readonly maxRotations?: number;
  readonly now?: () => number;
  readonly retryCooldownMs?: number;
  readonly createSink?: (file: string) => Writable;
}

const DEFAULT_STREAM_MAX_FILE_BYTES = 5 * 1024 * 1024;

function rotatedStreamPaths(file: string): {
  readonly rotated: (index: number) => string;
  readonly staging: string;
} {
  const dir = path.dirname(file);
  const ext = path.extname(file);
  const stem = ext ? path.basename(file, ext) : path.basename(file);
  return {
    rotated: (index: number) => path.join(dir, `${stem}.${index}${ext}`),
    staging: path.join(dir, `${stem}.rotating.tmp`),
  };
}

function rotateFileSync(
  file: string,
  maxRotations: number,
  paths: ReturnType<typeof rotatedStreamPaths>,
): void {
  let activeInfo;
  try {
    activeInfo = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // Refuse to rotate or unlink symbolic links or non-regular files.
  if (!activeInfo.isFile()) {
    throw new Error(`Active log path is not a regular file: ${file}`);
  }
  if (maxRotations === 0) {
    rmSync(file, { force: true });
    return;
  }
  try {
    renameSync(file, paths.staging);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    for (let index = 1; index <= maxRotations; index += 1) {
      let info;
      try {
        info = lstatSync(paths.rotated(index));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!info.isFile()) {
        throw new Error(`Rotated log slot is not a regular file: ${index}`);
      }
    }
    for (let index = maxRotations - 1; index >= 1; index -= 1) {
      try {
        renameSync(paths.rotated(index), paths.rotated(index + 1));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    renameSync(paths.staging, paths.rotated(1));
  } catch (error) {
    try {
      renameSync(paths.staging, file);
    } catch {
      // Best-effort rollback; caller re-syncs byte count from disk.
    }
    throw error;
  }
}

// Bounded size-rotating Writable sink (0600 permissions) for long-lived child
// process logs such as computer-daemon.log.
export function createRotatingLogStream(
  file: string,
  options: RotatingLogStreamOptions = {},
): Writable {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_STREAM_MAX_FILE_BYTES;
  const maxRotations = Math.max(
    0,
    options.maxRotations ?? DEFAULT_MAX_ROTATIONS,
  );
  const now = options.now ?? (() => Date.now());
  const retryCooldownMs = Math.max(
    0,
    options.retryCooldownMs ?? ROTATION_RETRY_COOLDOWN_MS,
  );
  const sinkFactory =
    options.createSink ??
    ((target: string): WriteStream =>
      createWriteStream(target, { flags: "a", mode: 0o600 }));
  const paths = rotatedStreamPaths(file);

  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const stagingInfo = lstatSync(paths.staging);
    if (stagingInfo.isFile()) rmSync(paths.staging, { force: true });
  } catch {
    // Logging must never take the daemon down.
  }

  let destroyed = false;
  let closed = false;
  let currentBytes = safeFileSize(file);
  let nextRotateAttemptMs = 0;
  let nextReopenAttemptMs = 0;
  let consecutiveFailures = 0;
  let sink: Writable | undefined;
  let closingSink: Writable | undefined;
  const failedSinks = new WeakSet<Writable>();

  const markSinkFailed = (target: Writable): void => {
    if (failedSinks.has(target)) return;
    failedSinks.add(target);
    if (sink === target) sink = undefined;
    if (!target.destroyed) target.destroy();
    consecutiveFailures += 1;
    // Allow immediate recovery after a single transient write failure; back off
    // only on repeated consecutive failures so sustained ENOSPC does not spin.
    if (consecutiveFailures >= 2) {
      nextReopenAttemptMs = now() + retryCooldownMs;
    }
  };

  const openSink = (): Writable | undefined => {
    if (destroyed || closed) return undefined;
    try {
      const stream = sinkFactory(file);
      stream.on("error", () => {
        markSinkFailed(stream);
      });
      return stream;
    } catch {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 2) {
        nextReopenAttemptMs = now() + retryCooldownMs;
      }
      return undefined;
    }
  };

  const ensureSink = (): Writable | undefined => {
    if (destroyed || closed) return undefined;
    if (
      sink &&
      !sink.destroyed &&
      !sink.writableEnded &&
      !sink.errored &&
      !failedSinks.has(sink)
    ) {
      return sink;
    }
    if (sink) {
      const stale = sink;
      sink = undefined;
      if (!stale.destroyed) stale.destroy();
    }
    if (now() < nextReopenAttemptMs) return undefined;
    currentBytes = safeFileSize(file);
    sink = openSink();
    return sink;
  };

  sink = openSink();

  const closeSink = (target: Writable): Promise<void> =>
    new Promise((resolve) => {
      if (target.closed || target.destroyed) {
        resolve();
        return;
      }
      const finish = (): void => {
        target.off("close", finish);
        target.off("error", finish);
        resolve();
      };
      target.once("close", finish);
      target.once("error", finish);
      target.end();
    });

  const destroySink = (target: Writable): Promise<void> =>
    new Promise((resolve) => {
      if (target.closed) {
        resolve();
        return;
      }
      const finish = (): void => {
        target.off("close", finish);
        target.off("error", finish);
        resolve();
      };
      target.once("close", finish);
      target.once("error", finish);
      if (!target.destroyed) target.destroy();
      else if (target.closed) finish();
    });

  const rotateSink = async (): Promise<void> => {
    if (destroyed || closed) return;
    const active = sink;
    sink = undefined;
    if (active) {
      closingSink = active;
      try {
        await closeSink(active);
      } finally {
        if (closingSink === active) closingSink = undefined;
      }
    }
    if (destroyed || closed) return;
    try {
      rotateFileSync(file, maxRotations, paths);
      nextRotateAttemptMs = 0;
    } catch {
      nextRotateAttemptMs = now() + ROTATION_RETRY_COOLDOWN_MS;
    }
    if (destroyed || closed) return;
    currentBytes = safeFileSize(file);
    sink = openSink();
  };

  const writeSlice = (bytes: Buffer): Promise<boolean> =>
    new Promise((resolve) => {
      const active = ensureSink();
      if (!active) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        active.off("error", onError);
        active.off("close", onClose);
        resolve(ok);
      };
      const onError = (): void => {
        markSinkFailed(active);
        done(false);
      };
      const onClose = (): void => {
        if (active.errored || failedSinks.has(active)) {
          markSinkFailed(active);
        }
        done(false);
      };
      active.once("error", onError);
      active.once("close", onClose);
      try {
        active.write(bytes, (error) => {
          if (error) {
            markSinkFailed(active);
            done(false);
          } else {
            currentBytes += bytes.length;
            consecutiveFailures = 0;
            nextReopenAttemptMs = 0;
            done(true);
          }
        });
      } catch {
        markSinkFailed(active);
        done(false);
      }
    });

  const writeChunk = async (data: Buffer): Promise<void> => {
    let offset = 0;
    while (offset < data.length && !destroyed && !closed) {
      if (!ensureSink()) return;
      if (maxFileBytes > 0) {
        const remaining = maxFileBytes - currentBytes;
        if (
          remaining <= 0 &&
          currentBytes > 0 &&
          now() >= nextRotateAttemptMs
        ) {
          await rotateSink();
          continue;
        }
        if (data.length - offset > remaining && now() >= nextRotateAttemptMs) {
          if (currentBytes > 0) {
            const nl =
              remaining > 0
                ? data.lastIndexOf(0x0a, offset + remaining - 1)
                : -1;
            if (nl >= offset) {
              const ok = await writeSlice(data.subarray(offset, nl + 1));
              if (!ok) return;
              offset = nl + 1;
              continue;
            }
            await rotateSink();
            continue;
          }
          const nl = data.lastIndexOf(0x0a, offset + maxFileBytes - 1);
          const sliceEnd =
            nl >= offset
              ? nl + 1
              : Math.min(data.length, offset + maxFileBytes);
          const ok = await writeSlice(data.subarray(offset, sliceEnd));
          if (!ok) return;
          offset = sliceEnd;
          continue;
        }
      }
      const ok = await writeSlice(data.subarray(offset));
      if (!ok) return;
      offset = data.length;
    }
  };

  return new Writable({
    write(chunk, encoding, callback) {
      if (destroyed || closed) {
        callback();
        return;
      }
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, encoding);
      void writeChunk(bytes).then(
        () => callback(),
        () => {
          if (sink) markSinkFailed(sink);
          callback();
        },
      );
    },
    final(callback) {
      closed = true;
      const active = sink;
      sink = undefined;
      if (!active) {
        callback();
        return;
      }
      void closeSink(active).then(
        () => callback(),
        () => callback(),
      );
    },
    destroy(error, callback) {
      destroyed = true;
      closed = true;
      const targets: Writable[] = [];
      if (sink) {
        targets.push(sink);
        sink = undefined;
      }
      if (closingSink && !targets.includes(closingSink)) {
        targets.push(closingSink);
        closingSink = undefined;
      }
      if (!targets.length) {
        callback(error);
        return;
      }
      void Promise.all(targets.map((target) => destroySink(target))).then(
        () => callback(error),
        () => callback(error),
      );
    },
  });
}
