#!/usr/bin/env node
/**
 * Transcode LingerX Evolution Atlas release videos into fast-start 1080p30
 * web H.264 MP4 + representative WebP posters, compute SHA-256 checksums,
 * generate a staging manifest, and optionally upload to Cloudflare R2 via
 * Cloudflare's official `cf` CLI (default) or `wrangler` fallback.
 *
 * Never writes large media outputs inside the Git repository tree.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
export const WEB_MANIFEST_PATH = path.join(
  REPO_ROOT,
  "apps/web/src/features/evolution-atlas/evolution-release-videos.manifest.json",
);
export const GO_MANIFEST_PATH = path.join(
  REPO_ROOT,
  "apps/computer/local-daemon/internal/atlasvideos/manifest.json",
);

export const DEFAULT_SOURCE_DIR = "/Users/cdd/Movies/LingerX";
export const DEFAULT_BUCKET_NAME = "lingerx-atlas-media";
export const DEFAULT_UPLOADER = "cf";
export const DEFAULT_CRF = 24;

const VERSION_RE = /^v(\d+)\.(\d+)\.(\d+)$/u;
const SAFE_KEY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SAFE_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;

export function compareSemverTags(left, right) {
  const lm = VERSION_RE.exec(left);
  const rm = VERSION_RE.exec(right);
  if (!lm && !rm) return left.localeCompare(right);
  if (!lm) return -1;
  if (!rm) return 1;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(lm[i]) - Number(rm[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function validateObjectKey(key) {
  if (typeof key !== "string" || !key || key.length > 256) {
    throw new Error(`Invalid R2 object key length: ${String(key)}`);
  }
  if (key === "manifest.json") {
    return key;
  }
  if (
    key.startsWith("/") ||
    key.endsWith("/") ||
    key.includes("\\") ||
    key.includes("://") ||
    key.includes("%2F") ||
    key.includes("%2f")
  ) {
    throw new Error(`Disallowed R2 object key syntax: ${key}`);
  }
  const parts = key.split("/");
  if (parts.length < 2 || parts.length > 4) {
    throw new Error(`R2 object key must have 2-4 segments: ${key}`);
  }
  for (const part of parts) {
    if (part === "." || part === ".." || !SAFE_KEY_SEGMENT_RE.test(part)) {
      throw new Error(`Unsafe R2 object key segment "${part}" in ${key}`);
    }
  }
  return key;
}

export function validateBucketName(bucket) {
  if (typeof bucket !== "string" || !SAFE_BUCKET_RE.test(bucket)) {
    throw new Error(
      `Invalid Cloudflare R2 bucket name "${String(bucket)}". Expected 3-63 lowercase letters, digits, or hyphens.`,
    );
  }
  return bucket;
}

export function normalizePublicBaseUrl(raw) {
  if (!raw) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `Public base URL must not contain credentials, query, or fragment: ${trimmed}`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!isLoopback && parsed.protocol !== "https:") {
    throw new Error(
      `Public R2 base URL must use https:// (got ${parsed.protocol})`,
    );
  }
  return parsed.href.replace(/\/+$/u, "");
}

export function assertOutDirOutsideRepo(outDir, repoRoot = REPO_ROOT) {
  const resolvedOut = path.resolve(outDir);
  const resolvedRepo = path.resolve(repoRoot);
  const rel = path.relative(resolvedRepo, resolvedOut);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new Error(
      `Refusing to write staged media inside the Git repository (${resolvedOut}). Pass an external --out-dir such as /tmp/lingerx-atlas-videos-staging.`,
    );
  }
  return resolvedOut;
}

export function parseCliArgs(argv) {
  const opts = {
    sourceDir: DEFAULT_SOURCE_DIR,
    outDir: path.join(os.tmpdir(), "lingerx-atlas-videos-staging"),
    versions: null,
    dryRun: false,
    upload: false,
    uploader: DEFAULT_UPLOADER,
    bucket: DEFAULT_BUCKET_NAME,
    createBucket: false,
    enableR2Dev: false,
    publicBaseUrl: "",
    writeManifest: false,
    crf: DEFAULT_CRF,
    help: false,
  };

  const nextValue = (index, flag) => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--source-dir":
        opts.sourceDir = nextValue(i, arg);
        i += 1;
        break;
      case "--out-dir":
        opts.outDir = nextValue(i, arg);
        i += 1;
        break;
      case "--versions": {
        const raw = nextValue(i, arg);
        i += 1;
        const parsed = raw
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean);
        for (const ver of parsed) {
          if (!VERSION_RE.test(ver)) {
            throw new Error(`Invalid version "${ver}" in --versions`);
          }
        }
        opts.versions = [...new Set(parsed)].sort(compareSemverTags);
        break;
      }
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--upload":
        opts.upload = true;
        break;
      case "--uploader": {
        const val = nextValue(i, arg).trim().toLowerCase();
        i += 1;
        if (val !== "cf" && val !== "wrangler") {
          throw new Error(
            `Unsupported --uploader "${val}". Expected "cf" or "wrangler".`,
          );
        }
        opts.uploader = val;
        break;
      }
      case "--bucket":
        opts.bucket = validateBucketName(nextValue(i, arg).trim());
        i += 1;
        break;
      case "--create-bucket":
        opts.createBucket = true;
        break;
      case "--enable-r2-dev":
        opts.enableR2Dev = true;
        break;
      case "--public-base-url":
        opts.publicBaseUrl = normalizePublicBaseUrl(nextValue(i, arg));
        i += 1;
        break;
      case "--write-manifest":
        opts.writeManifest = true;
        break;
      case "--crf": {
        const num = Number(nextValue(i, arg));
        i += 1;
        if (!Number.isInteger(num) || num < 16 || num > 34) {
          throw new Error(`Invalid --crf "${num}". Expected integer 16-34.`);
        }
        opts.crf = num;
        break;
      }
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (opts.dryRun && opts.upload) {
    throw new Error("Cannot combine --dry-run with --upload.");
  }
  if (!opts.dryRun && !opts.upload && !opts.help) {
    opts.dryRun = true;
  }
  if (opts.upload) {
    validateBucketName(opts.bucket);
  }
  return opts;
}

export function discoverVersionSources(sourceDir, requestedVersions = null) {
  if (!existsSync(sourceDir)) {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  const dirNames = readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && VERSION_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareSemverTags);

  const selected = requestedVersions
    ? requestedVersions.filter((ver) => {
        if (!dirNames.includes(ver)) {
          throw new Error(
            `Requested version ${ver} was not found under ${sourceDir}`,
          );
        }
        return true;
      })
    : dirNames;

  const sources = [];
  for (const version of selected) {
    const versionDir = path.join(sourceDir, version);
    const files = readdirSync(versionDir).sort();
    const videoFile = files.find((name) => name.endsWith("-1080p30-final.mp4"));
    if (!videoFile) {
      if (requestedVersions) {
        throw new Error(`No *-1080p30-final.mp4 source found in ${versionDir}`);
      }
      continue;
    }
    const keyframesDir = path.join(versionDir, "keyframes");
    const posterSource = selectBestKeyframe(keyframesDir);
    sources.push({
      version,
      versionDir,
      videoSourcePath: path.join(versionDir, videoFile),
      posterSourcePath: posterSource,
      videoKey: validateObjectKey(`${version}/lingerx-${version}-atlas.mp4`),
      posterKey: validateObjectKey(`${version}/poster.webp`),
    });
  }
  return sources;
}

/**
 * Picks a representative non-black hero frame from a version's `keyframes/`
 * directory (preferring mid-film scenes 02-07 and rejecting dark/blank frames
 * via file-size heuristic). Returns `null` if no suitable keyframe exists.
 */
export function selectBestKeyframe(keyframesDir) {
  if (!existsSync(keyframesDir)) return null;
  const candidates = readdirSync(keyframesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.(?:png|webp|jpg|jpeg)$/iu.test(entry.name) &&
        !entry.name.startsWith("en-check-"),
    )
    .map((entry) => {
      const fullPath = path.join(keyframesDir, entry.name);
      const size = statSync(fullPath).size;
      const prefixMatch = /^(\d{2})-/u.exec(entry.name);
      const index = prefixMatch ? Number(prefixMatch[1]) : 99;
      return { name: entry.name, fullPath, size, index };
    })
    .filter((item) => item.size >= 100_000);

  if (candidates.length === 0) return null;

  const midFilm = candidates.filter((c) => c.index >= 2 && c.index <= 7);
  const pool = midFilm.length > 0 ? midFilm : candidates;
  pool.sort((a, b) => b.size - a.size || a.index - b.index);
  return pool[0].fullPath;
}

export function buildFfmpegVideoArgs(inputPath, outputPath, crf = DEFAULT_CRF) {
  return [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputPath,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(crf),
    "-pix_fmt",
    "yuv420p",
    "-vf",
    "scale=1920:-2:flags=lanczos",
    "-r",
    "30",
    "-movflags",
    "+faststart",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-threads",
    "2",
    outputPath,
  ];
}

export function buildFfmpegPosterArgs({
  posterSourcePath,
  videoSourcePath,
  durationSec,
  outputPath,
  format = "webp",
}) {
  const codecArgs =
    format === "png" ? ["-c:v", "png"] : ["-c:v", "libwebp", "-quality", "82"];
  if (posterSourcePath) {
    return [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      posterSourcePath,
      "-vf",
      "scale=1280:-2:flags=lanczos",
      ...codecArgs,
      "-frames:v",
      "1",
      outputPath,
    ];
  }
  const seekSec =
    Number.isFinite(durationSec) && durationSec > 4
      ? (durationSec * 0.28).toFixed(2)
      : "4.00";
  return [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    seekSec,
    "-i",
    videoSourcePath,
    "-vf",
    "scale=1280:-2:flags=lanczos",
    ...codecArgs,
    "-frames:v",
    "1",
    outputPath,
  ];
}

export function buildCwebpArgs(inputPngPath, outputWebpPath, quality = 82) {
  return ["-q", String(quality), "-quiet", inputPngPath, "-o", outputWebpPath];
}

async function ffmpegSupportsLibwebp() {
  try {
    const { stdout } = await execFileAsync("ffmpeg", [
      "-hide_banner",
      "-encoders",
    ]);
    return /\blibwebp\b/u.test(stdout);
  } catch {
    return false;
  }
}

async function generatePosterWebp({
  posterSourcePath,
  videoSourcePath,
  durationSec,
  outputPath,
  hasLibwebp,
}) {
  if (hasLibwebp) {
    await execFileAsync(
      "ffmpeg",
      buildFfmpegPosterArgs({
        posterSourcePath,
        videoSourcePath,
        durationSec,
        outputPath,
        format: "webp",
      }),
    );
    return;
  }
  const tempPng = `${outputPath}.tmp.png`;
  try {
    await execFileAsync(
      "ffmpeg",
      buildFfmpegPosterArgs({
        posterSourcePath,
        videoSourcePath,
        durationSec,
        outputPath: tempPng,
        format: "png",
      }),
    );
    await execFileAsync("cwebp", buildCwebpArgs(tempPng, outputPath, 82));
  } finally {
    rmSync(tempPng, { force: true });
  }
}

/**
 * Builds the exact CLI invocation for uploading one R2 object.
 *
 * Cloudflare official `cf` v1.2.0 (`cf r2 objects put`):
 *   cf r2 objects put <object-key> --bucket-name <bucket> --file <path>
 *     --content-type <mime> --content-length <bytes> --quiet
 * Note: `cf r2 objects put` does NOT accept `--cache-control`.
 *
 * Wrangler fallback (`--uploader wrangler`):
 *   wrangler r2 object put <bucket>/<object-key> --file <path>
 *     --content-type <mime> --cache-control "public, max-age=31536000, immutable" --remote
 */
export function buildUploadCommand({
  uploader,
  bucket,
  key,
  filePath,
  contentType,
  sizeBytes,
}) {
  validateBucketName(bucket);
  validateObjectKey(key);
  if (uploader === "wrangler") {
    return {
      command: "wrangler",
      args: [
        "r2",
        "object",
        "put",
        `${bucket}/${key}`,
        "--file",
        filePath,
        "--content-type",
        contentType,
        "--cache-control",
        "public, max-age=31536000, immutable",
        "--remote",
      ],
    };
  }
  return {
    command: "cf",
    args: [
      "r2",
      "objects",
      "put",
      key,
      "--bucket-name",
      bucket,
      "--file",
      filePath,
      "--content-type",
      contentType,
      "--content-length",
      String(sizeBytes),
      "--quiet",
    ],
  };
}

export function buildCreateBucketCommand(uploader, bucket) {
  validateBucketName(bucket);
  if (uploader === "wrangler") {
    return {
      command: "wrangler",
      args: ["r2", "bucket", "create", bucket],
    };
  }
  return {
    command: "cf",
    args: ["r2", "buckets", "create", "--name", bucket],
  };
}

export function buildEnableR2DevCommand(bucket) {
  validateBucketName(bucket);
  return {
    command: "cf",
    args: [
      "r2",
      "buckets",
      "domains",
      "managed",
      "replace",
      bucket,
      "--enabled",
      "--force",
    ],
  };
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function probeDurationSec(videoPath) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    videoPath,
  ]);
  const parsed = Number(stdout.trim());
  return Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed * 10) / 10
    : 0;
}

export function mergeManifestEntries(
  existingManifest,
  artifacts,
  publicBaseUrl,
) {
  const byVersion = new Map(artifacts.map((item) => [item.version, item]));
  const updatedReleases = existingManifest.releases.map((entry) => {
    const built = byVersion.get(entry.version);
    if (!built) return entry;
    return {
      ...entry,
      durationSec: built.durationSec || entry.durationSec,
      videoKey: built.videoKey,
      posterKey: built.posterKey,
      sha256: built.sha256,
      sizeBytes: built.sizeBytes,
      posterSha256: built.posterSha256,
      posterSizeBytes: built.posterSizeBytes,
      status: "ready",
    };
  });

  return {
    ...existingManifest,
    defaultBaseUrl: publicBaseUrl || existingManifest.defaultBaseUrl || "",
    releases: updatedReleases,
  };
}

function printUsage() {
  process.stdout
    .write(`Usage: node scripts/atlas/publish-atlas-videos-r2.mjs [options]

Options:
  --source-dir <dir>       Source movies root (default: ${DEFAULT_SOURCE_DIR})
  --out-dir <dir>          Staging output dir outside git (default: <tmp>/lingerx-atlas-videos-staging)
  --versions <csv>         Comma-separated versions to process (e.g. v0.8.0,v0.9.0)
  --dry-run                Transcode & build staging manifest locally without uploading (default)
  --upload                 Upload transcoded videos & posters to Cloudflare R2
  --uploader <cf|wrangler> Upload CLI tool (default: cf; official Cloudflare cf v1.2.0 CLI)
  --bucket <name>          Cloudflare R2 bucket name (default: ${DEFAULT_BUCKET_NAME})
  --create-bucket          Create the R2 bucket before uploading
  --enable-r2-dev          Enable r2.dev public domain on the bucket (cf CLI)
  --public-base-url <url>  Public HTTPS R2 base URL recorded in staging & repo manifests
  --write-manifest         Write sha256, sizeBytes, and defaultBaseUrl back to Web & Go manifests
  --crf <16-34>            H.264 CRF quality target (default: ${DEFAULT_CRF})
  -h, --help               Show this help
`);
}

export async function run(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage();
    return null;
  }

  const outDir = assertOutDirOutsideRepo(opts.outDir);
  mkdirSync(outDir, { recursive: true });

  const sources = discoverVersionSources(opts.sourceDir, opts.versions);
  if (sources.length === 0) {
    throw new Error(`No matching release videos found in ${opts.sourceDir}`);
  }

  const hasLibwebp = await ffmpegSupportsLibwebp();
  const artifacts = [];
  for (const src of sources) {
    const versionOutDir = path.join(outDir, src.version);
    mkdirSync(versionOutDir, { recursive: true });

    const outVideoPath = path.join(outDir, src.videoKey);
    const outPosterPath = path.join(outDir, src.posterKey);

    const durationSec = await probeDurationSec(src.videoSourcePath);
    process.stderr.write(
      `[atlas-r2] transcoding ${src.version} (${durationSec}s)...\n`,
    );
    await execFileAsync(
      "ffmpeg",
      buildFfmpegVideoArgs(src.videoSourcePath, outVideoPath, opts.crf),
    );
    await generatePosterWebp({
      posterSourcePath: src.posterSourcePath,
      videoSourcePath: src.videoSourcePath,
      durationSec,
      outputPath: outPosterPath,
      hasLibwebp,
    });

    const [videoSha, posterSha] = await Promise.all([
      sha256File(outVideoPath),
      sha256File(outPosterPath),
    ]);
    const videoSize = statSync(outVideoPath).size;
    const posterSize = statSync(outPosterPath).size;
    process.stderr.write(
      `[atlas-r2] staged ${src.version}: video=${(videoSize / 1_048_576).toFixed(2)} MiB poster=${(posterSize / 1024).toFixed(1)} KiB\n`,
    );

    artifacts.push({
      version: src.version,
      durationSec,
      videoKey: src.videoKey,
      posterKey: src.posterKey,
      videoPath: outVideoPath,
      posterPath: outPosterPath,
      sha256: videoSha,
      sizeBytes: videoSize,
      posterSha256: posterSha,
      posterSizeBytes: posterSize,
    });
  }

  const stagingManifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    bucket: opts.bucket,
    uploader: opts.uploader,
    publicBaseUrl: opts.publicBaseUrl,
    artifacts: artifacts.map((item) => ({
      version: item.version,
      durationSec: item.durationSec,
      videoKey: item.videoKey,
      posterKey: item.posterKey,
      sha256: item.sha256,
      sizeBytes: item.sizeBytes,
      posterSha256: item.posterSha256,
      posterSizeBytes: item.posterSizeBytes,
    })),
  };
  const stagingManifestPath = path.join(outDir, "manifest.json");
  writeFileSync(
    stagingManifestPath,
    `${JSON.stringify(stagingManifest, null, 2)}\n`,
    "utf8",
  );

  if (opts.upload) {
    if (opts.createBucket) {
      const cmd = buildCreateBucketCommand(opts.uploader, opts.bucket);
      await execFileAsync(cmd.command, cmd.args);
    }
    if (opts.enableR2Dev && opts.uploader === "cf") {
      const cmd = buildEnableR2DevCommand(opts.bucket);
      await execFileAsync(cmd.command, cmd.args);
    }
    for (const item of artifacts) {
      process.stderr.write(
        `[atlas-r2] uploading ${item.videoKey} & ${item.posterKey} to ${opts.bucket}...\n`,
      );
      const videoUpload = buildUploadCommand({
        uploader: opts.uploader,
        bucket: opts.bucket,
        key: item.videoKey,
        filePath: item.videoPath,
        contentType: "video/mp4",
        sizeBytes: item.sizeBytes,
      });
      await execFileAsync(videoUpload.command, videoUpload.args);

      const posterUpload = buildUploadCommand({
        uploader: opts.uploader,
        bucket: opts.bucket,
        key: item.posterKey,
        filePath: item.posterPath,
        contentType: "image/webp",
        sizeBytes: item.posterSizeBytes,
      });
      await execFileAsync(posterUpload.command, posterUpload.args);
    }

    const manifestSize = statSync(stagingManifestPath).size;
    process.stderr.write(
      `[atlas-r2] uploading manifest.json (${manifestSize} B) to ${opts.bucket}...\n`,
    );
    const manifestUpload = buildUploadCommand({
      uploader: opts.uploader,
      bucket: opts.bucket,
      key: "manifest.json",
      filePath: stagingManifestPath,
      contentType: "application/json",
      sizeBytes: manifestSize,
    });
    await execFileAsync(manifestUpload.command, manifestUpload.args);
  }

  if (opts.writeManifest) {
    for (const manifestFile of [WEB_MANIFEST_PATH, GO_MANIFEST_PATH]) {
      const existing = JSON.parse(readFileSync(manifestFile, "utf8"));
      const merged = mergeManifestEntries(
        existing,
        artifacts,
        opts.publicBaseUrl,
      );
      writeFileSync(
        manifestFile,
        `${JSON.stringify(merged, null, 2)}\n`,
        "utf8",
      );
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        mode: opts.upload ? "upload" : "dry-run",
        uploader: opts.uploader,
        bucket: opts.bucket,
        outDir,
        manifestPath: stagingManifestPath,
        count: artifacts.length,
        artifacts: stagingManifest.artifacts,
      },
      null,
      2,
    )}\n`,
  );
  return stagingManifest;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  run().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
