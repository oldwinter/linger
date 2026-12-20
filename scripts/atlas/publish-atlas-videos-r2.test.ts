import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_BUCKET_NAME,
  DEFAULT_UPLOADER,
  REPO_ROOT,
  assertOutDirOutsideRepo,
  buildCreateBucketCommand,
  buildCwebpArgs,
  buildEnableR2DevCommand,
  buildFfmpegPosterArgs,
  buildFfmpegVideoArgs,
  buildUploadCommand,
  compareSemverTags,
  discoverVersionSources,
  mergeManifestEntries,
  normalizePublicBaseUrl,
  parseCliArgs,
  selectBestKeyframe,
  validateBucketName,
  validateObjectKey,
} from "./publish-atlas-videos-r2.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("publish-atlas-videos-r2 script helpers", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses CLI defaults and validates mutually exclusive or unsafe flags", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.dryRun).toBe(true);
    expect(defaults.upload).toBe(false);
    expect(defaults.uploader).toBe(DEFAULT_UPLOADER);
    expect(defaults.bucket).toBe(DEFAULT_BUCKET_NAME);
    expect(defaults.crf).toBe(24);

    const parsed = parseCliArgs([
      "--upload",
      "--bucket",
      "lingerx-atlas-media",
      "--uploader",
      "cf",
      "--versions",
      "v0.9.0,v0.2.0,v0.10.0",
      "--public-base-url",
      "https://media.lingerx.dev/atlas/",
      "--write-manifest",
      "--create-bucket",
      "--enable-r2-dev",
    ]);
    expect(parsed.upload).toBe(true);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.versions).toEqual(["v0.2.0", "v0.9.0", "v0.10.0"]);
    expect(parsed.publicBaseUrl).toBe("https://media.lingerx.dev/atlas");
    expect(parsed.writeManifest).toBe(true);
    expect(parsed.createBucket).toBe(true);
    expect(parsed.enableR2Dev).toBe(true);

    expect(() => parseCliArgs(["--dry-run", "--upload"])).toThrow(
      /Cannot combine/u,
    );
    expect(() => parseCliArgs(["--versions", "v0.9.0,../bad"])).toThrow(
      /Invalid version/u,
    );
    expect(() => parseCliArgs(["--uploader", "s3cmd"])).toThrow(
      /Unsupported --uploader/u,
    );
    expect(() => parseCliArgs(["--bucket", "BAD_BUCKET"])).toThrow(
      /Invalid Cloudflare R2 bucket name/u,
    );
    expect(() =>
      parseCliArgs(["--public-base-url", "http://media.lingerx.dev"]),
    ).toThrow(/https:\/\//u);
  });

  it("enforces strict security checks on keys, buckets, base URLs, and outDir outside git", () => {
    expect(validateObjectKey("v0.9.0/lingerx-v0.9.0-atlas.mp4")).toBe(
      "v0.9.0/lingerx-v0.9.0-atlas.mp4",
    );
    expect(() => validateObjectKey("../escape.mp4")).toThrow();
    expect(() => validateObjectKey("/leading/slash.mp4")).toThrow();
    expect(() => validateObjectKey("v0.9.0%2Fencoded.mp4")).toThrow();
    expect(() => validateBucketName("a")).toThrow();
    expect(normalizePublicBaseUrl("http://127.0.0.1:18080/")).toBe(
      "http://127.0.0.1:18080",
    );
    expect(() =>
      normalizePublicBaseUrl("https://user:pass@media.lingerx.dev"),
    ).toThrow();

    expect(() =>
      assertOutDirOutsideRepo(path.join(REPO_ROOT, "apps/web/public")),
    ).toThrow(/Refusing to write staged media inside the Git repository/u);

    const safeTmp = makeTempDir("atlas-out-");
    expect(assertOutDirOutsideRepo(safeTmp)).toBe(path.resolve(safeTmp));
    expect(compareSemverTags("v0.2.0", "v0.10.0")).toBeLessThan(0);
  });

  it("builds exact Cloudflare cf v1.2.0 commands without --cache-control and supports wrangler fallback", () => {
    const cfUpload = buildUploadCommand({
      uploader: "cf",
      bucket: "lingerx-atlas-media",
      key: "v0.9.0/lingerx-v0.9.0-atlas.mp4",
      filePath: "/tmp/stage/v0.9.0/lingerx-v0.9.0-atlas.mp4",
      contentType: "video/mp4",
      sizeBytes: 8_421_120,
    });
    expect(cfUpload.command).toBe("cf");
    expect(cfUpload.args).toEqual([
      "r2",
      "objects",
      "put",
      "v0.9.0/lingerx-v0.9.0-atlas.mp4",
      "--bucket-name",
      "lingerx-atlas-media",
      "--file",
      "/tmp/stage/v0.9.0/lingerx-v0.9.0-atlas.mp4",
      "--content-type",
      "video/mp4",
      "--content-length",
      "8421120",
      "--quiet",
    ]);
    expect(cfUpload.args).not.toContain("--cache-control");

    expect(buildCreateBucketCommand("cf", "lingerx-atlas-media")).toEqual({
      command: "cf",
      args: ["r2", "buckets", "create", "--name", "lingerx-atlas-media"],
    });
    expect(buildEnableR2DevCommand("lingerx-atlas-media")).toEqual({
      command: "cf",
      args: [
        "r2",
        "buckets",
        "domains",
        "managed",
        "replace",
        "lingerx-atlas-media",
        "--enabled",
        "--force",
      ],
    });

    const wranglerUpload = buildUploadCommand({
      uploader: "wrangler",
      bucket: "lingerx-atlas-media",
      key: "v0.9.0/poster.webp",
      filePath: "/tmp/stage/v0.9.0/poster.webp",
      contentType: "image/webp",
      sizeBytes: 64_000,
    });
    expect(wranglerUpload.command).toBe("wrangler");
    expect(wranglerUpload.args).toContain("--cache-control");
    expect(wranglerUpload.args).toContain("--remote");

    const manifestUpload = buildUploadCommand({
      uploader: "cf",
      bucket: "lingerx-atlas-media",
      key: "manifest.json",
      filePath: "/tmp/stage/manifest.json",
      contentType: "application/json",
      sizeBytes: 2_048,
    });
    expect(manifestUpload.args[3]).toBe("manifest.json");
    expect(() => validateObjectKey("secret.txt")).toThrow();
  });

  it("discovers version sources, selects representative non-black keyframes, builds faststart ffmpeg args, and merges manifests", () => {
    const sourceRoot = makeTempDir("atlas-src-");
    const v08Dir = path.join(sourceRoot, "v0.8.0");
    const v08Kf = path.join(v08Dir, "keyframes");
    mkdirSync(v08Kf, { recursive: true });
    writeFileSync(
      path.join(v08Dir, "lingerx-v0.8.0-update-1080p30-final.mp4"),
      "fake-mp4",
    );
    // Tiny black opening frame should lose to rich mid-film keyframe
    writeFileSync(path.join(v08Kf, "01-opening.png"), Buffer.alloc(12_000));
    writeFileSync(path.join(v08Kf, "03-main-scene.png"), Buffer.alloc(240_000));
    writeFileSync(path.join(v08Kf, "04-hero.png"), Buffer.alloc(380_000));
    writeFileSync(
      path.join(v08Kf, "en-check-ignored.png"),
      Buffer.alloc(900_000),
    );

    expect(selectBestKeyframe(v08Kf)).toBe(path.join(v08Kf, "04-hero.png"));

    const discovered = discoverVersionSources(sourceRoot);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.version).toBe("v0.8.0");
    expect(discovered[0]!.videoKey).toBe("v0.8.0/lingerx-v0.8.0-atlas.mp4");
    expect(discovered[0]!.posterKey).toBe("v0.8.0/poster.webp");

    const videoArgs = buildFfmpegVideoArgs("/in.mp4", "/out.mp4", 24);
    expect(videoArgs).toContain("+faststart");
    expect(videoArgs).toContain("yuv420p");
    expect(videoArgs).toContain("libx264");

    const posterArgsFromKf = buildFfmpegPosterArgs({
      posterSourcePath: "/kf.png",
      videoSourcePath: "/in.mp4",
      durationSec: 38,
      outputPath: "/poster.webp",
    });
    expect(posterArgsFromKf).toContain("libwebp");
    expect(posterArgsFromKf).toContain("/kf.png");

    const posterArgsPng = buildFfmpegPosterArgs({
      posterSourcePath: "/kf.png",
      videoSourcePath: "/in.mp4",
      durationSec: 38,
      outputPath: "/poster.tmp.png",
      format: "png",
    });
    expect(posterArgsPng).toContain("png");
    expect(buildCwebpArgs("/poster.tmp.png", "/poster.webp", 82)).toEqual([
      "-q",
      "82",
      "-quiet",
      "/poster.tmp.png",
      "-o",
      "/poster.webp",
    ]);

    const posterArgsFallback = buildFfmpegPosterArgs({
      posterSourcePath: null,
      videoSourcePath: "/in.mp4",
      durationSec: 40,
      outputPath: "/poster.webp",
    });
    expect(posterArgsFallback).toContain("-ss");
    expect(posterArgsFallback).toContain("11.20");

    const merged = mergeManifestEntries(
      {
        schemaVersion: 1,
        defaultBaseUrl: "",
        releases: [
          {
            version: "v0.8.0",
            baselineVersion: "v0.7.0",
            accentHex: "#C5F038",
            surfaceHex: "#0F2D38",
            durationSec: 37.6,
            videoKey: "v0.8.0/lingerx-v0.8.0-atlas.mp4",
            posterKey: "v0.8.0/poster.webp",
            sha256: "",
            sizeBytes: 0,
            posterSha256: "",
            posterSizeBytes: 0,
            status: "upcoming",
          },
        ],
      },
      [
        {
          version: "v0.8.0",
          durationSec: 37.6,
          videoKey: "v0.8.0/lingerx-v0.8.0-atlas.mp4",
          posterKey: "v0.8.0/poster.webp",
          sha256: "a".repeat(64),
          sizeBytes: 7_500_000,
          posterSha256: "b".repeat(64),
          posterSizeBytes: 85_000,
        },
      ],
      "https://media.lingerx.dev",
    );

    expect(merged.defaultBaseUrl).toBe("https://media.lingerx.dev");
    expect(merged.releases[0]!.sha256).toBe("a".repeat(64));
    expect(merged.releases[0]!.sizeBytes).toBe(7_500_000);
    expect(merged.releases[0]!.posterSha256).toBe("b".repeat(64));
    expect(merged.releases[0]!.status).toBe("ready");
  });
});
