import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  buildResumeArgv,
  formatSafeResumeCommand,
  HerdrCoreUxV3Service,
  isValidSafeSessionId,
  resolveReopenArgv,
} from "./ux-v3.js";

const tempDirs: string[] = [];
const bridges: HerdrCoreLocalBridge[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("HerdrCoreUxV3Service security hardening", () => {
  it("blocks ../ ref traversal, absolute paths, non-ref files, and symlink escapes in checkLanded", async () => {
    const rootDir = createTempDir("linger-2602-traversal-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const secretToken =
      "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567";
    const externalTokenPath = path.join(rootDir, "desktop-bridge.token");
    writeFileSync(externalTokenPath, `${secretToken}\n`);

    // Also place a 64-hex token directly inside .git/ as a non-ref file.
    writeFileSync(
      path.join(repoDir, ".git", "bridge.token"),
      `${secretToken}\n`,
    );

    // Malicious symref inside .git/refs/heads/ attempting traversal.
    writeFileSync(
      path.join(repoDir, ".git", "refs", "heads", "evil-symref"),
      "ref: ../../desktop-bridge.token\n",
    );

    if (process.platform !== "win32") {
      symlinkSync(
        externalTokenPath,
        path.join(repoDir, ".git", "refs", "heads", "evil-symlink"),
      );
    }

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    const maliciousRefs = [
      "../../desktop-bridge.token",
      "refs/heads/../../../../desktop-bridge.token",
      externalTokenPath,
      "..\\..\\desktop-bridge.token",
      "bridge.token",
      "evil-symref",
      "refs/heads/evil-symref",
      "-flag-branch",
      "refs/heads/.hidden",
      "refs/heads/branch.lock",
      "branch@{0}",
      "a..b",
    ];
    if (process.platform !== "win32") {
      maliciousRefs.push("evil-symlink", "refs/heads/evil-symlink");
    }

    for (const badRef of maliciousRefs) {
      let thrown: unknown;
      try {
        await ux.checkLanded(repoDir, badRef, "main");
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `expected branch=${badRef} to be rejected`).toBeInstanceOf(
        Error,
      );
      expect(String(thrown)).not.toContain(secretToken);

      thrown = undefined;
      try {
        await ux.checkLanded(repoDir, "main", badRef);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `expected base=${badRef} to be rejected`).toBeInstanceOf(
        Error,
      );
      expect(String(thrown)).not.toContain(secretToken);
    }

    // Verify HTTP endpoint also rejects traversal with 400 and never leaks the token.
    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      detectorDeps: isolatedDetectorDeps(stateDir),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const res = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=${encodeURIComponent("../../desktop-bridge.token")}&base=main`,
      { headers: { Authorization: `Bearer ${bridge.token()}` } },
    );
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secretToken);
  });

  it("rejects cyclic and overly deep symbolic refs without hanging", async () => {
    const rootDir = createTempDir("linger-2602-symref-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const headsDir = path.join(repoDir, ".git", "refs", "heads");
    writeFileSync(path.join(headsDir, "cycA"), "ref: refs/heads/cycB\n");
    writeFileSync(path.join(headsDir, "cycB"), "ref: refs/heads/cycA\n");
    writeFileSync(
      path.join(headsDir, "selfLoop"),
      "ref: refs/heads/selfLoop\n",
    );

    // Deep chain exceeding max symref depth (16).
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(
        path.join(headsDir, `chain-${i}`),
        `ref: refs/heads/chain-${i + 1}\n`,
      );
    }
    writeFileSync(path.join(headsDir, "chain-20"), "ref: refs/heads/main\n");

    // Valid shallow symref should continue to resolve cleanly.
    writeFileSync(path.join(headsDir, "alias-main"), "ref: refs/heads/main\n");

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    await expect(ux.checkLanded(repoDir, "cycA", "main")).rejects.toThrow(
      /cyclic|depth/iu,
    );
    await expect(ux.checkLanded(repoDir, "selfLoop", "main")).rejects.toThrow(
      /cyclic|depth/iu,
    );
    await expect(ux.checkLanded(repoDir, "chain-0", "main")).rejects.toThrow(
      /depth/iu,
    );

    const valid = await ux.checkLanded(repoDir, "alias-main", "main");
    expect(valid.landed).toBe(true);
    expect(valid.status).toBe("merged");
  }, 3000);

  it("rejects CLI flag injection in session_id and terminates positional codex resume args with --", async () => {
    const flagPayloads = [
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-skip-permissions",
      "-p",
      "-",
      ".hidden",
      "/etc/passwd",
    ];
    for (const payload of flagPayloads) {
      expect(isValidSafeSessionId(payload)).toBe(false);
      expect(buildResumeArgv("codex", payload)).toBeNull();
      expect(buildResumeArgv("claude", payload)).toBeNull();
      expect(buildResumeArgv("pi", payload)).toBeNull();
      expect(
        resolveReopenArgv({ agent: "codex", session_id: payload }).ok,
      ).toBe(false);
      expect(
        resolveReopenArgv({ agent: "claude", session_id: payload }).ok,
      ).toBe(false);
      expect(
        resolveReopenArgv({ resume_cmd: `codex resume -- '${payload}'` }).ok,
      ).toBe(false);
      expect(
        resolveReopenArgv({ resume_cmd: `claude --resume '${payload}'` }).ok,
      ).toBe(false);
    }

    // Valid session IDs succeed, and codex resume inserts `--` before positional session_id.
    expect(isValidSafeSessionId("safe-sess-01")).toBe(true);
    expect(isValidSafeSessionId("sess_2026-01:abc/def@host")).toBe(true);
    expect(buildResumeArgv("codex", "safe-sess-01")).toEqual([
      "codex",
      "resume",
      "--",
      "safe-sess-01",
    ]);
    expect(
      formatSafeResumeCommand(["codex", "resume", "--", "safe-sess-01"]),
    ).toBe("codex resume -- 'safe-sess-01'");
    expect(
      resolveReopenArgv({ resume_cmd: "codex resume -- 'safe-sess-01'" }),
    ).toEqual({
      ok: true,
      argv: ["codex", "resume", "--", "safe-sess-01"],
    });
    // Legacy persisted 3-token codex resume command stays accepted and upgrades to `--`.
    expect(
      resolveReopenArgv({ resume_cmd: "codex resume 'safe-sess-01'" }),
    ).toEqual({
      ok: true,
      argv: ["codex", "resume", "--", "safe-sess-01"],
    });
    expect(buildResumeArgv("claude", "safe-sess-01")).toEqual([
      "claude",
      "--resume",
      "safe-sess-01",
    ]);
    expect(buildResumeArgv("pi", "safe-sess-01")).toEqual([
      "pi",
      "--resume",
      "safe-sess-01",
    ]);

    // End-to-end HTTP rejection via local-bridge.
    const stateDir = createTempDir("linger-2602-cli-state-");
    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      detectorDeps: isolatedDetectorDeps(stateDir),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };

    for (const payload of [
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-skip-permissions",
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}/herdr-core/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          agent: "codex",
          session_id: payload,
          cwd: stateDir,
        }),
      });
      expect(res.status).toBe(400);
    }
  });

  it("handles non-ASCII filenames accurately under core.quotepath=true without false squashed verdicts", async () => {
    const rootDir = createTempDir("linger-2602-utf8-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);
    execFileSync("git", ["config", "core.quotepath", "true"], { cwd: repoDir });

    const nonAsciiFile = "caf\u00e9.txt";
    execFileSync("git", ["checkout", "-b", "feat-utf8"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, nonAsciiFile), "unmerged feature work\n");
    execFileSync("git", ["add", "--", nonAsciiFile], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add non-ascii file"], {
      cwd: repoDir,
    });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    // Unmerged branch adding a non-ASCII file MUST NOT be reported as squashed.
    const unmerged = await ux.checkLanded(repoDir, "feat-utf8", "main");
    expect(unmerged.landed).toBe(false);
    expect(unmerged.status).toBe("not_landed");

    // Diverged non-ASCII file on main MUST be reported as diverged with the unescaped filename.
    execFileSync("git", ["checkout", "-b", "feat-conflict", "feat-utf8"], {
      cwd: repoDir,
    });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    writeFileSync(
      path.join(repoDir, nonAsciiFile),
      "conflicting content on main\n",
    );
    execFileSync("git", ["add", "--", nonAsciiFile], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "conflicting main change"], {
      cwd: repoDir,
    });

    const diverged = await ux.checkLanded(repoDir, "feat-conflict", "main");
    expect(diverged.landed).toBe(false);
    expect(diverged.status).toBe("diverged");
    expect(diverged.conflict_files).toEqual([nonAsciiFile]);

    // After squash-merging feat-utf8 cleanly on a fresh branch, it MUST report squashed.
    execFileSync("git", ["checkout", "-b", "feat-utf8-squash"], {
      cwd: repoDir,
    });
    const secondNonAscii = "na\u00efve \u6d4b\u8bd5.txt";
    writeFileSync(path.join(repoDir, secondNonAscii), "squash me\n");
    execFileSync("git", ["add", "--", secondNonAscii], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add second non-ascii file"], {
      cwd: repoDir,
    });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    execFileSync("git", ["merge", "--squash", "feat-utf8-squash"], {
      cwd: repoDir,
    });
    execFileSync("git", ["commit", "-m", "squash non-ascii feature"], {
      cwd: repoDir,
    });

    const squashed = await ux.checkLanded(repoDir, "feat-utf8-squash", "main");
    expect(squashed.landed).toBe(true);
    expect(squashed.status).toBe("squashed");

    // Deleted non-ASCII file on an unmerged branch must also report not_landed.
    execFileSync("git", ["checkout", "-b", "feat/caf\u00e9-del"], {
      cwd: repoDir,
    });
    rmSync(path.join(repoDir, secondNonAscii));
    execFileSync("git", ["add", "-A"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "delete non-ascii file"], {
      cwd: repoDir,
    });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    const unmergedDel = await ux.checkLanded(
      repoDir,
      "feat/caf\u00e9-del",
      "main",
    );
    expect(unmergedDel.landed).toBe(false);
    expect(unmergedDel.status).toBe("not_landed");

    // Packed refs continue to resolve after git pack-refs --all.
    execFileSync("git", ["pack-refs", "--all"], { cwd: repoDir });
    const packedRes = await ux.checkLanded(repoDir, "feat-utf8-squash", "main");
    expect(packedRes.landed).toBe(true);
    expect(packedRes.status).toBe("squashed");

    // Symlinked packed-refs escaping .git must fail closed.
    if (process.platform !== "win32") {
      const escapedPacked = path.join(rootDir, "external-packed-refs");
      writeFileSync(
        escapedPacked,
        `${"a".repeat(40)} refs/heads/leaked-packed-ref\n`,
      );
      const packedPath = path.join(repoDir, ".git", "packed-refs");
      rmSync(packedPath, { force: true });
      symlinkSync(escapedPacked, packedPath);
      await expect(
        ux.checkLanded(repoDir, "leaked-packed-ref", "main"),
      ).rejects.toThrow(/escapes/iu);
    }
  });
});
