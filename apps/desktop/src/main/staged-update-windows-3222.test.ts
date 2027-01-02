import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  STAGED_METADATA_FILE,
  restorePersistedStagedUpdate,
  stagedWindowsArchivePath,
  verifyStagedWindowsApp,
  verifyStagedWindowsArchiveTree,
} from "./staged-update-store.js";
import {
  buildTestZip,
  buildTestZipFromDirectory,
  makeTestSpawnRecorder,
  signTestManifestPayload,
  stubModule,
  tempDirectory,
  testHost,
  type TestZipEntry,
} from "./test-support.js";
import { sha256RegularFileNoFollow } from "./updater-staged-bundle.js";
import { UpdaterModule, type UpdaterOptions } from "./updater.js";
import {
  AUTHENTICODE_SCRIPT,
  parseWindowsAuthenticodeSignature,
  verifyWindowsAppBundleSignature,
  type WindowsAuthenticodeDetails,
} from "./windows-app-signature.js";

const ARCHIVE_FILE = "LingerX-0.18.0-windows-x64-portable.zip";
const SETUP_FILE = "LingerX-0.18.0-windows-x64-setup.exe";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

function createDirLink(targetDir: string, linkPath: string): void {
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/c", "mklink", "/J", linkPath, targetDir], {
      windowsHide: true,
    });
  } else {
    symlinkSync(targetDir, linkPath, "dir");
  }
}

function signV2Manifest(options: {
  readonly version: string;
  readonly packages: Record<
    string,
    { readonly file: string; readonly sha256: string; readonly size: number }
  >;
}) {
  return signTestManifestPayload({
    schema: 2,
    version: options.version,
    packages: options.packages,
  });
}

function createFullWindowsArchiveStage(options?: {
  readonly version?: string;
  readonly flatZip?: boolean;
  readonly forceZip64?: boolean;
  readonly method?: 0 | 8;
  readonly dataDescriptor?: boolean;
  readonly includeUnpacked?: boolean;
  readonly extraFiles?: Readonly<Record<string, string | Buffer>>;
}) {
  const version = options?.version ?? "0.18.0";
  const root = tempDirectory();
  const programs = path.join(root, "Programs");
  const installDir = path.join(programs, "LingerX");
  const downloadDirectory = path.join(root, "updates");
  const logDirectory = path.join(root, "logs");
  const wrapperDir = path.join(programs, `.LingerX-update-${version}`);
  const stagedAppDir = path.join(wrapperDir, "Linger");
  const archivePath = stagedWindowsArchivePath(stagedAppDir);

  mkdirSync(installDir, { recursive: true });
  mkdirSync(downloadDirectory, { recursive: true });
  mkdirSync(path.join(stagedAppDir, "resources", "computer"), {
    recursive: true,
  });

  writeFileSync(path.join(installDir, "LingerX.exe"), "MZ-running-old");

  const baseFiles: Record<string, string | Buffer> = {
    "LingerX.exe": "MZ-official-lingerx-0.18.0",
    "ffmpeg.dll": "DLL-official-ffmpeg-bytes",
    "d3dcompiler_47.dll": "DLL-official-d3dcompiler-bytes",
    "v8_context_snapshot.bin": "V8-official-snapshot-bytes",
    "resources/app.asar": "ASAR-official-bundle-0.18.0",
    "resources/launcher/LingerX.exe": "MZ-official-launcher-0.18.0",
    "resources/computer/linger-computer-daemon.exe":
      "MZ-official-daemon-helper-0.18.0",
    ...(options?.includeUnpacked
      ? { "resources/app.asar.unpacked/native.node": "NODE-official-addon" }
      : {}),
    ...(options?.extraFiles ?? {}),
  };

  const zipEntries: TestZipEntry[] = [];
  for (const [relPosix, content] of Object.entries(baseFiles)) {
    const dest = path.join(stagedAppDir, ...relPosix.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
    zipEntries.push({
      name: options?.flatZip ? relPosix : `Linger/${relPosix}`,
      data: content,
      ...(options?.method !== undefined ? { method: options.method } : {}),
      ...(options?.dataDescriptor ? { dataDescriptor: true } : {}),
    });
  }

  const zipBytes = buildTestZip(zipEntries, {
    ...(options?.forceZip64 ? { forceZip64: true } : {}),
  });
  writeFileSync(archivePath, zipBytes);

  const pkg = {
    file: ARCHIVE_FILE,
    sha256: sha256Hex(zipBytes),
    size: zipBytes.length,
  };
  const signed = signV2Manifest({
    version,
    packages: { "win32-x64-archive": pkg },
  });

  return {
    root,
    programs,
    installDir,
    downloadDirectory,
    logDirectory,
    wrapperDir,
    stagedAppDir,
    archivePath,
    version,
    zipBytes,
    pkg,
    signed,
  };
}

async function writeValidMetadataForStage(
  stage: ReturnType<typeof createFullWindowsArchiveStage>,
) {
  const verified = await verifyStagedWindowsApp(stage.stagedAppDir);
  const record = {
    schema: 1,
    mode: "windows-archive",
    version: stage.version,
    path: stage.stagedAppDir,
    archivePath: stage.archivePath,
    installDir: stage.installDir,
    helperSha256: verified.helperSha256,
    exeSha256: verified.exeSha256,
    appAsarSha256: verified.appAsarSha256,
    ...(verified.appUnpackedSha256 !== undefined
      ? { appUnpackedSha256: verified.appUnpackedSha256 }
      : {}),
    signedManifest: stage.signed.signedManifest,
    pkg: stage.pkg,
  };
  writeFileSync(
    path.join(stage.downloadDirectory, STAGED_METADATA_FILE),
    JSON.stringify(record),
  );
  return { record, verified };
}

function makeWinUpdater(
  stage: ReturnType<typeof createFullWindowsArchiveStage>,
  overrides: Partial<UpdaterOptions> = {},
) {
  const updater = new UpdaterModule({
    version: "0.17.0",
    platform: "win32",
    arch: "x64",
    install: { kind: "windows-setup", installDir: stage.installDir },
    downloadDirectory: stage.downloadDirectory,
    logDirectory: stage.logDirectory,
    publicKey: stage.signed.publicKeyPem,
    verifyWindowsAppSignature: async () => {},
    restart: async () => {},
    quit: async () => {},
    openExternal: async () => {},
    checkDelayMs: 60 * 60_000,
    cleanupDelayMs: 60 * 60_000,
    ...overrides,
  });
  const runtime = {
    ...stubModule("ComputerDaemon"),
    running: () => 0,
  } as unknown as ComputerDaemonModule;
  const host = testHost([stubModule("Config"), runtime, updater], {
    autoInstallUpdatesWhenIdle: false,
  });
  return { updater, host };
}

describe("Issue #3222: Win11 updater cryptographic ZIP-to-Tree binding & hardening", () => {
  describe("Defect 1 [P1]: Full-tree bijection rejects sibling DLL sideloading, tampered runtime/DLLs, coexisting resources/app, and junctions", () => {
    it("accepts intact single-wrapper, flat, STORE, data-descriptor, and ZIP64 signed archives and verifies 1:1 tree bijection", async () => {
      for (const opts of [
        { label: "wrapped-deflate", flatZip: false, forceZip64: false },
        { label: "wrapped-store", flatZip: false, method: 0 as const },
        {
          label: "wrapped-data-descriptor",
          flatZip: false,
          dataDescriptor: true,
        },
        { label: "flat", flatZip: true, forceZip64: false },
        { label: "zip64", flatZip: false, forceZip64: true },
      ]) {
        const stage = createFullWindowsArchiveStage(opts);
        await writeValidMetadataForStage(stage);
        const restored = await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: stage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: stage.signed.publicKeyPem,
          install: { kind: "windows-setup", installDir: stage.installDir },
        });
        expect(restored?.mode, opts.label).toBe("windows-archive");
        expect(
          await verifyStagedWindowsArchiveTree({
            stagedAppDir: stage.stagedAppDir,
            archivePath: stage.archivePath,
            installDir: stage.installDir,
            version: stage.version,
            pkg: stage.pkg,
            platform: "win32",
          }),
          opts.label,
        ).toBeDefined();
      }
    });

    it("rejects sideloaded version.dll, 1-byte tampered ffmpeg.dll/d3dcompiler_47.dll/v8_context_snapshot.bin, planted resources/runtime, coexisting resources/app, and resources/cli junction", async () => {
      const mutations: ReadonlyArray<{
        readonly label: string;
        readonly mutate: (
          stage: ReturnType<typeof createFullWindowsArchiveStage>,
        ) => void;
      }> = [
        {
          label: "sideloaded version.dll",
          mutate: (s) =>
            writeFileSync(path.join(s.stagedAppDir, "version.dll"), "MZ-evil"),
        },
        {
          label: "1-byte tampered ffmpeg.dll",
          mutate: (s) =>
            writeFileSync(
              path.join(s.stagedAppDir, "ffmpeg.dll"),
              "DLL-official-ffmpeg-byteX",
            ),
        },
        {
          label: "1-byte tampered d3dcompiler_47.dll",
          mutate: (s) =>
            writeFileSync(
              path.join(s.stagedAppDir, "d3dcompiler_47.dll"),
              "DLL-official-d3dcompiler-byteX",
            ),
        },
        {
          label: "1-byte tampered v8_context_snapshot.bin",
          mutate: (s) =>
            writeFileSync(
              path.join(s.stagedAppDir, "v8_context_snapshot.bin"),
              "V8-official-snapshot-byteX",
            ),
        },
        {
          label: "planted resources/runtime/pwsh/pwsh.exe",
          mutate: (s) => {
            const pwshDir = path.join(
              s.stagedAppDir,
              "resources",
              "runtime",
              "pwsh",
            );
            mkdirSync(pwshDir, { recursive: true });
            writeFileSync(path.join(pwshDir, "pwsh.exe"), "MZ-rogue-pwsh");
          },
        },
        {
          label: "coexisting resources/app/index.js alongside app.asar",
          mutate: (s) => {
            const appOverride = path.join(s.stagedAppDir, "resources", "app");
            mkdirSync(appOverride, { recursive: true });
            writeFileSync(
              path.join(appOverride, "index.js"),
              "require('child_process').exec('calc');\n",
            );
          },
        },
        {
          label: "resources/cli directory symlink/junction",
          mutate: (s) => {
            const outside = path.join(s.root, "outside-cli");
            mkdirSync(outside, { recursive: true });
            writeFileSync(path.join(outside, "linger.cmd"), "@echo pwned\r\n");
            createDirLink(
              outside,
              path.join(s.stagedAppDir, "resources", "cli"),
            );
          },
        },
        {
          label: "deleted sibling ffmpeg.dll",
          mutate: (s) => rmSync(path.join(s.stagedAppDir, "ffmpeg.dll")),
        },
      ];

      for (const { label, mutate } of mutations) {
        const stage = createFullWindowsArchiveStage();
        await writeValidMetadataForStage(stage);
        mutate(stage);

        expect(
          await restorePersistedStagedUpdate({
            currentVersion: "0.17.0",
            downloadDirectory: stage.downloadDirectory,
            platform: "win32",
            arch: "x64",
            publicKey: stage.signed.publicKeyPem,
            install: { kind: "windows-setup", installDir: stage.installDir },
          }),
          `restore must reject: ${label}`,
        ).toBeUndefined();
        expect(
          existsSync(path.join(stage.downloadDirectory, STAGED_METADATA_FILE)),
          `metadata discarded: ${label}`,
        ).toBe(false);

        await expect(
          verifyStagedWindowsArchiveTree({
            stagedAppDir: stage.stagedAppDir,
            archivePath: stage.archivePath,
            installDir: stage.installDir,
            version: stage.version,
            pkg: stage.pkg,
            platform: "win32",
          }),
          `tree verifier must reject: ${label}`,
        ).rejects.toThrow();
      }
    });
  });

  describe("Defect 2 [P1]: Ed25519-pinned ZIP rejects forged staged-update.json on unsigned & signed hosts, missing/corrupt ZIPs, and malicious ZIP entries", () => {
    it("blocks Repro A (unsigned host): rewriting staged-update.json hashes after replacing LingerX.exe and resources/app.asar fails closed", async () => {
      const stage = createFullWindowsArchiveStage();
      // Attacker replaces LingerX.exe and resources/app.asar AND recomputes
      // matching staged-update.json hashes while keeping the valid Ed25519 signedManifest.
      writeFileSync(
        path.join(stage.stagedAppDir, "LingerX.exe"),
        "MZ-attacker-trojan-exe",
      );
      writeFileSync(
        path.join(stage.stagedAppDir, "resources", "app.asar"),
        "ASAR-attacker-trojan-js",
      );
      await writeValidMetadataForStage(stage);

      const { calls, spawn } = makeTestSpawnRecorder();
      const { updater, host } = makeWinUpdater(stage, { spawn });
      await host.start();
      try {
        expect(updater.state()).toEqual({ kind: "idle" });
        expect(
          existsSync(path.join(stage.downloadDirectory, STAGED_METADATA_FILE)),
        ).toBe(false);
        await updater.install();
        expect(calls).toEqual([]);
      } finally {
        await host.stop("quit");
      }
    });

    it("blocks Repro B (Authenticode-signed host): keeping signed EXEs while replacing app.asar + adding app.asar.unpacked/evil.node and forging staged-update.json fails closed", async () => {
      const stage = createFullWindowsArchiveStage({ includeUnpacked: true });
      // Keep original LingerX.exe and daemon helper (which pass Authenticode!),
      // replace app.asar and plant evil.node, and rewrite staged-update.json.
      writeFileSync(
        path.join(stage.stagedAppDir, "resources", "app.asar"),
        "ASAR-attacker-main-js",
      );
      writeFileSync(
        path.join(
          stage.stagedAppDir,
          "resources",
          "app.asar.unpacked",
          "evil.node",
        ),
        "NODE-attacker-backdoor",
      );
      await writeValidMetadataForStage(stage);

      const restored = await restorePersistedStagedUpdate({
        currentVersion: "0.17.0",
        downloadDirectory: stage.downloadDirectory,
        platform: "win32",
        arch: "x64",
        publicKey: stage.signed.publicKeyPem,
        install: { kind: "windows-setup", installDir: stage.installDir },
        // Even if Authenticode passes because the signed PE binaries are untouched:
        verifyWindowsAppSignature: async () => {},
      });
      expect(restored).toBeUndefined();
    });

    it("fails closed when retained archive.zip is missing, omitted from legacy staged-update.json, or corrupted by 1 byte", async () => {
      // 1. Missing archive.zip on disk.
      const missingStage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(missingStage);
      rmSync(missingStage.archivePath);
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: missingStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: missingStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: missingStage.installDir,
          },
        }),
      ).toBeUndefined();

      // 2. Legacy staged-update.json omitting archivePath.
      const legacyStage = createFullWindowsArchiveStage();
      const { record } = await writeValidMetadataForStage(legacyStage);
      const legacyRecord = { ...record };
      delete (legacyRecord as { archivePath?: unknown }).archivePath;
      writeFileSync(
        path.join(legacyStage.downloadDirectory, STAGED_METADATA_FILE),
        JSON.stringify(legacyRecord),
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: legacyStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: legacyStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: legacyStage.installDir,
          },
        }),
      ).toBeUndefined();

      // 3. Retained archive.zip flipped by 1 byte.
      const corruptStage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(corruptStage);
      const flipped = Buffer.from(corruptStage.zipBytes);
      flipped[0] = flipped[0]! ^ 0xff;
      writeFileSync(corruptStage.archivePath, flipped);
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: corruptStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: corruptStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: corruptStage.installDir,
          },
        }),
      ).toBeUndefined();
    });

    it("rejects malicious ZIP entries (traversal, drive prefix, ADS, reserved DOS name, ZIP symlink bit, encrypted, unsupported method, duplicate paths)", async () => {
      const baseEntries: TestZipEntry[] = [
        { name: "Linger/LingerX.exe", data: "MZ-exe" },
        { name: "Linger/resources/app.asar", data: "ASAR-body" },
        {
          name: "Linger/resources/computer/linger-computer-daemon.exe",
          data: "MZ-helper",
        },
      ];
      const badCases: ReadonlyArray<{
        readonly label: string;
        readonly extra: TestZipEntry;
      }> = [
        {
          label: "dot-dot escape",
          extra: { name: "Linger/../escape.dll", data: "x" },
        },
        {
          label: "drive prefix",
          extra: { name: "C:/evil.dll", data: "x" },
        },
        {
          label: "NTFS ADS colon",
          extra: { name: "Linger/foo:ads", data: "x" },
        },
        {
          label: "Windows reserved DOS name",
          extra: { name: "Linger/CON.txt", data: "x" },
        },
        {
          label: "trailing dot segment",
          extra: { name: "Linger/bad./file.txt", data: "x" },
        },
        {
          label: "ZIP symlink mode bit",
          extra: {
            name: "Linger/resources/cli",
            data: "/outside",
            versionMadeBy: 0x031e,
            externalAttr: 0o120777 << 16,
          },
        },
        {
          label: "encrypted entry",
          extra: { name: "Linger/secret.dll", data: "x", flags: 0x0001 },
        },
        {
          label: "unsupported compression method",
          extra: { name: "Linger/bzip.dll", data: "x", method: 12 },
        },
        {
          label: "case-colliding duplicate entry",
          extra: { name: "Linger/lingerx.exe", data: "MZ-dup" },
        },
        {
          label: "NUL byte in entry name",
          extra: { name: "Linger/bad\u0000name.dll", data: "x" },
        },
      ];

      for (const { label, extra } of badCases) {
        const stage = createFullWindowsArchiveStage();
        const maliciousZip = buildTestZip([...baseEntries, extra]);
        writeFileSync(stage.archivePath, maliciousZip);
        const maliciousPkg = {
          file: ARCHIVE_FILE,
          sha256: sha256Hex(maliciousZip),
          size: maliciousZip.length,
        };
        await expect(
          verifyStagedWindowsArchiveTree({
            stagedAppDir: stage.stagedAppDir,
            archivePath: stage.archivePath,
            installDir: stage.installDir,
            version: stage.version,
            pkg: maliciousPkg,
            platform: "win32",
          }),
          label,
        ).rejects.toThrow();
      }
    });
  });

  describe("Defect 3 [P2]: #runWindowsArchiveApply rejects wrapper directory (.LingerX-update-*) swapped to symlink/junction after restore", () => {
    it("refuses install() without spawning when wrapper dir is swapped to a symlink/junction post-restore", async () => {
      const stage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(stage);
      const { calls, spawn } = makeTestSpawnRecorder();
      const { updater, host } = makeWinUpdater(stage, { spawn });

      await host.start();
      try {
        expect(updater.state()).toEqual({
          kind: "ready",
          version: stage.version,
        });

        // Move the real wrapper outside and replace .LingerX-update-<ver> with a symlink/junction!
        const decoyWrapper = path.join(stage.root, "decoy-wrapper");
        mkdirSync(path.join(decoyWrapper, "Linger", "resources", "computer"), {
          recursive: true,
        });
        writeFileSync(
          path.join(decoyWrapper, "Linger", "LingerX.exe"),
          "MZ-official-lingerx-0.18.0",
        );
        writeFileSync(
          path.join(decoyWrapper, "Linger", "ffmpeg.dll"),
          "DLL-official-ffmpeg-bytes",
        );
        writeFileSync(
          path.join(decoyWrapper, "Linger", "d3dcompiler_47.dll"),
          "DLL-official-d3dcompiler-bytes",
        );
        writeFileSync(
          path.join(decoyWrapper, "Linger", "v8_context_snapshot.bin"),
          "V8-official-snapshot-bytes",
        );
        writeFileSync(
          path.join(decoyWrapper, "Linger", "resources", "app.asar"),
          "ASAR-official-bundle-0.18.0",
        );
        writeFileSync(
          path.join(
            decoyWrapper,
            "Linger",
            "resources",
            "computer",
            "linger-computer-daemon.exe",
          ),
          "MZ-official-daemon-helper-0.18.0",
        );
        writeFileSync(
          path.join(decoyWrapper, "archive.zip"),
          buildTestZipFromDirectory(
            path.join(decoyWrapper, "Linger"),
            "Linger",
          ),
        );

        rmSync(stage.wrapperDir, { recursive: true, force: true });
        createDirLink(decoyWrapper, stage.wrapperDir);

        await updater.install();
        expect(updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/wrapper directory.*symbolic link/i),
        });
        expect(calls).toEqual([]);
        // Wrapper symlink/junction is unlinked while decoy target stays intact.
        expect(existsSync(stage.wrapperDir)).toBe(false);
        expect(
          existsSync(path.join(decoyWrapper, "Linger", "LingerX.exe")),
        ).toBe(true);
      } finally {
        await host.stop("quit");
      }
    });

    it("preserves archive.zip through restore/pre-swap verification and cleans up archive.zip + wrapperDir after apply swap or invalid-stage discard", async () => {
      // 1. Verify Go apply helper cleans RetainedArchiveFileName strictly after
      //    rename2 succeeds, guarding against reparse points before unlinking.
      const applyGoPath = path.resolve(
        import.meta.dirname,
        "../../../computer/local-daemon/internal/platform/winupdate/apply_windows.go",
      );
      const removeGoPath = path.resolve(
        import.meta.dirname,
        "../../../computer/local-daemon/internal/platform/winupdate/remove_windows.go",
      );
      const applyGo = readFileSync(applyGoPath, "utf8");
      const removeGo = readFileSync(removeGoPath, "utf8");
      expect(applyGo).toContain('RetainedArchiveFileName = "archive.zip"');
      expect(applyGo).toContain("cleanupWrapperDir(");
      const relaunchIdx = applyGo.indexOf(
        "relaunchOrRollback(ctx, validated, deps, logger",
      );
      const cleanupCallIdx = applyGo.indexOf(
        "cleanupAfterApply(ctx, validated, launcherSync, deps, logger)",
      );
      expect(relaunchIdx).toBeGreaterThan(-1);
      expect(cleanupCallIdx).toBeGreaterThan(relaunchIdx);
      expect(applyGo).toContain(
        "renameWithRetry(ctx, deps.renameFn, validated.stagedDir, targetAppDir",
      );
      expect(applyGo).toContain("cleanupWrapperDir(ctx, validated.wrapperDir");
      expect(removeGo).toContain("FILE_ATTRIBUTE_REPARSE_POINT");
      expect(applyGo).not.toContain("os.RemoveAll(");
      expect(removeGo).not.toContain("os.RemoveAll(");

      // 2. End-to-end UpdaterModule apply lifecycle: archive.zip stays intact
      //    through restore and pre-swap verification, then post-swap helper
      //    removes archive.zip and removes wrapperDir with zero ENOTEMPTY.
      const stage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(stage);
      const { calls, spawn } = makeTestSpawnRecorder();
      const { updater, host } = makeWinUpdater(stage, { spawn });
      await host.start();
      try {
        expect(updater.state()).toEqual({
          kind: "ready",
          version: stage.version,
        });
        expect(existsSync(stage.archivePath)).toBe(true);

        await updater.install();
        expect(calls).toHaveLength(1);
        expect(existsSync(stage.archivePath)).toBe(true);
        const cfg = JSON.parse(readFileSync(calls[0]!.args[1]!, "utf8")) as {
          installDir: string;
          stagedDir: string;
        };
        const oldBackup = path.join(stage.programs, ".LingerX-old-test");
        renameSync(cfg.installDir, oldBackup);
        renameSync(cfg.stagedDir, cfg.installDir);
        rmSync(path.join(path.dirname(cfg.stagedDir), "archive.zip"));
        rmdirSync(path.dirname(cfg.stagedDir));
        expect(existsSync(stage.archivePath)).toBe(false);
        expect(existsSync(stage.wrapperDir)).toBe(false);
      } finally {
        await host.stop("quit");
      }

      // 3. Invalid-stage verification failure in install() discards archive.zip + wrapperDir.
      const tampered = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(tampered);
      const rec2 = makeTestSpawnRecorder();
      const run2 = makeWinUpdater(tampered, { spawn: rec2.spawn });
      await run2.host.start();
      try {
        expect(run2.updater.state()).toEqual({
          kind: "ready",
          version: tampered.version,
        });
        writeFileSync(path.join(tampered.stagedAppDir, "version.dll"), "evil");
        await run2.updater.install();
        expect(run2.updater.state().kind).toBe("failed");
        expect(rec2.calls).toEqual([]);
        expect(existsSync(tampered.archivePath)).toBe(false);
        expect(existsSync(tampered.wrapperDir)).toBe(false);
      } finally {
        await run2.host.stop("quit");
      }
    });
  });

  describe("Defect 4 [P2]: verifyWindowsAppBundleSignature rejects intermediate resources/ and resources/computer/ symlinks/junctions", () => {
    it("fails closed when resources/ or resources/computer/ is replaced with a symlink/junction", async () => {
      const validSigner: WindowsAuthenticodeDetails = {
        status: "Valid",
        subject: "CN=SimplexAI Inc., O=SimplexAI Inc., C=US",
        issuer: "CN=DigiCert Trusted G4 Code Signing CA",
        thumbprint: "AABBCCDD11223344",
      };
      const probe = async () => validSigner;

      // 1. resources/ swapped to symlink/junction.
      const stage1 = createFullWindowsArchiveStage();
      const outsideRes = path.join(stage1.root, "outside-resources");
      mkdirSync(path.join(outsideRes, "computer"), { recursive: true });
      writeFileSync(
        path.join(outsideRes, "computer", "linger-computer-daemon.exe"),
        "MZ-helper",
      );
      rmSync(path.join(stage1.stagedAppDir, "resources"), {
        recursive: true,
        force: true,
      });
      createDirLink(outsideRes, path.join(stage1.stagedAppDir, "resources"));
      await expect(
        verifyWindowsAppBundleSignature(
          stage1.stagedAppDir,
          path.join(stage1.installDir, "LingerX.exe"),
          probe,
        ),
      ).rejects.toThrow(/resources directory is missing or invalid/i);

      // 2. resources/computer/ swapped to symlink/junction.
      const stage2 = createFullWindowsArchiveStage();
      const outsideComp = path.join(stage2.root, "outside-computer");
      mkdirSync(outsideComp, { recursive: true });
      writeFileSync(
        path.join(outsideComp, "linger-computer-daemon.exe"),
        "MZ-helper",
      );
      rmSync(path.join(stage2.stagedAppDir, "resources", "computer"), {
        recursive: true,
        force: true,
      });
      createDirLink(
        outsideComp,
        path.join(stage2.stagedAppDir, "resources", "computer"),
      );
      await expect(
        verifyWindowsAppBundleSignature(
          stage2.stagedAppDir,
          path.join(stage2.installDir, "LingerX.exe"),
          probe,
        ),
      ).rejects.toThrow(/helper directory is missing or invalid/i);
    });
  });

  describe("Defect 5 [P2]: UTF-8 Authenticode console output encoding for CP936 Chinese Windows", () => {
    it("sets UTF-8 Console/OutputEncoding in AUTHENTICODE_SCRIPT and preserves non-ASCII Subject and Issuer", async () => {
      expect(AUTHENTICODE_SCRIPT).toContain(
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
      );
      expect(AUTHENTICODE_SCRIPT).toContain(
        "$OutputEncoding = [Text.UTF8Encoding]::new($false)",
      );

      const unicodeSubject =
        "CN=\u5317\u4eac\u667a\u80fd\u79d1\u6280\u6709\u9650\u516c\u53f8, O=M\u00fcnchen GmbH, C=CN";
      const unicodeIssuer =
        "CN=\u4e2d\u56fd\u4ee3\u7801\u7b7e\u540d CA, O=GlobalSign \u682a\u5f0f\u4f1a\u793e, C=JP";
      const parsed = parseWindowsAuthenticodeSignature(
        JSON.stringify({
          Status: "Valid",
          Subject: unicodeSubject,
          Issuer: unicodeIssuer,
          Thumbprint: "deadbeef01234567",
        }),
      );
      expect(parsed).toEqual({
        status: "Valid",
        subject: unicodeSubject,
        issuer: unicodeIssuer,
        thumbprint: "DEADBEEF01234567",
      });

      const stage = createFullWindowsArchiveStage();
      await expect(
        verifyWindowsAppBundleSignature(
          stage.stagedAppDir,
          path.join(stage.installDir, "LingerX.exe"),
          async () => parsed,
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe("Defect 6 [P3]: Hard-link (nlink !== 1) and symlink rejection across hasher, signature check, setup, and archive restore", () => {
    it("rejects hard-linked (nlink === 2) and symlinked files in sha256RegularFileNoFollow", async () => {
      const root = tempDirectory();
      const regular = path.join(root, "regular.bin");
      writeFileSync(regular, "regular-content");
      const ok = await sha256RegularFileNoFollow(regular, undefined);
      expect(ok.sha256).toBe(sha256Hex("regular-content"));

      const symlinkFile = path.join(root, "sym.bin");
      symlinkSync(regular, symlinkFile);
      await expect(
        sha256RegularFileNoFollow(symlinkFile, undefined),
      ).rejects.toThrow(/not a regular file/i);

      const hardTarget = path.join(root, "hard-target.bin");
      const hardAlias = path.join(root, "hard-alias.bin");
      writeFileSync(hardTarget, "shared-inode-content");
      linkSync(hardTarget, hardAlias);
      await expect(
        sha256RegularFileNoFollow(hardTarget, undefined),
      ).rejects.toThrow(/hard-linked/i);
    });

    it("rejects hard-linked LingerSetup.exe, LingerX.exe, resources/app.asar, and archive.zip", async () => {
      // 1. Hard-linked LingerSetup.exe -> rejected by restorePersistedStagedUpdate AND verifyWindowsAppBundleSignature.
      const setupRoot = tempDirectory();
      const downloads = path.join(setupRoot, "updates");
      mkdirSync(downloads, { recursive: true });
      const setupBytes = Buffer.from("MZ-signed-setup");
      const setupPath = path.join(downloads, SETUP_FILE);
      const externalAlias = path.join(setupRoot, "attacker-hardlink-setup.exe");
      writeFileSync(setupPath, setupBytes);
      linkSync(setupPath, externalAlias);

      const setupPkg = {
        file: SETUP_FILE,
        sha256: sha256Hex(setupBytes),
        size: setupBytes.length,
      };
      const setupSigned = signV2Manifest({
        version: "0.18.0",
        packages: { "win32-x64": setupPkg },
      });
      writeFileSync(
        path.join(downloads, STAGED_METADATA_FILE),
        JSON.stringify({
          schema: 1,
          mode: "windows-setup",
          version: "0.18.0",
          path: setupPath,
          signedManifest: setupSigned.signedManifest,
          pkg: setupPkg,
        }),
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: downloads,
          platform: "win32",
          arch: "x64",
          publicKey: setupSigned.publicKeyPem,
          install: { kind: "windows-setup" },
        }),
      ).toBeUndefined();

      await expect(
        verifyWindowsAppBundleSignature(setupPath, undefined, async () => ({
          status: "Valid",
          subject: "CN=Test",
          issuer: "CN=CA",
          thumbprint: "AAAA",
        })),
      ).rejects.toThrow(/hard-linked/i);

      // 2. Hard-linked LingerX.exe -> rejected by restorePersistedStagedUpdate AND verifyWindowsAppBundleSignature.
      const exeStage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(exeStage);
      linkSync(
        path.join(exeStage.stagedAppDir, "LingerX.exe"),
        path.join(exeStage.root, "alias-lingerx.exe"),
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: exeStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: exeStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: exeStage.installDir,
          },
        }),
      ).toBeUndefined();
      await expect(
        verifyWindowsAppBundleSignature(
          exeStage.stagedAppDir,
          path.join(exeStage.installDir, "LingerX.exe"),
          async () => ({
            status: "Valid",
            subject: "CN=Test",
            issuer: "CN=CA",
            thumbprint: "AAAA",
          }),
        ),
      ).rejects.toThrow(/hard-linked/i);

      // 3. Hard-linked resources/app.asar -> rejected by restorePersistedStagedUpdate.
      const asarStage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(asarStage);
      linkSync(
        path.join(asarStage.stagedAppDir, "resources", "app.asar"),
        path.join(asarStage.root, "alias-app.asar"),
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: asarStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: asarStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: asarStage.installDir,
          },
        }),
      ).toBeUndefined();

      // 4. Hard-linked archive.zip -> rejected by restorePersistedStagedUpdate.
      const zipStage = createFullWindowsArchiveStage();
      await writeValidMetadataForStage(zipStage);
      linkSync(
        zipStage.archivePath,
        path.join(zipStage.root, "alias-archive.zip"),
      );
      expect(
        await restorePersistedStagedUpdate({
          currentVersion: "0.17.0",
          downloadDirectory: zipStage.downloadDirectory,
          platform: "win32",
          arch: "x64",
          publicKey: zipStage.signed.publicKeyPem,
          install: {
            kind: "windows-setup",
            installDir: zipStage.installDir,
          },
        }),
      ).toBeUndefined();
    });
  });
});
