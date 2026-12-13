import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";

/** Default per-file byte limit for supervised native service logs (25 MiB). */
export const DEFAULT_NATIVE_LOG_MAX_BYTES = 25 * 1024 * 1024;
/** Default number of archived rotations kept beside the active log (max 125 MiB/service). */
export const DEFAULT_NATIVE_LOG_MAX_ROTATIONS = 4;
/** Upper bound for configured archive count in a supervisor job payload. */
export const MAX_NATIVE_LOG_ROTATIONS = 20;
/** Backoff before retrying a failed rotation or reopen so sustained disk errors do not spin. */
export const DEFAULT_ROTATION_RETRY_COOLDOWN_MS = 30_000;

export interface NativeLogRotationPolicy {
  readonly maxBytes: number;
  readonly maxRotations: number;
}

export interface RotatingNativeLogOptions {
  readonly file: string;
  readonly serviceName: string;
  readonly isPrivateOwner: (info: Stats) => boolean;
  readonly maxBytes?: number;
  readonly maxRotations?: number;
  readonly retryCooldownMs?: number;
  readonly now?: () => number;
}

export interface RotatingNativeLog {
  append(line: string): void;
  close(): void;
  currentBytes(): number;
}

export function validNativeLogRotation(
  policy: unknown,
): policy is NativeLogRotationPolicy | undefined {
  if (policy === undefined) return true;
  if (policy === null || typeof policy !== "object") return false;
  const candidate = policy as Record<string, unknown>;
  return (
    Number.isSafeInteger(candidate.maxBytes) &&
    (candidate.maxBytes as number) > 0 &&
    Number.isSafeInteger(candidate.maxRotations) &&
    (candidate.maxRotations as number) >= 0 &&
    (candidate.maxRotations as number) <= MAX_NATIVE_LOG_ROTATIONS
  );
}

export function rotatedNativeLogPaths(file: string): {
  readonly rotated: (index: number) => string;
  readonly staging: string;
} {
  const dir = path.dirname(file);
  const ext = path.extname(file);
  const base = ext ? path.basename(file, ext) : path.basename(file);
  return {
    rotated: (index: number) => path.join(dir, `${base}.${index}${ext}`),
    staging: path.join(dir, `${base}.rotating.tmp`),
  };
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function assertPrivateRegularIfPresent(
  target: string,
  isPrivateOwner: (info: Stats) => boolean,
): Stats | undefined {
  let info: Stats;
  try {
    info = lstatSync(target);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  if (!info.isFile() || !isPrivateOwner(info)) {
    throw new Error(`Unsafe native log archive: ${path.basename(target)}`);
  }
  return info;
}

function openVerifiedActiveLog(
  file: string,
  isPrivateOwner: (info: Stats) => boolean,
): { readonly fd: number; readonly size: number } {
  const fd = openSync(
    file,
    constants.O_CREAT |
      constants.O_APPEND |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !isPrivateOwner(info)) {
      throw new Error("Unsafe native log");
    }
    return { fd, size: info.size };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    throw error;
  }
}

export function openRotatingNativeLog(
  options: RotatingNativeLogOptions,
): RotatingNativeLog {
  const maxBytes = options.maxBytes ?? DEFAULT_NATIVE_LOG_MAX_BYTES;
  const maxRotations = Math.max(
    0,
    options.maxRotations ?? DEFAULT_NATIVE_LOG_MAX_ROTATIONS,
  );
  const retryCooldownMs = Math.max(
    0,
    options.retryCooldownMs ?? DEFAULT_ROTATION_RETRY_COOLDOWN_MS,
  );
  const now = options.now ?? (() => Date.now());
  const paths = rotatedNativeLogPaths(options.file);

  const initial = openVerifiedActiveLog(options.file, options.isPrivateOwner);
  let fd = initial.fd;
  let bytesWritten = initial.size;
  let closed = false;
  let dropped = 0;
  let nextRotateAttemptAt = 0;
  let nextReopenAttemptAt = 0;

  try {
    const stale = assertPrivateRegularIfPresent(
      paths.staging,
      options.isPrivateOwner,
    );
    if (stale) rmSync(paths.staging, { force: true });
  } catch {
    // Best-effort cleanup; rotation checks staging safety again before moving.
  }

  const closeFd = (): void => {
    if (fd < 0) return;
    const handle = fd;
    fd = -1;
    try {
      closeSync(handle);
    } catch {
      // Already closed.
    }
  };

  const reopenBestEffort = (): boolean => {
    if (closed) return false;
    if (fd >= 0) return true;
    try {
      const opened = openVerifiedActiveLog(
        options.file,
        options.isPrivateOwner,
      );
      fd = opened.fd;
      bytesWritten = opened.size;
      nextReopenAttemptAt = 0;
      return true;
    } catch {
      nextReopenAttemptAt = now() + retryCooldownMs;
      return false;
    }
  };

  const rotate = (): void => {
    try {
      const active = assertPrivateRegularIfPresent(
        options.file,
        options.isPrivateOwner,
      );
      if (!active) {
        closeFd();
        reopenBestEffort();
        return;
      }
      const staging = assertPrivateRegularIfPresent(
        paths.staging,
        options.isPrivateOwner,
      );
      for (let index = 1; index <= maxRotations; index += 1) {
        assertPrivateRegularIfPresent(
          paths.rotated(index),
          options.isPrivateOwner,
        );
      }

      closeFd();
      if (staging) rmSync(paths.staging, { force: true });
      if (maxRotations === 0) {
        rmSync(options.file, { force: true });
      } else {
        try {
          renameSync(options.file, paths.staging);
        } catch (error) {
          if (!isEnoent(error)) throw error;
          reopenBestEffort();
          return;
        }
        try {
          for (let index = maxRotations - 1; index >= 1; index -= 1) {
            try {
              renameSync(paths.rotated(index), paths.rotated(index + 1));
            } catch (error) {
              if (!isEnoent(error)) throw error;
            }
          }
          renameSync(paths.staging, paths.rotated(1));
        } catch (error) {
          try {
            renameSync(paths.staging, options.file);
          } catch {
            // Best-effort rollback; active log is reopened below.
          }
          throw error;
        }
      }
      const reopened = openVerifiedActiveLog(
        options.file,
        options.isPrivateOwner,
      );
      fd = reopened.fd;
      bytesWritten = reopened.size;
      nextRotateAttemptAt = 0;
    } catch {
      nextRotateAttemptAt = now() + retryCooldownMs;
      reopenBestEffort();
    }
  };

  // Immediately rotate pre-existing oversized logs on startup.
  if (bytesWritten >= maxBytes) {
    rotate();
  }

  return {
    append(line: string): void {
      if (closed) return;
      if (fd < 0) {
        if (now() < nextReopenAttemptAt || !reopenBestEffort()) {
          dropped += 1;
          return;
        }
      }
      const notice =
        dropped > 0
          ? `[linger-supervisor] ${options.serviceName} could not write ${dropped} log lines\n`
          : "";
      const noticeBytes = notice ? Buffer.byteLength(notice, "utf8") : 0;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (
        bytesWritten > 0 &&
        bytesWritten + noticeBytes + lineBytes > maxBytes &&
        now() >= nextRotateAttemptAt
      ) {
        rotate();
        if (fd < 0) {
          dropped += 1;
          return;
        }
      }
      try {
        if (notice) {
          writeSync(fd, notice);
          bytesWritten += noticeBytes;
          dropped = 0;
        }
        writeSync(fd, line);
        bytesWritten += lineBytes;
      } catch {
        // Keep draining the pipes and retain process ownership even when disk
        // writes fail, and try again with the next line: a full disk frees up.
        // Never fall back to an unredacted stream or crash here.
        dropped += 1;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      closeFd();
    },
    currentBytes(): number {
      return bytesWritten;
    },
  };
}
