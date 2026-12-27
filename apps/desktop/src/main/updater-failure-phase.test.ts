import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import { stubModule, testHost } from "./test-support.js";
import { UpdaterModule } from "./updater.js";

const PACKAGE = Buffer.from("package-v080");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("UpdaterModule failure phase classification", () => {
  it("emits phase: 'check' without a version when 0.7.0 fails manifest check, stays idle when 0.7.0 is already latest, and sets phase: 'download' with version only after finding a newer release", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "linger-updater-phase-"));
    tempDirs.push(root);
    const bundle = path.join(root, "Applications", "LingerX.app");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(path.join(bundle, "version"), "0.7.0");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const buildSignedManifest = (version: string) => {
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version,
          packages: {
            "darwin-arm64": {
              file: `LingerX-${version}-macos-arm64.app.tar.gz`,
              sha256: createHash("sha256").update(PACKAGE).digest("hex"),
              size: PACKAGE.length,
            },
          },
        }),
      );
      const sig = Buffer.from(
        sign(null, manifest, privateKey).toString("base64"),
      );
      return { manifest, sig };
    };
    const manifest070 = buildSignedManifest("0.7.0");
    const manifest080 = buildSignedManifest("0.8.0");
    let mode: "restricted-ip" | "up-to-date" | "download-fail" =
      "restricted-ip";

    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.7.0",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: path.join(root, "updates"),
      logDirectory: path.join(root, "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      publicKey: publicKeyPem,
      checkDelayMs: 60 * 60_000,
      idleDebounceMs: 0,
      downloadMaxAttempts: 1,
      downloadRetryDelayMs: 0,
      fetch: async (url) => {
        if (mode === "restricted-ip") {
          throw new Error(
            "Refusing direct update connection to restricted IP address",
          );
        }
        const active = mode === "up-to-date" ? manifest070 : manifest080;
        if (url.pathname.endsWith("/latest/download/manifest.json")) {
          return new Response(new Uint8Array(active.manifest));
        }
        if (url.pathname.endsWith("/latest/download/manifest.json.sig")) {
          return new Response(new Uint8Array(active.sig));
        }
        if (url.pathname.endsWith(".tar.gz")) {
          return new Response("forbidden", { status: 403 });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const host = testHost([stubModule("Config"), runtime, updater], {
      autoInstallUpdatesWhenIdle: false,
      updateChannel: "latest",
    });
    await host.start();

    try {
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "failed",
        error:
          "Error: Refusing direct update connection to restricted IP address",
        phase: "check",
        errorKind: "network",
        errorCode: "unknown",
      });

      mode = "up-to-date";
      await updater.check();
      expect(updater.state()).toEqual({ kind: "idle" });

      mode = "download-fail";
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "failed",
        error: expect.stringContaining("returned 403"),
        phase: "download",
        version: "0.8.0",
        errorKind: "http",
        errorCode: "server",
        bytesTotal: PACKAGE.length,
        attempts: 1,
      });
    } finally {
      await host.stop("quit");
    }
  });
});
