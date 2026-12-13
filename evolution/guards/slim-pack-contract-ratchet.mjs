#!/usr/bin/env node
// Pure Node.js Slim / optional capability pack vs runtime precondition ratchet.
// Prevents packaging-vs-runtime drift classes (#1044, #1048, #1049, #1062) where
// assets stripped from Slim builds trigger fatal daemon/service hard-fails.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_BASELINE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "ratchet-baselines.json",
);

const DISTRIBUTION_TARGETS = ["darwin-arm64", "linux-x64", "win32-x64"];

function stripCommentsPreserveLines(source, { allowBacktickRaw = false } = {}) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (allowBacktickRaw && ch === "`") {
      out += ch;
      i += 1;
      while (i < n) {
        out += source[i];
        if (source[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < n) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function extractBalancedBlock(source, openIdx, openChar, closeChar) {
  let depth = 0;
  let inQuote = null;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuote) {
      if (inQuote === "`") {
        if (ch === "`") inQuote = null;
      } else if (ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

function extractGoFunctionBody(strippedSource, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sigRe = new RegExp(
    `^func\\s+(?:\\([^)]*\\)\\s*)?${escaped}\\s*\\(`,
    "m",
  );
  const match = sigRe.exec(strippedSource);
  if (!match) return null;

  let braceStart = -1;
  let parenDepth = 0;
  for (let i = match.index; i < strippedSource.length; i += 1) {
    const ch = strippedSource[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      braceStart = i;
      break;
    }
  }
  if (braceStart === -1) return null;
  return extractBalancedBlock(strippedSource, braceStart, "{", "}");
}

function extractJsFunctionBody(strippedSource, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sigRe = new RegExp(`(?:async\\s+)?function\\s+${escaped}\\s*\\(`, "m");
  const match = sigRe.exec(strippedSource);
  if (!match) return null;
  const openParen = strippedSource.indexOf("(", match.index);
  const paramBlock =
    openParen >= 0
      ? extractBalancedBlock(strippedSource, openParen, "(", ")")
      : null;
  const searchFrom = paramBlock ? openParen + paramBlock.length : match.index;
  const openBrace = strippedSource.indexOf("{", searchFrom);
  if (openBrace < 0) return null;
  return extractBalancedBlock(strippedSource, openBrace, "{", "}");
}

function extractStringLiterals(fragment) {
  return [...fragment.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

function walkSourceFiles(absDir, repoRoot, exts, out = []) {
  if (!fs.existsSync(absDir)) return out;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(absPath, repoRoot, exts, out);
    } else if (
      exts.some((ext) => entry.name.endsWith(ext)) &&
      !/\.(?:test|spec|tear)\.[cm]?[jt]sx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".d.mts")
    ) {
      const relPath = path
        .relative(repoRoot, absPath)
        .split(path.sep)
        .join("/");
      out.push({ absPath, relPath });
    }
  }
  return out;
}

/**
 * Parses `apps/desktop/scripts/optional-packs-catalog.mjs` statically without
 * executing module code so both live checks and isolated temp fixtures stay
 * deterministic and cache-free.
 */
export function parseOptionalPacksCatalog(source) {
  const stripped = stripCommentsPreserveLines(source);

  const profilesMatch = stripped.match(
    /export\s+const\s+PACKAGE_PROFILES\s*=\s*(?:Object\.freeze\s*\(\s*)?(\[[\s\S]*?\])/,
  );
  const profiles = profilesMatch ? extractStringLiterals(profilesMatch[1]) : [];

  const idsMatch = stripped.match(
    /export\s+const\s+OPTIONAL_PACK_IDS\s*=\s*(?:Object\.freeze\s*\(\s*)?(\[[\s\S]*?\])/,
  );
  const packIds = idsMatch ? extractStringLiterals(idsMatch[1]) : [];

  const catalogAnchor = stripped.match(
    /export\s+const\s+OPTIONAL_PACK_CATALOG\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/,
  );
  const catalog = {};
  if (catalogAnchor) {
    const braceIdx = stripped.indexOf("{", catalogAnchor.index);
    const catalogBlock = extractBalancedBlock(stripped, braceIdx, "{", "}");
    if (catalogBlock) {
      const inner = catalogBlock.slice(1, -1);
      const entryRe =
        /(?:["']([a-z0-9-]+)["']|\b([a-z0-9_]+))\s*:\s*(?:Object\.freeze\s*\(\s*)?\{/g;
      let match = entryRe.exec(inner);
      while (match !== null) {
        const key = match[1] ?? match[2];
        const entryOpen = inner.indexOf("{", match.index);
        const entryBlock = extractBalancedBlock(inner, entryOpen, "{", "}");
        if (entryBlock) {
          const idMatch = entryBlock.match(/\bid\s*:\s*["']([^"']+)["']/);
          const reqMatch = entryBlock.match(/\brequired\s*:\s*(true|false)/);
          const extractMatch = entryBlock.match(
            /\bextractTo\s*:\s*["']([^"']+)["']/,
          );
          const platformsMatch = entryBlock.match(
            /\bplatforms\s*:\s*(?:Object\.freeze\s*\(\s*)?(\[[\s\S]*?\])/,
          );
          catalog[key] = {
            id: idMatch ? idMatch[1] : null,
            required: reqMatch ? reqMatch[1] === "true" : null,
            extractTo: extractMatch ? extractMatch[1] : null,
            platforms: platformsMatch
              ? extractStringLiterals(platformsMatch[1])
              : [],
          };
          entryRe.lastIndex = entryOpen + entryBlock.length;
        }
        match = entryRe.exec(inner);
      }
    }
  }

  return { profiles, packIds, catalog };
}

/**
 * Parses `VOICE_OPTIONAL_PACK_PATTERNS` regex literals from
 * `apps/desktop/scripts/build-native-runtime.mjs`.
 */
export function parseVoiceOptionalPackPatterns(source) {
  const stripped = stripCommentsPreserveLines(source);
  const anchor = stripped.match(
    /export\s+const\s+VOICE_OPTIONAL_PACK_PATTERNS\s*=\s*\[/,
  );
  if (!anchor) return [];
  const openBracket = stripped.indexOf("[", anchor.index);
  const arrayBlock = extractBalancedBlock(stripped, openBracket, "[", "]");
  if (!arrayBlock) return [];
  const patterns = [];
  const regexRe = /\/((?:\\.|[^/\\\n])+)\/([gimsuy]*)/g;
  let match = regexRe.exec(arrayBlock);
  while (match !== null) {
    patterns.push(new RegExp(match[1], match[2]));
    match = regexRe.exec(arrayBlock);
  }
  return patterns;
}

function checkCatalogAndDistributionParity(repoRoot, baseline, violations) {
  const catalogRel = "apps/desktop/scripts/optional-packs-catalog.mjs";
  const catalogAbs = path.join(repoRoot, catalogRel);
  if (!fs.existsSync(catalogAbs)) {
    violations.push(
      `[slim-pack-runtime-parity] Missing single source of truth: ${catalogRel}`,
    );
    return null;
  }

  const parsed = parseOptionalPacksCatalog(fs.readFileSync(catalogAbs, "utf8"));
  for (const requiredProfile of ["slim", "offline-full"]) {
    if (!parsed.profiles.includes(requiredProfile)) {
      violations.push(
        `[slim-pack-runtime-parity] ${catalogRel} PACKAGE_PROFILES must include "${requiredProfile}".`,
      );
    }
  }

  if (parsed.packIds.length === 0) {
    violations.push(
      `[slim-pack-runtime-parity] ${catalogRel} exported zero OPTIONAL_PACK_IDS.`,
    );
    return parsed;
  }

  const catalogKeys = Object.keys(parsed.catalog).sort();
  const sortedPackIds = [...parsed.packIds].sort();
  if (JSON.stringify(catalogKeys) !== JSON.stringify(sortedPackIds)) {
    violations.push(
      `[slim-pack-runtime-parity] ${catalogRel} OPTIONAL_PACK_IDS (${sortedPackIds.join(", ")}) diverge from OPTIONAL_PACK_CATALOG keys (${catalogKeys.join(", ")}).`,
    );
  }

  for (const packId of sortedPackIds) {
    const entry = parsed.catalog[packId];
    if (!entry) continue;
    if (entry.id !== packId) {
      violations.push(
        `[slim-pack-runtime-parity] ${catalogRel} catalog entry "${packId}" has mismatched id "${entry.id}".`,
      );
    }
    if (entry.required !== false) {
      violations.push(
        `[slim-pack-runtime-parity] ${catalogRel} optional pack "${packId}" must declare required: false.`,
      );
    }
    if (!entry.extractTo) {
      violations.push(
        `[slim-pack-runtime-parity] ${catalogRel} optional pack "${packId}" is missing extractTo.`,
      );
    }
  }

  // Verify shared TypeScript union parity.
  const apiRel = "apps/desktop/src/shared/optional-packs-api.ts";
  const apiAbs = path.join(repoRoot, apiRel);
  if (!fs.existsSync(apiAbs)) {
    violations.push(
      `[slim-pack-runtime-parity] Missing TypeScript pack contract: ${apiRel}`,
    );
  } else {
    const apiStripped = stripCommentsPreserveLines(
      fs.readFileSync(apiAbs, "utf8"),
    );
    const unionMatch = apiStripped.match(
      /export\s+type\s+OptionalPackId\s*=([\s\S]*?);/,
    );
    const unionIds = unionMatch
      ? extractStringLiterals(unionMatch[1]).sort()
      : [];
    if (JSON.stringify(unionIds) !== JSON.stringify(sortedPackIds)) {
      violations.push(
        `[slim-pack-runtime-parity] ${apiRel} OptionalPackId union (${unionIds.join(", ")}) diverges from ${catalogRel} (${sortedPackIds.join(", ")}).`,
      );
    }
  }

  // Verify every distribution manifest aligns with catalog + Slim exclusion.
  for (const target of DISTRIBUTION_TARGETS) {
    const distRel = `apps/desktop/distribution/${target}.json`;
    const distAbs = path.join(repoRoot, distRel);
    if (!fs.existsSync(distAbs)) {
      violations.push(
        `[slim-pack-runtime-parity] Missing distribution manifest: ${distRel}`,
      );
      continue;
    }
    let distJson;
    try {
      distJson = JSON.parse(fs.readFileSync(distAbs, "utf8"));
    } catch (error) {
      violations.push(
        `[slim-pack-runtime-parity] Invalid JSON in ${distRel}: ${error.message}`,
      );
      continue;
    }
    const opt = distJson.optionalPacks;
    if (!opt || typeof opt !== "object") {
      violations.push(
        `[slim-pack-runtime-parity] ${distRel} is missing optionalPacks declaration.`,
      );
      continue;
    }
    if (opt.profiles?.slim?.bundleOptionalPacks !== false) {
      violations.push(
        `[slim-pack-runtime-parity] ${distRel} slim profile must keep bundleOptionalPacks: false.`,
      );
    }
    if (opt.profiles?.["offline-full"]?.bundleOptionalPacks !== true) {
      violations.push(
        `[slim-pack-runtime-parity] ${distRel} offline-full profile must keep bundleOptionalPacks: true.`,
      );
    }

    const expectedForTarget = sortedPackIds.filter((id) =>
      (parsed.catalog[id]?.platforms ?? []).includes(target),
    );
    const declaredPacks = Array.isArray(opt.packs) ? opt.packs : [];
    const declaredIds = declaredPacks.map((p) => p.id).sort();
    if (
      JSON.stringify(declaredIds) !==
      JSON.stringify([...expectedForTarget].sort())
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${distRel} optionalPacks.packs (${declaredIds.join(", ")}) diverges from catalog platforms for ${target} (${expectedForTarget.join(", ")}).`,
      );
    }
    for (const pack of declaredPacks) {
      const meta = parsed.catalog[pack.id];
      if (!meta) continue;
      if (pack.required !== false) {
        violations.push(
          `[slim-pack-runtime-parity] ${distRel} optional pack "${pack.id}" must keep required: false.`,
        );
      }
      if (pack.extractTo !== meta.extractTo) {
        violations.push(
          `[slim-pack-runtime-parity] ${distRel} optional pack "${pack.id}" extractTo "${pack.extractTo}" mismatches catalog "${meta.extractTo}".`,
        );
      }
    }
  }

  // Require every catalog optional pack to have a registered runtime guard.
  const registeredPacks = new Set(baseline.slim_optional_packs ?? []);
  for (const packId of sortedPackIds) {
    if (!registeredPacks.has(packId) || !PACK_VERIFIERS[packId]) {
      violations.push(
        `[slim-pack-runtime-parity] Optional pack "${packId}" is declared in ${catalogRel} without a registered runtime graceful-degradation contract in evolution/guards/slim-pack-contract-ratchet.mjs and ratchet-baselines.json. Verify Slim startup & operation degradation before adding a new optional pack (#1048).`,
      );
    }
  }

  return parsed;
}

function checkVoicePackRuntimeContract(repoRoot, violations) {
  const nativeRuntimeRel = "apps/desktop/scripts/build-native-runtime.mjs";
  const nativeRuntimeAbs = path.join(repoRoot, nativeRuntimeRel);
  const probeRel = "apps/node-services/src/voice/runtime-probe.ts";
  const probeAbs = path.join(repoRoot, probeRel);
  const serviceRel = "apps/node-services/src/voice/service.ts";
  const serviceAbs = path.join(repoRoot, serviceRel);

  for (const [rel, abs] of [
    [nativeRuntimeRel, nativeRuntimeAbs],
    [probeRel, probeAbs],
    [serviceRel, serviceAbs],
  ]) {
    if (!fs.existsSync(abs)) {
      violations.push(
        `[slim-pack-runtime-parity] Missing required voice Slim contract file: ${rel}`,
      );
    }
  }
  if (!fs.existsSync(nativeRuntimeAbs))
    return { voicePatterns: 0, coreFilesScanned: 0 };

  const patterns = parseVoiceOptionalPackPatterns(
    fs.readFileSync(nativeRuntimeAbs, "utf8"),
  );
  if (patterns.length === 0) {
    violations.push(
      `[slim-pack-runtime-parity] Could not parse VOICE_OPTIONAL_PACK_PATTERNS from ${nativeRuntimeRel}.`,
    );
  }

  // Scan core apps/node-services/src/** for unguarded static imports of Slim-stripped packages.
  const nodeServicesSrcDir = path.join(repoRoot, "apps/node-services/src");
  const sourceFiles = walkSourceFiles(nodeServicesSrcDir, repoRoot, [
    ".ts",
    ".mts",
    ".js",
    ".mjs",
  ]);
  const staticImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^;\n]*?\bfrom\s+)?["']([^"']+)["']/g;
  const staticRequireRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

  for (const file of sourceFiles) {
    const stripped = stripCommentsPreserveLines(
      fs.readFileSync(file.absPath, "utf8"),
    );
    for (const re of [staticImportRe, staticRequireRe]) {
      re.lastIndex = 0;
      let match = re.exec(stripped);
      while (match !== null) {
        const spec = match[1];
        if (patterns.some((pat) => pat.test(spec))) {
          violations.push(
            `[slim-pack-runtime-parity] ${file.relPath} statically imports Slim-stripped voice pack dependency "${spec}". Gate optional voice pack dependencies behind runtime-probe / lazy resolution so Slim installs do not crash on boot (#1049).`,
          );
        }
        match = re.exec(stripped);
      }
    }
  }

  if (fs.existsSync(probeAbs)) {
    const probeStripped = stripCommentsPreserveLines(
      fs.readFileSync(probeAbs, "utf8"),
    );
    for (const token of [
      '"ERR_MODULE_NOT_FOUND"',
      '"MODULE_NOT_FOUND"',
      "nonRetryableVoiceWorkerErrorCode",
      "resolveVoiceRuntime",
    ]) {
      if (!probeStripped.includes(token)) {
        violations.push(
          `[slim-pack-runtime-parity] ${probeRel} must retain ${token} to classify absent optional voice runtime cleanly (#1049 / #1054).`,
        );
      }
    }
  }

  if (fs.existsSync(serviceAbs)) {
    const serviceStripped = stripCommentsPreserveLines(
      fs.readFileSync(serviceAbs, "utf8"),
    );
    for (const [label, regex] of [
      ["pre-flight probeRuntime() check", /\bprobeRuntime\s*\(/],
      ["dormant fallback enterDormant()", /\benterDormant\s*\(/],
      [
        "non-retryable module error halt",
        /\bnonRetryableVoiceWorkerErrorCode\s*\(/,
      ],
    ]) {
      if (!regex.test(serviceStripped)) {
        violations.push(
          `[slim-pack-runtime-parity] ${serviceRel} is missing ${label} required for Slim dormant degradation (#1049 / #1054).`,
        );
      }
    }
  }

  return {
    voicePatterns: patterns.length,
    coreFilesScanned: sourceFiles.length,
  };
}

function checkComputerUsePackRuntimeContract(repoRoot, violations) {
  const bundlerRel = "apps/computer/scripts/bundle-computer-tools.mjs";
  const installRel =
    "apps/computer/local-daemon/internal/linger/localtools/installation.go";
  const managerRel =
    "apps/computer/local-daemon/internal/linger/localtools/manager.go";
  const optionalPackRel =
    "apps/computer/local-daemon/internal/linger/localtools/optional_pack.go";
  const uiRuntimeRel =
    "apps/computer/local-daemon/internal/linger/localtools/ui_runtime.go";
  const mainRel =
    "apps/computer/local-daemon/cmd/linger-computer-daemon/main.go";

  for (const rel of [
    bundlerRel,
    installRel,
    managerRel,
    optionalPackRel,
    uiRuntimeRel,
    mainRel,
  ]) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      violations.push(
        `[slim-pack-runtime-parity] Missing required computer-use Slim contract file: ${rel} (#1048).`,
      );
    }
  }

  // 1. Packaging core retention (#1044): jiti must stay in Pi core, never optional computer-use.
  const bundlerAbs = path.join(repoRoot, bundlerRel);
  if (fs.existsSync(bundlerAbs)) {
    const bundlerStripped = stripCommentsPreserveLines(
      fs.readFileSync(bundlerAbs, "utf8"),
    );
    const coreMatch = bundlerStripped.match(
      /const\s+piCoreExternalRuntimePackages\s*=\s*(\[[\s\S]*?\])/,
    );
    const corePkgs = coreMatch ? extractStringLiterals(coreMatch[1]) : [];
    if (!corePkgs.includes("jiti")) {
      violations.push(
        `[slim-pack-runtime-parity] ${bundlerRel} piCoreExternalRuntimePackages must keep "jiti" so bundled Pi --extension loading works in Slim mode (#1044).`,
      );
    }
    const optMatch = bundlerStripped.match(
      /export\s+const\s+COMPUTER_USE_OPTIONAL_PACKAGES\s*=\s*(?:Object\.freeze\s*\(\s*)?(\[[\s\S]*?\])/,
    );
    const optPkgs = optMatch ? extractStringLiterals(optMatch[1]) : [];
    if (optPkgs.includes("jiti")) {
      violations.push(
        `[slim-pack-runtime-parity] ${bundlerRel} COMPUTER_USE_OPTIONAL_PACKAGES must NOT include "jiti" (#1044).`,
      );
    }
  }

  // 2. installation.go: Slim manifest must not require Playwright or QuickJS in requiredEntries.
  const installAbs = path.join(repoRoot, installRel);
  if (fs.existsSync(installAbs)) {
    const installStripped = stripCommentsPreserveLines(
      fs.readFileSync(installAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    const installedBody = extractGoFunctionBody(installStripped, "Installed");
    if (
      !installedBody ||
      !/if\s+!isSlim\s*\{[\s\S]*?manifest\.Playwright[\s\S]*?quickJSAssets/.test(
        installedBody,
      )
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${installRel} Installed() must gate manifest.Playwright and quickJSAssets behind "if !isSlim" so Slim tool manifests load cleanly (#1048).`,
      );
    }
  }

  // 3. optional_pack.go: HasManagedBrowserTools() and ErrManagedBrowserToolsNotInstalled.
  const optionalPackAbs = path.join(repoRoot, optionalPackRel);
  if (fs.existsSync(optionalPackAbs)) {
    const optStripped = stripCommentsPreserveLines(
      fs.readFileSync(optionalPackAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    if (!optStripped.includes("ErrManagedBrowserToolsNotInstalled")) {
      violations.push(
        `[slim-pack-runtime-parity] ${optionalPackRel} must export ErrManagedBrowserToolsNotInstalled (#1048 / #1059).`,
      );
    }
    const hasToolsBody = extractGoFunctionBody(
      optStripped,
      "HasManagedBrowserTools",
    );
    if (
      !hasToolsBody ||
      !/(?:isRegularFile|os\.Stat)\s*\(\s*m\.options\.PlaywrightEntry\s*\)/.test(
        hasToolsBody,
      )
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${optionalPackRel} HasManagedBrowserTools() must verify PlaywrightEntry exists on disk (#1048 / #1059).`,
      );
    }
  }

  // 4. manager.go: Bind() and Prewarm() must gracefully skip absent browser tools (#1048 / #1059).
  const managerAbs = path.join(repoRoot, managerRel);
  if (fs.existsSync(managerAbs)) {
    const mgrStripped = stripCommentsPreserveLines(
      fs.readFileSync(managerAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    const bindBody = extractGoFunctionBody(mgrStripped, "Bind");
    if (!bindBody) {
      violations.push(
        `[slim-pack-runtime-parity] Could not locate Manager.Bind in ${managerRel} (#1048).`,
      );
    } else {
      if (
        /if\s+[^{]*!filepath\.IsAbs\(\s*m\.options\.PlaywrightEntry\s*\)[^{]*\{[\s\S]*?return\s+errors\.New\(/.test(
          bindBody,
        ) ||
        bindBody.includes("managed browser tools are not installed")
      ) {
        violations.push(
          `[slim-pack-runtime-parity] ${managerRel} Manager.Bind() hard-fails operations when PlaywrightEntry is absent. Gracefully skip browser/computer tool registration on Slim installs instead of aborting normal chats (#1048 / #1059).`,
        );
      }
      if (
        !/if\s+!m\.HasManagedBrowserTools\(\)\s*\{[\s\S]*?return\s+nil\b/.test(
          bindBody,
        )
      ) {
        violations.push(
          `[slim-pack-runtime-parity] ${managerRel} Manager.Bind() must check "if !m.HasManagedBrowserTools()" and return nil cleanly on Slim installs (#1048 / #1059).`,
        );
      }
      if (
        !/errors\.Is\(\s*err\s*,\s*ErrManagedBrowserToolsNotInstalled\s*\)/.test(
          bindBody,
        )
      ) {
        violations.push(
          `[slim-pack-runtime-parity] ${managerRel} Manager.Bind() must handle ErrManagedBrowserToolsNotInstalled from toolCatalog without failing the operation (#1048 / #1059).`,
        );
      }
    }

    const prewarmBody = extractGoFunctionBody(mgrStripped, "Prewarm");
    if (
      !prewarmBody ||
      !/if\s+(?:!m\.HasManagedBrowserTools\(\)|[^{]*!filepath\.IsAbs\(\s*m\.options\.PlaywrightEntry\s*\))\s*\{[\s\S]*?\breturn\b/.test(
        prewarmBody,
      )
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${managerRel} Manager.Prewarm() must return early when managed browser tools are absent (#1048 / #1059).`,
      );
    }
  }

  // 5. ui_runtime.go: BindUI() must be a no-op when Bind() skipped endpoints.
  const uiRuntimeAbs = path.join(repoRoot, uiRuntimeRel);
  if (fs.existsSync(uiRuntimeAbs)) {
    const uiStripped = stripCommentsPreserveLines(
      fs.readFileSync(uiRuntimeAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    const bindUIBody = extractGoFunctionBody(uiStripped, "BindUI");
    if (
      !bindUIBody ||
      !/if\s+len\(\s*endpoints\s*\)\s*==\s*0\s*\{[\s\S]*?return\s+nil\b/.test(
        bindUIBody,
      )
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${uiRuntimeRel} Manager.BindUI() must return nil when len(endpoints) == 0 so Slim installs skip QuickJS UI runtime cleanly (#1048 / #1059).`,
      );
    }
  }

  // 6. main.go: gate ToolGuide injection on toolManager.HasManagedBrowserTools().
  const mainAbs = path.join(repoRoot, mainRel);
  if (fs.existsSync(mainAbs)) {
    const mainStripped = stripCommentsPreserveLines(
      fs.readFileSync(mainAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    if (
      !/if\s+toolManager\.HasManagedBrowserTools\(\)\s*\{[\s\S]*?resolver\.ToolGuide\s*=/.test(
        mainStripped,
      )
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${mainRel} must gate resolver.ToolGuide injection on toolManager.HasManagedBrowserTools() so Slim agents are not instructed to call absent browser/UI tools (#1048 / #1059).`,
      );
    }
  }

  return { verified: true };
}

function checkWindowsShellPackRuntimeContract(repoRoot, violations) {
  const winShellRel =
    "apps/computer/local-daemon/internal/linger/localtools/windows_shell.go";
  const installRel =
    "apps/computer/local-daemon/internal/linger/localtools/installation.go";

  for (const rel of [winShellRel, installRel]) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      violations.push(
        `[slim-pack-runtime-parity] Missing required windows-shell Slim contract file: ${rel}`,
      );
    }
  }

  const winShellAbs = path.join(repoRoot, winShellRel);
  if (fs.existsSync(winShellAbs)) {
    const stripped = stripCommentsPreserveLines(
      fs.readFileSync(winShellAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    if (!/WindowsShellOptionalPackID\s*=\s*"windows-shell"/.test(stripped)) {
      violations.push(
        `[slim-pack-runtime-parity] ${winShellRel} must define WindowsShellOptionalPackID = "windows-shell".`,
      );
    }
    const probeBody = extractGoFunctionBody(
      stripped,
      "probeWindowsShellWithStat",
    );
    if (
      !probeBody ||
      !probeBody.includes("NeedsOptionalShellPack") ||
      !probeBody.includes("WindowsShellOptionalPackID")
    ) {
      violations.push(
        `[slim-pack-runtime-parity] ${winShellRel} probeWindowsShellWithStat() must report NeedsOptionalShellPack with WindowsShellOptionalPackID instead of failing when bundled shells are absent.`,
      );
    }
  }

  const installAbs = path.join(repoRoot, installRel);
  if (fs.existsSync(installAbs)) {
    const stripped = stripCommentsPreserveLines(
      fs.readFileSync(installAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    const resolveGitBody = extractGoFunctionBody(
      stripped,
      "resolveWindowsGitBashWithStat",
    );
    if (!resolveGitBody || !resolveGitBody.includes("isSlimProfile")) {
      violations.push(
        `[slim-pack-runtime-parity] ${installRel} resolveWindowsGitBashWithStat() must check isSlimProfile() for host-first fallback on Slim installs.`,
      );
    }
  }

  return { verified: true };
}

/**
 * Checks production Desktop + Daemon optional-pack installation & discovery
 * wiring (#1062) using monotonic legacy-debt tracking so existing debt cannot
 * grow while PR #1062 remains green and triggers ratchet-down once resolved.
 */
function checkOptionalPackProductionWiring(
  repoRoot,
  packIds,
  baseline,
  violations,
  ratchetDownCandidates,
) {
  const allowedLegacy = new Set(baseline.slim_pack_wiring_legacy_gaps ?? []);
  const observedGaps = [];

  // 1. Desktop production code must wire loadManifest or setVerifiedManifest.
  const desktopMainDir = path.join(repoRoot, "apps/desktop/src/main");
  const desktopFiles = walkSourceFiles(desktopMainDir, repoRoot, [
    ".ts",
    ".mts",
    ".js",
    ".mjs",
  ]);
  let hasProductionManifestWiring = false;
  for (const file of desktopFiles) {
    if (file.relPath === "apps/desktop/src/main/optional-packs/manager.ts") {
      continue;
    }
    const stripped = stripCommentsPreserveLines(
      fs.readFileSync(file.absPath, "utf8"),
    );
    if (
      /\bloadManifest\b/.test(stripped) ||
      /\.setVerifiedManifest\s*\(/.test(stripped)
    ) {
      hasProductionManifestWiring = true;
      break;
    }
  }
  if (!hasProductionManifestWiring) {
    observedGaps.push("desktop.optional_packs_manifest_loader_missing");
  }

  // 2. Desktop host.ts detectBundledPackDirs() should detect every optional pack.
  const hostRel = "apps/desktop/src/main/optional-packs/host.ts";
  const hostAbs = path.join(repoRoot, hostRel);
  if (fs.existsSync(hostAbs)) {
    const hostStripped = stripCommentsPreserveLines(
      fs.readFileSync(hostAbs, "utf8"),
    );
    const detectBody = extractJsFunctionBody(
      hostStripped,
      "detectBundledPackDirs",
    );
    if (detectBody) {
      for (const packId of packIds) {
        const escaped = packId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const isIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(packId);
        const packRefRe = isIdent
          ? new RegExp(
              `(?:["']${escaped}["']|\\.${escaped}\\b|\\b${escaped}\\s*:)`,
            )
          : new RegExp(`["']${escaped}["']`);
        if (!packRefRe.test(detectBody)) {
          observedGaps.push(`desktop.bundled_pack_detection_missing:${packId}`);
        }
      }
    }
  }

  // 3. Daemon optional pack discovery: either Desktop forwards LINGER_OPTIONAL_PACKS_DIR
  //    or localtools.OptionalPacksDirectory() falls back to a default packs directory.
  const indexRel = "apps/desktop/src/main/index.ts";
  const indexAbs = path.join(repoRoot, indexRel);
  const winShellRel =
    "apps/computer/local-daemon/internal/linger/localtools/windows_shell.go";
  const winShellAbs = path.join(repoRoot, winShellRel);

  let desktopForwardsPacksDir = false;
  if (fs.existsSync(indexAbs)) {
    const indexStripped = stripCommentsPreserveLines(
      fs.readFileSync(indexAbs, "utf8"),
    );
    const daemonEnvBody = extractJsFunctionBody(indexStripped, "daemonEnv");
    if (daemonEnvBody && daemonEnvBody.includes("LINGER_OPTIONAL_PACKS_DIR")) {
      desktopForwardsPacksDir = true;
    }
  }

  let daemonHasFallbackPacksDir = false;
  if (fs.existsSync(winShellAbs)) {
    const winStripped = stripCommentsPreserveLines(
      fs.readFileSync(winShellAbs, "utf8"),
      { allowBacktickRaw: true },
    );
    const optDirBody = extractGoFunctionBody(
      winStripped,
      "OptionalPacksDirectory",
    );
    if (
      optDirBody &&
      /(?:optional-packs|extensions|UserHomeDir|LINGER_HOME)/.test(optDirBody)
    ) {
      daemonHasFallbackPacksDir = true;
    }
  }

  if (!desktopForwardsPacksDir && !daemonHasFallbackPacksDir) {
    observedGaps.push("daemon.optional_packs_dir_unwired");
  }

  const unexpectedGaps = observedGaps.filter((gap) => !allowedLegacy.has(gap));
  for (const gap of unexpectedGaps) {
    violations.push(
      `[slim-pack-runtime-parity] Unlisted optional-pack production wiring gap "${gap}". Wire manifest loading, bundled pack detection, and daemon LINGER_OPTIONAL_PACKS_DIR/fallback before shipping (#1062).`,
    );
  }

  const retiredLegacy = [...allowedLegacy].filter(
    (gap) => !observedGaps.includes(gap),
  );
  if (retiredLegacy.length > 0) {
    ratchetDownCandidates.push({
      guard: "slim-pack-runtime-parity",
      file: "slim_pack_wiring_legacy_gaps",
      baseline: [...allowedLegacy].sort(),
      actual: [...observedGaps].sort(),
    });
  }

  return {
    observedGaps: [...observedGaps].sort(),
    retiredLegacy: [...retiredLegacy].sort(),
  };
}

const PACK_VERIFIERS = {
  voice: checkVoicePackRuntimeContract,
  "computer-use": checkComputerUsePackRuntimeContract,
  "windows-shell": checkWindowsShellPackRuntimeContract,
};

function loadDefaultBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

/**
 * Guard 8 (#1048 / #1049 / #1044 / #1062): Enforces Slim / optional capability
 * pack declarations stay aligned with runtime graceful-degradation contracts.
 */
export function checkSlimPackRuntimeParity(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadDefaultBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];

  const catalog = checkCatalogAndDistributionParity(
    repoRoot,
    baseline,
    violations,
  );
  const packIds = catalog?.packIds ? [...catalog.packIds].sort() : [];

  const packResults = {};
  for (const packId of packIds) {
    const verifier = PACK_VERIFIERS[packId];
    if (verifier) {
      packResults[packId] = verifier(repoRoot, violations);
    }
  }

  const wiring = checkOptionalPackProductionWiring(
    repoRoot,
    packIds,
    baseline,
    violations,
    ratchetDownCandidates,
  );

  return {
    id: "slim-pack-runtime-parity",
    ok: violations.length === 0,
    measured: {
      profiles: catalog?.profiles ?? [],
      optionalPacks: packIds,
      distributionTargets: DISTRIBUTION_TARGETS,
      packResults,
      wiringGaps: wiring.observedGaps,
    },
    violations,
    ratchetDownCandidates,
  };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const result = checkSlimPackRuntimeParity();

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${result.ok ? "PASS" : "FAIL"} ${result.id} (${result.measured.optionalPacks.join(", ")})\n`,
    );
    if (result.ratchetDownCandidates.length > 0) {
      process.stdout.write(
        `\nRatchet-down candidates (${result.ratchetDownCandidates.length}):\n`,
      );
      for (const candidate of result.ratchetDownCandidates) {
        process.stdout.write(
          `  * ${candidate.file}: baseline=${JSON.stringify(candidate.baseline)} -> actual=${JSON.stringify(candidate.actual)}\n`,
        );
      }
    }
    if (result.violations.length > 0) {
      process.stderr.write(
        `\nSlim pack runtime parity violations (${result.violations.length}):\n`,
      );
      for (const violation of result.violations) {
        process.stderr.write(`  - ${violation}\n`);
      }
    }
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
