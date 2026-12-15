#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for Credential Vault & Protected Routines P0 boundaries
// (hardened with shared wave4-static-analysis-helpers against dead-branch, alias, and discarded-call spoofs):
// - Guard 50 (Zero-Debt, locking #1543 + #1544 + #1545 + #1546):
//   * Live top-level page URL querying (no cached op.pages.current() or aliases/console spoof),
//     checked airgap/Open-Kitchen stop guards before vault decryption, and structured unfenced
//     `### Page` section parsing (#1543)
//   * Fill-Not-Reveal SecretScrubber HTML-escaped JSON (\u0026/\u003c/\u003e) & %20
//     variants fed into add(...), ScrubJSONBytes JSON value scrubbing, plus live
//     `<input type="password">` DOM verification before fill (#1544)
//   * HTTPS-only non-loopback enforcement across Daemon & TeamHub (returning non-nil err),
//     ExpectedPageURL verification, strict per-Agent browser session isolation, and TOTP fail-closed (#1545)
//   * Keychain-only production default (no hardcoded/aliased/constant-true AllowPrivateFSFallback),
//     ClearAll fallback-key removal + memory wipe, Desktop fail-closed unlock, & 423 VAULT_LOCKED retry (#1546)
// - Guard 51 (Monotonic Subset, tracking #1548 + #1549 + #1463):
//   * EventUpgradeSuggestion cross-human owner isolation (no humans[0] fallback in
//     resolveAdvisorOwnerActorID) and ExternalNonOwner suggestion suppression (#1548)
//   * High-trust protected Routine authz across QuietWhenUnchanged / FailLoudOnMissingSource,
//     error-checked Apply/Dismiss/RollbackEventUpgrade guards, stale rollback cadence clearing, &
//     non-hardcoded `enabled = true` on rollback (#1549)
//   * Web Herdr Core non-vacuous null-terminal filtering in workbench / filterTerminals (#1463)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as readGoFn,
  stripGoSourceComments as stripGoComments,
} from "./security-boundary-ratchet.mjs";
import {
  collectCalledGoHelperBodies,
  collectGoDirectAliases,
  escapeRegex,
  findGoIfOpenBrace,
  goStringLiteralPattern,
  hasRealNonNullFilterCall,
  isAlwaysFalseExpr,
  isAlwaysTrueExpr,
  propagateGoAssignedVars,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  evaluateMonotonicGaps as evaluateMonotonic,
  readBalancedBraces as scanBalancedBraces,
  readTsMethodBlock as readTsMethod,
  stripCStyleComments as stripTsComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as extractGoSwitchCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as readTsBlockWave5 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskStrings } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadEffectiveBaseline(baseline) {
  if (baseline && typeof baseline === "object") return baseline;
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function loadFilesForGuard(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    if (rel.endsWith(".go")) loaded[k] = stripGoComments(raw);
    else if (rel.endsWith(".sql")) loaded[k] = raw;
    else loaded[k] = stripTsComments(raw);
  }
  return { missing, loaded };
}

function hasGoRejectingReturnIf(code, condPred, bodyPred = null) {
  const live = stripDeadFalseBranches(code);
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(live)) !== null) {
    const bIdx = findGoIfOpenBrace(live, m.index + 2);
    if (bIdx < 0) continue;
    const cond = live.slice(m.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = scanBalancedBraces(live, bIdx);
    if (!body) continue;
    if (condPred(cond) && /\breturn\b/.test(body)) {
      if (!bodyPred || bodyPred(body)) return true;
    }
  }
  return false;
}

// Verifies a Go function call returning an error (`err := fn(...)` or `if err := fn(...); err != nil { return ... }`)
// actually checks the returned error and returns on failure without discarding or reassigning `err` first.
export function hasCheckedGoErrorCall(liveCode, fnName) {
  const esc = escapeRegex(fnName);
  // Pattern 1: inline `if ..., err := ...fnName(...); err != nil { ... return ... }`
  const inlineIfRe = new RegExp(
    `\\bif\\s+(?:[A-Za-z_]\\w*\\s*,\\s*)*([A-Za-z_]\\w*)\\s*:?=\\s*[^;\\n{]*\\b${esc}\\s*\\(`,
    "g",
  );
  let im;
  while ((im = inlineIfRe.exec(liveCode)) !== null) {
    const errVar = im[1];
    if (errVar === "_") continue;
    const bIdx = findGoIfOpenBrace(liveCode, im.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(im.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = scanBalancedBraces(liveCode, bIdx);
    if (
      body &&
      new RegExp(`\\b${escapeRegex(errVar)}\\s*!=\\s*nil\\b`).test(cond) &&
      /\breturn\b/.test(body)
    ) {
      return true;
    }
  }

  // Pattern 2: `..., err := ...fnName(...)` followed by `if err != nil { ... return ... }`
  // with NO intervening discard (`_ = err`) or reassignment (`..., err := ...` / `err = ...`).
  const assignRe = new RegExp(
    `(?:^|[\\n;{])[ \\t]*(?!if\\b)(?:[A-Za-z_]\\w*\\s*,\\s*)*([A-Za-z_]\\w*)\\s*:?=\\s*[^\\n;{}]*\\b${esc}\\s*\\(`,
    "gm",
  );
  let am;
  while ((am = assignRe.exec(liveCode)) !== null) {
    const errVar = am[1];
    if (errVar === "_") continue;
    const openParenIdx = am.index + am[0].length - 1;
    const parens = readBalancedParens(liveCode, openParenIdx);
    const callEndIdx = parens
      ? openParenIdx + parens.length
      : am.index + am[0].length;
    const after = liveCode.slice(callEndIdx, callEndIdx + 600);
    const escErr = escapeRegex(errVar);
    const errCheckRe = new RegExp(`\\b${escErr}\\s*!=\\s*nil\\b`);
    const reassignRe = new RegExp(
      `(?:^|[\\n;{])[ \\t]*(?:[A-Za-z_]\\w*\\s*,\\s*)*${escErr}\\s*:?=`,
      "m",
    );
    const discardRe = new RegExp(`\\b_\\s*=\\s*${escErr}\\b`);

    const ifRe = /\bif\b/g;
    let fm;
    while ((fm = ifRe.exec(after)) !== null) {
      const bIdx = findGoIfOpenBrace(after, fm.index + 2);
      if (bIdx < 0) continue;
      const cond = after.slice(fm.index + 2, bIdx);
      if (isAlwaysFalseExpr(cond) || !errCheckRe.test(cond)) continue;
      const body = scanBalancedBraces(after, bIdx);
      if (!body || !/\breturn\b/.test(body)) continue;
      const between = after.slice(0, fm.index);
      if (!reassignRe.test(between) && !discardRe.test(between)) {
        return true;
      }
      break;
    }
  }
  return false;
}

function verifyVaultLiveUrlAndAirgapInvariants(
  managerGo,
  evidenceGo,
  credVaultGo,
) {
  const violations = [];

  // 1. manager.go browserCall must check refuseBrowserOnChromeSite (not discarded) BEFORE runOpenKitchenBrowserCall
  // and must never short-circuit to handleVaultTool/vaultFillCall directly OR via same-file helper (#1543/#1613 G50-M1).
  const browserCallFn = readGoFn(managerGo, "browserCall");
  if (!browserCallFn) {
    violations.push(
      "Missing browserCall in apps/computer/local-daemon/internal/linger/localtools/manager.go (#1543).",
    );
  } else {
    const liveCall = stripDeadFalseBranches(maskStrings(browserCallFn));
    const openKitchenIdx = liveCall.search(/\brunOpenKitchenBrowserCall\s*\(/);
    const preOpenKitchen =
      openKitchenIdx >= 0 ? liveCall.slice(0, openKitchenIdx) : liveCall;
    const preHelpers = collectCalledGoHelperBodies(managerGo, preOpenKitchen)
      .map((h) => maskStrings(h.body))
      .join("\n");
    if (
      openKitchenIdx < 0 ||
      /\b(?:handleVaultTool|vaultFillCall)\s*\(/.test(
        `${preOpenKitchen}\n${preHelpers}`,
      ) ||
      !hasCheckedGoErrorCall(preOpenKitchen, "refuseBrowserOnChromeSite")
    ) {
      violations.push(
        "manager.go browserCall must route vault_fill through error-checked refuseBrowserOnChromeSite and runOpenKitchenBrowserCall rather than short-circuiting before Open Kitchen / Air-Gap guards (#1543).",
      );
    }
  }

  // 2. evidence.go must exclude browser_console_messages, browser_network_requests, browser_evaluate,
  // and browser_run_code (never returning true) and enforce inFence skip BEFORE `### Page` (#1543/#1613 G50-M2/M3).
  const isPageToolFn = readGoFn(evidenceGo, "isPageStateBrowserTool");
  const extractPageFn = readGoFn(evidenceGo, "extractStructuredPageSection");
  let pageStateHardened = false;
  if (isPageToolFn && extractPageFn) {
    const liveToolFn = stripDeadFalseBranches(isPageToolFn).replace(
      /,\s*\n\s*/g,
      ", ",
    );
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveToolFn);
    let rejectsUntrustedTools = false;
    if (swMatch) {
      const swBody = scanBalancedBraces(
        liveToolFn,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractGoSwitchCases(swBody);
        const blockedTools = [
          "browser_console_messages",
          "browser_network_requests",
          "browser_evaluate",
          "browser_run_code",
        ];
        const falseHeaders = clauses
          .filter((c) => /\breturn\s+false\b/.test(c.body))
          .map((c) => c.header)
          .join("\n");
        const trueHeaders = clauses
          .filter((c) => /\breturn\s+true\b/.test(c.body))
          .map((c) => c.header)
          .join("\n");
        rejectsUntrustedTools = blockedTools.every((tool) => {
          const lit = new RegExp(goStringLiteralPattern(tool));
          return lit.test(falseHeaders) && !lit.test(trueHeaders);
        });
      }
    }
    const liveExtract = stripDeadFalseBranches(extractPageFn);
    const pageLitRe = new RegExp(goStringLiteralPattern("### Page"));
    let fenceToggleIdx = -1;
    let inFenceSkipIdx = -1;
    let pageCollectIdx = -1;
    let combinedUnfencedPage = false;
    const extIfRe = /\bif\b/g;
    let eim;
    while ((eim = extIfRe.exec(liveExtract)) !== null) {
      const bIdx = findGoIfOpenBrace(liveExtract, eim.index + 2);
      if (bIdx < 0) continue;
      const cond = liveExtract.slice(eim.index + 2, bIdx);
      if (isAlwaysFalseExpr(cond)) continue;
      const body = scanBalancedBraces(liveExtract, bIdx);
      if (!body) continue;
      if (
        fenceToggleIdx < 0 &&
        /```/.test(cond) &&
        /\binFence\s*=\s*!\s*inFence\b/.test(body)
      ) {
        fenceToggleIdx = eim.index;
      }
      if (
        inFenceSkipIdx < 0 &&
        /\binFence\b/.test(cond) &&
        !/!\s*inFence\b/.test(cond) &&
        /\bcontinue\b/.test(body)
      ) {
        inFenceSkipIdx = eim.index;
      }
      if (
        pageLitRe.test(cond) &&
        /\b(?:collecting\s*=\s*true|return)\b/.test(body)
      ) {
        if (pageCollectIdx < 0) pageCollectIdx = eim.index;
        if (/!\s*inFence\b/.test(cond)) combinedUnfencedPage = true;
      }
    }
    pageStateHardened =
      rejectsUntrustedTools &&
      fenceToggleIdx >= 0 &&
      pageCollectIdx > fenceToggleIdx &&
      (combinedUnfencedPage ||
        (inFenceSkipIdx >= 0 && inFenceSkipIdx < pageCollectIdx));
  }
  if (!pageStateHardened) {
    violations.push(
      'evidence.go must keep isPageStateBrowserTool rejecting "browser_console_messages"/"browser_network_requests"/"browser_evaluate"/"browser_run_code" and extractStructuredPageSection enforcing inFence BEFORE "### Page" (#1543/#1613).',
    );
  }

  // 3. vaultFillCall & resolveVaultPlaceholders must never read cached op.pages.current() (including aliases),
  // must run error-checked guards BEFORE ResolveForFill, and must pass the bound liveURL variable into
  // checkBrowserAirgapTarget AND ResolveForFill (#1543/#1544/#1613 G50-M4).
  for (const fnName of ["vaultFillCall", "resolveVaultPlaceholders"]) {
    const fn = readGoFn(credVaultGo, fnName);
    if (!fn) {
      violations.push(
        `Missing ${fnName} in apps/computer/local-daemon/internal/linger/localtools/credential_vault.go (#1543/#1544).`,
      );
      continue;
    }
    const liveFn = stripDeadFalseBranches(maskStrings(fn));
    const opAliases = collectGoDirectAliases(liveFn, ["op"]);
    const pageSeeds = [...opAliases].map((o) => `${o}.pages`);
    const pageAliases = collectGoDirectAliases(liveFn, pageSeeds);
    const usesCachedPages = [...pageAliases].some((p) =>
      new RegExp(`\\b${escapeRegex(p)}\\.current\\s*\\(`).test(liveFn),
    );
    if (usesCachedPages) {
      violations.push(
        `${fnName} must never trust cached op.pages.current() (directly or via alias) for vault domain binding (#1543).`,
      );
      continue;
    }
    const resolveMatch = /\.ResolveForFill\s*\(/.exec(liveFn);
    if (!resolveMatch) {
      violations.push(`${fnName} must invoke ResolveForFill (#1543).`);
      continue;
    }
    const resolveIdx = resolveMatch.index;
    const preResolve = liveFn.slice(0, resolveIdx);
    const liveUrlMatch =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*[^\n;{}]*\bqueryLiveBrowserURL\s*\(/m.exec(
        preResolve,
      );
    let liveUrlFlowsToAirgapAndResolve = false;
    if (liveUrlMatch) {
      const liveUrlAliases = collectGoDirectAliases(liveFn, [liveUrlMatch[1]]);
      const airgapCall = /\bcheckBrowserAirgapTarget\s*\(/.exec(preResolve);
      const airgapArgs = airgapCall
        ? readBalancedParens(
            preResolve,
            airgapCall.index + airgapCall[0].length - 1,
          )
        : null;
      const resolveArgs = readBalancedParens(
        liveFn,
        resolveIdx + resolveMatch[0].length - 1,
      );
      const resolveArgList = resolveArgs
        ? splitTopLevelOp(resolveArgs.slice(1, -1), ",").map((a) => a.trim())
        : [];
      const airgapUsesLive =
        Boolean(airgapArgs) &&
        [...liveUrlAliases].some((v) =>
          new RegExp(`\\b${escapeRegex(v)}\\b`).test(airgapArgs),
        );
      const resolveUrlArg = resolveArgList[1] ?? resolveArgList[0] ?? "";
      const resolveUsesLive = [...liveUrlAliases].some(
        (v) => unwrapOuterParens(resolveUrlArg) === v,
      );
      liveUrlFlowsToAirgapAndResolve = airgapUsesLive && resolveUsesLive;
    }
    const hasGuards =
      liveUrlFlowsToAirgapAndResolve &&
      hasCheckedGoErrorCall(preResolve, "enforceVaultBrowserGuards") &&
      hasCheckedGoErrorCall(preResolve, "queryLiveBrowserURL") &&
      hasCheckedGoErrorCall(preResolve, "checkBrowserAirgapTarget") &&
      hasCheckedGoErrorCall(preResolve, "verifyPasswordInputViaCaller");
    if (!hasGuards) {
      violations.push(
        `${fnName} must run error-checked enforceVaultBrowserGuards, queryLiveBrowserURL, checkBrowserAirgapTarget(liveURL), and verifyPasswordInputViaCaller and pass liveURL into ResolveForFill (#1543/#1544/#1613).`,
      );
    }
  }

  // 4. requiresPasswordInputDOM and isTOTPField must NOT be stubbed to return false (#1613 G50-M6/M11).
  const reqPwFn = readGoFn(credVaultGo, "requiresPasswordInputDOM");
  let pwHelperValid = false;
  if (reqPwFn) {
    const livePw = stripDeadFalseBranches(reqPwFn);
    const swMatch = /\bswitch\b[^{]*\{/.exec(livePw);
    if (swMatch) {
      const swBody = scanBalancedBraces(
        livePw,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const trueHeaders = extractGoSwitchCases(swBody)
          .filter((c) =>
            /\breturn\s+true\b/.test(stripDeadFalseBranches(c.body)),
          )
          .map((c) => c.header)
          .join("\n");
        pwHelperValid = ["password", "secret", "passphrase", "pin"].every((k) =>
          new RegExp(goStringLiteralPattern(k)).test(trueHeaders),
        );
      }
    } else {
      pwHelperValid =
        new RegExp(goStringLiteralPattern("password")).test(livePw) &&
        /\breturn\s+true\b/.test(livePw);
    }
  }
  const totpFn = readGoFn(credVaultGo, "isTOTPField");
  let totpHelperValid = false;
  if (totpFn) {
    const liveTotp = stripDeadFalseBranches(totpFn);
    const totpLit = goStringLiteralPattern("totp");
    const retMatches = [...liveTotp.matchAll(/\breturn\s+([^\n;{}]+)/g)];
    totpHelperValid =
      retMatches.some((rm) =>
        splitTopLevelOp(unwrapOuterParens(rm[1]), "||").some(
          (d) =>
            !isAlwaysFalseExpr(d) && new RegExp(`==\\s*${totpLit}`).test(d),
        ),
      ) ||
      hasGoRejectingReturnIf(
        liveTotp,
        (c) => new RegExp(totpLit).test(c),
        (b) => /\breturn\s+true\b/.test(b),
      );
  }
  if (!pwHelperValid || !totpHelperValid) {
    violations.push(
      'credential_vault.go must keep non-stub requiresPasswordInputDOM (matching password/secret/passphrase/pin) and isTOTPField (matching "totp") (#1544/#1545/#1613).',
    );
  }

  return violations;
}

function verifyScrubberAndHttpsAndSecureFormInvariants(
  memoryGo,
  domainGo,
  secureFormGo,
  credVaultGo,
) {
  const violations = [];

  // 1. collectScrubVariants must feed HTML-escaped JSON AND %20/PathEscape/jsEncodeURIComponent into add(...),
  // jsonStringInner must not neutralize SetEscapeHTML, and ScrubJSONBytes must decode + scrub JSON values (#1544).
  const collectFn = readGoFn(memoryGo, "collectScrubVariants");
  const jsonInnerFn = readGoFn(memoryGo, "jsonStringInner");
  const scrubJsonFn = readGoFn(memoryGo, "ScrubJSONBytes");
  let scrubberHardened = false;
  if (collectFn && jsonInnerFn && scrubJsonFn) {
    const liveInner = stripDeadFalseBranches(jsonInnerFn);
    const escCall = /\bSetEscapeHTML\s*\(([^)\n]+)\)/.exec(liveInner);
    const escapeHtmlActive =
      Boolean(escCall) && !isAlwaysFalseExpr(escCall[1].trim());

    const liveCollect = stripDeadFalseBranches(collectFn);
    const addsHtmlJson =
      /\badd\s*\(\s*jsonStringInner\s*\([^,)]+,\s*true\s*\)\s*\)/.test(
        liveCollect,
      );
    const addsPercent20 =
      /\badd\s*\([^)\n]*(?:\burl\.PathEscape\s*\(|\bjsEncodeURIComponent\s*\(|"%20")/.test(
        liveCollect,
      );

    const liveScrubJson = stripDeadFalseBranches(scrubJsonFn);
    const scrubBind =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)?\s*:?=\s*[^\n;{}]*\bscrubJSONValue\s*\(/m.exec(
        liveScrubJson,
      );
    let decodesAndScrubsJson = false;
    if (scrubBind && /\bjson\.Unmarshal\s*\(/.test(liveScrubJson)) {
      const sv = escapeRegex(scrubBind[1]);
      const afterScrub = liveScrubJson.slice(scrubBind.index);
      const encodesScrubbed = new RegExp(
        `\\b(?:enc\\.Encode|json\\.Marshal(?:Indent)?)\\s*\\(\\s*${sv}\\b`,
      ).test(afterScrub);
      const finalReturn = /\breturn\s+([^\n{}]+)\s*\}\s*$/.exec(liveScrubJson);
      const returnsRawAtEnd =
        !finalReturn ||
        /^(?:nil|raw|\w+\.ScrubBytes\s*\(\s*raw\s*\))$/.test(
          finalReturn[1].trim(),
        );
      decodesAndScrubsJson = encodesScrubbed && !returnsRawAtEnd;
    }

    scrubberHardened =
      escapeHtmlActive && addsHtmlJson && addsPercent20 && decodesAndScrubsJson;
  }
  if (!scrubberHardened) {
    violations.push(
      "credentialvault/memory.go must keep collectScrubVariants feeding HTML-escaped JSON (active SetEscapeHTML) + %20/PathEscape/jsEncodeURIComponent into add(...) and ScrubJSONBytes decoding + scrubbing JSON values (#1544).",
    );
  }

  // 2. Both ExtractVerifiedHost (Daemon) and normalizeSecureFormOrigin (TeamHub) must reject plaintext http:// on non-loopback hosts with non-nil error (#1545).
  const httpLit = goStringLiteralPattern("http");
  const nonNilErrReturn = (body) => !/\breturn\s+[^,\n]+,\s*nil\b/.test(body);

  const extractHostFn = readGoFn(domainGo, "ExtractVerifiedHost");
  const daemonRejectsHttp =
    Boolean(extractHostFn) &&
    hasGoRejectingReturnIf(
      extractHostFn,
      (cond) =>
        new RegExp(`\\bscheme\\s*==\\s*${httpLit}`).test(cond) &&
        /(?:!=\s*"localhost"|!isLoopback|!\s*[A-Za-z_]\w*Loopback)/.test(cond),
      nonNilErrReturn,
    );
  if (!daemonRejectsHttp) {
    violations.push(
      'credentialvault/domain.go ExtractVerifiedHost must reject plaintext "http" scheme on non-loopback hosts with a non-nil error (#1545).',
    );
  }

  const normOriginFn = readGoFn(secureFormGo, "normalizeSecureFormOrigin");
  const teamHubRejectsHttp =
    Boolean(normOriginFn) &&
    hasGoRejectingReturnIf(
      normOriginFn,
      (cond) =>
        new RegExp(`\\bscheme\\s*==\\s*${httpLit}`).test(cond) &&
        /(?:!\s*isLoopbackSecureFormHost|!=\s*"localhost"|!isLoopback)/.test(
          cond,
        ),
      nonNilErrReturn,
    );
  if (!teamHubRejectsHttp) {
    violations.push(
      'typedcard/decision_secure_form.go normalizeSecureFormOrigin must reject plaintext "http" scheme on non-loopback hosts with a non-nil error (#1545).',
    );
  }

  // 3. ExecuteSecureFormFill must reject on failed MatchExpectedPageURL, error-check verifyPasswordInputViaCaller,
  // and fail closed on invalid ParseTOTPInput (#1544/#1545).
  const execFillFn = readGoFn(credVaultGo, "ExecuteSecureFormFill");
  if (!execFillFn) {
    violations.push(
      "Missing ExecuteSecureFormFill in credential_vault.go (#1545).",
    );
  } else {
    const liveExec = stripDeadFalseBranches(maskStrings(execFillFn));
    const checksExpectedUrl = hasGoRejectingReturnIf(liveExec, (cond) =>
      /\bMatchExpectedPageURL\s*\(/.test(cond),
    );
    const checksPwDom = hasCheckedGoErrorCall(
      liveExec,
      "verifyPasswordInputViaCaller",
    );
    const totpParseIdx = liveExec.search(/\bParseTOTPInput\s*\(/);
    let totpFailsClosed = false;
    if (totpParseIdx >= 0) {
      const afterParse = liveExec.slice(totpParseIdx, totpParseIdx + 450);
      totpFailsClosed = hasGoRejectingReturnIf(afterParse, (cond) =>
        /\b(?:pErr|err)\s*!=\s*nil\b/.test(cond),
      );
    }
    if (!checksExpectedUrl || !checksPwDom || !totpFailsClosed) {
      violations.push(
        "ExecuteSecureFormFill must enforce rejecting MatchExpectedPageURL, error-checked verifyPasswordInputViaCaller, and fail-closed error return on invalid ParseTOTPInput (#1544/#1545).",
      );
    }
  }

  // 4. acquireSecureFormBrowserClient must isolate sessions by agentID in reachable `if` guards
  // and MUST NOT fall back to another Agent's session via `else if agentSess == nil` (#1545/#1613 G50-M8).
  const acquireFn = readGoFn(credVaultGo, "acquireSecureFormBrowserClient");
  if (!acquireFn) {
    violations.push(
      "Missing acquireSecureFormBrowserClient in credential_vault.go (#1545).",
    );
  } else {
    const liveAcq = stripDeadFalseBranches(maskStrings(acquireFn));
    let guardsOpAgent = false;
    let guardsSessionAgent = false;
    let hasCrossAgentFallback = false;
    const ifRe = /\bif\b/g;
    let im;
    while ((im = ifRe.exec(liveAcq)) !== null) {
      const bIdx = findGoIfOpenBrace(liveAcq, im.index + 2);
      if (bIdx < 0) continue;
      const cond = liveAcq.slice(im.index + 2, bIdx);
      if (isAlwaysFalseExpr(cond)) continue;
      const body = scanBalancedBraces(liveAcq, bIdx);
      if (!body) continue;
      if (
        /\bagentID\s*!=\s*""\s*&&\s*op\.spec\.AgentID\s*!=\s*agentID\b/.test(
          cond,
        ) &&
        /\b(?:continue|return)\b/.test(body)
      ) {
        guardsOpAgent = true;
      }
      if (/\bs\.agentID\s*==\s*agentID\b/.test(cond)) {
        guardsSessionAgent = true;
        // Reject `if s.agentID == agentID { ... } else if agentSess == nil { agentSess = s }` cross-agent hijack.
        const afterIf = liveAcq.slice(bIdx + body.length).trimStart();
        if (/^else\b/.test(afterIf)) {
          const elseBrace = findGoIfOpenBrace(afterIf, 4);
          const elseBody =
            elseBrace >= 0 ? scanBalancedBraces(afterIf, elseBrace) : "";
          if (elseBody && /\b(?:agentSess|userSess)\s*=\s*s\b/.test(elseBody)) {
            hasCrossAgentFallback = true;
          }
        }
      }
      if (
        /^\s*agentID\s*!=\s*""\s*$/.test(cond) &&
        /\bs\.agentID\s*==\s*agentID\b/.test(body) &&
        !/\bcontinue\b/.test(body)
      ) {
        hasCrossAgentFallback = true;
      }
    }
    if (!guardsOpAgent || !guardsSessionAgent || hasCrossAgentFallback) {
      violations.push(
        "acquireSecureFormBrowserClient must strictly enforce reachable agentID matching with no cross-Agent fallback assignment on active operations or pooled sessions (#1545/#1613).",
      );
    }
  }

  return violations;
}

function isConstantTrueGoExpr(expr) {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  return isAlwaysTrueExpr(trimmed);
}

function isGoExprConstantTrueInFile(expr, liveFileCode) {
  const rhs = expr.trim();
  if (!rhs) return false;
  if (isConstantTrueGoExpr(rhs)) return true;
  if (/^[A-Za-z_]\w*$/.test(rhs)) {
    const trueNames = new Set();
    const declRe =
      /(?:^|[\n;{])[ \t]*(?:(?:const|var)\s+)?([A-Za-z_]\w*)(?:\s+bool)?\s*:?=\s*([^\n;{}]+)/gm;
    let dm;
    while ((dm = declRe.exec(liveFileCode)) !== null) {
      if (isConstantTrueGoExpr(dm[2])) trueNames.add(dm[1]);
    }
    const aliases = collectGoDirectAliases(liveFileCode, [...trueNames]);
    if (aliases.has(rhs)) return true;
  }
  return false;
}

function verifyKeychainOnlyAndClearAllInvariants(
  wiringGo,
  mainGo,
  storeGo,
  desktopVaultTs,
) {
  const violations = [];

  // 1. local_vault_wiring.go AND cmd/linger-computer-daemon/main.go must NEVER set AllowPrivateFSFallback /
  // allowHeadlessVaultFallback to a constant-true value (#1546/#1613 G50-M9).
  const openVaultsFn = readGoFn(wiringGo, "openDaemonVaults");
  const liveWiring = openVaultsFn
    ? stripDeadFalseBranches(maskStrings(openVaultsFn))
    : "";
  const liveFileWiring = stripDeadFalseBranches(maskStrings(wiringGo));
  let hardcodedTrueFallback = false;
  if (liveWiring) {
    const fbFieldMatch = /\bAllowPrivateFSFallback\s*:\s*([^,\n}]+)/.exec(
      liveWiring,
    );
    if (
      fbFieldMatch &&
      isGoExprConstantTrueInFile(fbFieldMatch[1], liveFileWiring)
    ) {
      hardcodedTrueFallback = true;
    }
  }
  const liveMain = stripDeadFalseBranches(maskStrings(mainGo));
  const openCallMatch = /\bopenDaemonVaults\s*\(/.exec(liveMain);
  let mainPassesHardcodedTrue = !openCallMatch;
  if (openCallMatch) {
    const openArgs = readBalancedParens(
      liveMain,
      openCallMatch.index + openCallMatch[0].length - 1,
    );
    const argParts = openArgs
      ? splitTopLevelOp(openArgs.slice(1, -1), ",").map((a) => a.trim())
      : [];
    const fallbackArg = argParts[1] ?? "";
    if (!fallbackArg || isGoExprConstantTrueInFile(fallbackArg, liveMain)) {
      mainPassesHardcodedTrue = true;
    }
  }
  if (!openVaultsFn || hardcodedTrueFallback || mainPassesHardcodedTrue) {
    violations.push(
      "local_vault_wiring.go openDaemonVaults and main.go caller must never hardcode AllowPrivateFSFallback/allowHeadlessVaultFallback to a constant-true value in production (#1546/#1613).",
    );
  }

  // 2. credentialvault/store.go ClearAll must pass fallbackKeyFile into os.Remove and wipe s.masterKey (#1546).
  const clearAllFn = readGoFn(storeGo, "ClearAll");
  const liveClear = clearAllFn
    ? stripDeadFalseBranches(maskStrings(clearAllFn))
    : "";
  let removesFallbackKey = false;
  if (liveClear) {
    const directRemove = /\bos\.Remove\s*\([^)\n]*\bfallbackKeyFile\b/.test(
      liveClear,
    );
    const loopSliceRemove =
      /\bfor\s+[^\n{]*\brange\s+\[\]string\s*\{[^}]*\bfallbackKeyFile\b[^}]*\}\s*\{[\s\S]*?\bos\.Remove\s*\(/.test(
        liveClear,
      );
    const fallbackVars = propagateGoAssignedVars(liveClear, [
      "fallbackKeyFile",
    ]);
    const aliasedRemove = [...fallbackVars].some((v) =>
      new RegExp(`\\bos\\.Remove\\s*\\([^)\\n]*\\b${escapeRegex(v)}\\b`).test(
        liveClear,
      ),
    );
    removesFallbackKey = directRemove || loopSliceRemove || aliasedRemove;
  }
  const clearsFallbackAndMemory =
    Boolean(clearAllFn) &&
    removesFallbackKey &&
    /\bZeroBytes\s*\(\s*s\.masterKey\s*\)/.test(liveClear) &&
    /\bs\.masterKey\s*=\s*nil\b/.test(liveClear);
  if (!clearsFallbackAndMemory) {
    violations.push(
      "credentialvault/store.go ClearAll must remove fallbackKeyFile via os.Remove and zero/nil s.masterKey (#1546).",
    );
  }

  // 3. Desktop credential-vault.ts: #ensureUnlocked fails closed on keyring error (no /credential-vault/status),
  // #requestUnlockedDaemon re-unlocks on 423 VAULT_LOCKED, and clearAll calls clearKey() (#1546).
  const ensureFn = readTsMethod(desktopVaultTs, "#ensureUnlocked");
  const reqUnlockedFn = readTsMethod(desktopVaultTs, "#requestUnlockedDaemon");
  const desktopClearFn = readTsMethod(desktopVaultTs, "clearAll");
  if (!ensureFn || !reqUnlockedFn || !desktopClearFn) {
    violations.push(
      "Missing #ensureUnlocked, #requestUnlockedDaemon, or clearAll in apps/desktop/src/main/credential-vault.ts (#1546).",
    );
  } else {
    const liveEnsure = stripDeadFalseBranches(ensureFn);
    const statusRe = /\/credential-vault\/status/;
    let ensureThrowsOnKeyringFailure = false;
    const ifRe = /\bif\s*\(/g;
    let im;
    while ((im = ifRe.exec(liveEnsure)) !== null) {
      const cond = readBalancedParens(liveEnsure, im.index + im[0].length - 1);
      if (!cond || isAlwaysFalseExpr(cond.slice(1, -1))) continue;
      if (!/!\s*loaded\.ok\s*\|\|\s*!\s*loaded\.key/.test(cond)) continue;
      const tailIdx = im.index + im[0].length - 1 + cond.length;
      const openRel = liveEnsure.slice(tailIdx).indexOf("{");
      if (openRel < 0) continue;
      const body = scanBalancedBraces(liveEnsure, tailIdx + openRel);
      if (body && /\bthrow\s+new\s+Error\b/.test(body)) {
        ensureThrowsOnKeyringFailure = true;
        break;
      }
    }
    if (!ensureThrowsOnKeyringFailure || statusRe.test(liveEnsure)) {
      violations.push(
        "Desktop credential-vault.ts #ensureUnlocked must throw fail-closed when safeStorage/keyring fails and never fall back to /credential-vault/status privatefs (#1546).",
      );
    }

    const liveReq = stripDeadFalseBranches(reqUnlockedFn);
    const unlockMatches = [
      ...liveReq.matchAll(/\bthis\.#ensureUnlocked\s*\(\s*\)/g),
    ];
    const nonVoidUnlocks = unlockMatches.filter(
      (um) =>
        !/\bvoid\s*(?:\(\s*)?$/.test(
          liveReq.slice(Math.max(0, um.index - 16), um.index),
        ),
    );
    // Verify exact polarity of isVaultLockedResponse check (#1546/#1613 G50-M10):
    // Case A: `if (!isVaultLockedResponse(res)) { return res; }` followed by reset & re-unlock.
    // Case B: `if (isVaultLockedResponse(res)) { ... reset & re-unlock ... }` (no early return res).
    let retriesOnLocked = false;
    const reqIfRe = /\bif\s*\(/g;
    let rim;
    while ((rim = reqIfRe.exec(liveReq)) !== null) {
      const cond = readBalancedParens(liveReq, rim.index + rim[0].length - 1);
      if (!cond || isAlwaysFalseExpr(cond.slice(1, -1))) continue;
      if (!/\bisVaultLockedResponse\b/.test(cond)) continue;
      const condInner = unwrapOuterParens(cond);
      const afterCondIdx = rim.index + rim[0].length - 1 + cond.length;
      const openRel = liveReq.slice(afterCondIdx).indexOf("{");
      if (openRel < 0) continue;
      const bodyStart = afterCondIdx + openRel;
      const body = scanBalancedBraces(liveReq, bodyStart);
      if (!body) continue;
      const isNegated = /^!\s*isVaultLockedResponse\b/.test(condInner);
      const isPositive = /^isVaultLockedResponse\b/.test(condInner);
      if (isNegated) {
        const afterIf = liveReq.slice(bodyStart + body.length);
        if (
          /\breturn\s+res\b/.test(body) &&
          !/\bthis\.#daemonUnlocked\s*=\s*false\b/.test(body) &&
          /\bthis\.#daemonUnlocked\s*=\s*false\b/.test(afterIf) &&
          /\bthis\.#ensureUnlocked\s*\(\s*\)/.test(afterIf) &&
          nonVoidUnlocks.length >= 2
        ) {
          retriesOnLocked = true;
          break;
        }
      } else if (isPositive) {
        const resetIdx = body.search(/\bthis\.#daemonUnlocked\s*=\s*false\b/);
        const earlyReturnIdx = body.search(/\breturn\s+res\b/);
        if (
          resetIdx >= 0 &&
          (earlyReturnIdx < 0 || earlyReturnIdx > resetIdx) &&
          /\bthis\.#ensureUnlocked\s*\(\s*\)/.test(body) &&
          nonVoidUnlocks.length >= 2
        ) {
          retriesOnLocked = true;
          break;
        }
      }
    }
    if (!retriesOnLocked) {
      violations.push(
        "Desktop credential-vault.ts #requestUnlockedDaemon must reset #daemonUnlocked and re-unlock once on 423 VAULT_LOCKED with valid isVaultLockedResponse polarity (#1546/#1613).",
      );
    }

    const liveDeskClear = stripDeadFalseBranches(desktopClearFn);
    if (
      !/\bthis\.#keyring\.clearKey\s*\(\s*\)/.test(liveDeskClear) ||
      !/\bthis\.#daemonUnlocked\s*=\s*false\b/.test(liveDeskClear)
    ) {
      violations.push(
        "Desktop credential-vault.ts clearAll must invoke this.#keyring.clearKey() and reset this.#daemonUnlocked = false (#1546).",
      );
    }
  }

  return violations;
}

/**
 * Guard 50 (Zero-Debt, #1543 + #1544 + #1545 + #1546):
 * Permanently locks Credential Vault Fill-Not-Reveal, live URL/airgap/DOM verification,
 * HTTPS-only & per-Agent session isolation, and Keychain-only production wiring.
 */
export function checkCredentialVaultFillNotRevealAndKeychainBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "credential-vault-fill-not-reveal-and-keychain-boundary";
  const rels = {
    manager: "apps/computer/local-daemon/internal/linger/localtools/manager.go",
    evidence:
      "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
    credVault:
      "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
    memory: "apps/computer/local-daemon/internal/credentialvault/memory.go",
    domain: "apps/computer/local-daemon/internal/credentialvault/domain.go",
    store: "apps/computer/local-daemon/internal/credentialvault/store.go",
    wiring:
      "apps/computer/local-daemon/cmd/linger-computer-daemon/local_vault_wiring.go",
    mainGo: "apps/computer/local-daemon/cmd/linger-computer-daemon/main.go",
    secureForm: "apps/teamhub/internal/typedcard/decision_secure_form.go",
    desktopVault: "apps/desktop/src/main/credential-vault.ts",
  };
  const { missing, loaded } = loadFilesForGuard(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const rawViolations = [
    ...verifyVaultLiveUrlAndAirgapInvariants(
      loaded.manager,
      loaded.evidence,
      loaded.credVault,
    ),
    ...verifyScrubberAndHttpsAndSecureFormInvariants(
      loaded.memory,
      loaded.domain,
      loaded.secureForm,
      loaded.credVault,
    ),
    ...verifyKeychainOnlyAndClearAllInvariants(
      loaded.wiring,
      loaded.mainGo,
      loaded.store,
      loaded.desktopVault,
    ),
  ];
  const violations = rawViolations.map((msg) => `[${guardId}] ${msg}`);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

function advisorOwnerResolvesAgentSponsorWithoutHumansZero(eventUpgradeGo) {
  const fn = readGoFn(eventUpgradeGo, "resolveAdvisorOwnerActorID");
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(maskStrings(fn));
  // Expand same-file helpers so hiding ListActiveHumanRoomMemberIDs/humans[0] inside a helper is caught (#1613 G51-S1).
  const helperBodies = collectCalledGoHelperBodies(eventUpgradeGo, liveFn)
    .map((h) => maskStrings(h.body))
    .join("\n");
  const fullSurface = `${liveFn}\n${helperBodies}`;
  const humansAliases = collectGoDirectAliases(fullSurface, ["humans"]);
  const indexesHumansZero = [...humansAliases].some((h) =>
    new RegExp(`\\b${escapeRegex(h)}\\s*\\[\\s*0\\s*\\]`).test(fullSurface),
  );
  if (
    /\bListActiveHumanRoomMemberIDs\b/.test(fullSurface) ||
    indexesHumansZero
  ) {
    return false;
  }
  // Must resolve Agent sponsor explicitly without discarding the lookup via `_ = ...`.
  return /(?:^|[\n;{])[ \t]*(?!_\s*=)[^\n;{}]*\b(?:ResolveReminderAgentSponsor|SponsorActorID|ResolveAgentSponsor|AgentSponsor)\b/m.test(
    fullSurface,
  );
}

function goFunctionGatesUpgradeAdviceOnExternalNonOwner(fnBody) {
  if (!fnBody) return false;
  const live = stripDeadFalseBranches(maskStrings(fnBody));
  const enrichIdx = live.search(
    /\b(?:enrichRemindersWithUpgradeAdvice|enrichSingleReminderWithUpgradeAdvice)\s*\(/,
  );
  if (enrichIdx < 0) return false;

  const beforeEnrich = live.slice(0, enrichIdx);
  const earlyReturn = hasGoRejectingReturnIf(
    beforeEnrich,
    (cond) =>
      /\bExternalNonOwner\b/.test(cond) &&
      !/!\s*[A-Za-z_.]*ExternalNonOwner\b/.test(cond) &&
      !/\bExternalNonOwner\s*==\s*false\b/.test(cond),
  );
  if (earlyReturn) return true;

  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(beforeEnrich)) !== null) {
    const bIdx = findGoIfOpenBrace(live, m.index + 2);
    if (bIdx < 0 || bIdx > enrichIdx) continue;
    const cond = live.slice(m.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = scanBalancedBraces(live, bIdx);
    if (!body || bIdx + body.length <= enrichIdx) continue;
    if (
      /(?:!\s*[A-Za-z_.]*ExternalNonOwner\b|\bExternalNonOwner\s*==\s*false\b)/.test(
        cond,
      ) &&
      !/\bExternalNonOwner\s*==\s*true\b/.test(cond)
    ) {
      return true;
    }
  }
  return false;
}

function eventUpgradeSuppressedForExternalNonOwner(
  reminderServiceGo,
  agentRoutinesGo,
) {
  const listFn = readGoFn(reminderServiceGo, "List");
  const getFn = readGoFn(reminderServiceGo, "Get");
  if (!listFn || !getFn) return false;

  if (
    goFunctionGatesUpgradeAdviceOnExternalNonOwner(listFn) &&
    goFunctionGatesUpgradeAdviceOnExternalNonOwner(getFn)
  ) {
    return true;
  }

  const modelFn = readGoFn(agentRoutinesGo, "agentRoutineModel");
  const liveModel = modelFn ? stripDeadFalseBranches(maskStrings(modelFn)) : "";
  let gatesModelSuggestion = false;
  if (liveModel) {
    const ifRe = /\bif\b/g;
    let im;
    while ((im = ifRe.exec(liveModel)) !== null) {
      const bIdx = findGoIfOpenBrace(liveModel, im.index + 2);
      if (bIdx < 0) continue;
      const cond = liveModel.slice(im.index + 2, bIdx);
      if (isAlwaysFalseExpr(cond)) continue;
      const body = scanBalancedBraces(liveModel, bIdx);
      if (!body) continue;
      if (
        /(?:!\s*[A-Za-z_.]*ExternalNonOwner\b|\bExternalNonOwner\s*==\s*false\b)/.test(
          cond,
        ) &&
        /\bEventUpgradeSuggestion\b/.test(body)
      ) {
        gatesModelSuggestion = true;
        break;
      }
      if (
        /\bExternalNonOwner\b/.test(cond) &&
        !/!\s*[A-Za-z_.]*ExternalNonOwner\b/.test(cond) &&
        /\bEventUpgradeSuggestion\s*=\s*nil\b/.test(body)
      ) {
        gatesModelSuggestion = true;
        break;
      }
    }
  }
  // Only inspect reachable agentRoutineModel (NEVER arbitrary uncalled functions in the file, #1613 G51-S2).
  return gatesModelSuggestion;
}

export function extractSqlQueryBlock(sqlSource, queryName) {
  const markerRe = new RegExp(
    `--\\s*name:\\s*${escapeRegex(queryName)}\\b[^\\n]*\\n`,
  );
  const match = markerRe.exec(sqlSource);
  if (!match) return null;
  const start = match.index + match[0].length;
  const rest = sqlSource.slice(start);
  const nextMarker = rest.search(/\n--\s*name:\s*/);
  const rawBlock = nextMarker >= 0 ? rest.slice(0, nextMarker) : rest;
  return rawBlock.replace(/--[^\n]*/g, "");
}

function goReturnsTrueOnFieldNonNil(liveFn, fieldExpr) {
  const esc = escapeRegex(fieldExpr);
  const fieldNonNilRe = new RegExp(`\\b${esc}\\s*!=\\s*nil\\b`);
  // Matches `return ... input.Field != nil ...` only on a NON-constant-false disjunct
  // (defeating `return input.Field != nil && false` / `&& 1+1 == 3`, #1613 G51-S3).
  const retRe = /\breturn\b([^\n;{}]+)/g;
  let rm;
  while ((rm = retRe.exec(liveFn)) !== null) {
    const disjuncts = splitTopLevelOp(unwrapOuterParens(rm[1]), "||");
    if (disjuncts.some((d) => !isAlwaysFalseExpr(d) && fieldNonNilRe.test(d))) {
      return true;
    }
  }
  return hasGoRejectingReturnIf(
    liveFn,
    (cond) => new RegExp(`\\b${esc}\\s*!=\\s*nil\\b`).test(cond),
    (body) => /\breturn\s+true\b/.test(body),
  );
}

function protectedRoutinesAndEventUpgradeAuthzHardened(
  reminderServiceGo,
  eventUpgradeGo,
  reminderSql,
) {
  // 1. touchesProtectedRoutineFields must actively return true on BOTH QuietWhenUnchanged and FailLoudOnMissingSource (#1549).
  const touchesFn = readGoFn(
    reminderServiceGo,
    "touchesProtectedRoutineFields",
  );
  if (!touchesFn) return false;
  const liveTouches = stripDeadFalseBranches(maskStrings(touchesFn));
  if (
    !goReturnsTrueOnFieldNonNil(liveTouches, "input.QuietWhenUnchanged") ||
    !goReturnsTrueOnFieldNonNil(liveTouches, "input.FailLoudOnMissingSource")
  ) {
    return false;
  }

  // 2. ApplyEventUpgrade, DismissEventUpgrade, and RollbackEventUpgrade must ALL error-check
  // authorizeProtectedRoutineUpdateTx, authorizeEventListenerOwnerTx, and guardInternalQuotaResetMutationTx
  // (defeating both `_ = guardFn(...)` AND `err := guardFn(...); _ = err`, #1549).
  for (const fnName of [
    "ApplyEventUpgrade",
    "DismissEventUpgrade",
    "RollbackEventUpgrade",
  ]) {
    const fn = readGoFn(eventUpgradeGo, fnName);
    if (!fn) return false;
    const liveFn = stripDeadFalseBranches(maskStrings(fn));
    for (const guardFn of [
      "authorizeProtectedRoutineUpdateTx",
      "authorizeEventListenerOwnerTx",
      "guardInternalQuotaResetMutationTx",
    ]) {
      if (!hasCheckedGoErrorCall(liveFn, guardFn)) return false;
    }
  }

  // 3. UpdateRoomReminder SQL must clear stale event_upgrade_rollback_cadence to NULL,
  // and RollbackRoomReminderEventUpgrade SQL must NOT hardcode `enabled = true` (#1549).
  const updateSql = extractSqlQueryBlock(reminderSql, "UpdateRoomReminder");
  const rollbackSql = extractSqlQueryBlock(
    reminderSql,
    "RollbackRoomReminderEventUpgrade",
  );
  if (!updateSql || !rollbackSql) return false;
  const clearsStaleRollback =
    /\bevent_upgrade_rollback_cadence\s*=\s*(?:NULL\b|CASE\b[\s\S]*?\bTHEN\s+NULL\b)/i.test(
      updateSql,
    );
  const hardcodesEnabledTrue = /\benabled\s*=\s*true\b/i.test(rollbackSql);
  return clearsStaleRollback && !hardcodesEnabledTrue;
}

function herdrWorkbenchFiltersNullTerminals(workbenchTsx, treeTs) {
  const filterFn = readTsBlockWave5(treeTs, "filterTerminals");
  if (!filterFn) return false;

  // Option A: filterTerminals itself guards null/non-object terminal entries BEFORE readTerminalLabels(term).
  const liveFilter = stripDeadFalseBranches(filterFn);
  const readLabelsIdx = liveFilter.search(/\breadTerminalLabels\s*\(/);
  if (readLabelsIdx > 0) {
    const beforeRead = liveFilter.slice(0, readLabelsIdx);
    const ifRe = /\bif\s*\(/g;
    let m;
    while ((m = ifRe.exec(beforeRead)) !== null) {
      const cond = readBalancedParens(beforeRead, m.index + m[0].length - 1);
      if (!cond || isAlwaysFalseExpr(cond.slice(1, -1))) continue;
      if (
        /(?:!\s*term\b|\bterm\s*===?\s*null\b|\btypeof\s+term\s*!==?\s*["']object["'])/.test(
          cond,
        )
      ) {
        const tail = beforeRead
          .slice(m.index + m[0].length - 1 + cond.length)
          .trimStart();
        if (
          /^return\s+false\b/.test(tail) ||
          (tail.startsWith("{") && /\breturn\s+false\b/.test(tail))
        ) {
          return true;
        }
      }
    }
  }

  // Option B: herdr-core-workbench.tsx filters null entries directly on terminalsQuery.data?.terminals
  // with a GENUINE null-filtering predicate (defeating `.filter(() => true)`).
  const liveWorkbench = stripDeadFalseBranches(workbenchTsx);
  if (
    /\bconst\s+allTerminals\s*=\s*terminalsQuery\.data\?\.terminals\s*\?\?\s*EMPTY_TERMINALS\b/.test(
      liveWorkbench,
    )
  ) {
    return false;
  }
  const filterPatterns = [
    /\bArray\.isArray\s*\(\s*terminalsQuery\.data\?\.terminals\s*\)\s*\?\s*terminalsQuery\.data\.terminals\.filter\s*\(/g,
    /\(\s*Array\.isArray\s*\(\s*terminalsQuery\.data\?\.terminals\s*\)\s*\?\s*terminalsQuery\.data\.terminals\s*:\s*[^)]+\)\s*\.filter\s*\(/g,
    /\(\s*terminalsQuery\.data\?\.terminals\s*\?\?\s*[^)]+\)\s*\.filter\s*\(/g,
    /\bterminalsQuery\.data\?\.terminals\?\.filter\s*\(/g,
  ];
  for (const re of filterPatterns) {
    let m;
    while ((m = re.exec(liveWorkbench)) !== null) {
      if (
        hasRealNonNullFilterCall(
          liveWorkbench,
          m.index + m[0].length - 1,
          workbenchTsx,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Guard 51 (Monotonic Subset, #1548 + #1549 + #1463):
 * Tracks all remaining open P0 security and crash boundaries across Protected
 * Routines, EventUpgradeSuggestion isolation, and Herdr Core terminal null safety.
 */
export function checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "protected-routines-event-upgrade-and-herdr-null-boundary";
  const rels = {
    eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
    reminderService: "apps/teamhub/internal/reminder/service.go",
    agentRoutines:
      "apps/teamhub/internal/app/contract_server_agent_routines.go",
    reminderSql: "apps/teamhub/internal/store/queries/reminder.sql",
    herdrWorkbench: "apps/web/src/features/herdr-core/herdr-core-workbench.tsx",
    herdrTree: "apps/web/src/features/herdr-core/tree.ts",
  };
  const { missing, loaded } = loadFilesForGuard(repoRoot, guardId, rels);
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
  if (!advisorOwnerResolvesAgentSponsorWithoutHumansZero(loaded.eventUpgrade)) {
    observedGaps.push("event-upgrade:no-humans0-cross-human-owner-fallback");
  }
  if (
    !eventUpgradeSuppressedForExternalNonOwner(
      loaded.reminderService,
      loaded.agentRoutines,
    )
  ) {
    observedGaps.push(
      "event-upgrade:external-non-owner-suggestion-suppression",
    );
  }
  if (
    !protectedRoutinesAndEventUpgradeAuthzHardened(
      loaded.reminderService,
      loaded.eventUpgrade,
      loaded.reminderSql,
    )
  ) {
    observedGaps.push(
      "protected-routines:quiet-fail-loud-and-event-upgrade-authz",
    );
  }
  if (
    !herdrWorkbenchFiltersNullTerminals(loaded.herdrWorkbench, loaded.herdrTree)
  ) {
    observedGaps.push("herdr-web:terminals-null-element-filter");
  }

  observedGaps.sort();
  const effectiveBaseline = loadEffectiveBaseline(baseline);
  const monotonic = evaluateMonotonic({
    guardId,
    baselineKey: "protected_routines_and_herdr_null_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.protected_routines_and_herdr_null_legacy_gaps,
    violationMessages: {
      "event-upgrade:external-non-owner-suggestion-suppression": `[${guardId}] EventUpgradeSuggestion must be suppressed for ExternalNonOwner tainted runs across ${rels.reminderService} / ${rels.agentRoutines} (#1548).`,
      "event-upgrade:no-humans0-cross-human-owner-fallback": `[${guardId}] resolveAdvisorOwnerActorID (${rels.eventUpgrade}) must resolve an Agent caller's Sponsor instead of falling back to ListActiveHumanRoomMemberIDs / humans[0] (#1548).`,
      "herdr-web:terminals-null-element-filter": `[${guardId}] ${rels.herdrWorkbench} / ${rels.herdrTree} must filter null entries out of terminalsQuery.data?.terminals with a real predicate before reading terminal labels (#1463).`,
      "protected-routines:quiet-fail-loud-and-event-upgrade-authz": `[${guardId}] ${rels.reminderService}, ${rels.eventUpgrade}, and ${rels.reminderSql} must protect QuietWhenUnchanged/FailLoudOnMissingSource, error-check Apply/Dismiss/RollbackEventUpgrade guards, clear stale rollback cadence on update, and preserve enabled on rollback (#1549).`,
    },
    ratchetReason: (gap) =>
      `Protected Routines / Herdr gap "${gap}" is now fixed; tighten protected_routines_and_herdr_null_legacy_gaps in ratchet-baselines.json (#1548/#1549/#1463).`,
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
    checkCredentialVaultFillNotRevealAndKeychainBoundary(),
    checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(),
  ];
  const violations = checks.flatMap((c) => c.violations);
  const ratchetDownCandidates = checks.flatMap((c) => c.ratchetDownCandidates);
  const summary = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const c of checks) {
      process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${c.id}\n`);
    }
    for (const v of violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
