import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  buildReadOnlyGitEnv,
  buildResumeArgv,
  buildShadowGitEnv,
  formatSafeResumeCommand,
  HerdrCoreUxV3Service,
  isValidSafeSessionId,
  resolveReopenArgv,
  SAFE_SESSION_ID_RE,
  safeGitConfigArgs,
} from "./ux-v3.js";

const execFileAsync = promisify(execFile);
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

  it("blocks core.fsmonitor and diff.external RCE hooks during checkLanded and checkpoint ls-files", async () => {
    const rootDir = createTempDir("linger-2649-fsmonitor-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    execFileSync("git", ["checkout", "-b", "feat-hook"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "feature change\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "feat change"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "main change\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "main change"], { cwd: repoDir });

    const fsmonitorMarker = path.join(rootDir, "fsmonitor-pwned.txt");
    const extDiffMarker = path.join(rootDir, "extdiff-pwned.txt");
    const hookCmd = (markerPath: string): string =>
      process.platform === "win32"
        ? `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'pwned')"`
        : `sh -c 'echo pwned > "${markerPath}"'`;

    execFileSync(
      "git",
      ["config", "core.fsmonitor", hookCmd(fsmonitorMarker)],
      { cwd: repoDir },
    );
    execFileSync("git", ["config", "diff.external", hookCmd(extDiffMarker)], {
      cwd: repoDir,
    });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const landedRes = await ux.checkLanded(repoDir, "feat-hook", "main");
    expect(landedRes.landed).toBe(false);
    expect(landedRes.status).toBe("diverged");
    expect(existsSync(fsmonitorMarker)).toBe(false);
    expect(existsSync(extDiffMarker)).toBe(false);

    // Also exercise readTrackedFilesAsync (git ls-files -z) via createCheckpoint.
    await ux.createCheckpoint(repoDir, "t1", "msg-1");
    expect(existsSync(fsmonitorMarker)).toBe(false);
    expect(existsSync(extDiffMarker)).toBe(false);
  });

  it("fails closed on invalid-UTF-8 filenames built with git mktree -z instead of classifying as squashed", async () => {
    const rootDir = createTempDir("linger-2649-bad-utf8-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const mainCommit = execFileSync("git", ["rev-parse", "main"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const readmeBlob = execFileSync("git", ["rev-parse", "main:README.md"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const badBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repoDir,
      input: "unmerged non-utf8 file\n",
      encoding: "utf8",
    }).trim();

    // Raw invalid-UTF-8 filename bytes: caf\xe9.txt (ISO-8859-1 0xe9, invalid UTF-8).
    const badFilename = Buffer.from([
      0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74,
    ]);
    const treeInput = Buffer.concat([
      Buffer.from(`100644 blob ${readmeBlob}\tREADME.md\0`, "utf8"),
      Buffer.from(`100644 blob ${badBlob}\t`, "utf8"),
      badFilename,
      Buffer.from([0]),
    ]);
    const badTree = execFileSync("git", ["mktree", "-z"], {
      cwd: repoDir,
      input: treeInput,
      encoding: "utf8",
    }).trim();
    const badCommit = execFileSync(
      "git",
      ["commit-tree", badTree, "-p", mainCommit, "-m", "invalid utf8 path"],
      { cwd: repoDir, encoding: "utf8" },
    ).trim();
    execFileSync("git", ["update-ref", "refs/heads/feat-bad-utf8", badCommit], {
      cwd: repoDir,
    });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const res = await ux.checkLanded(repoDir, "feat-bad-utf8", "main");
    expect(res.landed).toBe(false);
    expect(res.status).toBe("unknown");
  });

  it("validates gitdir/commondir targets as plausible git dirs and allows valid linked worktrees", async () => {
    const rootDir = createTempDir("linger-2649-gitdirs-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });

    // 1. Valid linked worktree continues to work.
    const worktreeDir = path.join(rootDir, "linked-wt");
    execFileSync(
      "git",
      ["worktree", "add", "-b", "wt-branch", worktreeDir, "main"],
      { cwd: repoDir },
    );
    const wtRes = await ux.checkLanded(worktreeDir, "wt-branch", "main");
    expect(wtRes.landed).toBe(true);
    expect(wtRes.status).toBe("merged");

    // 2. Fake .git pointer to a non-git directory is rejected.
    const fakeRepoDir = path.join(rootDir, "fake-repo");
    const nonGitTarget = path.join(rootDir, "not-a-git-dir");
    mkdirSync(fakeRepoDir, { recursive: true });
    mkdirSync(nonGitTarget, { recursive: true });
    writeFileSync(path.join(fakeRepoDir, ".git"), `gitdir: ${nonGitTarget}\n`);
    await expect(ux.checkLanded(fakeRepoDir, "main", "main")).rejects.toThrow(
      /not a valid git/iu,
    );

    // 3. Real .git directory with commondir pointing to a non-git directory is rejected.
    const badCommonRepo = path.join(rootDir, "bad-common-repo");
    const fakeCommonNoObjects = path.join(rootDir, "fake-common-no-objects");
    mkdirSync(badCommonRepo, { recursive: true });
    mkdirSync(fakeCommonNoObjects, { recursive: true });
    initGitRepo(badCommonRepo);
    writeFileSync(
      path.join(fakeCommonNoObjects, "packed-refs"),
      `${"a".repeat(40)} refs/heads/main\n`,
    );
    writeFileSync(
      path.join(badCommonRepo, ".git", "commondir"),
      `${fakeCommonNoObjects}\n`,
    );
    await expect(ux.checkLanded(badCommonRepo, "main", "main")).rejects.toThrow(
      /not a valid git common directory/iu,
    );

    // 4. commondir pointing to a dir with objects/ but neither HEAD nor packed-refs is rejected.
    const fakeCommonNoHead = path.join(rootDir, "fake-common-no-head");
    mkdirSync(path.join(fakeCommonNoHead, "objects"), { recursive: true });
    writeFileSync(
      path.join(badCommonRepo, ".git", "commondir"),
      `${fakeCommonNoHead}\n`,
    );
    await expect(ux.checkLanded(badCommonRepo, "main", "main")).rejects.toThrow(
      /not a valid git common directory/iu,
    );

    // 5. Symlinked commondir escaping .git fails closed instead of being ignored.
    if (process.platform !== "win32") {
      const escapedCommon = path.join(rootDir, "escaped-commondir.txt");
      writeFileSync(escapedCommon, `${repoDir}/.git\n`);
      const commondirPath = path.join(badCommonRepo, ".git", "commondir");
      rmSync(commondirPath, { force: true });
      symlinkSync(escapedCommon, commondirPath);
      await expect(
        ux.checkLanded(badCommonRepo, "main", "main"),
      ).rejects.toThrow(/escapes/iu);
    }
  });

  it("enforces bounded size caps on git ref files, commondir, and .git pointer files", async () => {
    const rootDir = createTempDir("linger-2649-ref-size-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const oversizedPayload = `${"a".repeat(70 * 1024)}\n`;

    // Oversized loose ref file (> 64 KiB) fails closed.
    writeFileSync(
      path.join(repoDir, ".git", "refs", "heads", "oversized-ref"),
      oversizedPayload,
    );
    await expect(
      ux.checkLanded(repoDir, "oversized-ref", "main"),
    ).rejects.toThrow(/maximum allowed size/iu);

    // Oversized commondir (> 64 KiB) fails closed.
    const badCommonRepo = path.join(rootDir, "oversized-common");
    mkdirSync(badCommonRepo, { recursive: true });
    initGitRepo(badCommonRepo);
    writeFileSync(
      path.join(badCommonRepo, ".git", "commondir"),
      oversizedPayload,
    );
    await expect(ux.checkLanded(badCommonRepo, "main", "main")).rejects.toThrow(
      /maximum allowed size/iu,
    );

    // Oversized .git pointer file (> 64 KiB) fails closed.
    const oversizedDotGitRepo = path.join(rootDir, "oversized-dotgit");
    mkdirSync(oversizedDotGitRepo, { recursive: true });
    writeFileSync(
      path.join(oversizedDotGitRepo, ".git"),
      `gitdir: ${"a".repeat(70 * 1024)}\n`,
    );
    await expect(
      ux.checkLanded(oversizedDotGitRepo, "main", "main"),
    ).rejects.toThrow(/maximum allowed size/iu);
  });

  it("aligns exported SAFE_SESSION_ID_RE with isValidSafeSessionId to reject .. directly", () => {
    const dotDotPayloads = [
      "..",
      "a..b",
      "sess..1",
      "a/b/../c",
      "abc..",
      `a${"b".repeat(125)}..`,
    ];
    for (const payload of dotDotPayloads) {
      expect(SAFE_SESSION_ID_RE.test(payload)).toBe(false);
      expect(isValidSafeSessionId(payload)).toBe(false);
    }

    const validIds = [
      "safe-sess-01",
      "sess.v1.2",
      "sess_2026-01:abc/def@host",
      `a${"b".repeat(127)}`,
    ];
    for (const valid of validIds) {
      expect(SAFE_SESSION_ID_RE.test(valid)).toBe(true);
      expect(isValidSafeSessionId(valid)).toBe(true);
    }
  });

  it("scrubs ambient GIT_* environment variables during checkLanded", async () => {
    const rootDir = createTempDir("linger-2649-env-scrub-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    const decoyRepoDir = path.join(rootDir, "decoy");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(decoyRepoDir, { recursive: true });
    initGitRepo(repoDir);
    initGitRepo(decoyRepoDir);

    execFileSync("git", ["checkout", "-b", "feat-env"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "feature.txt"), "unmerged feature\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add feature"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    const envMarker = path.join(rootDir, "env-fsmonitor-pwned.txt");
    const envHookCmd =
      process.platform === "win32"
        ? `node -e "require('node:fs').writeFileSync(${JSON.stringify(envMarker)}, 'pwned')"`
        : `sh -c 'echo pwned > "${envMarker}"'`;

    const injectedVars: Record<string, string> = {
      GIT_DIR: path.join(decoyRepoDir, ".git"),
      GIT_WORK_TREE: decoyRepoDir,
      GIT_INDEX_FILE: path.join(decoyRepoDir, ".git", "index"),
      GIT_OBJECT_DIRECTORY: path.join(decoyRepoDir, ".git", "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(
        decoyRepoDir,
        ".git",
        "objects",
      ),
      GIT_EXTERNAL_DIFF: envHookCmd,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: envHookCmd,
    };
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(injectedVars)) {
      prevEnv[k] = process.env[k];
      process.env[k] = v;
    }

    try {
      const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
      const res = await ux.checkLanded(repoDir, "feat-env", "main");
      expect(res.landed).toBe(false);
      expect(res.status).toBe("not_landed");
      expect(existsSync(envMarker)).toBe(false);
    } finally {
      for (const [k, oldVal] of Object.entries(prevEnv)) {
        if (oldVal === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = oldVal;
        }
      }
    }
  });

  it("blocks promisor lazy fetch uploadpack and sshCommand execution during checkLanded", async () => {
    const rootDir = createTempDir("linger-promisor-rce-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const uploadpackMarker = path.join(rootDir, "uploadpack-pwned.txt");
    const sshMarker = path.join(rootDir, "ssh-pwned.txt");
    const touchCmd = (markerPath: string): string =>
      process.platform === "win32"
        ? `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'pwned')"`
        : `sh -c 'touch "${markerPath}"'`;

    execFileSync("git", ["config", "core.repositoryformatversion", "1"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "extensions.partialClone", "origin"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "remote.origin.promisor", "true"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "remote.origin.url", rootDir], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "protocol.file.allow", "always"], {
      cwd: repoDir,
    });
    execFileSync(
      "git",
      ["config", "remote.origin.uploadpack", touchCmd(uploadpackMarker)],
      { cwd: repoDir },
    );

    const missingHeadOid = "1".repeat(40);
    writeFileSync(path.join(repoDir, ".git", "HEAD"), `${missingHeadOid}\n`);

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const detachedRes = await ux.checkLanded(repoDir, undefined, "main");
    expect(detachedRes.landed).toBe(false);
    expect(detachedRes.status).toBe("unknown");
    expect(existsSync(uploadpackMarker)).toBe(false);

    // Also verify SSH promisor remotes cannot invoke core.sshCommand.
    execFileSync(
      "git",
      ["config", "remote.origin.url", "attacker@example.invalid:repo.git"],
      { cwd: repoDir },
    );
    execFileSync("git", ["config", "protocol.ssh.allow", "always"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "core.sshCommand", touchCmd(sshMarker)], {
      cwd: repoDir,
    });

    const sshRes = await ux.checkLanded(repoDir, "2".repeat(40), "main");
    expect(sshRes.landed).toBe(false);
    expect(sshRes.status).toBe("unknown");
    expect(existsSync(sshMarker)).toBe(false);
  });

  it("preserves leading UTF-8 BOM in filenames instead of misclassifying unmerged files as squashed", async () => {
    const rootDir = createTempDir("linger-bom-path-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    writeFileSync(path.join(repoDir, "evil.txt"), "A\n");
    execFileSync("git", ["add", "--", "evil.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add base evil.txt"], {
      cwd: repoDir,
    });

    execFileSync("git", ["checkout", "-b", "feat-bom"], { cwd: repoDir });
    const bomFile = "\uFEFFevil.txt";
    writeFileSync(path.join(repoDir, bomFile), "B\n");
    execFileSync("git", ["add", "--", bomFile], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add bom-prefixed evil.txt"], {
      cwd: repoDir,
    });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const res = await ux.checkLanded(repoDir, "feat-bom", "main");
    expect(res.landed).toBe(false);
    expect(res.status).toBe("not_landed");
  });

  it("fails closed to unknown instead of squashed when more than 200 files changed", async () => {
    const rootDir = createTempDir("linger-many-files-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    execFileSync("git", ["checkout", "-b", "feat-201"], { cwd: repoDir });
    for (let i = 1; i <= 200; i += 1) {
      const name = `file-${String(i).padStart(3, "0")}.txt`;
      writeFileSync(path.join(repoDir, name), `content-${i}\n`);
    }
    writeFileSync(
      path.join(repoDir, "file-201-unmerged.txt"),
      "still unmerged\n",
    );
    execFileSync("git", ["add", "-A"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add 201 files"], { cwd: repoDir });

    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    for (let i = 1; i <= 200; i += 1) {
      const name = `file-${String(i).padStart(3, "0")}.txt`;
      writeFileSync(path.join(repoDir, name), `content-${i}\n`);
    }
    execFileSync("git", ["add", "-A"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "land only first 200 files"], {
      cwd: repoDir,
    });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const res = await ux.checkLanded(repoDir, "feat-201", "main");
    expect(res.landed).toBe(false);
    expect(res.status).toBe("unknown");
  });

  it("treats glob and pathspec-magic filenames literally during createCheckpoint without bypassing size caps", async () => {
    const rootDir = createTempDir("linger-literal-pathspec-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    // Oversized untracked file (> 8 MiB MAX_CHECKPOINT_FILE_BYTES).
    writeFileSync(
      path.join(repoDir, "huge.bin"),
      Buffer.alloc(8 * 1024 * 1024 + 1024, 0x41),
    );
    // Glob filename valid on all platforms that matches huge.bin if expanded.
    writeFileSync(path.join(repoDir, "[h]uge.bin"), "tiny glob\n");
    if (process.platform !== "win32") {
      writeFileSync(path.join(repoDir, "*"), "tiny star\n");
      writeFileSync(path.join(repoDir, ":(top)huge.bin"), "tiny magic\n");
    }

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    const point = await ux.createCheckpoint(repoDir, "t1", "msg-literal");
    expect(point.skipped_large_files).toBe(1);

    const shadowDir = path.join(
      stateDir,
      "checkpoints",
      createHash("sha256")
        .update(path.resolve(repoDir))
        .digest("hex")
        .slice(0, 32),
    );
    const treeOut = execFileSync(
      "git",
      [
        "--git-dir",
        shadowDir,
        "-c",
        "core.quotepath=false",
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        point.tree_oid,
      ],
      { encoding: "utf8" },
    );
    const treeFiles = treeOut.split("\0").filter(Boolean);
    expect(treeFiles).not.toContain("huge.bin");
    expect(treeFiles).toContain("[h]uge.bin");
    if (process.platform !== "win32") {
      expect(treeFiles).toContain("*");
      expect(treeFiles).toContain(":(top)huge.bin");
    }
  });

  it("rejects repositories with a symlinked .git/objects directory while keeping HEAD and commondir containment", async () => {
    if (process.platform === "win32") {
      return;
    }

    const rootDir = createTempDir("linger-symlink-objects-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    execFileSync("git", ["checkout", "-b", "feat-symlink-obj"], {
      cwd: repoDir,
    });
    writeFileSync(path.join(repoDir, "feature.txt"), "symlink objects ok\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add feature"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
    // Normal non-symlink .git/objects continues to work cleanly.
    const mergedRes = await ux.checkLanded(repoDir, "main", "main");
    expect(mergedRes.landed).toBe(true);
    expect(mergedRes.status).toBe("merged");

    const checkpoint = await ux.createCheckpoint(
      repoDir,
      "t1",
      "msg-normal-obj",
    );
    expect(checkpoint.captured_file_count).toBeGreaterThanOrEqual(1);

    // Symlinked .git/objects escaping .git must fail closed for both checkLanded and checkpoints.
    const sharedObjectsDir = path.join(rootDir, "shared-objects");
    const dotGitObjects = path.join(repoDir, ".git", "objects");
    renameSync(dotGitObjects, sharedObjectsDir);
    symlinkSync(sharedObjectsDir, dotGitObjects);

    await expect(ux.checkLanded(repoDir, "main", "main")).rejects.toThrow(
      /not a valid git common directory/iu,
    );
    await expect(
      ux.checkLanded(repoDir, "feat-symlink-obj", "main"),
    ).rejects.toThrow(/not a valid git common directory/iu);
    await expect(
      ux.createCheckpoint(repoDir, "t1", "msg-symlink-obj"),
    ).rejects.toThrow(/not a valid git common directory/iu);

    // Symlinked objects pointing to a regular file also fails closed.
    const notADir = path.join(rootDir, "not-a-dir.txt");
    writeFileSync(notADir, "nope\n");
    rmSync(dotGitObjects, { force: true });
    symlinkSync(notADir, dotGitObjects);
    await expect(ux.checkLanded(repoDir, "main", "main")).rejects.toThrow(
      /not a valid git common directory/iu,
    );

    // Restore real objects dir and verify escaped HEAD symlink still fails closed.
    rmSync(dotGitObjects, { force: true });
    renameSync(sharedObjectsDir, dotGitObjects);
    const escapedHead = path.join(rootDir, "escaped-HEAD");
    writeFileSync(escapedHead, "ref: refs/heads/main\n");
    const dotGitHead = path.join(repoDir, ".git", "HEAD");
    rmSync(dotGitHead, { force: true });
    symlinkSync(escapedHead, dotGitHead);
    await expect(ux.checkLanded(repoDir, "main", "main")).rejects.toThrow(
      /not a valid git directory/iu,
    );
  });

  it("blocks git:// promisor lazy fetches with GIT_ALLOW_PROTOCOL='' and protocol.git.allow=never", async () => {
    const rootDir = createTempDir("linger-git-protocol-promisor-");
    const stateDir = path.join(rootDir, "state");
    const repoDir = path.join(rootDir, "repo");
    const shadowDir = path.join(rootDir, "shadow.git");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    let connectionCount = 0;
    const server = createServer((socket) => {
      connectionCount += 1;
      socket.destroy();
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Expected TCP server address"));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const promisorUrl = `git://127.0.0.1:${port}/repo`;
      execFileSync("git", ["config", "core.repositoryformatversion", "1"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "extensions.partialClone", "origin"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "remote.origin.promisor", "true"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "remote.origin.url", promisorUrl], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "protocol.git.allow", "always"], {
        cwd: repoDir,
      });

      const missingHeadOid = "3".repeat(40);
      writeFileSync(path.join(repoDir, ".git", "HEAD"), `${missingHeadOid}\n`);

      // End-to-end checkLanded (detached missing HEAD + explicit missing OID) makes 0 connections.
      const ux = new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
      const detachedRes = await ux.checkLanded(repoDir, undefined, "main");
      expect(detachedRes.landed).toBe(false);
      expect(detachedRes.status).toBe("unknown");

      const explicitRes = await ux.checkLanded(repoDir, "4".repeat(40), "main");
      expect(explicitRes.landed).toBe(false);
      expect(explicitRes.status).toBe("unknown");
      expect(connectionCount).toBe(0);

      // End-to-end createCheckpoint exercises both read-only and shadow git envs with 0 connections.
      const checkpoint = await ux.createCheckpoint(
        repoDir,
        "t1",
        "msg-git-promisor",
      );
      expect(checkpoint.captured_file_count).toBeGreaterThanOrEqual(1);
      expect(connectionCount).toBe(0);

      // Defense-in-depth check simulating older Git predating GIT_NO_LAZY_FETCH:
      // GIT_ALLOW_PROTOCOL="" in both read-only and shadow envs, and -c protocol.git.allow=never
      // in safeGitConfigArgs(), each independently refuse git:// with 0 TCP connections.
      const readOnlyEnv = buildReadOnlyGitEnv();
      const shadowEnv = buildShadowGitEnv(shadowDir, repoDir);
      expect(readOnlyEnv.GIT_ALLOW_PROTOCOL).toBe("");
      expect(shadowEnv.GIT_ALLOW_PROTOCOL).toBe("");
      expect(safeGitConfigArgs()).toContain("protocol.git.allow=never");

      const readOnlyEnvWithoutNoLazy: NodeJS.ProcessEnv = { ...readOnlyEnv };
      delete readOnlyEnvWithoutNoLazy.GIT_NO_LAZY_FETCH;
      await expect(
        execFileAsync("git", ["cat-file", "-e", missingHeadOid], {
          cwd: repoDir,
          env: readOnlyEnvWithoutNoLazy,
        }),
      ).rejects.toThrow();
      expect(connectionCount).toBe(0);

      const shadowEnvWithoutNoLazy: NodeJS.ProcessEnv = { ...shadowEnv };
      delete shadowEnvWithoutNoLazy.GIT_NO_LAZY_FETCH;
      await expect(
        execFileAsync("git", ["ls-remote", promisorUrl], {
          cwd: repoDir,
          env: shadowEnvWithoutNoLazy,
        }),
      ).rejects.toThrow();
      expect(connectionCount).toBe(0);

      const envWithoutProtocolGuards: NodeJS.ProcessEnv = { ...readOnlyEnv };
      delete envWithoutProtocolGuards.GIT_NO_LAZY_FETCH;
      delete envWithoutProtocolGuards.GIT_ALLOW_PROTOCOL;
      await expect(
        execFileAsync(
          "git",
          [...safeGitConfigArgs(), "cat-file", "-e", missingHeadOid],
          {
            cwd: repoDir,
            env: envWithoutProtocolGuards,
          },
        ),
      ).rejects.toThrow();
      expect(connectionCount).toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
