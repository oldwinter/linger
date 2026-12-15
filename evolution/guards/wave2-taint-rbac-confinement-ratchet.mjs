#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for P0/P1 ExternalNonOwner
// taint isolation, deployment-global Enterprise RBAC, Daemon git -C workspace
// confinement, TeamHub CLI symlink realpath protection, and Mobile voice
// biometric-lock boundaries:
// - Guard 37: TeamHub ExternalNonOwner isolation (#1369 / #1370 / #1371) &
//   Enterprise RoleMember global /v0/mobile/relays, /v0/local/runtime-modules,
//   and /v0/local/airgap RBAC (#1375 / #1442)
// - Guard 38: Local-Daemon read_only_sweep git -C workspace confinement (#1372),
//   TeamHub CLI saveAsset parent realpath symlink dataflow guard (#1380), and
//   Mobile Android/CoreBridge voice resume Intent auth & biometric lock (#1379 / #1442)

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
  kotlinBlockEnforcesBiometricLock,
  readAllKotlinFnBlocks,
  readBalancedBraces,
  readKotlinFnBlocks,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";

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

export function readGoMapEntryBlock(strippedGo, keyLiteral) {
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
    "gm",
  );
  let match;
  while ((match = declRe.exec(strippedTs)) !== null) {
    let i = match.index + match[0].length;
    let parenDepth = 1;
    while (i < strippedTs.length && parenDepth > 0) {
      if (strippedTs[i] === "(") parenDepth += 1;
      else if (strippedTs[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const openIdx = findTsBodyOpenBrace(strippedTs, i);
    if (openIdx < 0) continue;
    const body = readBalancedBraces(strippedTs, openIdx);
    if (body) return body;
  }
  return null;
}

function goBodyDirectlyEnforcesTaintGuard(fnBody) {
  if (!fnBody) return false;
  if (
    /\b(?:authorizeAgentAction|agentauth\.Authorize|authenticateAndAuthorize)\s*\(/.test(
      fnBody,
    )
  ) {
    return true;
  }
  // Check structural `if` checking ExternalNonOwner / IsExternalNonOwner (non-negated, non-empty rejection body).
  const invertedRe =
    /!\s*[A-Za-z0-9_.]*\b(?:ExternalNonOwner|IsExternalNonOwner)\b|\b(?:ExternalNonOwner|IsExternalNonOwner)\b\s*(?:==\s*false|!=\s*true)\b|\b(?:false\s*==|true\s*!=)\s*[A-Za-z0-9_.]*\b(?:ExternalNonOwner|IsExternalNonOwner)\b/;
  const rejectBodyRe =
    /\b(?:return|writeError|writeAgentAPIError|Abort|ErrForbidden)\b/;
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(fnBody)) !== null) {
    const braceIdx = fnBody.indexOf("{", m.index + 2);
    if (braceIdx < 0) continue;
    const cond = fnBody.slice(m.index + 2, braceIdx);
    if (!/\b(?:ExternalNonOwner|IsExternalNonOwner)\b/.test(cond)) continue;
    if (invertedRe.test(cond)) continue;
    const branch = readBalancedBraces(fnBody, braceIdx);
    if (branch && rejectBodyRe.test(branch)) {
      return true;
    }
  }
  return false;
}

function goHandlerReachesTaintGuard(fnBody, fileGo, depth = 0) {
  if (!fnBody || depth > 2) return false;
  if (goBodyDirectlyEnforcesTaintGuard(fnBody)) return true;
  const callRe = /\b(?:a\.)?([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(fnBody)) !== null) {
    const callee = cm[1];
    const calleeBody = readGoFnBlock(fileGo, callee);
    if (
      calleeBody &&
      calleeBody !== fnBody &&
      goHandlerReachesTaintGuard(calleeBody, fileGo, depth + 1)
    ) {
      return true;
    }
  }
  return false;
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

function branchEnforcesRbacOutcome(branchBody, isBlockHandler) {
  if (!branchBody) return false;
  if (isBlockHandler) {
    return (
      (/\breturn\s+false\b/.test(branchBody) ||
        /\bAbort\s*\(/.test(branchBody)) &&
      !/\breturn\s+true\b/.test(branchBody)
    );
  }
  return (
    /\breturn\s+true\b/.test(branchBody) &&
    !/\breturn\s+false\b/.test(branchBody)
  );
}

export function extractSwitchCaseBodies(switchBody) {
  const clauses = [];
  let depth = 0;
  let quote = null;
  let curHeader = null;
  let curBodyStart = -1;
  for (let i = 1; i < switchBody.length - 1; i += 1) {
    const ch = switchBody[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      continue;
    }
    if (depth === 0) {
      const rest = switchBody.slice(i);
      const clauseMatch = /^(?:case\b[^:\n]*:|default\s*:)/.exec(rest);
      if (clauseMatch) {
        if (curHeader !== null) {
          clauses.push({
            header: curHeader,
            body: switchBody.slice(curBodyStart, i),
          });
        }
        curHeader = clauseMatch[0];
        curBodyStart = i + clauseMatch[0].length;
        i += clauseMatch[0].length - 1;
      }
    }
  }
  if (curHeader !== null) {
    clauses.push({
      header: curHeader,
      body: switchBody.slice(curBodyStart, switchBody.length - 1),
    });
  }
  return clauses;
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
  const prefixCondRe = new RegExp(
    `(?<!\\!\\s*)(?:\\bstrings\\.HasPrefix\\s*\\(\\s*${v}\\s*,\\s*"${p}\\/?"\\s*\\)|\\b${v}\\s*==\\s*"${p}\\/?"|"${p}\\/?"\\s*==\\s*${v}\\b)`,
  );

  // 1. Direct boolean return expression (e.g. `return strings.HasPrefix(path, "/v0/mobile/relays") || ...`)
  if (!isBlockHandler) {
    const retRe = /\breturn\s+([^;\n}]+(?:\n[ \t]*(?:\|\||&&)[^\n}]+)*)/g;
    let rm;
    while ((rm = retRe.exec(rawRegion)) !== null) {
      if (prefixCondRe.test(rm[1])) {
        return true;
      }
    }
  }

  // 2. Branch-scoped `if <cond> { <body> }` where <cond> matches prefix and <body> enforces RBAC polarity.
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(rawRegion)) !== null) {
    const braceIdx = rawRegion.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = rawRegion.slice(im.index + 2, braceIdx);
    if (!prefixCondRe.test(cond)) continue;
    const branchBody = readBalancedBraces(rawRegion, braceIdx);
    if (branchEnforcesRbacOutcome(branchBody, isBlockHandler)) {
      return true;
    }
  }

  // 3. Switch statement matching paramName or expression switch with case-scoped polarity check.
  const switchRe = new RegExp(`\\bswitch(?:\\s+${v})?\\s*\\{`, "g");
  let sw;
  while ((sw = switchRe.exec(rawRegion)) !== null) {
    const swBody = readBalancedBraces(rawRegion, sw.index + sw[0].length - 1);
    if (!swBody) continue;
    const isTagSwitch = new RegExp(`\\bswitch\\s+${v}\\s*\\{`).test(sw[0]);
    for (const clause of extractSwitchCaseBodies(swBody)) {
      const headerMatches = isTagSwitch
        ? new RegExp(`\\bcase\\b[^:\\n]*"${p}\\/?"`).test(clause.header)
        : prefixCondRe.test(clause.header);
      if (
        headerMatches &&
        branchEnforcesRbacOutcome(clause.body, isBlockHandler)
      ) {
        return true;
      }
    }
  }

  return false;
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

function legacyHeaderOmissionIsGuarded(legacyRunFn) {
  if (!legacyRunFn) return false;
  const failClosedActionRe =
    /\b(?:applyActiveRestrictedRunForTarget|ErrForbidden|hasActiveRestrictedRun|agent_local_runs|checkLegacyActiveRestrictedRun|requireNoActiveRestrictedRun|loadAnyActiveNonOwnerExternalLink)\b/;

  const nonStage1Re =
    /\bif\s+([^{]*!\s*policyStage1SensitiveWrite\s*\([^)]*\)[^{]*)\{/;
  const m = nonStage1Re.exec(legacyRunFn);
  if (!m) {
    // If the early-return bypass block was removed altogether, verify Target.Kind == "" fails closed.
    return (
      /\w+\.Target\.Kind\s*==\s*""/.test(legacyRunFn) &&
      failClosedActionRe.test(legacyRunFn)
    );
  }
  const outerCond = m[1];
  const openBraceIdx = m.index + m[0].length - 1;
  const nonStage1Block = readBalancedBraces(legacyRunFn, openBraceIdx);
  if (!nonStage1Block) return false;

  // Case A: Outer condition itself excludes !ExternalNonOwnerAllowed so it falls through to Target.Kind == "" below.
  if (
    /(?<!!)\b\w+\.ExternalNonOwnerAllowed\b/.test(outerCond) &&
    !/!\s*\w+\.ExternalNonOwnerAllowed\b/.test(outerCond)
  ) {
    const afterBlock = legacyRunFn.slice(openBraceIdx + nonStage1Block.length);
    return (
      /\w+\.Target\.Kind\s*==\s*""/.test(afterBlock) &&
      failClosedActionRe.test(afterBlock)
    );
  }

  // Case B: Inspect every `if` block inside `nonStage1Block` that guards `!ExternalNonOwnerAllowed`.
  const innerIfRe = /\bif\b/g;
  let im;
  while ((im = innerIfRe.exec(nonStage1Block)) !== null) {
    const braceIdx = nonStage1Block.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = nonStage1Block.slice(im.index + 2, braceIdx);
    if (!/!\s*\w+\.ExternalNonOwnerAllowed\b/.test(cond)) continue;
    const body = readBalancedBraces(nonStage1Block, braceIdx);
    if (!body) continue;

    const requiresNonEmptyTarget = /\w+\.Target\.Kind\s*!=\s*""/.test(cond);
    if (requiresNonEmptyTarget) {
      // Only accept an immediately attached `else` / `else if ... Target.Kind == ""` doing real fail-closed work.
      const tail = nonStage1Block.slice(braceIdx + body.length);
      const elseMatch = /^\s*else(?:\s+if\s+[^{]+)?\s*\{/.exec(tail);
      if (elseMatch) {
        const elseBody = readBalancedBraces(
          tail,
          elseMatch.index + elseMatch[0].length - 1,
        );
        if (elseBody && failClosedActionRe.test(elseBody)) {
          return true;
        }
      }
      continue;
    }

    // Condition handles `!ExternalNonOwnerAllowed` regardless of Target.Kind.
    // Check if an explicit `Target.Kind == ""` branch exists inside body, and verify its body fails closed.
    const emptyTargetIf = /\bif\s+[^{]*\w+\.Target\.Kind\s*==\s*""[^{]*\{/.exec(
      body,
    );
    if (emptyTargetIf) {
      const emptyBody = readBalancedBraces(
        body,
        emptyTargetIf.index + emptyTargetIf[0].length - 1,
      );
      if (emptyBody && failClosedActionRe.test(emptyBody)) {
        return true;
      }
      continue;
    }
    if (failClosedActionRe.test(body)) {
      return true;
    }
  }

  // Case C: Direct `if ... Target.Kind == ""` block inside nonStage1Block, AFTER stripping
  // any inverted positive `if ... ExternalNonOwnerAllowed { ... }` blocks that skip !ExternalNonOwnerAllowed (#1471).
  let nonInvertedRegion = nonStage1Block;
  const posAllowedIfRe = /\bif\b/g;
  let pm;
  while ((pm = posAllowedIfRe.exec(nonInvertedRegion)) !== null) {
    const braceIdx = nonInvertedRegion.indexOf("{", pm.index + 2);
    if (braceIdx < 0) break;
    const cond = nonInvertedRegion.slice(pm.index + 2, braceIdx);
    const isPositiveOnlyAllowed =
      /(?<!!)\b\w+\.ExternalNonOwnerAllowed\b/.test(cond) &&
      !/!\s*\w+\.ExternalNonOwnerAllowed\b/.test(cond) &&
      !/\w+\.ExternalNonOwnerAllowed\s*==\s*false\b/.test(cond);
    if (!isPositiveOnlyAllowed) continue;
    const body = readBalancedBraces(nonInvertedRegion, braceIdx);
    if (!body) break;
    nonInvertedRegion =
      nonInvertedRegion.slice(0, pm.index) +
      " " +
      nonInvertedRegion.slice(braceIdx + body.length);
    posAllowedIfRe.lastIndex = 0;
  }

  const directEmptyRe = /\bif\s+([^{]*\w+\.Target\.Kind\s*==\s*""[^{]*)\{/g;
  while ((im = directEmptyRe.exec(nonInvertedRegion)) !== null) {
    const emptyBody = readBalancedBraces(
      nonInvertedRegion,
      im.index + im[0].length - 1,
    );
    if (emptyBody && failClosedActionRe.test(emptyBody)) {
      return true;
    }
  }

  return false;
}

/**
 * Guard 37 (#1369 / #1370 / #1371 / #1375 / #1442, monotonic subset):
 * Tracks P0/P1 ExternalNonOwner taint isolation and deployment-global
 * Enterprise RoleMember RBAC boundaries with live call-graph and branch-exact verification:
 * - #1369: searchAgentHistoryMessages & readAgentHistoryMessages live call graphs enforce taint guard
 * - #1370: publishAgentSkillPackage enforces taint guard
 * - #1371: Webhook query ActionPolicyTable entries set ExternalNonOwnerAllowed: false, and
 *   enforceStage1LegacyRunBinding fails closed when legacy th_agent_* omits X-TeamHub-Context-Kind
 * - #1375: Global /v0/mobile/relays, /v0/local/runtime-modules, and /v0/local/airgap writes reject Enterprise RoleMember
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

  // 1. #1369: Live call-graph verification from BOTH searchAgentHistoryMessages and readAgentHistoryMessages.
  const searchMsgFn = readGoFnBlock(
    loaded.agentMessages,
    "searchAgentHistoryMessages",
  );
  const readMsgFn = readGoFnBlock(
    loaded.agentMessages,
    "readAgentHistoryMessages",
  );
  const messagesProtected =
    goHandlerReachesTaintGuard(searchMsgFn, loaded.agentMessages) &&
    goHandlerReachesTaintGuard(readMsgFn, loaded.agentMessages);
  if (!messagesProtected) {
    observedGaps.push("agent-messages:external-non-owner-guard");
  }

  // 2. #1370: publishAgentSkillPackage live call-graph verification.
  const publishSkillFn = readGoFnBlock(
    loaded.skillPublish,
    "publishAgentSkillPackage",
  );
  if (!goHandlerReachesTaintGuard(publishSkillFn, loaded.skillPublish)) {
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
  if (!legacyHeaderOmissionIsGuarded(legacyRunFn)) {
    observedGaps.push("agentauth:legacy-header-omission-non-stage1-taint");
  }

  // 5. #1375: Global /v0/mobile/relays, /v0/local/runtime-modules & /v0/local/airgap Enterprise RoleMember RBAC.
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
    {
      gap: "enterprise-rbac:local-airgap-write",
      prefixToken: '"/v0/local/airgap"',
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
      "enterprise-rbac:mobile-relays-global-write": `[${guardId}] Global /v0/mobile/relays write routes must reject Enterprise RoleMember via branch-enforced pre-CutPrefix isTenantAdminMutationPath() or per-route/per-handler RBAC (#1375).`,
      "enterprise-rbac:local-runtime-modules-write": `[${guardId}] Global /v0/local/runtime-modules write route must reject Enterprise RoleMember via branch-enforced pre-CutPrefix isTenantAdminMutationPath() or per-route/per-handler RBAC (#1375).`,
      "enterprise-rbac:local-airgap-write": `[${guardId}] Global /v0/local/airgap write route must reject Enterprise RoleMember via branch-enforced pre-CutPrefix isTenantAdminMutationPath() or per-route/per-handler RBAC (#1375/#1442).`,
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

function gitDashCBranchConfinesOrRejects(branchBody) {
  if (!branchBody) return false;
  const confinesDir =
    /\b(?:isGitExternalPathOperand|ConfinePath|isPathWithinWorkspace|confineGitDir|validateGitDirInWorkspace)\s*\(/.test(
      branchBody,
    ) ||
    (branchBody.includes("filepath.Rel(") && branchBody.includes('".."'));
  if (confinesDir) return true;
  // Disallowing `-C` unconditionally (returns false without advancing idx or continuing) is also safe.
  return (
    /\breturn\b[^\n]*\bfalse\b/.test(branchBody) &&
    !/\bidx\s*\+=|\bcontinue\b/.test(branchBody)
  );
}

function validateGitDashCConfinement(gitValidateFn) {
  if (!gitValidateFn) return false;
  const dashCBranches = [];

  // 1. Collect all switch case branches matching "-C" (including compound `case flag == "-C" || ...`).
  const switchRe = /\bswitch(?:\s+[^{\n]+)?\s*\{/g;
  let sw;
  while ((sw = switchRe.exec(gitValidateFn)) !== null) {
    const swBody = readBalancedBraces(
      gitValidateFn,
      sw.index + sw[0].length - 1,
    );
    if (!swBody) continue;
    for (const clause of extractSwitchCaseBodies(swBody)) {
      if (/["']-C["']/.test(clause.header)) {
        dashCBranches.push(clause.body);
      }
    }
  }

  // 2. Collect any `if` branches handling "-C" (e.g. `if flag == "-C"` or `strings.HasPrefix(flag, "-C")`).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(gitValidateFn)) !== null) {
    const braceIdx = gitValidateFn.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = gitValidateFn.slice(im.index + 2, braceIdx);
    if (!/["']-C["']/.test(cond)) continue;
    const body = readBalancedBraces(gitValidateFn, braceIdx);
    if (body) dashCBranches.push(body);
  }

  if (dashCBranches.length === 0) {
    // Only consider `-C` disallowed if no branch mentions `-C` AND unknown flags fail closed.
    return (
      !/["']-C["']/.test(gitValidateFn) &&
      (/\bdefault\s*:[\s\S]*?\breturn\b[^\n]*\bfalse\b/.test(gitValidateFn) ||
        /strings\.HasPrefix\s*\([^,\n]+,\s*"-"\s*\)/.test(gitValidateFn))
    );
  }
  return dashCBranches.every((branch) =>
    gitDashCBranchConfinesOrRejects(branch),
  );
}

function saveAssetUsesCanonicalRealpathFlow(saveAssetFn) {
  if (!saveAssetFn) return false;
  const writeIdx = saveAssetFn.search(/\bwriteFile\s*\(/);
  if (writeIdx < 0) return false;
  const beforeWrite = saveAssetFn.slice(0, writeIdx);

  // Pattern A: Direct assertPublicPath(<targetExpr>) call before writeFile (excluding process.cwd()).
  const assertPubRe = /\bassertPublicPath\s*\(([^)\n]+)\)/g;
  let am;
  while ((am = assertPubRe.exec(beforeWrite)) !== null) {
    if (!/\bprocess\.cwd\s*\(/.test(am[1])) {
      return true;
    }
  }

  // Pattern B: Track `const <v> = (await) realpath(Sync)(<arg>)` where <arg> is NOT process.cwd(),
  // then propagate derived variables and verify one flows into isExcludedPublicationEntry.
  const canonicalVars = new Set();
  const realpathAssignRe =
    /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:await\s+)?(?:[A-Za-z_][\w.]*\.)?realpath(?:Sync)?\s*\(([^;]{1,240})\)/g;
  let rm;
  while ((rm = realpathAssignRe.exec(beforeWrite)) !== null) {
    const varName = rm[1];
    const argExpr = rm[2];
    if (/\bprocess\.cwd\s*\(/.test(argExpr)) continue;
    if (
      /\b(?:output|target|dest|file|asset|dir|parent|resolved|path\.dirname|dirname)\b/i.test(
        argExpr,
      )
    ) {
      canonicalVars.add(varName);
    }
  }
  if (canonicalVars.size === 0) return false;

  // Propagate derived path variables (e.g. `const canonicalOut = path.join(canonicalParent, ...)`).
  for (let pass = 0; pass < 3; pass += 1) {
    const assignRe =
      /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*([^;]{1,240})/g;
    let dm;
    while ((dm = assignRe.exec(beforeWrite)) !== null) {
      const lhs = dm[1];
      const rhs = dm[2];
      if (canonicalVars.has(lhs)) continue;
      for (const cv of canonicalVars) {
        if (new RegExp(`\\b${escapeRegExp(cv)}\\b`).test(rhs)) {
          canonicalVars.add(lhs);
          break;
        }
      }
    }
  }

  // Check that at least one canonical variable flows into isExcludedPublicationEntry (supporting multi-line Prettier chains).
  const statements = beforeWrite.split(/[;{}]/);
  for (const stmt of statements) {
    if (!stmt.includes("isExcludedPublicationEntry")) continue;
    for (const cv of canonicalVars) {
      if (new RegExp(`\\b${escapeRegExp(cv)}\\b`).test(stmt)) {
        return true;
      }
    }
  }
  return false;
}

function voicePackReceiverIsAuthenticated(receiverKt) {
  const allFnBlocks = readAllKotlinFnBlocks(receiverKt);
  const consumeBlocks = readKotlinFnBlocks(receiverKt, "consumeResumeRoomId");
  const buildResumeBlocks = readKotlinFnBlocks(
    receiverKt,
    "buildResumeActivityIntent",
  );
  const nonceRe = /\b(?:hasValidInternalTapNonce|EXTRA_INTERNAL_TAP_NONCE)\b/;
  const trampolineOrAuthRe =
    /\b(?:PushNotificationTrampolineActivity|buildAuthenticatedMainActivityIntent|EXTRA_INTERNAL_TAP_NONCE)\b/;
  const readsResumeExtraRe =
    /\b(?:getStringExtra|getExtra|hasExtra|extras)\b[^;\n]*EXTRA_RESUME_VOICE_ROOM_ID/;

  // Inspect EVERY function individually (never fall back to file-wide nonceRe.test, #1471).
  if (allFnBlocks.length === 0) return false;
  const extraReaders = allFnBlocks.filter((b) => readsResumeExtraRe.test(b));
  const consumeSafe =
    extraReaders.every((b) => nonceRe.test(b)) &&
    (consumeBlocks.length === 0 ||
      consumeBlocks.every(
        (b) => !b.includes("EXTRA_RESUME_VOICE_ROOM_ID") || nonceRe.test(b),
      ));

  const mainActivityTargeters = allFnBlocks.filter((b) =>
    b.includes("MainActivity::class.java"),
  );
  const buildSafe =
    mainActivityTargeters.every((b) => trampolineOrAuthRe.test(b)) &&
    (buildResumeBlocks.length === 0 ||
      buildResumeBlocks.every(
        (b) =>
          !b.includes("MainActivity::class.java") || trampolineOrAuthRe.test(b),
      ));

  // If both expected entrypoints vanished completely without any authenticated reader/builder, fail closed.
  if (
    consumeBlocks.length === 0 &&
    buildResumeBlocks.length === 0 &&
    !allFnBlocks.some((b) => nonceRe.test(b) || trampolineOrAuthRe.test(b))
  ) {
    return false;
  }
  return consumeSafe && buildSafe;
}

function kotlinViewModelMethodLocksBiometric(viewModelKt, fnName) {
  const blocks = readKotlinFnBlocks(viewModelKt, fnName);
  if (blocks.length === 0) return false;
  return blocks.every((block) => {
    if (kotlinBlockEnforcesBiometricLock(block)) return true;
    const callRe = /\b([a-z][A-Za-z0-9_]*)\s*\(/g;
    let cm;
    while ((cm = callRe.exec(block)) !== null) {
      const callee = cm[1];
      if (
        !/(?:biometric|lock|guard|voice)/i.test(callee) ||
        callee === fnName
      ) {
        continue;
      }
      const helperBlocks = readKotlinFnBlocks(viewModelKt, callee);
      if (
        helperBlocks.length > 0 &&
        helperBlocks.every((hb) => kotlinBlockEnforcesBiometricLock(hb))
      ) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Guard 38 (#1372 / #1380 / #1379 / #1442, monotonic subset):
 * Tracks P0/P1 Local-Daemon git -C workspace confinement, TeamHub CLI
 * saveAsset parent realpath symlink dataflow checks, and Mobile voice resume
 * Intent authentication + conditional biometric-lock enforcement:
 * - #1372: `validateAndParseReadOnlyGitInWorkspace` structurally confines/rejects every `-C` branch
 * - #1380: `saveAsset` resolves target parent `realpath()` and feeds canonical path into `isExcludedPublicationEntry` before `writeFile()`
 * - #1379: `VoicePackInstallReceiver` fails closed on unchecked resume extras/intents,
 *   `LingerAppViewModel` conditionally aborts on `biometricLocked` in `handleVoicePackResume`/`openVoice`,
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

  // 1. #1372: Structural git -C <dir> workspace confinement inside validateAndParseReadOnlyGitInWorkspace.
  const sweepGo = stripGoSourceComments(raw.readOnlySweep);
  const gitValidateFn = readGoFnBlock(
    sweepGo,
    "validateAndParseReadOnlyGitInWorkspace",
  );
  if (!validateGitDashCConfinement(gitValidateFn)) {
    observedGaps.push("daemon-permission:git-dash-c-workspace-confinement");
  }

  // 2. #1380: TeamHub CLI saveAsset canonical realpath() -> isExcludedPublicationEntry dataflow before writeFile.
  const docImgTs = stripCStyleComments(raw.docImgCmds);
  const saveAssetFn = readTsFnBody(docImgTs, "saveAsset");
  if (!saveAssetUsesCanonicalRealpathFlow(saveAssetFn)) {
    observedGaps.push("teamhub-cli:save-asset-realpath-symlink-guard");
  }

  // 3. #1379a: Fail-closed VoicePackInstallReceiver resume Intent authentication.
  const receiverKt = stripCStyleComments(raw.voiceReceiver);
  if (!voicePackReceiverIsAuthenticated(receiverKt)) {
    observedGaps.push("mobile-android:voice-pack-resume-intent-auth");
  }

  // 4. #1379b: Conditional biometricLocked abort in LingerAppViewModel handleVoicePackResume & openVoice.
  const viewModelKt = stripCStyleComments(raw.viewModel);
  const androidVoiceBiometricGuarded =
    kotlinViewModelMethodLocksBiometric(viewModelKt, "handleVoicePackResume") &&
    kotlinViewModelMethodLocksBiometric(viewModelKt, "openVoice");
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
      "daemon-permission:git-dash-c-workspace-confinement": `[${guardId}] Every git -C branch in validateAndParseReadOnlyGitInWorkspace (${rels.readOnlySweep}) must confine target directory inside workspace or reject -C (#1372/#1442).`,
      "teamhub-cli:save-asset-realpath-symlink-guard": `[${guardId}] saveAsset in ${rels.docImgCmds} must resolve target parent realpath() and feed the canonical path into isExcludedPublicationEntry before writeFile() (#1380/#1442).`,
      "mobile-android:voice-pack-resume-intent-auth": `[${guardId}] VoicePackInstallReceiver in ${rels.voiceReceiver} must fail closed and authenticate resume Intent extras via trampoline/nonce (#1379/#1442).`,
      "mobile-android:voice-biometric-lock-guard": `[${guardId}] handleVoicePackResume and openVoice in ${rels.viewModel} must conditionally abort/return when biometricLocked is true (#1379/#1442).`,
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
  const checks = [
    checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(),
    checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(),
  ];
  const violations = checks.flatMap((c) => c.violations);
  const ratchetDownCandidates = checks.flatMap((c) => c.ratchetDownCandidates);
  const payload = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    for (const c of checks) {
      process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${c.id}\n`);
    }
    for (const v of violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = payload.ok ? 0 : 1;
}
