#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for C9-4 production hygiene:
//   1. production-example-test-stubs: bans hardcoded ".example.test" fake host
//      or URL stubs across non-generated production source files (apps/,
//      packages/, mobile/) while avoiding false positives on email-redaction
//      suffix allowlists ("@example.test"). Locked at zero legacy debt after
//      #2277 removed browser-selection-watch-panel.tsx's demo stub.
//   2. web-localstorage-entity-allowlist: enforces a two-layer allowlist
//      (production files split into UI preferences vs legacy business-entity
//      stores, plus literal storage key/prefix allowlist covering
//      ACCOUNT_PREFERENCE_KEY_PREFIXES and direct localStorage keys) so new
//      business entities cannot silently escape into browser-only localStorage.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  REPO_ROOT_DEFAULT,
  stripCommentsByExtension,
  walkProductionSourceFiles,
} from "./surface-budget-guard.mjs";
import { stripCStyleComments } from "./wave2-push-watermark-recovery-ratchet.mjs";
import { loadGuardBaseline } from "./wave4-static-analysis-helpers.mjs";

export const STUB_GUARD_ID = "production-example-test-stubs";
export const STORAGE_GUARD_ID = "web-localstorage-entity-allowlist";

export const LOCAL_PREFERENCE_KEYS_FILE =
  "apps/web/src/lib/local-preference-keys.ts";
export const WEB_SRC_ROOT = "apps/web/src";

// Matches any non-email ".example.test" or bare "example.test" host/URL stub
// (such as "https://status.example.test/overview", "https://example.test", or
// "api.example.test") without matching email redaction filters like
// strings.HasSuffix(lower, "@example.test").
const EXAMPLE_TEST_STUB_RE = /(?<!@)\bexample\.test\b/gi;

const WEB_SOURCE_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx"]);
const WEB_SKIP_DIRS = new Set([
  "__fixtures__",
  "__mocks__",
  "__tests__",
  "dist",
  "fixtures",
  "node_modules",
  "test",
  "tests",
]);
const WEB_TEST_FILE_RE =
  /(?:\.(?:bench|d|fixture|mock|spec|stories|test)\.[^.]+)$/i;

const DIRECT_LOCALSTORAGE_KEY_RE =
  /\b(?:localStorage|storage)\.(?:getItem|setItem|removeItem)\s*\(\s*["']([^"'\n]+)["']/g;
const TEMPLATE_LOCALSTORAGE_KEY_RE =
  /\b(?:localStorage|storage)\.(?:getItem|setItem|removeItem)\s*\(\s*`([a-zA-Z0-9._:-]+)\$\{/g;
const STORAGE_CONST_KEY_RE =
  /\b(?:const|let|var)\s+[A-Za-z0-9_]*(?:STORAGE_KEY|STORAGE_PREFIX|KEY_PREFIX|storagePrefix|StorageKey|StoragePrefix)[A-Za-z0-9_]*\s*(?::[^=]+)?=\s*["']([^"'\n]+)["']/g;

function walkWebProductionFiles(repoRoot) {
  const webRoot = path.join(repoRoot, WEB_SRC_ROOT);
  const files = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (WEB_SKIP_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!WEB_SOURCE_EXTENSIONS.has(ext)) continue;
        if (WEB_TEST_FILE_RE.test(entry.name)) continue;
        const rel = path.relative(repoRoot, abs).replaceAll("\\", "/");
        files.push({ rel, abs });
      }
    }
  }

  walk(webRoot);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

export function extractAccountPreferencePrefixes(source) {
  const stripped = stripCStyleComments(source);
  const match =
    /\bexport\s+const\s+ACCOUNT_PREFERENCE_KEY_PREFIXES\s*=\s*\{([\s\S]*?)\}\s*as\s+const/.exec(
      stripped,
    );
  if (!match) return null;
  const entries = [];
  for (const prop of match[1].matchAll(/\w+\s*:\s*["'`]([^"'`\n]+)["'`]/g)) {
    entries.push(prop[1]);
  }
  return entries;
}

export function extractObservedLocalStorageKeys(strippedSource) {
  const keys = new Set();
  for (const match of strippedSource.matchAll(DIRECT_LOCALSTORAGE_KEY_RE)) {
    keys.add(match[1]);
  }
  for (const match of strippedSource.matchAll(TEMPLATE_LOCALSTORAGE_KEY_RE)) {
    keys.add(match[1]);
  }
  for (const match of strippedSource.matchAll(STORAGE_CONST_KEY_RE)) {
    keys.add(match[1]);
  }
  return [...keys].sort();
}

export function matchesAllowedStorageKey(observedKey, allowedKeys) {
  for (const allowed of allowedKeys) {
    if (observedKey === allowed) return allowed;
    if (
      (allowed.endsWith(":") || allowed.endsWith(".")) &&
      observedKey.startsWith(allowed)
    ) {
      return allowed;
    }
  }
  return null;
}

export function checkProductionExampleTestStubs(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = loadGuardBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];
  const legacySites = baseline?.production_example_test_legacy_sites;

  if (
    !legacySites ||
    typeof legacySites !== "object" ||
    Array.isArray(legacySites)
  ) {
    return {
      id: STUB_GUARD_ID,
      ok: false,
      measured: { scannedFiles: 0, observedSites: {} },
      violations: [
        `[${STUB_GUARD_ID}] Missing baseline map production_example_test_legacy_sites.`,
      ],
      ratchetDownCandidates: [],
    };
  }

  const productionFiles = walkProductionSourceFiles(repoRoot);
  const observedSites = {};

  for (const file of productionFiles) {
    const stripped = stripCommentsByExtension(file.rel, file.content);
    const matches = stripped.match(EXAMPLE_TEST_STUB_RE);
    if (!matches || matches.length === 0) continue;
    observedSites[file.rel] = matches.length;

    const allowedCount = legacySites[file.rel] ?? 0;
    if (matches.length > allowedCount) {
      violations.push(
        `[${STUB_GUARD_ID}] Production file ${file.rel} contains ${matches.length} hardcoded .example.test stub reference(s) (ceiling: ${allowedCount}). Replace demo/stub hosts with real validated configuration or move fixtures into test files.`,
      );
    } else if (matches.length < allowedCount) {
      ratchetDownCandidates.push({
        guard: STUB_GUARD_ID,
        file: file.rel,
        baseline: allowedCount,
        actual: matches.length,
        reason:
          "Legacy .example.test stub count shrank; tighten baseline ceiling.",
      });
    }
  }

  for (const [rel, allowedCount] of Object.entries(legacySites).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (observedSites[rel] === undefined && allowedCount > 0) {
      ratchetDownCandidates.push({
        guard: STUB_GUARD_ID,
        file: rel,
        baseline: allowedCount,
        actual: 0,
        reason:
          "Legacy .example.test stub eliminated; remove from baseline to lock at zero.",
      });
    }
  }

  return {
    id: STUB_GUARD_ID,
    ok: violations.length === 0,
    measured: {
      scannedFiles: productionFiles.length,
      observedSiteCount: Object.keys(observedSites).length,
      observedSites,
    },
    violations,
    ratchetDownCandidates,
  };
}

export function checkWebLocalStorageEntityAllowlist(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = loadGuardBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];

  const uiPrefFiles = baseline?.web_localstorage_ui_preference_files;
  const legacyEntityFiles = baseline?.web_localstorage_legacy_entity_files;
  const allowedKeys = baseline?.web_localstorage_allowed_keys;

  if (
    !Array.isArray(uiPrefFiles) ||
    !Array.isArray(legacyEntityFiles) ||
    !Array.isArray(allowedKeys)
  ) {
    return {
      id: STORAGE_GUARD_ID,
      ok: false,
      measured: {
        scannedFiles: 0,
        observedFiles: [],
        observedKeyCount: 0,
      },
      violations: [
        `[${STORAGE_GUARD_ID}] Missing baseline arrays web_localstorage_ui_preference_files, web_localstorage_legacy_entity_files, or web_localstorage_allowed_keys.`,
      ],
      ratchetDownCandidates: [],
    };
  }

  const uiPrefSet = new Set(uiPrefFiles);
  const legacyEntitySet = new Set(legacyEntityFiles);
  for (const file of legacyEntitySet) {
    if (uiPrefSet.has(file)) {
      violations.push(
        `[${STORAGE_GUARD_ID}] Baseline overlap: ${file} appears in both web_localstorage_ui_preference_files and web_localstorage_legacy_entity_files.`,
      );
    }
  }
  const allAllowedFiles = new Set([...uiPrefSet, ...legacyEntitySet]);

  const webRootAbs = path.join(repoRoot, WEB_SRC_ROOT);
  if (!fs.existsSync(webRootAbs)) {
    violations.push(
      `[${STORAGE_GUARD_ID}] Missing required directory: ${WEB_SRC_ROOT}`,
    );
  }

  const webFiles = walkWebProductionFiles(repoRoot);
  const observedFiles = [];
  const observedKeysByFile = new Map();
  const matchedAllowlistKeys = new Set();

  // 1. Validate canonical ACCOUNT_PREFERENCE_KEY_PREFIXES registry.
  const prefKeysAbs = path.join(repoRoot, LOCAL_PREFERENCE_KEYS_FILE);
  if (!fs.existsSync(prefKeysAbs)) {
    violations.push(
      `[${STORAGE_GUARD_ID}] Missing required file: ${LOCAL_PREFERENCE_KEYS_FILE}`,
    );
  } else {
    const prefixes = extractAccountPreferencePrefixes(
      fs.readFileSync(prefKeysAbs, "utf8"),
    );
    if (!prefixes || prefixes.length === 0) {
      violations.push(
        `[${STORAGE_GUARD_ID}] Could not parse ACCOUNT_PREFERENCE_KEY_PREFIXES in ${LOCAL_PREFERENCE_KEYS_FILE}.`,
      );
    } else {
      observedKeysByFile.set(LOCAL_PREFERENCE_KEYS_FILE, new Set(prefixes));
    }
  }

  // 2. Scan all production files under apps/web/src/ for localStorage usage.
  for (const file of webFiles) {
    const stripped = stripCStyleComments(fs.readFileSync(file.abs, "utf8"));
    if (!/\blocalStorage\b/.test(stripped)) continue;
    observedFiles.push(file.rel);

    if (!allAllowedFiles.has(file.rel)) {
      violations.push(
        `[${STORAGE_GUARD_ID}] Unallowlisted production file ${file.rel} accesses localStorage. Persist new business entities via TeamHub/Daemon APIs instead of browser-only localStorage; only audited UI preferences may be allowlisted.`,
      );
    }

    const keys = extractObservedLocalStorageKeys(stripped);
    if (keys.length > 0) {
      const existing = observedKeysByFile.get(file.rel) ?? new Set();
      for (const key of keys) existing.add(key);
      observedKeysByFile.set(file.rel, existing);
    }
  }

  // 3. Validate every observed literal key/prefix against web_localstorage_allowed_keys.
  const allObservedKeys = new Set();
  for (const [rel, keys] of [...observedKeysByFile.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    for (const key of [...keys].sort()) {
      allObservedKeys.add(key);
      const matched = matchesAllowedStorageKey(key, allowedKeys);
      if (matched) {
        matchedAllowlistKeys.add(matched);
      } else {
        violations.push(
          `[${STORAGE_GUARD_ID}] Unallowlisted localStorage key "${key}" in ${rel}. Persist business entities server-side; only audited UI preference keys may be added to web_localstorage_allowed_keys.`,
        );
      }
    }
  }

  // 4. Emit ratchet-down candidates when legacy entity stores, UI pref files,
  //    or allowlisted keys stop using localStorage.
  const observedFileSet = new Set(observedFiles);
  for (const rel of [...legacyEntitySet].sort()) {
    if (!observedFileSet.has(rel)) {
      ratchetDownCandidates.push({
        guard: STORAGE_GUARD_ID,
        file: rel,
        baseline: "legacy_entity_localstorage",
        actual: "migrated_off_localstorage",
        reason:
          "Legacy business-entity file stopped using localStorage; remove from web_localstorage_legacy_entity_files.",
      });
    }
  }
  for (const rel of [...uiPrefSet].sort()) {
    if (!observedFileSet.has(rel)) {
      ratchetDownCandidates.push({
        guard: STORAGE_GUARD_ID,
        file: rel,
        baseline: "ui_preference_localstorage",
        actual: "removed_localstorage",
        reason:
          "UI preference file stopped using localStorage; remove from web_localstorage_ui_preference_files.",
      });
    }
  }
  for (const key of [...new Set(allowedKeys)].sort()) {
    if (!matchedAllowlistKeys.has(key)) {
      ratchetDownCandidates.push({
        guard: STORAGE_GUARD_ID,
        file: `localStorage:${key}`,
        baseline: "allowed_key",
        actual: "unused",
        reason:
          "Allowlisted localStorage key is no longer referenced in production Web code; remove from web_localstorage_allowed_keys.",
      });
    }
  }

  return {
    id: STORAGE_GUARD_ID,
    ok: violations.length === 0,
    measured: {
      scannedFiles: webFiles.length,
      observedFileCount: observedFiles.length,
      uiPreferenceBaselineCount: uiPrefSet.size,
      legacyEntityBaselineCount: legacyEntitySet.size,
      observedKeyCount: allObservedKeys.size,
      allowedKeyBaselineCount: allowedKeys.length,
    },
    violations,
    ratchetDownCandidates,
  };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  let repoRoot = REPO_ROOT_DEFAULT;
  const rootFlagIdx = args.indexOf("--repo-root");
  if (rootFlagIdx !== -1 && args[rootFlagIdx + 1]) {
    repoRoot = path.resolve(args[rootFlagIdx + 1]);
  }

  const baseline = loadGuardBaseline();
  const checks = [
    checkProductionExampleTestStubs(repoRoot, baseline),
    checkWebLocalStorageEntityAllowlist(repoRoot, baseline),
  ];
  const violations = checks.flatMap((check) => check.violations);
  const ratchetDownCandidates = checks.flatMap(
    (check) => check.ratchetDownCandidates,
  );
  const summary = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const check of checks) {
      process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.id}\n`);
    }
    if (violations.length > 0) {
      for (const violation of violations) {
        process.stderr.write(`  - ${violation}\n`);
      }
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
