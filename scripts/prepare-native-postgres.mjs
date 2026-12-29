#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  darwinLibraryRelocations,
  peImports,
} from "./native-binary-helpers.mjs";

export { peImports };

export const SOURCES = Object.freeze({
  postgres: {
    version: "17.10",
    root: "postgresql-17.10",
    url: "https://ftp.postgresql.org/pub/source/v17.10/postgresql-17.10.tar.bz2",
    sha256: "078a03516dcdbdb705fecaf415ea3d13a956c589e46f09fed68a06fb00598c90",
  },
  pgvector: {
    version: "0.8.6",
    root: "pgvector-0.8.6",
    url: "https://codeload.github.com/pgvector/pgvector/tar.gz/refs/tags/v0.8.6",
    sha256: "10bf9938906e5d643bbc4a7eea104b6f57ba4898e5b76b20e60484ea1d5a7f8f",
  },
});
// Keep in step with MINIMUM_MACOS in apps/desktop/packaging/mac/package.py.
export const MACOS_DEPLOYMENT_TARGET = "14.0";
// PostgreSQL's own Windows build needs meson and a full MSVC dependency set.
// Windows uses the EDB binaries the PostgreSQL project links to instead, and
// builds only pgvector against them with MSVC.
// Note on Windows ICU: EDB's postgres.exe and initdb.exe directly import
// icuin67.dll and icuuc67.dll (which imports icudt67.dll, 27.7 MB raw), so
// those three ICU DLLs must stay until Windows migrates to a Meson source
// build configured with -Dicu=disabled. All unused EDB files (include/,
// share/locale/, static .lib/.a, StackBuilder/wxWidgets GUI DLLs, ecpg,
// pgbench, pg_test_*, icuio67/icutu67) are pruned safely after pgvector builds.
export const WINDOWS_POSTGRES = Object.freeze({
  version: "17.10",
  root: "pgsql",
  url: "https://get.enterprisedb.com/postgresql/postgresql-17.10-1-windows-x64-binaries.zip",
  sha256: "f9aafca58e7026a1ef2caeee711acf761671e57904d430adc85f468374f5a821",
  // Only the server and its client tools; never pgAdmin or StackBuilder.
  // include/ is extracted temporarily to build pgvector, then pruned.
  keep: ["bin", "lib", "share", "include", "server_license.txt"],
});
// The EDB programs link the Visual C++ runtime but the zip leaves it out (the
// EDB installer installs it), so a Windows computer without it cannot start
// PostgreSQL. Ship it beside the programs, from the MSVC toolset that builds
// pgvector. Its redistribution terms allow this application-local copy.
export const WINDOWS_RUNTIME = Object.freeze([
  "msvcp140.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
]);
export const REQUIRED_POSTGRES_BINARIES = Object.freeze([
  "postgres",
  "initdb",
  "pg_ctl",
  "pg_isready",
  "createdb",
  "psql",
  "pg_dump",
  "pg_restore",
]);
export const PG_TRGM_DEFAULT_VERSION = "1.6";
export const PG_TRGM_EXTENSION_SCRIPTS = Object.freeze([
  "pg_trgm--1.0--1.1.sql",
  "pg_trgm--1.1--1.2.sql",
  "pg_trgm--1.2--1.3.sql",
  "pg_trgm--1.3.sql",
  "pg_trgm--1.3--1.4.sql",
  "pg_trgm--1.4--1.5.sql",
  "pg_trgm--1.5--1.6.sql",
]);
export const PRUNED_DIRECTORIES = Object.freeze([
  "include",
  "lib/pgxs",
  "lib/postgresql/pgxs",
  "lib/pkgconfig",
  "share/doc",
  "share/postgresql/doc",
  "share/man",
  "share/locale",
  "share/postgresql/locale",
]);
export const PRUNED_BINARIES = Object.freeze([
  "ecpg",
  "pgbench",
  "pg_test_fsync",
  "pg_test_timing",
  "pg_config",
]);
export const WINDOWS_PRUNED_BIN_ENTRIES = Object.freeze([
  "stackbuilder.exe",
  "test_cloexec.exe",
  "testplug.dll",
  "libcurl.dll",
  "libcurl.lib",
  "libecpg.dll",
  "libecpg_compat.dll",
  "libpgtypes.dll",
  "icuio67.dll",
  "icutu67.dll",
]);
const WINDOWS_SYSTEM_DLL_PREFIXES = [
  "api-ms-",
  "ext-ms-",
  "advapi32.",
  "bcrypt.",
  "crypt32.",
  "dbghelp.",
  "iphlpapi.",
  "kernel32.",
  "msvcrt.",
  "netapi32.",
  "normaliz.",
  "ntdll.",
  "ole32.",
  "psapi.",
  "rpcrt4.",
  "secur32.",
  "shell32.",
  "shlwapi.",
  "sspicli.",
  "ucrtbase.",
  "user32.",
  "userenv.",
  "version.",
  "wldap32.",
  "ws2_32.",
];
export async function windowsRuntimeFiles(redistDirectory) {
  if (!redistDirectory)
    throw new Error(
      "The Visual C++ runtime needs VCToolsRedistDir: run from an x64 Native Tools Command Prompt for Visual Studio.",
    );
  const crt = (await readdir(path.join(redistDirectory, "x64")))
    .filter((name) => /^Microsoft\.VC\d+\.CRT$/.test(name))
    .sort()
    .at(-1);
  if (!crt)
    throw new Error("The Visual C++ redistributable directory has no x64 CRT.");
  return WINDOWS_RUNTIME.map((name) =>
    path.join(redistDirectory, "x64", crt, name),
  );
}
export function assertTarget(
  target,
  host = `${process.platform}-${process.arch}`,
) {
  if (!["darwin-arm64", "linux-x64", "win32-x64"].includes(target))
    throw new Error(`Unsupported target: ${target}`);
  if (target !== host)
    throw new Error("Native PostgreSQL must be built on the target host");
  return target;
}
export function verifySource(content, expected) {
  if (createHash("sha256").update(content).digest("hex") !== expected)
    throw new Error("Source checksum mismatch");
}
export function assertArchiveEntries(entries, root) {
  for (const entry of entries) {
    if (
      !entry ||
      entry.startsWith("/") ||
      entry.includes("\\") ||
      entry.split("/").includes("..") ||
      (entry !== root && !entry.startsWith(`${root}/`))
    )
      throw new Error(`Unsafe source archive entry: ${entry}`);
  }
}
export function nativeLibraryChanges(listing, prefix, directory) {
  return darwinLibraryRelocations(listing, prefix, directory);
}
function isWindowsSystemDll(name) {
  const lower = name.toLowerCase();
  return WINDOWS_SYSTEM_DLL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}
/**
 * Verifies post-prune that the staged PostgreSQL prefix contains the complete
 * pinned runtime manifests for both `pgvector` and `pg_trgm` (loadable module,
 * `.control` file with expected `default_version`, and all required SQL scripts)
 * on every supported target, independent of whether `smokeTestPostgres` can
 * start a cluster as the current OS user.
 */
export async function verifyRequiredPostgresExtensions(prefix, target) {
  const extSuffix = target.startsWith("win32")
    ? "dll"
    : target.startsWith("darwin")
      ? "dylib"
      : "so";
  const requiredFiles = [
    `lib/vector.${extSuffix}`,
    "share/extension/vector.control",
    `share/extension/vector--${SOURCES.pgvector.version}.sql`,
    `lib/pg_trgm.${extSuffix}`,
    "share/extension/pg_trgm.control",
    ...PG_TRGM_EXTENSION_SCRIPTS.map((script) => `share/extension/${script}`),
  ];
  const missing = [];
  for (const relative of requiredFiles) {
    const info = await stat(path.join(prefix, relative)).catch(() => undefined);
    if (!info?.isFile()) missing.push(relative);
  }
  if (missing.length > 0)
    throw new Error(
      `PostgreSQL ${target} prefix is missing required extension files: ${missing.join(", ")}`,
    );
  for (const [name, expectedVersion] of [
    ["vector", SOURCES.pgvector.version],
    ["pg_trgm", PG_TRGM_DEFAULT_VERSION],
  ]) {
    const controlFile = `share/extension/${name}.control`;
    const controlText = await readFile(path.join(prefix, controlFile), "utf8");
    const match = /^\s*default_version\s*=\s*'([^']+)'/m.exec(controlText);
    if (!match || match[1] !== expectedVersion)
      throw new Error(
        `PostgreSQL ${target} ${controlFile} has default_version=${match?.[1] ?? "<missing>"}, want ${expectedVersion}`,
      );
  }
}
/**
 * Verifies that every kept Windows PostgreSQL executable and backend extension
 * (plus every transitively imported non-system DLL) has all required DLLs
 * present in `prefix/bin/`. Prevents pruning from breaking runtime startup.
 */
export async function verifyWindowsPostgresDependencies(prefix) {
  const binDir = path.join(prefix, "bin");
  const libDir = path.join(prefix, "lib");
  const binFiles = await readdir(binDir);
  const binByLower = new Map(
    binFiles.map((name) => [name.toLowerCase(), path.join(binDir, name)]),
  );
  const roots = binFiles
    .filter((name) => /\.exe$/i.test(name))
    .map((name) => ({ label: `bin/${name}`, file: path.join(binDir, name) }));
  for (const ext of ["vector.dll", "pg_trgm.dll", "plpgsql.dll"]) {
    const full = path.join(libDir, ext);
    if ((await stat(full).catch(() => undefined))?.isFile())
      roots.push({ label: `lib/${ext}`, file: full });
  }
  const visited = new Set();
  const missing = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current.file)) continue;
    visited.add(current.file);
    const imports = peImports(await readFile(current.file));
    for (const dll of imports) {
      if (isWindowsSystemDll(dll)) continue;
      const lower = dll.toLowerCase();
      const resolved = binByLower.get(lower);
      if (!resolved) {
        missing.push(`${current.label} -> ${dll}`);
        continue;
      }
      if (!visited.has(resolved))
        queue.push({ label: `bin/${path.basename(resolved)}`, file: resolved });
    }
  }
  if (missing.length > 0)
    throw new Error(
      `Windows PostgreSQL archive is missing required DLL imports: ${missing.join(", ")}`,
    );
}
/**
 * Collapses versioned Unix shared-library symlink chains (for example
 * `libpq.5.17.dylib` + `libpq.5.dylib` + `libpq.dylib`, or `libpq.so.5.17` +
 * `libpq.so.5` + `libpq.so`) into a single regular file at the runtime SONAME
 * (`libpq.5.dylib` / `libpq.so.5`). Because `createRuntimeArchive` dereferences
 * links for clients that forbid symlinks, collapsing beforehand prevents
 * shipping duplicate copies of `libpq` while leaving zero symlinks behind.
 */
export async function deduplicateSharedLibraries(libDir, target) {
  const darwin = target.startsWith("darwin");
  const linux = target.startsWith("linux");
  if (!darwin && !linux) return;
  const entries = await readdir(libDir).catch(() => []);
  const sonamePattern = darwin
    ? /^(lib[A-Za-z0-9_+-]+)\.(\d+)\.dylib$/
    : /^(lib[A-Za-z0-9_+-]+)\.so\.(\d+)$/;
  const fullVersionPattern = darwin
    ? /^(lib[A-Za-z0-9_+-]+)\.(\d+)\.\d+(?:\.\d+)*\.dylib$/
    : /^(lib[A-Za-z0-9_+-]+)\.so\.(\d+)\.\d+(?:\.\d+)*$/;
  const families = new Map();
  for (const name of entries) {
    const match = sonamePattern.exec(name);
    if (match)
      families.set(`${match[1]}:${match[2]}`, { base: match[1], name });
  }
  for (const { base, name } of families.values()) {
    const sonamePath = path.join(libDir, name);
    const info = await lstat(sonamePath);
    if (info.isSymbolicLink()) {
      const bytes = await readFile(sonamePath);
      await rm(sonamePath, { force: true });
      await writeFile(sonamePath, bytes, { mode: 0o755 });
      await chmod(sonamePath, 0o755);
    }
    const unversioned = darwin ? `${base}.dylib` : `${base}.so`;
    if (entries.includes(unversioned))
      await rm(path.join(libDir, unversioned), { force: true });
    for (const candidate of entries) {
      const fullMatch = fullVersionPattern.exec(candidate);
      if (fullMatch && fullMatch[1] === base && candidate !== name)
        await rm(path.join(libDir, candidate), { force: true });
    }
  }
}
/**
 * Removes build-only, benchmark, documentation, locale, and unused GUI files
 * from a staged PostgreSQL prefix after `pgvector` has been compiled against it,
 * and deduplicates Unix shared libraries.
 */
export async function prunePostgresPrefix(prefix, target) {
  const windows = target.startsWith("win32");
  const exe = windows ? ".exe" : "";
  for (const relative of PRUNED_DIRECTORIES)
    await rm(path.join(prefix, relative), { recursive: true, force: true });
  const binDir = path.join(prefix, "bin");
  for (const name of PRUNED_BINARIES)
    await rm(path.join(binDir, `${name}${exe}`), { force: true });
  if (windows) {
    for (const name of WINDOWS_PRUNED_BIN_ENTRIES)
      await rm(path.join(binDir, name), { force: true });
    for (const name of await readdir(binDir).catch(() => [])) {
      if (/^wx.*\.dll$/i.test(name) || /\.(?:lib|pdb)$/i.test(name))
        await rm(path.join(binDir, name), { force: true });
    }
  }
  const libDir = path.join(prefix, "lib");
  for (const name of await readdir(libDir).catch(() => [])) {
    if (/\.(?:a|lib|def|exp|pdb)$/i.test(name)) {
      await rm(path.join(libDir, name), { force: true });
      continue;
    }
    if (!windows && /^lib(?:ecpg|ecpg_compat|pgtypes)\b/.test(name))
      await rm(path.join(libDir, name), { force: true });
  }
  if (!windows) await deduplicateSharedLibraries(libDir, target);
}
function run(command, args, cwd, env = {}, capture = false) {
  const result = spawnSync(command, args, {
    windowsHide: true,
    cwd,
    env: { ...process.env, ...env },
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status})`);
  return result.stdout;
}
// Windows' bsdtar reads zips and "C:" paths; a GNU tar from Git does neither.
const tar = () =>
  process.platform === "win32"
    ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
async function stripAppleDoubleFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await stripAppleDoubleFiles(full);
    } else if (entry.name.startsWith("._") && entry.name.length > 2) {
      await rm(full, { force: true });
    }
  }
}
export async function createRuntimeArchive(prefix, archive) {
  // cp gives every file a new inode and dereferences library/timezone aliases.
  // tar -h alone still emits hardlink entries, which secure clients reject.
  // Strip AppleDouble sidecars and disable macOS xattr serialization so
  // PostgreSQL's share/extension/*.control scans never fail on ._*.control.
  const staging = await mkdtemp(path.join(path.dirname(archive), ".archive-"));
  try {
    await cp(prefix, staging, { recursive: true, dereference: true });
    await stripAppleDoubleFiles(staging);
    const args = [
      ...(process.platform === "darwin" ? ["--no-mac-metadata"] : []),
      "-czf",
      archive,
      "-C",
      staging,
      ".",
    ];
    run(tar(), args, staging, { COPYFILE_DISABLE: "1" });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
async function download(source, work, name) {
  const archive = path.join(work, name);
  // curl inherits proxy/certificate configuration without a second downloader.
  run(
    "curl",
    [
      "--fail",
      "--location",
      "--silent",
      "--show-error",
      source.url,
      "--output",
      archive,
    ],
    work,
  );
  verifySource(await readFile(archive), source.sha256);
  assertArchiveEntries(
    run(tar(), ["-tf", archive], work, {}, true).trim().split(/\r?\n/),
    source.root,
  );
  return archive;
}
async function licenses(prefix, files) {
  await mkdir(path.join(prefix, "licenses"));
  for (const [from, to] of files)
    await cp(from, path.join(prefix, "licenses", to));
}
async function prepareWindows(work, prefix) {
  const archive = await download(
    WINDOWS_POSTGRES,
    work,
    path.basename(new URL(WINDOWS_POSTGRES.url).pathname),
  );
  run(
    tar(),
    [
      "-xf",
      archive,
      "-C",
      work,
      ...WINDOWS_POSTGRES.keep.map((name) => `pgsql/${name}`),
    ],
    work,
  );
  await rm(archive, { force: true });
  await cp(path.join(work, "pgsql"), prefix, { recursive: true });
  const vector = path.join(work, SOURCES.pgvector.root);
  run(
    tar(),
    [
      "-xf",
      await download(SOURCES.pgvector, work, "pgvector.tar.gz"),
      "-C",
      work,
    ],
    work,
  );
  // Run from an "x64 Native Tools Command Prompt" so cl and nmake are on PATH.
  if (spawnSync("cl", [], { windowsHide: true }).error)
    throw new Error(
      "pgvector for Windows needs MSVC: run from an x64 Native Tools Command Prompt for Visual Studio.",
    );
  run("nmake", ["/NOLOGO", "/F", "Makefile.win"], vector, { PGROOT: prefix });
  run("nmake", ["/NOLOGO", "/F", "Makefile.win", "install"], vector, {
    PGROOT: prefix,
  });
  for (const file of ["lib/vector.dll", "share/extension/vector.control"])
    if (!(await stat(path.join(prefix, file)).catch(() => undefined))?.isFile())
      throw new Error(`pgvector did not install ${file}`);
  for (const file of ["lib/pg_trgm.dll", "share/extension/pg_trgm.control"])
    if (!(await stat(path.join(prefix, file)).catch(() => undefined))?.isFile())
      throw new Error(`Windows PostgreSQL archive did not include ${file}`);
  for (const file of await windowsRuntimeFiles(process.env.VCToolsRedistDir))
    await cp(file, path.join(prefix, "bin", path.basename(file)));
  await licenses(prefix, [
    [path.join(prefix, "server_license.txt"), "postgresql.txt"],
    [path.join(vector, "LICENSE"), "pgvector.txt"],
  ]);
  await rm(path.join(prefix, "server_license.txt"));
  await writeFile(
    path.join(prefix, "licenses/sources.json"),
    JSON.stringify(
      { postgres: WINDOWS_POSTGRES, pgvector: SOURCES.pgvector },
      null,
      2,
    ) + "\n",
  );
  await prunePostgresPrefix(prefix, "win32-x64");
  await verifyRequiredPostgresExtensions(prefix, "win32-x64");
  await verifyWindowsPostgresDependencies(prefix);
}
async function isMachoFile(file) {
  const header = (await readFile(file)).subarray(0, 4);
  return (
    header.length === 4 &&
    (header.readUInt32LE(0) === 0xfeedfacf ||
      header.readUInt32BE(0) === 0xcafebabe)
  );
}
async function isElfFile(file) {
  const header = (await readFile(file)).subarray(0, 4);
  return (
    header.length === 4 &&
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  );
}
async function listRegularFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...(await listRegularFiles(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}
async function buildFromSource(work, prefix, target) {
  for (const source of Object.values(SOURCES))
    run(
      tar(),
      [
        "-xf",
        await download(
          source,
          work,
          path.basename(new URL(source.url).pathname) +
            (source === SOURCES.pgvector ? ".tar.gz" : ""),
        ),
        "-C",
        work,
      ],
      work,
    );
  const pg = path.join(work, SOURCES.postgres.root);
  const vector = path.join(work, SOURCES.pgvector.root);
  const jobs = String(Math.min(8, os.availableParallelism()));
  const darwin = target.startsWith("darwin");
  const minMacosFlag = `-mmacosx-version-min=${MACOS_DEPLOYMENT_TARGET}`;
  const env = {
    CFLAGS: darwin ? `-O2 ${minMacosFlag}` : "-O2",
    LDFLAGS: darwin
      ? `${minMacosFlag} -Wl,-rpath,@loader_path/../lib`
      : "-Wl,-rpath,\\$$ORIGIN/../lib",
    ...(darwin ? { MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET } : {}),
  };
  run(
    "./configure",
    [
      `--prefix=${prefix}`,
      "--without-icu",
      "--without-readline",
      "--without-zlib",
      "--without-lz4",
      "--without-zstd",
    ],
    pg,
    env,
  );
  run("make", [`-j${jobs}`], pg, env);
  run("make", ["install"], pg, env);
  run("make", ["-C", "contrib/pg_trgm", `-j${jobs}`], pg, env);
  run("make", ["-C", "contrib/pg_trgm", "install"], pg, env);
  const pgConfigBin = path.join(prefix, "bin/pg_config");
  const pgConfig = `PG_CONFIG=${pgConfigBin}`;
  run("make", [`-j${jobs}`, pgConfig, "OPTFLAGS="], vector, env);
  run("make", ["install", pgConfig], vector, env);
  await mkdir(path.join(prefix, "licenses"));
  await cp(
    path.join(pg, "COPYRIGHT"),
    path.join(prefix, "licenses/postgresql.txt"),
  );
  await cp(
    path.join(vector, "LICENSE"),
    path.join(prefix, "licenses/pgvector.txt"),
  );
  await writeFile(
    path.join(prefix, "licenses/sources.json"),
    JSON.stringify(SOURCES, null, 2) + "\n",
  );
  await prunePostgresPrefix(prefix, target);
  if (darwin) {
    // PostgreSQL's loader locates extension files relative to its executable.
    // libpq consumers additionally need a relocatable Mach-O dependency, and
    // stripping local symbols (-x) keeps all global symbols extensions bind to.
    for (const directory of ["bin", "lib"])
      for (const file of await listRegularFiles(path.join(prefix, directory))) {
        if (!(await isMachoFile(file))) continue;
        const name = path.basename(file);
        if (directory === "lib" && name.endsWith(".dylib"))
          run("install_name_tool", ["-id", `@loader_path/${name}`, file], work);
        const listing = spawnSync("otool", ["-L", file], {
          encoding: "utf8",
        });
        for (const [dependency, replacement] of nativeLibraryChanges(
          listing.stdout ?? "",
          prefix,
          directory,
        )) {
          run(
            "install_name_tool",
            ["-change", dependency, replacement, file],
            work,
          );
        }
        run("strip", ["-x", file], work);
        run(
          "codesign",
          ["--force", "--sign", "-", "--identifier", name, file],
          work,
        );
      }
  } else {
    // Preserve .dynsym for loadable extensions (vector.so, pg_trgm.so,
    // plpgsql.so) while removing local symbols and debug sections.
    for (const directory of ["bin", "lib"])
      for (const file of await listRegularFiles(path.join(prefix, directory))) {
        if (!(await isElfFile(file))) continue;
        run("strip", ["--strip-unneeded", file], work);
      }
  }
}
async function allocateEphemeralPort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((closeError) => {
        if (closeError) reject(closeError);
        else resolve(address.port);
      });
    });
  });
}
/**
 * Runs an isolated end-to-end cluster check (initdb, postgres, pg_ctl, psql,
 * pgvector and pg_trgm extensions, pg_dump, pg_restore) against `prefix`.
 */
export async function smokeTestPostgres(prefix, work) {
  const windows = process.platform === "win32";
  const exe = windows ? ".exe" : "";
  const bin = (name) => path.join(prefix, "bin", `${name}${exe}`);
  for (const binary of REQUIRED_POSTGRES_BINARIES)
    run(bin(binary), ["--version"], work);
  // PostgreSQL refuses to initialize or start as uid 0 in root containers.
  if (process.getuid?.() === 0) {
    process.stderr.write(
      "Skipping PostgreSQL cluster smoke test under uid 0; binary --version and required extension manifests were verified.\n",
    );
    return;
  }
  const smokeDir = await mkdtemp(
    path.join(windows ? os.tmpdir() : "/tmp", "lpg-"),
  );
  const dataDir = path.join(smokeDir, "data");
  const sockDir = path.join(smokeDir, "s");
  const logFile = path.join(smokeDir, "postgres.log");
  const dumpFile = path.join(smokeDir, "smoke.dump");
  let started = false;
  try {
    await mkdir(sockDir, { recursive: true });
    run(
      bin("initdb"),
      [
        "--pgdata",
        dataDir,
        "--username",
        "linger_smoke",
        "--encoding",
        "UTF8",
        "--no-locale",
        "--no-sync",
      ],
      smokeDir,
    );
    const port = windows ? await allocateEphemeralPort() : 5432;
    const connArgs = windows
      ? ["-h", "127.0.0.1", "-p", String(port), "-U", "linger_smoke"]
      : ["-h", sockDir, "-p", String(port), "-U", "linger_smoke"];
    const serverOpts = windows
      ? `-h 127.0.0.1 -p ${port}`
      : `-c listen_addresses= -k ${sockDir} -p ${port}`;
    run(
      bin("pg_ctl"),
      ["-D", dataDir, "-l", logFile, "-o", serverOpts, "start"],
      smokeDir,
    );
    started = true;
    run(bin("pg_isready"), connArgs, smokeDir);
    run(bin("createdb"), [...connArgs, "smoke_src"], smokeDir);
    run(
      bin("psql"),
      [
        ...connArgs,
        "-d",
        "smoke_src",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE EXTENSION vector; CREATE EXTENSION pg_trgm; CREATE TABLE items (id int primary key, embedding vector(3), body text not null); CREATE INDEX items_body_trgm_idx ON items USING gin (lower(body) gin_trgm_ops); INSERT INTO items VALUES (1, '[1,2,3]', 'KrakenDeploy 100% snake_case ready');",
      ],
      smokeDir,
    );
    const distance = run(
      bin("psql"),
      [
        ...connArgs,
        "-d",
        "smoke_src",
        "-v",
        "ON_ERROR_STOP=1",
        "-tAc",
        "SELECT embedding <-> '[1,2,4]' FROM items;",
      ],
      smokeDir,
      {},
      true,
    ).trim();
    if (distance !== "1")
      throw new Error(`Unexpected pgvector smoke query result: ${distance}`);
    const trgmMatches = run(
      bin("psql"),
      [
        ...connArgs,
        "-d",
        "smoke_src",
        "-v",
        "ON_ERROR_STOP=1",
        "-tAc",
        String.raw`SELECT count(*) FROM items WHERE lower(body) LIKE '%krakendeploy%' ESCAPE '\' AND cardinality(show_trgm('kraken')) > 0;`,
      ],
      smokeDir,
      {},
      true,
    ).trim();
    if (trgmMatches !== "1")
      throw new Error(`Unexpected pg_trgm smoke query result: ${trgmMatches}`);
    run(
      bin("pg_dump"),
      [...connArgs, "-Fc", "-f", dumpFile, "smoke_src"],
      smokeDir,
    );
    run(bin("createdb"), [...connArgs, "smoke_dst"], smokeDir);
    run(
      bin("pg_restore"),
      [...connArgs, "-d", "smoke_dst", "--exit-on-error", dumpFile],
      smokeDir,
    );
    const restoredCount = run(
      bin("psql"),
      [
        ...connArgs,
        "-d",
        "smoke_dst",
        "-v",
        "ON_ERROR_STOP=1",
        "-tAc",
        String.raw`SELECT count(*) FROM items WHERE lower(body) LIKE '%krakendeploy%' ESCAPE '\' AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = 'public.items_body_trgm_idx'::regclass AND indisvalid);`,
      ],
      smokeDir,
      {},
      true,
    ).trim();
    if (restoredCount !== "1")
      throw new Error(
        `Unexpected pg_restore smoke count result: ${restoredCount}`,
      );
  } finally {
    if (started) {
      spawnSync(bin("pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], {
        windowsHide: true,
        cwd: smokeDir,
        stdio: "ignore",
      });
    }
    await rm(smokeDir, { recursive: true, force: true });
  }
}
export async function prepareNativePostgres({
  output,
  target = `${process.platform}-${process.arch}`,
  baseUrl,
}) {
  assertTarget(target);
  if (!baseUrl || !new URL(baseUrl).protocol.startsWith("http"))
    throw new Error("--base-url requires an HTTP(S) publication directory");
  output = path.resolve(output);
  await mkdir(output, { recursive: true });
  const work = await mkdtemp(path.join(os.tmpdir(), "linger-postgres-build-"));
  const prefix = path.join(work, "prefix");
  try {
    if (target === "win32-x64") await prepareWindows(work, prefix);
    else await buildFromSource(work, prefix, target);
    await verifyRequiredPostgresExtensions(prefix, target);
    await smokeTestPostgres(prefix, work);
    const pending = path.join(work, "postgres.tar.gz");
    await createRuntimeArchive(prefix, pending);
    const content = await readFile(pending);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const file = `postgres-${SOURCES.postgres.version}-pgvector-${SOURCES.pgvector.version}-${target}-${sha256}.tar.gz`;
    await cp(pending, path.join(output, file));
    const metadata = {
      target,
      url: `${baseUrl.replace(/\/$/, "")}/${file}`,
      sha256,
      bytes: content.length,
      postgresVersion: SOURCES.postgres.version,
      pgvectorVersion: SOURCES.pgvector.version,
    };
    await writeFile(
      path.join(output, `postgres-${target}.json`),
      JSON.stringify(metadata, null, 2) + "\n",
    );
    return metadata;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = process.argv[index];
    if (
      !["--output", "--target", "--base-url"].includes(name) ||
      !process.argv[index + 1]
    )
      throw new Error(
        "Usage: prepare-native-postgres.mjs --output PRIVATE_DIRECTORY --base-url PUBLICATION_DIRECTORY [--target HOST]",
      );
    options[name === "--base-url" ? "baseUrl" : name.slice(2)] =
      process.argv[index + 1];
  }
  if (!options.output) throw new Error("--output is required");
  console.log(JSON.stringify(await prepareNativePostgres(options)));
}
