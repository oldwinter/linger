import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import {
  BundleStoreModule,
  ManualRecoveryPendingError,
  ReleaseDescriptorInUseError,
} from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

async function startStore(home: string, seedDirectory?: string) {
  const store = new BundleStoreModule({
    home,
    seedDirectory,
    target: "darwin-arm64",
  });
  const config = new ConfigStore(path.join(home, "desktop-config.json"));
  const host = new ModuleHost(
    [
      {
        name: "Config",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
      },
      store,
    ],
    { config, log: noopLog, bus: new EventBus() },
  );
  await host.start();
  return { store, host };
}

function makeDescriptor(
  appVersion: string,
  artifactSuffix: string,
  nodeDepsId = "nd-aaaaaaaaaaaaaaaa",
): LocalReleaseDescriptor {
  const mk = (mod: string) => ({
    artifactId: `${mod}-${artifactSuffix}`,
    originAppVersion: appVersion,
    sha256: artifactSuffix.padEnd(64, "0").slice(0, 64),
    path: `store/${mod}/${mod}-${artifactSuffix}`,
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

describe("BundleStoreModule", () => {
  it("stages .tar.zst archives with SHA-256 verification and supports atomic pointer promotion + rollback", async () => {
    const home = await makeTempDir("linger-store-home-");
    const src = await makeTempDir("linger-store-src-");
    const out = await makeTempDir("linger-store-out-");

    await writeFile(path.join(src, "index.html"), "<h1>Linger V2</h1>", "utf8");
    const packed = await packDeterministicTarZst(src, out, "web");

    const { store } = await startStore(home);
    const extracted = await store.stageModuleArchive(
      "web",
      packed.artifactId,
      packed.filePath,
      packed.sha256,
    );
    expect(await readFile(path.join(extracted, "index.html"), "utf8")).toBe(
      "<h1>Linger V2</h1>",
    );
    expect(
      await store.hasVerifiedModule("web", packed.artifactId, packed.sha256),
    ).toBe(true);

    // Rejects wrong sha256
    await expect(
      store.stageModuleArchive(
        "web",
        "web-bad",
        packed.filePath,
        "f".repeat(64),
      ),
    ).rejects.toThrow("digest mismatch");

    // Promote 0.2.14 -> 0.2.15 -> rollback to 0.2.14 + denylist 0.2.15
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.14", "111111111111"),
    );
    await store.beginPending({
      appVersion: "0.2.14",
      releaseFile: "releases/0.2.14/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");

    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.15", "222222222222"),
    );
    await store.beginPending({
      appVersion: "0.2.15",
      releaseFile: "releases/0.2.15/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect((await store.readCurrent())?.appVersion).toBe("0.2.15");
    expect((await store.readPrevious())?.appVersion).toBe("0.2.14");

    const restored = await store.rollbackToPrevious(
      "0.2.15",
      "crash-watchdog",
      "crashed twice",
    );
    expect(restored?.appVersion).toBe("0.2.14");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.15")).toBe(true);

    // Pre-commit failure of 0.2.16 must keep current at 0.2.14 (never double-downgrade to previous)
    await store.writeReleaseDescriptor(
      makeDescriptor("0.2.16", "333333333333"),
    );
    await store.beginPending({
      appVersion: "0.2.16",
      releaseFile: "releases/0.2.16/release.json",
      updatedAt: new Date().toISOString(),
    });
    const preCommitRolled = await store.rollbackToPrevious(
      "0.2.16",
      "healthcheck",
      "probe failed before commit",
    );
    expect(preCommitRolled?.appVersion).toBe("0.2.14");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.readPending()).toBeUndefined();
    expect(await store.isDenylisted("0.2.16")).toBe(true);
  });

  it("imports offline seed on cold start and prunes unreferenced old modules in GC while protecting current + previous", async () => {
    const home = await makeTempDir("linger-seed-home-");
    const seedDir = await makeTempDir("linger-seed-dir-");
    const payloadDir = await makeTempDir("linger-seed-payload-");
    await writeFile(path.join(payloadDir, "hello.txt"), "seed-ok", "utf8");

    const bundleNames = ["web", "backend", "node-native-deps"] as const;
    const bundles: Record<string, unknown> = {};
    for (const name of bundleNames) {
      const packed = await packDeterministicTarZst(payloadDir, seedDir, name);
      bundles[name] = {
        artifactId: packed.artifactId,
        file: packed.fileName,
        sha256: packed.sha256,
        bytes: packed.size,
      };
    }
    await writeFile(
      path.join(seedDir, "seed-manifest.json"),
      JSON.stringify({
        schema: 1,
        appVersion: "0.2.0",
        channel: "stable",
        target: "darwin-arm64",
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
          nodeDeps: "infra/node-deps/nd-aaaaaaaaaaaaaaaa",
        },
        bundles,
      }),
    );

    const { store } = await startStore(home, seedDir);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.0");
    expect(
      existsSync(
        path.join(home, "infra/node-deps/nd-aaaaaaaaaaaaaaaa/verified.json"),
      ),
    ).toBe(true);

    // Create an unreferenced old release + old store module + old node-deps
    const staleRelDir = path.join(home, "releases/0.1.9");
    const staleModDir = path.join(home, "store/web/web-deadbeef0000");
    const staleDepsDir = path.join(home, "infra/node-deps/nd-deadbeef00000000");
    await mkdir(staleRelDir, { recursive: true });
    await mkdir(staleModDir, { recursive: true });
    await mkdir(staleDepsDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(staleRelDir, oldTime, oldTime);
    await utimes(staleModDir, oldTime, oldTime);
    await utimes(staleDepsDir, oldTime, oldTime);

    const gc = await store.gc();
    expect(gc.removedReleases).toContain("0.1.9");
    expect(gc.removedModules).toContain("web/web-deadbeef0000");
    expect(gc.removedNodeDeps).toContain("nd-deadbeef00000000");
    // Current release 0.2.0 remains intact!
    expect(existsSync(path.join(home, "releases/0.2.0/release.json"))).toBe(
      true,
    );
  });

  it("cleans up corrupted pending.json on startup and rejects tar.zst path traversal entries", async () => {
    const home = await makeTempDir("linger-corrupt-home-");
    await mkdir(path.join(home, "state"), { recursive: true });
    await writeFile(
      path.join(home, "state/pending.json"),
      "{truncated-corrupt-json",
      "utf8",
    );

    const { store } = await startStore(home);
    expect(existsSync(path.join(home, "state/pending.json"))).toBe(false);

    // Build a minimal POSIX ustar archive containing a `../escape.txt` entry
    const header = Buffer.alloc(512, 0);
    const name = "../escape.txt";
    header.write(name, 0, "utf8");
    header.write("0000644\0", 100, "utf8");
    header.write("0000000\0", 108, "utf8");
    header.write("0000000\0", 116, "utf8");
    header.write("00000000005\0", 124, "utf8");
    header.write("00000000000\0", 136, "utf8");
    header.fill(0x20, 148, 156);
    header.write("0", 156, "utf8");
    header.write("ustar\0", 257, "utf8");
    header.write("00", 263, "utf8");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8");
    const body = Buffer.alloc(512, 0);
    body.write("pwned", 0, "utf8");
    const trailer = Buffer.alloc(1024, 0);
    const rawTar = Buffer.concat([header, body, trailer]);
    const zstBytes = zstdCompressSync(rawTar);
    const archivePath = path.join(home, "evil.tar.zst");
    await writeFile(archivePath, zstBytes);
    const sha = createHash("sha256").update(zstBytes).digest("hex");

    await expect(
      store.stageModuleArchive("web", "web-evil00000000", archivePath, sha),
    ).rejects.toThrow("Unsafe tar archive entry rejected");

    // Also reject a tar.zst containing a symlink escaping the extraction root.
    const linkHeader = Buffer.alloc(512, 0);
    linkHeader.write("escape-link", 0, "utf8");
    linkHeader.write("0000777\0", 100, "utf8");
    linkHeader.write("0000000\0", 108, "utf8");
    linkHeader.write("0000000\0", 116, "utf8");
    linkHeader.write("00000000000\0", 124, "utf8");
    linkHeader.write("00000000000\0", 136, "utf8");
    linkHeader.fill(0x20, 148, 156);
    linkHeader.write("2", 156, "utf8"); // SYMTYPE
    linkHeader.write("../../etc/passwd", 157, "utf8");
    linkHeader.write("ustar\0", 257, "utf8");
    linkHeader.write("00", 263, "utf8");
    let linkSum = 0;
    for (let i = 0; i < 512; i++) linkSum += linkHeader[i]!;
    linkHeader.write(linkSum.toString(8).padStart(6, "0") + "\0 ", 148, "utf8");
    const rawLinkTar = Buffer.concat([linkHeader, Buffer.alloc(1024, 0)]);
    const linkZst = zstdCompressSync(rawLinkTar);
    const linkArchive = path.join(home, "evil-symlink.tar.zst");
    await writeFile(linkArchive, linkZst);
    const linkSha = createHash("sha256").update(linkZst).digest("hex");
    await expect(
      store.stageModuleArchive("web", "web-evillink0000", linkArchive, linkSha),
    ).rejects.toThrow("Unsafe tar link target escapes destination");
  });

  it("resolves the active V2 backend daemon binary when present and tracks release transitions", async () => {
    const home = await makeTempDir("linger-daemon-home-");
    const { store } = await startStore(home);

    // No active V2 release yet -> fall back to Shell-bundled daemon.
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Active release without a computer-daemon binary -> still falls back.
    const v1 = makeDescriptor("0.2.14", "111111111111");
    await store.writeReleaseDescriptor(v1);
    await store.beginPending({
      appVersion: v1.appVersion,
      releaseFile: `releases/${v1.appVersion}/release.json`,
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Once the backend bundle carries computer-daemon/linger-computer-daemon, it wins.
    const v1Daemon = path.join(
      home,
      v1.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon",
    );
    await mkdir(path.dirname(v1Daemon), { recursive: true });
    await writeFile(v1Daemon, "#!/bin/sh\n", "utf8");
    expect(await store.currentDaemonExecutable("darwin")).toBe(v1Daemon);
    expect(await store.currentDaemonExecutable("win32")).toBeUndefined();

    // Upgrading to v2 immediately points probes to the v2 backend daemon.
    const v2 = makeDescriptor("0.2.15", "222222222222");
    const v2DaemonWin = path.join(
      home,
      v2.modules.backend.path,
      "computer-daemon",
      "linger-computer-daemon.exe",
    );
    await mkdir(path.dirname(v2DaemonWin), { recursive: true });
    await writeFile(v2DaemonWin, "MZ", "utf8");
    await store.writeReleaseDescriptor(v2);
    await store.beginPending({
      appVersion: v2.appVersion,
      releaseFile: `releases/${v2.appVersion}/release.json`,
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();
    expect(await store.currentDaemonExecutable("win32")).toBe(v2DaemonWin);
    expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();

    // Rolling back restores v1's daemon path.
    await store.rollbackToPrevious("0.2.15", "healthcheck", "failed");
    expect(await store.currentDaemonExecutable("darwin")).toBe(v1Daemon);
  });

  it("preserves upgrade-write-fence when pending.json exists and clears only orphaned fences on startup", async () => {
    const home = await makeTempDir("linger-fence-home-");
    const { store, host } = await startStore(home);
    try {
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      const fencePath = await store.enableUpgradeWriteFence("0.1.11-v2test.4");
      expect(fencePath).toBe(path.join(home, "state", "upgrade-write-fence"));
      expect(existsSync(fencePath)).toBe(true);
      await store.clearUpgradeWriteFence();
      expect(existsSync(fencePath)).toBe(false);

      // 1. Orphaned fence WITHOUT pending.json is discarded on startup.
      await store.enableUpgradeWriteFence("0.1.11-v2test.4");
      expect(existsSync(fencePath)).toBe(true);
    } finally {
      await host.stop("quit");
    }

    const restarted1 = await startStore(home);
    try {
      expect(existsSync(restarted1.store.upgradeWriteFencePath)).toBe(false);

      // 2. Fence + valid pending.json MUST BOTH survive BundleStore.start() so
      // ReleaseOrchestrator can recover and pg_restore before unfencing.
      await restarted1.store.enableUpgradeWriteFence("0.1.11-v2test.5");
      await restarted1.store.beginPending({
        appVersion: "0.1.11-v2test.5",
        releaseFile: "releases/0.1.11-v2test.5/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "instances/desktop/backups/pre-0.1.11-v2test.5.dump",
      });
    } finally {
      await restarted1.host.stop("quit");
    }

    const restarted2 = await startStore(home);
    try {
      expect(existsSync(restarted2.store.upgradeWriteFencePath)).toBe(true);
      const pending = await restarted2.store.readPending();
      expect(pending?.appVersion).toBe("0.1.11-v2test.5");
      expect(pending?.dbBackupFile).toBe(
        "instances/desktop/backups/pre-0.1.11-v2test.5.dump",
      );
    } finally {
      await restarted2.host.stop("quit");
    }
  });

  it("rejects path traversal in store/release/seed paths and never follows symlinks in GC or currentDaemonExecutable", async () => {
    const home = await makeTempDir("linger-store-sec-home-");
    const external = await makeTempDir("linger-store-sec-ext-");
    const sentinel = path.join(external, "keep.txt");
    await writeFile(sentinel, "do-not-delete", "utf8");
    const { store, host } = await startStore(home);
    try {
      expect(() => store.moduleDir("web", "../escape")).toThrow(/Unsafe/);
      expect(() => store.nodeDepsDir("../../escape")).toThrow(/Unsafe/);
      await expect(store.readRelease("../escape")).rejects.toThrow(/Unsafe/);
      await expect(
        store.stageModuleArchive("web", "../escape", sentinel, "a".repeat(64)),
      ).rejects.toThrow(/Unsafe/);

      // Reject seed-manifest.json referencing archive outside seedDir.
      const badSeed = await makeTempDir("linger-store-bad-seed-");
      await writeFile(
        path.join(badSeed, "seed-manifest.json"),
        JSON.stringify({
          schema: 1,
          appVersion: "0.2.0",
          channel: "stable",
          target: "darwin-arm64",
          compat: {
            minShellVersion: "0.2.0",
            minNativeDepsHash: `sha256:${"a".repeat(64)}`,
            runnerGatewayProtocol: 1,
            dbSchemaEpoch: 1,
            rollbackSafe: true,
          },
          infra: {
            node: "infra/node/v26",
            postgres: "infra/postgres/pg17",
            voiceTools: "infra/voice-tools/lk1",
            nodeDeps: "infra/node-deps/nd-aaaaaaaaaaaaaaaa",
          },
          bundles: {
            "node-native-deps": {
              artifactId: "nd-1",
              file: "../escape.tar.zst",
              sha256: "a".repeat(64),
              bytes: 10,
            },
            web: {
              artifactId: "web-1",
              file: "web.tar.zst",
              sha256: "a".repeat(64),
              bytes: 10,
            },
            backend: {
              artifactId: "backend-1",
              file: "backend.tar.zst",
              sha256: "a".repeat(64),
              bytes: 10,
            },
          },
        }),
        "utf8",
      );
      await expect(store.importSeed(badSeed)).rejects.toThrow(
        /escapes base directory/,
      );

      if (process.platform !== "win32") {
        // GC must not traverse a symlinked store/<mod> directory or delete external targets.
        const modLink = path.join(home, "store", "web");
        await symlink(external, modLink);
        const relLink = path.join(home, "releases", "0.0.1-symlink");
        await symlink(external, relLink);
        await store.gc({ minAgeMs: 0, nowMs: Date.now() + 10_000 });
        expect(await readFile(sentinel, "utf8")).toBe("do-not-delete");
        expect(await lstat(relLink).catch(() => undefined)).toBeUndefined();
        await rm(modLink, { force: true });

        // currentDaemonExecutable must refuse a symlink pointing outside home.
        const rel = makeDescriptor("0.2.99", "999999999999");
        await store.writeReleaseDescriptor(rel);
        await store.beginPending({
          appVersion: rel.appVersion,
          releaseFile: `releases/${rel.appVersion}/release.json`,
          updatedAt: new Date().toISOString(),
        });
        await store.commitPending();
        const daemonDir = path.join(
          home,
          rel.modules.backend.path,
          "computer-daemon",
        );
        await mkdir(daemonDir, { recursive: true });
        await symlink(sentinel, path.join(daemonDir, "linger-computer-daemon"));
        expect(await store.currentDaemonExecutable("darwin")).toBeUndefined();
      }
    } finally {
      await host.stop("quit");
    }
  });

  it("defers committing a newer Shell seed while active tasks run, protects pending-shell-seed and store/runtime in GC, and promotes on commitDeferredSeed", async () => {
    const home = await makeTempDir("linger-defer-seed-home-");
    const seedV1 = await makeTempDir("linger-seed-v1-");
    const seedV2 = await makeTempDir("linger-seed-v2-");
    const payloadV1 = await makeTempDir("linger-payload-v1-");
    const payloadV2 = await makeTempDir("linger-payload-v2-");
    await writeFile(path.join(payloadV1, "ver.txt"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "ver.txt"), "v2", "utf8");

    const buildSeed = async (
      seedDir: string,
      payloadDir: string,
      appVersion: string,
      depsHash: string,
    ) => {
      const bundles: Record<string, unknown> = {};
      for (const name of ["web", "backend", "node-native-deps"] as const) {
        const packed = await packDeterministicTarZst(payloadDir, seedDir, name);
        bundles[name] = {
          artifactId: packed.artifactId,
          file: packed.fileName,
          sha256: packed.sha256,
          bytes: packed.size,
        };
      }
      await writeFile(
        path.join(seedDir, "seed-manifest.json"),
        JSON.stringify({
          schema: 1,
          appVersion,
          channel: "stable",
          target: "darwin-arm64",
          compat: {
            minShellVersion: appVersion,
            minNativeDepsHash: `sha256:${depsHash}`,
            runnerGatewayProtocol: 1,
            dbSchemaEpoch: 892,
            rollbackSafe: true,
          },
          infra: {
            node: "infra/node/v26",
            postgres: "infra/postgres/pg17",
            voiceTools: "infra/voice-tools/lk1",
            nodeDeps: `infra/node-deps/nd-${depsHash.slice(0, 16)}`,
          },
          bundles,
        }),
      );
    };

    await buildSeed(seedV1, payloadV1, "0.2.0", "a".repeat(64));
    await buildSeed(seedV2, payloadV2, "0.2.1", "b".repeat(64));

    // Cold start seeds v0.2.0 into current.json.
    const first = await startStore(home, seedV1);
    expect((await first.store.readCurrent())?.appVersion).toBe("0.2.0");
    await first.host.stop("quit");

    // Create a staged runtime under store/runtime/daemon that must never be deleted by BundleStore.gc().
    const runtimeDir = path.join(home, "store", "runtime", "daemon", "abc123");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(path.join(runtimeDir, "linger-computer-daemon"), "bin");
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(runtimeDir, oldTime, oldTime);

    // Next Shell boots with v0.2.1 seed while detached tasks are still running -> defer commit!
    const deferChecks: Array<{ currentVersion: string; seedVersion: string }> =
      [];
    const storeV2 = new BundleStoreModule({
      home,
      target: "darwin-arm64",
      seedDirectory: seedV2,
      shouldDeferSeedCommit: (info) => {
        deferChecks.push({ ...info });
        return true;
      },
    });
    const hostV2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        storeV2,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await hostV2.start();
    try {
      // current.json stays at 0.2.0 while pending-shell-seed.json holds 0.2.1!
      expect((await storeV2.readCurrent())?.appVersion).toBe("0.2.0");
      expect((await storeV2.readDeferredSeed())?.appVersion).toBe("0.2.1");
      expect(deferChecks).toEqual([
        { currentVersion: "0.2.0", seedVersion: "0.2.1" },
      ]);

      // GC must skip/protect deferred seed AND must never remove store/runtime/*.
      const gcSkipped = await storeV2.gc({
        minAgeMs: 0,
        skipWhileDeferred: true,
      });
      expect(gcSkipped.removedReleases).toEqual([]);
      const gcForced = await storeV2.gc({
        minAgeMs: 0,
        skipWhileDeferred: false,
      });
      expect(gcForced.removedReleases).not.toContain("0.2.1");
      expect(existsSync(path.join(runtimeDir, "linger-computer-daemon"))).toBe(
        true,
      );
      expect(existsSync(path.join(home, "releases/0.2.1/release.json"))).toBe(
        true,
      );

      // Committing the deferred seed promotes 0.2.1 to current and saves 0.2.0 as previous.
      const promoted = await storeV2.commitDeferredSeed();
      expect(promoted?.appVersion).toBe("0.2.1");
      expect((await storeV2.readCurrent())?.appVersion).toBe("0.2.1");
      expect((await storeV2.readPrevious())?.appVersion).toBe("0.2.0");
      expect(await storeV2.readDeferredSeed()).toBeUndefined();
    } finally {
      await hostV2.stop("quit");
    }
  });

  it("discards corrupt pending-shell-seed.json on start without aborting boot (P2-4)", async () => {
    const home = await makeTempDir("linger-corrupt-deferred-seed-");
    const stateDir = path.join(home, "state");
    await mkdir(stateDir, { recursive: true });
    const corruptSeedPath = path.join(stateDir, "pending-shell-seed.json");
    await writeFile(corruptSeedPath, "{not valid json", "utf8");

    const { store, host } = await startStore(home);
    try {
      expect(existsSync(corruptSeedPath)).toBe(false);
      expect(await store.readDeferredSeed()).toBeUndefined();
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses overwriting active, pending, or applying release descriptors and signed snapshots in place", async () => {
    const home = await makeTempDir("linger-in-use-release-");
    let applyingVersion: string | undefined;
    const store = new BundleStoreModule({
      home,
      target: "darwin-arm64",
      getApplyingVersion: () => applyingVersion,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      const descA = makeDescriptor("2.0.0", "aaaaaaaaaaaa");
      const descB = makeDescriptor("2.0.0", "bbbbbbbbbbbb");
      await store.writeReleaseDescriptor(descA);
      const releasePath = path.join(home, "releases", "2.0.0", "release.json");
      const rawA = await readFile(releasePath, "utf8");

      // 1. Protected while applying in memory via beginApplyingVersion().
      const releaseApplying = store.beginApplyingVersion("2.0.0");
      expect(await store.isVersionInUse("2.0.0")).toBe(true);
      await expect(store.writeReleaseDescriptor(descB)).rejects.toBeInstanceOf(
        ReleaseDescriptorInUseError,
      );
      await expect(
        store.writeSignedManifestSnapshot("2.0.0", Buffer.from("{}"), "sig-b"),
      ).rejects.toBeInstanceOf(ReleaseDescriptorInUseError);
      expect(await readFile(releasePath, "utf8")).toBe(rawA);
      releaseApplying();

      // 2. Protected while applying via getApplyingVersion() hook.
      applyingVersion = "2.0.0";
      expect(await store.isVersionInUse("2.0.0")).toBe(true);
      await expect(store.writeReleaseDescriptor(descB)).rejects.toBeInstanceOf(
        ReleaseDescriptorInUseError,
      );
      expect(await readFile(releasePath, "utf8")).toBe(rawA);
      applyingVersion = undefined;

      // 3. Protected while pending.json references 2.0.0.
      await store.beginPending({
        appVersion: "2.0.0",
        releaseFile: "releases/2.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      expect(await store.isVersionInUse("2.0.0")).toBe(true);
      await expect(store.writeReleaseDescriptor(descB)).rejects.toBeInstanceOf(
        ReleaseDescriptorInUseError,
      );
      expect(await readFile(releasePath, "utf8")).toBe(rawA);

      // 4. Protected once active (current.json), while explicit allowOverwriteActive still works.
      await store.commitPending();
      expect(await store.isVersionInUse("2.0.0")).toBe(true);
      await expect(store.writeReleaseDescriptor(descB)).rejects.toBeInstanceOf(
        ReleaseDescriptorInUseError,
      );
      expect(await readFile(releasePath, "utf8")).toBe(rawA);

      await store.writeReleaseDescriptor(descB, { allowOverwriteActive: true });
      expect((await store.readRelease("2.0.0"))?.modules.backend.sha256).toBe(
        descB.modules.backend.sha256,
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses to overwrite unresolved manual-recovery pending.json in beginPending while allowing same-version shutdown annotation", async () => {
    const home = await makeTempDir("linger-store-manual-recovery-guard-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.enableUpgradeWriteFence("2.0.0");
      await store.beginPending({
        appVersion: "2.0.0",
        releaseFile: "releases/2.0.0/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "backups/pre-2.0.0.dump",
      });
      const pendingPath = path.join(home, "state", "pending.json");
      const rawBefore = await readFile(pendingPath, "utf8");

      expect(await store.hasUnresolvedPendingRecovery()).toBe(true);

      // Candidate v3 must fail closed and preserve v2's pending.json + dbBackupFile byte-for-byte.
      await expect(
        store.beginPending({
          appVersion: "3.0.0",
          releaseFile: "releases/3.0.0/release.json",
          updatedAt: new Date().toISOString(),
        }),
      ).rejects.toBeInstanceOf(ManualRecoveryPendingError);
      expect(await readFile(pendingPath, "utf8")).toBe(rawBefore);

      // Same-version graceful shutdown annotation preserving dbBackupFile remains allowed.
      await store.beginPending({
        appVersion: "2.0.0",
        releaseFile: "releases/2.0.0/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "backups/pre-2.0.0.dump",
        abortedByShutdown: true,
      });
      expect(await store.readPending()).toMatchObject({
        appVersion: "2.0.0",
        dbBackupFile: "backups/pre-2.0.0.dump",
        abortedByShutdown: true,
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("serializes writeReleaseDescriptor and acquireApplyingVersion per version to eliminate check-then-write TOCTOU", async () => {
    const home = await makeTempDir("linger-store-version-lock-toctou-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      const descA = makeDescriptor("2.0.0", "aaaaaaaaaaaa");
      const descB = makeDescriptor("2.0.0", "bbbbbbbbbbbb");
      await store.writeReleaseDescriptor(descA);
      const releasePath = path.join(home, "releases", "2.0.0", "release.json");
      const rawA = await readFile(releasePath, "utf8");

      // Case 1: acquireApplyingVersion enters first and pauses inside readRelease;
      // concurrent writeReleaseDescriptor(B) waits on the per-version lock, observes
      // isVersionInUse === true, and fails closed without overwriting A.
      let enteredRead!: () => void;
      const waitReadEntered = new Promise<void>((resolve) => {
        enteredRead = resolve;
      });
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const origReadRelease = store.readRelease.bind(store);
      const readSpy = vi
        .spyOn(store, "readRelease")
        .mockImplementationOnce(async (ver) => {
          enteredRead();
          await readGate;
          return origReadRelease(ver);
        });

      const acquirePromise = store.acquireApplyingVersion("2.0.0");
      await waitReadEntered;

      const writerBPromise = store.writeReleaseDescriptor(descB);
      let writerSettled = false;
      void writerBPromise.then(
        () => {
          writerSettled = true;
        },
        () => {
          writerSettled = true;
        },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(writerSettled).toBe(false);

      releaseRead();
      const acquired = await acquirePromise;
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(acquired.release?.modules.backend.sha256).toBe(
        descA.modules.backend.sha256,
      );
      await expect(writerBPromise).rejects.toBeInstanceOf(
        ReleaseDescriptorInUseError,
      );
      expect(await readFile(releasePath, "utf8")).toBe(rawA);
      acquired.releaseApplying();

      // Case 2: Writer B enters first and pauses inside isVersionInUse;
      // concurrent acquireApplyingVersion waits for Writer B to finish writing B
      // so the acquired descriptor matches B on disk (never reading A then overwritten by B).
      let enteredInUse!: () => void;
      const waitInUseEntered = new Promise<void>((resolve) => {
        enteredInUse = resolve;
      });
      let releaseInUse!: () => void;
      const inUseGate = new Promise<void>((resolve) => {
        releaseInUse = resolve;
      });
      const origIsVersionInUse = store.isVersionInUse.bind(store);
      vi.spyOn(store, "isVersionInUse").mockImplementationOnce(async (ver) => {
        const result = await origIsVersionInUse(ver);
        enteredInUse();
        await inUseGate;
        return result;
      });

      const writerBFirst = store.writeReleaseDescriptor(descB);
      await waitInUseEntered;
      const acquireAfterB = store.acquireApplyingVersion("2.0.0");
      releaseInUse();

      await writerBFirst;
      const acquiredB = await acquireAfterB;
      expect(acquiredB.release?.modules.backend.sha256).toBe(
        descB.modules.backend.sha256,
      );
      acquiredB.releaseApplying();
    } finally {
      await host.stop("quit");
    }
  });

  it("fails closed in hasUnresolvedPendingRecovery and beginPending on non-ENOENT pending.json read errors", async () => {
    const home = await makeTempDir("linger-store-pending-fail-closed-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      const pendingPath = path.join(home, "state", "pending.json");

      // Absent pending.json (ENOENT) still means no pending recovery.
      expect(await store.hasUnresolvedPendingRecovery()).toBe(false);

      // Seed a protected pending.json with dbBackupFile.
      await store.beginPending({
        appVersion: "2.0.0",
        releaseFile: "releases/2.0.0/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "backups/pre-2.0.0.dump",
      });
      const rawProtected = await readFile(pendingPath, "utf8");

      // Case 1: EACCES on readPending fails closed and refuses to overwrite pending.json.
      const eacces = Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
      const eaccesSpy = vi
        .spyOn(store, "readPending")
        .mockRejectedValue(eacces);
      await expect(store.hasUnresolvedPendingRecovery()).rejects.toMatchObject({
        code: "EACCES",
      });
      await expect(
        store.beginPending({
          appVersion: "2.1.0",
          releaseFile: "releases/2.1.0/release.json",
          updatedAt: new Date().toISOString(),
        }),
      ).rejects.toMatchObject({ code: "EACCES" });
      eaccesSpy.mockRestore();
      expect(await readFile(pendingPath, "utf8")).toBe(rawProtected);

      // Case 2: EBUSY on readPending fails closed and refuses to overwrite pending.json.
      const ebusy = Object.assign(new Error("EBUSY: resource busy"), {
        code: "EBUSY",
      });
      const ebusySpy = vi.spyOn(store, "readPending").mockRejectedValue(ebusy);
      await expect(store.hasUnresolvedPendingRecovery()).rejects.toMatchObject({
        code: "EBUSY",
      });
      await expect(
        store.beginPending({
          appVersion: "2.1.0",
          releaseFile: "releases/2.1.0/release.json",
          updatedAt: new Date().toISOString(),
        }),
      ).rejects.toMatchObject({ code: "EBUSY" });
      ebusySpy.mockRestore();
      expect(await readFile(pendingPath, "utf8")).toBe(rawProtected);

      // Case 3: Corrupt JSON on disk fails closed and refuses to overwrite pending.json.
      const corruptRaw = "{not-valid-json";
      await writeFile(pendingPath, corruptRaw, "utf8");
      await expect(store.hasUnresolvedPendingRecovery()).rejects.toThrow();
      await expect(
        store.beginPending({
          appVersion: "2.1.0",
          releaseFile: "releases/2.1.0/release.json",
          updatedAt: new Date().toISOString(),
        }),
      ).rejects.toThrow();
      expect(await readFile(pendingPath, "utf8")).toBe(corruptRaw);
    } finally {
      await host.stop("quit");
    }
  });
});
