#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for P0/P1 ExternalNonOwner
// taint isolation, deployment-global Enterprise RBAC, Daemon git -C workspace
// confinement, TeamHub CLI symlink realpath protection, and Mobile voice
// biometric-lock boundaries:
// - Guard 37: TeamHub ExternalNonOwner isolation (#1369 / #1370 / #1371) &
//   Enterprise RoleMember global /v0/mobile/relays + /v0/local/runtime-modules
//   RBAC (#1375)
// - Guard 38: Local-Daemon read_only_sweep git -C workspace confinement (#1372),
//   TeamHub CLI saveAsset parent realpath symlink guard (#1380), and Mobile
//   Android/CoreBridge voice resume Intent auth & biometric lock (#1379)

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
const ANDROID_CORE_DIR =
  "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core";

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCStyleComments(source) {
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
        if (source[i] === "*" && source[i + 1] === "/") {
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

function readBalancedBraces(src, openBraceIdx) {
  if (openBraceIdx < 0 || src[openBraceIdx] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIdx; i < src.length; i += 1) {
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
      if (depth === 0) return src.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

function readGoMapEntryBlock(strippedGo, keyLiteral) {
  const escaped = escapeRegExp(keyLiteral);
  const entryRe = new RegExp(`"${escaped}"\\s*:\\s*\\{`, "m");
  const match = entryRe.exec(strippedGo);
  if (!match) return null;
  return readBalancedBraces(strippedGo, match.index + match[0].length - 1);
}

function readTsFnBody(strippedTs, fnName) {
  const escaped = escapeRegExp(fnName);
  const declRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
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

function readKotlinFnBlocks(strippedKt, fnName) {
  const escaped = escapeRegExp(fnName);
  const re = new RegExp(`\\bfun\\s+${escaped}\\s*\\(`, "g");
  const blocks = [];
  let m;
  while ((m = re.exec(strippedKt)) !== null) {
    let i = m.index + m[0].length;
    let parenDepth = 1;
    while (i < strippedKt.length && parenDepth > 0) {
      if (strippedKt[i] === "(") parenDepth += 1;
      else if (strippedKt[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const braceIdx = strippedKt.indexOf("{", i);
    const eqIdx = strippedKt.indexOf("=", i);
    const nlIdx = strippedKt.indexOf("\n", i);
    if (
      eqIdx >= 0 &&
      (braceIdx < 0 || eqIdx < braceIdx) &&
      (nlIdx < 0 || eqIdx < nlIdx)
    ) {
      const end = strippedKt.indexOf("\n\n", eqIdx);
      blocks.push(
        strippedKt.slice(m.index, end >= 0 ? end : strippedKt.length),
      );
      continue;
    }
    if (braceIdx >= 0) {
      const body = readBalancedBraces(strippedKt, braceIdx);
      if (body) blocks.push(strippedKt.slice(m.index, braceIdx) + body);
    }
  }
  return blocks;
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
    };
  }
  return {
    paramName,
    rawRegion: fnBody,
  };
}

function rawRegionMatchesGlobalPrefix(
  rawRegion,
  paramName,
  prefixLiteral,
  isBlockHandler = false,
) {
  if (!rawRegion || !paramName) return false;
  const cleanPrefix = prefixLiteral.replace(/^"+|"+$/g, "").replace(/\/+$/, "");
  const v = escapeRegExp(paramName);
  const p = escapeRegExp(cleanPrefix);
  const hasPrefixRe = new RegExp(
    `\\bstrings\\.HasPrefix\\s*\\(\\s*${v}\\s*,\\s*"${p}\\/?"\\s*\\)`,
  );
  const eqRe = new RegExp(
    `(?:\\b${v}\\s*==\\s*"${p}\\/?"|"${p}\\/?"\\s*==\\s*${v}\\b)`,
  );
  let matched = hasPrefixRe.test(rawRegion) || eqRe.test(rawRegion);
  if (!matched) {
    const switchRe = new RegExp(`\\bswitch\\s+${v}\\s*\\{`, "g");
    let sw;
    while ((sw = switchRe.exec(rawRegion)) !== null) {
      const swBody = readBalancedBraces(rawRegion, sw.index + sw[0].length - 1);
      if (swBody && new RegExp(`\\bcase\\b[^:\\n]*"${p}\\/?"`).test(swBody)) {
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
    new RegExp(`\\breturn\\b[^\\n]*${p}`).test(rawRegion)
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
    if (calleeBody && rbacRe.test(calleeBody)) return true;
  }
  return false;
}

function globalRouteGuardedByEnterpriseRbac({
  prefixToken,
  enterpriseGuardRegions,
  routesPublicSource,
  handlerSource,
}) {
  if (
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
    const writeLines = routesPublicSource
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.includes(prefixToken) &&
          /\bhttp\.Method(?:Post|Put|Patch|Delete)\b/.test(line),
      );
    if (
      writeLines.length > 0 &&
      writeLines.every((line) => {
        const hasMiddleware =
          /\brequireOrgRole\s*\(/.test(line) ||
          roleAliases.some((alias) =>
            new RegExp(`\\b${escapeRegExp(alias)}\\b`).test(line),
          );
        if (hasMiddleware) return true;
        return handlerBodyHasEnterpriseRbac(
          extractRouteWriteHandlerName(line),
          handlerSource,
        );
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard 37 (#1369 / #1370 / #1371 / #1375, monotonic subset):
 * Tracks P0/P1 ExternalNonOwner taint isolation and deployment-global
 * Enterprise RoleMember RBAC boundaries with strict function-body verification:
 * - #1369: Agent history read/search handlers enforce authorizeAgentAction / ExternalNonOwner rejection
 * - #1370: Agent skill package publish enforces authorizeAgentAction / ExternalNonOwner rejection
 * - #1371: Webhook query ActionPolicyTable entries set ExternalNonOwnerAllowed: false, and
 *   enforceStage1LegacyRunBinding fails closed when legacy th_agent_* omits X-TeamHub-Context-Kind
 * - #1375: Global /v0/mobile/relays and /v0/local/runtime-modules writes reject Enterprise RoleMember
 */
export function checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "teamhub-external-non-owner-and-enterprise-global-rbac";
  const rels = {
    agentMessages: "apps/teamhub/internal/app/handlers_agent_messages.go",
    skillPublish:
      "apps/teamhub/internal/app/contract_server_agent_cli_skill_publish.go",
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    runPolicy: "apps/teamhub/internal/agentauth/run_policy.go",
    enterprise: "apps/teamhub/internal/app/feature_enterprise.go",
    routesPublic: "apps/teamhub/internal/app/routes_public.go",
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
  const taintGuardRe =
    /\b(?:authorizeAgentAction|agentauth\.Authorize|authenticateAndAuthorize|ExternalNonOwner|IsExternalNonOwner)\b/;

  // 1. #1369: searchAgentHistoryMessages & readAgentHistoryMessages (or agentHistoryReader).
  const readerFn = readGoFnBlock(loaded.agentMessages, "agentHistoryReader");
  const searchMsgFn = readGoFnBlock(
    loaded.agentMessages,
    "searchAgentHistoryMessages",
  );
  const readMsgFn = readGoFnBlock(
    loaded.agentMessages,
    "readAgentHistoryMessages",
  );
  const readerGuardsTaint = Boolean(readerFn && taintGuardRe.test(readerFn));
  const messagesProtected =
    Boolean(searchMsgFn && readMsgFn) &&
    (readerGuardsTaint ||
      (taintGuardRe.test(searchMsgFn) && taintGuardRe.test(readMsgFn)));
  if (!messagesProtected) {
    observedGaps.push("agent-messages:external-non-owner-guard");
  }

  // 2. #1370: publishAgentSkillPackage.
  const publishSkillFn = readGoFnBlock(
    loaded.skillPublish,
    "publishAgentSkillPackage",
  );
  if (!publishSkillFn || !taintGuardRe.test(publishSkillFn)) {
    observedGaps.push("agent-skills:publish-external-non-owner-guard");
  }

  // 3. #1371a: Webhook query ActionPolicyTable ExternalNonOwnerAllowed: false.
  for (const actionKey of [
    "list_webhooks",
    "get_webhook",
    "list_webhook_deliveries",
  ]) {
    const entry = readGoMapEntryBlock(loaded.actionPolicy, actionKey);
    if (!entry || !/\bExternalNonOwnerAllowed\s*:\s*false\b/.test(entry)) {
      observedGaps.push(`action-policy:${actionKey}`);
    }
  }

  // 4. #1371b: enforceStage1LegacyRunBinding non-Stage1 !ExternalNonOwnerAllowed when auth.Target.Kind == "".
  const legacyRunFn = readGoFnBlock(
    loaded.runPolicy,
    "enforceStage1LegacyRunBinding",
  );
  let legacyHeaderOmissionGuarded = false;
  if (legacyRunFn) {
    const nonStage1Re =
      /\bif\s+!\s*policyStage1SensitiveWrite\s*\([^)]*\)\s*\{/;
    const m = nonStage1Re.exec(legacyRunFn);
    if (m) {
      const nonStage1Block = readBalancedBraces(
        legacyRunFn,
        m.index + m[0].length - 1,
      );
      if (nonStage1Block) {
        const gatesOnlyWhenTargetPresent =
          /!\w+\.ExternalNonOwnerAllowed\s*&&\s*\w+\.Target\.Kind\s*!=\s*""/.test(
            nonStage1Block,
          ) &&
          !/\w+\.Target\.Kind\s*==\s*""/.test(nonStage1Block) &&
          !/\belse\b/.test(nonStage1Block);
        const handlesNonOwner =
          /!\w+\.ExternalNonOwnerAllowed/.test(nonStage1Block) &&
          /\b(?:applyActiveRestrictedRunForTarget|ErrForbidden|hasActiveRestrictedRun|agent_local_runs|checkLegacyActiveRestrictedRun|requireNoActiveRestrictedRun)\b/.test(
            nonStage1Block,
          );
        legacyHeaderOmissionGuarded =
          handlesNonOwner && !gatesOnlyWhenTargetPresent;
      }
    }
  }
  if (!legacyHeaderOmissionGuarded) {
    observedGaps.push("agentauth:legacy-header-omission-non-stage1-taint");
  }

  // 5. #1375: Global /v0/mobile/relays & /v0/local/runtime-modules Enterprise RoleMember RBAC.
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
  const adminPathFn = readGoFnBlock(
    loaded.enterprise,
    "isTenantAdminMutationPath",
  );
  if (adminPathFn) {
    seenHelperNames.add("isTenantAdminMutationPath");
    const parts = extractRawPathRegion(adminPathFn);
    enterpriseGuardRegions.push({
      paramName: parts.paramName,
      rawRegion: parts.rawRegion,
      isBlockHandler: false,
    });
    collectHelperRawRegions(parts.rawRegion);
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

  const optionalGoFile = (rel) => {
    const abs = path.join(repoRoot, rel);
    return fs.existsSync(abs)
      ? stripGoSourceComments(fs.readFileSync(abs, "utf8"))
      : "";
  };
  const globalWriteChecks = [
    {
      gap: "enterprise-rbac:mobile-relays-global-write",
      prefixToken: '"/v0/mobile/relays',
      handlerRel: "apps/teamhub/internal/app/handlers_mobile_relays.go",
    },
    {
      gap: "enterprise-rbac:local-runtime-modules-write",
      prefixToken: '"/v0/local/runtime-modules"',
      handlerRel: "apps/teamhub/internal/app/feature_airgap.go",
    },
  ];
  for (const item of globalWriteChecks) {
    if (
      !globalRouteGuardedByEnterpriseRbac({
        prefixToken: item.prefixToken,
        enterpriseGuardRegions,
        routesPublicSource: loaded.routesPublic,
        handlerSource: optionalGoFile(item.handlerRel),
      })
    ) {
      observedGaps.push(item.gap);
    }
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "teamhub_taint_and_global_rbac_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.teamhub_taint_and_global_rbac_legacy_gaps,
    violationMessages: {
      "agent-messages:external-non-owner-guard": `[${guardId}] searchAgentHistoryMessages / readAgentHistoryMessages in ${rels.agentMessages} must enforce authorizeAgentAction / ExternalNonOwner isolation (#1369).`,
      "agent-skills:publish-external-non-owner-guard": `[${guardId}] publishAgentSkillPackage in ${rels.skillPublish} must enforce authorizeAgentAction / ExternalNonOwner isolation (#1370).`,
      "action-policy:list_webhooks": `[${guardId}] ActionPolicyTable["list_webhooks"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1371).`,
      "action-policy:get_webhook": `[${guardId}] ActionPolicyTable["get_webhook"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1371).`,
      "action-policy:list_webhook_deliveries": `[${guardId}] ActionPolicyTable["list_webhook_deliveries"] in ${rels.actionPolicy} must set ExternalNonOwnerAllowed: false (#1371).`,
      "agentauth:legacy-header-omission-non-stage1-taint": `[${guardId}] enforceStage1LegacyRunBinding in ${rels.runPolicy} must fail closed for !ExternalNonOwnerAllowed actions even when legacy th_agent_* omits X-TeamHub-Context-Kind (#1371).`,
      "enterprise-rbac:mobile-relays-global-write": `[${guardId}] Global /v0/mobile/relays write routes must reject Enterprise RoleMember via pre-CutPrefix isTenantAdminMutationPath() or per-route/per-handler RBAC (#1375).`,
      "enterprise-rbac:local-runtime-modules-write": `[${guardId}] Global /v0/local/runtime-modules write route must reject Enterprise RoleMember via pre-CutPrefix isTenantAdminMutationPath() or per-route/per-handler RBAC (#1375).`,
    },
    ratchetReason: (gap) =>
      `TeamHub taint/RBAC gap "${gap}" is now fixed; tighten teamhub_taint_and_global_rbac_legacy_gaps in ratchet-baselines.json (#1369/#1370/#1371/#1375).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

/**
 * Guard 38 (#1372 / #1380 / #1379, monotonic subset):
 * Tracks P0/P1 Local-Daemon git -C workspace confinement, TeamHub CLI
 * saveAsset parent realpath symlink checks, and Mobile voice resume Intent
 * authentication + biometric-lock enforcement with strict function-body and
 * source-order verification:
 * - #1372: `validateAndParseReadOnlyGitInWorkspace` confines `git -C <dir>` to workspace
 * - #1380: `saveAsset` resolves parent `realpath()` and validates excluded segments before `writeFile()`
 * - #1379: `VoicePackInstallReceiver` authenticates resume Intent (or drops external extra),
 *   `LingerAppViewModel` enforces `biometricLocked` in `handleVoicePackResume`/`openVoice`,
 *   and Go CoreBridge `voice.prepareSession` fails closed with `BIOMETRIC_LOCKED` before demo/API calls
 */
export function checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "daemon-git-cwd-cli-symlink-and-mobile-voice-biometric";
  const rels = {
    readOnlySweep:
      "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
    docImgCmds: "apps/teamhub-cli/src/document-image-commands.ts",
    voiceReceiver: `${ANDROID_CORE_DIR}/VoicePackInstallReceiver.kt`,
    viewModel: `${ANDROID_CORE_DIR}/LingerAppViewModel.kt`,
    bridge: "mobile/corebridge/bridge.go",
  };
  const missing = [];
  const raw = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    raw[k] = fs.readFileSync(abs, "utf8");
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

  // 1. #1372: git -C <dir> workspace confinement inside validateAndParseReadOnlyGitInWorkspace.
  const sweepGo = stripGoSourceComments(raw.readOnlySweep);
  const gitValidateFn = readGoFnBlock(
    sweepGo,
    "validateAndParseReadOnlyGitInWorkspace",
  );
  let gitDashCConfined = false;
  if (gitValidateFn) {
    const dashCIdx = gitValidateFn.indexOf('case flag == "-C":');
    if (dashCIdx < 0) {
      // Disallowing -C completely in read_only_sweep also eliminates the bypass.
      gitDashCConfined = true;
    } else {
      const nextCaseIdx = gitValidateFn.indexOf("\n\t\tdefault:", dashCIdx + 1);
      const altCaseIdx = gitValidateFn.indexOf("\n\t\tcase ", dashCIdx + 1);
      const endIdx = [nextCaseIdx, altCaseIdx]
        .filter((i) => i > dashCIdx)
        .sort((a, b) => a - b)[0];
      const dashCBranch = gitValidateFn.slice(
        dashCIdx,
        endIdx ?? dashCIdx + 600,
      );
      gitDashCConfined =
        /\b(?:isGitExternalPathOperand|ConfinePath|isPathWithinWorkspace|confineGitDir|validateGitDirInWorkspace)\s*\(/.test(
          dashCBranch,
        ) ||
        (dashCBranch.includes("filepath.Rel(") && dashCBranch.includes('".."'));
    }
  }
  if (!gitDashCConfined) {
    observedGaps.push("daemon-permission:git-dash-c-workspace-confinement");
  }

  // 2. #1380: TeamHub CLI saveAsset resolves parent realpath and checks excluded entries BEFORE writeFile.
  const docImgTs = stripCStyleComments(raw.docImgCmds);
  const saveAssetFn = readTsFnBody(docImgTs, "saveAsset");
  let saveAssetSymlinkGuarded = false;
  if (saveAssetFn) {
    const writeIdx = saveAssetFn.search(/\bwriteFile\s*\(/);
    const beforeWrite =
      writeIdx >= 0 ? saveAssetFn.slice(0, writeIdx) : saveAssetFn;
    const realpathMatch =
      /\b(?:realpath|realpathSync|assertPublicPath)\s*\(/.exec(beforeWrite);
    const hasCanonicalExcludedCheck =
      Boolean(realpathMatch) &&
      (/\bassertPublicPath\s*\(/.test(beforeWrite) ||
        beforeWrite
          .slice(realpathMatch.index)
          .includes("isExcludedPublicationEntry"));
    saveAssetSymlinkGuarded = writeIdx >= 0 && hasCanonicalExcludedCheck;
  }
  if (!saveAssetSymlinkGuarded) {
    observedGaps.push("teamhub-cli:save-asset-realpath-symlink-guard");
  }

  // 3. #1379a: VoicePackInstallReceiver consumeResumeRoomId / buildResumeActivityIntent authentication.
  const receiverKt = stripCStyleComments(raw.voiceReceiver);
  const consumeBlocks = readKotlinFnBlocks(receiverKt, "consumeResumeRoomId");
  const buildResumeBlocks = readKotlinFnBlocks(
    receiverKt,
    "buildResumeActivityIntent",
  );
  const consumeTrustsUncheckedExtra = consumeBlocks.some(
    (b) =>
      b.includes("EXTRA_RESUME_VOICE_ROOM_ID") &&
      !/\b(?:hasValidInternalTapNonce|EXTRA_INTERNAL_TAP_NONCE)\b/.test(b),
  );
  const buildTargetsExportedMainWithoutNonce = buildResumeBlocks.some(
    (b) =>
      b.includes("MainActivity::class.java") &&
      !b.includes("PushNotificationTrampolineActivity::class.java") &&
      !/\b(?:buildAuthenticatedMainActivityIntent|EXTRA_INTERNAL_TAP_NONCE)\b/.test(
        b,
      ),
  );
  if (consumeTrustsUncheckedExtra || buildTargetsExportedMainWithoutNonce) {
    observedGaps.push("mobile-android:voice-pack-resume-intent-auth");
  }

  // 4. #1379b: LingerAppViewModel handleVoicePackResume & openVoice biometricLocked checks.
  const viewModelKt = stripCStyleComments(raw.viewModel);
  const resumeBlocks = readKotlinFnBlocks(viewModelKt, "handleVoicePackResume");
  const openVoiceBlocks = readKotlinFnBlocks(viewModelKt, "openVoice");
  const androidVoiceBiometricGuarded =
    resumeBlocks.length > 0 &&
    openVoiceBlocks.length > 0 &&
    resumeBlocks.some((b) => /\bbiometricLocked\b/.test(b)) &&
    openVoiceBlocks.some((b) => /\bbiometricLocked\b/.test(b));
  if (!androidVoiceBiometricGuarded) {
    observedGaps.push("mobile-android:voice-biometric-lock-guard");
  }

  // 5. #1379c: Go CoreBridge case "voice.prepareSession" IsBiometricLocked() BEFORE demo/session creation.
  const bridgeGo = stripGoSourceComments(raw.bridge);
  const voiceCaseIdx = bridgeGo.indexOf('case "voice.prepareSession":');
  const nextVoiceCaseIdx =
    voiceCaseIdx >= 0 ? bridgeGo.indexOf("\n\tcase ", voiceCaseIdx + 1) : -1;
  const voiceCaseBlock =
    voiceCaseIdx >= 0
      ? bridgeGo.slice(
          voiceCaseIdx,
          nextVoiceCaseIdx > voiceCaseIdx
            ? nextVoiceCaseIdx
            : voiceCaseIdx + 1500,
        )
      : "";
  const lockCheckIdx = voiceCaseBlock.indexOf("IsBiometricLocked()");
  const demoIdx = voiceCaseBlock.indexOf("r.hasDemo()");
  const createSessIdx = voiceCaseBlock.indexOf("CreateVoiceSession(");
  const firstActionIdx = [demoIdx, createSessIdx]
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  const corebridgeVoiceBiometricGuarded =
    lockCheckIdx >= 0 &&
    voiceCaseBlock.includes('"BIOMETRIC_LOCKED"') &&
    (firstActionIdx === undefined || lockCheckIdx < firstActionIdx);
  if (!corebridgeVoiceBiometricGuarded) {
    observedGaps.push("mobile-corebridge:voice-prepare-session-biometric-lock");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "daemon_cli_mobile_confinement_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.daemon_cli_mobile_confinement_legacy_gaps,
    violationMessages: {
      "daemon-permission:git-dash-c-workspace-confinement": `[${guardId}] git -C handling in validateAndParseReadOnlyGitInWorkspace (${rels.readOnlySweep}) must confine target directory inside workspace to prevent implicit --no-index host reads (#1372).`,
      "teamhub-cli:save-asset-realpath-symlink-guard": `[${guardId}] saveAsset in ${rels.docImgCmds} must resolve parent realpath() and reject excluded directories before writeFile() (#1380).`,
      "mobile-android:voice-pack-resume-intent-auth": `[${guardId}] VoicePackInstallReceiver in ${rels.voiceReceiver} must authenticate resume Intent extras via trampoline/nonce or drop untrusted external EXTRA_RESUME_VOICE_ROOM_ID (#1379).`,
      "mobile-android:voice-biometric-lock-guard": `[${guardId}] handleVoicePackResume and openVoice in ${rels.viewModel} must refuse entry when biometricLocked is true (#1379).`,
      "mobile-corebridge:voice-prepare-session-biometric-lock": `[${guardId}] case "voice.prepareSession" in ${rels.bridge} must enforce IsBiometricLocked() returning BIOMETRIC_LOCKED before demo or API session creation (#1379).`,
    },
    ratchetReason: (gap) =>
      `Daemon/CLI/Mobile confinement gap "${gap}" is now fixed; tighten daemon_cli_mobile_confinement_legacy_gaps in ratchet-baselines.json (#1372/#1380/#1379).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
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
  const results = [
    checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(),
    checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(),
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
