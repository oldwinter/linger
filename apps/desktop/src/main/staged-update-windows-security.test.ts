import { createHash, generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  STAGED_METADATA_FILE,
  parsePersistedStagedUpdate,
  restorePersistedStagedUpdate,
  stagedWindowsArchivePath,
  verifyRestoredStagedUpdate,
  verifyStagedWindowsApp,
  type VerifiedStagedWindowsApp,
} from "./staged-update-store.js";
import {
  buildTestZip,
  buildTestZipFromDirectory,
  makeTestSpawnRecorder,
  signTestManifestPayload,
  stubModule,
  tempDirectory,
  testHost,
} from "./test-support.js";
import { UpdaterModule, type UpdaterOptions } from "./updater.js";

const RELEASES = "https://github.com/oldwinter/linger/releases";
const ARCHIVE_FILE = "LingerX-0.18.0-windows-x64-portable.zip";
const SETUP_FILE = "LingerX-0.18.0-windows-x64-setup.exe";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const hasMeta = (downloadDir: string): boolean =>
  existsSync(path.join(downloadDir, STAGED_METADATA_FILE));

function writeMeta(downloadDir: string, payload: unknown): void {
  writeFileSync(
    path.join(downloadDir, STAGED_METADATA_FILE),
    JSON.stringify(payload),
  );
}

function makeSignedV2Manifest(options: {
  readonly version: string;
  readonly packages: Record<
    string,
    { readonly file: string; readonly sha256: string; readonly size: number }
  >;
  readonly requiresCleanRestart?: boolean;
}) {
  return signTestManifestPayload({
    schema: 2,
    version: options.version,
    packages: options.packages,
    ...(options.requiresCleanRestart !== undefined
      ? { requiresCleanRestart: options.requiresCleanRestart }
      : {}),
  });
}

function makeSignedV3AppManifest(options: {
  readonly version: string;
  readonly shellPackages: Record<
    string,
    {
      readonly file: string;
      readonly url: string;
      readonly sha256: string;
      readonly size: number;
    }
  >;
  readonly requiresCleanRestart?: boolean;
}) {
  const zeroHash = "0".repeat(64);
  const art = {
    artifactId: `art-${options.version}`,
    format: "tar.zst" as const,
    url: `https://releases.example.com/bundles/art-${options.version}.tar.zst`,
    sha256: zeroHash,
    size: 1024,
  };
  const perTarget = {
    arch: "per-target" as const,
    originAppVersion: options.version,
    inputHash: zeroHash,
    targets: { "win32-x64": art },
  };
  return signTestManifestPayload({
    schema: 3 as const,
    channel: "stable" as const,
    releaseId: `rel-${options.version}`,
    appVersion: options.version,
    publishedAt: "2026-12-29T00:00:00Z",
    rollout: { percent: 100 },
    compat: {
      minShellVersion: options.version,
      minNativeDepsHash: zeroHash,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 1,
      rollbackSafe: true,
    },
    shell: {
      version: options.version,
      packages: options.shellPackages,
      ...(options.requiresCleanRestart !== undefined
        ? { requiresCleanRestart: options.requiresCleanRestart }
        : {}),
    },
    bundles: {
      web: {
        arch: "noarch" as const,
        originAppVersion: options.version,
        inputHash: zeroHash,
        artifact: art,
      },
      backend: perTarget,
      "node-native-deps": perTarget,
    },
  });
}

function createWindowsArchiveFixture(options?: {
  readonly version?: string;
  readonly unpackedFileContent?: string;
  readonly useUnpackedAppDir?: boolean;
}) {
  const version = options?.version ?? "0.18.0";
  const root = tempDirectory();
  const programs = path.join(root, "Programs");
  const installDir = path.join(programs, "LingerX");
  const downloadDirectory = path.join(root, "updates");
  const stagedAppDir = path.join(
    programs,
    `.LingerX-update-${version}`,
    "Linger",
  );
  mkdirSync(installDir, { recursive: true });
  mkdirSync(downloadDirectory, { recursive: true });
  mkdirSync(path.join(stagedAppDir, "resources", "computer"), {
    recursive: true,
  });
  mkdirSync(path.join(stagedAppDir, "resources", "launcher"), {
    recursive: true,
  });
  writeFileSync(path.join(installDir, "LingerX.exe"), "MZ-old-lingerx-exe");
  writeFileSync(path.join(stagedAppDir, "LingerX.exe"), "MZ-valid-lingerx-exe");
  writeFileSync(
    path.join(stagedAppDir, "resources", "launcher", "LingerX.exe"),
    "MZ-valid-launcher-exe",
  );
  writeFileSync(
    path.join(
      stagedAppDir,
      "resources",
      "computer",
      "linger-computer-daemon.exe",
    ),
    "MZ-valid-daemon-helper",
  );
  if (options?.useUnpackedAppDir) {
    const appDir = path.join(stagedAppDir, "resources", "app");
    mkdirSync(path.join(appDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "lingerx-desktop", version }),
    );
    writeFileSync(
      path.join(appDir, "dist", "index.js"),
      "export const ok = true;\n",
    );
  } else {
    writeFileSync(
      path.join(stagedAppDir, "resources", "app.asar"),
      "ASAR-valid-electron-bundle",
    );
    if (options?.unpackedFileContent !== undefined) {
      const unpacked = path.join(
        stagedAppDir,
        "resources",
        "app.asar.unpacked",
      );
      mkdirSync(unpacked, { recursive: true });
      writeFileSync(
        path.join(unpacked, "native.node"),
        options.unpackedFileContent,
      );
    }
  }
  const archivePath = stagedWindowsArchivePath(stagedAppDir);
  const archiveBody = buildTestZipFromDirectory(stagedAppDir, "Linger");
  writeFileSync(archivePath, archiveBody);
  const pkg = {
    file: ARCHIVE_FILE,
    sha256: sha256Hex(archiveBody),
    size: archiveBody.length,
  };
  const signed = makeSignedV2Manifest({
    version,
    packages: { "win32-x64-archive": pkg },
  });
  return {
    root,
    programs,
    installDir,
    downloadDirectory,
    stagedAppDir,
    archivePath,
    version,
    pkg,
    signed,
  };
}

function archiveRecordFor(
  fixture: ReturnType<typeof createWindowsArchiveFixture>,
  verified: VerifiedStagedWindowsApp,
): Record<string, unknown> {
  return {
    schema: 1,
    mode: "windows-archive",
    version: fixture.version,
    path: fixture.stagedAppDir,
    archivePath: fixture.archivePath,
    installDir: fixture.installDir,
    helperSha256: verified.helperSha256,
    exeSha256: verified.exeSha256,
    appAsarSha256: verified.appAsarSha256,
    ...(verified.appUnpackedSha256 !== undefined
      ? { appUnpackedSha256: verified.appUnpackedSha256 }
      : {}),
    signedManifest: fixture.signed.signedManifest,
    pkg: fixture.pkg,
  };
}

function restoreArchive(
  fixture: ReturnType<typeof createWindowsArchiveFixture>,
  publicKey = fixture.signed.publicKeyPem,
) {
  return restorePersistedStagedUpdate({
    currentVersion: "0.17.0",
    downloadDirectory: fixture.downloadDirectory,
    platform: "win32",
    arch: "x64",
    publicKey,
    install: { kind: "windows-setup", installDir: fixture.installDir },
  });
}

function makeWinUpdater(
  overrides: Partial<UpdaterOptions> & {
    readonly downloadDirectory: string;
    readonly logDirectory: string;
    readonly install: UpdaterOptions["install"];
    readonly publicKey: string;
  },
): UpdaterModule {
  return new UpdaterModule({
    version: "0.17.0",
    platform: "win32",
    arch: "x64",
    verifyWindowsAppSignature: async () => {},
    restart: async () => {},
    quit: async () => {},
    openExternal: async () => {},
    checkDelayMs: 60 * 60_000,
    cleanupDelayMs: 60 * 60_000,
    ...overrides,
  });
}

async function withStartedHost(
  updater: UpdaterModule,
  fn: () => Promise<void>,
): Promise<void> {
  const host = makeTestHost(updater);
  await host.start();
  try {
    await fn();
  } finally {
    await host.stop("quit");
  }
}

function makeTestHost(updater: UpdaterModule, getRunning = () => 0) {
  const runtime = {
    ...stubModule("ComputerDaemon"),
    running: getRunning,
  } as unknown as ComputerDaemonModule;
  return testHost([stubModule("Config"), runtime, updater], {
    autoInstallUpdatesWhenIdle: false,
  });
}

describe("Issue #3111: Windows staged updater integrity hardening", () => {
  describe("1. Fail-closed parsing & restoration for missing/corrupt SHA-256 digests", () => {
    it("rejects missing, empty, uppercase, truncated, or malformed helperSha256, exeSha256, appAsarSha256, and appUnpackedSha256", async () => {
      const fixture = createWindowsArchiveFixture();
      const verified = await verifyStagedWindowsApp(fixture.stagedAppDir);
      const validRecord = archiveRecordFor(fixture, verified);
      const parseArgs = {
        currentVersion: "0.17.0",
        downloadDirectory: fixture.downloadDirectory,
        platform: "win32",
        arch: "x64",
        publicKey: fixture.signed.publicKeyPem,
        install: {
          kind: "windows-setup" as const,
          installDir: fixture.installDir,
        },
      };

      expect(
        parsePersistedStagedUpdate({ ...parseArgs, raw: validRecord })?.mode,
      ).toBe("windows-archive");

      const badValues: unknown[] = [
        undefined,
        "",
        "not-a-valid-sha256",
        "A".repeat(64),
        "a".repeat(63),
        "a".repeat(65),
        12345,
        null,
      ];
      for (const field of [
        "helperSha256",
        "exeSha256",
        "appAsarSha256",
      ] as const) {
        for (const bad of badValues) {
          const mutated = { ...validRecord };
          if (bad === undefined) delete mutated[field];
          else mutated[field] = bad;
          expect(
            parsePersistedStagedUpdate({ ...parseArgs, raw: mutated }),
            `${field}=${String(bad)}`,
          ).toBeUndefined();

          writeMeta(fixture.downloadDirectory, mutated);
          expect(
            await restoreArchive(fixture),
            `restore ${field}=${String(bad)}`,
          ).toBeUndefined();
          expect(hasMeta(fixture.downloadDirectory)).toBe(false);
        }
      }

      for (const bad of ["", "not-a-valid-sha256", "F".repeat(64), 42]) {
        expect(
          parsePersistedStagedUpdate({
            ...parseArgs,
            raw: { ...validRecord, appUnpackedSha256: bad },
          }),
        ).toBeUndefined();
      }
    });

    it("refuses startup restore and never self-trusts disk helper when staged-update.json has corrupt digests", async () => {
      const fixture = createWindowsArchiveFixture();
      const verified = await verifyStagedWindowsApp(fixture.stagedAppDir);
      const { calls, spawn } = makeTestSpawnRecorder();

      writeFileSync(
        path.join(
          fixture.stagedAppDir,
          "resources",
          "computer",
          "linger-computer-daemon.exe",
        ),
        "MZ-attacker-tampered-helper",
      );
      writeMeta(fixture.downloadDirectory, {
        ...archiveRecordFor(fixture, verified),
        helperSha256: "not-a-valid-sha256",
      });

      const updater = makeWinUpdater({
        install: { kind: "windows-setup", installDir: fixture.installDir },
        downloadDirectory: fixture.downloadDirectory,
        logDirectory: path.join(fixture.root, "logs"),
        publicKey: fixture.signed.publicKeyPem,
        spawn,
      });
      await withStartedHost(updater, async () => {
        expect(updater.state()).toEqual({ kind: "idle" });
        expect(hasMeta(fixture.downloadDirectory)).toBe(false);
        await updater.install();
        expect(calls).toEqual([]);
      });

      const updaterSource = readFileSync(
        path.join(import.meta.dirname, "updater.ts"),
        "utf8",
      );
      expect(updaterSource).not.toContain(
        "staged.helperSha256 ?? verified.helperSha256",
      );
    });
  });

  describe("2. Windows archive resources/app.asar, app.asar.unpacked, resources/app, and signed manifest integrity", () => {
    it("accepts intact windows-archive and rejects tampered resources/app.asar even when LingerX.exe and helper match", async () => {
      const fixture = createWindowsArchiveFixture();
      const verified = await verifyStagedWindowsApp(fixture.stagedAppDir);
      const persisted = archiveRecordFor(fixture, verified);
      writeMeta(fixture.downloadDirectory, persisted);

      const accepted = await restoreArchive(fixture);
      expect(accepted?.mode).toBe("windows-archive");

      // Tamper ONLY resources/app.asar while leaving LingerX.exe and helper intact.
      writeFileSync(
        path.join(fixture.stagedAppDir, "resources", "app.asar"),
        "ASAR-backdoored-main-js",
      );
      writeMeta(fixture.downloadDirectory, persisted);

      expect(
        await verifyRestoredStagedUpdate(accepted!, {
          platform: "win32",
          arch: "x64",
          publicKey: fixture.signed.publicKeyPem,
        }),
      ).toBe(false);
      expect(await restoreArchive(fixture)).toBeUndefined();
      expect(hasMeta(fixture.downloadDirectory)).toBe(false);
    });

    it("rejects resources/app.asar tampering during both install() and applyWaitingOnQuit()", async () => {
      const archiveBody = buildTestZip([
        { name: "Linger/LingerX.exe", data: "MZ-legit" },
        {
          name: "Linger/resources/launcher/LingerX.exe",
          data: "MZ-launcher-legit",
        },
        { name: "Linger/resources/app.asar", data: "ASAR-legit" },
        {
          name: "Linger/resources/computer/linger-computer-daemon.exe",
          data: "MZ-helper-legit",
        },
      ]);
      const pkg = {
        file: ARCHIVE_FILE,
        sha256: sha256Hex(archiveBody),
        size: archiveBody.length,
      };
      const signed = makeSignedV2Manifest({
        version: "0.18.0",
        packages: { "win32-x64-archive": pkg },
      });
      const root = tempDirectory();
      const programs = path.join(root, "Programs");
      const installDir = path.join(programs, "LingerX");
      mkdirSync(installDir, { recursive: true });
      const { calls, spawn } = makeTestSpawnRecorder();

      const makeRun = async () => {
        let running = 0;
        const fetch: UpdaterOptions["fetch"] = async (url: URL) => {
          if (url.pathname.endsWith("/manifest.json"))
            return new Response(new Uint8Array(signed.bytes));
          if (url.pathname.endsWith("/manifest.json.sig"))
            return new Response(signed.signature);
          return new Response(new Uint8Array(archiveBody));
        };
        const updater = makeWinUpdater({
          install: { kind: "windows-setup", installDir },
          downloadDirectory: path.join(root, "updates"),
          logDirectory: path.join(root, "logs"),
          publicKey: signed.publicKeyPem,
          spawn,
          fetch,
          extract: async (_archive, app) => {
            mkdirSync(path.join(app, "resources", "computer"), {
              recursive: true,
            });
            mkdirSync(path.join(app, "resources", "launcher"), {
              recursive: true,
            });
            writeFileSync(path.join(app, "LingerX.exe"), "MZ-legit");
            writeFileSync(
              path.join(app, "resources", "launcher", "LingerX.exe"),
              "MZ-launcher-legit",
            );
            writeFileSync(
              path.join(app, "resources", "app.asar"),
              "ASAR-legit",
            );
            writeFileSync(
              path.join(
                app,
                "resources",
                "computer",
                "linger-computer-daemon.exe",
              ),
              "MZ-helper-legit",
            );
          },
        });
        const host = makeTestHost(updater, () => running);
        await host.start();
        return {
          updater,
          host,
          setRunning: (n: number) => {
            running = n;
            host.ctx.bus.emit("runtime.activity", n);
          },
        };
      };

      const stagedAsar = path.join(
        programs,
        ".LingerX-update-0.18.0",
        "Linger",
        "resources",
        "app.asar",
      );

      // Tamper before install().
      const run1 = await makeRun();
      try {
        await run1.updater.check();
        writeFileSync(stagedAsar, "ASAR-evil");
        await run1.updater.install();
        expect(run1.updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/app archive.*verified checksum/i),
        });
        expect(calls).toEqual([]);
      } finally {
        await run1.host.stop("quit");
      }

      // Tamper before applyWaitingOnQuit().
      const run2 = await makeRun();
      try {
        await run2.updater.check();
        run2.setRunning(1);
        await run2.updater.install();
        writeFileSync(stagedAsar, "ASAR-evil-on-quit");
        run2.updater.prepareQuit();
        await run2.host.stop("quit");
        expect(await run2.updater.applyWaitingOnQuit({ relaunch: false })).toBe(
          "none",
        );
        expect(calls).toEqual([]);
      } finally {
        await run2.host.stop("quit");
      }
    });

    it("enforces app.asar.unpacked, resources/app, swapped binaries, symlink, and Ed25519 manifest integrity", async () => {
      // 1. app.asar.unpacked intact -> accepted; tampered -> rejected.
      const unpackedFixture = createWindowsArchiveFixture({
        unpackedFileContent: "native-addon-v1",
      });
      const vUnpacked = await verifyStagedWindowsApp(
        unpackedFixture.stagedAppDir,
      );
      expect(vUnpacked.appUnpackedSha256).toMatch(/^[0-9a-f]{64}$/);
      writeMeta(
        unpackedFixture.downloadDirectory,
        archiveRecordFor(unpackedFixture, vUnpacked),
      );
      expect(await restoreArchive(unpackedFixture)).toBeDefined();

      writeFileSync(
        path.join(
          unpackedFixture.stagedAppDir,
          "resources",
          "app.asar.unpacked",
          "native.node",
        ),
        "native-addon-evil",
      );
      expect(await restoreArchive(unpackedFixture)).toBeUndefined();

      // 2. Unexpectedly injecting app.asar.unpacked when absent at staging -> rejected.
      const plainFixture = createWindowsArchiveFixture();
      const vPlain = await verifyStagedWindowsApp(plainFixture.stagedAppDir);
      mkdirSync(
        path.join(plainFixture.stagedAppDir, "resources", "app.asar.unpacked"),
        { recursive: true },
      );
      writeFileSync(
        path.join(
          plainFixture.stagedAppDir,
          "resources",
          "app.asar.unpacked",
          "injected.node",
        ),
        "evil",
      );
      writeMeta(
        plainFixture.downloadDirectory,
        archiveRecordFor(plainFixture, vPlain),
      );
      expect(await restoreArchive(plainFixture)).toBeUndefined();

      // 3. Unpacked resources/app (package.py layout): intact -> accepted; modified file or dropped app.asar -> rejected.
      const appDirFixture = createWindowsArchiveFixture({
        useUnpackedAppDir: true,
      });
      const vAppDir = await verifyStagedWindowsApp(appDirFixture.stagedAppDir);
      const appDirRecord = archiveRecordFor(appDirFixture, vAppDir);
      writeMeta(appDirFixture.downloadDirectory, appDirRecord);
      expect(await restoreArchive(appDirFixture)).toBeDefined();

      const appIndex = path.join(
        appDirFixture.stagedAppDir,
        "resources",
        "app",
        "dist",
        "index.js",
      );
      writeFileSync(appIndex, "export const pwned = true;\n");
      expect(await restoreArchive(appDirFixture)).toBeUndefined();

      writeFileSync(appIndex, "export const ok = true;\n");
      writeFileSync(
        path.join(appDirFixture.stagedAppDir, "resources", "app.asar"),
        "ASAR-dropped-override",
      );
      writeMeta(appDirFixture.downloadDirectory, appDirRecord);
      expect(await restoreArchive(appDirFixture)).toBeUndefined();

      // 4. Swapped LingerX.exe or linger-computer-daemon.exe -> rejected.
      for (const [label, relPath] of [
        ["LingerX.exe", ["LingerX.exe"]],
        [
          "linger-computer-daemon.exe",
          ["resources", "computer", "linger-computer-daemon.exe"],
        ],
      ] as const) {
        const swapFixture = createWindowsArchiveFixture();
        const vSwap = await verifyStagedWindowsApp(swapFixture.stagedAppDir);
        writeMeta(
          swapFixture.downloadDirectory,
          archiveRecordFor(swapFixture, vSwap),
        );
        writeFileSync(
          path.join(swapFixture.stagedAppDir, ...relPath),
          `MZ-swapped-${label}`,
        );
        expect(await restoreArchive(swapFixture), label).toBeUndefined();
      }

      // 5. Symlinked resources/app.asar -> rejected.
      const symlinkFixture = createWindowsArchiveFixture();
      const externalAsar = path.join(symlinkFixture.root, "external.asar");
      writeFileSync(externalAsar, "ASAR-outside");
      rmSync(path.join(symlinkFixture.stagedAppDir, "resources", "app.asar"));
      symlinkSync(
        externalAsar,
        path.join(symlinkFixture.stagedAppDir, "resources", "app.asar"),
      );
      await expect(
        verifyStagedWindowsApp(symlinkFixture.stagedAppDir),
      ).rejects.toThrow(/invalid resources\/app\.asar/i);

      // 6. Forged / wrong Ed25519 signing key on windows-archive -> rejected.
      const forgedFixture = createWindowsArchiveFixture();
      const vForged = await verifyStagedWindowsApp(forgedFixture.stagedAppDir);
      const otherPublicKeyPem = generateKeyPairSync("ed25519")
        .publicKey.export({ type: "spki", format: "pem" })
        .toString();
      writeMeta(
        forgedFixture.downloadDirectory,
        archiveRecordFor(forgedFixture, vForged),
      );
      expect(
        await restoreArchive(forgedFixture, otherPublicKeyPem),
      ).toBeUndefined();
    });
  });

  describe("3. Windows setup Ed25519 signed-manifest verification & Authenticode gating", () => {
    it("accepts windows-setup only with valid Ed25519-signed manifest matching version, asset, and disk SHA-256", async () => {
      const root = tempDirectory();
      const downloadDirectory = path.join(root, "updates");
      mkdirSync(downloadDirectory, { recursive: true });
      const setupBytes = Buffer.from("MZ-official-signed-setup-installer");
      const setupPath = path.join(downloadDirectory, SETUP_FILE);
      writeFileSync(setupPath, setupBytes);

      const pkg = {
        file: SETUP_FILE,
        sha256: sha256Hex(setupBytes),
        size: setupBytes.length,
      };
      const signed = makeSignedV2Manifest({
        version: "0.18.0",
        packages: { "win32-x64": pkg },
      });
      const restoreSetup = (
        publicKey = signed.publicKeyPem,
        verifyWinSig?: (target: string) => Promise<void>,
      ) =>
        restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey,
          install: { kind: "windows-setup" },
          ...(verifyWinSig ? { verifyWindowsAppSignature: verifyWinSig } : {}),
        });

      const validMetadata = {
        schema: 1,
        mode: "windows-setup",
        version: "0.18.0",
        path: setupPath,
        signedManifest: signed.signedManifest,
        pkg,
      };

      // Valid Ed25519-signed manifest + intact LingerSetup.exe -> ACCEPTED.
      writeMeta(downloadDirectory, validMetadata);
      const restored = await restoreSetup();
      expect(restored?.mode).toBe("windows-setup");
      expect(restored?.version).toBe("0.18.0");

      // Unsigned staged-update.json (self-declared matching pkg.sha256) -> REJECTED.
      writeMeta(downloadDirectory, {
        schema: 1,
        mode: "windows-setup",
        version: "0.18.0",
        path: setupPath,
        pkg,
      });
      expect(await restoreSetup()).toBeUndefined();

      // Wrong Ed25519 key -> REJECTED.
      const attackerKey = makeSignedV2Manifest({
        version: "0.18.0",
        packages: { "win32-x64": pkg },
      });
      writeMeta(downloadDirectory, {
        ...validMetadata,
        signedManifest: attackerKey.signedManifest,
      });
      expect(await restoreSetup()).toBeUndefined();

      // Forged pkg.sha256 paired with valid signed manifest -> REJECTED.
      const evilSetup = Buffer.from("MZ-attacker-trojan-setup-installer");
      writeFileSync(setupPath, evilSetup);
      writeMeta(downloadDirectory, {
        ...validMetadata,
        pkg: {
          file: SETUP_FILE,
          sha256: sha256Hex(evilSetup),
          size: evilSetup.length,
        },
      });
      expect(await restoreSetup()).toBeUndefined();

      // Mismatched version vs signed manifest -> REJECTED.
      writeFileSync(setupPath, setupBytes);
      writeMeta(downloadDirectory, { ...validMetadata, version: "0.19.0" });
      expect(await restoreSetup()).toBeUndefined();

      // Stripping requiresCleanRestart from metadata -> REJECTED.
      const cleanRestartSigned = makeSignedV2Manifest({
        version: "0.18.0",
        packages: { "win32-x64": pkg },
        requiresCleanRestart: true,
      });
      writeMeta(downloadDirectory, {
        ...validMetadata,
        signedManifest: cleanRestartSigned.signedManifest,
      });
      expect(
        await restoreSetup(cleanRestartSigned.publicKeyPem),
      ).toBeUndefined();

      // Authenticode verification failure during restore -> REJECTED.
      writeMeta(downloadDirectory, validMetadata);
      expect(
        await restoreSetup(signed.publicKeyPem, async () => {
          throw new Error("Authenticode HashMismatch");
        }),
      ).toBeUndefined();
    });

    it("supports Schema 3 applyVerifiedShell on Windows only with a valid signed manifest and enforces Authenticode on stage/restore/install", async () => {
      const root = tempDirectory();
      const downloads = path.join(root, "updates");
      const logs = path.join(root, "logs");
      const setupBytes = Buffer.from("MZ-schema3-setup-exe");
      const v3 = makeSignedV3AppManifest({
        version: "0.18.0",
        shellPackages: {
          "win32-x64": {
            file: SETUP_FILE,
            url: `${RELEASES}/download/v0.18.0/${SETUP_FILE}`,
            sha256: sha256Hex(setupBytes),
            size: setupBytes.length,
          },
        },
        requiresCleanRestart: true,
      });
      const fetch: UpdaterOptions["fetch"] = async () =>
        new Response(new Uint8Array(setupBytes));

      const makeUpdater = (
        verifyWinSig: UpdaterOptions["verifyWindowsAppSignature"],
      ) =>
        makeWinUpdater({
          install: { kind: "windows-setup" },
          downloadDirectory: downloads,
          logDirectory: logs,
          publicKey: v3.publicKeyPem,
          verifyWindowsAppSignature: verifyWinSig,
          fetch,
        });

      // Missing signedManifest fails closed on Windows.
      const rejectUpdater = makeUpdater(async () => {});
      await withStartedHost(rejectUpdater, async () => {
        await rejectUpdater.applyVerifiedShell(v3.payload.shell);
        expect(rejectUpdater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/signed release manifest/i),
        });
      });

      // Authenticode failure during staging fails closed and deletes setup.exe.
      const badSigUpdater = makeUpdater(async () => {
        throw new Error("Authenticode NotTrusted");
      });
      await withStartedHost(badSigUpdater, async () => {
        await badSigUpdater.applyVerifiedShell(v3.payload.shell, {
          signedManifest: v3.signedManifest,
        });
        expect(badSigUpdater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/Authenticode NotTrusted/i),
        });
        expect(existsSync(path.join(downloads, SETUP_FILE))).toBe(false);
      });

      // Valid signedManifest stages and restores cleanly across restart.
      const sigSpy = vi.fn(async () => {});
      const okUpdater = makeUpdater(sigSpy);
      await withStartedHost(okUpdater, async () => {
        await okUpdater.applyVerifiedShell(v3.payload.shell, {
          signedManifest: v3.signedManifest,
        });
        expect(okUpdater.state()).toEqual({ kind: "ready", version: "0.18.0" });
        expect(sigSpy).toHaveBeenCalledOnce();
      });

      const relaunchedSigSpy = vi.fn(async () => {});
      const relaunched = makeUpdater(relaunchedSigSpy);
      await withStartedHost(relaunched, async () => {
        expect(relaunched.state()).toEqual({
          kind: "ready",
          version: "0.18.0",
        });
        expect(relaunchedSigSpy).toHaveBeenCalledOnce();
      });
    });
  });

  describe("4. Strict isValidVersion(version) validation in parsePersistedStagedUpdate", () => {
    it("rejects path-traversal and non-semver version strings across all staged update modes", () => {
      const root = tempDirectory();
      const downloads = path.join(root, "updates");
      const appBundle = path.join(root, "Applications", "LingerX.app");
      const programs = path.join(root, "Programs");
      const installDir = path.join(programs, "LingerX");
      mkdirSync(downloads, { recursive: true });
      mkdirSync(appBundle, { recursive: true });
      mkdirSync(installDir, { recursive: true });

      const dummyHash = "a".repeat(64);
      const pkg = { file: SETUP_FILE, sha256: dummyHash, size: 128 };
      const invalidVersions = [
        "99.0.0-../../escaped-log",
        "1.0.0/..\\evil",
        "../1.0.0",
        "",
        "1.0.0\0evil",
        "1.0.0 evil",
        "v1.2.3",
        "1.2",
        "99.0.0-..",
      ];

      for (const v of invalidVersions) {
        const cases = [
          {
            label: `windows-setup ${v}`,
            platform: "win32",
            arch: "x64",
            install: { kind: "windows-setup" as const },
            raw: {
              schema: 1,
              mode: "windows-setup",
              version: v,
              path: path.join(downloads, SETUP_FILE),
              pkg,
            },
          },
          {
            label: `windows-archive ${v}`,
            platform: "win32",
            arch: "x64",
            install: { kind: "windows-setup" as const, installDir },
            raw: {
              schema: 1,
              mode: "windows-archive",
              version: v,
              path: path.join(programs, `.LingerX-update-${v}`, "Linger"),
              installDir,
              helperSha256: dummyHash,
              exeSha256: dummyHash,
              appAsarSha256: dummyHash,
              pkg,
            },
          },
          {
            label: `app-bundle ${v}`,
            platform: "darwin",
            arch: "arm64",
            install: { kind: "app-bundle" as const, appBundle },
            raw: {
              schema: 1,
              mode: "app-bundle",
              version: v,
              path: path.join(downloads, `.LingerX-update-${v}`, "LingerX.app"),
              targetBundle: appBundle,
              pkg,
            },
          },
        ];
        for (const c of cases) {
          expect(
            parsePersistedStagedUpdate({
              raw: c.raw,
              currentVersion: "0.17.0",
              downloadDirectory: downloads,
              platform: c.platform,
              arch: c.arch,
              install: c.install,
            }),
            c.label,
          ).toBeUndefined();
        }
      }

      for (const goodVersion of ["1.2.3", "1.2.3-beta.1"]) {
        const setupBody = Buffer.from(`MZ-${goodVersion}`);
        const goodPkg = {
          file: `LingerX-${goodVersion}-setup.exe`,
          sha256: sha256Hex(setupBody),
          size: setupBody.length,
        };
        const signed = makeSignedV2Manifest({
          version: goodVersion,
          packages: { "win32-x64": goodPkg },
        });
        expect(
          parsePersistedStagedUpdate({
            raw: {
              schema: 1,
              mode: "windows-setup",
              version: goodVersion,
              path: path.join(downloads, goodPkg.file),
              signedManifest: signed.signedManifest,
              pkg: goodPkg,
            },
            currentVersion: "0.17.0",
            downloadDirectory: downloads,
            platform: "win32",
            arch: "x64",
            publicKey: signed.publicKeyPem,
            install: { kind: "windows-setup" },
          })?.version,
        ).toBe(goodVersion);
      }
    });
  });
});
