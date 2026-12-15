import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";

// A record of the daemon's log: Go's log package prefix, then the level.
export const LOG_RECORD =
  /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? (?:DEBUG|INFO|WARN|ERROR)\b/;

// Structured daemon shutdown records that explain a clean (exit code 0) exit
// when no unstructured stderr error or Go runtime crash occurred.
export const STRUCTURED_SHUTDOWN_RECORD =
  /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? (?:INFO|WARN|ERROR) (desktop_bridge\.(?:orphan_idle_timeout|shutdown_requested)\b.*)$/;

// The first line of a Go runtime crash.
export const GO_CRASH = /^(?:panic|fatal error): /;

export function readDetachedLogReason(
  logFile: string,
  startOffset: number,
): string | undefined {
  let fd: number | undefined;
  try {
    if (fsConstants.O_NOFOLLOW === undefined) {
      const preInfo = lstatSync(logFile);
      if (preInfo.isSymbolicLink() || !preInfo.isFile()) return undefined;
    }
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(logFile, flags);
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const size = info.size;
    const safeStartOffset = Math.max(0, Math.trunc(startOffset));
    if (size <= safeStartOffset) return undefined;
    const maxRead = 64 * 1024;
    const readFrom = Math.max(safeStartOffset, size - maxRead);
    const truncatedTail = readFrom > safeStartOffset;
    // When tail-slicing past startOffset, include the byte immediately before
    // readFrom so we can distinguish a true line boundary (preceding 0x0a)
    // from a mid-line / mid-UTF-8 cut. Searching for raw ASCII LF (0x0a) before
    // UTF-8 decoding guarantees we discard any partial leading line without
    // splitting a multi-byte UTF-8 sequence.
    const sliceStart = truncatedTail ? readFrom - 1 : readFrom;
    const length = size - sliceStart;
    const buf = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = readSync(
        fd,
        buf,
        totalRead,
        length - totalRead,
        sliceStart + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead <= 0) return undefined;
    let slice = buf.subarray(0, totalRead);
    if (truncatedTail) {
      const firstNewline = slice.indexOf(0x0a);
      if (firstNewline < 0) return undefined;
      slice = slice.subarray(firstNewline + 1);
    }
    if (slice.length === 0) return undefined;
    let crashed = false;
    let reason: string | undefined;
    let structuredShutdownReason: string | undefined;
    for (const rawLine of slice.toString("utf8").split(/\r?\n/)) {
      const text = rawLine.trim();
      if (!text || crashed) continue;
      if (LOG_RECORD.test(text)) {
        const shutdownMatch = STRUCTURED_SHUTDOWN_RECORD.exec(text);
        if (shutdownMatch?.[1]) {
          structuredShutdownReason = shutdownMatch[1].slice(0, 500);
        }
        continue;
      }
      crashed = GO_CRASH.test(text);
      reason = text.slice(0, 500);
    }
    return reason ?? structuredShutdownReason;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
