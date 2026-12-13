import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { extractArchiveFallback } from "./archive.js";
import {
  BUNDLED_NATIVE_MANIFEST_NAME,
  BUNDLED_NATIVE_MANIFEST_SCHEMA,
} from "./bundled-native-dir.js";
import {
  acquireNativeArtifact,
  readPublishedNativeSources,
  readPublishedVoiceTools,
  resolveNativeVoiceToolsPlan,
} from "./native-dependencies.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Buf(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

afterEach(async () => {
  delete process.env.LINGER_NATIVE_VOICE_TOOLS_JSON;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createFlattenedBundle(
  bundleDir: string,
  options: {
    kind: "postgres" | "voice-tools";
    target: string;
    archiveSha256: string;
    archiveBytes: number;
    files: Record<string, { content: string; executable?: boolean }>;
  },
): Promise<{
  manifestFile: string;
  manifestSha256: string;
  manifestBytes: number;
}> {
  await mkdir(bundleDir, { recursive: true });
  const manifestFiles: Record<string, { bytes: number; sha256: string }> = {};
  for (const [relative, spec] of Object.entries(options.files)) {
    const full = path.join(bundleDir, ...relative.split("/"));
    await mkdir(path.dirname(full), { recursive: true });
    const bytes = Buffer.from(spec.content, "utf8");
    await writeFile(full, bytes);
    if (spec.executable && process.platform !== "win32") {
      await chmod(full, 0o755);
    }
    manifestFiles[relative] = { bytes: bytes.length, sha256: sha256Buf(bytes) };
  }
  const manifestBody = JSON.stringify(
    {
      schema: BUNDLED_NATIVE_MANIFEST_SCHEMA,
      kind: options.kind,
      target: options.target,
      archiveSha256: options.archiveSha256,
      archiveBytes: options.archiveBytes,
      files: manifestFiles,
    },
    null,
    1,
  );
  const manifestFile = path.join(bundleDir, BUNDLED_NATIVE_MANIFEST_NAME);
  await writeFile(manifestFile, manifestBody, "utf8");
  const raw = Buffer.from(manifestBody, "utf8");
  return {
    manifestFile,
    manifestSha256: sha256Buf(raw),
    manifestBytes: raw.length,
  };
}

describe("bundled flattened native directories", () => {
  it("reads flattened postgres and voice-tools entries from distribution.json", async () => {
    const root = await makeTempDir("linger-flat-dist-");
    const target = `${process.platform}-${process.arch}`;
    const pgSha = "a".repeat(64);
    const vtSha = "b".repeat(64);
    const pgMeta = await createFlattenedBundle(
      path.join(root, "native", "postgres"),
      {
        kind: "postgres",
        target,
        archiveSha256: pgSha,
        archiveBytes: 1024,
        files: { "bin/postgres": { content: "pg-bin", executable: true } },
      },
    );
    const vtMeta = await createFlattenedBundle(
      path.join(root, "native", "voice-tools"),
      {
        kind: "voice-tools",
        target,
        archiveSha256: vtSha,
        archiveBytes: 2048,
        files: { "bin/ffmpeg": { content: "ff-bin", executable: true } },
      },
    );
    const distFile = path.join(root, "distribution.json");
    await writeFile(
      distFile,
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        nativeSources: [
          {
            target,
            directory: "native/postgres",
            manifestFile: `native/postgres/${BUNDLED_NATIVE_MANIFEST_NAME}`,
            manifestSha256: pgMeta.manifestSha256,
            manifestBytes: pgMeta.manifestBytes,
            sha256: pgSha,
            bytes: 1024,
            postgresVersion: "17.10",
            pgvectorVersion: "0.8.6",
          },
        ],
        voiceTools: [
          {
            target,
            directory: "native/voice-tools",
            manifestFile: `native/voice-tools/${BUNDLED_NATIVE_MANIFEST_NAME}`,
            manifestSha256: vtMeta.manifestSha256,
            manifestBytes: vtMeta.manifestBytes,
            sha256: vtSha,
            bytes: 2048,
            livekitVersion: "1.13.6",
            ffmpegVersion: "8.1.2",
          },
        ],
      }),
      "utf8",
    );

    const nativeSources = await readPublishedNativeSources(distFile);
    const voiceTools = await readPublishedVoiceTools(distFile);
    expect(nativeSources?.[0]?.directory).toBe(
      path.join(root, "native", "postgres"),
    );
    expect(nativeSources?.[0]?.manifestFile).toBe(pgMeta.manifestFile);
    expect(voiceTools?.[0]?.directory).toBe(
      path.join(root, "native", "voice-tools"),
    );
    expect(voiceTools?.[0]?.manifestFile).toBe(vtMeta.manifestFile);
  });

  it("acquires a verified flattened directory, preserves execute bits, and rejects tampering", async () => {
    const root = await makeTempDir("linger-flat-acquire-");
    const target = `${process.platform}-${process.arch}`;
    const bundleDir = path.join(root, "native", "voice-tools");
    const archiveSha = "c".repeat(64);
    const meta = await createFlattenedBundle(bundleDir, {
      kind: "voice-tools",
      target,
      archiveSha256: archiveSha,
      archiveBytes: 4096,
      files: {
        "bin/livekit-server": {
          content: "#!/bin/sh\necho ok\n",
          executable: true,
        },
        "share/readme.txt": { content: "voice-tools-data\n" },
      },
    });
    const componentsDir = path.join(root, "components");
    const installed = await acquireNativeArtifact(
      componentsDir,
      {
        directory: bundleDir,
        manifestFile: meta.manifestFile,
        manifestSha256: meta.manifestSha256,
        manifestBytes: meta.manifestBytes,
        algorithm: "sha256",
        digest: archiveSha,
        maxBytes: 4096,
        label: "voice tools",
      },
      new AbortController().signal,
    );

    expect(installed).toBe(path.join(componentsDir, archiveSha));
    expect(
      await readFile(path.join(installed, "share", "readme.txt"), "utf8"),
    ).toBe("voice-tools-data\n");
    if (process.platform !== "win32") {
      const binStat = await stat(path.join(installed, "bin", "livekit-server"));
      expect((binStat.mode & 0o111) !== 0).toBe(true);
    }

    // Tampering with a bundled file fails closed.
    await writeFile(
      path.join(bundleDir, "share", "readme.txt"),
      "corrupted-content\n",
    );
    const componentsDir2 = path.join(root, "components-tampered");
    await expect(
      acquireNativeArtifact(
        componentsDir2,
        {
          directory: bundleDir,
          manifestFile: meta.manifestFile,
          manifestSha256: meta.manifestSha256,
          manifestBytes: meta.manifestBytes,
          algorithm: "sha256",
          digest: archiveSha,
          maxBytes: 4096,
          label: "voice tools",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("does not match its checksum");
  });

  it("rejects extra files and symlinks inside a flattened directory", async () => {
    const root = await makeTempDir("linger-flat-unsafe-");
    const target = `${process.platform}-${process.arch}`;
    const bundleDir = path.join(root, "native", "postgres");
    const archiveSha = "d".repeat(64);
    const meta = await createFlattenedBundle(bundleDir, {
      kind: "postgres",
      target,
      archiveSha256: archiveSha,
      archiveBytes: 2048,
      files: { "bin/postgres": { content: "pg", executable: true } },
    });

    await writeFile(path.join(bundleDir, "extra.txt"), "unexpected");
    await expect(
      acquireNativeArtifact(
        path.join(root, "comp-extra"),
        {
          directory: bundleDir,
          manifestFile: meta.manifestFile,
          manifestSha256: meta.manifestSha256,
          manifestBytes: meta.manifestBytes,
          algorithm: "sha256",
          digest: archiveSha,
          maxBytes: 2048,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("contents do not match its manifest");

    await rm(path.join(bundleDir, "extra.txt"));
    if (process.platform !== "win32") {
      await symlink(
        path.join(bundleDir, "bin", "postgres"),
        path.join(bundleDir, "link"),
      );
      await expect(
        acquireNativeArtifact(
          path.join(root, "comp-sym"),
          {
            directory: bundleDir,
            manifestFile: meta.manifestFile,
            manifestSha256: meta.manifestSha256,
            manifestBytes: meta.manifestBytes,
            algorithm: "sha256",
            digest: archiveSha,
            maxBytes: 2048,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow("symbolic link");
    }
  });

  it("falls back to legacy .tar.zst/.tar.gz archive when flattened directory is absent", async () => {
    const root = await makeTempDir("linger-flat-fallback-");
    const src = path.join(root, "src");
    await mkdir(path.join(src, "bin"), { recursive: true });
    await writeFile(path.join(src, "bin", "ffmpeg"), "legacy-zst-ffmpeg\n");
    const tarPath = path.join(root, "voice.tar");
    execFileSync("tar", ["-cf", tarPath, "-C", src, "."]);
    const zstBytes = zstdCompressSync(await readFile(tarPath), {
      params: {
        [zlibConstants.ZSTD_c_compressionLevel]: 19,
        [zlibConstants.ZSTD_c_windowLog]: 27,
        [zlibConstants.ZSTD_c_enableLongDistanceMatching]: 1,
      },
    });
    const zstPath = path.join(root, "voice-tools.tar.zst");
    await writeFile(zstPath, zstBytes);
    const zstSha = sha256Buf(zstBytes);

    const installed = await acquireNativeArtifact(
      path.join(root, "components"),
      {
        directory: path.join(root, "missing-dir"),
        manifestFile: path.join(
          root,
          "missing-dir",
          BUNDLED_NATIVE_MANIFEST_NAME,
        ),
        manifestSha256: "e".repeat(64),
        manifestBytes: 123,
        file: zstPath,
        algorithm: "sha256",
        digest: zstSha,
        maxBytes: zstBytes.length,
        label: "voice tools",
      },
      new AbortController().signal,
    );
    expect(await readFile(path.join(installed, "bin", "ffmpeg"), "utf8")).toBe(
      "legacy-zst-ffmpeg\n",
    );

    // Also verify extractArchiveFallback handles --long=27 .tar.zst directly.
    const fallbackOut = path.join(root, "fallback-out");
    await mkdir(fallbackOut, { recursive: true });
    await extractArchiveFallback(zstPath, fallbackOut);
    expect(
      await readFile(path.join(fallbackOut, "bin", "ffmpeg"), "utf8"),
    ).toBe("legacy-zst-ffmpeg\n");
  });

  it("validates flattened voice tools directory in resolveNativeVoiceToolsPlan", async () => {
    const root = await makeTempDir("linger-flat-plan-");
    const target = `${process.platform}-${process.arch}`;
    const bundleDir = path.join(root, "native", "voice-tools");
    const archiveSha = "f".repeat(64);
    const meta = await createFlattenedBundle(bundleDir, {
      kind: "voice-tools",
      target,
      archiveSha256: archiveSha,
      archiveBytes: 2048,
      files: { "bin/livekit-server": { content: "lk", executable: true } },
    });
    process.env.LINGER_NATIVE_VOICE_TOOLS_JSON = JSON.stringify([
      {
        target,
        directory: bundleDir,
        manifestFile: meta.manifestFile,
        manifestSha256: meta.manifestSha256,
        manifestBytes: meta.manifestBytes,
        sha256: archiveSha,
        bytes: 2048,
        livekitVersion: "1.13.6",
        ffmpegVersion: "8.1.2",
      },
    ]);

    const plan = await resolveNativeVoiceToolsPlan(path.join(root, "home"));
    expect(plan).toBeDefined();
    expect(plan?.prepared).toBe(false);

    await rm(bundleDir, { recursive: true, force: true });
    await expect(
      resolveNativeVoiceToolsPlan(path.join(root, "home")),
    ).rejects.toThrow("Bundled native voice tools directory is missing.");
  });
});
