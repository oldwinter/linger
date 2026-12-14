#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchets for Wave 2 security hardening:
// - Guard 20: Chrome extension CDP cross-origin blocklist & takeover screenshot barrier (#1230)
// - Guard 21: Voice Meeting Coach scope owner/session isolation & active LRU protection (#1231)
// - Guard 22: Privacy Airlock strict JSON differential bypass & header-trust prevention (#1232)
// - Guard 23: Read-only git subcommand short-flag/abbreviation & precheck confinement (#1233)
// - Guard 24: Desktop Win32 workspace path hardening & TUN Fake-IP update SSRF scoping (#1253 / #1259)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

const FORBIDDEN_GIT_DIFF_NON_VALUE_FLAGS = new Set([
  "-U",
  "--unified",
  "-M",
  "--find-renames",
  "-C",
  "--find-copies",
  "-B",
  "--break-rewrites",
  "--stat",
  "--shortstat",
  "--numstat",
  "--dirstat",
  "--color",
  "--word-diff",
  "--color-moved",
  "--submodule",
  "--ignore-submodules",
  "--no-index",
]);

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function stripJsComments(source) {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < source.length) {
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
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (
          source[i] === "*" &&
          i + 1 < source.length &&
          source[i + 1] === "/"
        ) {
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

function readBalancedBraces(src, openBraceIndex) {
  if (openBraceIndex < 0 || src[openBraceIndex] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(openBraceIndex, i + 1);
    }
  }
  return null;
}

function readTsMethodBody(strippedTs, methodName) {
  const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+)?${escaped}\\s*\\(`,
    "m",
  );
  const match = declRe.exec(strippedTs);
  if (!match) return null;
  let idx = match.index + match[0].length - 1;
  let parenDepth = 0;
  let braceStart = -1;
  for (; idx < strippedTs.length; idx += 1) {
    const ch = strippedTs[idx];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      // Skip inline object types in TS return annotations like `): Promise<{ readonly data: string }>`
      const prefix = strippedTs.slice(match.index, idx);
      const angleOpen = (prefix.match(/</g) ?? []).length;
      const angleClose = (prefix.match(/>/g) ?? []).length;
      if (angleOpen <= angleClose) {
        braceStart = idx;
        break;
      }
    }
  }
  return readBalancedBraces(strippedTs, braceStart);
}

function readTsConstInitializer(strippedTs, constName) {
  const escaped = constName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`\\bconst\\s+${escaped}\\b[^=]*=`, "m");
  const match = declRe.exec(strippedTs);
  if (!match) return null;
  const semi = strippedTs.indexOf(";", match.index + match[0].length);
  return semi >= 0
    ? strippedTs.slice(match.index + match[0].length, semi)
    : strippedTs.slice(match.index + match[0].length);
}

function loadRequiredFiles(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [key, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[key] = rel.endsWith(".go")
      ? stripGoSourceComments(raw)
      : stripJsComments(raw);
  }
  return { missing, loaded };
}

/**
 * Guard 20 (#1230, zero-debt): Locks Chrome extension CDP cross-origin method
 * and domain blocklists (case-insensitive) plus human-takeover screenshot and
 * screencast barriers across await boundaries in OwnedTab.
 */
export function checkChromeExtensionCdpTakeoverBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "chrome-extension-cdp-takeover-boundary";
  const rels = {
    policy: "apps/chrome-extension/src/cdp-policy.ts",
    ownedTab: "apps/chrome-extension/src/owned-tab.ts",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];
  const methodsBlock = readTsConstInitializer(
    loaded.policy,
    "BLOCKED_CDP_METHODS",
  );
  const requiredMethods = [
    "Network.getCookies",
    "Network.getAllCookies",
    "Network.loadNetworkResource",
    "Page.setBypassCSP",
    "Page.setDownloadBehavior",
    "Security.setIgnoreCertificateErrors",
  ];
  if (!methodsBlock) {
    violations.push(
      `[${guardId}] Could not locate BLOCKED_CDP_METHODS in ${rels.policy} (#1230).`,
    );
  } else {
    for (const entry of requiredMethods) {
      if (!methodsBlock.includes(`"${entry}"`)) {
        violations.push(
          `[${guardId}] BLOCKED_CDP_METHODS in ${rels.policy} must block "${entry}" (#1230).`,
        );
      }
    }
  }

  const domainsBlock = readTsConstInitializer(
    loaded.policy,
    "BLOCKED_CDP_DOMAINS",
  );
  const requiredDomains = [
    "Autofill.",
    "CacheStorage.",
    "DOMStorage.",
    "Database.",
    "Extensions.",
    "FileSystem.",
    "IndexedDB.",
    "ServiceWorker.",
    "Storage.",
    "WebAuthn.",
  ];
  if (!domainsBlock) {
    violations.push(
      `[${guardId}] Could not locate BLOCKED_CDP_DOMAINS in ${rels.policy} (#1230).`,
    );
  } else {
    for (const domain of requiredDomains) {
      if (!domainsBlock.includes(`"${domain}"`)) {
        violations.push(
          `[${guardId}] BLOCKED_CDP_DOMAINS in ${rels.policy} must block "${domain}" (#1230).`,
        );
      }
    }
  }

  const assertFn = readTsMethodBody(loaded.policy, "assertAllowedCdpMethod");
  if (
    !assertFn ||
    !assertFn.includes(".toLowerCase()") ||
    !assertFn.includes("BLOCKED_CDP_METHODS_LOWER.has(") ||
    !assertFn.includes("BLOCKED_CDP_DOMAINS_LOWER.some(")
  ) {
    violations.push(
      `[${guardId}] assertAllowedCdpMethod in ${rels.policy} must enforce case-insensitive method and domain blocking via BLOCKED_CDP_METHODS_LOWER and BLOCKED_CDP_DOMAINS_LOWER (#1230).`,
    );
  }
  if (
    !assertFn ||
    !assertFn.includes("grantUniversalAccess") ||
    !assertFn.includes("assertAllowedNavigationUrl(")
  ) {
    violations.push(
      `[${guardId}] assertAllowedCdpMethod in ${rels.policy} must block grantUniversalAccess and validate Page.navigate via assertAllowedNavigationUrl() (#1230).`,
    );
  }

  const pausedFn = readTsMethodBody(loaded.ownedTab, "#isTakeoverPaused");
  if (
    !pausedFn ||
    !pausedFn.includes("this.#pausedForTakeover") ||
    !pausedFn.includes("this.session.pausedForTakeover")
  ) {
    violations.push(
      `[${guardId}] #isTakeoverPaused in ${rels.ownedTab} must check both this.#pausedForTakeover and this.session.pausedForTakeover (#1230).`,
    );
  }

  const screenshotGuardFn = readTsMethodBody(
    loaded.ownedTab,
    "#assertScreenshotAllowed",
  );
  if (
    !screenshotGuardFn ||
    !screenshotGuardFn.includes("this.#isTakeoverPaused()") ||
    !screenshotGuardFn.includes("TAKEOVER_BLOCKED_ERROR") ||
    !screenshotGuardFn.includes("this.#attachEpoch !== expectedAttachEpoch")
  ) {
    violations.push(
      `[${guardId}] #assertScreenshotAllowed in ${rels.ownedTab} must reject takeover-paused tabs and stale attach epochs (#1230).`,
    );
  }

  const captureFn = readTsMethodBody(loaded.ownedTab, "#captureScreenshot");
  const barrierCalls = captureFn
    ? (captureFn.match(/this\.#assertScreenshotAllowed\s*\(/g) ?? []).length
    : 0;
  if (
    !captureFn ||
    barrierCalls < 4 ||
    !captureFn.includes("!this.#isTakeoverPaused()")
  ) {
    violations.push(
      `[${guardId}] #captureScreenshot in ${rels.ownedTab} must re-assert #assertScreenshotAllowed across async await points (found ${barrierCalls}, need >= 4) and guard overlay restore with !this.#isTakeoverPaused() (#1230).`,
    );
  }

  const screencastFn = readTsMethodBody(
    loaded.ownedTab,
    "#captureViaScreencast",
  );
  if (
    !screencastFn ||
    !screencastFn.includes("this.#isTakeoverPaused()") ||
    !screencastFn.includes("this.#attachEpoch !== expectedAttachEpoch")
  ) {
    violations.push(
      `[${guardId}] #captureViaScreencast in ${rels.ownedTab} must abort if takeover starts or attach epoch changes during screencast capture (#1230).`,
    );
  }

  const frameFn = readTsMethodBody(loaded.ownedTab, "#handleScreencastFrame");
  if (
    !frameFn ||
    !frameFn.includes("this.#isTakeoverPaused()") ||
    !frameFn.includes("this.#cancelPendingScreencast()")
  ) {
    violations.push(
      `[${guardId}] #handleScreencastFrame in ${rels.ownedTab} must drop incoming frames and cancel pending screencasts while takeover-paused (#1230).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      screenshotBarrierCalls: barrierCalls,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 21 (#1231, zero-debt): Locks Voice Companion Meeting Coach scope
 * owner/session isolation, prototype-key rejection, and active LRU partition
 * protection (HTTP 429 resource_exhausted instead of evicting active scopes).
 */
export function checkVoiceMeetingCoachIsolationBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "voice-meeting-coach-isolation-boundary";
  const rels = {
    loopback: "apps/voice-runtime/src/local-companion/loopback.ts",
    registry:
      "apps/voice-runtime/src/local-companion/meeting-coach-registry.ts",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];
  if (
    !loaded.loopback.includes('"resource_exhausted"') ||
    !/\bresource_exhausted\s*:\s*429\b/.test(loaded.loopback)
  ) {
    violations.push(
      `[${guardId}] ${rels.loopback} must map resource_exhausted to HTTP 429 (#1231).`,
    );
  }

  const forbiddenIds = readTsConstInitializer(
    loaded.registry,
    "FORBIDDEN_SCOPE_IDENTIFIERS",
  );
  for (const key of ["__proto__", "constructor", "prototype"]) {
    if (!forbiddenIds || !forbiddenIds.includes(`"${key}"`)) {
      violations.push(
        `[${guardId}] FORBIDDEN_SCOPE_IDENTIFIERS in ${rels.registry} must reject "${key}" (#1231).`,
      );
    }
  }

  const assertOwnerFn = readTsMethodBody(loaded.registry, "#assertOwner");
  if (
    !assertOwnerFn ||
    !assertOwnerFn.includes("ownerAccountId !== partition.ownerAccountId") ||
    !assertOwnerFn.includes("requireWhenBound") ||
    !assertOwnerFn.includes('"forbidden"')
  ) {
    violations.push(
      `[${guardId}] #assertOwner in ${rels.registry} must fail closed with "forbidden" on mismatched or missing ownerAccountId when requireWhenBound is set (#1231).`,
    );
  }

  for (const methodName of [
    "getState",
    "ingestChunk",
    "setQuietMode",
    "setCardPinned",
    "reset",
  ]) {
    const body = readTsMethodBody(loaded.registry, methodName);
    if (!body || !body.includes("this.#assertOwner(")) {
      violations.push(
        `[${guardId}] MeetingCoachRegistry.${methodName} in ${rels.registry} must enforce this.#assertOwner() (#1231).`,
      );
    }
  }

  const getStateFn = readTsMethodBody(loaded.registry, "getState");
  if (
    !getStateFn ||
    !getStateFn.includes("isNonDefaultScope") ||
    !getStateFn.includes("partition.activeSessionId !== null") ||
    !getStateFn.includes("this.#emptySnapshot()")
  ) {
    violations.push(
      `[${guardId}] MeetingCoachRegistry.getState in ${rels.registry} must hide active non-default scope state behind #emptySnapshot() when sessionId is missing or mismatched (#1231).`,
    );
  }

  for (const mutator of ["setQuietMode", "setCardPinned"]) {
    const body = readTsMethodBody(loaded.registry, mutator);
    if (!body || !body.includes("this.#assertActiveSessionMatch(")) {
      violations.push(
        `[${guardId}] MeetingCoachRegistry.${mutator} in ${rels.registry} must enforce this.#assertActiveSessionMatch() on non-default scopes (#1231).`,
      );
    }
  }

  const evictFn = readTsMethodBody(
    loaded.registry,
    "#evictIdleScopeIfAtCapacity",
  );
  if (
    !evictFn ||
    !evictFn.includes("candidate.activeSessionId === null") ||
    !evictFn.includes('"resource_exhausted"')
  ) {
    violations.push(
      `[${guardId}] #evictIdleScopeIfAtCapacity in ${rels.registry} must only evict idle scopes (activeSessionId === null) and fail closed with resource_exhausted when all scopes are active (#1231).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: { checkedFiles: Object.values(rels) },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 22 (#1232, zero-debt): Locks Privacy Airlock strict token-stream JSON
 * decoding, duplicate-key shadowed-string harvesting, canonical re-encoding,
 * nested JSON string recursion, map-key inspection, and untrusted header bans.
 */
export function checkPrivacyAirlockStrictJsonBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "privacy-airlock-strict-json-boundary";
  const rels = {
    proxy: "apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
    strict:
      "apps/computer/local-daemon/internal/privacy/airlock_json_strict.go",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];
  const resolveSessionFn = readGoFnBlock(loaded.proxy, "resolveSessionID");
  if (
    !resolveSessionFn ||
    resolveSessionFn.includes("HeaderSessionID") ||
    resolveSessionFn.includes("X-Linger-Privacy-Session")
  ) {
    violations.push(
      `[${guardId}] resolveSessionID in ${rels.proxy} must never trust client-supplied X-Linger-Privacy-Session headers (#1232).`,
    );
  }

  const inspectFn = readGoFnBlock(loaded.proxy, "inspectAndRewriteRequest");
  if (!inspectFn) {
    violations.push(
      `[${guardId}] Could not locate inspectAndRewriteRequest in ${rels.proxy} (#1232).`,
    );
  } else {
    if (/\bjson\.Unmarshal\s*\(\s*rawBody\b/.test(inspectFn)) {
      violations.push(
        `[${guardId}] inspectAndRewriteRequest in ${rels.proxy} must not fall back to json.Unmarshal(rawBody, ...) which drops duplicate-key shadowed values and trailing tokens (#1232).`,
      );
    }
    if (
      inspectFn.includes("HeaderDecisionChoice") ||
      inspectFn.includes("X-Linger-Privacy-Decision")
    ) {
      violations.push(
        `[${guardId}] inspectAndRewriteRequest in ${rels.proxy} must never trust client-supplied X-Linger-Privacy-Decision headers (#1232).`,
      );
    }
    const requiredInspectTokens = [
      "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
      "isJSONContentType(",
      "decodeStrictJSONObject(rawBody)",
      "appendReadOnlyInspectionSlots(strictMeta.shadowedStrings",
      "encodeCanonicalJSON(doc)",
    ];
    for (const token of requiredInspectTokens) {
      if (!inspectFn.includes(token)) {
        violations.push(
          `[${guardId}] inspectAndRewriteRequest in ${rels.proxy} must retain ${token} (#1232).`,
        );
      }
    }
  }

  const decodeObjFn = readGoFnBlock(loaded.strict, "decodeStrictJSONObject");
  if (
    !decodeObjFn ||
    !decodeObjFn.includes("dec.UseNumber()") ||
    !decodeObjFn.includes("io.EOF")
  ) {
    violations.push(
      `[${guardId}] decodeStrictJSONObject in ${rels.strict} must preserve numbers with dec.UseNumber() and reject trailing data via io.EOF (#1232).`,
    );
  }

  const decodeBodyFn = readGoFnBlock(
    loaded.strict,
    "decodeStrictJSONObjectBody",
  );
  if (
    !decodeBodyFn ||
    !decodeBodyFn.includes("maxStrictJSONDepth") ||
    !decodeBodyFn.includes("meta.recordDuplicateEntry(")
  ) {
    violations.push(
      `[${guardId}] decodeStrictJSONObjectBody in ${rels.strict} must cap nesting depth with maxStrictJSONDepth and record duplicate keys via meta.recordDuplicateEntry() (#1232).`,
    );
  }

  const nestedSlotsFn = readGoFnBlock(
    loaded.strict,
    "registerJSONEncodedStringSlots",
  );
  if (
    !nestedSlotsFn ||
    !nestedSlotsFn.includes("decodeStrictJSONStream(") ||
    !nestedSlotsFn.includes("propagateCanonical()") ||
    !nestedSlotsFn.includes("appendReadOnlyInspectionSlots(")
  ) {
    violations.push(
      `[${guardId}] registerJSONEncodedStringSlots in ${rels.strict} must decode nested JSON strings with decodeStrictJSONStream(), canonicalize duplicates, and inspect shadowedStrings (#1232).`,
    );
  }

  const allStringsFn = readGoFnBlock(loaded.strict, "collectPromptAllStrings");
  if (!allStringsFn || !allStringsFn.includes("registerMapKeyRenameSlot(")) {
    violations.push(
      `[${guardId}] collectPromptAllStrings in ${rels.strict} must inspect JSON object keys via registerMapKeyRenameSlot() (#1232).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: { checkedFiles: Object.values(rels) },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 23 (#1233 / #1273, zero-debt + monotonic non-value flag ratchet): Locks
 * read-only git subcommand bundled short-flag / parse-options abbreviation
 * blocking (git blame/annotate -S, ls-files -X, diff/log/show -O), prevents
 * attached-only/boolean git diff flags from skipping next-token workspace path
 * checks in isGitDiffNonPathValueFlag, and locks precheck WorkspaceGrant
 * confinement.
 */
export function checkReadOnlyGitAndPrecheckConfinement(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "readonly-git-flag-and-precheck-confinement";
  const rels = {
    sweep: "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
    precheck: "apps/computer/local-daemon/internal/precheck/validator.go",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];
  const parseGitFn = readGoFnBlock(
    loaded.sweep,
    "validateAndParseReadOnlyGitInWorkspace",
  );
  if (
    !parseGitFn ||
    !parseGitFn.includes("checkBannedGitArgForSubcommand(") ||
    !parseGitFn.includes("checkGitProtectedOperand(") ||
    !parseGitFn.includes("validateReadOnlyGitDiff(")
  ) {
    violations.push(
      `[${guardId}] validateAndParseReadOnlyGitInWorkspace in ${rels.sweep} must enforce checkBannedGitArgForSubcommand(), checkGitProtectedOperand(), and validateReadOnlyGitDiff() (#1233).`,
    );
  }

  const bannedArgFn = readGoFnBlock(
    loaded.sweep,
    "checkBannedGitArgForSubcommand",
  );
  if (!bannedArgFn) {
    violations.push(
      `[${guardId}] Could not locate checkBannedGitArgForSubcommand in ${rels.sweep} (#1233).`,
    );
  } else {
    const requiredLongFlags = [
      "--config",
      "--contents",
      "--exec-path",
      "--ext-diff",
      "--textconv",
      "--output",
      "--orderfile",
      "--exclude-from",
      "--exclude-per-directory",
      "--ignore-revs-file",
      "--pathspec-from-file",
      "--no-index",
    ];
    for (const flag of requiredLongFlags) {
      if (!bannedArgFn.includes(`"${flag}"`)) {
        violations.push(
          `[${guardId}] checkBannedGitArgForSubcommand in ${rels.sweep} must ban "${flag}" (#1233).`,
        );
      }
    }
    const switchSubIdx = bannedArgFn.indexOf("switch sub");
    const switchSubBody =
      switchSubIdx >= 0 ? bannedArgFn.slice(switchSubIdx) : bannedArgFn;
    const caseBlocks = switchSubBody.split(/\bcase\s+/);
    const hasCaseBlock = (caseHeaderRe, bodyRe) =>
      caseBlocks.some((blk) => caseHeaderRe.test(blk) && bodyRe.test(blk));
    const requiredSubcmdChecks = [
      {
        label: "blame/annotate -S",
        ok: hasCaseBlock(
          /^"blame"\s*,\s*"annotate"\s*:/,
          /hasBundledGitShortFlag\s*\(\s*arg\s*,\s*'S'/,
        ),
      },
      {
        label: "ls-files -X",
        ok: hasCaseBlock(
          /^"ls-files"\s*:/,
          /hasBundledGitShortFlag\s*\(\s*arg\s*,\s*'X'/,
        ),
      },
      {
        label: "diff/log/show -O",
        ok: hasCaseBlock(
          /^"diff"\s*,\s*"log"\s*,\s*"show"/,
          /hasBundledGitShortFlag\s*\(\s*arg\s*,\s*'O'/,
        ),
      },
    ];
    for (const item of requiredSubcmdChecks) {
      if (!item.ok) {
        violations.push(
          `[${guardId}] checkBannedGitArgForSubcommand in ${rels.sweep} must block ${item.label} via hasBundledGitShortFlag() (#1233).`,
        );
      }
    }
    if (
      !bannedArgFn.includes('len("--con")') ||
      !bannedArgFn.includes('len("--ignore-revs")') ||
      !bannedArgFn.includes('len("--pathspec-fr")')
    ) {
      violations.push(
        `[${guardId}] checkBannedGitArgForSubcommand in ${rels.sweep} must retain git parse-options prefix abbreviation bans (#1233).`,
      );
    }
  }

  const precheckGitFn = readGoFnBlock(loaded.precheck, "validatePrecheckGit");
  if (
    !precheckGitFn ||
    !precheckGitFn.includes("permission.ValidateReadOnlyGitInWorkspace(") ||
    !precheckGitFn.includes(
      "permission.CheckBannedReadOnlyGitSubcommandFlag(",
    ) ||
    !precheckGitFn.includes("confineGitLineRangeSpec(") ||
    !precheckGitFn.includes("confineGitColonPaths(") ||
    !precheckGitFn.includes("ConfinePath(")
  ) {
    violations.push(
      `[${guardId}] validatePrecheckGit in ${rels.precheck} must delegate to permission.ValidateReadOnlyGitInWorkspace() & CheckBannedReadOnlyGitSubcommandFlag() and confine -C/-L/colon/path arguments via ConfinePath() (#1233).`,
    );
  }

  const confineFn = readGoFnBlock(loaded.precheck, "ConfinePath");
  const protectedChecks = confineFn
    ? (confineFn.match(/permission\.IsProtectedWorkspacePath\s*\(/g) ?? [])
        .length
    : 0;
  if (
    !confineFn ||
    !confineFn.includes("evalSymlinksWithMissingTail(") ||
    protectedChecks < 2
  ) {
    violations.push(
      `[${guardId}] ConfinePath in ${rels.precheck} must resolve symlinks with evalSymlinksWithMissingTail() and enforce IsProtectedWorkspacePath() on both lexical and resolved paths (#1233).`,
    );
  }

  for (const jqToken of ['"$ENV"', '"env"', '"input_filename"', '"debug"']) {
    if (!loaded.precheck.includes(jqToken)) {
      violations.push(
        `[${guardId}] jqBlockedFilterTokens in ${rels.precheck} must keep ${jqToken} blocked (#1233).`,
      );
    }
  }

  const effectiveBaseline = loadGuardBaseline(baseline);
  const allowedLegacyDiffFlags = new Set(
    effectiveBaseline.readonly_git_diff_non_value_flag_legacy_sites ?? [],
  );
  const diffValueFlagFn = readGoFnBlock(
    loaded.sweep,
    "isGitDiffNonPathValueFlag",
  );
  const presentForbiddenDiffFlags = [];
  if (diffValueFlagFn) {
    const quotedRe = /"([^"\n]+)"/g;
    const seen = new Set();
    let match;
    while ((match = quotedRe.exec(diffValueFlagFn)) !== null) {
      const flag = match[1];
      if (FORBIDDEN_GIT_DIFF_NON_VALUE_FLAGS.has(flag) && !seen.has(flag)) {
        seen.add(flag);
        presentForbiddenDiffFlags.push(flag);
      }
    }
    presentForbiddenDiffFlags.sort();
  }

  for (const flag of presentForbiddenDiffFlags) {
    if (!allowedLegacyDiffFlags.has(flag)) {
      violations.push(
        `[${guardId}] isGitDiffNonPathValueFlag in ${rels.sweep} lists attached-only/boolean git diff flag "${flag}", causing validateReadOnlyGitDiff to skip workspace path checks on the next argument (implicit --no-index host file read, #1273).`,
      );
    }
  }

  const ratchetDownCandidates = [];
  const presentSet = new Set(presentForbiddenDiffFlags);
  for (const legacyFlag of [...allowedLegacyDiffFlags].sort()) {
    if (!presentSet.has(legacyFlag)) {
      ratchetDownCandidates.push({
        guard: guardId,
        target: "readonly_git_diff_non_value_flag_legacy_sites",
        flag: legacyFlag,
        reason: `Legacy forbidden git diff flag "${legacyFlag}" was removed from isGitDiffNonPathValueFlag; tighten ratchet-baselines.json (#1273).`,
      });
    }
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      gitDiffNonValueFlagsPresent: presentForbiddenDiffFlags,
    },
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 24 (#1253 / #1259, zero-debt): Locks Desktop TUN Fake-IP (198.18.0.0/15)
 * exception strictly to trusted HTTPS update hosts with an active local TUN
 * interface, and preserves Win32 device/extended path & case-folding hardening
 * across local-models-storage, workspace-grants, and workspace-inspector.
 */
export function checkDesktopWorkspacePathAndTunFakeIpBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "desktop-workspace-path-and-tun-fakeip-boundary";
  const rels = {
    updateFetch: "apps/desktop/src/main/update-fetch.ts",
    modelsStorage: "apps/desktop/src/main/local-models-storage.ts",
    workspaceGrants: "apps/desktop/src/main/workspace-grants.ts",
    workspaceInspector:
      "apps/desktop/src/main/companion/workspace-inspector.ts",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];

  const tunAddrFn = readTsMethodBody(
    loaded.updateFetch,
    "isTunFakeIpv4Address",
  );
  if (
    !tunAddrFn ||
    !tunAddrFn.includes("net.isIPv4(") ||
    !tunAddrFn.includes("first === 198") ||
    !tunAddrFn.includes("second === 18") ||
    !tunAddrFn.includes("second === 19")
  ) {
    violations.push(
      `[${guardId}] isTunFakeIpv4Address in ${rels.updateFetch} must restrict Fake-IP matching strictly to IPv4 198.18.0.0/15 (#1253).`,
    );
  }

  const tunHostFn = readTsMethodBody(
    loaded.updateFetch,
    "isTrustedTunFakeIpUpdateHost",
  );
  if (
    !tunHostFn ||
    !tunHostFn.includes("net.isIP(") ||
    !tunHostFn.includes("TRUSTED_TUN_FAKE_IP_UPDATE_HOSTS.has(")
  ) {
    violations.push(
      `[${guardId}] isTrustedTunFakeIpUpdateHost in ${rels.updateFetch} must reject IP literals and allow only TRUSTED_TUN_FAKE_IP_UPDATE_HOSTS (#1253).`,
    );
  }

  const tunUrlFn = readTsMethodBody(
    loaded.updateFetch,
    "isTrustedTunFakeIpUpdateUrl",
  );
  if (
    !tunUrlFn ||
    !tunUrlFn.includes('url.protocol !== "https:"') ||
    !tunUrlFn.includes("url.username") ||
    !tunUrlFn.includes("url.password") ||
    !tunUrlFn.includes('"443"')
  ) {
    violations.push(
      `[${guardId}] isTrustedTunFakeIpUpdateUrl in ${rels.updateFetch} must enforce https:, reject embedded credentials, and restrict ports to default/443 (#1253).`,
    );
  }

  const tunIfFn = readTsMethodBody(
    loaded.updateFetch,
    "hasActiveTunFakeIpInterface",
  );
  if (
    !tunIfFn ||
    !tunIfFn.includes("isTunFakeIpInterfaceName(") ||
    !tunIfFn.includes("info.internal") ||
    !tunIfFn.includes("isTunFakeIpv4Address(info.address)")
  ) {
    violations.push(
      `[${guardId}] hasActiveTunFakeIpInterface in ${rels.updateFetch} must require a non-internal named TUN interface holding a 198.18.0.0/15 IPv4 address (#1253).`,
    );
  }

  const safeLookupFn = readTsMethodBody(
    loaded.updateFetch,
    "createSafeDirectLookup",
  );
  if (
    !safeLookupFn ||
    !safeLookupFn.includes("lookupOptions?.allowTrustedTunFakeIp === true") ||
    !safeLookupFn.includes('lookupOptions.protocol === "https:"') ||
    !safeLookupFn.includes("isTrustedTunFakeIpUpdateHost(hostname)") ||
    !safeLookupFn.includes("isTunFakeIpv4Address(entry.address)") ||
    !safeLookupFn.includes("hasActiveTunFakeIpInterface(")
  ) {
    violations.push(
      `[${guardId}] createSafeDirectLookup in ${rels.updateFetch} must gate TUN Fake-IP allowances behind allowTrustedTunFakeIp, https:, trusted update host, 198.18.0.0/15, and an active local TUN interface (#1253).`,
    );
  }

  const caseInsensitiveFn = readTsMethodBody(
    loaded.modelsStorage,
    "isCaseInsensitivePlatform",
  );
  if (
    !caseInsensitiveFn ||
    !caseInsensitiveFn.includes('"win32"') ||
    !caseInsensitiveFn.includes('"darwin"')
  ) {
    violations.push(
      `[${guardId}] isCaseInsensitivePlatform in ${rels.modelsStorage} must treat both win32 and darwin as case-insensitive (#1259).`,
    );
  }

  const deviceNsFn = readTsMethodBody(
    loaded.modelsStorage,
    "isWindowsDeviceNamespacePath",
  );
  if (
    !deviceNsFn ||
    !deviceNsFn.includes("WINDOWS_DEVICE_NAMESPACE_PREFIX") ||
    !deviceNsFn.includes("WINDOWS_NT_OBJECT_PREFIX") ||
    !deviceNsFn.includes("WINDOWS_EXTENDED_ANY_PREFIX")
  ) {
    violations.push(
      `[${guardId}] isWindowsDeviceNamespacePath in ${rels.modelsStorage} must reject Win32 device, NT object, and non-standard extended namespace paths (#1259).`,
    );
  }

  const absPlatformFn = readTsMethodBody(
    loaded.modelsStorage,
    "isAbsolutePlatformPath",
  );
  if (
    !absPlatformFn ||
    !absPlatformFn.includes("isWindowsDeviceNamespacePath(")
  ) {
    violations.push(
      `[${guardId}] isAbsolutePlatformPath in ${rels.modelsStorage} must reject Win32 device namespace paths (#1259).`,
    );
  }

  const disallowedWinFn = readTsMethodBody(
    loaded.workspaceGrants,
    "isDisallowedWindowsWorkspaceRoot",
  );
  if (
    !disallowedWinFn ||
    !disallowedWinFn.includes("isWindowsDeviceNamespacePath(") ||
    !disallowedWinFn.includes("stripWindowsExtendedPrefix(")
  ) {
    violations.push(
      `[${guardId}] isDisallowedWindowsWorkspaceRoot in ${rels.workspaceGrants} must reject device namespace paths and normalize stripped extended prefixes (#1259).`,
    );
  }

  const validateGrantFn = readTsMethodBody(
    loaded.workspaceGrants,
    "validateWorkspaceGrantPath",
  );
  if (
    !validateGrantFn ||
    !validateGrantFn.includes("isDisallowedWindowsWorkspaceRoot(") ||
    !/isWithinWorkspaceGrant\s*\(\s*normalized\s*,\s*normalizedHome\b/.test(
      validateGrantFn,
    ) ||
    !/isWithinWorkspaceGrant\s*\(\s*normalized\s*,\s*canonicalBlocked\b/.test(
      validateGrantFn,
    )
  ) {
    violations.push(
      `[${guardId}] validateWorkspaceGrantPath in ${rels.workspaceGrants} must enforce isDisallowedWindowsWorkspaceRoot() and reject ancestor paths enclosing normalizedHome or canonicalBlocked (#1277).`,
    );
  }

  const wsIdFn = readTsMethodBody(
    loaded.workspaceInspector,
    "workspaceIdForRealPath",
  );
  if (
    !wsIdFn ||
    !wsIdFn.includes("normalizeWorkspacePath(") ||
    !wsIdFn.includes(".toLowerCase()")
  ) {
    violations.push(
      `[${guardId}] workspaceIdForRealPath in ${rels.workspaceInspector} must normalize win32 extended/UNC paths via normalizeWorkspacePath() before case folding (#1259).`,
    );
  }

  const autoRootFn = readTsMethodBody(
    loaded.workspaceInspector,
    "isDisallowedAutoWorkspaceRoot",
  );
  if (
    !autoRootFn ||
    !autoRootFn.includes("isDisallowedWindowsWorkspaceRoot(") ||
    !autoRootFn.includes("isCaseInsensitivePlatform(")
  ) {
    violations.push(
      `[${guardId}] isDisallowedAutoWorkspaceRoot in ${rels.workspaceInspector} must enforce isDisallowedWindowsWorkspaceRoot() and isCaseInsensitivePlatform() folding (#1259).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: { checkedFiles: Object.values(rels) },
    violations,
    ratchetDownCandidates: [],
  };
}

export function runWave2SecurityRatchets(repoRoot = REPO_ROOT_DEFAULT) {
  const checks = [
    checkChromeExtensionCdpTakeoverBoundary(repoRoot),
    checkVoiceMeetingCoachIsolationBoundary(repoRoot),
    checkPrivacyAirlockStrictJsonBoundary(repoRoot),
    checkReadOnlyGitAndPrecheckConfinement(repoRoot),
    checkDesktopWorkspacePathAndTunFakeIpBoundary(repoRoot),
  ];
  return {
    ok: checks.every((c) => c.ok),
    checks,
    violations: checks.flatMap((c) => c.violations),
    ratchetDownCandidates: checks.flatMap((c) => c.ratchetDownCandidates),
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const wantJson = process.argv.slice(2).includes("--json");
  const out = runWave2SecurityRatchets();
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    for (const c of out.checks) {
      process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${c.id}\n`);
    }
    for (const err of out.violations) {
      process.stderr.write(`  * ${err}\n`);
    }
  }
  process.exitCode = out.ok ? 0 : 1;
}
