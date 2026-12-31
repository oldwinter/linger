import { execFileSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAgentLogFileSink } from "../../../src/agent/observability/agent-log-file-sink.js";

const tempDirs: string[] = [];

function makeRealTempDir(prefix = "linger-agent-log-conf-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "agent-log-file-worker confined POSIX append, rotation, and anti-FIFO isolation",
  () => {
    it("refuses symlink, hardlink, symlinked agent dir, and symlinked rotation targets without chmodding or mutating external victims", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const baseDir = makeRealTempDir();
      const logRoot = path.join(baseDir, "logs");
      const victimDir = path.join(baseDir, "victim-dir");
      mkdirSync(path.join(logRoot, "agents", "sym-agent"), {
        recursive: true,
      });
      mkdirSync(path.join(logRoot, "agents", "hard-agent"), {
        recursive: true,
      });
      mkdirSync(path.join(logRoot, "agents", "rot-agent"), {
        recursive: true,
      });
      mkdirSync(victimDir, { recursive: true });
      chmodSync(victimDir, 0o755);

      const symVictim = path.join(victimDir, "sym-victim.txt");
      writeFileSync(symVictim, "SYM_VICTIM_ORIGINAL\n", { mode: 0o644 });
      chmodSync(symVictim, 0o644);
      symlinkSync(
        symVictim,
        path.join(logRoot, "agents", "sym-agent", "events.ndjson"),
      );

      const hardVictim = path.join(victimDir, "hard-victim.txt");
      writeFileSync(hardVictim, "HARD_VICTIM_ORIGINAL\n", { mode: 0o644 });
      chmodSync(hardVictim, 0o644);
      linkSync(
        hardVictim,
        path.join(logRoot, "agents", "hard-agent", "events.ndjson"),
      );

      const dirVictim = path.join(baseDir, "dir-victim");
      mkdirSync(dirVictim, { recursive: true });
      chmodSync(dirVictim, 0o755);
      symlinkSync(dirVictim, path.join(logRoot, "agents", "dir-link-agent"));

      const rotVictim = path.join(victimDir, "rot-victim.txt");
      writeFileSync(rotVictim, "ROT_VICTIM_ORIGINAL\n", { mode: 0o644 });
      chmodSync(rotVictim, 0o644);
      writeFileSync(
        path.join(logRoot, "agents", "rot-agent", "events.ndjson"),
        '{"event":"old","pad":"01234567890123456789"}\n',
        { mode: 0o600 },
      );
      symlinkSync(
        rotVictim,
        path.join(logRoot, "agents", "rot-agent", "events.ndjson.1"),
      );

      const sink = createAgentLogFileSink();
      try {
        sink.enqueue({
          root: logRoot,
          agentId: "sym-agent",
          line: '{"event":"sym_attack"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "hard-agent",
          line: '{"event":"hard_attack"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "dir-link-agent",
          line: '{"event":"dir_attack"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "rot-agent",
          line: '{"event":"rot_attack","pad":"0123456789"}\n',
          maximumBytes: 30,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "healthy-agent",
          line: '{"event":"healthy_ok"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });

        await sink.flush(3_000);

        expect(readFileSync(symVictim, "utf8")).toBe("SYM_VICTIM_ORIGINAL\n");
        expect(statSync(symVictim).mode & 0o777).toBe(0o644);

        expect(readFileSync(hardVictim, "utf8")).toBe("HARD_VICTIM_ORIGINAL\n");
        expect(statSync(hardVictim).mode & 0o777).toBe(0o644);

        expect(statSync(dirVictim).mode & 0o777).toBe(0o755);
        expect(readdirSync(dirVictim)).toEqual([]);

        expect(readFileSync(rotVictim, "utf8")).toBe("ROT_VICTIM_ORIGINAL\n");
        expect(statSync(rotVictim).mode & 0o777).toBe(0o644);

        const healthyFile = path.join(
          logRoot,
          "agents",
          "healthy-agent",
          "events.ndjson",
        );
        expect(readFileSync(healthyFile, "utf8")).toBe(
          '{"event":"healthy_ok"}\n',
        );
        expect(statSync(healthyFile).mode & 0o777).toBe(0o600);
      } finally {
        await sink.close(1_000);
      }
    });

    it("fails closed on a real mkfifo without blocking the worker while healthy agents keep writing and rotating cleanly", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const baseDir = makeRealTempDir();
      const logRoot = path.join(baseDir, "logs");
      const fifoAgentDir = path.join(logRoot, "agents", "fifo-agent");
      mkdirSync(fifoAgentDir, { recursive: true });
      execFileSync("mkfifo", [path.join(fifoAgentDir, "events.ndjson")], {
        windowsHide: true,
      });

      const sink = createAgentLogFileSink();
      try {
        const startedAt = performance.now();
        sink.enqueue({
          root: logRoot,
          agentId: "fifo-agent",
          line: '{"event":"fifo_dos"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "healthy-agent",
          line: '{"event":"first_healthy"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        const firstFlush = await sink.flush(3_000);
        expect(firstFlush).toBe(false);
        expect(performance.now() - startedAt).toBeLessThan(2_500);

        const secondStarted = performance.now();
        sink.enqueue({
          root: logRoot,
          agentId: "healthy-agent",
          line: '{"event":"second_healthy"}\n',
          maximumBytes: 10_000,
          maximumFiles: 3,
        });
        await sink.flush(3_000);
        expect(performance.now() - secondStarted).toBeLessThan(2_500);

        const healthyFile = path.join(
          logRoot,
          "agents",
          "healthy-agent",
          "events.ndjson",
        );
        expect(readFileSync(healthyFile, "utf8")).toBe(
          '{"event":"first_healthy"}\n{"event":"second_healthy"}\n',
        );
      } finally {
        await sink.close(1_000);
      }
    });

    it("rotates healthy regular log files cleanly with 0600 permissions", async () => {
      const baseDir = makeRealTempDir();
      const logRoot = path.join(baseDir, "logs");
      const sink = createAgentLogFileSink();
      try {
        const line1 = '{"seq":1,"pad":"aaaaaaaaaaaaaaaaaaaa"}\n';
        const line2 = '{"seq":2,"pad":"bbbbbbbbbbbbbbbbbbbb"}\n';
        sink.enqueue({
          root: logRoot,
          agentId: "rotate-ok",
          line: line1,
          maximumBytes: 50,
          maximumFiles: 3,
        });
        sink.enqueue({
          root: logRoot,
          agentId: "rotate-ok",
          line: line2,
          maximumBytes: 50,
          maximumFiles: 3,
        });
        expect(await sink.flush(3_000)).toBe(true);

        const current = path.join(
          logRoot,
          "agents",
          "rotate-ok",
          "events.ndjson",
        );
        const rotated = `${current}.1`;
        expect(readFileSync(current, "utf8")).toBe(line2);
        expect(readFileSync(rotated, "utf8")).toBe(line1);
        expect(statSync(current).mode & 0o777).toBe(0o600);
        expect(statSync(rotated).mode & 0o777).toBe(0o600);
      } finally {
        await sink.close(1_000);
      }
    });
  },
);
