// Dual-profile desktop packager for Wave 2B optional capability packs:
//   - `slim` (default): keeps only minimal offline core in the main payload
//     and packages `voice`, `computer-use`, and (win32) `windows-shell` into
//     independent `.tar.zst` / `.tar.gz` archives + a PR #974 `components[]`
//     manifest fragment.
//   - `offline-full`: retains all capability packs inside the main payload for
//     100% offline / zero-egress privacy deployments.
//
// Usage:
//   node apps/desktop/scripts/build-optional-packs.mjs \
//     --profile slim|offline-full \
//     --target darwin-arm64 \
//     [--format tar.zst|tar.gz] \
//     [--output DIR] \
//     [--voice-dir DIR] [--computer-use-dir DIR] [--windows-shell-dir DIR] \
//     [--from-workspace] [--compare]
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib, { createGzip, createZstdCompress } from "node:zlib";

import { stageComputerTools } from "../../../scripts/computer-tool-bundle.mjs";
import {
  copyExternals,
  copyVoicePackExternals,
  isVoiceOptionalPackPackage,
  modelPackageGroup,
  OPTIONAL_IMPORTS,
  PLATFORMS,
  resolvePackageProfile,
  RUNTIME_PACKAGES,
} from "./build-native-runtime.mjs";
import { bundleNodeServices } from "./bundle-node-services.mjs";
import { OPTIONAL_PACK_CATALOG } from "./optional-packs-catalog.mjs";

const execFileAsync = promisify(execFile);

const desktopDir = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(desktopDir, "../..");

export const OPTIONAL_PACK_META = OPTIONAL_PACK_CATALOG;

export function packsForTarget(target) {
  return Object.values(OPTIONAL_PACK_META).filter((meta) =>
    meta.platforms.includes(target),
  );
}

export async function measureDirectoryStats(rootDir) {
  let bytes = 0;
  let fileCount = 0;
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const info = await stat(full);
        bytes += info.size;
        fileCount += 1;
      }
    }
  }
  if (existsSync(rootDir)) await walk(rootDir);
  return { bytes, fileCount };
}

function encodeTarHeader(entryName, byteSize, octalMode, kindFlag) {
  const buf = Buffer.alloc(512, 0);
  const raw = Buffer.from(entryName, "utf8");
  if (raw.length <= 100) {
    raw.copy(buf, 0);
  } else {
    const slash = entryName.lastIndexOf("/", 155);
    if (slash <= 0)
      throw new Error(`Path too long for tar header: ${entryName}`);
    Buffer.from(entryName.slice(slash + 1), "utf8").copy(buf, 0);
    Buffer.from(entryName.slice(0, slash), "utf8").copy(buf, 345);
  }
  buf.write(`${octalMode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
  buf.write("0000000\0", 108, "ascii");
  buf.write("0000000\0", 116, "ascii");
  buf.write(`${byteSize.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  buf.write("00000000000\0", 136, "ascii");
  buf.fill(0x20, 148, 156);
  buf.write(kindFlag, 156, 1, "ascii");
  buf.write("ustar\0", 257, "ascii");
  buf.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return buf;
}

function encodePaxPathEntry(relPath) {
  const suffix = ` path=${relPath}\n`;
  let len = Buffer.byteLength(suffix) + 2;
  while (true) {
    const record = `${len}${suffix}`;
    const actual = Buffer.byteLength(record);
    if (actual === len) {
      const payload = Buffer.from(record, "utf8");
      const pad = (512 - (payload.length % 512)) % 512;
      const paxName = `PaxHeaders.0/${path.posix.basename(relPath).slice(0, 60)}`;
      return [
        encodeTarHeader(paxName, payload.length, 0o644, "x"),
        payload,
        ...(pad > 0 ? [Buffer.alloc(pad, 0)] : []),
      ];
    }
    len = actual;
  }
}

async function listSortedFiles(rootDir, rel = "") {
  const dir = rel ? path.join(rootDir, rel) : rootDir;
  const names = (await readdir(dir)).sort();
  const out = [];
  for (const name of names) {
    const childRel = rel ? `${rel}/${name}` : name;
    const full = path.join(rootDir, childRel);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      out.push(...(await listSortedFiles(rootDir, childRel)));
    } else if (info.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

let cachedZstdCliAvailable;

async function hasZstdCli() {
  if (cachedZstdCliAvailable !== undefined) return cachedZstdCliAvailable;
  try {
    await execFileAsync("zstd", ["--version"], { windowsHide: true });
    cachedZstdCliAvailable = true;
  } catch {
    cachedZstdCliAvailable = false;
  }
  return cachedZstdCliAvailable;
}

/**
 * Streams `sourceDir` deterministically into a `.tar.zst` or `.tar.gz` archive
 * using multi-threaded `zstd` CLI when available, falling back to Node's
 * built-in `node:zlib` streams with zero external dependencies.
 */
export async function createDeterministicPackArchive(
  sourceDir,
  destinationPath,
  format = "tar.zst",
) {
  if (format !== "tar.zst" && format !== "tar.gz") {
    throw new Error(`Unsupported pack archive format "${format}"`);
  }
  const files = await listSortedFiles(sourceDir);
  let unpackedBytes = 0;
  await mkdir(path.dirname(destinationPath), { recursive: true });

  async function* generateTarStream() {
    for (const rel of files) {
      const full = path.join(sourceDir, ...rel.split("/"));
      const info = await stat(full);
      const mode = info.mode & 0o111 ? 0o755 : 0o644;
      unpackedBytes += info.size;
      if (Buffer.byteLength(rel, "utf8") > 100) {
        for (const paxBlock of encodePaxPathEntry(rel)) yield paxBlock;
        yield encodeTarHeader(
          path.posix.basename(rel).slice(0, 96),
          info.size,
          mode,
          "0",
        );
      } else {
        yield encodeTarHeader(rel, info.size, mode, "0");
      }
      for await (const chunk of createReadStream(full)) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      const pad = (512 - (info.size % 512)) % 512;
      if (pad > 0) yield Buffer.alloc(pad, 0);
    }
    yield Buffer.alloc(1024, 0);
  }

  const digest = createHash("sha256");
  let packedBytes = 0;
  const hashMeter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      packedBytes += buf.length;
      digest.update(buf);
      callback(null, buf);
    },
  });
  const sink = createWriteStream(destinationPath, { mode: 0o644 });

  if (format === "tar.zst" && (await hasZstdCli())) {
    const zstdProc = spawn("zstd", ["-12", "--long=24", "-T0", "-q", "-c"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderrText = "";
    zstdProc.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });
    const exitPromise = new Promise((resolve, reject) => {
      zstdProc.once("error", reject);
      zstdProc.once("close", (code, signal) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `zstd CLI exited with ${signal ? `signal ${signal}` : `code ${code}`}: ${stderrText.trim()}`,
            ),
          );
        }
      });
    });
    await Promise.all([
      pipeline(Readable.from(generateTarStream()), zstdProc.stdin),
      pipeline(zstdProc.stdout, hashMeter, sink),
      exitPromise,
    ]);
  } else {
    // Omit ZSTD_c_nbWorkers here: Node 26.5.0's ZstdCompress can throw
    // ERR_STREAM_PUSH_AFTER_EOF when flushing multi-worker streams concurrently.
    // Parallelism across packs is handled by Promise.all() in the caller.
    const encoder =
      format === "tar.zst"
        ? createZstdCompress({
            params: {
              [zlib.constants.ZSTD_c_compressionLevel]: 12,
              [zlib.constants.ZSTD_c_windowLog]: 24,
            },
          })
        : createGzip({ level: 6 });
    await pipeline(
      Readable.from(generateTarStream()),
      encoder,
      hashMeter,
      sink,
    );
  }
  return {
    filePath: destinationPath,
    sha256: digest.digest("hex"),
    sizeBytes: packedBytes,
    unpackedBytes,
    fileCount: files.length,
  };
}

function formatMirrors(mirrorBases, relativeUrl) {
  const out = [];
  for (const base of mirrorBases) {
    const trimmed = base.trim();
    if (!trimmed) continue;
    const normalized = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
    out.push(new URL(relativeUrl, normalized).href);
  }
  return out;
}

/**
 * Merges single-target `components[]` fragments into a multi-platform
 * `targets: Record<string, ComponentTarget>` list compatible with PR #974.
 */
export function mergePlatformComponents(fragments) {
  const byId = new Map();
  for (const fragment of fragments) {
    for (const comp of fragment.components ?? []) {
      const targetKey = comp.target ?? fragment.target;
      if (!targetKey) continue;
      let merged = byId.get(comp.id);
      if (!merged) {
        merged = {
          id: comp.id,
          label: comp.label,
          description: comp.description,
          mode: comp.mode,
          required: comp.required,
          defaultSelected: comp.defaultSelected ?? false,
          targets: {},
        };
        byId.set(comp.id, merged);
      }
      merged.targets[targetKey] = {
        url: comp.url,
        ...(comp.mirrors?.length ? { mirrors: comp.mirrors } : {}),
        sizeBytes: comp.sizeBytes,
        sha256: comp.sha256,
        format: comp.format,
        extractTo: comp.extractTo,
      };
    }
  }
  return [...byId.values()];
}

export async function buildOptionalPacks({
  profile = resolvePackageProfile(process.env.LINGER_PACKAGE_PROFILE, "slim"),
  target = `${process.platform}-${process.arch}`,
  version,
  format = "tar.zst",
  outputDir = path.join(desktopDir, "dist/optional-packs", target),
  manifestDir,
  releaseAssets = false,
  appName = "LingerX",
  tagPrefix = "v",
  mirrorBases = [],
  packDirs = {},
  corePayloadDir,
} = {}) {
  const resolvedProfile = resolvePackageProfile(profile, "slim");
  const pkgVersion =
    version ||
    JSON.parse(await readFile(path.join(desktopDir, "package.json"), "utf8"))
      .version;
  if (!releaseAssets) {
    await rm(outputDir, { recursive: true, force: true });
  }
  await mkdir(outputDir, { recursive: true });

  const components = [];
  const packs = {};
  const applicable = packsForTarget(target);

  if (resolvedProfile === "slim") {
    const bundlesDir = releaseAssets
      ? outputDir
      : path.join(outputDir, "bundles", "optional-packs");
    await mkdir(bundlesDir, { recursive: true });
    const builtPacks = await Promise.all(
      applicable.map(async (meta) => {
        const sourceDir = packDirs[meta.id];
        if (!sourceDir || !existsSync(sourceDir)) return null;
        const tmpArchive = path.join(
          outputDir,
          `.${meta.id}-${target}.${format}`,
        );
        const packed = await createDeterministicPackArchive(
          sourceDir,
          tmpArchive,
          format,
        );
        const shortHash = packed.sha256.slice(0, 12);
        const fileName = releaseAssets
          ? `${appName}-${pkgVersion}-optional-${meta.id}-${target}.${format}`
          : `${meta.id}-${target}-${shortHash}.${format}`;
        const finalArchive = path.join(bundlesDir, fileName);
        await cp(tmpArchive, finalArchive);
        await rm(tmpArchive, { force: true });
        const relativeUrl = releaseAssets
          ? `download/${tagPrefix}${pkgVersion}/${fileName}`
          : `bundles/optional-packs/${fileName}`;
        const mirrors = formatMirrors(mirrorBases, relativeUrl);
        const componentEntry = {
          id: meta.id,
          label: meta.label,
          description: meta.description,
          mode: meta.mode,
          required: meta.required,
          defaultSelected: meta.defaultSelected,
          target,
          format,
          url: relativeUrl,
          ...(mirrors.length > 0 ? { mirrors } : {}),
          sizeBytes: packed.sizeBytes,
          sha256: packed.sha256,
          extractTo: meta.extractTo,
        };
        return {
          meta,
          componentEntry,
          packEntry: {
            ...componentEntry,
            platforms: meta.platforms,
            file: finalArchive,
            unpackedBytes: packed.unpackedBytes,
            fileCount: packed.fileCount,
            ...(meta.codesignTeamId && target.startsWith("darwin-")
              ? {
                  codesign: {
                    teamId: meta.codesignTeamId,
                    binaries: meta.macosCodesignBinaries,
                  },
                }
              : {}),
          },
        };
      }),
    );
    for (const item of builtPacks) {
      if (!item) continue;
      components.push(item.componentEntry);
      packs[item.meta.id] = item.packEntry;
    }
  }

  let coreStats = null;
  if (corePayloadDir && existsSync(corePayloadDir)) {
    const rawCore = await measureDirectoryStats(corePayloadDir);
    const coreArchivePath = path.join(
      outputDir,
      `core-${resolvedProfile}-${target}.${format}`,
    );
    const packedCore = await createDeterministicPackArchive(
      corePayloadDir,
      coreArchivePath,
      format,
    );
    coreStats = {
      unpackedBytes: rawCore.bytes,
      packedBytes: packedCore.sizeBytes,
      fileCount: rawCore.fileCount,
      sha256: packedCore.sha256,
    };
  }

  const fragment = {
    schema: 1,
    profile: resolvedProfile,
    target,
    version: pkgVersion,
    components,
  };
  const manifest = {
    schema: 1,
    profile: resolvedProfile,
    target,
    version: pkgVersion,
    format,
    generatedAt: new Date().toISOString(),
    bundledPacks:
      resolvedProfile === "offline-full" ? applicable.map((m) => m.id) : [],
    components,
    packs,
    ...(coreStats ? { corePayload: coreStats } : {}),
  };
  const metaOutDir = manifestDir ?? (releaseAssets ? null : outputDir);
  if (metaOutDir) {
    await mkdir(metaOutDir, { recursive: true });
    await writeFile(
      path.join(metaOutDir, "components-fragment.json"),
      `${JSON.stringify(fragment, null, 2)}\n`,
    );
    await writeFile(
      path.join(metaOutDir, "optional-packs-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  return manifest;
}

/**
 * Stages real workspace payloads (Node Services + Voice externals + Computer
 * Tools + optional cached CuaDriver/voice-tools) for either `slim` or
 * `offline-full` to produce real, reproducible byte comparisons locally.
 */
export async function stageWorkspacePayload({
  profile = "slim",
  target = `${process.platform}-${process.arch}`,
  stagingRoot,
  cacheDirectory = path.join(os.homedir(), ".cache/linger-computer-tools"),
  voiceToolsArchive,
  windowsShellDir,
  includeCua = true,
}) {
  const resolvedProfile = resolvePackageProfile(profile, "slim");
  const isSlim = resolvedProfile === "slim";
  const coreDir = path.join(stagingRoot, "core");
  const packsRoot = path.join(stagingRoot, "packs");
  const voicePackDir = path.join(packsRoot, "voice");
  const computerUsePackDir = path.join(packsRoot, "computer-use");
  const servicesDir = path.join(coreDir, "runtime", "node-services");
  await rm(stagingRoot, { recursive: true, force: true });
  await mkdir(servicesDir, { recursive: true });

  const bundled = await bundleNodeServices(repoRoot, servicesDir);
  const platform = PLATFORMS[target];
  if (!platform) throw new Error(`Unknown target "${target}"`);
  const deployedDir = path.join(stagingRoot, ".deploy-node-services");
  await execFileAsync(
    "pnpm",
    [
      "--filter",
      "@linger/node-services",
      "deploy",
      "--config.inject-workspace-packages=true",
      "--config.node-linker=hoisted",
      "--prod",
      "--ignore-scripts",
      `--os=${platform.os}`,
      `--cpu=${platform.cpu}`,
      ...(platform.libc ? [`--libc=${platform.libc}`] : []),
      deployedDir,
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        pnpm_config_enable_global_virtual_store: "false",
      },
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const builtins = new Set(builtinModules);
  const externalRoots = new Set(RUNTIME_PACKAGES);
  for (const specifier of bundled.imports) {
    const name = specifier
      .split("/")
      .slice(0, specifier.startsWith("@") ? 2 : 1)
      .join("/");
    if (!builtins.has(name) && !OPTIONAL_IMPORTS.has(name)) {
      externalRoots.add(name);
    }
  }
  const rootList = [...externalRoots].sort();

  await copyExternals(
    deployedDir,
    servicesDir,
    rootList,
    (name) =>
      modelPackageGroup(name) || (isSlim && isVoiceOptionalPackPackage(name)),
  );

  const voiceRuntimeDir = path.join(
    servicesDir,
    "node_modules",
    "@linger",
    "voice-runtime",
  );
  if (isSlim) {
    await mkdir(voicePackDir, { recursive: true });
    await copyVoicePackExternals(deployedDir, voicePackDir, rootList);
    if (existsSync(voiceRuntimeDir)) {
      await cp(
        voiceRuntimeDir,
        path.join(voicePackDir, "node_modules", "@linger", "voice-runtime"),
        { recursive: true },
      );
      await rm(voiceRuntimeDir, { recursive: true, force: true });
    }
    if (voiceToolsArchive && existsSync(voiceToolsArchive)) {
      await cp(
        voiceToolsArchive,
        path.join(
          voicePackDir,
          "voice-tools",
          path.basename(voiceToolsArchive),
        ),
      );
    }
  } else if (voiceToolsArchive && existsSync(voiceToolsArchive)) {
    await mkdir(path.join(coreDir, "installer", "native"), { recursive: true });
    await cp(
      voiceToolsArchive,
      path.join(
        coreDir,
        "installer",
        "native",
        path.basename(voiceToolsArchive),
      ),
    );
  }
  await rm(deployedDir, { recursive: true, force: true });

  await stageComputerTools(coreDir, {
    target,
    cacheDirectory,
    profile: resolvedProfile,
    computerUseOutput: isSlim ? computerUsePackDir : undefined,
    includeCua,
  });

  if (
    windowsShellDir &&
    existsSync(windowsShellDir) &&
    target.startsWith("win32-") &&
    !isSlim
  ) {
    await cp(windowsShellDir, path.join(coreDir, "runtime", "windows-shell"), {
      recursive: true,
    });
  }

  return {
    coreDir,
    packDirs: isSlim
      ? {
          voice: voicePackDir,
          "computer-use": computerUsePackDir,
          ...(windowsShellDir &&
          existsSync(windowsShellDir) &&
          target.startsWith("win32-")
            ? { "windows-shell": windowsShellDir }
            : {}),
        }
      : {},
  };
}

function parseCliArgs(argv) {
  const opts = {
    mirrorBases: [],
    packDirs: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (arg === "--profile") opts.profile = next();
    else if (arg === "--target") opts.target = next();
    else if (arg === "--format") opts.format = next();
    else if (arg === "--output") opts.outputDir = path.resolve(next());
    else if (arg === "--manifest-dir") opts.manifestDir = path.resolve(next());
    else if (arg === "--release-assets") opts.releaseAssets = true;
    else if (arg === "--app-name") opts.appName = next();
    else if (arg === "--tag-prefix") opts.tagPrefix = next();
    else if (arg === "--version") opts.version = next();
    else if (arg === "--mirror-base") opts.mirrorBases.push(next());
    else if (arg === "--voice-dir") opts.packDirs.voice = path.resolve(next());
    else if (arg === "--computer-use-dir") {
      opts.packDirs["computer-use"] = path.resolve(next());
    } else if (arg === "--windows-shell-dir") {
      opts.packDirs["windows-shell"] = path.resolve(next());
    } else if (arg === "--voice-tools-archive") {
      opts.voiceToolsArchive = path.resolve(next());
    } else if (arg === "--core-dir") opts.corePayloadDir = path.resolve(next());
    else if (arg === "--from-workspace") opts.fromWorkspace = true;
    else if (arg === "--compare") opts.compare = true;
    else if (arg === "--no-cua") opts.includeCua = false;
    else if (arg === "--cache-dir") opts.cacheDirectory = path.resolve(next());
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const target = opts.target ?? `${process.platform}-${process.arch}`;
  const format = opts.format ?? "tar.zst";
  const outputDir =
    opts.outputDir ?? path.join(desktopDir, "dist/optional-packs", target);

  if (opts.compare) {
    const work = await mkdtemp(path.join(os.tmpdir(), "linger-pack-compare-"));
    try {
      const slimStage = await stageWorkspacePayload({
        profile: "slim",
        target,
        stagingRoot: path.join(work, "stage-slim"),
        cacheDirectory: opts.cacheDirectory,
        voiceToolsArchive: opts.voiceToolsArchive,
        windowsShellDir: opts.packDirs["windows-shell"],
        includeCua: opts.includeCua ?? true,
      });
      const fullStage = await stageWorkspacePayload({
        profile: "offline-full",
        target,
        stagingRoot: path.join(work, "stage-offline-full"),
        cacheDirectory: opts.cacheDirectory,
        voiceToolsArchive: opts.voiceToolsArchive,
        windowsShellDir: opts.packDirs["windows-shell"],
        includeCua: opts.includeCua ?? true,
      });
      const slimManifest = await buildOptionalPacks({
        profile: "slim",
        target,
        format,
        version: opts.version,
        outputDir: path.join(outputDir, "slim"),
        mirrorBases: opts.mirrorBases,
        packDirs: slimStage.packDirs,
        corePayloadDir: slimStage.coreDir,
      });
      const fullManifest = await buildOptionalPacks({
        profile: "offline-full",
        target,
        format,
        version: opts.version,
        outputDir: path.join(outputDir, "offline-full"),
        mirrorBases: opts.mirrorBases,
        corePayloadDir: fullStage.coreDir,
      });
      const fullPacked = fullManifest.corePayload?.packedBytes ?? 0;
      const slimPacked = slimManifest.corePayload?.packedBytes ?? 0;
      const savedPacked = fullPacked - slimPacked;
      const fullRaw = fullManifest.corePayload?.unpackedBytes ?? 0;
      const slimRaw = slimManifest.corePayload?.unpackedBytes ?? 0;
      const savedRaw = fullRaw - slimRaw;
      const comparison = {
        target,
        format,
        offlineFull: fullManifest.corePayload,
        slimCore: slimManifest.corePayload,
        optionalPacks: Object.fromEntries(
          Object.entries(slimManifest.packs).map(([id, info]) => [
            id,
            {
              unpackedBytes: info.unpackedBytes,
              packedBytes: info.sizeBytes,
              fileCount: info.fileCount,
              sha256: info.sha256,
              url: info.url,
            },
          ]),
        ),
        savings: {
          unpackedBytes: savedRaw,
          unpackedReductionPct:
            fullRaw > 0 ? Number(((savedRaw / fullRaw) * 100).toFixed(2)) : 0,
          packedBytes: savedPacked,
          packedReductionPct:
            fullPacked > 0
              ? Number(((savedPacked / fullPacked) * 100).toFixed(2))
              : 0,
        },
      };
      await writeFile(
        path.join(outputDir, "size-comparison.json"),
        `${JSON.stringify(comparison, null, 2)}\n`,
      );
      console.log(JSON.stringify(comparison, null, 2));
      return;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  let work;
  try {
    let packDirs = opts.packDirs;
    let corePayloadDir = opts.corePayloadDir;
    if (opts.fromWorkspace) {
      work = await mkdtemp(path.join(os.tmpdir(), "linger-pack-stage-"));
      const staged = await stageWorkspacePayload({
        profile: opts.profile,
        target,
        stagingRoot: work,
        cacheDirectory: opts.cacheDirectory,
        voiceToolsArchive: opts.voiceToolsArchive,
        windowsShellDir: opts.packDirs["windows-shell"],
        includeCua: opts.includeCua ?? true,
      });
      packDirs = { ...staged.packDirs, ...opts.packDirs };
      corePayloadDir = staged.coreDir;
    }
    const manifest = await buildOptionalPacks({
      profile: opts.profile,
      target,
      format,
      version: opts.version,
      outputDir,
      manifestDir: opts.manifestDir,
      releaseAssets: Boolean(opts.releaseAssets),
      ...(opts.appName ? { appName: opts.appName } : {}),
      ...(opts.tagPrefix ? { tagPrefix: opts.tagPrefix } : {}),
      mirrorBases: opts.mirrorBases,
      packDirs,
      corePayloadDir,
    });
    console.log(JSON.stringify(manifest, null, 2));
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runCli();
}
