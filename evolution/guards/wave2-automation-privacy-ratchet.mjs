#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchets for Wave 2 Privacy Airlock
// control-plane sync and Automation Track 2A security boundaries:
// - Guard 25: Privacy Airlock org regex_rules sync, POLICY_LOCKED floor & audit
//   route/engine telemetry (#1197 / PR #1250)
// - Guard 26: Automation Wave 2 precheck judge-flag defense-in-depth, routine
//   run payload/secret sanitization, cross-Agent Sponsor isolation, and
//   memory forget/tidy boundaries (PR #1245)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");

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
    !updatePolicyFn.includes("stripOrgCoveredRegexRules(") ||
    !updatePolicyFn.includes("effectiveRegexRulesLocked()")
  ) {
    violations.push(
      `[${guardId}] updatePolicyWithRegexRules in ${rels.control} must validate RE2 rules, enforce validatePersonalRegexRulesLocked(), merge org rules first, apply via detector.SetRegexRules(), strip org-covered duplicates, and mirror effectiveRegexRulesLocked() (#1197).`,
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
  if (
    !reconcileFn ||
    !reconcileFn.includes("extractLiveAirlockRegexRules(") ||
    !reconcileFn.includes("privacyRegexRulesDiffer(") ||
    /\|\|\s*len\s*\(\s*orgRegexRules\s*\)\s*>\s*0/.test(reconcileFn) ||
    !reconcileFn.includes("[]policy.RegexRule{}")
  ) {
    violations.push(
      `[${guardId}] reconcileEnterpriseDaemonAirlockConfig in ${rels.enterprisePolicy} must diff live regex_rules canonically via extractLiveAirlockRegexRules() + privacyRegexRulesDiffer(), forbid unconditional || len(orgRegexRules) > 0 polling storms, and send explicit []policy.RegexRule{} when clearing stale rules (#1197).`,
    );
  }

  const buildPayloadFn = readGoFnBlock(
    loaded.enterprisePolicy,
    "buildDaemonPrivacyPolicyPayload",
  );
  if (
    !buildPayloadFn ||
    !buildPayloadFn.includes('payload["regex_rules"] = []policy.RegexRule{}')
  ) {
    violations.push(
      `[${guardId}] buildDaemonPrivacyPolicyPayload in ${rels.enterprisePolicy} must send explicit empty regex_rules when enterprise org regex rules are cleared (#1197).`,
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
 * Guard 26 (PR #1245, zero-debt): Locks Automation Wave 2 Track 2A security
 * boundaries across Daemon --precheck judge-flag defense-in-depth, Routine run
 * secret/prompt-injection sanitization, cross-Agent Sponsor isolation, and
 * memory forget/tidy action policies and target authorization.
 */
export function checkAutomationPrecheckAndRunSanitizationBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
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
    !resolveSpecialistFn.includes("reg.CreatedByActorID != auth.SponsorActorID")
  ) {
    violations.push(
      `[${guardId}] resolveSponsorSpecialistInTx in ${rels.crossAgent} must enforce active Sponsor Room membership and same-Sponsor active general Agent ownership (PR #1245).`,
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
    !resolveTidyFn.includes("reg.CreatedByActorID != callerSponsorActorID")
  ) {
    violations.push(
      `[${guardId}] ResolveMemoryTidyTarget in ${rels.memoryTidy} must enforce same-Sponsor active general Agent ownership for cross-Agent memory tidy targets (PR #1245).`,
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

export function runWave2AutomationPrivacyRatchets(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const checks = [
    checkPrivacyAirlockOrgRegexSyncAndTelemetry(repoRoot),
    checkAutomationPrecheckAndRunSanitizationBoundary(repoRoot),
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
