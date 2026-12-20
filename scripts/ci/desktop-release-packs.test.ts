import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { buildOptionalPacks } from "../../apps/desktop/scripts/build-optional-packs.mjs";
import { overlayOfflineFull } from "../../apps/desktop/scripts/overlay-offline-full.mjs";
import {
  coreComponentZstPackageFor,
  selectUpdatePackage,
  zstPackageFor,
} from "../../apps/desktop/src/main/archive-extract.js";
import {
  resolveOptionalPacksFromManifest,
  verifySignedComponentsManifest,
} from "../../apps/desktop/src/main/optional-packs/manifest.js";
import {
  DEFAULT_FEED_URL,
  resolvePackageUrl,
  verifyManifest,
} from "../../apps/desktop/src/main/update-manifest.js";
import { verifySignedReleaseManifest } from "./release-channels.mjs";
import {
  MAX_MAIN_RELEASE_ASSETS,
  verifyReleaseAssembly,
} from "./verify-release-assembly.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const desktopReleaseScript = path.join(
  repoRoot,
  "scripts/ci/desktop-release.sh",
);
const catalogSource = path.join(
  repoRoot,
  "apps/desktop/scripts/optional-packs-catalog.mjs",
);

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2B/3 desktop release integration", () => {
  it("emits Ed25519-signed manifest.json with zst packages and components[] compatible with desktop updater, optional packs, and release channels", () => {
    const root = makeTempDir("linger-release-packs-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const scriptCopy = path.join(root, "scripts/ci/desktop-release.sh");
    mkdirSync(path.dirname(scriptCopy), { recursive: true });
    writeFileSync(scriptCopy, readFileSync(desktopReleaseScript), {
      mode: 0o755,
    });

    const updateManifestStub = path.join(
      root,
      "apps/desktop/src/main/update-manifest.ts",
    );
    mkdirSync(path.dirname(updateManifestStub), { recursive: true });
    writeFileSync(
      updateManifestStub,
      `export const UPDATE_PUBLIC_KEY = \`${pubPem}\`;\n`,
    );

    const catalogDest = path.join(
      root,
      "apps/desktop/scripts/optional-packs-catalog.mjs",
    );
    mkdirSync(path.dirname(catalogDest), { recursive: true });
    writeFileSync(catalogDest, readFileSync(catalogSource));

    const keyFile = path.join(root, "update-key.pem");
    writeFileSync(keyFile, privPem, { mode: 0o600 });

    const releaseDir = path.join(root, "release");
    mkdirSync(releaseDir, { recursive: true });
    const ver = "0.6.0";
    const fixtures: Record<string, string> = {
      [`LingerX-${ver}-macos-arm64.dmg`]: "mac-dmg",
      [`LingerX-${ver}-macos-arm64-offline-full.dmg`]: "mac-dmg-full",
      [`LingerX-${ver}-macos-arm64.app.tar.gz`]: "mac-app-gz",
      [`LingerX-${ver}-macos-arm64.app.tar.zst`]: "mac-app-zst",
      [`LingerX-${ver}-linux-x64.tar.gz`]: "linux-gz",
      [`LingerX-${ver}-linux-x64.tar.zst`]: "linux-zst",
      [`LingerX-${ver}-linux-x64-offline-full.tar.zst`]: "linux-full-zst",
      [`LingerX-${ver}-windows-x64-setup.exe`]: "win-setup",
      [`LingerX-${ver}-windows-x64-offline-full-setup.exe`]: "win-setup-full",
      [`LingerX-${ver}-windows-x64-portable.zip`]: "win-zip",
      [`LingerX-${ver}-optional-voice-darwin-arm64.tar.zst`]: "voice-mac",
      [`LingerX-${ver}-optional-voice-linux-x64.tar.zst`]: "voice-linux",
      [`LingerX-${ver}-optional-voice-win32-x64.tar.zst`]: "voice-win",
      [`LingerX-${ver}-optional-computer-use-darwin-arm64.tar.zst`]: "cua-mac",
      [`LingerX-${ver}-optional-computer-use-linux-x64.tar.zst`]: "cua-linux",
      [`LingerX-${ver}-optional-computer-use-win32-x64.tar.zst`]: "cua-win",
      [`LingerX-${ver}-optional-windows-shell-win32-x64.tar.zst`]: "shell-win",
      [`LingerX-Installer-${ver}-macos-arm64.dmg`]: "installer-mac",
      [`LingerX-Installer-${ver}-linux-x64`]: "installer-linux",
      [`LingerX-Installer-${ver}-windows-x64.exe`]: "installer-win",
      [`LingerX-${ver}-android-arm64.apk`]: "android-slim",
      [`LingerX-${ver}-android-arm64-voice-pack.apk`]: "android-voice",
      [`LingerX-${ver}-android-arm64-offline-full.apk`]: "android-full",
      "voice-pack-manifest-arm64-v8a.json":
        '{"apk_filename":"LingerX-0.6.0-android-arm64-voice-pack.apk"}\n',
    };
    for (const [name, content] of Object.entries(fixtures)) {
      writeFileSync(path.join(releaseDir, name), content);
    }

    execFileSync("bash", [scriptCopy, "manifest", releaseDir, ver], {
      env: { ...process.env, DESKTOP_UPDATE_KEY: keyFile },
      encoding: "utf8",
    });

    const manifestBytes = readFileSync(path.join(releaseDir, "manifest.json"));
    const signature = readFileSync(
      path.join(releaseDir, "manifest.json.sig"),
      "utf8",
    );

    // 1. Existing Desktop auto-updater (v0.5.0 / v0.6.0) verifies signature & packages.
    const verifiedUpdate = verifyManifest(manifestBytes, signature, pubPem);
    expect(verifiedUpdate.version).toBe(ver);
    expect(verifiedUpdate.packages["darwin-arm64"]?.file).toBe(
      `LingerX-${ver}-macos-arm64.app.tar.gz`,
    );
    expect(verifiedUpdate.packages["darwin-arm64-zst"]?.file).toBe(
      `LingerX-${ver}-macos-arm64.app.tar.zst`,
    );
    expect(verifiedUpdate.packages["linux-x64-zst"]?.file).toBe(
      `LingerX-${ver}-linux-x64.tar.zst`,
    );
    expect(verifiedUpdate.packages["win32-x64-archive"]?.file).toBe(
      `LingerX-${ver}-windows-x64-portable.zip`,
    );

    // 2. Release-channels promotion verifies signature + schema verbatim.
    const verifiedChannel = verifySignedReleaseManifest(
      manifestBytes,
      signature,
      ver,
      pubPem,
    );
    expect(verifiedChannel.version).toBe(ver);

    // 3. Optional-packs runtime verifier accepts components[] and resolves exact GitHub URLs.
    const verifiedComponents = verifySignedComponentsManifest(
      manifestBytes,
      signature,
      { publicKeyPem: pubPem },
    );
    const core = verifiedComponents.components.find((c) => c.id === "core");
    expect(core?.mode).toBe("simple");
    expect(core?.required).toBe(true);
    expect(core?.targets?.["darwin-arm64"]?.url).toBe(
      `download/v${ver}/LingerX-${ver}-macos-arm64.app.tar.zst`,
    );
    expect(core?.targets?.["linux-x64"]?.url).toBe(
      `download/v${ver}/LingerX-${ver}-linux-x64.tar.zst`,
    );
    expect(core?.targets?.["win32-x64"]?.url).toBe(
      `download/v${ver}/LingerX-${ver}-windows-x64-portable.zip`,
    );

    const macPacks = resolveOptionalPacksFromManifest(
      verifiedComponents,
      "darwin-arm64",
    );
    expect([...macPacks.keys()].sort()).toEqual(["computer-use", "voice"]);
    expect(macPacks.get("voice")?.url).toBe(
      `https://github.com/oldwinter/linger/releases/download/v${ver}/LingerX-${ver}-optional-voice-darwin-arm64.tar.zst`,
    );
    expect(macPacks.get("voice")?.sha256).toBe(sha256Hex("voice-mac"));

    const winPacks = resolveOptionalPacksFromManifest(
      verifiedComponents,
      "win32-x64",
    );
    expect([...winPacks.keys()].sort()).toEqual([
      "computer-use",
      "voice",
      "windows-shell",
    ]);
    expect(winPacks.get("windows-shell")?.sha256).toBe(sha256Hex("shell-win"));

    // 4. SHA256SUMS.txt covers web installers, optional packs, offline-full, Android voice split, and manifests.
    execFileSync("bash", [scriptCopy, "checksums", releaseDir, ver], {
      encoding: "utf8",
    });
    const sums = readFileSync(path.join(releaseDir, "SHA256SUMS.txt"), "utf8");
    const indexedFiles = sums
      .trim()
      .split("\n")
      .map((line) => line.split(/\s{2}/)[1]);
    for (const expected of [
      `LingerX-Installer-${ver}-macos-arm64.dmg`,
      `LingerX-Installer-${ver}-linux-x64`,
      `LingerX-Installer-${ver}-windows-x64.exe`,
      `LingerX-${ver}-optional-voice-darwin-arm64.tar.zst`,
      `LingerX-${ver}-optional-windows-shell-win32-x64.tar.zst`,
      `LingerX-${ver}-macos-arm64-offline-full.dmg`,
      `LingerX-${ver}-linux-x64-offline-full.tar.zst`,
      `LingerX-${ver}-windows-x64-offline-full-setup.exe`,
      `LingerX-${ver}-android-arm64.apk`,
      `LingerX-${ver}-android-arm64-voice-pack.apk`,
      `LingerX-${ver}-android-arm64-offline-full.apk`,
      "voice-pack-manifest-arm64-v8a.json",
      "manifest.json",
      "manifest.json.sig",
    ]) {
      expect(indexedFiles).toContain(expected);
    }
  });

  it("emits Plan A split releases (<=10 main vX.Y.Z assets + 19 companion packs-vX.Y.Z assets) with zero-404 v0.6.0-v0.8.0 updater compatibility", () => {
    const root = makeTempDir("linger-plan-a-split-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const scriptCopy = path.join(root, "scripts/ci/desktop-release.sh");
    mkdirSync(path.dirname(scriptCopy), { recursive: true });
    writeFileSync(scriptCopy, readFileSync(desktopReleaseScript), {
      mode: 0o755,
    });
    const updateManifestStub = path.join(
      root,
      "apps/desktop/src/main/update-manifest.ts",
    );
    mkdirSync(path.dirname(updateManifestStub), { recursive: true });
    writeFileSync(
      updateManifestStub,
      `export const UPDATE_PUBLIC_KEY = \`${pubPem}\`;\n`,
    );
    const catalogDest = path.join(
      root,
      "apps/desktop/scripts/optional-packs-catalog.mjs",
    );
    mkdirSync(path.dirname(catalogDest), { recursive: true });
    writeFileSync(catalogDest, readFileSync(catalogSource));
    const keyFile = path.join(root, "update-key.pem");
    writeFileSync(keyFile, privPem, { mode: 0o600 });

    const ver = "0.9.0";
    const stagingDir = path.join(root, "release");
    const mainDir = path.join(root, "release-main");
    const packsDir = path.join(root, "release-packs");
    mkdirSync(stagingDir, { recursive: true });

    const fixtures: Record<string, string> = {
      [`LingerX-${ver}-macos-arm64.dmg`]: "mac-dmg",
      [`LingerX-${ver}-macos-arm64-offline-full.dmg`]: "mac-dmg-full",
      [`LingerX-${ver}-macos-arm64.app.tar.gz`]: "mac-app-gz",
      [`LingerX-${ver}-macos-arm64.app.tar.zst`]: "mac-app-zst",
      [`LingerX-${ver}-linux-x64.tar.gz`]: "linux-gz",
      [`LingerX-${ver}-linux-x64.tar.zst`]: "linux-zst",
      [`LingerX-${ver}-linux-x64-offline-full.tar.zst`]: "linux-full-zst",
      [`LingerX-${ver}-windows-x64-setup.exe`]: "win-setup",
      [`LingerX-${ver}-windows-x64-offline-full-setup.exe`]: "win-setup-full",
      [`LingerX-${ver}-windows-x64-portable.zip`]: "win-zip",
      [`LingerX-${ver}-optional-voice-darwin-arm64.tar.zst`]: "voice-mac",
      [`LingerX-${ver}-optional-voice-linux-x64.tar.zst`]: "voice-linux",
      [`LingerX-${ver}-optional-voice-win32-x64.tar.zst`]: "voice-win",
      [`LingerX-${ver}-optional-computer-use-darwin-arm64.tar.zst`]: "cua-mac",
      [`LingerX-${ver}-optional-computer-use-linux-x64.tar.zst`]: "cua-linux",
      [`LingerX-${ver}-optional-computer-use-win32-x64.tar.zst`]: "cua-win",
      [`LingerX-${ver}-optional-windows-shell-win32-x64.tar.zst`]: "shell-win",
      [`LingerX-Installer-${ver}-macos-arm64.dmg`]: "installer-mac",
      [`LingerX-Installer-${ver}-linux-x64`]: "installer-linux",
      [`LingerX-Installer-${ver}-windows-x64.exe`]: "installer-win",
      [`LingerX-${ver}-android-arm64.apk`]: "android-slim",
      [`LingerX-${ver}-android-arm64-voice-pack.apk`]: "android-voice",
      [`LingerX-${ver}-android-arm64-offline-full.apk`]: "android-full",
      "voice-pack-manifest-arm64-v8a.json": `{"apk_filename":"LingerX-${ver}-android-arm64-voice-pack.apk"}\n`,
      "changelog.json": JSON.stringify({
        schema: 1,
        generatedAt: "2026-12-15T00:00:00.000Z",
        releases: [],
      }),
    };
    for (const [name, content] of Object.entries(fixtures)) {
      writeFileSync(path.join(stagingDir, name), content);
    }

    execFileSync("bash", [scriptCopy, "manifest", stagingDir, ver], {
      env: {
        ...process.env,
        DESKTOP_UPDATE_KEY: keyFile,
        DESKTOP_PACKS_TAG: `packs-v${ver}`,
      },
      encoding: "utf8",
    });
    execFileSync(
      "bash",
      [scriptCopy, "partition", stagingDir, mainDir, packsDir, ver],
      { encoding: "utf8" },
    );
    execFileSync("bash", [scriptCopy, "checksums", mainDir, ver], {
      encoding: "utf8",
    });
    execFileSync("bash", [scriptCopy, "checksums-packs", packsDir, ver], {
      encoding: "utf8",
    });

    const verifiedAssembly = verifyReleaseAssembly({
      mainDir,
      packsDir,
      version: ver,
      tag: `v${ver}`,
      packsTag: `packs-v${ver}`,
      dryRun: true,
      allowUnsignedDryRun: false,
      publicKeyPem: pubPem,
    });
    expect(verifiedAssembly.ok).toBe(true);
    expect(verifiedAssembly.layout).toBe("split");
    expect(verifiedAssembly.mainAssetCount).toBe(MAX_MAIN_RELEASE_ASSETS);
    expect(verifiedAssembly.packsAssetCount).toBe(19);
    expect(verifiedAssembly.manifestPackageKeys).toEqual([
      "darwin-arm64",
      "linux-x64",
      "win32-x64",
      "win32-x64-archive",
    ]);

    const manifestBytes = readFileSync(path.join(mainDir, "manifest.json"));
    const signature = readFileSync(
      path.join(mainDir, "manifest.json.sig"),
      "utf8",
    );

    // 1. Legacy v0.6.0-v0.8.0 Desktop auto-updater omits *-zst in packages -> uses .tar.gz on v0.9.0.
    const parsedUpdate = verifyManifest(manifestBytes, signature, pubPem);
    expect(zstPackageFor(parsedUpdate, "darwin", "arm64")).toBeUndefined();
    expect(zstPackageFor(parsedUpdate, "linux", "x64")).toBeUndefined();
    expect(parsedUpdate.packages["darwin-arm64"]?.file).toBe(
      `LingerX-${ver}-macos-arm64.app.tar.gz`,
    );

    // 2. New v0.9.0+ Desktop auto-updater selects components[core] .tar.zst on packs-v0.9.0.
    const macCore = coreComponentZstPackageFor(parsedUpdate, "darwin", "arm64");
    expect(macCore?.url).toBe(
      `download/packs-v${ver}/LingerX-${ver}-macos-arm64.app.tar.zst`,
    );
    const macSelected = selectUpdatePackage(
      parsedUpdate,
      "app-bundle",
      "darwin",
      "arm64",
    ).selectedPkg;
    expect(
      resolvePackageUrl(DEFAULT_FEED_URL, ver, macSelected!).toString(),
    ).toBe(
      `https://github.com/oldwinter/linger/releases/download/packs-v${ver}/LingerX-${ver}-macos-arm64.app.tar.zst`,
    );

    // 3. Release channels promoter accepts signed manifest verbatim.
    expect(
      verifySignedReleaseManifest(manifestBytes, signature, ver, pubPem)
        .version,
    ).toBe(ver);

    // 4. Optional-packs runtime resolves all optional packs from packs-v0.9.0.
    const verifiedComponents = verifySignedComponentsManifest(
      manifestBytes,
      signature,
      { publicKeyPem: pubPem },
    );
    const macPacks = resolveOptionalPacksFromManifest(
      verifiedComponents,
      "darwin-arm64",
    );
    expect(macPacks.get("voice")?.url).toBe(
      `https://github.com/oldwinter/linger/releases/download/packs-v${ver}/LingerX-${ver}-optional-voice-darwin-arm64.tar.zst`,
    );
    expect(macPacks.get("computer-use")?.url).toBe(
      `https://github.com/oldwinter/linger/releases/download/packs-v${ver}/LingerX-${ver}-optional-computer-use-darwin-arm64.tar.zst`,
    );
  });

  it("packages optional packs in --release-assets mode without removing existing assets", async () => {
    const root = makeTempDir("linger-release-assets-packs-");
    const outDir = path.join(root, "assets");
    const voiceDir = path.join(root, "voice");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(path.join(voiceDir, "node_modules/sharp"), { recursive: true });
    writeFileSync(path.join(outDir, "LingerX-0.6.0-macos-arm64.dmg"), "dmg");
    writeFileSync(
      path.join(voiceDir, "node_modules/sharp/index.js"),
      "module.exports = {};\n",
    );

    const result = await buildOptionalPacks({
      profile: "slim",
      target: "darwin-arm64",
      version: "0.6.0",
      format: "tar.zst",
      outputDir: outDir,
      releaseAssets: true,
      appName: "LingerX",
      tagPrefix: "v",
      packDirs: { voice: voiceDir },
    });

    expect(existsSync(path.join(outDir, "LingerX-0.6.0-macos-arm64.dmg"))).toBe(
      true,
    );
    expect(
      existsSync(
        path.join(outDir, "LingerX-0.6.0-optional-voice-darwin-arm64.tar.zst"),
      ),
    ).toBe(true);
    expect(existsSync(path.join(outDir, "components-fragment.json"))).toBe(
      false,
    );
    expect(result.packs.voice?.url).toBe(
      "download/v0.6.0/LingerX-0.6.0-optional-voice-darwin-arm64.tar.zst",
    );
  });

  it("overlays voice externals, voice-tools, and computer-use onto a slim dist tree for offline-full packaging", async () => {
    const root = makeTempDir("linger-overlay-offline-full-");
    const desktopDir = path.join(root, "desktop");
    const nativeDir = path.join(root, "native-cache");
    const voiceArchiveBytes = Buffer.from("fake-voice-tools-tar-gz");
    const voiceArchiveSha = sha256Hex(voiceArchiveBytes);

    mkdirSync(path.join(desktopDir, "distribution"), { recursive: true });
    mkdirSync(
      path.join(
        desktopDir,
        "dist/installer/native/runtime-linux-x64/runtime/node-services/node_modules",
      ),
      {
        recursive: true,
      },
    );
    mkdirSync(
      path.join(
        desktopDir,
        "dist/optional-packs-staging/linux-x64/voice/node_modules/@linger/voice-runtime",
      ),
      { recursive: true },
    );
    mkdirSync(
      path.join(
        desktopDir,
        "dist/optional-packs-staging/linux-x64/voice/voice-tools",
      ),
      { recursive: true },
    );
    mkdirSync(nativeDir, { recursive: true });

    const voiceToolEntry = {
      target: "linux-x64",
      file: "native/voice-tools-linux-x64.tar.gz",
      bytes: voiceArchiveBytes.length,
      sha256: voiceArchiveSha,
    };
    writeFileSync(
      path.join(desktopDir, "distribution/linux-x64.json"),
      JSON.stringify({
        platform: "linux",
        arch: "x64",
        nativeSources: [],
        voiceTools: [voiceToolEntry],
      }),
    );
    writeFileSync(
      path.join(desktopDir, "dist/installer/distribution.json"),
      JSON.stringify({
        platform: "linux",
        arch: "x64",
        packageProfile: "slim",
        nativeSources: [],
        voiceTools: [],
      }),
    );
    writeFileSync(
      path.join(
        desktopDir,
        "dist/optional-packs-staging/linux-x64/voice/voice-tools/voice-tools-linux-x64.tar.gz",
      ),
      voiceArchiveBytes,
    );
    writeFileSync(
      path.join(
        desktopDir,
        "dist/optional-packs-staging/linux-x64/voice/node_modules/@linger/voice-runtime/index.js",
      ),
      "export const voice = true;\n",
    );

    const baseServiceFile = path.join(
      desktopDir,
      "dist/installer/native/runtime-linux-x64/runtime/node-services/index.mjs",
    );
    writeFileSync(baseServiceFile, "console.log('core');\n");
    const filesJsonPath = path.join(
      desktopDir,
      "dist/installer/native/runtime-linux-x64/runtime/files.json",
    );
    writeFileSync(
      filesJsonPath,
      JSON.stringify({
        schema: 1,
        target: "linux-x64",
        files: {
          "node-services/index.mjs": {
            bytes: readFileSync(baseServiceFile).length,
            sha256: sha256Hex(readFileSync(baseServiceFile)),
          },
        },
      }),
    );
    writeFileSync(
      path.join(
        desktopDir,
        "dist/installer/native/runtime-linux-x64/manifest.json",
      ),
      JSON.stringify({
        schema: 1,
        target: "linux-x64",
        layout: "directory",
        profile: "slim",
        optionalPacks: ["voice"],
        directory: {
          file: "runtime/files.json",
          bytes: readFileSync(filesJsonPath).length,
          sha256: sha256Hex(readFileSync(filesJsonPath)),
        },
      }),
    );

    const stagedCalls: Array<{ targets: string[]; profile?: string }> = [];
    await overlayOfflineFull({
      target: "linux-x64",
      desktopDir,
      nativeDir,
      stageTools: async (targets: string[], opts: { profile?: string }) => {
        stagedCalls.push({ targets, profile: opts.profile });
      },
    });

    const distJson = JSON.parse(
      readFileSync(
        path.join(desktopDir, "dist/installer/distribution.json"),
        "utf8",
      ),
    );
    expect(distJson.packageProfile).toBe("offline-full");
    expect(distJson.voiceTools).toEqual([voiceToolEntry]);
    expect(
      readFileSync(
        path.join(
          desktopDir,
          "dist/installer/native/voice-tools-linux-x64.tar.gz",
        ),
      ),
    ).toEqual(voiceArchiveBytes);

    const runtimeManifest = JSON.parse(
      readFileSync(
        path.join(
          desktopDir,
          "dist/installer/native/runtime-linux-x64/manifest.json",
        ),
        "utf8",
      ),
    );
    expect(runtimeManifest.profile).toBe("offline-full");
    expect(runtimeManifest.optionalPacks).toEqual([]);
    const filesManifest = JSON.parse(readFileSync(filesJsonPath, "utf8"));
    expect(
      filesManifest.files[
        "node-services/node_modules/@linger/voice-runtime/index.js"
      ],
    ).toBeDefined();
    expect(runtimeManifest.directory.sha256).toBe(
      sha256Hex(readFileSync(filesJsonPath)),
    );
    expect(stagedCalls).toEqual([
      { targets: ["linux-x64"], profile: "offline-full" },
    ]);
  });

  it("wires Wave 2A, Wave 2B (Desktop + Android), and Wave 3 Web Installer into release.yml and desktop-build", () => {
    const releaseYml = parseYaml(
      readFileSync(
        path.join(repoRoot, ".github/workflows/release.yml"),
        "utf8",
      ),
    ) as {
      jobs: Record<
        string,
        {
          needs?: string | string[];
          steps?: Array<{
            uses?: string;
            with?: Record<string, string>;
            run?: string;
          }>;
        }
      >;
    };
    const actionYml = parseYaml(
      readFileSync(
        path.join(repoRoot, ".github/actions/desktop-build/action.yml"),
        "utf8",
      ),
    ) as {
      inputs: Record<string, { default?: string }>;
    };

    expect(actionYml.inputs["package-profile"]?.default).toBe("offline-full");
    expect(actionYml.inputs["emit-offline-full"]?.default).toBe("false");
    expect(actionYml.inputs["companion-offline-full"]?.default).toBe("false");

    for (const jobName of ["build", "build-linux", "build-win32"]) {
      const buildStep = releaseYml.jobs[jobName]?.steps?.find(
        (step) => step.uses === "./.github/actions/desktop-build",
      );
      expect(buildStep?.with?.["package-profile"]).toBe("slim");
    }
    const linuxStep = releaseYml.jobs["build-linux"]?.steps?.find(
      (step) => step.uses === "./.github/actions/desktop-build",
    );
    expect(linuxStep?.with?.["emit-offline-full"]).toBe("true");
    for (const jobName of [
      "build-darwin-offline-full",
      "build-win32-offline-full",
    ]) {
      const companionStep = releaseYml.jobs[jobName]?.steps?.find(
        (step) => step.uses === "./.github/actions/desktop-build",
      );
      expect(companionStep?.with?.["package-profile"]).toBe("offline-full");
      expect(companionStep?.with?.["companion-offline-full"]).toBe("true");
    }

    const webInstallerJob = releaseYml.jobs["build-web-installer"];
    expect(webInstallerJob).toBeDefined();
    const webInstallerRuns = (webInstallerJob?.steps ?? [])
      .map((step) => step.run ?? "")
      .join("\n");
    expect(webInstallerRuns).toContain("apps/web-installer/scripts/build.sh");
    expect(webInstallerRuns).toContain("--versioned-names");
    expect(webInstallerRuns).toContain(
      "apps/web-installer/scripts/sign-macos.py",
    );
    expect(webInstallerRuns).toContain("--app-bundle");
    expect(webInstallerRuns).toContain("--output-dmg");
    expect(webInstallerRuns).not.toContain("--out-dmg");
    expect(webInstallerRuns).toContain(
      "apps/web-installer/scripts/size-gate.sh",
    );

    const androidRuns = [
      ...(releaseYml.jobs["build-android"]?.steps ?? []),
      ...(releaseYml.jobs["build-android-offline-full"]?.steps ?? []),
    ]
      .map((step) => step.run ?? "")
      .join("\n");
    expect(androidRuns).toContain("-Plinger.bundleVoiceNativeLibs=false");
    expect(androidRuns).toContain("-Plinger.bundleVoiceNativeLibs=true");
    expect(androidRuns).toContain("build-android-voice-pack.sh");
    expect(androidRuns).toContain(
      "LingerX-$RELEASE_VERSION-android-arm64-voice-pack.apk",
    );
    expect(androidRuns).toContain("voice-pack-manifest-arm64-v8a.json");
    expect(androidRuns).toContain(
      "LingerX-$RELEASE_VERSION-android-arm64-offline-full.apk",
    );

    const releaseJob = releaseYml.jobs.release;
    expect(releaseJob?.needs).toContain("build-darwin-offline-full");
    expect(releaseJob?.needs).toContain("build-win32-offline-full");
    expect(releaseJob?.needs).toContain("build-web-installer");
    expect(releaseJob?.needs).toContain("build-android");
    expect(releaseJob?.needs).toContain("build-android-offline-full");
    const downloadSteps = (releaseJob?.steps ?? []).filter((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    expect(
      downloadSteps.some((step) =>
        step.with?.pattern?.startsWith("LingerX-Installer-"),
      ),
    ).toBe(true);
    expect(
      downloadSteps.some(
        (step) => step.with?.name === "voice-pack-manifest-arm64-v8a.json",
      ),
    ).toBe(true);
  });

  it("keeps release.yml and release-channels.yml expressions within allowed GitHub Actions contexts", () => {
    for (const relPath of [
      ".github/workflows/release.yml",
      ".github/workflows/release-channels.yml",
    ]) {
      const workflow = parseYaml(
        readFileSync(path.join(repoRoot, relPath), "utf8"),
      ) as {
        jobs?: Record<
          string,
          {
            if?: string;
            env?: Record<string, unknown>;
            steps?: Array<{ if?: string }>;
          }
        >;
      };

      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        if (typeof job.if === "string") {
          expect(job.if, `${relPath} jobs.${jobId}.if`).not.toMatch(
            /\bsecrets\./,
          );
        }
        for (const [envKey, envVal] of Object.entries(job.env ?? {})) {
          const text = String(envVal ?? "");
          for (const match of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
            const expr = match[1] ?? "";
            expect(
              expr,
              `${relPath} jobs.${jobId}.env.${envKey} must not reference disallowed context`,
            ).not.toMatch(/\b(?:runner|steps|job|env)\./);
          }
        }
        for (const [index, step] of (job.steps ?? []).entries()) {
          if (typeof step.if === "string") {
            expect(
              step.if,
              `${relPath} jobs.${jobId}.steps[${index}].if`,
            ).not.toMatch(/\bsecrets\./);
          }
        }
      }
    }
  });

  it("guards empty-array expansions under set -u in macOS release.yml jobs (Bash 3.2 compatibility)", () => {
    const releaseYml = parseYaml(
      readFileSync(
        path.join(repoRoot, ".github/workflows/release.yml"),
        "utf8",
      ),
    ) as {
      jobs: Record<
        string,
        {
          "runs-on"?: string;
          steps?: Array<{ name?: string; run?: string }>;
        }
      >;
    };

    for (const [jobId, job] of Object.entries(releaseYml.jobs)) {
      const runsOn = String(job["runs-on"] ?? "").toLowerCase();
      if (!runsOn.includes("macos")) continue;
      expect(
        runsOn,
        `release.yml jobs.${jobId} should use Apple Silicon macOS runner, not flaky macos-26-intel`,
      ).not.toContain("macos-26-intel");
      for (const [index, step] of (job.steps ?? []).entries()) {
        const script = step.run;
        if (!script) continue;
        // Detect `set -u` / `set -eu` / `set -euo pipefail` in macOS /bin/bash 3.2 steps.
        if (!/\bset\s+-[A-Za-z]*u\b/.test(script)) continue;
        for (const match of script.matchAll(/\b([A-Za-z_]\w*)=\(\s*\)/g)) {
          const arr = match[1];
          if (!arr) continue;
          const unguarded = new RegExp(
            `(?<!\\$\\{${arr}\\[@\\]\\+)"\\$\\{${arr}\\[[@*]\\]\\}"`,
          );
          expect(
            script,
            `release.yml jobs.${jobId}.steps[${index}] (${step.name ?? "unnamed"}) must guard empty array ${arr} for macOS Bash 3.2 set -u using \${${arr}[@]+"\${${arr}[@]}"}`,
          ).not.toMatch(unguarded);
        }
      }
    }

    // Native Apple Silicon darwin-arm64 build replaces the flaky 3-hop
    // build-helper -> Linux UDBZ -> macos-26-intel ULMO pipeline.
    expect(releaseYml.jobs["build-macos-window-share"]).toBeUndefined();
    expect(releaseYml.jobs["package-macos-dmg"]).toBeUndefined();
    expect(
      String(releaseYml.jobs.build?.["runs-on"] ?? "").toLowerCase(),
    ).toContain("macos-26");

    if (process.platform === "darwin" && existsSync("/bin/bash")) {
      const output = execFileSync(
        "/bin/bash",
        [
          "-c",
          'set -euo pipefail; sign_args=(); printf "empty:%d\\n" $#; set -- ${sign_args[@]+"${sign_args[@]}"}; printf "after-empty:%d\\n" $#; sign_args=(--rcodesign "/tmp/r c"); set -- ${sign_args[@]+"${sign_args[@]}"}; printf "after-filled:%d:%s:%s\\n" $# "$1" "$2"',
        ],
        { encoding: "utf8" },
      );
      expect(output).toContain("after-empty:0\n");
      expect(output).toContain("after-filled:2:--rcodesign:/tmp/r c\n");
    }
  });

  it("wires native darwin-arm64 ULMO uploads and all 24 release deliverables across upload/download steps", () => {
    const releaseYml = parseYaml(
      readFileSync(
        path.join(repoRoot, ".github/workflows/release.yml"),
        "utf8",
      ),
    ) as {
      jobs: Record<
        string,
        {
          steps?: Array<{
            name?: string;
            uses?: string;
            run?: string;
            with?: Record<string, string>;
          }>;
        }
      >;
    };
    const desktopBuildAction = parseYaml(
      readFileSync(
        path.join(repoRoot, ".github/actions/desktop-build/action.yml"),
        "utf8",
      ),
    ) as {
      runs: {
        steps: Array<{
          if?: string;
          uses?: string;
          with?: Record<string, string>;
        }>;
      };
    };

    // Native darwin-arm64 build uploads its final ULMO DMGs and archives directly
    // via desktop-build (no intermediate UDBZ artifact transfers).
    const darwinBuildStep = releaseYml.jobs.build?.steps?.find(
      (step) => step.uses === "./.github/actions/desktop-build",
    );
    expect(darwinBuildStep?.with?.["upload-artifacts"]).toBe("true");
    expect(darwinBuildStep?.with?.["docker-image"]).toBe("");

    // Extract the 24 expected deliverables from the `release` verification step.
    const releaseSteps = releaseYml.jobs.release?.steps ?? [];
    const verifyStep = releaseSteps.find(
      (step) => step.name === "Verify complete release artifact matrix",
    );
    expect(verifyStep?.run).toBeDefined();
    const arrayBlock = /expected=\(([\s\S]*?)\)/.exec(verifyStep?.run ?? "");
    expect(arrayBlock?.[1]).toBeTruthy();
    const expectedFiles = [...(arrayBlock?.[1] ?? "").matchAll(/"([^"]+)"/g)]
      .map((m) => m[1] ?? "")
      .map((name) => name.replaceAll("$v", "0.6.0"));
    expect(expectedFiles).toHaveLength(24);

    // Collect every raw artifact basename uploaded across release.yml jobs and
    // desktop-build/action.yml.
    const uploadedBasenames = new Set<string>();
    const normalizeArtifactPath = (rawPath: string) =>
      path.posix
        .basename(rawPath)
        .replaceAll("${{ env.DESKTOP_VERSION }}", "0.6.0")
        .replaceAll("${{ env.RELEASE_VERSION }}", "0.6.0");

    for (const [jobId, job] of Object.entries(releaseYml.jobs)) {
      if (jobId === "release") continue;
      for (const step of job.steps ?? []) {
        if (
          step.uses?.startsWith("actions/upload-artifact@") &&
          step.with?.path
        ) {
          uploadedBasenames.add(normalizeArtifactPath(step.with.path));
        }
      }
    }
    for (const step of desktopBuildAction.runs.steps) {
      if (
        !step.uses?.startsWith("actions/upload-artifact@") ||
        !step.with?.path
      ) {
        continue;
      }
      uploadedBasenames.add(normalizeArtifactPath(step.with.path));
    }

    // Confirm every expected deliverable is uploaded AND matched by a download step.
    const downloadMatchers = releaseSteps
      .filter((step) => step.uses?.startsWith("actions/download-artifact@"))
      .map((step) => {
        if (step.with?.name) {
          const exact = step.with.name.replaceAll(
            "${{ needs.prepare.outputs.version }}",
            "0.6.0",
          );
          return (file: string) => file === exact;
        }
        const pattern = (step.with?.pattern ?? "").replaceAll(
          "${{ needs.prepare.outputs.version }}",
          "0.6.0",
        );
        const regex = new RegExp(
          `^${pattern.replaceAll(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
        );
        return (file: string) => regex.test(file);
      });

    for (const file of expectedFiles) {
      expect(
        uploadedBasenames.has(file),
        `Expected deliverable ${file} must be uploaded by an upstream release job`,
      ).toBe(true);
      expect(
        downloadMatchers.some((matches) => matches(file)),
        `Expected deliverable ${file} must be downloaded by the release job`,
      ).toBe(true);
    }
  });
});
