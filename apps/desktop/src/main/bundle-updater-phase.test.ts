import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import type { AppManifestV3 } from "./update-manifest.js";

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

describe("BundleUpdaterModule failure phases and shellVersion floor", () => {
  it("reports phase: 'check' on manifest errors, refuses <= shellVersion when current.json is stale or < shellVersion when unseeded, and sets phase: 'download' with version on artifact errors", async () => {
    const home = await makeTempDir("linger-bundle-v070-guard-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const dummyRef = {
      artifactId: "web-070",
      format: "tar.zst" as const,
      url: "https://cdn.example.com/linger/bundles/web/web-070.tar.zst",
      sha256: "a".repeat(64),
      size: 16,
    };
    const mkManifest = (appVersion: string): AppManifestV3 => ({
      schema: 3,
      channel: "canary",
      releaseId: `rel-${appVersion}`,
      appVersion,
      publishedAt: "2026-12-14T10:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.7.0",
        minNativeDepsHash: `sha256:${"b".repeat(64)}`,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: appVersion,
          inputHash: "1".repeat(64),
          artifact: dummyRef,
        },
        backend: {
          arch: "per-target",
          originAppVersion: appVersion,
          inputHash: "2".repeat(64),
          nativeDepsHash: `sha256:${"b".repeat(64)}`,
          targets: { "darwin-arm64": dummyRef },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: appVersion,
          inputHash: "3".repeat(64),
          nativeDepsHash: `sha256:${"b".repeat(64)}`,
          targets: { "darwin-arm64": dummyRef },
        },
      },
    });
    const signed060 = makeSignedPayload(mkManifest("0.6.0"), privateKey);
    const signed070 = makeSignedPayload(mkManifest("0.7.0"), privateKey);
    const signed071 = makeSignedPayload(mkManifest("0.7.1"), privateKey);

    let mode:
      | "check-fail"
      | "older-unseeded"
      | "same-stale-current"
      | "download-fail" = "check-fail";
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "latest",
      installId: "v070-guard-test",
    });
    const updater = new BundleUpdaterModule({
      shellVersion: "0.7.0",
      target: "darwin-arm64",
      enabled: true,
      checkDelayMs: 60 * 60_000,
      downloadRetryCount: 1,
      downloadRetryDelayMs: 0,
      publicKey: publicPem,
      fetch: async (input) => {
        const url =
          input instanceof URL
            ? input.toString()
            : typeof input === "string"
              ? input
              : input.url;
        if (mode === "check-fail") {
          throw new Error(
            "Refusing direct update connection to restricted IP address",
          );
        }
        const active =
          mode === "older-unseeded"
            ? signed060
            : mode === "same-stale-current"
              ? signed070
              : signed071;
        if (url.endsWith("app-manifest.json")) {
          return new Response(new Uint8Array(active.bytes), { status: 200 });
        }
        if (url.endsWith("app-manifest.json.sig")) {
          return new Response(active.sig, { status: 200 });
        }
        return new Response("upstream error", { status: 503 });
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
    try {
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "failed",
        error: "Refusing direct update connection to restricted IP address",
        phase: "check",
        errorKind: "network",
        errorCode: "unknown",
      });

      // Even without current.json, never downgrade below shellVersion 0.7.0.
      mode = "older-unseeded";
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });

      // When current.json is stale (0.6.0) after a Shell upgrade to 0.7.0,
      // manifest appVersion 0.7.0 <= shellVersion must stay idle.
      await store.beginPending({
        appVersion: "0.6.0",
        releaseFile: "releases/0.6.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      mode = "same-stale-current";
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });

      // Newer 0.7.1 manifest failing during bundle download reports phase: 'download' + version.
      mode = "download-fail";
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        error: expect.stringContaining("503"),
        phase: "download",
        version: "0.7.1",
        errorKind: "network",
      });
    } finally {
      await host.stop("quit");
    }
  });
});
