#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Wave 4 P0 security boundaries:
// - Guard 46 (#1510 + #1511 + #1512):
//   * Local-Daemon permission Reviewer no pre-switch AutoReview ExplicitAllow bypass (#1510)
//   * Local-Daemon AutoReview Gate high/irreversible model Allow guard, Ask non-override,
//     RequireLocalModel fail-closed fallback, & LocalModelReviewer Proxy: nil (#1510)
//   * TeamHub & Daemon OutboundGuard no cross-tenant "_global" exposure/reset &
//     int64 cooldown upper-bound clamping (#1511)
//   * TeamHub PermissionReview no untrusted client AutoReviewHint override (#1512)
//   * TeamHub Connector Autonomy Enterprise Policy Lock & irreversible verb coverage (#1512)
// - Guard 47 (#1514 + #1517):
//   * Local-Daemon Open Kitchen Flight Mode no data:/blob: exemption (#1514)
//   * Local-Daemon Open Kitchen handleAirgapChanged blank-URL & browser teardown +
//     checkBrowserAirgap non-empty / non-navigation enforcement (#1514)
//   * Desktop Teach-a-Task isolated-world DOM observer injection & no window NONCE leak (#1517)
//   * Web Teach-a-Task SKILL.md & Side Chat dry-run prompt/fence neutralization (#1517)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as splitGoSwitchCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as extractTsFn } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskLiterals } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function loadWave4Files(repoRoot, guardId, rels) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".ts")
      ? stripCStyleComments(raw)
      : stripGoSourceComments(raw);
  }
  return { missing, loaded };
}

function reviewerDoesNotShortCircuitExplicitAllowBeforeSwitch(reviewerGo) {
  const reviewFn = readGoFnBlock(reviewerGo, "Review");
  if (!reviewFn) return false;
  // Locate the main `switch request.Action.Tool { case "Bash": ... }` dispatch switch
  // (skipping any earlier helper `switch request.Action.Tool` block before line 231).
  const switchRe = /\bswitch\s+request\.Action\.Tool\s*\{/g;
  let bashSwitchIdx = -1;
  let sm;
  while ((sm = switchRe.exec(reviewFn)) !== null) {
    const swBody = readBalancedBraces(reviewFn, sm.index + sm[0].length - 1);
    if (swBody && /\bcase\s+"Bash"\s*:/.test(swBody)) {
      bashSwitchIdx = sm.index;
    }
  }
  if (bashSwitchIdx < 0) return false;
  const preSwitch = reviewFn.slice(0, bashSwitchIdx);

  // Reject any `if` before `switch request.Action.Tool` that returns Verdict{Decision: Allow}
  // on AutoReviewAllow or ExplicitAllow (bypassing workspace/dotfile/CLI guards, #1510).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(preSwitch)) !== null) {
    const bIdx = preSwitch.indexOf("{", im.index + 2);
    if (bIdx < 0) continue;
    const cond = preSwitch.slice(im.index + 2, bIdx);
    if (!/\b(?:AutoReviewAllow|ExplicitAllow)\b/.test(cond)) continue;
    const body = readBalancedBraces(preSwitch, bIdx);
    if (
      body &&
      /\breturn\s+Verdict\s*\{[^}]*\bDecision\s*:\s*Allow\b/.test(body)
    ) {
      return false;
    }
  }
  return true;
}

function autoReviewGateAndLocalModelHardened(gateGo, localModelGo) {
  const evalFn = readGoFnBlock(gateGo, "Evaluate");
  const newReviewerFn = readGoFnBlock(localModelGo, "NewLocalModelReviewer");
  if (!evalFn || !newReviewerFn) return false;

  // 1. Inspect `switch modelVerdict.Decision { ... }` in Gate.Evaluate.
  const mvSwitchMatch = /\bswitch\s+modelVerdict\.Decision\s*\{/.exec(evalFn);
  if (!mvSwitchMatch) return false;
  const mvOpenIdx = mvSwitchMatch.index + mvSwitchMatch[0].length - 1;
  const mvSwitchBody = readBalancedBraces(evalFn, mvOpenIdx);
  if (!mvSwitchBody) return false;

  const clauses = splitGoSwitchCases(mvSwitchBody);
  const askClause = clauses.find((c) => /\bDecisionAsk\b/.test(c.header));
  const allowClause = clauses.find((c) => /\bDecisionAllow\b/.test(c.header));
  if (!askClause || !allowClause) return false;

  // 1a. `case DecisionAsk:` must NEVER override an explicit model Ask into DecisionAllow (#1510).
  if (/\bverdict\.Decision\s*=\s*DecisionAllow\b/.test(askClause.body)) {
    return false;
  }

  // 1b. `case DecisionAllow:` must positively check BOTH RiskHigh and RiskIrreversible
  // (no `!` / `!=` inversion) and downgrade to DecisionAsk / DecisionBlock (#1510).
  let allowChecksHighRisk = false;
  const allowIfRe = /\bif\b/g;
  let aim;
  while ((aim = allowIfRe.exec(allowClause.body)) !== null) {
    const bIdx = allowClause.body.indexOf("{", aim.index + 2);
    if (bIdx < 0) continue;
    const cond = allowClause.body.slice(aim.index + 2, bIdx);
    const body = readBalancedBraces(allowClause.body, bIdx);
    if (
      !body ||
      !/\bverdict\.Decision\s*=\s*(?:DecisionAsk|DecisionBlock)\b/.test(body)
    ) {
      continue;
    }
    const positiveHigh =
      /(?:==\s*RiskHigh\b|RiskHigh\s*==)/.test(cond) &&
      !/!\s*\([^)]*\bRiskHigh\b/.test(cond);
    const positiveIrrev =
      /(?:==\s*RiskIrreversible\b|RiskIrreversible\s*==)/.test(cond) &&
      !/!\s*\([^)]*\bRiskIrreversible\b/.test(cond);
    if (positiveHigh && positiveIrrev) {
      allowChecksHighRisk = true;
      break;
    }
  }
  if (!allowChecksHighRisk) return false;

  // 2. Step 9 fallback after local-model block must positively enforce `RequireLocalModel` fail-closed (#1510).
  const afterModelSwitch = evalFn.slice(mvOpenIdx + mvSwitchBody.length);
  let enforcesRequireLocalModel = false;
  const reqModelIfRe = /\bif\b/g;
  let rm;
  while ((rm = reqModelIfRe.exec(afterModelSwitch)) !== null) {
    const bIdx = afterModelSwitch.indexOf("{", rm.index + 2);
    if (bIdx < 0) continue;
    const cond = afterModelSwitch.slice(rm.index + 2, bIdx);
    if (
      !/\bRequireLocalModel\b/.test(cond) ||
      /![^\n&|]*\bRequireLocalModel\b/.test(cond) ||
      /\bRequireLocalModel\s*==\s*false\b/.test(cond)
    ) {
      continue;
    }
    const body = readBalancedBraces(afterModelSwitch, bIdx);
    if (
      body &&
      /\b(?:DecisionAsk|DecisionBlock)\b/.test(body) &&
      /\breturn\b/.test(body)
    ) {
      enforcesRequireLocalModel = true;
      break;
    }
  }
  if (!enforcesRequireLocalModel) return false;

  // 3. NewLocalModelReviewer must disable Proxy (`Proxy = nil` or `Proxy: nil`) so HTTP_PROXY cannot exfiltrate (#1510).
  const newRevCode = maskLiterals(newReviewerFn);
  const disablesProxy =
    /\btransport\.Proxy\s*=\s*nil\b|\bProxy\s*:\s*nil\b/.test(newRevCode);
  return disablesProxy;
}

function goConfigClampsMaxCooldown(fnBody) {
  if (!fnBody) return false;
  // Require a positive upper-bound comparison (`>` or `min(`) on MaxCooldownSeconds with
  // an actual clamping assignment (not just `< BaseCooldownSeconds` or <= 0, #1511).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(fnBody)) !== null) {
    const bIdx = fnBody.indexOf("{", im.index + 2);
    if (bIdx < 0) continue;
    const cond = fnBody.slice(im.index + 2, bIdx);
    if (
      /\bMaxCooldownSeconds\s*>\s*(?:[A-Za-z_]\w*|\d+)/.test(cond) &&
      !/\bMaxCooldownSeconds\s*>\s*0\b/.test(cond)
    ) {
      const body = readBalancedBraces(fnBody, bIdx);
      if (body && /\bMaxCooldownSeconds\s*=/.test(body)) {
        return true;
      }
    }
  }
  return /\bMaxCooldownSeconds\s*=\s*min\s*\([^)]*\bMaxCooldownSeconds\b/.test(
    fnBody,
  );
}

function outboundGuardIsolatesTenantsAndCapsCooldown(
  teamHubBreakerGo,
  daemonBreakerGo,
) {
  const resetFn = readGoFnBlock(teamHubBreakerGo, "Reset");
  const alertsFn = readGoFnBlock(teamHubBreakerGo, "ActiveAlerts");
  const statesFn = readGoFnBlock(teamHubBreakerGo, "TargetStates");
  const normTeamHubFn = readGoFnBlock(teamHubBreakerGo, "normalizeConfig");
  const tripTeamHubFn = readGoFnBlock(teamHubBreakerGo, "tripBucket");
  const normDaemonFn = readGoFnBlock(
    daemonBreakerGo,
    "normalizeCircuitBreakerConfig",
  );
  const tripDaemonFn = readGoFnBlock(daemonBreakerGo, "tripLocked");
  if (!resetFn || !alertsFn || !statesFn || !normTeamHubFn || !normDaemonFn) {
    return false;
  }

  // 1. None of Reset, ActiveAlerts, or TargetStates may expose or mutate `"_global"` for other tenants (#1511).
  const globalAppendRe = /\bappend\s*\(\s*keys\s*,\s*"_global"\s*\)|"_global"/;
  if (
    globalAppendRe.test(resetFn) ||
    globalAppendRe.test(alertsFn) ||
    globalAppendRe.test(statesFn)
  ) {
    return false;
  }

  // 2. Both TeamHub and Local-Daemon circuit breakers must clamp MaxCooldownSeconds to prevent int64 overflow (#1511).
  const teamHubClamped =
    goConfigClampsMaxCooldown(normTeamHubFn) ||
    goConfigClampsMaxCooldown(tripTeamHubFn);
  const daemonClamped =
    goConfigClampsMaxCooldown(normDaemonFn) ||
    goConfigClampsMaxCooldown(tripDaemonFn);
  return teamHubClamped && daemonClamped;
}

function permissionReviewIgnoresUntrustedClientHint(permReviewAutoGo) {
  const classifyFn = readGoFnBlock(
    permReviewAutoGo,
    "classifyServerActionAutonomy",
  );
  if (!classifyFn) return false;
  // Server-side classifier must NOT copy client `hint.ActionCategory` or `hint.RiskTier`
  // into trusted `category` / `riskTier` (#1512).
  if (
    /\bcategory\s*=\s*[^\n]*\bhint\.ActionCategory\b/.test(classifyFn) ||
    /\briskTier\s*=\s*[^\n]*\bhint\.RiskTier\b/.test(classifyFn)
  ) {
    return false;
  }
  return /\bswitch\s+surface\b|\baction\.Tool\b|\baction\.Command\b/.test(
    classifyFn,
  );
}

function connectorAutonomyEnforcesEnterpriseLockAndIrreversibleVerbs(
  connectorAutonomyGo,
) {
  const attachFn = readGoFnBlock(
    connectorAutonomyGo,
    "attachConnectorAutonomy",
  );
  if (!attachFn) return false;
  const attachCode = maskLiterals(attachFn);

  // 1. Must actively set EnterpriseLocked from a live lock check (not hardcoded false or dead `_ =`, #1512).
  const setsEnterpriseLocked =
    /\bEnterpriseLocked\s*:\s*(?!false\b)[A-Za-z_]\w*/.test(attachCode) &&
    /\b(?:enterpriseLock|CheckAutoReviewLock|EnterprisePolicyLock|lockChecker|locked)\b/i.test(
      attachCode,
    );
  if (!setsEnterpriseLocked) return false;

  // 2. Must classify high-risk verbs (`refund`, `transfer`, `grant`, `drop`, `publish`) as irreversible
  // inside actual slug matching (not dead string literals, #1512).
  const requiredVerbs = ["refund", "transfer", "grant", "drop", "publish"];
  const coveredVerbs = requiredVerbs.every((verb) =>
    new RegExp(
      `(?:strings\\.Contains\\s*\\([^,]+,\\s*"${verb}"\\)|"${verb}"\\s*[,}])`,
    ).test(attachFn),
  );
  return coveredVerbs && /\briskTier\s*=\s*"irreversible"/.test(attachFn);
}

/**
 * Guard 46 (#1510 + #1511 + #1512, monotonic subset):
 * Tracks Auto-Review, Outbound Guard, and 3-Run Progressive Autonomy P0 security boundaries:
 * - #1510a: `Reviewer.Review` no pre-switch `AutoReviewAllow`/`ExplicitAllow` short-circuit
 * - #1510b: `Gate.Evaluate` high/irreversible Allow guard, Ask non-override, `RequireLocalModel`
 *   fail-closed fallback, & `NewLocalModelReviewer` `Proxy = nil`
 * - #1511: `outboundguard` no cross-tenant `"_global"` exposure/reset & dual-side `MaxCooldownSeconds` cap
 * - #1512a: `classifyServerActionAutonomy` never trusts client `hint.ActionCategory`/`hint.RiskTier`
 * - #1512b: `attachConnectorAutonomy` enforces Enterprise Policy Lock & covers irreversible verbs
 */
export function checkAutoReviewAndOutboundGuardSecurityBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "autoreview-and-outbound-guard-security-boundary";
  const rels = {
    reviewer: "apps/computer/local-daemon/internal/permission/reviewer.go",
    gate: "apps/computer/local-daemon/internal/autoreview/gate.go",
    localModel: "apps/computer/local-daemon/internal/autoreview/local_model.go",
    daemonBreaker:
      "apps/computer/local-daemon/internal/autoreview/circuit_breaker.go",
    teamHubBreaker: "apps/teamhub/internal/outboundguard/breaker.go",
    permReviewAuto:
      "apps/teamhub/internal/permissionreview/autoreview_lingerx.go",
    connectorAutonomy:
      "apps/teamhub/internal/agentconnectedapps/autonomy_lingerx.go",
  };
  const { missing, loaded } = loadWave4Files(repoRoot, guardId, rels);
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
  if (!reviewerDoesNotShortCircuitExplicitAllowBeforeSwitch(loaded.reviewer)) {
    observedGaps.push("autoreview-daemon:no-pre-switch-explicit-allow-bypass");
  }
  if (!autoReviewGateAndLocalModelHardened(loaded.gate, loaded.localModel)) {
    observedGaps.push(
      "autoreview-daemon:model-verdict-and-local-proxy-hardening",
    );
  }
  if (
    !outboundGuardIsolatesTenantsAndCapsCooldown(
      loaded.teamHubBreaker,
      loaded.daemonBreaker,
    )
  ) {
    observedGaps.push(
      "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap",
    );
  }
  if (!permissionReviewIgnoresUntrustedClientHint(loaded.permReviewAuto)) {
    observedGaps.push("permissionreview:no-untrusted-client-hint-override");
  }
  if (
    !connectorAutonomyEnforcesEnterpriseLockAndIrreversibleVerbs(
      loaded.connectorAutonomy,
    )
  ) {
    observedGaps.push(
      "connector-autonomy:enterprise-lock-and-irreversible-verbs",
    );
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "autoreview_and_outbound_guard_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.autoreview_and_outbound_guard_legacy_gaps,
    violationMessages: {
      "autoreview-daemon:model-verdict-and-local-proxy-hardening": `[${guardId}] Gate.Evaluate (${rels.gate}) must guard high/irreversible Allow verdicts, never override DecisionAsk to Allow, fail closed on RequireLocalModel, and NewLocalModelReviewer (${rels.localModel}) must set Proxy = nil (#1510).`,
      "autoreview-daemon:no-pre-switch-explicit-allow-bypass": `[${guardId}] Reviewer.Review (${rels.reviewer}) must not short-circuit AutoReviewAllow/ExplicitAllow before switch request.Action.Tool workspace/dotfile/CLI guards (#1510).`,
      "connector-autonomy:enterprise-lock-and-irreversible-verbs": `[${guardId}] attachConnectorAutonomy (${rels.connectorAutonomy}) must enforce Enterprise Policy Lock and classify refund/transfer/grant/drop/publish as irreversible (#1512).`,
      "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap": `[${guardId}] ${rels.teamHubBreaker} must not expose/reset "_global" across tenants, and both ${rels.teamHubBreaker} and ${rels.daemonBreaker} must clamp MaxCooldownSeconds against int64 overflow (#1511).`,
      "permissionreview:no-untrusted-client-hint-override": `[${guardId}] classifyServerActionAutonomy (${rels.permReviewAuto}) must classify server-side and never copy untrusted client hint.ActionCategory/RiskTier (#1512).`,
    },
    ratchetReason: (gap) =>
      `Auto-Review / Outbound Guard security gap "${gap}" is now fixed; tighten autoreview_and_outbound_guard_legacy_gaps in ratchet-baselines.json (#1510/#1511/#1512).`,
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

function openKitchenForbidsDataAndBlobSchemes(openKitchenCdpGo) {
  const fn = readGoFnBlock(openKitchenCdpGo, "isLoopbackOrLocalBrowserURL");
  if (!fn) return false;

  // Reject any `if` branch in isLoopbackOrLocalBrowserURL that returns `true` for "data" or "blob" (#1514).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(fn)) !== null) {
    const bIdx = fn.indexOf("{", im.index + 2);
    if (bIdx < 0) continue;
    const cond = fn.slice(im.index + 2, bIdx);
    if (!/"data"|"blob"/.test(cond)) continue;
    const body = readBalancedBraces(fn, bIdx);
    if (body && /\breturn\s+true\b/.test(body)) {
      return false;
    }
  }
  return true;
}

function openKitchenFlightModeBlocksBlankAndStopsBrowser(openKitchenGo) {
  const handleAirgapFn = readGoFnBlock(openKitchenGo, "handleAirgapChanged");
  const checkAirgapFn = readGoFnBlock(openKitchenGo, "checkBrowserAirgap");
  if (!handleAirgapFn || !checkAirgapFn) return false;

  // 1. handleAirgapChanged must NOT skip blank `rec.displayURL == ""` active sessions,
  // and must stop/teardown managed browser processes AFTER `if enabled` (#1514).
  if (/\brec\.displayURL\s*!=\s*""/.test(handleAirgapFn)) {
    return false;
  }
  const enabledIdx = handleAirgapFn.search(/\bif\s+enabled\b/);
  if (enabledIdx < 0) return false;
  const afterEnabled = maskLiterals(handleAirgapFn.slice(enabledIdx));
  const stopsManagedBrowser =
    /\b(?:teardownOperationAndBrowser|stopNativeBrowser|stopManagedBrowser|CloseBrowser)\s*\(/.test(
      afterEnabled,
    );
  if (!stopsManagedBrowser) return false;

  // 2. checkBrowserAirgap must NOT unconditionally return nil on empty targetURL
  // (whether standalone `if targetURL == ""` or `if targetURL == "" || ...`, #1514).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(checkAirgapFn)) !== null) {
    const bIdx = checkAirgapFn.indexOf("{", im.index + 2);
    if (bIdx < 0) continue;
    const cond = checkAirgapFn.slice(im.index + 2, bIdx);
    if (/\btargetURL\s*==\s*""/.test(cond)) {
      const body = readBalancedBraces(checkAirgapFn, bIdx);
      if (body && /\breturn\s+nil\b/.test(body)) {
        return false;
      }
    }
  }
  return true;
}

function teachTaskDomObserverUsesIsolatedWorldAndNoWindowNonce(
  domHookTs,
  controllerTs,
) {
  const buildScriptFn = extractTsFn(domHookTs, "buildBrowserDomObserverScript");
  const attachFn = readTsMethodBlock(controllerTs, "#tryAttachPreview");
  if (!buildScriptFn || !attachFn) return false;

  // 1. buildBrowserDomObserverScript must NOT expose NONCE on an enumerable `window["__lingerTeachDomObserver_" + NONCE]` key (#1517).
  if (
    /__lingerTeachDomObserver_["']\s*\+\s*NONCE/.test(buildScriptFn) ||
    /\bwindow\s*\[\s*KEY\s*\]/.test(buildScriptFn)
  ) {
    return false;
  }

  // 2. #tryAttachPreview must inject into an isolated world (executeJavaScriptInIsolatedWorld)
  // rather than main-world executeJavaScript(buildBrowserDomObserverScript(...)) (#1517).
  const attachCode = maskLiterals(attachFn);
  const usesMainWorldExec =
    /\.executeJavaScript\s*\(\s*buildBrowserDomObserverScript\s*\(/.test(
      attachCode,
    );
  const usesIsolatedWorld =
    /\.executeJavaScriptInIsolatedWorld\s*\(/.test(attachCode) ||
    /\baddScriptToEvaluateOnNewDocument\b|\bcreateIsolatedWorld\b/.test(
      attachCode,
    );
  return !usesMainWorldExec && usesIsolatedWorld;
}

function teachTaskSkillAndDryRunSanitizeFences(skillGenTs, dryRunTs) {
  const serializeFn = extractTsFn(skillGenTs, "serializeDraftToSkillMarkdown");
  const dryRunFn = extractTsFn(dryRunTs, "executeSafeSampleDryRun");
  if (!serializeFn || !dryRunFn) return false;

  // 1. serializeDraftToSkillMarkdown must apply fence-tag / backtick sanitization with effective assignment/return (#1517).
  const serializeEffectiveFenceGuard =
    /(?:(?:const|let|var)\s+[A-Za-z_]\w*\s*=|\breturn\b|:\s*)\s*[^\n;]*\b(?:neutralizeFenceTags|sanitizeSkillMarkdownField|sanitizeUntrusted\w*|escapeMarkdownFence\w*)\s*\(/.test(
      serializeFn,
    );
  if (!serializeEffectiveFenceGuard) return false;

  // 2. executeSafeSampleDryRun must wrap or neutralize the untrusted `markdown` payload itself
  // before sending to Side Chat (not only `safeSample`, #1517).
  const dryRunEffectiveFenceGuard =
    /\b(?:wrapUntrustedData|neutralizeFenceTags|escapeMarkdownFence\w*)\s*\([^)\n]*\bmarkdown\b/.test(
      dryRunFn,
    );
  return dryRunEffectiveFenceGuard;
}

/**
 * Guard 47 (#1514 + #1517, monotonic subset):
 * Tracks Open Kitchen Flight Mode (Air-Gap) and Teach-a-Task isolation/prompt-fence boundaries:
 * - #1514a: `isLoopbackOrLocalBrowserURL` forbids `data:` and `blob:` scheme exemptions
 * - #1514b: `handleAirgapChanged` stops managed Chromium & blocks blank-URL active sessions;
 *   `checkBrowserAirgap` refuses unconditional `return nil` on empty `targetURL`
 * - #1517a: Desktop Teach-a-Task DOM observer runs in isolated world with no `window[... + NONCE]` leak
 * - #1517b: Web Teach-a-Task `serializeDraftToSkillMarkdown` & `executeSafeSampleDryRun` neutralize
 *   prompt/Markdown fences
 */
export function checkOpenKitchenAirgapAndTeachTaskIsolationBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "openkitchen-airgap-and-teachtask-isolation-boundary";
  const rels = {
    openKitchenCdp:
      "apps/computer/local-daemon/internal/linger/localtools/open_kitchen_cdp.go",
    openKitchen:
      "apps/computer/local-daemon/internal/linger/localtools/open_kitchen.go",
    domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
    controller: "apps/desktop/src/main/teach-task/controller.ts",
    skillGen: "apps/web/src/features/teach-task/skill-draft-generator.ts",
    dryRun: "apps/web/src/features/teach-task/dry-run-service.ts",
  };
  const { missing, loaded } = loadWave4Files(repoRoot, guardId, rels);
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
  if (!openKitchenForbidsDataAndBlobSchemes(loaded.openKitchenCdp)) {
    observedGaps.push("openkitchen-airgap:no-data-blob-scheme-exemption");
  }
  if (!openKitchenFlightModeBlocksBlankAndStopsBrowser(loaded.openKitchen)) {
    observedGaps.push(
      "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser",
    );
  }
  if (
    !teachTaskDomObserverUsesIsolatedWorldAndNoWindowNonce(
      loaded.domHook,
      loaded.controller,
    )
  ) {
    observedGaps.push(
      "teachtask-desktop:isolated-world-dom-observer-no-window-nonce",
    );
  }
  if (!teachTaskSkillAndDryRunSanitizeFences(loaded.skillGen, loaded.dryRun)) {
    observedGaps.push(
      "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
    );
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "openkitchen_airgap_and_teachtask_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.openkitchen_airgap_and_teachtask_legacy_gaps,
    violationMessages: {
      "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser": `[${guardId}] handleAirgapChanged and checkBrowserAirgap (${rels.openKitchen}) must block blank-URL active sessions, tear down managed Chromium on Flight Mode, and not bypass non-navigation tools on empty targetURL (#1514).`,
      "openkitchen-airgap:no-data-blob-scheme-exemption": `[${guardId}] isLoopbackOrLocalBrowserURL (${rels.openKitchenCdp}) must not exempt data: or blob: schemes under Flight Mode (#1514).`,
      "teachtask-desktop:isolated-world-dom-observer-no-window-nonce": `[${guardId}] Desktop Teach-a-Task (${rels.domHook}, ${rels.controller}) must inject the DOM observer in an isolated world and never expose NONCE as a main-world window property key (#1517).`,
      "teachtask-web:skill-markdown-and-dryrun-fence-sanitization": `[${guardId}] serializeDraftToSkillMarkdown (${rels.skillGen}) and executeSafeSampleDryRun (${rels.dryRun}) must neutralize XML/prompt and Markdown fences on untrusted recorded text (#1517).`,
    },
    ratchetReason: (gap) =>
      `Open Kitchen / Teach-a-Task security gap "${gap}" is now fixed; tighten openkitchen_airgap_and_teachtask_legacy_gaps in ratchet-baselines.json (#1514/#1517).`,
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
    checkAutoReviewAndOutboundGuardSecurityBoundary(),
    checkOpenKitchenAirgapAndTeachTaskIsolationBoundary(),
  ];
  const violations = checks.flatMap((entry) => entry.violations);
  const ratchetDownCandidates = checks.flatMap(
    (entry) => entry.ratchetDownCandidates,
  );
  const summary = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const entry of checks) {
      process.stdout.write(`${entry.ok ? "PASS" : "FAIL"} ${entry.id}\n`);
    }
    for (const msg of violations) {
      process.stderr.write(`  - ${msg}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
