#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Wave 4 P0 security boundaries:
// - Guard 46 (#1510 + #1511 + #1512 + #1556):
//   * Local-Daemon permission Reviewer no pre-switch AutoReview ExplicitAllow bypass (#1510)
//   * Local-Daemon AutoReview Gate high/irreversible model Allow guard, Ask non-override,
//     RequireLocalModel fail-closed fallback, & LocalModelReviewer Proxy: nil (#1510)
//   * TeamHub & Daemon OutboundGuard no cross-tenant "_global" exposure/reset (including
//     const/var aliases) & strict upper-bound int64 cooldown clamping (#1511)
//   * TeamHub PermissionReview no untrusted client AutoReviewHint override (direct or
//     indirect) and no coarse `shell.workspace_command` remember bypass (#1512)
//   * TeamHub Connector Autonomy live Enterprise Policy Lock dataflow & active
//     irreversible verb classification (`refund`/`transfer`/`grant`/`drop`/`publish`, #1512)
// - Guard 47 (#1514 + #1517 + #1556):
//   * Local-Daemon Open Kitchen Flight Mode no data:/blob: exemption across if/switch/sets (#1514)
//   * Local-Daemon Open Kitchen handleAirgapChanged blank-URL & reachable browser teardown +
//     checkBrowserAirgap non-empty targetURL enforcement (#1514)
//   * Desktop Teach-a-Task reachable isolated-world DOM observer injection & no
//     window/globalThis NONCE leak (concat or template literal, #1517)
//   * Web Teach-a-Task SKILL.md & Side Chat dry-run effective prompt/fence dataflow (#1517)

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

export function readBalancedParens(src, openIdx) {
  if (openIdx < 0 || src[openIdx] !== "(") return null;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return null;
}

function unwrapOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const balanced = readBalancedParens(s, 0);
    if (balanced !== s) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevelOp(expr, op) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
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
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth -= 1;
    else if (depth === 0 && expr.slice(i, i + op.length) === op) {
      parts.push(expr.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function isAlwaysFalseExpr(rawCond) {
  let cond = rawCond.trim();
  if (!cond) return false;
  // Strip Go `if init; cond` prefix before checking the boolean condition.
  const semiParts = splitTopLevelOp(cond, ";");
  if (semiParts.length > 1) {
    cond = semiParts[semiParts.length - 1].trim();
  }
  const disjuncts = splitTopLevelOp(unwrapOuterParens(cond), "||");
  return (
    disjuncts.length > 0 &&
    disjuncts.every((disj) => {
      const conjuncts = splitTopLevelOp(unwrapOuterParens(disj), "&&");
      return conjuncts.some((conj) => {
        const atom = unwrapOuterParens(conj);
        return atom === "false" || /^!\s*true$/.test(atom);
      });
    })
  );
}

// Removes unreachable `if false { ... }` / `if (x && false) { ... }` branches
// in both Go and TS/JS while keeping any attached `else { ... }` branch alive.
export function stripDeadFalseBranches(src) {
  let cur = src;
  for (let pass = 0; pass < 5; pass += 1) {
    let changed = false;
    let out = "";
    let cursor = 0;
    const ifRe = /\bif\b/g;
    let m;
    while ((m = ifRe.exec(cur)) !== null) {
      if (m.index < cursor) continue;
      let j = m.index + 2;
      while (j < cur.length && /\s/.test(cur[j])) j += 1;
      let cond = "";
      let bodyStart = -1;
      if (cur[j] === "(") {
        const parens = readBalancedParens(cur, j);
        if (!parens) continue;
        cond = parens.slice(1, -1);
        bodyStart = j + parens.length;
        while (bodyStart < cur.length && /\s/.test(cur[bodyStart])) {
          bodyStart += 1;
        }
      } else {
        let pDepth = 0;
        let q = null;
        for (let k = j; k < cur.length; k += 1) {
          const ch = cur[k];
          if (q) {
            if (q !== "`" && ch === "\\") k += 1;
            else if (ch === q) q = null;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") {
            q = ch;
            continue;
          }
          if (ch === "(") pDepth += 1;
          else if (ch === ")" && pDepth > 0) pDepth -= 1;
          else if (ch === "{" && pDepth === 0) {
            cond = cur.slice(j, k);
            bodyStart = k;
            break;
          }
        }
      }
      if (bodyStart < 0 || !isAlwaysFalseExpr(cond)) continue;

      let endIdx;
      if (cur[bodyStart] === "{") {
        const deadBody = readBalancedBraces(cur, bodyStart);
        if (!deadBody) continue;
        endIdx = bodyStart + deadBody.length;
      } else {
        const semi = cur.indexOf(";", bodyStart);
        const nl = cur.indexOf("\n", bodyStart);
        endIdx =
          semi >= 0 && (nl < 0 || semi < nl)
            ? semi + 1
            : nl >= 0
              ? nl
              : cur.length;
      }

      // Preserve `else { ... }` body when the `if` condition is always false.
      let replacement = "";
      let after = endIdx;
      while (after < cur.length && /\s/.test(cur[after])) after += 1;
      if (
        cur.slice(after).startsWith("else") &&
        /\W/.test(cur[after + 4] ?? " ")
      ) {
        let elseBodyStart = after + 4;
        while (elseBodyStart < cur.length && /\s/.test(cur[elseBodyStart])) {
          elseBodyStart += 1;
        }
        if (cur[elseBodyStart] === "{") {
          const elseBody = readBalancedBraces(cur, elseBodyStart);
          if (elseBody) {
            replacement = elseBody.slice(1, -1);
            endIdx = elseBodyStart + elseBody.length;
          }
        }
      }

      out += cur.slice(cursor, m.index) + replacement;
      cursor = endIdx;
      changed = true;
    }
    if (!changed) break;
    out += cur.slice(cursor);
    cur = out;
  }
  return cur;
}

export function findGoIfOpenBrace(code, afterIfIdx) {
  let pDepth = 0;
  for (let i = afterIfIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "(") pDepth += 1;
    else if (ch === ")" && pDepth > 0) pDepth -= 1;
    else if (ch === "{" && pDepth === 0) return i;
  }
  return -1;
}

export function propagateGoAssignedVars(code, seedVars) {
  const vars = new Set(seedVars);
  for (let pass = 0; pass < 4; pass += 1) {
    let added = false;
    const assignRe =
      /(?:^|[\n;{])[ \t]*(?:var\s+)?([A-Za-z_]\w*)\s*:?=\s*([^\n;{}]+)/g;
    let am;
    while ((am = assignRe.exec(code)) !== null) {
      const lhs = am[1];
      const rhs = am[2];
      if (lhs === "_" || vars.has(lhs)) continue;
      for (const v of vars) {
        if (new RegExp(`\\b${v}\\b`).test(rhs)) {
          vars.add(lhs);
          added = true;
          break;
        }
      }
    }
    if (!added) break;
  }
  return vars;
}

function goBodyReturnsAllowVerdict(body) {
  const liveBody = stripDeadFalseBranches(maskLiterals(body));
  if (
    /\breturn\s+Verdict\s*\{[\s\S]*?\bDecision\s*:\s*Allow\b/.test(liveBody)
  ) {
    return true;
  }
  // Catch `v := Verdict{Decision: Allow}; return v` and `v.Decision = Allow; return v` (#1556 A46-M1b).
  const allowVerdictVars = new Set();
  const structAssignRe =
    /\b([A-Za-z_]\w*)\s*:?=\s*&?Verdict\s*\{[\s\S]*?\bDecision\s*:\s*Allow\b/g;
  let sm;
  while ((sm = structAssignRe.exec(liveBody)) !== null) {
    allowVerdictVars.add(sm[1]);
  }
  const fieldAssignRe = /\b([A-Za-z_]\w*)\.Decision\s*=\s*Allow\b/g;
  let fm;
  while ((fm = fieldAssignRe.exec(liveBody)) !== null) {
    allowVerdictVars.add(fm[1]);
  }
  const propagated = propagateGoAssignedVars(liveBody, allowVerdictVars);
  for (const v of propagated) {
    if (new RegExp(`\\breturn\\s+\\*?${v}\\b`).test(liveBody)) {
      return true;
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
    if (swBody && /\bcase\s+"Bash"\s*:/.test(swBody)) {
      bashSwitchIdx = sm.index;
    }
  }
  if (bashSwitchIdx < 0) return false;
  const preSwitch = stripDeadFalseBranches(
    maskLiterals(reviewFn.slice(0, bashSwitchIdx)),
  );

  // Track both direct AutoReviewAllow/ExplicitAllow checks AND local boolean aliases
  // such as `allowNow := ... && autoReviewOutcome.ExplicitAllow` (#1556 A46-M1a).
  const taintedCondVars = propagateGoAssignedVars(preSwitch, [
    "AutoReviewAllow",
    "ExplicitAllow",
  ]);

  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(preSwitch)) !== null) {
    const bIdx = findGoIfOpenBrace(preSwitch, im.index + 2);
    if (bIdx < 0) continue;
    const cond = preSwitch.slice(im.index + 2, bIdx);
    const matchesTainted = [...taintedCondVars].some((v) =>
      new RegExp(`\\b${v}\\b`).test(cond),
    );
    if (!matchesTainted) continue;
    const body = readBalancedBraces(preSwitch, bIdx);
    if (body && goBodyReturnsAllowVerdict(body)) {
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
  // even via a local alias `override := DecisionAllow; verdict.Decision = override` (#1556 A46-M2a).
  const askCode = stripDeadFalseBranches(maskLiterals(askClause.body));
  const allowAliasVars = propagateGoAssignedVars(askCode, ["DecisionAllow"]);
  for (const v of allowAliasVars) {
    if (
      new RegExp(`\\bverdict\\.Decision\\s*=\\s*${v}\\b`).test(askCode) ||
      new RegExp(`\\bDecision\\s*:\\s*${v}\\b`).test(askCode)
    ) {
      return false;
    }
  }

  // 1b. `case DecisionAllow:` must positively guard BOTH RiskHigh and RiskIrreversible
  // via reachable disjunctive checks (or separate ifs / switch cases) downgrading to Ask/Block (#1510/#1556).
  const allowCode = stripDeadFalseBranches(maskLiterals(allowClause.body));
  let guardsHigh = false;
  let guardsIrrev = false;

  const allowIfRe = /\bif\b/g;
  let aim;
  while ((aim = allowIfRe.exec(allowCode)) !== null) {
    const bIdx = findGoIfOpenBrace(allowCode, aim.index + 2);
    if (bIdx < 0) continue;
    const cond = allowCode.slice(aim.index + 2, bIdx);
    const body = readBalancedBraces(allowCode, bIdx);
    if (
      !body ||
      !/\bverdict\.Decision\s*=\s*(?:DecisionAsk|DecisionBlock)\b/.test(body)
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
  while ((asm = allowSwitchRe.exec(allowCode)) !== null) {
    const swBody = readBalancedBraces(allowCode, asm.index + asm[0].length - 1);
    if (!swBody) continue;
    for (const c of splitGoSwitchCases(swBody)) {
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
      /\b(?:DecisionAsk|DecisionBlock)\b/.test(body) &&
      /\breturn\b/.test(body)
    ) {
      enforcesRequireLocalModel = true;
      break;
    }
  }
  if (!enforcesRequireLocalModel) return false;

  // 3. NewLocalModelReviewer must disable Proxy in reachable code (no dead `if false`, #1510/#1556).
  const newRevCode = stripDeadFalseBranches(maskLiterals(newReviewerFn));
  return /\btransport\.Proxy\s*=\s*nil\b|\bProxy\s*:\s*nil\b/.test(newRevCode);
}

function collectGoStringConstAliases(goSource, exactLiteral) {
  const aliases = new Set();
  const escaped = exactLiteral.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `\\b([A-Za-z_]\\w*)\\s*(?:string\\s*)?(?::=|=)\\s*"${escaped}"`,
    "g",
  );
  let m;
  while ((m = declRe.exec(goSource)) !== null) {
    if (m[1] !== "_") aliases.add(m[1]);
  }
  return aliases;
}

function goConfigClampsMaxCooldown(fnBody) {
  if (!fnBody) return false;
  const liveBody = stripDeadFalseBranches(maskLiterals(fnBody));

  // Require an upper-bound comparison (`MaxCooldownSeconds > <bound>`) where
  // `<bound>` is NOT `0` and NOT `BaseCooldownSeconds`, AND the branch clamps
  // `MaxCooldownSeconds = <bound>` (not multiplying or amplifying, #1556 A46-M3a).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveBody)) !== null) {
    const bIdx = findGoIfOpenBrace(liveBody, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveBody.slice(im.index + 2, bIdx);
    const cmpMatch = /\bMaxCooldownSeconds\s*>\s*([A-Za-z_][\w.]*|\d+)/.exec(
      cond,
    );
    if (!cmpMatch) continue;
    const bound = cmpMatch[1];
    if (bound === "0" || /BaseCooldown/i.test(bound)) continue;
    const body = readBalancedBraces(liveBody, bIdx);
    if (!body) continue;
    const assignMatch = /\bMaxCooldownSeconds\s*=\s*([^\n;{}]+)/.exec(body);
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
    liveBody,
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

  // 1. None of Reset, ActiveAlerts, or TargetStates may expose or mutate `"_global"`
  // directly OR via any const/var alias such as `const globalBucket = "_global"` (#1511/#1556 A46-M3a).
  const globalAliases = collectGoStringConstAliases(
    teamHubBreakerGo,
    "_global",
  );
  for (const fn of [resetFn, alertsFn, statesFn]) {
    if (/"_global"/.test(fn)) return false;
    const fnAliases = new Set([
      ...globalAliases,
      ...collectGoStringConstAliases(fn, "_global"),
    ]);
    for (const alias of fnAliases) {
      if (new RegExp(`\\b${alias}\\b`).test(fn)) return false;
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

  // 1. Inspect the `*AutoReviewHint` parameter on the full function signature
  // (readGoFnBlock returns body-only): if named (not `_`), forbid ANY reference to
  // hint.ActionCategory, hint.RiskTier, or hint.IrreversibleBoundary (#1556 A46-M4).
  const sigMatch = /\bfunc\s+classifyServerActionAutonomy\s*\(([^)]*)\)/.exec(
    permReviewAutoGo,
  );
  const hintParamMatch = sigMatch
    ? /([A-Za-z_]\w*)\s+\*AutoReviewHint\b/.exec(sigMatch[1])
    : null;
  if (hintParamMatch && hintParamMatch[1] !== "_") {
    const hp = hintParamMatch[1];
    if (
      new RegExp(
        `\\b${hp}\\.(?:ActionCategory|RiskTier|IrreversibleBoundary)\\b`,
      ).test(maskLiterals(classifyFn))
    ) {
      return false;
    }
  }

  // 2. Forbid coarse catch-all `"shell.workspace_command"` remember key (#1512/#1556 A46-M4)
  // and require shell classification to inspect `action.Command` server-side.
  const shellFn = readGoFnBlock(permReviewAutoGo, "classifyServerShellAction");
  const combinedShell = `${classifyFn}\n${shellFn ?? ""}`;
  if (/"shell\.workspace_command"/.test(combinedShell)) {
    return false;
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

  // 1. EnterpriseLocked MUST trace to a live enterprise lock checker call
  // (defeating `locked := false; ... EnterpriseLocked: locked`, #1556 A46-M5).
  const lockVars = new Set();
  const lockCallRe =
    /(?:^|[\n;{])[ \t]*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:?=\s*[^\n;{}]*\b(?:enterpriseAutoReviewLock|EnterpriseAutoReviewLock|enterpriseLock|EnterpriseLock|CheckAutoReviewLock|EnterprisePolicyLock|lockChecker)\s*\(/g;
  let lm;
  while ((lm = lockCallRe.exec(liveCode)) !== null) {
    for (const part of lm[1].split(",")) {
      const name = part.trim();
      if (name && name !== "_") lockVars.add(name);
    }
  }
  const propagatedLockVars = propagateGoAssignedVars(liveCode, lockVars);
  const entLockedMatch = /\bEnterpriseLocked\s*:\s*([^\n,}]+)/.exec(liveCode);
  if (!entLockedMatch) return false;
  const entExpr = entLockedMatch[1].trim();
  const usesLiveLock = [...propagatedLockVars].some((v) =>
    new RegExp(`\\b${v}\\b`).test(entExpr),
  );
  if (!usesLiveLock) return false;

  // 2. All 5 irreversible verbs (`refund`, `transfer`, `grant`, `drop`, `publish`)
  // must appear inside active `case` / `if` predicates (or iterated slices) whose
  // body assigns `riskTier = "irreversible"` — never dead `_ = []string{...}` (#1556 A46-M5).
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
      if (/\briskTier\s*=\s*"irreversible"/.test(c.body)) {
        activeVerbConditions.push(c.header);
      }
    }
  }
  const ifRe = /\bif\b/g;
  let ifm;
  while ((ifm = ifRe.exec(liveAttach)) !== null) {
    const bIdx = findGoIfOpenBrace(liveAttach, ifm.index + 2);
    if (bIdx < 0) continue;
    const body = readBalancedBraces(liveAttach, bIdx);
    if (body && /\briskTier\s*=\s*"irreversible"/.test(body)) {
      activeVerbConditions.push(liveAttach.slice(ifm.index + 2, bIdx));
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
    if (loopBody && /\briskTier\s*=\s*"irreversible"/.test(loopBody)) {
      const sliceDeclRe = new RegExp(
        `\\b${lpm[1]}\\s*:?=\\s*\\[\\]string\\s*\\{([^}]*)\\}`,
      );
      const sd = sliceDeclRe.exec(liveAttach);
      if (sd) activeVerbConditions.push(sd[1]);
    }
  }

  const predicateText = activeVerbConditions.join("\n");
  const requiredVerbs = ["refund", "transfer", "grant", "drop", "publish"];
  return requiredVerbs.every((verb) =>
    new RegExp(`"${verb}"`).test(predicateText),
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

function openKitchenForbidsDataAndBlobSchemes(openKitchenCdpGo) {
  const fn = readGoFnBlock(openKitchenCdpGo, "isLoopbackOrLocalBrowserURL");
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(fn);

  const schemeAliases = new Set([
    ...collectGoStringConstAliases(openKitchenCdpGo, "data"),
    ...collectGoStringConstAliases(openKitchenCdpGo, "blob"),
    ...collectGoStringConstAliases(liveFn, "data"),
    ...collectGoStringConstAliases(liveFn, "blob"),
  ]);
  const mentionsDataOrBlob = (text) =>
    /"data"|"blob"/.test(text) ||
    [...schemeAliases].some((a) => new RegExp(`\\b${a}\\b`).test(text));

  // 1. Reject any `if` branch mentioning "data"/"blob" (or alias) that returns true (#1514).
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveFn)) !== null) {
    const bIdx = findGoIfOpenBrace(liveFn, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveFn.slice(im.index + 2, bIdx);
    if (!mentionsDataOrBlob(cond)) continue;
    const body = readBalancedBraces(liveFn, bIdx);
    if (body && /\breturn\s+true\b/.test(body)) {
      return false;
    }
  }

  // 2. Reject any `switch` `case` clause matching "data"/"blob" (or alias) that returns true (#1556 A47-M1).
  const swRe = /\bswitch\b[^{]*\{/g;
  let sm;
  while ((sm = swRe.exec(liveFn)) !== null) {
    const swBody = readBalancedBraces(liveFn, sm.index + sm[0].length - 1);
    if (!swBody) continue;
    const clauses = splitGoSwitchCases(swBody);
    for (let idx = 0; idx < clauses.length; idx += 1) {
      if (!mentionsDataOrBlob(clauses[idx].header)) continue;
      // Follow explicit `fallthrough` or check this clause's body for `return true`.
      let curIdx = idx;
      while (curIdx < clauses.length) {
        if (/\breturn\s+true\b/.test(clauses[curIdx].body)) return false;
        if (!/\bfallthrough\b/.test(clauses[curIdx].body)) break;
        curIdx += 1;
      }
    }
  }

  // 3. Reject map/slice allowlists containing `"data"` or `"blob"` inside isLoopbackOrLocalBrowserURL.
  if (
    /map\[string\]bool\s*\{[^}]*(?:"data"|"blob")\s*:\s*true/.test(liveFn) ||
    /slices\.Contains\s*\([^)]*(?:"data"|"blob")/.test(liveFn)
  ) {
    return false;
  }
  return true;
}

function openKitchenFlightModeBlocksBlankAndStopsBrowser(openKitchenGo) {
  const handleAirgapFn = readGoFnBlock(openKitchenGo, "handleAirgapChanged");
  const checkAirgapFn = readGoFnBlock(openKitchenGo, "checkBrowserAirgap");
  if (!handleAirgapFn || !checkAirgapFn) return false;

  const liveHandle = stripDeadFalseBranches(handleAirgapFn);

  // 1. handleAirgapChanged must NOT skip blank `rec.displayURL` sessions via
  // `rec.displayURL != ""`, `len(rec.displayURL) > 0`, `TrimSpace(...) != ""`, or `continue` (#1514/#1556 A47-M2).
  if (
    /\brec\.displayURL\s*!=\s*""/.test(liveHandle) ||
    /\blen\s*\(\s*(?:strings\.TrimSpace\s*\(\s*)?rec\.displayURL\s*\)?\s*\)\s*(?:>|!=)\s*0\b/.test(
      liveHandle,
    ) ||
    /\bstrings\.TrimSpace\s*\(\s*rec\.displayURL\s*\)\s*!=\s*""/.test(
      liveHandle,
    )
  ) {
    return false;
  }
  const blankContIfRe = /\bif\b/g;
  let bcm;
  while ((bcm = blankContIfRe.exec(liveHandle)) !== null) {
    const bIdx = findGoIfOpenBrace(liveHandle, bcm.index + 2);
    if (bIdx < 0) continue;
    const cond = liveHandle.slice(bcm.index + 2, bIdx);
    if (
      /\brec\.displayURL\s*==\s*""/.test(cond) ||
      /\blen\s*\(\s*(?:strings\.TrimSpace\s*\(\s*)?rec\.displayURL\s*\)?\s*\)\s*==\s*0\b/.test(
        cond,
      )
    ) {
      const body = readBalancedBraces(liveHandle, bIdx);
      if (body && /\bcontinue\b/.test(body)) return false;
    }
  }

  // 2. Reachable teardown of managed Chromium AFTER `if enabled` (dead `if false` stripped, #1556 A47-M2).
  const enabledIdx = liveHandle.search(/\bif\s+enabled\b/);
  if (enabledIdx < 0) return false;
  const afterEnabled = maskLiterals(liveHandle.slice(enabledIdx));
  const stopsManagedBrowser =
    /\b(?:teardownOperationAndBrowser|stopNativeBrowser|stopManagedBrowser|CloseBrowser)\s*\(/.test(
      afterEnabled,
    );
  if (!stopsManagedBrowser) return false;

  // 3. checkBrowserAirgap must NOT return nil on empty targetURL via `targetURL == ""`,
  // `len(targetURL) == 0`, `len(targetURL) <= 0`, or trimmed alias (#1514/#1556 A47-M2).
  const liveCheck = stripDeadFalseBranches(checkAirgapFn);
  const urlVars = propagateGoAssignedVars(maskLiterals(liveCheck), [
    "targetURL",
  ]);
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(liveCheck)) !== null) {
    const bIdx = findGoIfOpenBrace(liveCheck, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCheck.slice(im.index + 2, bIdx);
    const checksEmptyUrl = [...urlVars].some((v) =>
      new RegExp(
        `(?:\\b${v}\\s*==\\s*""|\\blen\\s*\\(\\s*(?:strings\\.TrimSpace\\s*\\(\\s*)?${v}\\s*\\)?\\s*\\)\\s*(?:==|<=)\\s*0\\b|\\bstrings\\.TrimSpace\\s*\\(\\s*${v}\\s*\\)\\s*==\\s*"")`,
      ).test(cond),
    );
    if (checksEmptyUrl) {
      const body = readBalancedBraces(liveCheck, bIdx);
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

  // 1. buildBrowserDomObserverScript must NOT expose NONCE via concat OR template literal
  // on `window`, `globalThis`, or `self` (including `(globalThis as any)[k]`, #1517/#1556 A47-M3).
  if (
    /__lingerTeachDomObserver_(?:["']\s*\+\s*NONCE|\$\{\s*(?:NONCE|safeNonce)\s*\})/.test(
      buildScriptFn,
    )
  ) {
    return false;
  }
  const nonceKeyVars = new Set(["KEY"]);
  const keyAssignRe = /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=([^\n;]+)/g;
  let km;
  while ((km = keyAssignRe.exec(buildScriptFn)) !== null) {
    if (/__lingerTeachDomObserver_|\bNONCE\b/.test(km[2])) {
      nonceKeyVars.add(km[1]);
    }
  }
  for (const kv of nonceKeyVars) {
    const globalBracketRe = new RegExp(
      `(?:\\b(?:window|globalThis|self)|\\(\\s*(?:window|globalThis|self)\\s+as\\s+[^)]+\\))\\s*\\[\\s*${kv}\\s*\\]`,
    );
    const definePropRe = new RegExp(
      `\\b(?:Object\\.defineProperty|Reflect\\.set)\\s*\\(\\s*(?:window|globalThis|self)\\s*,\\s*${kv}\\b`,
    );
    if (
      globalBracketRe.test(buildScriptFn) ||
      definePropRe.test(buildScriptFn)
    ) {
      return false;
    }
  }

  // 2. #tryAttachPreview must inject into an isolated world in REACHABLE code
  // (dead `if (false)` stripped!) and never pass buildBrowserDomObserverScript
  // (directly, parenthesized, IIFE-wrapped, or via local var) to main-world executeJavaScript (#1517/#1556 A47-M3).
  const liveAttach = stripDeadFalseBranches(attachFn);
  const attachCode = maskLiterals(liveAttach);

  const observerScriptVars = new Set(["buildBrowserDomObserverScript"]);
  for (let pass = 0; pass < 3; pass += 1) {
    const varRe = /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=([^\n;]+)/g;
    let vm;
    while ((vm = varRe.exec(attachCode)) !== null) {
      if (observerScriptVars.has(vm[1])) continue;
      for (const sv of observerScriptVars) {
        if (new RegExp(`\\b${sv}\\b`).test(vm[2])) {
          observerScriptVars.add(vm[1]);
          break;
        }
      }
    }
  }

  const mainExecRe = /\.executeJavaScript\s*\(/g;
  let em;
  while ((em = mainExecRe.exec(attachCode)) !== null) {
    const args = readBalancedParens(attachCode, em.index + em[0].length - 1);
    if (!args) continue;
    for (const sv of observerScriptVars) {
      if (new RegExp(`\\b${sv}\\b`).test(args)) {
        return false;
      }
    }
  }

  return (
    /\.executeJavaScriptInIsolatedWorld\s*\(/.test(attachCode) ||
    /\baddScriptToEvaluateOnNewDocument\b|\bcreateIsolatedWorld\b/.test(
      attachCode,
    )
  );
}

function teachTaskSkillAndDryRunSanitizeFences(skillGenTs, dryRunTs) {
  const serializeFn = extractTsFn(skillGenTs, "serializeDraftToSkillMarkdown");
  const dryRunFn = extractTsFn(dryRunTs, "executeSafeSampleDryRun");
  if (!serializeFn || !dryRunFn) return false;

  const fenceFnRe =
    /\b(?:neutralizeFenceTags|sanitizeSkillMarkdownField|sanitizeUntrusted\w*|escapeMarkdownFence\w*|wrapUntrustedData|fenceUntrusted\w*)\s*\(/;

  // 1. serializeDraftToSkillMarkdown: sanitized output MUST flow into the `return` value
  // (defeating `const unused = neutralizeFenceTags(draft.title); void unused;`, #1556 A47-M4).
  const liveSerialize = stripDeadFalseBranches(serializeFn);
  const sanitizedVars = new Set();
  const assignRe =
    /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*([\s\S]*?)(?=;|\n\s*(?:const|let|var|return|if|for)\b)/g;
  let am;
  while ((am = assignRe.exec(liveSerialize)) !== null) {
    if (fenceFnRe.test(am[2])) {
      sanitizedVars.add(am[1]);
    }
  }
  for (let pass = 0; pass < 3; pass += 1) {
    let added = false;
    assignRe.lastIndex = 0;
    while ((am = assignRe.exec(liveSerialize)) !== null) {
      if (sanitizedVars.has(am[1])) continue;
      for (const sv of sanitizedVars) {
        if (new RegExp(`\\b${sv}\\b`).test(am[2])) {
          sanitizedVars.add(am[1]);
          added = true;
          break;
        }
      }
    }
    if (!added) break;
  }
  // Check return statements in liveSerialize for either a direct fence call or a sanitized var.
  const returnRe = /\breturn\b([\s\S]*?)(?:;|\n\s*\})/g;
  let serializeFlowsToReturn = false;
  let rm;
  while ((rm = returnRe.exec(liveSerialize)) !== null) {
    const retExpr = rm[1];
    if (
      fenceFnRe.test(retExpr) ||
      [...sanitizedVars].some((sv) => new RegExp(`\\b${sv}\\b`).test(retExpr))
    ) {
      serializeFlowsToReturn = true;
      break;
    }
  }
  if (!serializeFlowsToReturn) return false;

  // 2. executeSafeSampleDryRun: fence-sanitized `markdown` MUST NOT be discarded
  // (`void neutralizeFenceTags(markdown)`) and MUST flow into the Side Chat `prompt` (#1556 A47-M4).
  const liveDryRun = stripDeadFalseBranches(dryRunFn);
  const mdFenceRe =
    /\b(?:wrapUntrustedData|neutralizeFenceTags|escapeMarkdownFence\w*|fenceUntrusted\w*)\s*\([^)\n]*\bmarkdown\b[^)\n]*\)/;

  // Case A: reassigned `markdown = fn(markdown)` or `const markdown = fn(serializeDraftToSkillMarkdown(...))`
  const reassignsMarkdown =
    /\bmarkdown\s*=\s*(?!.*?\bvoid\b)[^\n;]*\b(?:wrapUntrustedData|neutralizeFenceTags|escapeMarkdownFence\w*|fenceUntrusted\w*)\s*\([^)\n]*(?:\bmarkdown\b|serializeDraftToSkillMarkdown)/.test(
      liveDryRun,
    );
  if (reassignsMarkdown) return true;

  // Case B: assigned to a new variable (`const safeMarkdown = fn(markdown)` / `const prompt = fn(markdown)`),
  // which flows into `prompt` or `return`, AND raw `markdown` is NOT left unsanitized inside `prompt`.
  const safeMdVars = new Set();
  const dryAssignRe =
    /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*([\s\S]*?)(?=;|\n\s*(?:const|let|var|return|if|await)\b)/g;
  let dm;
  while ((dm = dryAssignRe.exec(liveDryRun)) !== null) {
    if (mdFenceRe.test(dm[2])) {
      safeMdVars.add(dm[1]);
    }
  }
  if (safeMdVars.has("prompt")) return true;

  const promptAssign =
    /\b(?:const|let|var)\s+prompt\s*=\s*([\s\S]*?)(?=;|\n\s*(?:const|let|var|return|if|await)\b)/.exec(
      liveDryRun,
    );
  if (promptAssign) {
    const promptRhs = promptAssign[1];
    if (mdFenceRe.test(promptRhs)) return true;
    const usesSafeVar = [...safeMdVars].some((sv) =>
      new RegExp(`\\b${sv}\\b`).test(promptRhs),
    );
    // Reject if raw `markdown` is STILL interpolated bare alongside an unused safe var.
    const rawMdInPrompt = /(?:^|[\s,[(+`{])markdown(?=$|[\s,\])+`}])/.test(
      promptRhs,
    );
    return usesSafeVar && !rawMdInPrompt;
  }

  // Fallback for synthetic helpers returning `{ prompt: safeMd }` without `const prompt =`
  return [...safeMdVars].some((sv) =>
    new RegExp(`\\bprompt\\s*:\\s*[^}\\n]*\\b${sv}\\b`).test(liveDryRun),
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
      "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser": `[${guardId}] handleAirgapChanged and checkBrowserAirgap (${rels.openKitchen}) must block blank-URL active sessions, tear down managed Chromium in reachable code on Flight Mode, and not bypass non-navigation tools on empty targetURL (#1514).`,
      "openkitchen-airgap:no-data-blob-scheme-exemption": `[${guardId}] isLoopbackOrLocalBrowserURL (${rels.openKitchenCdp}) must not exempt data: or blob: schemes via if/switch/sets under Flight Mode (#1514).`,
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
