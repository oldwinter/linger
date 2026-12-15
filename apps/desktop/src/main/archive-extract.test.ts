import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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
  coreComponentZstPackageFor,
  extractMacUpdateArchive,
  isZstdTarArchive,
  nativeSourceAvailable,
  selectUpdatePackage,
  zstPackageFor,
} from "./archive-extract.js";
import { hasNativePostgres } from "./local-server.js";
import { tempDirectory } from "./test-support.js";
import {
  DEFAULT_FEED_URL,
  packageFor,
  resolvePackageUrl,
  type UpdateManifest,
} from "./update-manifest.js";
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

  it("selects cross-tag Plan A components[core] .tar.zst on packs-vX.Y.Z while keeping v0.6.0-v0.8.0 clients on vX.Y.Z .tar.gz", () => {
    const planAManifest: UpdateManifest = {
      schema: 2,
      version: "0.9.0",
      packages: {
        "darwin-arm64": {
          file: "LingerX-0.9.0-macos-arm64.app.tar.gz",
          sha256: SHA_A,
          size: 375_000_000,
        },
        "linux-x64": {
          file: "LingerX-0.9.0-linux-x64.tar.gz",
          sha256: SHA_A,
          size: 323_000_000,
        },
        "win32-x64": {
          file: "LingerX-0.9.0-windows-x64-setup.exe",
          sha256: SHA_A,
          size: 290_000_000,
        },
        "win32-x64-archive": {
          file: "LingerX-0.9.0-windows-x64-portable.zip",
          sha256: SHA_C,
          size: 330_000_000,
        },
      },
      components: [
        {
          id: "core",
          targets: {
            "darwin-arm64": {
              url: "download/packs-v0.9.0/LingerX-0.9.0-macos-arm64.app.tar.zst",
              sizeBytes: 246_000_000,
              sha256: SHA_B,
              format: "tar.zst",
            },
            "linux-x64": {
              url: "download/packs-v0.9.0/LingerX-0.9.0-linux-x64.tar.zst",
              sizeBytes: 235_000_000,
              sha256: SHA_B,
              format: "tar.zst",
            },
            "win32-x64": {
              url: "download/v0.9.0/LingerX-0.9.0-windows-x64-portable.zip",
              sizeBytes: 330_000_000,
              sha256: SHA_C,
              format: "zip",
            },
          },
        },
      ],
    };

    // Shipped v0.6.0-v0.8.0 clients only inspect `packages` (`zstPackageFor ?? packageFor`).
    // Because `*-zst` keys are intentionally omitted from `packages`, old clients seamlessly
    // fall back to `.tar.gz` hosted on `v0.9.0` without ever hitting a 404.
    expect(zstPackageFor(planAManifest, "darwin", "arm64")).toBeUndefined();
    expect(zstPackageFor(planAManifest, "linux", "x64")).toBeUndefined();
    expect(packageFor(planAManifest, "darwin", "arm64")?.file).toBe(
      "LingerX-0.9.0-macos-arm64.app.tar.gz",
    );
    expect(packageFor(planAManifest, "linux", "x64")?.file).toBe(
      "LingerX-0.9.0-linux-x64.tar.gz",
    );

    // New v0.9.0+ clients resolve solid `.tar.zst` from `components[core]` on `packs-v0.9.0`.
    const macCoreZst = coreComponentZstPackageFor(
      planAManifest,
      "darwin",
      "arm64",
    );
    expect(macCoreZst).toEqual({
      file: "LingerX-0.9.0-macos-arm64.app.tar.zst",
      url: "download/packs-v0.9.0/LingerX-0.9.0-macos-arm64.app.tar.zst",
      sha256: SHA_B,
      size: 246_000_000,
    });
    const macSelected = selectUpdatePackage(
      planAManifest,
      "app-bundle",
      "darwin",
      "arm64",
    ).selectedPkg;
    expect(macSelected).toEqual(macCoreZst);
    expect(
      resolvePackageUrl(DEFAULT_FEED_URL, "0.9.0", macSelected!).toString(),
    ).toBe(
      "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-macos-arm64.app.tar.zst",
    );

    const linuxSelected = selectUpdatePackage(
      planAManifest,
      "download",
      "linux",
      "x64",
    ).selectedPkg;
    expect(linuxSelected?.url).toBe(
      "download/packs-v0.9.0/LingerX-0.9.0-linux-x64.tar.zst",
    );

    // Windows stays on win32-x64-archive (.zip) hosted on `v0.9.0`.
    const winSelected = selectUpdatePackage(
      planAManifest,
      "windows-setup",
      "win32",
      "x64",
      true,
    ).selectedPkg;
    expect(winSelected?.file).toBe("LingerX-0.9.0-windows-x64-portable.zip");
    expect(
      resolvePackageUrl(DEFAULT_FEED_URL, "0.9.0", winSelected!).toString(),
    ).toBe(
      "https://github.com/oldwinter/linger/releases/download/v0.9.0/LingerX-0.9.0-windows-x64-portable.zip",
    );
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

  it("blocks crafted .tar.zst hardlink-to-symlink and APFS case-variant symlink chain escapes before extraction (#1094)", async () => {
    if (process.platform === "win32") return;
    const makeUstarHeader = (
      name: string,
      typeFlag: string,
      size: number,
      linkName = "",
    ): Buffer => {
      const header = Buffer.alloc(512, 0);
      Buffer.from(name, "utf8").copy(header, 0);
      header.write("0000755\0", 100, "ascii");
      header.write("0000000\0", 108, "ascii");
      header.write("0000000\0", 116, "ascii");
      header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
      header.write("00000000000\0", 136, "ascii");
      header.fill(0x20, 148, 156);
      header.write(typeFlag, 156, 1, "ascii");
      if (linkName) Buffer.from(linkName, "utf8").copy(header, 157);
      header.write("ustar\0", 257, "ascii");
      header.write("00", 263, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
      return header;
    };

    const root = tempDirectory();
    const outer = path.join(root, "outer");
    const staging = path.join(outer, "staging");
    await mkdir(staging, { recursive: true });

    // 1. Hardlink-to-symlink escape: sub/a/up -> ../.., escape_alias link to sub/a/up
    const hardlinkTar = Buffer.concat([
      makeUstarHeader("sub/", "5", 0),
      makeUstarHeader("sub/a/", "5", 0),
      makeUstarHeader("sub/a/up", "2", 0, "../.."),
      makeUstarHeader("escape_alias", "1", 0, "sub/a/up"),
      Buffer.alloc(1024, 0),
    ]);
    const hardlinkZst = path.join(root, "hardlink-escape.app.tar.zst");
    await writeFile(hardlinkZst, zstdCompressSync(hardlinkTar));
    await expect(
      extractMacUpdateArchive(hardlinkZst, staging, {
        validateListing: validateTarListing,
        tarBin: "tar",
      }),
    ).rejects.toThrow(/hardlink cannot target a symlink/i);
    expect(existsSync(path.join(staging, "escape_alias"))).toBe(false);

    // 2. APFS case-insensitive symlink chain escape: dir1/dir2/up -> ../.., hop -> DIR1/dir2/up/..
    const apfsTar = Buffer.concat([
      makeUstarHeader("dir1/", "5", 0),
      makeUstarHeader("dir1/dir2/", "5", 0),
      makeUstarHeader("dir1/dir2/up", "2", 0, "../.."),
      makeUstarHeader("hop", "2", 0, "DIR1/dir2/up/.."),
      Buffer.alloc(1024, 0),
    ]);
    const apfsZst = path.join(root, "apfs-case-escape.app.tar.zst");
    await writeFile(apfsZst, zstdCompressSync(apfsTar));
    await expect(
      extractMacUpdateArchive(apfsZst, staging, {
        validateListing: validateTarListing,
        tarBin: "tar",
      }),
    ).rejects.toThrow(/escapes staging directory/i);
    expect(existsSync(path.join(staging, "hop"))).toBe(false);
  });

  it("rejects hardlink-to-symlink, case-variant symlink chains, and conflicting symlink listings in validateTarListing (#1094)", () => {
    const dest = path.join(tempDirectory(), "stage");
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/",
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/a/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/a/up -> ../..",
          "hrw-r--r-- 0 user staff 0 Dec 5 04:00 escape_alias link to sub/a/up",
          "-rw-r--r-- 0 user staff 5 Dec 5 04:00 escape_alias/written.txt",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/hardlink cannot target a symlink/i);
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/",
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/a/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 sub/a/up -> ../..",
          "hrw-r--r-- 0 user staff 0 Dec 5 04:00 escape_alias link to SUB/a/up",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/hardlink cannot target a symlink/i);
    expect(() =>
      validateTarListing(
        "hrw-r--r-- 0 user staff 0 Dec 5 04:00 alias link to undeclared.txt",
        dest,
      ),
    ).toThrow(/previously declared regular file/i);
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 dir1/",
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 dir1/dir2/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 dir1/dir2/up -> ../..",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 hop -> DIR1/dir2/up/..",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/escapes staging directory/i);
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 target/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 sub -> target",
          "-rw-r--r-- 0 user staff 5 Dec 5 04:00 SUB/written.txt",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/traverses through a symlink/i);
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 a/",
          "-rw-r--r-- 0 user staff 5 Dec 5 04:00 a/node",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 A/NODE -> ..",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/conflicting symlink/i);
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 LingerX.app/",
          "-rw-r--r-- 0 user staff 42 Dec 5 04:00 LingerX.app/file.txt",
          "hrw-r--r-- 0 user staff 0 Dec 5 04:00 LingerX.app/file-hard.txt link to LingerX.app/file.txt",
        ].join("\n"),
        dest,
      ),
    ).not.toThrow();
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
