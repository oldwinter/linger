import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readWikiLintState,
  runWikiDirectoryLint,
  writeWikiLintState,
} from "../../src/wiki-lint-core.js";

const tempDirs: string[] = [];

function makeRealTempDir(prefix = "wiki-lint-conf-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "wiki-lint-core confined POSIX state and page I/O",
  () => {
    it("fails closed immediately on real mkfifo state files without hanging libuv", async () => {
      const baseDir = makeRealTempDir();
      const stateDir = path.join(baseDir, "state");
      await fs.mkdir(stateDir, { recursive: true });
      const fifoState = path.join(stateDir, "wiki-lint.json");
      execFileSync("mkfifo", [fifoState], { windowsHide: true });

      const logs: Array<{ event: string; fields: Record<string, unknown> }> =
        [];
      const startRead = performance.now();
      const state = await readWikiLintState(fifoState, (event, fields) => {
        logs.push({ event, fields });
      });
      expect(performance.now() - startRead).toBeLessThan(200);
      expect(state.pages).toEqual({});
      expect(logs.some((e) => e.event === "wiki_lint_state_reset")).toBe(true);

      const startWrite = performance.now();
      await expect(
        writeWikiLintState(fifoState, {
          schemaVersion: 1,
          updatedAt: "2026-12-31T00:00:00Z",
          pages: {},
        }),
      ).rejects.toThrow();
      expect(performance.now() - startWrite).toBeLessThan(200);
    });

    it("refuses symlinked parent directory, symlink target, and hardlink target for wiki lint state leaving external victims untouched", async () => {
      const baseDir = makeRealTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const stateDir = path.join(baseDir, "state");
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.mkdir(stateDir, { recursive: true });

      const victimPath = path.join(outsideDir, "wiki-lint.json");
      const victimSentinel = JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-01-01T00:00:00Z",
        pages: {
          "secret.md": {
            sha256: "abc",
            lintedAt: "2026-01-01T00:00:00Z",
            warningCount: 0,
            checkedBy: "victim",
          },
        },
      });
      await fs.writeFile(victimPath, victimSentinel, { mode: 0o644 });

      // 1. Symlinked parent directory.
      const symlinkStateDir = path.join(baseDir, "symlink-state-dir");
      await fs.symlink(outsideDir, symlinkStateDir);
      const viaSymlinkParent = path.join(symlinkStateDir, "wiki-lint.json");
      const readViaSymlinkParent = await readWikiLintState(viaSymlinkParent);
      expect(readViaSymlinkParent.pages).toEqual({});
      await expect(
        writeWikiLintState(viaSymlinkParent, {
          schemaVersion: 1,
          updatedAt: "2026-12-31T00:00:00Z",
          pages: {},
        }),
      ).rejects.toThrow();
      expect(await fs.readFile(victimPath, "utf8")).toBe(victimSentinel);

      // 2. Symlink state target inside real state dir.
      const stateFile = path.join(stateDir, "wiki-lint.json");
      await fs.symlink(victimPath, stateFile);
      expect((await readWikiLintState(stateFile)).pages).toEqual({});
      await expect(
        writeWikiLintState(stateFile, {
          schemaVersion: 1,
          updatedAt: "2026-12-31T00:00:00Z",
          pages: {},
        }),
      ).rejects.toThrow();
      expect(await fs.readFile(victimPath, "utf8")).toBe(victimSentinel);
      await fs.unlink(stateFile);

      // 3. Hardlink state target inside real state dir.
      await fs.link(victimPath, stateFile);
      expect((await readWikiLintState(stateFile)).pages).toEqual({});
      await expect(
        writeWikiLintState(stateFile, {
          schemaVersion: 1,
          updatedAt: "2026-12-31T00:00:00Z",
          pages: {},
        }),
      ).rejects.toThrow();
      expect(await fs.readFile(victimPath, "utf8")).toBe(victimSentinel);
      await fs.unlink(stateFile);

      // 4. Benign state write and read control.
      await writeWikiLintState(stateFile, {
        schemaVersion: 1,
        updatedAt: "2026-12-31T00:00:00Z",
        pages: {
          "topics/ok.md": {
            sha256: "deadbeef",
            lintedAt: "2026-12-31T00:00:00Z",
            warningCount: 1,
            checkedBy: "qwen (heterogeneous)",
          },
        },
      });
      const readBack = await readWikiLintState(stateFile);
      expect(readBack.pages["topics/ok.md"]?.sha256).toBe("deadbeef");
    });

    it("fails closed in runWikiDirectoryLint on swapped FIFO/hardlink pages and symlinked wikiRoot while linting benign pages cleanly", async () => {
      const baseDir = makeRealTempDir();
      const wikiRoot = path.join(baseDir, "knowledge");
      const outsideDir = path.join(baseDir, "outside");
      const stateFilePath = path.join(baseDir, "state", "wiki-lint.json");
      await fs.mkdir(path.join(wikiRoot, "topics"), { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      // 1. Symlinked wikiRoot fails closed immediately.
      const symlinkRoot = path.join(baseDir, "symlink-wiki");
      await fs.symlink(wikiRoot, symlinkRoot);
      await expect(
        runWikiDirectoryLint({
          wikiRoot: symlinkRoot,
          stateFilePath,
        }),
      ).rejects.toThrow();

      // 2. Page swapped to real mkfifo during invokeLintModel does not hang libuv.
      const fifoPage = path.join(wikiRoot, "topics", "race-fifo.md");
      const pageBody = "---\ntitle: Race FIFO\n---\n\nClaim A and Claim B.\n";
      await fs.writeFile(fifoPage, pageBody, "utf8");
      const logs: Array<{ event: string; fields: Record<string, unknown> }> =
        [];
      const fifoSwapModelCall = {
        call: vi.fn(async () => {
          await fs.unlink(fifoPage);
          execFileSync("mkfifo", [fifoPage], { windowsHide: true });
          return {
            model: "localmodels-lib-llama/llama-3.3-8b-4bit",
            heterogeneous: true,
            runtimeType: "pi" as const,
            output: {
              warnings: [
                {
                  claim: "Conflict",
                  concern: "Details",
                  source_ref: "#L1",
                  source_line: 1,
                  severity: "high",
                },
              ],
            },
          };
        }),
      };

      const startFifoLint = performance.now();
      const fifoRes = await runWikiDirectoryLint({
        wikiRoot,
        stateFilePath,
        modelCall: fifoSwapModelCall as unknown as Parameters<
          typeof runWikiDirectoryLint
        >[0]["modelCall"],
        onLog: (event, fields) => {
          logs.push({ event, fields });
        },
        localOnly: true,
      });
      expect(performance.now() - startFifoLint).toBeLessThan(1_000);
      expect(fifoRes.updatedPages).toBe(0);
      expect(
        logs.some(
          (e) =>
            e.event === "wiki_lint_page_write_skipped" &&
            e.fields.reason === "not_regular_file",
        ),
      ).toBe(true);
      await fs.unlink(fifoPage);

      // 3. Page swapped to hardlink during invokeLintModel leaves external victim untouched.
      const victimPage = path.join(outsideDir, "victim-page.md");
      const hardlinkPage = path.join(wikiRoot, "topics", "race-hardlink.md");
      await fs.writeFile(victimPage, pageBody, { mode: 0o644 });
      await fs.writeFile(hardlinkPage, pageBody, { mode: 0o600 });
      const hardlinkSwapModelCall = {
        call: vi.fn(async () => {
          await fs.unlink(hardlinkPage);
          await fs.link(victimPage, hardlinkPage);
          return {
            model: "localmodels-lib-llama/llama-3.3-8b-4bit",
            heterogeneous: true,
            runtimeType: "pi" as const,
            output: {
              warnings: [
                {
                  claim: "Conflict",
                  concern: "Details",
                  source_ref: "#L1",
                  source_line: 1,
                  severity: "high",
                },
              ],
            },
          };
        }),
      };
      const hardRes = await runWikiDirectoryLint({
        wikiRoot,
        stateFilePath,
        modelCall: hardlinkSwapModelCall as unknown as Parameters<
          typeof runWikiDirectoryLint
        >[0]["modelCall"],
        localOnly: true,
      });
      expect(hardRes.updatedPages).toBe(0);
      expect(await fs.readFile(victimPage, "utf8")).toBe(pageBody);
      await fs.unlink(hardlinkPage);

      // 4. Benign control: lints normal page, updates frontmatter, persists state, and skips on rerun.
      const normalPage = path.join(wikiRoot, "topics", "benign.md");
      await fs.writeFile(
        normalPage,
        "---\ntitle: Benign\n---\n\nWe launched in 2024 and never launched.\n",
        "utf8",
      );
      const benignModelCall = {
        call: vi.fn(async () => ({
          model: "localmodels-lib-llama/llama-3.3-8b-4bit",
          heterogeneous: true,
          runtimeType: "pi" as const,
          output: {
            warnings: [
              {
                claim: "Launch date contradiction",
                concern: "States both launched in 2024 and never launched",
                source_ref: "#L1",
                source_line: 1,
                severity: "high",
              },
            ],
          },
        })),
      };
      const firstRun = await runWikiDirectoryLint({
        wikiRoot,
        stateFilePath,
        modelCall: benignModelCall as unknown as Parameters<
          typeof runWikiDirectoryLint
        >[0]["modelCall"],
        localOnly: true,
      });
      expect(firstRun.lintedPages).toBe(1);
      expect(firstRun.updatedPages).toBe(1);
      expect(firstRun.warningsWritten).toBe(1);
      expect(await fs.readFile(normalPage, "utf8")).toContain("lint_warnings:");

      const secondRun = await runWikiDirectoryLint({
        wikiRoot,
        stateFilePath,
        modelCall: benignModelCall as unknown as Parameters<
          typeof runWikiDirectoryLint
        >[0]["modelCall"],
        localOnly: true,
      });
      expect(secondRun.skippedUnchangedPages).toBe(1);
      expect(secondRun.lintedPages).toBe(0);
      expect(benignModelCall.call).toHaveBeenCalledTimes(1);
    });
  },
);
