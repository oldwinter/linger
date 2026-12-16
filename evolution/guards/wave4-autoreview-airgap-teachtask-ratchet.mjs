#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Wave 4 P0 security boundaries:
// - Guard 46 (#1510 + #1511 + #1512 + #1556):
//   * Local-Daemon permission Reviewer no pre-switch AutoReview ExplicitAllow bypass
//     across if/switch control flow and Allow/Verdict local aliases (#1510, #1556)
//   * Local-Daemon AutoReview Gate high/irreversible model Allow guard, Ask non-override
//     (including Decision("allow") string casts), RequireLocalModel fail-closed fallback,
//     & LocalModelReviewer Proxy: nil with constant-false dead-branch stripping (#1510, #1556)
//   * TeamHub & Daemon OutboundGuard no cross-tenant "_global"/`_global` exposure/reset
//     (including const/var aliases) & reachable upper-bound cooldown clamping (#1511, #1556)
//   * TeamHub PermissionReview no untrusted client AutoReviewHint override (including
//     `if h := hint; h != nil` aliases) and no coarse `shell.workspace_command` literal (#1512, #1556)
//   * TeamHub Connector Autonomy live Enterprise Policy Lock dataflow (rejecting `&& false`
//     tautologies) & active irreversible verb classification (`refund`/`transfer`/`grant`/`drop`/`publish`)
// - Guard 47 (#1514 + #1517 + #1556):
//   * Local-Daemon Open Kitchen Flight Mode no data:/blob: exemption across if/switch/return/sets (#1514, #1556)
//   * Local-Daemon Open Kitchen handleAirgapChanged blank-URL (including alias/switch) &
//     reachable browser teardown + checkBrowserAirgap non-empty targetURL enforcement (#1514, #1556)
//   * Desktop Teach-a-Task reachable isolated-world DOM observer injection, no dynamic bracket
//     ["executeJavaScript"], & no window/globalThis NONCE leak (concat/template/Array.join, #1517, #1556)
//   * Web Teach-a-Task SKILL.md & Side Chat dry-run non-empty, non-sliced prompt/fence dataflow (#1517, #1556)

import path from "node:path";
import { fileURLToPath } from "node:url";

import { readGoFnBlock } from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  readTsMethodBlock,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as splitGoSwitchCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as extractTsFn } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskLiterals } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  collectCalledGoHelperBodies,
  collectGoDirectAliases,
  collectGoStringConstAliases,
  collectTsDestructuredMemberAliases,
  collectTsDirectAliases,
  escapeRegex,
  findGoIfOpenBrace,
  goStringLiteralPattern,
  goStringLiteralRe,
  isAlwaysFalseExpr,
  isTsConstantLiteralArg,
  loadGuardBaseline,
  loadSourceFiles,
  parseTsObjectDestructuringBindings,
  propagateGoAssignedVars,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";

// Preserve existing helper exports consumed by wave5 guards.
export {
  findGoIfOpenBrace,
  propagateGoAssignedVars,
  readBalancedParens,
  stripDeadFalseBranches,
};

// Preserve the value of quoted Go decisions when masking unrelated strings.
function allowCodeFor(code) {
  return maskLiterals(code.replace(/"allow"|`allow`/g, "Allow"));
}

function allowDecisionPattern(code) {
  const names = collectGoDirectAliases(code, ["Allow", "DecisionAllow"], {
    allowWrappers: ["Decision", "string"],
  });
  return `(?:Decision\\s*\\(\\s*)?(?:string\\s*\\(\\s*)?(?:${[...names].map(escapeRegex).join("|")})\\b`;
}

function collapseGoStringConcats(code) {
  let out = code;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = out.replace(
      /(?:"([^"\\]*)"|`([^`]*)`)\s*\+\s*(?:"([^"\\]*)"|`([^`]*)`)/g,
      (_, a1, a2, b1, b2) => `"${(a1 ?? a2 ?? "") + (b1 ?? b2 ?? "")}"`,
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

function goBodyReturnsAllowVerdict(body, scope, fileSrc = "") {
  const code = allowCodeFor(scope);
  const branch = allowCodeFor(body);
  const allow = allowDecisionPattern(code);
  const verdict = `&?Verdict\\s*\\{[^}]*\\bDecision\\s*:\\s*${allow}`;
  if (new RegExp(`\\breturn\\s+${verdict}`).test(branch)) return true;
  const assigned = new RegExp(
    `\\b(\\w+)\\s*(?::?=\\s*${verdict}|\\.Decision\\s*=\\s*${allow})`,
    "g",
  );
  const vars = collectGoDirectAliases(
    code,
    [...code.matchAll(assigned)].map((match) => match[1]),
  );
  if (
    [...vars].some((name) =>
      new RegExp(`\\breturn\\s+\\*?${name}\\b`).test(branch),
    )
  ) {
    return true;
  }
  if (fileSrc) {
    for (const helper of collectCalledGoHelperBodies(fileSrc, body)) {
      if (goBodyReturnsAllowVerdict(helper.body, helper.body)) {
        return true;
      }
    }
  }
  return false;
}

function reviewerDoesNotShortCircuitExplicitAllowBeforeSwitch(reviewerGo) {
  const reviewFn = readGoFnBlock(reviewerGo, "Review");
  if (!reviewFn) return false;
  // Locate the main `switch request.Action.Tool { case "Bash": ... }` dispatch switch.
  const switchRe = /\bswitch\s+request\.Action\.Tool\s*\{/g;
  let bashSwitchIdx = -1;
  let sm;
  while ((sm = switchRe.exec(reviewFn)) !== null) {
    const swBody = readBalancedBraces(reviewFn, sm.index + sm[0].length - 1);
    if (
      swBody &&
      new RegExp(`\\bcase\\s+${goStringLiteralPattern("Bash")}\\s*:`).test(
        swBody,
      )
    ) {
      bashSwitchIdx = sm.index;
    }
  }
  if (bashSwitchIdx < 0) return false;
  const preSwitchRaw = stripDeadFalseBranches(reviewFn.slice(0, bashSwitchIdx));
  const preSwitch = maskLiterals(preSwitchRaw);

  // Track both direct AutoReviewAllow/ExplicitAllow checks AND local boolean aliases
  // such as `allowNow := ... && autoReviewOutcome.ExplicitAllow` (#1556 A46-M1a, B46-1a/1b).
  const taintedCondVars = propagateGoAssignedVars(preSwitch, [
    "AutoReviewAllow",
    "ExplicitAllow",
  ]);
  const matchesTainted = (text) =>
    [...taintedCondVars].some((v) =>
      new RegExp(`\\b${escapeRegex(v)}\\b`).test(text),
    );

  // 1. Check `if` statements before main Tool switch.
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(preSwitchRaw)) !== null) {
    const bIdx = findGoIfOpenBrace(preSwitchRaw, im.index + 2);
    if (bIdx < 0) continue;
    const cond = preSwitchRaw.slice(im.index + 2, bIdx);
    if (!matchesTainted(maskLiterals(cond))) continue;
    const body = readBalancedBraces(preSwitchRaw, bIdx);
    if (body && goBodyReturnsAllowVerdict(body, preSwitchRaw, reviewerGo)) {
      return false;
    }
  }

  // 2. Check `switch` statements before main Tool switch (`switch { case ...ExplicitAllow: ... }`, #1556 B46-1b).
  const preSwRe = /\bswitch\b([^{]*)\{/g;
  let psm;
  while ((psm = preSwRe.exec(preSwitchRaw)) !== null) {
    const swHeader = maskLiterals(psm[1] ?? "");
    const headerTainted = matchesTainted(swHeader);
    const swBody = readBalancedBraces(
      preSwitchRaw,
      psm.index + psm[0].length - 1,
    );
    if (!swBody) continue;
    const clauses = splitGoSwitchCases(swBody);
    for (let idx = 0; idx < clauses.length; idx += 1) {
      const clauseHeader = clauses[idx].header;
      if (!swHeader && isAlwaysFalseExpr(clauseHeader.slice(4, -1))) continue;
      if (!headerTainted && !matchesTainted(maskLiterals(clauseHeader))) {
        continue;
      }
      let curIdx = idx;
      while (curIdx < clauses.length) {
        if (
          goBodyReturnsAllowVerdict(
            clauses[curIdx].body,
            preSwitchRaw,
            reviewerGo,
          )
        ) {
          return false;
        }
        if (!/\bfallthrough\b/.test(clauses[curIdx].body)) break;
        curIdx += 1;
      }
    }
  }

  // 3. Also inspect same-file helpers invoked directly before the switch that check
  // AutoReviewAllow/ExplicitAllow and return an Allow verdict (#1556 R39-G46-1-helper).
  for (const helper of collectCalledGoHelperBodies(reviewerGo, preSwitchRaw)) {
    const helperMasked = maskLiterals(helper.body);
    if (
      /\b(?:AutoReviewAllow|ExplicitAllow)\b/.test(helperMasked) &&
      goBodyReturnsAllowVerdict(helper.body, helper.body)
    ) {
      return false;
    }
  }
  return true;
}

function goDisjunctPositivelyChecksRiskTier(cond, tierName, otherTierName) {
  const disjuncts = splitTopLevelOp(unwrapOuterParens(cond), "||");
  return disjuncts.some((disj) => {
    const d = unwrapOuterParens(disj);
    if (isAlwaysFalseExpr(d)) return false;
    const posTier =
      new RegExp(`(?:==\\s*${tierName}\\b|\\b${tierName}\\s*==)`).test(d) &&
      !new RegExp(`!\\s*\\([^)]*\\b${tierName}\\b`).test(d);
    if (!posTier) return false;
    // Reject impossible conjunction `x.RiskTier == RiskHigh && x.RiskTier == RiskIrreversible` (#1556 A46-M2a).
    const sameVarContradiction = new RegExp(
      `([A-Za-z_][\\w.]*)\\s*==\\s*${tierName}\\b[\\s\\S]*&&[\\s\\S]*\\1\\s*==\\s*${otherTierName}\\b|\\b([A-Za-z_][\\w.]*)\\s*==\\s*${otherTierName}\\b[\\s\\S]*&&[\\s\\S]*\\2\\s*==\\s*${tierName}\\b`,
    );
    return !sameVarContradiction.test(d);
  });
}

function autoReviewGateAndLocalModelHardened(gateGo, localModelGo) {
  const evalFn = readGoFnBlock(gateGo, "Evaluate");
  const newReviewerFn = readGoFnBlock(localModelGo, "NewLocalModelReviewer");
  if (!evalFn || !newReviewerFn) return false;

  const liveEval = stripDeadFalseBranches(evalFn);

  // 1. Inspect `switch modelVerdict.Decision { ... }` in Gate.Evaluate.
  const mvSwitchMatch = /\bswitch\s+modelVerdict\.Decision\s*\{/.exec(liveEval);
  if (!mvSwitchMatch) return false;
  const mvOpenIdx = mvSwitchMatch.index + mvSwitchMatch[0].length - 1;
  const mvSwitchBody = readBalancedBraces(liveEval, mvOpenIdx);
  if (!mvSwitchBody) return false;

  const clauses = splitGoSwitchCases(mvSwitchBody);
  const askClause = clauses.find((c) => /\bDecisionAsk\b/.test(c.header));
  const allowClause = clauses.find((c) => /\bDecisionAllow\b/.test(c.header));
  if (!askClause || !allowClause) return false;

  // 1a. `case DecisionAsk:` must NEVER override an explicit model Ask into DecisionAllow,
  // even via local alias OR explicit `Decision("allow")` / Decision(`allow`) string cast (#1556 A46-M2a, B46-2).
  const askCode = allowCodeFor(askClause.body);
  const allow = allowDecisionPattern(askCode);
  if (
    new RegExp(`\\b(?:verdict\\.Decision\\s*=|Decision\\s*:)\\s*${allow}`).test(
      askCode,
    )
  ) {
    return false;
  }

  // 1b. `case DecisionAllow:` must positively guard BOTH RiskHigh and RiskIrreversible
  // via reachable disjunctive checks (or separate ifs / switch cases) downgrading to Ask/Block (#1510/#1556).
  const allowCode = stripDeadFalseBranches(allowClause.body);
  const allowMasked = maskLiterals(allowCode);
  let guardsHigh = false;
  let guardsIrrev = false;

  const allowIfRe = /\bif\b/g;
  let aim;
  while ((aim = allowIfRe.exec(allowCode)) !== null) {
    const bIdx = findGoIfOpenBrace(allowCode, aim.index + 2);
    if (bIdx < 0) continue;
    const cond = allowCode.slice(aim.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = readBalancedBraces(allowCode, bIdx);
    if (
      !body ||
      !/\bverdict\.Decision\s*=\s*(?:DecisionAsk|DecisionBlock)\b/.test(
        maskLiterals(body),
      )
    ) {
      continue;
    }
    if (
      goDisjunctPositivelyChecksRiskTier(cond, "RiskHigh", "RiskIrreversible")
    ) {
      guardsHigh = true;
    }
    if (
      goDisjunctPositivelyChecksRiskTier(cond, "RiskIrreversible", "RiskHigh")
    ) {
      guardsIrrev = true;
    }
  }
  const allowSwitchRe = /\bswitch\s+[A-Za-z_][\w.]*RiskTier\s*\{/g;
  let asm;
  while ((asm = allowSwitchRe.exec(allowMasked)) !== null) {
    const swBody = readBalancedBraces(
      allowMasked,
      asm.index + asm[0].length - 1,
    );
    if (!swBody) continue;
    for (const c of splitGoSwitchCases(swBody)) {
      if (isAlwaysFalseExpr(c.header)) continue;
      if (
        !/\bverdict\.Decision\s*=\s*(?:DecisionAsk|DecisionBlock)\b/.test(
          c.body,
        )
      ) {
        continue;
      }
      if (/\bRiskHigh\b/.test(c.header)) guardsHigh = true;
      if (/\bRiskIrreversible\b/.test(c.header)) guardsIrrev = true;
    }
  }
  if (!guardsHigh || !guardsIrrev) return false;

  // 2. Step 9 fallback after local-model block must enforce `RequireLocalModel` in reachable code (#1510/#1556).
  const afterModelSwitch = stripDeadFalseBranches(
    liveEval.slice(mvOpenIdx + mvSwitchBody.length),
  );
  let enforcesRequireLocalModel = false;
  const reqModelIfRe = /\bif\b/g;
  let rm;
  while ((rm = reqModelIfRe.exec(afterModelSwitch)) !== null) {
    const bIdx = findGoIfOpenBrace(afterModelSwitch, rm.index + 2);
    if (bIdx < 0) continue;
    const cond = afterModelSwitch.slice(rm.index + 2, bIdx);
    if (
      isAlwaysFalseExpr(cond) ||
      !/\bRequireLocalModel\b/.test(cond) ||
      /![^\n&|]*\bRequireLocalModel\b/.test(cond) ||
      /\bRequireLocalModel\s*==\s*false\b/.test(cond)
    ) {
      continue;
    }
    const body = readBalancedBraces(afterModelSwitch, bIdx);
    if (
      body &&
      /\b(?:DecisionAsk|DecisionBlock)\b/.test(maskLiterals(body)) &&
      /\breturn\b/.test(maskLiterals(body))
    ) {
      enforcesRequireLocalModel = true;
      break;
    }
  }
  if (!enforcesRequireLocalModel) return false;

  // 3. NewLocalModelReviewer must disable Proxy in reachable code (dead `if 1 == 2` / `if false` stripped, #1510/#1556).
  const newRevCode = maskLiterals(stripDeadFalseBranches(newReviewerFn));
  return /\btransport\.Proxy\s*=\s*nil\b|\bProxy\s*:\s*nil\b/.test(newRevCode);
}

function goConfigClampsMaxCooldown(fnBody) {
  if (!fnBody) return false;
  // Strip dead false branches BEFORE masking literals so constant comparisons like
  // `if 1 == 2 && cfg.MaxCooldownSeconds > 3600` are evaluated and removed (#1556 B46-3).
  const liveBody = stripDeadFalseBranches(fnBody);

  // Require an upper-bound comparison (`MaxCooldownSeconds > <bound>`) where
  // `<bound>` is NOT `0` and NOT `BaseCooldownSeconds`, AND the branch clamps
  // `MaxCooldownSeconds = <bound>` (not multiplying or amplifying, #1556 A46-M3a).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveBody)) !== null) {
    const bIdx = findGoIfOpenBrace(liveBody, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveBody.slice(im.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const cmpMatch = /\bMaxCooldownSeconds\s*>\s*([A-Za-z_][\w.]*|\d+)/.exec(
      cond,
    );
    if (!cmpMatch) continue;
    const bound = cmpMatch[1];
    if (bound === "0" || /BaseCooldown/i.test(bound)) continue;
    const body = readBalancedBraces(liveBody, bIdx);
    if (!body) continue;
    const assignMatch = /\bMaxCooldownSeconds\s*=\s*([^\n;{}]+)/.exec(
      maskLiterals(body),
    );
    if (!assignMatch) continue;
    const rhs = assignMatch[1].trim();
    if (
      rhs === bound ||
      (/^(?:[A-Za-z_][\w.]*|\d+)$/.test(rhs) &&
        !/MaxCooldownSeconds|BaseCooldown/i.test(rhs))
    ) {
      return true;
    }
  }
  return /\bMaxCooldownSeconds\s*=\s*min\s*\([^)]*\bMaxCooldownSeconds\b[^)]*,\s*(?!0\b|[A-Za-z_.]*BaseCooldown)(?:[A-Za-z_][\w.]*|\d+)/.test(
    maskLiterals(liveBody),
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

  // 1. None of Reset, ActiveAlerts, or TargetStates may expose or mutate `"_global"` or
  // raw backtick `` `_global` `` directly OR via any const/var alias (#1511/#1556 A46-M3a, B46-3).
  const globalLitRe = goStringLiteralRe("_global");
  const globalAliases = collectGoStringConstAliases(
    teamHubBreakerGo,
    "_global",
  );
  for (const fn of [resetFn, alertsFn, statesFn]) {
    if (globalLitRe.test(fn)) return false;
    for (const alias of globalAliases) {
      if (new RegExp(`\\b${escapeRegex(alias)}\\b`).test(fn)) return false;
    }
  }

  // 2. Both TeamHub and Local-Daemon circuit breakers must clamp MaxCooldownSeconds against int64 overflow (#1511).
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

  // 1. Inspect the `*AutoReviewHint` parameter on the full function signature:
  // if named (not `_`), forbid ANY reference (direct or via pointer alias like
  // `if h := hint; h != nil`) to ActionCategory, RiskTier, or IrreversibleBoundary (#1556 A46-M4, B46-4).
  const sigMatch = /\bfunc\s+classifyServerActionAutonomy\s*\(([^)]*)\)/.exec(
    permReviewAutoGo,
  );
  const hintParamMatch = sigMatch
    ? /([A-Za-z_]\w*)\s+\*AutoReviewHint\b/.exec(sigMatch[1])
    : null;
  if (hintParamMatch && hintParamMatch[1] !== "_") {
    const hp = hintParamMatch[1];
    const maskedClassify = maskLiterals(classifyFn);
    const hintAliases = collectGoDirectAliases(maskedClassify, [hp]);
    for (const hv of hintAliases) {
      const ehv = escapeRegex(hv);
      if (
        new RegExp(
          `(?:\\b${ehv}|\\(\\s*\\*\\s*${ehv}\\s*\\))\\.(?:ActionCategory|RiskTier|IrreversibleBoundary)\\b`,
        ).test(maskedClassify)
      ) {
        return false;
      }
    }
    // Also reject passing hint (or alias) to a same-file helper that reads hint fields (#1556 R39-G46-4-helper-concat).
    for (const helper of collectCalledGoHelperBodies(
      permReviewAutoGo,
      classifyFn,
    )) {
      const callPassedHint = [...hintAliases].some((hv) =>
        new RegExp(
          `\\b${escapeRegex(helper.name)}\\s*\\([^)]*\\b${escapeRegex(hv)}\\b`,
        ).test(maskedClassify),
      );
      if (
        callPassedHint &&
        /\.(?:ActionCategory|RiskTier|IrreversibleBoundary)\b/.test(
          maskLiterals(helper.body),
        )
      ) {
        return false;
      }
    }
  }

  // 2. Forbid coarse catch-all `"shell.workspace_command"` (including raw backticks, const/var
  // aliases, string concatenation `"shell." + "workspace_command"`, and called helpers, #1512/#1556).
  const shellFn = readGoFnBlock(permReviewAutoGo, "classifyServerShellAction");
  const combinedShell = `${classifyFn}\n${shellFn ?? ""}`;
  const helperBodies = collectCalledGoHelperBodies(
    permReviewAutoGo,
    combinedShell,
  )
    .map((h) => h.body)
    .join("\n");
  const fullShellSurface = collapseGoStringConcats(
    `${combinedShell}\n${helperBodies}`,
  );
  if (goStringLiteralRe("shell.workspace_command").test(fullShellSurface)) {
    return false;
  }
  const coarseAliases = collectGoStringConstAliases(
    collapseGoStringConcats(permReviewAutoGo),
    "shell.workspace_command",
  );
  for (const alias of coarseAliases) {
    if (new RegExp(`\\b${escapeRegex(alias)}\\b`).test(fullShellSurface)) {
      return false;
    }
  }
  return (
    /\bswitch\s+surface\b|\baction\.Tool\b/.test(classifyFn) &&
    /\b(?:action|act)\.Command\b/.test(combinedShell)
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
  const liveAttach = stripDeadFalseBranches(attachFn);
  const liveCode = maskLiterals(liveAttach);

  // 1. EnterpriseLocked MUST trace to a live enterprise lock checker call and NOT be
  // forced false via `locked && false` / `locked && 1 == 2` (#1556 A46-M5, B46-5).
  const lockVars = new Set();
  const lockCallRe =
    /(?:^|[\n;{]|\bif\s+)[ \t]*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:?=\s*[^\n;{}]*\b(?:enterpriseAutoReviewLock|EnterpriseAutoReviewLock|enterpriseLock|EnterpriseLock|CheckAutoReviewLock|EnterprisePolicyLock|lockChecker)\s*\(/g;
  let lm;
  while ((lm = lockCallRe.exec(liveCode)) !== null) {
    for (const part of lm[1].split(",")) {
      const name = part.trim();
      if (name && name !== "_") lockVars.add(name);
    }
  }
  // Use liveAttach (unmasked) when skipping always-false assignments so `x := locked && 1 == 2` is excluded.
  const propagatedLockVars = propagateGoAssignedVars(liveAttach, lockVars, {
    skipAlwaysFalse: true,
  });
  const entLockedMatch = /\bEnterpriseLocked\s*:\s*([^\n,}]+)/.exec(liveAttach);
  if (!entLockedMatch) return false;
  const entExpr = entLockedMatch[1].trim();
  if (isAlwaysFalseExpr(entExpr)) return false;
  const usesLiveLock = [...propagatedLockVars].some((v) =>
    new RegExp(`\\b${escapeRegex(v)}\\b`).test(maskLiterals(entExpr)),
  );
  if (!usesLiveLock) return false;

  // 2. All 5 irreversible verbs (`refund`, `transfer`, `grant`, `drop`, `publish`)
  // must appear inside active `case` / `if` predicates (or iterated slices) whose
  // body assigns `riskTier = "irreversible"` — never dead `if 1 == 2 && (...)` (#1556 A46-M5, B46-5).
  const assignsIrrevRe = new RegExp(
    `\\briskTier\\s*=\\s*${goStringLiteralPattern("irreversible")}`,
  );
  const activeVerbConditions = [];
  const swRe = /\bswitch\b[^{]*\{/g;
  let swm;
  while ((swm = swRe.exec(liveAttach)) !== null) {
    const swBody = readBalancedBraces(
      liveAttach,
      swm.index + swm[0].length - 1,
    );
    if (!swBody) continue;
    for (const c of splitGoSwitchCases(swBody)) {
      const caseCond = c.header.replace(/^\s*case\s+/, "").replace(/:\s*$/, "");
      if (isAlwaysFalseExpr(caseCond)) continue;
      if (assignsIrrevRe.test(stripDeadFalseBranches(c.body))) {
        activeVerbConditions.push(c.header);
      }
    }
  }
  const ifRe = /\bif\b/g;
  let ifm;
  while ((ifm = ifRe.exec(liveAttach)) !== null) {
    const bIdx = findGoIfOpenBrace(liveAttach, ifm.index + 2);
    if (bIdx < 0) continue;
    const cond = liveAttach.slice(ifm.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = readBalancedBraces(liveAttach, bIdx);
    if (body && assignsIrrevRe.test(stripDeadFalseBranches(body))) {
      activeVerbConditions.push(cond);
    }
  }
  // Also include named slice variables iterated via `for ... range <sliceVar>` setting riskTier = "irreversible".
  const loopRe = /\bfor\s+[^\n{]*\brange\s+([A-Za-z_]\w*)\s*\{/g;
  let lpm;
  while ((lpm = loopRe.exec(liveAttach)) !== null) {
    const loopBody = readBalancedBraces(
      liveAttach,
      lpm.index + lpm[0].length - 1,
    );
    if (loopBody && assignsIrrevRe.test(stripDeadFalseBranches(loopBody))) {
      const sliceDeclRe = new RegExp(
        `\\b${escapeRegex(lpm[1])}\\s*:?=\\s*\\[\\]string\\s*\\{([^}]*)\\}`,
      );
      const sd = sliceDeclRe.exec(liveAttach);
      if (sd) activeVerbConditions.push(sd[1]);
    }
  }

  const predicateText = activeVerbConditions.join("\n");
  const requiredVerbs = ["refund", "transfer", "grant", "drop", "publish"];
  return requiredVerbs.every((verb) =>
    goStringLiteralRe(verb).test(predicateText),
  );
}

/**
 * Guard 46 (#1510 + #1511 + #1512 + #1556, monotonic subset):
 * Tracks Auto-Review, Outbound Guard, and 3-Run Progressive Autonomy P0 security boundaries.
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
  const { missing, loaded } = loadSourceFiles(repoRoot, guardId, rels);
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
      "connector-autonomy:enterprise-lock-and-irreversible-verbs": `[${guardId}] attachConnectorAutonomy (${rels.connectorAutonomy}) must enforce live Enterprise Policy Lock dataflow and actively classify refund/transfer/grant/drop/publish as irreversible (#1512).`,
      "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap": `[${guardId}] ${rels.teamHubBreaker} must not expose/reset "_global" across tenants (including const aliases), and both ${rels.teamHubBreaker} and ${rels.daemonBreaker} must clamp MaxCooldownSeconds against int64 overflow (#1511).`,
      "permissionreview:no-untrusted-client-hint-override": `[${guardId}] classifyServerActionAutonomy (${rels.permReviewAuto}) must classify server-side, never copy client hint.ActionCategory/RiskTier, and never emit coarse shell.workspace_command (#1512).`,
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

function goBodyReturnsTrue(body) {
  const liveBody = maskLiterals(stripDeadFalseBranches(body));
  if (/\breturn\s+true\b/.test(liveBody)) return true;
  const trueVars = propagateGoAssignedVars(liveBody, ["true"], {
    skipAlwaysFalse: true,
  });
  trueVars.delete("true");
  for (const v of trueVars) {
    if (new RegExp(`\\breturn\\s+${escapeRegex(v)}\\b`).test(liveBody)) {
      return true;
    }
  }
  return false;
}

function openKitchenForbidsDataAndBlobSchemes(openKitchenCdpGo) {
  const fn = readGoFnBlock(openKitchenCdpGo, "isLoopbackOrLocalBrowserURL");
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(fn);

  const blocked = ["data", "blob", "javascript", "file"];
  const schemeAliases = new Set();
  for (const scheme of blocked) {
    for (const literal of [scheme, scheme + ":"]) {
      for (const name of collectGoStringConstAliases(
        openKitchenCdpGo,
        literal,
      )) {
        schemeAliases.add(name);
      }
    }
  }
  const schemePattern = `["\\x60](?:${blocked.join("|")}):?["\\x60]`;
  const schemeLiteral = new RegExp(schemePattern, "i");
  const mentionsBlockedScheme = (text) =>
    schemeLiteral.test(text) ||
    [...schemeAliases].some((a) => new RegExp(`\\b${a}\\b`).test(text));

  // 1. Reject any `if` branch mentioning data/blob (with or without `:`, or alias) that returns true (#1514/#1556 B47-1).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveFn)) !== null) {
    const bIdx = findGoIfOpenBrace(liveFn, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveFn.slice(im.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond) || !mentionsBlockedScheme(cond)) continue;
    const body = readBalancedBraces(liveFn, bIdx);
    if (body && goBodyReturnsTrue(body)) {
      return false;
    }
  }

  // 2. Reject any `switch` `case` clause matching data/blob (with or without `:`, or alias) that returns true (#1556 A47-M1, B47-1).
  const swRe = /\bswitch\b[^{]*\{/g;
  let sm;
  while ((sm = swRe.exec(liveFn)) !== null) {
    const swBody = readBalancedBraces(liveFn, sm.index + sm[0].length - 1);
    if (!swBody) continue;
    // The shared case splitter treats ':' inside a quoted scheme as a delimiter.
    const clauses = splitGoSwitchCases(swBody.replace(/:(?=["`])/g, ""));
    for (let idx = 0; idx < clauses.length; idx += 1) {
      if (!mentionsBlockedScheme(clauses[idx].header)) continue;
      let curIdx = idx;
      while (curIdx < clauses.length) {
        if (goBodyReturnsTrue(clauses[curIdx].body)) return false;
        if (!/\bfallthrough\b/.test(clauses[curIdx].body)) break;
        curIdx += 1;
      }
    }
  }

  // 3. Reject direct positive `return strings.HasPrefix(..., "data:")` / `return scheme == "data"` expressions (#1556 B47-1).
  const retRe = /\breturn\s+([^\n;{}]+)/g;
  let rm;
  while ((rm = retRe.exec(liveFn)) !== null) {
    const retExpr = rm[1];
    if (!mentionsBlockedScheme(retExpr)) continue;
    const negative = new RegExp(
      `(?:!\\s*strings\\.HasPrefix\\s*\\([^)]*|!=\\s*)${schemePattern}`,
      "i",
    );
    if (!negative.test(retExpr)) return false;
  }

  // 4. Reject map/set/slice allowlists containing a blocked scheme (including map[string]struct{} with nested `{}`, #1556 R39-G47-1-structset).
  const helperText = collectCalledGoHelperBodies(openKitchenCdpGo, liveFn)
    .map((h) => h.body)
    .join("\n");
  const checkSurface = `${liveFn}\n${helperText}`;
  const collectionRe =
    /(?:map\[string\]\s*(?:bool|struct\s*\{\s*\}|any|interface\s*\{\s*\}|int)|\[\]string)\s*\{/g;
  const hasBlockedCollection = (src) => {
    let cm;
    collectionRe.lastIndex = 0;
    while ((cm = collectionRe.exec(src)) !== null) {
      const body = readBalancedBraces(src, cm.index + cm[0].length - 1);
      if (body && mentionsBlockedScheme(body)) return true;
    }
    return false;
  };
  if (hasBlockedCollection(checkSurface)) return false;
  // Also catch package-level allowlist maps/slices referenced by isLoopbackOrLocalBrowserURL or its helpers.
  const cleanFile = stripDeadFalseBranches(openKitchenCdpGo);
  const pkgVarRe =
    /\b(?:var\s+)?([A-Za-z_]\w*)\s*:?=\s*(?:map\[string\]\s*(?:bool|struct\s*\{\s*\}|any|interface\s*\{\s*\}|int)|\[\]string)\s*\{/g;
  let vm;
  while ((vm = pkgVarRe.exec(cleanFile)) !== null) {
    const varName = vm[1];
    if (/(?:block|deny|forbid|reject|disallow)/i.test(varName)) continue;
    if (!new RegExp(`\\b${escapeRegex(varName)}\\b`).test(checkSurface)) {
      continue;
    }
    const body = readBalancedBraces(cleanFile, vm.index + vm[0].length - 1);
    if (body && mentionsBlockedScheme(body)) return false;
  }
  return !new RegExp(`slices\\.Contains\\s*\\([^)]*${schemePattern}`, "i").test(
    checkSurface,
  );
}

function goExprChecksEmptyString(expr, varSet) {
  const emptyLit = '(?:""|``)';
  return [...varSet].some((v) => {
    const ev = escapeRegex(v);
    const lenExpr = `len\\s*\\(\\s*(?:strings\\.TrimSpace\\s*\\(\\s*)?${ev}\\s*\\)?\\s*\\)`;
    return new RegExp(
      `(?:\\b${ev}\\s*==\\s*${emptyLit}|${emptyLit}\\s*==\\s*${ev}\\b|\\b${lenExpr}\\s*(?:(?:==|<=)\\s*0|<\\s*1)\\b|\\b(?:0\\s*(?:==|>=)|1\\s*>)\\s*${lenExpr}\\b|\\bstrings\\.TrimSpace\\s*\\(\\s*${ev}\\s*\\)\\s*==\\s*${emptyLit})`,
    ).test(expr);
  });
}

function goExprChecksNonEmptyString(expr, varSet) {
  const emptyLit = '(?:""|``)';
  return [...varSet].some((v) => {
    const ev = escapeRegex(v);
    const lenExpr = `len\\s*\\(\\s*(?:strings\\.TrimSpace\\s*\\(\\s*)?${ev}\\s*\\)?\\s*\\)`;
    return new RegExp(
      `(?:\\b${ev}\\s*!=\\s*${emptyLit}|${emptyLit}\\s*!=\\s*${ev}\\b|\\b${lenExpr}\\s*(?:(?:>|!=)\\s*0|>=\\s*1)\\b|\\b(?:0\\s*(?:<|!=)|1\\s*<=)\\s*${lenExpr}\\b|\\bstrings\\.TrimSpace\\s*\\(\\s*${ev}\\s*\\)\\s*!=\\s*${emptyLit})`,
    ).test(expr);
  });
}

function goSwitchHasEmptyStringAction(liveCode, varSet, actionRe) {
  const emptyCaseRe = /\bcase\b[^:]*?(?:""|``)/;
  const swRe = /\bswitch\b([^{]*)\{/g;
  let sm;
  while ((sm = swRe.exec(liveCode)) !== null) {
    const swHeader = (sm[1] ?? "").trim();
    const headerIsTracked =
      swHeader.length > 0 &&
      [...varSet].some((v) =>
        new RegExp(`\\b${escapeRegex(v)}\\b`).test(swHeader),
      );
    const swBody = readBalancedBraces(liveCode, sm.index + sm[0].length - 1);
    if (!swBody) continue;
    const clauses = splitGoSwitchCases(swBody);
    for (let idx = 0; idx < clauses.length; idx += 1) {
      const hdr = clauses[idx].header;
      const matchesEmpty =
        (headerIsTracked && emptyCaseRe.test(hdr)) ||
        (!swHeader && goExprChecksEmptyString(hdr, varSet));
      if (!matchesEmpty) continue;
      let curIdx = idx;
      while (curIdx < clauses.length) {
        if (actionRe.test(maskLiterals(clauses[curIdx].body))) return true;
        if (!/\bfallthrough\b/.test(clauses[curIdx].body)) break;
        curIdx += 1;
      }
    }
  }
  return false;
}

function openKitchenFlightModeBlocksBlankAndStopsBrowser(openKitchenGo) {
  const handleAirgapFn = readGoFnBlock(openKitchenGo, "handleAirgapChanged");
  const checkAirgapFn = readGoFnBlock(openKitchenGo, "checkBrowserAirgap");
  if (!handleAirgapFn || !checkAirgapFn) return false;

  const liveHandle = stripDeadFalseBranches(handleAirgapFn);
  const displayUrlVars = collectGoDirectAliases(
    liveHandle,
    ["rec.displayURL"],
    {
      allowWrappers: ["strings.TrimSpace"],
    },
  );

  // 1. handleAirgapChanged must NOT skip blank `rec.displayURL` sessions directly,
  // via alias (`if u := rec.displayURL; u != ""`), or via `switch` (#1514/#1556 A47-M2, B47-2).
  if (goExprChecksNonEmptyString(liveHandle, displayUrlVars)) {
    return false;
  }
  const blankContIfRe = /\bif\b/g;
  let bcm;
  while ((bcm = blankContIfRe.exec(liveHandle)) !== null) {
    const bIdx = findGoIfOpenBrace(liveHandle, bcm.index + 2);
    if (bIdx < 0) continue;
    const cond = liveHandle.slice(bcm.index + 2, bIdx);
    if (goExprChecksEmptyString(cond, displayUrlVars)) {
      const body = readBalancedBraces(liveHandle, bIdx);
      if (body && /\bcontinue\b/.test(maskLiterals(body))) return false;
    }
  }
  if (
    goSwitchHasEmptyStringAction(liveHandle, displayUrlVars, /\bcontinue\b/)
  ) {
    return false;
  }

  // 2. Reachable teardown of managed Chromium AFTER `if enabled` (dead `if 1 == 2` / `if false` stripped, #1556 B47-2).
  const enabledIdx = liveHandle.search(/\bif\s+enabled\b/);
  if (enabledIdx < 0) return false;
  const afterEnabled = maskLiterals(liveHandle.slice(enabledIdx));
  const stopsManagedBrowser =
    /\b(?:teardownOperationAndBrowser|stopNativeBrowser|stopManagedBrowser|CloseBrowser)\s*\(/.test(
      afterEnabled,
    );
  if (!stopsManagedBrowser) return false;

  // 3. checkBrowserAirgap must NOT return nil on empty targetURL via if, alias, or switch (#1514/#1556 A47-M2, B47-2).
  const targetFn = readGoFnBlock(openKitchenGo, "checkBrowserAirgapTarget");
  const liveCheck = stripDeadFalseBranches(
    [checkAirgapFn, targetFn].join("\n"),
  );
  const urlVars = collectGoDirectAliases(liveCheck, ["targetURL"], {
    allowWrappers: ["strings.TrimSpace"],
  });
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveCheck)) !== null) {
    const bIdx = findGoIfOpenBrace(liveCheck, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCheck.slice(im.index + 2, bIdx);
    if (goExprChecksEmptyString(cond, urlVars)) {
      const body = readBalancedBraces(liveCheck, bIdx);
      if (body && /\breturn\s+nil\b/.test(maskLiterals(body))) {
        return false;
      }
    }
  }
  if (goSwitchHasEmptyStringAction(liveCheck, urlVars, /\breturn\s+nil\b/)) {
    return false;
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

  // 1. buildBrowserDomObserverScript must NOT expose NONCE via concat, template literal,
  // or `["__lingerTeachDomObserver", NONCE].join("_")` on window/globalThis/self (#1517/#1556 A47-M3, B47-3).
  if (
    /__lingerTeachDomObserver_?(?:["'`]\s*\+\s*NONCE|\$\{\s*(?:NONCE|safeNonce)\s*\})/.test(
      buildScriptFn,
    ) ||
    /\[\s*["'`]__lingerTeachDomObserver_?["'`]\s*,\s*(?:NONCE|safeNonce)\s*\]\s*\.join\s*\(/.test(
      buildScriptFn,
    )
  ) {
    return false;
  }
  const nonceKeyVars = new Set(["KEY"]);
  const keyAssignRe = /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=([^\n;]+)/g;
  let km;
  while ((km = keyAssignRe.exec(buildScriptFn)) !== null) {
    if (/__lingerTeachDomObserver|\bNONCE\b/.test(km[2])) {
      nonceKeyVars.add(km[1]);
    }
  }
  const globalAliases = collectTsDirectAliases(buildScriptFn, [
    "window",
    "globalThis",
    "self",
  ]);
  const globalPat = [...globalAliases].map(escapeRegex).join("|");
  for (const kv of nonceKeyVars) {
    const ekv = escapeRegex(kv);
    const globalBracketRe = new RegExp(
      `(?:\\b(?:${globalPat})|\\(\\s*(?:${globalPat})\\s+as\\s+[^)]+\\))\\s*\\[\\s*${ekv}\\s*\\]`,
    );
    const definePropRe = new RegExp(
      `\\b(?:Object\\.defineProperty|Reflect\\.set)\\s*\\(\\s*(?:${globalPat})\\s*,\\s*${ekv}\\b`,
    );
    if (
      globalBracketRe.test(buildScriptFn) ||
      definePropRe.test(buildScriptFn)
    ) {
      return false;
    }
  }
  // Reject inline bracket indexing containing NONCE directly on window/globalThis/self.
  if (
    new RegExp(
      `(?:\\b(?:${globalPat})|\\(\\s*(?:${globalPat})\\s+as\\s+[^)]+\\))\\s*\\[[^\\]\\n]*\\bNONCE\\b`,
    ).test(buildScriptFn)
  ) {
    return false;
  }

  // 2. #tryAttachPreview must inject into an isolated world in REACHABLE code
  // (dead `if (1 === 2)` / `if (false)` stripped!) and never invoke main-world
  // executeJavaScript via dot OR dynamic bracket `(contents as any)["executeJavaScript"]` (#1517/#1556 B47-3).
  const liveAttach = stripDeadFalseBranches(attachFn);
  const attachCode = maskLiterals(liveAttach);

  const observerScriptVars = new Set(["buildBrowserDomObserverScript"]);
  for (let pass = 0; pass < 3; pass += 1) {
    const varRe = /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=([^\n;]+)/g;
    let vm;
    while ((vm = varRe.exec(attachCode)) !== null) {
      if (observerScriptVars.has(vm[1])) continue;
      for (const sv of observerScriptVars) {
        if (new RegExp(`\\b${escapeRegex(sv)}\\b`).test(vm[2])) {
          observerScriptVars.add(vm[1]);
          break;
        }
      }
    }
  }

  // Teardown runs in the same method and world. Only an actual observer
  // payload proves injection. Check dot and bracket invocations alike.
  const execMethodAliases = collectTsDirectAliases(liveAttach, [
    '"executeJavaScript"',
    "'executeJavaScript'",
    "`executeJavaScript`",
  ]);
  const calls =
    /\.(executeJavaScript(?:InIsolatedWorld)?|addScriptToEvaluateOnNewDocument)\s*\(|\[\s*(["'`]executeJavaScript["'`]|\w+)\s*\]\s*\(/g;
  let injected = false;
  for (const call of liveAttach.matchAll(calls)) {
    if (call[2] && !execMethodAliases.has(call[2])) continue;
    const args = readBalancedParens(
      attachCode,
      call.index + call[0].length - 1,
    );
    if (
      !args ||
      ![...observerScriptVars].some((name) =>
        new RegExp(`\\b${name}\\b`).test(args),
      )
    )
      continue;
    if (call[2] || call[1] === "executeJavaScript") return false;
    injected = true;
  }
  return injected;
}

// Check the two production wrappers before treating them as fence operations.
// Direct calls in smaller workspaces do not depend on privacy-mask.ts.
function checkedFenceWrappers(source, serialize, dryRun) {
  if (
    !/\bsanitizePromptMarkdownText\s*\(/.test(serialize) &&
    !/\bwrapUntrustedTeachTaskContext\s*\(/.test(dryRun)
  )
    return true;
  if (!source) return false;
  // Match the top-level closing brace here. The Markdown escaping regexp
  // contains a literal backtick that would start a template in the brace scanner.
  const sanitize = stripDeadFalseBranches(
    /^export function sanitizePromptMarkdownText\s*\([\s\S]*?^}/m.exec(
      source,
    )?.[0] ?? "",
  );
  const wrap = stripDeadFalseBranches(
    extractTsFn(source, "wrapUntrustedTeachTaskContext") ?? "",
  );
  const neutralized = /\b(\w+)\s*=\s*neutralizeFenceTags\s*\(\s*\1\s*\)/.exec(
    sanitize,
  );
  if (!neutralized) return false;
  const raw = /\bsanitizePromptMarkdownText\s*\(\s*(\w+)/.exec(sanitize)?.[1];
  const after = sanitize.slice(neutralized.index + neutralized[0].length);
  // Formatting the clean value is fine. Restoring the untrusted argument is not.
  if (!raw || new RegExp(`\\b${neutralized[1]}\\s*=\\s*${raw}\\b`).test(after))
    return false;
  return Boolean(
    new RegExp(`\\breturn\\s+${neutralized[1]}\\b`).test(after) &&
    /\breturn\s+wrapUntrustedData\s*\(\s*content\s*,/.test(wrap),
  );
}

const fenceCalls =
  /\b(?:neutralizeFenceTags|sanitizeSkillMarkdownField|sanitizePromptMarkdownText|sanitizeUntrusted\w*|escapeMarkdownFence\w*|wrapUntrustedData|wrapUntrustedTeachTaskContext|fenceUntrusted\w*)\s*\(/g;
const destroysText =
  /\.(?:(?:slice|substring|substr)\s*\(\s*0\s*,\s*0\s*\)|replace\s*\(\s*\/(?:\.|\[\\s\\S\])[*+]\/)/;

function makeRawIdentRe(names) {
  const list = [...names].filter(Boolean);
  return list.length
    ? new RegExp(`(?<![.\\w])(?:${list.map(escapeRegex).join("|")})\\b`)
    : /(?!)/;
}

// A call protects its own arguments only. Remove those spans before looking
// for unprotected references in concatenations, arrays and interpolations.
function inspectFencedExpr(expr, raw, safe, callsRe = fenceCalls) {
  let protectedValue = false;
  let outside = "";
  let cursor = 0;
  for (const call of expr.matchAll(callsRe)) {
    if (
      call.index < cursor ||
      /\bvoid\s*\(?\s*$/.test(expr.slice(0, call.index))
    )
      continue;
    const open = call.index + call[0].length - 1;
    const args = readBalancedParens(expr, open);
    if (isTsConstantLiteralArg(args) || !raw.test(maskLiterals(args))) continue;
    protectedValue = true;
    outside += expr.slice(cursor, call.index);
    cursor = open + args.length;
  }
  outside += expr.slice(cursor);
  // Retain template interpolations, ignoring inert text and quoted labels.
  const refs = outside.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`([^`]*)`/g,
    (_, template) => template?.match(/\$\{[^}]*\}/g)?.join(" ") ?? " ",
  );
  const hasRawOutside = raw.test(refs);
  const ok =
    !destroysText.test(expr) &&
    !hasRawOutside &&
    (protectedValue ||
      [...safe].some((name) =>
        new RegExp(`(?<![.\\w])${escapeRegex(name)}\\b`).test(refs),
      ));
  return { ok, hasRawOutside };
}

function fencedExpression(expr, raw, safe, callsRe = fenceCalls) {
  return inspectFencedExpr(expr, raw, safe, callsRe).ok;
}

function fencedBindings(code, rawSeed, callsRe = fenceCalls) {
  const safe = new Set();
  const tainted = new Set(rawSeed);
  // Leave the separator for the next match, including same-line reassignment.
  const stmtRe =
    /(?:^|[\n;{}])[ \t]*(?:(const|let|var)\s+)?(\w+)\s*=(?!=)\s*([^;]+)(?=;)/gm;
  for (const [, keyword, name, rhs] of code.matchAll(stmtRe)) {
    const { ok, hasRawOutside } = inspectFencedExpr(
      rhs,
      makeRawIdentRe(tainted),
      safe,
      callsRe,
    );
    if (hasRawOutside) {
      tainted.add(name);
      safe.delete(name);
    } else if (ok) {
      safe.add(name);
      tainted.delete(name);
    } else if (!keyword) {
      // Post-sanitization reassignment (`clean = raw`, #1556 R39-G47-4b-reassign) invalidates safety.
      safe.delete(name);
    }
  }
  return { safe, rawRe: makeRawIdentRe(tainted) };
}

function findCollectionMapOpenIdx(code, aliasPat) {
  const refRe = new RegExp(`(?<![.\\w])(?:${aliasPat})\\b`, "g");
  for (const m of code.matchAll(refRe)) {
    // Scan forward in the same statement for `.map(` before a depth-0 semicolon.
    let depth = 0;
    let quote = null;
    for (let i = m.index + m[0].length; i < code.length; i += 1) {
      const ch = code[i];
      if (quote) {
        if (quote !== "`" && ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0)
        depth -= 1;
      else if (depth === 0 && ch === ";") break;
      const mapHere = /^\.map\s*\(/.exec(code.slice(i));
      if (mapHere) return i + mapHere[0].length - 1;
    }
  }
  return -1;
}

function serializeSanitizesCollection(serialize, prop, itemFields) {
  const colAliases = collectTsDestructuredMemberAliases(
    serialize,
    ["draft"],
    prop,
  );
  const aliasPat = [...colAliases].map(escapeRegex).join("|");
  // Strip destructuring declarations so unused bindings do not trigger false positives.
  const withoutDestructDecl = serialize.replace(
    /\b(?:const|let|var)\s*\{[^}]*\}\s*=\s*draft\b/g,
    "",
  );
  if (!new RegExp(`(?<![.\\w])(?:${aliasPat})\\b`).test(withoutDestructDecl)) {
    return true;
  }
  const openIdx = findCollectionMapOpenIdx(withoutDestructDecl, aliasPat);
  if (openIdx < 0) return false;
  const mapArgs = readBalancedParens(withoutDestructDecl, openIdx);
  if (!mapArgs) return false;

  const inner = mapArgs.slice(1, -1).trim();
  const arrowMatch =
    /^(?:\(\s*([\s\S]*?)\s*\)|(\w+))\s*(?::[^=>]+)?=>\s*([\s\S]+)$/.exec(inner);
  if (!arrowMatch) return false;
  const rawParam = (arrowMatch[1] ?? arrowMatch[2] ?? "").trim();
  const cbBody = arrowMatch[3].trim();

  const itemRaw = new Set();
  if (itemFields) {
    if (rawParam.startsWith("{")) {
      const braceBlock = readBalancedBraces(rawParam, 0);
      const bound = parseTsObjectDestructuringBindings(braceBlock, itemFields);
      for (const names of bound.values()) {
        for (const n of names) itemRaw.add(n);
      }
    } else {
      const itemVar = /^(\w+)/.exec(rawParam)?.[1];
      if (!itemVar) return false;
      for (const f of itemFields) {
        for (const alias of collectTsDestructuredMemberAliases(
          cbBody,
          [itemVar],
          f,
        )) {
          itemRaw.add(alias);
        }
      }
    }
  } else {
    const elemVar = /^(\w+)/.exec(rawParam)?.[1];
    if (!elemVar) return false;
    for (const alias of collectTsDirectAliases(cbBody, [elemVar])) {
      itemRaw.add(alias);
    }
  }
  if (itemRaw.size === 0) return false;
  const initialRawRe = makeRawIdentRe(itemRaw);
  if (!initialRawRe.test(cbBody)) return true;

  if (cbBody.startsWith("{")) {
    const { safe, rawRe } = fencedBindings(cbBody, itemRaw);
    const retExpr = [...cbBody.matchAll(/\breturn\s+([^;]+);/g)].at(-1)?.[1];
    return Boolean(retExpr && fencedExpression(retExpr, rawRe, safe));
  }
  return fencedExpression(cbBody, initialRawRe, new Set());
}

function serializeSanitizesStepFields(serialize) {
  return (
    serializeSanitizesCollection(serialize, "steps", ["title", "detail"]) &&
    serializeSanitizesCollection(serialize, "requiredAccounts", [
      "label",
      "placeholder",
      "note",
    ]) &&
    serializeSanitizesCollection(serialize, "successCriteria", null) &&
    serializeSanitizesCollection(serialize, "fallbackHandling", null)
  );
}

function teachTaskSkillAndDryRunSanitizeFences(
  skillGenTs,
  dryRunTs,
  privacyMask,
) {
  const serialize = stripDeadFalseBranches(
    extractTsFn(skillGenTs, "serializeDraftToSkillMarkdown") ?? "",
  );
  const dryRun = stripDeadFalseBranches(
    extractTsFn(dryRunTs, "executeSafeSampleDryRun") ?? "",
  );
  if (
    !serialize ||
    !dryRun ||
    !checkedFenceWrappers(privacyMask, serialize, dryRun)
  )
    return false;

  const slugHelper = extractTsFn(skillGenTs, "deriveValidSkillSlug") ?? "";
  const serializeCallsRe = /\bnormalizeSkillSlug\s*\(/.test(slugHelper)
    ? new RegExp(`${fenceCalls.source}|\\bderiveValidSkillSlug\\s*\\(`, "g")
    : fenceCalls;

  // Only the serializer's result counts, not returns inside map callbacks.
  const titleSeed = new Set([
    ...collectTsDestructuredMemberAliases(serialize, ["draft"], "title"),
    ...collectTsDestructuredMemberAliases(serialize, ["draft"], "summary"),
    ...collectTsDestructuredMemberAliases(
      serialize,
      ["draft"],
      "scenarioAndTriggers",
    ),
  ]);
  const serializeFlow = fencedBindings(serialize, titleSeed, serializeCallsRe);
  const output = [...serialize.matchAll(/\breturn\s+([^;]+);/g)].at(-1)?.[1];
  if (
    !output ||
    destroysText.test(serialize) ||
    !fencedExpression(
      output,
      serializeFlow.rawRe,
      serializeFlow.safe,
      serializeCallsRe,
    ) ||
    !serializeSanitizesStepFields(serialize)
  )
    return false;

  const markdown = [
    ...dryRun.matchAll(
      /\b(?:const|let|var)\s+(\w+)\s*=\s*serializeDraftToSkillMarkdown\s*\(/g,
    ),
  ];
  const rawNames = collectTsDirectAliases(
    dryRun,
    markdown.map((m) => m[1]),
  );
  rawNames.add("serializeDraftToSkillMarkdown");
  const dryRunFlow = fencedBindings(dryRun, rawNames);
  const sinks = [
    ...dryRun.matchAll(
      /\b(?:return\s*|runTeachTaskSideChatPrompt\s*\(\s*)\{[^}]*?\bprompt\b(?:\s*:\s*([^,}]+))?(?=\s*[,}])/g,
    ),
  ];
  return (
    sinks.length > 0 &&
    sinks.every((m) =>
      fencedExpression(m[1] ?? "prompt", dryRunFlow.rawRe, dryRunFlow.safe),
    )
  );
}

/**
 * Guard 47 (#1514 + #1517 + #1556, monotonic subset):
 * Tracks Open Kitchen Flight Mode (Air-Gap) and Teach-a-Task isolation/prompt-fence boundaries.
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
  const { missing, loaded } = loadSourceFiles(repoRoot, guardId, rels);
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
  if (
    /\b(?:sanitizePromptMarkdownText|wrapUntrustedTeachTaskContext)\s*\(/.test(
      loaded.skillGen + loaded.dryRun,
    )
  ) {
    rels.privacyMask = "apps/web/src/features/teach-task/privacy-mask.ts";
    loaded.privacyMask = loadSourceFiles(repoRoot, guardId, {
      privacyMask: rels.privacyMask,
    }).loaded.privacyMask;
  }
  if (
    !teachTaskSkillAndDryRunSanitizeFences(
      loaded.skillGen,
      loaded.dryRun,
      loaded.privacyMask,
    )
  ) {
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
      "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser": `[${guardId}] handleAirgapChanged and checkBrowserAirgap (${rels.openKitchen}) must block blank-URL active sessions, tear down managed Chromium in reachable code on Flight Mode, and not bypass non-navigation tools on empty targetURL (#1514).`,
      "openkitchen-airgap:no-data-blob-scheme-exemption": `[${guardId}] isLoopbackOrLocalBrowserURL (${rels.openKitchenCdp}) must not exempt data: or blob: schemes via if/switch/return/sets under Flight Mode (#1514).`,
      "teachtask-desktop:isolated-world-dom-observer-no-window-nonce": `[${guardId}] Desktop Teach-a-Task (${rels.domHook}, ${rels.controller}) must inject the DOM observer in a reachable isolated world and never expose NONCE on window/globalThis (#1517).`,
      "teachtask-web:skill-markdown-and-dryrun-fence-sanitization": `[${guardId}] serializeDraftToSkillMarkdown (${rels.skillGen}) and executeSafeSampleDryRun (${rels.dryRun}) must feed fence-sanitized untrusted text into the returned Markdown and Side Chat prompt (#1517).`,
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
