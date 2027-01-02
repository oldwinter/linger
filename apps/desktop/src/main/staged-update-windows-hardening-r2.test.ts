import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  MAX_SIGNED_MANIFEST_BYTES,
  STAGED_METADATA_FILE,
  parsePersistedStagedUpdate,
  parseSignedStagedManifest,
  restorePersistedStagedUpdate,
  stagedWindowsArchivePath,
  verifyStagedWindowsApp,
  type SignedStagedManifest,
} from "./staged-update-store.js";
import { buildTestZipFromDirectory, tempDirectory } from "./test-support.js";
import { MAX_MANIFEST_BYTES } from "./update-manifest.js";
import {
  computeBundleTreeManifest,
  resolveUnpatchedFsPromises,
  type UnpatchedFsPromises,
} from "./updater-staged-bundle.js";

const RELEASES = "https://github.com/oldwinter/linger/releases";
const ARCHIVE_FILE = "LingerX-0.18.0-windows-x64-portable.zip";
const SETUP_FILE = "LingerX-0.18.0-windows-x64-setup.exe";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

function signBytes(bytes: Buffer) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signature = sign(null, bytes, privateKey).toString("base64");
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const signedManifest: SignedStagedManifest = {
    manifestBase64: bytes.toString("base64"),
    signature,
  };
  return { bytes, signature, publicKeyPem, signedManifest };
}

function padManifestJson(
  baseObj: Record<string, unknown>,
  targetBytes: number,
): Buffer {
  const compact = JSON.stringify(baseObj);
  if (Buffer.byteLength(compact, "utf8") >= targetBytes) {
    return Buffer.from(compact, "utf8");
  }
  const padLen = targetBytes - Buffer.byteLength(compact, "utf8");
  return Buffer.from(`${compact}${" ".repeat(padLen)}`, "utf8");
}

function createElectronPatchedFs(
  realFs: UnpatchedFsPromises,
): UnpatchedFsPromises {
  return {
    lstat: (async (
      targetPath: Parameters<typeof fsPromises.lstat>[0],
      opts?: unknown,
    ) => {
      const p = String(targetPath);
      if (p.endsWith(".asar")) {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        } as unknown as Stats;
      }
      return opts !== undefined
        ? realFs.lstat(
            targetPath,
            opts as Parameters<typeof fsPromises.lstat>[1],
          )
        : realFs.lstat(targetPath);
    }) as typeof fsPromises.lstat,
    open: async (targetPath, flags, mode) => {
      if (String(targetPath).endsWith(".asar")) {
        throw Object.assign(
          new Error("EISDIR: illegal operation on a directory"),
          { code: "EISDIR" },
        );
      }
      return realFs.open(targetPath, flags, mode);
    },
    readdir: realFs.readdir,
    readlink: realFs.readlink,
    realpath: realFs.realpath,
  };
}

function createStagedArchive(options?: {
  readonly unpackedFile?: boolean;
  readonly useAppDir?: boolean;
}) {
  const version = "0.18.0";
  const root = tempDirectory();
  const programs = path.join(root, "Programs");
  const installDir = path.join(programs, "LingerX");
  const downloads = path.join(root, "updates");
  const stagedDir = path.join(programs, `.LingerX-update-${version}`, "Linger");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(downloads, { recursive: true });
  mkdirSync(path.join(stagedDir, "resources", "computer"), { recursive: true });
  mkdirSync(path.join(stagedDir, "resources", "launcher"), { recursive: true });
  writeFileSync(path.join(stagedDir, "LingerX.exe"), "MZ-valid-exe");
  writeFileSync(
    path.join(stagedDir, "resources", "launcher", "LingerX.exe"),
    "MZ-valid-launcher",
  );
  writeFileSync(
    path.join(stagedDir, "resources", "computer", "linger-computer-daemon.exe"),
    "MZ-valid-helper",
  );
  if (options?.useAppDir) {
    const appSub = path.join(stagedDir, "resources", "app");
    mkdirSync(appSub, { recursive: true });
    writeFileSync(path.join(appSub, "package.json"), '{"name":"lingerx"}');
    writeFileSync(path.join(appSub, "main.js"), "export const v = 1;\n");
  } else {
    writeFileSync(
      path.join(stagedDir, "resources", "app.asar"),
      "ASAR-real-payload",
    );
    if (options?.unpackedFile) {
      const unpacked = path.join(stagedDir, "resources", "app.asar.unpacked");
      mkdirSync(unpacked, { recursive: true });
      writeFileSync(path.join(unpacked, "addon.node"), "NODE-binary");
    }
  }
  const archivePath = stagedWindowsArchivePath(stagedDir);
  const archiveBytes = buildTestZipFromDirectory(stagedDir, "Linger");
  writeFileSync(archivePath, archiveBytes);
  const pkg = {
    file: ARCHIVE_FILE,
    sha256: sha256Hex(archiveBytes),
    size: archiveBytes.length,
  };
  const signed = signBytes(
    Buffer.from(
      JSON.stringify({
        schema: 2,
        version,
        packages: { "win32-x64-archive": pkg },
      }),
    ),
  );
  return {
    root,
    programs,
    installDir,
    downloads,
    stagedDir,
    archivePath,
    version,
    pkg,
    signed,
  };
}

describe("Issue #3111 R2 hardening regressions (Electron original-fs, 1 MiB manifests, Windows no-symlink trees)", () => {
  describe("P2-1: Electron ASAR virtual-FS bypass via original-fs", () => {
    it("resolves original-fs under Electron and falls back cleanly under plain Node", () => {
      const patched = createElectronPatchedFs(fsPromises);
      const selectedElectron = resolveUnpatchedFsPromises({
        isElectron: true,
        loadOriginalFs: () => ({ promises: fsPromises }),
        fallback: patched,
      });
      expect(selectedElectron).toBe(fsPromises);

      const selectedNode = resolveUnpatchedFsPromises({
        isElectron: false,
        loadOriginalFs: () => ({ promises: fsPromises }),
        fallback: patched,
      });
      expect(selectedNode).toBe(patched);

      const selectedFallback = resolveUnpatchedFsPromises({
        isElectron: true,
        loadOriginalFs: () => {
          throw new Error("module not found");
        },
        fallback: patched,
      });
      expect(selectedFallback).toBe(patched);
    });

    it("hashes real resources/app.asar via original-fs even when Electron patched fs reports app.asar as a 0-byte directory", async () => {
      const f = createStagedArchive();
      const patchedFs = createElectronPatchedFs(fsPromises);
      const originalFs = resolveUnpatchedFsPromises({
        isElectron: true,
        loadOriginalFs: () => ({ promises: fsPromises }),
        fallback: patchedFs,
      });

      // Patched Electron fs reproduces the virtual-FS bug (size 0 directory).
      await expect(
        verifyStagedWindowsApp(f.stagedDir, { fs: patchedFs }),
      ).rejects.toThrow(/invalid resources\/app\.asar/i);

      // Unpatched original-fs inspects and hashes the real regular file cleanly.
      const verified = await verifyStagedWindowsApp(f.stagedDir, {
        fs: originalFs,
      });
      expect(verified.appAsarSha256).toBe(sha256Hex("ASAR-real-payload"));

      writeFileSync(
        path.join(f.downloads, STAGED_METADATA_FILE),
        JSON.stringify({
          schema: 1,
          mode: "windows-archive",
          version: f.version,
          path: f.stagedDir,
          archivePath: f.archivePath,
          installDir: f.installDir,
          helperSha256: verified.helperSha256,
          exeSha256: verified.exeSha256,
          appAsarSha256: verified.appAsarSha256,
          signedManifest: f.signed.signedManifest,
          pkg: f.pkg,
        }),
      );

      const restored = await restorePersistedStagedUpdate({
        currentVersion: "0.17.0",
        downloadDirectory: f.downloads,
        platform: "win32",
        arch: "x64",
        publicKey: f.signed.publicKeyPem,
        fs: originalFs,
        install: { kind: "windows-setup", installDir: f.installDir },
      });
      expect(restored?.mode).toBe("windows-archive");

      // Tampering app.asar still fails closed via original-fs.
      writeFileSync(
        path.join(f.stagedDir, "resources", "app.asar"),
        "ASAR-tampered",
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: f.downloads,
          platform: "win32",
          arch: "x64",
          publicKey: f.signed.publicKeyPem,
          fs: originalFs,
          install: { kind: "windows-setup", installDir: f.installDir },
        }),
      ).toBeUndefined();

      // A genuine directory or symlink at resources/app.asar still fails closed via original-fs.
      rmSync(path.join(f.stagedDir, "resources", "app.asar"));
      mkdirSync(path.join(f.stagedDir, "resources", "app.asar"));
      await expect(
        verifyStagedWindowsApp(f.stagedDir, { fs: originalFs }),
      ).rejects.toThrow(/invalid resources\/app\.asar/i);

      rmSync(path.join(f.stagedDir, "resources", "app.asar"), {
        recursive: true,
      });
      const outside = path.join(f.root, "outside.asar");
      writeFileSync(outside, "ASAR-outside");
      symlinkSync(outside, path.join(f.stagedDir, "resources", "app.asar"));
      await expect(
        verifyStagedWindowsApp(f.stagedDir, { fs: originalFs }),
      ).rejects.toThrow(/invalid resources\/app\.asar/i);
    });
  });

  describe("P2-2: 1 MiB signed manifest size parity with feed fetch limit", () => {
    it("accepts 200,000-byte signed Schema 2 and Schema 3 manifests and rejects > 1 MiB manifests", async () => {
      expect(MAX_SIGNED_MANIFEST_BYTES).toBe(MAX_MANIFEST_BYTES);
      const root = tempDirectory();
      const downloads = path.join(root, "updates");
      mkdirSync(downloads, { recursive: true });
      const setupBytes = Buffer.from("MZ-large-manifest-setup");
      const setupPath = path.join(downloads, SETUP_FILE);
      writeFileSync(setupPath, setupBytes);
      const pkg = {
        file: SETUP_FILE,
        sha256: sha256Hex(setupBytes),
        size: setupBytes.length,
      };

      // 1. 200,000-byte signed Schema 2 manifest (> old 184,320 limit, < 1 MiB) -> ACCEPTED.
      const v2Bytes = padManifestJson(
        {
          schema: 2,
          version: "0.18.0",
          packages: { "win32-x64": pkg },
        },
        200_000,
      );
      expect(v2Bytes.length).toBe(200_000);
      const v2Signed = signBytes(v2Bytes);
      writeFileSync(
        path.join(downloads, STAGED_METADATA_FILE),
        JSON.stringify({
          schema: 1,
          mode: "windows-setup",
          version: "0.18.0",
          path: setupPath,
          signedManifest: v2Signed.signedManifest,
          pkg,
        }),
      );
      const restoredV2 = await restorePersistedStagedUpdate({
        currentVersion: "0.17.0",
        downloadDirectory: downloads,
        platform: "win32",
        arch: "x64",
        publicKey: v2Signed.publicKeyPem,
        install: { kind: "windows-setup" },
      });
      expect(restoredV2?.version).toBe("0.18.0");

      // 2. 200,000-byte signed Schema 3 app-manifest.json -> ACCEPTED.
      const zeroHash = "0".repeat(64);
      const art = {
        artifactId: "art-0.18.0",
        format: "tar.zst",
        url: "https://releases.example.com/bundles/art.tar.zst",
        sha256: zeroHash,
        size: 1024,
      };
      const v3Bytes = padManifestJson(
        {
          schema: 3,
          channel: "stable",
          releaseId: "rel-0.18.0",
          appVersion: "0.18.0",
          publishedAt: "2026-12-29T00:00:00Z",
          rollout: { percent: 100 },
          compat: {
            minShellVersion: "0.18.0",
            minNativeDepsHash: zeroHash,
            runnerGatewayProtocol: 1,
            dbSchemaEpoch: 1,
            rollbackSafe: true,
          },
          shell: {
            version: "0.18.0",
            packages: {
              "win32-x64": {
                ...pkg,
                url: `${RELEASES}/download/v0.18.0/${SETUP_FILE}`,
              },
            },
          },
          bundles: {
            web: {
              arch: "noarch",
              originAppVersion: "0.18.0",
              inputHash: zeroHash,
              artifact: art,
            },
            backend: {
              arch: "per-target",
              originAppVersion: "0.18.0",
              inputHash: zeroHash,
              targets: { "win32-x64": art },
            },
            "node-native-deps": {
              arch: "per-target",
              originAppVersion: "0.18.0",
              inputHash: zeroHash,
              targets: { "win32-x64": art },
            },
          },
        },
        200_000,
      );
      expect(v3Bytes.length).toBe(200_000);
      const v3Signed = signBytes(v3Bytes);
      writeFileSync(
        path.join(downloads, STAGED_METADATA_FILE),
        JSON.stringify({
          schema: 1,
          mode: "windows-setup",
          version: "0.18.0",
          path: setupPath,
          signedManifest: v3Signed.signedManifest,
          pkg,
        }),
      );
      const restoredV3 = await restorePersistedStagedUpdate({
        currentVersion: "0.17.0",
        downloadDirectory: downloads,
        platform: "win32",
        arch: "x64",
        publicKey: v3Signed.publicKeyPem,
        install: { kind: "windows-setup" },
      });
      expect(restoredV3?.version).toBe("0.18.0");

      // 3. Oversized > 1 MiB manifest (MAX_MANIFEST_BYTES + 1) -> FAIL CLOSED.
      const oversizedBytes = padManifestJson(
        {
          schema: 2,
          version: "0.18.0",
          packages: { "win32-x64": pkg },
        },
        MAX_MANIFEST_BYTES + 1,
      );
      expect(oversizedBytes.length).toBe(MAX_MANIFEST_BYTES + 1);
      const oversizedSigned = signBytes(oversizedBytes);
      expect(
        parseSignedStagedManifest(oversizedSigned.signedManifest),
      ).toBeUndefined();
      expect(
        parsePersistedStagedUpdate({
          raw: {
            schema: 1,
            mode: "windows-setup",
            version: "0.18.0",
            path: setupPath,
            signedManifest: oversizedSigned.signedManifest,
            pkg,
          },
          currentVersion: "0.17.0",
          downloadDirectory: downloads,
          platform: "win32",
          arch: "x64",
          publicKey: oversizedSigned.publicKeyPem,
          install: { kind: "windows-setup" },
        }),
      ).toBeUndefined();
    });
  });

  describe("P3-1: Strict no-symlink traversal for Windows staged trees", () => {
    it("rejects internal relative symlinks inside Windows resources/app and resources/app.asar.unpacked while preserving macOS default", async () => {
      // 1. Internal relative symlink inside Windows resources/app -> REJECTED.
      const appDirFixture = createStagedArchive({ useAppDir: true });
      const appSub = path.join(appDirFixture.stagedDir, "resources", "app");
      symlinkSync("main.js", path.join(appSub, "alias.js"));
      await expect(
        verifyStagedWindowsApp(appDirFixture.stagedDir),
      ).rejects.toThrow(/disallowed symbolic link/i);

      // Default computeBundleTreeManifest (macOS .app bundle mode) still allows internal relative symlinks.
      const macCompatTree = await computeBundleTreeManifest(appSub, undefined);
      expect(macCompatTree.entries["alias.js"]).toBe("symlink:main.js");

      // 2. Internal relative symlink inside Windows resources/app.asar.unpacked -> REJECTED.
      const unpackedFixture = createStagedArchive({ unpackedFile: true });
      const unpackedDir = path.join(
        unpackedFixture.stagedDir,
        "resources",
        "app.asar.unpacked",
      );
      symlinkSync("addon.node", path.join(unpackedDir, "addon-alias.node"));
      await expect(
        verifyStagedWindowsApp(unpackedFixture.stagedDir),
      ).rejects.toThrow(/disallowed symbolic link/i);
    });
  });
});
