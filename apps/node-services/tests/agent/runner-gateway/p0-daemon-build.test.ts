import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  daemonSourceRoots,
  ensureP0DaemonBinaries,
  ensureP0FullStackBinaries,
  teamHubCliSourceRoots,
  teamHubSourceRoots,
  validatePrebuiltP0Artifact,
} from "./p0-daemon-build.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("validatePrebuiltP0Artifact (P2-1)", () => {
  it("accepts a fresh executable binary and CLI dir under a trusted root", async () => {
    const dir = makeTempDir("linger-prebuilt-valid-");
    const srcDir = path.join(dir, "src");
    const cliDir = path.join(dir, "cli");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });

    const srcFile = path.join(srcDir, "main.go");
    const binFile = path.join(dir, "linger-computer-daemon");
    const cliEntry = path.join(cliDir, "teamhub.js");
    writeFileSync(srcFile, "package main\n");
    writeFileSync(binFile, "#!/bin/sh\nexit 0\n");
    writeFileSync(cliEntry, "// cli\n");
    chmodSync(binFile, 0o755);

    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(srcFile, oldTime, oldTime);

    const validatedBin = await validatePrebuiltP0Artifact({
      envVar: "LINGER_P0_DAEMON_BINARY",
      label: "linger-computer-daemon",
      rawPath: binFile,
      kind: "executable",
      sourceRoots: [srcDir],
    });
    expect(validatedBin).toContain("linger-computer-daemon");

    const validatedCli = await validatePrebuiltP0Artifact({
      envVar: "LINGER_P0_TEAMHUB_CLI_DIR",
      label: "teamhub-cli",
      rawPath: cliDir,
      kind: "cli-dir",
      sourceRoots: [srcDir],
    });
    expect(validatedCli).toContain("cli");
  });

  it("rejects relative paths, control chars, untrusted roots, non-executable files, missing teamhub.js, and stale binaries", async () => {
    const dir = makeTempDir("linger-prebuilt-invalid-");
    const srcDir = path.join(dir, "src");
    const badCliDir = path.join(dir, "empty-cli");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(badCliDir, { recursive: true });

    const srcFile = path.join(srcDir, "main.go");
    const freshBin = path.join(dir, "fresh-bin");
    const nonExecBin = path.join(dir, "non-exec");
    const staleBin = path.join(dir, "stale-bin");
    writeFileSync(srcFile, "package main\n");
    writeFileSync(freshBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(nonExecBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(staleBin, "#!/bin/sh\nexit 0\n");
    chmodSync(freshBin, 0o755);
    chmodSync(nonExecBin, 0o644);
    chmodSync(staleBin, 0o755);

    const oldSrcTime = new Date(Date.now() - 60_000);
    utimesSync(srcFile, oldSrcTime, oldSrcTime);
    const staleTime = new Date(Date.now() - 120_000);
    utimesSync(staleBin, staleTime, staleTime);

    // Baseline: fresh valid executable passes before control-char wrapping.
    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: freshBin,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).resolves.toContain("fresh-bin");

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: "relative/bin",
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/must be an absolute path/i);

    // Control characters must be rejected BEFORE trim() even when pointing to a fresh valid binary.
    for (const badRawPath of [
      `${freshBin}\n`,
      `${freshBin}\r\n`,
      `\n${freshBin}`,
      `${freshBin}\t`,
      `${freshBin}\u0000`,
      `${freshBin}\u0007`,
    ]) {
      await expect(
        validatePrebuiltP0Artifact({
          envVar: "LINGER_P0_DAEMON_BINARY",
          label: "daemon",
          rawPath: badRawPath,
          kind: "executable",
          sourceRoots: [srcDir],
        }),
      ).rejects.toThrow(/control characters/i);
    }

    const outsideRegularBin = realpathSync("/bin/sh");
    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: outsideRegularBin,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/outside trusted/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: nonExecBin,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/not executable/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_CLI_DIR",
        label: "cli",
        rawPath: badCliDir,
        kind: "cli-dir",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/missing readable teamhub\.js/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: staleBin,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/Stale prebuilt artifact/i);
  });

  it("rejects symlinked artifacts, symlink directory escapes, and symlinked teamhub.js entries", async () => {
    const dir = makeTempDir("linger-prebuilt-symlink-");
    const srcDir = path.join(dir, "src");
    const realBin = path.join(dir, "real-daemon");
    const binLink = path.join(dir, "daemon-symlink");
    const escapeBinLink = path.join(dir, "escape-to-bin-sh");
    const escapeParentLink = path.join(dir, "escape-parent-dir");
    const cliDirWithSymlinkEntry = path.join(dir, "cli-symlink-entry");
    const realTeamhubJs = path.join(dir, "real-teamhub.js");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(cliDirWithSymlinkEntry, { recursive: true });

    const srcFile = path.join(srcDir, "main.go");
    writeFileSync(srcFile, "package main\n");
    writeFileSync(realBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(realTeamhubJs, "// cli\n");
    chmodSync(realBin, 0o755);
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(srcFile, oldTime, oldTime);

    const outsideRegularBin = realpathSync("/bin/sh");
    symlinkSync(realBin, binLink);
    symlinkSync(outsideRegularBin, escapeBinLink);
    symlinkSync(path.dirname(outsideRegularBin), escapeParentLink);
    symlinkSync(realTeamhubJs, path.join(cliDirWithSymlinkEntry, "teamhub.js"));

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: binLink,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/symbolic link/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: escapeBinLink,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/symbolic link|outside trusted/i);

    // Parent directory symlink pointing to a system dir escapes trusted root even if leaf is regular.
    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: path.join(escapeParentLink, path.basename(outsideRegularBin)),
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/outside trusted/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_CLI_DIR",
        label: "cli",
        rawPath: cliDirWithSymlinkEntry,
        kind: "cli-dir",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("checks Go replace and workspace dependency freshness inputs for daemon, teamhub, and teamhub-cli", async () => {
    const dir = makeTempDir("linger-prebuilt-dep-freshness-");
    const appDir = path.join(dir, "app");
    const depDir = path.join(dir, "packages", "secguard-go");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(depDir, { recursive: true });

    const appFile = path.join(appDir, "main.go");
    const depFile = path.join(depDir, "guard.go");
    const binFile = path.join(dir, "daemon-bin");
    writeFileSync(appFile, "package main\n");
    writeFileSync(depFile, "package secguard\n");
    writeFileSync(binFile, "#!/bin/sh\nexit 0\n");
    chmodSync(binFile, 0o755);

    const oldTime = new Date(Date.now() - 120_000);
    const binTime = new Date(Date.now() - 60_000);
    const newerDepTime = new Date(Date.now() - 5_000);
    utimesSync(appFile, oldTime, oldTime);
    utimesSync(binFile, binTime, binTime);
    utimesSync(depFile, newerDepTime, newerDepTime);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: binFile,
        kind: "executable",
        sourceRoots: [appDir, depDir],
      }),
    ).rejects.toThrow(/Stale prebuilt artifact.*guard\.go/i);

    const daemonRoots = daemonSourceRoots();
    expect(
      daemonRoots.some((p) =>
        p.endsWith("contracts/generated/go/runnergateway"),
      ),
    ).toBe(true);
    expect(
      daemonRoots.some((p) => p.endsWith("packages/localmodels-multimodal")),
    ).toBe(true);
    expect(daemonRoots.some((p) => p.endsWith("packages/secguard-go"))).toBe(
      true,
    );

    const teamHubRoots = teamHubSourceRoots();
    expect(teamHubRoots.some((p) => p.endsWith("contracts/generated/go"))).toBe(
      true,
    );
    expect(teamHubRoots.some((p) => p.endsWith("packages/secguard-go"))).toBe(
      true,
    );
    expect(teamHubRoots.some((p) => p.endsWith("/skills"))).toBe(true);

    const cliRoots = teamHubCliSourceRoots();
    expect(cliRoots.some((p) => p.endsWith("packages/service-kit/src"))).toBe(
      true,
    );
    expect(
      cliRoots.some((p) => p.endsWith("packages/wire-contracts/src")),
    ).toBe(true);
    expect(
      cliRoots.some((p) => p.endsWith("packages/document-files/src")),
    ).toBe(true);
    expect(
      cliRoots.some((p) => p.endsWith("contracts/generated/typescript")),
    ).toBe(true);
  });

  it("rejects trailing LF control characters across all 5 prebuilt env vars through ensureP0DaemonBinaries/ensureP0FullStackBinaries (Round 4 P2)", async () => {
    const dir = makeTempDir("linger-prebuilt-entry-lf-");
    const daemonBin = path.join(dir, "linger-computer-daemon");
    const cliDir = path.join(dir, "teamhub-cli");
    const teamhubBin = path.join(dir, "teamhub");
    const migrateBin = path.join(dir, "teamhub-migrate");
    const accountBin = path.join(dir, "teamhub-account");
    mkdirSync(cliDir, { recursive: true });

    const futureTime = new Date(Date.now() + 60_000);
    for (const file of [daemonBin, teamhubBin, migrateBin, accountBin]) {
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
      utimesSync(file, futureTime, futureTime);
    }
    const cliEntry = path.join(cliDir, "teamhub.js");
    writeFileSync(cliEntry, "// fresh cli\n");
    utimesSync(cliEntry, futureTime, futureTime);
    utimesSync(cliDir, futureTime, futureTime);

    const validEnv: NodeJS.ProcessEnv = {
      LINGER_P0_DAEMON_BINARY: daemonBin,
      LINGER_P0_TEAMHUB_CLI_DIR: cliDir,
      LINGER_P0_TEAMHUB_BINARY: teamhubBin,
      LINGER_P0_TEAMHUB_MIGRATE_BINARY: migrateBin,
      LINGER_P0_TEAMHUB_ACCOUNT_BINARY: accountBin,
    };

    // Baseline: clean fresh paths pass both entrypoints.
    await expect(ensureP0DaemonBinaries(validEnv)).resolves.toMatchObject({
      daemon: expect.stringContaining("linger-computer-daemon"),
      cli: expect.stringContaining("teamhub-cli"),
    });
    await expect(ensureP0FullStackBinaries(validEnv)).resolves.toMatchObject({
      daemon: expect.stringContaining("linger-computer-daemon"),
      cli: expect.stringContaining("teamhub-cli"),
      teamhub: expect.stringContaining("teamhub"),
      migrate: expect.stringContaining("teamhub-migrate"),
      account: expect.stringContaining("teamhub-account"),
    });

    // All 5 env vars with a trailing LF MUST be rejected before any trim().
    for (const envVar of [
      "LINGER_P0_DAEMON_BINARY",
      "LINGER_P0_TEAMHUB_CLI_DIR",
      "LINGER_P0_TEAMHUB_BINARY",
      "LINGER_P0_TEAMHUB_MIGRATE_BINARY",
      "LINGER_P0_TEAMHUB_ACCOUNT_BINARY",
    ] as const) {
      const envWithLf: NodeJS.ProcessEnv = {
        ...validEnv,
        [envVar]: `${validEnv[envVar]}\n`,
      };
      await expect(
        ensureP0FullStackBinaries(envWithLf),
        `Expected ensureP0FullStackBinaries to reject trailing LF in ${envVar}`,
      ).rejects.toThrow(/control characters/i);
      if (
        envVar === "LINGER_P0_DAEMON_BINARY" ||
        envVar === "LINGER_P0_TEAMHUB_CLI_DIR"
      ) {
        await expect(
          ensureP0DaemonBinaries(envWithLf),
          `Expected ensureP0DaemonBinaries to reject trailing LF in ${envVar}`,
        ).rejects.toThrow(/control characters/i);
      }
    }
  });
});
