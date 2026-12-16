#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 53 (Round 38 security lock, PR #1595 + PR #1598, hardened in #1631):
// - Local-Daemon Auto-Review & Read-Only Sweep (#1510, #1431):
//   * canHonorAutoReviewExplicitAllow enforces Hint risk/injection/enterprise gates, checks file write
//     targets inside the dedicated autoReviewFileWriteTools/file_edit branch, fails closed at tail,
//     and delegates shell tools to autoReviewShellCommandAllowed -> autoReviewShellStepAllowed blocking
//     pipes, heredocs, and redirects
//   * classifyConnectedApp feeds toolTokens + innerTokens into matchScope, passes matchScope to
//     payment/delete/outbound/security checks returning DecisionAsk BEFORE any read-only DecisionAllow
//   * checkReadOnlySweepProtectedPaths rejects malformed JSON / nil payload with non-empty reason,
//     collectSweepPaths gates string/slice appends on isReadOnlySweepPathKey, and confineSweepPath returns non-empty reason
// - Cross-Stack Teach-a-Task Privacy Parity (#1518, #1519):
//   * Mixed-separator credit card regex (no `\1` backreference) wired into DOM_SECRET_VALUE_RES -> secretValueResLiteral -> SECRET_VALUE_RES
//   * CamelCase normalizeIdentifierWords invoked across URL param, auth URL, and field classification detectors
// - TeamHub Round-38 Security & PG17 Boundaries (#1587, #1432, #1495, #1491, #1512, #1494):
//   * No invalid local_computers.id (table or any alias) and no 'suspended' anywhere inside UPDATE auth_sessions
//   * Recursive hasInvalidNULOrUTF8Value across string/[]string/[]any/map[string]any + IM handler body/cmd NUL guards
//   * Team Bot replaceCaseInsensitive Unicode whitespace (`unicode.IsSpace`) + regex fallback `\p{Z}`
//   * Connector autonomy running AFTER WritePolicyAlwaysAllow with no subsequent hold=false override,
//     RevokeRuntimeCategoryAutonomy executing UPDATE external_connection_agent_grants via checked tx.Exec,
//     and SLACK_SEND_MESSAGE draft edits syncing both markdown_text & text while deleting blocks/attachments

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as extractGoFnG53,
  stripGoSourceComments as stripGoG53,
} from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces as readBracesG53,
  stripCStyleComments as stripTsG53,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG53 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { extractSwitchCaseBodies as extractCasesG53 } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import {
  escapeRegex as escReG53,
  findGoIfOpenBrace as findGoIfG53,
  goStringLiteralPattern as goStrLitG53,
  isAlwaysFalseExpr as isFalseG53,
  readBalancedParens as readParensG53,
  REPO_ROOT_DEFAULT,
  splitTopLevelOp as splitOpG53,
  stripDeadFalseBranches as stripDeadG53,
} from "./wave4-static-analysis-helpers.mjs";

function loadGuard53Sources(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".go") ? stripGoG53(raw) : stripTsG53(raw);
  }
  return { missing, loaded };
}

function hasLiveGoIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const bIdx = findGoIfG53(liveCode, m.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(m.index + 2, bIdx);
    if (isFalseG53(cond)) continue;
    const body = readBracesG53(liveCode, bIdx);
    if (!body) continue;
    if (condPred(cond) && bodyPred(body)) return true;
  }
  return false;
}

function findLiveGoIfBody(liveCode, condPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const bIdx = findGoIfG53(liveCode, m.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(m.index + 2, bIdx);
    if (isFalseG53(cond)) continue;
    const body = readBracesG53(liveCode, bIdx);
    if (!body) continue;
    if (condPred(cond)) return stripDeadG53(body);
  }
  return null;
}

function hasClobberingGoAssign(slice, varName, rhsPreserves) {
  const escVar = escReG53(varName);
  const assignRe = new RegExp(
    `(?<![.\\w])${escVar}(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*:?=(?!=)([^\\n;{}]+)`,
    "g",
  );
  let am;
  while ((am = assignRe.exec(slice)) !== null) {
    if (!rhsPreserves(am[1])) {
      return true;
    }
  }
  return false;
}

function verifyDaemonAutoReviewAndSweepLocks(
  autoReviewGo,
  heuristicsGo,
  readOnlySweepGo,
) {
  const violations = [];

  // 1. canHonorAutoReviewExplicitAllow (#1510, #1631 G53-1A/1B/1C):
  //    - Enforces outcome.Hint risk/irreversible/injection/enterprise gates
  //    - Checks file write targets INSIDE the autoReviewFileWriteTools/file_edit branch (not satisfied by applypatch)
  //    - Fails closed at tail and delegates shell tools to autoReviewShellCommandAllowed
  //    - autoReviewShellCommandAllowed blocks pipeIn, pipeOut, heredoc, AND redirects, then calls autoReviewShellStepAllowed
  const explicitFn = extractGoFnG53(
    autoReviewGo,
    "canHonorAutoReviewExplicitAllow",
  );
  const shellFn = extractGoFnG53(autoReviewGo, "autoReviewShellCommandAllowed");
  let autoReviewHardened = false;
  if (explicitFn && shellFn) {
    const liveExplicit = stripDeadG53(explicitFn);
    const endsFailClosed =
      /\breturn\s+false\s*\}\s*$/.test(liveExplicit) &&
      !/\bdefault\s*:\s*return\s+true\b/.test(liveExplicit);

    const hintGateBody = findLiveGoIfBody(liveExplicit, (c) =>
      /\boutcome\.Hint\s*!=\s*nil\b/.test(c),
    );
    const checksHintRiskGate =
      Boolean(hintGateBody) &&
      hasLiveGoIf(
        hintGateBody,
        (c) =>
          new RegExp(goStrLitG53("high")).test(c) &&
          new RegExp(goStrLitG53("irreversible")).test(c) &&
          /\bIrreversibleBoundary\b/.test(c) &&
          /\bInjectionDetected\b/.test(c) &&
          /\bEnterpriseLocked\b/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      );

    const browserAllowMatch =
      /\bif\b[^{]*(?:mcp__browser__|browser_)[^{]*\{[^}]*\breturn\s+true\b/.exec(
        liveExplicit,
      );
    const preBrowserAllow = browserAllowMatch
      ? liveExplicit.slice(0, browserAllowMatch.index)
      : liveExplicit;
    const blocksPrivilegedBrowser =
      hasLiveGoIf(
        preBrowserAllow,
        (c) => {
          const liveDisj = splitOpG53(c, "||").filter((x) => !isFalseG53(x));
          return [
            "browser_evaluate",
            "browser_run_code",
            "browser_file_upload",
            "browser_install",
          ].every((tool) =>
            liveDisj.some((x) => new RegExp(goStrLitG53(tool)).test(x)),
          );
        },
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      ) &&
      hasLiveGoIf(
        preBrowserAllow,
        (c) => new RegExp(goStrLitG53("mcp__computer__")).test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      );

    const applyPatchBranch = findLiveGoIfBody(liveExplicit, (c) =>
      new RegExp(`\\bcanonical\\s*==\\s*${goStrLitG53("applypatch")}`).test(c),
    );
    const checksApplyPatch =
      Boolean(applyPatchBranch) &&
      hasLiveGoIf(
        applyPatchBranch,
        (c) => new RegExp(goStrLitG53("*** Delete File:")).test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      ) &&
      hasLiveGoIf(
        applyPatchBranch,
        (c) => /!\s*CodexPatchAllowed\s*\(/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      ) &&
      /\bextractFileWriteTargets\s*\(/.test(applyPatchBranch) &&
      hasLiveGoIf(
        applyPatchBranch,
        (c) => /!\s*autoReviewFileTargetAllowed\s*\(/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      );

    const fileWriteBranch = findLiveGoIfBody(
      liveExplicit,
      (c) =>
        /\bautoReviewFileWriteTools\b/.test(c) &&
        new RegExp(goStrLitG53("file_edit")).test(c),
    );
    const checksWriteTargets =
      Boolean(fileWriteBranch) &&
      /(?:^|[\n;{])[ \t]*(?!_\b)[A-Za-z_]\w*\s*,\s*(?!_\b)[A-Za-z_]\w*\s*:?=\s*extractFileWriteTargets\s*\(/m.test(
        fileWriteBranch,
      ) &&
      hasLiveGoIf(
        fileWriteBranch,
        (c) =>
          /!\s*ok\b/.test(c) &&
          /\blen\s*\(\s*paths\s*\)\s*(?:==\s*0|<\s*1)/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      ) &&
      hasLiveGoIf(
        fileWriteBranch,
        (c) => /!\s*autoReviewFileTargetAllowed\s*\(/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      );

    const delegatesShell = /\breturn\s+autoReviewShellCommandAllowed\s*\(/.test(
      liveExplicit,
    );

    const liveShell = stripDeadG53(shellFn);
    const parsesBothShells =
      /\bparsePowerShellSteps\s*\(/.test(liveShell) &&
      /\bparseShell\s*\(/.test(liveShell);
    const blocksPipeHeredocAndRedirects =
      hasLiveGoIf(
        liveShell,
        (c) =>
          /\bstep\.pipeIn\b/.test(c) &&
          /\bstep\.pipeOut\b/.test(c) &&
          /\bstep\.heredoc\b/.test(c) &&
          /\blen\s*\(\s*step\.redirects\s*\)\s*(?:!=\s*0|>\s*0)/.test(c),
        (b) => /\breturn\s+false\b/.test(stripDeadG53(b)),
      ) &&
      /\breturn\s+autoReviewShellStepAllowed\s*\(\s*step\s*,\s*workspace\s*\)/.test(
        liveShell,
      );

    autoReviewHardened =
      endsFailClosed &&
      checksHintRiskGate &&
      blocksPrivilegedBrowser &&
      checksApplyPatch &&
      checksWriteTargets &&
      delegatesShell &&
      parsesBothShells &&
      blocksPipeHeredocAndRedirects;
  }
  if (!autoReviewHardened) {
    violations.push(
      "autoreview_lingerx.go must keep canHonorAutoReviewExplicitAllow enforcing Hint risk/injection/enterprise gates, checking file write targets inside the autoReviewFileWriteTools branch, failing closed at tail, and blocking shell pipes/heredocs/redirects before autoReviewShellStepAllowed (#1510/#1631).",
    );
  }

  // 2. heuristics.go classifyConnectedApp (#1510, #1631 G53-2A/2B):
  //    - Feeds toolTokens + innerTokens into matchScope before switch without clobbering reassignments
  //    - Forbids any pre-switch connectedAppReadRe / DecisionAllow bypass
  //    - Matches all irreversible categories returning DecisionAsk BEFORE any connectedAppReadRe DecisionAllow case
  const connFn = extractGoFnG53(heuristicsGo, "classifyConnectedApp");
  let heuristicsHardened = false;
  if (connFn) {
    const liveConn = stripDeadG53(connFn);
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveConn);
    if (swMatch) {
      const swBraceIdx = swMatch.index + swMatch[0].length - 1;
      const preSwitch = liveConn.slice(0, swBraceIdx);
      const preSwitchAllowsEarly =
        /\bconnectedAppReadRe\.MatchString\b/.test(preSwitch) ||
        /\bDecisionAllow\b/.test(preSwitch);

      const toolTokMatch =
        /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*normalizeIdentifierTokens\s*\(\s*rawTool\s*\)/m.exec(
          preSwitch,
        );
      const innerSlugMatch =
        /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*extractConnectedAppInnerSlugs\s*\(/m.exec(
          preSwitch,
        );
      const toolTokEnd = toolTokMatch
        ? toolTokMatch.index + toolTokMatch[0].length
        : -1;
      const innerSlugEnd = innerSlugMatch
        ? innerSlugMatch.index + innerSlugMatch[0].length
        : -1;
      const innerTokRel = innerSlugMatch
        ? new RegExp(
            `(?:^|[\\n;{])[ \\t]*(?!_\\b)([A-Za-z_]\\w*)\\s*:?=\\s*normalizeIdentifierTokens\\s*\\([^\\n]*\\b${escReG53(innerSlugMatch[1])}\\b`,
            "m",
          ).exec(preSwitch.slice(innerSlugEnd))
        : null;
      const innerTokStart = innerTokRel ? innerSlugEnd + innerTokRel.index : -1;
      const innerTokEnd = innerTokRel
        ? innerTokStart + innerTokRel[0].length
        : -1;
      const scopeSearchStart =
        toolTokMatch && innerTokRel ? Math.max(toolTokEnd, innerTokEnd) : -1;
      const toolTokVar = toolTokMatch ? escReG53(toolTokMatch[1]) : null;
      const innerSlugVar = innerSlugMatch ? escReG53(innerSlugMatch[1]) : null;
      const innerTokVar = innerTokRel ? escReG53(innerTokRel[1]) : null;
      const scopeRel =
        scopeSearchStart >= 0 && toolTokVar && innerTokVar
          ? new RegExp(
              `(?:^|[\\n;{])[ \\t]*(?!_\\b)([A-Za-z_]\\w*)\\s*:?=\\s*[^\\n;{}]*(?:\\b${toolTokVar}\\b[^\\n;{}]*\\b${innerTokVar}\\b|\\b${innerTokVar}\\b[^\\n;{}]*\\b${toolTokVar}\\b)`,
              "m",
            ).exec(preSwitch.slice(scopeSearchStart))
          : null;
      const scopeStart = scopeRel ? scopeSearchStart + scopeRel.index : -1;
      const scopeEnd = scopeRel ? scopeStart + scopeRel[0].length : -1;
      const scopeVar = scopeRel ? escReG53(scopeRel[1]) : null;

      const scopeChainIntact =
        Boolean(scopeVar && toolTokVar && innerSlugVar && innerTokVar) &&
        !hasClobberingGoAssign(
          preSwitch.slice(toolTokEnd, scopeStart),
          toolTokMatch[1],
          (rhs) => new RegExp(`\\b${toolTokVar}\\b`).test(rhs),
        ) &&
        !hasClobberingGoAssign(
          preSwitch.slice(innerSlugEnd, innerTokStart),
          innerSlugMatch[1],
          (rhs) => new RegExp(`\\b${innerSlugVar}\\b`).test(rhs),
        ) &&
        !hasClobberingGoAssign(
          preSwitch.slice(innerTokEnd, scopeStart),
          innerTokRel[1],
          (rhs) => new RegExp(`\\b${innerTokVar}\\b`).test(rhs),
        ) &&
        !hasClobberingGoAssign(
          preSwitch.slice(scopeEnd),
          scopeRel[1],
          (rhs) =>
            new RegExp(`\\b${scopeVar}\\b`).test(rhs) ||
            (new RegExp(`\\b${toolTokVar}\\b`).test(rhs) &&
              new RegExp(`\\b${innerTokVar}\\b`).test(rhs)),
        );

      let switchOrderOk = false;
      if (scopeChainIntact && !preSwitchAllowsEarly) {
        const swBody = readBracesG53(liveConn, swBraceIdx);
        if (swBody) {
          const clauses = extractCasesG53(swBody);
          const findCaseIdx = (re) =>
            clauses.findIndex(
              (c) =>
                re.test(c.header) &&
                /\bDefaultDecision\s*:\s*DecisionAsk\b/.test(
                  stripDeadG53(c.body),
                ),
            );
          const payIdx = findCaseIdx(
            new RegExp(
              `\\bpaymentHintRe\\.MatchString\\s*\\(\\s*${scopeVar}\\s*\\)`,
            ),
          );
          const delIdx = findCaseIdx(
            new RegExp(
              `\\bdeleteHintRe\\.MatchString\\s*\\(\\s*${scopeVar}\\s*\\)`,
            ),
          );
          const sendIdx = findCaseIdx(
            new RegExp(
              `\\bconnectedAppSendRe\\.MatchString\\s*\\(\\s*${scopeVar}\\s*\\)`,
            ),
          );
          const secIdx = findCaseIdx(
            new RegExp(
              `\\bsecurityMutateHintRe\\.MatchString\\s*\\(\\s*${scopeVar}\\s*\\)`,
            ),
          );
          const readAllowIdx = clauses.findIndex((c) => {
            const liveBody = stripDeadG53(c.body);
            return (
              /\bconnectedAppReadRe\.MatchString\b/.test(c.header) ||
              /\bconnectedAppReadRe\.MatchString\b/.test(liveBody) ||
              /\bDecisionAllow\b/.test(liveBody)
            );
          });
          const maxIrrev = Math.max(payIdx, delIdx, sendIdx, secIdx);
          switchOrderOk =
            payIdx >= 0 &&
            delIdx >= 0 &&
            sendIdx >= 0 &&
            secIdx >= 0 &&
            (readAllowIdx < 0 || readAllowIdx > maxIrrev);
        }
      }
      heuristicsHardened =
        scopeChainIntact && !preSwitchAllowsEarly && switchOrderOk;
    }
  }
  if (!heuristicsHardened) {
    violations.push(
      "autoreview/heuristics.go classifyConnectedApp must feed normalized toolTokens + innerTokens into matchScope without clobbering reassignment and evaluate payment/delete/send/security DecisionAsk cases before any pre-switch or switch-case read-only DecisionAllow (#1510/#1631).",
    );
  }

  // 3. read_only_sweep.go (#1431, #1631 G53-3A/3B):
  //    - Rejects malformed JSON & nil payload with non-empty reason
  //    - Confines every collected path returning non-empty reason (not discarded)
  //    - collectSweepPaths binds isReadOnlySweepPathKey and appends matched string/[]any items into *out
  const checkPathsFn = extractGoFnG53(
    readOnlySweepGo,
    "checkReadOnlySweepProtectedPaths",
  );
  const isPathKeyFn = extractGoFnG53(readOnlySweepGo, "isReadOnlySweepPathKey");
  const collectFn = extractGoFnG53(readOnlySweepGo, "collectSweepPaths");
  let sweepHardened = false;
  if (checkPathsFn && isPathKeyFn && collectFn) {
    const liveCheck = stripDeadG53(checkPathsFn);
    const liveKey = stripDeadG53(isPathKeyFn);
    const liveCollect = stripDeadG53(collectFn);

    const rejectsMalformedJson =
      hasLiveGoIf(
        liveCheck,
        (c) => /\bjson\.Unmarshal\s*\(/.test(c) && /\berr\s*!=\s*nil\b/.test(c),
        (b) => /\breturn\s+"[^"]+"/.test(stripDeadG53(b)),
      ) &&
      hasLiveGoIf(
        liveCheck,
        (c) => /\bpayload\s*==\s*nil\b/.test(c),
        (b) => /\breturn\s+"[^"]+"/.test(stripDeadG53(b)),
      );
    const confinesAll =
      /\bcollectSweepPaths\s*\(/.test(liveCheck) &&
      hasLiveGoIf(
        liveCheck,
        (c) =>
          /\b(?!_\b)([A-Za-z_]\w*)\s*:?=\s*confineSweepPath\s*\([^)]*\)\s*;\s*\1\s*!=\s*""/.test(
            c,
          ),
        (b) => /\breturn\s+[A-Za-z_]\w*\b/.test(stripDeadG53(b)),
      );
    const coversSuffixes = ["path", "dir", "directory", "file"].every((sfx) =>
      new RegExp(
        `\\bstrings\\.HasSuffix\\s*\\([^,)]+,\\s*${goStrLitG53(sfx)}\\s*\\)`,
      ).test(liveKey),
    );
    const keyBind =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*isReadOnlySweepPathKey\s*\(/m.exec(
        liveCollect,
      );
    const keyVar = keyBind ? escReG53(keyBind[1]) : null;
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveCollect);
    let collectCasesOk = false;
    if (keyVar && swMatch) {
      const swBody = readBracesG53(
        liveCollect,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractCasesG53(swBody);
        const strCase = clauses.find((c) =>
          /^\s*case\s+string\b/.test(c.header),
        );
        const sliceCase = clauses.find((c) =>
          /^\s*case\s+\[\]any\b/.test(c.header),
        );
        const mapCase = clauses.find((c) =>
          /^\s*case\s+map\[string\]any\b/.test(c.header),
        );
        const strAppends =
          Boolean(strCase) &&
          hasLiveGoIf(
            stripDeadG53(strCase.body),
            (c) => new RegExp(`\\b${keyVar}\\b`).test(c),
            (b) => /\*out\s*=\s*append\s*\(\s*\*out\s*,/.test(stripDeadG53(b)),
          );
        const sliceRecurses =
          Boolean(sliceCase) &&
          /\bcollectSweepPaths\s*\(/.test(stripDeadG53(sliceCase.body));
        const mapRecurses =
          Boolean(mapCase) &&
          /\bcollectSweepPaths\s*\(/.test(stripDeadG53(mapCase.body));
        collectCasesOk = strAppends && sliceRecurses && mapRecurses;
      }
    }
    sweepHardened =
      rejectsMalformedJson &&
      confinesAll &&
      coversSuffixes &&
      /\bnormalizeSweepKey\s*\(/.test(liveCollect) &&
      collectCasesOk;
  }
  if (!sweepHardened) {
    violations.push(
      "read_only_sweep.go must reject malformed/nil JSON with non-empty reasons, collect matched path/dir/directory/file keys via isReadOnlySweepPathKey into *out recursively, and return non-empty confineSweepPath reasons (#1431/#1631).",
    );
  }

  return violations;
}

function tsFnCallsAndUsesHelper(fileSrc, fnName, helperName) {
  const fn = extractTsFnG53(fileSrc, fnName);
  if (!fn) return false;
  const liveFn = stripDeadG53(fn);
  const esc = escReG53(helperName);
  const assignRe = new RegExp(
    `\\b(?:const|let|var)\\s+(\\w+)\\s*=\\s*${esc}\\s*\\(`,
    "g",
  );
  let m;
  while ((m = assignRe.exec(liveFn)) !== null) {
    const varName = m[1];
    const rest = liveFn.slice(m.index + m[0].length);
    if (new RegExp(`(?<!\\bvoid\\s+)\\b${escReG53(varName)}\\b`).test(rest)) {
      return true;
    }
  }
  return new RegExp(`\\breturn\\b[^;]*\\b${esc}\\s*\\(`).test(liveFn);
}

function verifyTeachTaskPrivacyParityLocks(serviceKitTs, domHookTs) {
  const violations = [];

  // 1. Service-Kit teach-task-privacy.ts (#1518/#1519, #1631 G53-4A):
  //    Must keep mixed-separator card regex, camelCase normalizeIdentifierWords INVOKED in detectors,
  //    and trailing-digit boundaries.
  const liveKit = stripDeadG53(serviceKitTs);
  const ccDecl = /const\s+CREDIT_CARD_CANDIDATE_RE\s*=\s*([^;]+);/.exec(
    liveKit,
  );
  const ccMixedSep =
    Boolean(ccDecl) &&
    !/\\1/.test(ccDecl[1]) &&
    /\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}/.test(ccDecl[1]);
  const normFn = extractTsFnG53(serviceKitTs, "normalizeIdentifierWords");
  const camelSplitDef =
    Boolean(normFn) &&
    /\(\[a-z\]\)\(\[A-Z\]\)/.test(stripDeadG53(normFn)) &&
    /\bstripNulBytes\s*\(/.test(stripDeadG53(normFn));
  const camelSplitCalled = [
    "isSensitiveUrlParamName",
    "isSensitiveAuthUrl",
    "classifyTeachTaskMaskReason",
  ].every((fnName) =>
    tsFnCallsAndUsesHelper(serviceKitTs, fnName, "normalizeIdentifierWords"),
  );
  const digitBoundariesOk = [
    "PASSWORD_FIELD_HINT_RE",
    "VERIFICATION_CODE_HINT_RE",
    "SENSITIVE_URL_PARAM_RE",
    "SENSITIVE_AUTH_PATH_RE",
  ].every((name) => {
    const m = new RegExp(`const\\s+${name}\\s*=\\s*([^;]+);`).exec(liveKit);
    return (
      Boolean(m) &&
      /(?:\(\?:\\d\+\)\?|\\d\*)/.test(m[1]) &&
      /\[\^a-z0-9\]/.test(m[1])
    );
  });
  if (
    !ccMixedSep ||
    !camelSplitDef ||
    !camelSplitCalled ||
    !digitBoundariesOk
  ) {
    violations.push(
      "packages/service-kit/src/teach-task-privacy.ts must keep mixed-separator CREDIT_CARD_CANDIDATE_RE (no \\1), camelCase normalizeIdentifierWords invoked across URL/field detectors, and (?:\\d+)? + [^a-z0-9] boundaries (#1518/#1519/#1631).",
    );
  }

  // 2. Desktop browser-dom-hook.ts (#1518, #1631 G53-5A):
  //    Must mirror mixed-separator card regex inside DOM_SECRET_VALUE_RES AND wire DOM_SECRET_VALUE_RES -> secretValueResLiteral -> SECRET_VALUE_RES.
  const liveDom = stripDeadG53(domHookTs);
  const domArrMatch =
    /\bconst\s+DOM_SECRET_VALUE_RES(?:\s*:[^=]+)?\s*=\s*\[([\s\S]*?)\];/.exec(
      liveDom,
    );
  const domCardLine = domArrMatch
    ? domArrMatch[1].split("\n").find((line) => /3\[47\]\\d\{2\}/.test(line))
    : null;
  const domCardMixedSep =
    Boolean(domCardLine) &&
    !/\\1/.test(domCardLine) &&
    /\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}/.test(domCardLine);
  const buildFn = extractTsFnG53(domHookTs, "buildBrowserDomObserverScript");
  const liveBuild = buildFn ? stripDeadG53(buildFn) : "";
  const literalBind =
    /\bconst\s+(\w+)\s*=\s*[^;]*\bDOM_SECRET_VALUE_RES\.map\s*\(/.exec(
      liveBuild,
    );
  const wiredIntoObserver =
    Boolean(literalBind) &&
    new RegExp(
      `\\bconst\\s+SECRET_VALUE_RES\\s*=\\s*\\$\\{\\s*${escReG53(literalBind[1])}\\s*\\}`,
    ).test(liveBuild);
  if (!domCardMixedSep || !wiredIntoObserver) {
    violations.push(
      "apps/desktop/src/main/teach-task/browser-dom-hook.ts must mirror mixed-separator credit card matching without \\1 in DOM_SECRET_VALUE_RES and wire DOM_SECRET_VALUE_RES.map(...) into SECRET_VALUE_RES (#1518/#1631).",
    );
  }

  return violations;
}

function goFileUsesInvalidLocalComputersId(goSrc) {
  if (
    /\blocal_computers\.id\b|\bSELECT\s+id\s+FROM\s+local_computers\b/i.test(
      goSrc,
    )
  ) {
    return true;
  }
  const sqlLiterals = [...goSrc.matchAll(/`([\s\S]*?)`|"([^"\n]*)"/g)].map(
    (m) => m[1] ?? m[2] ?? "",
  );
  const sqlKeywords = new Set([
    "where",
    "set",
    "join",
    "inner",
    "left",
    "right",
    "outer",
    "on",
    "and",
    "or",
    "order",
    "group",
    "limit",
    "as",
    "values",
  ]);
  for (const sql of sqlLiterals) {
    if (!/\blocal_computers\b/i.test(sql)) continue;
    for (const am of sql.matchAll(
      /\b(?:FROM|JOIN)\s+local_computers\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b/gi,
    )) {
      const alias = am[1];
      if (sqlKeywords.has(alias.toLowerCase())) continue;
      if (new RegExp(`\\b${escReG53(alias)}\\.id\\b`, "i").test(sql)) {
        return true;
      }
    }
  }
  return false;
}

function verifyTeamHubRound38Locks(loaded) {
  const violations = [];

  // 1. PG17 local_computers.computer_id & no 'suspended' inside UPDATE auth_sessions (#1587/#1432, #1631 G53-6A/6B).
  const authSessionSqls = [...loaded.enterprisePgRepo.matchAll(/`([\s\S]*?)`/g)]
    .map((m) => m[1])
    .filter((sql) => /\bUPDATE\s+auth_sessions\b/i.test(sql));
  const setsSuspendedReason =
    authSessionSqls.some((sql) => /'suspended'/i.test(sql)) ||
    /\brevoked_reason\s*=\s*'suspended'/i.test(loaded.enterprisePgRepo);
  const hasAdminRevokedUpdate = authSessionSqls.some((sql) =>
    /'admin_revoked'/i.test(sql),
  );
  if (
    goFileUsesInvalidLocalComputersId(loaded.agentCredSvc) ||
    goFileUsesInvalidLocalComputersId(loaded.enterprisePgRepo) ||
    !/\bcomputer_id\b/.test(loaded.agentCredSvc) ||
    !/\bSELECT\s+computer_id\s+FROM\s+local_computers\b/i.test(
      loaded.enterprisePgRepo,
    ) ||
    setsSuspendedReason ||
    !hasAdminRevokedUpdate
  ) {
    violations.push(
      "agentcredential/service.go and enterprise/service/postgres_repository.go must query local_computers.computer_id (never local_computers.id or <alias>.id) and must set auth_sessions.revoked_reason to 'admin_revoked' (never 'suspended' anywhere in UPDATE auth_sessions) (#1587/#1432/#1631).",
    );
  }

  // 2. TypedCard recursive NUL/UTF-8 rejection returning 400 INVALID_CARD (#1495, #1631 G53-7A/7B).
  const hasNulFn = extractGoFnG53(loaded.decisionVal, "HasInvalidNULOrUTF8");
  const hasValFn = extractGoFnG53(
    loaded.decisionVal,
    "hasInvalidNULOrUTF8Value",
  );
  const hasCmdFn = extractGoFnG53(
    loaded.decisionVal,
    "HasInvalidDecisionCommandStrings",
  );
  let recursiveValOk = false;
  if (hasValFn) {
    const liveVal = stripDeadG53(hasValFn);
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveVal);
    if (swMatch) {
      const swBody = readBracesG53(
        liveVal,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractCasesG53(swBody);
        const hasCase = (hdrRe, bodyRe) =>
          clauses.some(
            (c) => hdrRe.test(c.header) && bodyRe.test(stripDeadG53(c.body)),
          );
        recursiveValOk =
          hasCase(/^\s*case\s+string\b/, /\bHasInvalidNULOrUTF8\s*\(/) &&
          hasCase(/^\s*case\s+\[\]any\b/, /\bhasInvalidNULOrUTF8Value\s*\(/) &&
          hasCase(
            /^\s*case\s+map\[string\]any\b/,
            /\bHasInvalidNULOrUTF8\s*\([\s\S]*\bhasInvalidNULOrUTF8Value\s*\(/,
          );
      }
    }
  }
  const valOk =
    Boolean(hasNulFn && hasCmdFn) &&
    recursiveValOk &&
    /\bstrings\.(?:IndexByte|ContainsRune)\s*\(/.test(stripDeadG53(hasNulFn)) &&
    /!\s*utf8\.ValidString\s*\(/.test(stripDeadG53(hasNulFn)) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.Links\s*\)/.test(
      stripDeadG53(hasCmdFn),
    ) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.AttachmentUploadIDs\s*\)/.test(
      stripDeadG53(hasCmdFn),
    ) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.Answers\s*\)/.test(
      stripDeadG53(hasCmdFn),
    );
  const liveDecisionHandlers = stripDeadG53(loaded.decisionHandlers);
  const decideCallIdx = liveDecisionHandlers.search(/\.DecideDecision\s*\(/);
  const preDecideHandlers =
    decideCallIdx >= 0
      ? liveDecisionHandlers.slice(0, decideCallIdx)
      : liveDecisionHandlers;
  const decideHandlerGuarded =
    decideCallIdx >= 0 &&
    hasLiveGoIf(
      preDecideHandlers,
      (c) => /\bHasInvalidDecisionCommandStrings\s*\(/.test(c),
      (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
    );
  const imStateFn = extractGoFnG53(
    loaded.imHandlers,
    "getInternalIMChannelDecisionState",
  );
  const imDecideFn = extractGoFnG53(
    loaded.imHandlers,
    "decideInternalIMChannelDecision",
  );
  let imHandlersGuarded = false;
  if (imStateFn && imDecideFn) {
    const liveImState = stripDeadG53(imStateFn);
    const openIdx = liveImState.search(/\.CheckDecisionOpen\s*\(/);
    const liveImDecide = stripDeadG53(imDecideFn);
    const verifiedIdx = liveImDecide.search(/\.DecideCardVerified\s*\(/);
    const preVerified =
      verifiedIdx > 0 ? liveImDecide.slice(0, verifiedIdx) : "";
    imHandlersGuarded =
      openIdx > 0 &&
      verifiedIdx > 0 &&
      hasLiveGoIf(
        liveImState.slice(0, openIdx),
        (c) => /\bHasInvalidNULOrUTF8\s*\(/.test(c),
        (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
      ) &&
      hasLiveGoIf(
        preVerified,
        (c) =>
          /\bHasInvalidNULOrUTF8\s*\(\s*bindingID\s*\)/.test(c) &&
          /\bHasInvalidNULOrUTF8\s*\(\s*decisionID\s*\)/.test(c),
        (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
      ) &&
      hasLiveGoIf(
        preVerified,
        (c) => {
          const liveDisjuncts = splitOpG53(c, "||").filter(
            (d) => !isFalseG53(d),
          );
          return (
            liveDisjuncts.some((d) =>
              /\bHasInvalidNULOrUTF8\s*\(\s*senderExternalID\s*\)/.test(d),
            ) &&
            liveDisjuncts.some((d) =>
              /\bHasInvalidNULOrUTF8\s*\(\s*source\s*\)/.test(d),
            ) &&
            liveDisjuncts.some((d) =>
              /\bHasInvalidDecisionCommandStrings\s*\(\s*decisionID\s*,\s*cmd\s*\)/.test(
                d,
              ),
            )
          );
        },
        (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
      );
  }
  if (!valOk || !decideHandlerGuarded || !imHandlersGuarded) {
    violations.push(
      "TypedCard and IM decision handlers must keep recursive hasInvalidNULOrUTF8Value (string/[]any/map[string]any) and validate both path IDs and body/cmd fields returning 400 INVALID_CARD (#1495/#1631).",
    );
  }

  // 3. Team Bot leak_guard.go replaceCaseInsensitive Unicode whitespace redaction (#1491, #1631 G53-8A).
  const replaceFn = extractGoFnG53(loaded.leakGuard, "replaceCaseInsensitive");
  const liveReplace = replaceFn ? stripDeadG53(replaceFn) : "";
  const fallbackFn = extractGoFnG53(
    loaded.leakGuard,
    "replaceCaseInsensitiveRegexFallback",
  );
  const liveFallback = fallbackFn ? stripDeadG53(fallbackFn) : "";
  const compileMatch = /\bregexp\.Compile\s*\(/.exec(liveFallback);
  const compileArgs = compileMatch
    ? readParensG53(
        liveFallback,
        compileMatch.index + compileMatch[0].length - 1,
      )
    : null;
  const handlesUnicodeSpace =
    Boolean(liveReplace) &&
    hasLiveGoIf(
      liveReplace,
      (c) => /\bunicode\.IsSpace\s*\(/.test(c),
      (b) => /\b(?:break|continue|return)\b/.test(stripDeadG53(b)),
    ) &&
    Boolean(compileArgs) &&
    /\\p\{Z\}/.test(compileArgs);
  if (!handlesUnicodeSpace) {
    violations.push(
      "teambot/leak_guard.go replaceCaseInsensitive must match Unicode whitespace via unicode.IsSpace (scoped inside replaceCaseInsensitive) and replaceCaseInsensitiveRegexFallback must retain \\p{Z} (#1491/#1631).",
    );
  }

  // 4. Connector autonomy AFTER WritePolicyAlwaysAllow with no later hold=false,
  //    RevokeRuntimeCategoryAutonomy checked tx.Exec, & SLACK_SEND_MESSAGE text/markdown_text sync (#1512/#1494, #1631 G53-9A/9B/9C).
  const liveConnSvc = stripDeadG53(loaded.connAppSvc);
  const autonomyBind =
    /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*[^\n;{}]*\bevaluateConnectorAutonomyBeforeExecute\s*\(/m.exec(
      liveConnSvc,
    );
  let autonomyGateOk = false;
  if (autonomyBind) {
    const [, irrevVar, lockedVar, disableVar] = autonomyBind;
    const afterBind = liveConnSvc.slice(autonomyBind.index);
    const prepareIdx = afterBind.search(/\bprepareConfirmation\s*\(/);
    const gateSlice =
      prepareIdx >= 0 ? afterBind.slice(0, prepareIdx) : afterBind;
    const irrevRe = new RegExp(`\\b${escReG53(irrevVar)}\\b`);
    const lockedRe = new RegExp(`\\b${escReG53(lockedVar)}\\b`);
    const disableRe = new RegExp(`\\b${escReG53(disableVar)}\\b`);
    const overwritesHoldFalse = /\bhold\s*=\s*false\b/.test(gateSlice);
    const enforcesUnconditionalHold = hasLiveGoIf(
      afterBind,
      (c) => /^\s*hold\s*$/.test(c.trim()),
      (b) => /\breturn\b[^\n]*\bprepareConfirmation\s*\(/.test(stripDeadG53(b)),
    );
    autonomyGateOk =
      prepareIdx > 0 &&
      !overwritesHoldFalse &&
      enforcesUnconditionalHold &&
      hasLiveGoIf(
        gateSlice,
        (c) => irrevRe.test(c),
        (b) =>
          /\bhold\s*=\s*true\b/.test(stripDeadG53(b)) &&
          /\bcanRemember\s*=\s*false\b/.test(stripDeadG53(b)),
      ) &&
      hasLiveGoIf(
        gateSlice,
        (c) => lockedRe.test(c) && disableRe.test(c),
        (b) => /\bhold\s*=\s*true\b/.test(stripDeadG53(b)),
      );
  }

  const editBodyFn = extractGoFnG53(
    loaded.draftPayload,
    "applyEditedBodyToArguments",
  );
  let slackStripsRichFields = false;
  if (editBodyFn) {
    const liveEdit = stripDeadG53(editBodyFn);
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveEdit);
    if (swMatch) {
      const swBody = readBracesG53(
        liveEdit,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const slackCase = extractCasesG53(swBody).find((c) =>
          new RegExp(goStrLitG53("SLACK_SEND_MESSAGE")).test(c.header),
        );
        if (slackCase) {
          const liveCase = stripDeadG53(slackCase.body);
          slackStripsRichFields =
            new RegExp(
              `\\bargs\\s*\\[\\s*${goStrLitG53("markdown_text")}\\s*\\]\\s*=\\s*body\\b`,
            ).test(liveCase) &&
            new RegExp(
              `\\bargs\\s*\\[\\s*${goStrLitG53("text")}\\s*\\]\\s*=\\s*body\\b`,
            ).test(liveCase) &&
            new RegExp(
              `\\bdelete\\s*\\(\\s*args\\s*,\\s*${goStrLitG53("blocks")}\\s*\\)`,
            ).test(liveCase) &&
            new RegExp(
              `\\bdelete\\s*\\(\\s*args\\s*,\\s*${goStrLitG53("attachments")}\\s*\\)`,
            ).test(liveCase);
        }
      }
    }
  }

  const revokeFn = extractGoFnG53(
    loaded.gradAutonomy,
    "RevokeRuntimeCategoryAutonomy",
  );
  let revokeResetsGrants = false;
  if (revokeFn) {
    const liveRevoke = stripDeadG53(revokeFn);
    const execRe =
      /(?:^|[\n;{])[ \t]*(?:[A-Za-z_]\w*\s*,\s*)?(?!_\b)([A-Za-z_]\w*)\s*:?=\s*tx\.Exec\s*\(/gm;
    let em;
    while ((em = execRe.exec(liveRevoke)) !== null) {
      const args = readParensG53(liveRevoke, em.index + em[0].length - 1);
      if (!args) continue;
      if (
        /\bUPDATE\s+external_connection_agent_grants\b/i.test(args) &&
        /\bSET\s+write_policy\s*=\s*'auto'/i.test(args) &&
        /\bwrite_policy\s*=\s*'always_allow'/i.test(args)
      ) {
        const errVar = escReG53(em[1]);
        const afterExec = liveRevoke.slice(
          em.index + em[0].length - 1 + args.length,
        );
        if (
          hasLiveGoIf(
            afterExec,
            (c) => new RegExp(`\\b${errVar}\\s*!=\\s*nil\\b`).test(c),
            (b) => /\breturn\b/.test(stripDeadG53(b)),
          )
        ) {
          revokeResetsGrants = true;
          break;
        }
      }
    }
  }

  if (!autonomyGateOk || !slackStripsRichFields || !revokeResetsGrants) {
    violations.push(
      "Connector autonomy must run evaluateConnectorAutonomyBeforeExecute without subsequent hold=false override, RevokeRuntimeCategoryAutonomy must execute UPDATE external_connection_agent_grants via error-checked tx.Exec, and SLACK_SEND_MESSAGE draft edits must sync markdown_text/text and delete blocks/attachments (#1512/#1494/#1631).",
    );
  }

  return violations;
}

/**
 * Guard 53 (Zero-Debt, PR #1595 + PR #1598, hardened in #1631):
 * Permanently locks Round-38 P0/P1 security fixes across Local-Daemon Auto-Review &
 * Read-Only Sweep, Cross-Stack Teach-a-Task Privacy, and TeamHub PG17/NUL/TeamBot/Autonomy.
 */
export function checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round38-autoreview-sweep-privacy-and-teamhub-boundary";
  const rels = {
    autoReview:
      "apps/computer/local-daemon/internal/permission/autoreview_lingerx.go",
    heuristics: "apps/computer/local-daemon/internal/autoreview/heuristics.go",
    readOnlySweep:
      "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
    serviceKitPrivacy: "packages/service-kit/src/teach-task-privacy.ts",
    domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
    agentCredSvc: "apps/teamhub/internal/agentcredential/service.go",
    enterprisePgRepo:
      "apps/teamhub/internal/enterprise/service/postgres_repository.go",
    decisionVal:
      "apps/teamhub/internal/typedcard/decision_validation_lingerx.go",
    decisionHandlers:
      "apps/teamhub/internal/app/handlers_typed_card_decisions.go",
    imHandlers: "apps/teamhub/internal/app/handlers_im_channels.go",
    leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
    connAppSvc: "apps/teamhub/internal/agentconnectedapps/service.go",
    draftPayload:
      "apps/teamhub/internal/agentconnectedapps/draft_payload_lingerx.go",
    gradAutonomy:
      "apps/teamhub/internal/typedcard/graduated_autonomy_lingerx.go",
  };
  const { missing, loaded } = loadGuard53Sources(repoRoot, guardId, rels);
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
    ...verifyDaemonAutoReviewAndSweepLocks(
      loaded.autoReview,
      loaded.heuristics,
      loaded.readOnlySweep,
    ),
    ...verifyTeachTaskPrivacyParityLocks(
      loaded.serviceKitPrivacy,
      loaded.domHook,
    ),
    ...verifyTeamHubRound38Locks(loaded),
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

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const check = checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary();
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
