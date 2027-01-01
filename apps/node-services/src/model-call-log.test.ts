import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createModelCallLog } from "./model-call-log.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "linger-model-call-log-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
}

async function waitForFileContent(
  filePath: string,
  predicate: (content: string) => boolean,
  timeoutMs = 1_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, "utf8");
      if (predicate(content)) return content;
    } catch {
      // Wait for async write queue to flush.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "model-call-log POSIX confined append security (#3506 P1-4)",
  () => {
    it("blocks symlink, hardlink, and mkfifo targets without leaking prompts or hanging the write queue", async () => {
      const baseDir = await makeTempDir();
      const logDir = path.join(baseDir, "model-calls");
      const outsideDir = path.join(baseDir, "outside");
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      await mkdir(outsideDir, { recursive: true, mode: 0o700 });

      const symVictim = path.join(outsideDir, "symlink-victim.jsonl");
      const hardVictim = path.join(outsideDir, "hardlink-victim.jsonl");
      const oldVictim = path.join(outsideDir, "old-victim.jsonl");
      await writeFile(symVictim, "SYM_VICTIM_UNTOUCHED\n", { mode: 0o600 });
      await writeFile(hardVictim, "HARD_VICTIM_UNTOUCHED\n", { mode: 0o600 });
      await writeFile(oldVictim, "OLD_VICTIM_UNTOUCHED\n", { mode: 0o600 });
      const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60_000);
      await utimes(oldVictim, fiveDaysAgo, fiveDaysAgo);

      // Poison three work targets + one old symlink for prune().
      await symlink(symVictim, path.join(logDir, "wiki_sym.jsonl"));
      await link(hardVictim, path.join(logDir, "wiki_hard.jsonl"));
      execFileSync("mkfifo", [path.join(logDir, "wiki_fifo.jsonl")], {
        windowsHide: true,
      });
      await symlink(oldVictim, path.join(logDir, "wiki_old_sym.jsonl"));

      const logger = { log: vi.fn() };
      const log = createModelCallLog({ directory: logDir, logger });
      const fdsBefore = countOpenFds();
      const start = performance.now();

      log.started({
        kind: "wiki",
        key: "wiki:sym/1",
        attempt: 1,
        mode: "text",
        input: "SENSITIVE_PROMPT_SHOULD_NOT_LEAK_SYM",
      });
      log.started({
        kind: "wiki",
        key: "wiki:hard/1",
        attempt: 1,
        mode: "text",
        input: "SENSITIVE_PROMPT_SHOULD_NOT_LEAK_HARD",
      });
      log.started({
        kind: "wiki",
        key: "wiki:fifo/1",
        attempt: 1,
        mode: "text",
        input: "SENSITIVE_PROMPT_SHOULD_NOT_LEAK_FIFO",
      });

      // Benign writes queued right behind the FIFO/symlink/hardlink traps must complete fast and in order.
      log.started({
        kind: "wiki",
        key: "wiki:benign/1",
        attempt: 1,
        mode: "text",
        input: "benign prompt 1",
      });
      log.finished({
        kind: "wiki",
        key: "wiki:benign/1",
        attempt: 1,
        outcome: "succeeded",
        durationMs: 7,
        text: "benign reply 1",
      });

      const benignPath = path.join(logDir, "wiki_benign.jsonl");
      const benignRaw = await waitForFileContent(
        benignPath,
        (content) =>
          content.includes("benign prompt 1") &&
          content.includes("benign reply 1"),
      );
      expect(performance.now() - start).toBeLessThan(300);

      // External victims are 100% untouched; old symlink was never followed or deleted.
      expect(await readFile(symVictim, "utf8")).toBe("SYM_VICTIM_UNTOUCHED\n");
      expect(await readFile(hardVictim, "utf8")).toBe(
        "HARD_VICTIM_UNTOUCHED\n",
      );
      expect(await readFile(oldVictim, "utf8")).toBe("OLD_VICTIM_UNTOUCHED\n");
      expect((await lstat(hardVictim, { bigint: true })).nlink).toBe(2n);

      // Benign file has both lines appended cleanly with 0o600 permissions.
      const lines = benignRaw.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect((await lstat(benignPath)).mode & 0o777).toBe(0o600);
      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(logger.log).toHaveBeenCalledWith(
        "warn",
        "model_call.record_failed",
        expect.any(Object),
      );
      expect(countOpenFds() - fdsBefore).toBe(0);
    });

    it("rejects a symlinked log directory without creating any file outside", async () => {
      const baseDir = await makeTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const linkedLogDir = path.join(baseDir, "linked-calls");
      await mkdir(outsideDir, { recursive: true, mode: 0o700 });
      await symlink(outsideDir, linkedLogDir);

      const logger = { log: vi.fn() };
      const log = createModelCallLog({ directory: linkedLogDir, logger });
      log.started({
        kind: "wiki",
        key: "wiki:escape/1",
        attempt: 1,
        mode: "text",
        input: "SENSITIVE_PROMPT_OUTSIDE_DIR",
      });

      await vi.waitFor(() => {
        expect(logger.log).toHaveBeenCalledTimes(1);
      });
      expect(await readdir(outsideDir)).toEqual([]);
    });
  },
);
