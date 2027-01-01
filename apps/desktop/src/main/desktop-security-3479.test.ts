import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  discoverWorkspaceRoots,
  isDisallowedAutoWorkspaceRoot,
  listWorkspaceTree,
  readWorkspaceFile,
  workspaceIdForRealPath,
} from "./companion/workspace-inspector.js";
import { HerdrCoreLocalBridge } from "./herdr-core/local-bridge.js";
import { withContainedRegularFile } from "./herdr-core/ux-v3-file-io.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string, baseDir: string = os.tmpdir()): string {
  const dir = mkdtempSync(path.join(baseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedDetectorDeps(stateDir: string) {
  return {
    platform: process.platform,
    homeDir: stateDir,
    env: {
      HOME: stateDir,
      XDG_STATE_HOME: stateDir,
      XDG_CONFIG_HOME: stateDir,
    },
    isExecutable: () => false,
    isSocket: () => false,
    readFile: () => null,
  };
}

function initGitRepo(repoDir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
  });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const bridge of bridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("P1-1: ux-v3 engine root confinement and post-cache ancestor swap protection (#3479)", () => {
  it.skipIf(process.platform === "win32")(
    "rejects initial symlinked engine roots across all 4 engines (claude, pi, codex, agy)",
    async () => {
      const rootDir = createTempDir("linger-3479-init-symlink-");
      const stateDir = path.join(rootDir, "state");
      const homeDir = path.join(rootDir, "home");
      const outside = path.join(rootDir, "outside");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      const claudeOut = path.join(outside, "claude-projects", "p1");
      const piOut = path.join(outside, "pi-sessions", "p1");
      const codexOut = path.join(outside, "codex-sessions", "2026", "12", "30");
      const agyOut = path.join(
        outside,
        "agy-brain",
        "conv-sym",
        ".system_generated",
        "logs",
      );
      mkdirSync(claudeOut, { recursive: true });
      mkdirSync(piOut, { recursive: true });
      mkdirSync(codexOut, { recursive: true });
      mkdirSync(agyOut, { recursive: true });

      const claudeSecret = "INIT_SYMLINK_CLAUDE_SECRET_3479";
      const piSecret = "INIT_SYMLINK_PI_SECRET_3479";
      const codexSecret = "INIT_SYMLINK_CODEX_SECRET_3479";
      const agySecret = "INIT_SYMLINK_AGY_SECRET_3479";

      writeFileSync(
        path.join(claudeOut, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outside,
          sessionId: "claude-sym-init",
          message: { role: "user", content: claudeSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(piOut, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outside,
          sessionId: "pi-sym-init",
          message: { role: "user", content: piSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(codexOut, "codex-sym-init.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outside,
          sessionId: "codex-sym-init",
          payload: { message: codexSecret, cwd: outside },
        })}\n`,
      );
      writeFileSync(
        path.join(agyOut, "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outside,
          sessionId: "agy-sym-init",
          text: agySecret,
        })}\n`,
      );

      // Symlink engine roots directly outside homeDir.
      mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
      symlinkSync(
        path.join(outside, "claude-projects"),
        path.join(homeDir, ".claude", "projects"),
      );
      mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
      symlinkSync(
        path.join(outside, "pi-sessions"),
        path.join(homeDir, ".pi", "agent", "sessions"),
      );
      mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
      symlinkSync(
        path.join(outside, "codex-sessions"),
        path.join(homeDir, ".codex", "sessions"),
      );
      mkdirSync(path.join(homeDir, ".gemini", "antigravity"), {
        recursive: true,
      });
      symlinkSync(
        path.join(outside, "agy-brain"),
        path.join(homeDir, ".gemini", "antigravity", "brain"),
      );

      const bridge = new HerdrCoreLocalBridge({
        uxStateDir: stateDir,
        uxHomeDir: homeDir,
        detectorDeps: isolatedDetectorDeps(stateDir),
      });
      bridges.push(bridge);
      const port = await bridge.start();
      const headers = { Authorization: `Bearer ${bridge.token()}` };

      const listRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive`,
        { headers },
      );
      expect(listRes.status).toBe(200);
      const body = await listRes.text();
      expect(body).not.toContain(claudeSecret);
      expect(body).not.toContain(piSecret);
      expect(body).not.toContain(codexSecret);
      expect(body).not.toContain(agySecret);
      expect(body).not.toContain("claude-sym-init");
      expect(body).not.toContain("pi-sym-init");
      expect(body).not.toContain("codex-sym-init");
      expect(body).not.toContain("agy-sym-init");

      // Also verify symlinked intermediate ancestor dirs (.claude, .pi/agent, .codex, .gemini).
      const homeDir2 = path.join(rootDir, "home2");
      mkdirSync(homeDir2, { recursive: true });
      const outClaudeParent = path.join(outside, "parent-claude");
      const outPiParent = path.join(outside, "parent-pi-agent");
      const outCodexParent = path.join(outside, "parent-codex");
      const outGeminiParent = path.join(outside, "parent-gemini");
      mkdirSync(path.join(outClaudeParent, "projects", "p1"), {
        recursive: true,
      });
      mkdirSync(path.join(outPiParent, "sessions", "p1"), { recursive: true });
      mkdirSync(path.join(outCodexParent, "sessions", "2026", "12", "30"), {
        recursive: true,
      });
      mkdirSync(
        path.join(
          outGeminiParent,
          "antigravity",
          "brain",
          "c1",
          ".system_generated",
          "logs",
        ),
        { recursive: true },
      );
      writeFileSync(
        path.join(outClaudeParent, "projects", "p1", "s.jsonl"),
        `${JSON.stringify({ type: "user", sessionId: "c-anc", message: { role: "user", content: claudeSecret } })}\n`,
      );
      writeFileSync(
        path.join(outPiParent, "sessions", "p1", "s.jsonl"),
        `${JSON.stringify({ type: "user", sessionId: "p-anc", message: { role: "user", content: piSecret } })}\n`,
      );
      writeFileSync(
        path.join(outCodexParent, "sessions", "2026", "12", "30", "s.jsonl"),
        `${JSON.stringify({ type: "user", sessionId: "x-anc", payload: { message: codexSecret } })}\n`,
      );
      writeFileSync(
        path.join(
          outGeminiParent,
          "antigravity",
          "brain",
          "c1",
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        `${JSON.stringify({ type: "user", sessionId: "a-anc", text: agySecret })}\n`,
      );

      symlinkSync(outClaudeParent, path.join(homeDir2, ".claude"));
      mkdirSync(path.join(homeDir2, ".pi"), { recursive: true });
      symlinkSync(outPiParent, path.join(homeDir2, ".pi", "agent"));
      symlinkSync(outCodexParent, path.join(homeDir2, ".codex"));
      symlinkSync(outGeminiParent, path.join(homeDir2, ".gemini"));

      const bridge2 = new HerdrCoreLocalBridge({
        uxStateDir: stateDir,
        uxHomeDir: homeDir2,
        detectorDeps: isolatedDetectorDeps(stateDir),
      });
      bridges.push(bridge2);
      const port2 = await bridge2.start();
      const listRes2 = await fetch(
        `http://127.0.0.1:${port2}/herdr-core/archive`,
        { headers: { Authorization: `Bearer ${bridge2.token()}` } },
      );
      expect(listRes2.status).toBe(200);
      const body2 = await listRes2.text();
      expect(body2).not.toContain(claudeSecret);
      expect(body2).not.toContain(piSecret);
      expect(body2).not.toContain(codexSecret);
      expect(body2).not.toContain(agySecret);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects post-cache source_root ancestor symlink swaps across all 4 engines (claude, pi, codex, agy) and direct withContainedRegularFile",
    async () => {
      const rootDir = createTempDir("linger-3479-ancestor-swap-");
      const stateDir = path.join(rootDir, "state");
      const homeDir = path.join(rootDir, "home");
      const agyHome = path.join(rootDir, "agy");
      const outside = path.join(rootDir, "outside");
      mkdirSync(stateDir, { recursive: true });

      const claudeProj = path.join(homeDir, ".claude", "projects", "p1");
      const piProj = path.join(homeDir, ".pi", "agent", "sessions", "p1");
      const codexDay = path.join(
        homeDir,
        ".codex",
        "sessions",
        "2026",
        "12",
        "30",
      );
      const agyLogs = path.join(
        agyHome,
        "brain",
        "agy-ok",
        ".system_generated",
        "logs",
      );
      mkdirSync(claudeProj, { recursive: true });
      mkdirSync(piProj, { recursive: true });
      mkdirSync(codexDay, { recursive: true });
      mkdirSync(agyLogs, { recursive: true });

      writeFileSync(
        path.join(claudeProj, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "claude-ok-3479",
          message: { role: "user", content: "Benign claude 3479" },
        })}\n`,
      );
      writeFileSync(
        path.join(piProj, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "pi-ok-3479",
          message: { role: "user", content: "Benign pi 3479" },
        })}\n`,
      );
      writeFileSync(
        path.join(codexDay, "codex-ok.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "codex-ok-3479",
          payload: { message: "Benign codex 3479", cwd: homeDir },
        })}\n`,
      );
      writeFileSync(
        path.join(agyLogs, "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "agy-ok-3479",
          text: "Benign agy 3479",
        })}\n`,
      );

      // Prepare attacker outside trees mirroring each engine's relative layout.
      const outClaude = path.join(outside, "claude");
      const outPiAgent = path.join(outside, "pi-agent");
      const outCodex = path.join(outside, "codex");
      const outAgy = path.join(outside, "agy");
      mkdirSync(path.join(outClaude, "projects", "p1"), { recursive: true });
      mkdirSync(path.join(outPiAgent, "sessions", "p1"), { recursive: true });
      mkdirSync(path.join(outCodex, "sessions", "2026", "12", "30"), {
        recursive: true,
      });
      mkdirSync(
        path.join(outAgy, "brain", "agy-ok", ".system_generated", "logs"),
        { recursive: true },
      );

      const claudeSecret = "ANCESTOR_SWAP_CLAUDE_SECRET_3479";
      const piSecret = "ANCESTOR_SWAP_PI_SECRET_3479";
      const codexSecret = "ANCESTOR_SWAP_CODEX_SECRET_3479";
      const agySecret = "ANCESTOR_SWAP_AGY_SECRET_3479";

      writeFileSync(
        path.join(outClaude, "projects", "p1", "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          sessionId: "claude-ok-3479",
          message: { role: "user", content: claudeSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(outPiAgent, "sessions", "p1", "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          sessionId: "pi-ok-3479",
          message: { role: "user", content: piSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(outCodex, "sessions", "2026", "12", "30", "codex-ok.jsonl"),
        `${JSON.stringify({
          type: "user",
          sessionId: "codex-ok-3479",
          payload: { message: codexSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(
          outAgy,
          "brain",
          "agy-ok",
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        `${JSON.stringify({
          type: "user",
          sessionId: "agy-ok-3479",
          text: agySecret,
        })}\n`,
      );

      const bridge = new HerdrCoreLocalBridge({
        uxStateDir: stateDir,
        uxHomeDir: homeDir,
        uxAgyHomeDir: agyHome,
        detectorDeps: isolatedDetectorDeps(stateDir),
      });
      bridges.push(bridge);
      const port = await bridge.start();
      const headers = { Authorization: `Bearer ${bridge.token()}` };

      // Warm cache via GET /herdr-core/archive.
      const listRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive`,
        { headers },
      );
      expect(listRes.status).toBe(200);
      const parsed = (await listRes.json()) as {
        readonly entries: readonly {
          readonly id: string;
          readonly agent?: string;
          readonly session_id?: string;
        }[];
      };
      const entries = {
        claude: parsed.entries.find((e) => e.session_id === "claude-ok-3479")!,
        pi: parsed.entries.find((e) => e.session_id === "pi-ok-3479")!,
        codex: parsed.entries.find((e) => e.session_id === "codex-ok-3479")!,
        agy: parsed.entries.find((e) => e.session_id === "agy-ok-3479")!,
      };
      expect(entries.claude).toBeDefined();
      expect(entries.pi).toBeDefined();
      expect(entries.codex).toBeDefined();
      expect(entries.agy).toBeDefined();

      // Capture canonical rootReal + filePath before swap for direct withContainedRegularFile check.
      const claudeRootRealBefore = realpathSync(
        path.join(homeDir, ".claude", "projects"),
      );
      const claudeFileRealBefore = realpathSync(
        path.join(claudeProj, "sess.jsonl"),
      );

      // Swap each engine's ancestor directory ABOVE source_root to a symlink pointing outside!
      rmSync(path.join(homeDir, ".claude"), { recursive: true, force: true });
      symlinkSync(outClaude, path.join(homeDir, ".claude"));

      rmSync(path.join(homeDir, ".pi", "agent"), {
        recursive: true,
        force: true,
      });
      symlinkSync(outPiAgent, path.join(homeDir, ".pi", "agent"));

      rmSync(path.join(homeDir, ".codex"), { recursive: true, force: true });
      symlinkSync(outCodex, path.join(homeDir, ".codex"));

      rmSync(agyHome, { recursive: true, force: true });
      symlinkSync(outAgy, agyHome);

      // All 4 cached entries MUST return 404 and never leak outside secrets.
      for (const [label, entry, secret] of [
        ["claude", entries.claude, claudeSecret],
        ["pi", entries.pi, piSecret],
        ["codex", entries.codex, codexSecret],
        ["agy", entries.agy, agySecret],
      ] as const) {
        const res = await fetch(
          `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(entry.id)}&limit=10`,
          { headers },
        );
        const text = await res.text();
        expect(res.status, label).toBe(404);
        expect(text, label).not.toContain(secret);
      }

      // Direct string-root withContainedRegularFile must also reject drifted canonicalRoot.
      const directResult = await withContainedRegularFile(
        claudeRootRealBefore,
        claudeFileRealBefore,
        async (fh, size) => {
          const buf = Buffer.alloc(size);
          await fh.read(buf, 0, size, 0);
          return buf.toString("utf8");
        },
      );
      expect(directResult).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves benign macOS /tmp and /var/tmp compatibility for archive scanning and reading",
    async () => {
      for (const base of ["/tmp", "/var/tmp"]) {
        const rootDir = createTempDir("linger-3479-tmp-compat-", base);
        const stateDir = path.join(rootDir, "state");
        const homeDir = path.join(rootDir, "home");
        const claudeProj = path.join(homeDir, ".claude", "projects", "p1");
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(claudeProj, { recursive: true });
        writeFileSync(
          path.join(claudeProj, "sess.jsonl"),
          `${JSON.stringify({
            type: "user",
            cwd: homeDir,
            sessionId: "tmp-compat-ok",
            message: { role: "user", content: `Benign ${base} prompt` },
          })}\n`,
        );

        const bridge = new HerdrCoreLocalBridge({
          uxStateDir: stateDir,
          uxHomeDir: homeDir,
          detectorDeps: isolatedDetectorDeps(stateDir),
        });
        bridges.push(bridge);
        const port = await bridge.start();
        const headers = { Authorization: `Bearer ${bridge.token()}` };

        const listRes = await fetch(
          `http://127.0.0.1:${port}/herdr-core/archive`,
          { headers },
        );
        expect(listRes.status, base).toBe(200);
        const parsed = (await listRes.json()) as {
          readonly entries: readonly {
            readonly id: string;
            readonly session_id?: string;
          }[];
        };
        const entry = parsed.entries.find(
          (e) => e.session_id === "tmp-compat-ok",
        );
        expect(entry, base).toBeDefined();

        const convRes = await fetch(
          `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(entry!.id)}&limit=10`,
          { headers },
        );
        expect(convRes.status, base).toBe(200);
        expect(await convRes.text(), base).toContain(`Benign ${base} prompt`);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "enforces Linux /proc/self/fd dentry parity in withContainedRegularFile",
    async () => {
      const rootDir = realpathSync(createTempDir("linger-3479-linux-fd-"));
      const subDir = path.join(rootDir, "projects", "p1");
      mkdirSync(subDir, { recursive: true });
      const filePath = path.join(subDir, "sess.jsonl");
      writeFileSync(filePath, '{"ok":true}\n');
      const rootReal = path.join(rootDir, "projects");

      const readAll = async (
        fh: {
          read: (
            buf: Buffer,
            o: number,
            l: number,
            p: number,
          ) => Promise<unknown>;
        },
        size: number,
      ) => {
        const buf = Buffer.alloc(size);
        await fh.read(buf, 0, size, 0);
        return buf.toString("utf8");
      };

      // Matching Linux /proc/self/fd dentry succeeds.
      const ok = await withContainedRegularFile(rootReal, filePath, readAll, {
        platform: "linux",
        readlink: async () => filePath,
      });
      expect(ok).toBe('{"ok":true}\n');

      // Escaped or deleted Linux /proc/self/fd dentry fails closed.
      for (const badLink of [
        "/etc/passwd",
        `${filePath} (deleted)`,
        path.join(rootDir, "outside.jsonl"),
      ]) {
        const res = await withContainedRegularFile(
          rootReal,
          filePath,
          readAll,
          {
            platform: "linux",
            readlink: async () => badLink,
          },
        );
        expect(res, badLink).toBeNull();
      }
    },
  );
});

describe("P1-2: Protected home containers and cross-segment workspace-inspector guards (#3479)", () => {
  it("rejects ~/.config, ~/.local, ~/.local/share, ~/.local/state in isDisallowedAutoWorkspaceRoot and discoverWorkspaceRoots (including ~/.config/nvim git elevation)", async () => {
    const rootDir = createTempDir("linger-3479-home-containers-");
    const fakeHome = realpathSync(
      path.join(rootDir, "fakehome").replace(/fakehome$/, ""),
    );
    const isolatedHome = path.join(fakeHome, "user-home");
    const dotConfig = path.join(isolatedHome, ".config");
    const nvimDir = path.join(dotConfig, "nvim");
    const dotLocal = path.join(isolatedHome, ".local");
    const dotLocalShare = path.join(dotLocal, "share");
    const dotLocalState = path.join(dotLocal, "state");
    const benignProject = path.join(isolatedHome, "projects", "demo-app");

    mkdirSync(nvimDir, { recursive: true });
    mkdirSync(dotLocalShare, { recursive: true });
    mkdirSync(dotLocalState, { recursive: true });
    mkdirSync(benignProject, { recursive: true });

    // Initialize git repo at ~/.config so resolveGitTopLevel elevates ~/.config/nvim -> ~/.config!
    initGitRepo(dotConfig);
    initGitRepo(benignProject);

    vi.spyOn(os, "homedir").mockReturnValue(isolatedHome);

    for (const blocked of [
      dotConfig,
      dotLocal,
      dotLocalShare,
      dotLocalState,
      "C:\\Users\\alice\\.config",
      "C:\\Users\\alice\\.local",
      "C:\\Users\\alice\\.local\\share",
      "C:\\Users\\alice\\.local\\state",
    ]) {
      expect(isDisallowedAutoWorkspaceRoot(blocked), blocked).toBe(true);
    }
    expect(isDisallowedAutoWorkspaceRoot(benignProject)).toBe(false);

    // discoverWorkspaceRoots with herdr terminals at protected containers and ~/.config/nvim
    // must reject all protected containers (including git elevation to ~/.config) while keeping demo-app.
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/herdr-core/terminals")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: [
              { address: "t1", machine: "local", cwd: nvimDir },
              { address: "t2", machine: "local", cwd: dotConfig },
              { address: "t3", machine: "local", cwd: dotLocal },
              { address: "t4", machine: "local", cwd: dotLocalShare },
              { address: "t5", machine: "local", cwd: dotLocalState },
              { address: "t6", machine: "local", cwd: benignProject },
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
      expect(discovered.map((w) => w.rootReal)).toEqual([
        realpathSync(benignProject),
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks cross-segment credential leaks in listWorkspaceTree and readWorkspaceFile while allowing benign projects", async () => {
    const rootDir = realpathSync(createTempDir("linger-3479-cross-segment-"));
    const fakeHome = path.join(rootDir, "home");
    const dotConfig = path.join(fakeHome, ".config");
    const dotLocalShare = path.join(fakeHome, ".local", "share");
    const benignProject = path.join(fakeHome, "projects", "demo-app");

    mkdirSync(path.join(dotConfig, "gh"), { recursive: true });
    mkdirSync(path.join(dotConfig, "gcloud"), { recursive: true });
    mkdirSync(path.join(dotConfig, "LingerX"), { recursive: true });
    mkdirSync(path.join(dotLocalShare, "keyrings"), { recursive: true });
    mkdirSync(path.join(dotLocalShare, "LingerX"), { recursive: true });
    mkdirSync(path.join(benignProject, "src"), { recursive: true });

    writeFileSync(
      path.join(dotConfig, "gh", "hosts.yml"),
      "oauth_token: gho_secret\n",
    );
    writeFileSync(
      path.join(dotConfig, "gcloud", "application_default_credentials.json"),
      '{"client_secret":"gcp_secret"}\n',
    );
    writeFileSync(
      path.join(dotConfig, "LingerX", "config.json"),
      '{"token":"lingerx_cfg_secret"}\n',
    );
    writeFileSync(
      path.join(dotLocalShare, "keyrings", "login.keyring"),
      "KEYRING_SECRET\n",
    );
    writeFileSync(
      path.join(dotLocalShare, "LingerX", "state.json"),
      '{"token":"lingerx_state_secret"}\n',
    );
    writeFileSync(
      path.join(benignProject, "src", "index.ts"),
      "export const demo = 1;\n",
    );

    const configWs = {
      id: workspaceIdForRealPath(dotConfig),
      name: ".config",
      rootReal: dotConfig,
      rootBasename: ".config",
      source: "configured" as const,
    };
    const localShareWs = {
      id: workspaceIdForRealPath(dotLocalShare),
      name: "share",
      rootReal: dotLocalShare,
      rootBasename: "share",
      source: "configured" as const,
    };
    const benignWs = {
      id: workspaceIdForRealPath(benignProject),
      name: "demo-app",
      rootReal: benignProject,
      rootBasename: "demo-app",
      source: "configured" as const,
    };

    // Cross-segment readWorkspaceFile attempts must ALL be blocked with 403 SENSITIVE_FILE_BLOCKED.
    for (const [ws, rel] of [
      [configWs, "gh/hosts.yml"],
      [configWs, "gcloud/application_default_credentials.json"],
      [configWs, "LingerX/config.json"],
      [localShareWs, "keyrings/login.keyring"],
      [localShareWs, "LingerX/state.json"],
    ] as const) {
      const readRes = await readWorkspaceFile(ws, rel);
      expect(readRes.ok, rel).toBe(false);
      if (!readRes.ok) {
        expect(readRes.status, rel).toBe(403);
        expect(readRes.code, rel).toBe("SENSITIVE_FILE_BLOCKED");
      }
    }

    // Cross-segment listWorkspaceTree attempts into sensitive subdirs must ALL be blocked.
    for (const [ws, rel] of [
      [configWs, "gh"],
      [configWs, "gcloud"],
      [configWs, "LingerX"],
      [localShareWs, "keyrings"],
      [localShareWs, "LingerX"],
    ] as const) {
      const treeRes = await listWorkspaceTree(ws, rel, "");
      expect(treeRes.ok, rel).toBe(false);
      if (!treeRes.ok) {
        expect(treeRes.status, rel).toBe(403);
        expect(treeRes.code, rel).toBe("SENSITIVE_FILE_BLOCKED");
      }
    }

    // Recursive search from .config / .local/share root must NOT descend into sensitive subdirs.
    const cfgSearchHosts = await listWorkspaceTree(configWs, "", "hosts");
    expect(cfgSearchHosts.ok).toBe(true);
    if (cfgSearchHosts.ok) {
      expect(cfgSearchHosts.data.entries.map((e) => e.path)).not.toContain(
        "gh/hosts.yml",
      );
    }
    const cfgSearchLinger = await listWorkspaceTree(
      configWs,
      "",
      "config.json",
    );
    expect(cfgSearchLinger.ok).toBe(true);
    if (cfgSearchLinger.ok) {
      expect(cfgSearchLinger.data.entries.map((e) => e.path)).not.toContain(
        "LingerX/config.json",
      );
    }
    const shareSearchKeyring = await listWorkspaceTree(
      localShareWs,
      "",
      "keyring",
    );
    expect(shareSearchKeyring.ok).toBe(true);
    if (shareSearchKeyring.ok) {
      expect(shareSearchKeyring.data.entries.map((e) => e.path)).not.toContain(
        "keyrings/login.keyring",
      );
    }

    // Benign project still lists and reads normally.
    const benignTree = await listWorkspaceTree(benignWs, "src", "");
    expect(benignTree.ok).toBe(true);
    const benignRead = await readWorkspaceFile(benignWs, "src/index.ts");
    expect(benignRead.ok).toBe(true);
    if (benignRead.ok) {
      expect(benignRead.data.content).toContain("export const demo = 1;");
    }
  });
});
