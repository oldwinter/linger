#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 54 (Round 39 security & null-boundary lock, PRs #1617, #1618, #1619):
// - TeamHub Round 39 (#1185, #1512, #1491, #1611):
//   * HTML watermark verification fails closed on x/net/html ParseWithOptions errors (512-node nesting cap)
//     in both verifyTopLevelHTMLWatermark & hasVisibleTopLevelTailWatermark, retaining WHATWG scope barriers
//   * PermissionReview blocks canonicalized RCE shell flags (-vettool, script-shell, node-options, etc.)
//     and trailing-slash / segment-level sensitive file paths (.env/, .git/hooks/, etc.)
//   * Team Bot leak guard retains Unicode Cf / U+180E & HTML format entity decoding/stripping
//   * Document shared_tree validates NUL/UTF-8 on all ID and optional ParentID inputs before PostgreSQL
// - Local-Daemon Round 39 (#1610, #1510, #1544, #1543):
//   * Auto-review confines lexical + resolved paths (allowing authorized Library workspaces without symlinks)
//     and restricts explicit local shell grants to read-only commands with confined operands
//   * SecretScrubber scrubs numeric HTML & double-URL encoded echoes via scrubEncodedEchoes
//   * Vault fills recheck sameVaultOrigin across all 3 paths, arm pooled & operation screenshot guards
//     before injection, and extractStructuredPageSection selects the LAST unfenced ### Page block
// - Web Round 39 (#1607, #1608, #1606, #1402):
//   * xterm-attach-session guards JSON.parse frames against null/non-object/array payloads
//   * herdr-core-events guards normalizeTerminalStatus/Foreground/Terminal against non-object payloads
//   * rooms/bootstrap-queries and live-studio filter null entries across tenants, rooms, members, events, agents

import path from "node:path";
import { fileURLToPath } from "node:url";

import { readGoFnBlock } from "./security-boundary-ratchet.mjs";
import { readBalancedBraces } from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG54 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { extractSwitchCaseBodies as extractCasesG54 } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { stripStringLiterals as maskStringsG54 } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
  findGoIfOpenBrace,
  goStringLiteralPattern,
  hasRealNonNullFilterCall,
  isAlwaysFalseExpr,
  loadSourceFiles,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";

function hasLiveGoIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const bIdx = findGoIfOpenBrace(liveCode, m.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(m.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = readBalancedBraces(liveCode, bIdx);
    if (!body) continue;
    if (condPred(cond) && bodyPred(body)) return true;
  }
  return false;
}

function hasTopLevelDisjunct(cond, pred) {
  return splitTopLevelOp(unwrapOuterParens(cond), "||").some(
    (d) => !isAlwaysFalseExpr(d) && pred(unwrapOuterParens(d)),
  );
}

function goVarBoundAndCheckedFailClosed(liveFn, callRe, returnCheckRe) {
  const call = callRe.exec(liveFn);
  if (!call) return false;
  const lineStart = liveFn.lastIndexOf("\n", call.index) + 1;
  const prefix = liveFn.slice(lineStart, call.index);
  const lhs =
    /^\s*(?:[A-Za-z_]\w*\s*,\s*)?(?!_\b)([A-Za-z_]\w*)\s*:?=\s*(?:[A-Za-z_]\w*\.)*$/.exec(
      prefix,
    );
  if (!lhs) return false;
  const errVar = escapeRegex(lhs[1]);
  const callEnd = liveFn.indexOf("\n", call.index);
  const rawAfter = callEnd >= 0 ? liveFn.slice(callEnd + 1) : "";
  const reassignIdx = rawAfter.search(
    new RegExp(
      `(?:^|[\\n;{])[ \\t]*(?:(?:[A-Za-z_]\\w*\\s*,\\s*)?${errVar}\\s*:?=(?!=)|_\\s*=\\s*${errVar}\\b)`,
      "m",
    ),
  );
  const after = reassignIdx >= 0 ? rawAfter.slice(0, reassignIdx) : rawAfter;
  // Require a pure `err != nil` disjunct (reject weakened `err != nil && doc == nil`, #1652 G54-1A).
  return hasLiveGoIf(
    after,
    (cond) =>
      hasTopLevelDisjunct(cond, (d) =>
        new RegExp(`^${errVar}\\s*!=\\s*nil$`).test(d),
      ),
    (body) => returnCheckRe.test(stripDeadFalseBranches(body)),
  );
}

function verifyWatermarkFailClosedAndBarriers(verifyGo, watermarkGo) {
  const violations = [];
  const parseHelperFn = readGoFnBlock(verifyGo, "parseHTMLWithScripting");
  const parseHelperOk =
    !parseHelperFn ||
    /\bParseOptionEnableScripting\s*\(\s*scripting\s*\)/.test(
      stripDeadFalseBranches(parseHelperFn),
    );
  const dualScriptingRe =
    /\[\]bool\s*\{\s*(?:false\s*,\s*true|true\s*,\s*false)\s*\}/;
  const verifyFn = readGoFnBlock(verifyGo, "verifyTopLevelHTMLWatermark");
  const liveVerify = verifyFn ? stripDeadFalseBranches(verifyFn) : "";
  const verifyFailsClosed =
    Boolean(liveVerify) &&
    parseHelperOk &&
    dualScriptingRe.test(liveVerify) &&
    goVarBoundAndCheckedFailClosed(
      liveVerify,
      /\b(?:parseHTMLWithScripting|ParseWithOptions)\s*\(/,
      /\breturn\s+false\b/,
    );

  const tailFn = readGoFnBlock(watermarkGo, "hasVisibleTopLevelTailWatermark");
  const liveTail = tailFn ? stripDeadFalseBranches(tailFn) : "";
  const tailFailsClosed =
    Boolean(liveTail) &&
    dualScriptingRe.test(liveTail) &&
    goVarBoundAndCheckedFailClosed(
      liveTail,
      /\b(?:parseHTMLWithScripting|ParseWithOptions)\s*\(/,
      /\breturn\s+false\b/,
    );

  let barriersDeclared = false;
  const mapMatch = /\bhtmlScopeBarrierTags\s*=\s*map\[string\]bool\s*\{/.exec(
    watermarkGo,
  );
  if (mapMatch) {
    const mapBody = readBalancedBraces(
      watermarkGo,
      mapMatch.index + mapMatch[0].length - 1,
    );
    if (mapBody) {
      barriersDeclared = [
        "html",
        "select",
        "object",
        "marquee",
        "applet",
      ].every((tag) =>
        new RegExp(`${goStringLiteralPattern(tag)}\\s*:\\s*true\\b`).test(
          mapBody,
        ),
      );
    }
  }
  const pushFn = readGoFnBlock(watermarkGo, "push");
  const livePush = pushFn ? stripDeadFalseBranches(pushFn) : "";
  const barriersUsed =
    Boolean(livePush) &&
    hasLiveGoIf(
      livePush,
      (cond) =>
        hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) && /\bhtmlScopeBarrierTags\s*\[\s*tag\s*\]/.test(d),
        ),
      (body) =>
        /\bs\.barrierIndices\s*=\s*append\s*\(\s*s\.barrierIndices\s*,/.test(
          stripDeadFalseBranches(body),
        ),
    );
  const barriersOk = barriersDeclared && barriersUsed;

  if (!verifyFailsClosed || !tailFailsClosed || !barriersOk) {
    violations.push(
      "externalchannel watermark verification must fail closed on pure err != nil under both scripting=false/true in verifyTopLevelHTMLWatermark and hasVisibleTopLevelTailWatermark, and actively consult htmlScopeBarrierTags[tag] in htmlOpenStack.push (#1185/#1652).",
    );
  }
  return violations;
}

function verifyTeamHubShellFlagsAndSensitivePaths(permReviewGo) {
  const violations = [];
  const canonFn = readGoFnBlock(permReviewGo, "canonicalizeShellFlag");
  const liveCanon = canonFn ? stripDeadFalseBranches(canonFn) : "";
  const canonOk =
    Boolean(liveCanon) &&
    /\bstrings\.ToLower\s*\(/.test(liveCanon) &&
    /\bstrings\.TrimLeft\s*\([^\n]*,\s*"-"\s*\)/.test(liveCanon) &&
    /'-'/.test(liveCanon) &&
    /'_'/.test(liveCanon) &&
    /\breturn\s+normFlag\s*,\s*[A-Za-z_]\w*\.String\s*\(\s*\)/.test(liveCanon);

  const flagFn = readGoFnBlock(permReviewGo, "isDangerousShellFlag");
  const liveFlag = flagFn
    ? stripDeadFalseBranches(flagFn).replace(/,\s*\n\s*/g, ", ")
    : "";
  let flagsHardened = false;
  if (liveFlag && canonOk) {
    const canonMatch =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*canonicalizeShellFlag\s*\(/m.exec(
        liveFlag,
      );
    const compactVar = canonMatch ? escapeRegex(canonMatch[2]) : null;
    const blocksConfigPrefixes =
      Boolean(compactVar) &&
      hasLiveGoIf(
        liveFlag,
        (cond) =>
          hasTopLevelDisjunct(
            cond,
            (d) =>
              !/&&/.test(d) &&
              new RegExp(`\\b${compactVar}\\b`).test(d) &&
              new RegExp(goStringLiteralPattern("config.")).test(d),
          ) &&
          hasTopLevelDisjunct(
            cond,
            (d) =>
              !/&&/.test(d) &&
              new RegExp(`\\b${compactVar}\\b`).test(d) &&
              new RegExp(goStringLiteralPattern("npmconfig")).test(d),
          ),
        (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
      );
    const swMatch = compactVar
      ? new RegExp(`\\bswitch\\s+${compactVar}\\s*\\{`).exec(liveFlag)
      : null;
    let rceFlagsBlocked = false;
    if (swMatch) {
      const swBody = readBalancedBraces(
        liveFlag,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractCasesG54(swBody);
        const trueHeaders = clauses
          .filter((c) =>
            /\breturn\s+true\b/.test(stripDeadFalseBranches(c.body)),
          )
          .map((c) => c.header)
          .join("\n");
        const falseHeaders = clauses
          .filter((c) =>
            /\breturn\s+false\b/.test(stripDeadFalseBranches(c.body)),
          )
          .map((c) => c.header)
          .join("\n");
        const requiredFlags = [
          "vettool",
          "scriptshell",
          "onloadscript",
          "initmodule",
          "nodeoptions",
          "require",
          "import",
          "loader",
          "preload",
        ];
        rceFlagsBlocked = requiredFlags.every((flag) => {
          const lit = new RegExp(goStringLiteralPattern(flag));
          return lit.test(trueHeaders) && !lit.test(falseHeaders);
        });
      }
    }
    const exeSwMatch = /\bswitch\s+exe\s*\{/.exec(liveFlag);
    let exeShortFlagsBlocked = false;
    if (exeSwMatch) {
      const exeBody = readBalancedBraces(
        liveFlag,
        exeSwMatch.index + exeSwMatch[0].length - 1,
      );
      if (exeBody) {
        const exeTrueHeaders = extractCasesG54(exeBody)
          .filter((c) =>
            /\breturn\s+true\b/.test(stripDeadFalseBranches(c.body)),
          )
          .map((c) => c.header)
          .join("\n");
        exeShortFlagsBlocked = [
          "go",
          "make",
          "pytest",
          "npm",
          "pnpm",
          "yarn",
          "bun",
          "git",
          "cargo",
        ].every((tool) =>
          new RegExp(goStringLiteralPattern(tool)).test(exeTrueHeaders),
        );
      }
    }
    flagsHardened =
      Boolean(compactVar) &&
      blocksConfigPrefixes &&
      rceFlagsBlocked &&
      exeShortFlagsBlocked;
  }
  if (!flagsHardened) {
    violations.push(
      "permissionreview isDangerousShellFlag must canonicalize shell flags (stripping -/_), reject config./npmconfig overrides, block RCE long flags, and enforce per-exe short-flag blocks across go/make/pytest/npm/pnpm/yarn/bun/git/cargo (#1512/#1652).",
    );
  }

  const pathFn = readGoFnBlock(permReviewGo, "isSensitiveOrEscapingFilePath");
  const livePath = pathFn
    ? stripDeadFalseBranches(pathFn).replace(/,\s*\n\s*/g, ", ")
    : "";
  let candidateSwitchOk = false;
  if (livePath) {
    const candSw = /\bswitch\s+candidate\s*\{/.exec(livePath);
    if (candSw) {
      const candBody = readBalancedBraces(
        livePath,
        candSw.index + candSw[0].length - 1,
      );
      if (candBody) {
        const candTrueHeaders = extractCasesG54(candBody)
          .filter((c) =>
            /\breturn\s+true\b/.test(stripDeadFalseBranches(c.body)),
          )
          .map((c) => c.header)
          .join("\n");
        candidateSwitchOk = [
          ".ssh",
          ".aws",
          ".gnupg",
          ".kube",
          ".git",
          ".bashrc",
          ".zshrc",
          ".profile",
          ".gitconfig",
          ".netrc",
        ].every((name) =>
          new RegExp(goStringLiteralPattern(name)).test(candTrueHeaders),
        );
      }
    }
  }
  const hasTrailingSlashWrap =
    /\b(?:lowerWrapped|wrapped)\s*:?=\s*"\/"\s*\+\s*(?:clean|strings\.Join\s*\([^)]+\))\s*\+\s*"\/"/.test(
      livePath,
    );
  const segLoopNormalizes =
    Boolean(livePath) &&
    hasTrailingSlashWrap &&
    candidateSwitchOk &&
    /\bstrings\.Split\s*\([^\n]*,\s*"\/"\s*\)/.test(livePath) &&
    hasLiveGoIf(
      livePath,
      (cond) =>
        hasTopLevelDisjunct(cond, (d) => /^seg\s*==\s*""$/.test(d)) &&
        hasTopLevelDisjunct(cond, (d) => /^seg\s*==\s*"\."$/.test(d)),
      (body) => /\bcontinue\b/.test(stripDeadFalseBranches(body)),
    ) &&
    hasLiveGoIf(
      livePath,
      (cond) => /\blen\s*\(\s*segs\s*\)\s*(?:==\s*0|<\s*1|<=\s*0)/.test(cond),
      (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
    ) &&
    hasLiveGoIf(
      livePath,
      (cond) =>
        hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(goStringLiteralPattern("/.git/hooks/")).test(d),
        ) &&
        hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(goStringLiteralPattern("/.git/config/")).test(d),
        ),
      (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
    ) &&
    /\bstrings\.TrimRight\s*\(\s*seg\s*,\s*"\. "\s*\)/.test(livePath) &&
    hasLiveGoIf(
      livePath,
      (cond) =>
        hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(`^seg\\s*==\\s*${goStringLiteralPattern(".env")}$`).test(
              d,
            ),
        ) &&
        hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(
              `^segTrim\\s*==\\s*${goStringLiteralPattern(".env")}$`,
            ).test(d),
        ),
      (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
    );
  if (!segLoopNormalizes) {
    violations.push(
      "permissionreview isSensitiveOrEscapingFilePath must wrap clean path with trailing '/', collapse empty/dot segments, check /.git/hooks/ and /.git/config/, trim trailing dots/spaces on .env, and block sensitive dotfiles (.ssh/.bashrc/.zshrc/etc.) in switch candidate (#1512/#1652).",
    );
  }
  return violations;
}

function goCallsHelperAndUsesResult(liveFile, helperName) {
  const esc = escapeRegex(helperName);
  const re = new RegExp(`\\b${esc}\\s*\\(`, "g");
  let m;
  while ((m = re.exec(liveFile)) !== null) {
    const lineStart = liveFile.lastIndexOf("\n", m.index) + 1;
    const prefix = liveFile.slice(lineStart, m.index).trim();
    if (prefix.startsWith("func ")) continue;
    if (/^_\s*(?:,\s*_\s*)*:?=\s*$/.test(prefix)) continue;
    if (prefix === "") continue;
    const assignMatch =
      /^(?!_\b)([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s*:?=\s*$/.exec(prefix);
    if (assignMatch) {
      const varName = assignMatch[1];
      const afterLine = liveFile.indexOf("\n", m.index);
      const rest = afterLine >= 0 ? liveFile.slice(afterLine + 1) : "";
      const nonBlankUse = new RegExp(
        `(?<!_\\s*=\\s*)\\b${escapeRegex(varName)}\\b`,
      );
      if (!nonBlankUse.test(rest)) continue;
    }
    return true;
  }
  return false;
}

function verifyTeamBotUnicodeAndSharedTreeNulLocks(
  leakGuardGo,
  leakUnicodeGo,
  sharedTreeGo,
) {
  const violations = [];
  const formatFn = readGoFnBlock(leakUnicodeGo, "isInvisibleFormatChar");
  const liveFormat = formatFn ? stripDeadFalseBranches(formatFn) : "";
  let invisibleCheckOk = false;
  if (liveFormat) {
    const retMatches = [...liveFormat.matchAll(/\breturn\s+([^\n;{}]+)/g)];
    invisibleCheckOk = retMatches.some((rm) => {
      const disjuncts = splitTopLevelOp(unwrapOuterParens(rm[1]), "||");
      const hasCf = disjuncts.some(
        (d) =>
          !isAlwaysFalseExpr(d) &&
          /\bunicode\.Is\s*\(\s*unicode\.Cf\s*,\s*r\s*\)/.test(d),
      );
      const hasMongolian = disjuncts.some(
        (d) => !isAlwaysFalseExpr(d) && /\br\s*==\s*'\\u180e'/.test(d),
      );
      return hasCf && hasMongolian;
    });
  }
  const quoteFn = readGoFnBlock(leakUnicodeGo, "quoteWordWithFormatInfix");
  const liveQuote = quoteFn ? stripDeadFalseBranches(quoteFn) : "";
  const quoteInfixOk =
    Boolean(liveQuote) &&
    /\bfor\s+[^\n]*\brange\s+word\b/.test(liveQuote) &&
    /\\p\{Cf\}\\x\{180e\}/.test(liveQuote) &&
    /\bregexp\.QuoteMeta\s*\(/.test(liveQuote);

  const decodeFn = readGoFnBlock(
    leakUnicodeGo,
    "decodeSpaceAndFormatHTMLEntities",
  );
  const decodeMapFn = readGoFnBlock(
    leakUnicodeGo,
    "decodeSpaceAndFormatHTMLEntitiesWithMap",
  );
  const liveDecode = decodeFn ? stripDeadFalseBranches(decodeFn) : "";
  const liveDecodeMap = decodeMapFn ? stripDeadFalseBranches(decodeMapFn) : "";
  const decodeBodiesOk =
    Boolean(liveDecode) &&
    /\bconsumeHTMLSpaceOrFormatEntity\s*\(/.test(liveDecode) &&
    /\bhtml\.UnescapeString\s*\(/.test(liveDecode) &&
    /\breturn\s+[A-Za-z_]\w*\.String\s*\(\s*\)\s*,\s*true\b/.test(liveDecode) &&
    Boolean(liveDecodeMap) &&
    /\bconsumeHTMLSpaceOrFormatEntity\s*\(/.test(liveDecodeMap) &&
    /\bhtml\.UnescapeString\s*\(/.test(liveDecodeMap) &&
    /\breturn\s+[A-Za-z_]\w*\.String\s*\(\s*\)\s*,\s*origStart\s*,\s*origEnd\s*,\s*true\b/.test(
      liveDecodeMap,
    );

  const liveLeakGuard = stripDeadFalseBranches(leakGuardGo);
  const requiredUnicodeCallers = [
    "decodeSpaceAndFormatHTMLEntities",
    "stripInvisibleFormatChars",
    "quoteWordWithFormatInfix",
    "decodeSpaceAndFormatHTMLEntitiesWithMap",
  ];
  const allCallersLive = requiredUnicodeCallers.every((name) =>
    goCallsHelperAndUsesResult(liveLeakGuard, name),
  );
  const postRedactionCfRecheckOk = hasLiveGoIf(
    liveLeakGuard,
    (cond) => /\brawMatched\b/.test(cond) && /\bneedSanitized\b/.test(cond),
    (body) => {
      const liveB = stripDeadFalseBranches(body);
      return (
        /\bdecodeSpaceAndFormatHTMLEntities\s*\(\s*sanitized\s*\)/.test(
          liveB,
        ) &&
        /\bstripInvisibleFormatChars\s*\(/.test(liveB) &&
        /\breplaceInvisibleFormatCharsWithSpace\s*\(/.test(liveB) &&
        /\bviews\s*=\s*append\s*\(\s*views\s*,/.test(liveB)
      );
    },
  );
  if (
    !invisibleCheckOk ||
    !quoteInfixOk ||
    !decodeBodiesOk ||
    !allCallersLive ||
    !postRedactionCfRecheckOk
  ) {
    violations.push(
      "teambot leak_guard must keep non-empty isInvisibleFormatChar/quoteWordWithFormatInfix/decodeSpaceAndFormatHTMLEntities(*WithMap) implementations and retain the post-redaction Cf second-pass recheck on sanitized text (#1491/#1652).",
    );
  }

  const optParentFn = readGoFnBlock(sharedTreeGo, "invalidOptionalParentID");
  const liveOptParent = optParentFn ? stripDeadFalseBranches(optParentFn) : "";
  const optParentOk =
    Boolean(liveOptParent) &&
    /\breturn\s+parentID\s*!=\s*nil\s*&&\s*\(\s*\*parentID\s*==\s*""\s*\|\|\s*invalidDocumentText\s*\(\s*\*parentID\s*\)\s*\)/.test(
      liveOptParent,
    );

  const sharedMethods = [
    {
      name: "GetSharedTree",
      requiredIds: ["accountID", "tenantID"],
      needsParent: false,
      extraRe: null,
      dbRe: /\bs\.pool\.Query\s*\(/,
    },
    {
      name: "CreateSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID"],
      needsParent: true,
      extraRe: /^!\s*validFolderName\s*\(\s*input\.Name\s*\)$/,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "UpdateSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID", "input.FolderID"],
      needsParent: true,
      extraRe: /^!\s*folderUpdateNameValid\s*\(\s*input\.Name\s*\)$/,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "DeleteSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID", "input.FolderID"],
      needsParent: false,
      extraRe: null,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "MoveSharedDocument",
      requiredIds: ["input.AccountID", "input.TenantID", "input.DocumentID"],
      needsParent: true,
      extraRe: null,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
  ];
  const badMethods = [];
  for (const spec of sharedMethods) {
    const fn = readGoFnBlock(sharedTreeGo, spec.name);
    if (!fn) {
      badMethods.push(spec.name);
      continue;
    }
    const liveFn = stripDeadFalseBranches(fn);
    const dbMatch = spec.dbRe.exec(liveFn);
    const preDb = dbMatch ? liveFn.slice(0, dbMatch.index) : liveFn;
    const guardsInvalid = hasLiveGoIf(
      preDb,
      (cond) =>
        spec.requiredIds.every((idExpr) =>
          hasTopLevelDisjunct(cond, (d) =>
            new RegExp(
              `^invalidDocumentText\\s*\\(\\s*${escapeRegex(idExpr)}\\s*\\)$`,
            ).test(d),
          ),
        ) &&
        (!spec.needsParent ||
          hasTopLevelDisjunct(cond, (d) =>
            /^invalidOptionalParentID\s*\(\s*input\.ParentID\s*\)$/.test(d),
          )) &&
        (!spec.extraRe ||
          hasTopLevelDisjunct(cond, (d) => spec.extraRe.test(d))),
      (body) => /\breturn\b[^\n]*\bErrInvalidInput\b/.test(body),
    );
    if (!guardsInvalid) badMethods.push(spec.name);
  }
  if (!optParentOk || badMethods.length > 0) {
    violations.push(
      `document/shared_tree.go must keep invalidOptionalParentID and reject NUL/invalid UTF-8 inputs with ErrInvalidInput before PostgreSQL in all 5 methods (failed: ${badMethods.join(", ") || "invalidOptionalParentID"}) (#1611).`,
    );
  }
  return violations;
}

function verifyDaemonAutoReviewAndVaultLocks(
  autoReviewGo,
  memoryGo,
  credVaultGo,
  evidenceGo,
) {
  const violations = [];

  // 1. #1610 / #1510: autoReviewPathConfined, autoReviewFileTargetAllowed, autoReviewShellStepAllowed
  const confinedFn = readGoFnBlock(autoReviewGo, "autoReviewPathConfined");
  const liveConfined = confinedFn ? stripDeadFalseBranches(confinedFn) : "";
  const confinedOk =
    Boolean(liveConfined) &&
    hasLiveGoIf(
      liveConfined,
      (cond) =>
        /\bfilepath\.IsAbs\s*\(\s*workspace\s*\)/.test(cond) &&
        new RegExp(goStringLiteralPattern("..")).test(cond),
      (body) => /\breturn\s+false\b/.test(body),
    ) &&
    /\bos\.Stat\s*\(\s*workspace\s*\)/.test(liveConfined) &&
    /\breturn\s+err\s*==\s*nil\s*&&\s*info\.IsDir\s*\(\s*\)\s*&&\s*confineSweepPath\s*\(\s*target\s*,\s*workspace\s*\)\s*==\s*""/.test(
      liveConfined,
    );

  const fileTargetFn = readGoFnBlock(
    autoReviewGo,
    "autoReviewFileTargetAllowed",
  );
  const liveFileTarget = fileTargetFn
    ? stripDeadFalseBranches(fileTargetFn)
    : "";
  const fileTargetOk =
    Boolean(liveFileTarget) &&
    hasLiveGoIf(
      liveFileTarget,
      (cond) =>
        /!\s*autoReviewPathConfined\s*\(\s*target\s*,\s*workspace\s*\)/.test(
          cond,
        ),
      (body) => /\breturn\s+false\b/.test(body),
    ) &&
    /\breturn\s+ordinaryWorkspacePath\s*\(\s*target\s*,\s*workspace\s*,\s*workspace\s*,\s*nil\s*\)/.test(
      liveFileTarget,
    );

  const shellCmdFn = readGoFnBlock(
    autoReviewGo,
    "autoReviewShellCommandAllowed",
  );
  const liveShellCmd = shellCmdFn ? stripDeadFalseBranches(shellCmdFn) : "";
  const shellCwdConfined =
    Boolean(liveShellCmd) &&
    hasLiveGoIf(
      liveShellCmd,
      (cond) => /\bcwd\s*!=\s*""/.test(cond),
      (body) => {
        const liveB = stripDeadFalseBranches(body);
        return (
          hasLiveGoIf(
            liveB,
            (c) =>
              /!\s*autoReviewPathConfined\s*\(\s*cwd\s*,\s*workspace\s*\)/.test(
                c,
              ),
            (b) => /\breturn\s+false\b/.test(stripDeadFalseBranches(b)),
          ) && /\bworkspace\s*=\s*cwd\b/.test(liveB)
        );
      },
    );

  const shellStepFn = readGoFnBlock(autoReviewGo, "autoReviewShellStepAllowed");
  const liveShellStep = shellStepFn ? stripDeadFalseBranches(shellStepFn) : "";
  let shellStepOk = false;
  if (liveShellStep) {
    const swMatch = /\bswitch\s+step\.words\[0\]\s*\{/.exec(liveShellStep);
    if (swMatch) {
      const swBody = readBalancedBraces(
        liveShellStep,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractCasesG54(swBody);
        const defaultFailsClosed = clauses.some(
          (c) =>
            /\bdefault\b/.test(c.header) &&
            /\breturn\s+false\b/.test(stripDeadFalseBranches(c.body)),
        );
        const strictReadOnlyExes = new Set([
          "pwd",
          "ls",
          "cat",
          "head",
          "tail",
          "wc",
        ]);
        const allowedHeaders = clauses
          .filter((c) => !/\bdefault\b/.test(c.header))
          .map((c) => c.header)
          .join("\n");
        const listedExes = [...allowedHeaders.matchAll(/"([^"]+)"/g)].map(
          (m) => m[1],
        );
        const onlyReadOnlyExes =
          listedExes.length > 0 &&
          listedExes.every((exe) => strictReadOnlyExes.has(exe));
        const checksOperands = hasLiveGoIf(
          liveShellStep.slice(swMatch.index + swBody.length),
          (cond) =>
            /!\s*autoReviewShellTokenValueSafe\s*\(\s*arg\s*,\s*workspace\s*\)/.test(
              cond,
            ),
          (body) => /\breturn\s+false\b/.test(body),
        );
        shellStepOk = defaultFailsClosed && onlyReadOnlyExes && checksOperands;
      }
    }
  }
  if (!confinedOk || !fileTargetOk || !shellCwdConfined || !shellStepOk) {
    violations.push(
      "local-daemon permission/autoreview_lingerx.go must keep lexical+resolved autoReviewPathConfined, ordinaryWorkspacePath check, cwd confinement in autoReviewShellCommandAllowed, and strict read-only allowlist (pwd/ls/cat/head/tail/wc only) in autoReviewShellStepAllowed (#1610/#1510/#1652).",
    );
  }

  // 2. #1544: ScrubString -> scrubEncodedEchoes (multi-pass numeric HTML + double URL decoding)
  const scrubFn = readGoFnBlock(memoryGo, "ScrubString");
  const echoFn = readGoFnBlock(memoryGo, "scrubEncodedEchoes");
  const liveScrub = scrubFn ? stripDeadFalseBranches(scrubFn) : "";
  const liveEcho = echoFn ? stripDeadFalseBranches(echoFn) : "";
  const scrubCallsEcho =
    Boolean(liveScrub) &&
    /\bout\s*=\s*scrubEncodedEchoes\s*\(\s*out\s*,\s*tokens\s*,\s*encodedEcho\s*\)/.test(
      liveScrub,
    ) &&
    /\bout\s*=\s*scrubEncodedEchoes\s*\(\s*out\s*,\s*tokens\s*,\s*encodedQueryEcho\s*\)/.test(
      liveScrub,
    ) &&
    /\breturn\s+out\s*\}\s*$/.test(liveScrub);
  const rangePassMatch = /\bfor\s+range\s+(\d+)\s*\{/.exec(liveEcho);
  const loopPassMatch = /\bfor\s+\w+\s*:=\s*0\s*;\s*\w+\s*<\s*(\d+)\s*;/.exec(
    liveEcho,
  );
  const multiPassCount = Number(
    rangePassMatch?.[1] ?? loopPassMatch?.[1] ?? "0",
  );
  const echoDecodesBoth =
    Boolean(liveEcho) &&
    multiPassCount >= 2 &&
    /\bhtml\.UnescapeString\s*\(/.test(liveEcho) &&
    /\burl\.QueryUnescape\s*\(/.test(liveEcho) &&
    /\bRedactedPlaceholder\b/.test(liveEcho);
  if (!scrubCallsEcho || !echoDecodesBoth) {
    violations.push(
      "credentialvault/memory.go ScrubString must invoke multi-pass (>=2) scrubEncodedEchoes for both encodedEcho and encodedQueryEcho, decoding HTML entities and URL escapes back to original spans (#1544/#1652).",
    );
  }

  // 3. #1543: extractStructuredPageSection selects the LAST unfenced ### Page (resetting section = section[:0], NO early break)
  const extractFn = readGoFnBlock(evidenceGo, "extractStructuredPageSection");
  const liveExtract = extractFn ? stripDeadFalseBranches(extractFn) : "";
  const inFenceIdx = liveExtract.search(/\bif\s+inFence\s*\{\s*continue\s*\}/);
  const pageHeaderIdx = liveExtract.search(
    new RegExp(goStringLiteralPattern("### Page")),
  );
  const afterInFence = inFenceIdx >= 0 ? liveExtract.slice(inFenceIdx) : "";
  const lastUnfencedWins =
    Boolean(liveExtract) &&
    inFenceIdx >= 0 &&
    pageHeaderIdx > inFenceIdx &&
    !/\bbreak\b/.test(afterInFence) &&
    hasLiveGoIf(
      afterInFence,
      (cond) => new RegExp(goStringLiteralPattern("### Page")).test(cond),
      (body) =>
        /\bsection\s*=\s*(?:section\s*\[\s*:\s*0\s*\]|nil\b)/.test(body) &&
        /\bcollecting\s*=\s*true\b/.test(body),
    );
  if (!lastUnfencedWins) {
    violations.push(
      'localtools/evidence.go extractStructuredPageSection must reset section = section[:0] on each unfenced "### Page" heading without breaking early so Playwright\'s final authoritative metadata wins (#1543/#1652).',
    );
  }

  // 4. #1543 & #1544: sameVaultOrigin (live.User != nil + MatchDomain + returned MatchExpectedPageURL) on all 3 fill paths + screenshot guards
  const sameOriginFn = readGoFnBlock(credVaultGo, "sameVaultOrigin");
  const liveSameOrigin = sameOriginFn
    ? stripDeadFalseBranches(sameOriginFn)
    : "";
  const sameOriginBodyOk =
    Boolean(liveSameOrigin) &&
    hasLiveGoIf(
      liveSameOrigin,
      (cond) =>
        hasTopLevelDisjunct(cond, (d) => /^err\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(cond, (d) => /^live\.User\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(cond, (d) =>
          /^!\s*(?:credentialvault\.)?MatchDomain\s*\(\s*evalURL\s*,\s*live\.Hostname\s*\(\s*\)\s*\)$/.test(
            d,
          ),
        ),
      (body) => /\breturn\s+false\b/.test(stripDeadFalseBranches(body)),
    ) &&
    /\breturn\s+(?:credentialvault\.)?MatchExpectedPageURL\s*\(\s*evalURL\s*,[^\n]*\)\s*==\s*nil\b/.test(
      liveSameOrigin,
    );

  const missingOriginPaths = [];
  for (const fnName of [
    "vaultFillCall",
    "resolveVaultPlaceholders",
    "ExecuteSecureFormFill",
  ]) {
    const fn = readGoFnBlock(credVaultGo, fnName);
    const liveFn = fn ? stripDeadFalseBranches(maskStringsG54(fn)) : "";
    const checksOrigin =
      Boolean(liveFn) &&
      hasLiveGoIf(
        liveFn,
        (cond) =>
          /!\s*sameVaultOrigin\s*\(\s*liveURL\s*,\s*evalURL\s*\)/.test(cond),
        (body) => /\breturn\b/.test(body),
      );
    if (!checksOrigin) missingOriginPaths.push(fnName);
  }
  if (!sameOriginBodyOk || missingOriginPaths.length > 0) {
    violations.push(
      `localtools/credential_vault.go must keep live.User != nil + MatchDomain + returned MatchExpectedPageURL == nil in sameVaultOrigin and enforce it across all 3 fill paths (missing: ${missingOriginPaths.join(", ") || "sameVaultOrigin"}) (#1543/#1652).`,
    );
  }

  const suppressFn = readGoFnBlock(credVaultGo, "isVaultScreenshotSuppressed");
  const liveSuppress = suppressFn ? stripDeadFalseBranches(suppressFn) : "";
  const suppressChecksAll =
    Boolean(liveSuppress) &&
    hasLiveGoIf(
      liveSuppress,
      (c) => /\bvaultFillInFlight\.Load\s*\(\s*\)\s*>\s*0/.test(c),
      (b) => /\breturn\s+true\b/.test(stripDeadFalseBranches(b)),
    ) &&
    hasLiveGoIf(
      liveSuppress,
      (c) => /\bvaultInjectionInFlight\.Load\s*\(\s*\)\s*>\s*0/.test(c),
      (b) => /\breturn\s+true\b/.test(stripDeadFalseBranches(b)),
    ) &&
    hasLiveGoIf(
      liveSuppress,
      (c) => /\bpooledVaultGuards\.Load\s*\(/.test(c),
      (b) => /\breturn\s+true\b/.test(stripDeadFalseBranches(b)),
    );

  const execFillFn = readGoFnBlock(credVaultGo, "ExecuteSecureFormFill");
  const liveExecFill = execFillFn
    ? stripDeadFalseBranches(maskStringsG54(execFillFn))
    : "";
  let secureFormScreenshotGuarded = false;
  if (liveExecFill) {
    const pwIdx = liveExecFill.search(/\bpwFields\b/);
    const tailAfterPw = pwIdx >= 0 ? liveExecFill.slice(pwIdx) : liveExecFill;
    const injectRel = tailAfterPw.search(
      /\b(?:client\.request|injectFieldsViaBrowser)\s*\(/,
    );
    const injectIdx = pwIdx >= 0 && injectRel >= 0 ? pwIdx + injectRel : -1;
    const preInject = injectIdx >= 0 ? liveExecFill.slice(0, injectIdx) : "";
    const opGuardRe = /\bif\b/g;
    let armsOp = false;
    let armsPooled = false;
    let gm;
    while ((gm = opGuardRe.exec(preInject)) !== null) {
      const bIdx = findGoIfOpenBrace(preInject, gm.index + 2);
      if (bIdx < 0) continue;
      const cond = preInject.slice(gm.index + 2, bIdx);
      if (isAlwaysFalseExpr(cond)) continue;
      const body = readBalancedBraces(preInject, bIdx);
      if (!body) continue;
      if (
        /\bop\s*!=\s*nil\b/.test(cond) &&
        /\bop\.recordVaultSecretFilled\s*\(\s*liveURL\s*\)/.test(body)
      ) {
        armsOp = true;
        const afterIf = preInject.slice(bIdx + body.length).trimStart();
        if (/^else\b/.test(afterIf)) {
          const eb = findGoIfOpenBrace(afterIf, 4);
          const elseBody = eb >= 0 ? readBalancedBraces(afterIf, eb) : "";
          if (
            elseBody &&
            /\bm\.guardPooledVaultFill\s*\(\s*client\.agentID\s*\)/.test(
              elseBody,
            )
          ) {
            armsPooled = true;
          }
        }
      }
      if (
        /\bop\s*==\s*nil\b/.test(cond) &&
        /\bm\.guardPooledVaultFill\s*\(\s*client\.agentID\s*\)/.test(body)
      ) {
        armsPooled = true;
      }
    }
    secureFormScreenshotGuarded = injectIdx > 0 && armsOp && armsPooled;
  }
  if (!secureFormScreenshotGuarded || !suppressChecksAll) {
    violations.push(
      "localtools/credential_vault.go ExecuteSecureFormFill must arm both op.recordVaultSecretFilled(liveURL) and m.guardPooledVaultFill(client.agentID) before injection, and isVaultScreenshotSuppressed must check vaultFillInFlight, vaultInjectionInFlight, and pooledVaultGuards (#1544/#1652).",
    );
  }

  return violations;
}

function hasLiveTsIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const condParens = readBalancedParens(liveCode, openIdx);
    if (!condParens) continue;
    const cond = condParens.slice(1, -1);
    if (isAlwaysFalseExpr(cond)) continue;
    const afterCond = liveCode.slice(openIdx + condParens.length).trimStart();
    let body;
    if (afterCond.startsWith("{")) {
      body = readBalancedBraces(afterCond, 0) ?? "";
    } else {
      const semi = afterCond.search(/[;\n]/);
      body = semi >= 0 ? afterCond.slice(0, semi) : afterCond;
    }
    if (condPred(cond) && bodyPred(body)) return true;
  }
  return false;
}

function tsFnFiltersAndReturnsItems(fileSrc, fnName) {
  const fn = extractTsFnG54(fileSrc, fnName);
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(fn);
  const bindMatch = /\bconst\s+(\w+)\s*=\s*rawItems\.filter\s*\(/.exec(liveFn);
  if (!bindMatch) return false;
  const itemsVar = escapeRegex(bindMatch[1]);
  const openIdx = bindMatch.index + bindMatch[0].length - 1;
  if (!hasRealNonNullFilterCall(liveFn, openIdx, fileSrc)) return false;
  const afterBind = liveFn.slice(openIdx);
  // Require the filtered variable to be returned in `{ ...obj, items }` with no trailing spread overwrite (#1652 G54-8C).
  const objRe = new RegExp(
    `\\{\\s*\\.\\.\\.\\w+\\s*,\\s*(?:items\\s*:\\s*${itemsVar}|${itemsVar})\\s*,?\\s*\\}`,
  );
  return objRe.test(afterBind);
}

function verifyWebRound39NullLocks(loaded) {
  const violations = [];

  // 1. #1607: xterm-attach-session guards JSON.parse(event.data) via top-level || disjuncts (#1652 G54-8B)
  const liveXterm = stripDeadFalseBranches(loaded.xtermSession);
  const parseMatch = /\b(\w+)\s*=\s*JSON\.parse\s*\(\s*event\.data\s*\)/.exec(
    liveXterm,
  );
  let xtermGuarded = false;
  if (parseMatch) {
    const v = escapeRegex(parseMatch[1]);
    const afterParse = liveXterm.slice(parseMatch.index + parseMatch[0].length);
    const typeReadIdx = afterParse.search(
      new RegExp(`\\b(?:const|let)\\s+\\w+\\s*=\\s*${v}\\b|\\bswitch\\s*\\(`),
    );
    const guardWindow =
      typeReadIdx >= 0 ? afterParse.slice(0, typeReadIdx) : afterParse;
    xtermGuarded = hasLiveTsIf(
      guardWindow,
      (cond) =>
        hasTopLevelDisjunct(cond, (d) => new RegExp(`^!\\s*${v}$`).test(d)) &&
        hasTopLevelDisjunct(cond, (d) =>
          new RegExp(`^typeof\\s+${v}\\s*!==?\\s*["']object["']$`).test(d),
        ) &&
        hasTopLevelDisjunct(cond, (d) =>
          new RegExp(`^Array\\.isArray\\s*\\(\\s*${v}\\s*\\)$`).test(d),
        ),
      (body) => /\breturn\b/.test(body),
    );
  }
  if (!xtermGuarded) {
    violations.push(
      "herdr-core/xterm-attach-session.ts must reject null, non-object, and array JSON.parse(event.data) frames via top-level || disjuncts with early return before dispatching message types (#1607/#1652).",
    );
  }

  // 2. #1607/#1608: herdr-core-events normalizers, status-pill.tsx, and launch-terminal-dialog.tsx
  const hasImportedIsRecord =
    /\bimport\s+[^;]*\bisRecord\b[^;]*from\s+["']@linger\/service-kit["']/.test(
      loaded.herdrEvents,
    );
  const missingNormalizers = [];
  for (const fnName of [
    "normalizeTerminalStatus",
    "normalizeTerminalForeground",
    "normalizeHerdrCoreTerminal",
  ]) {
    const fn = extractTsFnG54(loaded.herdrEvents, fnName);
    const liveFn = fn ? stripDeadFalseBranches(fn) : "";
    const guarded =
      Boolean(liveFn) &&
      hasLiveTsIf(
        liveFn,
        (cond) =>
          (hasImportedIsRecord &&
            hasTopLevelDisjunct(cond, (d) =>
              /^!\s*isRecord\s*\(\s*value\s*\)$/.test(d),
            )) ||
          (hasTopLevelDisjunct(cond, (d) => /^!\s*value$/.test(d)) &&
            hasTopLevelDisjunct(cond, (d) =>
              /^typeof\s+value\s*!==?\s*["']object["']$/.test(d),
            )),
        (body) => /\breturn\s+null\b/.test(body),
      );
    if (!guarded) missingNormalizers.push(fnName);
  }

  const trimFn = extractTsFnG54(loaded.statusPill, "trimOptionalString");
  const pillFn = extractTsFnG54(loaded.statusPill, "HerdrCoreStatusPill");
  const liveTrim = trimFn ? stripDeadFalseBranches(trimFn) : "";
  const livePill = pillFn ? stripDeadFalseBranches(pillFn) : "";
  const statusPillOk =
    Boolean(liveTrim) &&
    hasLiveTsIf(
      liveTrim,
      (c) => /typeof\s+value\s*!==?\s*["']string["']/.test(c),
      (b) => /\breturn\s+undefined\b/.test(b),
    ) &&
    Boolean(livePill) &&
    /\btrimOptionalString\s*\(\s*terminal\.status\?\.msg\s*\)/.test(livePill) &&
    /\btypeof\s+rawProgress\s*===?\s*["']number["']\s*&&\s*Number\.isFinite\s*\(\s*rawProgress\s*\)/.test(
      livePill,
    );

  const fmtCmdFn = extractTsFnG54(loaded.launchDialog, "formatTemplateCommand");
  const liveFmtCmd = fmtCmdFn ? stripDeadFalseBranches(fmtCmdFn) : "";
  const liveDialog = stripDeadFalseBranches(loaded.launchDialog);
  const tplFilter = /\btemplates\.filter\s*\(/.exec(liveDialog);
  const machFilter = /\bmachines\.filter\s*\(/.exec(liveDialog);
  const launchDialogOk =
    Boolean(liveFmtCmd) &&
    /\btypeof\s+command\s*===?\s*["']string["']/.test(liveFmtCmd) &&
    /\bArray\.isArray\s*\(\s*command\s*\)/.test(liveFmtCmd) &&
    Boolean(tplFilter) &&
    hasRealNonNullFilterCall(
      liveDialog,
      tplFilter.index + tplFilter[0].length - 1,
      loaded.launchDialog,
    ) &&
    Boolean(machFilter) &&
    hasRealNonNullFilterCall(
      liveDialog,
      machFilter.index + machFilter[0].length - 1,
      loaded.launchDialog,
    );

  if (missingNormalizers.length > 0 || !statusPillOk || !launchDialogOk) {
    violations.push(
      `herdr-core-events.ts (${missingNormalizers.join(", ") || "ok"}), status-pill.tsx, and launch-terminal-dialog.tsx must guard non-record/non-string payloads (#1607/#1608/#1652).`,
    );
  }

  // 3. #1606: rooms/bootstrap-queries (all 4 functions including requireTenantAgentPageScope) & webhooks-management-section.tsx
  const missingRoomFilters = [];
  for (const fnName of [
    "teamHubTenantsQueryOptions",
    "tenantRoomsQueryOptions",
    "requireMemberPageScope",
    "requireTenantAgentPageScope",
  ]) {
    if (!tsFnFiltersAndReturnsItems(loaded.bootstrapQueries, fnName)) {
      missingRoomFilters.push(fnName);
    }
  }
  const liveWebhooks = stripDeadFalseBranches(loaded.webhooksSection);
  const webhookFiltersOk = [
    /\btenantsQuery\.data\.items\.filter\s*\(/,
    /\broomsQuery\.data\??\.items\s*:\s*\[\]\s*\)\s*\.filter\s*\(/,
    /\bagentsQuery\.data\??\.items\s*:\s*\[\]\s*\)\s*\.filter\s*\(/,
    /\bcurrent\.items\.filter\s*\(/,
  ].every((re) => {
    const m = re.exec(liveWebhooks);
    return (
      Boolean(m) &&
      hasRealNonNullFilterCall(
        liveWebhooks,
        m.index + m[0].length - 1,
        loaded.webhooksSection,
      )
    );
  });
  if (missingRoomFilters.length > 0 || !webhookFiltersOk) {
    violations.push(
      `rooms/bootstrap-queries.ts (failed: ${missingRoomFilters.join(", ") || "none"}) and webhooks-management-section.tsx must apply and return verified non-null filtered items (#1606/#1652).`,
    );
  }

  // 4. #1402: live-studio filters null timelapse.events (with no trailing ...source overwrite!) and current.agents
  const tlFn = extractTsFnG54(
    loaded.liveStudioQueries,
    "normalizeLiveStudioTimelapse",
  );
  const liveTl = tlFn ? stripDeadFalseBranches(tlFn) : "";
  let timelapseOk = false;
  if (liveTl) {
    const retObjMatch = /\breturn\s*\{/.exec(liveTl);
    const retObj = retObjMatch
      ? readBalancedBraces(
          liveTl,
          retObjMatch.index + retObjMatch[0].length - 1,
        )
      : "";
    const evFilterMatch = retObj
      ? /\bsource\.events\.filter\s*\(/.exec(retObj)
      : null;
    const eventsKeyIdx = retObj ? retObj.search(/\bevents\s*:/) : -1;
    const trailingSpreadOverwritesEvents =
      eventsKeyIdx >= 0 &&
      /\.\.\.\s*\(?\s*source\b/.test(retObj.slice(eventsKeyIdx));
    timelapseOk =
      Boolean(evFilterMatch) &&
      !trailingSpreadOverwritesEvents &&
      hasRealNonNullFilterCall(
        retObj,
        evFilterMatch.index + evFilterMatch[0].length - 1,
        loaded.liveStudioQueries,
      );
  }
  const liveDrawer = stripDeadFalseBranches(loaded.approvalDrawer);
  const rawAgentsMap = /\bcurrent\.agents\s*\.map\s*\(/.test(liveDrawer);
  const agentsFilterMatch = /\bcurrent\.agents\s*\.filter\s*\(/.exec(
    liveDrawer,
  );
  const drawerAgentsOk =
    !rawAgentsMap &&
    Boolean(agentsFilterMatch) &&
    hasRealNonNullFilterCall(
      liveDrawer,
      agentsFilterMatch.index + agentsFilterMatch[0].length - 1,
      loaded.approvalDrawer,
    );
  if (!timelapseOk || !drawerAgentsOk) {
    violations.push(
      "live-studio/queries.ts (normalizeLiveStudioTimelapse, with no trailing ...source overwrite) and studio-approval-drawer.tsx (current.agents) must apply verified non-null filters (#1402/#1652).",
    );
  }

  return violations;
}

/**
 * Guard 54 (PRs #1617 + #1618 + #1619 Round 39 zero-debt lock):
 * Permanently locks TeamHub (#1185, #1512, #1491, #1611), Local-Daemon
 * (#1610, #1510, #1544, #1543), and Web (#1607, #1608, #1606, #1402)
 * P0/P1 security and null-hydration fixes.
 */
export function checkRound39SecurityAndNullBoundaryLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round39-security-and-null-boundary-lock";
  const rels = {
    watermarkVerify:
      "apps/teamhub/internal/externalchannel/watermark_verify.go",
    watermark: "apps/teamhub/internal/externalchannel/watermark.go",
    permReview: "apps/teamhub/internal/permissionreview/autoreview_lingerx.go",
    leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
    leakUnicode: "apps/teamhub/internal/teambot/leak_guard_unicode.go",
    sharedTree: "apps/teamhub/internal/document/shared_tree.go",
    daemonAutoReview:
      "apps/computer/local-daemon/internal/permission/autoreview_lingerx.go",
    vaultMemory:
      "apps/computer/local-daemon/internal/credentialvault/memory.go",
    credVault:
      "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
    evidence:
      "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
    xtermSession: "apps/web/src/features/herdr-core/xterm-attach-session.ts",
    herdrEvents: "apps/web/src/features/herdr-core/herdr-core-events.ts",
    statusPill: "apps/web/src/features/herdr-core/status-pill.tsx",
    launchDialog: "apps/web/src/features/herdr-core/launch-terminal-dialog.tsx",
    bootstrapQueries: "apps/web/src/features/rooms/bootstrap-queries.ts",
    webhooksSection:
      "apps/web/src/features/webhooks/webhooks-management-section.tsx",
    liveStudioQueries: "apps/web/src/features/live-studio/queries.ts",
    approvalDrawer:
      "apps/web/src/features/live-studio/studio-approval-drawer.tsx",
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

  const violations = [
    ...verifyWatermarkFailClosedAndBarriers(
      loaded.watermarkVerify,
      loaded.watermark,
    ),
    ...verifyTeamHubShellFlagsAndSensitivePaths(loaded.permReview),
    ...verifyTeamBotUnicodeAndSharedTreeNulLocks(
      loaded.leakGuard,
      loaded.leakUnicode,
      loaded.sharedTree,
    ),
    ...verifyDaemonAutoReviewAndVaultLocks(
      loaded.daemonAutoReview,
      loaded.vaultMemory,
      loaded.credVault,
      loaded.evidence,
    ),
    ...verifyWebRound39NullLocks(loaded),
  ].map((msg) => `[${guardId}] ${msg}`);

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

function main() {
  const result = checkRound39SecurityAndNullBoundaryLock();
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
