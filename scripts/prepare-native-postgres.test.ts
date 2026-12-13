import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SOURCES,
  WINDOWS_POSTGRES,
  WINDOWS_RUNTIME,
  assertArchiveEntries,
  assertTarget,
  createRuntimeArchive,
  deduplicateSharedLibraries,
  nativeLibraryChanges,
  peImports,
  prunePostgresPrefix,
  verifySource,
  verifyWindowsPostgresDependencies,
  windowsRuntimeFiles,
} from "./prepare-native-postgres.mjs";

function makePe64WithImports(dllNames: string[]): Buffer {
  const file = Buffer.alloc(0x1000, 0);
  file.write("MZ", 0);
  file.writeUInt32LE(0x40, 0x3c);
  file.writeUInt32LE(0x4550, 0x40);
  file.writeUInt16LE(1, 0x46);
  file.writeUInt16LE(240, 0x54);
  const optional = 0x58;
  file.writeUInt16LE(0x20b, optional);
  if (dllNames.length > 0) file.writeUInt32LE(0x1000, optional + 120);
  const section = optional + 240;
  file.writeUInt32LE(0x1000, section + 12);
  file.writeUInt32LE(0xc00, section + 16);
  file.writeUInt32LE(0x200, section + 20);
  let nameRva = 0x1400;
  for (let index = 0; index < dllNames.length; index++) {
    const entryOffset = 0x200 + index * 20;
    file.writeUInt32LE(nameRva, entryOffset + 12);
    const fileOffset = 0x200 + (nameRva - 0x1000);
    file.write(`${dllNames[index]}\0`, fileOffset, "latin1");
    nameRva += dllNames[index]!.length + 1;
  }
  return file;
}

describe("native PostgreSQL publisher", () => {
  it("rejects source corruption before extraction", () => {
    expect(() => verifySource(Buffer.from("modified"), "0".repeat(64))).toThrow(
      "checksum mismatch",
    );
  });
  it("only builds for its actual supported host", () => {
    expect(() => assertTarget("../../root", "darwin-arm64")).toThrow(
      "Unsupported",
    );
    expect(() => assertTarget("linux-x64", "darwin-arm64")).toThrow("host");
    expect(assertTarget("linux-x64", "linux-x64")).toBe("linux-x64");
    // pgvector for Windows needs MSVC, so Windows also builds on Windows.
    expect(() => assertTarget("win32-x64", "linux-x64")).toThrow("host");
    expect(assertTarget("win32-x64", "win32-x64")).toBe("win32-x64");
  });
  it("rejects traversal, absolute paths and unexpected archive roots", () => {
    for (const entry of [
      "../evil",
      "/etc/passwd",
      "pg/../../evil",
      "other/bin",
    ])
      expect(() => assertArchiveEntries([entry], "pg")).toThrow("Unsafe");
    expect(() =>
      assertArchiveEntries(["pg/", "pg/src/file"], "pg"),
    ).not.toThrow();
  });
});

it("pins Windows PostgreSQL to the same release as the source build", () => {
  expect(WINDOWS_POSTGRES.version).toBe(SOURCES.postgres.version);
  expect(WINDOWS_POSTGRES.url).toContain(
    `postgresql-${SOURCES.postgres.version}-1-windows-x64-binaries.zip`,
  );
  // EDB entries sit under one root; pgAdmin and StackBuilder stay out.
  expect(() =>
    assertArchiveEntries(
      ["pgsql/bin/postgres.exe", "pgsql/pgAdmin 4/x.py"],
      WINDOWS_POSTGRES.root,
    ),
  ).not.toThrow();
  expect(WINDOWS_POSTGRES.keep).not.toContain("pgAdmin 4");
});

it("ships the newest x64 Visual C++ runtime the EDB zip leaves out", async () => {
  const redist = mkdtempSync(path.join(os.tmpdir(), "vc-redist-"));
  try {
    await expect(windowsRuntimeFiles(undefined)).rejects.toThrow(
      "Native Tools Command Prompt",
    );
    for (const crt of ["Microsoft.VC142.CRT", "Microsoft.VC143.CRT"])
      mkdirSync(path.join(redist, "x64", crt), { recursive: true });
    mkdirSync(path.join(redist, "x64", "Microsoft.VC143.OPENMP"));
    expect(await windowsRuntimeFiles(redist)).toEqual(
      WINDOWS_RUNTIME.map((name) =>
        path.join(redist, "x64", "Microsoft.VC143.CRT", name),
      ),
    );
    expect(WINDOWS_RUNTIME).toContain("vcruntime140.dll");
  } finally {
    rmSync(redist, { recursive: true, force: true });
  }
});

it("relocates only actual Mach-O dependencies, ignoring static archive member headers", () => {
  const prefix = "/private/build/prefix";
  expect(
    nativeLibraryChanges(`${prefix}/lib/libecpg.a(member.o):\n`, prefix, "lib"),
  ).toEqual([]);
  expect(
    nativeLibraryChanges(
      `${prefix}/bin/psql:\n\t${prefix}/lib/libpq.5.dylib (compatibility version 5.0.0)\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)`,
      prefix,
      "bin",
    ),
  ).toEqual([
    [`${prefix}/lib/libpq.5.dylib`, "@loader_path/../lib/libpq.5.dylib"],
  ]);
});

it("prunes Unix build/doc/locale artifacts and collapses libpq symlink chains into one regular file", async () => {
  for (const target of ["darwin-arm64", "linux-x64"] as const) {
    const temporary = mkdtempSync(
      path.join(os.tmpdir(), `postgres-prune-${target}-`),
    );
    try {
      const prefix = path.join(temporary, "prefix");
      for (const dir of [
        "bin",
        "lib/pgxs",
        "lib/pkgconfig",
        "include/server",
        "share/doc",
        "share/man",
        "share/locale/fr/LC_MESSAGES",
        "share/extension",
      ])
        mkdirSync(path.join(prefix, dir), { recursive: true });
      for (const bin of [
        "postgres",
        "initdb",
        "pg_ctl",
        "psql",
        "pg_dump",
        "pg_restore",
        "ecpg",
        "pgbench",
        "pg_test_fsync",
        "pg_test_timing",
        "pg_config",
      ])
        writeFileSync(path.join(prefix, "bin", bin), bin);
      writeFileSync(path.join(prefix, "include/server/postgres.h"), "h");
      writeFileSync(path.join(prefix, "lib/libpq.a"), "static");
      writeFileSync(path.join(prefix, "lib/libecpg.a"), "static-ecpg");
      writeFileSync(path.join(prefix, "lib/pkgconfig/libpq.pc"), "pc");
      writeFileSync(path.join(prefix, "lib/pgxs/Makefile"), "pgxs");
      writeFileSync(
        path.join(prefix, "share/locale/fr/LC_MESSAGES/postgres-17.mo"),
        "mo",
      );
      writeFileSync(path.join(prefix, "share/extension/vector.control"), "v");
      if (target === "darwin-arm64") {
        writeFileSync(path.join(prefix, "lib/libpq.5.17.dylib"), "libpq-bytes");
        symlinkSync("libpq.5.17.dylib", path.join(prefix, "lib/libpq.5.dylib"));
        symlinkSync("libpq.5.17.dylib", path.join(prefix, "lib/libpq.dylib"));
        writeFileSync(path.join(prefix, "lib/libecpg.6.dylib"), "ecpg");
        writeFileSync(path.join(prefix, "lib/vector.dylib"), "vector");
      } else {
        writeFileSync(path.join(prefix, "lib/libpq.so.5.17"), "libpq-bytes");
        symlinkSync("libpq.so.5.17", path.join(prefix, "lib/libpq.so.5"));
        symlinkSync("libpq.so.5.17", path.join(prefix, "lib/libpq.so"));
        writeFileSync(path.join(prefix, "lib/libpgtypes.so.3"), "pgtypes");
        writeFileSync(path.join(prefix, "lib/vector.so"), "vector");
      }

      await prunePostgresPrefix(prefix, target);

      expect(existsSync(path.join(prefix, "include"))).toBe(false);
      expect(existsSync(path.join(prefix, "lib/pgxs"))).toBe(false);
      expect(existsSync(path.join(prefix, "lib/pkgconfig"))).toBe(false);
      expect(existsSync(path.join(prefix, "share/doc"))).toBe(false);
      expect(existsSync(path.join(prefix, "share/man"))).toBe(false);
      expect(existsSync(path.join(prefix, "share/locale"))).toBe(false);
      expect(
        existsSync(path.join(prefix, "share/extension/vector.control")),
      ).toBe(true);
      expect(readdirSync(path.join(prefix, "bin")).sort()).toEqual([
        "initdb",
        "pg_ctl",
        "pg_dump",
        "pg_restore",
        "postgres",
        "psql",
      ]);
      const expectedSoname =
        target === "darwin-arm64" ? "libpq.5.dylib" : "libpq.so.5";
      const expectedVector =
        target === "darwin-arm64" ? "vector.dylib" : "vector.so";
      expect(readdirSync(path.join(prefix, "lib")).sort()).toEqual([
        expectedSoname,
        expectedVector,
      ]);
      const libpqInfo = lstatSync(path.join(prefix, "lib", expectedSoname));
      expect(libpqInfo.isFile() && !libpqInfo.isSymbolicLink()).toBe(true);
      expect(
        readFileSync(path.join(prefix, "lib", expectedSoname), "utf8"),
      ).toBe("libpq-bytes");
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
});

it("prunes Windows EDB dev/GUI/locale bloat and verifies PE DLL import closure", async () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "postgres-win-prune-"));
  try {
    const prefix = path.join(temporary, "prefix");
    for (const dir of [
      "bin",
      "lib/pgxs",
      "lib/pkgconfig",
      "include",
      "share/locale/ru/LC_MESSAGES",
      "share/doc",
      "share/extension",
    ])
      mkdirSync(path.join(prefix, dir), { recursive: true });

    // Core binaries + required DLLs (including ICU dependency chain).
    writeFileSync(
      path.join(prefix, "bin/postgres.exe"),
      makePe64WithImports(["KERNEL32.dll", "icuuc67.dll", "icuin67.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/psql.exe"),
      makePe64WithImports(["KERNEL32.dll", "libpq.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/libpq.dll"),
      makePe64WithImports(["KERNEL32.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/icuin67.dll"),
      makePe64WithImports(["icuuc67.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/icuuc67.dll"),
      makePe64WithImports(["icudt67.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/icudt67.dll"),
      makePe64WithImports([]),
    );
    writeFileSync(
      path.join(prefix, "lib/vector.dll"),
      makePe64WithImports(["postgres.exe"]),
    );

    // Unused EDB files that must be pruned.
    for (const extra of [
      "bin/stackbuilder.exe",
      "bin/wxmsw3210u_core_vc_x64_custom.dll",
      "bin/wxbase3210u_vc_x64_custom.dll",
      "bin/libcurl.dll",
      "bin/libcurl.lib",
      "bin/ecpg.exe",
      "bin/libecpg.dll",
      "bin/libecpg_compat.dll",
      "bin/libpgtypes.dll",
      "bin/pgbench.exe",
      "bin/pg_test_fsync.exe",
      "bin/pg_test_timing.exe",
      "bin/pg_config.exe",
      "bin/icuio67.dll",
      "bin/icutu67.dll",
      "lib/postgres.lib",
      "lib/wxmsw32u_core.lib",
      "lib/libpgcommon.a",
      "include/postgres.h",
      "share/locale/ru/LC_MESSAGES/postgres-17.mo",
      "share/doc/readme.txt",
    ])
      writeFileSync(path.join(prefix, extra), "unused");

    expect(
      peImports(readFileSync(path.join(prefix, "bin/postgres.exe"))),
    ).toEqual(["KERNEL32.dll", "icuuc67.dll", "icuin67.dll"]);

    await prunePostgresPrefix(prefix, "win32-x64");
    expect(existsSync(path.join(prefix, "include"))).toBe(false);
    expect(existsSync(path.join(prefix, "share/locale"))).toBe(false);
    expect(existsSync(path.join(prefix, "lib/postgres.lib"))).toBe(false);
    expect(existsSync(path.join(prefix, "lib/libpgcommon.a"))).toBe(false);
    expect(existsSync(path.join(prefix, "bin/stackbuilder.exe"))).toBe(false);
    expect(
      existsSync(path.join(prefix, "bin/wxmsw3210u_core_vc_x64_custom.dll")),
    ).toBe(false);
    expect(existsSync(path.join(prefix, "bin/libcurl.dll"))).toBe(false);
    expect(existsSync(path.join(prefix, "bin/icuio67.dll"))).toBe(false);
    expect(existsSync(path.join(prefix, "bin/icudt67.dll"))).toBe(true);
    expect(existsSync(path.join(prefix, "lib/vector.dll"))).toBe(true);

    // Dependency verification succeeds while ICU DLLs are present.
    await expect(
      verifyWindowsPostgresDependencies(prefix),
    ).resolves.toBeUndefined();

    // Removing a transitively imported DLL (icudt67.dll) must fail verification.
    rmSync(path.join(prefix, "bin/icudt67.dll"));
    await expect(verifyWindowsPostgresDependencies(prefix)).rejects.toThrow(
      "bin/icuuc67.dll -> icudt67.dll",
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

it("deduplicateSharedLibraries is a no-op for non-Unix targets", async () => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), "postgres-dedup-win-"));
  try {
    writeFileSync(path.join(temporary, "libpq.dll"), "dll");
    await deduplicateSharedLibraries(temporary, "win32-x64");
    expect(readdirSync(temporary)).toEqual(["libpq.dll"]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

it("publishes only regular files even when PostgreSQL installs hardlinked timezone aliases", async () => {
  const temporary = mkdtempSync(
    path.join(os.tmpdir(), "postgres-archive-test-"),
  );
  try {
    const prefix = path.join(temporary, "prefix");
    mkdirSync(prefix);
    writeFileSync(path.join(prefix, "original"), "runtime-data");
    linkSync(path.join(prefix, "original"), path.join(prefix, "hardlink"));
    symlinkSync("original", path.join(prefix, "symlink"));
    const archive = path.join(temporary, "runtime.tar.gz");
    await createRuntimeArchive(prefix, archive);
    const listing = spawnSync("tar", ["-tvzf", archive], { encoding: "utf8" });
    expect(listing.status).toBe(0);
    expect(
      listing.stdout.split("\n").filter((line) => /^[hl]/.test(line)),
    ).toEqual([]);
    expect(listing.stdout).toContain("original");
    expect(listing.stdout).toContain("hardlink");
    expect(listing.stdout).toContain("symlink");
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

it("excludes macOS AppleDouble metadata entries from published runtime archives", async () => {
  const temporary = mkdtempSync(
    path.join(os.tmpdir(), "postgres-appledouble-test-"),
  );
  try {
    const prefix = path.join(temporary, "prefix");
    const extDir = path.join(prefix, "share", "extension");
    mkdirSync(extDir, { recursive: true });
    const controlPath = path.join(extDir, "plpgsql.control");
    writeFileSync(controlPath, "default_version = '1.0'\n");
    writeFileSync(
      path.join(extDir, "._plpgsql.control"),
      Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]),
    );
    if (process.platform === "darwin") {
      const attr = spawnSync(
        "xattr",
        ["-w", "com.linger.appledouble.test", "1", controlPath],
        { encoding: "utf8" },
      );
      expect(attr.status).toBe(0);
    }
    const archive = path.join(temporary, "runtime.tar.gz");
    await createRuntimeArchive(prefix, archive);
    const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listing.status).toBe(0);
    const entries = listing.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    expect(entries.some((entry) => entry.endsWith("/plpgsql.control"))).toBe(
      true,
    );
    expect(
      entries.filter((entry) => path.posix.basename(entry).startsWith("._")),
    ).toEqual([]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
