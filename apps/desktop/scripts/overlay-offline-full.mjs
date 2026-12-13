// Overlays staged Wave 2B optional capability packs (`voice` and `computer-use`)
// back onto a compiled `slim` desktop `dist/` tree so CI can package a companion
// `offline-full` installer without recompiling Go, Web UI, or esbuild bundles.
//
// Usage:
//   node apps/desktop/scripts/overlay-offline-full.mjs --target darwin-arm64 [--native-dir DIR]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createZstdDecompress } from "node:zlib";

import { stageDesktopComputerTools } from "./stage-computer-tools.mjs";

const defaultDesktopDir = fileURLToPath(new URL("../", import.meta.url));

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function collectFileDigests(rootDir) {
  const files = {};
  const walk = async (directory) => {
    for (const entry of (await readdir(directory)).sort()) {
      const full = path.join(directory, entry);
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        throw new Error(`Unexpected symlink in runtime directory: ${full}`);
      }
      if (info.isDirectory()) {
        await walk(full);
      } else {
        const rel = path.relative(rootDir, full).split(path.sep).join("/");
        if (rel === "files.json") continue;
        files[rel] = {
          bytes: info.size,
          sha256: await sha256File(full),
        };
      }
    }
  };
  await walk(rootDir);
  return files;
}

function extractTarZstWithNode(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xf", "-", "-C", destDir], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    const source = createReadStream(archivePath);
    const decompress = createZstdDecompress({
      params: { [zlibConstants.ZSTD_d_windowLogMax]: 27 },
    });
    const fail = (err) => {
      if (!source.destroyed) source.destroy();
      if (!decompress.destroyed) decompress.destroy();
      reject(err);
    };
    source.on("error", fail);
    decompress.on("error", fail);
    child.stdin.on("error", (err) => {
      if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
        fail(err);
      }
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited ${code}: ${stderr.trim()}`));
    });
    source.pipe(decompress).pipe(child.stdin);
  });
}

async function restoreVoiceToolsInInstaller({
  desktopDir,
  target,
  nativeDir,
  voiceStageDir,
}) {
  const sourceDistPath = path.join(
    desktopDir,
    "distribution",
    `${target}.json`,
  );
  const stagedDistPath = path.join(
    desktopDir,
    "dist",
    "installer",
    "distribution.json",
  );
  if (!existsSync(sourceDistPath) || !existsSync(stagedDistPath)) return;

  const sourceDist = JSON.parse(await readFile(sourceDistPath, "utf8"));
  const stagedDist = JSON.parse(await readFile(stagedDistPath, "utf8"));
  const voiceTools = Array.isArray(sourceDist.voiceTools)
    ? sourceDist.voiceTools
    : [];
  const installerDir = path.join(desktopDir, "dist", "installer");

  for (const entry of voiceTools) {
    if (typeof entry?.file !== "string") continue;
    const baseName = path.basename(entry.file);
    const dest = path.join(installerDir, entry.file);
    const candidates = [
      path.join(voiceStageDir, "voice-tools", baseName),
      path.join(nativeDir, baseName),
    ];
    const from = candidates.find((candidate) => existsSync(candidate));
    if (!from) {
      throw new Error(
        `offline-full overlay for ${target} missing voice tools archive ${baseName}`,
      );
    }
    const size = (await stat(from)).size;
    const digest = await sha256File(from);
    if (size !== entry.bytes || digest !== entry.sha256) {
      throw new Error(`${from} does not match ${sourceDistPath}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(from, dest);
  }

  stagedDist.packageProfile = "offline-full";
  stagedDist.voiceTools = voiceTools;
  await writeFile(stagedDistPath, JSON.stringify(stagedDist));
}

async function overlayVoiceExternalsInRuntime({
  desktopDir,
  target,
  voiceStageDir,
}) {
  const runtimeDir = path.join(
    desktopDir,
    "dist",
    "installer",
    "native",
    `runtime-${target}`,
  );
  const manifestPath = path.join(runtimeDir, "manifest.json");
  if (!existsSync(manifestPath)) return;

  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const unpackedRoot = path.join(runtimeDir, "runtime");
  if (manifest.layout === "archive" && manifest.archive?.file) {
    const archivePath = path.join(runtimeDir, manifest.archive.file);
    await rm(unpackedRoot, { recursive: true, force: true });
    await extractTarZstWithNode(archivePath, runtimeDir);
    await rm(archivePath, { force: true });
    delete manifest.archive;
    manifest.layout = "directory";
  }

  const voiceModulesSrc = path.join(voiceStageDir, "node_modules");
  const targetModulesDir = path.join(
    unpackedRoot,
    "node-services",
    "node_modules",
  );
  if (existsSync(voiceModulesSrc)) {
    await mkdir(targetModulesDir, { recursive: true });
    await cp(voiceModulesSrc, targetModulesDir, {
      recursive: true,
      force: true,
    });
  }

  const filesJsonPath = path.join(unpackedRoot, "files.json");
  const existingFilesManifest = JSON.parse(
    await readFile(filesJsonPath, "utf8"),
  );
  const updatedFiles = await collectFileDigests(unpackedRoot);
  await writeFile(
    filesJsonPath,
    JSON.stringify({ ...existingFilesManifest, files: updatedFiles }, null, 1),
  );

  manifest.profile = "offline-full";
  manifest.optionalPacks = [];
  manifest.directory = {
    file: "runtime/files.json",
    sha256: await sha256File(filesJsonPath),
    bytes: (await stat(filesJsonPath)).size,
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
}

export async function overlayOfflineFull({
  target,
  desktopDir = defaultDesktopDir,
  nativeDir = process.env.LINGER_NATIVE_POSTGRES_DIR ||
    path.join(homedir(), ".cache", "linger-desktop"),
  stageTools = stageDesktopComputerTools,
} = {}) {
  if (!target) {
    throw new Error("overlay-offline-full requires --target <target>");
  }
  const voiceStageDir = path.join(
    desktopDir,
    "dist",
    "optional-packs-staging",
    target,
    "voice",
  );
  await restoreVoiceToolsInInstaller({
    desktopDir,
    target,
    nativeDir,
    voiceStageDir,
  });
  await overlayVoiceExternalsInRuntime({
    desktopDir,
    target,
    voiceStageDir,
  });
  await stageTools([target], {
    dist: path.join(desktopDir, "dist"),
    profile: "offline-full",
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const argv = process.argv.slice(2);
  let target = "";
  let nativeDir;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--target") target = argv[++i] ?? "";
    else if (argv[i] === "--native-dir")
      nativeDir = path.resolve(argv[++i] ?? "");
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  await overlayOfflineFull({ target, ...(nativeDir ? { nativeDir } : {}) });
  console.log(`overlay-offline-full: prepared offline-full dist for ${target}`);
}
