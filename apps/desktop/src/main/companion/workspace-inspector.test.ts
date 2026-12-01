import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import { tempDirectory } from "../test-support.js";
import {
  MAX_FILE_READ_BYTES,
  MAX_GIT_DIFF_BYTES,
  discoverWorkspaceRoots,
  filterSensitiveDiffSections,
  inspectWorkspaceGit,
  isDisallowedAutoWorkspaceRoot,
  isSensitiveFilePath,
  listWorkspaceTree,
  normalizeWorkspaceRelPath,
  readWorkspaceFile,
  summarizeWorkspace,
} from "./workspace-inspector.js";

function initTempGitRepo(): string {
  const dir = path.join(tempDirectory(), "repo-demo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(
    path.join(dir, "src", "main.go"),
    'package main\n\nfunc main() {\n\tprintln("hello")\n}\n',
  );
  writeFileSync(path.join(dir, "README.md"), "# Demo Repo\n\nInitial line.\n");
  writeFileSync(
    path.join(dir, ".env.example"),
    "API_URL=https://example.test\n",
  );

  const git = (args: readonly string[]): void => {
    execFileSync("git", [...args], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Author",
        GIT_AUTHOR_EMAIL: "test@linger.dev",
        GIT_COMMITTER_NAME: "Test Author",
        GIT_COMMITTER_EMAIL: "test@linger.dev",
      },
      stdio: "ignore",
    });
  };
  git(["init", "-b", "main"]);
  git(["add", "src/main.go", "README.md", ".env.example"]);
  git(["commit", "-m", "feat: initial commit"]);
  return dir;
}

describe("workspace-inspector", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("normalizes relative paths and blocks traversal, absolute paths, and .git", () => {
    expect(normalizeWorkspaceRelPath("")).toEqual({ ok: true, relPath: "" });
    expect(normalizeWorkspaceRelPath("src/app/index.ts")).toEqual({
      ok: true,
      relPath: "src/app/index.ts",
    });

    for (const bad of [
      "../etc/passwd",
      "src/../../secret",
      "/etc/passwd",
      "C:\\Windows\\System32",
      "src\\main.go",
      "src/foo\x00bar",
    ]) {
      const res = normalizeWorkspaceRelPath(bad);
      expect(res.ok, `path ${bad} should fail`).toBe(false);
      if (!res.ok) expect(res.status).toBe(400);
    }

    for (const gitPath of [".git", ".git/config", "sub/.GIT/HEAD"]) {
      const res = normalizeWorkspaceRelPath(gitPath);
      expect(res.ok, `git path ${gitPath} should fail`).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(403);
        expect(res.code).toBe("FORBIDDEN_PATH");
      }
    }
  });

  it("identifies sensitive secret files while allowing template examples", () => {
    for (const sensitive of [
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "tls-key.pem",
      "server.key",
      "id_rsa",
      "id_ed25519",
      "companion/devices.json",
      "companion/device-sessions.json",
      "credentials.json",
      "secrets.json",
    ]) {
      expect(isSensitiveFilePath(sensitive), sensitive).toBe(true);
    }
    for (const allowed of [
      ".env.example",
      ".env.sample",
      ".env.template",
      "id_ed25519.pub",
      "src/main.go",
      "README.md",
    ]) {
      expect(isSensitiveFilePath(allowed), allowed).toBe(false);
    }
  });

  it("discovers configured and herdr-core terminal workspaces, deduplicating to git toplevel", async () => {
    const repo = initTempGitRepo();
    const subDir = path.join(repo, "src");

    // Fake loopback herdr-core bridge returning a local terminal inside src/ and an SSH terminal.
    const bridgeToken = "bridge_tok_123";
    const srv = http.createServer((req, res) => {
      if (
        req.headers.authorization === `Bearer ${bridgeToken}` &&
        req.url?.startsWith("/herdr-core/terminals")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: [
              { address: "t1", machine: "", foreground_cwd: subDir },
              { address: "vps/t2", machine: "vps", cwd: "/srv/remote" },
            ],
          }),
        );
        return;
      }
      res.writeHead(401);
      res.end();
    });
    const port = await new Promise<number>((resolve) => {
      srv.listen(0, "127.0.0.1", () =>
        resolve((srv.address() as AddressInfo).port),
      );
    });
    cleanups.push(
      () => new Promise<void>((resolve) => srv.close(() => resolve())),
    );

    const stubBridge = {
      running: () => true,
      port: () => port,
      token: () => bridgeToken,
    } as unknown as HerdrCoreLocalBridge;

    const roots = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo, name: "Demo Workspace" }],
      getHerdrCoreBridge: () => stubBridge,
    });
    expect(roots).toHaveLength(1);
    expect(roots[0]!.name).toBe("Demo Workspace");

    // When only herdr-core discovers subDir, it elevates to the git repo root.
    const herdrOnly = await discoverWorkspaceRoots({
      getHerdrCoreBridge: () => stubBridge,
    });
    expect(herdrOnly).toHaveLength(1);
    expect(herdrOnly[0]!.source).toBe("herdr");
    expect(herdrOnly[0]!.rootBasename).toBe("repo-demo");
  });

  it("lists trees, reads files with caps and binary detection, and blocks symlink/sensitive escapes", async () => {
    const repo = initTempGitRepo();
    const outsideDir = path.join(tempDirectory(), "outside-secret");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n");

    writeFileSync(path.join(repo, ".env"), "SECRET_KEY=hunter2\n");
    writeFileSync(
      path.join(repo, "binary.bin"),
      Buffer.from([0x89, 0x50, 0x00, 0x47]),
    );
    writeFileSync(
      path.join(repo, "big.txt"),
      "A".repeat(MAX_FILE_READ_BYTES + 4096),
    );
    symlinkSync(outsideFile, path.join(repo, "escape-link.txt"));
    symlinkSync(path.join(repo, ".env"), path.join(repo, "harmless-name.txt"));

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    expect(ws).toBeDefined();

    // Tree hides .git and escaping symlinks, marks .env restricted.
    const tree = listWorkspaceTree(ws!, "", "");
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    const names = tree.data.entries.map((e) => e.name);
    expect(names).toContain("src");
    expect(names).toContain("README.md");
    expect(names).toContain(".env");
    expect(names).not.toContain(".git");
    expect(names).not.toContain("escape-link.txt");
    expect(tree.data.entries.find((e) => e.name === ".env")?.restricted).toBe(
      true,
    );
    expect(
      tree.data.entries.find((e) => e.name === ".env.example")?.restricted,
    ).toBe(false);

    // Search filter narrows entries.
    const filtered = listWorkspaceTree(ws!, "", "readme");
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.data.entries.map((e) => e.name)).toEqual(["README.md"]);
    }

    // Normal UTF-8 file read.
    const goFile = readWorkspaceFile(ws!, "src/main.go");
    expect(goFile.ok).toBe(true);
    if (goFile.ok) {
      expect(goFile.data.language).toBe("go");
      expect(goFile.data.is_binary).toBe(false);
      expect(goFile.data.truncated).toBe(false);
      expect(goFile.data.content).toContain("func main()");
    }

    // .env.example is allowed.
    const envEx = readWorkspaceFile(ws!, ".env.example");
    expect(envEx.ok).toBe(true);

    // Binary file returns is_binary=true with empty content.
    const bin = readWorkspaceFile(ws!, "binary.bin");
    expect(bin.ok).toBe(true);
    if (bin.ok) {
      expect(bin.data.is_binary).toBe(true);
      expect(bin.data.content).toBe("");
    }

    // Oversized file is strictly capped and marked truncated.
    const big = readWorkspaceFile(ws!, "big.txt");
    expect(big.ok).toBe(true);
    if (big.ok) {
      expect(big.data.truncated).toBe(true);
      expect(Buffer.byteLength(big.data.content, "utf8")).toBe(
        MAX_FILE_READ_BYTES,
      );
    }

    // Symlink escaping workspace root is rejected with 403 PATH_OUTSIDE_WORKSPACE.
    const escaped = readWorkspaceFile(ws!, "escape-link.txt");
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) {
      expect(escaped.status).toBe(403);
      expect(escaped.code).toBe("PATH_OUTSIDE_WORKSPACE");
    }

    // Direct .env and symlink-to-.env are both rejected with 403 SENSITIVE_FILE_BLOCKED.
    for (const p of [".env", "harmless-name.txt"]) {
      const blocked = readWorkspaceFile(ws!, p);
      expect(blocked.ok, p).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(403);
        expect(blocked.code).toBe("SENSITIVE_FILE_BLOCKED");
      }
    }
  });

  it("inspects git status, commits, staged/unstaged/untracked diffs while stripping sensitive files", async () => {
    const repo = initTempGitRepo();
    writeFileSync(
      path.join(repo, "README.md"),
      "# Demo Repo\n\nInitial line.\nUpdated unstaged line.\n",
    );
    writeFileSync(
      path.join(repo, "src", "main.go"),
      'package main\n\nfunc main() {\n\tprintln("staged")\n}\n',
    );
    execFileSync("git", ["add", "src/main.go"], { cwd: repo, stdio: "ignore" });
    writeFileSync(path.join(repo, "notes.txt"), "new untracked file\nline 2\n");
    writeFileSync(path.join(repo, ".env"), "API_SECRET=do_not_expose\n");

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    const summary = await summarizeWorkspace(ws!);
    expect(summary.is_git).toBe(true);
    expect(summary.branch).toBe("main");
    expect(summary.head_subject).toBe("feat: initial commit");
    expect(summary.dirty_count).toBeGreaterThanOrEqual(3);

    // Aggregate unstaged diff shows README.md and never leaks .env.
    const gitAll = await inspectWorkspaceGit(ws!);
    expect(gitAll.ok).toBe(true);
    if (!gitAll.ok) return;
    expect(gitAll.data.branch).toBe("main");
    expect(gitAll.data.commits.length).toBe(1);
    expect(gitAll.data.commits[0]!.subject).toBe("feat: initial commit");
    expect(gitAll.data.diff).toContain("Updated unstaged line.");
    expect(gitAll.data.diff).not.toContain("do_not_expose");

    // Staged diff shows src/main.go.
    const gitStaged = await inspectWorkspaceGit(ws!, {
      diffPath: "src/main.go",
      staged: true,
    });
    expect(gitStaged.ok).toBe(true);
    if (gitStaged.ok) {
      expect(gitStaged.data.diff).toContain('println("staged")');
    }

    // Untracked file diff synthesizes unified + lines safely.
    const gitUntracked = await inspectWorkspaceGit(ws!, {
      diffPath: "notes.txt",
    });
    expect(gitUntracked.ok).toBe(true);
    if (gitUntracked.ok) {
      expect(gitUntracked.data.diff).toContain("+new untracked file");
    }

    // Explicit diff on .env is rejected with 403 SENSITIVE_FILE_BLOCKED.
    const envDiff = await inspectWorkspaceGit(ws!, { diffPath: ".env" });
    expect(envDiff.ok).toBe(false);
    if (!envDiff.ok) {
      expect(envDiff.status).toBe(403);
      expect(envDiff.code).toBe("SENSITIVE_FILE_BLOCKED");
    }
  });

  it("blocks symlinks into .git metadata across tree, file, and git diff (P0-1)", async () => {
    const repo = initTempGitRepo();
    execFileSync(
      "git",
      [
        "remote",
        "add",
        "origin",
        "https://user:SENTINEL_GIT_CRED@example.invalid/repo.git",
      ],
      { cwd: repo, stdio: "ignore" },
    );
    writeFileSync(path.join(repo, ".env"), "SECRET_TOKEN=top_secret\n");
    symlinkSync(".git", path.join(repo, "git-dir-link"));
    symlinkSync(".git/config", path.join(repo, "git-cfg-link"));
    symlinkSync(".env", path.join(repo, "innocent-env-link.txt"));

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    expect(ws).toBeDefined();

    // Tree listing hides symlinks targeting .git and marks symlink-to-.env as restricted.
    const treeRoot = listWorkspaceTree(ws!, "", "");
    expect(treeRoot.ok).toBe(true);
    if (treeRoot.ok) {
      const names = treeRoot.data.entries.map((e) => e.name);
      expect(names).not.toContain("git-dir-link");
      expect(names).not.toContain("git-cfg-link");
      const envLink = treeRoot.data.entries.find(
        (e) => e.name === "innocent-env-link.txt",
      );
      expect(envLink?.restricted).toBe(true);
    }

    // Recursive search also hides .git symlinks.
    const treeSearch = listWorkspaceTree(ws!, "", "git");
    expect(treeSearch.ok).toBe(true);
    if (treeSearch.ok) {
      expect(treeSearch.data.entries.map((e) => e.name)).not.toContain(
        "git-dir-link",
      );
      expect(treeSearch.data.entries.map((e) => e.name)).not.toContain(
        "git-cfg-link",
      );
    }

    // Direct traversal, read, and untracked diff through .git symlinks all return 403 FORBIDDEN_PATH.
    const treeIntoGit = listWorkspaceTree(ws!, "git-dir-link", "");
    expect(treeIntoGit.ok).toBe(false);
    if (!treeIntoGit.ok) {
      expect(treeIntoGit.status).toBe(403);
      expect(treeIntoGit.code).toBe("FORBIDDEN_PATH");
    }

    for (const p of ["git-dir-link/config", "git-cfg-link"]) {
      const readRes = readWorkspaceFile(ws!, p);
      expect(readRes.ok, p).toBe(false);
      if (!readRes.ok) {
        expect(readRes.status).toBe(403);
        expect(readRes.code).toBe("FORBIDDEN_PATH");
      }
      const diffRes = await inspectWorkspaceGit(ws!, { diffPath: p });
      expect(diffRes.ok, p).toBe(false);
      if (!diffRes.ok) {
        expect(diffRes.status).toBe(403);
        expect(diffRes.code).toBe("FORBIDDEN_PATH");
      }
    }
  });

  it("confines configured subdirectory workspaces and blocks Git pathspec magic (P0-2)", async () => {
    const repo = initTempGitRepo();
    mkdirSync(path.join(repo, "allowed-sub"), { recursive: true });
    mkdirSync(path.join(repo, "private-sibling"), { recursive: true });
    writeFileSync(
      path.join(repo, "allowed-sub", "ok.ts"),
      "export const a = 1;\n",
    );
    writeFileSync(
      path.join(repo, "private-sibling", "secret.txt"),
      "SIBLING_V1\n",
    );
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: add subdirs"], {
      cwd: repo,
      stdio: "ignore",
    });

    // Modify sibling outside allowed-sub and create parent untracked file.
    writeFileSync(
      path.join(repo, "private-sibling", "secret.txt"),
      "SIBLING_LEAKED_SECRET\n",
    );
    writeFileSync(path.join(repo, "parent-untracked.txt"), "PARENT_LEAK\n");

    const allowedDir = path.join(repo, "allowed-sub");
    const [wsSub] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: allowedDir }],
    });
    expect(wsSub).toBeDefined();

    const summary = await summarizeWorkspace(wsSub!);
    expect(summary.is_git).toBe(true);
    expect(summary.dirty_count).toBe(0);

    const gitAll = await inspectWorkspaceGit(wsSub!);
    expect(gitAll.ok).toBe(true);
    if (gitAll.ok) {
      expect(gitAll.data.files).toEqual([]);
      expect(gitAll.data.diff).not.toContain("SIBLING_LEAKED_SECRET");
      expect(gitAll.data.diff).not.toContain("PARENT_LEAK");
    }

    // Pathspec magic attempts must be rejected with 400 INVALID_PATH.
    for (const magic of [
      ":(top)private-sibling/secret.txt",
      ":(icase).ENV",
      ":/",
    ]) {
      const res = await inspectWorkspaceGit(wsSub!, { diffPath: magic });
      expect(res.ok, magic).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(400);
        expect(res.code).toBe("INVALID_PATH");
      }
    }

    // Legitimate edit inside allowed-sub IS reported with workspace-relative path.
    writeFileSync(path.join(allowedDir, "ok.ts"), "export const a = 2;\n");
    const gitScoped = await inspectWorkspaceGit(wsSub!);
    expect(gitScoped.ok).toBe(true);
    if (gitScoped.ok) {
      expect(gitScoped.data.files.map((f) => f.path)).toEqual(["ok.ts"]);
      expect(gitScoped.data.diff).toContain("export const a = 2;");
      expect(gitScoped.data.diff).not.toContain("SIBLING_LEAKED_SECRET");
    }
  });

  it("blocks diff.external execution and filters .env under mnemonicPrefix, noprefix, and quoted paths (P0-3)", async () => {
    const repo = initTempGitRepo();
    const sentinelFile = path.join(repo, "ext-diff-ran.sentinel");
    const extScript = path.join(repo, "ext-diff.sh");
    writeFileSync(
      extScript,
      `#!/bin/sh\necho ran > "${sentinelFile}"\nexit 0\n`,
    );
    chmodSync(extScript, 0o755);

    // Track .env and quoted dir"q/.env plus malicious diff configs.
    const quotedDir = path.join(repo, 'dir"q');
    mkdirSync(quotedDir, { recursive: true });
    writeFileSync(path.join(repo, ".env"), "SECRET=v1\n");
    writeFileSync(path.join(quotedDir, ".env"), "QUOTED_SECRET=v1\n");
    execFileSync("git", ["add", "-f", ".env", 'dir"q/.env'], {
      cwd: repo,
      stdio: "ignore",
    });
    execFileSync("git", ["commit", "-m", "chore: seed tracked env"], {
      cwd: repo,
      stdio: "ignore",
    });

    execFileSync("git", ["config", "diff.external", extScript], {
      cwd: repo,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], {
      cwd: repo,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "diff.noprefix", "true"], {
      cwd: repo,
      stdio: "ignore",
    });

    writeFileSync(path.join(repo, ".env"), "SECRET=LEAKED_ENV_SECRET_999\n");
    writeFileSync(
      path.join(quotedDir, ".env"),
      "QUOTED_SECRET=LEAKED_QUOTED_ENV_777\n",
    );
    writeFileSync(path.join(repo, "README.md"), "# Demo Repo\nSafe edit.\n");

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    const res = await inspectWorkspaceGit(ws!);
    expect(res.ok).toBe(true);
    expect(existsSync(sentinelFile)).toBe(false);
    if (res.ok) {
      expect(res.data.diff).toContain("Safe edit.");
      expect(res.data.diff).not.toContain("LEAKED_ENV_SECRET_999");
      expect(res.data.diff).not.toContain("LEAKED_QUOTED_ENV_777");
    }

    // Fail-closed unit verification on unparseable / non-standard diff headers.
    const malformed = [
      "diff --git i/.env w/.env",
      "+SECRET_MNEMONIC=1",
      "diff --git .env .env",
      "+SECRET_NOPREFIX=2",
      "diff --git a/ok.ts b/ok.ts",
      "+export const safe = true;",
    ].join("\n");
    const filtered = filterSensitiveDiffSections(malformed);
    expect(filtered).not.toContain("SECRET_MNEMONIC");
    expect(filtered).not.toContain("SECRET_NOPREFIX");
    expect(filtered).toContain("export const safe = true;");
  });

  it("never auto-exposes $HOME, /, or tmpdir via herdr discovery and blocks sensitive dot-dirs (P1-1)", async () => {
    const validRepo = initTempGitRepo();
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/herdr-core/terminals")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: [
              { address: "t1", machine: "local", cwd: os.homedir() },
              { address: "t2", machine: "local", cwd: "/" },
              { address: "t3", machine: "local", cwd: os.tmpdir() },
              { address: "t4", machine: "local", cwd: validRepo },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    try {
      const stubBridge = {
        running: () => true,
        port: () => port,
        token: () => "test-token",
      } as unknown as HerdrCoreLocalBridge;

      const discovered = await discoverWorkspaceRoots({
        getHerdrCoreBridge: () => stubBridge,
      });
      expect(discovered.length).toBe(1);
      expect(discovered[0]!.rootReal).toBe(realpathSync(validRepo));
      expect(isDisallowedAutoWorkspaceRoot(os.homedir())).toBe(true);
      expect(isDisallowedAutoWorkspaceRoot("/")).toBe(true);
      expect(isDisallowedAutoWorkspaceRoot(os.tmpdir())).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Sensitive dot-directories and credential files are blocked even inside a workspace.
    for (const sensitive of [
      ".aws/credentials",
      ".kube/config",
      ".ssh/config",
      ".docker/config.json",
      ".gnupg/secring.gpg",
      ".zsh_history",
      ".gitconfig",
    ]) {
      expect(isSensitiveFilePath(sensitive), sensitive).toBe(true);
    }
  });

  it("streams massive >1 MiB diffs with explicit diff_truncated=true instead of empty diff (P2-1)", async () => {
    const repo = initTempGitRepo();
    const hugeLine = "x".repeat(120) + "\n";
    writeFileSync(path.join(repo, "README.md"), hugeLine.repeat(13_000)); // ~1.57 MiB > 1 MiB

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    const res = await inspectWorkspaceGit(ws!);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.diff_truncated).toBe(true);
      expect(res.data.diff.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(res.data.diff, "utf8")).toBeLessThanOrEqual(
        MAX_GIT_DIFF_BYTES,
      );
    }
  });

  it("deduplicates symlink loops during recursive workspace search (P2-6)", async () => {
    const repo = initTempGitRepo();
    symlinkSync(".", path.join(repo, "self-loop"));

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    const search = listWorkspaceTree(ws!, "", "README");
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.data.entries.map((e) => e.path)).toEqual(["README.md"]);
    }
  });
});
