import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Reftable Tester",
      GIT_AUTHOR_EMAIL: "reftable@linger.dev",
      GIT_COMMITTER_NAME: "Reftable Tester",
      GIT_COMMITTER_EMAIL: "reftable@linger.dev",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initReftableRepo(
  baseDir: string,
  name: string,
  defaultBranch = "main",
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "--ref-format=reftable", "-b", defaultBranch]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(repoDir, "README.md"), "# reftable\n", "utf8");
  runSetupGit(repoDir, ["add", "README.md"]);
  runSetupGit(repoDir, ["commit", "-m", "feat: initial"]);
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

describe("Issue #3682 P1-4: GET /herdr-core/landed on real Git 2.54.0 Reftable repositories", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-ux-reftable-3682-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startBridge(baseDir: string) {
    const stateDir = path.join(baseDir, `state-${cleanups.length}`);
    mkdirSync(stateDir, { recursive: true });
    const worktreeService = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({
      worktreeService,
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { Authorization: `Bearer ${bridge.token()}` };
    return { port, headers };
  }

  it("returns HTTP 200 with accurate landed/unlanded/squashed status for Reftable main repo, linked worktree, detached HEAD, and master-only default branch", async () => {
    const baseDir = makeTempDir();
    const { port, headers } = await startBridge(baseDir);

    const rtRepo = initReftableRepo(baseDir, "benign-reftable", "main");
    expect(
      existsSync(path.join(rtRepo, ".git", "reftable", "tables.list")),
    ).toBe(true);
    const mainOid1 = runSetupGit(rtRepo, ["rev-parse", "main"]).trim();

    // Branch 1: feat/merged (merged into main)
    runSetupGit(rtRepo, ["checkout", "-b", "feat/merged"]);
    writeFileSync(path.join(rtRepo, "merged.txt"), "merged\n", "utf8");
    runSetupGit(rtRepo, ["add", "merged.txt"]);
    runSetupGit(rtRepo, ["commit", "-m", "feat: merged work"]);
    const mergedOid = runSetupGit(rtRepo, ["rev-parse", "HEAD"]).trim();
    runSetupGit(rtRepo, ["checkout", "main"]);
    runSetupGit(rtRepo, ["merge", "--ff-only", "feat/merged"]);

    // Branch 2: feat/squashed (squash-merged onto main)
    runSetupGit(rtRepo, ["checkout", "-b", "feat/squashed"]);
    writeFileSync(path.join(rtRepo, "squashed.txt"), "squashed\n", "utf8");
    runSetupGit(rtRepo, ["add", "squashed.txt"]);
    runSetupGit(rtRepo, ["commit", "-m", "feat: squashed work"]);
    const squashedOid = runSetupGit(rtRepo, ["rev-parse", "HEAD"]).trim();
    runSetupGit(rtRepo, ["checkout", "main"]);
    runSetupGit(rtRepo, ["merge", "--squash", "feat/squashed"]);
    runSetupGit(rtRepo, ["commit", "-m", "feat: squash commit"]);
    const mainFinalOid = runSetupGit(rtRepo, ["rev-parse", "main"]).trim();
    expect(mainFinalOid).not.toBe(mainOid1);

    // Branch 3: feat/unmerged (unmerged commit ahead of main)
    runSetupGit(rtRepo, ["checkout", "-b", "feat/unmerged"]);
    writeFileSync(path.join(rtRepo, "unmerged.txt"), "unmerged\n", "utf8");
    runSetupGit(rtRepo, ["add", "unmerged.txt"]);
    runSetupGit(rtRepo, ["commit", "-m", "feat: unmerged work"]);
    const unmergedOid = runSetupGit(rtRepo, ["rev-parse", "HEAD"]).trim();

    // 1. GET /herdr-core/landed?cwd=<reftable> (implicit HEAD=feat/unmerged, base=main) -> HTTP 200
    const implicitRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(rtRepo)}`,
      { headers },
    );
    expect(implicitRes.status).toBe(200);
    expect(await implicitRes.json()).toMatchObject({
      repo_root: rtRepo,
      branch: "feat/unmerged",
      base: "main",
      branch_oid: unmergedOid,
      base_oid: mainFinalOid,
      landed: false,
      status: "not_landed",
    });

    // 2. GET /herdr-core/landed?cwd=<reftable>&branch=feat/merged&base=main -> HTTP 200 merged
    const mergedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(rtRepo)}&branch=${encodeURIComponent("feat/merged")}&base=main`,
      { headers },
    );
    expect(mergedRes.status).toBe(200);
    expect(await mergedRes.json()).toMatchObject({
      branch: "feat/merged",
      base: "main",
      branch_oid: mergedOid,
      base_oid: mainFinalOid,
      landed: true,
      status: "merged",
    });

    // 3. GET /herdr-core/landed?cwd=<reftable>&branch=feat/squashed&base=main -> HTTP 200 squashed
    const squashedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(rtRepo)}&branch=${encodeURIComponent("feat/squashed")}&base=main`,
      { headers },
    );
    expect(squashedRes.status).toBe(200);
    expect(await squashedRes.json()).toMatchObject({
      branch: "feat/squashed",
      base: "main",
      branch_oid: squashedOid,
      base_oid: mainFinalOid,
      landed: true,
      status: "squashed",
    });

    // 4. Linked worktree of the Reftable repo -> HTTP 200 (both implicit HEAD and explicit branch/base)
    const wtRaw = path.join(baseDir, "reftable-linked-wt");
    runSetupGit(rtRepo, ["worktree", "add", "-b", "feat/wt-rt", wtRaw, "main"]);
    const wtDir = realpathSync.native(wtRaw);
    const wtRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(wtDir)}`,
      { headers },
    );
    expect(wtRes.status).toBe(200);
    expect(await wtRes.json()).toMatchObject({
      repo_root: wtDir,
      branch: "feat/wt-rt",
      base: "main",
      branch_oid: mainFinalOid,
      base_oid: mainFinalOid,
      landed: true,
      status: "merged",
    });

    writeFileSync(path.join(wtDir, "wt-only.txt"), "wt work\n", "utf8");
    runSetupGit(wtDir, ["add", "wt-only.txt"]);
    runSetupGit(wtDir, ["commit", "-m", "feat: wt commit"]);
    const wtNewOid = runSetupGit(wtDir, ["rev-parse", "HEAD"]).trim();
    const wtUnmergedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(wtDir)}&branch=${encodeURIComponent("feat/wt-rt")}&base=main`,
      { headers },
    );
    expect(wtUnmergedRes.status).toBe(200);
    expect(await wtUnmergedRes.json()).toMatchObject({
      branch: "feat/wt-rt",
      base: "main",
      branch_oid: wtNewOid,
      base_oid: mainFinalOid,
      landed: false,
      status: "not_landed",
    });

    // 5. Detached HEAD on Reftable repo -> HTTP 200 matching files-backend semantics (branch === commit OID)
    runSetupGit(wtDir, ["checkout", "--detach", "HEAD"]);
    const detachedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(wtDir)}`,
      { headers },
    );
    expect(detachedRes.status).toBe(200);
    expect(await detachedRes.json()).toMatchObject({
      branch: wtNewOid,
      base: "main",
      branch_oid: wtNewOid,
      base_oid: mainFinalOid,
      landed: false,
      status: "not_landed",
    });

    // 6. Reftable repo using master as default branch -> HTTP 200 auto-detects base=master
    const masterRepo = initReftableRepo(baseDir, "master-reftable", "master");
    const masterOid = runSetupGit(masterRepo, ["rev-parse", "master"]).trim();
    const masterRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(masterRepo)}`,
      { headers },
    );
    expect(masterRes.status).toBe(200);
    expect(await masterRes.json()).toMatchObject({
      branch: "master",
      base: "master",
      branch_oid: masterOid,
      base_oid: masterOid,
      landed: true,
      status: "merged",
    });
  });

  it("enforces fail-closed security guards on GET /herdr-core/landed for Reftable repos (invalid ref names, tables.list traversal, and nested .gitignore hardlink/FIFO)", async () => {
    const baseDir = makeTempDir("linger-ux-reftable-sec-");
    const { port, headers } = await startBridge(baseDir);

    const benignRt = initReftableRepo(baseDir, "sec-benign-rt", "main");

    // 1. Invalid / option-injection ref names rejected with HTTP 400 before git execution.
    for (const badRef of [
      "--all",
      "--help",
      "refs/heads/.invalid",
      "HEAD~1",
      "main:README.md",
    ]) {
      const res = await fetch(
        `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(benignRt)}&branch=${encodeURIComponent(badRef)}&base=main`,
        { headers },
      );
      expect(res.status, `bad ref ${badRef}`).toBe(400);
    }

    // 2. Hostile Reftable tables.list ../ traversal fails closed fast with HTTP 400 and zero leak.
    const victimRt = initReftableRepo(baseDir, "sec-victim-rt", "main");
    const secretBranch = "victim-landed-secret-3682";
    runSetupGit(victimRt, ["branch", secretBranch]);
    const victimRef = readdirSync(path.join(victimRt, ".git", "reftable")).find(
      (n) => n.endsWith(".ref"),
    )!;

    const hostileRt = initReftableRepo(baseDir, "sec-hostile-rt", "main");
    writeFileSync(
      path.join(hostileRt, ".git", "reftable", "tables.list"),
      `../../../sec-victim-rt/.git/reftable/${victimRef}\n`,
    );
    const t0 = Date.now();
    const travRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(hostileRt)}`,
      { headers },
    );
    expect(travRes.status).toBe(400);
    expect(await travRes.text()).not.toContain(secretBranch);
    expect(Date.now() - t0).toBeLessThan(500);

    // 3. Nested sub/.gitignore hardlink and FIFO on Reftable repo fail closed fast with HTTP 400.
    const extFile = path.join(baseDir, "ext-ignore-source.txt");
    writeFileSync(extFile, "*.secret\n");
    const hlRt = initReftableRepo(baseDir, "sec-hl-ignore-rt", "main");
    mkdirSync(path.join(hlRt, "sub"), { recursive: true });
    linkSync(extFile, path.join(hlRt, "sub", ".gitignore"));
    const t1 = Date.now();
    const hlRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(hlRt)}`,
      { headers },
    );
    expect(hlRes.status).toBe(400);
    expect(Date.now() - t1).toBeLessThan(500);

    if (process.platform !== "win32") {
      const fifoRt = initReftableRepo(baseDir, "sec-fifo-ignore-rt", "main");
      mkdirSync(path.join(fifoRt, "sub"), { recursive: true });
      expect(tryMkfifo(path.join(fifoRt, "sub", ".gitignore"))).toBe(true);
      const t2 = Date.now();
      const fifoRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(fifoRt)}`,
        { headers },
      );
      expect(fifoRes.status).toBe(400);
      expect(Date.now() - t2).toBeLessThan(500);
    }
  });
});
