import { execFileSync } from "node:child_process";
import {
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  SOLID_ZSTD_COMPRESSION_LEVEL,
  SOLID_ZSTD_WINDOW_LOG,
  buildZstdCompressParams,
} from "../../scripts/build-app-bundles.mjs";

import {
  extractMacUpdateArchive,
  isZstdTarArchive,
  nativeSourceAvailable,
  selectUpdatePackage,
  zstPackageFor,
} from "./archive-extract.js";
import { hasNativePostgres } from "./local-server.js";
import { tempDirectory } from "./test-support.js";
import type { UpdateManifest } from "./update-manifest.js";
import { validateTarListing } from "./updater.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

describe("archive-extract", () => {
  it("recognizes .tar.zst and .tzst update archives", () => {
    expect(isZstdTarArchive("/tmp/LingerX-0.6.0-macos-arm64.app.tar.zst")).toBe(
      true,
    );
    expect(isZstdTarArchive("/tmp/app.TZST")).toBe(true);
    expect(isZstdTarArchive("/tmp/LingerX-0.6.0-macos-arm64.app.tar.gz")).toBe(
      false,
    );
  });

  it("selects *-zst packages on macOS/Linux while preserving v0.5.0 and Windows fallback", () => {
    const dualManifest: UpdateManifest = {
      schema: 2,
      version: "0.6.0",
      packages: {
        "darwin-arm64": {
          file: "LingerX-0.6.0-macos-arm64.app.tar.gz",
          sha256: SHA_A,
          size: 375_000_000,
        },
        "darwin-arm64-zst": {
          file: "LingerX-0.6.0-macos-arm64.app.tar.zst",
          sha256: SHA_B,
          size: 246_000_000,
        },
        "linux-x64": {
          file: "LingerX-0.6.0-linux-x64.tar.gz",
          sha256: SHA_A,
          size: 323_000_000,
        },
        "linux-x64-zst": {
          file: "LingerX-0.6.0-linux-x64.tar.zst",
          sha256: SHA_B,
          size: 235_000_000,
        },
        "win32-x64": {
          file: "LingerX-0.6.0-windows-x64-setup.exe",
          sha256: SHA_A,
          size: 290_000_000,
        },
        "win32-x64-archive": {
          file: "LingerX-0.6.0-windows-x64-portable.zip",
          sha256: SHA_C,
          size: 330_000_000,
        },
      },
    };

    expect(zstPackageFor(dualManifest, "darwin", "arm64")?.file).toBe(
      "LingerX-0.6.0-macos-arm64.app.tar.zst",
    );
    expect(
      selectUpdatePackage(dualManifest, "app-bundle", "darwin", "arm64")
        .selectedPkg?.file,
    ).toBe("LingerX-0.6.0-macos-arm64.app.tar.zst");
    expect(
      selectUpdatePackage(dualManifest, "download", "linux", "x64").selectedPkg
        ?.file,
    ).toBe("LingerX-0.6.0-linux-x64.tar.zst");
    const winWithDir = selectUpdatePackage(
      dualManifest,
      "windows-setup",
      "win32",
      "x64",
      true,
    );
    expect(winWithDir.selectedPkg?.file).toBe(
      "LingerX-0.6.0-windows-x64-portable.zip",
    );
    expect(winWithDir.archivePkg?.file).toBe(
      "LingerX-0.6.0-windows-x64-portable.zip",
    );
    expect(
      selectUpdatePackage(dualManifest, "windows-setup", "win32", "x64", false)
        .selectedPkg?.file,
    ).toBe("LingerX-0.6.0-windows-x64-setup.exe");

    const legacyManifest: UpdateManifest = {
      schema: 2,
      version: "0.5.0",
      packages: {
        "darwin-arm64": {
          file: "LingerX-0.5.0-macos-arm64.app.tar.gz",
          sha256: SHA_A,
          size: 375_000_000,
        },
      },
    };
    expect(
      selectUpdatePackage(legacyManifest, "app-bundle", "darwin", "arm64")
        .selectedPkg?.file,
    ).toBe("LingerX-0.5.0-macos-arm64.app.tar.gz");
  });

  it("extracts both .app.tar.zst (--long=27) and .app.tar.gz while preserving symlinks and enforcing listing validation", async () => {
    if (process.platform === "win32") return;
    const root = tempDirectory();
    const src = path.join(root, "src");
    const appDir = path.join(src, "LingerX.app", "Contents", "MacOS");
    await mkdir(appDir, { recursive: true });
    await writeFile(path.join(appDir, "LingerX"), "#!/bin/sh\necho ok\n");
    await symlink("LingerX", path.join(appDir, "LingerX-link"));

    const rawTar = path.join(root, "app.tar");
    const gzArchive = path.join(root, "LingerX-0.6.0-macos-arm64.app.tar.gz");
    const zstArchive = path.join(root, "LingerX-0.6.0-macos-arm64.app.tar.zst");
    execFileSync("tar", ["-cf", rawTar, "-C", src, "LingerX.app"]);
    execFileSync("tar", ["-czf", gzArchive, "-C", src, "LingerX.app"]);
    await writeFile(
      zstArchive,
      zstdCompressSync(await readFile(rawTar), {
        params: {
          [zlibConstants.ZSTD_c_compressionLevel]: 19,
          [zlibConstants.ZSTD_c_windowLog]: 27,
          [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
        },
      }),
    );

    const outZst = path.join(root, "out-zst");
    await mkdir(outZst, { recursive: true });
    await extractMacUpdateArchive(zstArchive, outZst, {
      validateListing: validateTarListing,
      tarBin: "tar",
    });
    expect(
      await readFile(
        path.join(outZst, "LingerX.app", "Contents", "MacOS", "LingerX"),
        "utf8",
      ),
    ).toContain("echo ok");
    expect(
      await readlink(
        path.join(outZst, "LingerX.app", "Contents", "MacOS", "LingerX-link"),
      ),
    ).toBe("LingerX");

    const outGz = path.join(root, "out-gz");
    await mkdir(outGz, { recursive: true });
    await extractMacUpdateArchive(gzArchive, outGz, {
      validateListing: validateTarListing,
      tarBin: "tar",
    });
    expect(
      await readFile(
        path.join(outGz, "LingerX.app", "Contents", "MacOS", "LingerX"),
        "utf8",
      ),
    ).toContain("echo ok");

    // Rejects escaping symlinks inside a .tar.zst archive before extraction.
    const badSrc = path.join(root, "bad-src");
    await mkdir(path.join(badSrc, "LingerX.app"), { recursive: true });
    await symlink(
      "../../../etc/passwd",
      path.join(badSrc, "LingerX.app", "escape"),
    );
    const badTar = path.join(root, "bad.tar");
    const badZst = path.join(root, "bad.app.tar.zst");
    execFileSync("tar", ["-cf", badTar, "-C", badSrc, "LingerX.app"]);
    await writeFile(badZst, zstdCompressSync(await readFile(badTar)));
    const outBad = path.join(root, "out-bad");
    await mkdir(outBad, { recursive: true });
    await expect(
      extractMacUpdateArchive(badZst, outBad, {
        validateListing: validateTarListing,
        tarBin: "tar",
      }),
    ).rejects.toThrow("escapes staging directory");
  });

  it("detects flattened native postgres directories and falls back to legacy archives", async () => {
    const installerDir = tempDirectory();
    const target = `${process.platform}-${process.arch}`;
    const pgDir = path.join(installerDir, "native", "postgres");
    await mkdir(pgDir, { recursive: true });
    await writeFile(
      path.join(installerDir, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        nativeSources: [
          {
            target,
            directory: "native/postgres",
            manifestFile: "native/postgres/.linger-bundle.json",
            manifestSha256: SHA_A,
            manifestBytes: 128,
            sha256: SHA_B,
            bytes: 1024,
            postgresVersion: "17.10",
            pgvectorVersion: "0.8.6",
          },
        ],
      }),
      "utf8",
    );

    expect(hasNativePostgres(installerDir, target, {})).toBe(true);
    expect(
      nativeSourceAvailable(
        [{ target, directory: "native/missing" }],
        target,
        installerDir,
      ),
    ).toBe(false);
    const legacyArchive = path.join(installerDir, "native", "pg.tar.gz");
    await writeFile(legacyArchive, "gz");
    expect(
      nativeSourceAvailable(
        [{ target, directory: "native/missing", file: "native/pg.tar.gz" }],
        target,
        installerDir,
      ),
    ).toBe(true);
  });

  it("configures build-app-bundles with solid -19 --long=27 zstd and graceful fallbacks", () => {
    expect(SOLID_ZSTD_COMPRESSION_LEVEL).toBe(19);
    expect(SOLID_ZSTD_WINDOW_LOG).toBe(27);
    const profiles = buildZstdCompressParams({ workers: 2 });
    expect(profiles.length).toBeGreaterThanOrEqual(2);
    expect(profiles[0]?.[zlibConstants.ZSTD_c_compressionLevel]).toBe(19);
    expect(profiles[0]?.[zlibConstants.ZSTD_c_windowLog]).toBe(27);
    expect(profiles[0]?.[zlibConstants.ZSTD_c_enableLongDistanceMatching]).toBe(
      1,
    );
    expect(profiles[0]?.[zlibConstants.ZSTD_c_nbWorkers]).toBe(2);
  });
});
