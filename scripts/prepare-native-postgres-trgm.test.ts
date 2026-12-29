import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PG_TRGM_DEFAULT_VERSION,
  PG_TRGM_EXTENSION_SCRIPTS,
  SOURCES,
  prunePostgresPrefix,
  verifyRequiredPostgresExtensions,
  verifyWindowsPostgresDependencies,
} from "./prepare-native-postgres.mjs";

type Target = "darwin-arm64" | "linux-x64" | "win32-x64";

// Independently pinned PostgreSQL 17 contrib/pg_trgm file list so tests catch
// accidental truncation or drift in the production manifest constant itself.
const EXPECTED_PG17_TRGM_DEFAULT_VERSION = "1.6";
const EXPECTED_PG17_TRGM_SCRIPTS = [
  "pg_trgm--1.0--1.1.sql",
  "pg_trgm--1.1--1.2.sql",
  "pg_trgm--1.2--1.3.sql",
  "pg_trgm--1.3.sql",
  "pg_trgm--1.3--1.4.sql",
  "pg_trgm--1.4--1.5.sql",
  "pg_trgm--1.5--1.6.sql",
] as const;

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

function extSuffixFor(target: Target): string {
  if (target === "win32-x64") return "dll";
  if (target === "darwin-arm64") return "dylib";
  return "so";
}

function seedFullExtensionManifest(prefix: string, target: Target): void {
  for (const dir of ["bin", "lib", "share/extension"])
    mkdirSync(path.join(prefix, dir), { recursive: true });
  const suffix = extSuffixFor(target);
  if (target === "win32-x64") {
    writeFileSync(
      path.join(prefix, "bin/postgres.exe"),
      makePe64WithImports(["KERNEL32.dll"]),
    );
    writeFileSync(
      path.join(prefix, "bin/helper.dll"),
      makePe64WithImports(["KERNEL32.dll"]),
    );
    writeFileSync(
      path.join(prefix, `lib/vector.${suffix}`),
      makePe64WithImports(["postgres.exe"]),
    );
    writeFileSync(
      path.join(prefix, `lib/pg_trgm.${suffix}`),
      makePe64WithImports(["postgres.exe", "helper.dll"]),
    );
  } else {
    writeFileSync(path.join(prefix, "bin/postgres"), "pg");
    writeFileSync(path.join(prefix, `lib/vector.${suffix}`), "vector");
    writeFileSync(path.join(prefix, `lib/pg_trgm.${suffix}`), "trgm");
  }
  writeFileSync(
    path.join(prefix, "share/extension/vector.control"),
    `default_version = '${SOURCES.pgvector.version}'\n`,
  );
  writeFileSync(
    path.join(
      prefix,
      `share/extension/vector--${SOURCES.pgvector.version}.sql`,
    ),
    "-- pgvector\n",
  );
  writeFileSync(
    path.join(prefix, "share/extension/pg_trgm.control"),
    `default_version = '${EXPECTED_PG17_TRGM_DEFAULT_VERSION}'\nmodule_pathname = '$libdir/pg_trgm'\nrelocatable = true\ntrusted = true\n`,
  );
  for (const script of EXPECTED_PG17_TRGM_SCRIPTS) {
    writeFileSync(path.join(prefix, "share/extension", script), "-- pg_trgm\n");
  }
}

describe("native PostgreSQL pg_trgm packaging", () => {
  it("pins the exact 7-script PostgreSQL 17 pg_trgm manifest independently", () => {
    expect(PG_TRGM_DEFAULT_VERSION).toBe(EXPECTED_PG17_TRGM_DEFAULT_VERSION);
    expect([...PG_TRGM_EXTENSION_SCRIPTS]).toEqual([
      ...EXPECTED_PG17_TRGM_SCRIPTS,
    ]);
  });

  it("preserves the full pinned PG17 pg_trgm manifest across pruning on all 3 targets", async () => {
    for (const target of ["darwin-arm64", "linux-x64", "win32-x64"] as const) {
      const temporary = mkdtempSync(
        path.join(os.tmpdir(), `postgres-trgm-prune-${target}-`),
      );
      try {
        const prefix = path.join(temporary, "prefix");
        seedFullExtensionManifest(prefix, target);

        await prunePostgresPrefix(prefix, target);
        await expect(
          verifyRequiredPostgresExtensions(prefix, target),
        ).resolves.toBeUndefined();

        const suffix = extSuffixFor(target);
        expect(readdirSync(path.join(prefix, "lib")).sort()).toEqual([
          `pg_trgm.${suffix}`,
          `vector.${suffix}`,
        ]);
        expect(
          existsSync(path.join(prefix, "share/extension/pg_trgm.control")),
        ).toBe(true);
        for (const script of EXPECTED_PG17_TRGM_SCRIPTS) {
          expect(existsSync(path.join(prefix, "share/extension", script))).toBe(
            true,
          );
        }
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    }
  });

  it("fails closed when any single required pg_trgm file is missing on any target", async () => {
    for (const target of ["darwin-arm64", "linux-x64", "win32-x64"] as const) {
      const suffix = extSuffixFor(target);
      const requiredTrgmFiles = [
        `lib/pg_trgm.${suffix}`,
        "share/extension/pg_trgm.control",
        ...EXPECTED_PG17_TRGM_SCRIPTS.map((s) => `share/extension/${s}`),
      ];
      for (const removedFile of requiredTrgmFiles) {
        const temporary = mkdtempSync(
          path.join(os.tmpdir(), `postgres-trgm-missing-${target}-`),
        );
        try {
          const prefix = path.join(temporary, "prefix");
          seedFullExtensionManifest(prefix, target);
          await prunePostgresPrefix(prefix, target);
          rmSync(path.join(prefix, removedFile));

          await expect(
            verifyRequiredPostgresExtensions(prefix, target),
          ).rejects.toThrow(removedFile);
        } finally {
          rmSync(temporary, { recursive: true, force: true });
        }
      }
    }
  });

  it("rejects a pg_trgm.control default_version mismatch", async () => {
    const temporary = mkdtempSync(
      path.join(os.tmpdir(), "postgres-trgm-version-"),
    );
    try {
      const prefix = path.join(temporary, "prefix");
      seedFullExtensionManifest(prefix, "linux-x64");
      writeFileSync(
        path.join(prefix, "share/extension/pg_trgm.control"),
        "default_version = '1.5'\n",
      );
      await expect(
        verifyRequiredPostgresExtensions(prefix, "linux-x64"),
      ).rejects.toThrow("default_version=1.5, want 1.6");
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("verifies Windows pg_trgm.dll PE import closure alongside the full manifest", async () => {
    const temporary = mkdtempSync(
      path.join(os.tmpdir(), "postgres-trgm-win-deps-"),
    );
    try {
      const prefix = path.join(temporary, "prefix");
      seedFullExtensionManifest(prefix, "win32-x64");

      await prunePostgresPrefix(prefix, "win32-x64");
      await expect(
        verifyRequiredPostgresExtensions(prefix, "win32-x64"),
      ).resolves.toBeUndefined();
      await expect(
        verifyWindowsPostgresDependencies(prefix),
      ).resolves.toBeUndefined();

      rmSync(path.join(prefix, "bin/helper.dll"));
      await expect(verifyWindowsPostgresDependencies(prefix)).rejects.toThrow(
        "lib/pg_trgm.dll -> helper.dll",
      );
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
