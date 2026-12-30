import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreUxV3Service } from "./ux-v3.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoDir: string): string {
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
  });
  writeFileSync(path.join(repoDir, "README.md"), "hello world\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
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

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HerdrCoreUxV3Service hardlink & FIFO confinement (#3380)", () => {
  it("blocks hardlinked .git/refs/heads/* and .git/packed-refs in GET /herdr-core/landed while allowing benign refs", async () => {
    const rootDir = createTempDir("linger-3380-landed-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    const outsideDir = path.join(rootDir, "outside");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const headOid = initGitRepo(repoDir);

    const secretToken =
      "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    const outsideTokenFile = path.join(outsideDir, "secret-token.txt");
    writeFileSync(outsideTokenFile, `${secretToken}\n`);

    // 1. Hardlink external 64-hex secret into .git/refs/heads/hl-leak.
    const hardlinkedRef = path.join(
      repoDir,
      ".git",
      "refs",
      "heads",
      "hl-leak",
    );
    linkSync(outsideTokenFile, hardlinkedRef);

    // 2. Hardlink external packed-refs carrying another 64-hex secret.
    const packedSecret =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const outsidePackedFile = path.join(outsideDir, "outside-packed-refs");
    writeFileSync(
      outsidePackedFile,
      `${packedSecret} refs/heads/hl-packed-leak\n`,
    );
    const hardlinkedPackedRefs = path.join(repoDir, ".git", "packed-refs");
    linkSync(outsidePackedFile, hardlinkedPackedRefs);

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      detectorDeps: isolatedDetectorDeps(stateDir),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    // Benign single-link branch still succeeds via HTTP GET /herdr-core/landed.
    const okRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=main&base=main`,
      { headers },
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      readonly branch_oid?: string;
      readonly landed?: boolean;
    };
    expect(okBody.branch_oid).toBe(headOid);
    expect(okBody.landed).toBe(true);

    // Hardlinked loose ref must NOT leak secretToken.
    const hlRefRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=hl-leak&base=main`,
      { headers },
    );
    const hlRefText = await hlRefRes.text();
    expect(hlRefRes.status).toBe(400);
    expect(hlRefText).not.toContain(secretToken);

    // Hardlinked packed-refs must NOT leak packedSecret.
    const hlPackedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=hl-packed-leak&base=main`,
      { headers },
    );
    const hlPackedText = await hlPackedRes.text();
    expect(hlPackedRes.status).toBe(400);
    expect(hlPackedText).not.toContain(packedSecret);

    // FIFO inside .git/refs/heads/ must not hang checkLanded.
    const fifoRef = path.join(repoDir, ".git", "refs", "heads", "fifo-ref");
    if (tryCreateFifo(fifoRef)) {
      const fifoRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=fifo-ref&base=main`,
        { headers },
      );
      expect(fifoRes.status).toBe(400);
    }
  });

  it("blocks hardlinked past-session JSONL in GET /herdr-core/archive and /herdr-core/archive/conversation while allowing benign sessions", async () => {
    const rootDir = createTempDir("linger-3380-archive-");
    const stateDir = path.join(rootDir, "state");
    const homeDir = path.join(rootDir, "home");
    const outsideDir = path.join(rootDir, "outside");
    const projectDir = path.join(homeDir, ".claude", "projects", "p1");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const secretMarker = "HARDLINK_ARCHIVE_SECRET_TOKEN_3380";
    const outsideSecretJsonl = path.join(outsideDir, "secret.jsonl");
    writeFileSync(
      outsideSecretJsonl,
      `${JSON.stringify({
        type: "user",
        cwd: outsideDir,
        sessionId: "sess-hl",
        message: { role: "user", content: secretMarker },
      })}\n`,
    );
    const hardlinkedSession = path.join(projectDir, "sess-hl.jsonl");
    linkSync(outsideSecretJsonl, hardlinkedSession);

    const benignSession = path.join(projectDir, "sess-benign.jsonl");
    writeFileSync(
      benignSession,
      `${JSON.stringify({
        type: "user",
        cwd: homeDir,
        sessionId: "sess-benign",
        message: { role: "user", content: "Benign session prompt" },
      })}\n`,
    );

    // Also place a FIFO .jsonl to verify archive scan never hangs.
    const fifoSession = path.join(projectDir, "sess-fifo.jsonl");
    tryCreateFifo(fifoSession);

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      detectorDeps: isolatedDetectorDeps(stateDir),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    const listRes = await fetch(`http://127.0.0.1:${port}/herdr-core/archive`, {
      headers,
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(secretMarker);
    expect(listText).not.toContain("sess-hl");

    const parsed = JSON.parse(listText) as {
      readonly entries: readonly {
        readonly id: string;
        readonly session_id?: string;
      }[];
    };
    const benignEntry = parsed.entries.find(
      (e) => e.session_id === "sess-benign",
    );
    expect(benignEntry).toBeDefined();

    // Direct conversation fetch for benign session works.
    const benignConvRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(benignEntry!.id)}&limit=10`,
      { headers },
    );
    expect(benignConvRes.status).toBe(200);
    const benignConvText = await benignConvRes.text();
    expect(benignConvText).toContain("Benign session prompt");

    // Hardlinked session ID computed deterministically must not expose secret.
    const hardlinkedId = `ps-${createHash("sha256")
      .update(`claude|${hardlinkedSession}`)
      .digest("hex")
      .slice(0, 16)}`;
    const hlConvRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(hardlinkedId)}&limit=10`,
      { headers },
    );
    const hlConvText = await hlConvRes.text();
    expect(hlConvText).not.toContain(secretMarker);

    // Post-cache hardlink mutation: once benignSession becomes hardlinked,
    // subsequent conversation reads and re-scans must refuse to read it.
    const extraHardlink = path.join(outsideDir, "benign-hardlink-alias.jsonl");
    linkSync(benignSession, extraHardlink);
    const afterLinkConvRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${encodeURIComponent(benignEntry!.id)}&limit=10`,
      { headers },
    );
    const afterLinkConvText = await afterLinkConvRes.text();
    expect(afterLinkConvText).not.toContain("Benign session prompt");
  });

  it("skips hardlinked files and FIFOs during createCheckpoint shadow snapshots while capturing benign files", async () => {
    const rootDir = createTempDir("linger-3380-checkpoint-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    const outsideDir = path.join(rootDir, "outside");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    initGitRepo(repoDir);

    const outsideSecret = path.join(outsideDir, "vault.txt");
    writeFileSync(outsideSecret, "TOP_SECRET_HARDLINK_CHECKPOINT_3380\n");

    // Hardlink outside secret into repo working tree.
    const hardlinkedInRepo = path.join(repoDir, "hl-secret.txt");
    linkSync(outsideSecret, hardlinkedInRepo);

    // Add a benign single-link untracked file and a FIFO in the repo.
    writeFileSync(path.join(repoDir, "benign.txt"), "safe content\n");
    const fifoInRepo = path.join(repoDir, "named.fifo");
    tryCreateFifo(fifoInRepo);

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const point = await ux.createCheckpoint(repoDir, "term-1", "turn-1");

    const absRepo = path.resolve(repoDir);
    const repoHash = createHash("sha256")
      .update(absRepo)
      .digest("hex")
      .slice(0, 32);
    const shadowDir = path.join(stateDir, "checkpoints", repoHash);
    const treeFiles = execFileSync(
      "git",
      ["--git-dir", shadowDir, "ls-tree", "-r", "--name-only", point.tree_oid],
      { encoding: "utf8" },
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    expect(treeFiles).toContain("README.md");
    expect(treeFiles).toContain("benign.txt");
    expect(treeFiles).not.toContain("hl-secret.txt");
    expect(treeFiles).not.toContain("named.fifo");
  });
});
