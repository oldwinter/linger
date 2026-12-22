import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { validatePrebuiltP0Artifact } from "./p0-daemon-build.js";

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
    const nonExecBin = path.join(dir, "non-exec");
    const staleBin = path.join(dir, "stale-bin");
    writeFileSync(srcFile, "package main\n");
    writeFileSync(nonExecBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(staleBin, "#!/bin/sh\nexit 0\n");
    chmodSync(nonExecBin, 0o644);
    chmodSync(staleBin, 0o755);

    const staleTime = new Date(Date.now() - 120_000);
    utimesSync(staleBin, staleTime, staleTime);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: "relative/bin",
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/must be an absolute path/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: `${staleBin}\n`,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/stale|control characters/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: `${staleBin}\u0007`,
        kind: "executable",
        sourceRoots: [srcDir],
      }),
    ).rejects.toThrow(/control characters/i);

    await expect(
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "daemon",
        rawPath: "/bin/sh",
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
});
