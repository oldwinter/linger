import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import { tempDirectory } from "../test-support.js";
import {
  MAX_FILE_READ_BYTES,
  discoverWorkspaceRoots,
  inspectWorkspaceGit,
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
});
