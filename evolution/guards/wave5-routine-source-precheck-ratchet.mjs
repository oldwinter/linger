#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 52 (#1550 + #1551 + #1539):
// - report-source-failure:stage1-authz-guards-and-idempotency (#1550):
//   * ActionPolicyTable["report_routine_source_failure"] requires Stage1SensitiveWrite: true
//   * ReportSourceFailure enforces error-checked guardInternalQuotaResetMutationTx,
//     guardEventListenerAgentMutationTx, and authorizeEventListenerOwnerTx
//   * reportAgentRoutineSourceFailure wires invocation_id / Idempotency-Key deduplication
// - fail-loud-missing-source:deleted-source-and-recurring-upgrade (#1551):
//   * checkBoundSourceHealthTx returns &boundSourceIssue{...} when bound channel/webhook/github/linear
//     rows are completely deleted (0 rows in DB) instead of silently returning nil, nil
//   * applyRunNowTx invokes checkBoundSourceHealthTx on manual RunNow
//   * ApplyRoomReminderEventUpgrade SQL does not hardcode one-shot `cadence_kind = 'once_wait'`
// - precheck-command:write-side-lexical-policy-validation (#1539):
//   * normalizePrecheckCommand (cadence.go) validates read-only lexical policy (rejecting double quotes,
//     pipes, command substitution, etc.) at routine create/edit time instead of only length & \r\n\x00
// - event-listener-edit:no-redacted-event-rules-overwrite (#1454):
//   * routine-dialog-content.tsx never round-trips redacted event_rules in PATCH when editing event_listener
//   * TeamHub reminder/event_rules.go or service.go rejects literal "[redacted]" sentinel rules at write time

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as extractGoBlockG52,
  stripGoSourceComments as stripGoCommentsG52,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps as evalMonotonicG52,
  readBalancedBraces as readBracesG52,
  stripCStyleComments as stripTsCommentsG52,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as splitSwitchG52 } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { stripStringLiterals as maskStringsG52 } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import {
  collectCalledGoHelperBodies as collectHelpersG52,
  collectGoDirectAliases,
  escapeRegex as escapeRegexG52,
  findGoIfOpenBrace as findGoIfG52,
  goStringLiteralPattern,
  isAlwaysFalseExpr as isFalseG52,
  isAlwaysTrueExpr,
  loadGuardBaseline,
  propagateGoAssignedVars,
  readBalancedParens as readParensG52,
  REPO_ROOT_DEFAULT,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";
import {
  extractSqlQueryBlock,
  hasCheckedGoErrorCall,
} from "./wave5-vault-and-protected-routines-ratchet.mjs";

function loadGuard52Files(repoRoot, guardId, rels) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    if (rel.endsWith(".go")) loaded[k] = stripGoCommentsG52(raw);
    else if (rel.endsWith(".sql")) loaded[k] = raw;
    else loaded[k] = stripTsCommentsG52(raw);
  }
  return { missing, loaded };
}

function reportSourceFailureAuthzAndIdempotencyHardened(
  actionPolicyGo,
  eventUpgradeGo,
  handlerGo,
) {
  // 1. action_policy.go must set Stage1SensitiveWrite: true on "report_routine_source_failure" (#1550).
  const keyRe = new RegExp(
    `${goStringLiteralPattern("report_routine_source_failure")}\\s*:\\s*\\{`,
  );
  const keyMatch = keyRe.exec(actionPolicyGo);
  if (!keyMatch) return false;
  const policyBlock = readBracesG52(
    actionPolicyGo,
    keyMatch.index + keyMatch[0].length - 1,
  );
  if (!policyBlock) return false;
  const stage1Match = /\bStage1SensitiveWrite\s*:\s*([^,\n}]+)/.exec(
    policyBlock,
  );
  if (!stage1Match || !isAlwaysTrueExpr(stage1Match[1].trim())) {
    return false;
  }

  // 2. ReportSourceFailure must enforce error-checked quota_reset & event_listener owner guards (#1550).
  const reportFn = extractGoBlockG52(eventUpgradeGo, "ReportSourceFailure");
  if (!reportFn) return false;
  const liveReport = stripDeadFalseBranches(maskStringsG52(reportFn));
  for (const guardFn of [
    "guardInternalQuotaResetMutationTx",
    "guardEventListenerAgentMutationTx",
    "authorizeEventListenerOwnerTx",
  ]) {
    if (!hasCheckedGoErrorCall(liveReport, guardFn)) return false;
  }

  // 3. reportAgentRoutineSourceFailure must wire invocation_id / Idempotency-Key into BOTH
  // ReportSourceFailure and ReportSourceFailureForTargetAgent (when present), AND ReportSourceFailure
  // must actually consume idempotency deduplication (defeating unused vars & fake params, #1550/#1613 G52-S1).
  const handlerFn = extractGoBlockG52(
    handlerGo,
    "reportAgentRoutineSourceFailure",
  );
  if (!handlerFn) return false;
  const liveHandler = stripDeadFalseBranches(handlerFn);
  const idemVars = propagateGoAssignedVars(liveHandler, [
    "InvocationId",
    "IdempotencyKey",
    "Idempotency-Key",
  ]);
  const idemTokens = [
    "InvocationId",
    "IdempotencyKey",
    ...[...idemVars],
  ].filter(Boolean);
  const idemArgRe = new RegExp(
    `\\b(?:${idemTokens.map((t) => escapeRegexG52(t)).join("|")})\\b`,
  );
  const reportCalls = [
    ...liveHandler.matchAll(
      /\b(?:ReportSourceFailureForTargetAgent|ReportSourceFailure)\s*\(/g,
    ),
  ];
  const allReportCallsCarryIdem =
    reportCalls.length > 0 &&
    reportCalls.every((cm) => {
      const args = readParensG52(liveHandler, cm.index + cm[0].length - 1);
      return Boolean(args && idemArgRe.test(args));
    });
  const handlerIdemWrapper =
    /\b(?:claimAgentIdempotency|withIdempotentAgentWrite)\s*\(/.exec(
      liveHandler,
    );
  const wrapperPassesIdem =
    Boolean(handlerIdemWrapper) &&
    Boolean(
      readParensG52(
        liveHandler,
        handlerIdemWrapper.index + handlerIdemWrapper[0].length - 1,
      )?.match(idemArgRe),
    );
  const discardedIdem = idemTokens.some((tok) =>
    new RegExp(
      `(?:^|[\\n;{])[ \\t]*_\\s*=\\s*[^\\n;{}]*\\b${escapeRegexG52(tok)}\\b`,
      "m",
    ).test(liveHandler),
  );
  // A named parameter, a discarded local, or a call with a different key
  // does not demonstrate that the service used this invocation for deduplication.
  const claims =
    /\b(?:claimIdempotency|CheckIdempotency|RecordIdempotency)\s*\(/g;
  const serviceConsumesIdem =
    wrapperPassesIdem ||
    [...liveReport.matchAll(claims)].some((call) => {
      const args = readParensG52(liveReport, call.index + call[0].length - 1);
      if (!args) return false;
      const keys = collectGoDirectAliases(
        liveReport.slice(0, call.index),
        ["idempotencyKey", "invocationID", "InvocationID", "IdempotencyKey"],
        { invalidateReassigned: true },
      );
      return [...keys].some((key) =>
        new RegExp(`\\b${escapeRegexG52(key)}\\b`).test(args),
      );
    });
  return (
    (allReportCallsCarryIdem || wrapperPassesIdem) &&
    !discardedIdem &&
    serviceConsumesIdem
  );
}

function failLoudDeletedSourceAndRecurringUpgradeHardened(
  eventUpgradeGo,
  reminderServiceGo,
  reminderSql,
) {
  // 1. checkBoundSourceHealthTx must return &boundSourceIssue{...} when bound channel/webhook/github/linear
  // rows are missing (0 rows in DB) instead of silently falling through to `return nil, nil` (#1551).
  const healthFn = extractGoBlockG52(
    eventUpgradeGo,
    "checkBoundSourceHealthTx",
  );
  if (!healthFn) return false;
  const liveHealth = stripDeadFalseBranches(healthFn);
  const swMatch = /\bswitch\s+source\s*\{/.exec(liveHealth);
  if (!swMatch) return false;
  const swBody = readBracesG52(
    liveHealth,
    swMatch.index + swMatch[0].length - 1,
  );
  if (!swBody) return false;

  const clauses = splitSwitchG52(swBody);
  const channelClause = clauses.find((c) =>
    new RegExp(goStringLiteralPattern("channel")).test(c.header),
  );
  const webhookClause = clauses.find((c) =>
    new RegExp(goStringLiteralPattern("webhook")).test(c.header),
  );
  const externalClause = clauses.find(
    (c) =>
      new RegExp(goStringLiteralPattern("github")).test(c.header) &&
      new RegExp(goStringLiteralPattern("linear")).test(c.header),
  );
  if (!channelClause || !webhookClause || !externalClause) return false;

  // Each branch must have a post-loop / not-found `&boundSourceIssue{` return (at least 2 returns in
  // channel/webhook or an explicit `!found` / unconditional tail `return &boundSourceIssue{` after loops).
  const branchDetectsMissingRow = (body) => {
    const liveBranch = stripDeadFalseBranches(body);
    const lastForIdx = liveBranch.lastIndexOf("for ");
    if (lastForIdx < 0) return false;
    const forBraceIdx = liveBranch.indexOf("{", lastForIdx);
    if (forBraceIdx < 0) return false;
    const forBlock = readBracesG52(liveBranch, forBraceIdx);
    if (!forBlock) return false;
    const afterLastLoop = liveBranch.slice(forBraceIdx + forBlock.length);
    return /\breturn\s+&boundSourceIssue\s*\{/.test(afterLastLoop);
  };
  if (
    !branchDetectsMissingRow(channelClause.body) ||
    !branchDetectsMissingRow(webhookClause.body) ||
    !branchDetectsMissingRow(externalClause.body)
  ) {
    return false;
  }

  // 2. applyRunNowTx must call checkBoundSourceHealthTx (not discarded) when FailLoudOnMissingSource is set (#1551).
  const runNowFn = extractGoBlockG52(reminderServiceGo, "applyRunNowTx");
  if (!runNowFn) return false;
  const liveRunNow = stripDeadFalseBranches(maskStringsG52(runNowFn));
  if (!hasCheckedGoErrorCall(liveRunNow, "checkBoundSourceHealthTx")) {
    return false;
  }

  // 3. ApplyRoomReminderEventUpgrade SQL must NOT hardcode one-shot `cadence_kind = 'once_wait'`
  // (including SQL string concatenation `'once_' || 'wait'` / `concat('once_', 'wait')`, #1551/#1613 G52-S2).
  const applySql = extractSqlQueryBlock(
    reminderSql,
    "ApplyRoomReminderEventUpgrade",
  );
  if (!applySql) return false;
  let normalizedSql = applySql;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = normalizedSql
      .replace(/'([^']*)'\s*\|\|\s*'([^']*)'/g, (_, a, b) => `'${a}${b}'`)
      .replace(
        /\bconcat\s*\(\s*('[a-z_]*'(?:\s*,\s*'[a-z_]*')+)\s*\)/gi,
        (_, literals) => "'" + literals.replace(/['\s,]/g, "") + "'",
      )
      .replace(/\(\s*('[a-z_]*')\s*\)/gi, "$1");
    if (next === normalizedSql) break;
    normalizedSql = next;
  }
  if (/\bcadence_kind\s*=\s*'once_wait'/i.test(normalizedSql)) {
    return false;
  }
  return true;
}

function goBodyValidatesPrecheckLexicalSyntax(liveCode) {
  const rejectsDoubleQuotes =
    /(?:strings\.ContainsAny\s*\([^)]*\\"|strings\.Contains\s*\([^)]*\\"|ch\s*==\s*'\\"'|r\s*==\s*'"'|case\s+'"')/.test(
      liveCode,
    );
  const rejectsShellMeta =
    /(?:strings\.ContainsAny\s*\([^)]*\||strings\.Contains\s*\([^)]*"\$\("|strings\.Contains\s*\([^)]*"\|"|case\s+'\|'|r\s*==\s*'\|')/.test(
      liveCode,
    );
  return rejectsDoubleQuotes && rejectsShellMeta;
}

function precheckCommandValidatesLexicalPolicyAtWriteTime(cadenceGo) {
  const normFn = extractGoBlockG52(cadenceGo, "normalizePrecheckCommand");
  if (!normFn) return false;
  const liveNorm = stripDeadFalseBranches(normFn);

  // Direct inline double-quote + shell metacharacter validation inside normalizePrecheckCommand (#1539).
  if (
    goBodyValidatesPrecheckLexicalSyntax(liveNorm) &&
    /\b(?:ErrPrecheckInvalid|ErrInvalid|fmt\.Errorf|errors\.New)\b/.test(
      liveNorm,
    )
  ) {
    return true;
  }

  // Delegating to a validator helper: MUST verify the helper body actually checks lexical syntax
  // (defeating empty `func validatePrecheckPolicy(string) error { return nil }` shells, #1613 G52-S3a).
  const helperRe =
    /\b([A-Za-z_]\w*\.)?(validate\w*Precheck\w*|parseAndValidate\w*Precheck\w*|check\w*Precheck\w*Policy|ValidatePrecheck\w*|ParseAndValidate\w*)\s*\(/g;
  let hm;
  while ((hm = helperRe.exec(liveNorm)) !== null) {
    const pkgPrefix = hm[1] ?? "";
    const fnName = hm[2];
    if (!hasCheckedGoErrorCall(liveNorm, fnName)) continue;
    if (pkgPrefix) {
      // Qualified external package call (e.g. `precheck.Validate(...)`) is valid only if imported.
      const pkgName = pkgPrefix.slice(0, -1);
      if (new RegExp(`["/]${escapeRegexG52(pkgName)}"`).test(cadenceGo)) {
        return true;
      }
      continue;
    }
    const helpers = collectHelpersG52(cadenceGo, `${fnName}()`, 2);
    const validator = helpers.find((h) => h.name === fnName);
    if (!validator) continue;
    for (const { name, body } of helpers) {
      // Forwarding only counts if a helper's error reaches its caller.
      if (
        name !== fnName &&
        !hasCheckedGoErrorCall(validator.body, name) &&
        !new RegExp(`\\breturn\\s+${escapeRegexG52(name)}\\s*\\(`).test(
          validator.body,
        )
      )
        continue;
      if (
        goBodyValidatesPrecheckLexicalSyntax(body) &&
        /\breturn\b[^\n]*\b(?:ErrPrecheckInvalid|ErrInvalid|fmt\.Errorf|errors\.New)\b/.test(
          body,
        )
      )
        return true;
    }
  }
  return false;
}

function eventListenerEditPreservesRedactedRules(
  routineDialogTsx,
  eventRulesGo,
  reminderServiceGo,
) {
  // 1. Web RoutineDialogContent must NOT send redacted event_rules in PATCH when editing an event_listener (#1454/#1631).
  const liveDialog = stripDeadFalseBranches(routineDialogTsx);
  const lastPatchIdx = liveDialog.lastIndexOf(
    'PATCH("/v0/routines/{routineId}"',
  );
  if (lastPatchIdx < 0) return false;
  const editSliceStart = Math.max(0, lastPatchIdx - 1600);
  const editSlice = liveDialog.slice(editSliceStart, lastPatchIdx);
  const eventListenerFlag = "(?:isEditingEventListener|isEventListenerMode)";
  // Require the actual `nextCadence` initializer OR the `cadence:` property in `patchBody`
  // to be directly gated by `!isEditingEventListener` (rejecting unrelated references elsewhere in editSlice).
  const nextCadenceInit = /\bconst\s+nextCadence\s*=\s*([^;]+);/.exec(
    editSlice,
  );
  const patchBodyMatch = /\bconst\s+patchBody\b[^=]*=\s*\{/.exec(editSlice);
  const patchBodyObj = patchBodyMatch
    ? readBracesG52(
        editSlice,
        patchBodyMatch.index + patchBodyMatch[0].length - 1,
      )
    : "";
  const cadenceInitGated =
    Boolean(nextCadenceInit) &&
    new RegExp(
      `(?:!\\s*${eventListenerFlag}\\b[\\s\\S]*&&|\\b${eventListenerFlag}\\s*\\?\\s*undefined\\s*:)`,
    ).test(nextCadenceInit[1]);
  const patchCadenceGated =
    Boolean(patchBodyObj) &&
    new RegExp(
      `!\\s*${eventListenerFlag}\\b[^?:]*\\?\\s*\\{\\s*cadence\\b|\\b${eventListenerFlag}\\s*\\?\\s*\\{\\s*\\}\\s*:\\s*\\{\\s*cadence\\b`,
    ).test(patchBodyObj);
  const patchOmitsCadence =
    Boolean(patchBodyObj) && !/\bcadence\s*:/.test(patchBodyObj);
  if (!cadenceInitGated && !patchCadenceGated && !patchOmitsCadence) {
    return false;
  }

  // 2. TeamHub NormalizeEventRule (singular), NormalizeEventRules (plural), or reminder Update
  // must reject literal "[redacted]" sentinel values on actual redactable rule fields (#1454/#1631).
  const normRuleFn = extractGoBlockG52(eventRulesGo, "NormalizeEventRule");
  const normRulesFn = extractGoBlockG52(eventRulesGo, "NormalizeEventRules");
  const updateFn = extractGoBlockG52(reminderServiceGo, "Update");
  const redactedLitRe = new RegExp(goStringLiteralPattern("[redacted]"), "i");
  const nonRedactableSourceOnlyRe =
    /^\s*(?:strings\.\w+\s*\(\s*)*\b(?:r|rule)\.(?:Source|Event)\b(?:\s*\))*\s*==\s*["`]?\[redacted\]["`]?\s*$/i;
  const rejectsSentinelInGo = (fnBody, fileSrc) => {
    if (!fnBody) return false;
    const bodies = [
      stripDeadFalseBranches(fnBody),
      ...collectHelpersG52(fileSrc, fnBody, 2).map((h) => h.body),
    ];
    for (const live of bodies) {
      const ifRe = /\bif\b/g;
      let im;
      while ((im = ifRe.exec(live)) !== null) {
        const bIdx = findGoIfG52(live, im.index + 2);
        if (bIdx < 0) continue;
        const cond = live.slice(im.index + 2, bIdx);
        if (isFalseG52(cond)) continue;
        const body = readBracesG52(live, bIdx);
        if (!body || !/\breturn\b/.test(stripDeadFalseBranches(body))) continue;
        if (nonRedactableSourceOnlyRe.test(cond)) continue;
        const checksRedacted =
          (redactedLitRe.test(cond) &&
            !/\b(?:r|rule)\.(?:Source|Event)\b/.test(cond)) ||
          /\b(?:containsRedacted|hasRedacted|isRedactedSentinel|redactedSentinel)\w*/i.test(
            cond,
          );
        if (
          checksRedacted &&
          /\b(?:ErrEventRuleInvalid|ErrInvalid|fmt\.Errorf|errors\.New)\b/.test(
            body,
          )
        ) {
          return true;
        }
      }
    }
    return false;
  };
  return (
    rejectsSentinelInGo(normRuleFn, eventRulesGo) ||
    rejectsSentinelInGo(normRulesFn, eventRulesGo) ||
    rejectsSentinelInGo(updateFn, reminderServiceGo)
  );
}

/**
 * Guard 52 (Monotonic Subset, #1550 + #1551 + #1539 + #1454):
 * Tracks remaining open P1 TeamHub & Web Automation/Routine security and fail-fast
 * correctness boundaries: report_routine_source_failure Stage1/authz/idempotency,
 * fail_loud deleted-source & recurring upgrade preservation, write-side precheck_command
 * lexical policy validation, and event_listener edit redacted-rule overwrite protection.
 */
export function checkRoutineSourceFailureAndPrecheckPolicyBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "protected-routines-source-failure-and-precheck-boundary";
  const rels = {
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
    handler:
      "apps/teamhub/internal/app/contract_server_agent_routines_event_upgrade.go",
    reminderService: "apps/teamhub/internal/reminder/service.go",
    reminderSql: "apps/teamhub/internal/store/queries/reminder.sql",
    cadence: "apps/teamhub/internal/reminder/cadence.go",
    eventRules: "apps/teamhub/internal/reminder/event_rules.go",
    routineDialog:
      "apps/web/src/features/rooms/task-sidebar/routine-dialog-content.tsx",
  };
  const { missing, loaded } = loadGuard52Files(repoRoot, guardId, rels);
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
  if (
    !reportSourceFailureAuthzAndIdempotencyHardened(
      loaded.actionPolicy,
      loaded.eventUpgrade,
      loaded.handler,
    )
  ) {
    observedGaps.push(
      "report-source-failure:stage1-authz-guards-and-idempotency",
    );
  }
  if (
    !failLoudDeletedSourceAndRecurringUpgradeHardened(
      loaded.eventUpgrade,
      loaded.reminderService,
      loaded.reminderSql,
    )
  ) {
    observedGaps.push(
      "fail-loud-missing-source:deleted-source-and-recurring-upgrade",
    );
  }
  if (!precheckCommandValidatesLexicalPolicyAtWriteTime(loaded.cadence)) {
    observedGaps.push("precheck-command:write-side-lexical-policy-validation");
  }
  if (
    !eventListenerEditPreservesRedactedRules(
      loaded.routineDialog,
      loaded.eventRules,
      loaded.reminderService,
    )
  ) {
    observedGaps.push("event-listener-edit:no-redacted-event-rules-overwrite");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evalMonotonicG52({
    guardId,
    baselineKey: "routine_source_failure_and_precheck_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.routine_source_failure_and_precheck_legacy_gaps,
    violationMessages: {
      "event-listener-edit:no-redacted-event-rules-overwrite": `[${guardId}] ${rels.routineDialog} must not round-trip redacted event_rules in PATCH when editing event_listener routines, and ${rels.eventRules}/${rels.reminderService} must reject literal "[redacted]" sentinel rules (#1454).`,
      "fail-loud-missing-source:deleted-source-and-recurring-upgrade": `[${guardId}] checkBoundSourceHealthTx (${rels.eventUpgrade}), applyRunNowTx (${rels.reminderService}), and ApplyRoomReminderEventUpgrade (${rels.reminderSql}) must report 0-row deleted sources, run health checks on manual RunNow, and preserve recurring cadence instead of hardcoding once_wait (#1551).`,
      "precheck-command:write-side-lexical-policy-validation": `[${guardId}] normalizePrecheckCommand (${rels.cadence}) must enforce read-only lexical policy validation (rejecting double quotes, pipes, command substitution) at write time (#1539).`,
      "report-source-failure:stage1-authz-guards-and-idempotency": `[${guardId}] report_routine_source_failure (${rels.actionPolicy}, ${rels.eventUpgrade}, ${rels.handler}) must require Stage1SensitiveWrite: true, enforce quota_reset & event_listener ownership guards, and deduplicate by invocation_id/Idempotency-Key (#1550).`,
    },
    ratchetReason: (gap) =>
      `Routine source-failure / precheck / event-listener gap "${gap}" is now fixed; tighten routine_source_failure_and_precheck_legacy_gaps in ratchet-baselines.json (#1550/#1551/#1539/#1454).`,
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
  const check = checkRoutineSourceFailureAndPrecheckPolicyBoundary();
  const summary = {
    ok: check.ok,
    checks: [check],
    violations: check.violations,
    ratchetDownCandidates: check.ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.id}\n`);
    for (const v of check.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
