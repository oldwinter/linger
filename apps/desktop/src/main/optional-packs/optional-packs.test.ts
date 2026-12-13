import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  stageComputerTools,
  validatedComputerToolAssets,
} from "../../../../../scripts/computer-tool-bundle.mjs";
import {
  buildOptionalPacks,
  mergePlatformComponents,
} from "../../../scripts/build-optional-packs.mjs";
import {
  copyExternals,
  isVoiceOptionalPackPackage,
  resolvePackageProfile as resolveRuntimeProfile,
} from "../../../scripts/build-native-runtime.mjs";
import { desktopActivity } from "../network-activity.js";
import {
  createPackArchive,
  CUA_MACOS_TEAM_ID,
  OptionalPackManager,
  OptionalPackRequiredError,
  registerOptionalPacksIpc,
  validateComponentsContract,
  verifySignedComponentsManifest,
  WEB_INSTALLER_AUDIT_SCHEMA,
  type ComponentManifestEntry,
} from "./index.js";

const tempDirs: string[] = [];
const activeServers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: RequestListener,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function createSignedManifest(
  payload: Record<string, unknown>,
  allowLoopback = true,
) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
  const sig = sign(null, raw, privateKey).toString("base64");
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const verified = verifySignedComponentsManifest(raw, sig, {
    publicKeyPem,
    allowLoopback,
  });
  return { raw, sig, publicKeyPem, verified };
}

afterEach(async () => {
  desktopActivity(true);
  await Promise.all(
    activeServers
      .splice(0)
      .map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Wave 2B desktop optional capability packs", () => {
  it("aligns with PR #974 components[] contract and rejects tampered manifests", () => {
    const components: ComponentManifestEntry[] = [
      {
        id: "voice",
        label: "Voice Calls & Meeting Recorder",
        description: "LiveKit SFU and voice runtime.",
        mode: "expert",
        required: false,
        defaultSelected: false,
        target: "darwin-arm64",
        format: "tar.zst",
        url: "bundles/optional-packs/voice-darwin-arm64-abcdef012345.tar.zst",
        mirrors: [
          "https://cdn.npmmirror.com/linger/bundles/optional-packs/voice-darwin-arm64-abcdef012345.tar.zst",
        ],
        sizeBytes: 18_450_000,
        sha256: "a".repeat(64),
        extractTo: "extensions/voice",
      },
      {
        id: "computer-use",
        label: "Computer-Use & Browser Agent",
        mode: "expert",
        required: false,
        defaultSelected: false,
        targets: {
          "darwin-arm64": {
            url: "bundles/optional-packs/computer-use-darwin-arm64-111122223333.tar.zst",
            sizeBytes: 24_000_000,
            sha256: "b".repeat(64),
            format: "tar.zst",
            extractTo: "extensions/computer-use",
          },
          "win32-x64": {
            url: "bundles/optional-packs/computer-use-win32-x64-444455556666.tar.zst",
            sizeBytes: 14_000_000,
            sha256: "c".repeat(64),
            format: "tar.zst",
            extractTo: "extensions/computer-use",
          },
        },
      },
    ];

    const { raw, sig, publicKeyPem, verified } = createSignedManifest(
      { schema: 3, appVersion: "0.16.20", channel: "stable", components },
      false,
    );
    expect(verified.ed25519Verified).toBe(true);
    expect(verified.components).toHaveLength(2);

    const tampered = Buffer.from(
      raw.toString("utf8").replace("18450000", "18450001"),
      "utf8",
    );
    expect(() =>
      verifySignedComponentsManifest(tampered, sig, { publicKeyPem }),
    ).toThrow(/signature verification failed/i);

    expect(() =>
      validateComponentsContract([
        {
          id: "voice",
          label: "Bad Extract Path",
          mode: "expert",
          required: false,
          url: "bundles/optional-packs/voice.tar.zst",
          sizeBytes: 100,
          sha256: "a".repeat(64),
          extractTo: "../escape",
        },
      ]),
    ).toThrow(/Unsafe component extractTo/i);
  });

  it("downloads, verifies SHA-256, records telemetry & audit, and hot-loads a voice pack", async () => {
    const work = await makeTempDir("linger-optpack-ok-");
    const payloadSrc = path.join(work, "voice-src");
    await mkdir(path.join(payloadSrc, "voice-tools"), { recursive: true });
    await writeFile(
      path.join(payloadSrc, "voice-tools", "livekit-server"),
      "fake-livekit-binary",
      { mode: 0o755 },
    );
    const archivePath = path.join(work, "voice.tar.zst");
    const packed = await createPackArchive(payloadSrc, archivePath, "tar.zst");
    const archiveBytes = await readFile(archivePath);

    const { baseUrl } = await startServer((req, res) => {
      if (req.url === "/bundles/optional-packs/voice.tar.zst") {
        res.writeHead(200, {
          "content-type": "application/zstd",
          "content-length": String(archiveBytes.length),
        });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { verified } = createSignedManifest({
      schema: 3,
      appVersion: "0.16.20",
      channel: "stable",
      components: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          mode: "expert",
          required: false,
          defaultSelected: false,
          target: "linux-x64",
          format: "tar.zst",
          url: `${baseUrl}/bundles/optional-packs/voice.tar.zst`,
          sizeBytes: packed.bytes,
          sha256: packed.sha256,
          extractTo: "extensions/voice",
        },
      ],
    });

    const hotLoaded: string[] = [];
    const manager = new OptionalPackManager({
      profile: "slim",
      target: "linux-x64",
      platform: "linux",
      homeDir: work,
      packsRoot: path.join(work, "packs"),
      allowLoopback: true,
      onPackInstalled: (packId, dir) => {
        hotLoaded.push(`${packId}:${dir}`);
      },
    });
    manager.setVerifiedManifest(verified);

    // 1. Before install: requirePack throws structured non-crashing prompt error with plan.
    await expect(manager.requirePack("voice")).rejects.toBeInstanceOf(
      OptionalPackRequiredError,
    );
    try {
      await manager.requirePack("voice");
    } catch (error) {
      expect(error).toBeInstanceOf(OptionalPackRequiredError);
      const reqErr = error as OptionalPackRequiredError;
      expect(reqErr.code).toBe("OPTIONAL_PACK_REQUIRED");
      expect(reqErr.plan?.primaryUrl).toBe(
        `${baseUrl}/bundles/optional-packs/voice.tar.zst`,
      );
      expect(reqErr.plan?.sizeBytes).toBe(packed.bytes);
      expect(reqErr.plan?.sha256).toBe(packed.sha256);
    }

    // 2. Unconfirmed install is refused.
    await expect(
      manager.install("voice", { confirmed: false }),
    ).rejects.toThrow(/confirmation is required/i);

    // 3. Confirmed install succeeds, verifies SHA-256, hot-loads, and emits telemetry + audit.
    const status = await manager.install("voice", { confirmed: true });
    expect(status.state).toBe("installed");
    expect(status.sha256Verified).toBe(true);
    expect(
      existsSync(
        path.join(work, "packs", "voice", "voice-tools", "livekit-server"),
      ),
    ).toBe(true);
    expect(hotLoaded).toHaveLength(1);
    expect(await manager.requirePack("voice")).toBe(
      path.join(work, "packs", "voice"),
    );

    const activity = desktopActivity(false);
    expect(
      activity.some((e) => e.kind === "pack" && e.state === "complete"),
    ).toBe(true);
    const snap = await manager.snapshot();
    expect(snap.downloadHistory).toHaveLength(1);
    expect(snap.downloadHistory[0]).toMatchObject({
      packId: "voice",
      status: "completed",
      sha256Verified: true,
      sizeBytes: packed.bytes,
    });
  });

  it("rejects SHA-256 tampered archives, cleans up partial files, and records failed audit", async () => {
    const work = await makeTempDir("linger-optpack-tamper-");
    const payloadSrc = path.join(work, "src");
    await mkdir(payloadSrc, { recursive: true });
    await writeFile(path.join(payloadSrc, "data.bin"), "legitimate-bytes");
    const archivePath = path.join(work, "voice.tar.zst");
    const packed = await createPackArchive(payloadSrc, archivePath, "tar.zst");
    const tamperedBytes = Buffer.from(await readFile(archivePath));
    tamperedBytes[0] = (tamperedBytes[0] ?? 0) ^ 0xff;

    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": String(tamperedBytes.length) });
      res.end(tamperedBytes);
    });

    const { verified } = createSignedManifest({
      schema: 3,
      appVersion: "0.16.20",
      channel: "stable",
      components: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          mode: "expert",
          required: false,
          target: "linux-x64",
          format: "tar.zst",
          url: `${baseUrl}/voice.tar.zst`,
          sizeBytes: packed.bytes,
          sha256: packed.sha256,
          extractTo: "extensions/voice",
        },
      ],
    });

    const manager = new OptionalPackManager({
      profile: "slim",
      target: "linux-x64",
      platform: "linux",
      homeDir: work,
      packsRoot: path.join(work, "packs"),
      allowLoopback: true,
      maxAttemptsPerUrl: 1,
      retryDelayMs: 0,
    });
    manager.setVerifiedManifest(verified);

    await expect(manager.install("voice", { confirmed: true })).rejects.toThrow(
      /SHA-256 mismatch/i,
    );
    expect(existsSync(path.join(work, "packs", "voice"))).toBe(false);
    const snap = await manager.snapshot();
    expect(snap.packs.find((p) => p.id === "voice")?.state).toBe("error");
    expect(snap.downloadHistory[0]).toMatchObject({
      packId: "voice",
      status: "failed",
      sha256Verified: false,
    });
  });

  it("enforces macOS codesign Team ID YCK386LBJ7 on computer-use CuaDriver and rolls back on failure", async () => {
    const work = await makeTempDir("linger-optpack-codesign-");
    const cuaSrc = path.join(work, "cua-src");
    await mkdir(path.join(cuaSrc, "cua"), { recursive: true });
    await writeFile(path.join(cuaSrc, "cua", "cua-driver"), "mach-o-stub", {
      mode: 0o755,
    });
    const archivePath = path.join(work, "cua.tar.zst");
    const packed = await createPackArchive(cuaSrc, archivePath, "tar.zst");
    const archiveBytes = await readFile(archivePath);

    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": String(archiveBytes.length) });
      res.end(archiveBytes);
    });

    const { verified } = createSignedManifest({
      schema: 3,
      appVersion: "0.16.20",
      channel: "stable",
      components: [
        {
          id: "computer-use",
          label: "Computer-Use & Browser Agent",
          mode: "expert",
          required: false,
          target: "darwin-arm64",
          format: "tar.zst",
          url: `${baseUrl}/cua.tar.zst`,
          sizeBytes: packed.bytes,
          sha256: packed.sha256,
          extractTo: "extensions/computer-use",
        },
      ],
    });

    // Case 1: codesign rejects untrusted signature -> install fails and rolls back staging.
    const failingCodesign = vi.fn(async () => {
      throw new Error("code failed to satisfy specified code requirement(s)");
    });
    const failingManager = new OptionalPackManager({
      profile: "slim",
      target: "darwin-arm64",
      platform: "darwin",
      homeDir: path.join(work, "home-fail"),
      packsRoot: path.join(work, "packs-fail"),
      allowLoopback: true,
      codesignExec: failingCodesign,
    });
    failingManager.setVerifiedManifest(verified);

    const plan = await failingManager.previewInstall("computer-use");
    expect(plan?.requiresCodesignVerification).toBe(true);
    expect(plan?.codesignTeamId).toBe(CUA_MACOS_TEAM_ID);

    await expect(
      failingManager.install("computer-use", { confirmed: true }),
    ).rejects.toThrow(/codesign verification failed.*YCK386LBJ7/i);
    expect(failingCodesign).toHaveBeenCalledWith(
      "/usr/bin/codesign",
      expect.arrayContaining([
        "--verify",
        "--strict",
        expect.stringContaining(CUA_MACOS_TEAM_ID),
      ]),
      expect.any(Object),
    );
    expect(existsSync(path.join(work, "packs-fail", "computer-use"))).toBe(
      false,
    );

    // Case 2: codesign passes -> pack installs with codesignVerified: true.
    const passingCodesign = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const okManager = new OptionalPackManager({
      profile: "slim",
      target: "darwin-arm64",
      platform: "darwin",
      homeDir: path.join(work, "home-ok"),
      packsRoot: path.join(work, "packs-ok"),
      allowLoopback: true,
      codesignExec: passingCodesign,
    });
    okManager.setVerifiedManifest(verified);
    const installed = await okManager.install("computer-use", {
      confirmed: true,
    });
    expect(installed.state).toBe("installed");
    expect(installed.codesignVerified).toBe(true);
  });

  it("resumes interrupted downloads with HTTP Range and fails over across mirrors", async () => {
    const work = await makeTempDir("linger-optpack-resume-");
    const src = path.join(work, "src");
    await mkdir(src, { recursive: true });
    // Use incompressible pseudo-random bytes so the compressed archive spans multiple chunks.
    const randomLike = Buffer.alloc(128 * 1024);
    for (let i = 0; i < randomLike.length; i += 1) {
      randomLike[i] = (i * 31 + (i >> 3) * 17) & 0xff;
    }
    await writeFile(path.join(src, "payload.bin"), randomLike);
    const archivePath = path.join(work, "voice.tar.gz");
    const packed = await createPackArchive(src, archivePath, "tar.gz");
    const archiveBytes = await readFile(archivePath);

    let mirrorCalls = 0;
    let sawRangeHeader = false;
    const { baseUrl } = await startServer((req, res) => {
      if (req.url === "/primary-broken/voice.tar.gz") {
        res.writeHead(503);
        res.end("temporarily unavailable");
        return;
      }
      if (req.url === "/mirror/voice.tar.gz") {
        mirrorCalls += 1;
        const range = req.headers.range;
        if (mirrorCalls === 1 && !range) {
          const split = Math.floor(archiveBytes.length / 2);
          res.writeHead(200, {
            "content-length": String(archiveBytes.length),
          });
          res.flushHeaders();
          res.write(archiveBytes.subarray(0, split), () => {
            setTimeout(() => res.destroy(), 25);
          });
          return;
        }
        const match = /^bytes=(\d+)-$/i.exec(range ?? "");
        if (match) {
          sawRangeHeader = true;
          const start = Number(match[1]);
          const slice = archiveBytes.subarray(start);
          res.writeHead(206, {
            "content-range": `bytes ${start}-${archiveBytes.length - 1}/${archiveBytes.length}`,
            "content-length": String(slice.length),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { "content-length": String(archiveBytes.length) });
        res.end(archiveBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { verified } = createSignedManifest({
      schema: 3,
      appVersion: "0.16.20",
      channel: "stable",
      components: [
        {
          id: "voice",
          label: "Voice Calls & Meeting Recorder",
          mode: "expert",
          required: false,
          target: "linux-x64",
          format: "tar.gz",
          url: `${baseUrl}/primary-broken/voice.tar.gz`,
          mirrors: [`${baseUrl}/mirror/voice.tar.gz`],
          sizeBytes: packed.bytes,
          sha256: packed.sha256,
          extractTo: "extensions/voice",
        },
      ],
    });

    const manager = new OptionalPackManager({
      profile: "slim",
      target: "linux-x64",
      platform: "linux",
      homeDir: work,
      packsRoot: path.join(work, "packs"),
      allowLoopback: true,
      maxAttemptsPerUrl: 2,
      retryDelayMs: 0,
    });
    manager.setVerifiedManifest(verified);

    const status = await manager.install("voice", { confirmed: true });
    expect(status.state).toBe("installed");
    expect(sawRangeHeader).toBe(true);
    const snap = await manager.snapshot();
    expect(snap.downloadHistory[0]?.resumedBytes).toBeGreaterThan(0);
    expect(snap.downloadHistory[0]?.attempts?.length).toBeGreaterThanOrEqual(3);
  });

  it("reads Wave 3 install-audit.json (linger.web-installer-audit/v1) and gates IPC by local ownership", async () => {
    const work = await makeTempDir("linger-optpack-audit-");
    const auditFile = path.join(
      work,
      ".lingerx",
      "installer",
      "install-audit.json",
    );
    await mkdir(path.dirname(auditFile), { recursive: true });
    await writeFile(
      auditFile,
      JSON.stringify({
        schema: WEB_INSTALLER_AUDIT_SCHEMA,
        installerVersion: "0.16.20",
        startedAt: "2026-12-13T08:00:00Z",
        completedAt: "2026-12-13T08:00:12Z",
        platform: "darwin-arm64",
        installMode: "simple",
        mirrorMode: "cn",
        installDir: "/Applications/LingerX.app",
        status: "succeeded",
        manifest: {
          url: "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json",
          signatureUrl:
            "https://github.com/oldwinter/linger/releases/download/channel-stable/app-manifest.json.sig",
          domain: "github.com",
          schema: 3,
          version: "0.16.20",
          channel: "stable",
          sha256: "d".repeat(64),
          ed25519Verified: true,
          publicKeyFingerprint: "e".repeat(64),
          usesBuiltInKey: true,
        },
        components: [
          {
            id: "core-shell",
            label: "LingerX Desktop Shell (Simple Mode)",
            mode: "simple",
            required: true,
            version: "0.16.20",
            url: "https://github.com/oldwinter/linger/releases/download/v0.16.20/LingerX-darwin-arm64.tar.zst",
            domain: "github.com",
            sizeBytes: 98_000_000,
            expectedSha256: "f".repeat(64),
            actualSha256: "f".repeat(64),
            sha256Verified: true,
            resumedBytes: 0,
            durationMs: 8400,
            extractTo: ".",
            status: "installed",
          },
        ],
        networkEvents: [],
      }),
    );

    const manager = new OptionalPackManager({
      profile: "slim",
      target: "darwin-arm64",
      platform: "darwin",
      homeDir: work,
    });
    const snap = await manager.snapshot();
    expect(snap.installAudit?.schema).toBe(WEB_INSTALLER_AUDIT_SCHEMA);
    expect(snap.installAudit?.manifest.ed25519Verified).toBe(true);
    expect(snap.installAudit?.components[0]?.id).toBe("core-shell");

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let owned = false;
    registerOptionalPacksIpc(
      (channel, handler) => handlers.set(channel, handler),
      manager,
      async () => owned,
    );
    expect(await handlers.get("optional-packs.snapshot")?.()).toBeNull();
    owned = true;
    const ipcSnap = await handlers.get("optional-packs.snapshot")?.();
    expect(ipcSnap).toMatchObject({ profile: "slim", target: "darwin-arm64" });
  });

  it("produces PR #974-valid components[] fragments in buildOptionalPacks slim vs offline-full and strips voice externals", async () => {
    const work = await makeTempDir("linger-optpack-build-");
    const voiceDir = path.join(work, "stage-voice");
    const cuaDir = path.join(work, "stage-cua");
    const winShellDir = path.join(work, "stage-win-shell");
    await mkdir(voiceDir, { recursive: true });
    await mkdir(cuaDir, { recursive: true });
    await mkdir(winShellDir, { recursive: true });
    await writeFile(path.join(voiceDir, "livekit-server"), "livekit-payload");
    await writeFile(path.join(cuaDir, "cua-driver.exe"), "cua-payload");
    await writeFile(path.join(winShellDir, "pwsh.exe"), "pwsh-payload");

    const slimOut = path.join(work, "out-slim");
    const slimManifest = (await buildOptionalPacks({
      profile: "slim",
      target: "win32-x64",
      version: "0.16.20",
      format: "tar.zst",
      outputDir: slimOut,
      mirrorBases: ["https://cdn.npmmirror.com/linger/"],
      packDirs: {
        voice: voiceDir,
        "computer-use": cuaDir,
        "windows-shell": winShellDir,
      },
    })) as {
      profile: string;
      components: ComponentManifestEntry[];
      bundledPacks: string[];
    };
    expect(slimManifest.profile).toBe("slim");
    expect(slimManifest.bundledPacks).toEqual([]);
    expect(slimManifest.components.map((c) => c.id)).toEqual([
      "voice",
      "computer-use",
      "windows-shell",
    ]);
    // Validate verbatim against PR #974 contract rules.
    expect(() =>
      validateComponentsContract(slimManifest.components, {
        allowLoopback: false,
      }),
    ).not.toThrow();

    const merged = mergePlatformComponents([
      { target: "win32-x64", components: slimManifest.components },
    ]);
    expect(merged).toHaveLength(3);

    const fullOut = path.join(work, "out-full");
    const fullManifest = (await buildOptionalPacks({
      profile: "offline-full",
      target: "win32-x64",
      version: "0.16.20",
      outputDir: fullOut,
    })) as {
      profile: string;
      components: ComponentManifestEntry[];
      bundledPacks: string[];
    };
    expect(fullManifest.profile).toBe("offline-full");
    expect(fullManifest.components).toEqual([]);
    expect(fullManifest.bundledPacks).toEqual([
      "voice",
      "computer-use",
      "windows-shell",
    ]);

    // Verify slim runtime exclusion helper drops voice-only externals.
    expect(resolveRuntimeProfile("slim")).toBe("slim");
    expect(resolveRuntimeProfile("offline-full")).toBe("offline-full");
    expect(isVoiceOptionalPackPackage("@livekit/rtc-ffi-bindings")).toBe(true);
    expect(isVoiceOptionalPackPackage("sharp")).toBe(true);
    expect(isVoiceOptionalPackPackage("@img/sharp-darwin-arm64")).toBe(true);
    expect(isVoiceOptionalPackPackage("@linger/voice-runtime")).toBe(true);
    expect(isVoiceOptionalPackPackage("pdfjs-dist")).toBe(false);

    const deployed = path.join(work, "deploy");
    for (const pkg of ["pdfjs-dist", "sharp", "@livekit/rtc-ffi-bindings"]) {
      const dir = path.join(deployed, "node_modules", pkg);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: pkg, version: "1.0.0" }),
      );
    }
    const slimCore = path.join(work, "slim-core");
    const copied = await copyExternals(
      deployed,
      slimCore,
      ["pdfjs-dist", "sharp", "@livekit/rtc-ffi-bindings"],
      isVoiceOptionalPackPackage,
    );
    expect(copied.packages.map((p) => p.package)).toEqual([
      "node_modules/pdfjs-dist",
    ]);
    expect(Object.keys(copied.excluded).sort()).toEqual([
      "@livekit/rtc-ffi-bindings",
      "sharp",
    ]);
  });

  it("prefers cn mirrors in cn region, supports cancel and retry, and validates slim computer-tools staging", async () => {
    const work = await makeTempDir("linger-optpack-region-");
    const src = path.join(work, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(src, "voice.bin"), "B".repeat(16_384));
    const archivePath = path.join(work, "voice.tar.zst");
    const packed = await createPackArchive(src, archivePath, "tar.zst");
    const archiveBytes = await readFile(archivePath);

    const { verified } = createSignedManifest(
      {
        schema: 3,
        appVersion: "0.16.20",
        channel: "stable",
        components: [
          {
            id: "voice",
            label: "Voice Calls & Meeting Recorder",
            mode: "expert",
            required: false,
            target: "linux-x64",
            format: "tar.zst",
            url: "https://github.com/oldwinter/linger/releases/download/v0.16.20/voice.tar.zst",
            mirrors: [
              "https://cdn.npmmirror.com/linger/v0.16.20/voice.tar.zst",
            ],
            sizeBytes: packed.bytes,
            sha256: packed.sha256,
            extractTo: "extensions/voice",
          },
        ],
      },
      false,
    );

    const cnManager = new OptionalPackManager({
      profile: "slim",
      target: "linux-x64",
      platform: "linux",
      region: "cn",
      homeDir: path.join(work, "cn-home"),
      packsRoot: path.join(work, "cn-packs"),
    });
    cnManager.setVerifiedManifest(verified);
    const cnPlan = await cnManager.previewInstall("voice");
    expect(cnPlan?.primaryDomain).toBe("cdn.npmmirror.com");
    expect(cnPlan?.mirrorDomains).toEqual(["github.com"]);

    // Cancel an in-flight download, then retry and succeed.
    let callCount = 0;
    const cancelManager = new OptionalPackManager({
      profile: "slim",
      target: "linux-x64",
      platform: "linux",
      region: "cn",
      homeDir: path.join(work, "cancel-home"),
      packsRoot: path.join(work, "cancel-packs"),
      fetch: async (_input, init) => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(archiveBytes.subarray(0, 64));
                init?.signal?.addEventListener("abort", () => {
                  controller.error(new Error("aborted"));
                });
              },
            }),
            {
              status: 200,
              headers: { "content-length": String(archiveBytes.length) },
            },
          );
        }
        return new Response(archiveBytes, {
          status: 200,
          headers: { "content-length": String(archiveBytes.length) },
        });
      },
    });
    cancelManager.setVerifiedManifest(verified);

    const pending = cancelManager.install("voice", {
      confirmed: true,
      onProgress: (st) => {
        if (st.state === "downloading" && (st.downloadedBytes ?? 0) > 0) {
          cancelManager.cancel("voice");
        }
      },
    });
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect((await cancelManager.getStatus("voice")).state).toBe(
      "not-installed",
    );

    const retried = await cancelManager.install("voice", { confirmed: true });
    expect(retried.state).toBe("installed");

    // Verify slim computer-tools staging strips optional computer-use packages
    // while keeping jiti in core so bundled Pi can load its MCP and TypeScript
    // extensions without the optional computer-use pack.
    const slimBundle = path.join(work, "slim-tools-bundle");
    const cuaOut = path.join(work, "cua-pack-out");
    const manifest = await stageComputerTools(slimBundle, {
      target: "linux-x64",
      profile: "slim",
      computerUseOutput: cuaOut,
      includeCua: false,
    });
    expect(manifest.profile).toBe("slim");
    expect(manifest.playwright_entry).toBe("");
    expect(
      existsSync(
        path.join(
          slimBundle,
          "cli/computer-tools/node_modules/@playwright/mcp",
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          slimBundle,
          "cli/computer-tools/node_modules/@silvia-odwyer/photon-node",
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          slimBundle,
          "cli/computer-tools/node_modules/jiti/package.json",
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(path.join(cuaOut, "node_modules/@playwright/mcp/cli.js")),
    ).toBe(true);
    expect(
      existsSync(path.join(cuaOut, "node_modules/quickjs-wasi/quickjs.wasm")),
    ).toBe(true);
    expect(
      existsSync(path.join(cuaOut, "node_modules/jiti/package.json")),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          cuaOut,
          "node_modules/@silvia-odwyer/photon-node/package.json",
        ),
      ),
    ).toBe(true);
    const validated = await validatedComputerToolAssets(
      slimBundle,
      "linux-x64",
    );
    expect(validated).toContain("cli/computer-tools/bin/pi");
    expect(validated).toContain(
      "cli/computer-tools/node_modules/jiti/package.json",
    );
  });
});
