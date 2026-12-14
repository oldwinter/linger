#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchets for Wave 2 Privacy Airlock
// control-plane sync and Automation Track 2A security boundaries:
// - Guard 25: Privacy Airlock org regex_rules sync, POLICY_LOCKED floor & audit
//   route/engine telemetry (#1197 / PR #1250)
// - Guard 26: Automation Wave 2 precheck judge-flag defense-in-depth, routine
//   run payload/secret sanitization, cross-Agent Sponsor isolation, and
//   memory forget/tidy boundaries (PR #1245)
// - Guard 27: TeamHub OpenAPI public versioned route prefix parity across
//   apps/web/static-host.mjs and apps/web/vite.config.ts (#1293)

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

const NODE_SERVICES_V1_PREFIXES = [
  "/v1/runner-gateway",
  "/v1/local-mcp-relay",
  "/v1/context-content",
];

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

function readJsFnBody(strippedJs, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
    "m",
  );
  const match = declRe.exec(strippedJs);
  if (!match) return null;
  let idx = match.index + match[0].length - 1;
  let parenDepth = 0;
  let braceStart = -1;
  for (; idx < strippedJs.length; idx += 1) {
    const ch = strippedJs[idx];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      const prefix = strippedJs.slice(match.index, idx);
      const angleOpen = (prefix.match(/</g) ?? []).length;
      const angleClose = (prefix.match(/>/g) ?? []).length;
      if (angleOpen <= angleClose) {
        braceStart = idx;
        break;
      }
    }
  }
  return readBalancedBraces(strippedJs, braceStart);
}

function normalizeProxyPrefix(raw) {
  const trimmed = raw.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function classifyTeamHubPublicApiPrefix(rawPath) {
  if (
    rawPath === "/healthz" ||
    rawPath === "/readyz" ||
    rawPath === "/internal" ||
    rawPath.startsWith("/internal/") ||
    rawPath === "/api/agent" ||
    rawPath.startsWith("/api/agent/")
  ) {
    return null;
  }
  if (rawPath === "/v0" || rawPath.startsWith("/v0/")) {
    return "/v0";
  }
  const versionedSegMatch =
    /^(\/v[1-9]\d*\/[A-Za-z0-9][A-Za-z0-9_-]*)(?:\/|$)/.exec(rawPath);
  if (versionedSegMatch) {
    return versionedSegMatch[1];
  }
  const namedVersionMatch = /^(\/[A-Za-z][A-Za-z0-9_-]*\/v\d+)(?:\/|$)/.exec(
    rawPath,
  );
  if (namedVersionMatch) {
    return namedVersionMatch[1];
  }
  return null;
}

function extractTeamHubPublicApiPrefixes(openapiYaml) {
  const lines = openapiYaml.split(/\r?\n/);
  let inPaths = false;
  const prefixes = new Set();
  for (const line of lines) {
    if (!inPaths) {
      if (/^paths\s*:/.test(line)) {
        inPaths = true;
      }
      continue;
    }
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      break;
    }
    const pathMatch = /^\s{2}(\/[^\s:]+)\s*:/.exec(line);
    if (!pathMatch) continue;
    const prefix = classifyTeamHubPublicApiPrefix(pathMatch[1]);
    if (prefix) {
      prefixes.add(prefix);
    }
  }
  return [...prefixes].sort();
}

function extractTeamHubGoPublicApiPrefixes(repoRoot) {
  const appDir = path.join(repoRoot, "apps/teamhub/internal/app");
  if (!fs.existsSync(appDir)) {
    return [];
  }
  const prefixes = new Set();
  const routeRes = [
    /\broute\s*\(\s*http\.Method[A-Za-z]+\s*,\s*"(\/[^"]+)"/g,
    /\b(?:engine|router|public|group)\.(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|Group)\s*\(\s*"(\/[^"]+)"/g,
  ];
  for (const entry of fs.readdirSync(appDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".go") ||
      entry.name.endsWith("_test.go") ||
      entry.name === "routes_internal.go"
    ) {
      continue;
    }
    const stripped = stripGoSourceComments(
      fs.readFileSync(path.join(appDir, entry.name), "utf8"),
    );
    for (const re of routeRes) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(stripped)) !== null) {
        const prefix = classifyTeamHubPublicApiPrefix(m[1]);
        if (prefix) {
          prefixes.add(prefix);
        }
      }
    }
  }
  return [...prefixes].sort();
}

function extractStaticHostReservedPrefixes(strippedStaticHost) {
  const match = /\bconst\s+reservedPathPrefixes\s*=\s*\[([\s\S]*?)\]/.exec(
    strippedStaticHost,
  );
  if (!match) return null;
  const entries = [];
  const strRe = /["'](\/[^"']+)["']/g;
  let m;
  while ((m = strRe.exec(match[1])) !== null) {
    entries.push(normalizeProxyPrefix(m[1]));
  }
  return entries;
}

function extractAliasesForExpr(fnBody, exprPattern) {
  const aliases = new Set();
  const re = new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[^;\\n]*${exprPattern}`,
    "g",
  );
  let m;
  while ((m = re.exec(fnBody)) !== null) {
    aliases.add(m[1]);
  }
  return aliases;
}

function parseStaticHostServiceProxyMap(strippedStaticHost) {
  const fnBody = readJsFnBody(strippedStaticHost, "serviceProxyRoutes");
  if (!fnBody) return null;
  const returnIdx = fnBody.indexOf("return");
  const openBrace = returnIdx >= 0 ? fnBody.indexOf("{", returnIdx) : -1;
  const objBlock = readBalancedBraces(fnBody, openBrace);
  if (!objBlock) return null;

  const teamHubAliases = extractAliasesForExpr(
    fnBody,
    "\\bTEAMHUB_BASE_URL\\b",
  );
  const agentServiceAliases = extractAliasesForExpr(
    fnBody,
    "\\bTEAMHUB_NODE_SERVICES_URL\\b",
  );

  const routes = new Map();
  const entryRe = /["'](\/[^"']+)["']\s*:\s*([^,\n}]+)/g;
  let m;
  while ((m = entryRe.exec(objBlock)) !== null) {
    const key = normalizeProxyPrefix(m[1]);
    const rhs = m[2].trim();
    let targetKind = "other";
    if (rhs.includes("TEAMHUB_BASE_URL") || teamHubAliases.has(rhs)) {
      targetKind = "teamhub";
    } else if (
      rhs.includes("TEAMHUB_NODE_SERVICES_URL") ||
      agentServiceAliases.has(rhs)
    ) {
      targetKind = "agentService";
    }
    routes.set(key, targetKind);
  }
  return routes;
}

function parseViteDevProxyMap(strippedViteConfig) {
  const fnBody = readJsFnBody(strippedViteConfig, "resolveDevelopmentProxy");
  if (!fnBody) return null;
  const returnIdx = fnBody.indexOf("return");
  const openBrace = returnIdx >= 0 ? fnBody.indexOf("{", returnIdx) : -1;
  const objBlock = readBalancedBraces(fnBody, openBrace);
  if (!objBlock) return null;

  const routes = new Map();
  let i = 1;
  while (i < objBlock.length - 1) {
    const keyMatch = /\s*["'](\/[^"']+)["']\s*:\s*\{/y;
    keyMatch.lastIndex = i;
    const matched = keyMatch.exec(objBlock);
    if (!matched) {
      i += 1;
      continue;
    }
    const key = normalizeProxyPrefix(matched[1]);
    const entryBraceIdx = keyMatch.lastIndex - 1;
    const entryBlock = readBalancedBraces(objBlock, entryBraceIdx);
    if (!entryBlock) break;
    let targetKind = "other";
    if (/\btarget\s*:\s*teamHubBaseUrl\b/.test(entryBlock)) {
      targetKind = "teamhub";
    } else if (/\btarget\s*:\s*agentServiceUrl\b/.test(entryBlock)) {
      targetKind = "agentService";
    }
    routes.set(key, targetKind);
    i = entryBraceIdx + entryBlock.length;
  }
  return routes;
}

function isPrefixCoveredByList(prefix, entries) {
  return entries.some(
    (entry) => prefix === entry || prefix.startsWith(`${entry}/`),
  );
}

function loadRequiredGoFiles(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [key, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[key] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
  return { missing, loaded };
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
  const openIdx = match.index + match[0].length - 1;
  return readBalancedBraces(strippedGo, openIdx);
}

/**
 * Guard 25 (#1197 / PR #1250, zero-debt): Locks end-to-end Privacy Airlock
 * enterprise org regex_rules compilation, Daemon POLICY_LOCKED enforcement,
 * canonical TeamHub reconciliation diffing (preventing per-poll RPC storms and
 * silent drops), and audit telemetry (route_from, route_to, engine_used).
 */
export function checkPrivacyAirlockOrgRegexSyncAndTelemetry(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "privacy-airlock-org-regex-sync-and-telemetry";
  const rels = {
    detector: "apps/computer/local-daemon/internal/privacy/detector.go",
    control: "apps/computer/local-daemon/internal/daemon/local_ai_control.go",
    audit:
      "apps/computer/local-daemon/internal/daemon/local_ai_control_audit.go",
    enterprisePolicy: "apps/teamhub/internal/app/handlers_enterprise_policy.go",
  };
  const { missing, loaded } = loadRequiredGoFiles(repoRoot, guardId, rels);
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

  const setRegexFn = readGoFnBlock(loaded.detector, "SetRegexRules");
  if (!setRegexFn || !setRegexFn.includes("CompileOrgRegexRules(")) {
    violations.push(
      `[${guardId}] HybridDetector.SetRegexRules in ${rels.detector} must compile and validate rules through CompileOrgRegexRules() (#1197).`,
    );
  }

  const updatePolicyFn = readGoFnBlock(
    loaded.control,
    "updatePolicyWithRegexRules",
  );
  if (
    !updatePolicyFn ||
    !updatePolicyFn.includes("privacy.CompileOrgRegexRules(") ||
    !updatePolicyFn.includes("validatePersonalRegexRulesLocked(") ||
    !updatePolicyFn.includes("mergeDaemonRegexRules(") ||
    !updatePolicyFn.includes("detector.SetRegexRules(") ||
    !updatePolicyFn.includes("effectiveRegexRulesLocked()")
  ) {
    violations.push(
      `[${guardId}] updatePolicyWithRegexRules in ${rels.control} must validate RE2 rules, enforce validatePersonalRegexRulesLocked(), merge org rules first, apply via detector.SetRegexRules(), and mirror effectiveRegexRulesLocked() (#1197 / #1300).`,
    );
  }

  const validateRegexFn = readGoFnBlock(
    loaded.audit,
    "validatePersonalRegexRulesLocked",
  );
  if (
    !validateRegexFn ||
    !validateRegexFn.includes("daemonRegexListRetainsOrgRule(") ||
    !validateRegexFn.includes("privacy.ErrorCodeOrgPolicyLocked") ||
    !validateRegexFn.includes("enqueuePolicyViolationAuditLocked(")
  ) {
    violations.push(
      `[${guardId}] validatePersonalRegexRulesLocked in ${rels.audit} must block removing or weakening active org regex rules via daemonRegexListRetainsOrgRule() with ErrorCodeOrgPolicyLocked and violation audit (#1197).`,
    );
  }

  const recordAuditFn = readGoFnBlock(loaded.audit, "recordAudit");
  if (
    !recordAuditFn ||
    !recordAuditFn.includes("resolveAuditRoute(") ||
    !recordAuditFn.includes("resolveAuditEngineUsed(") ||
    !recordAuditFn.includes("RouteFrom:") ||
    !recordAuditFn.includes("RouteTo:") ||
    !recordAuditFn.includes("EngineUsed:")
  ) {
    violations.push(
      `[${guardId}] recordAudit in ${rels.audit} must populate RouteFrom, RouteTo, and EngineUsed via resolveAuditRoute() and resolveAuditEngineUsed() (#1197).`,
    );
  }

  const reconcileFn = readGoFnBlock(
    loaded.enterprisePolicy,
    "reconcileEnterpriseDaemonAirlockConfig",
  );
  const usesCanonicalRegexSync = Boolean(
    reconcileFn &&
    (reconcileFn.includes("privacyRegexRulesDiffer(") ||
      reconcileFn.includes('"update_org_policy"')),
  );
  if (
    !reconcileFn ||
    !usesCanonicalRegexSync ||
    /\|\|\s*len\s*\(\s*orgRegexRules\s*\)\s*>\s*0/.test(reconcileFn)
  ) {
    violations.push(
      `[${guardId}] reconcileEnterpriseDaemonAirlockConfig in ${rels.enterprisePolicy} must reconcile enterprise regex rules via canonical privacyRegexRulesDiffer() or update_org_policy and forbid unconditional || len(orgRegexRules) > 0 polling storms (#1197 / #1300).`,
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
 * Guard 26 (PR #1245 / #1296 / #1297, zero-debt + monotonic subset): Locks
 * Automation Wave 2 Track 2A security boundaries across Daemon --precheck
 * judge-flag defense-in-depth, Routine run secret/prompt-injection
 * sanitization, cross-Agent Sponsor isolation (including external non-owner
 * read isolation tracked monotonically for #1296), and memory forget/tidy
 * action policies and target authorization.
 */
export function checkAutomationPrecheckAndRunSanitizationBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "automation-precheck-and-run-sanitization-boundary";
  const rels = {
    allowlist: "apps/computer/local-daemon/internal/permission/allowlist.go",
    runsSanitize: "apps/teamhub/internal/reminder/runs_sanitize.go",
    runs: "apps/teamhub/internal/reminder/runs.go",
    handlersReminders: "apps/teamhub/internal/app/handlers_reminders.go",
    agentRoutines:
      "apps/teamhub/internal/app/contract_server_agent_routines.go",
    crossAgent: "apps/teamhub/internal/reminder/cross_agent.go",
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    memoryTidy: "apps/teamhub/internal/agentruntimestate/memory_tidy.go",
  };
  const { missing, loaded } = loadRequiredGoFiles(repoRoot, guardId, rels);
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

  const precheckPathFn = readGoFnBlock(
    loaded.allowlist,
    "isTeamHubPrecheckGuardedPath",
  );
  for (const token of [
    '"automation"',
    '"routine"',
    '"memory"',
    '"agent"',
    '"look-around"',
  ]) {
    if (!precheckPathFn || !precheckPathFn.includes(token)) {
      violations.push(
        `[${guardId}] isTeamHubPrecheckGuardedPath in ${rels.allowlist} must guard ${token} commands against blanket --precheck allow rules (PR #1245).`,
      );
    }
  }

  const defaultJudgeFn = readGoFnBlock(
    loaded.allowlist,
    "defaultTeamHubJudgeFlags",
  );
  if (
    !defaultJudgeFn ||
    !defaultJudgeFn.includes("isTeamHubPrecheckGuardedPath(") ||
    !defaultJudgeFn.includes('"--precheck"')
  ) {
    violations.push(
      `[${guardId}] defaultTeamHubJudgeFlags in ${rels.allowlist} must always enforce "--precheck" for isTeamHubPrecheckGuardedPath() commands (PR #1245).`,
    );
  }

  const allowedCmdsFn = readGoFnBlock(
    loaded.allowlist,
    "TeamHubAllowedCommands",
  );
  const hasJudgeFn = readGoFnBlock(loaded.allowlist, "hasJudgeFlags");
  if (
    !allowedCmdsFn ||
    !allowedCmdsFn.includes("effectiveTeamHubJudgeFlags(") ||
    !hasJudgeFn ||
    !hasJudgeFn.includes("effectiveTeamHubJudgeFlags(")
  ) {
    violations.push(
      `[${guardId}] TeamHubAllowedCommands and hasJudgeFlags in ${rels.allowlist} must merge default defense-in-depth flags via effectiveTeamHubJudgeFlags() (PR #1245).`,
    );
  }

  const sanitizeTriggerFn = readGoFnBlock(
    loaded.runsSanitize,
    "SanitizeTriggerPayloadSummary",
  );
  if (
    !sanitizeTriggerFn ||
    !sanitizeTriggerFn.includes("redactRunPayloadValue(") ||
    !sanitizeTriggerFn.includes("redactRunTextSecrets(") ||
    !sanitizeTriggerFn.includes("fence.NeutralizeTags(")
  ) {
    violations.push(
      `[${guardId}] SanitizeTriggerPayloadSummary in ${rels.runsSanitize} must recursively redact payload secrets and neutralize tags with fence.NeutralizeTags() (PR #1245).`,
    );
  }

  const redactRunTextFn = readGoFnBlock(
    loaded.runsSanitize,
    "redactRunTextSecrets",
  );
  const requiredSecretPatterns = [
    "runSecretIngestPathPattern",
    "runSecretWebhookSecPattern",
    "runSecretWebhookIDPattern",
    "runSecretBearerPattern",
    "runSecretBasicPattern",
    "runSecretAWSAKIAPattern",
    "runSecretAWSTempPattern",
    "runSecretGitHubTokenPattern",
    "runSecretOpenAIKeyPattern",
    "runSecretStripeKeyPattern",
    "runSecretPEMPattern",
  ];
  if (!redactRunTextFn || !redactRunTextFn.includes('"\\x00"')) {
    violations.push(
      `[${guardId}] redactRunTextSecrets in ${rels.runsSanitize} must strip NUL bytes ("\\x00") before secret redaction (PR #1245).`,
    );
  }
  for (const patternName of requiredSecretPatterns) {
    if (!redactRunTextFn || !redactRunTextFn.includes(patternName)) {
      violations.push(
        `[${guardId}] redactRunTextSecrets in ${rels.runsSanitize} must apply ${patternName} (PR #1245).`,
      );
    }
  }

  const recordRunFn = readGoFnBlock(loaded.runs, "recordRoutineRunTx");
  const finalizeRunFn = readGoFnBlock(
    loaded.runs,
    "finalizeRoutineRunDeliveryTx",
  );
  if (
    !recordRunFn ||
    !recordRunFn.includes("redactRunTextSecrets(") ||
    !recordRunFn.includes("SanitizeTriggerPayloadSummary(") ||
    !finalizeRunFn ||
    !finalizeRunFn.includes("redactRunTextSecrets(")
  ) {
    violations.push(
      `[${guardId}] recordRoutineRunTx and finalizeRoutineRunDeliveryTx in ${rels.runs} must redact run summaries via redactRunTextSecrets() and sanitize trigger payloads via SanitizeTriggerPayloadSummary() (PR #1245).`,
    );
  }

  const sanitizeFieldsFn = readGoFnBlock(
    loaded.handlersReminders,
    "sanitizeRoutineRunModelFields",
  );
  const publicRunModelFn = readGoFnBlock(
    loaded.handlersReminders,
    "publicRoutineRunModel",
  );
  const agentRunModelFn = readGoFnBlock(
    loaded.agentRoutines,
    "agentRoutineRunModel",
  );
  if (
    !sanitizeFieldsFn ||
    !sanitizeFieldsFn.includes("reminder.SanitizeTriggerPayloadSummary(") ||
    !publicRunModelFn ||
    !publicRunModelFn.includes("sanitizeRoutineRunModelFields(") ||
    !agentRunModelFn ||
    !agentRunModelFn.includes("sanitizeRoutineRunModelFields(")
  ) {
    violations.push(
      `[${guardId}] publicRoutineRunModel (${rels.handlersReminders}) and agentRoutineRunModel (${rels.agentRoutines}) must both route through sanitizeRoutineRunModelFields() backed by reminder.SanitizeTriggerPayloadSummary() (PR #1245).`,
    );
  }

  const resolveSpecialistFn = readGoFnBlock(
    loaded.crossAgent,
    "resolveSponsorSpecialistInTx",
  );
  if (
    !resolveSpecialistFn ||
    !resolveSpecialistFn.includes("IsActiveRoomMember(") ||
    !resolveSpecialistFn.includes('reg.AgentType != "general"') ||
    !/reg\.CreatedByActorID\s*!=\s*[A-Za-z_][\w.]*/.test(resolveSpecialistFn)
  ) {
    violations.push(
      `[${guardId}] resolveSponsorSpecialistInTx in ${rels.crossAgent} must enforce active Sponsor Room membership and same-Sponsor active general Agent ownership (PR #1245 / #1297).`,
    );
  }

  for (const fnName of [
    "prepareCrossAgentTargetDirectRoomWriteTx",
    "CreateForTargetAgent",
    "UpsertWatchPRForTargetAgent",
  ]) {
    const fnBody = readGoFnBlock(loaded.crossAgent, fnName);
    if (
      !fnBody ||
      !fnBody.includes("agentcredential.RevalidateInTx(") ||
      !fnBody.includes("rejectCrossAgentExternalNonOwnerInTx(")
    ) {
      violations.push(
        `[${guardId}] ${fnName} in ${rels.crossAgent} must revalidate credentials via agentcredential.RevalidateInTx() and reject external non-owner contexts via rejectCrossAgentExternalNonOwnerInTx() (PR #1245).`,
      );
    }
  }

  const validateCrossCtxFn = readGoFnBlock(
    loaded.crossAgent,
    "validateCrossAgentContext",
  );
  const readHelperFn = readGoFnBlock(
    loaded.crossAgent,
    "resolveCrossAgentTargetDirectRoomReadTx",
  );
  const sharedCtxBlocksExternal = Boolean(
    validateCrossCtxFn && validateCrossCtxFn.includes("ExternalNonOwner"),
  );
  const readHelperBlocksExternal = Boolean(
    readHelperFn &&
    (readHelperFn.includes("rejectCrossAgentExternalNonOwnerInTx(") ||
      readHelperFn.includes("ExternalNonOwner")),
  );
  const crossAgentReadFns = ["GetForTargetAgent", "ListForTargetAgent"];
  const unprotectedReadFns = [];
  for (const fnName of crossAgentReadFns) {
    const fnBody = readGoFnBlock(loaded.crossAgent, fnName);
    const delegatesToProtectedHelper = Boolean(
      readHelperBlocksExternal &&
      fnBody &&
      fnBody.includes("resolveCrossAgentTargetDirectRoomReadTx("),
    );
    const enforcesDirectly = Boolean(
      fnBody &&
      (fnBody.includes("rejectCrossAgentExternalNonOwnerInTx(") ||
        fnBody.includes("validateCrossAgentWriteContext(") ||
        fnBody.includes("ExternalNonOwner")),
    );
    if (
      !fnBody ||
      (!sharedCtxBlocksExternal &&
        !delegatesToProtectedHelper &&
        !enforcesDirectly)
    ) {
      unprotectedReadFns.push(fnName);
    }
  }
  unprotectedReadFns.sort();

  const effectiveBaseline = loadGuardBaseline(baseline);
  const allowedReadGaps = new Set(
    effectiveBaseline.cross_agent_read_external_non_owner_legacy_gaps ?? [],
  );
  const unprotectedSet = new Set(unprotectedReadFns);
  for (const fnName of unprotectedReadFns) {
    if (!allowedReadGaps.has(fnName)) {
      violations.push(
        `[${guardId}] ${fnName} in ${rels.crossAgent} must reject ExternalNonOwner contexts via rejectCrossAgentExternalNonOwnerInTx() or validateCrossAgentContext() (#1296).`,
      );
    }
  }
  const ratchetDownCandidates = [];
  for (const legacyFn of [...allowedReadGaps].sort()) {
    if (!unprotectedSet.has(legacyFn)) {
      ratchetDownCandidates.push({
        guard: guardId,
        target: "cross_agent_read_external_non_owner_legacy_gaps",
        fn: legacyFn,
        reason: `Cross-Agent read ${legacyFn} now enforces ExternalNonOwner isolation; tighten ratchet-baselines.json (#1296).`,
      });
    }
  }

  const forgetEntry = readGoMapEntryBlock(loaded.actionPolicy, "forget_memory");
  if (
    !forgetEntry ||
    !/Tier\s*:\s*ActionTierB\b/.test(forgetEntry) ||
    !/GeneralAgentAllowed\s*:\s*false\b/.test(forgetEntry) ||
    !/ReadOnlySweepAllowed\s*:\s*false\b/.test(forgetEntry) ||
    !/TaskContextAllowed\s*:\s*false\b/.test(forgetEntry) ||
    !/ExternalNonOwnerAllowed\s*:\s*false\b/.test(forgetEntry)
  ) {
    violations.push(
      `[${guardId}] ActionPolicyTable["forget_memory"] in ${rels.actionPolicy} must remain ActionTierB with GeneralAgentAllowed/ReadOnlySweepAllowed/TaskContextAllowed/ExternalNonOwnerAllowed all false (PR #1245).`,
    );
  }

  const tidyEntry = readGoMapEntryBlock(loaded.actionPolicy, "tidy_memory");
  if (
    !tidyEntry ||
    !/ReadOnlySweepAllowed\s*:\s*false\b/.test(tidyEntry) ||
    !/TaskContextAllowed\s*:\s*false\b/.test(tidyEntry) ||
    !/ExternalNonOwnerAllowed\s*:\s*false\b/.test(tidyEntry)
  ) {
    violations.push(
      `[${guardId}] ActionPolicyTable["tidy_memory"] in ${rels.actionPolicy} must keep ReadOnlySweepAllowed/TaskContextAllowed/ExternalNonOwnerAllowed all false (PR #1245).`,
    );
  }

  const resolveTidyFn = readGoFnBlock(
    loaded.memoryTidy,
    "ResolveMemoryTidyTarget",
  );
  if (
    !resolveTidyFn ||
    !resolveTidyFn.includes('reg.AgentType != "general"') ||
    !/reg\.CreatedByActorID\s*!=\s*[A-Za-z_][\w.]*/.test(resolveTidyFn)
  ) {
    violations.push(
      `[${guardId}] ResolveMemoryTidyTarget in ${rels.memoryTidy} must enforce same-Sponsor active general Agent ownership for cross-Agent memory tidy targets (PR #1245 / #1297).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      unprotectedCrossAgentReadFns: unprotectedReadFns,
    },
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 27 (#1293 / #1315, monotonic subset + zero-debt anti-shadowing):
 * Ensures every versioned TeamHub public HTTP prefix declared in
 * contracts/openapi/teamhub-public/teamhub-api.openapi.yaml OR mounted directly
 * on TeamHub's Go public routers (/v0, /<segment>/v<N> such as /api/v1,
 * /hooks/v1, /channels/v1, and /v<N>/<segment> such as /v1/rooms, /v1/tenants,
 * /v1/enterprise) is reserved and forwarded to TeamHub in both
 * apps/web/static-host.mjs and apps/web/vite.config.ts without shadowing
 * Node Services /v1/* routes.
 */
export function checkWebProxyOpenApiPrefixParity(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "web-proxy-openapi-prefix-parity";
  const rels = {
    openapi: "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml",
    staticHost: "apps/web/static-host.mjs",
    viteConfig: "apps/web/vite.config.ts",
  };
  const missing = [];
  for (const rel of Object.values(rels)) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
    }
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

  const openapiRaw = fs.readFileSync(path.join(repoRoot, rels.openapi), "utf8");
  const staticHost = stripJsComments(
    fs.readFileSync(path.join(repoRoot, rels.staticHost), "utf8"),
  );
  const viteConfig = stripJsComments(
    fs.readFileSync(path.join(repoRoot, rels.viteConfig), "utf8"),
  );

  const violations = [];
  const openapiPrefixes = extractTeamHubPublicApiPrefixes(openapiRaw);
  const goRouterPrefixes = extractTeamHubGoPublicApiPrefixes(repoRoot);
  const requiredPrefixes = [
    ...new Set([...openapiPrefixes, ...goRouterPrefixes]),
  ].sort();
  if (requiredPrefixes.length === 0) {
    violations.push(
      `[${guardId}] Could not discover any versioned API prefixes from ${rels.openapi} (#1293 / #1315).`,
    );
  }

  const reservedPrefixes = extractStaticHostReservedPrefixes(staticHost);
  if (!reservedPrefixes) {
    violations.push(
      `[${guardId}] Could not parse reservedPathPrefixes in ${rels.staticHost} (#1293).`,
    );
  }
  const staticRoutes = parseStaticHostServiceProxyMap(staticHost);
  if (!staticRoutes) {
    violations.push(
      `[${guardId}] Could not parse serviceProxyRoutes() in ${rels.staticHost} (#1293).`,
    );
  }
  const viteRoutes = parseViteDevProxyMap(viteConfig);
  if (!viteRoutes) {
    violations.push(
      `[${guardId}] Could not parse resolveDevelopmentProxy() in ${rels.viteConfig} (#1293).`,
    );
  }

  if (staticRoutes && staticRoutes.get("/v1") === "teamhub") {
    violations.push(
      `[${guardId}] serviceProxyRoutes() in ${rels.staticHost} must not map bare "/v1" to TeamHub; register explicit /v1/<segment> prefixes so Node Services routes (${NODE_SERVICES_V1_PREFIXES.join(", ")}) are never shadowed (#1293).`,
    );
  }
  if (viteRoutes && viteRoutes.get("/v1") === "teamhub") {
    violations.push(
      `[${guardId}] resolveDevelopmentProxy() in ${rels.viteConfig} must not map bare "/v1" to teamHubBaseUrl; register explicit /v1/<segment> prefixes so Node Services routes (${NODE_SERVICES_V1_PREFIXES.join(", ")}) are never shadowed (#1293).`,
    );
  }
  for (const nodePrefix of NODE_SERVICES_V1_PREFIXES) {
    if (staticRoutes && staticRoutes.get(nodePrefix) !== "agentService") {
      violations.push(
        `[${guardId}] serviceProxyRoutes() in ${rels.staticHost} must keep "${nodePrefix}" routed to TEAMHUB_NODE_SERVICES_URL (#1293).`,
      );
    }
    if (viteRoutes && viteRoutes.get(nodePrefix) !== "agentService") {
      violations.push(
        `[${guardId}] resolveDevelopmentProxy() in ${rels.viteConfig} must keep "${nodePrefix}" routed to agentServiceUrl (#1293).`,
      );
    }
  }

  const currentGaps = [];
  for (const prefix of requiredPrefixes) {
    if (reservedPrefixes && !isPrefixCoveredByList(prefix, reservedPrefixes)) {
      currentGaps.push(`static-host-reserved:${prefix}`);
    }
    if (staticRoutes && staticRoutes.get(prefix) !== "teamhub") {
      currentGaps.push(`static-host-proxy:${prefix}`);
    }
    if (viteRoutes && viteRoutes.get(prefix) !== "teamhub") {
      currentGaps.push(`vite-proxy:${prefix}`);
    }
  }
  currentGaps.sort();

  const effectiveBaseline = loadGuardBaseline(baseline);
  const allowedLegacyGaps = new Set(
    effectiveBaseline.web_proxy_openapi_prefix_legacy_gaps ?? [],
  );
  const currentGapSet = new Set(currentGaps);

  for (const gap of currentGaps) {
    if (!allowedLegacyGaps.has(gap)) {
      const [surface, prefix] = gap.split(":");
      violations.push(
        `[${guardId}] TeamHub public prefix "${prefix}" (from OpenAPI or Go router) is missing from ${surface} (prevent silent SPA index.html fallback, #1293 / #1315).`,
      );
    }
  }

  const ratchetDownCandidates = [];
  for (const legacyGap of [...allowedLegacyGaps].sort()) {
    if (!currentGapSet.has(legacyGap)) {
      ratchetDownCandidates.push({
        guard: guardId,
        target: "web_proxy_openapi_prefix_legacy_gaps",
        gap: legacyGap,
        reason: `Legacy web proxy gap "${legacyGap}" is now covered; tighten ratchet-baselines.json (#1293).`,
      });
    }
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      requiredPrefixes,
      missingGaps: currentGaps,
    },
    violations,
    ratchetDownCandidates,
  };
}

export function runWave2AutomationPrivacyRatchets(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const checks = [
    checkPrivacyAirlockOrgRegexSyncAndTelemetry(repoRoot),
    checkAutomationPrecheckAndRunSanitizationBoundary(repoRoot, baseline),
    checkWebProxyOpenApiPrefixParity(repoRoot, baseline),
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
  const out = runWave2AutomationPrivacyRatchets();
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
