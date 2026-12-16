#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 58 (Round 42 Chaos QA findings #1686-#1690):
// - #1686 (P0): TeamHub reminder/rrule_advance.go violatesMinIntervalExactCountHourly int64 time.Duration overflow infinite-loop CPU DoS
// - #1687 (P1): TeamHub app/contract_server_agent_routines.go agentRoutineModelForAuth ExternalNonOwner P2 field leaks (ResultsToTarget, PrecheckCommand, WaitEventKey)
// - #1688 (P1): TeamHub reminder/event_upgrade.go ReportSourceFailure missing authorizeProtectedRoutineUpdateTx cross-owner guard
// - #1689 (P1): TeamHub webhook/oauth_provision.go multi-OAuth connections[0] silent selection & CGNAT (100.64.0.0/10) / 0.0.0.0/8 callback SSRF
// - #1690 (P1): Web wrapped-lingerx [null] array crashes (5 arrays), Act 3 HTTP 429 telemetry poll storm, and missing sync Ref locks on wallpaper/copy export

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG58 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  collectCalledGoHelperBodies,
  findGoIfOpenBrace,
  hasRealNonNullFilterCall,
  loadGuardBaseline,
  loadSourceFiles,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveGoIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round42-rrule-oauth-wrapped-ratchet";
const BASELINE_KEY = "round42_rrule_oauth_wrapped_legacy_gaps";

const VIOLATION_MESSAGES = {
  "rrule-advance:hourly-duration-overflow-guard":
    "reminder/rrule_advance.go violatesMinIntervalExactCountHourly must guard against int64 time.Duration multiplication overflow instead of unbounded baseHour.Add(time.Duration(k) * step) (#1686).",
  "agent-routines:external-non-owner-p2-fields-redaction":
    "app/contract_server_agent_routines.go agentRoutineModelForAuth must redact ResultsToTarget, PrecheckCommand, and WaitEventKey under ExternalNonOwner (#1687).",
  "event-upgrade:report-source-failure-protected-auth":
    "reminder/event_upgrade.go ReportSourceFailure must enforce authorizeProtectedRoutineUpdateTx before claimIdempotency or mutating routine run state (#1688).",
  "oauth-webhook:multi-connection-fail-closed":
    "webhook/oauth_provision.go EnsureManagedOAuthWebhook must fail closed when len(connections) > 1 instead of silently picking connections[0] (#1689).",
  "oauth-webhook:public-origin-cgnat-and-zero-cidr-ssrf":
    "webhook/oauth_provision.go validatePublicWebhookOrigin must reject RFC 6598 CGNAT (100.64.0.0/10), IPv4-mapped non-public IPs, and 0.0.0.0/8 beyond net.IP.IsPrivate() (#1689).",
  "wrapped:model-null-array-element-guard":
    "web wrapped-lingerx/wrapped-model.ts normalizeWrappedSummary must filter null/non-object items on all 5 arrays (topActions, topAgents, topModels, topAutomations, channelsUsed) before .map() (#1690).",
  "wrapped:local-telemetry-429-poll-backoff":
    "web wrapped-lingerx/wrapped-queries.ts useWrappedLocalTelemetryQuery must stop or back off refetchInterval on HTTP 429/401/403 errors (#1690).",
  "wrapped:wallpaper-and-copy-sync-inflight-lock":
    "web wrapped-lingerx/wrapped-page.tsx handleSetDesktopWallpaper and handleCopySummaryImage must both enforce synchronous useRef in-flight locks (#1690).",
};

function liveGoFn(src, name) {
  const fn = readGoFnBlock(stripGoSourceComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function joinGoHelperBodies(fileSrc, snippet) {
  return collectCalledGoHelperBodies(fileSrc, snippet, 2)
    .map((helper) => helper.body)
    .join("\n");
}

function extractCallbackBody(strippedTs, constName) {
  const re = new RegExp(
    `const\\s+${constName}\\s*=\\s*useCallback\\s*\\(\\s*async\\s*\\([^)]*\\)\\s*=>\\s*\\{`,
  );
  const m = re.exec(strippedTs);
  if (!m) return "";
  const openBrace = m.index + m[0].length - 1;
  const body = readBalancedBraces(strippedTs, openBrace);
  return body ? stripDeadFalseBranches(body) : "";
}

function inspectRRuleAndRoutineGaps(loaded, gaps) {
  // 1. #1686: RRULE hourly int64 time.Duration overflow infinite-loop CPU DoS
  const rruleSrc = stripGoSourceComments(loaded.rruleAdvance);
  const hourlyFn = liveGoFn(rruleSrc, "violatesMinIntervalExactCountHourly");
  const countHourlyFn = liveGoFn(rruleSrc, "countHourlyInRange");
  const hourlyAtFn = liveGoFn(rruleSrc, "hourlyAt");
  const hasUnboundedDurationAdd = (fn) => {
    if (!fn) return false;
    const hasDurMulAdd =
      /\.Add\s*\([^;\n]*\btime\.Duration\s*\([^)]+\)\s*\*\s*(?!time\.(?:Minute|Second)\b)[A-Za-z0-9_(]/.test(
        fn,
      );
    const hasOverflowGuard =
      /\bmath\.MaxInt64\b/.test(fn) ||
      /\bhourUTC\.Before\s*\(\s*(?:baseHour|prev)\s*\)/.test(fn) ||
      /\b(?:next|lastHourUTC)\.Before\s*\(\s*hourUTC\s*\)/.test(fn);
    return hasDurMulAdd && !hasOverflowGuard;
  };
  if (
    !hourlyFn ||
    hasUnboundedDurationAdd(hourlyFn) ||
    hasUnboundedDurationAdd(countHourlyFn) ||
    hasUnboundedDurationAdd(hourlyAtFn)
  ) {
    gaps.push("rrule-advance:hourly-duration-overflow-guard");
  }

  // 2. #1687: ExternalNonOwner routine redaction of ResultsToTarget, PrecheckCommand, WaitEventKey
  const routinesSrc = stripGoSourceComments(loaded.agentRoutines);
  const modelForAuth = liveGoFn(routinesSrc, "agentRoutineModelForAuth");
  let extBody = "";
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(modelForAuth)) !== null) {
    const bIdx = findGoIfOpenBrace(modelForAuth, m.index + 2);
    if (bIdx < 0) continue;
    const cond = modelForAuth.slice(m.index + 2, bIdx);
    const positiveExtCond = hasTopLevelDisjunct(
      cond,
      (d) =>
        !/&&/.test(d) &&
        /^authority\.ExternalAttribution\.ExternalNonOwner$/.test(d),
    );
    if (positiveExtCond) {
      const rawBody = readBalancedBraces(modelForAuth, bIdx) ?? "";
      extBody = stripDeadFalseBranches(rawBody);
      break;
    }
  }
  const extScope = extBody
    ? `${extBody}\n${joinGoHelperBodies(routinesSrc, extBody)}`
    : "";
  const clearsResultsTarget =
    /(?:value|model|r)\.ResultsToTarget\s*=\s*(?:nil|"")/.test(extScope);
  const clearsPrecheck =
    /(?:value|model|r)\.PrecheckCommand\s*=\s*(?:nil|"")/.test(extScope);
  const clearsWaitKey =
    /(?:value\.Cadence|cadence|model\.Schedule|schedule)\.WaitEventKey\s*=\s*(?:nil|"")/.test(
      extScope,
    );
  if (!extBody || !clearsResultsTarget || !clearsPrecheck || !clearsWaitKey) {
    gaps.push("agent-routines:external-non-owner-p2-fields-redaction");
  }

  // 3. #1688: ReportSourceFailure protected-routine & ExternalNonOwner auth
  const reportFn = liveGoFn(loaded.eventUpgrade, "ReportSourceFailure");
  const claimIdx = reportFn.search(/\bclaimIdempotency\s*\(/);
  const preClaim = claimIdx >= 0 ? reportFn.slice(0, claimIdx) : reportFn;
  const checksProtectedAuthErr =
    hasLiveGoIf(
      preClaim,
      (c) =>
        /\bauthorizeProtectedRoutineUpdateTx\s*\(/.test(c) &&
        /!=\s*nil\b/.test(c),
      (b) => /\breturn\b/.test(b),
    ) ||
    (() => {
      const assign =
        /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*authorizeProtectedRoutineUpdateTx\s*\(/m.exec(
          preClaim,
        );
      if (!assign) return false;
      const errVar = assign[1];
      return hasLiveGoIf(
        preClaim.slice(assign.index + assign[0].length),
        (c) => new RegExp(`\\b${errVar}\\s*!=\\s*nil\\b`).test(c),
        (b) => /\breturn\b/.test(b),
      );
    })();
  const blocksExternalNonOwner = hasLiveGoIf(
    preClaim,
    (c) =>
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /^authority\.ExternalNonOwner$/.test(d),
      ),
    (b) => /\breturn\b/.test(b) && /\bErrForbidden\b/.test(b),
  );
  if (!reportFn || !checksProtectedAuthErr || !blocksExternalNonOwner) {
    gaps.push("event-upgrade:report-source-failure-protected-auth");
  }
}

function inspectOAuthWebhookGaps(loaded, gaps) {
  const oauthSrc = stripGoSourceComments(loaded.oauthProvision);
  const provFn =
    liveGoFn(oauthSrc, "EnsureManagedOAuthWebhook") ||
    liveGoFn(oauthSrc, "ProvisionOAuthWebhook");
  const provScope = `${provFn}\n${joinGoHelperBodies(oauthSrc, provFn)}`;
  const blindPickIdx = provFn.search(/\bconnections\s*\[\s*0\s*\]/);
  const beforePick =
    blindPickIdx >= 0 ? provFn.slice(0, blindPickIdx) : provScope;
  const hasMultiConnFailClosed = hasLiveGoIf(
    beforePick,
    (c) =>
      /\blen\s*\(\s*connections\s*\)\s*(?:>\s*1|!=\s*1)/.test(
        unwrapOuterParens(c),
      ),
    (b) => /\breturn\b/.test(b),
  );
  if (!provFn || !hasMultiConnFailClosed) {
    gaps.push("oauth-webhook:multi-connection-fail-closed");
  }

  const originFn = liveGoFn(oauthSrc, "validatePublicWebhookOrigin");
  const originScope = `${originFn}\n${joinGoHelperBodies(oauthSrc, originFn)}`;
  const delegatesToGuard =
    /\b(?:secguard|netguard|netaddr|urlguard)\.[A-Za-z0-9_]+/.test(
      originScope,
    ) ||
    /\b(?:IsBlockedIP|IsPublicIP|ValidatePublicIP|ValidatePublicURL|ValidatePublicHostSyntax|isNonPublicIP|isBlockedWebhookIP|isPublicWebhookIP)\s*\(/.test(
      originScope,
    );
  const usesNetipCgnatAndZero =
    /\bnetip\.ParseAddr\s*\(/.test(originScope) &&
    /\.Unmap\s*\(\s*\)/.test(originScope) &&
    /(?:100\.64\.0\.0\/10|0x64|==\s*100\b)/.test(originScope) &&
    /(?:0\.0\.0\.0\/8|\[\s*0\s*\]\s*==\s*0)/.test(originScope);
  if (!originFn || (!delegatesToGuard && !usesNetipCgnatAndZero)) {
    gaps.push("oauth-webhook:public-origin-cgnat-and-zero-cidr-ssrf");
  }
}

function inspectWrappedLingerxGaps(loaded, gaps) {
  // 6. #1690 part 1: normalizeWrappedSummary 5 arrays null-element safety
  const modelStripped = stripCStyleComments(loaded.wrappedModel);
  const normFn = extractTsFnG58(modelStripped, "normalizeWrappedSummary");
  const liveNorm = normFn ? stripDeadFalseBranches(normFn) : "";
  const guardedArrays = [
    "topActions",
    "topAgents",
    "topModels",
    "topAutomations",
    "channelsUsed",
  ];
  let allArraysSafe = Boolean(liveNorm);
  for (const field of guardedArrays) {
    const bareMapRe = new RegExp(`\\.${field}\\s*\\??\\.map\\s*\\(`);
    if (bareMapRe.test(liveNorm)) {
      allArraysSafe = false;
      break;
    }
    const filterRe = new RegExp(`\\.${field}\\s*\\??\\.filter\\s*\\(`, "g");
    const m = filterRe.exec(liveNorm);
    if (!m) {
      allArraysSafe = false;
      break;
    }
    const openIdx = m.index + m[0].length - 1;
    if (!hasRealNonNullFilterCall(liveNorm, openIdx, modelStripped)) {
      allArraysSafe = false;
      break;
    }
  }
  if (!allArraysSafe) {
    gaps.push("wrapped:model-null-array-element-guard");
  }

  // 7. #1690 part 2: Act 3 telemetry query 429 poll backoff/stop
  const queriesStripped = stripCStyleComments(loaded.wrappedQueries);
  const queryFn = extractTsFnG58(
    queriesStripped,
    "useWrappedLocalTelemetryQuery",
  );
  const liveQuery = queryFn ? stripDeadFalseBranches(queryFn) : "";
  const refetchMatch =
    /\brefetchInterval\s*:\s*(?:\([^)]*\)|[A-Za-z_]\w*)\s*=>|\brefetchInterval\s*:\s*function\b|\brefetchInterval\s*\(/.exec(
      liveQuery,
    );
  const refetchWindow = refetchMatch
    ? liveQuery.slice(refetchMatch.index, refetchMatch.index + 400)
    : "";
  const calledHelpers = new Set(
    [...refetchWindow.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map((h) => h[1]),
  );
  let helperScope = liveQuery;
  for (const name of calledHelpers) {
    const body = extractTsFnG58(queriesStripped, name);
    if (body) helperScope += `\n${stripDeadFalseBranches(body)}`;
  }
  const has429StopOrBackoff =
    Boolean(refetchMatch) &&
    /\b429\b/.test(helperScope) &&
    (/\breturn\s+false\b|:\s*false\b/.test(refetchWindow) ||
      /Math\.min\s*\(/.test(helperScope));
  if (!liveQuery || !has429StopOrBackoff) {
    gaps.push("wrapped:local-telemetry-429-poll-backoff");
  }

  // 8. #1690 part 3: synchronous useRef in-flight locks on wallpaper + copy image
  const pageStripped = stripCStyleComments(loaded.wrappedPage);
  const wallpaperBody = extractCallbackBody(
    pageStripped,
    "handleSetDesktopWallpaper",
  );
  const copyBody = extractCallbackBody(pageStripped, "handleCopySummaryImage");
  const hasSyncRefLock = (body) => {
    const m =
      /\bif\s*\([^)]*\b([A-Za-z_]\w*)\.current\b[^)]*\)\s*return\b/.exec(body);
    if (!m) return false;
    const refName = m[1];
    const declaredRef = new RegExp(
      `\\bconst\\s+${refName}\\s*=\\s*useRef(?:<[^>]*>)?\\s*\\(\\s*false\\s*\\)`,
    ).test(pageStripped);
    return (
      declaredRef &&
      new RegExp(`\\b${refName}\\.current\\s*=\\s*true\\b`).test(body) &&
      new RegExp(
        `\\bfinally\\s*\\{[\\s\\S]*?\\b${refName}\\.current\\s*=\\s*false\\b`,
      ).test(body)
    );
  };
  if (
    !wallpaperBody ||
    !copyBody ||
    !hasSyncRefLock(wallpaperBody) ||
    !hasSyncRefLock(copyBody)
  ) {
    gaps.push("wrapped:wallpaper-and-copy-sync-inflight-lock");
  }
}

export function checkRound42RRuleOAuthWrappedRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const effectiveBaseline = loadGuardBaseline(baseline);
  const rels = {
    rruleAdvance: "apps/teamhub/internal/reminder/rrule_advance.go",
    agentRoutines:
      "apps/teamhub/internal/app/contract_server_agent_routines.go",
    eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
    oauthProvision: "apps/teamhub/internal/webhook/oauth_provision.go",
    wrappedModel: "apps/web/src/features/wrapped-lingerx/wrapped-model.ts",
    wrappedQueries: "apps/web/src/features/wrapped-lingerx/wrapped-queries.ts",
    wrappedPage: "apps/web/src/features/wrapped-lingerx/wrapped-page.tsx",
  };
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, rels);
  if (missing.length > 0) {
    return {
      id: GUARD_ID,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const observedGaps = [];
  inspectRRuleAndRoutineGaps(loaded, observedGaps);
  inspectOAuthWebhookGaps(loaded, observedGaps);
  inspectWrappedLingerxGaps(loaded, observedGaps);

  const prefixedMessages = Object.fromEntries(
    Object.entries(VIOLATION_MESSAGES).map(([k, v]) => [
      k,
      `[${GUARD_ID}] ${v}`,
    ]),
  );

  const { violations, ratchetDownCandidates } = evaluateMonotonicGaps({
    guardId: GUARD_ID,
    baselineKey: BASELINE_KEY,
    observedGaps,
    allowedLegacyGaps: effectiveBaseline[BASELINE_KEY],
    violationMessages: prefixedMessages,
    ratchetReason: (gap) =>
      `Round 42 Chaos QA gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1686-#1690).`,
  });

  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps: [...new Set(observedGaps)].sort(),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates,
  };
}

function main() {
  const result = checkRound42RRuleOAuthWrappedRatchet();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${result.id}\n`);
    for (const v of result.violations) {
      process.stderr.write(`  - ${v}\n`);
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
