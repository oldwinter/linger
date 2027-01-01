import { execFileSync } from "node:child_process";
import fs, {
  constants as fsConstants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HerdrCoreLocalBridge } from "./herdr-core/local-bridge.js";
import { PaneHealthEvaluator } from "./herdr-core/pane-health.js";
import type { HerdrCoreTerminal } from "./herdr-core/types.js";
import { HerdrCoreWorktreeService } from "./herdr-core/worktree-service.js";
import {
  readValidatedDropFile,
  validateDropFilePath,
} from "./hud-island-drop.js";
import {
  VaultMirrorStorage,
  type VaultMirrorStorageFs,
} from "./vault-mirror-storage.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string, baseDir: string = os.tmpdir()): string {
  const dir = mkdtempSync(path.join(baseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function unblockFifoIfTimedOut(fifoPath: string): void {
  try {
    const fd = fs.openSync(
      fifoPath,
      fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0),
    );
    fs.closeSync(fd);
  } catch {
    // Best-effort cleanup only.
  }
}

async function runWithFifoWatchdog<T>(
  fifoPath: string,
  op: () => Promise<T>,
): Promise<{ readonly timedOut: boolean; readonly outcome: T | "TIMEOUT" }> {
  // Real wall-clock watchdog required only if a regression makes OS FIFO open() block.
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"TIMEOUT">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("TIMEOUT");
    }, 600);
  });
  try {
    const outcome = await Promise.race([op(), timeoutPromise]);
    if (timedOut) unblockFifoIfTimedOut(fifoPath);
    return { timedOut, outcome };
  } finally {
    clearTimeout(timer);
  }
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

describe("P1-1: VaultMirrorStorage Windows UNC guard before realpath (#3535)", () => {
  it("rejects Windows UNC paths across revealPath, openFolder, and openInObsidian with 0 realpath calls on UNC targets", async () => {
    const homeDir = "C:\\Users\\Alex\\.lingerx\\instances\\desktop";
    const mirrorRoot = `${homeDir}\\data\\vault-mirror`;
    const mirrorRootExt = `\\\\?\\${mirrorRoot}`;
    const validDir = `${mirrorRoot}\\ten_1\\act_1`;
    const validFile = `${validDir}\\SOUL.md`;

    const realpathCalls: string[] = [];
    const statCalls: string[] = [];
    const fakeFs: VaultMirrorStorageFs = {
      realpath: vi.fn(async (p: string) => {
        realpathCalls.push(p);
        const lower = p.toLowerCase();
        if (lower.endsWith("vault-mirror")) return mirrorRootExt;
        if (lower.endsWith("soul.md")) return `\\\\?\\${validFile}`;
        if (lower.endsWith("\\act_1")) return `\\\\?\\${validDir}`;
        return p;
      }),
      stat: vi.fn(async (p: string) => {
        statCalls.push(p);
        return {
          isDirectory: () => !p.toLowerCase().endsWith("soul.md"),
          isFile: () => p.toLowerCase().endsWith("soul.md"),
        };
      }),
    };
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const storage = new VaultMirrorStorage({
      platform: "win32",
      resolveLocalHomeDir: () => homeDir,
      fs: fakeFs,
      openPath,
      showItemInFolder,
      openExternal,
    });

    const uncPayloads = [
      { target: "\\\\attacker.example\\share\\evil", code: "OUTSIDE_ROOT" },
      {
        target: "\\\\?\\UNC\\attacker.example\\share\\evil",
        code: "OUTSIDE_ROOT",
      },
      {
        target: "//?/UNC/attacker.example/share/evil",
        code: "OUTSIDE_ROOT",
      },
      { target: "//attacker.example/share/evil", code: "INVALID_PATH" },
      {
        target: "\\\\.\\UNC\\attacker.example\\share\\evil",
        code: "INVALID_PATH",
      },
    ] as const;

    for (const { target, code } of uncPayloads) {
      realpathCalls.length = 0;
      statCalls.length = 0;

      expect(await storage.revealPath(target), `revealPath ${target}`).toEqual({
        ok: false,
        code,
      });
      expect(await storage.openFolder(target), `openFolder ${target}`).toEqual({
        ok: false,
        code,
      });
      expect(
        await storage.openInObsidian(target),
        `openInObsidian ${target}`,
      ).toEqual({
        ok: false,
        code,
      });

      const uncRealpathProbes = realpathCalls.filter(
        (called) =>
          called === target || called.toLowerCase().includes("attacker"),
      );
      expect(
        uncRealpathProbes,
        `realpath probed UNC target ${target}`,
      ).toHaveLength(0);
      const uncStatProbes = statCalls.filter((called) =>
        called.toLowerCase().includes("attacker"),
      );
      expect(uncStatProbes, `stat probed UNC target ${target}`).toHaveLength(0);
    }

    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    // Benign local paths across all 3 channels continue working cleanly.
    expect(await storage.openFolder(validDir)).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(validDir);
    expect(await storage.revealPath(`\\\\?\\${validFile}`)).toEqual({
      ok: true,
    });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(validFile);
    expect(await storage.openInObsidian(validDir)).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      `obsidian://open?path=${encodeURIComponent(validDir)}`,
    );
  });

  it("rejects local junctions whose realpath resolves to a Windows UNC share without statting the UNC target", async () => {
    const homeDir = "C:\\Users\\Alex\\.lingerx\\instances\\desktop";
    const mirrorRoot = `${homeDir}\\data\\vault-mirror`;
    const junctionTarget = `${mirrorRoot}\\ten_1\\escape-junction`;

    for (const resolvedUnc of [
      "\\\\attacker.example\\share\\evil",
      "\\\\?\\UNC\\attacker.example\\share\\evil",
    ] as const) {
      const stat = vi.fn(async () => ({
        isDirectory: () => true,
        isFile: () => false,
      }));
      const storage = new VaultMirrorStorage({
        platform: "win32",
        resolveLocalHomeDir: () => homeDir,
        fs: {
          realpath: async (p: string) =>
            p === junctionTarget ? resolvedUnc : `\\\\?\\${p}`,
          stat,
        },
        openPath: vi.fn(async () => ""),
        showItemInFolder: vi.fn(),
        openExternal: vi.fn(async () => {}),
      });

      expect(
        await storage.revealPath(junctionTarget),
        `revealPath -> ${resolvedUnc}`,
      ).toEqual({ ok: false, code: "OUTSIDE_ROOT" });
      expect(
        await storage.openFolder(junctionTarget),
        `openFolder -> ${resolvedUnc}`,
      ).toEqual({ ok: false, code: "OUTSIDE_ROOT" });
      expect(
        await storage.openInObsidian(junctionTarget),
        `openInObsidian -> ${resolvedUnc}`,
      ).toEqual({ ok: false, code: "OUTSIDE_ROOT" });
      expect(stat).not.toHaveBeenCalledWith(resolvedUnc);
    }
  });
});

describe("P1-2: HerdrCoreWorktreeService.inspectFile sensitive workspace & home subpath guard (#3535)", () => {
  it("blocks all sensitive credential paths on inspectFile and GET /herdr-core/worktrees/file while allowing benign files", async () => {
    const root = realpathSync(createTempDir("linger-3535-worktree-file-"));
    const dotConfig = path.join(root, ".config");
    const dotLocalShare = path.join(root, ".local", "share");
    const appDataRoaming = path.join(root, "AppData", "Roaming");
    const project = path.join(root, "project");

    const fixtures = [
      {
        label: "<dir>/.config + gh/hosts.yml",
        targetRoot: dotConfig,
        relPath: "gh/hosts.yml",
        secret: "SECRET_GH_HOSTS_3535",
      },
      {
        label: "<dir>/.config + LingerX/config.json",
        targetRoot: dotConfig,
        relPath: "LingerX/config.json",
        secret: "SECRET_CONFIG_LINGERX_3535",
      },
      {
        label: "<dir>/.local/share + keyrings/login.keyring",
        targetRoot: dotLocalShare,
        relPath: "keyrings/login.keyring",
        secret: "SECRET_KEYRING_3535",
      },
      {
        label: "<project> + .lingerx/config.json",
        targetRoot: project,
        relPath: ".lingerx/config.json",
        secret: "SECRET_PROJECT_DOT_LINGERX_3535",
      },
      {
        label: "<project> + Library/Application Support/LingerX/config.json",
        targetRoot: project,
        relPath: "Library/Application Support/LingerX/config.json",
        secret: "SECRET_PROJECT_LIBRARY_LINGERX_3535",
      },
      {
        label: "<dir>/AppData/Roaming + LingerX/config.json",
        targetRoot: appDataRoaming,
        relPath: "LingerX/config.json",
        secret: "SECRET_APPDATA_LINGERX_3535",
      },
      {
        label: "<project> + .orca/state.json",
        targetRoot: project,
        relPath: ".orca/state.json",
        secret: "SECRET_ORCA_3535",
      },
    ] as const;

    for (const item of fixtures) {
      const fullPath = path.join(item.targetRoot, item.relPath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, `${item.secret}\n`, "utf8");
    }

    const benignFile = path.join(project, "src", "index.ts");
    mkdirSync(path.dirname(benignFile), { recursive: true });
    writeFileSync(benignFile, "export const ok = 3535;\n", "utf8");

    const benignConfigFile = path.join(dotConfig, "nvim", "init.lua");
    mkdirSync(path.dirname(benignConfigFile), { recursive: true });
    writeFileSync(benignConfigFile, "vim.opt.number = true\n", "utf8");

    const service = new HerdrCoreWorktreeService({
      stateDir: path.join(root, "wt-state"),
      detectPr: async () => null,
    });

    // Direct inspectFile (full read and ranged read) rejects all 5 credential paths with 403.
    for (const item of fixtures) {
      const fullRes = service.inspectFile(item.targetRoot, item.relPath);
      expect(fullRes.ok, item.label).toBe(false);
      if (!fullRes.ok) {
        expect(fullRes.status, item.label).toBe(403);
        expect(fullRes.code, item.label).toBe("SENSITIVE_FILE_BLOCKED");
      }

      const rangeRes = await service.inspectFile(
        item.targetRoot,
        item.relPath,
        undefined,
        { startLine: 1, lineCount: 10 },
      );
      expect(rangeRes.ok, `${item.label} (range)`).toBe(false);
      if (!rangeRes.ok) {
        expect(rangeRes.status, `${item.label} (range)`).toBe(403);
        expect(rangeRes.code, `${item.label} (range)`).toBe(
          "SENSITIVE_FILE_BLOCKED",
        );
      }
    }

    // Symlink inside project aliasing a protected home-subpath file is also rejected after realpath.
    if (process.platform !== "win32") {
      const aliasDotLingerx = path.join(project, "docs-dot-lingerx.json");
      symlinkSync(
        path.join(project, ".lingerx", "config.json"),
        aliasDotLingerx,
      );
      const aliasRes1 = service.inspectFile(project, "docs-dot-lingerx.json");
      expect(aliasRes1.ok).toBe(false);
      if (!aliasRes1.ok) {
        expect(aliasRes1.status).toBe(403);
        expect(aliasRes1.code).toBe("SENSITIVE_FILE_BLOCKED");
      }

      const aliasLibrary = path.join(project, "docs-library-lingerx.json");
      symlinkSync(
        path.join(
          project,
          "Library",
          "Application Support",
          "LingerX",
          "config.json",
        ),
        aliasLibrary,
      );
      const aliasRes2 = service.inspectFile(
        project,
        "docs-library-lingerx.json",
      );
      expect(aliasRes2.ok).toBe(false);
      if (!aliasRes2.ok) {
        expect(aliasRes2.status).toBe(403);
        expect(aliasRes2.code).toBe("SENSITIVE_FILE_BLOCKED");
      }
    }

    // Benign files still read cleanly.
    const okProject = service.inspectFile(project, "src/index.ts");
    expect(okProject.ok).toBe(true);
    if (okProject.ok) {
      expect(okProject.data.content).toContain("export const ok = 3535;");
    }
    const okNvim = service.inspectFile(dotConfig, "nvim/init.lua");
    expect(okNvim.ok).toBe(true);
    if (okNvim.ok) {
      expect(okNvim.data.content).toContain("vim.opt.number = true");
    }

    // Loopback HTTP GET /herdr-core/worktrees/file enforces 403 for all 5 paths and 200 for benign files.
    const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    for (const item of fixtures) {
      const resp = await fetch(
        `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(item.targetRoot)}&rel_path=${encodeURIComponent(item.relPath)}`,
        { headers },
      );
      const text = await resp.text();
      expect(resp.status, `HTTP ${item.label}`).toBe(403);
      expect(text, `HTTP leak check ${item.label}`).not.toContain(item.secret);
    }

    const okHttp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(project)}&rel_path=${encodeURIComponent("src/index.ts")}`,
      { headers },
    );
    expect(okHttp.status).toBe(200);
    expect(await okHttp.text()).toContain("export const ok = 3535;");
  });
});

describe("P1-3: PaneHealthEvaluator contained transcript reader (#3535)", () => {
  function makeTerm(
    agent: "claude" | "pi",
    cwd: string,
    sessionId: string,
    pid?: number,
  ): HerdrCoreTerminal {
    if (agent === "claude") {
      return {
        address: `t-${agent}-${pid ?? "sid"}`,
        state: "live",
        cwd,
        argv: sessionId ? ["claude", "--session-id", sessionId] : ["claude"],
        labels: {},
        cols: 100,
        rows: 30,
        created_ms: 100,
        ...(pid !== undefined
          ? { foreground: { name: "claude", pid, cwd } }
          : {}),
      };
    }
    return {
      address: `t-pi-${sessionId}`,
      state: "live",
      cwd,
      argv: ["pi", "--session", sessionId],
      labels: {},
      cols: 100,
      rows: 30,
      created_ms: 100,
    };
  }

  it.skipIf(process.platform === "win32")(
    "rejects symlinked roots, intermediate symlink subdirs, hardlinks (nlink=2), and FIFOs across .claude/projects, .claude/sessions, and .pi/agent/sessions",
    async () => {
      const root = createTempDir("linger-3535-pane-health-sec-");
      const outside = path.join(root, "outside");
      mkdirSync(outside, { recursive: true });

      const sid = "11111111-2222-4333-8444-555555555555";
      const secretPayload = (marker: string) =>
        `{"type":"error","text":"Weekly usage limit reached; ${marker}"}\n`;

      // 0. Symlinked top-level .claude and .pi ancestor roots plus symlinked leaf transcript.
      {
        const homeClaudeRoot = path.join(root, "home-dot-claude-symlink");
        const cwdClaudeRoot = path.join(homeClaudeRoot, "repo");
        const projClaudeRoot = cwdClaudeRoot.replace(/[^a-zA-Z0-9]/gu, "-");
        const outDotClaude = path.join(outside, "dot-claude");
        mkdirSync(path.join(outDotClaude, "projects", projClaudeRoot), {
          recursive: true,
        });
        writeFileSync(
          path.join(outDotClaude, "projects", projClaudeRoot, `${sid}.jsonl`),
          secretPayload("LEAK_DOT_CLAUDE_ROOT"),
        );
        mkdirSync(homeClaudeRoot, { recursive: true });
        symlinkSync(outDotClaude, path.join(homeClaudeRoot, ".claude"));
        expect(
          (
            await new PaneHealthEvaluator({ homeDir: homeClaudeRoot }).evaluate(
              makeTerm("claude", cwdClaudeRoot, sid),
            )
          ).health,
        ).toEqual({ kind: "ok" });

        const homePiRoot = path.join(root, "home-dot-pi-symlink");
        const cwdPiRoot = path.join(homePiRoot, "repo");
        const projPiRoot = `--${cwdPiRoot.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
        const outDotPi = path.join(outside, "dot-pi");
        mkdirSync(path.join(outDotPi, "agent", "sessions", projPiRoot), {
          recursive: true,
        });
        writeFileSync(
          path.join(
            outDotPi,
            "agent",
            "sessions",
            projPiRoot,
            `2026-12-30_${sid}.jsonl`,
          ),
          secretPayload("LEAK_DOT_PI_ROOT"),
        );
        mkdirSync(homePiRoot, { recursive: true });
        symlinkSync(outDotPi, path.join(homePiRoot, ".pi"));
        expect(
          (
            await new PaneHealthEvaluator({ homeDir: homePiRoot }).evaluate(
              makeTerm("pi", cwdPiRoot, sid),
            )
          ).health,
        ).toEqual({ kind: "ok" });

        const homeLeafSym = path.join(root, "home-claude-leaf-symlink");
        const cwdLeafSym = path.join(homeLeafSym, "repo");
        const projLeafSym = cwdLeafSym.replace(/[^a-zA-Z0-9]/gu, "-");
        const outsideLeaf = path.join(outside, "leaf-secret.jsonl");
        writeFileSync(outsideLeaf, secretPayload("LEAK_LEAF_SYMLINK"));
        const leafDir = path.join(
          homeLeafSym,
          ".claude",
          "projects",
          projLeafSym,
        );
        mkdirSync(leafDir, { recursive: true });
        symlinkSync(outsideLeaf, path.join(leafDir, `${sid}.jsonl`));
        expect(
          (
            await new PaneHealthEvaluator({ homeDir: homeLeafSym }).evaluate(
              makeTerm("claude", cwdLeafSym, sid),
            )
          ).health,
        ).toEqual({ kind: "ok" });
      }

      // 1. Symlinked .claude/projects root.
      {
        const home = path.join(root, "home-claude-projects-symlink");
        const cwd = path.join(home, "repo");
        const proj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
        const outProjects = path.join(outside, "claude-projects");
        mkdirSync(path.join(outProjects, proj), { recursive: true });
        writeFileSync(
          path.join(outProjects, proj, `${sid}.jsonl`),
          secretPayload("LEAK_CLAUDE_PROJECTS_ROOT"),
        );
        mkdirSync(path.join(home, ".claude"), { recursive: true });
        symlinkSync(outProjects, path.join(home, ".claude", "projects"));

        const ev = new PaneHealthEvaluator({ homeDir: home });
        const res = await ev.evaluate(makeTerm("claude", cwd, sid));
        expect(res.health).toEqual({ kind: "ok" });
        expect(res.health.message ?? "").not.toContain(
          "LEAK_CLAUDE_PROJECTS_ROOT",
        );
      }

      // 2. Intermediate symlinked project directory under .claude/projects/<project>.
      {
        const home = path.join(root, "home-claude-sub-symlink");
        const cwd = path.join(home, "repo");
        const proj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
        const outProjDir = path.join(outside, "claude-proj-dir");
        mkdirSync(outProjDir, { recursive: true });
        writeFileSync(
          path.join(outProjDir, `${sid}.jsonl`),
          secretPayload("LEAK_CLAUDE_INTERMEDIATE"),
        );
        mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
        symlinkSync(outProjDir, path.join(home, ".claude", "projects", proj));

        const ev = new PaneHealthEvaluator({ homeDir: home });
        const res = await ev.evaluate(makeTerm("claude", cwd, sid));
        expect(res.health).toEqual({ kind: "ok" });
      }

      // 3. Symlinked .claude/sessions root & hardlinked <pid>.json session file.
      {
        const homeSym = path.join(root, "home-claude-sessions-symlink");
        const cwdSym = path.join(homeSym, "repo");
        const projSym = cwdSym.replace(/[^a-zA-Z0-9]/gu, "-");
        const outSessions = path.join(outside, "claude-sessions");
        mkdirSync(outSessions, { recursive: true });
        writeFileSync(
          path.join(outSessions, "4242.json"),
          JSON.stringify({ pid: 4242, cwd: cwdSym, sessionId: sid }),
        );
        mkdirSync(path.join(homeSym, ".claude", "projects", projSym), {
          recursive: true,
        });
        writeFileSync(
          path.join(homeSym, ".claude", "projects", projSym, `${sid}.jsonl`),
          secretPayload("LEAK_CLAUDE_SESSIONS_SYMLINK"),
        );
        symlinkSync(outSessions, path.join(homeSym, ".claude", "sessions"));

        const evSym = new PaneHealthEvaluator({ homeDir: homeSym });
        const resSym = await evSym.evaluate(
          makeTerm("claude", cwdSym, "", 4242),
        );
        expect(resSym.health).toEqual({ kind: "ok" });

        // Hardlinked .claude/sessions/<pid>.json (nlink === 2).
        const homeHard = path.join(root, "home-claude-sessions-hardlink");
        const cwdHard = path.join(homeHard, "repo");
        const projHard = cwdHard.replace(/[^a-zA-Z0-9]/gu, "-");
        const outsideSession = path.join(outside, "hard-session.json");
        writeFileSync(
          outsideSession,
          JSON.stringify({ pid: 4243, cwd: cwdHard, sessionId: sid }),
        );
        mkdirSync(path.join(homeHard, ".claude", "sessions"), {
          recursive: true,
        });
        linkSync(
          outsideSession,
          path.join(homeHard, ".claude", "sessions", "4243.json"),
        );
        mkdirSync(path.join(homeHard, ".claude", "projects", projHard), {
          recursive: true,
        });
        writeFileSync(
          path.join(homeHard, ".claude", "projects", projHard, `${sid}.jsonl`),
          secretPayload("LEAK_CLAUDE_SESSIONS_HARDLINK"),
        );

        const evHard = new PaneHealthEvaluator({ homeDir: homeHard });
        const resHard = await evHard.evaluate(
          makeTerm("claude", cwdHard, "", 4243),
        );
        expect(resHard.health).toEqual({ kind: "ok" });
      }

      // 4. Hardlinked .claude/projects/<project>/<sid>.jsonl (nlink === 2).
      {
        const home = path.join(root, "home-claude-jsonl-hardlink");
        const cwd = path.join(home, "repo");
        const proj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
        const secretHostFile = path.join(outside, "host-secret-claude.txt");
        writeFileSync(
          secretHostFile,
          secretPayload("LEAK_CLAUDE_HARDLINK_3535"),
        );
        const projDir = path.join(home, ".claude", "projects", proj);
        mkdirSync(projDir, { recursive: true });
        linkSync(secretHostFile, path.join(projDir, `${sid}.jsonl`));

        const ev = new PaneHealthEvaluator({ homeDir: home });
        const res = await ev.evaluate(makeTerm("claude", cwd, sid));
        expect(res.health).toEqual({ kind: "ok" });
        expect(res.health.message ?? "").not.toContain(
          "LEAK_CLAUDE_HARDLINK_3535",
        );
      }

      // 5. Symlinked .pi/agent/sessions root, symlinked project subdir, and hardlinked Pi transcript.
      {
        const homeSym = path.join(root, "home-pi-sessions-symlink");
        const cwdSym = path.join(homeSym, "repo");
        const piProjSym = `--${cwdSym.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
        const outPiSessions = path.join(outside, "pi-sessions");
        mkdirSync(path.join(outPiSessions, piProjSym), { recursive: true });
        writeFileSync(
          path.join(outPiSessions, piProjSym, `2026-12-30_${sid}.jsonl`),
          secretPayload("LEAK_PI_SESSIONS_SYMLINK"),
        );
        mkdirSync(path.join(homeSym, ".pi", "agent"), { recursive: true });
        symlinkSync(
          outPiSessions,
          path.join(homeSym, ".pi", "agent", "sessions"),
        );

        const evSym = new PaneHealthEvaluator({ homeDir: homeSym });
        const resSym = await evSym.evaluate(makeTerm("pi", cwdSym, sid));
        expect(resSym.health).toEqual({ kind: "ok" });

        // Intermediate symlink under .pi/agent/sessions/<project>.
        const homeSub = path.join(root, "home-pi-sub-symlink");
        const cwdSub = path.join(homeSub, "repo");
        const piProjSub = `--${cwdSub.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
        const outPiProj = path.join(outside, "pi-proj");
        mkdirSync(outPiProj, { recursive: true });
        writeFileSync(
          path.join(outPiProj, `2026-12-30_${sid}.jsonl`),
          secretPayload("LEAK_PI_INTERMEDIATE"),
        );
        mkdirSync(path.join(homeSub, ".pi", "agent", "sessions"), {
          recursive: true,
        });
        symlinkSync(
          outPiProj,
          path.join(homeSub, ".pi", "agent", "sessions", piProjSub),
        );

        const evSub = new PaneHealthEvaluator({ homeDir: homeSub });
        const resSub = await evSub.evaluate(makeTerm("pi", cwdSub, sid));
        expect(resSub.health).toEqual({ kind: "ok" });

        // Hardlinked Pi transcript (nlink === 2).
        const homeHard = path.join(root, "home-pi-hardlink");
        const cwdHard = path.join(homeHard, "repo");
        const piProjHard = `--${cwdHard.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
        const secretHostFile = path.join(outside, "host-secret-pi.txt");
        writeFileSync(secretHostFile, secretPayload("LEAK_PI_HARDLINK_3535"));
        const piDir = path.join(
          homeHard,
          ".pi",
          "agent",
          "sessions",
          piProjHard,
        );
        mkdirSync(piDir, { recursive: true });
        linkSync(secretHostFile, path.join(piDir, `2026-12-30_${sid}.jsonl`));

        const evHard = new PaneHealthEvaluator({ homeDir: homeHard });
        const resHard = await evHard.evaluate(makeTerm("pi", cwdHard, sid));
        expect(resHard.health).toEqual({ kind: "ok" });
        expect(resHard.health.message ?? "").not.toContain(
          "LEAK_PI_HARDLINK_3535",
        );
      }

      // 6. FIFOs at Claude and Pi transcript paths must fail closed immediately without hanging.
      {
        const homeFifo = path.join(root, "home-fifo");
        const cwdFifo = path.join(homeFifo, "repo");
        const claudeProj = cwdFifo.replace(/[^a-zA-Z0-9]/gu, "-");
        const piProj = `--${cwdFifo.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
        const claudeDir = path.join(
          homeFifo,
          ".claude",
          "projects",
          claudeProj,
        );
        const piDir = path.join(homeFifo, ".pi", "agent", "sessions", piProj);
        mkdirSync(claudeDir, { recursive: true });
        mkdirSync(piDir, { recursive: true });
        const claudeFifo = path.join(claudeDir, `${sid}.jsonl`);
        const piFifo = path.join(piDir, `2026-12-30_${sid}.jsonl`);
        const ev = new PaneHealthEvaluator({ homeDir: homeFifo });

        for (const [agent, fifoPath] of [
          ["claude", claudeFifo],
          ["pi", piFifo],
        ] as const) {
          if (!tryCreateFifo(fifoPath)) continue;
          const { timedOut, outcome } = await runWithFifoWatchdog(
            fifoPath,
            () => ev.evaluate(makeTerm(agent, cwdFifo, sid)),
          );
          expect(timedOut, `${agent} FIFO hung`).toBe(false);
          expect(outcome).toMatchObject({ health: { kind: "ok" } });
        }
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves benign Claude (including sessions PID lookup) and Pi transcripts under macOS /tmp & /var/tmp and enforces Linux /proc/self/fd parity",
    async () => {
      const sid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
      for (const base of [os.tmpdir(), "/tmp", "/var/tmp"]) {
        const home = createTempDir("linger-3535-pane-ok-", base);
        const cwd = path.join(home, "workspace");
        const claudeProj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
        const piProj = `--${cwd.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;

        mkdirSync(path.join(home, ".claude", "sessions"), { recursive: true });
        writeFileSync(
          path.join(home, ".claude", "sessions", "9001.json"),
          JSON.stringify({ pid: 9001, cwd, sessionId: sid }),
        );
        const claudeFile = path.join(
          home,
          ".claude",
          "projects",
          claudeProj,
          `${sid}.jsonl`,
        );
        mkdirSync(path.dirname(claudeFile), { recursive: true });
        writeFileSync(
          claudeFile,
          '{"type":"error","text":"Weekly usage limit reached; resets at 2026-12-31T00:00:00Z"}\n',
        );

        const piFile = path.join(
          home,
          ".pi",
          "agent",
          "sessions",
          piProj,
          `2026-12-30_${sid}.jsonl`,
        );
        mkdirSync(path.dirname(piFile), { recursive: true });
        writeFileSync(
          piFile,
          '{"type":"error","text":"Daily usage limit reached; resets at 2026-12-31T01:00:00Z"}\n',
        );

        const ev = new PaneHealthEvaluator({ homeDir: home });
        const claudeRes = await ev.evaluate(makeTerm("claude", cwd, "", 9001));
        expect(claudeRes.health, `claude ${base}`).toMatchObject({
          kind: "usage_limit",
          window_kind: "weekly",
          reset_at: "2026-12-31T00:00:00Z",
        });

        const piRes = await ev.evaluate(makeTerm("pi", cwd, sid));
        expect(piRes.health, `pi ${base}`).toMatchObject({
          kind: "usage_limit",
          window_kind: "daily",
          reset_at: "2026-12-31T01:00:00Z",
          resume_cmd: `pi --session ${sid}`,
        });
      }

      // Linux /proc/self/fd/<fd> dentry parity check via fileIoOptions.
      const home = createTempDir("linger-3535-pane-linux-fd-");
      const cwd = path.join(home, "workspace");
      const claudeProj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
      const claudeFile = path.join(
        home,
        ".claude",
        "projects",
        claudeProj,
        `${sid}.jsonl`,
      );
      mkdirSync(path.dirname(claudeFile), { recursive: true });
      writeFileSync(
        claudeFile,
        '{"type":"error","text":"Weekly usage limit reached; resets at 2026-12-31T00:00:00Z"}\n',
      );
      const canonicalFile = realpathSync(claudeFile);

      const evOk = new PaneHealthEvaluator({
        homeDir: home,
        fileIoOptions: {
          platform: "linux",
          readlink: async () => canonicalFile,
        },
      });
      expect(
        (await evOk.evaluate(makeTerm("claude", cwd, sid))).health.kind,
      ).toBe("usage_limit");

      for (const badFdTarget of ["/etc/passwd", `${canonicalFile} (deleted)`]) {
        const evBad = new PaneHealthEvaluator({
          homeDir: home,
          fileIoOptions: {
            platform: "linux",
            readlink: async () => badFdTarget,
          },
        });
        expect(
          (await evBad.evaluate(makeTerm("claude", cwd, sid))).health,
          badFdTarget,
        ).toEqual({ kind: "ok" });
      }
    },
  );
});

describe("P1-4: hud-island-drop ancestor-swap TOCTOU & (dev, ino) pinning (#3535)", () => {
  it.skipIf(process.platform === "win32")(
    "rejects POSIX ancestor-directory symlink swap (sub -> fakeHome/.config/gh) and file-swap (dev, ino) mismatch while keeping benign reads working",
    async () => {
      const root = createTempDir("linger-3535-hud-toctou-");
      const fakeHome = path.join(root, "home");
      const ghDir = path.join(fakeHome, ".config", "gh");
      mkdirSync(ghDir, { recursive: true });
      writeFileSync(
        path.join(ghDir, "hosts.yml"),
        "github.com:\n  oauth_token: SECRET_GH_TOCTOU_3535\n",
      );

      // 1. Exact POSIX ancestor-swap TOCTOU: validateDropFilePath -> swap sub -> readValidatedDropFile.
      const subDir = path.join(root, "sub");
      mkdirSync(subDir, { recursive: true });
      const benignHosts = path.join(subDir, "hosts.yml");
      writeFileSync(benignHosts, "benign: true\n");

      const validated = validateDropFilePath(benignHosts, {
        homeDir: fakeHome,
      });
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(typeof validated.dev).toBe("bigint");
      expect(typeof validated.ino).toBe("bigint");

      // Swap ancestor directory `sub` to symlink -> fakeHome/.config/gh.
      const backupSub = path.join(root, "sub-backup");
      renameSync(subDir, backupSub);
      symlinkSync(ghDir, subDir);

      // Rejected WITH pinned (dev, ino) identity.
      const swappedWithIdentity = await readValidatedDropFile(
        validated.resolvedPath,
        1024,
        {
          expectedIdentity: { dev: validated.dev, ino: validated.ino },
          homeDir: fakeHome,
        },
      );
      expect(swappedWithIdentity).toEqual({ ok: false, reason: "unsafe_path" });

      // ALSO rejected WITHOUT expectedIdentity (ancestor-symlink re-verification independently blocks it).
      const swappedWithoutIdentity = await readValidatedDropFile(
        validated.resolvedPath,
        1024,
        { homeDir: fakeHome },
      );
      expect(swappedWithoutIdentity).toEqual({
        ok: false,
        reason: "unsafe_path",
      });

      // 2. File-swap (dev, ino) mismatch with NO symlinks anywhere.
      const swapDir = path.join(root, "inode-swap");
      mkdirSync(swapDir, { recursive: true });
      const notePath = path.join(swapDir, "note.txt");
      writeFileSync(notePath, "original note\n");
      const validNote = validateDropFilePath(notePath, { homeDir: fakeHome });
      expect(validNote.ok).toBe(true);
      if (!validNote.ok) return;

      // Replace note.txt atomically with a brand-new inode.
      const replacement = path.join(swapDir, "replacement.txt");
      writeFileSync(replacement, "SWAPPED_REGULAR_FILE_CONTENT\n");
      renameSync(replacement, notePath);

      const inodeMismatch = await readValidatedDropFile(
        validNote.resolvedPath,
        1024,
        {
          expectedIdentity: { dev: validNote.dev, ino: validNote.ino },
          homeDir: fakeHome,
        },
      );
      expect(inodeMismatch).toEqual({ ok: false, reason: "unsafe_path" });

      // 3. Hardlinks (nlink > 1), FIFOs, invalid expectedIdentity, and Windows UNC paths fail closed.
      {
        const edgeDir = path.join(root, "drop-edges");
        mkdirSync(edgeDir, { recursive: true });
        const target = path.join(edgeDir, "orig.txt");
        const hardlink = path.join(edgeDir, "hard.txt");
        writeFileSync(target, "linked content\n");
        linkSync(target, hardlink);
        expect(validateDropFilePath(hardlink, { homeDir: fakeHome })).toEqual({
          ok: false,
          reason: "unsafe_path",
        });
        expect(
          await readValidatedDropFile(realpathSync(hardlink), 1024, {
            homeDir: fakeHome,
          }),
        ).toEqual({ ok: false, reason: "unsafe_path" });

        const fifoPath = path.join(edgeDir, "pipe.fifo");
        if (tryCreateFifo(fifoPath)) {
          const { timedOut, outcome } = await runWithFifoWatchdog(
            fifoPath,
            () =>
              readValidatedDropFile(realpathSync(fifoPath), 1024, {
                homeDir: fakeHome,
              }),
          );
          expect(timedOut).toBe(false);
          expect(outcome).toEqual({ ok: false, reason: "unsafe_path" });
        }

        const singleFile = path.join(edgeDir, "single.txt");
        writeFileSync(singleFile, "single\n");
        const singleReal = realpathSync(singleFile);
        expect(
          await readValidatedDropFile(singleReal, 1024, {
            expectedIdentity: { dev: -1n, ino: 1n },
            homeDir: fakeHome,
          }),
        ).toEqual({ ok: false, reason: "unsafe_path" });
        expect(
          await readValidatedDropFile(singleReal, 1024, {
            expectedIdentity: { dev: 1n, ino: 0n },
            homeDir: fakeHome,
          }),
        ).toEqual({ ok: false, reason: "unsafe_path" });

        for (const winUnc of [
          "\\\\attacker.example\\share\\evil.txt",
          "\\\\?\\UNC\\attacker.example\\share\\evil.txt",
          "//attacker.example/share/evil.txt",
        ]) {
          expect(
            await readValidatedDropFile(winUnc, 1024, {
              platform: "win32",
              homeDir: "C:\\Users\\alice",
            }),
            `readValidatedDropFile ${winUnc}`,
          ).toEqual({ ok: false, reason: "unsafe_path" });
        }
      }

      // 4. Benign control + direct /tmp & /var/tmp + double-slash normalization + Linux /proc/self/fd parity.
      for (const base of [os.tmpdir(), "/tmp", "/var/tmp"]) {
        const okRoot = createTempDir("linger-3535-hud-ok-", base);
        const okFile = path.join(okRoot, "report.md");
        writeFileSync(okFile, "safe report body\n");
        const okVal = validateDropFilePath(okFile, { homeDir: fakeHome });
        expect(okVal.ok, base).toBe(true);
        if (!okVal.ok) continue;

        const okRead = await readValidatedDropFile(okVal.resolvedPath, 1024, {
          expectedIdentity: { dev: okVal.dev, ino: okVal.ino },
          homeDir: fakeHome,
        });
        expect(okRead.ok, base).toBe(true);
        if (okRead.ok) {
          expect(okRead.bytes.toString("utf8")).toBe("safe report body\n");
        }

        // Direct un-canonicalized path (including macOS /tmp & /var/tmp aliases) + double-slash normalization.
        const directRead = await readValidatedDropFile(okFile, 1024, {
          expectedIdentity: { dev: okVal.dev, ino: okVal.ino },
          homeDir: fakeHome,
        });
        expect(directRead.ok, `direct ${base}`).toBe(true);

        const doubleSlashPath = okFile.replace(/\/([^/]+)$/u, "//$1");
        const doubleSlashRead = await readValidatedDropFile(
          doubleSlashPath,
          1024,
          {
            expectedIdentity: { dev: okVal.dev, ino: okVal.ino },
            homeDir: fakeHome,
          },
        );
        expect(doubleSlashRead.ok, `double-slash ${base}`).toBe(true);

        // Linux /proc/self/fd parity check.
        const linuxOk = await readValidatedDropFile(okVal.resolvedPath, 1024, {
          expectedIdentity: { dev: okVal.dev, ino: okVal.ino },
          homeDir: fakeHome,
          platform: "linux",
          readlink: async () => okVal.resolvedPath,
        });
        expect(linuxOk.ok, `linux ok ${base}`).toBe(true);

        for (const badLink of [
          "/etc/passwd",
          `${okVal.resolvedPath} (deleted)`,
        ]) {
          const linuxBad = await readValidatedDropFile(
            okVal.resolvedPath,
            1024,
            {
              expectedIdentity: { dev: okVal.dev, ino: okVal.ino },
              homeDir: fakeHome,
              platform: "linux",
              readlink: async () => badLink,
            },
          );
          expect(linuxBad, `linux bad ${badLink}`).toEqual({
            ok: false,
            reason: "unsafe_path",
          });
        }
      }
    },
  );
});
