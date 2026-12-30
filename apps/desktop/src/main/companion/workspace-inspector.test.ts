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
  parseCombinedDiffHeaderPath,
  readWorkspaceFile,
  summarizeWorkspace,
  workspaceIdForRealPath,
} from "./workspace-inspector.js";

function runTestGit(cwd: string, args: readonly string[]): void {
  execFileSync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@linger.dev",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@linger.dev",
    },
    stdio: "ignore",
  });
}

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

  runTestGit(dir, ["init", "-b", "main"]);
  runTestGit(dir, ["add", "src/main.go", "README.md", ".env.example"]);
  runTestGit(dir, ["commit", "-m", "feat: initial commit"]);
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
    const tree = await listWorkspaceTree(ws!, "", "");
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
    const filtered = await listWorkspaceTree(ws!, "", "readme");
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.data.entries.map((e) => e.name)).toEqual(["README.md"]);
    }

    // Normal UTF-8 file read.
    const goFile = await readWorkspaceFile(ws!, "src/main.go");
    expect(goFile.ok).toBe(true);
    if (goFile.ok) {
      expect(goFile.data.language).toBe("go");
      expect(goFile.data.is_binary).toBe(false);
      expect(goFile.data.truncated).toBe(false);
      expect(goFile.data.content).toContain("func main()");
    }

    // .env.example is allowed.
    const envEx = await readWorkspaceFile(ws!, ".env.example");
    expect(envEx.ok).toBe(true);

    // Binary file returns is_binary=true with empty content.
    const bin = await readWorkspaceFile(ws!, "binary.bin");
    expect(bin.ok).toBe(true);
    if (bin.ok) {
      expect(bin.data.is_binary).toBe(true);
      expect(bin.data.content).toBe("");
    }

    // Oversized file is strictly capped and marked truncated.
    const big = await readWorkspaceFile(ws!, "big.txt");
    expect(big.ok).toBe(true);
    if (big.ok) {
      expect(big.data.truncated).toBe(true);
      expect(Buffer.byteLength(big.data.content, "utf8")).toBe(
        MAX_FILE_READ_BYTES,
      );
    }

    // Symlink escaping workspace root is rejected with 403 PATH_OUTSIDE_WORKSPACE.
    const escaped = await readWorkspaceFile(ws!, "escape-link.txt");
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) {
      expect(escaped.status).toBe(403);
      expect(escaped.code).toBe("PATH_OUTSIDE_WORKSPACE");
    }

    // Direct .env and symlink-to-.env are both rejected with 403 SENSITIVE_FILE_BLOCKED.
    for (const p of [".env", "harmless-name.txt"]) {
      const blocked = await readWorkspaceFile(ws!, p);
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
    const treeRoot = await listWorkspaceTree(ws!, "", "");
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
    const treeSearch = await listWorkspaceTree(ws!, "", "git");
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
    const treeIntoGit = await listWorkspaceTree(ws!, "git-dir-link", "");
    expect(treeIntoGit.ok).toBe(false);
    if (!treeIntoGit.ok) {
      expect(treeIntoGit.status).toBe(403);
      expect(treeIntoGit.code).toBe("FORBIDDEN_PATH");
    }

    for (const p of ["git-dir-link/config", "git-cfg-link"]) {
      const readRes = await readWorkspaceFile(ws!, p);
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
    runTestGit(repo, ["add", "."]);
    runTestGit(repo, ["commit", "-m", "feat: add subdirs"]);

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
    runTestGit(repo, ["add", "-f", ".env", 'dir"q/.env']);
    runTestGit(repo, ["commit", "-m", "chore: seed tracked env"]);

    runTestGit(repo, ["config", "diff.external", extScript]);
    runTestGit(repo, ["config", "diff.mnemonicPrefix", "true"]);
    runTestGit(repo, ["config", "diff.noprefix", "true"]);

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
    const search = await listWorkspaceTree(ws!, "", "README");
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.data.entries.map((e) => e.path)).toEqual(["README.md"]);
    }
  });

  it("filters merge-conflict combined diffs (diff --cc / diff --combined) and fails closed on unrecognized headers", async () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, ".env"), "STRIPE_KEY=BASE_VAL\n");
    writeFileSync(path.join(repo, "a_ok.ts"), "export const v = 1;\n");
    runTestGit(repo, ["add", "-f", ".env", "a_ok.ts"]);
    runTestGit(repo, ["commit", "-m", "chore: seed base env"]);

    runTestGit(repo, ["checkout", "-b", "feat"]);
    writeFileSync(path.join(repo, ".env"), "STRIPE_KEY=FEAT_LIVE_SECRET_999\n");
    runTestGit(repo, ["add", "-f", ".env"]);
    runTestGit(repo, ["commit", "-m", "chore: feat env"]);

    runTestGit(repo, ["checkout", "main"]);
    writeFileSync(path.join(repo, ".env"), "STRIPE_KEY=MAIN_LIVE_SECRET_777\n");
    runTestGit(repo, ["add", "-f", ".env"]);
    runTestGit(repo, ["commit", "-m", "chore: main env"]);

    // Trigger a genuine Git merge conflict on .env (expected non-zero exit status 1).
    let mergeFailed = false;
    try {
      runTestGit(repo, ["merge", "feat"]);
    } catch {
      mergeFailed = true;
    }
    expect(mergeFailed).toBe(true);

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: repo }],
    });
    expect(ws).toBeDefined();

    // Case A: Conflicted .env alone must leak zero secret lines.
    const conflictAlone = await inspectWorkspaceGit(ws!);
    expect(conflictAlone.ok).toBe(true);
    if (conflictAlone.ok) {
      expect(conflictAlone.data.diff).not.toContain("MAIN_LIVE_SECRET_777");
      expect(conflictAlone.data.diff).not.toContain("FEAT_LIVE_SECRET_999");
      expect(conflictAlone.data.diff).not.toContain("BASE_VAL");
      expect(conflictAlone.data.diff).not.toContain("diff --cc .env");
    }

    // Case B: Normal modified a_ok.ts preceding conflicted .env keeps a_ok.ts diff while scrubbing .env.
    writeFileSync(path.join(repo, "a_ok.ts"), "export const v = 2;\n");
    const conflictWithSafe = await inspectWorkspaceGit(ws!);
    expect(conflictWithSafe.ok).toBe(true);
    if (conflictWithSafe.ok) {
      expect(conflictWithSafe.data.diff).toContain("export const v = 2;");
      expect(conflictWithSafe.data.diff).not.toContain("MAIN_LIVE_SECRET_777");
      expect(conflictWithSafe.data.diff).not.toContain("FEAT_LIVE_SECRET_999");
      expect(conflictWithSafe.data.diff).not.toContain("BASE_VAL");
    }

    // Direct unit checks for diff --cc, diff --combined, C-quoted combined paths, pre-header text, and unknown diff headers.
    expect(parseCombinedDiffHeaderPath("diff --cc .env")).toBe(".env");
    expect(parseCombinedDiffHeaderPath("diff --combined .env.local")).toBe(
      ".env.local",
    );
    expect(parseCombinedDiffHeaderPath('diff --cc "dir\\"q/.env"')).toBe(
      'dir"q/.env',
    );
    const synthetic = [
      "ORPHAN_PRE_HEADER_SECRET=must_be_dropped",
      "diff --git a/src/ok.ts b/src/ok.ts",
      "+export const kept = true;",
      "diff --cc .env",
      "+LEAK_CC=1",
      "diff --combined .ssh/id_rsa",
      "+LEAK_COMBINED=2",
      'diff --cc "dir\\"q/.env"',
      "+LEAK_QUOTED_CC=3",
      "diff -u .env.old .env",
      "+LEAK_UNKNOWN_FORMAT=4",
      "* Unmerged path .env",
      "diff --cc src/conflict.ts",
      "++export const safeConflict = 1;",
    ].join("\n");
    const filtered = filterSensitiveDiffSections(synthetic);
    expect(filtered).toContain("export const kept = true;");
    expect(filtered).toContain("export const safeConflict = 1;");
    expect(filtered).not.toContain("ORPHAN_PRE_HEADER_SECRET");
    expect(filtered).not.toContain("LEAK_CC");
    expect(filtered).not.toContain("LEAK_COMBINED");
    expect(filtered).not.toContain("LEAK_QUOTED_CC");
    expect(filtered).not.toContain("LEAK_UNKNOWN_FORMAT");
    expect(filtered).not.toContain("* Unmerged path .env");
  });

  it("rejects credential directories and OS subdirectories in herdr auto-discovery and direct reads", async () => {
    const validRepo = initTempGitRepo();
    const scratch = tempDirectory();
    const sshDir = path.join(scratch, ".ssh");
    const sshSubDir = path.join(sshDir, "keys");
    const kubeDir = path.join(scratch, ".kube");
    const awsDir = path.join(scratch, ".aws");
    const gnupgDir = path.join(scratch, ".gnupg");
    const dockerDir = path.join(scratch, ".docker");
    const azureDir = path.join(scratch, ".azure");
    const npmDir = path.join(scratch, ".npm");
    const gcloudDir = path.join(scratch, ".config", "gcloud");
    const ghTargetDir = path.join(scratch, "dotfiles", "gh");
    const ghDir = path.join(scratch, ".config", "gh");
    const keychainsDir = path.join(scratch, "Library", "Keychains");

    for (const dir of [
      sshSubDir,
      kubeDir,
      awsDir,
      gnupgDir,
      dockerDir,
      azureDir,
      npmDir,
      gcloudDir,
      ghTargetDir,
      keychainsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    // Simulate a symlinked credential directory (~/.config/gh -> dotfiles/gh).
    symlinkSync(ghTargetDir, ghDir);
    writeFileSync(
      path.join(sshDir, "prod_deploy"),
      "-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO_SSH_SECRET\n",
    );
    writeFileSync(
      path.join(kubeDir, "config"),
      "clusters:\n- name: prod\n  token: DEMO_KUBE_SECRET\n",
    );

    const terminalCwds = [
      sshDir,
      sshSubDir,
      kubeDir,
      awsDir,
      gnupgDir,
      dockerDir,
      azureDir,
      npmDir,
      gcloudDir,
      ghDir,
      keychainsDir,
      "/etc/ssl",
      "/private/etc/ssh",
      "/usr/local/bin",
      validRepo,
    ];

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/herdr-core/terminals")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: terminalCwds.map((cwd, idx) => ({
              address: `t${idx}`,
              machine: "local",
              cwd,
            })),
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
    const port = (server.address() as AddressInfo).port;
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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    for (const blockedRoot of [
      path.join(os.homedir(), ".ssh"),
      path.join(os.homedir(), ".ssh", "keys"),
      path.join(os.homedir(), ".kube"),
      path.join(os.homedir(), ".aws"),
      path.join(os.homedir(), ".gnupg"),
      path.join(os.homedir(), ".docker"),
      path.join(os.homedir(), ".azure"),
      path.join(os.homedir(), ".npm"),
      path.join(os.homedir(), ".config", "gcloud"),
      path.join(os.homedir(), ".config", "gcloud", "configurations"),
      path.join(os.homedir(), ".config", "gh"),
      path.join(os.homedir(), "Library", "Keychains"),
      "/etc",
      "/etc/ssl",
      "/private/etc/ssh",
      "/usr/local/bin",
      "/bin",
      "/sbin",
      "/System/Library",
      "/Library/Preferences",
      "/proc/self",
      "/sys/kernel",
      "/dev",
      "/boot",
      "/root",
      "/var",
      "/var/log",
      "/private/var/db",
      "C:\\Windows",
      "C:\\Windows\\System32",
      "C:\\ProgramData\\ssh",
      "C:\\Users\\alice\\.ssh",
    ]) {
      expect(isDisallowedAutoWorkspaceRoot(blockedRoot), blockedRoot).toBe(
        true,
      );
    }

    expect(isDisallowedAutoWorkspaceRoot(validRepo)).toBe(false);
    expect(
      isDisallowedAutoWorkspaceRoot("C:\\Users\\alice\\code\\linger"),
    ).toBe(false);

    // Defense-in-depth: even if a ResolvedWorkspaceRoot were built for ~/.ssh or ~/.kube,
    // direct file reads, tree listings, and git inspections stay blocked.
    const sshRootReal = realpathSync(sshDir);
    const fakeSshWs = {
      id: workspaceIdForRealPath(sshRootReal),
      name: ".ssh",
      rootReal: sshRootReal,
      rootBasename: ".ssh",
      source: "configured" as const,
    };
    const fileAttempt = await readWorkspaceFile(fakeSshWs, "prod_deploy");
    expect(fileAttempt.ok).toBe(false);
    if (!fileAttempt.ok) {
      expect(fileAttempt.status).toBe(403);
      expect(fileAttempt.code).toBe("SENSITIVE_FILE_BLOCKED");
    }
    const treeAttempt = await listWorkspaceTree(fakeSshWs, "", "");
    expect(treeAttempt.ok).toBe(false);
    if (!treeAttempt.ok) {
      expect(treeAttempt.status).toBe(403);
      expect(treeAttempt.code).toBe("SENSITIVE_FILE_BLOCKED");
    }
    const gitAttempt = await inspectWorkspaceGit(fakeSshWs);
    expect(gitAttempt.ok).toBe(false);
    if (!gitAttempt.ok) {
      expect(gitAttempt.status).toBe(403);
      expect(gitAttempt.code).toBe("SENSITIVE_FILE_BLOCKED");
    }
  });

  it("normalizes Windows drive, separator, trailing-slash, and extended/UNC prefixes in workspaceIdForRealPath while keeping POSIX case-sensitive (#952, #1188)", () => {
    const repoId = workspaceIdForRealPath("C:\\Repo", "win32");
    expect(workspaceIdForRealPath("C:/Repo", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("C:\\Repo\\", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("C:\\Repo\\\\", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("\\\\?\\C:\\Repo", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("\\\\?\\C:\\Repo\\", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("//?/C:/Repo/", "win32")).toBe(repoId);
    expect(workspaceIdForRealPath("c:\\repo", "win32")).toBe(repoId);

    // Drive roots preserve trailing backslash canonically.
    const driveRootId = workspaceIdForRealPath("C:\\", "win32");
    expect(workspaceIdForRealPath("C:/", "win32")).toBe(driveRootId);
    expect(workspaceIdForRealPath("\\\\?\\C:\\", "win32")).toBe(driveRootId);
    expect(workspaceIdForRealPath("c:\\", "win32")).toBe(driveRootId);

    // Extended UNC and standard UNC spellings normalize to the same ID.
    const uncRepoId = workspaceIdForRealPath(
      "\\\\server\\share\\repo",
      "win32",
    );
    expect(
      workspaceIdForRealPath("\\\\?\\UNC\\server\\share\\repo", "win32"),
    ).toBe(uncRepoId);
    expect(
      workspaceIdForRealPath("\\\\?\\UNC\\SERVER\\Share\\Repo\\", "win32"),
    ).toBe(uncRepoId);
    expect(workspaceIdForRealPath("//?/UNC/server/share/repo/", "win32")).toBe(
      uncRepoId,
    );
    expect(workspaceIdForRealPath("\\\\server/share/repo/", "win32")).toBe(
      uncRepoId,
    );

    const uncRootId = workspaceIdForRealPath("\\\\server\\share", "win32");
    expect(workspaceIdForRealPath("\\\\server\\share\\", "win32")).toBe(
      uncRootId,
    );
    expect(workspaceIdForRealPath("\\\\?\\UNC\\server\\share", "win32")).toBe(
      uncRootId,
    );

    // POSIX platforms remain case-sensitive.
    expect(workspaceIdForRealPath("/Users/Alice/Linger", "darwin")).not.toBe(
      workspaceIdForRealPath("/users/alice/linger", "darwin"),
    );
    expect(workspaceIdForRealPath("/home/Alice/Linger", "linux")).not.toBe(
      workspaceIdForRealPath("/home/alice/linger", "linux"),
    );
  });

  it("blocks Win32 extended and device namespace roots in isDisallowedAutoWorkspaceRoot (#1188)", () => {
    for (const blocked of [
      "\\\\?\\C:\\Windows\\System32",
      "\\\\?\\C:\\",
      "\\\\?\\C:\\Users",
      "\\\\.\\C:\\Windows",
      "\\\\.\\C:\\Users\\alice\\.ssh",
      "//./C:/Windows",
      "//?/C:/Windows/System32",
      "//?/C:/",
      "//?/C:/Users",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows",
      "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Windows",
      "\\\\.\\PhysicalDrive0",
      "\\\\.\\pipe\\docker_engine",
      "\\\\?\\C:",
      "\\\\?\\UNC\\server\\share",
      "\\\\?\\UNC\\server\\share\\repo",
      "\\\\?\\UNC\\.\\C:\\Windows",
      "\\\\localhost\\c$\\Windows",
      "\\\\127.0.0.1\\c$\\Windows",
      "\\\\server\\share",
      "\\\\server\\share\\sub",
      "//localhost/c$/Windows",
      "\\??\\C:\\Windows",
      "C:\\Users\\alice\\..\\..\\Windows",
    ]) {
      expect(isDisallowedAutoWorkspaceRoot(blocked), blocked).toBe(true);
    }

    for (const allowed of [
      "C:\\Users\\alice\\code\\linger",
      "\\\\?\\C:\\Users\\alice\\code\\linger",
    ]) {
      expect(isDisallowedAutoWorkspaceRoot(allowed), allowed).toBe(false);
    }
  });
});
