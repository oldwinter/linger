import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreUxV3Service } from "./ux-v3.js";
import {
  UX_V3_GIT_EXEC_BASE,
  UX_V3_GIT_TIMEOUT_MS,
  assertSafeUxV3GitControlFiles,
} from "./ux-v3-git-guard.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "UX Tester",
      GIT_AUTHOR_EMAIL: "ux-tester@linger.dev",
      GIT_COMMITTER_NAME: "UX Tester",
      GIT_COMMITTER_EMAIL: "ux-tester@linger.dev",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main"]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  runSetupGit(repoDir, ["add", "README.md"]);
  runSetupGit(repoDir, ["commit", "-m", "initial"]);
  return realpathSync.native(repoDir);
}

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

describe("Issue #3461 P1-3: ux-v3 bounded git calls, FIFO pre-checks, and checkpoint lock liveness", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function makeTempDir(prefix = "linger-ux-fifo-3461-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it("configures bounded timeout and SIGKILL on all ux-v3 git exec options", () => {
    expect(UX_V3_GIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(UX_V3_GIT_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    expect(UX_V3_GIT_EXEC_BASE.timeout).toBe(UX_V3_GIT_TIMEOUT_MS);
    expect(UX_V3_GIT_EXEC_BASE.killSignal).toBe("SIGKILL");
    expect(UX_V3_GIT_EXEC_BASE.windowsHide).toBe(true);
  });

  it("fails fast on mkfifo .gitattributes (root + nested) and keeps #withCheckpointLock responsive for queued listRewindPoints", async () => {
    if (process.platform === "win32") return;
    const baseDir = makeTempDir("linger-3461-fifo-attrs-");
    const stateDir = path.join(baseDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    // 1. Root .gitattributes FIFO fails fast (< 1s) and releases #withCheckpointLock.
    const repoRoot = initRepo(path.join(baseDir, "repo-root-fifo"));
    expect(tryMkfifo(path.join(repoRoot, ".gitattributes"))).toBe(true);

    const t0 = Date.now();
    const cpPromise = ux.createCheckpoint(repoRoot, "term-1", "msg-1");
    const listPromise = ux.listRewindPoints(repoRoot, "term-1");

    await expect(cpPromise).rejects.toThrow(/gitattributes/iu);
    const listed = await listPromise;
    expect(listed).toEqual({ address: "term-1", points: [] });
    expect(Date.now() - t0).toBeLessThan(1_000);

    // 2. Nested sub/.gitattributes FIFO also fails fast (< 1s) and releases lock.
    const repoNested = initRepo(path.join(baseDir, "repo-nested-fifo"));
    const subDir = path.join(repoNested, "sub");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(path.join(subDir, "note.txt"), "hi\n");
    expect(tryMkfifo(path.join(subDir, ".gitattributes"))).toBe(true);

    const t1 = Date.now();
    const nestedCp = ux.createCheckpoint(repoNested, "term-2", "msg-2");
    const nestedList = ux.listRewindPoints(repoNested, "term-2");
    await expect(nestedCp).rejects.toThrow(/gitattributes/iu);
    expect(await nestedList).toEqual({ address: "term-2", points: [] });
    expect(Date.now() - t1).toBeLessThan(1_000);
  });

  it("fails fast on mkfifo .git/objects/info/alternates and .git/info/attributes in checkLanded and linked worktree commonDir", async () => {
    if (process.platform === "win32") return;
    const baseDir = makeTempDir("linger-3461-fifo-alt-");
    const stateDir = path.join(baseDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    // 1. mkfifo .git/objects/info/alternates fails fast (< 1s) on checkLanded.
    const repoAlt = initRepo(path.join(baseDir, "repo-alt-fifo"));
    runSetupGit(repoAlt, ["checkout", "-b", "feat/fifo"]);
    writeFileSync(path.join(repoAlt, "feature.txt"), "unmerged\n");
    runSetupGit(repoAlt, ["add", "feature.txt"]);
    runSetupGit(repoAlt, ["commit", "-m", "feat"]);
    runSetupGit(repoAlt, ["checkout", "main"]);

    const altDir = path.join(repoAlt, ".git", "objects", "info");
    mkdirSync(altDir, { recursive: true });
    expect(tryMkfifo(path.join(altDir, "alternates"))).toBe(true);

    const t0 = Date.now();
    await expect(ux.checkLanded(repoAlt, "feat/fifo", "main")).rejects.toThrow(
      /alternates/iu,
    );
    expect(Date.now() - t0).toBeLessThan(1_000);

    // 2. mkfifo .git/info/attributes fails fast (< 1s).
    const repoInfoAttr = initRepo(path.join(baseDir, "repo-info-attr-fifo"));
    const infoDir = path.join(repoInfoAttr, ".git", "info");
    mkdirSync(infoDir, { recursive: true });
    expect(tryMkfifo(path.join(infoDir, "attributes"))).toBe(true);

    const t1 = Date.now();
    await expect(
      ux.createCheckpoint(repoInfoAttr, "term-info", "msg-info"),
    ).rejects.toThrow(/attributes/iu);
    expect(Date.now() - t1).toBeLessThan(1_000);

    // 3. Verified linked worktree fails fast when commonDir's alternates or attributes is a FIFO.
    const mainRepo = initRepo(path.join(baseDir, "main-wt-fifo"));
    const linkedRaw = path.join(baseDir, "linked-wt-fifo");
    runSetupGit(mainRepo, ["worktree", "add", "-b", "feat/wt-fifo", linkedRaw]);
    const linkedDir = realpathSync.native(linkedRaw);

    const commonAltDir = path.join(mainRepo, ".git", "objects", "info");
    mkdirSync(commonAltDir, { recursive: true });
    const commonAlt = path.join(commonAltDir, "alternates");
    expect(tryMkfifo(commonAlt)).toBe(true);

    const t2 = Date.now();
    await expect(
      ux.checkLanded(linkedDir, "feat/wt-fifo", "main"),
    ).rejects.toThrow(/alternates/iu);
    await expect(assertSafeUxV3GitControlFiles(linkedDir)).rejects.toThrow(
      /alternates/iu,
    );
    expect(Date.now() - t2).toBeLessThan(1_000);

    rmSync(commonAlt, { force: true });
    const commonInfoDir = path.join(mainRepo, ".git", "info");
    mkdirSync(commonInfoDir, { recursive: true });
    expect(tryMkfifo(path.join(commonInfoDir, "attributes"))).toBe(true);

    const t3 = Date.now();
    await expect(
      ux.createCheckpoint(linkedDir, "term-wt", "msg-wt"),
    ).rejects.toThrow(/attributes/iu);
    expect(Date.now() - t3).toBeLessThan(1_000);
  });

  it("blocks symlink control files and hardlinked/symlinked/unconfined .git in ux-v3 while keeping benign checkpoints and checkLanded working", async () => {
    const baseDir = makeTempDir("linger-3461-ux-benign-");
    const stateDir = path.join(baseDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    // Benign normal repo with a regular .gitattributes file works end-to-end.
    const repo = initRepo(path.join(baseDir, "benign-repo"));
    writeFileSync(path.join(repo, ".gitattributes"), "*.md text\n", "utf8");
    runSetupGit(repo, ["add", ".gitattributes"]);
    runSetupGit(repo, ["commit", "-m", "add gitattributes"]);

    const cp1 = await ux.createCheckpoint(repo, "t-ok", "m-1", "first");
    expect(cp1.captured_file_count).toBeGreaterThanOrEqual(2);
    const list1 = await ux.listRewindPoints(repo, "t-ok");
    expect(list1.points).toHaveLength(1);
    expect(list1.points[0]?.id).toBe(cp1.id);

    writeFileSync(path.join(repo, "README.md"), "modified\n", "utf8");
    const preview = await ux.previewRewind(repo, "t-ok", "m-1");
    expect(preview?.affected_files).toBe(1);

    const landed = await ux.checkLanded(repo, "main", "main");
    expect(landed.landed).toBe(true);
    expect(landed.status).toBe("merged");

    // Symlinked .gitattributes fails fast.
    if (process.platform !== "win32") {
      const symRepo = initRepo(path.join(baseDir, "sym-attr-repo"));
      const outside = path.join(baseDir, "ext-attrs");
      writeFileSync(outside, "* text\n");
      symlinkSync(outside, path.join(symRepo, ".gitattributes"));
      await expect(
        ux.createCheckpoint(symRepo, "t-sym", "m-sym"),
      ).rejects.toThrow(/gitattributes/iu);
    }

    // Hardlinked .git file in hostile workspace is rejected by ux-v3.
    const linkedRaw = path.join(baseDir, "benign-linked-wt");
    runSetupGit(repo, ["worktree", "add", "-b", "feat/ok-wt", linkedRaw]);
    const linkedDir = realpathSync.native(linkedRaw);
    expect((await ux.checkLanded(linkedDir, "feat/ok-wt", "main")).landed).toBe(
      true,
    );
    const wtCp = await ux.createCheckpoint(linkedDir, "t-wt", "m-wt");
    expect(wtCp.captured_file_count).toBeGreaterThanOrEqual(2);

    const evilHl = path.join(baseDir, "evil-hl-ws");
    mkdirSync(evilHl, { recursive: true });
    linkSync(path.join(linkedDir, ".git"), path.join(evilHl, ".git"));
    await expect(ux.checkLanded(evilHl, "feat/ok-wt", "main")).rejects.toThrow(
      /not a valid git directory/iu,
    );
  });
});
