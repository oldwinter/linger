#!/usr/bin/env node
// Builds the archive of what Native voice runs beside the services: the
// LiveKit server and minimal audio-only ffmpeg/ffprobe (sharing libav*) for
// one target, with their licenses and where each came from (voice-tools.json).
// Every input is pinned by sha256.
//
//   node scripts/prepare-native-voice-tools.mjs --target T --output DIR
//
// Hosts:
// - linux-x64 and win32-x64 build on Linux with curl and Docker (the pinned
//   Ubuntu 22.04 glibc 2.35 image builds shared Linux libav* and cross-compiles
//   Windows shared DLLs with MinGW-w64 win32 threads).
// - darwin-arm64 builds natively on macOS arm64 with Apple Clang (targeting
//   macOS 14.0), install_name_tool, ad-hoc codesign, curl, and pinned Go for
//   LiveKit (CGO off, ./cmd/server, with the cgo-free CPU stub).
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
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
  darwinLibraryRelocations,
  machoSigned,
  peImports,
} from "./native-binary-helpers.mjs";

export { machoSigned, peImports };

export const LIVEKIT = Object.freeze({
  version: "1.13.6",
  license: "Apache-2.0",
  releases: {
    "linux-x64": {
      url: "https://github.com/livekit/livekit/releases/download/v1.13.6/livekit_1.13.6_linux_amd64.tar.gz",
      sha256:
        "2b61abef2b9ba14b4b8ca38b37de9a37ffc682b9931d5fc03ceca2f0b77d3e33",
    },
    "win32-x64": {
      url: "https://github.com/livekit/livekit/releases/download/v1.13.6/livekit_1.13.6_windows_amd64.zip",
      sha256:
        "9df299b6c6c32f1be88d3d106a9a63f8f921b424b353cc59f57d6b84532a4475",
    },
  },
  source: {
    url: "https://codeload.github.com/livekit/livekit/tar.gz/refs/tags/v1.13.6",
    sha256: "7339d5b6f5bcc73579a516c7f18f803a708b9be7514b987a8445f2d06b4defd4",
    root: "livekit-1.13.6",
  },
  // The Go of the repository (package.json goVersion); LiveKit needs 1.26.
  go: "1.26.5",
});
// go-osstat reads macOS CPU counters only with cgo, which a cross-compiled
// build has not, and LiveKit refuses to start without them. The vendored copy
// gets this file, so LiveKit sees an idle CPU: it only uses the figure to
// spread rooms over servers, and Native runs one.
export const DARWIN_CPU_STUB = `//go:build darwin && !cgo

package cpu

import "time"

// Stats represents cpu statistics for darwin
type Stats struct {
\tUser, System, Idle, Nice, Total uint64
}

// Get reports an idle CPU: the counters need cgo (patched for Linger).
func Get() (*Stats, error) {
\tticks := uint64(time.Now().UnixNano() / int64(10*time.Millisecond))
\treturn &Stats{Idle: ticks, Total: ticks}, nil
}
`;
export const FFMPEG = Object.freeze({
  version: "8.1.2",
  license: "LGPL-2.1-or-later",
  source: {
    url: "https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz",
    sha256: "464beb5e7bf0c311e68b45ae2f04e9cc2af88851abb4082231742a74d97b524c",
    root: "ffmpeg-8.1.2",
  },
  // Ubuntu 22.04 matches the desktop glibc 2.35 baseline (Ubuntu 22.04 / Debian 12+)
  // so shared Linux libav* binaries run across glibc desktops, and also carries
  // gcc-mingw-w64-x86-64-win32 for cross-compiling Windows DLLs.
  image:
    "ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb",
  // Keep in step with MINIMUM_MACOS in apps/desktop/packaging/mac/package.py.
  macosDeploymentTarget: "14.0",
});
// Minimal audio-only FFmpeg components covering every ffmpeg/ffprobe call site
// across voice-runtime (capture-recorder.ts, verify-capture.ts) and TeamHub
// (voicemedia/hls_materializer.go, source_audio.go, and integration tests).
export const FFMPEG_COMPONENTS = Object.freeze({
  encoders: ["aac", "pcm_s16le"],
  decoders: [
    "aac",
    "mp3",
    "opus",
    "pcm_s16le",
    "pcm_s16be",
    "pcm_s24le",
    "pcm_s32le",
    "pcm_f32le",
    "vorbis",
    "flac",
  ],
  muxers: [
    "hls",
    "segment",
    "mpegts",
    "mp4",
    "ipod",
    "pcm_s16le",
    "adts",
    "wav",
    "null",
  ],
  demuxers: [
    "pcm_s16le",
    "mpegts",
    "mov",
    "hls",
    "aac",
    "wav",
    "ogg",
    "matroska",
    "mp3",
    "flac",
  ],
  parsers: ["aac", "mpegaudio", "opus", "vorbis", "flac"],
  bsfs: ["noise", "setts", "aac_adtstoasc"],
  protocols: ["file", "pipe"],
  filters: [
    "aresample",
    "aformat",
    "anull",
    "abuffer",
    "abuffersink",
    "volumedetect",
    "sine",
    "anullsrc",
  ],
  indevs: ["lavfi"],
});
// Audio-only LGPL build with shared libav* so ffmpeg and ffprobe do not carry
// duplicated codec/format libraries or unused video codecs.
export const FFMPEG_CONFIGURE = Object.freeze([
  "--disable-gpl",
  "--disable-nonfree",
  "--disable-version3",
  "--disable-autodetect",
  "--disable-network",
  "--disable-debug",
  "--disable-doc",
  "--disable-everything",
  "--disable-programs",
  "--enable-ffmpeg",
  "--enable-ffprobe",
  "--enable-shared",
  "--disable-static",
  "--disable-swscale",
  `--enable-encoder=${FFMPEG_COMPONENTS.encoders.join(",")}`,
  `--enable-decoder=${FFMPEG_COMPONENTS.decoders.join(",")}`,
  `--enable-muxer=${FFMPEG_COMPONENTS.muxers.join(",")}`,
  `--enable-demuxer=${FFMPEG_COMPONENTS.demuxers.join(",")}`,
  `--enable-parser=${FFMPEG_COMPONENTS.parsers.join(",")}`,
  `--enable-bsf=${FFMPEG_COMPONENTS.bsfs.join(",")}`,
  `--enable-protocol=${FFMPEG_COMPONENTS.protocols.join(",")}`,
  `--enable-filter=${FFMPEG_COMPONENTS.filters.join(",")}`,
  `--enable-indev=${FFMPEG_COMPONENTS.indevs.join(",")}`,
]);
// What the voice workers (capture-recorder.ts, verify-capture.ts) and TeamHub
// (voicemedia) ask ffmpeg for; the build fails without one of them.
export const FFMPEG_NEEDS = Object.freeze({
  encoders: ["aac", "pcm_s16le"],
  decoders: ["aac", "mp3", "opus", "pcm_s16le", "vorbis", "flac"],
  muxers: [
    "hls",
    "segment",
    "mpegts",
    "mp4",
    "ipod",
    "s16le",
    "adts",
    "wav",
    "null",
  ],
  demuxers: [
    "s16le",
    "mpegts",
    "mov",
    "hls",
    "aac",
    "wav",
    "ogg",
    "matroska",
    "mp3",
    "flac",
  ],
  bsfs: ["noise", "setts", "aac_adtstoasc"],
  protocols: ["file", "pipe"],
  filters: ["aresample", "aformat", "volumedetect", "sine", "anullsrc"],
});
export const LINUX_SYSTEM_LIBS = Object.freeze(
  new Set([
    "libc.so.6",
    "libm.so.6",
    "libpthread.so.0",
    "libdl.so.2",
    "librt.so.1",
    "libgcc_s.so.1",
    "ld-linux-x86-64.so.2",
  ]),
);
export const targets = ["darwin-arm64", "linux-x64", "win32-x64"];

export function assertTarget(target) {
  if (!targets.includes(target))
    throw new Error(`Unsupported target: ${target}`);
  return target;
}
export function assertHostForTarget(
  target,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  assertTarget(target);
  if (target === "darwin-arm64") {
    if (hostPlatform !== "darwin" || hostArch !== "arm64")
      throw new Error(
        "Prepare darwin-arm64 Native voice tools on an Apple silicon macOS host (Clang, install_name_tool, codesign)",
      );
    return target;
  }
  if (hostPlatform !== "linux")
    throw new Error(
      `Prepare ${target} Native voice tools on Linux (Docker, curl)`,
    );
  return target;
}
export function verifySource(content, expected) {
  if (createHash("sha256").update(content).digest("hex") !== expected)
    throw new Error("Source checksum mismatch");
}
/**
 * Whether `name` in FFmpeg's install directory is a runtime shared library that
 * should be shipped as a single regular file (skipping link-time unversioned
 * aliases and full minor-version duplicates so no symlinks or copies remain).
 */
export function isRuntimeSharedLibrary(name, target) {
  if (target === "darwin-arm64")
    return /^lib[a-z0-9_]+\.\d+\.dylib$/.test(name);
  if (target === "linux-x64") return /^lib[a-z0-9_]+\.so\.\d+$/.test(name);
  if (target === "win32-x64") return /\.dll$/i.test(name);
  return false;
}
/** Relocations from `otool -L` for FFmpeg binaries (`bin`) and dylibs (`lib`). */
export function darwinLibraryChanges(listing, installPrefix, directory) {
  return darwinLibraryRelocations(listing, installPrefix, directory);
}
/** Dynamic entries from `readelf -d`: NEEDED sonames and RUNPATH/RPATH values. */
export function parseElfDynamic(output) {
  const needed = [];
  const rpaths = [];
  for (const line of output.split("\n")) {
    const neededMatch = /\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/.exec(
      line,
    );
    if (neededMatch) needed.push(neededMatch[1]);
    const rpathMatch =
      /\((?:RUNPATH|RPATH)\)\s+Library (?:runpath|rpath):\s+\[([^\]]+)\]/.exec(
        line,
      );
    if (rpathMatch) rpaths.push(...rpathMatch[1].split(":").filter(Boolean));
  }
  return { needed, rpaths };
}
/**
 * The names `ffmpeg -<kind>` lists: after the "---" under the legend, flags
 * then names (" A....D aac", " DE matroska,webm"); bsfs and protocols list one
 * name per line under their title/section headers.
 */
export function listedComponents(listing) {
  const lines = listing.split("\n");
  const separator = lines.findIndex((line) => /^\s*-+\s*$/.test(line));
  const names = new Set();
  for (const line of lines.slice(separator + 1 || 1)) {
    const fields = line.trim().split(/\s+/);
    const name = separator >= 0 ? fields[1] : fields[0];
    if (name && !name.endsWith(":"))
      for (const item of name.split(",")) names.add(item);
  }
  return names;
}
export function missingComponents(listings) {
  const missing = [];
  for (const [kind, needed] of Object.entries(FFMPEG_NEEDS)) {
    const names = listedComponents(listings[kind] ?? "");
    for (const name of needed)
      if (!names.has(name)) missing.push(`${kind}:${name}`);
  }
  return missing;
}
/**
 * Copies ffmpeg, ffprobe, and their runtime shared libraries from `installRoot`
 * into `bin` (and `lib` on Unix) without leaving symlinks or duplicate aliases.
 */
export async function collectFfmpegArtifacts(target, installRoot, bin, lib) {
  const windows = target === "win32-x64";
  const exe = windows ? ".exe" : "";
  for (const name of ["ffmpeg", "ffprobe"])
    await cp(
      path.join(installRoot, "bin", `${name}${exe}`),
      path.join(bin, `${name}${exe}`),
    );
  const collectedLibs = [];
  if (windows) {
    for (const name of (await readdir(path.join(installRoot, "bin"))).sort()) {
      if (!isRuntimeSharedLibrary(name, target)) continue;
      await cp(path.join(installRoot, "bin", name), path.join(bin, name));
      collectedLibs.push(name);
    }
  } else {
    await mkdir(lib, { recursive: true });
    for (const name of (await readdir(path.join(installRoot, "lib"))).sort()) {
      if (!isRuntimeSharedLibrary(name, target)) continue;
      await cp(path.join(installRoot, "lib", name), path.join(lib, name), {
        dereference: true,
      });
      await chmod(path.join(lib, name), 0o755);
      collectedLibs.push(name);
    }
  }
  return collectedLibs;
}
function run(command, args, cwd, env = {}, capture = false) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status})`);
  return result.stdout;
}
async function download(source, work, name) {
  const file = path.join(work, name);
  run(
    "curl",
    [
      "--fail",
      "--location",
      "--retry",
      "5",
      "--retry-all-errors",
      "--silent",
      "--show-error",
      source.url,
      "--output",
      file,
    ],
    work,
  );
  verifySource(await readFile(file), source.sha256);
  return file;
}
// The Linux and Windows FFmpeg builds run in containers that see only `work`.
function docker(work, image, script, env = {}) {
  run(
    "docker",
    [
      "run",
      "--rm",
      "--network=host",
      "--user=0",
      ...Object.entries(env).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      "-v",
      `${work}:/work`,
      "-w",
      "/work",
      image,
      "sh",
      "-euc",
      script,
    ],
    work,
  );
}
async function livekit(target, work, bin, licenses) {
  const exe = target === "win32-x64" ? ".exe" : "";
  if (target === "darwin-arm64") {
    const archive = await download(LIVEKIT.source, work, "livekit-src.tar.gz");
    run("tar", ["-xzf", archive, "-C", work], work);
    const source = path.join(work, LIVEKIT.source.root);
    // GOTOOLCHAIN fetches the pinned Go, and `go mod vendor` the modules,
    // both checked against Go's checksum database.
    const go = {
      GOTOOLCHAIN: `go${LIVEKIT.go}`,
      CGO_ENABLED: "0",
      GOOS: "darwin",
      GOARCH: "arm64",
    };
    run("go", ["mod", "vendor"], source, { ...go, GOFLAGS: "-mod=readonly" });
    const stub = path.join(
      source,
      "vendor/github.com/mackerelio/go-osstat/cpu/cpu_darwin_nocgo.go",
    );
    if (!(await readFile(stub, "utf8")).includes("unavailable without cgo"))
      throw new Error("go-osstat changed; review the macOS CPU stub.");
    await writeFile(stub, DARWIN_CPU_STUB);
    run(
      "go",
      [
        "build",
        "-p",
        "4",
        "-trimpath",
        "-ldflags=-s -w",
        "-o",
        path.join(bin, "livekit-server"),
        "./cmd/server",
      ],
      source,
      { ...go, GOFLAGS: "-mod=vendor" },
    );
    await cp(
      path.join(source, "LICENSE"),
      path.join(licenses, "livekit-LICENSE.txt"),
    );
    await cp(
      path.join(source, "NOTICE"),
      path.join(licenses, "livekit-NOTICE.txt"),
    );
    return {
      ...LIVEKIT.source,
      built: `go${LIVEKIT.go} build -trimpath -ldflags="-s -w" ./cmd/server (CGO_ENABLED=0 GOOS=darwin GOARCH=arm64; vendored go-osstat cpu_darwin_nocgo.go reports an idle CPU)`,
    };
  }
  const release = LIVEKIT.releases[target];
  const unpacked = path.join(work, "livekit");
  await mkdir(unpacked);
  if (exe) {
    const archive = await download(release, work, "livekit.zip");
    run("python3", ["-m", "zipfile", "-e", archive, unpacked], work);
  } else {
    const archive = await download(release, work, "livekit.tar.gz");
    run("tar", ["-xzf", archive, "-C", unpacked], work);
  }
  await cp(
    path.join(unpacked, `livekit-server${exe}`),
    path.join(bin, `livekit-server${exe}`),
  );
  await cp(
    path.join(unpacked, "LICENSE"),
    path.join(licenses, "livekit-LICENSE.txt"),
  );
  return { url: release.url, sha256: release.sha256 };
}
async function ffmpeg(target, work, bin, lib, licenses) {
  const archive = await download(FFMPEG.source, work, "ffmpeg.tar.xz");
  const jobs = String(Math.min(8, os.availableParallelism()));
  if (target === "darwin-arm64") {
    const installRoot = path.join(work, "ffmpeg");
    run("tar", ["-xJf", archive, "-C", work], work);
    const source = path.join(work, FFMPEG.source.root);
    const minMacosFlag = `-mmacosx-version-min=${FFMPEG.macosDeploymentTarget}`;
    const configure = [
      ...FFMPEG_CONFIGURE,
      `--extra-cflags=${minMacosFlag}`,
      `--extra-ldflags=${minMacosFlag}`,
    ];
    const buildEnv = {
      MACOSX_DEPLOYMENT_TARGET: FFMPEG.macosDeploymentTarget,
    };
    run(
      "./configure",
      [`--prefix=${installRoot}`, ...configure],
      source,
      buildEnv,
    );
    run("make", [`-j${jobs}`], source, buildEnv);
    run("make", ["install"], source, buildEnv);
    const sharedLibs = await collectFfmpegArtifacts(
      target,
      installRoot,
      bin,
      lib,
    );
    for (const name of sharedLibs) {
      const file = path.join(lib, name);
      run("install_name_tool", ["-id", `@loader_path/${name}`, file], work);
      const listing = run("otool", ["-L", file], work, {}, true);
      for (const [dependency, replacement] of darwinLibraryChanges(
        listing,
        installRoot,
        "lib",
      ))
        run(
          "install_name_tool",
          ["-change", dependency, replacement, file],
          work,
        );
      run(
        "codesign",
        ["--force", "--sign", "-", "--identifier", name, file],
        work,
      );
    }
    for (const name of ["ffmpeg", "ffprobe"]) {
      const file = path.join(bin, name);
      const listing = run("otool", ["-L", file], work, {}, true);
      for (const [dependency, replacement] of darwinLibraryChanges(
        listing,
        installRoot,
        "bin",
      ))
        run(
          "install_name_tool",
          ["-change", dependency, replacement, file],
          work,
        );
      run(
        "codesign",
        ["--force", "--sign", "-", "--identifier", name, file],
        work,
      );
    }
    await cp(
      path.join(source, "COPYING.LGPLv2.1"),
      path.join(licenses, "ffmpeg-COPYING.LGPLv2.1.txt"),
    );
    await cp(
      path.join(source, "LICENSE.md"),
      path.join(licenses, "ffmpeg-LICENSE.md"),
    );
    return {
      license: FFMPEG.license,
      source: FFMPEG.source,
      sharedLibraries: sharedLibs,
      built: `darwin-arm64 (MACOSX_DEPLOYMENT_TARGET=${FFMPEG.macosDeploymentTarget}): ./configure ${configure.join(" ")}`,
    };
  }
  const windows = target === "win32-x64";
  const configure = [
    ...FFMPEG_CONFIGURE,
    ...(windows
      ? [
          "--target-os=mingw32",
          "--arch=x86_64",
          "--enable-cross-compile",
          "--cross-prefix=x86_64-w64-mingw32-",
          "--enable-w32threads",
          "--disable-pthreads",
          "--extra-ldflags=-static-libgcc",
        ]
      : []),
  ];
  const packages = [
    "build-essential",
    "nasm",
    "xz-utils",
    ...(windows ? ["gcc-mingw-w64-x86-64-win32"] : ["patchelf"]),
  ].join(" ");
  docker(
    work,
    FFMPEG.image,
    [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -qq",
      `apt-get install -y -qq --no-install-recommends ${packages}`,
      "tar -xJf ffmpeg.tar.xz",
      `cd ${FFMPEG.source.root}`,
      `./configure --prefix=/work/ffmpeg ${configure.map((arg) => `'${arg}'`).join(" ")}`,
      `make -j${jobs}`,
      "make install",
      ...(windows
        ? []
        : [
            "patchelf --set-rpath '$ORIGIN/../lib' /work/ffmpeg/bin/ffmpeg /work/ffmpeg/bin/ffprobe",
            'for f in /work/ffmpeg/lib/lib*.so.*; do [ -f "$f" ] && [ ! -L "$f" ] && patchelf --set-rpath \'$ORIGIN\' "$f"; done',
          ]),
      "cp COPYING.LGPLv2.1 LICENSE.md /work/ffmpeg/",
      `chown -R ${process.getuid()}:${process.getgid()} /work`,
    ].join("\n"),
  );
  const sharedLibs = await collectFfmpegArtifacts(
    target,
    path.join(work, "ffmpeg"),
    bin,
    lib,
  );
  await cp(
    path.join(work, "ffmpeg/COPYING.LGPLv2.1"),
    path.join(licenses, "ffmpeg-COPYING.LGPLv2.1.txt"),
  );
  await cp(
    path.join(work, "ffmpeg/LICENSE.md"),
    path.join(licenses, "ffmpeg-LICENSE.md"),
  );
  return {
    license: FFMPEG.license,
    source: FFMPEG.source,
    sharedLibraries: sharedLibs,
    built: `${FFMPEG.image}: ./configure ${configure.join(" ")}`,
  };
}
/**
 * Runs end-to-end audio encode, HLS segmenting, mpegts/ADTS remux, bitstream
 * filtering (noise + setts), trimming, PCM resampling, volume detection, and
 * ffprobe JSON inspection against the built binaries in `prefix`.
 */
export async function runFfmpegSmokeTests(prefix) {
  const bin = path.join(prefix, "bin");
  const ffmpegBin = path.join(bin, "ffmpeg");
  const ffprobeBin = path.join(bin, "ffprobe");
  const smokeDir = await mkdtemp(
    path.join(os.tmpdir(), "linger-ffmpeg-smoke-"),
  );
  try {
    // 1. Synthesize 2s 48kHz mono s16le PCM and pipe into capture-recorder's HLS pipeline.
    const pcm = spawnSync(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=2",
        "-f",
        "s16le",
        "-ac",
        "1",
        "-ar",
        "48000",
        "pipe:1",
      ],
      { cwd: smokeDir, maxBuffer: 16 * 1024 * 1024 },
    );
    if (pcm.status !== 0 || !pcm.stdout?.length)
      throw new Error(
        `ffmpeg PCM synthesis failed: ${pcm.stderr?.toString() ?? pcm.error}`,
      );
    const hls = spawnSync(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "s16le",
        "-ar",
        "48000",
        "-ac",
        "1",
        "-i",
        "pipe:0",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-f",
        "hls",
        "-hls_time",
        "1",
        "-hls_list_size",
        "0",
        "-hls_playlist_type",
        "event",
        "-hls_segment_type",
        "mpegts",
        "-hls_flags",
        "temp_file",
        "-hls_segment_filename",
        path.join(smokeDir, "rec_%05d.ts"),
        path.join(smokeDir, "rec.m3u8"),
      ],
      { cwd: smokeDir, input: pcm.stdout, encoding: "utf8" },
    );
    if (hls.status !== 0)
      throw new Error(`ffmpeg HLS encode failed: ${hls.stderr}`);
    const segments = (await readdir(smokeDir))
      .filter((name) => /^rec_\d+\.ts$/.test(name))
      .sort();
    if (segments.length === 0)
      throw new Error("ffmpeg HLS encode produced no .ts segments");
    const joinedTs = path.join(smokeDir, "joined.ts");
    const joinedParts = await Promise.all(
      segments.map((name) => readFile(path.join(smokeDir, name))),
    );
    await writeFile(joinedTs, Buffer.concat(joinedParts));

    // 2. Join mpegts -> .m4a (exercises ipod muxer + aac_adtstoasc + faststart).
    const joinedM4a = path.join(smokeDir, "joined.m4a");
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-thread_queue_size",
        "1024",
        "-f",
        "mpegts",
        "-i",
        joinedTs,
        "-map",
        "0:a:0",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        joinedM4a,
      ],
      smokeDir,
    );

    // 3. Probe with ffprobe JSON output.
    const probeJson = run(
      ffprobeBin,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type",
        "-of",
        "json",
        joinedM4a,
      ],
      smokeDir,
      {},
      true,
    );
    const probed = JSON.parse(probeJson);
    const duration = Number(probed.format?.duration);
    if (
      !Number.isFinite(duration) ||
      duration < 1.5 ||
      probed.streams?.length !== 1 ||
      probed.streams[0]?.codec_type !== "audio"
    )
      throw new Error(`Unexpected ffprobe output: ${probeJson}`);

    // 4. Exclude range with noise + setts bitstream filters.
    const excludedM4a = path.join(smokeDir, "excluded.m4a");
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-thread_queue_size",
        "1024",
        "-i",
        joinedM4a,
        "-map",
        "0:a:0",
        "-c:a",
        "copy",
        "-bsf:a",
        "noise=amount=0:drop=lt(pts*tb\\,0)+lt(pts*tb\\,1.000)*gt((pts+duration)*tb\\,0.500),setts=ts=N*1024",
        "-movflags",
        "+faststart",
        excludedM4a,
      ],
      smokeDir,
    );

    // 5. Trim stream-copied audio.
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        "0.250",
        "-thread_queue_size",
        "1024",
        "-i",
        joinedM4a,
        "-t",
        "1.000",
        "-map",
        "0:a:0",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        path.join(smokeDir, "trimmed.m4a"),
      ],
      smokeDir,
    );

    // 6. Decode and resample to 16kHz mono s16le PCM (source_audio.go).
    const recoveryPcm = path.join(smokeDir, "source.pcm");
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        joinedM4a,
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        recoveryPcm,
      ],
      smokeDir,
    );
    if ((await readFile(recoveryPcm)).length < 32_000)
      throw new Error("ffmpeg recovery PCM output is unexpectedly short");

    // 7. Volume detect to null sink (verify-capture.ts).
    const vol = spawnSync(
      ffmpegBin,
      [
        "-nostdin",
        "-hide_banner",
        "-i",
        joinedM4a,
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
      ],
      { cwd: smokeDir, encoding: "utf8" },
    );
    if (vol.status !== 0 || !/max_volume:\s*-?[\d.]+ dB/.test(vol.stderr ?? ""))
      throw new Error(`ffmpeg volumedetect failed: ${vol.stderr}`);

    // 8. ADTS raw AAC round-trip.
    const rawAac = path.join(smokeDir, "raw.aac");
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        joinedM4a,
        "-c:a",
        "copy",
        "-f",
        "adts",
        rawAac,
      ],
      smokeDir,
    );
    run(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "aac",
        "-i",
        rawAac,
        "-map",
        "0:a:0",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        path.join(smokeDir, "from-adts.m4a"),
      ],
      smokeDir,
    );
  } finally {
    await rm(smokeDir, { recursive: true, force: true });
  }
}
async function checkExecutableTools(prefix) {
  const bin = path.join(prefix, "bin");
  const version = run(
    path.join(bin, "livekit-server"),
    ["--version"],
    prefix,
    {},
    true,
  );
  if (version.trim() !== `livekit-server version ${LIVEKIT.version}`)
    throw new Error(`Unexpected LiveKit: ${version.trim()}`);
  const listings = {};
  for (const kind of Object.keys(FFMPEG_NEEDS))
    listings[kind] = run(
      path.join(bin, "ffmpeg"),
      ["-hide_banner", `-${kind}`],
      prefix,
      {},
      true,
    );
  const missing = missingComponents(listings);
  if (missing.length) throw new Error(`ffmpeg lacks ${missing.join(", ")}`);
  for (const name of ["ffmpeg", "ffprobe"]) {
    const first = run(
      path.join(bin, name),
      ["-version"],
      prefix,
      {},
      true,
    ).split("\n")[0];
    if (!first.startsWith(`${name} version ${FFMPEG.version} `))
      throw new Error(`Unexpected ${name}: ${first}`);
  }
  await runFfmpegSmokeTests(prefix);
}
async function checkTools(target, prefix) {
  const bin = path.join(prefix, "bin");
  const lib = path.join(prefix, "lib");
  if (target === "linux-x64") {
    const bundledLibs = new Set(await readdir(lib));
    if (bundledLibs.size === 0)
      throw new Error("linux-x64 ffmpeg build produced no shared libraries");
    for (const [directory, names, expectedRpath] of [
      [bin, ["ffmpeg", "ffprobe"], "$ORIGIN/../lib"],
      [lib, [...bundledLibs], "$ORIGIN"],
    ]) {
      for (const name of names) {
        const dynamic = parseElfDynamic(
          run("readelf", ["-d", path.join(directory, name)], prefix, {}, true),
        );
        if (!dynamic.rpaths.includes(expectedRpath))
          throw new Error(
            `${name} missing expected rpath ${expectedRpath} (got: ${dynamic.rpaths.join(":")})`,
          );
        const disallowed = dynamic.needed.filter(
          (dep) => !LINUX_SYSTEM_LIBS.has(dep) && !bundledLibs.has(dep),
        );
        if (disallowed.length)
          throw new Error(`${name} needs unbundled ${disallowed.join(", ")}`);
      }
    }
    await checkExecutableTools(prefix);
  }
  if (target === "darwin-arm64") {
    const bundledLibs = new Set(await readdir(lib));
    if (bundledLibs.size === 0)
      throw new Error("darwin-arm64 ffmpeg build produced no shared libraries");
    for (const file of [
      ...["livekit-server", "ffmpeg", "ffprobe"].map((n) => path.join(bin, n)),
      ...[...bundledLibs].map((n) => path.join(lib, n)),
    ]) {
      if (!machoSigned(await readFile(file)))
        throw new Error(
          `${path.basename(file)} has no signature; arm64 macOS refuses to run it`,
        );
    }
    for (const [directory, names, expectedPrefix] of [
      [bin, ["ffmpeg", "ffprobe"], "@loader_path/../lib/"],
      [lib, [...bundledLibs], "@loader_path/"],
    ]) {
      for (const name of names) {
        const listing = run(
          "otool",
          ["-L", path.join(directory, name)],
          prefix,
          {},
          true,
        );
        for (const line of listing.split("\n").slice(1)) {
          if (!/^\s/.test(line)) continue;
          const dep = line.trim().split(/\s+/)[0];
          if (!dep) continue;
          if (dep.startsWith(expectedPrefix)) {
            if (!bundledLibs.has(dep.slice(expectedPrefix.length)))
              throw new Error(`${name} references missing bundled ${dep}`);
          } else if (
            !dep.startsWith("/usr/lib/") &&
            !dep.startsWith("/System/Library/")
          ) {
            throw new Error(`${name} links non-system library ${dep}`);
          }
        }
      }
    }
    await checkExecutableTools(prefix);
  }
  if (target === "win32-x64") {
    const binEntries = new Set(await readdir(bin));
    const dlls = [...binEntries].filter((name) => /\.dll$/i.test(name));
    if (dlls.length === 0)
      throw new Error("win32-x64 ffmpeg build produced no shared DLLs");
    const bundledLower = new Set(dlls.map((name) => name.toLowerCase()));
    for (const name of [
      "livekit-server.exe",
      "ffmpeg.exe",
      "ffprobe.exe",
      ...dlls,
    ]) {
      const content = await readFile(path.join(bin, name));
      if (content.subarray(0, 2).toString() !== "MZ")
        throw new Error(`${name} is not a Windows program`);
      // Shared FFmpeg DLLs are av*.dll / sw*.dll; MinGW runtimes start with lib*.
      const imports = peImports(content);
      const mingwRuntime = imports.filter((dll) => /^lib/i.test(dll));
      if (mingwRuntime.length)
        throw new Error(`${name} needs ${mingwRuntime.join(", ")}`);
      const missingBundled = imports.filter(
        (dll) =>
          /^(?:av|sw)[a-z]+-\d+\.dll$/i.test(dll) &&
          !bundledLower.has(dll.toLowerCase()),
      );
      if (missingBundled.length)
        throw new Error(`${name} missing bundled ${missingBundled.join(", ")}`);
    }
  }
}
function tarHeader(name, size, mode, typeflag) {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length > 100)
    throw new Error(`Archive entry name exceeds 100 bytes: ${name}`);
  nameBytes.copy(header, 0);
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (let index = 0; index < 512; index++) checksum += header[index];
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}
/**
 * Same bytes for the same inputs on Linux and macOS: sorted USTAR entries,
 * zero owners and mtime, regular files and directories only (no symlinks or
 * AppleDouble files), gzip -9 with fixed Unix OS byte.
 */
export async function createDeterministicTarGz(prefix, file) {
  const chunks = [];
  const walk = async (relative) => {
    const directory = relative ? path.join(prefix, relative) : prefix;
    const names = (await readdir(directory)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const name of names) {
      if (name.startsWith("._") && name.length > 2) continue;
      const entryRelative = relative ? `${relative}/${name}` : name;
      const full = path.join(prefix, entryRelative);
      const info = await lstat(full);
      if (info.isSymbolicLink())
        throw new Error(
          `Voice tools archive must not contain symlink ${entryRelative}`,
        );
      if (info.isDirectory()) {
        chunks.push(tarHeader(`./${entryRelative}/`, 0, 0o755, "5"));
        await walk(entryRelative);
      } else if (info.isFile()) {
        const content = await readFile(full);
        const mode = info.mode & 0o111 ? 0o755 : 0o644;
        chunks.push(tarHeader(`./${entryRelative}`, content.length, mode, "0"));
        chunks.push(content);
        const remainder = content.length % 512;
        if (remainder) chunks.push(Buffer.alloc(512 - remainder, 0));
      } else {
        throw new Error(`Unsupported voice tools entry ${entryRelative}`);
      }
    }
  };
  chunks.push(tarHeader("./", 0, 0o755, "5"));
  await walk("");
  chunks.push(Buffer.alloc(1024, 0));
  const compressed = gzipSync(Buffer.concat(chunks), { level: 9 });
  // RFC 1952: zero mtime/flags and fixed Unix OS byte (3) for cross-host reproducibility.
  compressed[3] = 0;
  compressed.writeUInt32LE(0, 4);
  compressed[9] = 3;
  await writeFile(file, compressed);
}
export async function prepareNativeVoiceTools({ target, output }) {
  assertHostForTarget(target);
  output = path.resolve(output);
  await mkdir(output, { recursive: true });
  // Use os.tmpdir() so build paths never contain spaces (which break FFmpeg's
  // Makefile install_name rules when output sits under a spaced directory).
  const work = await mkdtemp(path.join(os.tmpdir(), "linger-voice-tools-"));
  const prefix = path.join(work, "prefix");
  const bin = path.join(prefix, "bin");
  const lib = path.join(prefix, "lib");
  const licenses = path.join(prefix, "licenses");
  try {
    await mkdir(bin, { recursive: true });
    await mkdir(licenses);
    const livekitOrigin = await livekit(target, work, bin, licenses);
    const ffmpegOrigin = await ffmpeg(target, work, bin, lib, licenses);
    for (const name of await readdir(bin))
      await chmod(path.join(bin, name), 0o755);
    await checkTools(target, prefix);
    await writeFile(
      path.join(prefix, "voice-tools.json"),
      JSON.stringify(
        {
          target,
          livekit: {
            version: LIVEKIT.version,
            license: LIVEKIT.license,
            ...livekitOrigin,
          },
          ffmpeg: { version: FFMPEG.version, ...ffmpegOrigin },
        },
        null,
        2,
      ) + "\n",
    );
    const pending = path.join(work, "voice-tools.tar.gz");
    await createDeterministicTarGz(prefix, pending);
    const content = await readFile(pending);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const file = `voice-tools-livekit-${LIVEKIT.version}-ffmpeg-${FFMPEG.version}-${target}-${sha256}.tar.gz`;
    await cp(pending, path.join(output, file));
    const metadata = {
      target,
      file: `native/${file}`,
      sha256,
      bytes: content.length,
      livekitVersion: LIVEKIT.version,
      ffmpegVersion: FFMPEG.version,
    };
    await writeFile(
      path.join(output, `voice-tools-${target}.json`),
      JSON.stringify(metadata, null, 2) + "\n",
    );
    await rm(work, { recursive: true, force: true });
    return metadata;
  } catch (error) {
    console.error(`Kept the build in ${work} for inspection.`);
    throw error;
  }
}
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = process.argv[index];
    if (!["--output", "--target"].includes(name) || !process.argv[index + 1])
      throw new Error(
        "Usage: prepare-native-voice-tools.mjs --target darwin-arm64|linux-x64|win32-x64 --output DIRECTORY",
      );
    options[name.slice(2)] = process.argv[index + 1];
  }
  if (!options.output || !options.target)
    throw new Error("--target and --output are required");
  console.log(JSON.stringify(await prepareNativeVoiceTools(options)));
}
