import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import {
  BundleUpdaterModule,
  type BundleUpdaterState,
} from "./bundle-updater.js";
import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import type { AppManifestV3 } from "./update-manifest.js";
import { UpdaterModule } from "./updater.js";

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

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

function makeSignedPayload(manifest: AppManifestV3, privateKey: KeyObject) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const sig = sign(null, bytes, privateKey).toString("base64");
  return { bytes, sig };
}

describe("BundleUpdaterModule", () => {
  it("downloads only changed modules, falls back to mirror on primary failure, and skips cached modules", async () => {
    const home = await makeTempDir("linger-updater-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p2-");
    const out = await makeTempDir("linger-updater-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "index.html"), "v2", "utf8");

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const baseBytes = await readFile(basePack.filePath);
    const webV2Bytes = await readFile(webV2Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "stable-test-install",
    });
    const bus = new EventBus();
    const stagedEvents: Array<{ version: string; changed: readonly string[] }> =
      [];
    bus.on("bundle.staged", (v, changed) =>
      stagedEvents.push({ version: v, changed }),
    );

    const fetchedUrls: string[] = [];
    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;

    const mkRef = (
      id: string,
      pack: typeof basePack,
      primaryBroken = false,
    ) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: primaryBroken
        ? `https://broken.example.com/${id}.tar.zst`
        : `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      ...(primaryBroken
        ? {
            mirrors: [
              `https://mirror.example.com/linger/bundles/${id}/${id}.tar.zst`,
            ],
          }
        : {}),
      sha256: pack.sha256,
      size: pack.size,
    });

    const manifestV2: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.15",
      appVersion: "0.2.15",
      publishedAt: "2026-11-24T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.15",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack, true), // primary fails -> mirror succeeds!
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.14",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifestV2, privateKey);

    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchedUrls.push(url);
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      if (url.startsWith("https://broken.example.com/")) {
        return new Response("down", { status: 503 });
      }
      if (url.includes("/web/")) {
        return new Response(new Uint8Array(webV2Bytes), { status: 200 });
      }
      return new Response(new Uint8Array(baseBytes), { status: 200 });
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();

    // Pre-populate backend + node-native-deps in BundleStore!
    await store.stageNodeDepsArchive(
      nodeDepsShortId,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );

    await updater.check();

    expect(updater.state()).toEqual({
      kind: "staged",
      version: "0.2.15",
      changedModules: ["web"],
    });
    expect(stagedEvents).toEqual([{ version: "0.2.15", changed: ["web"] }]);
    // Mirror was used for web, and ZERO other bundles were downloaded!
    expect(fetchedUrls).toContain("https://broken.example.com/web.tar.zst");
    expect(fetchedUrls).toContain(
      "https://mirror.example.com/linger/bundles/web/web.tar.zst",
    );
    expect(fetchedUrls.some((u) => u.includes("/backend/"))).toBe(false);
    expect(fetchedUrls.some((u) => u.includes("/node-native-deps/"))).toBe(
      false,
    );

    await host.stop("quit");
  });

  it("skips denylisted versions and defers when rollout percent is 0", async () => {
    const home = await makeTempDir("linger-updater-gate-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      installId: "install-abc",
    });

    const dummyRef = {
      artifactId: "x-111111111111",
      format: "tar.zst" as const,
      url: "https://cdn.example.com/x.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.20",
      appVersion: "0.2.20",
      publishedAt: "2026-11-24T12:00:00Z",
      rollout: { percent: 0 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.20",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.20",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (url) =>
        (typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url
        ).endsWith(".sig")
          ? new Response(signed.sig, { status: 200 })
          : new Response(new Uint8Array(signed.bytes), { status: 200 }),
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();

    // Deferred due to rollout.percent = 0
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });

    // Denylisted version is also skipped even when urgent
    await store.addDenylist({
      appVersion: "0.2.20",
      failedAt: new Date().toISOString(),
      stage: "crash-watchdog",
      reason: "bad build",
    });
    expect(await store.isDenylisted("0.2.20")).toBe(true);
    await host.stop("quit");
  });

  it("stays idle with zero fetches or seed imports in Thin Client mode (P1-2)", async () => {
    const home = await makeTempDir("linger-thin-home-");
    const seedDir = await makeTempDir("linger-thin-seed-");
    let fetchCalls = 0;
    const store = new BundleStoreModule({
      home,
      seedDirectory: seedDir,
      target: "darwin-arm64",
      shouldImportSeed: () => false,
    });
    const config = new ConfigStore(path.join(home, "config.json"));
    config.update({
      serverUrl: "https://remote.linger.example",
      updateFeedUrl: "https://cdn.example.com/linger",
    });
    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      checkDelayMs: 60 * 60_000,
      isLocalMode: () => false,
      fetch: async () => {
        fetchCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    await updater.check();
    expect(fetchCalls).toBe(0);
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(await store.readCurrent()).toBeUndefined();
    await host.stop("quit");
  });

  it("resets long retry backoff timer back to checkIntervalMs after a manual check() succeeds", async () => {
    const home = await makeTempDir("linger-backoff-home-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
    });

    let failFetch = true;
    let manifestChecks = 0;
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 20,
      retryDelayMs: 60_000,
      checkIntervalMs: 80,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/app-manifest.json")) {
          manifestChecks += 1;
        }
        if (failFetch) {
          throw new TypeError("fetch failed");
        }
        return new Response("not found", { status: 404 });
      },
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
        updater,
      ],
      {
        config,
        log: {
          info: () => {},
          warn: (event, fields) => warnings.push({ event, fields }),
          error: () => {},
        },
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      // Initial scheduled background check fails silently (stays idle, never
      // surfaces failed UI) while logging and entering 60s retry backoff.
      await vi.waitFor(
        () => {
          expect(manifestChecks).toBeGreaterThanOrEqual(1);
          expect(
            warnings.some((w) => w.event === "bundle_updater.check_failed"),
          ).toBe(true);
        },
        { timeout: 1_000 },
      );
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(updater.lastCheckSucceeded()).toBe(false);

      // Manual check succeeds -> must cancel 60s backoff and reschedule at 80ms.
      failFetch = false;
      const beforeManual = manifestChecks;
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(updater.lastCheckSucceeded()).toBe(true);
      expect(manifestChecks).toBe(beforeManual + 1);

      // Next scheduled poll fires quickly at ~checkIntervalMs (not 60s).
      await vi.waitFor(
        () => {
          expect(manifestChecks).toBeGreaterThanOrEqual(beforeManual + 2);
        },
        { timeout: 1_500 },
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("does not re-emit bundle.staged on repeated polls for an intact staged release, and re-stages when removed, rolled back, or superseded", async () => {
    const home = await makeTempDir("linger-updater-dedup-home-");
    const payloadV1 = await makeTempDir("linger-updater-dedup-p1-");
    const payloadV2 = await makeTempDir("linger-updater-dedup-p2-");
    const payloadV3 = await makeTempDir("linger-updater-dedup-p3-");
    const out = await makeTempDir("linger-updater-dedup-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "index.html"), "v2", "utf8");
    await writeFile(path.join(payloadV3, "index.html"), "v3", "utf8");

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const backendV2Pack = await packDeterministicTarZst(
      payloadV2,
      out,
      "backend-v2",
    );
    const backendV3Pack = await packDeterministicTarZst(
      payloadV3,
      out,
      "backend-v3",
    );
    const baseBytes = await readFile(basePack.filePath);
    const backendV2Bytes = await readFile(backendV2Pack.filePath);
    const backendV3Bytes = await readFile(backendV3Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;

    const mkRef = (id: string, pack: typeof basePack, fileName: string) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${fileName}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });

    const makeManifest = (
      appVersion: string,
      backendPack: typeof basePack,
      backendFile: string,
    ): AppManifestV3 => ({
      schema: 3,
      channel: "stable",
      releaseId: `r-${appVersion}`,
      appVersion,
      publishedAt: "2026-11-24T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.14",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", basePack, "web-base"),
        },
        backend: {
          arch: "per-target",
          originAppVersion: appVersion,
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: {
            "darwin-arm64": mkRef("backend", backendPack, backendFile),
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": mkRef("node-native-deps", basePack, "ndeps-base"),
          },
        },
      },
    });

    const signedV2 = makeSignedPayload(
      makeManifest("0.2.15", backendV2Pack, "backend-v2"),
      privateKey,
    );
    const signedV3 = makeSignedPayload(
      makeManifest("0.2.16", backendV3Pack, "backend-v3"),
      privateKey,
    );
    let activeSigned = signedV2;

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "dedup-test-install",
    });
    const bus = new EventBus();
    const stagedEvents: Array<{ version: string; changed: readonly string[] }> =
      [];
    bus.on("bundle.staged", (version, changed) =>
      stagedEvents.push({ version, changed }),
    );

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/app-manifest.json")) {
          return new Response(new Uint8Array(activeSigned.bytes), {
            status: 200,
          });
        }
        if (url.endsWith("/app-manifest.json.sig")) {
          return new Response(activeSigned.sig, { status: 200 });
        }
        if (url.includes("backend-v2.tar.zst")) {
          return new Response(new Uint8Array(backendV2Bytes), { status: 200 });
        }
        if (url.includes("backend-v3.tar.zst")) {
          return new Response(new Uint8Array(backendV3Bytes), { status: 200 });
        }
        return new Response(new Uint8Array(baseBytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "web",
        `web-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      // First poll stages 0.2.15 and emits bundle.staged once.
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "staged",
        version: "0.2.15",
        changedModules: ["backend"],
      });
      expect(updater.lastCheckSucceeded()).toBe(true);
      expect(stagedEvents).toEqual([
        { version: "0.2.15", changed: ["backend"] },
      ]);

      // Second poll for the same intact release MUST NOT re-emit bundle.staged.
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "staged",
        version: "0.2.15",
        changedModules: ["backend"],
      });
      expect(updater.lastCheckSucceeded()).toBe(true);
      expect(stagedEvents).toHaveLength(1);

      // Deleting the release descriptor from store causes the next poll to re-stage and emit.
      await rm(path.join(store.releasesDir, "0.2.15"), {
        recursive: true,
        force: true,
      });
      await updater.check();
      expect(stagedEvents).toHaveLength(2);
      expect(stagedEvents[1]?.version).toBe("0.2.15");

      // Rollback + denylist resets state to idle and skips the denylisted version on next poll.
      await store.addDenylist({
        appVersion: "0.2.15",
        failedAt: new Date().toISOString(),
        stage: "healthcheck",
        reason: "simulated failure",
      });
      bus.emit("release.rolled_back", "0.2.15", "0.2.14", "simulated failure");
      expect(updater.state()).toEqual({ kind: "idle" });
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(stagedEvents).toHaveLength(2);

      // Switching feed to a newer version 0.2.16 stages it and emits bundle.staged.
      activeSigned = signedV3;
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "staged",
        version: "0.2.16",
        changedModules: ["backend"],
      });
      expect(stagedEvents).toHaveLength(3);
      expect(stagedEvents[2]).toEqual({
        version: "0.2.16",
        changed: ["backend"],
      });

      // Rolling back an earlier release also clears staged 0.2.16 back to idle
      // so dismissing rollback never strands merged state in checking; the next
      // poll re-stages 0.2.16 from cache and emits bundle.staged again.
      bus.emit("release.rolled_back", "0.2.15", "0.2.14", "watchdog crash");
      expect(updater.state()).toEqual({ kind: "idle" });
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "staged",
        version: "0.2.16",
        changedModules: [],
      });
      expect(stagedEvents).toHaveLength(4);

      // Committing 0.2.16 resets updater state back to idle.
      bus.emit("release.committed", "0.2.16");
      expect(updater.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts stalled manifest requests on timeout and cancels in-flight checks on stop()", async () => {
    const home = await makeTempDir("linger-updater-abort-");
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "abort-test-install",
    });

    // 1. Stalled fetch hits manifestTimeoutMs instead of wedging check().
    const timeoutUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      manifestTimeoutMs: 40,
      publicKey: publicPem,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason ?? new Error("aborted")),
          );
        }),
    });
    const host1 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        timeoutUpdater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host1.start();
    try {
      await timeoutUpdater.check();
      expect(timeoutUpdater.state().kind).toBe("failed");
    } finally {
      await host1.stop("quit");
    }

    // 2. stop() aborts an in-flight fetch immediately and resets state to idle.
    let capturedSignal: AbortSignal | undefined;
    const stopUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      manifestTimeoutMs: 30_000,
      publicKey: publicPem,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason ?? new Error("aborted")),
          );
        }),
    });
    const host2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        stopUpdater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host2.start();
    const inFlight = stopUpdater.check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(capturedSignal?.aborted).toBe(false);
    await host2.stop("quit");
    await inFlight;
    expect(capturedSignal?.aborted).toBe(true);
    expect(stopUpdater.state()).toEqual({ kind: "idle" });
  });

  it("does not start a second bundle download when stop() runs between sequential artifact fetches", async () => {
    const home = await makeTempDir("linger-updater-midstop-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "midstop-test-install",
    });

    const payloadDir = await makeTempDir("linger-updater-midstop-src-");
    const outDir = await makeTempDir("linger-updater-midstop-out-");
    await writeFile(path.join(payloadDir, "index.html"), "<h1>v2</h1>", "utf8");
    const sharedPack = await packDeterministicTarZst(
      payloadDir,
      outDir,
      "midstop",
    );
    const sharedBytes = await readFile(sharedPack.filePath);
    const nodeDepsTar = {
      bytes: sharedBytes,
      sha256: sharedPack.sha256,
      size: sharedPack.size,
    };
    const webTar = nodeDepsTar;
    const backendTar = nodeDepsTar;
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.30",
      appVersion: "0.2.30",
      publishedAt: "2026-12-01T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"c".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.30",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: "web-midstop",
            format: "tar.zst",
            url: "https://cdn.example.com/linger/artifacts/web.tar.zst",
            sha256: webTar.sha256,
            size: webTar.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.30",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: "backend-midstop",
              format: "tar.zst",
              url: "https://cdn.example.com/linger/artifacts/backend.tar.zst",
              sha256: backendTar.sha256,
              size: backendTar.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.30",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: "node-deps-midstop",
              format: "tar.zst",
              url: "https://cdn.example.com/linger/artifacts/node-deps.tar.zst",
              sha256: nodeDepsTar.sha256,
              size: nodeDepsTar.size,
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const requestedUrls: string[] = [];
    const stopRef: { current?: () => Promise<void> } = {};
    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(url);
        if (url.endsWith(".sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        if (url.endsWith("manifest.json")) {
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        }
        if (url.endsWith("node-deps.tar.zst")) {
          // Stop the updater while the first artifact download is completing;
          // neither web.tar.zst nor backend.tar.zst may be fetched afterwards.
          await stopRef.current?.();
          return new Response(new Uint8Array(nodeDepsTar.bytes), {
            status: 200,
          });
        }
        return new Response(new Uint8Array(webTar.bytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    stopRef.current = () => host.stop("quit");
    await host.start();
    await updater.check();
    expect(requestedUrls.some((u) => u.endsWith("node-deps.tar.zst"))).toBe(
      true,
    );
    expect(requestedUrls.some((u) => u.endsWith("web.tar.zst"))).toBe(false);
    expect(requestedUrls.some((u) => u.endsWith("backend.tar.zst"))).toBe(
      false,
    );
    expect(updater.state()).toEqual({ kind: "idle" });
  });

  it("exits early without fetching when stop() runs during initial isLocalMode() await", async () => {
    const home = await makeTempDir("linger-updater-earlystop-");
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "earlystop-test-install",
    });

    let resolveLocalMode!: (value: boolean) => void;
    let fetchCalls = 0;
    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      isLocalMode: () =>
        new Promise<boolean>((resolve) => {
          resolveLocalMode = resolve;
        }),
      fetch: async () => {
        fetchCalls += 1;
        return new Response("", { status: 404 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    const pendingCheck = updater.check();
    await host.stop("quit");
    resolveLocalMode(true);
    await pendingCheck;
    expect(fetchCalls).toBe(0);
    expect(updater.state()).toEqual({ kind: "idle" });
  });

  it("blocks HTTPS downgrade redirects, enforces manifest size caps, and cleans partial downloads on checksum mismatch", async () => {
    const home = await makeTempDir("linger-updater-hardening-");
    const payload = await makeTempDir("linger-updater-hardening-p-");
    const out = await makeTempDir("linger-updater-hardening-out-");
    await writeFile(path.join(payload, "index.html"), "hello", "utf8");
    const pack = await packDeterministicTarZst(payload, out, "web");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    // 1. HTTPS -> HTTP downgrade redirect on manifest is refused.
    const store1 = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config1 = new ConfigStore(path.join(home, "config1.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "sec-1",
    });
    const downgradeUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://evil.example.com/app-manifest.json" },
        }),
    });
    const host1 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store1,
        downgradeUpdater,
      ],
      { config: config1, log: noopLog, bus: new EventBus() },
    );
    await host1.start();
    await downgradeUpdater.check();
    expect(downgradeUpdater.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/non-HTTPS|downgrade|redirect/i),
    });
    await host1.stop("quit");

    // 2. Oversized manifest (> 1 MB) is rejected cleanly.
    const home2 = await makeTempDir("linger-updater-cap-");
    const store2 = new BundleStoreModule({
      home: home2,
      target: "darwin-arm64",
    });
    const config2 = new ConfigStore(path.join(home2, "config2.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "sec-2",
    });
    const capUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async () =>
        new Response("a".repeat(1_200_000), {
          status: 200,
          headers: { "content-length": "1200000" },
        }),
    });
    const host2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store2,
        capUpdater,
      ],
      { config: config2, log: noopLog, bus: new EventBus() },
    );
    await host2.start();
    await capUpdater.check();
    expect(capUpdater.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/exceeds maximum allowed size/),
    });
    await host2.stop("quit");

    // 3. Checksum mismatch removes .part files without leaving stray partial files.
    const home3 = await makeTempDir("linger-updater-part-");
    const store3 = new BundleStoreModule({
      home: home3,
      target: "darwin-arm64",
    });
    const config3 = new ConfigStore(path.join(home3, "config3.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "sec-3",
    });
    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-bad-hash",
      appVersion: "0.2.99",
      publishedAt: "2026-12-05T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.99",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: `web-${pack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web/web.tar.zst",
            sha256: "f".repeat(64),
            size: pack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.99",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${pack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend/b.tar.zst",
              sha256: pack.sha256,
              size: pack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.99",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `node-native-deps-${pack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/ndeps/n.tar.zst",
              sha256: pack.sha256,
              size: pack.size,
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const packBytes = await readFile(pack.filePath);
    const mismatchUpdater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (input) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (u.endsWith(".sig"))
          return new Response(signed.sig, { status: 200 });
        if (u.endsWith("app-manifest.json")) {
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        }
        return new Response(new Uint8Array(packBytes), { status: 200 });
      },
    });
    const host3 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store3,
        mismatchUpdater,
      ],
      { config: config3, log: noopLog, bus: new EventBus() },
    );
    await host3.start();
    await mismatchUpdater.check();
    expect(mismatchUpdater.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/checksum mismatch/i),
    });
    const downloadsDir = path.join(home3, "downloads");
    const leftovers = await readdir(downloadsDir).catch(() => []);
    expect(leftovers.filter((name) => name.includes(".part"))).toEqual([]);
    await host3.stop("quit");
  });

  it("blocks cross-channel manifest replay, SSRF redirects to restricted hosts, and mismatched compatIndex fallbacks", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const dummyRef = {
      artifactId: "x-111111111111",
      format: "tar.zst" as const,
      url: "https://cdn.example.com/x.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const makeManifest = (
      overrides: Partial<AppManifestV3> = {},
    ): AppManifestV3 => ({
      schema: 3,
      channel: "stable",
      releaseId: "r-0.3.0",
      appVersion: "0.3.0",
      publishedAt: "2026-12-05T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.3.0",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.3.0",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
      ...overrides,
    });

    // 1. Cross-channel replay: canary manifest served on stable channel is rejected.
    const home1 = await makeTempDir("linger-updater-chan-");
    const canarySigned = makeSignedPayload(
      makeManifest({ channel: "canary" }),
      privateKey,
    );
    const updater1 = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (input) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return u.endsWith(".sig")
          ? new Response(canarySigned.sig, { status: 200 })
          : new Response(new Uint8Array(canarySigned.bytes), { status: 200 });
      },
    });
    const host1 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        new BundleStoreModule({ home: home1, target: "darwin-arm64" }),
        updater1,
      ],
      {
        config: new ConfigStore(path.join(home1, "config.json"), {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "stable",
          installId: "chan-test",
        }),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host1.start();
    await updater1.check();
    expect(updater1.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/channel mismatch/i),
    });
    await host1.stop("quit");

    // 2. SSRF redirect to cloud metadata IP is rejected.
    const home2 = await makeTempDir("linger-updater-ssrf-");
    const updater2 = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data/" },
        }),
    });
    const host2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        new BundleStoreModule({ home: home2, target: "darwin-arm64" }),
        updater2,
      ],
      {
        config: new ConfigStore(path.join(home2, "config.json"), {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "stable",
          installId: "ssrf-test",
        }),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host2.start();
    await updater2.check();
    expect(updater2.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/restricted host/i),
    });
    await host2.stop("quit");

    // 3. Mismatched compatIndex fallback appVersion is rejected.
    const home3 = await makeTempDir("linger-updater-compat-");
    const rootSigned = makeSignedPayload(
      makeManifest({
        appVersion: "0.4.0",
        compat: {
          minShellVersion: "0.4.0",
          minNativeDepsHash: `sha256:${"a".repeat(64)}`,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 1,
          rollbackSafe: true,
        },
        compatIndex: [
          {
            maxShellVersion: "0.3.9",
            appVersion: "0.2.18",
            manifestUrl:
              "https://cdn.example.com/linger/fallback/app-manifest.json",
            signatureUrl:
              "https://cdn.example.com/linger/fallback/app-manifest.json.sig",
          },
        ],
      }),
      privateKey,
    );
    const mismatchedFallback = makeSignedPayload(
      makeManifest({ appVersion: "0.2.10" }),
      privateKey,
    );
    const updater3 = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      fetch: async (input) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (u.includes("/fallback/")) {
          return u.endsWith(".sig")
            ? new Response(mismatchedFallback.sig, { status: 200 })
            : new Response(new Uint8Array(mismatchedFallback.bytes), {
                status: 200,
              });
        }
        return u.endsWith(".sig")
          ? new Response(rootSigned.sig, { status: 200 })
          : new Response(new Uint8Array(rootSigned.bytes), { status: 200 });
      },
    });
    const host3 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        new BundleStoreModule({ home: home3, target: "darwin-arm64" }),
        updater3,
      ],
      {
        config: new ConfigStore(path.join(home3, "config.json"), {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "stable",
          installId: "compat-test",
        }),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host3.start();
    await updater3.check();
    expect(updater3.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/compatIndex/i),
    });
    await host3.stop("quit");
  });

  it("throttles downloading progress broadcasts to 250ms across 500-chunk streams while always emitting terminal progress and staged state", async () => {
    const home = await makeTempDir("linger-updater-throttle-");
    const payload = await makeTempDir("linger-updater-throttle-p-");
    const out = await makeTempDir("linger-updater-throttle-out-");
    // Create an archive large enough to split into 500 non-empty chunks.
    await writeFile(
      path.join(payload, "bundle.txt"),
      Array.from({ length: 1_500 }, (_, i) => `row-${i}-${i * 17}`).join("\n"),
      "utf8",
    );
    const pack = await packDeterministicTarZst(payload, out, "web");
    const archiveBytes = await readFile(pack.filePath);
    expect(archiveBytes.byteLength).toBeGreaterThanOrEqual(500);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const make500ChunkStream = (
      bytes: Buffer,
      onChunk?: (index: number) => void,
    ): ReadableStream<Uint8Array> => {
      const chunkCount = 500;
      const baseSize = Math.floor(bytes.byteLength / chunkCount);
      let index = 0;
      let offset = 0;
      return new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (index >= chunkCount) {
              controller.close();
              return;
            }
            const isLast = index === chunkCount - 1;
            const end = isLast ? bytes.byteLength : offset + baseSize;
            const slice = new Uint8Array(bytes.subarray(offset, end));
            offset = end;
            onChunk?.(index);
            index += 1;
            controller.enqueue(slice);
          },
        },
        { highWaterMark: 1 },
      );
    };

    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.40",
      appVersion: "0.2.40",
      publishedAt: "2026-12-06T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"d".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.40",
          inputHash: "a".repeat(64),
          artifact: {
            artifactId: "web-throttle",
            format: "tar.zst",
            url: "https://cdn.example.com/linger/artifacts/web-throttle.tar.zst",
            sha256: pack.sha256,
            size: pack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.40",
          inputHash: "b".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: "backend-cached",
              format: "tar.zst",
              url: "https://cdn.example.com/linger/artifacts/backend.tar.zst",
              sha256: pack.sha256,
              size: pack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.40",
          inputHash: "c".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: "node-deps-cached",
              format: "tar.zst",
              url: "https://cdn.example.com/linger/artifacts/node-deps.tar.zst",
              sha256: pack.sha256,
              size: pack.size,
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "throttle-test",
    });

    // Simulate 500 chunks arriving over 1,000 ms (2 ms per chunk).
    let nowMs = 10_000;
    const bus = new EventBus();
    const emittedDownloads: Array<{
      readonly at: number;
      readonly bytesDownloaded: number;
      readonly bytesTotal: number;
    }> = [];
    const emittedKinds: string[] = [];

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      publicKey: publicPem,
      now: () => nowMs,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith(".sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        if (url.endsWith("manifest.json")) {
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        }
        return new Response(
          make500ChunkStream(archiveBytes, () => {
            nowMs += 2;
          }),
          { status: 200 },
        );
      },
    });

    bus.on("bundle.update_changed", (kind) => {
      emittedKinds.push(kind);
      const st = updater.state();
      if (st.kind === "downloading") {
        emittedDownloads.push({
          at: nowMs,
          bytesDownloaded: st.bytesDownloaded,
          bytesTotal: st.bytesTotal,
        });
      }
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // Pre-stage backend and node-native-deps so only `web` downloads in 500 chunks.
      await store.stageModuleArchive(
        "backend",
        "backend-cached",
        pack.filePath,
        pack.sha256,
      );
      await store.stageNodeDepsArchive(
        `nd-${"d".repeat(16)}`,
        pack.filePath,
        pack.sha256,
      );

      await updater.check();

      expect(updater.state()).toEqual({
        kind: "staged",
        version: "0.2.40",
        changedModules: ["web"],
      });
      // Initial 0-byte transition + throttled intermediate progress (<= 4/sec) + terminal 100% emit.
      const intermediateDownloads = emittedDownloads.slice(1, -1);
      expect(intermediateDownloads.length).toBeLessThanOrEqual(4);
      expect(emittedDownloads.length).toBeGreaterThanOrEqual(2);
      expect(emittedDownloads.length).toBeLessThanOrEqual(6);
      expect(emittedDownloads[0]?.bytesDownloaded).toBe(0);
      expect(emittedDownloads.at(-1)?.bytesDownloaded).toBe(pack.size);
      // Every non-terminal progress emit after the initial one is spaced >= 250ms apart.
      for (let i = 1; i < emittedDownloads.length - 1; i += 1) {
        expect(
          emittedDownloads[i]!.at - emittedDownloads[i - 1]!.at,
        ).toBeGreaterThanOrEqual(250);
      }
      expect(emittedKinds[0]).toBe("checking");
      expect(emittedKinds.at(-1)).toBe("staged");

      // Fast 500-chunk burst (< 250ms elapsed): emits only initial 0B + terminal 100% downloading events.
      await rm(path.join(store.releasesDir, "0.2.40"), {
        recursive: true,
        force: true,
      });
      await rm(path.join(store.storeDir, "web"), {
        recursive: true,
        force: true,
      });
      bus.emit("release.committed", "0.2.40");
      emittedDownloads.length = 0;
      const burstUpdater = new BundleUpdaterModule({
        shellVersion: "0.2.0",
        target: "darwin-arm64",
        enabled: true,
        checkDelayMs: 60 * 60_000,
        publicKey: publicPem,
        now: () => 50_000,
        fetch: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.endsWith(".sig")) {
            return new Response(signed.sig, { status: 200 });
          }
          if (url.endsWith("manifest.json")) {
            return new Response(new Uint8Array(signed.bytes), { status: 200 });
          }
          return new Response(make500ChunkStream(archiveBytes), {
            status: 200,
          });
        },
      });
      const burstBus = new EventBus();
      const burstDownloads: number[] = [];
      burstBus.on("bundle.update_changed", () => {
        const st = burstUpdater.state();
        if (st.kind === "downloading") {
          burstDownloads.push(st.bytesDownloaded);
        }
      });
      const burstHost = new ModuleHost(
        [
          {
            name: "Config",
            dependsOn: [],
            start: async () => {},
            stop: async () => {},
          },
          store,
          burstUpdater,
        ],
        { config, log: noopLog, bus: burstBus },
      );
      await burstHost.start();
      try {
        await burstUpdater.check();
        expect(burstDownloads).toEqual([0, pack.size]);
      } finally {
        await burstHost.stop("quit");
      }
    } finally {
      await host.stop("quit");
    }
  });

  it("logs structured URL/status/category diagnostics, escalates after 3 consecutive failures, suppresses duplicate warnings, and reports recovery", async () => {
    const home = await makeTempDir("linger-updater-diag-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://releases.example.com/linger",
      updateChannel: "stable",
      installId: "diag-test",
    });
    let mode: "timeout" | "opaque_redirect" | "http_403" | "not_found" =
      "timeout";
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const errors: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const infos: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];

    const updater = new BundleUpdaterModule({
      shellVersion: "0.3.7",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      failureEscalationThreshold: 3,
      fetch: async () => {
        if (mode === "timeout") {
          throw new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          );
        }
        if (mode === "opaque_redirect") {
          return {
            type: "opaqueredirect",
            status: 0,
            ok: false,
            url: "",
            headers: new Headers(),
            body: null,
          } as unknown as Response;
        }
        if (mode === "http_403") {
          return new Response("forbidden", { status: 403 });
        }
        return new Response("missing", { status: 404 });
      },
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
        updater,
      ],
      {
        config,
        log: {
          info: (event, fields) => infos.push({ event, fields }),
          warn: (event, fields) => warnings.push({ event, fields }),
          error: (event, fields) => errors.push({ event, fields }),
        },
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await updater.check();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toEqual({
        event: "bundle_updater.check_failed",
        fields: expect.objectContaining({
          error: "The operation was aborted due to timeout",
          error_category: "timeout",
          url: "https://releases.example.com/linger/channels/stable/app-manifest.json",
          host: "releases.example.com",
          consecutive_failures: 1,
          channel: "stable",
        }),
      });
      expect(errors).toHaveLength(0);

      await updater.check();
      expect(errors).toHaveLength(0);

      // 3rd consecutive timeout escalates once.
      await updater.check();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toEqual({
        event: "bundle_updater.check_escalated",
        fields: expect.objectContaining({
          error_category: "timeout",
          host: "releases.example.com",
          consecutive_failures: 3,
          threshold: 3,
        }),
      });
      expect(updater.diagnostics()).toMatchObject({
        consecutiveFailures: 3,
        escalated: true,
        lastErrorCategory: "timeout",
        lastErrorHost: "releases.example.com",
      });

      // 4th identical timeout after escalation is suppressed (no duplicate warn/error spam).
      const warnsBefore = warnings.length;
      await updater.check();
      expect(warnings).toHaveLength(warnsBefore);
      expect(errors).toHaveLength(1);
      expect(updater.diagnostics().suppressedFailures).toBe(1);

      // Switching failure mode to opaque redirect classifies as redirect_blocked and re-escalates once.
      mode = "opaque_redirect";
      await updater.check();
      expect(warnings.at(-1)?.fields).toMatchObject({
        error_category: "redirect_blocked",
        suppressed_failures: 1,
      });
      expect(errors).toHaveLength(2);
      expect(errors[1]?.fields).toMatchObject({
        error_category: "redirect_blocked",
      });

      // Switching to HTTP 403 captures http_status and http_403 category.
      mode = "http_403";
      await updater.check();
      expect(warnings.at(-1)?.fields).toMatchObject({
        error_category: "http_403",
        http_status: 403,
      });

      // Recovery resets counters and logs bundle_updater.check_recovered.
      mode = "not_found";
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(updater.diagnostics()).toEqual({
        consecutiveFailures: 0,
        suppressedFailures: 0,
        escalated: false,
      });
      expect(infos).toContainEqual(
        expect.objectContaining({
          event: "bundle_updater.check_recovered",
          fields: expect.objectContaining({ previous_failures: 6 }),
        }),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("defers initial automatic bundle check across the post-install cooldown window", async () => {
    vi.useFakeTimers();
    try {
      const nowMs = Date.parse("2026-12-07T18:16:30.000Z");
      const home = await makeTempDir("linger-updater-cooldown-");
      const store = new BundleStoreModule({ home, target: "darwin-arm64" });
      const config = new ConfigStore(path.join(home, "config.json"), {
        updateFeedUrl: "https://releases.example.com/linger",
        updateChannel: "stable",
        lastUpdateInstall: {
          version: "0.3.6",
          installedAt: "2026-12-07T18:16:00.000Z",
          forced: true,
        },
      });
      let checks = 0;
      const infos: Array<{ event: string; fields?: Record<string, unknown> }> =
        [];
      const updater = new BundleUpdaterModule({
        shellVersion: "0.3.6",
        target: "darwin-arm64",
        enabled: true,
        checkDelayMs: 60_000,
        updateCooldownMs: 10 * 60_000,
        now: () => nowMs,
        fetch: async () => {
          checks += 1;
          return new Response("missing", { status: 404 });
        },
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
          updater,
        ],
        {
          config,
          log: {
            info: (event, fields) => infos.push({ event, fields }),
            warn: () => {},
            error: () => {},
          },
          bus: new EventBus(),
        },
      );
      await host.start();
      try {
        expect(infos).toContainEqual(
          expect.objectContaining({
            event: "bundle_updater.check_deferred_cooldown",
            fields: expect.objectContaining({ last_version: "0.3.6" }),
          }),
        );
        await vi.advanceTimersByTimeAsync(9 * 60_000);
        expect(checks).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(checks).toBeGreaterThan(0);
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves shell-required during periodic background polls without emitting transient checking", async () => {
    const home = await makeTempDir("linger-poll-guard-home-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
    });
    const dummyRef = {
      artifactId: "x-111111111111",
      format: "tar.zst" as const,
      url: "https://cdn.example.com/x.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.0",
      appVersion: "0.2.0",
      publishedAt: "2026-12-04T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.0",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    let manifestFetches = 0;
    const bus = new EventBus();
    const transitions: string[] = [];
    bus.on("bundle.update_changed", (kind) => transitions.push(kind));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const updater = new BundleUpdaterModule({
        shellVersion: "0.1.16",
        target: "darwin-arm64",
        checkDelayMs: 20,
        checkIntervalMs: 40,
        publicKey: publicPem,
        fetch: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.endsWith(".sig")) {
            return new Response(signed.sig, { status: 200 });
          }
          manifestFetches += 1;
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        },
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
          updater,
        ],
        { config, log: noopLog, bus },
      );
      await host.start();
      try {
        // Initial delayed poll + two periodic interval polls, advanced
        // deterministically so no background poll can overlap manual check().
        await vi.advanceTimersByTimeAsync(20);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });
        expect(manifestFetches).toBe(1);

        await vi.advanceTimersByTimeAsync(40);
        expect(manifestFetches).toBe(2);

        await vi.advanceTimersByTimeAsync(40);
        expect(manifestFetches).toBe(3);

        // Only the initial idle -> checking -> shell-required transitions ran;
        // subsequent periodic polls did not flicker through `checking` or re-emit.
        expect(transitions).toEqual(["checking", "shell-required"]);

        // Explicit manual check() still shows checking feedback.
        await updater.check();
        expect(manifestFetches).toBe(4);
        expect(transitions).toEqual([
          "checking",
          "shell-required",
          "checking",
          "shell-required",
        ]);
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves intact staged release and changedModules during background poll 503/404 and backs off retry (#628)", async () => {
    const home = await makeTempDir("linger-poll-503-404-home-");
    const payloadV1 = await makeTempDir("linger-poll-503-404-p1-");
    const payloadV2 = await makeTempDir("linger-poll-503-404-p2-");
    const outDir = await makeTempDir("linger-poll-503-404-out-");
    await writeFile(
      path.join(payloadV1, "index.html"),
      "<h1>base</h1>",
      "utf8",
    );
    await writeFile(
      path.join(payloadV2, "index.html"),
      "<h1>web-v2</h1>",
      "utf8",
    );
    const basePack = await packDeterministicTarZst(payloadV1, outDir, "base");
    const webV2Pack = await packDeterministicTarZst(
      payloadV2,
      outDir,
      "web-v2",
    );
    const baseBytes = await readFile(basePack.filePath);
    const webV2Bytes = await readFile(webV2Pack.filePath);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "poll-503-test-install",
    });
    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.15",
      appVersion: "0.2.15",
      publishedAt: "2026-12-08T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.15",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.14",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    let feedMode: "ok" | "503" | "404" = "ok";
    let manifestFetches = 0;
    const bus = new EventBus();
    const transitions: string[] = [];
    const stagedEvents: Array<{ version: string; changed: readonly string[] }> =
      [];
    bus.on("bundle.update_changed", (kind) => transitions.push(kind));
    bus.on("bundle.staged", (version, changed) =>
      stagedEvents.push({ version, changed }),
    );

    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const updater = new BundleUpdaterModule({
        shellVersion: "0.2.0",
        target: "darwin-arm64",
        checkDelayMs: 500,
        retryDelayMs: 30,
        checkIntervalMs: 500,
        publicKey: publicPem,
        fetch: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.endsWith("/app-manifest.json")) {
            manifestFetches += 1;
            if (feedMode === "503") {
              return new Response("service unavailable", { status: 503 });
            }
            if (feedMode === "404") {
              return new Response("not found", { status: 404 });
            }
            return new Response(new Uint8Array(signed.bytes), { status: 200 });
          }
          if (url.endsWith("/app-manifest.json.sig")) {
            if (feedMode === "503") {
              return new Response("service unavailable", { status: 503 });
            }
            if (feedMode === "404") {
              return new Response("not found", { status: 404 });
            }
            return new Response(signed.sig, { status: 200 });
          }
          if (url.includes("/web/")) {
            return new Response(new Uint8Array(webV2Bytes), { status: 200 });
          }
          return new Response(new Uint8Array(baseBytes), { status: 200 });
        },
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
          updater,
        ],
        { config, log: noopLog, bus },
      );
      await host.start();
      try {
        await store.stageNodeDepsArchive(
          nodeDepsShortId,
          basePack.filePath,
          basePack.sha256,
        );
        await store.stageModuleArchive(
          "backend",
          `backend-${basePack.sha256.slice(0, 12)}`,
          basePack.filePath,
          basePack.sha256,
        );

        // Initial check stages 0.2.15 with changedModules: ["web"] and schedules
        // the next periodic background poll at checkIntervalMs (500ms).
        await updater.check();
        expect(updater.state()).toEqual({
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        });
        expect(stagedEvents).toEqual([{ version: "0.2.15", changed: ["web"] }]);
        const transitionsAfterStage = [...transitions];

        // Transient 503 on periodic background poll MUST preserve staged state
        // and changedModules, emit no failed transition, record diagnostics,
        // and schedule backoff retry (30ms, not 500ms).
        const flushBackgroundPoll = async (
          ready: () => boolean,
        ): Promise<void> => {
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            if (ready() && vi.getTimerCount() > 0) return;
            await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
          }
          throw new Error("Timed out waiting for background poll to settle");
        };
        feedMode = "503";
        await vi.advanceTimersByTimeAsync(500);
        await flushBackgroundPoll(
          () =>
            manifestFetches === 2 &&
            updater.diagnostics().consecutiveFailures === 1,
        );
        expect(manifestFetches).toBe(2);
        expect(updater.state()).toEqual({
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        });
        expect(updater.diagnostics()).toMatchObject({
          consecutiveFailures: 1,
          lastHttpStatus: 503,
        });
        expect(transitions).toEqual(transitionsAfterStage);
        expect(await store.readRelease("0.2.15")).toBeDefined();

        // Backoff retry runs at 30ms; transient 404 MUST also preserve staged
        // state while descriptor remains intact on disk.
        feedMode = "404";
        await vi.advanceTimersByTimeAsync(30);
        await flushBackgroundPoll(
          () =>
            manifestFetches === 3 &&
            updater.diagnostics().consecutiveFailures === 0,
        );
        expect(manifestFetches).toBe(3);
        expect(updater.state()).toEqual({
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        });
        expect(transitions).toEqual(transitionsAfterStage);
        expect(stagedEvents).toHaveLength(1);

        // Once the feed recovers, periodic poll reuses the intact staged
        // release without re-emitting bundle.staged or losing changedModules.
        feedMode = "ok";
        await vi.advanceTimersByTimeAsync(500);
        await flushBackgroundPoll(() => manifestFetches === 4);
        expect(manifestFetches).toBe(4);
        expect(updater.state()).toEqual({
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        });
        expect(stagedEvents).toEqual([{ version: "0.2.15", changed: ["web"] }]);
        expect(transitions).toEqual(transitionsAfterStage);
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves shell-required during background poll 503 and 404 (#628)", async () => {
    const home = await makeTempDir("linger-shell-req-503-home-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
    });
    const dummyRef = {
      artifactId: "x-111111111111",
      format: "tar.zst" as const,
      url: "https://cdn.example.com/x.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.2.0",
      appVersion: "0.2.0",
      publishedAt: "2026-12-08T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.0",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    let feedMode: "ok" | "503" | "404" = "ok";
    const bus = new EventBus();
    const transitions: string[] = [];
    bus.on("bundle.update_changed", (kind) => transitions.push(kind));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const updater = new BundleUpdaterModule({
        shellVersion: "0.1.16",
        target: "darwin-arm64",
        checkDelayMs: 20,
        retryDelayMs: 30,
        checkIntervalMs: 40,
        publicKey: publicPem,
        fetch: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (feedMode === "503") {
            return new Response("down", { status: 503 });
          }
          if (feedMode === "404") {
            return new Response("missing", { status: 404 });
          }
          if (url.endsWith(".sig")) {
            return new Response(signed.sig, { status: 200 });
          }
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        },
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
          updater,
        ],
        { config, log: noopLog, bus },
      );
      await host.start();
      try {
        await vi.advanceTimersByTimeAsync(20);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });

        feedMode = "503";
        await vi.advanceTimersByTimeAsync(40);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });

        feedMode = "404";
        await vi.advanceTimersByTimeAsync(30);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });
        expect(transitions).toEqual(["checking", "shell-required"]);
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes bundle tar.zst downloads via HTTP Range across repeated ECONNRESET drops, emits cached .part progress before fetch, and retains .part on transient failure vs removes on checksum mismatch", async () => {
    const home = await makeTempDir("linger-updater-resume-home-");
    const payloadV1 = await makeTempDir("linger-updater-resume-p1-");
    const payloadV2 = await makeTempDir("linger-updater-resume-p2-");
    const out = await makeTempDir("linger-updater-resume-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    // Write incompressible bytes so the .tar.zst spans multiple resume slices.
    await writeFile(path.join(payloadV2, "bundle.bin"), randomBytes(16 * 1024));

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const webV2Bytes = await readFile(webV2Pack.filePath);
    expect(webV2Bytes.length).toBeGreaterThan(2048);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "resume-test-install",
    });
    const bus = new EventBus();
    const observedStates: Array<ReturnType<BundleUpdaterModule["state"]>> = [];

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });

    const manifestV2: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.4",
      appVersion: "0.10.4",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.4",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifestV2, privateKey);

    // Phase 1: Drop after 4 slices with ECONNRESET so retry budget exhausts while
    // retaining the .part file; then Phase 2 resumes from the retained .part file
    // and completes across 3 more transient drops (exceeding consecutive retry limit = 1).
    let mode: "exhaust" | "resume" | "corrupt" = "exhaust";
    const rangeHeaders: Array<string | null> = [];
    const sliceBytes = Math.ceil(webV2Bytes.length / 5);

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      rangeHeaders.push(range);
      const start = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0) : 0;

      if (mode === "corrupt") {
        const corrupted = Buffer.from(webV2Bytes);
        corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
        return new Response(new Uint8Array(corrupted), {
          status: 200,
          headers: {
            "content-length": String(corrupted.length),
            etag: '"bundle-corrupt"',
          },
        });
      }

      if (mode === "exhaust" && start >= sliceBytes) {
        const err = new Error("read ECONNRESET");
        (err as NodeJS.ErrnoException).code = "ECONNRESET";
        throw err;
      }

      const end = Math.min(webV2Bytes.length, start + sliceBytes);
      const chunk = webV2Bytes.subarray(start, end);
      const isFinal = end >= webV2Bytes.length;

      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(chunk));
            if (isFinal) {
              controller.close();
            }
            return;
          }
          const err = new Error("read ECONNRESET");
          (err as NodeJS.ErrnoException).code = "ECONNRESET";
          controller.error(err);
        },
      });
      return new Response(stream, {
        status: start > 0 ? 206 : 200,
        headers: {
          "content-length": String(webV2Bytes.length - start),
          ...(start > 0
            ? {
                "content-range": `bytes ${start}-${webV2Bytes.length - 1}/${webV2Bytes.length}`,
              }
            : {}),
          etag: '"bundle-v2"',
        },
      });
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 1,
      downloadMaxTotalAttempts: 12,
      downloadProgressResetBytes: 512,
      downloadRetryDelayMs: 1,
      downloadRetryMaxDelayMs: 2,
      downloadRetryJitter: () => 0.5,
      progressEmitIntervalMs: 0,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    bus.on("bundle.update_changed", () => {
      observedStates.push(updater.state());
    });
    await host.start();
    await store.stageNodeDepsArchive(
      nodeDepsShortId,
      basePack.filePath,
      basePack.sha256,
    );
    await store.stageModuleArchive(
      "backend",
      `backend-${basePack.sha256.slice(0, 12)}`,
      basePack.filePath,
      basePack.sha256,
    );

    // Phase 1: fails after downloading first slice and exhausting consecutive retries.
    await updater.check();
    const failedState = updater.state();
    expect(failedState).toMatchObject({
      kind: "failed",
      phase: "download",
      version: "0.10.4",
      errorKind: "network",
      resumedBytes: sliceBytes,
      bytesTotal: webV2Bytes.length,
    });
    const stagingDir = store.downloadsDir;
    const partFilesAfterNetworkFailure = (await readdir(stagingDir)).filter(
      (name) => name.endsWith(".part"),
    );
    expect(partFilesAfterNetworkFailure).toHaveLength(1);

    // Phase 2: restart check -> must emit existing cached bytes BEFORE fetching and
    // resume via HTTP Range across 4 remaining slices (exceeding downloadRetryCount=1).
    mode = "resume";
    observedStates.length = 0;
    rangeHeaders.length = 0;
    await updater.check();

    expect(updater.state()).toEqual({
      kind: "staged",
      version: "0.10.4",
      changedModules: ["web"],
    });
    const firstDownloading = observedStates.find(
      (s) => s.kind === "downloading",
    );
    expect(firstDownloading).toMatchObject({
      kind: "downloading",
      bytesDownloaded: sliceBytes,
      resumedBytes: sliceBytes,
      bytesTotal: webV2Bytes.length,
    });
    expect(
      observedStates.some((s) => s.kind === "downloading" && s.retrying),
    ).toBe(true);
    expect(rangeHeaders[0]).toBe(`bytes=${sliceBytes}-`);
    expect(rangeHeaders.length).toBeGreaterThanOrEqual(4);

    // Phase 3: verification mismatch on a fresh checksum must delete .part and report errorKind: "verification".
    const badManifest: AppManifestV3 = {
      ...manifestV2,
      appVersion: "0.10.5",
      releaseId: "r-0.10.5",
      bundles: {
        ...manifestV2.bundles,
        web: {
          ...manifestV2.bundles.web,
          originAppVersion: "0.10.5",
          artifact: {
            ...manifestV2.bundles.web.artifact,
            artifactId: "web-badchecksum01",
            sha256: "f".repeat(64),
          },
        },
      },
    };
    const badSigned = makeSignedPayload(badManifest, privateKey);
    signed.bytes.fill(0);
    Object.assign(signed, badSigned);
    mode = "corrupt";
    await updater.check();
    const verifyFailed = updater.state();
    expect(verifyFailed).toMatchObject({
      kind: "failed",
      phase: "download",
      errorKind: "verification",
    });
    expect(
      verifyFailed.kind === "failed" ? verifyFailed.resumedBytes : undefined,
    ).toBeUndefined();
    const partFilesAfterChecksumMismatch = (await readdir(stagingDir)).filter(
      (name) => name.endsWith(".part"),
    );
    expect(partFilesAfterChecksumMismatch).toHaveLength(0);

    await host.stop("quit");
  });

  it("throws explicit errors instead of returning silently when restart-zero budget is exhausted on HTTP 416 or repeated resumed checksum mismatch (P1-1)", async () => {
    const home = await makeTempDir("linger-updater-p1-1-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-1-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p1-1-p2-");
    const out = await makeTempDir("linger-updater-p1-1-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "bundle.bin"), randomBytes(8 * 1024));

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const webV2Bytes = await readFile(webV2Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "p1-1-install",
    });

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.9",
      appVersion: "0.10.9",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.9",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    let scenario: "416-exhaust" | "checksum-exhaust" = "416-exhaust";
    const sliceLen = Math.floor(webV2Bytes.length / 2);

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      const range = new Headers(init?.headers).get("range");
      if (!range) {
        // Always drop halfway after flushing sliceLen bytes so the next request resumes.
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                new Uint8Array(webV2Bytes.subarray(0, sliceLen)),
              );
              return;
            }
            const err = new Error("read ECONNRESET");
            (err as NodeJS.ErrnoException).code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-length": String(webV2Bytes.length),
            etag: '"etag-p1-1"',
          },
        });
      }

      if (scenario === "416-exhaust") {
        return new Response("Range Not Satisfiable", { status: 416 });
      }

      // Return corrupted tail bytes on 206 so resumed full-file SHA-256 fails repeatedly.
      const corruptedTail = Buffer.from(webV2Bytes.subarray(sliceLen));
      corruptedTail[0] = (corruptedTail[0] ?? 0) ^ 0xff;
      return new Response(new Uint8Array(corruptedTail), {
        status: 206,
        headers: {
          "content-length": String(corruptedTail.length),
          "content-range": `bytes ${sliceLen}-${webV2Bytes.length - 1}/${webV2Bytes.length}`,
          etag: '"etag-p1-1"',
        },
      });
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 4,
      downloadMaxTotalAttempts: 12,
      downloadProgressResetBytes: 256,
      downloadRetryDelayMs: 0,
      downloadRetryMaxDelayMs: 0,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "backend",
        `backend-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      // 1. Repeated HTTP 416 exhausts restart-zero budget -> MUST fail with errorKind: "http".
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.10.9",
        errorKind: "http",
        error: expect.stringContaining("416"),
      });

      // 2. Repeated resumed checksum mismatch exhausts restart-zero budget -> MUST fail with errorKind: "verification".
      scenario = "checksum-exhaust";
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.10.9",
        errorKind: "verification",
        error: expect.stringContaining("Checksum mismatch"),
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("terminates 1-byte HTTP 206 sub-range loops at downloadMaxSubrangeRequests and downloadMaxDurationMs (P1-2)", async () => {
    const home = await makeTempDir("linger-updater-p1-2-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-2-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p1-2-p2-");
    const out = await makeTempDir("linger-updater-p1-2-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "bundle.bin"), randomBytes(4 * 1024));

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const webV2Bytes = await readFile(webV2Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "p1-2-install",
    });

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.10",
      appVersion: "0.10.10",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.10",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    let artifactRequests = 0;
    let fakeNow = 1_000_000;
    let advancePerRequestMs = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      artifactRequests += 1;
      fakeNow += advancePerRequestMs;
      const range = new Headers(init?.headers).get("range");
      if (!range) {
        // Initial request delivers 1 byte then drops, seeding .part for 206 subranges.
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(webV2Bytes.subarray(0, 1)));
              return;
            }
            const err = new Error("read ECONNRESET");
            (err as NodeJS.ErrnoException).code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-length": String(webV2Bytes.length),
            etag: '"tiny-206"',
          },
        });
      }
      const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
      return new Response(
        new Uint8Array(webV2Bytes.subarray(start, start + 1)),
        {
          status: 206,
          headers: {
            "content-length": "1",
            "content-range": `bytes ${start}-${start}/${webV2Bytes.length}`,
            etag: '"tiny-206"',
          },
        },
      );
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 2,
      downloadMaxTotalAttempts: 10,
      downloadMaxSubrangeRequests: 4,
      downloadMaxDurationMs: 10_000,
      downloadProgressResetBytes: 1,
      downloadRetryDelayMs: 0,
      downloadRetryMaxDelayMs: 0,
      now: () => fakeNow,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "backend",
        `backend-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      // 1. Sub-range request cap halts 1-byte 206 loop cleanly instead of looping ~4,000 times.
      await updater.check();
      // 1 initial dropped attempt + 4 continued subranges + 1 final subrange hitting cap = 6 requests.
      expect(artifactRequests).toBe(6);
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.10.10",
        errorKind: "network",
        error: expect.stringContaining("sub-range requests"),
        resumedBytes: 6,
      });

      // 2. Duration cap halts sub-range loop cleanly even before sub-range count is exhausted.
      artifactRequests = 0;
      advancePerRequestMs = 6_000;
      await updater.check();
      expect(artifactRequests).toBeLessThanOrEqual(2);
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.10.10",
        errorKind: "network",
        error: expect.stringContaining("max duration"),
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("redacts proxy credentials, bearer tokens, query secrets, and local filesystem paths across logs, diagnostics, and state (P1-3)", async () => {
    const home = await makeTempDir("linger-updater-p1-3-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-3-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p1-3-p2-");
    const out = await makeTempDir("linger-updater-p1-3-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "index.html"), "v2", "utf8");

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "p1-3-install",
    });

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.11",
      appVersion: "0.10.11",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.11",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const logEntries: Array<{
      level: string;
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const sensitiveErrorMessage =
      "Proxy connect failed via https://alice:super-secret-pass@proxy.corp.example:8443/feed?token=tok_secret_123 " +
      "Authorization: Bearer ghp_SecretTokenValue99887766 " +
      "opening '/Users/alice/Library/Application Support/LingerX/downloads/web.part' " +
      "and open /root/.config/LingerX/secret.part " +
      "and /srv/cache/a.part and /workspace/x/y " +
      "and C:\\Users\\alice\\AppData\\Local\\LingerX\\web.part " +
      "and D:\\LingerX\\secret.part " +
      "and \\\\server\\share\\secret.part";

    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      const err = new Error(sensitiveErrorMessage);
      (err as NodeJS.ErrnoException).code = "ECONNRESET";
      throw err;
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 1,
      downloadMaxTotalAttempts: 2,
      downloadRetryDelayMs: 0,
      downloadRetryMaxDelayMs: 0,
      failureEscalationThreshold: 1,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      {
        config,
        log: {
          info: (event, fields) =>
            logEntries.push({ level: "info", event, fields }),
          warn: (event, fields) =>
            logEntries.push({ level: "warn", event, fields }),
          error: (event, fields) =>
            logEntries.push({ level: "error", event, fields }),
        },
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "backend",
        `backend-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      await updater.check();
      const state = updater.state();
      expect(state.kind).toBe("failed");

      const serialized = JSON.stringify({
        state,
        diagnostics: updater.diagnostics(),
        logs: logEntries,
      });
      for (const secret of [
        "alice:super-secret-pass",
        "super-secret-pass",
        "tok_secret_123",
        "ghp_SecretTokenValue99887766",
        "/Users/alice/Library/Application Support",
        "/root/.config/LingerX/secret.part",
        "/srv/cache/a.part",
        "/workspace/x/y",
        "C:\\\\Users\\\\alice\\\\AppData",
        "D:\\\\LingerX\\\\secret.part",
        "\\\\\\\\server\\\\share\\\\secret.part",
      ]) {
        expect(serialized).not.toContain(secret);
      }
      expect(serialized).toContain("proxy.corp.example:8443");
      expect(serialized).toContain("[REDACTED]");
      expect(serialized).toContain("[REDACTED_PATH]");
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses symlink .part targets without following or overwriting the victim file on fresh or resumed downloads (P1-5)", async () => {
    if (process.platform === "win32") return;
    const home = await makeTempDir("linger-updater-p1-5-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-5-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p1-5-p2-");
    const out = await makeTempDir("linger-updater-p1-5-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "bundle.bin"), randomBytes(4 * 1024));

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const webV2Bytes = await readFile(webV2Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "p1-5-install",
    });

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const webArtifactId = `web-${webV2Pack.sha256.slice(0, 12)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.12",
      appVersion: "0.10.12",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.12",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const victimPath = path.join(out, "victim.txt");
    const victimSentinel = "untouched-victim-secret-content";
    await writeFile(victimPath, victimSentinel, "utf8");

    const partPath = path.join(
      store.downloadsDir,
      `${webArtifactId}.tar.zst.${webV2Pack.sha256.slice(0, 16)}.part`,
    );

    let swapToSymlinkMidFlight = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      const range = new Headers(init?.headers).get("range");
      if (swapToSymlinkMidFlight && range) {
        // Simulate TOCTOU swap right before resume opens .part for append.
        await rm(partPath, { force: true });
        await symlink(victimPath, partPath);
        const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0);
        return new Response(new Uint8Array(webV2Bytes.subarray(start)), {
          status: 206,
          headers: {
            "content-length": String(webV2Bytes.length - start),
            "content-range": `bytes ${start}-${webV2Bytes.length - 1}/${webV2Bytes.length}`,
            etag: '"toctou-etag"',
          },
        });
      }
      if (swapToSymlinkMidFlight) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                new Uint8Array(webV2Bytes.subarray(0, victimSentinel.length)),
              );
              return;
            }
            const err = new Error("read ECONNRESET");
            (err as NodeJS.ErrnoException).code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-length": String(webV2Bytes.length),
            etag: '"toctou-etag"',
          },
        });
      }
      return new Response(new Uint8Array(webV2Bytes), {
        status: 200,
        headers: { "content-length": String(webV2Bytes.length) },
      });
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 2,
      downloadMaxTotalAttempts: 4,
      downloadRetryDelayMs: 0,
      downloadRetryMaxDelayMs: 0,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "backend",
        `backend-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      // 1. Pre-planted symlink at .part path is rejected immediately without overwriting victim.
      await mkdir(store.downloadsDir, { recursive: true, mode: 0o700 });
      await symlink(victimPath, partPath);
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        errorKind: "verification",
      });
      expect(await readFile(victimPath, "utf8")).toBe(victimSentinel);

      // 2. TOCTOU symlink swapped in between initial drop and 206 resume append is rejected by O_NOFOLLOW.
      await rm(partPath, { force: true });
      swapToSymlinkMidFlight = true;
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        errorKind: "verification",
      });
      expect(await readFile(victimPath, "utf8")).toBe(victimSentinel);
    } finally {
      await host.stop("quit");
    }
  });

  it("enforces maxDurationMs on a slow-drip 1-byte continuous bundle stream and retains .part (P1-A)", async () => {
    const home = await makeTempDir("linger-updater-p1-a-home-");
    const payloadV1 = await makeTempDir("linger-updater-p1-a-p1-");
    const payloadV2 = await makeTempDir("linger-updater-p1-a-p2-");
    const out = await makeTempDir("linger-updater-p1-a-out-");

    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "bundle.bin"), randomBytes(4 * 1024));

    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const webV2Pack = await packDeterministicTarZst(payloadV2, out, "web");
    const webV2Bytes = await readFile(webV2Pack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "p1-a-install",
    });

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const webArtifactId = `web-${webV2Pack.sha256.slice(0, 12)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-0.10.13",
      appVersion: "0.10.13",
      publishedAt: "2026-12-20T12:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.10.13",
          inputHash: "1".repeat(64),
          artifact: mkRef("web", webV2Pack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.10.3",
          inputHash: "2".repeat(64),
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": mkRef("node-native-deps", basePack) },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    const timers: NodeJS.Timeout[] = [];
    let canceled = false;
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/app-manifest.json")) {
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      }
      if (url.endsWith("/app-manifest.json.sig")) {
        return new Response(signed.sig, { status: 200 });
      }
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          return new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (canceled || offset >= webV2Bytes.length) {
                resolve();
                return;
              }
              controller.enqueue(
                new Uint8Array(webV2Bytes.subarray(offset, offset + 1)),
              );
              offset += 1;
              resolve();
            }, 20);
            timers.push(timer);
          });
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(webV2Bytes.length) },
      });
    };

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadIdleTimeoutMs: 5_000,
      downloadMaxDurationMs: 120,
      downloadRetryDelayMs: 0,
      downloadRetryMaxDelayMs: 0,
      fetch: mockFetch,
      publicKey: publicPem,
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
        updater,
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    const startedAt = Date.now();
    try {
      await store.stageNodeDepsArchive(
        nodeDepsShortId,
        basePack.filePath,
        basePack.sha256,
      );
      await store.stageModuleArchive(
        "backend",
        `backend-${basePack.sha256.slice(0, 12)}`,
        basePack.filePath,
        basePack.sha256,
      );

      await updater.check();
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        errorKind: "network",
        error: expect.stringMatching(/exceeded max duration/i),
      });
      const partPath = path.join(
        store.downloadsDir,
        `${webArtifactId}.tar.zst.${webV2Pack.sha256.slice(0, 16)}.part`,
      );
      const partStat = await stat(partPath);
      expect(partStat.size).toBeGreaterThan(0);
      expect(partStat.size).toBeLessThan(webV2Bytes.length);
    } finally {
      canceled = true;
      for (const timer of timers) clearTimeout(timer);
      await host.stop("quit");
    }
  });

  it("keeps background network errors silent (preserving prior state), promotes coalesced manual checks, and classifies manual failures", async () => {
    vi.useFakeTimers();
    try {
      const home = await makeTempDir("linger-bg-silent-");
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const publicPem = publicKey
        .export({ type: "spki", format: "pem" })
        .toString();
      const store = new BundleStoreModule({ home, target: "darwin-arm64" });
      const config = new ConfigStore(path.join(home, "config.json"), {
        updateFeedUrl: "https://cdn.example.com/linger",
        updateChannel: "stable",
        installId: "silent-bg-install",
      });
      const dummyRef = {
        artifactId: "x-111111111111",
        format: "tar.zst" as const,
        url: "https://cdn.example.com/x.tar.zst",
        sha256: "a".repeat(64),
        size: 10,
      };
      const signed = makeSignedPayload(
        {
          schema: 3,
          channel: "stable",
          releaseId: "r-0.2.0",
          appVersion: "0.2.0",
          publishedAt: "2026-12-04T00:00:00Z",
          rollout: { percent: 100 },
          compat: {
            minShellVersion: "0.2.0",
            minNativeDepsHash: `sha256:${"a".repeat(64)}`,
            runnerGatewayProtocol: 1,
            dbSchemaEpoch: 892,
            rollbackSafe: true,
          },
          bundles: {
            web: {
              arch: "noarch",
              originAppVersion: "0.2.0",
              inputHash: "1".repeat(64),
              artifact: dummyRef,
            },
            backend: {
              arch: "per-target",
              originAppVersion: "0.2.0",
              inputHash: "2".repeat(64),
              targets: { "darwin-arm64": dummyRef },
            },
            "node-native-deps": {
              arch: "per-target",
              originAppVersion: "0.2.0",
              inputHash: "3".repeat(64),
              targets: { "darwin-arm64": dummyRef },
            },
          },
        },
        privateKey,
      );

      let mode: "ok" | "offline" | "deferred-offline" = "ok";
      let releaseDeferred: (() => void) | undefined;
      const transitions: BundleUpdaterState["kind"][] = [];
      const warnings: Array<{
        event: string;
        fields?: Record<string, unknown>;
      }> = [];
      const bus = new EventBus();
      bus.on("bundle.update_changed", () =>
        transitions.push(updater.state().kind),
      );

      const updater = new BundleUpdaterModule({
        shellVersion: "0.1.0",
        target: "darwin-arm64",
        enabled: true,
        checkDelayMs: 20,
        retryDelayMs: 50,
        checkIntervalMs: 1_000,
        publicKey: publicPem,
        fetch: async (url) => {
          if (mode === "offline") {
            throw new Error("net::ERR_INTERNET_DISCONNECTED");
          }
          if (mode === "deferred-offline") {
            await new Promise<void>((resolve) => {
              releaseDeferred = resolve;
            });
            throw new Error("net::ERR_INTERNET_DISCONNECTED");
          }
          const href =
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url;
          if (href.endsWith(".sig")) {
            return new Response(signed.sig, { status: 200 });
          }
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        },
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
          updater,
        ],
        {
          config,
          log: {
            info: () => {},
            warn: (event, fields) => warnings.push({ event, fields }),
            error: () => {},
          },
          bus,
        },
      );
      await host.start();
      try {
        // 1. Initial check discovers shell-required.
        await vi.advanceTimersByTimeAsync(20);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });

        // 2. Subsequent background poll goes offline -> stays shell-required
        // (never overwrites prior state or emits failed) and logs warning.
        mode = "offline";
        transitions.length = 0;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });
        expect(transitions).toEqual([]);
        expect(warnings.at(-1)?.event).toBe("bundle_updater.check_failed");

        // 3. Backoff retry fires after retryDelayMs (50ms), still silent.
        mode = "deferred-offline";
        await vi.advanceTimersByTimeAsync(50);
        // 4. User manually clicks Check for Updates while background fetch is in flight ->
        // coalesced check promotes to manual and surfaces structured check/network failure.
        const manualPromise = updater.check();
        releaseDeferred!();
        await manualPromise;
        expect(transitions).toEqual(["failed"]);
        expect(updater.state()).toMatchObject({
          kind: "failed",
          error: "net::ERR_INTERNET_DISCONNECTED",
          phase: "check",
          errorCode: "network",
        });
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resurrect a committed or rolled-back staged release when an in-flight background poll fails", async () => {
    vi.useFakeTimers();
    try {
      for (const lifecycleEvent of [
        "release.committed",
        "release.rolled_back",
      ] as const) {
        const home = await makeTempDir(`linger-bg-${lifecycleEvent}-`);
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const publicPem = publicKey
          .export({ type: "spki", format: "pem" })
          .toString();
        const store = new BundleStoreModule({ home, target: "darwin-arm64" });
        const config = new ConfigStore(path.join(home, "config.json"), {
          updateFeedUrl: "https://cdn.example.com/linger",
          updateChannel: "stable",
          installId: `lifecycle-${lifecycleEvent}`,
        });

        const work = await makeTempDir("linger-bg-pack-");
        const webDir = await makeTempDir("linger-bg-web-");
        const baseDir = await makeTempDir("linger-bg-base-");
        await writeFile(path.join(webDir, "index.html"), "v0.2.0", "utf8");
        await writeFile(path.join(baseDir, "index.js"), "v0.2.0", "utf8");
        const webPack = await packDeterministicTarZst(webDir, work, "web");
        const basePack = await packDeterministicTarZst(
          baseDir,
          work,
          "backend",
        );
        const webBytes = await readFile(webPack.filePath);
        const baseBytes = await readFile(basePack.filePath);
        const nodeDepsHash = `sha256:${"a".repeat(64)}`;

        const signed = makeSignedPayload(
          {
            schema: 3,
            channel: "stable",
            releaseId: "r-0.2.0",
            appVersion: "0.2.0",
            publishedAt: "2026-12-04T00:00:00Z",
            rollout: { percent: 100 },
            compat: {
              minShellVersion: "0.1.0",
              minNativeDepsHash: nodeDepsHash,
              runnerGatewayProtocol: 1,
              dbSchemaEpoch: 892,
              rollbackSafe: true,
            },
            bundles: {
              web: {
                arch: "noarch",
                originAppVersion: "0.2.0",
                inputHash: "1".repeat(64),
                artifact: {
                  artifactId: webPack.artifactId,
                  format: "tar.zst",
                  url: "https://cdn.example.com/linger/web.tar.zst",
                  sha256: webPack.sha256,
                  size: webPack.size,
                },
              },
              backend: {
                arch: "per-target",
                originAppVersion: "0.2.0",
                inputHash: "2".repeat(64),
                nativeDepsHash: nodeDepsHash,
                targets: {
                  "darwin-arm64": {
                    artifactId: basePack.artifactId,
                    format: "tar.zst",
                    url: "https://cdn.example.com/linger/backend.tar.zst",
                    sha256: basePack.sha256,
                    size: basePack.size,
                  },
                },
              },
              "node-native-deps": {
                arch: "per-target",
                originAppVersion: "0.2.0",
                inputHash: "3".repeat(64),
                targets: {
                  "darwin-arm64": {
                    artifactId: `node-native-deps-${basePack.sha256.slice(0, 12)}`,
                    format: "tar.zst",
                    url: "https://cdn.example.com/linger/deps.tar.zst",
                    sha256: basePack.sha256,
                    size: basePack.size,
                  },
                },
              },
            },
          },
          privateKey,
        );

        let failManifestDeferred = false;
        let releaseManifestFailure: (() => void) | undefined;
        const warnings: Array<{
          event: string;
          fields?: Record<string, unknown>;
        }> = [];
        const bus = new EventBus();
        const updater = new BundleUpdaterModule({
          shellVersion: "0.1.0",
          target: "darwin-arm64",
          enabled: true,
          checkDelayMs: 20,
          checkIntervalMs: 1_000,
          retryDelayMs: 50,
          publicKey: publicPem,
          fetch: async (input) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (failManifestDeferred && url.endsWith("app-manifest.json")) {
              await new Promise<void>((resolve) => {
                releaseManifestFailure = resolve;
              });
              throw new Error("net::ERR_INTERNET_DISCONNECTED");
            }
            if (url.endsWith("app-manifest.json.sig")) {
              return new Response(signed.sig, { status: 200 });
            }
            if (url.endsWith("app-manifest.json")) {
              return new Response(new Uint8Array(signed.bytes), {
                status: 200,
              });
            }
            if (url.endsWith("web.tar.zst")) {
              return new Response(new Uint8Array(webBytes), { status: 200 });
            }
            return new Response(new Uint8Array(baseBytes), { status: 200 });
          },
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
            updater,
          ],
          {
            config,
            log: {
              info: () => {},
              warn: (event, fields) => warnings.push({ event, fields }),
              error: () => {},
            },
            bus,
          },
        );
        await host.start();
        try {
          await updater.check();
          expect(updater.state().kind).toBe("staged");

          // Start a scheduled background poll that hangs on the manifest fetch.
          failManifestDeferred = true;
          await vi.advanceTimersByTimeAsync(1_000);
          expect(releaseManifestFailure).toBeDefined();

          // While that poll is in flight, the staged release commits or rolls back.
          if (lifecycleEvent === "release.committed") {
            bus.emit("release.committed", "0.2.0");
          } else {
            bus.emit("release.rolled_back", "0.2.0", "0.1.0", "health_failed");
          }
          expect(updater.state()).toEqual({ kind: "idle" });

          // Now the background fetch fails -> wait for the failure handler to
          // settle (logged via bundle_updater.check_failed) before asserting
          // that state stays idle and never resurrects staged.
          releaseManifestFailure!();
          await vi.waitFor(() => {
            expect(
              warnings.some((w) => w.event === "bundle_updater.check_failed"),
            ).toBe(true);
          });
          expect(updater.state()).toEqual({ kind: "idle" });
        } finally {
          await host.stop("quit");
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies HTTP 503 responses as server errors even when the feed URL path contains network keywords", async () => {
    const home = await makeTempDir("linger-server-error-url-");
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/network/timeout/linger",
      updateChannel: "stable",
      installId: "server-error-url-install",
    });
    const bus = new EventBus();
    const updater = new BundleUpdaterModule({
      shellVersion: "0.1.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60_000,
      publicKey: publicPem,
      fetch: async () => new Response("Service Unavailable", { status: 503 }),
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        error: expect.stringContaining("503"),
        phase: "check",
        errorCode: "server",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("classifies malformed feed URL TypeErrors as unknown while classifying fetch-boundary TypeErrors as network", async () => {
    const home = await makeTempDir("linger-malformed-feed-");
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    // 1. Malformed LINGER_UPDATE_FEED_URL throws TypeError in new URL(...)
    // BEFORE any fetch -> must classify as unknown without ever calling fetch.
    const previousFeedEnv = process.env.LINGER_UPDATE_FEED_URL;
    process.env.LINGER_UPDATE_FEED_URL = "://not a valid url";
    const badFetchSpy = vi.fn(async () => {
      throw new Error("should not reach fetch");
    });
    const badStore = new BundleStoreModule({ home, target: "darwin-arm64" });
    const badConfig = new ConfigStore(path.join(home, "bad-config.json"), {
      updateChannel: "stable",
      installId: "bad-url-install",
    });
    const badUpdater = new BundleUpdaterModule({
      shellVersion: "0.1.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60_000,
      publicKey: publicPem,
      fetch: badFetchSpy,
    });
    const badHost = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        badStore,
        badUpdater,
      ],
      { config: badConfig, log: noopLog, bus: new EventBus() },
    );
    await badHost.start();
    try {
      await badUpdater.check();
      expect(badFetchSpy).not.toHaveBeenCalled();
      expect(badUpdater.state()).toMatchObject({
        kind: "failed",
        phase: "check",
        errorCode: "unknown",
      });
    } finally {
      if (previousFeedEnv === undefined) {
        delete process.env.LINGER_UPDATE_FEED_URL;
      } else {
        process.env.LINGER_UPDATE_FEED_URL = previousFeedEnv;
      }
      await badHost.stop("quit");
    }

    // 2. Transport TypeError thrown by fetch() itself -> network.
    const netConfig = new ConfigStore(path.join(home, "net-config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "net-typeerror-install",
    });
    const netUpdater = new BundleUpdaterModule({
      shellVersion: "0.1.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60_000,
      publicKey: publicPem,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const netHost = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        badStore,
        netUpdater,
      ],
      { config: netConfig, log: noopLog, bus: new EventBus() },
    );
    await netHost.start();
    try {
      await netUpdater.check();
      expect(netUpdater.state()).toMatchObject({
        kind: "failed",
        phase: "check",
        errorCode: "network",
      });
    } finally {
      await netHost.stop("quit");
    }
  });

  it("clears stale local bundle state immediately on server.changed when switching from local to remote mode", async () => {
    const home = await makeTempDir("linger-updater-remote-switch-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://updates.example.com",
    });
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const dummyRef = {
      artifactId: "sha256-test",
      format: "tar.zst" as const,
      url: "https://updates.example.com/a.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      releaseId: "r-0.2.0",
      appVersion: "0.2.0",
      channel: "stable",
      publishedAt: "2026-12-04T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.0",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const bus = new EventBus();
    const transitions: string[] = [];
    bus.on("bundle.update_changed", (kind) => transitions.push(kind));

    let localMode = true;
    const updater = new BundleUpdaterModule({
      shellVersion: "0.1.16",
      target: "darwin-arm64",
      isLocalMode: async () => localMode,
      checkDelayMs: 60_000,
      checkIntervalMs: 60_000,
      publicKey: publicPem,
      fetch: async (url) => {
        const href =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url;
        if (href.endsWith(".sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        return new Response(new Uint8Array(signed.bytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "shell-required",
        version: "0.2.0",
        minShellVersion: "0.2.0",
      });
      expect(updater.lastCheckSucceeded()).toBe(true);

      // Switching local -> remote resets state to idle and clears lastCheckSucceeded immediately.
      localMode = false;
      bus.emit("server.changed", "https://team.example.com");
      await vi.waitFor(() => {
        expect(updater.state()).toEqual({ kind: "idle" });
      });
      expect(updater.lastCheckSucceeded()).toBe(false);
      expect(transitions.at(-1)).toBe("idle");
    } finally {
      await host.stop("quit");
    }
  });

  it("synchronously aborts in-flight checks on server.changed before isLocalMode resolves and never downloads, writes, or emits bundle.staged", async () => {
    const home = await makeTempDir("linger-updater-inflight-remote-switch-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://updates.example.com",
    });
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const payloadDir = await makeTempDir("linger-updater-inflight-payload-");
    const outDir = await makeTempDir("linger-updater-inflight-out-");
    await writeFile(path.join(payloadDir, "index.html"), "<h1>v0.2.9</h1>");
    const webPack = await packDeterministicTarZst(payloadDir, outDir, "web");
    const webArchive = await readFile(webPack.filePath);
    const webSha = webPack.sha256;
    const dummyRef = {
      artifactId: `web-${webSha.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: "https://updates.example.com/web.tar.zst",
      sha256: webSha,
      size: webPack.size,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      releaseId: "r-0.2.9",
      appVersion: "0.2.9",
      channel: "stable",
      publishedAt: "2026-12-25T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.8",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.9",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.9",
          inputHash: "2".repeat(64),
          targets: {
            "darwin-arm64": {
              ...dummyRef,
              artifactId: `backend-${webSha.slice(0, 12)}`,
              url: "https://updates.example.com/backend.tar.zst",
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.9",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              ...dummyRef,
              artifactId: `nd-${webSha.slice(0, 12)}`,
              url: "https://updates.example.com/nd.tar.zst",
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const bus = new EventBus();
    const stagedEvents: string[] = [];
    bus.on("bundle.staged", (version) => stagedEvents.push(version));

    let manifestSignal: AbortSignal | undefined;
    let releaseManifestFetch!: () => void;
    const manifestFetchStarted = new Promise<void>((resolve) => {
      releaseManifestFetch = resolve;
    });
    let resolveManifestResponse!: (res: Response) => void;
    const manifestResponsePromise = new Promise<Response>((resolve) => {
      resolveManifestResponse = resolve;
    });
    let artifactFetches = 0;

    let isLocalModeCall = 0;
    let resolveSwitchLocalMode!: (local: boolean) => void;
    const switchLocalModePromise = new Promise<boolean>((resolve) => {
      resolveSwitchLocalMode = resolve;
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.2.8",
      target: "darwin-arm64",
      isLocalMode: () => {
        isLocalModeCall += 1;
        // Call 1 (initial check): local mode active.
        // Call 2 (server.changed handler): intentionally delayed remote switch.
        if (isLocalModeCall === 1) return true;
        return switchLocalModePromise;
      },
      checkDelayMs: 60_000,
      checkIntervalMs: 60_000,
      publicKey: publicPem,
      fetch: async (url, init) => {
        const href =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url;
        if (href.endsWith(".sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        if (href.endsWith("app-manifest.json")) {
          manifestSignal = init?.signal ?? undefined;
          releaseManifestFetch();
          return manifestResponsePromise;
        }
        artifactFetches += 1;
        return new Response(new Uint8Array(webArchive), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      const inFlight = updater.check();
      await manifestFetchStarted;
      expect(updater.state()).toEqual({ kind: "checking" });
      expect(manifestSignal?.aborted).toBe(false);

      // Fire server.changed while manifest fetch is in flight AND isLocalMode()
      // has NOT resolved yet. Abort and generation bump must happen synchronously.
      bus.emit("server.changed", "https://team.example.com");
      expect(manifestSignal?.aborted).toBe(true);
      expect(updater.state()).toEqual({ kind: "idle" });

      // Even if the in-flight fetch still resolves a valid manifest response
      // before isLocalMode() settles, the invalidated check must NOT download,
      // write release descriptors, or emit bundle.staged.
      resolveManifestResponse(
        new Response(new Uint8Array(signed.bytes), { status: 200 }),
      );
      await inFlight;

      resolveSwitchLocalMode(false);
      await Promise.resolve();
      await Promise.resolve();

      expect(artifactFetches).toBe(0);
      expect(await store.readRelease("0.2.9")).toBeUndefined();
      expect(stagedEvents).toEqual([]);
      expect(updater.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("re-arms periodic polling when server.changed stays in local mode", async () => {
    const home = await makeTempDir("linger-updater-local-server-changed-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://updates.example.com",
    });
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const dummyRef = {
      artifactId: "sha256-test",
      format: "tar.zst" as const,
      url: "https://updates.example.com/a.tar.zst",
      sha256: "a".repeat(64),
      size: 10,
    };
    const manifest: AppManifestV3 = {
      schema: 3,
      releaseId: "r-0.2.0",
      appVersion: "0.2.0",
      channel: "stable",
      publishedAt: "2026-12-04T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.2.0",
        minNativeDepsHash: `sha256:${"a".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.2.0",
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "2".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.2.0",
          inputHash: "3".repeat(64),
          targets: { "darwin-arm64": dummyRef },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);
    const bus = new EventBus();
    let manifestFetches = 0;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const updater = new BundleUpdaterModule({
        shellVersion: "0.1.16",
        target: "darwin-arm64",
        isLocalMode: async () => true,
        checkDelayMs: 100,
        checkIntervalMs: 50,
        publicKey: publicPem,
        fetch: async (url) => {
          const href =
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url;
          if (href.endsWith(".sig")) {
            return new Response(signed.sig, { status: 200 });
          }
          manifestFetches += 1;
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        },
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
          updater,
        ],
        { config, log: noopLog, bus },
      );
      await host.start();
      try {
        bus.emit("server.changed", "http://127.0.0.1:41932");
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(50);
        expect(manifestFetches).toBe(1);
        expect(updater.state()).toEqual({
          kind: "shell-required",
          version: "0.2.0",
          minShellVersion: "0.2.0",
        });
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts in-flight checks and clears staged old-channel state on onPreferencesChanged({ resetPending: true })", async () => {
    const home = await makeTempDir("linger-bundle-channel-reset-home-");
    const payloadV1 = await makeTempDir("linger-bundle-channel-reset-p1-");
    const payloadV2 = await makeTempDir("linger-bundle-channel-reset-p2-");
    const out = await makeTempDir("linger-bundle-channel-reset-out-");
    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "index.html"), "v2-daily", "utf8");
    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const basePackBytes = await readFile(basePack.filePath);
    const dailyWebPack = await packDeterministicTarZst(payloadV2, out, "web");
    const dailyWebBytes = await readFile(dailyWebPack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "daily",
      autoCheckUpdates: false,
      installId: "channel-reset-test",
    });
    const bus = new EventBus();
    const stagedEvents: string[] = [];
    bus.on("bundle.staged", (version) => stagedEvents.push(version));

    const nodeDepsHash = `sha256:${"a".repeat(64)}`;
    const nodeDepsShortId = `nd-${"a".repeat(16)}`;
    const mkRef = (id: string, pack: typeof basePack) => ({
      artifactId: `${id}-${pack.sha256.slice(0, 12)}`,
      format: "tar.zst" as const,
      url: `https://cdn.example.com/linger/bundles/${id}/${id}.tar.zst`,
      sha256: pack.sha256,
      size: pack.size,
    });
    const dailyManifest: AppManifestV3 = {
      schema: 3,
      channel: "beta",
      releaseId: "r-0.3.1",
      appVersion: "0.3.1",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.1.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.3.1",
          inputHash: dailyWebPack.sha256,
          artifact: mkRef("web-daily", dailyWebPack),
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.3.0",
          inputHash: basePack.sha256,
          nativeDepsHash: nodeDepsHash,
          targets: { "darwin-arm64": mkRef("backend-base", basePack) },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.3.0",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: nodeDepsShortId,
              format: "tar.zst" as const,
              url: "https://cdn.example.com/linger/bundles/nd/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
      },
    };
    const signedDaily = makeSignedPayload(dailyManifest, privateKey);
    const stableManifest: AppManifestV3 = {
      ...dailyManifest,
      channel: "stable",
      releaseId: "r-0.3.0",
      appVersion: "0.3.0",
    };
    const signedStable = makeSignedPayload(stableManifest, privateKey);

    const requestedUrls: string[] = [];
    const updater = new BundleUpdaterModule({
      shellVersion: "0.3.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: async (input) => {
        const href =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(href);
        if (href.includes("/beta/") && href.endsWith(".sig")) {
          return new Response(signedDaily.sig, { status: 200 });
        }
        if (href.includes("/beta/")) {
          return new Response(new Uint8Array(signedDaily.bytes), {
            status: 200,
          });
        }
        if (href.includes("/stable/") && href.endsWith(".sig")) {
          return new Response(signedStable.sig, { status: 200 });
        }
        if (href.includes("/stable/")) {
          return new Response(new Uint8Array(signedStable.bytes), {
            status: 200,
          });
        }
        if (href.includes("web-daily")) {
          return new Response(new Uint8Array(dailyWebBytes), { status: 200 });
        }
        if (href.includes("/bundles/nd/") || href.includes("backend-base")) {
          return new Response(new Uint8Array(basePackBytes), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor({
        schema: 1,
        appVersion: "0.3.0",
        channel: "stable",
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed",
        compat: dailyManifest.compat,
        modules: {
          web: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.3.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/web/seed",
          },
          backend: {
            artifactId: `backend-base-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.3.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/backend/seed",
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: "infra/node-deps",
        },
      });
      await store.beginPending({
        appVersion: "0.3.0",
        releaseFile: "releases/0.3.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Stage a daily (beta) bundle 0.3.1.
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "staged",
        version: "0.3.1",
      });
      expect(stagedEvents).toEqual(["0.3.1"]);

      // Switch channel to stable and reset pending updates.
      config.update({ updateChannel: "stable" });
      updater.onPreferencesChanged({ resetPending: true, recheck: true });
      expect(updater.state().kind).not.toBe("staged");

      await vi.waitFor(() => {
        expect(requestedUrls.some((u) => u.includes("/stable/"))).toBe(true);
        expect(updater.state()).toEqual({ kind: "idle" });
      });
      // Old-channel 0.3.1 was never re-emitted after switching to stable.
      expect(stagedEvents).toEqual(["0.3.1"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("serializes replacement check B behind aborted check A's staging cleanup so shared staging files never overlap", async () => {
    const home = await makeTempDir("linger-bundle-serial-home-");
    const payloadV1 = await makeTempDir("linger-bundle-serial-p1-");
    const payloadV2 = await makeTempDir("linger-bundle-serial-p2-");
    const out = await makeTempDir("linger-bundle-serial-out-");
    await writeFile(path.join(payloadV1, "index.html"), "v1", "utf8");
    await writeFile(path.join(payloadV2, "index.html"), "v2", "utf8");
    const basePack = await packDeterministicTarZst(payloadV1, out, "shared");
    const basePackBytes = await readFile(basePack.filePath);
    const webPack = await packDeterministicTarZst(payloadV2, out, "web");
    const webBytes = await readFile(webPack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "daily",
      autoCheckUpdates: false,
      installId: "serial-cleanup-test",
    });
    const bus = new EventBus();
    const nodeDepsHash = `sha256:${"b".repeat(64)}`;
    const nodeDepsShortId = `nd-${"b".repeat(16)}`;
    const webArtifactId = `web-shared-${webPack.sha256.slice(0, 12)}`;
    const mkManifest = (channel: "beta" | "stable"): AppManifestV3 => ({
      schema: 3,
      channel,
      releaseId: `r-0.4.1-${channel}`,
      appVersion: "0.4.1",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.1.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.4.1",
          inputHash: webPack.sha256,
          artifact: {
            artifactId: webArtifactId,
            format: "tar.zst",
            url: `https://cdn.example.com/linger/bundles/${webArtifactId}.tar.zst`,
            sha256: webPack.sha256,
            size: webPack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.4.0",
          inputHash: basePack.sha256,
          nativeDepsHash: nodeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.4.0",
          inputHash: "4".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: nodeDepsShortId,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
      },
    });
    const signedDaily = makeSignedPayload(mkManifest("beta"), privateKey);
    const signedStable = makeSignedPayload(mkManifest("stable"), privateKey);

    const timeline: string[] = [];
    let webDownloadCount = 0;
    let checkADownloadStarted!: () => void;
    const gotCheckADownload = new Promise<void>((resolve) => {
      checkADownloadStarted = resolve;
    });
    let allowCheckACleanup!: () => void;
    const checkACleanupGate = new Promise<void>((resolve) => {
      allowCheckACleanup = resolve;
    });

    const updater = new BundleUpdaterModule({
      shellVersion: "0.4.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: async (input) => {
        const href =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (href.includes("/beta/") && href.endsWith(".sig")) {
          return new Response(signedDaily.sig, { status: 200 });
        }
        if (href.includes("/beta/")) {
          return new Response(new Uint8Array(signedDaily.bytes), {
            status: 200,
          });
        }
        if (href.includes("/stable/") && href.endsWith(".sig")) {
          timeline.push("checkB:manifest-fetch");
          return new Response(signedStable.sig, { status: 200 });
        }
        if (href.includes("/stable/")) {
          return new Response(new Uint8Array(signedStable.bytes), {
            status: 200,
          });
        }
        if (href.includes(webArtifactId)) {
          webDownloadCount += 1;
          const attempt = webDownloadCount;
          if (attempt === 1) {
            timeline.push("checkA:download-start");
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(webBytes.subarray(0, 8)));
                checkADownloadStarted();
              },
              async cancel() {
                await checkACleanupGate;
                timeline.push("checkA:abort-released");
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-length": String(webBytes.length) },
            });
          }
          timeline.push("checkB:download-start");
          return new Response(new Uint8Array(webBytes), {
            status: 200,
            headers: { "content-length": String(webBytes.length) },
          });
        }
        return new Response(new Uint8Array(basePackBytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor({
        schema: 1,
        appVersion: "0.4.0",
        channel: "stable",
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed",
        compat: mkManifest("stable").compat,
        modules: {
          web: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.4.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/web/seed",
          },
          backend: {
            artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.4.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/backend/seed",
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/${nodeDepsShortId}`,
        },
      });
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const checkA = updater.check();
      await gotCheckADownload;

      // Channel switch + reset + concurrent manual check() while check A is still unwinding before staging cleanup.
      config.update({ updateChannel: "stable" });
      updater.onPreferencesChanged({ resetPending: true, recheck: true });
      const checkB = updater.check();

      // While check A's abort/cleanup is held, check B MUST NOT fetch stable manifest or touch staging files.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(timeline).not.toContain("checkB:manifest-fetch");
      expect(timeline).not.toContain("checkB:download-start");

      // Release check A's abort so it finishes cleanup; check B runs strictly after check A finishes.
      allowCheckACleanup();
      await Promise.all([checkA, checkB]);

      expect(webDownloadCount).toBe(2);
      const abortIdx = timeline.indexOf("checkA:abort-released");
      const checkBManifestIdx = timeline.indexOf("checkB:manifest-fetch");
      const checkBDownloadIdx = timeline.indexOf("checkB:download-start");
      expect(abortIdx).toBeGreaterThan(-1);
      expect(checkBManifestIdx).toBeGreaterThan(abortIdx);
      expect(checkBDownloadIdx).toBeGreaterThan(checkBManifestIdx);
      expect(updater.state()).toMatchObject({
        kind: "staged",
        version: "0.4.1",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("prevents a stale channel A onShellUpgradeRequired delegation from downloading old manifest after channel switch and new-source check", async () => {
    const home = await makeTempDir("linger-bundle-shell-delegation-home-");
    const downloadsDir = await makeTempDir(
      "linger-bundle-shell-delegation-dl-",
    );
    const appDir = await makeTempDir("linger-bundle-shell-delegation-app-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const oldShellPayload = Buffer.from("stale-channel-a-shell-package");
    const oldShellSha = createHash("sha256")
      .update(oldShellPayload)
      .digest("hex");

    const dailyManifest: AppManifestV3 = {
      schema: 3,
      channel: "beta",
      releaseId: "r-0.9.0-daily",
      appVersion: "0.9.0-daily",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.9.0",
        minNativeDepsHash: `sha256:${"c".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      shell: {
        version: "0.9.0-daily",
        packages: {
          "darwin-arm64": {
            file: "Linger-0.9.0-daily-macos-arm64.app.tar.gz",
            url: "https://cdn.example.com/linger/shell/Linger-0.9.0-daily-macos-arm64.app.tar.gz",
            sha256: oldShellSha,
            size: oldShellPayload.length,
          },
        },
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.9.0-daily",
          inputHash: "1".repeat(64),
          artifact: {
            artifactId: "web-daily",
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web-daily.tar.zst",
            sha256: "1".repeat(64),
            size: 10,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.9.0-daily",
          inputHash: "2".repeat(64),
          nativeDepsHash: `sha256:${"c".repeat(64)}`,
          targets: {
            "darwin-arm64": {
              artifactId: "backend-daily",
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend-daily.tar.zst",
              sha256: "2".repeat(64),
              size: 10,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.9.0-daily",
          inputHash: "3".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"c".repeat(16)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd.tar.zst",
              sha256: "3".repeat(64),
              size: 10,
            },
          },
        },
      },
    };
    const signedDaily = makeSignedPayload(dailyManifest, privateKey);

    const stableShellManifestBytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.3.0",
        packages: {},
      }),
    );
    const stableShellSig = sign(
      null,
      stableShellManifestBytes,
      privateKey,
    ).toString("base64");

    const shellFetchedUrls: string[] = [];
    let delegationEntered!: () => void;
    const gotDelegation = new Promise<void>((resolve) => {
      delegationEntered = resolve;
    });
    let releaseDelegation!: () => void;
    const delegationGate = new Promise<void>((resolve) => {
      releaseDelegation = resolve;
    });
    let stableCheckEntered!: () => void;
    const gotStableCheck = new Promise<void>((resolve) => {
      stableCheckEntered = resolve;
    });
    let releaseStableCheck!: () => void;
    const stableCheckGate = new Promise<void>((resolve) => {
      releaseStableCheck = resolve;
    });

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "daily",
      autoCheckUpdates: false,
      installId: "shell-delegation-test",
    });
    const bus = new EventBus();

    const shellUpdater = new UpdaterModule({
      version: "0.3.0",
      platform: "darwin",
      arch: "arm64",
      install: {
        kind: "app-bundle",
        appBundle: path.join(appDir, "Linger.app"),
      },
      downloadDirectory: downloadsDir,
      logDirectory: downloadsDir,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      publicKey: publicPem,
      fetch: async (url: URL) => {
        shellFetchedUrls.push(url.href);
        if (url.pathname.endsWith("/manifest.json")) {
          stableCheckEntered();
          await stableCheckGate;
          return new Response(new Uint8Array(stableShellManifestBytes));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(stableShellSig);
        }
        return new Response(new Uint8Array(oldShellPayload), {
          status: 200,
          headers: { "content-length": String(oldShellPayload.length) },
        });
      },
    });

    const bundleUpdater = new BundleUpdaterModule({
      shellVersion: "0.3.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      getSourceGeneration: () => shellUpdater.sourceGeneration(),
      fetch: async (input) => {
        const href =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (href.includes("/beta/") && href.endsWith(".sig")) {
          return new Response(signedDaily.sig, { status: 200 });
        }
        if (href.includes("/beta/")) {
          return new Response(new Uint8Array(signedDaily.bytes), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      },
      onShellUpgradeRequired: async ({
        manifest,
        background,
        signal,
        sourceGeneration,
      }) => {
        delegationEntered();
        await delegationGate;
        // Even if the wrapper forgets to check signal?.aborted and forwards straight into applyVerifiedShell,
        // applyVerifiedShell MUST discard the stale delegation based on sourceGeneration/signal.
        if (manifest.shell) {
          await shellUpdater.applyVerifiedShell(manifest.shell, {
            background,
            ...(signal ? { signal } : {}),
            ...(sourceGeneration !== undefined ? { sourceGeneration } : {}),
          });
        }
        return { failed: shellUpdater.lastCheckFailed() };
      },
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        {
          name: "ComputerDaemon",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        shellUpdater,
        bundleUpdater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // 1. Start channel A (daily) bundle check which reaches onShellUpgradeRequired(oldManifest).
      const checkA = bundleUpdater.check();
      await gotDelegation;

      // 2. Switch channel to B (stable), reset both updaters, and start a new-source shell check.
      config.update({ updateChannel: "stable" });
      shellUpdater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: false,
      });
      bundleUpdater.onPreferencesChanged({
        resetPending: true,
        recheck: false,
      });
      const stableCheck = shellUpdater.check();
      await gotStableCheck;

      // 3. Release the stale channel A delegation while channel B's check is in flight, then settle channel B's check.
      releaseDelegation();
      await new Promise((resolve) => setTimeout(resolve, 15));
      releaseStableCheck();
      await Promise.all([checkA, stableCheck]);

      // Stale channel A shell archive MUST NEVER be downloaded, and both updaters stay idle.
      expect(
        shellFetchedUrls.some((href) => href.includes("0.9.0-daily")),
      ).toBe(false);
      expect(shellUpdater.state()).toEqual({ kind: "idle" });
      expect(bundleUpdater.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("retires an in-flight bundle check on server.changed so a subsequent check waits for prior cleanup before starting", async () => {
    const home = await makeTempDir("linger-bundle-server-retire-");
    const work = await makeTempDir("linger-bundle-server-work-");
    const webDir = await makeTempDir("linger-bundle-server-web-");
    const backendDir = await makeTempDir("linger-bundle-server-backend-");
    await writeFile(path.join(webDir, "index.html"), "v0.9.0-web", "utf8");
    await writeFile(path.join(backendDir, "index.js"), "v0.9.0-be", "utf8");

    const webPack = await packDeterministicTarZst(webDir, work, "web");
    const backendPack = await packDeterministicTarZst(
      backendDir,
      work,
      "backend",
    );
    const webBytes = await readFile(webPack.filePath);
    const backendBytes = await readFile(backendPack.filePath);
    const nodeDepsHash = `sha256:${"c".repeat(64)}`;

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const signed = makeSignedPayload(
      {
        schema: 3,
        channel: "stable",
        releaseId: "r-0.9.0",
        appVersion: "0.9.0",
        publishedAt: "2026-12-25T00:00:00Z",
        rollout: { percent: 100 },
        compat: {
          minShellVersion: "0.1.0",
          minNativeDepsHash: nodeDepsHash,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 892,
          rollbackSafe: true,
        },
        bundles: {
          web: {
            arch: "noarch",
            originAppVersion: "0.9.0",
            inputHash: webPack.sha256,
            artifact: {
              artifactId: webPack.artifactId,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/web.tar.zst",
              sha256: webPack.sha256,
              size: webPack.size,
            },
          },
          backend: {
            arch: "per-target",
            originAppVersion: "0.9.0",
            inputHash: backendPack.sha256,
            nativeDepsHash: nodeDepsHash,
            targets: {
              "darwin-arm64": {
                artifactId: backendPack.artifactId,
                format: "tar.zst",
                url: "https://cdn.example.com/linger/backend.tar.zst",
                sha256: backendPack.sha256,
                size: backendPack.size,
              },
            },
          },
          "node-native-deps": {
            arch: "per-target",
            originAppVersion: "0.9.0",
            inputHash: backendPack.sha256,
            targets: {
              "darwin-arm64": {
                artifactId: `node-native-deps-${backendPack.sha256.slice(0, 12)}`,
                format: "tar.zst",
                url: "https://cdn.example.com/linger/deps.tar.zst",
                sha256: backendPack.sha256,
                size: backendPack.size,
              },
            },
          },
        },
      },
      privateKey,
    );

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      installId: "server-retire-install",
      autoCheckUpdates: false,
    });
    const bus = new EventBus();
    const timeline: string[] = [];
    let manifestFetches = 0;
    let firstWebEntered!: () => void;
    const gotFirstWeb = new Promise<void>((resolve) => {
      firstWebEntered = resolve;
    });
    let releaseFirstCleanup!: () => void;
    const firstCleanupGate = new Promise<void>((resolve) => {
      releaseFirstCleanup = resolve;
    });
    let webFetches = 0;

    const updater = new BundleUpdaterModule({
      shellVersion: "0.1.0",
      target: "darwin-arm64",
      enabled: true,
      publicKey: publicPem,
      isLocalMode: () => true,
      fetch: async (input) => {
        const href =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (href.endsWith(".sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        if (href.endsWith("app-manifest.json")) {
          manifestFetches += 1;
          timeline.push(`manifest:${manifestFetches}`);
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        }
        if (href.endsWith("web.tar.zst")) {
          webFetches += 1;
          timeline.push(`web:${webFetches}`);
          if (webFetches === 1) {
            firstWebEntered();
            await firstCleanupGate;
            timeline.push("web:1:cleanup-done");
            throw new Error("aborted after delayed cleanup");
          }
          return new Response(new Uint8Array(webBytes), { status: 200 });
        }
        return new Response(new Uint8Array(backendBytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      const check1 = updater.check();
      await gotFirstWeb;

      // Trigger server.changed while check 1 is mid-download, then immediately start check 2.
      bus.emit("server.changed", "https://server-b.example.com");
      const check2 = updater.check();

      // While check 1's cleanup is still paused, check 2 MUST NOT fetch or touch staging files.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(manifestFetches).toBe(1);
      expect(webFetches).toBe(1);
      expect(timeline).not.toContain("manifest:2");

      // Releasing check 1 cleanup lets check 2 proceed strictly AFTER check 1 finishes.
      releaseFirstCleanup();
      await Promise.all([check1, check2]);

      const cleanupIdx = timeline.indexOf("web:1:cleanup-done");
      const manifest2Idx = timeline.indexOf("manifest:2");
      const web2Idx = timeline.indexOf("web:2");
      expect(cleanupIdx).toBeGreaterThan(-1);
      expect(manifest2Idx).toBeGreaterThan(cleanupIdx);
      expect(web2Idx).toBeGreaterThan(manifest2Idx);
      expect(updater.state()).toMatchObject({
        kind: "staged",
        version: "0.9.0",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("rejects post-download staging when candidate is denylisted or superseded by a newer committed version mid-download", async () => {
    const home = await makeTempDir("linger-bundle-post-stage-guard-");
    const work = await makeTempDir("linger-bundle-post-stage-work-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const webDir = path.join(work, "web");
    const backendDir = path.join(work, "backend");
    const ndDir = path.join(work, "nd");
    await mkdir(webDir, { recursive: true });
    await mkdir(backendDir, { recursive: true });
    await mkdir(ndDir, { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<h1>2.0.0</h1>");
    await writeFile(path.join(backendDir, "server.js"), "console.log('2.0.0')");
    await writeFile(path.join(ndDir, "native.node"), "nd-bin");

    const webPack = await packDeterministicTarZst(webDir, work, "web");
    const backendPack = await packDeterministicTarZst(
      backendDir,
      work,
      "backend",
    );
    const ndPack = await packDeterministicTarZst(
      ndDir,
      work,
      "node-native-deps",
    );
    const webBytes = await readFile(webPack.filePath);
    const backendBytes = await readFile(backendPack.filePath);
    const ndBytes = await readFile(ndPack.filePath);

    const nativeDepsHash = `sha256:${"d".repeat(64)}`;
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-2.0.0",
      appVersion: "2.0.0",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.3.0",
        minNativeDepsHash: nativeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "2.0.0",
          inputHash: webPack.sha256,
          artifact: {
            artifactId: `web-${webPack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web-2.tar.zst",
            sha256: webPack.sha256,
            size: webBytes.length,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: backendPack.sha256,
          nativeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${backendPack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend-2.tar.zst",
              sha256: backendPack.sha256,
              size: backendBytes.length,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: ndPack.sha256,
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"d".repeat(16)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd.tar.zst",
              sha256: ndPack.sha256,
              size: ndBytes.length,
            },
          },
        },
      },
    };
    const signed = makeSignedPayload(manifest, privateKey);

    let onDownloadStart: (() => Promise<void>) | undefined;
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      autoCheckUpdates: false,
      installId: "post-stage-guard-test",
    });
    const bus = new EventBus();
    const stagedEvents: string[] = [];
    bus.on("bundle.staged", (version) => stagedEvents.push(version));

    const updater = new BundleUpdaterModule({
      shellVersion: "0.3.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("app-manifest.json")) {
          return new Response(new Uint8Array(signed.bytes), { status: 200 });
        }
        if (url.endsWith("app-manifest.json.sig")) {
          return new Response(signed.sig, { status: 200 });
        }
        if (url.endsWith("web-2.tar.zst")) {
          await onDownloadStart?.();
          return new Response(new Uint8Array(webBytes), { status: 200 });
        }
        if (url.endsWith("backend-2.tar.zst")) {
          return new Response(new Uint8Array(backendBytes), { status: 200 });
        }
        return new Response(new Uint8Array(ndBytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      const makeDesc = (appVersion: string, char: string) => ({
        schema: 1 as const,
        appVersion,
        channel: "stable" as const,
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed" as const,
        compat: manifest.compat,
        modules: {
          web: {
            artifactId: `web-${char.repeat(12)}`,
            originAppVersion: appVersion,
            sha256: char.repeat(64),
            path: `store/web/web-${char.repeat(12)}`,
          },
          backend: {
            artifactId: `backend-${char.repeat(12)}`,
            originAppVersion: appVersion,
            sha256: char.repeat(64),
            path: `store/backend/backend-${char.repeat(12)}`,
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/nd-${"d".repeat(16)}`,
        },
      });

      await store.writeReleaseDescriptor(makeDesc("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Scenario A: 3.0.0 commits while 2.0.0 is mid-download -> 2.0.0 <= 3.0.0 MUST NOT stage or emit bundle.staged.
      onDownloadStart = async () => {
        await store.writeReleaseDescriptor(makeDesc("3.0.0", "3"));
        await store.beginPending({
          appVersion: "3.0.0",
          releaseFile: "releases/3.0.0/release.json",
          updatedAt: new Date().toISOString(),
        });
        await store.commitPending();
      };
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(stagedEvents).toEqual([]);

      // Scenario B: reset current to 1.0.0 and clear cached web module so Scenario B runs a fresh download;
      // 2.0.0 gets denylisted mid-download -> MUST NOT stage or emit bundle.staged.
      await rm(store.moduleDir("web", `web-${webPack.sha256.slice(0, 12)}`), {
        recursive: true,
        force: true,
      });
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      let denylistHookRan = false;
      onDownloadStart = async () => {
        denylistHookRan = true;
        await store.addDenylist({
          appVersion: "2.0.0",
          failedAt: new Date().toISOString(),
          stage: "healthcheck",
          reason: "rolled back while new source downloaded",
        });
      };
      await updater.check();
      expect(denylistHookRan).toBe(true);
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(stagedEvents).toEqual([]);
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses overwriting an applying version's release.json in place and clears staged state on discard", async () => {
    const home = await makeTempDir("linger-bundle-applying-overwrite-");
    const work = await makeTempDir("linger-bundle-applying-overwrite-work-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const webDir = path.join(work, "web-b");
    const backendDir = path.join(work, "backend-b");
    const ndDir = path.join(work, "nd-b");
    await mkdir(webDir, { recursive: true });
    await mkdir(backendDir, { recursive: true });
    await mkdir(ndDir, { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<h1>content-B</h1>");
    await writeFile(path.join(backendDir, "server.js"), "console.log('B')");
    await writeFile(path.join(ndDir, "native.node"), "nd-b");

    const webPack = await packDeterministicTarZst(webDir, work, "web");
    const backendPack = await packDeterministicTarZst(
      backendDir,
      work,
      "backend",
    );
    const ndPack = await packDeterministicTarZst(
      ndDir,
      work,
      "node-native-deps",
    );
    const webBytes = await readFile(webPack.filePath);
    const backendBytes = await readFile(backendPack.filePath);
    const ndBytes = await readFile(ndPack.filePath);

    const nativeDepsHash = `sha256:${"e".repeat(64)}`;
    const manifestB: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-2.0.0-b",
      appVersion: "2.0.0",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.3.0",
        minNativeDepsHash: nativeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "2.0.0",
          inputHash: webPack.sha256,
          artifact: {
            artifactId: `web-${webPack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web-b.tar.zst",
            sha256: webPack.sha256,
            size: webBytes.length,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: backendPack.sha256,
          nativeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${backendPack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend-b.tar.zst",
              sha256: backendPack.sha256,
              size: backendBytes.length,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: ndPack.sha256,
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"e".repeat(16)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd-b.tar.zst",
              sha256: ndPack.sha256,
              size: ndBytes.length,
            },
          },
        },
      },
    };
    const signedB = makeSignedPayload(manifestB, privateKey);

    let applyingVersion: string | undefined;
    let onWebDownload: (() => void) | undefined;
    const store = new BundleStoreModule({
      home,
      target: "darwin-arm64",
      getApplyingVersion: () => applyingVersion,
    });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      autoCheckUpdates: false,
      installId: "applying-overwrite-test",
    });
    const bus = new EventBus();
    const stagedEvents: string[] = [];
    bus.on("bundle.staged", (version) => stagedEvents.push(version));

    const updater = new BundleUpdaterModule({
      shellVersion: "0.3.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      getApplyingVersion: () => applyingVersion,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("app-manifest.json")) {
          return new Response(new Uint8Array(signedB.bytes), {
            status: 200,
          });
        }
        if (url.endsWith("app-manifest.json.sig")) {
          return new Response(signedB.sig, { status: 200 });
        }
        if (url.endsWith("web-b.tar.zst")) {
          onWebDownload?.();
          return new Response(new Uint8Array(webBytes), { status: 200 });
        }
        if (url.endsWith("backend-b.tar.zst")) {
          return new Response(new Uint8Array(backendBytes), { status: 200 });
        }
        return new Response(new Uint8Array(ndBytes), { status: 200 });
      },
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
        updater,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor({
        schema: 1,
        appVersion: "1.0.0",
        channel: "stable",
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed",
        compat: manifestB.compat,
        modules: {
          web: {
            artifactId: "web-111111111111",
            originAppVersion: "1.0.0",
            sha256: "1".repeat(64),
            path: "store/web/web-111111111111",
          },
          backend: {
            artifactId: "backend-111111111111",
            originAppVersion: "1.0.0",
            sha256: "1".repeat(64),
            path: "store/backend/backend-111111111111",
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/nd-${"e".repeat(16)}`,
        },
      });
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Seed 2.0.0 content A on disk.
      await store.writeReleaseDescriptor({
        schema: 1,
        appVersion: "2.0.0",
        channel: "stable",
        installedAt: "2026-12-19T00:00:00Z",
        source: "incremental-update",
        compat: manifestB.compat,
        modules: {
          web: {
            artifactId: "web-aaaaaaaaaaaa",
            originAppVersion: "2.0.0",
            sha256: "a".repeat(64),
            path: "store/web/web-aaaaaaaaaaaa",
          },
          backend: {
            artifactId: "backend-aaaaaaaaaaaa",
            originAppVersion: "2.0.0",
            sha256: "a".repeat(64),
            path: "store/backend/backend-aaaaaaaaaaaa",
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/nd-${"e".repeat(16)}`,
        },
      });
      const release2Path = path.join(home, "releases", "2.0.0", "release.json");
      const rawA = await readFile(release2Path, "utf8");

      // 1. 2.0.0 enters applying MID-DOWNLOAD of content B -> release.json stays byte-identical to A and updater aborts cleanly to idle.
      onWebDownload = () => {
        applyingVersion = "2.0.0";
      };
      await updater.check();
      expect(await readFile(release2Path, "utf8")).toBe(rawA);
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(stagedEvents).toEqual([]);

      // 2. Once 2.0.0 is no longer applying, staging succeeds -> release.staged_discarded clears staged state cleanly.
      applyingVersion = undefined;
      onWebDownload = undefined;
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "staged",
        version: "2.0.0",
      });
      // Non-matching version leaves staged intact.
      updater.clearStagedState("1.9.0");
      expect(updater.state()).toMatchObject({
        kind: "staged",
        version: "2.0.0",
      });
      // Matching version via bus event clears staged cleanly to idle.
      bus.emit("release.staged_discarded", "2.0.0", "denylisted");
      expect(updater.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });
});
