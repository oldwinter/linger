import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { afterEach, describe, expect, it } from "vitest";

import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import {
  clearLocalmodelsFailure,
  recordLocalmodelsFailure,
  stageLocalmodelsArchive,
  writeSignedManifestSnapshot,
} from "./bundle-store-localmodels.js";
import { ConfigStore } from "./config.js";
import { collectDiagnostics, DiagnosticsModule } from "./diagnostics.js";
import { EventBus, ModuleHost } from "./modules.js";

const tempDirs: string[] = [];
const activeChildren: ChildProcess[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFdsUnder(root: string): number {
  if (process.platform !== "linux") return 0;
  let count = 0;
  for (const entry of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`);
      if (target === root || target.startsWith(`${root}/`)) count += 1;
    } catch {
      // Descriptor closed concurrently while iterating.
    }
  }
  return count;
}

function countTotalOpenFds(): number {
  if (process.platform !== "linux") return 0;
  return readdirSync("/proc/self/fd").length;
}

function makeFifo(fifoPath: string): void {
  execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
}

interface RenameExchangeSwapper {
  stop(): Promise<number>;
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
  if (argc != 4) return 2;
  const char *a = argv[1];
  const char *b = argv[2];
  const char *stop_file = argv[3];
  unsigned long long flips = 0;
  for (int i = 0; i < 64; i++) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  puts("READY");
  fflush(stdout);
  while (access(stop_file, F_OK) != 0) {
    if (exchange_paths(a, b) == 0) flips++;
  }
  printf("FLIPS=%llu\\n", flips);
  fflush(stdout);
  return 0;
}
`;

function compileRenameExchangeBinary(workDir: string): string {
  const srcPath = path.join(workDir, "swapper.c");
  const binPath = path.join(workDir, "swapper");
  if (existsSync(binPath)) return binPath;
  writeFileSync(srcPath, C_RENAMEAT2_SWAPPER, "utf8");
  let lastError: unknown;
  for (const compiler of ["cc", "gcc"]) {
    try {
      execFileSync(compiler, ["-O2", srcPath, "-o", binPath], {
        stdio: "ignore",
      });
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
  workDir: string,
): Promise<RenameExchangeSwapper> {
  const binary = compileRenameExchangeBinary(workDir);
  const child = spawn(binary, [pathA, pathB, stopFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChildren.push(child);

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
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (!readyResolved && stdoutBuf.includes("READY\n")) {
        readyResolved = true;
        resolveReady?.();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(err);
      }
      reject(err);
    });
    child.once("exit", (code) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady?.(
          new Error(`Swapper exited early (${String(code)}): ${stderrBuf}`),
        );
      }
      const match = /FLIPS=(\d+)/u.exec(stdoutBuf);
      resolve(match ? Number.parseInt(match[1]!, 10) : 0);
    });
  });

  await readyPromise;

  return {
    async stop(): Promise<number> {
      try {
        writeFileSync(stopFile, "stop\n");
      } catch {
        child.kill("SIGKILL");
      }
      return exitPromise;
    },
  };
}

function exchangePathsOnce(pathA: string, pathB: string): void {
  execFileSync("python3", [
    "-c",
    "import ctypes, sys; assert ctypes.CDLL('libc.so.6').renameat2(-100, sys.argv[1].encode(), -100, sys.argv[2].encode(), 2) == 0",
    pathA,
    pathB,
  ]);
}

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeDescriptor(
  appVersion: string,
  suffix: string,
  nodeDepsId = "nd-aaaaaaaaaaaaaaaa",
): LocalReleaseDescriptor {
  const mk = (mod: string) => ({
    artifactId: `${mod}-${suffix}`,
    originAppVersion: appVersion,
    sha256: suffix.padEnd(64, "0").slice(0, 64),
    path: `store/${mod}/${mod}-${suffix}`,
  });
  return {
    schema: 1,
    appVersion,
    channel: "stable",
    installedAt: new Date().toISOString(),
    source: "incremental-update",
    compat: {
      minShellVersion: "0.2.0",
      minNativeDepsHash: `sha256:${"a".repeat(64)}`,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 892,
      rollbackSafe: true,
    },
    infra: {
      node: "infra/node/v26",
      postgres: "infra/postgres/pg17",
      voiceTools: "infra/voice-tools/lk1",
      nodeDeps: `infra/node-deps/${nodeDepsId}`,
    },
    modules: {
      web: mk("web"),
      backend: mk("backend"),
    },
  };
}

function makeDiagnosticsHost(
  userData: string,
  home: string,
  output: string,
  outbox: string,
  configDir: string,
): { readonly diagnostics: DiagnosticsModule; readonly host: ModuleHost } {
  const configFile = path.join(configDir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({ diagnosticsUploadUrl: "https://diag.example.com/upload" }),
  );
  const diagnostics = new DiagnosticsModule({
    userData,
    logs: path.join(userData, "logs"),
    home,
    version: "0.18.0",
    output: () => output,
    outbox,
    openFolder: async () => "",
    showFile: () => {},
  });
  const host = new ModuleHost([diagnostics], {
    config: new ConfigStore(configFile),
    log: noopLog,
    bus: new EventBus(),
  });
  return { diagnostics, host };
}

afterEach(() => {
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()!;
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== "linux")(
  "P1-1 (#3807): DiagnosticsModule.start(), prepare(), and collectDiagnostics() dirfd confinement",
  () => {
    it("deletes 0 victim files under static ancestor symlink userData -> victimParent and live renameat2 outbox/nested swaps while still cleaning real stale outbox files", async () => {
      const root = createTempDir("sec-3807-diag-start-");
      const workDir = path.join(root, "work");
      const configDir = path.join(root, "cfg");
      const home = path.join(root, "home");
      const output = path.join(root, "output");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(output, { recursive: true });

      const fdsBefore = countTotalOpenFds();

      // 1. Static ancestor symlink: userData -> victimParent containing victimParent/outbox/precious.txt.
      const victimParent = path.join(root, "victim-parent");
      const victimPrecious = path.join(victimParent, "outbox", "precious.txt");
      mkdirSync(path.dirname(victimPrecious), { recursive: true });
      writeFileSync(victimPrecious, "KEEP_ANCESTOR_VICTIM\n");
      const symlinkUserData = path.join(root, "userData-link");
      symlinkSync(victimParent, symlinkUserData);

      const ancestorCtx = makeDiagnosticsHost(
        symlinkUserData,
        home,
        output,
        path.join(symlinkUserData, "outbox"),
        configDir,
      );
      await ancestorCtx.host.start();
      await ancestorCtx.host.stop("quit");
      expect(existsSync(victimPrecious)).toBe(true);
      expect(readFileSync(victimPrecious, "utf8")).toBe(
        "KEEP_ANCESTOR_VICTIM\n",
      );

      // 2. Live C renameat2(RENAME_EXCHANGE): outbox/nested <-> outbox/nested-swap -> victim2 (80 victim files).
      const userData = path.join(root, "userData-real");
      const outbox = path.join(userData, "outbox");
      const nestedReal = path.join(outbox, "nested");
      const nestedSwap = path.join(outbox, "nested-swap");
      const victim2 = path.join(root, "victim2");
      mkdirSync(nestedReal, { recursive: true });
      mkdirSync(victim2, { recursive: true });

      const victim2Files: string[] = [];
      for (let i = 0; i < 80; i += 1) {
        const vf = path.join(
          victim2,
          `victim-${String(i).padStart(3, "0")}.txt`,
        );
        writeFileSync(vf, `precious-${String(i)}\n`);
        victim2Files.push(vf);
      }
      symlinkSync(victim2, nestedSwap);

      const stopFile = path.join(root, "stop-diag-start");
      const swapper = await startLinuxRenameExchangeSwapper(
        nestedReal,
        nestedSwap,
        stopFile,
        workDir,
      );
      let flips: number;
      try {
        for (let round = 0; round < 20; round += 1) {
          if (!existsSync(outbox)) mkdirSync(outbox, { recursive: true });
          const ctx = makeDiagnosticsHost(
            userData,
            home,
            output,
            outbox,
            configDir,
          );
          await ctx.host.start();
          await ctx.host.stop("quit");
        }
      } finally {
        flips = await swapper.stop();
      }
      expect(flips).toBeGreaterThan(100);
      expect(victim2Files.filter((f) => !existsSync(f))).toEqual([]);

      // 3. Legitimate stale outbox tree is cleaned cleanly.
      const cleanUserData = path.join(root, "userData-clean");
      const cleanOutbox = path.join(cleanUserData, "outbox");
      const staleFile = path.join(cleanOutbox, "sub", "stale.zip");
      mkdirSync(path.dirname(staleFile), { recursive: true });
      writeFileSync(staleFile, "stale-content");
      const cleanCtx = makeDiagnosticsHost(
        cleanUserData,
        home,
        output,
        cleanOutbox,
        configDir,
      );
      await cleanCtx.host.start();
      await cleanCtx.host.stop("quit");
      expect(existsSync(staleFile)).toBe(false);
      expect(existsSync(cleanOutbox)).toBe(false);

      expect(countOpenFdsUnder(root)).toBe(0);
      expect(countTotalOpenFds() - fdsBefore).toBe(0);
    }, 30_000);

    it("writes 0 external .partial or .zip files under static output symlink, hardlink/FIFO targets, and live renameat2 outbox swaps", async () => {
      const root = createTempDir("sec-3807-diag-collect-");
      const workDir = path.join(root, "work");
      const configDir = path.join(root, "cfg");
      const userData = path.join(root, "userData");
      const home = path.join(root, "home");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      mkdirSync(path.join(userData, "logs"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(userData, "logs", "app.log"), "hello\n");

      const fdsBefore = countTotalOpenFds();

      // 1. Static symlink options.output -> victimC must fail closed with 0 files written in victimC.
      const victimC = path.join(root, "victimC");
      mkdirSync(victimC, { recursive: true });
      const symlinkOutput = path.join(root, "output-link");
      symlinkSync(victimC, symlinkOutput);
      await expect(
        collectDiagnostics({
          userData,
          homes: [home],
          output: symlinkOutput,
          summary: { version: "0.18.0" },
        }),
      ).rejects.toThrow();
      expect(readdirSync(victimC)).toEqual([]);

      // 2. Hardlinked target and FIFO target at deterministic archive filename fail closed without modifying victim or hanging.
      const fixedNow = new Date("2027-01-02T12:00:00Z");
      const expectedName = "linger-diagnostics-20270102-120000.zip";
      const realOut = path.join(root, "real-out");
      mkdirSync(realOut, { recursive: true });
      const victimHard = path.join(root, "victim-hard.txt");
      writeFileSync(victimHard, "HARDLINK_SENTINEL\n");
      const targetZip = path.join(realOut, expectedName);
      linkSync(victimHard, targetZip);
      await expect(
        collectDiagnostics({
          userData,
          homes: [home],
          output: realOut,
          summary: {},
          now: fixedNow,
        }),
      ).rejects.toThrow();
      expect(readFileSync(victimHard, "utf8")).toBe("HARDLINK_SENTINEL\n");
      rmSync(targetZip);

      makeFifo(targetZip);
      await expect(
        collectDiagnostics({
          userData,
          homes: [home],
          output: realOut,
          summary: {},
          now: fixedNow,
        }),
      ).rejects.toThrow();
      rmSync(targetZip);

      // 3. Live C renameat2(RENAME_EXCHANGE): outbox <-> outbox-swap -> victim3.
      const outboxReal = path.join(userData, "outbox-race");
      const outboxSwap = path.join(userData, "outbox-race-swap");
      const victim3 = path.join(root, "victim3");
      mkdirSync(outboxReal, { recursive: true });
      mkdirSync(victim3, { recursive: true });
      symlinkSync(victim3, outboxSwap);

      const { diagnostics, host } = makeDiagnosticsHost(
        userData,
        home,
        realOut,
        outboxReal,
        configDir,
      );
      await host.start();
      await diagnostics.sender.start();
      await diagnostics.sender.cancel();
      if (!existsSync(outboxReal)) mkdirSync(outboxReal, { recursive: true });

      const stopFile = path.join(root, "stop-diag-collect");
      const swapper = await startLinuxRenameExchangeSwapper(
        outboxReal,
        outboxSwap,
        stopFile,
        workDir,
      );
      let flips: number;
      try {
        for (let round = 0; round < 20; round += 1) {
          await diagnostics.sender.start();
          await diagnostics.sender.cancel();
          await collectDiagnostics({
            userData,
            homes: [home],
            output: outboxReal,
            summary: { round },
          }).catch(() => undefined);
        }
      } finally {
        flips = await swapper.stop();
      }
      await host.stop("quit");

      expect(flips).toBeGreaterThan(100);
      expect(readdirSync(victim3)).toEqual([]);

      // 4. Legitimate collectDiagnostics still succeeds on clean output dir.
      const ok = await collectDiagnostics({
        userData,
        homes: [home],
        output: realOut,
        summary: { ok: true },
        now: fixedNow,
      });
      expect(existsSync(ok.file)).toBe(true);
      expect(ok.bytes).toBeGreaterThan(0);

      expect(countOpenFdsUnder(root)).toBe(0);
      expect(countTotalOpenFds() - fdsBefore).toBe(0);
    }, 30_000);
  },
);

describe.skipIf(process.platform !== "linux")(
  "P1-2 (#3807): BundleStoreModule and bundle-store-localmodels confinement",
  () => {
    it("blocks static symlinks, ancestor symlinks, hardlinks, and FIFOs across all mutating BundleStoreModule methods", async () => {
      const root = createTempDir("sec-3807-bundle-static-");
      const srcDir = path.join(root, "src");
      const pkgDir = path.join(root, "pkg");
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(path.join(srcDir, "index.html"), "<h1>legit</h1>");
      const packed = await packDeterministicTarZst(srcDir, pkgDir, "web");

      const fdsBefore = countTotalOpenFds();

      // 1. Static symlink <home>/store/web -> victim-web (with art-1/precious.txt).
      const home = path.join(root, "home");
      const victimWeb = path.join(root, "victim-web");
      const victimWebPrecious = path.join(victimWeb, "art-1", "precious.txt");
      mkdirSync(path.dirname(victimWebPrecious), { recursive: true });
      writeFileSync(victimWebPrecious, "DO_NOT_DELETE_WEB\n");
      mkdirSync(path.join(home, "store"), { recursive: true });
      symlinkSync(victimWeb, path.join(home, "store", "web"));

      const store = new BundleStoreModule({ home, target: "linux-x64" });
      await expect(
        store.stageModuleArchive(
          "web",
          "art-1",
          packed.filePath,
          packed.sha256,
        ),
      ).rejects.toThrow();
      expect(readFileSync(victimWebPrecious, "utf8")).toBe(
        "DO_NOT_DELETE_WEB\n",
      );

      // Replace store/web with real dir, plant leaf symlink store/web/art-1 -> victim-art.
      rmSync(path.join(home, "store", "web"));
      mkdirSync(path.join(home, "store", "web"), { recursive: true });
      const victimArt = path.join(root, "victim-art");
      mkdirSync(victimArt, { recursive: true });
      const victimArtPrecious = path.join(victimArt, "precious.txt");
      writeFileSync(victimArtPrecious, "DO_NOT_DELETE_ART\n");
      symlinkSync(victimArt, path.join(home, "store", "web", "art-1"));
      await expect(
        store.stageModuleArchive(
          "web",
          "art-1",
          packed.filePath,
          packed.sha256,
        ),
      ).rejects.toThrow();
      expect(readFileSync(victimArtPrecious, "utf8")).toBe(
        "DO_NOT_DELETE_ART\n",
      );

      // 2. Static symlink <home>/infra/node-deps -> victim-nd.
      const victimNd = path.join(root, "victim-nd");
      const victimNdPrecious = path.join(victimNd, "nd-1", "precious.txt");
      mkdirSync(path.dirname(victimNdPrecious), { recursive: true });
      writeFileSync(victimNdPrecious, "DO_NOT_DELETE_ND\n");
      mkdirSync(path.join(home, "infra"), { recursive: true });
      symlinkSync(victimNd, path.join(home, "infra", "node-deps"));
      await expect(
        store.stageNodeDepsArchive("nd-1", packed.filePath, packed.sha256),
      ).rejects.toThrow();
      expect(readFileSync(victimNdPrecious, "utf8")).toBe("DO_NOT_DELETE_ND\n");

      // 3. Static symlink <home>/state -> victim-state (protect pending, fence, current).
      const victimState = path.join(root, "victim-state");
      mkdirSync(victimState, { recursive: true });
      const victimPending = path.join(victimState, "pending.json");
      const victimFence = path.join(victimState, "upgrade-write-fence");
      const victimCurrent = path.join(victimState, "current.json");
      writeFileSync(
        victimPending,
        JSON.stringify({
          appVersion: "9.9.9",
          releaseFile: "releases/9.9.9/release.json",
          updatedAt: "2027-01-01T00:00:00Z",
        }),
      );
      writeFileSync(victimFence, "VICTIM_FENCE\n");
      writeFileSync(victimCurrent, "VICTIM_CURRENT\n");
      symlinkSync(victimState, path.join(home, "state"));

      await expect(store.clearPending()).rejects.toThrow();
      await expect(store.enableUpgradeWriteFence("1.0.0")).rejects.toThrow();
      await expect(store.clearUpgradeWriteFence()).rejects.toThrow();
      await expect(store.commitPending()).rejects.toThrow();
      expect(existsSync(victimPending)).toBe(true);
      expect(readFileSync(victimFence, "utf8")).toBe("VICTIM_FENCE\n");
      expect(readFileSync(victimCurrent, "utf8")).toBe("VICTIM_CURRENT\n");

      // 4. Static symlink <home>/releases -> victim-rel.
      const victimRel = path.join(root, "victim-rel");
      const victimRelFile = path.join(victimRel, "1.2.3", "release.json");
      mkdirSync(path.dirname(victimRelFile), { recursive: true });
      writeFileSync(victimRelFile, "VICTIM_RELEASE\n");
      symlinkSync(victimRel, path.join(home, "releases"));
      await expect(
        store.writeReleaseDescriptor(makeDescriptor("1.2.3", "111111111111")),
      ).rejects.toThrow();
      expect(readFileSync(victimRelFile, "utf8")).toBe("VICTIM_RELEASE\n");

      // 5. Hardlinked (nlink=2) and FIFO targets inside real <home>/state + hardlinked/FIFO archive inputs.
      rmSync(path.join(home, "state"));
      rmSync(path.join(home, "releases"));
      mkdirSync(path.join(home, "state"), { recursive: true });
      mkdirSync(path.join(home, "releases"), { recursive: true });
      const victimLinkSrc = path.join(root, "victim-link-src.txt");
      writeFileSync(victimLinkSrc, "HARDLINK_VICTIM\n");
      linkSync(victimLinkSrc, path.join(home, "state", "upgrade-write-fence"));
      linkSync(victimLinkSrc, path.join(home, "state", "pending.json"));
      await expect(store.enableUpgradeWriteFence("1.0.0")).rejects.toThrow();
      await expect(store.clearUpgradeWriteFence()).rejects.toThrow();
      await expect(store.clearPending()).rejects.toThrow();
      expect(readFileSync(victimLinkSrc, "utf8")).toBe("HARDLINK_VICTIM\n");
      rmSync(path.join(home, "state", "upgrade-write-fence"));
      rmSync(path.join(home, "state", "pending.json"));

      makeFifo(path.join(home, "state", "upgrade-write-fence"));
      await expect(store.enableUpgradeWriteFence("1.0.0")).rejects.toThrow();
      await expect(store.clearUpgradeWriteFence()).rejects.toThrow();
      rmSync(path.join(home, "state", "upgrade-write-fence"));

      const hardArchive = path.join(pkgDir, "hard.tar.zst");
      linkSync(packed.filePath, hardArchive);
      await expect(
        store.stageModuleArchive("web", "art-hard", hardArchive, packed.sha256),
      ).rejects.toThrow();
      rmSync(hardArchive);
      const fifoArchive = path.join(pkgDir, "fifo.tar.zst");
      makeFifo(fifoArchive);
      await expect(
        store.stageModuleArchive("web", "art-fifo", fifoArchive, packed.sha256),
      ).rejects.toThrow();
      rmSync(fifoArchive);

      // 6. Ancestor symlink <home> -> victim-home rejected fail-closed.
      const victimHome = path.join(root, "victim-home");
      mkdirSync(path.join(victimHome, "state"), { recursive: true });
      const vhFence = path.join(victimHome, "state", "upgrade-write-fence");
      writeFileSync(vhFence, "ANCESTOR_FENCE\n");
      const linkedHome = path.join(root, "linked-home");
      symlinkSync(victimHome, linkedHome);
      const linkedStore = new BundleStoreModule({
        home: linkedHome,
        target: "linux-x64",
      });
      await expect(
        linkedStore.enableUpgradeWriteFence("2.0.0"),
      ).rejects.toThrow();
      await expect(linkedStore.clearUpgradeWriteFence()).rejects.toThrow();
      expect(readFileSync(vhFence, "utf8")).toBe("ANCESTOR_FENCE\n");

      expect(countOpenFdsUnder(root)).toBe(0);
      expect(countTotalOpenFds() - fdsBefore).toBe(0);
    });

    it("protects outside victims under live C renameat2(RENAME_EXCHANGE) across stageModuleArchive, stageNodeDepsArchive, state pointers/fence, and writeReleaseDescriptor", async () => {
      const root = createTempDir("sec-3807-bundle-race-");
      const workDir = path.join(root, "work");
      const home = path.join(root, "home");
      const srcDir = path.join(root, "src");
      const pkgDir = path.join(root, "pkg");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(path.join(home, "store", "web"), { recursive: true });
      mkdirSync(path.join(home, "infra", "node-deps"), { recursive: true });
      mkdirSync(path.join(home, "state"), { recursive: true });
      mkdirSync(path.join(home, "releases"), { recursive: true });
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(path.join(srcDir, "app.js"), "console.log('ok');\n");
      const packed = await packDeterministicTarZst(srcDir, pkgDir, "web");

      const store = new BundleStoreModule({ home, target: "linux-x64" });
      const fdsBefore = countTotalOpenFds();

      // 1. Live renameat2 on <home>/store/web <-> web-swap -> victim-web.
      const victimWeb = path.join(root, "victim-web");
      mkdirSync(path.join(victimWeb, "art-race"), { recursive: true });
      const victimWebFiles: string[] = [];
      for (let i = 0; i < 24; i += 1) {
        const vf = path.join(victimWeb, "art-race", `keep-${String(i)}.txt`);
        writeFileSync(vf, `keep-web-${String(i)}\n`);
        victimWebFiles.push(vf);
      }
      const webDir = path.join(home, "store", "web");
      const webSwap = path.join(home, "store", "web-swap");
      symlinkSync(victimWeb, webSwap);

      const webSwapper = await startLinuxRenameExchangeSwapper(
        webDir,
        webSwap,
        path.join(root, "stop-web"),
        workDir,
      );
      let webFlips: number;
      try {
        for (let round = 0; round < 15; round += 1) {
          await store
            .stageModuleArchive(
              "web",
              "art-race",
              packed.filePath,
              packed.sha256,
            )
            .catch(() => undefined);
        }
      } finally {
        webFlips = await webSwapper.stop();
      }
      if (lstatSync(webDir).isSymbolicLink())
        exchangePathsOnce(webDir, webSwap);
      expect(webFlips).toBeGreaterThan(100);
      expect(victimWebFiles.filter((f) => !existsSync(f))).toEqual([]);
      expect(readdirSync(victimWeb)).toEqual(["art-race"]);

      // 1b. Live renameat2 on <home>/infra/node-deps <-> node-deps-swap -> victim-nd.
      const victimNd = path.join(root, "victim-nd-race");
      mkdirSync(path.join(victimNd, "nd-race"), { recursive: true });
      const victimNdFiles: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        const vf = path.join(victimNd, "nd-race", `keep-${String(i)}.txt`);
        writeFileSync(vf, `keep-nd-${String(i)}\n`);
        victimNdFiles.push(vf);
      }
      const ndDir = path.join(home, "infra", "node-deps");
      const ndSwap = path.join(home, "infra", "node-deps-swap");
      symlinkSync(victimNd, ndSwap);

      const ndSwapper = await startLinuxRenameExchangeSwapper(
        ndDir,
        ndSwap,
        path.join(root, "stop-nd"),
        workDir,
      );
      let ndFlips: number;
      try {
        for (let round = 0; round < 15; round += 1) {
          await store
            .stageNodeDepsArchive("nd-race", packed.filePath, packed.sha256)
            .catch(() => undefined);
        }
      } finally {
        ndFlips = await ndSwapper.stop();
      }
      if (lstatSync(ndDir).isSymbolicLink()) exchangePathsOnce(ndDir, ndSwap);
      expect(ndFlips).toBeGreaterThan(100);
      expect(victimNdFiles.filter((f) => !existsSync(f))).toEqual([]);
      expect(readdirSync(victimNd)).toEqual(["nd-race"]);

      // 2. Live renameat2 on <home>/state <-> state-swap -> victim-state.
      const victimState = path.join(root, "victim-state");
      mkdirSync(victimState, { recursive: true });
      const vFence = path.join(victimState, "upgrade-write-fence");
      const vPending = path.join(victimState, "pending.json");
      const vCurrent = path.join(victimState, "current.json");
      writeFileSync(vFence, "VICTIM_STATE_FENCE\n");
      writeFileSync(vPending, "VICTIM_STATE_PENDING\n");
      writeFileSync(vCurrent, "VICTIM_STATE_CURRENT\n");

      const stateDir = path.join(home, "state");
      const stateSwap = path.join(home, "state-swap");
      symlinkSync(victimState, stateSwap);

      const stateSwapper = await startLinuxRenameExchangeSwapper(
        stateDir,
        stateSwap,
        path.join(root, "stop-state"),
        workDir,
      );
      let stateFlips: number;
      try {
        for (let round = 0; round < 25; round += 1) {
          await store.enableUpgradeWriteFence("1.5.0").catch(() => undefined);
          await store.clearUpgradeWriteFence().catch(() => undefined);
          await store
            .beginPending({
              appVersion: "1.5.0",
              releaseFile: "releases/1.5.0/release.json",
              updatedAt: new Date().toISOString(),
            })
            .catch(() => undefined);
          await store.commitPending().catch(() => undefined);
          await store.clearPending().catch(() => undefined);
        }
      } finally {
        stateFlips = await stateSwapper.stop();
      }
      if (lstatSync(stateDir).isSymbolicLink()) {
        exchangePathsOnce(stateDir, stateSwap);
      }
      expect(stateFlips).toBeGreaterThan(100);
      expect(readFileSync(vFence, "utf8")).toBe("VICTIM_STATE_FENCE\n");
      expect(readFileSync(vPending, "utf8")).toBe("VICTIM_STATE_PENDING\n");
      expect(readFileSync(vCurrent, "utf8")).toBe("VICTIM_STATE_CURRENT\n");

      // 3. Live renameat2 on <home>/releases <-> releases-swap -> victim-rel.
      const victimRel = path.join(root, "victim-rel");
      const vRelFile = path.join(victimRel, "1.9.0", "release.json");
      mkdirSync(path.dirname(vRelFile), { recursive: true });
      writeFileSync(vRelFile, "VICTIM_REL_JSON\n");

      const relDir = path.join(home, "releases");
      const relSwap = path.join(home, "releases-swap");
      symlinkSync(victimRel, relSwap);

      const relSwapper = await startLinuxRenameExchangeSwapper(
        relDir,
        relSwap,
        path.join(root, "stop-rel"),
        workDir,
      );
      let relFlips: number;
      try {
        const desc = makeDescriptor("1.9.0", "999999999999");
        for (let round = 0; round < 20; round += 1) {
          await store.writeReleaseDescriptor(desc).catch(() => undefined);
        }
      } finally {
        relFlips = await relSwapper.stop();
      }
      if (lstatSync(relDir).isSymbolicLink())
        exchangePathsOnce(relDir, relSwap);
      expect(relFlips).toBeGreaterThan(100);
      expect(readFileSync(vRelFile, "utf8")).toBe("VICTIM_REL_JSON\n");

      expect(countOpenFdsUnder(root)).toBe(0);
      expect(countTotalOpenFds() - fdsBefore).toBe(0);
    }, 30_000);

    it("hardens bundle-store-localmodels against static symlinks, hardlinks, FIFOs, and live renameat2 swaps", async () => {
      const root = createTempDir("sec-3807-localmodels-");
      const workDir = path.join(root, "work");
      const home = path.join(root, "home");
      const pkgDir = path.join(root, "pkg");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(path.join(home, "store"), { recursive: true });
      mkdirSync(path.join(home, "state"), { recursive: true });
      mkdirSync(path.join(home, "releases"), { recursive: true });
      mkdirSync(pkgDir, { recursive: true });

      const archivePath = path.join(pkgDir, "lm.tgz");
      const payload = Buffer.from("synthetic-localmodels-archive-payload\n");
      writeFileSync(archivePath, payload);
      const sha256 = createHash("sha256").update(payload).digest("hex");

      const fdsBefore = countTotalOpenFds();

      // 1. Static symlink <home>/store/localmodels -> victim-lm.
      const victimLm = path.join(root, "victim-lm");
      const victimPrecious = path.join(victimLm, "lm-1", "precious.txt");
      mkdirSync(path.dirname(victimPrecious), { recursive: true });
      writeFileSync(victimPrecious, "KEEP_LM_VICTIM\n");
      const lmParent = path.join(home, "store", "localmodels");
      symlinkSync(victimLm, lmParent);

      await expect(
        stageLocalmodelsArchive(
          path.join(lmParent, "lm-1"),
          "localmodels",
          "lm-1",
          archivePath,
          sha256,
        ),
      ).rejects.toThrow();
      expect(readFileSync(victimPrecious, "utf8")).toBe("KEEP_LM_VICTIM\n");

      // 2. Hardlinked and FIFO source archives fail closed.
      rmSync(lmParent);
      mkdirSync(lmParent, { recursive: true });
      const hardSrc = path.join(pkgDir, "hard-lm.tgz");
      linkSync(archivePath, hardSrc);
      await expect(
        stageLocalmodelsArchive(
          path.join(lmParent, "lm-hard"),
          "localmodels",
          "lm-hard",
          hardSrc,
          sha256,
        ),
      ).rejects.toThrow();
      rmSync(hardSrc);
      const fifoSrc = path.join(pkgDir, "fifo-lm.tgz");
      makeFifo(fifoSrc);
      await expect(
        stageLocalmodelsArchive(
          path.join(lmParent, "lm-fifo"),
          "localmodels",
          "lm-fifo",
          fifoSrc,
          sha256,
        ),
      ).rejects.toThrow();
      rmSync(fifoSrc);

      // 3. Static symlink releases/2.1.0 -> victim-rel & hardlinked denylist target.
      const victimRel = path.join(root, "victim-rel-lm");
      mkdirSync(victimRel, { recursive: true });
      const vManifest = path.join(victimRel, "app-manifest.json");
      writeFileSync(vManifest, "KEEP_MANIFEST\n");
      symlinkSync(victimRel, path.join(home, "releases", "2.1.0"));
      await expect(
        writeSignedManifestSnapshot(home, "2.1.0", Buffer.from("{}"), "sig"),
      ).rejects.toThrow();
      expect(readFileSync(vManifest, "utf8")).toBe("KEEP_MANIFEST\n");

      const victimDeny = path.join(root, "victim-deny.json");
      writeFileSync(victimDeny, "KEEP_DENYLIST\n");
      const denyPath = path.join(home, "state", "localmodels-denylist.json");
      linkSync(victimDeny, denyPath);
      await expect(
        recordLocalmodelsFailure(denyPath, {
          version: "0.1.0",
          sha256,
          reason: "probe failed",
        }),
      ).rejects.toThrow();
      await expect(
        clearLocalmodelsFailure(denyPath, "0.1.0", sha256),
      ).rejects.toThrow();
      expect(readFileSync(victimDeny, "utf8")).toBe("KEEP_DENYLIST\n");
      rmSync(denyPath);

      // 4. Live renameat2 on <home>/store/localmodels <-> localmodels-swap -> victim-lm.
      const lmSwap = path.join(home, "store", "localmodels-swap");
      symlinkSync(victimLm, lmSwap);
      const swapper = await startLinuxRenameExchangeSwapper(
        lmParent,
        lmSwap,
        path.join(root, "stop-lm"),
        workDir,
      );
      let flips: number;
      try {
        for (let round = 0; round < 20; round += 1) {
          await stageLocalmodelsArchive(
            path.join(lmParent, "lm-1"),
            "localmodels",
            "lm-1",
            archivePath,
            sha256,
          ).catch(() => undefined);
        }
      } finally {
        flips = await swapper.stop();
      }
      if (lstatSync(lmParent).isSymbolicLink()) {
        exchangePathsOnce(lmParent, lmSwap);
      }
      expect(flips).toBeGreaterThan(100);
      expect(readFileSync(victimPrecious, "utf8")).toBe("KEEP_LM_VICTIM\n");
      expect(readdirSync(victimLm)).toEqual(["lm-1"]);

      // 5. Legitimate staging succeeds cleanly.
      const stagedPath = await stageLocalmodelsArchive(
        path.join(lmParent, "lm-ok"),
        "localmodels",
        "lm-ok",
        archivePath,
        sha256,
      );
      expect(readFileSync(stagedPath)).toEqual(payload);

      expect(countOpenFdsUnder(root)).toBe(0);
      expect(countTotalOpenFds() - fdsBefore).toBe(0);
    }, 30_000);
  },
);
