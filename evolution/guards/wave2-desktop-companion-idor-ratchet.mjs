#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for Desktop Keychain / Companion LiveKit
// proxy isolation and TeamHub Companion SSRF/Air-Gap DoS & Enterprise Document IDOR:
// - Guard 39: Desktop macOS passive Keychain probe avoidance (#1393 / PR #1414,
//   zero-debt) + Companion LiveKit proxy auth & method/path allowlist (#1408, monotonic)
// - Guard 40: TeamHub Companion endpoint/HTTP SSRF & per-account Air-Gap isolation
//   (#1399, monotonic) + multi-human Enterprise Document IDOR boundary (#1398, monotonic)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  findTsBodyOpenBrace,
  readAllNonTestGoInDir,
  readBalancedBraces,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

export function readTsFunctionBlock(strippedTs, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(?:^|\\n)[ \\t]*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
    "gm",
  );
  let m;
  while ((m = re.exec(strippedTs)) !== null) {
    let i = m.index + m[0].length;
    let parenDepth = 1;
    while (i < strippedTs.length && parenDepth > 0) {
      if (strippedTs[i] === "(") parenDepth += 1;
      else if (strippedTs[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const openIdx = findTsBodyOpenBrace(strippedTs, i);
    if (openIdx < 0) continue;
    const body = readBalancedBraces(strippedTs, openIdx);
    if (body) return strippedTs.slice(m.index, openIdx) + body;
  }

  // Also support `const fnName = (...) => { ... }` or single-expression arrow functions.
  const arrowRe = new RegExp(
    `(?:^|\\n)[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*=\\s*(?:async\\s+)?\\(`,
    "gm",
  );
  let am;
  while ((am = arrowRe.exec(strippedTs)) !== null) {
    let i = am.index + am[0].length;
    let parenDepth = 1;
    while (i < strippedTs.length && parenDepth > 0) {
      if (strippedTs[i] === "(") parenDepth += 1;
      else if (strippedTs[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const arrowIdx = strippedTs.indexOf("=>", i);
    if (arrowIdx < 0) continue;
    let bodyStart = arrowIdx + 2;
    while (bodyStart < strippedTs.length && /\s/.test(strippedTs[bodyStart])) {
      bodyStart += 1;
    }
    if (strippedTs[bodyStart] === "{") {
      const body = readBalancedBraces(strippedTs, bodyStart);
      if (body) return strippedTs.slice(am.index, bodyStart) + body;
    } else {
      const semiIdx = strippedTs.indexOf(";", bodyStart);
      const nlIdx = strippedTs.indexOf("\n", bodyStart);
      const endIdx =
        semiIdx >= 0 && (nlIdx < 0 || semiIdx < nlIdx)
          ? semiIdx + 1
          : nlIdx >= 0
            ? nlIdx
            : strippedTs.length;
      return strippedTs.slice(am.index, endIdx);
    }
  }
  return readTsMethodBlock(strippedTs, fnName);
}

function tsHelperBodyReachesProbe(
  methodBody,
  fullStrippedTs,
  visited = new Set(),
) {
  if (!methodBody) return false;
  const probeRe =
    /#probeSafeStorageUnavailableReason\s*\(|(?:#safeStorage|safeStorage)\s*!?\s*\??\.\s*isEncryptionAvailable\s*\(/;
  if (probeRe.test(methodBody)) return true;
  const helperCallRe = /\bthis\.(#[A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = helperCallRe.exec(methodBody)) !== null) {
    const callee = m[1];
    if (visited.has(callee)) continue;
    visited.add(callee);
    const calleeBody = readTsMethodBlock(fullStrippedTs, callee);
    if (
      calleeBody &&
      tsHelperBodyReachesProbe(calleeBody, fullStrippedTs, visited)
    ) {
      return true;
    }
  }
  return false;
}

function probeCallIsGuardedAgainstDarwin(methodBody, probeIdx) {
  const beforeProbe = methodBody.slice(0, probeIdx);
  // Pattern A: Top-level `if (... === "darwin") { ... return ... }` strictly before probeIdx.
  const darwinEqRe =
    /\bif\s*\([^)]*===?\s*["']darwin["'][^)]*\)\s*(\{|return\b)/g;
  let m;
  while ((m = darwinEqRe.exec(beforeProbe)) !== null) {
    if (m[1] === "return") return true;
    const braceIdx = m.index + m[0].length - 1;
    const branch = readBalancedBraces(beforeProbe, braceIdx);
    if (branch && /\breturn\b/.test(branch)) return true;
  }
  // Pattern B: probeIdx sits strictly inside an `if (... !== "darwin") { ... }` guard.
  const darwinNeqRe = /\bif\s*\([^)]*!==?\s*["']darwin["'][^)]*\)\s*\{/g;
  while ((m = darwinNeqRe.exec(methodBody)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const branch = readBalancedBraces(methodBody, braceIdx);
    if (branch && probeIdx > braceIdx && probeIdx < braceIdx + branch.length) {
      return true;
    }
  }
  return false;
}

function darwinGuardPrecedesProbe(methodBody, fullStrippedTs, depth = 0) {
  if (!methodBody || depth > 2) return false;
  // Inspect EVERY direct probe call in methodBody (never stop at the first match, #1471).
  const probeRe =
    /#probeSafeStorageUnavailableReason\s*\(|(?:#safeStorage|safeStorage)\s*!?\s*\??\.\s*isEncryptionAvailable\s*\(/g;
  let pm;
  let sawDirectProbe = false;
  while ((pm = probeRe.exec(methodBody)) !== null) {
    sawDirectProbe = true;
    if (!probeCallIsGuardedAgainstDarwin(methodBody, pm.index)) {
      return false;
    }
  }

  // Also check delegation to passive helpers like #passiveUnavailableReason or #structuralUnavailableReason.
  const passiveCallRe = /\bthis\.(#[A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = passiveCallRe.exec(methodBody)) !== null) {
    const callee = cm[1];
    if (callee === "#probeSafeStorageUnavailableReason") continue;
    if (probeCallIsGuardedAgainstDarwin(methodBody, cm.index)) continue;
    const calleeBody = readTsMethodBlock(fullStrippedTs, callee);
    if (
      calleeBody &&
      calleeBody !== methodBody &&
      !darwinGuardPrecedesProbe(calleeBody, fullStrippedTs, depth + 1)
    ) {
      return false;
    }
  }
  return sawDirectProbe || true;
}

function collectReachableTsBodies(rootBody, strippedTs, maxDepth = 3) {
  if (!rootBody) return [];
  const collected = [rootBody];
  const visited = new Set();
  const queue = [{ body: rootBody, depth: 0 }];
  while (queue.length > 0) {
    const { body, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
    let cm;
    while ((cm = callRe.exec(body)) !== null) {
      const callee = cm[1];
      if (visited.has(callee)) continue;
      visited.add(callee);
      const nextBody = readTsFunctionBlock(strippedTs, callee);
      if (nextBody && nextBody !== body) {
        collected.push(nextBody);
        queue.push({ body: nextBody, depth: depth + 1 });
      }
    }
  }
  return collected;
}

function tsLiveKitHelperVerified(fnBody, strippedTs, depth = 0) {
  if (!fnBody || depth > 2) return false;
  // Strip function declaration headers so `function authenticateLiveKitProxyRequest(...)`
  // never satisfies a verification call pattern on its own definition.
  const withoutDeclHeaders = fnBody.replace(
    /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_]\w*\s*\([^)]*\)/g,
    "",
  );
  const cryptoOrStoreVerifyRe =
    /\b(?:createHmac|timingSafeEqual|jwtVerify|verifyJwt|verifyToken|verifyAccessToken|verifyLiveKit\w*|validateLiveKit\w*|consumeLiveKit\w*|verifySignature|verifySigned\w*)\s*\(|\bdeps\.(?:verify\w*|validate\w*|authenticateLiveKitToken\w*)\s*\(/i;
  if (cryptoOrStoreVerifyRe.test(withoutDeclHeaders)) return true;

  const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = callRe.exec(withoutDeclHeaders)) !== null) {
    const callee = m[1];
    if (callee === "authenticateLiveKitProxyRequest") continue;
    if (!/(?:Auth|Verify|Validate|Token|Sign|LiveKit|Device)/i.test(callee)) {
      continue;
    }
    const helperBody = readTsFunctionBlock(strippedTs, callee);
    if (
      helperBody &&
      helperBody !== fnBody &&
      tsLiveKitHelperVerified(helperBody, strippedTs, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function tsSegmentAllowsRtcPathOnly(preRequester, strippedTs, depth = 0) {
  if (!preRequester || depth > 2) return false;
  if (
    /["']\/rtc(?:\/validate)?["']|\/\\\/rtc\b/.test(preRequester) &&
    !/["']\/twirp\b/.test(preRequester)
  ) {
    return true;
  }
  // Check referenced module constants (e.g. ALLOWED_LIVEKIT_PATHS) or helpers.
  const identRe = /\b([A-Za-z_]\w*(?:Path|Route|SubPath|Rtc|LiveKit)\w*)\b/gi;
  const seen = new Set();
  let m;
  while ((m = identRe.exec(preRequester)) !== null) {
    const ident = m[1];
    if (seen.has(ident)) continue;
    seen.add(ident);
    const fnBlock = readTsFunctionBlock(strippedTs, ident);
    if (
      fnBlock &&
      fnBlock !== preRequester &&
      tsSegmentAllowsRtcPathOnly(fnBlock, strippedTs, depth + 1)
    ) {
      return true;
    }
    const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const constRe = new RegExp(
      `\\b(?:const|let)\\s+${escaped}\\b[^;\\n]*`,
      "g",
    );
    let cm;
    while ((cm = constRe.exec(strippedTs)) !== null) {
      const declTail = strippedTs.slice(cm.index, cm.index + 400);
      if (
        /["']\/rtc(?:\/validate)?["']|\/\\\/rtc\b/.test(declTail) &&
        !/["']\/twirp\b/.test(declTail)
      ) {
        return true;
      }
    }
  }
  return false;
}

function tsSegmentRestrictsHttpMethods(preRequester, strippedTs, depth = 0) {
  if (!preRequester || depth > 2) return false;
  const hasExplicitGetCheck =
    /(?:!==?|===?)\s*["']GET["']/.test(preRequester) ||
    /\bALLOWED_LIVEKIT_METHODS\b|\bisAllowedLiveKitMethod\b/.test(preRequester);
  const permitsMutatingMethods = /["'](?:POST|PUT|DELETE|PATCH)["']/.test(
    preRequester,
  );
  if (hasExplicitGetCheck && !permitsMutatingMethods) return true;

  const callRe = /\b([A-Za-z_]\w*Method\w*)\s*\(/gi;
  let m;
  while ((m = callRe.exec(preRequester)) !== null) {
    const fnBlock = readTsFunctionBlock(strippedTs, m[1]);
    if (
      fnBlock &&
      fnBlock !== preRequester &&
      tsSegmentRestrictsHttpMethods(fnBlock, strippedTs, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard 39 (#1393 / PR #1414 zero-debt + #1408 monotonic subset):
 * - Zero-debt (#1393): Locks `apps/desktop/src/main/companion-vault-keys.ts` so
 *   passive `getStatus()`, `hasCachedVaultKey()`, `isEncryptionAvailable()`, and
 *   `#structuralUnavailableReason()` never trigger synchronous macOS Keychain
 *   probes (`safeStorage.isEncryptionAvailable()`) on `darwin`, while preserving
 *   explicit safeStorage checks inside `storeVaultKey()` and `loadVaultKey()`.
 * - Monotonic (#1408): Tracks Companion LiveKit reverse proxy hardening in
 *   `apps/desktop/src/main/companion/livekit-proxy.ts` until arbitrary >=16-char
 *   `?access_token=` auth bypass and unrestricted HTTP method/path proxying are fixed.
 */
export function checkDesktopKeychainAndCompanionLiveKitProxyBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "desktop-keychain-and-companion-livekit-proxy-boundary";
  const rels = {
    vaultKeys: "apps/desktop/src/main/companion-vault-keys.ts",
    livekitProxy: "apps/desktop/src/main/companion/livekit-proxy.ts",
  };
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[k] = stripCStyleComments(fs.readFileSync(abs, "utf8"));
  }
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

  // 1. Zero-debt (#1393 / PR #1414 / #1471): Passive Companion vault status checks must stay lazy on darwin.
  const structuralBody = readTsMethodBlock(
    loaded.vaultKeys,
    "#structuralUnavailableReason",
  );
  if (
    structuralBody &&
    tsHelperBodyReachesProbe(structuralBody, loaded.vaultKeys)
  ) {
    violations.push(
      `[${guardId}] #structuralUnavailableReason in ${rels.vaultKeys} must not call safeStorage.isEncryptionAvailable() or #probeSafeStorageUnavailableReason() synchronously (#1393/#1471).`,
    );
  }
  for (const passiveMethod of [
    "getStatus",
    "hasCachedVaultKey",
    "isEncryptionAvailable",
  ]) {
    const methodBody = readTsMethodBlock(loaded.vaultKeys, passiveMethod);
    if (
      !methodBody ||
      !darwinGuardPrecedesProbe(methodBody, loaded.vaultKeys)
    ) {
      violations.push(
        `[${guardId}] ${passiveMethod}() in ${rels.vaultKeys} must guard darwin lazily and avoid synchronous safeStorage.isEncryptionAvailable() probes during passive checks (#1393).`,
      );
    }
  }
  for (const explicitMethod of ["storeVaultKey", "loadVaultKey"]) {
    const methodBody = readTsMethodBlock(loaded.vaultKeys, explicitMethod);
    if (
      !methodBody ||
      !/#probeSafeStorageUnavailableReason\s*\(|\bisEncryptionAvailable\s*\(/.test(
        methodBody,
      )
    ) {
      violations.push(
        `[${guardId}] ${explicitMethod}() in ${rels.vaultKeys} must explicitly verify OS keychain encryption availability before persisting or decrypting vault keys (#1393).`,
      );
    }
  }

  // 2. Monotonic (#1408): LiveKit proxy auth & HTTP method/path allowlist.
  const observedGaps = [];
  const authFn = readTsFunctionBlock(
    loaded.livekitProxy,
    "authenticateLiveKitProxyRequest",
  );
  const httpProxyFn = readTsFunctionBlock(
    loaded.livekitProxy,
    "handleLiveKitHttpProxy",
  );
  const upgradeProxyFn = readTsFunctionBlock(
    loaded.livekitProxy,
    "handleLiveKitUpgrade",
  );

  const authRoots = authFn
    ? [authFn]
    : [httpProxyFn, upgradeProxyFn].filter(Boolean);
  const authSurface = authRoots
    .flatMap((root) => collectReachableTsBodies(root, loaded.livekitProxy, 3))
    .join("\n");
  const usesQueryAccessToken =
    /(?:\.get\s*\(\s*["']access_token["']\s*\)|\[\s*["']access_token["']\s*\]|["']access_token["'])/.test(
      authSurface,
    );
  const returnsFakeLengthOnlyDevice =
    /\.length\s*>=\s*\d+/.test(authSurface) &&
    /return\s+["']livekit-rtc["']/.test(authSurface);
  const authHardened =
    Boolean(httpProxyFn && upgradeProxyFn) &&
    !returnsFakeLengthOnlyDevice &&
    (!usesQueryAccessToken ||
      tsLiveKitHelperVerified(authSurface, loaded.livekitProxy));
  if (!authHardened) {
    observedGaps.push("livekit-proxy:arbitrary-access-token-bypass");
  }

  const httpReqIdx = httpProxyFn ? httpProxyFn.indexOf("requester(") : -1;
  const httpPreReq =
    httpProxyFn && httpReqIdx >= 0 ? httpProxyFn.slice(0, httpReqIdx) : "";
  const wsReqIdx = upgradeProxyFn ? upgradeProxyFn.indexOf("requester(") : -1;
  const wsPreReq =
    upgradeProxyFn && wsReqIdx >= 0 ? upgradeProxyFn.slice(0, wsReqIdx) : "";

  const httpMethodLocked = tsSegmentRestrictsHttpMethods(
    httpPreReq,
    loaded.livekitProxy,
  );
  const httpPathLocked = tsSegmentAllowsRtcPathOnly(
    httpPreReq,
    loaded.livekitProxy,
  );
  const wsPathLocked = tsSegmentAllowsRtcPathOnly(
    wsPreReq,
    loaded.livekitProxy,
  );
  if (!httpMethodLocked || !httpPathLocked || !wsPathLocked) {
    observedGaps.push("livekit-proxy:unrestricted-http-method-and-path");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "desktop_companion_livekit_proxy_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.desktop_companion_livekit_proxy_legacy_gaps,
    violationMessages: {
      "livekit-proxy:arbitrary-access-token-bypass": `[${guardId}] ${rels.livekitProxy} must not grant access on arbitrary >=16-char ?access_token= strings; require signed/issued device-bound token verification or paired Companion Bearer auth (#1408).`,
      "livekit-proxy:unrestricted-http-method-and-path": `[${guardId}] handleLiveKitHttpProxy and handleLiveKitUpgrade in ${rels.livekitProxy} must restrict proxied methods to GET/WS Upgrade and paths to /rtc and /rtc/validate (#1408).`,
    },
    ratchetReason: (gap) =>
      `Desktop Companion LiveKit proxy gap "${gap}" is now fixed; tighten desktop_companion_livekit_proxy_legacy_gaps in ratchet-baselines.json (#1408).`,
  });
  violations.push(...monotonic.violations);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function stripSqlComments(sql) {
  return sql.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    match.startsWith("'") ? match : match.replace(/[^\n]/g, " "),
  );
}

/**
 * Extracts the latest Up-migration SQL body for a dollar-quoted PostgreSQL
 * function definition (ignoring `-- +goose Down` sections).
 */
export function extractLatestSqlFunctionBody(migrationsDir, fnName) {
  if (!fs.existsSync(migrationsDir)) return null;
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fnRe = new RegExp(
    `\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${escaped}\\s*\\([^)]*\\)[\\s\\S]*?\\bAS\\s+(\\$[A-Za-z0-9_]*\\$)`,
    "gi",
  );
  let latest = null;
  for (const fileName of files) {
    const raw = fs.readFileSync(path.join(migrationsDir, fileName), "utf8");
    const downMatch = /^--\s*\+goose\s+Down\b/im.exec(raw);
    const upOnly = downMatch ? raw.slice(0, downMatch.index) : raw;
    const stripped = stripSqlComments(upOnly);

    fnRe.lastIndex = 0;
    let m;
    while ((m = fnRe.exec(stripped)) !== null) {
      const tag = m[1];
      const bodyStart = m.index + m[0].length;
      const bodyEnd = stripped.indexOf(tag, bodyStart);
      if (bodyEnd > bodyStart) {
        latest = {
          fileName,
          body: stripped.slice(bodyStart, bodyEnd),
        };
      }
    }
  }
  return latest;
}

function goBodyUsesNetaddrValidation(fnBody, pkgCombinedGo, depth = 0) {
  if (!fnBody || depth > 2) return false;
  if (
    /\bnetaddr\.(?:Validate\w*|Check\w*|Parse\w*|Resolve\w*|PolicyPublicOnly|NewHTTPClient|DialContext)\b/.test(
      fnBody,
    )
  ) {
    return true;
  }
  const callRe = /\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = callRe.exec(fnBody)) !== null) {
    const callee = m[1];
    if (
      !/(?:Endpoint|URL|Url|Host|Companion|Validate|Normalize)/i.test(callee)
    ) {
      continue;
    }
    const helperBody = readGoFnBlock(pkgCombinedGo, callee);
    if (
      helperBody &&
      helperBody !== fnBody &&
      goBodyUsesNetaddrValidation(helperBody, pkgCombinedGo, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function checkRedirectFieldBlocksAllRedirects(surface, pkgCombinedGo) {
  const crRe = /\bCheckRedirect\s*:\s*/g;
  const errReturnRe =
    /\breturn\s+(?:http\.ErrUseLastResponse|Err\w+|errors\.New\s*\(|fmt\.Errorf\s*\()/;
  let m;
  while ((m = crRe.exec(surface)) !== null) {
    const after = surface.slice(m.index + m[0].length);
    let body = null;
    if (/^func\b/.test(after)) {
      const openIdx = after.indexOf("{");
      if (openIdx >= 0) body = readBalancedBraces(after, openIdx);
    } else {
      const refMatch = /^(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/.exec(after);
      if (refMatch) {
        body = readGoFnBlock(pkgCombinedGo, refMatch[1]);
      }
    }
    if (body && !/\breturn\s+nil\b/.test(body) && errReturnRe.test(body)) {
      return true;
    }
  }
  return false;
}

function goCloudClientHardened(fnBody, pkgCombinedGo) {
  if (!fnBody) return false;
  const collected = [fnBody];
  const callRe = /\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = callRe.exec(fnBody)) !== null) {
    const callee = m[1];
    if (!/(?:Client|Transport|Dial|Redirect|HTTP|Cloud)/i.test(callee)) {
      continue;
    }
    const helperBody = readGoFnBlock(pkgCombinedGo, callee);
    if (helperBody && helperBody !== fnBody) {
      collected.push(helperBody);
    }
  }
  const surface = collected.join("\n");
  const usesNetaddrDial =
    /\bnetaddr\.(?:NewHTTPClient|DialContext|NewTransport|PolicyPublicOnly)\b/.test(
      surface,
    );
  if (!usesNetaddrDial) return false;

  const hasExplicitNoRedirect = checkRedirectFieldBlocksAllRedirects(
    surface,
    pkgCombinedGo,
  );
  const constructsFreshHttpClient = /&http\.Client\s*\{/.test(surface);
  const usesNetaddrClientDirectly =
    /\bnetaddr\.NewHTTPClient\s*\(/.test(surface) && !constructsFreshHttpClient;
  return hasExplicitNoRedirect || usesNetaddrClientDirectly;
}

function sqlResolveHumanDocAccessIsScoped(sqlBody) {
  if (!sqlBody) return false;
  // Remove single-level CASE WHEN ... jsonb_build_array ... END provenance blocks
  // so provenance-only owner_actor_id projections never mask missing WHERE filters.
  const withoutProvenanceJson = sqlBody.replace(
    /\bCASE\s+WHEN(?:(?!\bCASE\b)[\s\S])*?jsonb_build_array(?:(?!\bCASE\b)[\s\S])*?\bEND\b/gi,
    " ",
  );
  // Inspect EVERY UNION / UNION ALL branch independently so appending a dead
  // `UNION ALL SELECT ... FROM room_members WHERE false` cannot mask a blanket branch (#1471).
  const branches = withoutProvenanceJson.split(/\bUNION(?:\s+ALL)?\b/i);
  const docActorBranches = branches.filter(
    (b) => /\bFROM\s+documents\b/i.test(b) || /\bJOIN\s+documents\b/i.test(b),
  );
  if (docActorBranches.length === 0) return false;

  return docActorBranches.every((branch) => {
    const hasOwnershipPredicate =
      /\bowner_actor_id\s*=/.test(branch) ||
      /=\s*[a-z_]+\.owner_actor_id\b/.test(branch);
    const hasCollaborativeScope =
      /\b(?:active_room_members|room_members|document_shares|document_access_grants|document_share_links|work_item_assignments|work_item_access_grants|tenant_members)\b/i.test(
        branch,
      ) || /\bbinding_kind\s*=\s*'room'/i.test(branch);
    return hasOwnershipPredicate || hasCollaborativeScope;
  });
}

function inspectCurrentActorAccessBlankets(fnBody) {
  if (!fnBody) {
    return { hasHumanBlanket: true, hasAgentBlanket: true };
  }
  const branches = fnBody.split(/\bUNION(?:\s+ALL)?\b/i);
  let hasHumanBlanket = false;
  let hasAgentBlanket = false;
  const scopeGuardRe =
    /\b(?:owner_actor_id|sponsor_actor_id|active_room_members|room_members|document_context_bindings|document_shares|document_access_grants|document_share_links|work_item_assignments|work_item_access_grants|resolve_human_document_access|tenant_members)\b|\bNOT\s+EXISTS\b|\bCOUNT\s*\(/i;

  for (const branch of branches) {
    // Skip CTE definitions before the actual SELECT union branches.
    const selectIdx = branch.search(/\bSELECT\s+true\b/i);
    const segment = selectIdx >= 0 ? branch.slice(selectIdx) : branch;
    if (
      /\bJOIN\s+actors\b/i.test(segment) &&
      /\bkind\s*=\s*'human'/i.test(segment) &&
      !scopeGuardRe.test(segment)
    ) {
      hasHumanBlanket = true;
    }
    if (
      /\bJOIN\s+agent_registrations\b/i.test(segment) &&
      !scopeGuardRe.test(segment)
    ) {
      hasAgentBlanket = true;
    }
  }
  return { hasHumanBlanket, hasAgentBlanket };
}

/**
 * Guard 40 (#1399 + #1398 monotonic subset):
 * - Monotonic (#1399): Tracks TeamHub Companion `endpoint_url` `secguard-go/netaddr`
 *   validation, `NewCloudClient` SSRF-safe dialer + redirect blocking
 *   (`http.ErrUseLastResponse`), and per-`(tenant_id, account_id)` `IsAirGapped`
 *   scoping (forbidding global unscoped `HasAnyAirGapped` cross-tenant DoS).
 * - Monotonic (#1398): Tracks multi-human Enterprise Document IDOR across SQL
 *   `resolve_human_document_access_v2`, Go `CanReadInTx`, and Go `currentActorAccess`
 *   blanket same-tenant human/agent `UNION ALL` branches.
 */
export function checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "teamhub-companion-ssrf-dos-and-enterprise-doc-idor-boundary";
  const rels = {
    companionConfig: "apps/teamhub/internal/config/companion.go",
    cloudHttp: "apps/teamhub/internal/companionclient/cloud_http.go",
    companionService: "apps/teamhub/internal/companionclient/service.go",
    docAccess: "apps/teamhub/internal/document/access.go",
  };
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[k] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
  const migrationsDir = path.join(repoRoot, "apps/teamhub/migrations");
  if (!fs.existsSync(migrationsDir)) {
    missing.push(
      `[${guardId}] Missing required directory: apps/teamhub/migrations`,
    );
  }
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const observedGaps = [];
  const configCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/config"),
  );
  const companionCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/companionclient"),
  );

  // 1. #1399 Companion endpoint_url netaddr SSRF validation.
  const normConfigFn = readGoFnBlock(
    loaded.companionConfig,
    "NormalizeCompanionEndpoint",
  );
  const normSvcFn = readGoFnBlock(
    loaded.companionService,
    "normalizeEndpointURL",
  );
  const updateCfgFn = readGoFnBlock(loaded.companionService, "UpdateConfig");
  const endpointValidated =
    goBodyUsesNetaddrValidation(normConfigFn, configCombined) ||
    goBodyUsesNetaddrValidation(normSvcFn, companionCombined) ||
    goBodyUsesNetaddrValidation(updateCfgFn, companionCombined);
  if (!endpointValidated) {
    observedGaps.push("companion-ssrf:endpoint-netaddr-validation");
  }

  // 2. #1399 NewCloudClient netaddr SSRF dialer + CheckRedirect blocking.
  const newCloudFn = readGoFnBlock(loaded.cloudHttp, "NewCloudClient");
  if (!goCloudClientHardened(newCloudFn, companionCombined)) {
    observedGaps.push("companion-ssrf:cloud-http-netaddr-no-redirect");
  }

  // 3. #1399 IsAirGapped must not fall through to global unscoped HasAnyAirGapped.
  const isAirGappedFn = readGoFnBlock(loaded.companionService, "IsAirGapped");
  if (
    !isAirGappedFn ||
    /\bHasAny(?:Companion)?AirGapped\s*\(/.test(isAirGappedFn)
  ) {
    observedGaps.push("companion-dos:global-unscoped-airgap");
  }

  // 4. #1398 SQL resolve_human_document_access_v2 latest Up-migration scoping.
  const latestAccessSql = extractLatestSqlFunctionBody(
    migrationsDir,
    "resolve_human_document_access_v2",
  );
  if (
    !latestAccessSql ||
    !sqlResolveHumanDocAccessIsScoped(latestAccessSql.body)
  ) {
    observedGaps.push("teamhub-doc-idor:sql-resolve-human-document-access-v2");
  }

  // 5. #1398 Go CanReadInTx scoping.
  const canReadFn = readGoFnBlock(loaded.docAccess, "CanReadInTx");
  const canReadScoped = Boolean(
    canReadFn &&
    (/\bresolve_human_document_access_v2\s*\(/.test(canReadFn) ||
      /\bcurrentActorAccess\s*\(/.test(canReadFn) ||
      /\bowner_actor_id\b/.test(canReadFn)),
  );
  if (!canReadScoped) {
    observedGaps.push("teamhub-doc-idor:go-can-read-in-tx");
  }

  // 6. #1398 Go currentActorAccess blanket human / agent UNION ALL branches.
  const actorAccessFn = readGoFnBlock(loaded.docAccess, "currentActorAccess");
  const blankets = inspectCurrentActorAccessBlankets(actorAccessFn);
  if (blankets.hasHumanBlanket) {
    observedGaps.push("teamhub-doc-idor:go-current-actor-access-human-blanket");
  }
  if (blankets.hasAgentBlanket) {
    observedGaps.push("teamhub-doc-idor:go-current-actor-access-agent-blanket");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "teamhub_companion_ssrf_and_doc_idor_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.teamhub_companion_ssrf_and_doc_idor_legacy_gaps,
    violationMessages: {
      "companion-dos:global-unscoped-airgap": `[${guardId}] IsAirGapped in ${rels.companionService} must scope personal air_gapped per (tenant_id, account_id) without falling back to global unscoped HasAnyAirGapped (#1399).`,
      "companion-ssrf:cloud-http-netaddr-no-redirect": `[${guardId}] NewCloudClient in ${rels.cloudHttp} must use secguard-go/netaddr safe dialing and block 3xx redirects via http.ErrUseLastResponse (#1399).`,
      "companion-ssrf:endpoint-netaddr-validation": `[${guardId}] Companion endpoint_url normalization in ${rels.companionConfig}/${rels.companionService} must validate endpoints with secguard-go/netaddr (#1399).`,
      "teamhub-doc-idor:go-can-read-in-tx": `[${guardId}] CanReadInTx in ${rels.docAccess} must enforce document ownership/sharing (e.g. via resolve_human_document_access_v2) instead of granting same-tenant read access to all humans (#1398).`,
      "teamhub-doc-idor:go-current-actor-access-agent-blanket": `[${guardId}] currentActorAccess in ${rels.docAccess} must not include an unscoped tenant-wide agent_registrations UNION ALL grant without ownership/room/binding checks (#1398).`,
      "teamhub-doc-idor:go-current-actor-access-human-blanket": `[${guardId}] currentActorAccess in ${rels.docAccess} must not include an unscoped tenant-wide human UNION ALL grant without ownership/room/share checks (#1398).`,
      "teamhub-doc-idor:sql-resolve-human-document-access-v2": `[${guardId}] Latest Up-migration definition of public.resolve_human_document_access_v2 must restrict document access by owner_actor_id/room membership/explicit shares instead of granting same-tenant owner access to every human (#1398).`,
    },
    ratchetReason: (gap) =>
      `TeamHub Companion SSRF/DoS or Document IDOR gap "${gap}" is now fixed; tighten teamhub_companion_ssrf_and_doc_idor_legacy_gaps in ratchet-baselines.json (#1398/#1399).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      latestResolveHumanDocMigration: latestAccessSql?.fileName ?? null,
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const checks = [
    checkDesktopKeychainAndCompanionLiveKitProxyBoundary(),
    checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(),
  ];
  const violations = checks.flatMap((item) => item.violations);
  const ratchetDownCandidates = checks.flatMap(
    (item) => item.ratchetDownCandidates,
  );
  const report = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const item of checks) {
      process.stdout.write(`${item.ok ? "PASS" : "FAIL"} ${item.id}\n`);
    }
    for (const msg of violations) {
      process.stderr.write(`  - ${msg}\n`);
    }
  }
  process.exitCode = report.ok ? 0 : 1;
}
