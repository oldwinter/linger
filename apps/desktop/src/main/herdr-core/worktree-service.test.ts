import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  buildWorktreeBranchName,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  HerdrCoreWorktreeService,
  validateWorktreeBranchName,
  validateWorktreeRefName,
} from "./worktree-service.js";

const tempDirs: string[] = [];

function createTempGitRepo(): string {
  const base = mkdtempSync(path.join(os.tmpdir(), "linger-desktop-wt-"));
  tempDirs.push(base);
  const repo = path.join(base, "demo-repo");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repo,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
  writeFileSync(path.join(repo, "README.md"), "# Demo\n", "utf8");
  writeFileSync(
    path.join(repo, "src", "index.ts"),
    "export const v = 1;\n",
    "utf8",
  );
  writeFileSync(path.join(repo, ".env"), "SECRET=top-secret\n", "utf8");
  execFileSync("git", ["add", "README.md", "src/index.ts", ".env"], {
    cwd: repo,
  });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
  return realpathSync(repo);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HerdrCoreWorktreeService", () => {
  it("validates branch and base_ref names against option injection and bad syntax", () => {
    expect(
      buildWorktreeBranchName("workitem_9a6d881d425a", "Fix Diff UI!"),
    ).toBe("linger/9a6d881d-fix-diff-ui");
    expect(validateWorktreeBranchName("linger/abc12345-ok")).toBeNull();
    expect(validateWorktreeBranchName("-rf")?.code).toBe("INVALID_BRANCH");
    expect(validateWorktreeBranchName("HEAD")?.code).toBe("INVALID_BRANCH");
    expect(validateWorktreeBranchName("a..b")?.code).toBe("INVALID_BRANCH");
    expect(validateWorktreeRefName("HEAD")).toBeNull();
    expect(validateWorktreeRefName("--exec=evil")?.code).toBe("INVALID_REF");
  });

  it("manages worktree lifecycle, hides sensitive files from diff, and blocks dirty removal without force", async () => {
    const repo = createTempGitRepo();
    const stateDir = path.join(path.dirname(repo), "wt-state");
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => ({
        number: 77,
        title: "Worktree Diff UI",
        url: "https://github.com/oldwinter/linger/pull/77",
        state: "OPEN",
        is_draft: false,
      }),
    });

    const created = await service.createWorktree({
      repo_path: repo,
      task_id: "workitem_abcdef12",
      slug: "step-in",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.branch).toBe("linger/abcdef12-step-in");
    expect(created.data.managed).toBe(true);

    writeFileSync(
      path.join(created.data.path, "src", "index.ts"),
      "export const v = 2;\n",
      "utf8",
    );
    writeFileSync(
      path.join(created.data.path, ".env"),
      "SECRET=new-leaked-secret\n",
      "utf8",
    );

    const status = await service.inspectStatus(created.data.path, {
      includePr: true,
    });
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.data.is_git).toBe(true);
    expect(status.data.pr?.number).toBe(77);
    expect(status.data.diff).toContain("export const v = 2;");
    expect(status.data.diff).not.toContain("new-leaked-secret");

    // Sensitive file read is blocked; normal source file read succeeds.
    const secretRead = service.inspectFile(created.data.path, ".env");
    expect(secretRead.ok).toBe(false);
    if (!secretRead.ok) expect(secretRead.code).toBe("SENSITIVE_FILE_BLOCKED");

    const okRead = service.inspectFile(created.data.path, "src/index.ts");
    expect(okRead.ok).toBe(true);
    if (okRead.ok) expect(okRead.data.content).toContain("export const v = 2;");

    // Dirty removal refused without force.
    const dirtyRm = await service.removeWorktree({
      path: created.data.path,
      force: false,
    });
    expect(dirtyRm.ok).toBe(false);
    if (!dirtyRm.ok) expect(dirtyRm.code).toBe("WORKTREE_DIRTY");

    // Main repo removal always refused.
    const mainRm = await service.removeWorktree({ path: repo, force: true });
    expect(mainRm.ok).toBe(false);
    if (!mainRm.ok) expect(mainRm.code).toBe("MAIN_WORKTREE_PROTECTED");

    // Force removal succeeds.
    const forceRm = await service.removeWorktree({
      path: created.data.path,
      force: true,
      delete_branch: true,
    });
    expect(forceRm.ok).toBe(true);
  });

  it("enforces strict app allowlist and verified workspace root confinement in openInApp", async () => {
    const repo = createTempGitRepo();
    const stateDir = path.join(path.dirname(repo), "wt-state");
    const openPath = vi.fn(async () => "");
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir,
      platform: "darwin",
      openPath,
      runAppCommand,
      getAllowedOpenRoots: async () => [repo],
    });

    // Reject disallowed app name.
    const badApp = await service.openInApp({
      path: repo,
      app: "terminal" as unknown as "vscode",
    });
    expect(badApp).toMatchObject({ ok: false, code: "UNSUPPORTED_APP" });

    // Reject unverified directory outside allowed roots.
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "linger-outside-"));
    tempDirs.push(outsideDir);
    const outsideRes = await service.openInApp({
      path: outsideDir,
      app: "vscode",
    });
    expect(outsideRes).toMatchObject({ ok: false, code: "PATH_NOT_ALLOWED" });

    // Reject macOS .app bundle inside repo so bundles are never executed.
    const fakeBundle = path.join(repo, "Evil.app");
    mkdirSync(fakeBundle, { recursive: true });
    const bundleRes = await service.openInApp({
      path: fakeBundle,
      app: "finder",
    });
    expect(bundleRes).toMatchObject({ ok: false, code: "PATH_NOT_ALLOWED" });

    // Allow verified repo in Finder, VS Code, and Cursor with exact non-shell argv.
    expect(await service.openInApp({ path: repo, app: "finder" })).toEqual({
      ok: true,
    });
    expect(openPath).toHaveBeenCalledWith(repo);

    expect(await service.openInApp({ path: repo, app: "vscode" })).toEqual({
      ok: true,
    });
    expect(runAppCommand).toHaveBeenCalledWith("open", [
      "-a",
      "Visual Studio Code",
      "--",
      repo,
    ]);

    expect(await service.openInApp({ path: repo, app: "cursor" })).toEqual({
      ok: true,
    });
    expect(runAppCommand).toHaveBeenCalledWith("open", [
      "-a",
      "Cursor",
      "--",
      repo,
    ]);
  });

  it("exposes worktree inspection and lifecycle endpoints over HerdrCoreLocalBridge", async () => {
    const repo = createTempGitRepo();
    const stateDir = path.join(path.dirname(repo), "wt-state");
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: service,
    });
    const port = await bridge.start();
    const headers = {
      authorization: `Bearer ${bridge.token()}`,
      "content-type": "application/json",
    };

    try {
      const createResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ repo_path: repo, slug: "bridge-test" }),
        },
      );
      expect(createResp.status).toBe(201);
      const createdJson = (await createResp.json()) as {
        worktree: { path: string; branch: string };
      };
      expect(createdJson.worktree.branch).toContain("bridge-test");

      const statusResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(createdJson.worktree.path)}`,
        { headers },
      );
      expect(statusResp.status).toBe(200);
      const statusJson = (await statusResp.json()) as {
        is_git: boolean;
        branch: string;
      };
      expect(statusJson.is_git).toBe(true);
      expect(statusJson.branch).toBe(createdJson.worktree.branch);

      const treeResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/tree?path=${encodeURIComponent(createdJson.worktree.path)}`,
        { headers },
      );
      expect(treeResp.status).toBe(200);
      const treeJson = (await treeResp.json()) as {
        entries: readonly { path: string }[];
      };
      expect(treeJson.entries.some((e) => e.path === "README.md")).toBe(true);

      const rmResp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/remove`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            path: createdJson.worktree.path,
            delete_branch: true,
          }),
        },
      );
      expect(rmResp.status).toBe(200);
    } finally {
      await bridge.stop();
    }
  });

  it("hardens Git prefix args and strips inherited GIT_* env vars (F-09 parity)", () => {
    const posixArgs = hardenedGitPrefixArgs("darwin");
    expect(posixArgs).toContain("core.hooksPath=/dev/null");
    expect(posixArgs).toContain("protocol.ext.allow=never");
    expect(posixArgs).toContain("core.fsmonitor=false");
    expect(posixArgs).toContain("submodule.recurse=false");
    expect(posixArgs).toContain("credential.helper=");

    const winArgs = hardenedGitPrefixArgs("win32");
    expect(winArgs).toContain("core.hooksPath=NUL");
    expect(winArgs).toContain("protocol.ext.allow=never");

    const env = hardenedGitEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      GIT_DIR: "/evil/.git",
      GIT_WORK_TREE: "/evil",
      GIT_COMMON_DIR: "/evil/common",
      GIT_INDEX_FILE: "/evil/index",
      GIT_SSH_COMMAND: "touch /tmp/pwn",
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil/hooks'",
      GIT_CONFIG_COUNT: "1",
      git_external_diff: "/evil/diff",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/tmp/home");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_LITERAL_PATHSPECS).toBe("1");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("");
    expect(env.GCM_INTERACTIVE).toBe("never");
    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith("GIT_")) {
        expect([
          "GIT_TERMINAL_PROMPT",
          "GIT_LITERAL_PATHSPECS",
          "GIT_NO_LAZY_FETCH",
          "GIT_ALLOW_PROTOCOL",
        ]).toContain(key);
      }
    }
  });

  it("blocks repository git hooks during worktree creation and fails closed on dirty check errors", async () => {
    const repo = createTempGitRepo();
    const stateDir = path.join(path.dirname(repo), "wt-state");
    const hookMarker = path.join(path.dirname(repo), "hook-ran.txt");
    const customHooksDir = path.join(repo, ".evil-hooks");
    mkdirSync(customHooksDir, { recursive: true });
    const hookScript = path.join(customHooksDir, "post-checkout");
    writeFileSync(
      hookScript,
      `#!/bin/sh\necho pwned > ${JSON.stringify(hookMarker)}\n`,
      "utf8",
    );
    chmodSync(hookScript, 0o755);
    execFileSync("git", ["config", "core.hooksPath", customHooksDir], {
      cwd: repo,
    });

    const service = new HerdrCoreWorktreeService({
      stateDir,
      env: {
        ...process.env,
        GIT_SSH_COMMAND: "false",
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor=true'",
      },
      detectPr: async () => null,
    });

    const created = await service.createWorktree({
      repo_path: repo,
      task_id: "workitem_f09check",
      slug: "no-hooks",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(existsSync(hookMarker)).toBe(false);

    // Corrupt the worktree's .git file so git status fails; non-force removal MUST fail closed.
    writeFileSync(
      path.join(created.data.path, ".git"),
      "gitdir: /nonexistent/invalid/gitdir\n",
      "utf8",
    );
    const failedCleanCheck = await service.removeWorktree({
      repo_path: repo,
      path: created.data.path,
      force: false,
    });
    expect(failedCleanCheck.ok).toBe(false);
    if (!failedCleanCheck.ok) {
      expect(failedCleanCheck.code).toBe("GIT_FAILED");
      expect(failedCleanCheck.status).toBe(500);
    }
    expect(existsSync(created.data.path)).toBe(true);
  });

  it("blocks symlinked worktree_root bypass before mkdirSync, Windows UNC paths, and broad openInApp roots", async () => {
    const repo = createTempGitRepo();
    const base = path.dirname(repo);
    const stateDir = path.join(base, "wt-state");

    // 1. Symlinked ancestor pointing to a sensitive `.ssh` directory with a nonexistent child
    //    MUST be blocked BEFORE mkdirSync creates any directory inside `.ssh`.
    if (process.platform !== "win32") {
      const fakeSsh = path.join(base, ".ssh");
      mkdirSync(fakeSsh, { recursive: true });
      const symlinkDir = path.join(base, "innocent-link");
      symlinkSync(fakeSsh, symlinkDir);
      const nestedInsideSsh = path.join(fakeSsh, "escaped-wt");

      const service = new HerdrCoreWorktreeService({
        stateDir,
        detectPr: async () => null,
      });
      const res = await service.createWorktree({
        repo_path: repo,
        worktree_root: path.join(symlinkDir, "escaped-wt"),
        slug: "escape-attempt",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(403);
        expect(res.code).toBe("SENSITIVE_FILE_BLOCKED");
      }
      expect(existsSync(nestedInsideSsh)).toBe(false);
    }

    // 2. Windows UNC and device namespace paths MUST be rejected across all worktree APIs.
    const winService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      detectPr: async () => null,
    });
    for (const badWinPath of [
      "\\\\attacker.example\\share\\repo",
      "\\\\.\\PhysicalDrive0",
      "\\\\?\\UNC\\attacker.example\\share",
      "C:\\Users\\Alice\\repo\n--evil",
    ]) {
      const createRes = await winService.createWorktree({
        repo_path: badWinPath,
      });
      expect(createRes.ok).toBe(false);
      if (!createRes.ok) expect(createRes.code).toBe("INVALID_PATH");

      const treeRes = await winService.inspectTree(badWinPath);
      expect(treeRes.ok).toBe(false);
      if (!treeRes.ok) expect(treeRes.code).toBe("INVALID_PATH");

      const openRes = await winService.openInApp({
        path: badWinPath,
        app: "vscode",
      });
      expect(openRes.ok).toBe(false);
      if (!openRes.ok) expect(openRes.code).toBe("INVALID_PATH");
    }

    // 3. Broad disallowed roots (e.g. a local terminal sitting in $HOME or os.tmpdir())
    //    MUST NOT authorize openInApp for unrelated folders; macOS bundle extensions are blocked.
    const unrelatedDir = mkdtempSync(path.join(os.tmpdir(), "linger-unauth-"));
    tempDirs.push(unrelatedDir);
    const openPath = vi.fn(async () => "");
    const runAppCommand = vi.fn(async () => undefined);
    const scopedService = new HerdrCoreWorktreeService({
      stateDir,
      platform: process.platform,
      openPath,
      runAppCommand,
      getAllowedOpenRoots: async () => [os.homedir(), os.tmpdir(), "/", repo],
    });
    const escalated = await scopedService.openInApp({
      path: unrelatedDir,
      app: "finder",
    });
    expect(escalated).toMatchObject({ ok: false, code: "PATH_NOT_ALLOWED" });
    expect(openPath).not.toHaveBeenCalled();

    for (const bundleName of ["Evil.workflow", "Evil.pkg", "Evil.prefpane"]) {
      const bundleDir = path.join(repo, bundleName);
      mkdirSync(bundleDir, { recursive: true });
      const bundleRes = await scopedService.openInApp({
        path: bundleDir,
        app: "finder",
      });
      expect(bundleRes).toMatchObject({ ok: false, code: "PATH_NOT_ALLOWED" });
    }
  });

  it("hardens inspectFile against FIFOs, symlink escapes, UTF-8 truncation boundaries, and symlinked ledgers", async () => {
    const repo = createTempGitRepo();
    const base = path.dirname(repo);
    const stateDir = path.join(base, "wt-state");
    const service = new HerdrCoreWorktreeService({
      stateDir,
      detectPr: async () => null,
    });

    // 1. UTF-8 truncation at maxBytes boundary does not emit broken surrogate/replacement chars.
    const emojiLine = "😀".repeat(600); // 2400 bytes of 4-byte UTF-8 chars
    writeFileSync(path.join(repo, "emoji.txt"), emojiLine, "utf8");
    const truncRes = service.inspectFile(repo, "emoji.txt", 1025);
    expect(truncRes.ok).toBe(true);
    if (truncRes.ok) {
      expect(truncRes.data.truncated).toBe(true);
      expect(truncRes.data.content).not.toContain("\uFFFD");
      expect(
        Buffer.byteLength(truncRes.data.content, "utf8"),
      ).toBeLessThanOrEqual(1025);
    }

    // 2. Directory path returns NOT_A_FILE.
    const dirRead = service.inspectFile(repo, "src");
    expect(dirRead.ok).toBe(false);
    if (!dirRead.ok) expect(dirRead.code).toBe("NOT_A_FILE");

    if (process.platform !== "win32") {
      // 3. Symlink escaping workspace root and symlink pointing to `.env` are rejected.
      const outsideSecret = path.join(base, "outside-secret.txt");
      writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE", "utf8");
      symlinkSync(outsideSecret, path.join(repo, "escape.txt"));
      const escapeRes = service.inspectFile(repo, "escape.txt");
      expect(escapeRes.ok).toBe(false);
      if (!escapeRes.ok) expect(escapeRes.code).toBe("PATH_OUTSIDE_WORKSPACE");

      symlinkSync(path.join(repo, ".env"), path.join(repo, "env-alias.txt"));
      const aliasRes = service.inspectFile(repo, "env-alias.txt");
      expect(aliasRes.ok).toBe(false);
      if (!aliasRes.ok) expect(aliasRes.code).toBe("SENSITIVE_FILE_BLOCKED");

      // 4. Named pipe (FIFO) MUST return 400 NOT_A_FILE immediately without hanging.
      const fifoPath = path.join(repo, "blocking.fifo");
      execFileSync("mkfifo", [fifoPath]);
      const fifoRes = service.inspectFile(repo, "blocking.fifo");
      expect(fifoRes.ok).toBe(false);
      if (!fifoRes.ok) {
        expect(fifoRes.status).toBe(400);
        expect(fifoRes.code).toBe("NOT_A_FILE");
      }

      // 5. Symlinked ledger file worktrees.json is never followed/overwritten.
      mkdirSync(stateDir, { recursive: true });
      const victimFile = path.join(base, "victim.json");
      writeFileSync(victimFile, "ORIGINAL_CONTENT", "utf8");
      symlinkSync(victimFile, path.join(stateDir, "worktrees.json"));
      const wt = await service.createWorktree({
        repo_path: repo,
        slug: "ledger-safe",
      });
      expect(wt.ok).toBe(true);
      expect(execFileSync("cat", [victimFile], { encoding: "utf8" })).toBe(
        "ORIGINAL_CONTENT",
      );
    }

    // 6. pruneWorktrees(subdir) removes deleted worktree entries matching the repo main root.
    const pruneStateDir = path.join(base, "wt-prune-state");
    const pruneService = new HerdrCoreWorktreeService({
      stateDir: pruneStateDir,
      detectPr: async () => null,
    });
    const created = await pruneService.createWorktree({
      repo_path: repo,
      slug: "to-prune",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    rmSync(created.data.path, { recursive: true, force: true });
    const pruned = await pruneService.pruneWorktrees(path.join(repo, "src"));
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.data.removed_paths).toContain(created.data.path);
    }
  });
});
