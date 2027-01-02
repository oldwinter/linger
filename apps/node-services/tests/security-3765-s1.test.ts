import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  quarantineCorruptRegistrySync,
  SoulGrowthSymlinkError,
} from "../src/agent/agent-features/soul-growth-lingerx/store-fs.js";
import { encodeExecutionContextRef } from "../src/agent/executor/context-ref.js";
import { createAgentContextHost } from "../src/agent/executor/workspace.js";
import {
  cleanupOwnerClaimFilesByPrefixBestEffort,
  deleteConfinedLedgerEntryFile,
  ensureConfinedLedgerDir,
} from "../src/channels/outbound-intent-ledger-fs.js";
import {
  pinParentDir,
  pinParentDirSync,
  renameConfinedEntryInDirFd,
  renameConfinedEntryInDirFdSync,
  renameConfinedSiblingFile,
  withPinnedDirFd,
  withPinnedDirFdSync,
} from "../src/confined-file-io.js";
import {
  installModelPackage,
  readInstalledModelPackageIntegrity,
  type ModelPackage,
} from "../src/model-packages.js";
import { resolveVoiceRuntime } from "../src/voice/runtime-probe.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return readdirSync(fdDir).length;
}

function countOpenFdsUnder(root: string): number {
  if (process.platform !== "linux") return 0;
  let count = 0;
  for (const entry of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`);
      if (target === root || target.startsWith(`${root}/`)) {
        count += 1;
      }
    } catch {
      // Descriptor closed concurrently while iterating.
    }
  }
  return count;
}

function buildNpmTarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.fill(" ", 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function sha512Integrity(body: Buffer): string {
  return `sha512-${createHash("sha512").update(body).digest("base64")}`;
}

function makeModelPackage(tarball: Buffer): ModelPackage {
  return {
    group: "voice",
    version: "1.0.0",
    integrity: sha512Integrity(tarball),
    tarballs: ["https://registry.example/pkg-1.0.0.tgz"],
  };
}

function fakeFetchTarball(tarball: Buffer): typeof fetch {
  return async () => new Response(new Uint8Array(tarball), { status: 200 });
}

const C_RENAMEAT2_SWAPPER = `
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE 2
#endif

static int exchange_paths(const char *a, const char *b) {
#ifdef SYS_renameat2
  return (int)syscall(SYS_renameat2, AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#else
  return renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE);
#endif
}

int main(int argc, char **argv) {
  if (argc != 5) return 2;
  const char *a = argv[1];
  const char *b = argv[2];
  const char *stop_file = argv[3];
  unsigned long long min_flips = strtoull(argv[4], NULL, 10);
  unsigned long long flips = 0;
  for (int i = 0; i < 64; i++) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  puts("READY");
  fflush(stdout);
  while (access(stop_file, F_OK) != 0 || flips < min_flips) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  printf("FLIPS=%llu\\n", flips);
  fflush(stdout);
  return 0;
}
`;

interface RenameExchangeSwapper {
  stop(): Promise<number>;
}

let cachedSwapperBinary: string | undefined;

function getRenameExchangeBinary(): string {
  if (cachedSwapperBinary && existsSync(cachedSwapperBinary)) {
    return cachedSwapperBinary;
  }
  const buildDir = mkdtempSync(path.join(os.tmpdir(), "linger-3765-c-"));
  tempDirs.push(buildDir);
  const srcPath = path.join(buildDir, "swapper.c");
  const binPath = path.join(buildDir, "swapper");
  writeFileSync(srcPath, C_RENAMEAT2_SWAPPER, "utf8");
  let lastError: unknown;
  for (const compiler of ["cc", "gcc"]) {
    try {
      execFileSync(compiler, ["-O2", srcPath, "-o", binPath], {
        stdio: "ignore",
      });
      cachedSwapperBinary = binPath;
      return binPath;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Failed to compile renameat2 swapper: ${String(lastError)}`);
}

async function startLinuxRenameExchangeSwapper(
  pathA: string,
  pathB: string,
  stopFile: string,
  minFlips = 50_000,
): Promise<RenameExchangeSwapper> {
  const binary = getRenameExchangeBinary();
  const child: ChildProcess = spawn(
    binary,
    [pathA, pathB, stopFile, String(minFlips)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyResolved = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.on("error", (err) => {
      if (!readyResolved) rejectReady?.(err);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (!readyResolved) {
        rejectReady?.(
          new Error(
            `Swapper exited before READY (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
      }
      if (code !== 0) {
        reject(
          new Error(
            `Swapper exited non-zero (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
        return;
      }
      const match = /FLIPS=(\d+)/u.exec(stdoutBuf);
      resolve(match ? Number(match[1]) : 0);
    });
  });

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    if (!readyResolved && stdoutBuf.includes("READY")) {
      readyResolved = true;
      resolveReady?.();
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  await readyPromise;

  return {
    async stop(): Promise<number> {
      writeFileSync(stopFile, "stop\n", "utf8");
      return exitPromise;
    },
  };
}

function openDirFd(dirPath: string): number {
  return openSync(
    dirPath,
    fsConstants.O_RDONLY |
      (fsConstants.O_DIRECTORY ?? 0) |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0),
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    if (cachedSwapperBinary && cachedSwapperBinary.startsWith(dir)) {
      cachedSwapperBinary = undefined;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security #3765 Slice 1/2 — P1-1 model-packages install confinement", () => {
  it("fails closed when AGENT_HOME is a static symlink without deleting or writing outside victim", async () => {
    const base = makeTempDir("linger-3765-p1-1-home-");
    const outsideVictim = path.join(base, "outside-victim");
    const preciousFile = path.join(outsideVictim, "precious.txt");
    const nestedPkgVictim = path.join(
      outsideVictim,
      "models",
      "node_modules",
      "@scope",
      "pkg",
      "precious-nested.txt",
    );
    mkdirSync(path.dirname(nestedPkgVictim), { recursive: true });
    writeFileSync(preciousFile, "KEEP_PRECIOUS\n", "utf8");
    writeFileSync(nestedPkgVictim, "KEEP_NESTED\n", "utf8");

    const symlinkHome = path.join(base, "agent-home-link");
    symlinkSync(outsideVictim, symlinkHome);

    const tarball = buildNpmTarball({
      "package/package.json": '{"name":"@scope/pkg"}',
      "package/payload.bin": "ATTACKER_PAYLOAD",
    });

    const fdsBefore = countOpenFds();
    await expect(
      installModelPackage(
        "@scope/pkg",
        makeModelPackage(tarball),
        { AGENT_HOME: symlinkHome },
        { fetch: fakeFetchTarball(tarball) },
      ),
    ).rejects.toThrow(/symlink|confined/i);

    const victimPreciousDeleted =
      !existsSync(preciousFile) || !existsSync(nestedPkgVictim);
    const externalPayloadWritten = existsSync(
      path.join(
        outsideVictim,
        "models",
        "node_modules",
        "@scope",
        "pkg",
        "payload.bin",
      ),
    );
    expect(victimPreciousDeleted).toBe(false);
    expect(externalPayloadWritten).toBe(false);
    expect(readFileSync(preciousFile, "utf8")).toBe("KEEP_PRECIOUS\n");
    expect(readFileSync(nestedPkgVictim, "utf8")).toBe("KEEP_NESTED\n");
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });

  it("fails closed when models/node_modules/@scope is a static symlink and succeeds on benign installs", async () => {
    const base = makeTempDir("linger-3765-p1-1-scope-");
    const home = path.join(base, "agent-home");
    const nodeModules = path.join(home, "models", "node_modules");
    const outsideScopeVictim = path.join(base, "outside-scope-victim");
    const scopePrecious = path.join(outsideScopeVictim, "precious.txt");
    const pkgPrecious = path.join(outsideScopeVictim, "pkg", "keep.txt");
    mkdirSync(nodeModules, { recursive: true });
    mkdirSync(path.dirname(pkgPrecious), { recursive: true });
    writeFileSync(scopePrecious, "SCOPE_VICTIM_INTACT\n", "utf8");
    writeFileSync(pkgPrecious, "PKG_VICTIM_INTACT\n", "utf8");

    symlinkSync(outsideScopeVictim, path.join(nodeModules, "@scope"));

    const tarball = buildNpmTarball({
      "package/package.json": '{"name":"@scope/pkg"}',
      "package/models/weights.onnx": "model-bytes",
    });
    const fdsBefore = countOpenFds();

    await expect(
      installModelPackage(
        "@scope/pkg",
        makeModelPackage(tarball),
        { AGENT_HOME: home },
        { fetch: fakeFetchTarball(tarball) },
      ),
    ).rejects.toThrow(/symlink|confined/i);

    const victimPreciousDeleted =
      !existsSync(scopePrecious) || !existsSync(pkgPrecious);
    const externalPayloadWritten = existsSync(
      path.join(outsideScopeVictim, "pkg", "models", "weights.onnx"),
    );
    expect(victimPreciousDeleted).toBe(false);
    expect(externalPayloadWritten).toBe(false);

    // Also verify symlinked stale .partial-* and symlinked package target do not delete victims.
    const safeHome = path.join(base, "safe-home");
    const safeScope = path.join(safeHome, "models", "node_modules", "@good");
    mkdirSync(safeScope, { recursive: true });
    const outsidePartialVictim = path.join(base, "outside-partial-victim");
    mkdirSync(outsidePartialVictim, { recursive: true });
    const partialVictimFile = path.join(
      outsidePartialVictim,
      "keep-partial.txt",
    );
    writeFileSync(partialVictimFile, "PARTIAL_INTACT\n", "utf8");
    const oldTime = new Date(Date.now() - 20 * 60_000);
    utimesSync(outsidePartialVictim, oldTime, oldTime);
    symlinkSync(
      outsidePartialVictim,
      path.join(safeScope, "voice.partial-symlink"),
    );

    // Static symlink at models/node_modules/@good/symlink-target -> outsidePkgVictim MUST fail closed.
    const outsidePkgVictim = path.join(base, "outside-pkg-victim");
    mkdirSync(outsidePkgVictim, { recursive: true });
    const pkgTargetPrecious = path.join(outsidePkgVictim, "keep-target.txt");
    writeFileSync(pkgTargetPrecious, "TARGET_VICTIM_INTACT\n", "utf8");
    symlinkSync(outsidePkgVictim, path.join(safeScope, "symlink-target"));
    await expect(
      installModelPackage(
        "@good/symlink-target",
        makeModelPackage(tarball),
        { AGENT_HOME: safeHome },
        { fetch: fakeFetchTarball(tarball) },
      ),
    ).rejects.toThrow(/symlink|directory/i);
    expect(readFileSync(pkgTargetPrecious, "utf8")).toBe(
      "TARGET_VICTIM_INTACT\n",
    );
    expect(existsSync(path.join(outsidePkgVictim, "package.json"))).toBe(false);

    // Benign real stale partial directory IS cleaned up while symlink partial target stays intact.
    const realStalePartial = path.join(safeScope, "voice.partial-stale-real");
    mkdirSync(realStalePartial, { recursive: true });
    writeFileSync(path.join(realStalePartial, "old.tmp"), "stale", "utf8");
    utimesSync(realStalePartial, oldTime, oldTime);

    const benignTarball = buildNpmTarball({
      "package/package.json": '{"name":"@good/voice"}',
      "package/models/vad.onnx": "vad-bytes",
    });
    const pkgMeta = makeModelPackage(benignTarball);
    await installModelPackage(
      "@good/voice",
      pkgMeta,
      { AGENT_HOME: safeHome },
      { fetch: fakeFetchTarball(benignTarball) },
    );

    const installedDir = path.join(safeScope, "voice");
    expect(
      readFileSync(path.join(installedDir, "models", "vad.onnx"), "utf8"),
    ).toBe("vad-bytes");
    expect(readInstalledModelPackageIntegrity(installedDir)).toBe(
      pkgMeta.integrity,
    );
    expect(existsSync(realStalePartial)).toBe(false);
    expect(readFileSync(partialVictimFile, "utf8")).toBe("PARTIAL_INTACT\n");
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });
});

describe("Security #3765 Slice 1/2 — P1-2 Linux renameat2(RENAME_EXCHANGE) TOCTOU closure", () => {
  it("renameConfinedSiblingFile: 0/30 outside victim renames or overwrites under >= 50,000 live RENAME_EXCHANGE flips", async () => {
    const base = makeTempDir("linger-3765-p1-2-rename-");
    const confinedDir = path.join(base, "confined");
    const outsideDir = path.join(base, "outside");
    const swapLink = path.join(base, "swap-link");
    const stopFile = path.join(base, "stop");
    mkdirSync(confinedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, swapLink);

    const victimSrc = path.join(outsideDir, "ledger.json");
    const victimDst = path.join(outsideDir, "ledger.corrupt.json");
    writeFileSync(victimSrc, "OUTSIDE_VICTIM_ORIGINAL\n", "utf8");

    const fdsBefore = countOpenFds();
    const realDirFd = openDirFd(confinedDir);
    let outsideTouched = 0;
    let flips = 0;
    try {
      const swapper = await startLinuxRenameExchangeSwapper(
        confinedDir,
        swapLink,
        stopFile,
        50_000,
      );
      try {
        for (let round = 0; round < 30; round += 1) {
          const srcName = "ledger.json";
          const dstName = `ledger.corrupt.${String(round)}.json`;
          try {
            writeFileSync(
              `/proc/self/fd/${String(realDirFd)}/${srcName}`,
              `round-${String(round)}`,
              "utf8",
            );
          } catch {
            // Ignore transient race if file already exists.
          }
          try {
            await renameConfinedSiblingFile(
              path.join(confinedDir, srcName),
              dstName,
              "Stress sibling",
            );
          } catch {
            // Expected fail-closed rejection when swapLink occupies confinedDir.
          }
          if (
            !existsSync(victimSrc) ||
            readFileSync(victimSrc, "utf8") !== "OUTSIDE_VICTIM_ORIGINAL\n" ||
            existsSync(path.join(outsideDir, dstName)) ||
            existsSync(victimDst)
          ) {
            outsideTouched += 1;
          }
        }
      } finally {
        flips += await swapper.stop();
      }
    } finally {
      closeSync(realDirFd);
    }

    expect(flips).toBeGreaterThanOrEqual(50_000);
    expect(outsideTouched).toBe(0);
    expect(readdirSync(outsideDir)).toEqual(["ledger.json"]);
    expect(readFileSync(victimSrc, "utf8")).toBe("OUTSIDE_VICTIM_ORIGINAL\n");

    // Benign sibling rename works cleanly with 0 FD leaks.
    const benignDir = path.join(base, "benign");
    mkdirSync(benignDir, { recursive: true });
    const benignFile = path.join(benignDir, "state.json");
    writeFileSync(benignFile, '{"ok":true}', "utf8");
    expect(
      await renameConfinedSiblingFile(benignFile, "state.bak", "Benign"),
    ).toBe(true);
    expect(existsSync(benignFile)).toBe(false);
    expect(readFileSync(path.join(benignDir, "state.bak"), "utf8")).toBe(
      '{"ok":true}',
    );
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });

  it("deleteConfinedLedgerEntryFile: 0/30 outside victim deletions under >= 50,000 live RENAME_EXCHANGE flips", async () => {
    const base = makeTempDir("linger-3765-p1-2-del-");
    const persistPath = path.join(base, "ledger.json");
    const confinedDir = path.join(base, "ledger-dir");
    const outsideDir = path.join(base, "outside");
    const swapLink = path.join(base, "swap-link");
    const stopFile = path.join(base, "stop");
    mkdirSync(confinedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, swapLink);

    const filename = "entry-victim.json";
    const outsideVictim = path.join(outsideDir, filename);
    writeFileSync(outsideVictim, "OUTSIDE_LEDGER_VICTIM\n", "utf8");

    const fdsBefore = countOpenFds();
    const realDirFd = openDirFd(confinedDir);
    let outsideDeleted = 0;
    let flips = 0;
    try {
      const swapper = await startLinuxRenameExchangeSwapper(
        confinedDir,
        swapLink,
        stopFile,
        50_000,
      );
      try {
        for (let round = 0; round < 30; round += 1) {
          writeFileSync(
            `/proc/self/fd/${String(realDirFd)}/${filename}`,
            `{"round":${String(round)}}`,
            "utf8",
          );
          deleteConfinedLedgerEntryFile(persistPath, confinedDir, filename);
          if (
            !existsSync(outsideVictim) ||
            readFileSync(outsideVictim, "utf8") !== "OUTSIDE_LEDGER_VICTIM\n"
          ) {
            outsideDeleted += 1;
          }
        }
      } finally {
        flips += await swapper.stop();
      }
    } finally {
      closeSync(realDirFd);
    }

    expect(flips).toBeGreaterThanOrEqual(50_000);
    expect(outsideDeleted).toBe(0);
    expect(readFileSync(outsideVictim, "utf8")).toBe("OUTSIDE_LEDGER_VICTIM\n");

    // Benign delete succeeds cleanly with 0 FD leaks.
    const benignDir = path.join(base, "benign-ledger");
    mkdirSync(benignDir, { recursive: true });
    writeFileSync(path.join(benignDir, filename), '{"ok":1}', "utf8");
    const res = deleteConfinedLedgerEntryFile(persistPath, benignDir, filename);
    expect(res.status).toBe("deleted");
    expect(existsSync(path.join(benignDir, filename))).toBe(false);
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });

  it("cleanupOwnerClaimFilesByPrefixBestEffort: 0/30 outside claim deletions under >= 50,000 live RENAME_EXCHANGE flips", async () => {
    const base = makeTempDir("linger-3765-p1-2-claim-");
    const confinedDir = path.join(base, "ledger-dir");
    const outsideDir = path.join(base, "outside");
    const swapLink = path.join(base, "swap-link");
    const stopFile = path.join(base, "stop");
    mkdirSync(confinedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, swapLink);

    const claimName = "claim__owner1__tok1.claim";
    const outsideVictim = path.join(outsideDir, claimName);
    writeFileSync(outsideVictim, "OUTSIDE_CLAIM_VICTIM\n", "utf8");

    const fdsBefore = countOpenFds();
    const realDirFd = openDirFd(confinedDir);
    let outsideDeleted = 0;
    let flips = 0;
    try {
      const swapper = await startLinuxRenameExchangeSwapper(
        confinedDir,
        swapLink,
        stopFile,
        50_000,
      );
      try {
        for (let round = 0; round < 30; round += 1) {
          writeFileSync(
            `/proc/self/fd/${String(realDirFd)}/${claimName}`,
            `{"round":${String(round)}}`,
            "utf8",
          );
          cleanupOwnerClaimFilesByPrefixBestEffort(
            confinedDir,
            "claim__owner1__",
          );
          if (
            !existsSync(outsideVictim) ||
            readFileSync(outsideVictim, "utf8") !== "OUTSIDE_CLAIM_VICTIM\n"
          ) {
            outsideDeleted += 1;
          }
        }
      } finally {
        flips += await swapper.stop();
      }
    } finally {
      closeSync(realDirFd);
    }

    expect(flips).toBeGreaterThanOrEqual(50_000);
    expect(outsideDeleted).toBe(0);
    expect(readFileSync(outsideVictim, "utf8")).toBe("OUTSIDE_CLAIM_VICTIM\n");

    // Benign claim cleanup removes matching claim files cleanly.
    const benignDir = path.join(base, "benign-claims");
    mkdirSync(benignDir, { recursive: true });
    writeFileSync(path.join(benignDir, claimName), '{"ok":true}', "utf8");
    cleanupOwnerClaimFilesByPrefixBestEffort(benignDir, "claim__owner1__");
    expect(existsSync(path.join(benignDir, claimName))).toBe(false);
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });

  it("quarantineCorruptRegistrySync: 0/30 outside registry.json moves under >= 50,000 live RENAME_EXCHANGE flips", async () => {
    const base = makeTempDir("linger-3765-p1-2-soul-");
    const rootDir = path.join(base, "soul-root");
    const tenantId = "tenant-alpha";
    const tenantDir = path.join(rootDir, "tenants", tenantId);
    const outsideDir = path.join(base, "outside");
    const swapLink = path.join(base, "swap-link");
    const stopFile = path.join(base, "stop");
    mkdirSync(tenantDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, swapLink);

    const outsideRegistry = path.join(outsideDir, "registry.json");
    writeFileSync(outsideRegistry, "OUTSIDE_REGISTRY_VICTIM\n", "utf8");

    const fdsBefore = countOpenFds();
    const realTenantFd = openDirFd(tenantDir);
    let outsideMoved = 0;
    let flips = 0;
    try {
      const swapper = await startLinuxRenameExchangeSwapper(
        tenantDir,
        swapLink,
        stopFile,
        50_000,
      );
      try {
        for (let round = 0; round < 30; round += 1) {
          const backupName = `registry.corrupt.${String(round)}.json`;
          writeFileSync(
            `/proc/self/fd/${String(realTenantFd)}/registry.json`,
            `corrupt-${String(round)}`,
            "utf8",
          );
          try {
            quarantineCorruptRegistrySync(
              rootDir,
              tenantId,
              "registry.json",
              backupName,
            );
          } catch (error) {
            expect(error).toBeInstanceOf(SoulGrowthSymlinkError);
          }
          if (
            !existsSync(outsideRegistry) ||
            readFileSync(outsideRegistry, "utf8") !==
              "OUTSIDE_REGISTRY_VICTIM\n" ||
            existsSync(path.join(outsideDir, backupName))
          ) {
            outsideMoved += 1;
          }
        }
      } finally {
        flips += await swapper.stop();
      }
    } finally {
      closeSync(realTenantFd);
    }

    expect(flips).toBeGreaterThanOrEqual(50_000);
    expect(outsideMoved).toBe(0);
    expect(readdirSync(outsideDir)).toEqual(["registry.json"]);
    expect(readFileSync(outsideRegistry, "utf8")).toBe(
      "OUTSIDE_REGISTRY_VICTIM\n",
    );

    // Benign quarantine moves corrupt registry cleanly.
    const benignRoot = path.join(base, "benign-soul");
    const benignTenant = path.join(benignRoot, "tenants", "t1");
    mkdirSync(benignTenant, { recursive: true });
    writeFileSync(path.join(benignTenant, "registry.json"), "{bad", "utf8");
    expect(
      quarantineCorruptRegistrySync(
        benignRoot,
        "t1",
        "registry.json",
        "registry.corrupt.json",
      ),
    ).toBe(true);
    expect(existsSync(path.join(benignTenant, "registry.json"))).toBe(false);
    expect(
      readFileSync(path.join(benignTenant, "registry.corrupt.json"), "utf8"),
    ).toBe("{bad");
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });

  it("detects post-rename inode mismatch with open-fd pinning (async & sync) and enforces 0700 parent dir modes with 0 FD leaks", async () => {
    const base = makeTempDir("linger-3765-r2-inode-mode-");
    const fdsBefore = countOpenFds();

    // 1. Async renameConfinedEntryInDirFd post-rename inode mismatch detection
    const asyncDir = path.join(base, "async-rename");
    mkdirSync(asyncDir, { recursive: true, mode: 0o700 });
    const asyncSrc = path.join(asyncDir, "source.json");
    const asyncDecoy = path.join(asyncDir, "decoy.json");
    writeFileSync(asyncSrc, '{"orig":1}', "utf8");
    writeFileSync(asyncDecoy, '{"swapped":2}', "utf8");
    const pinnedAsync = await pinParentDir(asyncDir, "R2 async");
    await expect(
      withPinnedDirFd(pinnedAsync, "R2 async", (dirFd) =>
        renameConfinedEntryInDirFd(dirFd, "source.json", "target.json", {
          label: "R2 async",
          disallowOverwrite: true,
          beforeRename: () => {
            renameSync(asyncDecoy, asyncSrc);
          },
        }),
      ),
    ).rejects.toThrow(/destination identity mismatch after rename/i);

    // 2. Sync renameConfinedEntryInDirFdSync post-rename inode mismatch detection
    const syncDir = path.join(base, "sync-rename");
    mkdirSync(syncDir, { recursive: true, mode: 0o700 });
    const syncSrc = path.join(syncDir, "source.json");
    const syncDecoy = path.join(syncDir, "decoy.json");
    writeFileSync(syncSrc, '{"orig":1}', "utf8");
    writeFileSync(syncDecoy, '{"swapped":2}', "utf8");
    const pinnedSync = pinParentDirSync(syncDir, "R2 sync");
    expect(() =>
      withPinnedDirFdSync(pinnedSync, "R2 sync", (dirFd) =>
        renameConfinedEntryInDirFdSync(dirFd, "source.json", "target.json", {
          label: "R2 sync",
          disallowOverwrite: true,
          beforeRename: () => {
            renameSync(syncDecoy, syncSrc);
          },
        }),
      ),
    ).toThrow(/destination identity mismatch after rename/i);

    // 3. Owner-only 0700 mode enforcement on permissive existing ledger & soul-growth dirs
    const ledgerDir = path.join(base, "ledger-permissive");
    mkdirSync(ledgerDir, { recursive: true, mode: 0o755 });
    chmodSync(ledgerDir, 0o755);
    const ensured = ensureConfinedLedgerDir(
      path.join(base, "ledger.json"),
      ledgerDir,
    );
    expect(ensured.ok).toBe(true);
    expect(lstatSync(ledgerDir).mode & 0o777).toBe(0o700);

    // Read-only owner-only 0500 ledger dir is NOT loosened to 0700.
    const roLedgerDir = path.join(base, "ledger-ro");
    mkdirSync(roLedgerDir, { recursive: true, mode: 0o700 });
    chmodSync(roLedgerDir, 0o500);
    try {
      const roRes = ensureConfinedLedgerDir(
        path.join(base, "ro-ledger.json"),
        roLedgerDir,
      );
      expect(roRes.ok).toBe(true);
      expect(lstatSync(roLedgerDir).mode & 0o777).toBe(0o500);
    } finally {
      chmodSync(roLedgerDir, 0o700);
    }

    // Soul-growth quarantineCorruptRegistrySync tightens permissive 0755 tenant dir to 0700.
    const soulRoot = path.join(base, "soul-mode");
    const soulTenant = path.join(soulRoot, "tenants", "t-mode");
    mkdirSync(soulTenant, { recursive: true, mode: 0o755 });
    chmodSync(soulTenant, 0o755);
    writeFileSync(path.join(soulTenant, "registry.json"), "{bad", "utf8");
    expect(
      quarantineCorruptRegistrySync(
        soulRoot,
        "t-mode",
        "registry.json",
        "registry.corrupt.json",
      ),
    ).toBe(true);
    expect(lstatSync(soulTenant).mode & 0o777).toBe(0o700);

    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });
});

describe("Security #3765 Slice 1/2 — P1-3 & P2-7 executor/workspace confinement", () => {
  it("rejects static symlink scopeRoot on activate() without wiping outside dir or writing doc/comments", async () => {
    const base = makeTempDir("linger-3765-p1-3-ws-");
    const rootPath = path.join(base, "context-host");
    const outsideVictim = path.join(base, "outside-victim");
    const victimSecret = path.join(outsideVictim, "user-secrets.txt");
    const victimDb = path.join(outsideVictim, "important-subdir", "db.sqlite");
    mkdirSync(path.dirname(victimDb), { recursive: true });
    writeFileSync(victimSecret, "TOP_SECRET_USER_DATA\n", "utf8");
    writeFileSync(victimDb, "SQLITE_DATA\n", "utf8");

    // Static symlink rootPath itself MUST be rejected fail-closed.
    const symlinkRoot = path.join(base, "root-link");
    symlinkSync(outsideVictim, symlinkRoot);
    await expect(
      createAgentContextHost({ rootPath: symlinkRoot }),
    ).rejects.toThrow(/symlink/i);

    const fdsBefore = countOpenFds();
    const host = await createAgentContextHost({ rootPath });
    const documentId = "doc-sec-1";
    const ref = { kind: "document" as const, agentId: "agent-sec", documentId };
    const docBytes = Buffer.from("# Sensitive Doc\n", "utf8");
    const docSha256 = createHash("sha256").update(docBytes).digest("hex");

    const staged = await host.stageDocumentProjection({
      agentId: "agent-sec",
      runtimeInstanceKey: encodeExecutionContextRef(ref),
      documentComment: {
        commentsMarkdown: "## Comments\n",
        currentDocument: {
          bytes: new Uint8Array(docBytes),
          documentId,
          filename: "doc.md",
          mediaType: "text/markdown",
          sha256: docSha256,
        },
      },
    });

    // Replace staged.mapping.sourcePath with a static symlink to outsideVictim.
    rmSync(staged.mapping.sourcePath, { recursive: true, force: true });
    symlinkSync(outsideVictim, staged.mapping.sourcePath);

    await expect(staged.activate()).rejects.toThrow(/symlink|directory/i);

    const victimFileWiped = !existsSync(victimSecret);
    const victimSubdirWiped = !existsSync(victimDb);
    const externalDocWritten = existsSync(path.join(outsideVictim, "doc.md"));
    const externalCommentsWritten = existsSync(
      path.join(outsideVictim, "comments.md"),
    );
    expect(victimFileWiped).toBe(false);
    expect(victimSubdirWiped).toBe(false);
    expect(externalDocWritten).toBe(false);
    expect(externalCommentsWritten).toBe(false);
    expect(readFileSync(victimSecret, "utf8")).toBe("TOP_SECRET_USER_DATA\n");
    expect(readFileSync(victimDb, "utf8")).toBe("SQLITE_DATA\n");

    // Restore real scopeRoot with a stale file + subdir and verify benign activate() succeeds.
    rmSync(staged.mapping.sourcePath, { force: true });
    mkdirSync(path.join(staged.mapping.sourcePath, "stale-sub"), {
      recursive: true,
    });
    writeFileSync(
      path.join(staged.mapping.sourcePath, "stale-sub", "old.txt"),
      "old",
      "utf8",
    );
    writeFileSync(
      path.join(staged.mapping.sourcePath, "stale.md"),
      "old-doc",
      "utf8",
    );

    const activated = await staged.activate();
    expect(activated.sourcePath).toBe(staged.mapping.sourcePath);
    expect(
      readFileSync(path.join(staged.mapping.sourcePath, "doc.md"), "utf8"),
    ).toBe("# Sensitive Doc\n");
    expect(
      readFileSync(path.join(staged.mapping.sourcePath, "comments.md"), "utf8"),
    ).toBe("## Comments\n");
    expect(readdirSync(staged.mapping.sourcePath).sort()).toEqual([
      "comments.md",
      "doc.md",
    ]);

    // Bonus P2-7: publishedProjection rejects symlink and hardlink memory.revision markers.
    const roots = await host.ensureAgentRoots("agent-sec");
    mkdirSync(path.join(roots.agentRoot, "memory"), { recursive: true });
    const markerPath = path.join(roots.agentRoot, "memory.revision");
    const outsideMarker = path.join(outsideVictim, "marker.rev");
    writeFileSync(outsideMarker, "r1\n", "utf8");

    symlinkSync(outsideMarker, markerPath);
    await expect(
      host.prepareRuntimeView({
        kind: "meta",
        agentId: "agent-sec",
        roomId: "room-sec",
      }),
    ).rejects.toThrow(/single-link regular file/i);
    rmSync(markerPath, { force: true });

    linkSync(outsideMarker, markerPath);
    await expect(
      host.prepareRuntimeView({
        kind: "meta",
        agentId: "agent-sec",
        roomId: "room-sec",
      }),
    ).rejects.toThrow(/single-link regular file/i);
    rmSync(markerPath, { force: true });

    // Benign single-link regular memory.revision succeeds.
    writeFileSync(markerPath, "r2\n", "utf8");
    const plan = await host.prepareRuntimeView({
      kind: "meta",
      agentId: "agent-sec",
      roomId: "room-sec",
    });
    expect(plan.mappings.some((m) => m.kind === "memory")).toBe(true);
    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });
});

describe("Security #3765 Slice 1/2 — P1-5 voice/runtime-probe confinement", () => {
  const missingSpecifier = () => {
    throw Object.assign(new Error("Cannot find package"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
  };

  it("rejects symlink leaf, symlink ancestor, hardlink, and FIFO entrypoints while accepting benign regular main.js", () => {
    const base = makeTempDir("linger-3765-p1-5-voice-");
    const outsideDir = path.join(base, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const evilWorker = path.join(outsideDir, "evil-worker.js");
    writeFileSync(evilWorker, "throw new Error('evil');\n", "utf8");

    const fdsBefore = countOpenFds();

    // 1. Static symlink leaf: <packs>/voice/node_modules/@linger/voice-runtime/dist/main.js -> outside/evil-worker.js
    const packsLeafSym = path.join(base, "packs-leaf-symlink");
    const leafDist = path.join(
      packsLeafSym,
      "voice",
      "node_modules",
      "@linger",
      "voice-runtime",
      "dist",
    );
    mkdirSync(leafDist, { recursive: true });
    symlinkSync(evilWorker, path.join(leafDist, "main.js"));
    const leafSymResult = resolveVoiceRuntime(
      { LINGER_OPTIONAL_PACKS_DIR: packsLeafSym },
      { resolveSpecifier: missingSpecifier, homeDir: base },
    );
    const acceptedSymlinkEntrypoint = leafSymResult !== undefined;
    expect(acceptedSymlinkEntrypoint).toBe(false);

    // 2. Symlink ancestor: dist -> outside (where outside/main.js exists)
    const outsideDist = path.join(base, "outside-dist");
    mkdirSync(outsideDist, { recursive: true });
    writeFileSync(path.join(outsideDist, "main.js"), "// evil\n", "utf8");
    const packsAncSym = path.join(base, "packs-ancestor-symlink");
    const ancPkgDir = path.join(
      packsAncSym,
      "voice",
      "node_modules",
      "@linger",
      "voice-runtime",
    );
    mkdirSync(ancPkgDir, { recursive: true });
    symlinkSync(outsideDist, path.join(ancPkgDir, "dist"));
    expect(
      resolveVoiceRuntime(
        { LINGER_OPTIONAL_PACKS_DIR: packsAncSym },
        { resolveSpecifier: missingSpecifier, homeDir: base },
      ),
    ).toBeUndefined();

    // 3. Hardlink (nlink === 2) at dist/main.js
    const packsHardlink = path.join(base, "packs-hardlink");
    const hardDist = path.join(
      packsHardlink,
      "voice",
      "node_modules",
      "@linger",
      "voice-runtime",
      "dist",
    );
    mkdirSync(hardDist, { recursive: true });
    linkSync(evilWorker, path.join(hardDist, "main.js"));
    expect(
      lstatSync(path.join(hardDist, "main.js"), { bigint: true }).nlink,
    ).toBe(2n);
    expect(
      resolveVoiceRuntime(
        { LINGER_OPTIONAL_PACKS_DIR: packsHardlink },
        { resolveSpecifier: missingSpecifier, homeDir: base },
      ),
    ).toBeUndefined();

    // 4. Real FIFO (mkfifo) at dist/main.js (optional_pack AND env_dir) — must reject without blocking
    const packsFifo = path.join(base, "packs-fifo");
    const fifoDist = path.join(
      packsFifo,
      "voice",
      "node_modules",
      "@linger",
      "voice-runtime",
      "dist",
    );
    mkdirSync(fifoDist, { recursive: true });
    execFileSync("mkfifo", [path.join(fifoDist, "main.js")], {
      windowsHide: true,
    });
    expect(
      resolveVoiceRuntime(
        { LINGER_OPTIONAL_PACKS_DIR: packsFifo },
        { resolveSpecifier: missingSpecifier, homeDir: base },
      ),
    ).toBeUndefined();

    const envDirFifo = path.join(base, "env-fifo");
    mkdirSync(path.join(envDirFifo, "dist"), { recursive: true });
    execFileSync("mkfifo", [path.join(envDirFifo, "dist", "main.js")], {
      windowsHide: true,
    });
    expect(
      resolveVoiceRuntime(
        { LINGER_VOICE_RUNTIME_DIR: envDirFifo },
        { resolveSpecifier: missingSpecifier, homeDir: base },
      ),
    ).toBeUndefined();

    // 5. Benign regular single-link dist/main.js is accepted cleanly.
    const packsBenign = path.join(base, "packs-benign");
    const benignNodeModules = path.join(packsBenign, "voice", "node_modules");
    const benignPkg = path.join(benignNodeModules, "@linger", "voice-runtime");
    const benignEntry = path.join(benignPkg, "dist", "main.js");
    mkdirSync(path.dirname(benignEntry), { recursive: true });
    writeFileSync(benignEntry, "// valid optional voice runtime\n", "utf8");
    expect(
      resolveVoiceRuntime(
        { LINGER_OPTIONAL_PACKS_DIR: packsBenign },
        { resolveSpecifier: missingSpecifier, homeDir: base },
      ),
    ).toEqual({
      workerEntry: benignEntry,
      source: "optional_pack",
      voiceRuntimeDir: benignPkg,
      extraNodePath: benignNodeModules,
    });

    expect(countOpenFdsUnder(base)).toBe(0);
    expect(countOpenFds() - fdsBefore).toBe(0);
  });
});
