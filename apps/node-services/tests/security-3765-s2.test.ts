import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentWikiBackend } from "../src/llm-wiki/agent-wiki-backend.js";
import type { LlmWikiBackend, WikiInput } from "../src/llm-wiki/backend.js";
import { recoverOptionalWikiPages } from "../src/llm-wiki/wiki-candidate-recovery.js";
import {
  existingTeamHubSourceUrlsByPage,
  makeTreeWritable,
  normalizeChangedMemoryNodeMetadata,
  pathExists,
  removeOmittedPersonalPages,
  synchronizeWikiIndexes,
} from "../src/llm-wiki/wiki-candidate-tree.js";
import {
  inspectWikiCandidate,
  normalizeWikiCandidate,
  WikiCandidateValidationError,
} from "../src/llm-wiki/wiki-candidate-validation.js";
import {
  readConfinedWikiFile,
  readConfinedWikiFileSync,
  writeConfinedWikiFile,
} from "../src/llm-wiki/wiki-confined-fs.js";
import {
  copyConfinedDirTree,
  removeConfinedDirectory,
} from "../src/llm-wiki/wiki-confined-tree-ops.js";
import { readEntityIndex } from "../src/llm-wiki/wiki-entity-registry.js";
import { generateWikiCandidate } from "../src/llm-wiki/wiki-initialization.js";
import { WikiRefreshCandidateService } from "../src/llm-wiki/wiki-refresh-candidates.js";
import { stubModelCall } from "./model-call-stub.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return readdirSync(fdDir).length;
}

function countOpenFdsUnder(root: string): number {
  if (process.platform !== "linux") return 0;
  let count = 0;
  for (const entry of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`);
      if (target === root || target.startsWith(`${root}/`)) {
        count += 1;
      }
    } catch {
      // Descriptor closed concurrently while iterating.
    }
  }
  return count;
}

async function assertZeroFdLeak(
  root: string,
  fn: () => Promise<void>,
): Promise<void> {
  const fdsBefore = countOpenFds();
  const rootFdsBefore = countOpenFdsUnder(root);
  try {
    await fn();
  } finally {
    const rootFdsAfter = countOpenFdsUnder(root);
    const fdsAfter = countOpenFds();
    expect(rootFdsAfter - rootFdsBefore).toBe(0);
    expect(fdsAfter - fdsBefore).toBe(0);
  }
}

const C_RENAMEAT2_SWAPPER = `
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE 2
#endif

static int exchange_paths(const char *a, const char *b) {
#ifdef SYS_renameat2
  return (int)syscall(SYS_renameat2, AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#else
  return renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#endif
}

int main(int argc, char **argv) {
  if (argc != 5) return 2;
  const char *a = argv[1];
  const char *b = argv[2];
  const char *stop_file = argv[3];
  unsigned long long min_flips = strtoull(argv[4], NULL, 10);
  unsigned long long flips = 0;
  for (int i = 0; i < 64; i++) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  puts("READY");
  fflush(stdout);
  while (access(stop_file, F_OK) != 0 || flips < min_flips) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  printf("FLIPS=%llu\\n", flips);
  fflush(stdout);
  return 0;
}
`;

interface RenameExchangeSwapper {
  stop(): Promise<number>;
}

let cachedSwapperBinary: string | undefined;

function getRenameExchangeBinary(): string {
  if (cachedSwapperBinary && existsSync(cachedSwapperBinary)) {
    return cachedSwapperBinary;
  }
  const buildDir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "linger-3765-s2-c-")),
  );
  tempDirs.push(buildDir);
  const srcPath = path.join(buildDir, "swapper.c");
  const binPath = path.join(buildDir, "swapper");
  writeFileSync(srcPath, C_RENAMEAT2_SWAPPER, "utf8");
  let lastError: unknown;
  for (const compiler of ["cc", "gcc"]) {
    try {
      execFileSync(compiler, ["-O2", srcPath, "-o", binPath], {
        stdio: "ignore",
      });
      cachedSwapperBinary = binPath;
      return binPath;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Failed to compile renameat2 swapper: ${String(lastError)}`);
}

async function startLinuxRenameExchangeSwapper(
  pathA: string,
  pathB: string,
  stopFile: string,
  minFlips = 50_000,
): Promise<RenameExchangeSwapper> {
  const binary = getRenameExchangeBinary();
  const child: ChildProcess = spawn(
    binary,
    [pathA, pathB, stopFile, String(minFlips)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyResolved = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.on("error", (err) => {
      if (!readyResolved) rejectReady?.(err);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (!readyResolved) {
        rejectReady?.(
          new Error(
            `Swapper exited before READY (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
      }
      if (code !== 0) {
        reject(
          new Error(
            `Swapper exited non-zero (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
        return;
      }
      const match = /FLIPS=(\d+)/u.exec(stdoutBuf);
      resolve(match ? Number(match[1]) : 0);
    });
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    if (!readyResolved && stdoutBuf.includes("READY")) {
      readyResolved = true;
      resolveReady?.();
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  await readyPromise;
  return {
    async stop(): Promise<number> {
      writeFileSync(stopFile, "stop\n", "utf8");
      return exitPromise;
    },
  };
}

function makeBaseSource(documentId: string, versionId: string, text: string) {
  const content = Buffer.from(text, "utf8");
  return {
    document_id: documentId,
    document_version_id: versionId,
    filename: `${documentId}.md`,
    size_bytes: content.byteLength,
    sha256: createHash("sha256").update(content).digest("hex"),
    content: content.toString("base64"),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    if (cachedSwapperBinary && cachedSwapperBinary.startsWith(dir)) {
      cachedSwapperBinary = undefined;
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort cleanup mode reset.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "security-3765-s2: P1-4 llm-wiki POSIX confinement & renameat2 TOCTOU",
  () => {
    it("1. makeTreeWritable leaves external 0600 hardlink and 0700 symlink dir modes untouched and handles benign read-only trees with 0 FD leaks", async () => {
      const base = makeTempDir("sec-3765-s2-chmod-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });

      const victimFile = path.join(outside, "victim-secret.md");
      writeFileSync(victimFile, "TOP_SECRET_HARDLINK\n", "utf8");
      chmodSync(victimFile, 0o600);

      const victimDir = path.join(outside, "victim-dir");
      mkdirSync(victimDir, { mode: 0o700 });
      chmodSync(victimDir, 0o700);

      await assertZeroFdLeak(base, async () => {
        // 1a. External 0600 hardlink (nlink=2) inside wiki tree -> must reject, mode unchanged (0600).
        const hardlinkTree = path.join(base, "hardlink-tree");
        mkdirSync(hardlinkTree, { recursive: true });
        linkSync(victimFile, path.join(hardlinkTree, "linked.md"));
        expect(lstatSync(victimFile).nlink).toBe(2);

        await expect(makeTreeWritable(hardlinkTree)).rejects.toThrow(
          /hard-linked/i,
        );
        expect(lstatSync(victimFile).mode & 0o777).toBe(0o600);

        // 1b. External 0700 symlink directory inside wiki tree -> must reject, mode unchanged (0700).
        const symChildTree = path.join(base, "sym-child-tree");
        mkdirSync(symChildTree, { recursive: true });
        symlinkSync(victimDir, path.join(symChildTree, "escape"));

        await expect(makeTreeWritable(symChildTree)).rejects.toThrow(
          /symlink/i,
        );
        expect(lstatSync(victimDir).mode & 0o777).toBe(0o700);

        // 1c. Symlink passed directly as root -> must reject, mode unchanged (0700).
        const symRoot = path.join(base, "sym-root");
        symlinkSync(victimDir, symRoot);
        await expect(makeTreeWritable(symRoot)).rejects.toThrow(/symlink/i);
        expect(lstatSync(victimDir).mode & 0o777).toBe(0o700);

        // 1d. Real mkfifo inside tree -> fails closed without hanging.
        const fifoTree = path.join(base, "fifo-tree");
        mkdirSync(fifoTree, { recursive: true });
        execFileSync("mkfifo", [path.join(fifoTree, "pipe.md")], {
          windowsHide: true,
        });
        const fifoStart = performance.now();
        await expect(makeTreeWritable(fifoTree)).rejects.toThrow(/special/i);
        expect(performance.now() - fifoStart).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang

        // 1e. Benign read-only single-link tree becomes writable (0750 / 0640).
        const benignTree = path.join(base, "benign");
        const benignSub = path.join(benignTree, "topics");
        const benignFile = path.join(benignSub, "ok.md");
        mkdirSync(benignSub, { recursive: true });
        writeFileSync(benignFile, "# OK\n", "utf8");
        chmodSync(benignFile, 0o400);
        chmodSync(benignSub, 0o500);
        chmodSync(benignTree, 0o500);

        await makeTreeWritable(benignTree);
        expect(lstatSync(benignTree).mode & 0o777).toBe(0o750);
        expect(lstatSync(benignSub).mode & 0o777).toBe(0o750);
        expect(lstatSync(benignFile).mode & 0o777).toBe(0o640);
      });
    });

    it("2. synchronizeWikiIndexes and sibling wiki-candidate-tree ops block symlink index.md, hardlinked .md, and FIFO with 0 leaks/overwrites", async () => {
      const base = makeTempDir("sec-3765-s2-sync-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });

      const victimIndex = path.join(outside, "victim-index.md");
      const victimSentinel = "DO_NOT_OVERWRITE_EXTERNAL_VICTIM\n";
      writeFileSync(victimIndex, victimSentinel, "utf8");

      const secretFile = path.join(outside, "secret.md");
      writeFileSync(
        secretFile,
        "---\ntitle: SECRET_LEAK_TITLE\ndescription: SECRET_LEAK_DESC\n---\n# Secret\n",
        "utf8",
      );

      await assertZeroFdLeak(base, async () => {
        // 2a. Symlink index.md + hardlinked .md -> rejects, 0 secret leak, 0 external overwrite.
        const tree1 = path.join(base, "tree-sym-index");
        mkdirSync(tree1, { recursive: true });
        symlinkSync(victimIndex, path.join(tree1, "index.md"));
        linkSync(secretFile, path.join(tree1, "secret.md"));

        await expect(synchronizeWikiIndexes(tree1)).rejects.toThrow(
          /symlink|hard-linked/i,
        );
        expect(readFileSync(victimIndex, "utf8")).toBe(victimSentinel);

        // 2b. Hardlinked .md alone -> rejects before writing index.md, 0 secret leak.
        const tree2 = path.join(base, "tree-hardlink-md");
        mkdirSync(tree2, { recursive: true });
        linkSync(secretFile, path.join(tree2, "secret.md"));

        await expect(synchronizeWikiIndexes(tree2)).rejects.toThrow(
          /hard-linked/i,
        );
        expect(existsSync(path.join(tree2, "index.md"))).toBe(false);

        // 2c. Hardlinked index.md -> rejects, external victim unchanged.
        const tree3 = path.join(base, "tree-hardlink-index");
        mkdirSync(tree3, { recursive: true });
        writeFileSync(path.join(tree3, "safe.md"), "---\ntitle: Safe\n---\n");
        linkSync(victimIndex, path.join(tree3, "index.md"));

        await expect(synchronizeWikiIndexes(tree3)).rejects.toThrow(
          /hard-linked/i,
        );
        expect(readFileSync(victimIndex, "utf8")).toBe(victimSentinel);

        // 2d. Symlink subdirectory -> rejects without creating external index.md.
        const extSub = path.join(outside, "ext-sub");
        mkdirSync(extSub, { recursive: true });
        writeFileSync(path.join(extSub, "secret.md"), "---\ntitle: Leak\n---");
        const tree4 = path.join(base, "tree-sym-sub");
        mkdirSync(tree4, { recursive: true });
        symlinkSync(extSub, path.join(tree4, "topics"));

        await expect(synchronizeWikiIndexes(tree4)).rejects.toThrow(/symlink/i);
        expect(existsSync(path.join(extSub, "index.md"))).toBe(false);

        // 2e. Real mkfifo in tree -> fails closed without hanging.
        const tree5 = path.join(base, "tree-fifo");
        mkdirSync(tree5, { recursive: true });
        execFileSync("mkfifo", [path.join(tree5, "hang.md")], {
          windowsHide: true,
        });
        const fifoStart = performance.now();
        await expect(synchronizeWikiIndexes(tree5)).rejects.toThrow(/special/i);
        expect(performance.now() - fifoStart).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang

        // 2f. Sibling helpers: pathExists, existingTeamHubSourceUrlsByPage,
        // normalizeChangedMemoryNodeMetadata, removeOmittedPersonalPages.
        const symPath = path.join(base, "sym-path");
        symlinkSync(victimIndex, symPath);
        await expect(pathExists(symPath)).rejects.toThrow(/symlink/i);
        await expect(
          existingTeamHubSourceUrlsByPage(tree2, ["secret.md"]),
        ).rejects.toThrow(/hard-linked/i);
        await expect(
          normalizeChangedMemoryNodeMetadata(tree2, new Map()),
        ).rejects.toThrow(/hard-linked/i);

        const omittedTree = path.join(base, "omitted-tree");
        mkdirSync(omittedTree, { recursive: true });
        const extOmitted = path.join(outside, "quickstart-victim");
        mkdirSync(extOmitted, { recursive: true });
        writeFileSync(path.join(extOmitted, "keep.md"), "KEEP\n", "utf8");
        symlinkSync(extOmitted, path.join(omittedTree, "quickstart.md"));
        await expect(removeOmittedPersonalPages(omittedTree)).rejects.toThrow(
          /symlink/i,
        );
        expect(readFileSync(path.join(extOmitted, "keep.md"), "utf8")).toBe(
          "KEEP\n",
        );
      });
    });

    it("3. normalizeWikiCandidate and inspectWikiCandidate never modify or read hardlinked/symlink/FIFO .md files", async () => {
      const base = makeTempDir("sec-3765-s2-validate-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });

      const victimOriginal =
        "---\ntitle: Victim\n---\n\nSee [Broken](missing.md) and [Input](inputs/doc.md).\n";
      const victimFile = path.join(outside, "external-victim.md");
      writeFileSync(victimFile, victimOriginal, "utf8");

      await assertZeroFdLeak(base, async () => {
        // 3a. Hardlinked .md (nlink=2) -> must reject, 0 in-place modification.
        const hlDir = path.join(base, "hl-candidate");
        mkdirSync(path.join(hlDir, "topics"), { recursive: true });
        linkSync(victimFile, path.join(hlDir, "topics", "alpha.md"));
        expect(lstatSync(victimFile).nlink).toBe(2);

        await expect(normalizeWikiCandidate(hlDir)).rejects.toThrow(
          /hard-linked/i,
        );
        expect(readFileSync(victimFile, "utf8")).toBe(victimOriginal);

        await expect(inspectWikiCandidate(hlDir)).rejects.toThrow(
          /hard-linked/i,
        );
        expect(readFileSync(victimFile, "utf8")).toBe(victimOriginal);

        // 3b. Symlink .md -> must reject, 0 in-place modification.
        const symDir = path.join(base, "sym-candidate");
        mkdirSync(path.join(symDir, "topics"), { recursive: true });
        symlinkSync(victimFile, path.join(symDir, "topics", "alpha.md"));

        await expect(normalizeWikiCandidate(symDir)).rejects.toThrow(
          /symlink/i,
        );
        expect(readFileSync(victimFile, "utf8")).toBe(victimOriginal);

        // 3c. Real mkfifo -> fails closed without hanging.
        const fifoDir = path.join(base, "fifo-candidate");
        mkdirSync(path.join(fifoDir, "topics"), { recursive: true });
        execFileSync("mkfifo", [path.join(fifoDir, "topics", "hang.md")], {
          windowsHide: true,
        });
        const fifoStart = performance.now();
        await expect(normalizeWikiCandidate(fifoDir)).rejects.toThrow(
          /special/i,
        );
        expect(performance.now() - fifoStart).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang
      });
    });

    it("4. recoverOptionalWikiPages blocks symlink baseline/candidate, hardlinks, and real mkfifo (< 200ms) with 0 leaks/overwrites", async () => {
      const base = makeTempDir("sec-3765-s2-recovery-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });

      const secretFile = path.join(outside, "secret.md");
      writeFileSync(secretFile, "SECRET_RECOVERY_TOKEN\n", "utf8");
      const victimFile = path.join(outside, "victim.md");
      writeFileSync(victimFile, "EXTERNAL_VICTIM_ORIGINAL\n", "utf8");

      await assertZeroFdLeak(base, async () => {
        // 4a. Symlink baseline file -> rejects, 0 secret leak into candidate.
        const baseline1 = path.join(base, "baseline-sym");
        const cand1 = path.join(base, "cand-sym");
        mkdirSync(path.join(baseline1, "topics"), { recursive: true });
        mkdirSync(path.join(cand1, "topics"), { recursive: true });
        symlinkSync(secretFile, path.join(baseline1, "topics", "leak.md"));
        writeFileSync(path.join(cand1, "topics", "leak.md"), "OLD_CAND\n");

        await expect(
          recoverOptionalWikiPages({
            directory: cand1,
            baselineDirectory: baseline1,
            baseline: new Map([["topics/leak.md", "hash"]]),
            requiredTargets: [],
            issues: [
              { code: "invalid_okf", page: "topics/leak.md", detail: "bad" },
            ],
          }),
        ).rejects.toThrow(/symlink/i);
        expect(
          readFileSync(path.join(cand1, "topics", "leak.md"), "utf8"),
        ).toBe("OLD_CAND\n");

        // 4b. Symlink candidate target -> rejects, 0 external overwrite.
        const baseline2 = path.join(base, "baseline-ok");
        const cand2 = path.join(base, "cand-victim");
        mkdirSync(path.join(baseline2, "topics"), { recursive: true });
        mkdirSync(path.join(cand2, "topics"), { recursive: true });
        writeFileSync(
          path.join(baseline2, "topics", "target.md"),
          "RESTORED_BYTES\n",
        );
        symlinkSync(victimFile, path.join(cand2, "topics", "target.md"));

        await expect(
          recoverOptionalWikiPages({
            directory: cand2,
            baselineDirectory: baseline2,
            baseline: new Map([["topics/target.md", "hash"]]),
            requiredTargets: [],
            issues: [
              { code: "invalid_okf", page: "topics/target.md", detail: "bad" },
            ],
          }),
        ).rejects.toThrow(/symlink/i);
        expect(readFileSync(victimFile, "utf8")).toBe(
          "EXTERNAL_VICTIM_ORIGINAL\n",
        );

        // 4c. Hardlinked candidate target (nlink=2) -> rejects, 0 external overwrite.
        const cand3 = path.join(base, "cand-hardlink");
        mkdirSync(path.join(cand3, "topics"), { recursive: true });
        linkSync(victimFile, path.join(cand3, "topics", "target.md"));

        await expect(
          recoverOptionalWikiPages({
            directory: cand3,
            baselineDirectory: baseline2,
            baseline: new Map([["topics/target.md", "hash"]]),
            requiredTargets: [],
            issues: [
              { code: "invalid_okf", page: "topics/target.md", detail: "bad" },
            ],
          }),
        ).rejects.toThrow(/hard-linked/i);
        expect(readFileSync(victimFile, "utf8")).toBe(
          "EXTERNAL_VICTIM_ORIGINAL\n",
        );

        // 4d. Real mkfifo at baselineDirectory/topics/hang.md -> fails closed in < 200ms!
        const baselineFifo = path.join(base, "baseline-fifo");
        const candFifo = path.join(base, "cand-fifo");
        mkdirSync(path.join(baselineFifo, "topics"), { recursive: true });
        mkdirSync(path.join(candFifo, "topics"), { recursive: true });
        execFileSync("mkfifo", [path.join(baselineFifo, "topics", "hang.md")], {
          windowsHide: true,
        });
        writeFileSync(path.join(candFifo, "topics", "hang.md"), "BAD\n");

        const start = performance.now();
        await expect(
          recoverOptionalWikiPages({
            directory: candFifo,
            baselineDirectory: baselineFifo,
            baseline: new Map([["topics/hang.md", "hash"]]),
            requiredTargets: [],
            issues: [
              { code: "invalid_okf", page: "topics/hang.md", detail: "bad" },
            ],
          }),
        ).rejects.toThrow(/regular file/i);
        expect(performance.now() - start).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang
      });
    });

    it("5. readEntityIndex blocks hardlinked .md, symlinks, and FIFO with 0 secret leak and 0 FD leaks", async () => {
      const base = makeTempDir("sec-3765-s2-entity-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });

      const secretFile = path.join(outside, "confidential-project.md");
      writeFileSync(
        secretFile,
        "---\ntype: Project\nproject_name: SECRET_PROJECT_ALPHA\ndescription: CONFIDENTIAL_ROADMAP_TOKEN\n---\n# SECRET_PROJECT_ALPHA\n",
        "utf8",
      );

      await assertZeroFdLeak(base, async () => {
        // 5a. Hardlinked .md (nlink=2) -> rejects, 0 secret leak.
        const wikiHl = path.join(base, "wiki-hl");
        mkdirSync(path.join(wikiHl, "projects"), { recursive: true });
        linkSync(secretFile, path.join(wikiHl, "projects", "alpha.md"));
        expect(lstatSync(secretFile).nlink).toBe(2);

        await expect(readEntityIndex(wikiHl)).rejects.toThrow(/hard-linked/i);

        // 5b. Symlink projects directory -> rejects, 0 secret leak.
        const wikiSymDir = path.join(base, "wiki-symdir");
        mkdirSync(wikiSymDir, { recursive: true });
        symlinkSync(outside, path.join(wikiSymDir, "projects"));

        await expect(readEntityIndex(wikiSymDir)).rejects.toThrow(/symlink/i);

        // 5c. Real mkfifo -> rejects immediately without hanging.
        const wikiFifo = path.join(base, "wiki-fifo");
        mkdirSync(path.join(wikiFifo, "topics"), { recursive: true });
        execFileSync("mkfifo", [path.join(wikiFifo, "topics", "hang.md")], {
          windowsHide: true,
        });
        const start = performance.now();
        await expect(readEntityIndex(wikiFifo)).rejects.toThrow(/special/i);
        expect(performance.now() - start).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang
      });
    });

    it("6. generateWikiCandidate refuses symlink parent on outputDirectory with 0 external directory deletion", async () => {
      const base = makeTempDir("sec-3765-s2-init-");
      const outsideParent = path.join(base, "outside-parent");
      const victimDir = path.join(outsideParent, "victim");
      mkdirSync(victimDir, { recursive: true });
      const preciousFile = path.join(victimDir, "precious.txt");
      writeFileSync(preciousFile, "EXTERNAL_VICTIM_DATA\n", "utf8");

      const symlinkParent = path.join(base, "symlink-parent");
      symlinkSync(outsideParent, symlinkParent);

      const inputsDir = path.join(base, "inputs");
      const existingDir = path.join(base, "existing");
      mkdirSync(inputsDir, { recursive: true });
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(inputsDir, "a.md"), "# A\n", "utf8");

      const failingRuntime: LlmWikiBackend = {
        id: "stub",
        generationKey: "stub",
        async generate() {
          throw new WikiCandidateValidationError([
            { code: "invalid_okf", page: "topics/a.md", detail: "bad" },
          ]);
        },
      };

      const sourceInput: WikiInput = {
        assetKey: "doc_1_v1",
        title: "a.md",
        contentPath: "a.md",
        contentSha256: "0".repeat(64),
        sourceUrl: "document://doc_1/versions/v1",
      };

      await assertZeroFdLeak(base, async () => {
        // 6a. Symlink parent on outputDirectory -> EXTERNAL_VICTIM_DIR_DELETED === false!
        await expect(
          generateWikiCandidate(failingRuntime, {
            mode: "initialize",
            generator: { tenantId: "t1", agentActorId: "a1" },
            inputsDirectory: inputsDir,
            existingOutputDirectory: existingDir,
            outputDirectory: path.join(symlinkParent, "victim"),
            changes: { added: [sourceInput], modified: [], removed: [] },
          }),
        ).rejects.toThrow(/symlink/i);

        expect(existsSync(victimDir)).toBe(true);
        expect(readFileSync(preciousFile, "utf8")).toBe(
          "EXTERNAL_VICTIM_DATA\n",
        );

        // 6b. outputDirectory itself is a symlink -> EXTERNAL_VICTIM_DIR_DELETED === false!
        const symlinkOutput = path.join(base, "symlink-output");
        symlinkSync(victimDir, symlinkOutput);
        await expect(
          generateWikiCandidate(failingRuntime, {
            mode: "initialize",
            generator: { tenantId: "t1", agentActorId: "a1" },
            inputsDirectory: inputsDir,
            existingOutputDirectory: existingDir,
            outputDirectory: symlinkOutput,
            changes: { added: [sourceInput], modified: [], removed: [] },
          }),
        ).rejects.toThrow(/symlink/i);

        expect(existsSync(victimDir)).toBe(true);
        expect(readFileSync(preciousFile, "utf8")).toBe(
          "EXTERNAL_VICTIM_DATA\n",
        );
      });
    });

    it("7. agent-wiki-backend and wiki-refresh-candidates reject symlink/hardlink/FIFO trees with 0 external mutation and 0 FD leaks", async () => {
      const base = makeTempDir("sec-3765-s2-backend-");
      const outside = path.join(base, "outside");
      mkdirSync(outside, { recursive: true });
      const secretFile = path.join(outside, "secret.md");
      writeFileSync(secretFile, "BACKEND_SECRET_PAYLOAD\n", "utf8");
      const victimDir = path.join(outside, "victim-out");
      mkdirSync(victimDir, { recursive: true });

      const modelCall = stubModelCall({
        chain: (_spec, body) =>
          body({
            signal: new AbortController().signal,
            call: async () => {
              throw new Error("should not reach model call");
            },
            text: async () => {
              throw new Error("unused");
            },
            workspace: async () => {
              throw new Error("unused");
            },
          }),
      });
      const backend = new AgentWikiBackend({ modelCall: () => modelCall });

      await assertZeroFdLeak(base, async () => {
        // 7a. AgentWikiBackend rejects hardlink inside existingOutputDirectory.
        const inputsDir = path.join(base, "inputs");
        const existingHl = path.join(base, "existing-hl");
        mkdirSync(inputsDir, { recursive: true });
        mkdirSync(path.join(existingHl, "topics"), { recursive: true });
        writeFileSync(path.join(inputsDir, "doc.md"), "# Doc\n");
        linkSync(secretFile, path.join(existingHl, "topics", "secret.md"));

        await expect(
          backend.generate({
            mode: "update",
            generator: { tenantId: "t1", agentActorId: "a1" },
            inputsDirectory: inputsDir,
            existingOutputDirectory: existingHl,
            outputDirectory: path.join(base, "out-1"),
            changes: {
              added: [
                {
                  assetKey: "doc_1_v1",
                  title: "doc.md",
                  contentPath: "doc.md",
                  contentSha256: "0".repeat(64),
                  sourceUrl: "document://doc_1/versions/v1",
                },
              ],
              modified: [],
              removed: [],
            },
          }),
        ).rejects.toThrow(/hard-linked/i);

        // 7b. AgentWikiBackend rejects real mkfifo in inputsDirectory without hanging.
        const inputsFifo = path.join(base, "inputs-fifo");
        const existingOk = path.join(base, "existing-ok");
        mkdirSync(inputsFifo, { recursive: true });
        mkdirSync(existingOk, { recursive: true });
        execFileSync("mkfifo", [path.join(inputsFifo, "hang.md")], {
          windowsHide: true,
        });
        const fifoStart = performance.now();
        await expect(
          backend.generate({
            mode: "initialize",
            generator: { tenantId: "t1", agentActorId: "a1" },
            inputsDirectory: inputsFifo,
            existingOutputDirectory: existingOk,
            outputDirectory: path.join(base, "out-2"),
            changes: {
              added: [
                {
                  assetKey: "doc_fifo_v1",
                  title: "hang.md",
                  contentPath: "hang.md",
                  contentSha256: "0".repeat(64),
                  sourceUrl: "document://doc_fifo/versions/v1",
                },
              ],
              modified: [],
              removed: [],
            },
          }),
        ).rejects.toThrow(/regular file/i);
        expect(performance.now() - fifoStart).toBeLessThan(200); // ratchet-ok: prove O_NONBLOCK FIFO rejection does not hang

        // 7c. WikiRefreshCandidateService refuses symlinked output file on generateMeetingSummary.
        const dataDir = path.join(base, "refresh-data");
        const maliciousRuntime: LlmWikiBackend = {
          id: "malicious",
          generationKey: "malicious",
          async generate(req) {
            mkdirSync(
              path.join(req.outputDirectory, "sessions", "2026-10-01"),
              {
                recursive: true,
              },
            );
            symlinkSync(
              secretFile,
              path.join(req.outputDirectory, "sessions", "2026-10-01", "s1.md"),
            );
            return { pageCount: 1, unsettled: [], deferred: [] };
          },
        };
        const service = new WikiRefreshCandidateService({
          dataDirectory: dataDir,
          runtime: maliciousRuntime,
        });
        await service.start();
        await expect(
          service.generateMeetingSummary({
            sessionId: "s1",
            roomId: "r1",
            date: "2026-10-01",
            title: "Sync",
            transcript: "Alice: Hello\n",
            representedHumanActorId: "h1",
            representedHumanDisplayName: "Alice",
            transcriptDocumentId: "doc_1",
            transcriptDocumentVersionId: "v1",
            generator: { tenantId: "t1", agentActorId: "a1" },
          }),
        ).rejects.toThrow(/symlink/i);

        // 7d. WikiRefreshCandidateService rejects symlinked dataDirectory cleanly.
        const symDataDir = path.join(base, "sym-data");
        symlinkSync(victimDir, symDataDir);
        const symService = new WikiRefreshCandidateService({
          dataDirectory: symDataDir,
          runtime: maliciousRuntime,
        });
        await expect(
          symService.generate("refresh_sym", {
            wiki_refresh_id: "refresh_sym",
            tenant_id: "t1",
            generator_agent_actor_id: "a1",
            mode: "initialize",
            base_pages: [],
            changes: {
              added: [makeBaseSource("doc_1", "v1", "# Hi\n")],
              modified: [],
              removed: [],
            },
          }),
        ).rejects.toThrow(/symlink/i);
        expect(readdirSync(victimDir)).toEqual([]);

        // 7e. Direct sync & async confined file helpers reject hardlinks & symlinks.
        const directDir = path.join(base, "direct");
        mkdirSync(directDir, { recursive: true });
        linkSync(secretFile, path.join(directDir, "hl.md"));
        symlinkSync(secretFile, path.join(directDir, "sym.md"));
        expect(() => readConfinedWikiFileSync(directDir, "hl.md")).toThrow(
          /hard-linked/i,
        );
        expect(() => readConfinedWikiFileSync(directDir, "sym.md")).toThrow(
          /symlink/i,
        );
        await expect(readConfinedWikiFile(directDir, "hl.md")).rejects.toThrow(
          /hard-linked/i,
        );
        await expect(
          writeConfinedWikiFile(directDir, "hl.md", "OVERWRITE"),
        ).rejects.toThrow(/hard-linked/i);
        expect(readFileSync(secretFile, "utf8")).toBe(
          "BACKEND_SECRET_PAYLOAD\n",
        );
      });
    });

    it.skipIf(process.platform !== "linux")(
      "8. Live Linux C renameat2(RENAME_EXCHANGE) directory-vs-symlink swap probes achieve 0 external writes/chmods/deletions/leaks and 0 FD leaks",
      async () => {
        const base = makeTempDir("sec-3765-s2-race-");
        const outside = path.join(base, "outside");
        const victimSub = path.join(outside, "victim-dir");
        mkdirSync(victimSub, { recursive: true });
        chmodSync(victimSub, 0o700);
        const victimFile = path.join(victimSub, "keep.md");
        const victimSentinel = "OUTSIDE_VICTIM_SENTINEL\n";
        writeFileSync(victimFile, victimSentinel, "utf8");
        chmodSync(victimFile, 0o600);

        const raceRoot = path.join(base, "race-root");
        const realChild = path.join(raceRoot, "slot");
        const altSym = path.join(raceRoot, "alt-sym");
        mkdirSync(path.join(realChild, "topics"), { recursive: true });
        writeFileSync(
          path.join(realChild, "safe.md"),
          "---\ntitle: Safe\n---\n# Safe\n",
          "utf8",
        );
        writeFileSync(
          path.join(realChild, "topics", "keep.md"),
          "SAFE_CANDIDATE\n",
          "utf8",
        );
        symlinkSync(victimSub, altSym);

        const raceInputs = path.join(base, "race-inputs");
        const raceExisting = path.join(base, "race-existing");
        mkdirSync(path.join(raceExisting, "topics"), { recursive: true });
        mkdirSync(raceInputs, { recursive: true });
        writeFileSync(path.join(raceInputs, "a.md"), "# A\n", "utf8");
        writeFileSync(
          path.join(raceExisting, "topics", "keep.md"),
          "SAFE_BASELINE\n",
          "utf8",
        );
        const victimChildDir = path.join(victimSub, "nested-victim");
        mkdirSync(victimChildDir, { recursive: true });
        const victimNestedFile = path.join(victimChildDir, "precious.txt");
        writeFileSync(victimNestedFile, "NESTED_VICTIM\n", "utf8");

        const failingRuntime: LlmWikiBackend = {
          id: "race-stub",
          generationKey: "race-stub",
          async generate() {
            throw new WikiCandidateValidationError([
              { code: "invalid_okf", page: "topics/a.md", detail: "bad" },
            ]);
          },
        };
        const raceInput: WikiInput = {
          assetKey: "doc_race_v1",
          title: "a.md",
          contentPath: "a.md",
          contentSha256: "0".repeat(64),
          sourceUrl: "document://doc_race/versions/v1",
        };

        const fdsBefore = countOpenFds();
        const rootFdsBefore = countOpenFdsUnder(base);
        const stopFile = path.join(base, "stop-swapper");
        const swapper = await startLinuxRenameExchangeSwapper(
          realChild,
          altSym,
          stopFile,
          50_000,
        );

        let flips: number;
        try {
          for (let round = 0; round < 35; round += 1) {
            await makeTreeWritable(realChild).catch(() => undefined);
            await synchronizeWikiIndexes(realChild).catch(() => undefined);
            await normalizeWikiCandidate(realChild).catch(() => undefined);
            await readEntityIndex(realChild).catch(() => undefined);
            await recoverOptionalWikiPages({
              directory: realChild,
              baselineDirectory: raceExisting,
              baseline: new Map([["topics/keep.md", "hash"]]),
              requiredTargets: [],
              issues: [
                { code: "invalid_okf", page: "topics/keep.md", detail: "bad" },
              ],
            }).catch(() => undefined);
            await generateWikiCandidate(failingRuntime, {
              mode: "initialize",
              generator: { tenantId: "t1", agentActorId: "a1" },
              inputsDirectory: raceInputs,
              existingOutputDirectory: raceExisting,
              outputDirectory: path.join(realChild, "nested-victim"),
              changes: { added: [raceInput], modified: [], removed: [] },
            }).catch(() => undefined);
            await writeConfinedWikiFile(
              realChild,
              "probe.md",
              "PROBE_CONTENT\n",
            ).catch(() => undefined);
            await copyConfinedDirTree(
              realChild,
              path.join(base, `copy-${String(round)}`),
            ).catch(() => undefined);
            await removeConfinedDirectory(
              path.join(realChild, "nested-victim"),
              { label: "Race remove probe" },
            ).catch(() => undefined);
          }
        } finally {
          flips = await swapper.stop();
        }

        expect(flips).toBeGreaterThanOrEqual(50_000);
        // Zero external chmods, overwrites, writes, deletions, or leaks!
        expect(lstatSync(victimSub).mode & 0o777).toBe(0o700);
        expect(lstatSync(victimFile).mode & 0o777).toBe(0o600);
        expect(readFileSync(victimFile, "utf8")).toBe(victimSentinel);
        expect(existsSync(victimChildDir)).toBe(true);
        expect(readFileSync(victimNestedFile, "utf8")).toBe("NESTED_VICTIM\n");
        expect(existsSync(path.join(victimSub, "index.md"))).toBe(false);
        expect(existsSync(path.join(victimSub, "probe.md"))).toBe(false);
        expect(readdirSync(victimSub).sort()).toEqual([
          "keep.md",
          "nested-victim",
        ]);

        // Zero FD leaks after intense concurrent renameat2 contention!
        expect(countOpenFdsUnder(base) - rootFdsBefore).toBe(0);
        expect(countOpenFds() - fdsBefore).toBe(0);
      },
      30_000,
    );
  },
);
