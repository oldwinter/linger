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

import { afterEach, describe, expect, it } from "vitest";

import {
  discoverWorkspaceRoots,
  isDisallowedAutoWorkspaceRoot,
  readWorkspaceFile,
} from "./companion/workspace-inspector.js";
import {
  isSensitiveFilePath,
  normalizeWorkspaceRelPath,
} from "./companion/workspace-path-guard.js";
import { HerdrCoreLocalBridge } from "./herdr-core/local-bridge.js";
import { validateDropFilePath } from "./hud-island-drop.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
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

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Archive session reader symlink parent and post-cache swap confinement", () => {
  it.skipIf(process.platform === "win32")(
    "blocks symlinked intermediate directories in agy brain sessions while allowing benign agy sessions",
    async () => {
      const rootDir = createTempDir("linger-sec-agy-parent-");
      const stateDir = path.join(rootDir, "state");
      const homeDir = path.join(rootDir, "home");
      const agyHome = path.join(rootDir, "agy");
      const outsideDir = path.join(rootDir, "outside");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(path.join(outsideDir, "logs"), { recursive: true });

      const secretA = "AGY_ESCAPED_SYSGEN_SECRET_ALPHA";
      const secretB = "AGY_ESCAPED_LOGS_SECRET_BETA";
      writeFileSync(
        path.join(outsideDir, "logs", "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outsideDir,
          sessionId: "conv-esc-sysgen",
          text: secretA,
        })}\n`,
      );
      const outsideLogsOnly = path.join(rootDir, "outside-logs");
      mkdirSync(outsideLogsOnly, { recursive: true });
      writeFileSync(
        path.join(outsideLogsOnly, "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outsideLogsOnly,
          sessionId: "conv-esc-logs",
          text: secretB,
        })}\n`,
      );

      // Vector A1: .system_generated symlinked outside brain root.
      const conv1Dir = path.join(agyHome, "brain", "conv1");
      mkdirSync(conv1Dir, { recursive: true });
      symlinkSync(outsideDir, path.join(conv1Dir, ".system_generated"));

      // Vector A2: .system_generated/logs symlinked outside brain root.
      const conv2SysGen = path.join(
        agyHome,
        "brain",
        "conv2",
        ".system_generated",
      );
      mkdirSync(conv2SysGen, { recursive: true });
      symlinkSync(outsideLogsOnly, path.join(conv2SysGen, "logs"));

      // Benign control inside agy brain root.
      const benignLogs = path.join(
        agyHome,
        "brain",
        "conv-benign",
        ".system_generated",
        "logs",
      );
      mkdirSync(benignLogs, { recursive: true });
      writeFileSync(
        path.join(benignLogs, "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "conv-benign",
          text: "Benign agy prompt",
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

      const listRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive`,
        { headers },
      );
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).not.toContain(secretA);
      expect(listText).not.toContain(secretB);
      expect(listText).not.toContain("conv-esc-sysgen");
      expect(listText).not.toContain("conv-esc-logs");
      expect(listText).not.toContain("source_root");
      expect(listText).not.toContain("source_path");

      const parsed = JSON.parse(listText) as {
        readonly entries: readonly {
          readonly id: string;
          readonly agent?: string;
          readonly session_id?: string;
        }[];
      };
      const benignEntry = parsed.entries.find(
        (e) => e.agent === "agy" && e.session_id === "conv-benign",
      );
      expect(benignEntry).toBeDefined();

      const convRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(benignEntry!.id)}&limit=10`,
        { headers },
      );
      expect(convRes.status).toBe(200);
      expect(await convRes.text()).toContain("Benign agy prompt");
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails closed on post-cache parent symlink swaps for claude and pi while keeping all four engines working for benign files",
    async () => {
      const rootDir = createTempDir("linger-sec-archive-swap-");
      const stateDir = path.join(rootDir, "state");
      const homeDir = path.join(rootDir, "home");
      const agyHome = path.join(rootDir, "agy");
      const outsideClaudeDir = path.join(rootDir, "outside-claude");
      const outsidePiDir = path.join(rootDir, "outside-pi");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(outsideClaudeDir, { recursive: true });
      mkdirSync(outsidePiDir, { recursive: true });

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
          sessionId: "claude-ok",
          message: { role: "user", content: "Benign claude prompt" },
        })}\n`,
      );
      writeFileSync(
        path.join(piProj, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "pi-ok",
          message: { role: "user", content: "Benign pi prompt" },
        })}\n`,
      );
      writeFileSync(
        path.join(codexDay, "codex-ok.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "codex-ok",
          payload: { message: "Benign codex prompt", cwd: homeDir },
        })}\n`,
      );
      writeFileSync(
        path.join(agyLogs, "transcript.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: homeDir,
          sessionId: "agy-ok",
          text: "Benign agy archive prompt",
        })}\n`,
      );

      const claudeSecret = "SWAPPED_CLAUDE_PARENT_SECRET";
      const piSecret = "SWAPPED_PI_PARENT_SECRET";
      writeFileSync(
        path.join(outsideClaudeDir, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outsideClaudeDir,
          sessionId: "claude-ok",
          message: { role: "user", content: claudeSecret },
        })}\n`,
      );
      writeFileSync(
        path.join(outsidePiDir, "sess.jsonl"),
        `${JSON.stringify({
          type: "user",
          cwd: outsidePiDir,
          sessionId: "pi-ok",
          message: { role: "user", content: piSecret },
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
      const claudeEntry = parsed.entries.find(
        (e) => e.agent === "claude" && e.session_id === "claude-ok",
      );
      const piEntry = parsed.entries.find(
        (e) => e.agent === "pi" && e.session_id === "pi-ok",
      );
      const codexEntry = parsed.entries.find(
        (e) => e.agent === "codex" && e.session_id === "codex-ok",
      );
      const agyEntry = parsed.entries.find(
        (e) => e.agent === "agy" && e.session_id === "agy-ok",
      );
      expect(claudeEntry).toBeDefined();
      expect(piEntry).toBeDefined();
      expect(codexEntry).toBeDefined();
      expect(agyEntry).toBeDefined();

      // Benign reads across all 4 engines succeed before parent swap.
      for (const [entry, expectedText] of [
        [claudeEntry!, "Benign claude prompt"],
        [piEntry!, "Benign pi prompt"],
        [codexEntry!, "Benign codex prompt"],
        [agyEntry!, "Benign agy archive prompt"],
      ] as const) {
        const okRes = await fetch(
          `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(entry.id)}&limit=10`,
          { headers },
        );
        expect(okRes.status, entry.agent).toBe(200);
        expect(await okRes.text(), entry.agent).toContain(expectedText);
      }

      // Vector B: swap cached parent dirs p1 to symlinks pointing outside.
      rmSync(claudeProj, { recursive: true, force: true });
      symlinkSync(outsideClaudeDir, claudeProj);
      rmSync(piProj, { recursive: true, force: true });
      symlinkSync(outsidePiDir, piProj);

      const claudeAfter = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(claudeEntry!.id)}&limit=10`,
        { headers },
      );
      const claudeAfterText = await claudeAfter.text();
      expect(claudeAfter.status).toBe(404);
      expect(claudeAfterText).not.toContain(claudeSecret);

      const piAfter = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(piEntry!.id)}&limit=10`,
        { headers },
      );
      const piAfterText = await piAfter.text();
      expect(piAfter.status).toBe(404);
      expect(piAfterText).not.toContain(piSecret);

      // Unmodified codex and agy controls continue to work.
      const codexStillOk = await fetch(
        `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(codexEntry!.id)}&limit=10`,
        { headers },
      );
      expect(codexStillOk.status).toBe(200);
      expect(await codexStillOk.text()).toContain("Benign codex prompt");
    },
  );
});

describe("isDisallowedAutoWorkspaceRoot parity and desktop credential file guards", () => {
  it("blocks all 9 app-data subpaths, Windows trailing-dot aliases, discoverWorkspaceRoots on LingerX config, and desktop credential files", async () => {
    const home = os.homedir();
    const appDataSubpaths = [
      ".linger",
      ".lingerx",
      ".orca",
      ".simplexai",
      ".config/LingerX",
      ".local/share/LingerX",
      "Library/Application Support/LingerX",
      "AppData/Roaming/LingerX",
      "AppData/Local/LingerX",
    ] as const;

    for (const sub of appDataSubpaths) {
      const candidate = path.join(home, ...sub.split("/"));
      expect(isDisallowedAutoWorkspaceRoot(candidate), candidate).toBe(true);
    }

    for (const winAlias of [
      "C:\\Users\\alice\\AppData\\Roaming\\LingerX.",
      "C:\\Users\\alice\\AppData\\Roaming.",
      "C:\\Users\\alice\\AppData\\Local\\LingerX ",
      "C:\\Users\\alice\\AppData\\Local.",
      "C:\\Users\\alice\\.linger",
      "C:\\Users\\alice\\.config\\LingerX",
    ]) {
      expect(isDisallowedAutoWorkspaceRoot(winAlias), winAlias).toBe(true);
    }

    // discoverWorkspaceRoots with cwd = <fakehome>/.config/LingerX discovers 0 roots.
    const rootDir = createTempDir("linger-sec-discover-");
    const fakeHome = path.join(rootDir, "fakehome");
    const lingerConfigDir = path.join(fakeHome, ".config", "LingerX");
    mkdirSync(lingerConfigDir, { recursive: true });

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/herdr-core/terminals")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: [
              { address: "t1", machine: "local", cwd: lingerConfigDir },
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
      expect(discovered).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Sensitive desktop files and Windows trailing-dot/space/ADS variants are blocked.
    for (const rel of [
      "computer/credential.json",
      "computer/credential.json.",
      "computer/credential.json::$DATA",
      "instances/local/user.env",
      "instances/local/user.env::$DATA",
      "instances/local/private.env",
      "instances/local/private.env.",
      "computer/daemon.lock/owner.json",
      "computer/daemon.lock/owner.json ",
      "computer/daemon.lock/owner.json::$DATA",
    ]) {
      expect(isSensitiveFilePath(rel), rel).toBe(true);
    }

    // readWorkspaceFile rejects desktop credential files while allowing benign files.
    const workspaceDir = path.join(rootDir, "benign-ws");
    mkdirSync(path.join(workspaceDir, "computer", "daemon.lock"), {
      recursive: true,
    });
    mkdirSync(path.join(workspaceDir, "instances", "local"), {
      recursive: true,
    });
    mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    writeFileSync(
      path.join(workspaceDir, "computer", "credential.json"),
      '{"token":"secret"}\n',
    );
    writeFileSync(
      path.join(workspaceDir, "instances", "local", "user.env"),
      "API_KEY=secret\n",
    );
    writeFileSync(
      path.join(workspaceDir, "computer", "daemon.lock", "owner.json"),
      '{"pid":1234}\n',
    );
    writeFileSync(
      path.join(workspaceDir, "src", "index.ts"),
      "export const ok = true;\n",
    );
    writeFileSync(
      path.join(workspaceDir, ".env.example"),
      "EXAMPLE_KEY=replace_me\n",
    );

    expect(isDisallowedAutoWorkspaceRoot(workspaceDir)).toBe(false);
    expect(
      isDisallowedAutoWorkspaceRoot("C:\\Users\\alice\\Projects\\demo"),
    ).toBe(false);

    const [ws] = await discoverWorkspaceRoots({
      getConfiguredRoots: () => [{ path: workspaceDir }],
    });
    expect(ws).toBeDefined();

    for (const blocked of [
      "computer/credential.json",
      "instances/local/user.env",
      "computer/daemon.lock/owner.json",
    ]) {
      const res = await readWorkspaceFile(ws!, blocked);
      expect(res.ok, blocked).toBe(false);
      if (!res.ok) {
        expect(res.status, blocked).toBe(403);
        expect(res.code, blocked).toBe("SENSITIVE_FILE_BLOCKED");
      }
    }

    const benignTs = await readWorkspaceFile(ws!, "src/index.ts");
    expect(benignTs.ok).toBe(true);
    const benignEnvExample = await readWorkspaceFile(ws!, ".env.example");
    expect(benignEnvExample.ok).toBe(true);
    expect(isSensitiveFilePath("src/index.ts")).toBe(false);
    expect(isSensitiveFilePath(".env.example")).toBe(false);
  });
});

describe("hud-island-drop Windows ADS and segment canonicalization", () => {
  it.skipIf(process.platform === "win32")(
    "blocks all Windows ADS and trailing-dot/space sensitive file and directory aliases while allowing benign drops",
    () => {
      const rootDir = realpathSync(createTempDir("linger-sec-drop-win-"));
      const fakeHome = path.join(rootDir, "home");
      const docsDir = path.join(fakeHome, "Documents");
      const wsDir = path.join(fakeHome, "workspace");
      mkdirSync(docsDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      const sensitiveFileAliases = [
        ".env::$DATA",
        ".env ",
        "id_rsa::$DATA",
        "id_rsa.",
        "secret.pem::$DATA",
        "secret.key.",
        "credentials.json::$DATA",
        "credential.json.",
        "user.env::$DATA",
      ] as const;

      for (const alias of sensitiveFileAliases) {
        const target = path.join(wsDir, alias);
        writeFileSync(target, "SENSITIVE");
        expect(
          validateDropFilePath(target, {
            homeDir: fakeHome,
            platform: "win32",
          }),
          alias,
        ).toEqual({ ok: false, reason: "unsafe_path" });
      }

      const sensitiveDirAliases = [
        path.join(".ssh::$INDEX_ALLOCATION", "known_hosts"),
        path.join(".ssh.", "known_hosts"),
        path.join(".aws ", "credentials"),
      ] as const;

      for (const rel of sensitiveDirAliases) {
        const target = path.join(fakeHome, rel);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, "SENSITIVE_DIR_FILE");
        expect(
          validateDropFilePath(target, {
            homeDir: fakeHome,
            platform: "win32",
          }),
          rel,
        ).toEqual({ ok: false, reason: "unsafe_path" });
      }

      // Benign files under Windows platform mode remain allowed.
      const reportPdf = path.join(docsDir, "report.pdf");
      const notesTxt = path.join(wsDir, "notes.txt");
      writeFileSync(reportPdf, "%PDF-1.4\n");
      writeFileSync(notesTxt, "benign notes\n");

      expect(
        validateDropFilePath(reportPdf, {
          homeDir: fakeHome,
          platform: "win32",
        }),
      ).toMatchObject({
        ok: true,
        filename: "report.pdf",
        mediaType: "application/pdf",
      });
      expect(
        validateDropFilePath(notesTxt, {
          homeDir: fakeHome,
          platform: "win32",
        }),
      ).toMatchObject({
        ok: true,
        filename: "notes.txt",
        mediaType: "text/plain",
      });
    },
  );
});

describe("normalizeWorkspaceRelPath Windows DOS reserved device space-before-dot and superscripts", () => {
  it("blocks all space-before-dot and Unicode superscript DOS device names while preserving benign lookalikes", () => {
    const reserved = [
      "src/aux .txt",
      "src/CON .txt",
      "src/NUL   .json",
      "src/COM1 .log",
      "src/LPT9 .txt",
      "src/CONIN$ .txt",
      "src/CONOUT$ .txt",
      "src/COM\u00b9.txt",
      "src/LPT\u00b2 .log",
      "src/COM\u00b3",
    ] as const;

    for (const candidate of reserved) {
      expect(
        normalizeWorkspaceRelPath(candidate).ok,
        `normalizeWorkspaceRelPath(${JSON.stringify(candidate)})`,
      ).toBe(false);
    }

    for (const benign of [
      "src/con\u0131n.txt",
      "src/console.ts",
      "src/config.json",
    ] as const) {
      expect(normalizeWorkspaceRelPath(benign), benign).toEqual({
        ok: true,
        relPath: benign,
      });
    }
  });
});
