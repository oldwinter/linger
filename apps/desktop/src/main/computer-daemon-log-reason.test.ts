import { EventEmitter } from "node:events";
import type * as childProcess from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { readDetachedLogReason } from "./computer-daemon-log.js";
import { spawnDaemon } from "./computer-daemon.js";

describe("readDetachedLogReason (>64 KiB tail slicing and structured shutdown reasons)", () => {
  it("discards a truncated leading LOG_RECORD fragment when log exceeds 64 KiB", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-log-reason-"));
    try {
      const logFile = path.join(dir, "computer-daemon.log");
      // Craft > 64 KiB of structured logs so size - 64*1024 lands inside a LOG_RECORD line.
      const filler =
        "2026/12/15 05:07:20 INFO runner.operation.accepted operation_id=op_1234567890abcdef agent_id=agent_1234567890 kind=run.start accepted_at_unix_ms=1797282440853\n";
      const content = filler.repeat(600); // ~94 KiB
      expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(64 * 1024);
      writeFileSync(logFile, content, "utf8");

      const size = statSync(logFile).size;
      const cutOffset = size - 64 * 1024;
      // Verify test actually lands mid-line (preceding byte is not LF).
      const raw = readFileSync(logFile);
      expect(raw[cutOffset - 1]).not.toBe(0x0a);

      expect(readDetachedLogReason(logFile, 0)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles multi-byte UTF-8 boundaries safely when tail-slicing > 64 KiB logs", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-log-utf8-"));
    try {
      const logFile = path.join(dir, "computer-daemon.log");
      // Multi-byte UTF-8 characters (3-byte CJK + 4-byte emoji) around the 64 KiB boundary.
      const utf8Line =
        "2026/12/15 05:07:20 INFO runner.operation.note text=\u684c\u9762\u7aef\u957f\u65e5\u5fd7\u591a\u5b57\u8282\u6d4b\u8bd5\u{1f680}\u8fb9\u754c\u6821\u9a8c\u5b8c\u6210\n";
      const tailLine =
        "2026/12/15 06:09:45 INFO runner.model.invoke phase=completed duration_ms=100\n";
      // Adjust padding byte-by-byte until size - 64*1024 lands inside a UTF-8 continuation byte (0x80..0xbf).
      let payload = utf8Line.repeat(700) + tailLine;
      for (let pad = 0; pad < 16; pad++) {
        const candidate =
          "x".repeat(pad) + "\n" + utf8Line.repeat(700) + tailLine;
        const buf = Buffer.from(candidate, "utf8");
        const cutByte = buf[buf.length - 64 * 1024]!;
        if ((cutByte & 0xc0) === 0x80) {
          payload = candidate;
          break;
        }
      }
      const buf = Buffer.from(payload, "utf8");
      expect(buf[buf.length - 64 * 1024]! & 0xc0).toBe(0x80);
      writeFileSync(logFile, buf);

      expect(readDetachedLogReason(logFile, 0)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces desktop_bridge.orphan_idle_timeout and shutdown_requested instead of truncated older fragments", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-log-orphan-"));
    try {
      const logFile = path.join(dir, "computer-daemon.log");
      const filler =
        "2026/12/15 05:07:20 INFO runner.operation.accepted operation_id=op_abcdef123456 agent_id=agent_1 kind=run.start accepted_at_unix_ms=1797282440853\n";
      const orphanTail =
        "2026/12/15 06:09:45 INFO runner.model.invoke phase=completed invoke_id=inv_1 duration_ms=80748\n" +
        "2026/12/15 06:19:45 INFO desktop_bridge.orphan_idle_timeout idle_for=10m0.000016458s explicit_detach=false peer_pid=0\n" +
        '2026/12/15 06:19:45 WARN runner.runtime_auth.probe_failed runtime_type=hermes reason=canceled error="context canceled"\n';
      writeFileSync(logFile, filler.repeat(600) + orphanTail, "utf8");

      expect(readDetachedLogReason(logFile, 0)).toBe(
        "desktop_bridge.orphan_idle_timeout idle_for=10m0.000016458s explicit_detach=false peer_pid=0",
      );

      const shutdownTail =
        "2026/12/15 06:20:00 INFO desktop_bridge.shutdown_requested reason=desktop_quit_stop_tasks\n";
      writeFileSync(logFile, filler.repeat(600) + shutdownTail, "utf8");
      expect(readDetachedLogReason(logFile, 0)).toBe(
        "desktop_bridge.shutdown_requested reason=desktop_quit_stop_tasks",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers Go runtime panics and unstructured stderr errors over structured shutdown records", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-log-panic-"));
    try {
      const logFile = path.join(dir, "computer-daemon.log");
      const filler =
        "2026/12/15 05:07:20 INFO runner.heartbeat ok=true seq=12345678901234567890\n";
      const content =
        filler.repeat(1000) +
        "2026/12/15 06:19:45 INFO desktop_bridge.orphan_idle_timeout idle_for=10m0s\n" +
        "panic: runtime error: invalid memory address or nil pointer dereference\n" +
        "goroutine 1 [running]:\n" +
        "main.main()\n";
      writeFileSync(logFile, content, "utf8");

      expect(readDetachedLogReason(logFile, 0)).toBe(
        "panic: runtime error: invalid memory address or nil pointer dereference",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves a complete error line when size - 64 KiB lands exactly on a line boundary or on CRLF", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-log-exact-"));
    try {
      const logFile = path.join(dir, "computer-daemon.log");
      const errorLine = "fatal startup bind error: address already in use\n";
      const tailPadding = "2026/12/15 06:19:45 INFO runner.heartbeat ok=true\n";
      const tailBytesTarget = 64 * 1024;
      const repeatCount = Math.floor(
        (tailBytesTarget - Buffer.byteLength(errorLine, "utf8")) /
          Buffer.byteLength(tailPadding, "utf8"),
      );
      const exactTail = errorLine + tailPadding.repeat(repeatCount);
      const rem = tailBytesTarget - Buffer.byteLength(exactTail, "utf8");
      const finalTail =
        errorLine +
        tailPadding.repeat(repeatCount) +
        `2026/12/15 06:19:45 INFO pad=${"z".repeat(Math.max(0, rem - 30))}\n`;
      const adjustedTail =
        Buffer.byteLength(finalTail, "utf8") === tailBytesTarget
          ? finalTail
          : errorLine +
            `2026/12/15 06:19:45 INFO pad=${"z".repeat(tailBytesTarget - Buffer.byteLength(errorLine, "utf8") - 30)}\n`;
      expect(Buffer.byteLength(adjustedTail, "utf8")).toBe(tailBytesTarget);
      const prefix =
        "2026/12/15 05:00:00 INFO old_prefix_line=before_64k_window\n";
      writeFileSync(logFile, prefix + adjustedTail, "utf8");

      expect(readDetachedLogReason(logFile, 0)).toBe(
        "fatal startup bind error: address already in use",
      );

      // Windows CRLF log where size - 64 KiB lands mid-line: no stray fragment returned.
      const crlfFile = path.join(dir, "computer-daemon-crlf.log");
      const crlfLine =
        "2026/12/15 05:07:20 INFO runner.operation.accepted operation_id=op_crlf_1234567890\r\n";
      writeFileSync(
        crlfFile,
        crlfLine.repeat(1000) +
          "2026/12/15 06:19:45 INFO desktop_bridge.orphan_idle_timeout idle_for=10m0s\r\n",
        "utf8",
      );
      expect(readDetachedLogReason(crlfFile, 0)).toBe(
        "desktop_bridge.orphan_idle_timeout idle_for=10m0s",
      );

      // Single >64 KiB line with no newline returns undefined rather than a partial slice.
      const singleLineFile = path.join(dir, "single-line.log");
      writeFileSync(singleLineFile, "x".repeat(70 * 1024), "utf8");
      expect(readDetachedLogReason(singleLineFile, 0)).toBeUndefined();

      // Small log (readFrom === startOffset) preserves an unstructured error on the very first line.
      const smallFile = path.join(dir, "small.log");
      const prior = "2026/12/15 04:00:00 INFO previous_run\n";
      const startOffset = Buffer.byteLength(prior, "utf8");
      writeFileSync(
        smallFile,
        prior + "open config.json: no such file or directory\n",
        "utf8",
      );
      expect(readDetachedLogReason(smallFile, startOffset)).toBe(
        "open config.json: no such file or directory",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports desktop_bridge.orphan_idle_timeout via spawnDaemon onExit after >64 KiB detached logs", async () => {
    const root = mkdtempSync(path.join("/tmp", "lx-orphan-reason-"));
    const logFile = path.join(root, "computer-daemon.log");
    const sockPath = path.join(root, "desktop-bridge.sock");

    class StubChild extends EventEmitter {
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly pid = 999_998;
      readonly kill = vi.fn(() => true);
      readonly unref = vi.fn();
    }
    const stubChild = new StubChild();
    try {
      const handle = spawnDaemon("/opt/fake-daemon", logFile, {
        spawnProcess: (() => stubChild) as unknown as typeof childProcess.spawn,
        connectTimeoutMs: 5_000,
      })("config.json", {}, { desktopSocket: sockPath });

      const exitPromise = new Promise<[number | null, string | undefined]>(
        (resolve) => {
          handle.onExit((code, reason) => resolve([code, reason]));
        },
      );

      const filler =
        "2026/12/15 05:07:20 INFO runner.operation.accepted operation_id=op_abcdef agent_id=agent_1 kind=run.start accepted_at_unix_ms=1797282440853\n";
      writeFileSync(
        logFile,
        filler.repeat(600) +
          "2026/12/15 06:19:45 INFO desktop_bridge.orphan_idle_timeout idle_for=10m0.000016458s explicit_detach=false peer_pid=0\n" +
          "2026/12/15 06:19:45 WARN runner.runtime_auth.probe_failed runtime_type=hermes reason=canceled\n",
        "utf8",
      );

      stubChild.exitCode = 0;
      stubChild.emit("exit", 0, null);

      const [code, reason] = await exitPromise;
      expect(code).toBe(0);
      expect(reason).toBe(
        "desktop_bridge.orphan_idle_timeout idle_for=10m0.000016458s explicit_detach=false peer_pid=0",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
