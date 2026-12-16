import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DARWIN_CPU_STUB,
  FFMPEG,
  FFMPEG_COMPONENTS,
  FFMPEG_CONFIGURE,
  LIVEKIT,
  assertHostForTarget,
  assertTarget,
  collectFfmpegArtifacts,
  createDeterministicTarGz,
  darwinLibraryChanges,
  isRuntimeSharedLibrary,
  listedComponents,
  machoSigned,
  missingComponents,
  parseElfDynamic,
  peImports,
  verifySource,
} from "./prepare-native-voice-tools.mjs";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix = "voice-tools-test-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

describe("native voice tools publisher", () => {
  it("pins every download and builds minimal audio-only shared ffmpeg without GPL or nonfree parts", () => {
    for (const source of [
      ...Object.values(LIVEKIT.releases),
      LIVEKIT.source,
      FFMPEG.source,
    ]) {
      expect(source.url).toMatch(/^https:\/\//);
      expect(source.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(FFMPEG_CONFIGURE).toEqual(
      expect.arrayContaining([
        "--disable-gpl",
        "--disable-nonfree",
        "--disable-version3",
        "--disable-autodetect",
        "--disable-debug",
        "--disable-doc",
        "--disable-everything",
        "--disable-programs",
        "--enable-ffmpeg",
        "--enable-ffprobe",
        "--enable-shared",
        "--disable-static",
        "--disable-swscale",
      ]),
    );
    expect(FFMPEG_CONFIGURE).not.toContain("--enable-static");
    expect(FFMPEG_CONFIGURE).not.toContain("--disable-shared");
    expect(FFMPEG_COMPONENTS.muxers).toEqual(
      expect.arrayContaining(["hls", "mpegts", "mp4", "ipod", "pcm_s16le"]),
    );
    expect(FFMPEG_COMPONENTS.demuxers).toEqual(
      expect.arrayContaining(["pcm_s16le", "mpegts", "mov", "hls", "aac"]),
    );
    expect(FFMPEG_COMPONENTS.filters).toEqual(
      expect.arrayContaining(["aresample", "aformat", "volumedetect"]),
    );
    expect(FFMPEG_COMPONENTS.protocols).toEqual(
      expect.arrayContaining(["file", "pipe"]),
    );
    expect(FFMPEG.image).toMatch(/^ubuntu:22\.04@sha256:[a-f0-9]{64}$/);
  });

  it("gives macOS LiveKit a cgo-free CPU reading for go-osstat", () => {
    expect(DARWIN_CPU_STUB).toMatch(
      /^\/\/go:build darwin && !cgo\n\npackage cpu\n/,
    );
    expect(DARWIN_CPU_STUB).toContain("func Get() (*Stats, error)");
    expect(DARWIN_CPU_STUB).not.toContain('import "C"');
  });

  it("rejects unknown targets, mismatched hosts, and corrupt sources", () => {
    expect(assertTarget("win32-x64")).toBe("win32-x64");
    expect(() => assertTarget("linux-arm64")).toThrow("Unsupported");
    expect(assertHostForTarget("darwin-arm64", "darwin", "arm64")).toBe(
      "darwin-arm64",
    );
    expect(() => assertHostForTarget("darwin-arm64", "linux", "x64")).toThrow(
      "Apple silicon macOS host",
    );
    expect(assertHostForTarget("linux-x64", "linux", "x64")).toBe("linux-x64");
    expect(assertHostForTarget("win32-x64", "linux", "x64")).toBe("win32-x64");
    expect(() => assertHostForTarget("linux-x64", "darwin", "arm64")).toThrow(
      "on Linux",
    );
    expect(() => verifySource(Buffer.from("x"), "0".repeat(64))).toThrow(
      "checksum mismatch",
    );
  });

  it("reads ffmpeg's component lists including filters and protocols", () => {
    const encoders = [
      "Encoders:",
      " A..... = Audio",
      " ------",
      " A....D aac                  AAC (Advanced Audio Coding)",
      " A....D pcm_s16le            PCM signed 16-bit little-endian",
    ].join("\n");
    expect(listedComponents(encoders)).toEqual(new Set(["aac", "pcm_s16le"]));
    expect(listedComponents(" D  matroska,webm  Matroska").size).toBe(0);
    expect(
      listedComponents(
        "File formats:\n D. = Demuxing\n --\n D  matroska,webm  Matroska",
      ),
    ).toEqual(new Set(["matroska", "webm"]));
    expect(listedComponents("Bitstream filters:\nnoise\nsetts\n")).toEqual(
      new Set(["noise", "setts"]),
    );
    expect(
      listedComponents(
        "Supported file protocols:\nInput:\n  file\n  pipe\nOutput:\n  file\n  pipe\n",
      ),
    ).toEqual(new Set(["file", "pipe"]));
    expect(
      listedComponents(
        "Filters:\n T.. = Timeline\n ------\n .. aresample A->A Resample\n .. aformat A->A Format\n",
      ),
    ).toEqual(new Set(["aresample", "aformat"]));
    expect(missingComponents({ encoders })).toContain("decoders:opus");
    expect(missingComponents({ encoders })).toContain("protocols:file");
    expect(missingComponents({ encoders })).toContain("filters:aresample");
    expect(missingComponents({ encoders })).toContain("muxers:segment");
    expect(missingComponents({ encoders })).not.toContain("encoders:aac");
  });

  it("identifies runtime shared library filenames without link-time duplicates", () => {
    expect(isRuntimeSharedLibrary("libavcodec.62.dylib", "darwin-arm64")).toBe(
      true,
    );
    expect(
      isRuntimeSharedLibrary("libavcodec.62.28.102.dylib", "darwin-arm64"),
    ).toBe(false);
    expect(isRuntimeSharedLibrary("libavcodec.dylib", "darwin-arm64")).toBe(
      false,
    );
    expect(isRuntimeSharedLibrary("libavcodec.so.62", "linux-x64")).toBe(true);
    expect(isRuntimeSharedLibrary("libavcodec.so.62.28.102", "linux-x64")).toBe(
      false,
    );
    expect(isRuntimeSharedLibrary("libavcodec.so", "linux-x64")).toBe(false);
    expect(isRuntimeSharedLibrary("avcodec-62.dll", "win32-x64")).toBe(true);
    expect(isRuntimeSharedLibrary("avcodec.lib", "win32-x64")).toBe(false);
  });

  it("relocates macOS otool dependencies and parses Linux ELF dynamic entries", () => {
    const installPrefix = "/tmp/build/ffmpeg";
    const listing = [
      `${installPrefix}/bin/ffmpeg:`,
      `\t${installPrefix}/lib/libavformat.62.dylib (compatibility version 62.0.0)`,
      `\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)`,
    ].join("\n");
    expect(darwinLibraryChanges(listing, installPrefix, "bin")).toEqual([
      [
        `${installPrefix}/lib/libavformat.62.dylib`,
        "@loader_path/../lib/libavformat.62.dylib",
      ],
    ]);
    expect(darwinLibraryChanges(listing, installPrefix, "lib")).toEqual([
      [
        `${installPrefix}/lib/libavformat.62.dylib`,
        "@loader_path/libavformat.62.dylib",
      ],
    ]);
    const readelf = [
      " 0x0000000000000001 (NEEDED)             Shared library: [libavcodec.so.62]",
      " 0x0000000000000001 (NEEDED)             Shared library: [libc.so.6]",
      " 0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN/../lib]",
    ].join("\n");
    expect(parseElfDynamic(readelf)).toEqual({
      needed: ["libavcodec.so.62", "libc.so.6"],
      rpaths: ["$ORIGIN/../lib"],
    });
  });

  it("collects ffmpeg binaries and single-copy runtime shared libraries without symlinks", async () => {
    const root = await makeTempDir("voice-collect-");
    const installRoot = path.join(root, "install");
    const outBin = path.join(root, "out/bin");
    const outLib = path.join(root, "out/lib");
    await mkdir(path.join(installRoot, "bin"), { recursive: true });
    await mkdir(path.join(installRoot, "lib"), { recursive: true });
    await mkdir(outBin, { recursive: true });
    await writeFile(path.join(installRoot, "bin/ffmpeg"), "ffmpeg-bin");
    await writeFile(path.join(installRoot, "bin/ffprobe"), "ffprobe-bin");
    await writeFile(
      path.join(installRoot, "lib/libavcodec.62.28.102.dylib"),
      "codec-bytes",
    );
    await symlink(
      "libavcodec.62.28.102.dylib",
      path.join(installRoot, "lib/libavcodec.62.dylib"),
    );
    await symlink(
      "libavcodec.62.28.102.dylib",
      path.join(installRoot, "lib/libavcodec.dylib"),
    );
    await writeFile(path.join(installRoot, "lib/libavcodec.a"), "static");

    const collected = await collectFfmpegArtifacts(
      "darwin-arm64",
      installRoot,
      outBin,
      outLib,
    );
    expect(collected).toEqual(["libavcodec.62.dylib"]);
    expect(await readdir(outLib)).toEqual(["libavcodec.62.dylib"]);
    const info = await lstat(path.join(outLib, "libavcodec.62.dylib"));
    expect(info.isFile() && !info.isSymbolicLink()).toBe(true);
    expect(
      await readFile(path.join(outLib, "libavcodec.62.dylib"), "utf8"),
    ).toBe("codec-bytes");
  });

  it("writes deterministic regular-file tar.gz archives and rejects symlinks", async () => {
    const root = await makeTempDir("voice-archive-");
    const prefix = path.join(root, "prefix");
    await mkdir(path.join(prefix, "bin"), { recursive: true });
    await mkdir(path.join(prefix, "lib"), { recursive: true });
    await writeFile(path.join(prefix, "bin/ffmpeg"), "bin-data", {
      mode: 0o755,
    });
    await writeFile(path.join(prefix, "lib/libavutil.60.dylib"), "lib-data", {
      mode: 0o755,
    });
    await writeFile(path.join(prefix, "lib/._libavutil.60.dylib"), "junk");
    const first = path.join(root, "first.tar.gz");
    const second = path.join(root, "second.tar.gz");
    await createDeterministicTarGz(prefix, first);
    await createDeterministicTarGz(prefix, second);
    const bytes1 = await readFile(first);
    const bytes2 = await readFile(second);
    expect(bytes1.equals(bytes2)).toBe(true);
    expect(bytes1[9]).toBe(3);
    const listing = spawnSync("tar", ["-tzf", first], { encoding: "utf8" });
    expect(listing.status).toBe(0);
    expect(listing.stdout).toContain("bin/ffmpeg");
    expect(listing.stdout).toContain("lib/libavutil.60.dylib");
    expect(listing.stdout).not.toContain("._libavutil");

    await symlink(
      "libavutil.60.dylib",
      path.join(prefix, "lib/libavutil.dylib"),
    );
    await expect(
      createDeterministicTarGz(prefix, path.join(root, "bad.tar.gz")),
    ).rejects.toThrow("must not contain symlink");
  });

  it("tells a signed Mach-O from an unsigned one", () => {
    const macho = (command: number) => {
      const file = Buffer.alloc(48);
      file.writeUInt32LE(0xfeedfacf, 0);
      file.writeUInt32LE(1, 16);
      file.writeUInt32LE(command, 32);
      file.writeUInt32LE(16, 36);
      return file;
    };
    expect(machoSigned(macho(0x1d))).toBe(true);
    expect(machoSigned(macho(0x19))).toBe(false);
    expect(machoSigned(Buffer.from("MZ" + "\0".repeat(30)))).toBe(false);
  });

  it("lists the DLLs a Windows program imports", () => {
    // DOS header, PE header, PE32+ optional header with one section that
    // holds the import directory and its DLL name.
    const file = Buffer.alloc(0x400);
    file.write("MZ", 0);
    file.writeUInt32LE(0x40, 0x3c);
    file.writeUInt32LE(0x4550, 0x40);
    file.writeUInt16LE(1, 0x46);
    file.writeUInt16LE(240, 0x54);
    const optional = 0x58;
    file.writeUInt16LE(0x20b, optional);
    file.writeUInt32LE(0x1000, optional + 120);
    const section = optional + 240;
    file.writeUInt32LE(0x1000, section + 12);
    file.writeUInt32LE(0x200, section + 16);
    file.writeUInt32LE(0x200, section + 20);
    file.writeUInt32LE(0x1100, 0x200 + 12);
    file.write("libwinpthread-1.dll\0", 0x300, "latin1");
    expect(peImports(file)).toEqual(["libwinpthread-1.dll"]);
    expect(() => peImports(Buffer.alloc(0x100))).toThrow("Not a PE");
  });
});
