#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for cross-platform Mobile/Desktop
// deep-link route parity and TeamHub cross-human auth / enterprise RBAC:
// - Guard 31: Android / iOS / Desktop <-> Go Core lingerx:// deep-link route
//   parity (#1323)
// - Guard 32: TeamHub AnotherMe SponsorActorID ownership binding (#1316),
//   ExternalNonOwner isolation across Agent CLI files & Tracking Items (#1317),
//   and Enterprise deployment-global secret/config RBAC (#1320)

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

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function stripCStyleComments(source) {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (ch === '"' && source.slice(i, i + 3) === '"""') {
      out += '"""';
      i += 3;
      while (i < source.length) {
        if (source.slice(i, i + 3) === '"""') {
          out += '"""';
          i += 3;
          break;
        }
        out += source[i];
        i += 1;
      }
      continue;
    }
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
      let depth = 1;
      out += "  ";
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          out += "  ";
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          out += "  ";
          i += 2;
        } else {
          out += source[i] === "\n" ? "\n" : " ";
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function walkFilesByExt(absDir, exts) {
  if (!fs.existsSync(absDir)) return [];
  const results = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === ".git" ||
        entry.name === "build" ||
        entry.name === "dist" ||
        entry.name === "node_modules" ||
        entry.name === "Tests" ||
        entry.name === "__tests__"
      ) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (
        exts.some((ext) => entry.name.endsWith(ext)) &&
        !/(?:Test|Tests|_test)\.[^.]+$/.test(entry.name) &&
        !/\.(?:test|spec)\.[^.]+$/i.test(entry.name)
      ) {
        results.push(abs);
      }
    }
  };
  walk(absDir);
  return results.sort();
}

function extractGoDeepLinkRoutes(strippedGo) {
  const kindMap = new Map();
  const constRe = /\b(Kind[A-Za-z0-9_]+)\s+(?:Kind\s+)?=\s*"([a-z0-9_-]+)"/g;
  let m;
  while ((m = constRe.exec(strippedGo)) !== null) {
    kindMap.set(m[1], m[2].toLowerCase());
  }

  const parseFn = readGoFnBlock(strippedGo, "Parse");
  if (!parseFn) return null;

  const switchIdx = parseFn.search(/\bswitch\s+route\s*\{/);
  const scanArea = switchIdx >= 0 ? parseFn.slice(switchIdx) : parseFn;
  const accepted = new Set();
  const caseRe = /\bcase\s+([^:\n]+):/g;
  while ((m = caseRe.exec(scanArea)) !== null) {
    const clause = m[1];
    const kindRefRe = /\bstring\s*\(\s*(Kind[A-Za-z0-9_]+)\s*\)/g;
    let km;
    while ((km = kindRefRe.exec(clause)) !== null) {
      const val = kindMap.get(km[1]);
      if (val) accepted.add(val);
    }
    const litRe = /"([a-z0-9_-]+)"/gi;
    let lm;
    while ((lm = litRe.exec(clause)) !== null) {
      accepted.add(lm[1].toLowerCase());
    }
  }
  return accepted;
}

function extractEmittedDeepLinkHosts(strippedSource) {
  const hosts = new Set();
  const stringLitRe =
    /(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/g;
  let sm;
  while ((sm = stringLitRe.exec(strippedSource)) !== null) {
    const literal = sm[1] ?? sm[2] ?? sm[3] ?? "";
    const uriRe = /(?:lingerx|linger):\/\/([A-Za-z0-9_-]+)(?:[/?#]|$)/gi;
    let um;
    while ((um = uriRe.exec(literal)) !== null) {
      hosts.add(um[1].toLowerCase());
    }
  }
  return [...hosts].sort();
}

function readBalancedBraces(src, openBraceIndex) {
  if (openBraceIndex < 0 || src[openBraceIndex] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") {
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

function readGoMapEntryBlock(strippedGo, keyLiteral) {
  const escaped = keyLiteral.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryRe = new RegExp(`"${escaped}"\\s*:\\s*\\{`, "m");
  const match = entryRe.exec(strippedGo);
  if (!match) return null;
  return readBalancedBraces(strippedGo, match.index + match[0].length - 1);
}

function evaluateMonotonicGaps({
  guardId,
  baselineKey,
  observedGaps,
  allowedLegacyGaps,
  violationMessages,
  ratchetReason,
}) {
  const allowedSet = new Set(allowedLegacyGaps ?? []);
  const observedSet = new Set(observedGaps);
  const violations = [];
  const ratchetDownCandidates = [];

  for (const gap of [...observedSet].sort()) {
    if (!allowedSet.has(gap)) {
      violations.push(
        violationMessages[gap] ??
          `[${guardId}] Unlisted regression gap detected: ${gap}.`,
      );
    }
  }
  for (const legacyGap of [...allowedSet].sort()) {
    if (!observedSet.has(legacyGap)) {
      ratchetDownCandidates.push({
        guard: guardId,
        file: baselineKey,
        baseline: legacyGap,
        actual: "fixed",
        reason: ratchetReason(legacyGap),
      });
    }
  }
  return { violations, ratchetDownCandidates };
}

/**
 * Guard 31 (#1323, monotonic subset): Verifies that every `lingerx://` /
 * `linger://` deep-link route host emitted by Android Kotlin, iOS Swift, and
 * Desktop companion handoff emitters is accepted by Go Core `deeplink.Parse`
 * (`mobile/internal/deeplink/deeplink.go`).
 */
export function checkMobileDeepLinkRouteParity(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "mobile-deeplink-route-parity";
  const goRel = "mobile/internal/deeplink/deeplink.go";
  const goAbs = path.join(repoRoot, goRel);
  if (!fs.existsSync(goAbs)) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: [`[${guardId}] Missing required file: ${goRel}`],
      ratchetDownCandidates: [],
    };
  }

  const strippedGo = stripGoSourceComments(fs.readFileSync(goAbs, "utf8"));
  const acceptedRoutes = extractGoDeepLinkRoutes(strippedGo);
  if (!acceptedRoutes || acceptedRoutes.size === 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: [
        `[${guardId}] Could not parse accepted routes from Parse() in ${goRel} (#1323).`,
      ],
      ratchetDownCandidates: [],
    };
  }

  const emitterGroups = [
    {
      platform: "android",
      files: walkFilesByExt(
        path.join(repoRoot, "mobile/android/app/src/main"),
        [".kt", ".java"],
      ),
    },
    {
      platform: "ios",
      files: walkFilesByExt(path.join(repoRoot, "mobile/native/ios"), [
        ".swift",
      ]),
    },
    {
      platform: "desktop",
      files: walkFilesByExt(path.join(repoRoot, "apps/desktop/src/main"), [
        ".ts",
        ".tsx",
        ".mts",
        ".js",
        ".mjs",
      ]),
    },
  ];

  const emittedByPlatform = {};
  const unsupportedSites = new Map();
  for (const group of emitterGroups) {
    const found = new Set();
    for (const absFile of group.files) {
      const stripped = stripCStyleComments(fs.readFileSync(absFile, "utf8"));
      const hosts = extractEmittedDeepLinkHosts(stripped);
      for (const host of hosts) {
        found.add(host);
        if (!acceptedRoutes.has(host)) {
          const token = `${group.platform}:${host}`;
          const relFile = path
            .relative(repoRoot, absFile)
            .split(path.sep)
            .join("/");
          if (!unsupportedSites.has(token)) {
            unsupportedSites.set(token, []);
          }
          unsupportedSites.get(token).push(relFile);
        }
      }
    }
    emittedByPlatform[group.platform] = [...found].sort();
  }

  const observedGaps = [...unsupportedSites.keys()].sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const violationMessages = {};
  for (const [token, files] of unsupportedSites.entries()) {
    const [platform, host] = token.split(":");
    violationMessages[token] =
      `[${guardId}] ${platform} emits lingerx://${host} (${files.join(", ")}) which is rejected as INVALID_DEEP_LINK (unknown_route) by ${goRel} Parse() (#1323).`;
  }
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "mobile_deeplink_route_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.mobile_deeplink_route_legacy_gaps,
    violationMessages,
    ratchetReason: (gap) =>
      `Deep-link route mismatch "${gap}" is now aligned with Go Core deeplink.Parse(); tighten mobile_deeplink_route_legacy_gaps in ratchet-baselines.json (#1323).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      acceptedRoutes: [...acceptedRoutes].sort(),
      emittedByPlatform,
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function readAllNonTestGoInDir(absDir) {
  if (!fs.existsSync(absDir)) return [];
  const sources = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".go") ||
      entry.name.endsWith("_test.go")
    ) {
      continue;
    }
    sources.push(
      stripGoSourceComments(
        fs.readFileSync(path.join(absDir, entry.name), "utf8"),
      ),
    );
  }
  return sources;
}

function authFnBindsAnotherMeSponsor(fnBody, credPkgCombined) {
  if (!fnBody) return false;
  const hasInlineSqlCase =
    /\bCASE\s+WHEN\b[\s\S]{0,240}anotherme[\s\S]{0,240}(?:user_artifact_owner_actor_id|represented_human_actor_id)/i.test(
      fnBody,
    );
  if (hasInlineSqlCase) return true;

  const hasInlineGoFix =
    /anotherme/i.test(fnBody) &&
    /SponsorActorID\s*=/.test(fnBody) &&
    /(?:UserArtifactOwnerActorID|RepresentedHumanActorID)/.test(fnBody);
  if (hasInlineGoFix) return true;

  // Accept delegation to a shared helper in agentcredential/*.go.
  const callRe = /\b([A-Za-z_]\w*)\s*\(\s*&?p\b/g;
  let m;
  while ((m = callRe.exec(fnBody)) !== null) {
    const helperBody = readGoFnBlock(credPkgCombined, m[1]);
    if (
      helperBody &&
      /anotherme/i.test(helperBody) &&
      /SponsorActorID\s*=/.test(helperBody) &&
      /(?:UserArtifactOwnerActorID|RepresentedHumanActorID)/.test(helperBody)
    ) {
      return true;
    }
  }
  return false;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractRawPathRegion(fnBody, fallbackParam = "path") {
  const sigMatch =
    /\bfunc\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(\s*([A-Za-z_]\w*)\s+string\b/.exec(
      fnBody,
    );
  const paramName = sigMatch ? sigMatch[1] : fallbackParam;
  const cutRe =
    /\bstrings\.(?:CutPrefix|TrimPrefix)\s*\([^,\n]+,\s*"\/v[01]\/tenants\/"\s*\)/;
  const cutMatch = cutRe.exec(fnBody);
  if (cutMatch) {
    return {
      paramName,
      rawRegion: fnBody.slice(0, cutMatch.index),
      hasTenantCut: true,
      postCutRegion: fnBody.slice(cutMatch.index),
    };
  }
  return {
    paramName,
    rawRegion: fnBody,
    hasTenantCut: false,
    postCutRegion: "",
  };
}

function rawRegionMatchesGlobalPrefix(
  rawRegion,
  paramName,
  prefixToken,
  isBlockHandler = false,
) {
  if (!rawRegion || !paramName) return false;
  const cleanPrefix = prefixToken.replace(/^"+|"+$/g, "").replace(/\/+$/, "");
  const escapedVar = escapeRegExp(paramName);
  const escapedPrefix = escapeRegExp(cleanPrefix);
  const hasPrefixRe = new RegExp(
    `\\bstrings\\.HasPrefix\\s*\\(\\s*${escapedVar}\\s*,\\s*"${escapedPrefix}\\/?"\\s*\\)`,
  );
  const eqRe = new RegExp(
    `(?:\\b${escapedVar}\\s*==\\s*"${escapedPrefix}\\/?"|"${escapedPrefix}\\/?"\\s*==\\s*${escapedVar}\\b)`,
  );
  let matched = hasPrefixRe.test(rawRegion) || eqRe.test(rawRegion);
  if (!matched) {
    const switchRe = new RegExp(`\\bswitch\\s+${escapedVar}\\s*\\{`, "g");
    let sw;
    while ((sw = switchRe.exec(rawRegion)) !== null) {
      const swBody = readBalancedBraces(rawRegion, sw.index + sw[0].length - 1);
      if (
        swBody &&
        new RegExp(`\\bcase\\b[^:\\n]*"${escapedPrefix}\\/?"`).test(swBody)
      ) {
        matched = true;
        break;
      }
    }
  }
  if (!matched) return false;
  if (isBlockHandler) {
    return /\breturn\s+false\b|\bAbort\s*\(/.test(rawRegion);
  }
  return (
    /\breturn\s+true\b/.test(rawRegion) ||
    new RegExp(`\\breturn\\b[^\\n]*${escapedPrefix}`).test(rawRegion)
  );
}

function extractRouteWriteHandlerName(routeLine) {
  const matches = [...routeLine.matchAll(/\ba\.([A-Za-z_]\w*)\b/g)]
    .map((m) => m[1])
    .filter((name) => name !== "requireOrgRole");
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

function handlerBodyHasEnterpriseRbac(handlerName, handlerSource) {
  if (!handlerName || !handlerSource) return false;
  const fnBody = readGoFnBlock(handlerSource, handlerName);
  if (!fnBody) return false;
  const rbacRe = /\b(?:requireOrgRole|RoleOwner|RoleAdmin)\b/;
  if (rbacRe.test(fnBody)) return true;
  const callRe = /\b(?:a\.)?([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(fnBody)) !== null) {
    const callee = cm[1];
    if (callee === handlerName) continue;
    const calleeBody = readGoFnBlock(handlerSource, callee);
    if (calleeBody && rbacRe.test(calleeBody)) {
      return true;
    }
  }
  return false;
}

function routeSurfaceGuardedByEnterpriseRbac({
  prefixToken,
  enterpriseGuardRegions,
  routesPublicSource,
  handlerSource,
}) {
  if (
    enterpriseGuardRegions &&
    enterpriseGuardRegions.some((region) =>
      rawRegionMatchesGlobalPrefix(
        region.rawRegion,
        region.paramName,
        prefixToken,
        region.isBlockHandler,
      ),
    )
  ) {
    return true;
  }
  if (routesPublicSource) {
    const roleAliases = [];
    const aliasRe = /\b([A-Za-z_]\w*)\s*:=\s*[^\n]*\brequireOrgRole\s*\(/g;
    let am;
    while ((am = aliasRe.exec(routesPublicSource)) !== null) {
      roleAliases.push(am[1]);
    }
    const lines = routesPublicSource.split(/\r?\n/);
    const writeLines = lines.filter(
      (line) =>
        line.includes(prefixToken) &&
        /\bhttp\.Method(?:Post|Put|Patch|Delete)\b/.test(line),
    );
    if (
      writeLines.length > 0 &&
      writeLines.every((line) => {
        const hasRouteMiddleware =
          /\brequireOrgRole\s*\(/.test(line) ||
          roleAliases.some((alias) =>
            new RegExp(`\\b${escapeRegExp(alias)}\\b`).test(line),
          );
        if (hasRouteMiddleware) return true;
        const handlerName = extractRouteWriteHandlerName(line);
        return handlerBodyHasEnterpriseRbac(handlerName, handlerSource);
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard 32 (#1316 / #1317 / #1320, zero-debt core locks + monotonic subset):
 * Locks TeamHub Enterprise RBAC auditor/member guards and read-only-sweep
 * document write blocks, while monotonically tracking:
 * - #1316: AnotherMe SponsorActorID binding in AuthenticateInTx / AuthenticateRunTokenInTx
 * - #1317: ExternalNonOwner isolation in Agent CLI files/assets & Tracking Items policy
 * - #1320: Enterprise member RBAC on global web-search, external-apps, and voice-provider-keys writes
 */
export function checkTeamHubCrossHumanAuthAndEnterpriseRbac(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "teamhub-cross-human-auth-and-enterprise-rbac";
  const rels = {
    credService: "apps/teamhub/internal/agentcredential/service.go",
    credRunToken: "apps/teamhub/internal/agentcredential/run_token.go",
    publicFiles:
      "apps/teamhub/internal/app/contract_server_agent_cli_public_files.go",
    docAssets:
      "apps/teamhub/internal/app/contract_server_agent_cli_document_assets.go",
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    enterprise: "apps/teamhub/internal/app/feature_enterprise.go",
    routesPublic: "apps/teamhub/internal/app/routes_public.go",
  };
  const missing = [];
  const loaded = {};
  for (const [key, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[key] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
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

  // Zero-debt core Enterprise RBAC locks.
  const adminPathFn = readGoFnBlock(
    loaded.enterprise,
    "isTenantAdminMutationPath",
  );
  const adminPathParts = adminPathFn ? extractRawPathRegion(adminPathFn) : null;
  if (
    !loaded.enterprise.includes("isAuditorPermittedPath(") ||
    !loaded.enterprise.includes("isTenantAdminMutationPath(") ||
    !adminPathFn ||
    !adminPathParts?.hasTenantCut ||
    !adminPathParts.postCutRegion.includes('"/webhooks"') ||
    !adminPathParts.postCutRegion.includes('"/system-model-routes"') ||
    !adminPathParts.postCutRegion.includes('"/mcp-servers"') ||
    !adminPathParts.postCutRegion.includes('"/restart-resume-settings"')
  ) {
    violations.push(
      `[${guardId}] ${rels.enterprise} must retain auditor scoping and tenant-admin mutation guards for /webhooks, /system-model-routes, /mcp-servers, and /restart-resume-settings (#1320 / #1238 / #1363).`,
    );
  }

  // Zero-debt read_only_sweep write blocks on Agent CLI public document writes.
  const replaceDocFn = readGoFnBlock(
    loaded.publicFiles,
    "publicReplaceAgentCLIDocumentBody",
  );
  const uploadAssetFn = readGoFnBlock(
    loaded.docAssets,
    "publicUploadAgentCLIDocumentAsset",
  );
  const authFileFn = readGoFnBlock(
    loaded.publicFiles,
    "authenticatePublicAgentFile",
  );
  const fileHelperUsesAgentAuth = Boolean(
    authFileFn &&
    /\b(?:agentauth\.Authorize|authorizeAgentAction|authenticateAndAuthorize)\b/.test(
      authFileFn,
    ),
  );
  if (
    !fileHelperUsesAgentAuth &&
    (!replaceDocFn ||
      (!replaceDocFn.includes("IsReadOnlySweep()") &&
        !/\b(?:agentauth\.Authorize|authorizeAgentAction)\b/.test(
          replaceDocFn,
        )))
  ) {
    violations.push(
      `[${guardId}] publicReplaceAgentCLIDocumentBody in ${rels.publicFiles} must reject read_only_sweep mutations (#1317).`,
    );
  }
  if (
    !fileHelperUsesAgentAuth &&
    (!uploadAssetFn ||
      (!uploadAssetFn.includes("IsReadOnlySweep()") &&
        !/\b(?:agentauth\.Authorize|authorizeAgentAction)\b/.test(
          uploadAssetFn,
        )))
  ) {
    violations.push(
      `[${guardId}] publicUploadAgentCLIDocumentAsset in ${rels.docAssets} must reject read_only_sweep uploads (#1317).`,
    );
  }

  const observedGaps = [];

  // 1. #1316 AnotherMe SponsorActorID ownership binding in agentcredential.
  const credPkgCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/agentcredential"),
  ).join("\n");
  const authTxFn = readGoFnBlock(loaded.credService, "AuthenticateInTx");
  const authRunFn = readGoFnBlock(
    loaded.credRunToken,
    "AuthenticateRunTokenInTx",
  );
  if (!authFnBindsAnotherMeSponsor(authTxFn, credPkgCombined)) {
    observedGaps.push("agentcredential:anotherme-sponsor-tx");
  }
  if (!authFnBindsAnotherMeSponsor(authRunFn, credPkgCombined)) {
    observedGaps.push("agentcredential:anotherme-sponsor-run-token");
  }

  // 2. #1317 Agent CLI public files & assets ExternalNonOwner guard.
  const externalGuardRe =
    /\b(?:ExternalNonOwner|IsExternalNonOwner|agentauth\.Authorize|authorizeAgentAction|authenticateAndAuthorize)\b/;
  const allFileHandlers = [
    readGoFnBlock(loaded.publicFiles, "publicListAgentCLIFiles"),
    readGoFnBlock(loaded.publicFiles, "publicDownloadAgentCLIFile"),
    replaceDocFn,
    uploadAssetFn,
    readGoFnBlock(loaded.docAssets, "publicDownloadAgentCLIDocumentAsset"),
  ];
  const agentFilesProtected =
    Boolean(authFileFn && externalGuardRe.test(authFileFn)) ||
    allFileHandlers.every((fn) => Boolean(fn && externalGuardRe.test(fn)));
  if (!agentFilesProtected) {
    observedGaps.push("agent-files:external-non-owner-guard");
  }

  // 3. #1317 Tracking Items ActionPolicyTable ExternalNonOwnerAllowed: false.
  for (const actionKey of [
    "list_tracking_items",
    "add_tracking_item",
    "update_tracking_item",
    "complete_tracking_item",
  ]) {
    const entry = readGoMapEntryBlock(loaded.actionPolicy, actionKey);
    if (!entry || !/\bExternalNonOwnerAllowed\s*:\s*false\b/.test(entry)) {
      observedGaps.push(`action-policy:${actionKey}`);
    }
  }

  // 4. #1320 / #1363 Deployment-global secret/config write RBAC for Enterprise member.
  // Only pre-CutPrefix raw-path checks (against the unstripped path parameter,
  // never tenant-relative `rest`) or per-route/per-handler RBAC count.
  const enterpriseGuardRegions = [];
  const seenHelperNames = new Set();
  const collectHelperRawRegions = (sourceText) => {
    const helperCallRe = /\b(is[A-Z][A-Za-z0-9_]*)\s*\(/g;
    let hm;
    while ((hm = helperCallRe.exec(sourceText)) !== null) {
      const helperName = hm[1];
      if (seenHelperNames.has(helperName)) continue;
      seenHelperNames.add(helperName);
      const helperBody = readGoFnBlock(loaded.enterprise, helperName);
      if (helperBody) {
        const parts = extractRawPathRegion(helperBody);
        enterpriseGuardRegions.push({
          paramName: parts.paramName,
          rawRegion: parts.rawRegion,
          isBlockHandler: false,
        });
        collectHelperRawRegions(parts.rawRegion);
      }
    }
  };
  if (adminPathParts) {
    seenHelperNames.add("isTenantAdminMutationPath");
    enterpriseGuardRegions.push({
      paramName: adminPathParts.paramName,
      rawRegion: adminPathParts.rawRegion,
      isBlockHandler: false,
    });
    collectHelperRawRegions(adminPathParts.rawRegion);
  }
  const enforceFn = readGoFnBlock(
    loaded.enterprise,
    "enforceEnterprisePublicRouteAccess",
  );
  if (enforceFn) {
    const pathDeclMatch = /\b([A-Za-z_]\w*)\s*:=\s*[^\n]*\.URL\.Path\b/.exec(
      enforceFn,
    );
    const enforcePathVar = pathDeclMatch ? pathDeclMatch[1] : "path";
    const memberBlockMatch = /\bif\s+[^{]*RoleMember[^{]*\{/.exec(enforceFn);
    if (memberBlockMatch) {
      const memberBlock = readBalancedBraces(
        enforceFn,
        memberBlockMatch.index + memberBlockMatch[0].length - 1,
      );
      if (memberBlock) {
        enterpriseGuardRegions.push({
          paramName: enforcePathVar,
          rawRegion: memberBlock,
          isBlockHandler: true,
        });
        collectHelperRawRegions(memberBlock);
      }
    }
  }
  const optionalHandlerSource = (rel) => {
    const abs = path.join(repoRoot, rel);
    return fs.existsSync(abs)
      ? stripGoSourceComments(fs.readFileSync(abs, "utf8"))
      : "";
  };
  const globalAdminChecks = [
    {
      gap: "enterprise-rbac:web-search-global-write",
      prefixToken: '"/v0/web-search',
      handlerRel: "apps/teamhub/internal/app/feature_web_search.go",
    },
    {
      gap: "enterprise-rbac:external-apps-provider-key",
      prefixToken: '"/v0/external-apps/provider-key"',
      handlerRel: "apps/teamhub/internal/app/handlers_external_source_v1.go",
    },
    {
      gap: "enterprise-rbac:voice-provider-keys",
      prefixToken: '"/v0/voice-provider-keys',
      handlerRel: "apps/teamhub/internal/app/voice_provider_keys.go",
    },
  ];
  for (const item of globalAdminChecks) {
    const covered = routeSurfaceGuardedByEnterpriseRbac({
      prefixToken: item.prefixToken,
      enterpriseGuardRegions,
      routesPublicSource: loaded.routesPublic,
      handlerSource: optionalHandlerSource(item.handlerRel),
    });
    if (!covered) {
      observedGaps.push(item.gap);
    }
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "teamhub_auth_rbac_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.teamhub_auth_rbac_legacy_gaps,
    violationMessages: {
      "agentcredential:anotherme-sponsor-tx": `[${guardId}] AuthenticateInTx in ${rels.credService} must bind AnotherMe SponsorActorID to UserArtifactOwnerActorID / represented human instead of created_by_actor_id (#1316).`,
      "agentcredential:anotherme-sponsor-run-token": `[${guardId}] AuthenticateRunTokenInTx in ${rels.credRunToken} must bind AnotherMe SponsorActorID to UserArtifactOwnerActorID / represented human instead of created_by_actor_id (#1316).`,
      "agent-files:external-non-owner-guard": `[${guardId}] Agent CLI public file/asset handlers (${rels.publicFiles} / ${rels.docAssets}) must enforce ExternalNonOwner isolation via agentauth.Authorize or explicit ExternalNonOwner rejection (#1317).`,
      "action-policy:list_tracking_items": `[${guardId}] ActionPolicyTable["list_tracking_items"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1317).`,
      "action-policy:add_tracking_item": `[${guardId}] ActionPolicyTable["add_tracking_item"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1317).`,
      "action-policy:update_tracking_item": `[${guardId}] ActionPolicyTable["update_tracking_item"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1317).`,
      "action-policy:complete_tracking_item": `[${guardId}] ActionPolicyTable["complete_tracking_item"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1317).`,
      "enterprise-rbac:web-search-global-write": `[${guardId}] Global /v0/web-search write routes must reject Enterprise RoleMember via isTenantAdminMutationPath() or requireOrgRole() (#1320).`,
      "enterprise-rbac:external-apps-provider-key": `[${guardId}] Global /v0/external-apps/provider-key write route must reject Enterprise RoleMember via isTenantAdminMutationPath() or requireOrgRole() (#1320).`,
      "enterprise-rbac:voice-provider-keys": `[${guardId}] Global /v0/voice-provider-keys write route must reject Enterprise RoleMember via isTenantAdminMutationPath() or requireOrgRole() (#1320).`,
    },
    ratchetReason: (gap) =>
      `TeamHub auth/RBAC gap "${gap}" is now fixed; tighten teamhub_auth_rbac_legacy_gaps in ratchet-baselines.json (#1316/#1317/#1320).`,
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

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const results = [
    checkMobileDeepLinkRouteParity(),
    checkTeamHubCrossHumanAuthAndEnterpriseRbac(),
  ];
  const ok = results.every((r) => r.ok);
  if (process.argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok, checks: results }, null, 2)}\n`,
    );
  } else {
    for (const r of results) {
      process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.id}\n`);
      for (const v of r.violations) {
        process.stderr.write(`  - ${v}\n`);
      }
    }
  }
  process.exitCode = ok ? 0 : 1;
}
