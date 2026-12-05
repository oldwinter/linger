import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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
    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith("GIT_")) {
        expect(["GIT_TERMINAL_PROMPT", "GIT_LITERAL_PATHSPECS"]).toContain(key);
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
});
