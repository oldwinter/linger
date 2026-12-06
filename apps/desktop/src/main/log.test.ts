import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { Writable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { createRotatingLogStream, fileLogger } from "./log.js";
import { tempDirectory } from "./test-support.js";

function readLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("fileLogger", () => {
  it("writes JSONL records asynchronously to desktop-YYYYMMDD.log without blocking the caller and forwards to stderr immediately", async () => {
    const dir = path.join(tempDirectory(), "logs");
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const clock = new Date("2026-04-14T10:20:30.000Z");
      const log = fileLogger(dir, { stderr: true, now: () => clock });
      // Construction and hot-path logging must not synchronously create directories or block on disk.
      expect(existsSync(dir)).toBe(false);
      log.info("desktop.started", { version: "0.17.0" });
      log.warn("window.load_failed", { code: -102 });
      log.error("desktop.start_failed", { error: "boom" });
      expect(stderrWrite).toHaveBeenCalledTimes(3);
      expect(existsSync(path.join(dir, "desktop-20260414.log"))).toBe(false);

      await log.flush();

      const activeFile = path.join(dir, "desktop-20260414.log");
      expect(existsSync(activeFile)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(activeFile).mode & 0o777).toBe(0o600);
      }

      const entries = readLines(activeFile);
      expect(entries).toEqual([
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "info",
          event: "desktop.started",
          version: "0.17.0",
        },
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "warn",
          event: "window.load_failed",
          code: -102,
        },
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "error",
          event: "desktop.start_failed",
          error: "boom",
        },
      ]);
      expect(stderrWrite).toHaveBeenNthCalledWith(
        1,
        `${JSON.stringify(entries[0])}\n`,
      );
      await log.close();
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("flushes buffered records synchronously on exit via flushSync()", async () => {
    const dir = path.join(tempDirectory(), "exit-logs");
    const clock = new Date("2026-04-14T11:00:00.000Z");
    const log = fileLogger(dir, { now: () => clock });
    log.error("desktop.fatal", { reason: "exit-now" });
    expect(existsSync(path.join(dir, "desktop-20260414.log"))).toBe(false);

    log.flushSync();

    const activeFile = path.join(dir, "desktop-20260414.log");
    expect(existsSync(activeFile)).toBe(true);
    expect(readLines(activeFile).map((e) => e.event)).toEqual([
      "desktop.fatal",
    ]);
    // Subsequent async drain must not duplicate already-flushed lines.
    await log.flush();
    expect(readLines(activeFile).map((e) => e.event)).toEqual([
      "desktop.fatal",
    ]);
    await log.close();
  });

  it("rotates active logs by byte size and drops backups beyond maxRotations", async () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T08:00:00.000Z");
    const sampleLine = `${JSON.stringify({
      ts: clock.toISOString(),
      level: "info",
      event: "evt.1",
      pad: "x".repeat(20),
    })}\n`;
    const lineBytes = Buffer.byteLength(sampleLine, "utf8");
    // Fit one line per file so each subsequent write triggers a rotation.
    const maxFileBytes = lineBytes + 10;

    // Pre-existing rotation beyond maxRotations should be pruned at startup.
    writeFileSync(path.join(dir, "desktop-20260414.3.log"), "excess\n");

    const log = fileLogger(dir, {
      maxFileBytes,
      maxRotations: 2,
      now: () => clock,
    });
    await log.flush();
    expect(existsSync(path.join(dir, "desktop-20260414.3.log"))).toBe(false);

    for (const seq of [1, 2, 3, 4]) {
      log.info(`evt.${seq}`, { pad: "x".repeat(20) });
    }
    await log.flush();

    expect(readdirSync(dir).sort()).toEqual([
      "desktop-20260414.1.log",
      "desktop-20260414.2.log",
      "desktop-20260414.log",
    ]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["evt.4"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["evt.3"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.2.log")).map((e) => e.event),
    ).toEqual(["evt.2"]);
    await log.close();

    // A restarted logger seeds currentBytes from disk and rotates immediately.
    const restarted = fileLogger(dir, {
      maxFileBytes,
      maxRotations: 2,
      now: () => clock,
    });
    restarted.info("evt.5", { pad: "x".repeat(20) });
    await restarted.flush();

    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["evt.5"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["evt.4"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.2.log")).map((e) => e.event),
    ).toEqual(["evt.3"]);
    await restarted.close();
  });

  it("writes an oversized single line once on an empty file and rotates on the next write", async () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T09:00:00.000Z");
    const log = fileLogger(dir, {
      maxFileBytes: 64,
      maxRotations: 2,
      now: () => clock,
    });

    log.info("huge.entry", { body: "a".repeat(200) });
    await log.flush();
    expect(readdirSync(dir).sort()).toEqual(["desktop-20260414.log"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["huge.entry"]);

    log.info("next.entry");
    await log.flush();
    expect(readdirSync(dir).sort()).toEqual([
      "desktop-20260414.1.log",
      "desktop-20260414.log",
    ]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["huge.entry"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["next.entry"]);
    await log.close();
  });

  it("replaces the active log without creating rotated files when maxRotations is 0", async () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T09:00:00.000Z");
    writeFileSync(path.join(dir, "desktop-20260414.1.log"), "old-backup\n");

    const log = fileLogger(dir, {
      maxFileBytes: 90,
      maxRotations: 0,
      now: () => clock,
    });

    log.info("first.entry", { pad: "z".repeat(20) });
    log.info("second.entry", { pad: "z".repeat(20) });
    await log.flush();

    expect(readdirSync(dir).sort()).toEqual(["desktop-20260414.log"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["second.entry"]);
    await log.close();
  });

  it("prunes expired logs on startup and UTC midnight rollover while preserving unrelated files, symlinks, and subdirectories", async () => {
    const root = tempDirectory();
    const dir = path.join(root, "logs");
    mkdirSync(dir, { recursive: true });
    const outsideTarget = path.join(root, "outside.log");
    writeFileSync(outsideTarget, "keep-target\n");

    // On 2026-04-14 with maxAgeDays=14:
    // Retained range is 2026-04-01 .. 2026-04-14 (today minus 0..13 days).
    // 2026-03-31 is 14 days old and must be pruned on startup.
    writeFileSync(path.join(dir, "desktop-20260331.log"), "expired\n");
    writeFileSync(path.join(dir, "desktop-20260331.1.log"), "expired-rot\n");
    writeFileSync(path.join(dir, "desktop-20260401.log"), "edge-day\n");
    writeFileSync(path.join(dir, "desktop-20260401.2.log"), "edge-rot\n");
    writeFileSync(path.join(dir, "desktop-20260402.log"), "newer-day\n");
    writeFileSync(path.join(dir, "desktop-20260414.log"), "today\n");

    // Unrelated files, directories, and symlinks must never be touched.
    writeFileSync(path.join(dir, "update-apply-0.16.33.log"), "updater\n");
    writeFileSync(path.join(dir, "notes.txt"), "notes\n");
    mkdirSync(path.join(dir, "desktop-20200101.log"));
    writeFileSync(
      path.join(dir, "desktop-20200101.log", "nested.txt"),
      "inside-dir\n",
    );
    if (process.platform !== "win32") {
      symlinkSync(outsideTarget, path.join(dir, "desktop-20200102.log"));
    }

    let current = new Date("2026-04-14T23:59:59.000Z");
    const log = fileLogger(dir, { maxAgeDays: 14, now: () => current });
    await log.flush();

    expect(existsSync(path.join(dir, "desktop-20260331.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260331.1.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260401.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260401.2.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260402.log"))).toBe(true);
    expect(existsSync(path.join(dir, "update-apply-0.16.33.log"))).toBe(true);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(
      lstatSync(path.join(dir, "desktop-20200101.log")).isDirectory(),
    ).toBe(true);
    if (process.platform !== "win32") {
      expect(
        lstatSync(path.join(dir, "desktop-20200102.log")).isSymbolicLink(),
      ).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("keep-target\n");
    }

    // Advance across UTC midnight to 2026-04-15: 2026-04-01 expires, 2026-04-02 stays.
    current = new Date("2026-04-15T00:00:01.000Z");
    log.info("after.midnight");
    await log.flush();

    expect(existsSync(path.join(dir, "desktop-20260401.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260401.2.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260402.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260415.log"))).toBe(true);
    expect(
      readLines(path.join(dir, "desktop-20260415.log")).map((e) => e.event),
    ).toEqual(["after.midnight"]);
    expect(existsSync(path.join(dir, "update-apply-0.16.33.log"))).toBe(true);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(
      lstatSync(path.join(dir, "desktop-20200101.log")).isDirectory(),
    ).toBe(true);
    await log.close();
  });

  it("never throws on write or rotation errors and still forwards to stderr", async () => {
    const root = tempDirectory();
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      // Case 1: log directory path is occupied by a regular file.
      const blockedDir = path.join(root, "not-a-directory");
      writeFileSync(blockedDir, "file");
      const clock = new Date("2026-04-14T12:00:00.000Z");
      const blockedLog = fileLogger(blockedDir, {
        stderr: true,
        now: () => clock,
      });
      expect(() => blockedLog.info("blocked.dir")).not.toThrow();
      await blockedLog.flush();
      expect(stderrWrite).toHaveBeenCalledTimes(1);

      // Case 2: active log file path is occupied by a directory (EISDIR on append).
      const dir = path.join(root, "logs");
      mkdirSync(path.join(dir, "desktop-20260414.log"), { recursive: true });
      const activeBlocked = fileLogger(dir, {
        stderr: true,
        now: () => clock,
      });
      expect(() => activeBlocked.warn("blocked.active")).not.toThrow();
      await activeBlocked.flush();
      expect(stderrWrite).toHaveBeenCalledTimes(2);

      // Case 3: rotation target is occupied by a non-empty directory.
      const rotDir = path.join(root, "rot-logs");
      mkdirSync(path.join(rotDir, "desktop-20260414.1.log"), {
        recursive: true,
      });
      writeFileSync(
        path.join(rotDir, "desktop-20260414.1.log", "keep"),
        "non-empty",
      );
      const rotLog = fileLogger(rotDir, {
        stderr: true,
        maxFileBytes: 40,
        maxRotations: 1,
        now: () => clock,
      });
      expect(() => rotLog.info("rot.first")).not.toThrow();
      expect(() => rotLog.info("rot.second")).not.toThrow();
      expect(() => rotLog.info("rot.third")).not.toThrow();
      await rotLog.flush();
      expect(stderrWrite).toHaveBeenCalledTimes(5);
      expect(
        readLines(path.join(rotDir, "desktop-20260414.log")).map(
          (e) => e.event,
        ),
      ).toEqual(["rot.first", "rot.second", "rot.third"]);
      expect(
        readFileSync(
          path.join(rotDir, "desktop-20260414.1.log", "keep"),
          "utf8",
        ),
      ).toBe("non-empty");
      expect(
        existsSync(path.join(rotDir, "desktop-20260414.rotating.tmp")),
      ).toBe(false);
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("preserves surviving backups and appends logs when rotation is blocked, then rotates after unblocking and cooldown", async () => {
    const dir = tempDirectory();
    let current = new Date("2026-04-14T12:00:00.000Z");

    // Pre-existing surviving .2.log backup and a blocking directory at .1.log.
    const backup2 = path.join(dir, "desktop-20260414.2.log");
    const blocker1 = path.join(dir, "desktop-20260414.1.log");
    writeFileSync(backup2, '{"event":"surviving.backup"}\n');
    mkdirSync(blocker1, { recursive: true });
    writeFileSync(path.join(blocker1, "keep"), "dir");

    const log = fileLogger(dir, {
      maxFileBytes: 50,
      maxRotations: 2,
      now: () => current,
    });

    log.info("entry.1");
    log.info("entry.2");
    current = new Date("2026-04-14T12:00:01.000Z");
    log.info("entry.3");
    await log.flush();

    // Surviving .2.log was NOT wiped, and none of the writes were dropped.
    expect(readFileSync(backup2, "utf8")).toBe(
      '{"event":"surviving.backup"}\n',
    );
    expect(lstatSync(blocker1).isDirectory()).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260414.rotating.tmp"))).toBe(
      false,
    );
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3"]);

    // Unblock .1.log; within cooldown, writes still append without rotating yet.
    rmSync(blocker1, { recursive: true, force: true });
    current = new Date("2026-04-14T12:00:04.000Z");
    log.info("entry.4");
    await log.flush();
    expect(existsSync(blocker1)).toBe(false);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3", "entry.4"]);

    // Once cooldown elapses, the next write rotates cleanly.
    current = new Date("2026-04-14T12:00:06.000Z");
    log.info("entry.5");
    await log.flush();
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.5"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3", "entry.4"]);
    expect(readFileSync(backup2, "utf8")).toBe(
      '{"event":"surviving.backup"}\n',
    );
    await log.close();
  });

  it("ignores .0.log and cleans up stale staging files on startup", async () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T10:00:00.000Z");
    const todayLog = path.join(dir, "desktop-20260414.log");
    const zeroRot = path.join(dir, "desktop-20260414.0.log");
    const staleTmp = path.join(dir, "desktop-20260414.rotating.tmp");
    const expiredLog = path.join(dir, "desktop-20260331.log");

    writeFileSync(todayLog, '{"event":"existing.today"}\n');
    writeFileSync(zeroRot, "not-a-rotation\n");
    writeFileSync(staleTmp, "leftover-staging\n");
    writeFileSync(expiredLog, "expired\n");

    const log = fileLogger(dir, { now: () => clock });
    await log.flush();

    expect(existsSync(todayLog)).toBe(true);
    expect(existsSync(expiredLog)).toBe(false);
    expect(existsSync(zeroRot)).toBe(true);
    expect(existsSync(staleTmp)).toBe(false);

    log.info("after.start");
    await log.flush();
    expect(existsSync(path.join(dir, "desktop-20260414.1.log"))).toBe(false);
    expect(readLines(todayLog).map((e) => e.event)).toEqual([
      "existing.today",
      "after.start",
    ]);
    await log.close();
  });

  it.skipIf(process.platform === "win32")(
    "refuses to append through or rotate a symlinked active log file",
    async () => {
      const root = tempDirectory();
      const dir = path.join(root, "logs");
      mkdirSync(dir, { recursive: true });
      const outside = path.join(root, "outside.log");
      writeFileSync(outside, "untouched\n");
      const activeLink = path.join(dir, "desktop-20260414.log");
      symlinkSync(outside, activeLink);

      const clock = new Date("2026-04-14T10:00:00.000Z");
      const log = fileLogger(dir, {
        maxFileBytes: 16,
        maxRotations: 2,
        now: () => clock,
      });
      log.info("should.not.follow.symlink");
      await log.flush();
      log.info("should.not.rotate.symlink");
      log.flushSync();
      await log.close();

      expect(lstatSync(activeLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside, "utf8")).toBe("untouched\n");
      expect(existsSync(path.join(dir, "desktop-20260414.1.log"))).toBe(false);
    },
  );
});

async function writeChunk(stream: Writable, data: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(data, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function endStream(stream: Writable): Promise<void> {
  const closed = once(stream, "close");
  stream.end();
  await closed;
}

describe("createRotatingLogStream", () => {
  it("closes the underlying sink FD on destroy() and never opens another sink afterwards", async () => {
    const dir = tempDirectory();
    const logFile = path.join(dir, "daemon.log");
    const createdSinks: Writable[] = [];
    const sinkClosed: boolean[] = [];

    const stream = createRotatingLogStream(logFile, {
      maxFileBytes: 1024,
      maxRotations: 2,
      createSink: (target) => {
        const ws = createWriteStream(target, { flags: "a", mode: 0o600 });
        const idx = createdSinks.length;
        createdSinks.push(ws);
        sinkClosed.push(false);
        ws.once("close", () => {
          sinkClosed[idx] = true;
        });
        return ws;
      },
    });

    await writeChunk(stream, "line-before-destroy\n");
    expect(createdSinks).toHaveLength(1);

    const closed = once(stream, "close");
    stream.destroy();
    await closed;

    expect(sinkClosed).toEqual([true]);
    expect(createdSinks[0]?.destroyed).toBe(true);

    // Calling destroy during an in-flight rotation must also close cleanly
    // without opening a replacement sink.
    let releaseClose!: () => void;
    const blockingClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const sinksDuringRotate: Writable[] = [];
    const rotateLog = path.join(dir, "rotate-destroy.log");
    const rotateStream = createRotatingLogStream(rotateLog, {
      maxFileBytes: 10,
      maxRotations: 2,
      createSink: () => {
        const fake = new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
          final(cb) {
            void blockingClose.then(() => cb());
          },
        });
        sinksDuringRotate.push(fake);
        return fake;
      },
    });
    expect(sinksDuringRotate).toHaveLength(1);
    // First write reaches maxFileBytes; second write triggers rotateSink().
    await writeChunk(rotateStream, "0123456789");
    const pendingWrite = new Promise<void>((resolve) => {
      rotateStream.write("next-chunk", () => resolve());
    });
    // Destroy while rotateSink is awaiting closeSink().
    const rotateClosed = once(rotateStream, "close");
    rotateStream.destroy();
    releaseClose();
    await Promise.all([rotateClosed, pendingWrite]);
    expect(sinksDuringRotate).toHaveLength(1);
    expect(sinksDuringRotate[0]?.destroyed).toBe(true);
  });

  it("recovers from transient write errors such as ENOSPC instead of permanently latching broken", async () => {
    const dir = tempDirectory();
    const logFile = path.join(dir, "daemon.log");
    let nowMs = 10_000;
    let attempt = 0;

    const stream = createRotatingLogStream(logFile, {
      maxFileBytes: 4096,
      maxRotations: 2,
      retryCooldownMs: 5_000,
      now: () => nowMs,
      createSink: (target) => {
        attempt += 1;
        if (attempt === 1) {
          // First sink fails with transient ENOSPC on first write.
          return new Writable({
            write(_chunk, _enc, cb) {
              cb(
                Object.assign(new Error("ENOSPC: no space left on device"), {
                  code: "ENOSPC",
                }),
              );
            },
          });
        }
        return createWriteStream(target, { flags: "a", mode: 0o600 });
      },
    });

    // Write 1 hits transient ENOSPC and completes without throwing.
    await writeChunk(stream, "dropped-during-enospc\n");
    // Write 2 immediately reopens a fresh sink and persists cleanly.
    await writeChunk(stream, "recovered-line-1\n");
    await writeChunk(stream, "recovered-line-2\n");
    await endStream(stream);

    expect(attempt).toBe(2);
    expect(readFileSync(logFile, "utf8")).toBe(
      "recovered-line-1\nrecovered-line-2\n",
    );

    // Consecutive failures back off for retryCooldownMs and recover once elapsed.
    const backoffFile = path.join(dir, "backoff.log");
    let backoffAttempts = 0;
    const backoffStream = createRotatingLogStream(backoffFile, {
      maxFileBytes: 4096,
      maxRotations: 2,
      retryCooldownMs: 5_000,
      now: () => nowMs,
      createSink: (target) => {
        backoffAttempts += 1;
        if (backoffAttempts <= 2) {
          return new Writable({
            write(_chunk, _enc, cb) {
              cb(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
            },
          });
        }
        return createWriteStream(target, { flags: "a", mode: 0o600 });
      },
    });

    await writeChunk(backoffStream, "fail-1\n");
    await writeChunk(backoffStream, "fail-2\n");
    // Within cooldown window, writes drop without reopening.
    nowMs += 2_000;
    await writeChunk(backoffStream, "during-cooldown\n");
    expect(backoffAttempts).toBe(2);
    // Past cooldown window, sink reopens and succeeds.
    nowMs += 4_000;
    await writeChunk(backoffStream, "recovered-after-cooldown\n");
    await endStream(backoffStream);

    expect(backoffAttempts).toBe(3);
    expect(readFileSync(backoffFile, "utf8")).toBe(
      "recovered-after-cooldown\n",
    );
  });

  it.skipIf(process.platform === "win32")(
    "refuses to rotate or unlink a symlinked active log file (for both maxRotations > 0 and maxRotations === 0)",
    async () => {
      const root = tempDirectory();
      const dir = path.join(root, "logs");
      mkdirSync(dir, { recursive: true });
      const outside = path.join(root, "outside-target.log");
      writeFileSync(outside, "initial\n");

      // Case 1: maxRotations > 0 must not rename symlink into .1.log.
      const symlinkLog = path.join(dir, "daemon.log");
      symlinkSync(outside, symlinkLog);
      const stream1 = createRotatingLogStream(symlinkLog, {
        maxFileBytes: 12,
        maxRotations: 2,
      });
      await writeChunk(stream1, "first-line-1234\n");
      await writeChunk(stream1, "second-line-5678\n");
      await endStream(stream1);

      expect(lstatSync(symlinkLog).isSymbolicLink()).toBe(true);
      expect(existsSync(path.join(dir, "daemon.1.log"))).toBe(false);
      expect(existsSync(path.join(dir, "daemon.rotating.tmp"))).toBe(false);
      expect(existsSync(outside)).toBe(true);

      // Case 2: maxRotations === 0 must not unlink the symlink.
      const symlinkZero = path.join(dir, "daemon-zero.log");
      symlinkSync(outside, symlinkZero);
      const stream2 = createRotatingLogStream(symlinkZero, {
        maxFileBytes: 12,
        maxRotations: 0,
      });
      await writeChunk(stream2, "zero-rot-1234\n");
      await writeChunk(stream2, "zero-rot-5678\n");
      await endStream(stream2);

      expect(lstatSync(symlinkZero).isSymbolicLink()).toBe(true);
      expect(existsSync(outside)).toBe(true);
    },
  );
});
