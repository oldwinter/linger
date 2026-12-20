#!/usr/bin/env node
/**
 * Verifies an assembled LingerX release before publishing or completing a
 * `dry_run=true` release pass.
 *
 * Supports both:
 * - Plan A split-tag layout (`--main-dir` + `--packs-dir` + `--packs-tag`):
 *     * Main release (`vX.Y.Z`) holds <= 10 assets (6 core binaries +
 *       manifest.json + manifest.json.sig + changelog.json + SHA256SUMS.txt)
 *       and excludes optional packs, offline-full installers, web installers,
 *       .tar.zst core archives, and Android voice pack files.
 *     * Companion prerelease (`packs-vX.Y.Z`, never matching `^v\d+\.\d+\.0$`)
 *       holds the 18 auxiliary deliverables + its own isolated SHA256SUMS.txt.
 *     * Schema 2 `manifest.json` keeps `packages` strictly on `vX.Y.Z` assets
 *       (omitting `*-zst` so shipped v0.6.0-v0.8.0 auto-updaters never 404)
 *       while `components[]` points macOS/Linux `.tar.zst` core + optional packs
 *       to `download/packs-vX.Y.Z/...` and Windows portable zip to `download/vX.Y.Z/...`.
 *     * Per-tag `SHA256SUMS.txt` isolation, Ed25519 signature verification,
 *       <= 10 MB Web Installer size gate, and release notes contract checks.
 * - Legacy single-directory layout (`--dir`) for backward-compatible callers.
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findReleaseEntry } from "./changelog.mjs";

const scriptsCiDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptsCiDir, "../..");

export const WEB_INSTALLER_MAX_BYTES = 10_000_000;
export const MAX_MAIN_RELEASE_ASSETS = 10;

export const REQUIRED_MANIFEST_PACKAGE_KEYS = Object.freeze([
  "darwin-arm64",
  "darwin-arm64-zst",
  "linux-x64",
  "linux-x64-zst",
  "win32-x64",
  "win32-x64-archive",
]);

export const REQUIRED_PLAN_A_MANIFEST_PACKAGE_KEYS = Object.freeze([
  "darwin-arm64",
  "linux-x64",
  "win32-x64",
  "win32-x64-archive",
]);

export const FORBIDDEN_PLAN_A_MANIFEST_PACKAGE_KEYS = Object.freeze([
  "darwin-arm64-zst",
  "linux-x64-zst",
]);

export const EXPECTED_COMPONENT_TARGETS = Object.freeze({
  core: ["darwin-arm64", "linux-x64", "win32-x64"],
  voice: ["darwin-arm64", "linux-x64", "win32-x64"],
  "computer-use": ["darwin-arm64", "linux-x64", "win32-x64"],
  "windows-shell": ["win32-x64"],
});

export function expectedMainDeliverablesForVersion(version) {
  return [
    `LingerX-${version}-macos-arm64.dmg`,
    `LingerX-${version}-macos-arm64.app.tar.gz`,
    `LingerX-${version}-windows-x64-setup.exe`,
    `LingerX-${version}-windows-x64-portable.zip`,
    `LingerX-${version}-linux-x64.tar.gz`,
    `LingerX-${version}-android-arm64.apk`,
  ];
}

export function expectedPacksDeliverablesForVersion(version) {
  return [
    `LingerX-Installer-${version}-macos-arm64.dmg`,
    `LingerX-Installer-${version}-windows-x64.exe`,
    `LingerX-Installer-${version}-linux-x64`,
    `LingerX-${version}-macos-arm64-offline-full.dmg`,
    `LingerX-${version}-windows-x64-offline-full-setup.exe`,
    `LingerX-${version}-linux-x64-offline-full.tar.zst`,
    `LingerX-${version}-android-arm64-offline-full.apk`,
    `LingerX-${version}-optional-voice-darwin-arm64.tar.zst`,
    `LingerX-${version}-optional-voice-linux-x64.tar.zst`,
    `LingerX-${version}-optional-voice-win32-x64.tar.zst`,
    `LingerX-${version}-optional-computer-use-darwin-arm64.tar.zst`,
    `LingerX-${version}-optional-computer-use-linux-x64.tar.zst`,
    `LingerX-${version}-optional-computer-use-win32-x64.tar.zst`,
    `LingerX-${version}-optional-windows-shell-win32-x64.tar.zst`,
    `LingerX-${version}-macos-arm64.app.tar.zst`,
    `LingerX-${version}-linux-x64.tar.zst`,
    `LingerX-${version}-android-arm64-voice-pack.apk`,
    "voice-pack-manifest-arm64-v8a.json",
  ];
}

export function expectedDeliverablesForVersion(version) {
  return [
    ...expectedMainDeliverablesForVersion(version),
    ...expectedPacksDeliverablesForVersion(version),
  ];
}

export function expectedWebInstallersForVersion(version) {
  return [
    `LingerX-Installer-${version}-macos-arm64.dmg`,
    `LingerX-Installer-${version}-linux-x64`,
    `LingerX-Installer-${version}-windows-x64.exe`,
  ];
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function listRegularFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

function readBuiltInPublicKey(repoRoot) {
  const sourcePath = path.join(
    repoRoot,
    "apps/desktop/src/main/update-manifest.ts",
  );
  const source = readFileSync(sourcePath, "utf8");
  const match =
    /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(source);
  if (!match) {
    throw new Error(`UPDATE_PUBLIC_KEY not found in ${sourcePath}`);
  }
  return match[0];
}

function parseSha256Sums(sumsPath) {
  const map = new Map();
  const lines = readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS.txt line: ${line}`);
    }
    map.set(match[2], match[1]);
  }
  return map;
}

function verifyEd25519Signature({
  dir,
  manifestBytes,
  allowUnsignedDryRun,
  publicKeyPem,
  repoRoot,
}) {
  const sigPath = path.join(dir, "manifest.json.sig");
  const hasSig = existsSync(sigPath);
  if (hasSig) {
    const pem = (publicKeyPem ?? readBuiltInPublicKey(repoRoot)).trim();
    const sigRaw = readFileSync(sigPath, "utf8").trim();
    const sigBytes = Buffer.from(sigRaw, "base64");
    if (sigBytes.length !== 64) {
      throw new Error(
        `Invalid Ed25519 signature length in manifest.json.sig (${sigBytes.length} bytes)`,
      );
    }
    const ok = verify(null, manifestBytes, createPublicKey(pem), sigBytes);
    if (!ok) {
      throw new Error(
        "manifest.json.sig failed Ed25519 verification against UPDATE_PUBLIC_KEY",
      );
    }
    return { hasSig: true, signatureStatus: "verified" };
  }
  if (allowUnsignedDryRun) {
    return { hasSig: false, signatureStatus: "skipped-dry-run-no-key" };
  }
  throw new Error(
    `Missing manifest.json.sig in ${dir} (required unless --allow-unsigned-dry-run with --dry-run true)`,
  );
}

function verifyExactSha256Sums(dir, expectedFiles, label) {
  const sumsPath = path.join(dir, "SHA256SUMS.txt");
  if (!existsSync(sumsPath)) {
    throw new Error(`Missing ${label} SHA256SUMS.txt in ${dir}`);
  }
  const sums = parseSha256Sums(sumsPath);
  const expectedSet = new Set(expectedFiles);
  for (const file of expectedFiles) {
    const recorded = sums.get(file);
    if (!recorded) {
      throw new Error(`${label} SHA256SUMS.txt is missing entry for ${file}`);
    }
    const actual = sha256File(path.join(dir, file));
    if (recorded !== actual) {
      throw new Error(
        `${label} SHA256SUMS.txt digest mismatch for ${file}: expected ${recorded}, got ${actual}`,
      );
    }
  }
  for (const recordedFile of sums.keys()) {
    if (!expectedSet.has(recordedFile)) {
      throw new Error(
        `${label} SHA256SUMS.txt contains unexpected out-of-partition entry: ${recordedFile}`,
      );
    }
  }
  return sums;
}

function verifyReleaseNotesContract({
  notesFile,
  packsNotesFile,
  version,
  tag,
  packsTag,
}) {
  if (notesFile) {
    if (!existsSync(notesFile)) {
      throw new Error(`Main release notes file does not exist: ${notesFile}`);
    }
    const notes = readFileSync(notesFile, "utf8");
    if (!notes.trim()) {
      throw new Error(`Main release notes file is empty: ${notesFile}`);
    }
    const requiredMainRefs = [
      `/releases/download/${tag}/LingerX-${version}-macos-arm64.dmg`,
      `/releases/download/${tag}/LingerX-${version}-windows-x64-setup.exe`,
      `/releases/download/${tag}/LingerX-${version}-windows-x64-portable.zip`,
      `/releases/download/${tag}/LingerX-${version}-linux-x64.tar.gz`,
      `/releases/download/${tag}/LingerX-${version}-android-arm64.apk`,
      `/releases/download/${tag}/SHA256SUMS.txt`,
    ];
    for (const ref of requiredMainRefs) {
      if (!notes.includes(ref)) {
        throw new Error(`Main release notes missing required link: ${ref}`);
      }
    }
    if (packsTag) {
      const requiredPacksRefs = [
        `/releases/download/${packsTag}/LingerX-Installer-${version}-macos-arm64.dmg`,
        `/releases/download/${packsTag}/LingerX-Installer-${version}-windows-x64.exe`,
        `/releases/download/${packsTag}/LingerX-Installer-${version}-linux-x64`,
        `/releases/download/${packsTag}/LingerX-${version}-macos-arm64-offline-full.dmg`,
        `/releases/download/${packsTag}/LingerX-${version}-android-arm64-offline-full.apk`,
      ];
      for (const ref of requiredPacksRefs) {
        if (!notes.includes(ref)) {
          throw new Error(
            `Main release notes missing companion packs link: ${ref}`,
          );
        }
      }
    } else {
      const forbiddenSingleRefs = [
        {
          token: `/releases/download/packs-`,
          label: "companion packs download URL",
        },
        {
          token: `/releases/tag/packs-`,
          label: "companion packs release link",
        },
        { token: `LingerX-Installer-`, label: "retired Web Installer link" },
        {
          token: `-offline-full`,
          label: "retired offline-full installer link",
        },
      ];
      for (const { token, label } of forbiddenSingleRefs) {
        if (notes.includes(token)) {
          throw new Error(
            `Single-release notes must not reference ${label} (${token})`,
          );
        }
      }
    }
    if (
      !notes.includes("<details>") ||
      !notes.includes("English Release Notes")
    ) {
      throw new Error(
        "Main release notes must collapse English Release Notes in <details>",
      );
    }
    const forbiddenPatterns = [
      { re: /\b\d+\s+files?\s+changed\b/i, label: "git diff file counts" },
      { re: /\binsertions?\(\+\)/i, label: "git diff insertion stats" },
      { re: /\b\d{4}_[a-z0-9_]+\.sql\b/i, label: "raw SQL migration filename" },
    ];
    for (const { re, label } of forbiddenPatterns) {
      if (re.test(notes)) {
        throw new Error(
          `Main release notes must not include ${label} (matched ${re})`,
        );
      }
    }
  }
  if (packsNotesFile) {
    if (!existsSync(packsNotesFile)) {
      throw new Error(
        `Companion packs notes file does not exist: ${packsNotesFile}`,
      );
    }
    const packsNotes = readFileSync(packsNotesFile, "utf8");
    if (!packsNotes.trim()) {
      throw new Error(`Companion packs notes file is empty: ${packsNotesFile}`);
    }
    if (
      !packsNotes.includes(`/releases/tag/${tag}`) ||
      !packsNotes.includes(`/releases/download/${packsTag}/SHA256SUMS.txt`)
    ) {
      throw new Error(
        `Companion packs notes must link to main ${tag} and ${packsTag}/SHA256SUMS.txt`,
      );
    }
  }
}

function verifySingleMainReleaseAssembly({
  mainDir,
  version,
  tag,
  notesFile,
  dryRun,
  allowUnsignedDryRun,
  publicKeyPem,
  repoRoot,
}) {
  if (!mainDir || !existsSync(mainDir)) {
    throw new Error(`Main release directory does not exist: ${mainDir}`);
  }

  const expectedMainDeliverables = expectedMainDeliverablesForVersion(version);
  const mainStatsByName = new Map();
  const missingMain = [];
  for (const file of expectedMainDeliverables) {
    const full = path.join(mainDir, file);
    if (!existsSync(full) || statSync(full).size <= 0) {
      missingMain.push(file);
      continue;
    }
    mainStatsByName.set(file, {
      file,
      sizeBytes: statSync(full).size,
      sha256: sha256File(full),
    });
  }
  if (missingMain.length > 0) {
    throw new Error(
      `Main release directory missing deliverables (${missingMain.length}): ${missingMain.join(", ")}`,
    );
  }

  // Enforce strict <= 10 asset ceiling and zero auxiliary bloat on the single release.
  const mainFilesOnDisk = listRegularFiles(mainDir);
  const allowedMainFiles = new Set([
    ...expectedMainDeliverables,
    "manifest.json",
    "manifest.json.sig",
    "changelog.json",
    "SHA256SUMS.txt",
  ]);
  const forbiddenInMain = mainFilesOnDisk.filter(
    (name) =>
      !allowedMainFiles.has(name) ||
      name.includes("-optional-") ||
      name.includes("-offline-full") ||
      name.startsWith("LingerX-Installer-") ||
      name.endsWith(".tar.zst") ||
      name.includes("voice-pack"),
  );
  if (forbiddenInMain.length > 0) {
    throw new Error(
      `Main release (${tag}) contains forbidden auxiliary assets: ${forbiddenInMain.join(", ")}`,
    );
  }
  if (mainFilesOnDisk.length > MAX_MAIN_RELEASE_ASSETS) {
    throw new Error(
      `Main release (${tag}) exceeds <= ${MAX_MAIN_RELEASE_ASSETS} asset ceiling (${mainFilesOnDisk.length} files)`,
    );
  }

  const changelogPath = path.join(mainDir, "changelog.json");
  if (!existsSync(changelogPath)) {
    throw new Error(`Missing changelog.json in main release dir ${mainDir}`);
  }
  const changelogJson = JSON.parse(readFileSync(changelogPath, "utf8"));
  if (
    !changelogJson ||
    changelogJson.schema !== 1 ||
    !Array.isArray(changelogJson.releases)
  ) {
    throw new Error(`Invalid changelog.json in ${mainDir}`);
  }
  const isStableSemver = /^\d+\.\d+\.\d+$/.test(version);
  if (
    !dryRun &&
    isStableSemver &&
    !findReleaseEntry(changelogJson, version, { allowBaseVersion: false })
  ) {
    throw new Error(
      `changelog.json in ${mainDir} is missing an entry for stable release ${version}`,
    );
  }

  const manifestPath = path.join(mainDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${mainDir}`);
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object" || manifest.schema !== 2) {
    throw new Error(
      `Expected manifest.json schema 2, got ${String(manifest?.schema)}`,
    );
  }
  if (manifest.version !== version) {
    throw new Error(
      `manifest.json version ${String(manifest.version)} does not match expected ${version}`,
    );
  }

  const packages = manifest.packages ?? {};
  for (const forbiddenKey of FORBIDDEN_PLAN_A_MANIFEST_PACKAGE_KEYS) {
    if (Object.hasOwn(packages, forbiddenKey)) {
      throw new Error(
        `Single-release manifest.json must omit packages["${forbiddenKey}"] because .tar.zst archives are not published on ${tag}`,
      );
    }
  }
  for (const key of REQUIRED_PLAN_A_MANIFEST_PACKAGE_KEYS) {
    const pkg = packages[key];
    if (!pkg || typeof pkg !== "object") {
      throw new Error(`manifest.json missing required packages["${key}"]`);
    }
    const stat = mainStatsByName.get(pkg.file);
    if (!stat) {
      throw new Error(
        `manifest.json packages["${key}"].file (${pkg.file}) must exist in main release (${tag})`,
      );
    }
    if (pkg.size !== stat.sizeBytes || pkg.sha256 !== stat.sha256) {
      throw new Error(
        `manifest.json packages["${key}"] digest/size mismatch for ${pkg.file}`,
      );
    }
  }

  if (Array.isArray(manifest.components) && manifest.components.length > 0) {
    throw new Error(
      `Single-release manifest.json must not declare optional components[] (found: ${manifest.components.map((c) => c?.id).join(", ")})`,
    );
  }

  const { hasSig, signatureStatus } = verifyEd25519Signature({
    dir: mainDir,
    manifestBytes,
    allowUnsignedDryRun,
    publicKeyPem,
    repoRoot,
  });

  const mainSumFiles = [
    ...expectedMainDeliverables,
    "manifest.json",
    ...(hasSig ? ["manifest.json.sig"] : []),
    "changelog.json",
  ];
  const mainSums = verifyExactSha256Sums(
    mainDir,
    mainSumFiles,
    `Main (${tag})`,
  );

  verifyReleaseNotesContract({
    notesFile,
    packsNotesFile: undefined,
    version,
    tag,
    packsTag: null,
  });

  const deliverables = expectedMainDeliverables.map((f) =>
    mainStatsByName.get(f),
  );

  return {
    ok: true,
    layout: "single",
    version,
    tag,
    dryRun,
    deliverableCount: deliverables.length,
    mainAssetCount: mainFilesOnDisk.length,
    mainAssets: mainFilesOnDisk,
    manifestSchema: manifest.schema,
    manifestPackageKeys: Object.keys(packages).sort(),
    componentIds: [],
    signatureStatus,
    sha256SumsEntries: mainSums.size,
    webInstallers: [],
    deliverables,
  };
}

function verifySplitReleaseAssembly({
  mainDir,
  packsDir,
  version,
  tag,
  packsTag,
  notesFile,
  packsNotesFile,
  dryRun,
  allowUnsignedDryRun,
  publicKeyPem,
  repoRoot,
  maxWebInstallerBytes,
}) {
  if (!mainDir || !existsSync(mainDir)) {
    throw new Error(`Main release directory does not exist: ${mainDir}`);
  }
  if (!packsDir || !existsSync(packsDir)) {
    throw new Error(`Packs release directory does not exist: ${packsDir}`);
  }
  const expectedPacksTag = `packs-${tag}`;
  if (packsTag !== expectedPacksTag) {
    throw new Error(
      `Companion packs tag (${packsTag}) must equal ${expectedPacksTag}`,
    );
  }
  if (/^v\d+\.\d+\.0$/.test(packsTag)) {
    throw new Error(
      `Companion packs tag (${packsTag}) must not match minor-release webhook pattern ^v\\d+\\.\\d+\\.0$`,
    );
  }

  const expectedMainDeliverables = expectedMainDeliverablesForVersion(version);
  const expectedPacksDeliverables =
    expectedPacksDeliverablesForVersion(version);

  const mainStatsByName = new Map();
  const missingMain = [];
  for (const file of expectedMainDeliverables) {
    const full = path.join(mainDir, file);
    if (!existsSync(full) || statSync(full).size <= 0) {
      missingMain.push(file);
      continue;
    }
    mainStatsByName.set(file, {
      file,
      sizeBytes: statSync(full).size,
      sha256: sha256File(full),
    });
  }
  if (missingMain.length > 0) {
    throw new Error(
      `Main release directory missing deliverables (${missingMain.length}): ${missingMain.join(", ")}`,
    );
  }

  const packsStatsByName = new Map();
  const missingPacks = [];
  for (const file of expectedPacksDeliverables) {
    const full = path.join(packsDir, file);
    if (!existsSync(full) || statSync(full).size <= 0) {
      missingPacks.push(file);
      continue;
    }
    packsStatsByName.set(file, {
      file,
      sizeBytes: statSync(full).size,
      sha256: sha256File(full),
    });
  }
  if (missingPacks.length > 0) {
    throw new Error(
      `Packs release directory missing deliverables (${missingPacks.length}): ${missingPacks.join(", ")}`,
    );
  }

  // Enforce strict Plan A partition isolation and <= 10 asset ceiling on main release.
  const mainFilesOnDisk = listRegularFiles(mainDir);
  const allowedMainFiles = new Set([
    ...expectedMainDeliverables,
    "manifest.json",
    "manifest.json.sig",
    "changelog.json",
    "SHA256SUMS.txt",
  ]);
  const forbiddenInMain = mainFilesOnDisk.filter(
    (name) =>
      !allowedMainFiles.has(name) ||
      name.includes("-optional-") ||
      name.includes("-offline-full") ||
      name.startsWith("LingerX-Installer-") ||
      name.endsWith(".tar.zst") ||
      name.includes("voice-pack"),
  );
  if (forbiddenInMain.length > 0) {
    throw new Error(
      `Main release (${tag}) contains forbidden auxiliary assets: ${forbiddenInMain.join(", ")}`,
    );
  }
  if (mainFilesOnDisk.length > MAX_MAIN_RELEASE_ASSETS) {
    throw new Error(
      `Main release (${tag}) exceeds <= ${MAX_MAIN_RELEASE_ASSETS} asset ceiling (${mainFilesOnDisk.length} files)`,
    );
  }

  const packsFilesOnDisk = listRegularFiles(packsDir);
  const allowedPacksFiles = new Set([
    ...expectedPacksDeliverables,
    "SHA256SUMS.txt",
  ]);
  const unexpectedInPacks = packsFilesOnDisk.filter(
    (name) => !allowedPacksFiles.has(name),
  );
  if (unexpectedInPacks.length > 0) {
    throw new Error(
      `Companion packs release (${packsTag}) contains unexpected files: ${unexpectedInPacks.join(", ")}`,
    );
  }

  // Verify <= 10 MB Web Installer hard gate on all 3 installers in packsDir.
  const webInstallerChecks = [];
  for (const file of expectedWebInstallersForVersion(version)) {
    const stat = packsStatsByName.get(file);
    if (!stat) {
      throw new Error(`Missing Web Installer deliverable in packsDir: ${file}`);
    }
    if (stat.sizeBytes > maxWebInstallerBytes) {
      throw new Error(
        `Web Installer ${file} exceeds ${maxWebInstallerBytes} byte ceiling (${stat.sizeBytes} bytes)`,
      );
    }
    webInstallerChecks.push({
      file,
      sizeBytes: stat.sizeBytes,
      maxBytes: maxWebInstallerBytes,
      passed: true,
    });
  }

  // Verify Android voice pack manifest references the split APK inside packsDir.
  const voiceManifestPath = path.join(
    packsDir,
    "voice-pack-manifest-arm64-v8a.json",
  );
  const voiceManifest = JSON.parse(readFileSync(voiceManifestPath, "utf8"));
  const expectedVoiceApk = `LingerX-${version}-android-arm64-voice-pack.apk`;
  if (voiceManifest?.apk_filename !== expectedVoiceApk) {
    throw new Error(
      `voice-pack-manifest-arm64-v8a.json apk_filename (${String(voiceManifest?.apk_filename)}) must equal ${expectedVoiceApk}`,
    );
  }

  // Verify Schema 1 changelog.json on main release when present (required in Plan A).
  const changelogPath = path.join(mainDir, "changelog.json");
  if (!existsSync(changelogPath)) {
    throw new Error(`Missing changelog.json in main release dir ${mainDir}`);
  }
  const changelogJson = JSON.parse(readFileSync(changelogPath, "utf8"));
  if (
    !changelogJson ||
    changelogJson.schema !== 1 ||
    !Array.isArray(changelogJson.releases)
  ) {
    throw new Error(`Invalid changelog.json in ${mainDir}`);
  }
  const isStableSemver = /^\d+\.\d+\.\d+$/.test(version);
  if (
    !dryRun &&
    isStableSemver &&
    !findReleaseEntry(changelogJson, version, { allowBaseVersion: false })
  ) {
    throw new Error(
      `changelog.json in ${mainDir} is missing an entry for stable release ${version}`,
    );
  }

  // Verify manifest.json Schema 2 + Plan A cross-tag & legacy backward compatibility.
  const manifestPath = path.join(mainDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${mainDir}`);
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object" || manifest.schema !== 2) {
    throw new Error(
      `Expected manifest.json schema 2, got ${String(manifest?.schema)}`,
    );
  }
  if (manifest.version !== version) {
    throw new Error(
      `manifest.json version ${String(manifest.version)} does not match expected ${version}`,
    );
  }

  const packages = manifest.packages ?? {};
  for (const forbiddenKey of FORBIDDEN_PLAN_A_MANIFEST_PACKAGE_KEYS) {
    if (Object.hasOwn(packages, forbiddenKey)) {
      throw new Error(
        `Plan A manifest.json must omit packages["${forbiddenKey}"] so shipped v0.6.0-v0.8.0 auto-updaters never 404 on ${tag}`,
      );
    }
  }
  for (const key of REQUIRED_PLAN_A_MANIFEST_PACKAGE_KEYS) {
    const pkg = packages[key];
    if (!pkg || typeof pkg !== "object") {
      throw new Error(`manifest.json missing required packages["${key}"]`);
    }
    const stat = mainStatsByName.get(pkg.file);
    if (!stat) {
      throw new Error(
        `manifest.json packages["${key}"].file (${pkg.file}) must exist in main release (${tag})`,
      );
    }
    if (pkg.size !== stat.sizeBytes || pkg.sha256 !== stat.sha256) {
      throw new Error(
        `manifest.json packages["${key}"] digest/size mismatch for ${pkg.file}`,
      );
    }
  }

  const components = Array.isArray(manifest.components)
    ? manifest.components
    : [];
  const componentById = new Map(components.map((comp) => [comp.id, comp]));
  for (const [compId, expectedTargets] of Object.entries(
    EXPECTED_COMPONENT_TARGETS,
  )) {
    const comp = componentById.get(compId);
    if (!comp) {
      throw new Error(`manifest.json missing components[] entry "${compId}"`);
    }
    const targets = comp.targets ?? {};
    for (const target of expectedTargets) {
      const spec = targets[target];
      if (!spec || typeof spec !== "object") {
        throw new Error(
          `manifest.json components["${compId}"] missing target "${target}"`,
        );
      }
      const isMainAsset = compId === "core" && target === "win32-x64";
      const expectedTag = isMainAsset ? tag : packsTag;
      const expectedPrefix = `download/${expectedTag}/`;
      if (
        typeof spec.url !== "string" ||
        !spec.url.startsWith(expectedPrefix)
      ) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"].url (${String(spec.url)}) must start with ${expectedPrefix}`,
        );
      }
      const fileName = spec.url.slice(expectedPrefix.length);
      const stat = isMainAsset
        ? mainStatsByName.get(fileName)
        : packsStatsByName.get(fileName);
      if (!stat) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"] references missing file ${fileName} in ${expectedTag}`,
        );
      }
      if (spec.sizeBytes !== stat.sizeBytes || spec.sha256 !== stat.sha256) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"] digest/size mismatch for ${fileName}`,
        );
      }
    }
  }

  const { hasSig, signatureStatus } = verifyEd25519Signature({
    dir: mainDir,
    manifestBytes,
    allowUnsignedDryRun,
    publicKeyPem,
    repoRoot,
  });

  const mainSumFiles = [
    ...expectedMainDeliverables,
    "manifest.json",
    ...(hasSig ? ["manifest.json.sig"] : []),
    "changelog.json",
  ];
  const mainSums = verifyExactSha256Sums(
    mainDir,
    mainSumFiles,
    `Main (${tag})`,
  );
  const packsSums = verifyExactSha256Sums(
    packsDir,
    expectedPacksDeliverables,
    `Packs (${packsTag})`,
  );

  verifyReleaseNotesContract({
    notesFile,
    packsNotesFile,
    version,
    tag,
    packsTag,
  });

  const deliverables = [
    ...expectedMainDeliverables.map((f) => mainStatsByName.get(f)),
    ...expectedPacksDeliverables.map((f) => packsStatsByName.get(f)),
  ];

  return {
    ok: true,
    layout: "split",
    version,
    tag,
    packsTag,
    dryRun,
    deliverableCount: deliverables.length,
    mainAssetCount: mainFilesOnDisk.length,
    packsAssetCount: packsFilesOnDisk.length,
    mainAssets: mainFilesOnDisk,
    packsAssets: packsFilesOnDisk,
    manifestSchema: manifest.schema,
    manifestPackageKeys: Object.keys(packages).sort(),
    componentIds: components.map((c) => c.id),
    signatureStatus,
    sha256SumsEntries: mainSums.size,
    packsSha256SumsEntries: packsSums.size,
    webInstallers: webInstallerChecks,
    deliverables,
  };
}

export function verifyReleaseAssembly({
  dir,
  mainDir,
  packsDir,
  version,
  tag = `v${version}`,
  packsTag = packsDir ? `packs-${tag}` : "",
  notesFile,
  packsNotesFile,
  dryRun = false,
  allowUnsignedDryRun = false,
  publicKeyPem,
  repoRoot = defaultRepoRoot,
  maxWebInstallerBytes = WEB_INSTALLER_MAX_BYTES,
}) {
  if (!version) {
    throw new Error("version is required");
  }
  if (allowUnsignedDryRun && !dryRun) {
    throw new Error(
      "--allow-unsigned-dry-run is permitted only when --dry-run true",
    );
  }
  if (mainDir && !packsDir) {
    return verifySingleMainReleaseAssembly({
      mainDir,
      version,
      tag,
      notesFile,
      dryRun,
      allowUnsignedDryRun,
      publicKeyPem,
      repoRoot,
    });
  }
  if (mainDir || packsDir) {
    return verifySplitReleaseAssembly({
      mainDir,
      packsDir,
      version,
      tag,
      packsTag: packsTag || `packs-${tag}`,
      notesFile,
      packsNotesFile,
      dryRun,
      allowUnsignedDryRun,
      publicKeyPem,
      repoRoot,
      maxWebInstallerBytes,
    });
  }

  if (!dir || !existsSync(dir)) {
    throw new Error(`Release directory does not exist: ${dir}`);
  }

  const expectedFiles = expectedDeliverablesForVersion(version);
  const deliverableStats = [];
  const missing = [];
  for (const file of expectedFiles) {
    const full = path.join(dir, file);
    if (!existsSync(full) || statSync(full).size <= 0) {
      missing.push(file);
      continue;
    }
    deliverableStats.push({
      file,
      sizeBytes: statSync(full).size,
      sha256: sha256File(full),
    });
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing or empty release deliverables (${missing.length}): ${missing.join(", ")}`,
    );
  }

  const fileStatsByName = new Map(
    deliverableStats.map((entry) => [entry.file, entry]),
  );

  // Enforce the <= 10 MB hard gate on all 3 Web Installer deliverables.
  const webInstallerChecks = [];
  for (const file of expectedWebInstallersForVersion(version)) {
    const stat = fileStatsByName.get(file);
    if (!stat) {
      throw new Error(`Missing Web Installer deliverable: ${file}`);
    }
    if (stat.sizeBytes > maxWebInstallerBytes) {
      throw new Error(
        `Web Installer ${file} exceeds ${maxWebInstallerBytes} byte ceiling (${stat.sizeBytes} bytes)`,
      );
    }
    webInstallerChecks.push({
      file,
      sizeBytes: stat.sizeBytes,
      maxBytes: maxWebInstallerBytes,
      passed: true,
    });
  }

  // Verify manifest.json Schema 2 + zst + components[] parity.
  const manifestPath = path.join(dir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${dir}`);
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (!manifest || typeof manifest !== "object" || manifest.schema !== 2) {
    throw new Error(
      `Expected manifest.json schema 2, got ${String(manifest?.schema)}`,
    );
  }
  if (manifest.version !== version) {
    throw new Error(
      `manifest.json version ${String(manifest.version)} does not match expected ${version}`,
    );
  }

  const packages = manifest.packages ?? {};
  for (const key of REQUIRED_MANIFEST_PACKAGE_KEYS) {
    const pkg = packages[key];
    if (!pkg || typeof pkg !== "object") {
      throw new Error(`manifest.json missing required packages["${key}"]`);
    }
    const stat = fileStatsByName.get(pkg.file);
    if (!stat) {
      throw new Error(
        `manifest.json packages["${key}"].file (${pkg.file}) is not in the 24 expected deliverables`,
      );
    }
    if (pkg.size !== stat.sizeBytes || pkg.sha256 !== stat.sha256) {
      throw new Error(
        `manifest.json packages["${key}"] digest/size mismatch for ${pkg.file}`,
      );
    }
  }

  const components = Array.isArray(manifest.components)
    ? manifest.components
    : [];
  const componentById = new Map(components.map((comp) => [comp.id, comp]));
  for (const [compId, expectedTargets] of Object.entries(
    EXPECTED_COMPONENT_TARGETS,
  )) {
    const comp = componentById.get(compId);
    if (!comp) {
      throw new Error(`manifest.json missing components[] entry "${compId}"`);
    }
    const targets = comp.targets ?? {};
    for (const target of expectedTargets) {
      const spec = targets[target];
      if (!spec || typeof spec !== "object") {
        throw new Error(
          `manifest.json components["${compId}"] missing target "${target}"`,
        );
      }
      const expectedPrefix = `download/${tag}/`;
      if (
        typeof spec.url !== "string" ||
        !spec.url.startsWith(expectedPrefix)
      ) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"].url (${String(spec.url)}) must start with ${expectedPrefix}`,
        );
      }
      const fileName = spec.url.slice(expectedPrefix.length);
      const stat = fileStatsByName.get(fileName);
      if (!stat) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"] references unknown deliverable ${fileName}`,
        );
      }
      if (spec.sizeBytes !== stat.sizeBytes || spec.sha256 !== stat.sha256) {
        throw new Error(
          `manifest.json components["${compId}"].targets["${target}"] digest/size mismatch for ${fileName}`,
        );
      }
    }
  }

  const { hasSig, signatureStatus } = verifyEd25519Signature({
    dir,
    manifestBytes,
    allowUnsignedDryRun,
    publicKeyPem,
    repoRoot,
  });

  // Verify SHA256SUMS.txt covers every deliverable + manifest (+ sig when present).
  const sumsPath = path.join(dir, "SHA256SUMS.txt");
  if (!existsSync(sumsPath)) {
    throw new Error(`Missing SHA256SUMS.txt in ${dir}`);
  }
  const sums = parseSha256Sums(sumsPath);
  const expectedSumFiles = [
    ...expectedFiles,
    "manifest.json",
    ...(hasSig ? ["manifest.json.sig"] : []),
  ];
  for (const file of expectedSumFiles) {
    const recorded = sums.get(file);
    if (!recorded) {
      throw new Error(`SHA256SUMS.txt is missing entry for ${file}`);
    }
    const actual = sha256File(path.join(dir, file));
    if (recorded !== actual) {
      throw new Error(
        `SHA256SUMS.txt digest mismatch for ${file}: expected ${recorded}, got ${actual}`,
      );
    }
  }

  return {
    ok: true,
    layout: "single",
    version,
    tag,
    dryRun,
    deliverableCount: expectedFiles.length,
    manifestSchema: manifest.schema,
    manifestPackageKeys: Object.keys(packages).sort(),
    componentIds: components.map((c) => c.id),
    signatureStatus,
    sha256SumsEntries: sums.size,
    webInstallers: webInstallerChecks,
    deliverables: deliverableStats,
  };
}

export function formatVerificationMarkdown(result) {
  const modeLabel = result.dryRun
    ? "Dry-Run (No Release / No Tag / No Channel Mutation)"
    : "Production Release";
  const expectedDeliverableTotal =
    result.layout === "single" && typeof result.mainAssetCount === "number"
      ? 6
      : 24;
  const lines = [
    `## LingerX Release Assembly Verification (${result.tag})`,
    "",
    `- **Mode**: ${modeLabel}`,
    `- **Version**: \`${result.version}\` (\`${result.tag}\`${result.packsTag ? ` + \`${result.packsTag}\`` : ""})`,
    `- **Deliverables verified**: ${result.deliverableCount}/${expectedDeliverableTotal} present and non-empty`,
    ...(result.layout === "split"
      ? [
          `- **Main Release (\`${result.tag}\`) assets**: ${result.mainAssetCount}/${MAX_MAIN_RELEASE_ASSETS} max (\`SHA256SUMS.txt\`: ${result.sha256SumsEntries} entries)`,
          `- **Companion Packs (\`${result.packsTag}\`, prerelease) assets**: ${result.packsAssetCount} (\`SHA256SUMS.txt\`: ${result.packsSha256SumsEntries} entries)`,
        ]
      : typeof result.mainAssetCount === "number"
        ? [
            `- **Release (\`${result.tag}\`) assets**: ${result.mainAssetCount}/${MAX_MAIN_RELEASE_ASSETS} max (\`SHA256SUMS.txt\`: ${result.sha256SumsEntries} entries)`,
          ]
        : [
            `- **SHA256SUMS.txt**: ${result.sha256SumsEntries} verified entries`,
          ]),
    `- **Manifest**: Schema ${result.manifestSchema}, packages=[${result.manifestPackageKeys.join(", ")}]${result.componentIds.length > 0 ? `, components=[${result.componentIds.join(", ")}]` : ""}`,
    `- **Ed25519 signature**: \`${result.signatureStatus}\``,
    "",
  ];
  if (Array.isArray(result.webInstallers) && result.webInstallers.length > 0) {
    lines.push(
      "### Web Installer Size Gate (<= 10.00 MB)",
      "",
      "| Artifact | Bytes | MB | Status |",
      "| --- | ---: | ---: | --- |",
      ...result.webInstallers.map(
        (item) =>
          `| \`${item.file}\` | ${item.sizeBytes} | ${(item.sizeBytes / 1_000_000).toFixed(2)} | PASS |`,
      ),
      "",
    );
  }
  if (result.layout === "split" && Array.isArray(result.mainAssets)) {
    lines.push(
      `### Plan A Asset Partition (${result.tag} vs ${result.packsTag})`,
      "",
      `- **\`${result.tag}\` (${result.mainAssets.length} assets)**: ${result.mainAssets.map((f) => `\`${f}\``).join(", ")}`,
      `- **\`${result.packsTag}\` (${result.packsAssets.length} assets)**: ${result.packsAssets.map((f) => `\`${f}\``).join(", ")}`,
      "",
    );
  } else if (Array.isArray(result.mainAssets)) {
    lines.push(
      `### Release Assets (${result.tag})`,
      "",
      `- **\`${result.tag}\` (${result.mainAssets.length} assets)**: ${result.mainAssets.map((f) => `\`${f}\``).join(", ")}`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

export function parseCliArgs(argv) {
  const opts = {
    dir: "",
    mainDir: "",
    packsDir: "",
    version: "",
    tag: "",
    packsTag: "",
    notesFile: "",
    packsNotesFile: "",
    dryRun: false,
    allowUnsignedDryRun: false,
    summaryMd: "",
    summaryJson: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[i];
    };
    if (arg === "--dir") opts.dir = next();
    else if (arg === "--main-dir") opts.mainDir = next();
    else if (arg === "--packs-dir") opts.packsDir = next();
    else if (arg === "--version") opts.version = next();
    else if (arg === "--tag") opts.tag = next();
    else if (arg === "--packs-tag") opts.packsTag = next();
    else if (arg === "--notes-file") opts.notesFile = next();
    else if (arg === "--packs-notes-file") opts.packsNotesFile = next();
    else if (arg === "--dry-run") {
      const raw = next();
      if (raw !== "true" && raw !== "false") {
        throw new Error(`--dry-run must be true or false, got ${raw}`);
      }
      opts.dryRun = raw === "true";
    } else if (arg === "--require-signature") {
      opts.allowUnsignedDryRun = false;
    } else if (arg === "--allow-unsigned-dry-run") {
      opts.allowUnsignedDryRun = true;
    } else if (arg === "--summary-md") opts.summaryMd = next();
    else if (arg === "--summary-json") opts.summaryJson = next();
    else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const hasSplit = Boolean(opts.mainDir || opts.packsDir);
  if ((!opts.dir && !hasSplit) || !opts.version) {
    throw new Error(
      "Usage: verify-release-assembly.mjs (--dir <dir> | --main-dir <dir> --packs-dir <dir>) --version <ver> [--tag <tag>] [--packs-tag <tag>] [--notes-file <file>] [--packs-notes-file <file>] [--dry-run true|false] [--require-signature|--allow-unsigned-dry-run] [--summary-md <file>] [--summary-json <file>]",
    );
  }
  if (!opts.tag) opts.tag = `v${opts.version}`;
  if (!opts.packsTag && opts.packsDir) opts.packsTag = `packs-${opts.tag}`;
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = verifyReleaseAssembly({
    dir: opts.dir || undefined,
    mainDir: opts.mainDir || undefined,
    packsDir: opts.packsDir || undefined,
    version: opts.version,
    tag: opts.tag,
    packsTag: opts.packsTag,
    notesFile: opts.notesFile || undefined,
    packsNotesFile: opts.packsNotesFile || undefined,
    dryRun: opts.dryRun,
    allowUnsignedDryRun: opts.allowUnsignedDryRun,
  });
  const markdown = formatVerificationMarkdown(result);
  if (opts.summaryMd) {
    mkdirSync(path.dirname(path.resolve(opts.summaryMd)), { recursive: true });
    writeFileSync(opts.summaryMd, markdown, "utf8");
  }
  if (opts.summaryJson) {
    mkdirSync(path.dirname(path.resolve(opts.summaryJson)), {
      recursive: true,
    });
    writeFileSync(
      opts.summaryJson,
      `${JSON.stringify(result, null, 2)}\n`,
      "utf8",
    );
  }
  process.stdout.write(
    `verify-release-assembly: OK (${result.tag}${result.packsTag ? `+${result.packsTag}` : ""}, deliverables=${result.deliverableCount}, signature=${result.signatureStatus}, sums=${result.sha256SumsEntries})\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
