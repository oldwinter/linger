import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WINDOWS_CLI_CMD_WRAPPER_CONTENT,
  WINDOWS_CLI_SHIM_REL_PARTS,
  WINDOWS_CURRENT_POINTER_FILE,
  WINDOWS_HEALTHY_VERSIONS_FILE,
  WINDOWS_LAUNCHER_REL_PARTS,
  WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS,
  WINDOWS_LEGACY_INSTALLER_STUB_CONTENT,
} from "./windows-install-layout.js";
import {
  cleanupVersionedWindowsInstall,
  syncOuterWindowsLauncher,
} from "./windows-versioned-gc.js";

const tempDirs: string[] = [];

function mkInstallDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-win-gc-"));
  tempDirs.push(dir);
  return dir;
}

function seedVersion(
  installDir: string,
  dirName: string,
  options: { readonly launcherBytes?: Buffer } = {},
): string {
  const versionDir = path.join(installDir, dirName);
  mkdirSync(versionDir, { recursive: true });
  writeFileSync(path.join(versionDir, "LingerX.exe"), `electron-${dirName}`);
  if (options.launcherBytes !== undefined) {
    const launcherPath = path.join(versionDir, ...WINDOWS_LAUNCHER_REL_PARTS);
    mkdirSync(path.dirname(launcherPath), { recursive: true });
    writeFileSync(launcherPath, options.launcherBytes);
    const cliShimPath = path.join(versionDir, ...WINDOWS_CLI_SHIM_REL_PARTS);
    mkdirSync(path.dirname(cliShimPath), { recursive: true });
    writeFileSync(cliShimPath, Buffer.from(`cli-shim-${dirName}`));
  }
  return versionDir;
}

function seedLegacyFlatFiles(installDir: string): void {
  writeFileSync(path.join(installDir, "ffmpeg.dll"), "dll");
  writeFileSync(path.join(installDir, "icudtl.dat"), "icu");
  writeFileSync(path.join(installDir, "resources.pak"), "pak");
  writeFileSync(path.join(installDir, "LICENSES.chromium.html"), "lic");
  writeFileSync(path.join(installDir, "version"), "0.2.8");
  mkdirSync(path.join(installDir, "locales"), { recursive: true });
  writeFileSync(path.join(installDir, "locales", "en-US.pak"), "en");
  mkdirSync(path.join(installDir, "swiftshader"), { recursive: true });
  mkdirSync(path.join(installDir, "resources", "cli"), { recursive: true });
  mkdirSync(path.join(installDir, "resources", "computer"), {
    recursive: true,
  });
  mkdirSync(path.join(installDir, "resources", "runtime"), { recursive: true });
  mkdirSync(path.join(installDir, "resources", "launcher"), {
    recursive: true,
  });
  writeFileSync(path.join(installDir, "resources", "linger.ico"), "ico");
  // Compatibility markers preserved for pre-versioned NSIS uninstallers.
  writeFileSync(path.join(installDir, "resources", "stops-services"), "");
  // Pre-versioned flat resources/app bloat (hundreds of MB in real installs)
  // alongside the full legacy installer.js.
  mkdirSync(
    path.join(installDir, "resources", "app", "dist", "installer", "native"),
    { recursive: true },
  );
  writeFileSync(
    path.join(
      installDir,
      "resources",
      "app",
      "dist",
      "installer",
      "native",
      "postgres.tar.zst",
    ),
    "heavy-native-archive",
  );
  writeFileSync(
    path.join(installDir, "resources", "app", "package.json"),
    '{"name":"legacy-flat"}',
  );
  writeFileSync(
    path.join(installDir, ...WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS),
    "// large legacy flat installer script\n".repeat(10),
  );
  writeFileSync(path.join(installDir, "Uninstall LingerX.exe"), "nsis");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cleanupVersionedWindowsInstall", () => {
  it("refuses to delete any legacy flat files or old versions before startupVerified is true", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const prevDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: Buffer.from("thin-launcher-0.2.8"),
    });
    const oldestDir = seedVersion(installDir, "app-0.2.7", {
      launcherBytes: Buffer.from("thin-launcher-0.2.7"),
    });
    seedLegacyFlatFiles(installDir);
    const displacedExe = path.join(installDir, ".LingerX-legacy-exe-nsis.exe");
    writeFileSync(displacedExe, "legacy-flat-exe");
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );

    const omitted = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
    });
    const unverified = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: false,
    });
    expect(omitted).toEqual({
      ran: false,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(unverified).toEqual({
      ran: false,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(existsSync(activeDir)).toBe(true);
    expect(existsSync(prevDir)).toBe(true);
    expect(existsSync(oldestDir)).toBe(true);
    expect(existsSync(displacedExe)).toBe(true);
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
    expect(existsSync(path.join(installDir, "resources", "computer"))).toBe(
      true,
    );
  });

  it("sweeps only confirmed legacy flat files and 2+ generation old app-* folders after startupVerified, preserving unknown files of any extension and 1 prior rollback version", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const prevHealthyDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: Buffer.from("thin-launcher-0.2.8"),
    });
    const oldestDir = seedVersion(installDir, "app-0.2.7", {
      launcherBytes: Buffer.from("thin-launcher-0.2.7"),
    });
    seedLegacyFlatFiles(installDir);
    const displacedExe = path.join(installDir, ".LingerX-legacy-exe-nsis.exe");
    writeFileSync(displacedExe, "legacy-flat-exe");
    // Seed unknown user files sharing Electron extensions + custom subdirectories.
    const unknownPaths = [
      path.join(installDir, "custom.dll"),
      path.join(installDir, "my-theme.pak"),
      path.join(installDir, "user-model.bin"),
      path.join(installDir, "user-data.dat"),
      path.join(installDir, "user-notes.txt"),
      path.join(installDir, "custom-user-dir", "plugin.dll"),
      path.join(installDir, "resources", "user-extra.txt"),
      path.join(installDir, "resources", "app", "user-plugin.txt"),
      path.join(installDir, "resources", "app", "dist", "custom-dir", "x.dat"),
      path.join(
        installDir,
        "resources",
        "app",
        "dist",
        "installer",
        "user-keep.bin",
      ),
    ];
    for (const unknownPath of unknownPaths) {
      mkdirSync(path.dirname(unknownPath), { recursive: true });
      writeFileSync(unknownPath, "preserve-me");
    }
    // Seed legacy flat CLI wrappers that must migrate before resources/computer is swept.
    mkdirSync(path.join(installDir, "bin"), { recursive: true });
    writeFileSync(
      path.join(installDir, "bin", "linger.cmd"),
      '@echo off\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
      "ascii",
    );
    writeFileSync(
      path.join(installDir, "bin", "lingerx.cmd"),
      '@echo off\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
      "ascii",
    );
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );

    const result = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
    });

    expect(result).toEqual({
      ran: true,
      outerConfirmed: true,
      sweptLegacyFlat: true,
    });
    expect(existsSync(activeDir)).toBe(true);
    // Most-recent prior healthy version is retained for rollback safety; 2+ older is swept.
    expect(existsSync(prevHealthyDir)).toBe(true);
    expect(existsSync(oldestDir)).toBe(false);
    expect(existsSync(displacedExe)).toBe(false);
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(false);
    expect(existsSync(path.join(installDir, "locales"))).toBe(false);
    expect(existsSync(path.join(installDir, "swiftshader"))).toBe(false);
    expect(existsSync(path.join(installDir, "LICENSES.chromium.html"))).toBe(
      false,
    );
    expect(existsSync(path.join(installDir, "version"))).toBe(false);
    expect(existsSync(path.join(installDir, "resources", "computer"))).toBe(
      false,
    );
    expect(existsSync(path.join(installDir, "resources", "launcher"))).toBe(
      false,
    );
    expect(existsSync(path.join(installDir, "resources", "linger.ico"))).toBe(
      false,
    );
    // Legacy flat resources/app bloat is swept and replaced with the 1-line stub.
    expect(
      existsSync(
        path.join(
          installDir,
          "resources",
          "app",
          "dist",
          "installer",
          "native",
          "postgres.tar.zst",
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(path.join(installDir, "resources", "app", "package.json")),
    ).toBe(false);
    // CLI wrappers migrated to versioned-layout resolver.
    expect(
      readFileSync(path.join(installDir, "bin", "linger.cmd"), "utf8"),
    ).toBe(WINDOWS_CLI_CMD_WRAPPER_CONTENT);
    expect(
      readFileSync(path.join(installDir, "bin", "lingerx.cmd"), "utf8"),
    ).toBe(WINDOWS_CLI_CMD_WRAPPER_CONTENT);
    // Every unknown user file/directory stayed 100% intact.
    for (const unknownPath of unknownPaths) {
      expect(existsSync(unknownPath), `unknown path ${unknownPath}`).toBe(true);
      expect(readFileSync(unknownPath, "utf8")).toBe("preserve-me");
    }
    // Preserved invariants.
    expect(existsSync(path.join(installDir, "LingerX.exe"))).toBe(true);
    expect(existsSync(path.join(installDir, "Uninstall LingerX.exe"))).toBe(
      true,
    );
    expect(existsSync(path.join(installDir, "current.json"))).toBe(true);
    expect(
      existsSync(path.join(installDir, "resources", "stops-services")),
    ).toBe(true);
    expect(
      readFileSync(
        path.join(installDir, ...WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS),
        "utf8",
      ),
    ).toBe(WINDOWS_LEGACY_INSTALLER_STUB_CONTENT);
  });

  it("directly detects and replaces a legacy flat outer LingerX.exe by SHA-256 without any sidecar marker before sweeping flat DLLs", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    seedLegacyFlatFiles(installDir);
    // Outer LingerX.exe is still the old flat Electron binary and NO sidecar exists.
    writeFileSync(
      path.join(installDir, "LingerX.exe"),
      Buffer.from("legacy-flat-electron-0.2.8"),
    );
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );
    const info = vi.fn();

    const result = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
      log: { info, warn: vi.fn() },
    });

    expect(result).toEqual({
      ran: true,
      outerConfirmed: true,
      sweptLegacyFlat: true,
    });
    expect(readFileSync(path.join(installDir, "LingerX.exe"))).toEqual(
      thinBytes,
    );
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(false);
    expect(info).toHaveBeenCalledWith("update.outer_launcher_swapped", {
      version: "0.2.9",
    });
  });

  it("never sweeps legacy flat DLLs/resources when outer LingerX.exe swap fails, and restores displaced outer LingerX.exe", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const legacyExeBytes = Buffer.from("legacy-flat-electron-0.2.8");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const prevDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: Buffer.from("thin-launcher-0.2.8"),
    });
    const oldestDir = seedVersion(installDir, "app-0.2.7", {
      launcherBytes: Buffer.from("thin-launcher-0.2.7"),
    });
    seedLegacyFlatFiles(installDir);
    const outerExe = path.join(installDir, "LingerX.exe");
    writeFileSync(outerExe, legacyExeBytes);
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );

    // First rename displaces outer LingerX.exe; second rename promoting the new
    // thin launcher fails; third rename restores displaced outer LingerX.exe.
    let calls = 0;
    const { rename } = await import("node:fs/promises");
    const result = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
      renameFn: async (from, to) => {
        calls += 1;
        if (calls === 2) {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        }
        await rename(from, to);
      },
      log: { info: vi.fn(), warn: vi.fn() },
    });

    expect(result).toEqual({
      ran: true,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(readFileSync(outerExe)).toEqual(legacyExeBytes);
    // Flat runtime files stay intact so legacy outer LingerX.exe still launches.
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
    expect(existsSync(path.join(installDir, "locales", "en-US.pak"))).toBe(
      true,
    );
    expect(existsSync(path.join(installDir, "resources", "computer"))).toBe(
      true,
    );
    expect(
      existsSync(
        path.join(
          installDir,
          "resources",
          "app",
          "dist",
          "installer",
          "native",
          "postgres.tar.zst",
        ),
      ),
    ).toBe(true);
    // Most-recent prior version stays for rollback; 2+ older folder is swept.
    expect(existsSync(prevDir)).toBe(true);
    expect(existsSync(oldestDir)).toBe(false);
  });

  it("refuses to sweep legacy flat files when bundled thin launcher is missing or a symlink", async () => {
    const installDir = mkInstallDir();
    const activeDir = seedVersion(installDir, "app-0.2.9");
    seedLegacyFlatFiles(installDir);
    writeFileSync(path.join(installDir, "LingerX.exe"), "legacy-flat");
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );

    const missingResult = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
    });
    expect(missingResult).toEqual({
      ran: true,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);

    // Also reject a symlinked bundled launcher.
    const outsideFile = path.join(mkInstallDir(), "evil.exe");
    writeFileSync(outsideFile, "evil");
    const launcherPath = path.join(activeDir, ...WINDOWS_LAUNCHER_REL_PARTS);
    mkdirSync(path.dirname(launcherPath), { recursive: true });
    try {
      symlinkSync(outsideFile, launcherPath);
    } catch {
      return;
    }
    const symlinkResult = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
    });
    expect(symlinkResult.outerConfirmed).toBe(false);
    expect(symlinkResult.sweptLegacyFlat).toBe(false);
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
  });

  it("refuses GC when runningVersionDir does not match current.json, preserves protected and rollback dirs, and skips GC when current.json is corrupt", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const priorDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: thinBytes,
    });
    const protectedDir = seedVersion(installDir, "app-0.2.10", {
      launcherBytes: thinBytes,
    });
    const staleDir = seedVersion(installDir, "app-0.2.7", {
      launcherBytes: thinBytes,
    });
    seedLegacyFlatFiles(installDir);
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);

    // Corrupt current.json aborts GC without touching anything.
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      "{not-json",
    );
    const skipped = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
    });
    expect(skipped).toEqual({
      ran: false,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(existsSync(staleDir)).toBe(true);

    // Valid current.json pointing to app-0.2.9 while running app-0.2.8 MUST abort GC
    // (proving unbooted active version never cleans prior install or flat files).
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );
    const mismatched = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: priorDir,
      startupVerified: true,
    });
    expect(mismatched).toEqual({
      ran: false,
      outerConfirmed: false,
      sweptLegacyFlat: false,
    });
    expect(existsSync(staleDir)).toBe(true);
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);

    // Once activeDir itself boots healthy, sweeps only staleDir while preserving
    // activeDir, protectedDir (failed newer app-0.2.10), AND healthy predecessor
    // priorDir (app-0.2.8) — failed protectedDir MUST NOT consume the rollback slot!
    const ran = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
      protectedDirs: new Set([protectedDir]),
      retainPreviousCount: 1,
    });
    expect(ran.ran).toBe(true);
    expect(ran.outerConfirmed).toBe(true);
    expect(ran.sweptLegacyFlat).toBe(true);
    expect(existsSync(activeDir)).toBe(true);
    expect(existsSync(protectedDir)).toBe(true);
    expect(existsSync(priorDir)).toBe(true);
    expect(existsSync(staleDir)).toBe(false);
    const healthyRecord = JSON.parse(
      readFileSync(
        path.join(installDir, WINDOWS_HEALTHY_VERSIONS_FILE),
        "utf8",
      ),
    ) as { schema: number; verified: string[] };
    expect(healthyRecord.schema).toBe(1);
    expect(healthyRecord.verified).toContain("app-0.2.9");
  });

  it("preserves unrelated app-* user files/dirs and prefix-sharing installer files during production GC (Finding 2)", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const priorDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: thinBytes,
    });
    const staleDir = seedVersion(installDir, "app-0.2.7", {
      launcherBytes: thinBytes,
    });
    seedLegacyFlatFiles(installDir);
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );
    // Seed exact Finding 2 user files that share app-* or installer prefixes.
    const appNotes = path.join(installDir, "app-notes.txt");
    const appDataDir = path.join(installDir, "app-data");
    const appDataFile = path.join(appDataDir, "personal.md");
    const fakeSemverUserDir = path.join(installDir, "app-9.9.9");
    const fakeSemverUserFile = path.join(fakeSemverUserDir, "personal.md");
    const unknownDll = path.join(installDir, "unknown.dll");
    const customDat = path.join(installDir, "resources", "app", "custom.dat");
    const runtimeNotes = path.join(
      installDir,
      "resources",
      "app",
      "dist",
      "installer",
      "runtime-notes.txt",
    );
    const personalTxt = path.join(
      installDir,
      "resources",
      "app",
      "dist",
      "installer",
      "personal.txt",
    );
    const bundledKit = path.join(
      installDir,
      "resources",
      "app",
      "dist",
      "installer",
      "bundled-localmodels-kit.tgz",
    );
    mkdirSync(appDataDir, { recursive: true });
    mkdirSync(fakeSemverUserDir, { recursive: true });
    writeFileSync(appNotes, "keep-app-notes");
    writeFileSync(appDataFile, "keep-personal-md");
    writeFileSync(fakeSemverUserFile, "keep-unmanaged-semver-dir");
    writeFileSync(unknownDll, "keep-unknown-dll");
    writeFileSync(customDat, "keep-custom-dat");
    writeFileSync(runtimeNotes, "keep-runtime-notes");
    writeFileSync(personalTxt, "keep-personal-txt");
    writeFileSync(bundledKit, "sweep-bundled-kit");
    // Transient old launcher backup IS swept; genuine unknown files are NOT.
    const oldLauncher = path.join(installDir, ".LingerX-old-launcher-nsis.exe");
    writeFileSync(oldLauncher, "sweep-old-launcher");

    const res = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
    });
    expect(res).toEqual({
      ran: true,
      outerConfirmed: true,
      sweptLegacyFlat: true,
    });
    expect(readFileSync(appNotes, "utf8")).toBe("keep-app-notes");
    expect(readFileSync(appDataFile, "utf8")).toBe("keep-personal-md");
    expect(readFileSync(fakeSemverUserFile, "utf8")).toBe(
      "keep-unmanaged-semver-dir",
    );
    expect(readFileSync(unknownDll, "utf8")).toBe("keep-unknown-dll");
    expect(readFileSync(customDat, "utf8")).toBe("keep-custom-dat");
    expect(readFileSync(runtimeNotes, "utf8")).toBe("keep-runtime-notes");
    expect(readFileSync(personalTxt, "utf8")).toBe("keep-personal-txt");
    expect(existsSync(bundledKit)).toBe(false);
    expect(existsSync(oldLauncher)).toBe(false);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(priorDir)).toBe(true);
    expect(existsSync(activeDir)).toBe(true);
  });

  it("keeps healthy predecessor app-0.2.8 even when an unverified newer app-0.2.10 exists without protectedDirs (Finding 3)", async () => {
    const installDir = mkInstallDir();
    const thinBytes = Buffer.from("thin-launcher-0.2.9");
    const activeDir = seedVersion(installDir, "app-0.2.9", {
      launcherBytes: thinBytes,
    });
    const healthyPrevDir = seedVersion(installDir, "app-0.2.8", {
      launcherBytes: thinBytes,
    });
    const unverifiedNewerDir = seedVersion(installDir, "app-0.2.10", {
      launcherBytes: thinBytes,
    });
    writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
    writeFileSync(
      path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
      JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
    );
    writeFileSync(
      path.join(installDir, WINDOWS_HEALTHY_VERSIONS_FILE),
      JSON.stringify({ schema: 1, verified: ["app-0.2.8"] }),
    );

    const res = await cleanupVersionedWindowsInstall({
      installDir,
      runningVersionDir: activeDir,
      startupVerified: true,
      retainPreviousCount: 1,
    });
    expect(res.ran).toBe(true);
    expect(existsSync(activeDir)).toBe(true);
    expect(existsSync(healthyPrevDir)).toBe(true);
    expect(existsSync(unverifiedNewerDir)).toBe(false);
  });

  it("aborts GC completely when installDir itself is a symlink or junction, leaving outside launcher, DLLs, and resources untouched", async () => {
    for (const linkType of ["junction", "dir"] as const) {
      const outsideInstall = mkInstallDir();
      const thinBytes = Buffer.from("thin-launcher-0.2.9");
      const legacyOuterBytes = Buffer.from("outside-legacy-flat-exe");
      const activeDir = seedVersion(outsideInstall, "app-0.2.9", {
        launcherBytes: thinBytes,
      });
      const oldDir = seedVersion(outsideInstall, "app-0.2.8", {
        launcherBytes: Buffer.from("thin-launcher-0.2.8"),
      });
      seedLegacyFlatFiles(outsideInstall);
      const outsideStub = path.join(
        outsideInstall,
        ...WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS,
      );
      writeFileSync(outsideStub, "DO-NOT-OVERWRITE-ROOT");
      writeFileSync(path.join(outsideInstall, "LingerX.exe"), legacyOuterBytes);
      writeFileSync(
        path.join(outsideInstall, WINDOWS_CURRENT_POINTER_FILE),
        JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
      );

      const linkParent = mkInstallDir();
      const installLink = path.join(linkParent, "Linger");
      try {
        symlinkSync(outsideInstall, installLink, linkType);
      } catch (error) {
        if (
          linkType === "dir" &&
          (error as NodeJS.ErrnoException).code === "EPERM"
        ) {
          continue;
        }
        throw error;
      }

      const warn = vi.fn();
      const result = await cleanupVersionedWindowsInstall({
        installDir: installLink,
        runningVersionDir: activeDir,
        startupVerified: true,
        log: { info: vi.fn(), warn },
      });

      expect(result).toEqual({
        ran: false,
        outerConfirmed: false,
        sweptLegacyFlat: false,
      });
      // Outer launcher, legacy DLLs, older app-*, and resources inside outsideInstall are all untouched.
      expect(readFileSync(path.join(outsideInstall, "LingerX.exe"))).toEqual(
        legacyOuterBytes,
      );
      expect(existsSync(path.join(outsideInstall, "ffmpeg.dll"))).toBe(true);
      expect(existsSync(oldDir)).toBe(true);
      expect(existsSync(path.join(outsideInstall, "resources", "cli"))).toBe(
        true,
      );
      expect(readFileSync(outsideStub, "utf8")).toBe("DO-NOT-OVERWRITE-ROOT");
      expect(warn).toHaveBeenCalledWith("update.cleanup_skipped_unsafe_path", {
        path: ".",
      });

      // Calling syncOuterWindowsLauncher directly with a symlinked installDir
      // must also refuse without writing or swapping outside LingerX.exe.
      const directSync = await syncOuterWindowsLauncher({
        installDir: installLink,
        activeVersionDir: activeDir,
        version: "0.2.9",
        log: { info: vi.fn(), warn },
      });
      expect(directSync).toEqual({ confirmed: false, swapped: false });
      expect(readFileSync(path.join(outsideInstall, "LingerX.exe"))).toEqual(
        legacyOuterBytes,
      );
    }
  });

  it("refuses to sweep or write compat stub through a symlink or junction at resources, dist, installer, installer.js, or bin", async () => {
    const setupVersioned = () => {
      const installDir = mkInstallDir();
      const thinBytes = Buffer.from("thin-launcher-0.2.9");
      const activeDir = seedVersion(installDir, "app-0.2.9", {
        launcherBytes: thinBytes,
      });
      writeFileSync(path.join(installDir, "LingerX.exe"), thinBytes);
      writeFileSync(
        path.join(installDir, WINDOWS_CURRENT_POINTER_FILE),
        JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
      );
      return { installDir, activeDir };
    };

    // 1. resources/app/dist symlink/junction pointing outside installDir
    //    (covers both existing outside installer.js and non-existent installer/ dir).
    //    Keep "junction" unconditional and guard "dir" on unprivileged Windows EPERM.
    for (const linkType of ["junction", "dir"] as const) {
      const { installDir, activeDir } = setupVersioned();
      const outside = mkInstallDir();
      mkdirSync(path.join(outside, "installer"), { recursive: true });
      const outsideStub = path.join(outside, "installer", "installer.js");
      const outsideSecret = path.join(outside, "keep-me.txt");
      writeFileSync(outsideStub, "DO-NOT-OVERWRITE");
      writeFileSync(outsideSecret, "intact");

      mkdirSync(path.join(installDir, "resources", "app"), { recursive: true });
      const siblingBloat = path.join(
        installDir,
        "resources",
        "app",
        "package.json",
      );
      writeFileSync(siblingBloat, '{"name":"bloat"}');
      try {
        symlinkSync(
          outside,
          path.join(installDir, "resources", "app", "dist"),
          linkType,
        );
      } catch (error) {
        if (
          linkType === "dir" &&
          (error as NodeJS.ErrnoException).code === "EPERM"
        ) {
          continue;
        }
        throw error;
      }

      const res = await cleanupVersionedWindowsInstall({
        installDir,
        runningVersionDir: activeDir,
        startupVerified: true,
        log: { info: vi.fn(), warn: vi.fn() },
      });

      expect(res).toEqual({
        ran: true,
        outerConfirmed: true,
        sweptLegacyFlat: false,
      });
      expect(readFileSync(outsideStub, "utf8")).toBe("DO-NOT-OVERWRITE");
      expect(readFileSync(outsideSecret, "utf8")).toBe("intact");
      // Preflight aborts the entire resources/app sweep when any chain segment is unsafe.
      expect(existsSync(siblingBloat)).toBe(true);
    }

    // 2. resources/app/dist junction into empty outside dir must NOT create outside/installer/installer.js.
    {
      const { installDir, activeDir } = setupVersioned();
      const outsideEmpty = mkInstallDir();
      mkdirSync(path.join(installDir, "resources", "app"), { recursive: true });
      symlinkSync(
        outsideEmpty,
        path.join(installDir, "resources", "app", "dist"),
        "junction",
      );

      const res = await cleanupVersionedWindowsInstall({
        installDir,
        runningVersionDir: activeDir,
        startupVerified: true,
      });

      expect(res.sweptLegacyFlat).toBe(false);
      expect(existsSync(path.join(outsideEmpty, "installer"))).toBe(false);
    }

    // 3. resources/app/dist/installer/installer.js as a file symlink pointing outside installDir.
    {
      const { installDir, activeDir } = setupVersioned();
      const outside = mkInstallDir();
      const outsideTarget = path.join(outside, "target.js");
      writeFileSync(outsideTarget, "ORIGINAL-OUTSIDE-FILE");
      const installerDir = path.join(
        installDir,
        "resources",
        "app",
        "dist",
        "installer",
      );
      mkdirSync(installerDir, { recursive: true });
      let fileLinkCreated = false;
      try {
        symlinkSync(outsideTarget, path.join(installerDir, "installer.js"));
        fileLinkCreated = true;
      } catch {
        // File symlinks may require Developer Mode on unprivileged Windows hosts.
      }
      if (fileLinkCreated) {
        const res = await cleanupVersionedWindowsInstall({
          installDir,
          runningVersionDir: activeDir,
          startupVerified: true,
        });

        expect(res.sweptLegacyFlat).toBe(false);
        expect(readFileSync(outsideTarget, "utf8")).toBe(
          "ORIGINAL-OUTSIDE-FILE",
        );
      }
    }

    // 4. resources itself as a junction/symlink pointing outside installDir.
    {
      const { installDir, activeDir } = setupVersioned();
      const outsideResources = mkInstallDir();
      mkdirSync(path.join(outsideResources, "cli"), { recursive: true });
      writeFileSync(path.join(outsideResources, "cli", "tool.exe"), "keep");
      symlinkSync(
        outsideResources,
        path.join(installDir, "resources"),
        "junction",
      );

      const res = await cleanupVersionedWindowsInstall({
        installDir,
        runningVersionDir: activeDir,
        startupVerified: true,
      });

      expect(res).toEqual({
        ran: true,
        outerConfirmed: true,
        sweptLegacyFlat: false,
      });
      expect(
        readFileSync(path.join(outsideResources, "cli", "tool.exe"), "utf8"),
      ).toBe("keep");
    }

    // 5. bin as a junction/symlink pointing outside installDir must preserve legacy resources/computer.
    {
      const { installDir, activeDir } = setupVersioned();
      seedLegacyFlatFiles(installDir);
      const outsideBin = mkInstallDir();
      writeFileSync(path.join(outsideBin, "linger.cmd"), "DO-NOT-OVERWRITE");
      symlinkSync(outsideBin, path.join(installDir, "bin"), "junction");

      const res = await cleanupVersionedWindowsInstall({
        installDir,
        runningVersionDir: activeDir,
        startupVerified: true,
      });

      expect(res.outerConfirmed).toBe(true);
      expect(readFileSync(path.join(outsideBin, "linger.cmd"), "utf8")).toBe(
        "DO-NOT-OVERWRITE",
      );
      expect(existsSync(path.join(installDir, "resources", "computer"))).toBe(
        true,
      );
    }

    // 6. bin/linger-cli.exe sync succeeds on safe regular bin dir and preserves
    //    legacy resources/computer when bin/linger-cli.exe is a symlink.
    {
      const { installDir, activeDir } = setupVersioned();
      seedLegacyFlatFiles(installDir);
      const binDir = path.join(installDir, "bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(path.join(binDir, "linger.cmd"), "old-wrapper");
      writeFileSync(path.join(binDir, "lingerx.cmd"), "old-wrapper");

      const res = await cleanupVersionedWindowsInstall({
        installDir,
        runningVersionDir: activeDir,
        startupVerified: true,
      });
      expect(res.outerConfirmed).toBe(true);
      expect(readFileSync(path.join(binDir, "linger-cli.exe"), "utf8")).toBe(
        "cli-shim-app-0.2.9",
      );
      expect(readFileSync(path.join(binDir, "linger.cmd"), "utf8")).toBe(
        WINDOWS_CLI_CMD_WRAPPER_CONTENT,
      );
      expect(existsSync(path.join(installDir, "resources", "computer"))).toBe(
        false,
      );
    }
  });
});
