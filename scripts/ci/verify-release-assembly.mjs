#!/usr/bin/env node
/**
 * Verifies an assembled LingerX release directory (`release/`) before publishing
 * or completing a `dry_run=true` release pass:
 *   - Exact 24-deliverable presence and non-zero size
 *   - Hard <= 10 MB (10,000,000 bytes) web installer ceiling
 *   - Schema 2 `manifest.json` with required legacy + zst + portable package keys
 *   - `components[]` parity (`core`, `voice`, `computer-use`, `windows-shell`)
 *   - Byte size and SHA-256 parity between `manifest.json`, `SHA256SUMS.txt`, and files on disk
 *   - Ed25519 signature verification against built-in UPDATE_PUBLIC_KEY when signed
 *     (or explicit unsigned dry-run contract verification when `--allow-unsigned-dry-run` is set)
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsCiDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptsCiDir, "../..");

export const WEB_INSTALLER_MAX_BYTES = 10_000_000;

export const REQUIRED_MANIFEST_PACKAGE_KEYS = Object.freeze([
  "darwin-arm64",
  "darwin-arm64-zst",
  "linux-x64",
  "linux-x64-zst",
  "win32-x64",
  "win32-x64-archive",
]);

export const EXPECTED_COMPONENT_TARGETS = Object.freeze({
  core: ["darwin-arm64", "linux-x64", "win32-x64"],
  voice: ["darwin-arm64", "linux-x64", "win32-x64"],
  "computer-use": ["darwin-arm64", "linux-x64", "win32-x64"],
  "windows-shell": ["win32-x64"],
});

export function expectedDeliverablesForVersion(version) {
  return [
    `LingerX-${version}-macos-arm64.dmg`,
    `LingerX-${version}-macos-arm64-offline-full.dmg`,
    `LingerX-${version}-macos-arm64.app.tar.zst`,
    `LingerX-${version}-macos-arm64.app.tar.gz`,
    `LingerX-${version}-optional-voice-darwin-arm64.tar.zst`,
    `LingerX-${version}-optional-computer-use-darwin-arm64.tar.zst`,
    `LingerX-${version}-linux-x64.tar.zst`,
    `LingerX-${version}-linux-x64.tar.gz`,
    `LingerX-${version}-linux-x64-offline-full.tar.zst`,
    `LingerX-${version}-optional-voice-linux-x64.tar.zst`,
    `LingerX-${version}-optional-computer-use-linux-x64.tar.zst`,
    `LingerX-${version}-windows-x64-setup.exe`,
    `LingerX-${version}-windows-x64-portable.zip`,
    `LingerX-${version}-windows-x64-offline-full-setup.exe`,
    `LingerX-${version}-optional-voice-win32-x64.tar.zst`,
    `LingerX-${version}-optional-computer-use-win32-x64.tar.zst`,
    `LingerX-${version}-optional-windows-shell-win32-x64.tar.zst`,
    `LingerX-Installer-${version}-macos-arm64.dmg`,
    `LingerX-Installer-${version}-linux-x64`,
    `LingerX-Installer-${version}-windows-x64.exe`,
    `LingerX-${version}-android-arm64.apk`,
    `LingerX-${version}-android-arm64-voice-pack.apk`,
    "voice-pack-manifest-arm64-v8a.json",
    `LingerX-${version}-android-arm64-offline-full.apk`,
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

export function verifyReleaseAssembly({
  dir,
  version,
  tag = `v${version}`,
  dryRun = false,
  allowUnsignedDryRun = false,
  publicKeyPem,
  repoRoot = defaultRepoRoot,
  maxWebInstallerBytes = WEB_INSTALLER_MAX_BYTES,
}) {
  if (!dir || !existsSync(dir)) {
    throw new Error(`Release directory does not exist: ${dir}`);
  }
  if (!version) {
    throw new Error("version is required");
  }
  if (allowUnsignedDryRun && !dryRun) {
    throw new Error(
      "--allow-unsigned-dry-run is permitted only when --dry-run true",
    );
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

  // Verify Ed25519 signature (or explicit dry-run unsigned status).
  const sigPath = path.join(dir, "manifest.json.sig");
  const hasSig = existsSync(sigPath);
  let signatureStatus = "verified";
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
  } else if (allowUnsignedDryRun) {
    signatureStatus = "skipped-dry-run-no-key";
  } else {
    throw new Error(
      `Missing manifest.json.sig in ${dir} (required unless --allow-unsigned-dry-run with --dry-run true)`,
    );
  }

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
  const lines = [
    `## LingerX Release Assembly Verification (${result.tag})`,
    "",
    `- **Mode**: ${modeLabel}`,
    `- **Version**: \`${result.version}\` (\`${result.tag}\`)`,
    `- **Deliverables verified**: ${result.deliverableCount}/24 present and non-empty`,
    `- **Manifest**: Schema ${result.manifestSchema}, packages=[${result.manifestPackageKeys.join(", ")}], components=[${result.componentIds.join(", ")}]`,
    `- **Ed25519 signature**: \`${result.signatureStatus}\``,
    `- **SHA256SUMS.txt**: ${result.sha256SumsEntries} verified entries`,
    "",
    "### Web Installer Size Gate (<= 10.00 MB)",
    "",
    "| Artifact | Bytes | MB | Status |",
    "| --- | ---: | ---: | --- |",
    ...result.webInstallers.map(
      (item) =>
        `| \`${item.file}\` | ${item.sizeBytes} | ${(item.sizeBytes / 1_000_000).toFixed(2)} | PASS |`,
    ),
    "",
  ];
  return `${lines.join("\n")}\n`;
}

export function parseCliArgs(argv) {
  const opts = {
    dir: "",
    version: "",
    tag: "",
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
    else if (arg === "--version") opts.version = next();
    else if (arg === "--tag") opts.tag = next();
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
  if (!opts.dir || !opts.version) {
    throw new Error(
      "Usage: verify-release-assembly.mjs --dir <dir> --version <ver> [--tag <tag>] [--dry-run true|false] [--require-signature|--allow-unsigned-dry-run] [--summary-md <file>] [--summary-json <file>]",
    );
  }
  if (!opts.tag) opts.tag = `v${opts.version}`;
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = verifyReleaseAssembly({
    dir: opts.dir,
    version: opts.version,
    tag: opts.tag,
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
    `verify-release-assembly: OK (${result.tag}, deliverables=${result.deliverableCount}, signature=${result.signatureStatus}, sums=${result.sha256SumsEntries})\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
