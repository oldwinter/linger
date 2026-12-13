import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { BundleStoreModule } from "./bundle-store.js";
import { BundleUpdaterModule } from "./bundle-updater.js";
import { DriverUpdater } from "./driver-updater.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus } from "./modules.js";
import { ReleaseOrchestratorModule } from "./release-orchestrator.js";
import { silentLog, stubModule, testHost } from "./test-support.js";
import {
  pruneStaleToolArtifacts,
  readDistributionArtifactKeys,
} from "./tool-prune.js";
import { updateFetch } from "./update-fetch.js";
import {
  archivePackageFor,
  compareVersions,
  isAllowedUpdateFeedUrl,
  isRestrictedNetworkHost,
  packageFor,
  resolveArtifactUrl,
  verifyAppManifestV3,
  verifyManifest,
} from "./update-manifest.js";
import {
  parseCodesignDetails,
  UpdateError,
  UpdaterModule,
  validateTarListing,
  verifyMacAppBundleSignature,
} from "./updater.js";
import {
  createV2DatabaseBackupHooks,
  resolveDatabaseConnection,
} from "./v2-db-backup.js";
import {
  appendRollbackHistory,
  readRollbackHistory,
  rollbackHistoryPath,
  type RollbackHistoryEntry,
} from "./v2-rollback-history.js";

async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-upd-"));
  try {
    return await fn(dir);
  } finally {
    // Reopen any sealed read-only trees before removal.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      const reopen = (p: string): void => {
        try {
          chmodSync(p, 0o700);
        } catch {
          // ignore
        }
        try {
          for (const e of readdirSync(p, { withFileTypes: true })) {
            if (e.isSymbolicLink()) continue;
            const child = path.join(p, e.name);
            if (e.isDirectory()) reopen(child);
            else {
              try {
                chmodSync(child, 0o600);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore
        }
      };
      reopen(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const TEST_KEYS = generateKeyPairSync("ed25519");
const TEST_PUB_PEM = TEST_KEYS.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();

function signManifest(obj: unknown): { bytes: Buffer; sig: string } {
  const bytes = Buffer.from(JSON.stringify(obj), "utf8");
  const sig = cryptoSign(null, bytes, TEST_KEYS.privateKey).toString("base64");
  return { bytes, sig };
}

function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeHex64(seed: number): string {
  return createHash("sha256").update(`seed-${seed}`).digest("hex");
}

function makeReleaseDescriptor(
  version: string,
  webHash: string,
  backendHash: string,
  nodeDepsId = "nd-1111111111111111",
): LocalReleaseDescriptor {
  return {
    schema: 1,
    appVersion: version,
    channel: "stable",
    installedAt: new Date().toISOString(),
    source: "incremental-update",
    compat: {
      minShellVersion: "0.1.0",
      minNativeDepsHash: "sha256:1111111111111111",
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 1,
      rollbackSafe: true,
    },
    infra: {
      node: "infra/node/current",
      postgres: "infra/postgres/current",
      voiceTools: "infra/voice-tools/current",
      nodeDeps: `infra/node-deps/${nodeDepsId}`,
    },
    modules: {
      web: {
        artifactId: `web-${version}`,
        originAppVersion: version,
        sha256: webHash,
        path: `store/web/web-${version}`,
        source: "store",
      },
      backend: {
        artifactId: `backend-${version}`,
        originAppVersion: version,
        sha256: backendHash,
        path: `store/backend/backend-${version}`,
        source: "store",
      },
    },
  };
}

describe("update-manifest SSRF, version total preorder, filenames, credentials, and Ed25519 verification [470eed7f0, bc2ef786b]", () => {
  it("classifies private/loopback/IMDS/CGNAT/ULA/link-local/mapped-IPv6 hosts as restricted", () => {
    const restrictedHostArb = fc.oneof(
      fc.constantFrom(
        "localhost",
        "sub.localhost",
        "127.0.0.1",
        "0.0.0.0",
        "::1",
        "::",
        "[::1]",
        "fd00:ec2::254",
        "169.254.169.254",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::ffff:a9fe:a9fe",
        "::ffff:10.0.0.1",
      ),
      fc.integer({ min: 0, max: 255 }).map((x) => `10.0.0.${x}`),
      fc.integer({ min: 16, max: 31 }).map((b) => `172.${b}.1.1`),
      fc.integer({ min: 0, max: 255 }).map((x) => `192.168.${x}.1`),
      fc.integer({ min: 64, max: 127 }).map((b) => `100.${b}.0.1`),
      fc
        .integer({ min: 0xfe80, max: 0xfebf })
        .map((h) => `${h.toString(16)}::1`),
      fc
        .integer({ min: 0xfc00, max: 0xfdff })
        .map((h) => `${h.toString(16)}::1`),
    );

    fc.assert(
      fc.property(restrictedHostArb, (host) => {
        expect(isRestrictedNetworkHost(host)).toBe(true);
      }),
      { numRuns: 100 },
    );

    // Public hosts are not restricted.
    fc.assert(
      fc.property(
        fc.constantFrom(
          "github.com",
          "8.8.8.8",
          "1.1.1.1",
          "2606:4700:4700::1111",
        ),
        (pub) => {
          expect(isRestrictedNetworkHost(pub)).toBe(false);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("orders versions as a strict total preorder without BigInt overflow", () => {
    const bigNumArb = fc.oneof(
      fc.integer({ min: 0, max: 50 }).map(String),
      fc
        .bigInt({ min: 0n, max: 999999999999999999999999n })
        .map((n) => n.toString()),
    );
    const versionArb = fc
      .tuple(
        bigNumArb,
        bigNumArb,
        bigNumArb,
        fc.option(
          fc.constantFrom("alpha.1", "alpha.2", "beta.1", "rc.1", "rc.10"),
          { nil: undefined },
        ),
      )
      .map(([maj, min, pat, pre]) =>
        pre ? `${maj}.${min}.${pat}-${pre}` : `${maj}.${min}.${pat}`,
      );

    fc.assert(
      fc.property(versionArb, versionArb, versionArb, (a, b, c) => {
        // Reflexivity
        expect(compareVersions(a, a)).toBe(0);
        // Antisymmetry
        const ab = Math.sign(compareVersions(a, b));
        const ba = Math.sign(compareVersions(b, a));
        expect(ab).toBe(-ba);
        // Transitivity
        const bc = Math.sign(compareVersions(b, c));
        const ac = Math.sign(compareVersions(a, c));
        if (ab <= 0 && bc <= 0) {
          expect(ac).toBeLessThanOrEqual(0);
        }
        if (ab >= 0 && bc >= 0) {
          expect(ac).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("rejects '.'/'..' filenames, credentialed URLs, non-canonical Ed25519 sigs, traversal artifact URLs, and prototype keys", () => {
    // isAllowedUpdateFeedUrl rejects userinfo credentials.
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,8}$/u),
        fc.stringMatching(/^[a-z0-9]{1,8}$/u),
        fc.boolean(),
        (user, pass, allowLoopback) => {
          expect(
            isAllowedUpdateFeedUrl(
              new URL(`https://${user}:${pass}@github.com/org/repo`),
              { allowLoopback },
            ),
          ).toBe(false);
          expect(
            isAllowedUpdateFeedUrl(new URL("https://github.com/org/repo"), {
              allowLoopback,
            }),
          ).toBe(true);
          expect(
            isAllowedUpdateFeedUrl(new URL("http://127.0.0.1:8080/feed"), {
              allowLoopback,
            }),
          ).toBe(allowLoopback);
        },
      ),
      { numRuns: 60 },
    );

    // resolveArtifactUrl blocks non-https, credentials, traversal, leading '/', and '\\'.
    const badArtifactArb = fc.constantFrom(
      "http://cdn.example/a.tar.zst",
      "https://user:pass@cdn.example/a.tar.zst",
      "/etc/passwd",
      "bundles/../secret",
      "bundles\\evil",
      "file:///tmp/a",
      "javascript:alert(1)",
    );
    fc.assert(
      fc.property(badArtifactArb, (bad) => {
        expect(() =>
          resolveArtifactUrl("https://cdn.example/releases", bad),
        ).toThrow();
      }),
      { numRuns: 30 },
    );

    // verifyManifest rejects '.', '..', slashes, prototype keys, and non-canonical signatures.
    const validSha = makeHex64(1);
    const badFiles = [".", "..", "a/b.tar.gz", "a\\b.tar.gz", ""];
    for (const badFile of badFiles) {
      const { bytes, sig } = signManifest({
        schema: 2,
        version: "1.2.3",
        packages: {
          "darwin-arm64": { file: badFile, sha256: validSha, size: 100 },
        },
      });
      expect(() => verifyManifest(bytes, sig, TEST_PUB_PEM)).toThrow();
    }

    // Prototype pollution key in signed JSON is rejected.
    const rawProto = Buffer.from(
      `{"schema":2,"version":"1.2.3","packages":{"__proto__":{"file":"app.tar.gz","sha256":"${validSha}","size":10}}}`,
      "utf8",
    );
    const protoSig = cryptoSign(null, rawProto, TEST_KEYS.privateKey).toString(
      "base64",
    );
    expect(() => verifyManifest(rawProto, protoSig, TEST_PUB_PEM)).toThrow();

    // Valid signed V2 manifest: non-canonical sig fails; canonical passes; packageFor ignores Object.prototype keys.
    const { bytes: okBytes, sig: okSig } = signManifest({
      schema: 2,
      version: "1.2.3",
      packages: {
        "darwin-arm64": { file: "Linger.tar.gz", sha256: validSha, size: 100 },
        "win32-x64-archive": {
          file: "Linger.zip",
          sha256: validSha,
          size: 200,
        },
      },
    });
    expect(() =>
      verifyManifest(okBytes, `${okSig}===`, TEST_PUB_PEM),
    ).toThrow();
    const manifest = verifyManifest(okBytes, okSig, TEST_PUB_PEM);
    expect(packageFor(manifest, "darwin", "arm64")?.file).toBe("Linger.tar.gz");
    expect(archivePackageFor(manifest, "win32", "x64")?.file).toBe(
      "Linger.zip",
    );
    expect(packageFor(manifest, "toString", "")).toBeUndefined();

    // V3 manifest rejects credentialed URLs.
    const { bytes: v3BadBytes, sig: v3BadSig } = signManifest({
      schema: 3,
      channel: "stable",
      releaseId: "r1",
      appVersion: "1.0.0",
      publishedAt: "2026-01-01T00:00:00Z",
      releaseNotesUrl: "https://u:p@example.com/notes",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.1.0",
        minNativeDepsHash: "sha256:abcd",
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 1,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "1.0.0",
          inputHash: validSha,
          artifact: {
            artifactId: "web-1",
            format: "tar.zst",
            url: "bundles/web/web-1.tar.zst",
            sha256: validSha,
            size: 10,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "1.0.0",
          inputHash: validSha,
          targets: {},
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "1.0.0",
          inputHash: validSha,
          targets: {},
        },
      },
    });
    expect(() =>
      verifyAppManifestV3(v3BadBytes, v3BadSig, TEST_PUB_PEM),
    ).toThrow();
  });
});

describe("updateFetch redirect cap, protocol downgrade, credentials, and abort [470eed7f0, bc2ef786b]", () => {
  it("rejects credentials, unsupported schemes, aborted signals, HTTPS downgrades, and >20 redirects", async () => {
    // Immediate rejections for bad URLs or pre-aborted signals.
    await expect(
      updateFetch(new URL("https://user:pass@example.com/manifest.json")),
    ).rejects.toThrow(/credentials/iu);
    await expect(updateFetch(new URL("file:///etc/passwd"))).rejects.toThrow(
      /Unsupported protocol/iu,
    );

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      updateFetch(new URL("http://127.0.0.1:1/x"), { signal: aborted.signal }),
    ).rejects.toThrow();

    // Real local HTTP server generating redirect chains of length 0..25 or credentialed/downgrade targets.
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/cred") {
        res.writeHead(302, { location: "http://user:pass@127.0.0.1/final" });
        res.end();
        return;
      }
      const match = /^\/hop\/(\d+)$/u.exec(u.pathname);
      if (match) {
        const rem = Number(match[1]);
        if (rem > 0) {
          res.writeHead(302, { location: `/hop/${rem - 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const local = { allowLocal: true };
    try {
      await expect(updateFetch(new URL(`${base}/cred`), local)).rejects.toThrow(
        /credentials/iu,
      );
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 0, max: 24 }), async (hops) => {
          const target = new URL(`${base}/hop/${hops}`);
          if (hops <= 20) {
            const resp = await updateFetch(target, local);
            expect(resp.status).toBe(200);
            expect(await resp.text()).toBe("ok");
          } else {
            await expect(updateFetch(target, local)).rejects.toThrow(
              /redirected too many times/iu,
            );
          }
        }),
        { numRuns: 15 },
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("Updater tar listing validation and macOS codesign parsing/verification [470eed7f0, bc2ef786b, 9b702999b]", () => {
  it("rejects traversal, absolute/drive paths, SUID/SGID, unsupported types, symlink escapes, and >40-hop cycles in validateTarListing", () => {
    const dest = "/tmp/stage-dest";
    const segArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}$/u);

    // Valid BSD and GNU tar listings strictly inside destinationDir pass.
    fc.assert(
      fc.property(segArb, segArb, (dir, file) => {
        const bsd = [
          `drwxr-xr-x  0 root   wheel       0 Jan  1 00:00 ${dir}/`,
          `-rw-r--r--  0 root   wheel      12 Jan  1 00:00 ${dir}/${file}.txt`,
          `lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 ${dir}/link -> ${file}.txt`,
        ].join("\n");
        expect(() => validateTarListing(bsd, dest)).not.toThrow();

        const gnu = [
          `drwxr-xr-x root/wheel 0 2026-01-01 00:00 ${dir}/`,
          `-rw-r--r-- root/wheel 12 2026-01-01 00:00 ${dir}/${file}.txt`,
          `hrw-r--r-- root/wheel 0 2026-01-01 00:00 ${dir}/hard link to ${dir}/${file}.txt`,
        ].join("\n");
        expect(() => validateTarListing(gnu, dest)).not.toThrow();
      }),
      { numRuns: 60 },
    );

    // Every unsafe tar entry throws UpdateError.
    const unsafeTarArb = fc.constantFrom(
      "crw-r--r--  0 root   wheel       0 Jan  1 00:00 devnull",
      "prw-r--r--  0 root   wheel       0 Jan  1 00:00 myfifo",
      "-rwsr-xr-x  0 root   wheel      12 Jan  1 00:00 app/suid",
      "-rwxr-sr-x  0 root   wheel      12 Jan  1 00:00 app/sgid",
      "-rw-r--r--  0 root   wheel      12 Jan  1 00:00 /etc/passwd",
      "-rw-r--r--  0 root   wheel      12 Jan  1 00:00 C:/Windows/win.ini",
      "-rw-r--r--  0 root   wheel      12 Jan  1 00:00 app/../../escape",
      "-rw-r--r--  0 root   wheel      12 Jan  1 00:00 app/bad\x00file",
      "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 app/link -> /etc/passwd",
      "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 app/link -> ../../outside",
      "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 a -> b -> c",
      // 2-hop chained symlink escape
      [
        "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 a/b -> ..",
        "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 a/c -> b/../outside",
      ].join("\n"),
      // Symlink cycle (>40 hops)
      [
        "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 x -> y",
        "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 y -> x",
      ].join("\n"),
      // Entry traversing through declared symlink
      [
        "lrwxr-xr-x  0 root   wheel       0 Jan  1 00:00 sub -> other",
        "-rw-r--r--  0 root   wheel      12 Jan  1 00:00 sub/file.txt",
      ].join("\n"),
    );

    fc.assert(
      fc.property(unsafeTarArb, (listing) => {
        expect(() => validateTarListing(listing, dest)).toThrow(UpdateError);
      }),
      { numRuns: 40 },
    );
  });

  it("parses codesign details across LF/CRLF and rejects Team ID, authority, identifier, and ad-hoc downgrades", async () => {
    const idArb = fc.stringMatching(/^[A-Z0-9]{8,10}$/u);
    const authArb = fc.stringMatching(/^Developer ID [A-Za-z0-9 ]{3,16}$/u);

    await fc.assert(
      fc.asyncProperty(
        idArb,
        idArb,
        authArb,
        fc.constantFrom("\n", "\r\n"),
        async (teamA, teamB, auth, eol) => {
          const rawRunning = [
            "Executable=/Applications/Linger.app/Contents/MacOS/Linger",
            "Identifier=ai.linger.desktop",
            `Authority=${auth}`,
            "Authority=Apple Root CA",
            `TeamIdentifier=${teamA}`,
          ].join(eol);
          const parsed = parseCodesignDetails(rawRunning);
          expect(parsed.teamIdentifier).toBe(teamA);
          expect(parsed.authorities).toEqual([auth.trim(), "Apple Root CA"]);
          expect(parsed.identifier).toBe("ai.linger.desktop");
          expect(parsed.adhoc).toBe(false);

          expect(
            parseCodesignDetails("TeamIdentifier=not set\nSignature=adhoc"),
          ).toEqual({
            teamIdentifier: undefined,
            authorities: [],
            identifier: undefined,
            adhoc: true,
          });

          // Matching signature passes and always forwards '--' before paths.
          const seenArgs: (readonly string[])[] = [];
          await verifyMacAppBundleSignature(
            "/tmp/staged.app",
            "/tmp/run.app",
            async (args) => {
              seenArgs.push(args);
              return { stdout: "", stderr: rawRunning };
            },
          );
          for (const a of seenArgs) {
            expect(a).toContain("--");
          }

          // Ad-hoc downgrade is rejected.
          await expect(
            verifyMacAppBundleSignature(
              "/tmp/staged.app",
              "/tmp/run.app",
              async (args) => {
                if (args.includes("/tmp/staged.app") && args.includes("-dvv")) {
                  return {
                    stdout: "",
                    stderr: `${rawRunning}${eol}Signature=adhoc`,
                  };
                }
                return { stdout: "", stderr: rawRunning };
              },
            ),
          ).rejects.toThrow(UpdateError);

          // Team ID mismatch is rejected.
          if (teamA !== teamB) {
            await expect(
              verifyMacAppBundleSignature(
                "/tmp/staged.app",
                "/tmp/run.app",
                async (args) => {
                  if (
                    args.includes("/tmp/staged.app") &&
                    args.includes("-dvv")
                  ) {
                    return {
                      stdout: "",
                      stderr: rawRunning.replace(teamA, teamB),
                    };
                  }
                  return { stdout: "", stderr: rawRunning };
                },
              ),
            ).rejects.toThrow(UpdateError);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("rejects macOS staged bundle symlink escapes, loops, invalid CFBundleExecutable, and post-staging file tampering [9b702999b]", async () => {
    const mutationArb = fc.constantFrom(
      "symlink_escape",
      "symlink_loop",
      "bad_cfbundle_exec",
      "tamper_after_stage",
      "extra_file_after_stage",
    );
    const versionArb = fc.integer({ min: 1, max: 50 }).map((n) => `1.${n}.0`);

    await fc.assert(
      fc.asyncProperty(mutationArb, versionArb, async (mutation, nextVer) => {
        if (
          process.platform === "win32" &&
          (mutation === "symlink_escape" || mutation === "symlink_loop")
        ) {
          return;
        }
        await withTempDirAsync(async (root) => {
          const appsDir = path.join(root, "Applications");
          const bundle = path.join(appsDir, "LingerX.app");
          mkdirSync(bundle, { recursive: true });
          writeFileSync(path.join(bundle, "version"), "0.1.0");
          const downloads = path.join(root, "updates");
          const logs = path.join(root, "logs");

          const pkgBytes = Buffer.from(`pkg-${nextVer}`);
          const pkgSha = createHash("sha256").update(pkgBytes).digest("hex");
          const fileName = `LingerX-${nextVer}-macos-arm64.app.tar.gz`;
          const { bytes: mBytes, sig: mSig } = signManifest({
            schema: 2,
            version: nextVer,
            packages: {
              "darwin-arm64": {
                file: fileName,
                sha256: pkgSha,
                size: pkgBytes.length,
              },
            },
          });

          const feed = "https://github.com/oldwinter/linger/releases";
          const fetchStub: typeof fetch = async (input) => {
            const u = requestUrl(input);
            if (u.endsWith("/manifest.json")) {
              return new Response(new Uint8Array(mBytes), { status: 200 });
            }
            if (u.endsWith("/manifest.json.sig")) {
              return new Response(mSig, { status: 200 });
            }
            if (u.endsWith(`/${fileName}`)) {
              return new Response(new Uint8Array(pkgBytes), { status: 200 });
            }
            return new Response("missing", { status: 404 });
          };

          let restarts = 0;
          const updater = new UpdaterModule({
            version: "0.1.0",
            platform: "darwin",
            arch: "arm64",
            install: { kind: "app-bundle", appBundle: bundle },
            downloadDirectory: downloads,
            logDirectory: logs,
            restart: async () => {
              restarts += 1;
            },
            quit: async () => {},
            openExternal: async () => {},
            fetch: fetchStub,
            publicKey: TEST_PUB_PEM,
            checkDelayMs: 60 * 60_000,
            verifyMacAppSignature: async () => {},
            extract: async (_archive, directory) => {
              const app = path.join(directory, "LingerX.app");
              mkdirSync(path.join(app, "Contents", "MacOS"), {
                recursive: true,
              });
              const execName =
                mutation === "bad_cfbundle_exec" ? "../evil" : "LingerX";
              writeFileSync(
                path.join(app, "Contents", "Info.plist"),
                `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>${execName}</string>
</dict></plist>`,
              );
              const bin = path.join(app, "Contents", "MacOS", "LingerX");
              writeFileSync(bin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
              if (process.platform !== "win32") chmodSync(bin, 0o755);
              writeFileSync(path.join(app, "version"), nextVer);

              if (mutation === "symlink_escape") {
                mkdirSync(path.join(app, "a"), { recursive: true });
                mkdirSync(path.join(app, "b"), { recursive: true });
                symlinkSync("..", path.join(app, "a", "l1"));
                symlinkSync("../a/l1/../escape", path.join(app, "b", "l2"));
              } else if (mutation === "symlink_loop") {
                symlinkSync("y", path.join(app, "x"));
                symlinkSync("x", path.join(app, "y"));
              }
            },
          });

          const runtime = {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
          };
          const host = testHost([stubModule("Config"), runtime, updater], {
            updateFeedUrl: feed,
            autoInstallUpdatesWhenIdle: false,
          });
          await host.start();
          try {
            await updater.check();
            if (
              mutation === "symlink_escape" ||
              mutation === "symlink_loop" ||
              mutation === "bad_cfbundle_exec"
            ) {
              expect(updater.state().kind).toBe("failed");
            } else {
              expect(updater.state()).toEqual({
                kind: "ready",
                version: nextVer,
              });
              const stagedApp = path.join(
                downloads,
                `.LingerX-update-${nextVer}`,
                "LingerX.app",
              );
              if (mutation === "tamper_after_stage") {
                writeFileSync(path.join(stagedApp, "version"), "TAMPERED");
              } else {
                writeFileSync(path.join(stagedApp, "injected.bin"), "evil");
              }
              await updater.install();
              expect(updater.state().kind).toBe("failed");
              expect(restarts).toBe(0);
              expect(readdirSync(bundle).includes("injected.bin")).toBe(false);
            }
          } finally {
            await host.stop("quit");
          }
        });
      }),
      { numRuns: 15 },
    );
  });
});

describe("BundleStore, BundleUpdater, DriverUpdater, and ReleaseOrchestrator invariants [470eed7f0, ad100a0b6, bc2ef786b]", () => {
  it("confines BundleStore paths, caps denylist at 200, and preserves active/retained refs during gc", async () => {
    await withTempDirAsync(async (home) => {
      const store = new BundleStoreModule({ home });
      const host = testHost([stubModule("Config"), store]);
      await host.start();
      try {
        // Unsafe artifact/nodeDeps segments are always rejected.
        const unsafeSegArb = fc.constantFrom(
          "",
          ".",
          "..",
          "../escape",
          "a/b",
          "a\\b",
          "bad\x00id",
          "C:evil",
        );
        fc.assert(
          fc.property(unsafeSegArb, (bad) => {
            expect(() => store.moduleDir("web", bad)).toThrow();
            expect(() => store.nodeDepsDir(bad)).toThrow();
          }),
          { numRuns: 20 },
        );

        // Denylist caps at 200 entries even after >200 writes.
        for (let i = 0; i < 205; i += 1) {
          await store.addDenylist({
            appVersion: `0.1.${i}`,
            failedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
            stage: "healthcheck",
            reason: `fail-${i}`,
          });
        }
        const denylist = await store.readDenylist();
        expect(denylist.entries.length).toBeLessThanOrEqual(200);

        // GC preserves current/previous referenced modules and removes stale unreferenced ones.
        const curHash = makeHex64(10);
        const curDesc = makeReleaseDescriptor(
          "1.0.0",
          curHash,
          curHash,
          "nd-active",
        );
        await store.writeReleaseDescriptor(curDesc);
        await store.beginPending({
          appVersion: "1.0.0",
          releaseFile: "releases/1.0.0/release.json",
          updatedAt: new Date().toISOString(),
        });
        await store.commitPending();

        const activeModDir = store.moduleDir("web", "web-1.0.0");
        const staleModDir = store.moduleDir("web", "web-stale-old");
        mkdirSync(activeModDir, { recursive: true });
        mkdirSync(staleModDir, { recursive: true });

        const gcRes = await store.gc({
          nowMs: Date.now() + 48 * 3600_000,
          minAgeMs: 1000,
        });
        expect(existsSync(activeModDir)).toBe(true);
        expect(gcRes.removedModules).toContain("web/web-stale-old");
        expect(existsSync(staleModDir)).toBe(false);
      } finally {
        await host.stop("quit");
      }
    });
  });

  it("throttles BundleUpdater progress emissions, resets progress on mirror retry, and blocks bad redirects/sizes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 300 }),
        fc.integer({ min: 8, max: 16 }),
        fc.integer({ min: 20, max: 60 }),
        async (progressIntervalMs, numChunks, stepMs) => {
          await withTempDirAsync(async (home) => {
            const store = new BundleStoreModule({ home });
            const bus = new EventBus();
            const feed = "https://updates.linger.example";
            const nowState = { ms: 10_000 };

            // 1) Oversized manifest (> 1 MiB) is rejected cleanly.
            const oversizeUpdater = new BundleUpdaterModule({
              shellVersion: "1.0.0",
              target: "darwin-arm64",
              publicKey: TEST_PUB_PEM,
              checkDelayMs: 60_000,
              fetch: async () =>
                new Response("x".repeat(1024 * 1024 + 128), {
                  status: 200,
                }),
            });
            const host1 = testHost(
              [stubModule("Config"), store, oversizeUpdater],
              { updateFeedUrl: feed },
              bus,
            );
            await host1.start();
            await oversizeUpdater.check();
            expect(oversizeUpdater.state().kind).toBe("failed");
            await host1.stop("quit");

            // 2) HTTPS -> HTTP redirect downgrade is rejected.
            const downgradeUpdater = new BundleUpdaterModule({
              shellVersion: "1.0.0",
              target: "darwin-arm64",
              publicKey: TEST_PUB_PEM,
              checkDelayMs: 60_000,
              fetch: async () =>
                new Response(null, {
                  status: 302,
                  headers: {
                    location: "http://evil.example/app-manifest.json",
                  },
                }),
            });
            const host2 = testHost(
              [stubModule("Config"), store, downgradeUpdater],
              { updateFeedUrl: feed },
              bus,
            );
            await host2.start();
            await downgradeUpdater.check();
            expect(downgradeUpdater.state().kind).toBe("failed");
            await host2.stop("quit");

            // 3) Throttling property: chunked download progress emits without consecutive duplicate byte counts
            //    and cleans .part files on checksum mismatch + mirror fallback.
            const chunkBytes = Buffer.from("A".repeat(numChunks * 10));
            const payloadSha = createHash("sha256")
              .update(chunkBytes)
              .digest("hex");
            const v3Manifest = {
              schema: 3,
              channel: "stable",
              releaseId: "rel-throttle",
              appVersion: "2.0.0",
              publishedAt: "2026-01-01T00:00:00Z",
              rollout: { percent: 100 },
              compat: {
                minShellVersion: "0.1.0",
                minNativeDepsHash: "sha256:1111111111111111",
                runnerGatewayProtocol: 1,
                dbSchemaEpoch: 1,
                rollbackSafe: true,
              },
              bundles: {
                web: {
                  arch: "noarch",
                  originAppVersion: "2.0.0",
                  inputHash: payloadSha,
                  artifact: {
                    artifactId: "web-2.0.0",
                    format: "tar.zst",
                    url: "bundles/web/web-2.0.0.tar.zst",
                    mirrors: [
                      "https://mirror.linger.example/web-2.0.0.tar.zst",
                    ],
                    sha256: payloadSha,
                    size: chunkBytes.length,
                  },
                },
                backend: {
                  arch: "per-target",
                  originAppVersion: "2.0.0",
                  inputHash: payloadSha,
                  targets: {
                    "darwin-arm64": {
                      artifactId: "backend-2.0.0",
                      format: "tar.zst",
                      url: "bundles/backend/backend-2.0.0.tar.zst",
                      sha256: payloadSha,
                      size: chunkBytes.length,
                    },
                  },
                },
                "node-native-deps": {
                  arch: "per-target",
                  originAppVersion: "2.0.0",
                  inputHash: payloadSha,
                  targets: {
                    "darwin-arm64": {
                      artifactId: "nd-2.0.0",
                      format: "tar.zst",
                      url: "bundles/nd/nd-2.0.0.tar.zst",
                      sha256: payloadSha,
                      size: chunkBytes.length,
                    },
                  },
                },
              },
            };
            const { bytes: mBytes, sig: mSig } = signManifest(v3Manifest);

            const emitted: { readonly at: number; readonly bytes: number }[] =
              [];
            let webPrimaryFailed = false;
            const throttleUpdater = new BundleUpdaterModule({
              shellVersion: "1.0.0",
              target: "darwin-arm64",
              publicKey: TEST_PUB_PEM,
              checkDelayMs: 60_000,
              progressEmitIntervalMs: progressIntervalMs,
              now: () => nowState.ms,
              fetch: async (input) => {
                const urlStr = requestUrl(input);
                if (urlStr.endsWith("app-manifest.json")) {
                  return new Response(new Uint8Array(mBytes), { status: 200 });
                }
                if (urlStr.endsWith("app-manifest.json.sig")) {
                  return new Response(mSig, { status: 200 });
                }
                if (urlStr.includes("bundles/web/") && !webPrimaryFailed) {
                  webPrimaryFailed = true;
                  return new Response(
                    Buffer.from("WRONG_BYTES".padEnd(chunkBytes.length, "X")),
                    { status: 200 },
                  );
                }
                let offset = 0;
                const stream = new ReadableStream<Uint8Array>({
                  pull(controller) {
                    if (offset >= chunkBytes.length) {
                      controller.close();
                      return;
                    }
                    nowState.ms += stepMs;
                    controller.enqueue(
                      chunkBytes.subarray(offset, offset + 10),
                    );
                    offset += 10;
                  },
                });
                return new Response(stream, {
                  status: 200,
                  headers: { "content-length": String(chunkBytes.length) },
                });
              },
            });

            const bus3 = new EventBus();
            bus3.on("bundle.update_changed", () => {
              const st = throttleUpdater.state();
              if (st.kind === "downloading") {
                emitted.push({ at: nowState.ms, bytes: st.bytesDownloaded });
              }
            });
            const host3 = testHost(
              [stubModule("Config"), store, throttleUpdater],
              { updateFeedUrl: feed },
              bus3,
            );
            await host3.start();
            await throttleUpdater.check();
            await host3.stop("quit");

            expect(emitted.length).toBeGreaterThanOrEqual(1);
            expect(emitted[0]!.bytes).toBe(0);
            for (let i = 1; i < emitted.length; i += 1) {
              expect(emitted[i]!.bytes).not.toBe(emitted[i - 1]!.bytes);
            }
            if (numChunks * stepMs >= progressIntervalMs * 2) {
              expect(emitted.length).toBeGreaterThanOrEqual(2);
            }
            const leftoverParts = readdirSync(store.downloadsDir).filter((f) =>
              f.endsWith(".part"),
            );
            expect(leftoverParts).toEqual([]);
          });
        },
      ),
      { numRuns: 10 },
    );
  });

  it("enforces DriverUpdater lookup byte cap, NVIDIA allowlist redirect guard, and idle-timeout cleanup", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "https://evil.example/malware.exe",
          "http://us.download.nvidia.com/downgrade.exe",
          "https://nvidia.com.evil.example/fake.exe",
        ),
        fc.constantFrom("NVIDIA GeForce RTX 4090", "NVIDIA GeForce RTX 3080"),
        async (badRedirect, gpuName) => {
          await withTempDirAsync(async (downloadDir) => {
            // 1) Oversized lookup (> 512 KiB) fails with LOOKUP_FAILED.
            const lookupOversize = new DriverUpdater({
              platform: "win32",
              arch: "x64",
              existsSync: () => false,
              env: {},
              launchExecutable: async () => {},
              openExternal: async () => {},
              directInstall: {
                downloadDirectory: downloadDir,
                detectGpuName: async () => gpuName,
                verifyAuthenticode: async () => ({ valid: true }),
                runInstaller: async () => ({ outcome: "completed" }),
                readPendingUpdate: () => undefined,
                writePendingUpdate: () => {},
                fetch: (async () =>
                  new Response("a".repeat(512 * 1024 + 64), {
                    status: 200,
                  })) as unknown as typeof fetch,
              },
            });
            await lookupOversize.startInstall({});
            await lookupOversize.waitForIdle();
            expect(lookupOversize.installState()).toEqual({
              phase: "failed",
              code: "LOOKUP_FAILED",
            });

            // 2) Redirect leaving NVIDIA allowlist fails with DOWNLOAD_FAILED and leaves zero files.
            const validLookup = JSON.stringify({
              Success: "1",
              IDS: [
                {
                  downloadInfo: {
                    IsWHQL: "1",
                    IsDC: "1",
                    Version: "566.36",
                    DownloadURL:
                      "https://us.download.nvidia.com/Windows/566.36/566.36-desktop.exe",
                  },
                },
              ],
            });
            const redirectEscape = new DriverUpdater({
              platform: "win32",
              arch: "x64",
              existsSync: () => false,
              env: {},
              launchExecutable: async () => {},
              openExternal: async () => {},
              directInstall: {
                downloadDirectory: downloadDir,
                detectGpuName: async () => gpuName,
                verifyAuthenticode: async () => ({ valid: true }),
                runInstaller: async () => ({ outcome: "completed" }),
                readPendingUpdate: () => undefined,
                writePendingUpdate: () => {},
                fetch: async (input) => {
                  if (requestUrl(input).includes("AjaxDriverService")) {
                    return new Response(validLookup, { status: 200 });
                  }
                  return new Response(null, {
                    status: 302,
                    headers: { location: badRedirect },
                  });
                },
              },
            });
            await redirectEscape.startInstall({});
            await redirectEscape.waitForIdle();
            expect(redirectEscape.installState()).toEqual({
              phase: "failed",
              code: "DOWNLOAD_FAILED",
            });
            expect(readdirSync(downloadDir)).toEqual([]);

            // 3) Stalled download stream aborts on idle timeout and cleans up partial file.
            const stalled = new DriverUpdater({
              platform: "win32",
              arch: "x64",
              existsSync: () => false,
              env: {},
              launchExecutable: async () => {},
              openExternal: async () => {},
              directInstall: {
                downloadDirectory: downloadDir,
                downloadIdleTimeoutMs: 30,
                detectGpuName: async () => gpuName,
                verifyAuthenticode: async () => ({ valid: true }),
                runInstaller: async () => ({ outcome: "completed" }),
                readPendingUpdate: () => undefined,
                writePendingUpdate: () => {},
                fetch: async (input) => {
                  if (requestUrl(input).includes("AjaxDriverService")) {
                    return new Response(validLookup, { status: 200 });
                  }
                  const hangingStream = new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                    },
                  });
                  return new Response(hangingStream, { status: 200 });
                },
              },
            });
            await stalled.startInstall({});
            await stalled.waitForIdle();
            expect(stalled.installState()).toEqual({
              phase: "failed",
              code: "DOWNLOAD_FAILED",
            });
            expect(readdirSync(downloadDir)).toEqual([]);
          });
        },
      ),
      { numRuns: 6 },
    );
  });

  it("enforces ReleaseOrchestrator monotonic staging sequence and applyStaged mutual exclusion", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 5 }), {
          minLength: 2,
          maxLength: 5,
        }),
        async (versions) => {
          await withTempDirAsync(async (home) => {
            const store = new BundleStoreModule({ home });
            const watchdog = new HealthWatchdogModule();
            let activeApplies = 0;
            let maxConcurrentApplies = 0;

            const orchestrator = new ReleaseOrchestratorModule({
              activeOperations: () => 0,
              restartServices: async () => {
                activeApplies += 1;
                maxConcurrentApplies = Math.max(
                  maxConcurrentApplies,
                  activeApplies,
                );
                await new Promise((r) => setTimeout(r, 5));
                activeApplies -= 1;
              },
              buildHealthProbes: () => [],
              completePauseMs: 0,
              healthGateTimeoutMs: 500,
              healthGateIntervalMs: 5,
              observationWindowMs: 0,
            });
            const host = testHost(
              [stubModule("Config"), store, watchdog, orchestrator],
              { autoInstallUpdatesWhenIdle: false },
            );
            await host.start();
            try {
              for (const v of new Set(versions)) {
                const h = makeHex64(v);
                await store.writeReleaseDescriptor(
                  makeReleaseDescriptor(`1.0.${v}`, h, h),
                );
              }
              // Concurrent onBundleStaged calls: last call wins via monotonic #stagingSeq.
              await Promise.all(
                versions.map((v) => orchestrator.onBundleStaged(`1.0.${v}`)),
              );
              const lastVer = `1.0.${versions[versions.length - 1]!}`;
              const st = orchestrator.state();
              expect(st.kind).toBe("ready");
              if (st.kind === "ready") {
                expect(st.version).toBe(lastVer);
              }

              // Concurrent applyStaged calls share one single-flight run (mutual exclusion).
              const results = await Promise.all([
                orchestrator.applyStaged(),
                orchestrator.applyStaged(),
                orchestrator.applyStaged(),
              ]);
              expect(maxConcurrentApplies).toBe(1);
              expect(results.every((r) => r === true)).toBe(true);
            } finally {
              await host.stop("quit");
            }
          });
        },
      ),
      { numRuns: 6 },
    );
  });
});

describe("V2 DB backup, rollback history, and stale tool artifact pruning [bc2ef786b, 9b702999b]", () => {
  it("validates postgres URLs, instanceName safety, backup path confinement, and PG env sanitization", async () => {
    await withTempDirAsync(async (home) => {
      // Non-postgres URLs are always rejected.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(
            "http://127.0.0.1:5432/db",
            "mysql://user:pass@127.0.0.1/db",
            "file:///tmp/db",
          ),
          async (badUrl) => {
            await expect(
              resolveDatabaseConnection({
                home,
                env: { TEAMHUB_DATABASE_URL: badUrl },
              }),
            ).rejects.toThrow(/Unsupported TEAMHUB_DATABASE_URL protocol/iu);
          },
        ),
        { numRuns: 6 },
      );

      // Unsafe instanceName strings are always rejected.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("..", ".", "../escape", "a/b", "a\\b", "bad\x00inst"),
          async (badInst) => {
            await expect(
              resolveDatabaseConnection({
                home,
                instanceName: badInst,
                env: {},
              }),
            ).rejects.toThrow(/Invalid instance name/iu);
          },
        ),
        { numRuns: 10 },
      );

      // Valid postgres URL extracts password out of args into DatabaseConnectionConfig.password.
      const conn = await resolveDatabaseConnection({
        home,
        env: {
          TEAMHUB_DATABASE_URL:
            "postgresql://alice:s3cr3t@127.0.0.1:5432/lingerdb",
        },
      });
      expect(conn).toBeDefined();
      expect(conn?.password).toBe("s3cr3t");
      expect(conn?.args.join(" ")).not.toContain("s3cr3t");

      // Backup hooks strip dangerous loader/secret env vars and reject escaping restore paths.
      const seenEnvs: NodeJS.ProcessEnv[] = [];
      const hooks = createV2DatabaseBackupHooks({
        getHome: () => home,
        log: silentLog,
        env: {
          TEAMHUB_DATABASE_URL:
            "postgresql://alice:s3cr3t@127.0.0.1:5432/lingerdb",
          LD_PRELOAD: "/evil.so",
          DYLD_INSERT_LIBRARIES: "/evil.dylib",
          NODE_OPTIONS: "--require /evil.js",
          LINGER_COMPUTER_TOKEN: "tok_secret",
        },
        exec: async (_file, args, opts) => {
          seenEnvs.push(opts.env);
          const fIdx = args.indexOf("--file");
          if (fIdx >= 0 && args[fIdx + 1]) {
            writeFileSync(args[fIdx + 1]!, "PGDMP-dummy");
          }
          return { stdout: "", stderr: "" };
        },
      });
      const relBackup = await hooks.backupDatabase("1.2.3");
      expect(relBackup).toBeDefined();
      expect(relBackup!.startsWith("instances/desktop/backups/")).toBe(true);
      expect(seenEnvs[0]!.LD_PRELOAD).toBeUndefined();
      expect(seenEnvs[0]!.DYLD_INSERT_LIBRARIES).toBeUndefined();
      expect(seenEnvs[0]!.NODE_OPTIONS).toBeUndefined();
      expect(seenEnvs[0]!.LINGER_COMPUTER_TOKEN).toBeUndefined();
      expect(seenEnvs[0]!.TEAMHUB_DATABASE_URL).toBeUndefined();

      // Restoring escaping path outside instances/desktop/backups is rejected.
      await expect(hooks.restoreDatabase("../../etc/passwd")).rejects.toThrow();
    });
  });

  it("clamps rollback history limits, filters corrupt/proto lines, redacts secrets, serializes concurrent appends, and rejects symlinks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 10 }),
        fc.stringMatching(/^[A-Za-z0-9]{16,24}$/u),
        fc.oneof(
          fc.integer({ min: -10, max: 0 }),
          fc.constant(Number.NaN),
          fc.integer({ min: 1, max: 15 }),
        ),
        async (count, secret, limit) => {
          await withTempDirAsync(async (home) => {
            const makeEntry = (i: number): RollbackHistoryEntry => ({
              timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
              failedVersion: `1.0.${i}`,
              restoredVersion: "1.0.0",
              stage: "healthcheck",
              changedModules: ["backend"],
              failedServices: ["teamhub"],
              reason: `Failed with Bearer ${secret}`,
              serviceLogTails: {
                teamhub: `token=sk-${secret}`,
                ...JSON.parse('{"__proto__":"evil","constructor":"evil"}'),
              },
              rollbackSafe: true,
              dbRestored: false,
              manualRecoveryRequired: false,
              denylisted: true,
            });

            // Concurrent appends serialize cleanly with zero lost entries and full secret redaction.
            await Promise.all(
              Array.from({ length: count }, (_, i) =>
                appendRollbackHistory(home, makeEntry(i), { maxEntries: 50 }),
              ),
            );
            const allEntries = await readRollbackHistory(home, 100);
            expect(allEntries).toHaveLength(count);
            for (const e of allEntries) {
              expect(e.reason).not.toContain(secret);
              expect(e.serviceLogTails?.teamhub ?? "").not.toContain(secret);
              expect(Object.hasOwn(e.serviceLogTails ?? {}, "__proto__")).toBe(
                false,
              );
              expect(
                Object.hasOwn(e.serviceLogTails ?? {}, "constructor"),
              ).toBe(false);
            }

            // Limit clamping: <=0 / NaN returns [], positive limits return min(count, floor(limit)).
            const limited = await readRollbackHistory(home, limit);
            if (!Number.isFinite(limit) || limit <= 0) {
              expect(limited).toEqual([]);
            } else {
              expect(limited).toHaveLength(Math.min(count, Math.floor(limit)));
            }

            // Corrupt and invalid-stage lines are ignored cleanly.
            const histFile = rollbackHistoryPath(home);
            writeFileSync(
              histFile,
              [
                "{broken json",
                JSON.stringify({
                  timestamp: "t",
                  failedVersion: "1",
                  restoredVersion: "0",
                  stage: "bogus",
                  reason: "x",
                }),
                JSON.stringify(makeEntry(99)),
              ].join("\n") + "\n",
            );
            const cleaned = await readRollbackHistory(home, 10);
            expect(cleaned).toHaveLength(1);
            expect(cleaned[0]!.failedVersion).toBe("1.0.99");

            // Symlinked history file is rejected.
            if (process.platform !== "win32") {
              await withTempDirAsync(async (symHome) => {
                const stDir = path.join(symHome, "state");
                mkdirSync(stDir, { recursive: true });
                const target = path.join(symHome, "outside.jsonl");
                writeFileSync(target, "");
                symlinkSync(target, rollbackHistoryPath(symHome));
                await expect(readRollbackHistory(symHome)).rejects.toThrow(
                  /symlink/iu,
                );
                await expect(
                  appendRollbackHistory(symHome, makeEntry(1)),
                ).rejects.toThrow(/symlink/iu);
              });
            }
          });
        },
      ),
      { numRuns: 15 },
    );
  });

  it("enforces fail-closed stale tool artifact pruning and preserves all protected/in-use/symlinked caches", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 3 }),
        async (seedBase, staleCount) => {
          await withTempDirAsync(async (base) => {
            const home = path.join(base, "home");
            const distFile = path.join(base, "distribution.json");
            const lmDir = path.join(home, "tools", "localmodels");
            const ncDir = path.join(home, "tools", "native", "components");
            mkdirSync(lmDir, { recursive: true });
            mkdirSync(ncDir, { recursive: true });

            const activeLm = makeHex64(seedBase * 10 + 1);
            const stagedLm = makeHex64(seedBase * 10 + 2);
            const inUseLm = makeHex64(seedBase * 10 + 3);
            const staleSealedLms = Array.from({ length: staleCount }, (_, i) =>
              makeHex64(seedBase * 10 + 10 + i),
            );
            const orphanStampLm = makeHex64(seedBase * 10 + 5);
            const activeNc = makeHex64(seedBase * 10 + 6);
            const staleNc = makeHex64(seedBase * 10 + 7);

            for (const key of [
              activeLm,
              stagedLm,
              inUseLm,
              ...staleSealedLms,
            ]) {
              const d = path.join(lmDir, key);
              mkdirSync(d, { recursive: true });
              writeFileSync(path.join(d, "bin"), "data");
            }
            if (process.platform !== "win32") {
              for (const k of staleSealedLms) {
                chmodSync(path.join(lmDir, k, "bin"), 0o400);
                chmodSync(path.join(lmDir, k), 0o500);
              }
            }
            mkdirSync(path.join(lmDir, "not-a-hash-folder"), {
              recursive: true,
            });
            writeFileSync(
              path.join(lmDir, `${orphanStampLm}.verified.json`),
              "{}",
            );
            const outside = path.join(base, "outside-cache");
            mkdirSync(outside, { recursive: true });
            const symlinkKey = makeHex64(seedBase * 10 + 8);
            if (process.platform !== "win32") {
              symlinkSync(outside, path.join(lmDir, symlinkKey));
            }

            mkdirSync(path.join(ncDir, activeNc), { recursive: true });
            mkdirSync(path.join(ncDir, staleNc), { recursive: true });

            // 1) Invalid distribution JSON fails closed (removes nothing).
            writeFileSync(distFile, "{not valid json");
            expect(
              await readDistributionArtifactKeys(distFile),
            ).toBeUndefined();
            const badDistRes = await pruneStaleToolArtifacts({
              home,
              distributionFile: distFile,
              findFoldersInUse: async () => new Set(),
            });
            expect(badDistRes.removedLocalmodels).toEqual([]);
            expect(badDistRes.removedNativeComponents).toEqual([]);

            // 2) Valid distribution + malformed env overrides fail closed for both areas.
            writeFileSync(
              distFile,
              JSON.stringify({
                localmodelsTool: { sha256: activeLm },
                nativeSources: [{ sha256: activeNc }],
              }),
            );
            const parsedKeys = await readDistributionArtifactKeys(distFile);
            expect(parsedKeys?.localmodelsKeys).toEqual([activeLm]);
            expect(parsedKeys?.nativeComponentKeys).toEqual([
              activeNc,
              `${activeNc}-utf8`,
            ]);

            const badEnvRes = await pruneStaleToolArtifacts({
              home,
              distributionFile: distFile,
              environment: {
                LINGER_LOCALMODELS_TOOL_JSON: "{bad",
                LINGER_NATIVE_DEPENDENCIES_JSON: "{bad",
              },
              findFoldersInUse: async () => new Set(),
            });
            expect(badEnvRes.removedLocalmodels).toEqual([]);
            expect(badEnvRes.removedNativeComponents).toEqual([]);

            // 3) Aborted signal removes nothing.
            const aborted = new AbortController();
            aborted.abort();
            const abortRes = await pruneStaleToolArtifacts({
              home,
              distributionFile: distFile,
              signal: aborted.signal,
              findFoldersInUse: async () => new Set(),
            });
            expect(abortRes.removedLocalmodels).toEqual([]);
            expect(abortRes.removedNativeComponents).toEqual([]);

            // 4) Normal prune removes ONLY stale sealed hash dirs & orphan stamps while preserving
            //    active, dynamically staged, in-use, non-hash, and symlinked targets.
            const dynamicStaged = new Set<string>();
            const res = await pruneStaleToolArtifacts({
              home,
              distributionFile: distFile,
              pinnedComponentKeys: [],
              stagedLocalmodelsKeys: () => dynamicStaged,
              findFoldersInUse: async (folders) => {
                // Simulate concurrent staging while findFoldersInUse is awaiting!
                dynamicStaged.add(stagedLm);
                return new Set(folders.filter((f) => f.endsWith(inUseLm)));
              },
            });
            expect([...res.removedLocalmodels].sort()).toEqual(
              [...staleSealedLms].sort(),
            );
            expect(res.removedNativeComponents).toEqual([staleNc]);
            expect(existsSync(path.join(lmDir, activeLm))).toBe(true);
            expect(existsSync(path.join(lmDir, stagedLm))).toBe(true);
            expect(existsSync(path.join(lmDir, inUseLm))).toBe(true);
            expect(existsSync(path.join(lmDir, "not-a-hash-folder"))).toBe(
              true,
            );
            expect(existsSync(outside)).toBe(true);
            expect(
              existsSync(path.join(lmDir, `${orphanStampLm}.verified.json`)),
            ).toBe(false);
            for (const k of staleSealedLms) {
              expect(existsSync(path.join(lmDir, k))).toBe(false);
            }
          });
        },
      ),
      { numRuns: 10 },
    );
  });
});
