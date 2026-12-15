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
  return hasLiveGoIf(
    after,
    (cond) => new RegExp(`\\b${errVar}\\s*!=\\s*nil\\b`).test(cond),
    (body) => returnCheckRe.test(stripDeadFalseBranches(body)),
  );
}

function verifyWatermarkFailClosedAndBarriers(verifyGo, watermarkGo) {
  const violations = [];
  const verifyFn = readGoFnBlock(verifyGo, "verifyTopLevelHTMLWatermark");
  const liveVerify = verifyFn ? stripDeadFalseBranches(verifyFn) : "";
  const verifyFailsClosed =
    Boolean(liveVerify) &&
    goVarBoundAndCheckedFailClosed(
      liveVerify,
      /\b(?:parseHTMLWithScripting|ParseWithOptions)\s*\(/,
      /\breturn\s+false\b/,
    );

  const tailFn = readGoFnBlock(watermarkGo, "hasVisibleTopLevelTailWatermark");
  const liveTail = tailFn ? stripDeadFalseBranches(tailFn) : "";
  const tailFailsClosed =
    Boolean(liveTail) &&
    goVarBoundAndCheckedFailClosed(
      liveTail,
      /\b(?:parseHTMLWithScripting|ParseWithOptions)\s*\(/,
      /\breturn\s+false\b/,
    );

  let barriersOk = false;
  const mapMatch = /\bhtmlScopeBarrierTags\s*=\s*map\[string\]bool\s*\{/.exec(
    watermarkGo,
  );
  if (mapMatch) {
    const mapBody = readBalancedBraces(
      watermarkGo,
      mapMatch.index + mapMatch[0].length - 1,
    );
    if (mapBody) {
      barriersOk = ["html", "select", "object", "marquee", "applet"].every(
        (tag) =>
          new RegExp(`${goStringLiteralPattern(tag)}\\s*:\\s*true\\b`).test(
            mapBody,
          ),
      );
    }
  }

  if (!verifyFailsClosed || !tailFailsClosed || !barriersOk) {
    violations.push(
      "externalchannel watermark verification must fail closed (return false) on HTML parser errors (512-node nesting cap) in both verifyTopLevelHTMLWatermark and hasVisibleTopLevelTailWatermark and retain WHATWG scope barriers html/select/object/marquee/applet (#1185).",
    );
  }
  return violations;
}

function verifyTeamHubShellFlagsAndSensitivePaths(permReviewGo) {
  const violations = [];
  const flagFn = readGoFnBlock(permReviewGo, "isDangerousShellFlag");
  const liveFlag = flagFn
    ? stripDeadFalseBranches(flagFn).replace(/,\s*\n\s*/g, ", ")
    : "";
  let flagsHardened = false;
  if (liveFlag) {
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
          new RegExp(`\\b${compactVar}\\b`).test(cond) &&
          new RegExp(goStringLiteralPattern("config.")).test(cond) &&
          new RegExp(goStringLiteralPattern("npmconfig")).test(cond),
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
    flagsHardened =
      Boolean(compactVar) && blocksConfigPrefixes && rceFlagsBlocked;
  }
  if (!flagsHardened) {
    violations.push(
      "permissionreview isDangerousShellFlag must canonicalize shell flags, reject config./npmconfig overrides, and block RCE flags (vettool, scriptshell, onloadscript, initmodule, nodeoptions, require, import, loader, preload) (#1512).",
    );
  }

  const pathFn = readGoFnBlock(permReviewGo, "isSensitiveOrEscapingFilePath");
  const livePath = pathFn ? stripDeadFalseBranches(pathFn) : "";
  const segLoopNormalizes =
    Boolean(livePath) &&
    /\bstrings\.Split\s*\([^\n]*,\s*"\/"\s*\)/.test(livePath) &&
    hasLiveGoIf(
      livePath,
      (cond) => /\bseg\s*==\s*""/.test(cond) && /\bseg\s*==\s*"\."/.test(cond),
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
        new RegExp(goStringLiteralPattern("/.git/hooks/")).test(cond) &&
        new RegExp(goStringLiteralPattern("/.git/config/")).test(cond),
      (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
    ) &&
    /\bstrings\.TrimRight\s*\(\s*seg\s*,\s*"\. "\s*\)/.test(livePath) &&
    hasLiveGoIf(
      livePath,
      (cond) =>
        new RegExp(goStringLiteralPattern(".env")).test(cond) &&
        /\bsegTrim\b/.test(cond),
      (body) => /\breturn\s+true\b/.test(stripDeadFalseBranches(body)),
    );
  if (!segLoopNormalizes) {
    violations.push(
      "permissionreview isSensitiveOrEscapingFilePath must collapse empty/dot segments, reject empty paths, check /.git/hooks/ and /.git/config/, and trim trailing dots/spaces when matching .env (#1512).",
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
  if (!invisibleCheckOk || !allCallersLive) {
    violations.push(
      "teambot leak_guard must keep isInvisibleFormatChar checking unicode.Cf + U+180E and actively invoke/consume decodeSpaceAndFormatHTMLEntities, stripInvisibleFormatChars, quoteWordWithFormatInfix, and decodeSpaceAndFormatHTMLEntitiesWithMap (#1491).",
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
      dbRe: /\bs\.pool\.Query\s*\(/,
    },
    {
      name: "CreateSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID"],
      needsParent: true,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "UpdateSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID", "input.FolderID"],
      needsParent: true,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "DeleteSharedFolder",
      requiredIds: ["input.AccountID", "input.TenantID", "input.FolderID"],
      needsParent: false,
      dbRe: /\bs\.pool\.BeginTx\s*\(/,
    },
    {
      name: "MoveSharedDocument",
      requiredIds: ["input.AccountID", "input.TenantID", "input.DocumentID"],
      needsParent: true,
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
          new RegExp(
            `\\binvalidDocumentText\\s*\\(\\s*${escapeRegex(idExpr)}\\s*\\)`,
          ).test(cond),
        ) &&
        (!spec.needsParent ||
          /\binvalidOptionalParentID\s*\(\s*input\.ParentID\s*\)/.test(cond)),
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
        const allowedHeaders = clauses
          .filter((c) => !/\bdefault\b/.test(c.header))
          .map((c) => c.header)
          .join("\n");
        const forbiddenExes = [
          "npm",
          "pnpm",
          "yarn",
          "go",
          "make",
          "sh",
          "bash",
          "python",
          "node",
        ];
        const noExecRunners = forbiddenExes.every(
          (exe) =>
            !new RegExp(goStringLiteralPattern(exe)).test(allowedHeaders),
        );
        const checksOperands = hasLiveGoIf(
          liveShellStep.slice(swMatch.index + swBody.length),
          (cond) =>
            /!\s*autoReviewShellTokenValueSafe\s*\(\s*arg\s*,\s*workspace\s*\)/.test(
              cond,
            ),
          (body) => /\breturn\s+false\b/.test(body),
        );
        shellStepOk = defaultFailsClosed && noExecRunners && checksOperands;
      }
    }
  }
  if (!confinedOk || !fileTargetOk || !shellStepOk) {
    violations.push(
      "local-daemon permission/autoreview_lingerx.go must keep lexical+resolved autoReviewPathConfined, ordinaryWorkspacePath check in autoReviewFileTargetAllowed, and read-only fail-closed autoReviewShellStepAllowed with per-operand confinement (#1610/#1510).",
    );
  }

  // 2. #1544: ScrubString -> scrubEncodedEchoes (numeric HTML + double URL decoding)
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
  const echoDecodesBoth =
    Boolean(liveEcho) &&
    /\bhtml\.UnescapeString\s*\(/.test(liveEcho) &&
    /\burl\.QueryUnescape\s*\(/.test(liveEcho) &&
    /\bRedactedPlaceholder\b/.test(liveEcho);
  if (!scrubCallsEcho || !echoDecodesBoth) {
    violations.push(
      "credentialvault/memory.go ScrubString must invoke scrubEncodedEchoes for both encodedEcho and encodedQueryEcho, decoding HTML entities and URL escapes back to original spans (#1544).",
    );
  }

  // 3. #1543: extractStructuredPageSection selects the LAST unfenced ### Page (resetting section = section[:0])
  const extractFn = readGoFnBlock(evidenceGo, "extractStructuredPageSection");
  const liveExtract = extractFn ? stripDeadFalseBranches(extractFn) : "";
  const inFenceIdx = liveExtract.search(/\bif\s+inFence\s*\{\s*continue\s*\}/);
  const pageHeaderIdx = liveExtract.search(
    new RegExp(goStringLiteralPattern("### Page")),
  );
  const lastUnfencedWins =
    Boolean(liveExtract) &&
    inFenceIdx >= 0 &&
    pageHeaderIdx > inFenceIdx &&
    hasLiveGoIf(
      liveExtract.slice(inFenceIdx),
      (cond) => new RegExp(goStringLiteralPattern("### Page")).test(cond),
      (body) =>
        /\bsection\s*=\s*(?:section\s*\[\s*:\s*0\s*\]|nil\b)/.test(body) &&
        /\bcollecting\s*=\s*true\b/.test(body),
    );
  if (!lastUnfencedWins) {
    violations.push(
      'localtools/evidence.go extractStructuredPageSection must reset section = section[:0] on each unfenced "### Page" heading so Playwright\'s final authoritative metadata wins (#1543).',
    );
  }

  // 4. #1543 & #1544: sameVaultOrigin on all 3 fill paths + ExecuteSecureFormFill screenshot guards before injection
  const sameOriginFn = readGoFnBlock(credVaultGo, "sameVaultOrigin");
  const liveSameOrigin = sameOriginFn
    ? stripDeadFalseBranches(sameOriginFn)
    : "";
  const sameOriginBodyOk =
    Boolean(liveSameOrigin) &&
    /\bMatchDomain\s*\(\s*evalURL\b/.test(liveSameOrigin) &&
    /\bMatchExpectedPageURL\s*\(\s*evalURL\b/.test(liveSameOrigin);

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
      `localtools/credential_vault.go must enforce sameVaultOrigin(liveURL, evalURL) across all 3 fill paths (missing: ${missingOriginPaths.join(", ") || "sameVaultOrigin"}) (#1543).`,
    );
  }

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
  if (!secureFormScreenshotGuarded) {
    violations.push(
      "localtools/credential_vault.go ExecuteSecureFormFill must arm both op.recordVaultSecretFilled(liveURL) and m.guardPooledVaultFill(client.agentID) before dispatching secure form browser injection (#1544).",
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

function tsFnHasNonNullFilter(fileSrc, fnName, targetRe) {
  const fn = extractTsFnG54(fileSrc, fnName);
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(fn);
  const m = targetRe.exec(liveFn);
  if (!m) return false;
  return hasRealNonNullFilterCall(liveFn, m.index + m[0].length - 1, fileSrc);
}

function verifyWebRound39NullLocks(loaded) {
  const violations = [];

  // 1. #1607: xterm-attach-session guards JSON.parse(event.data) against null, non-object, and array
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
        new RegExp(`!\\s*${v}\\b`).test(cond) &&
        new RegExp(`typeof\\s+${v}\\s*!==?\\s*["']object["']`).test(cond) &&
        new RegExp(`Array\\.isArray\\s*\\(\\s*${v}\\s*\\)`).test(cond),
      (body) => /\breturn\b/.test(body),
    );
  }
  if (!xtermGuarded) {
    violations.push(
      "herdr-core/xterm-attach-session.ts must reject null, non-object, and array JSON.parse(event.data) frames with early return before dispatching message types (#1607).",
    );
  }

  // 2. #1607/#1608: herdr-core-events normalizers reject non-record values (with verified isRecord import)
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
            /!\s*isRecord\s*\(\s*value\s*\)/.test(cond)) ||
          (/!\s*value\b/.test(cond) &&
            /typeof\s+value\s*!==?\s*["']object["']/.test(cond)),
        (body) => /\breturn\s+null\b/.test(body),
      );
    if (!guarded) missingNormalizers.push(fnName);
  }
  if (missingNormalizers.length > 0) {
    violations.push(
      `herdr-core/herdr-core-events.ts must guard non-record payloads in ${missingNormalizers.join(", ")} (#1607/#1608).`,
    );
  }

  // 3. #1606: rooms/bootstrap-queries filters null entries in tenants, rooms, and members
  const missingRoomFilters = [];
  for (const fnName of [
    "teamHubTenantsQueryOptions",
    "tenantRoomsQueryOptions",
    "requireMemberPageScope",
  ]) {
    if (
      !tsFnHasNonNullFilter(
        loaded.bootstrapQueries,
        fnName,
        /\brawItems\.filter\s*\(/,
      )
    ) {
      missingRoomFilters.push(fnName);
    }
  }
  if (missingRoomFilters.length > 0) {
    violations.push(
      `rooms/bootstrap-queries.ts must apply verified non-null item filtering in ${missingRoomFilters.join(", ")} (#1606).`,
    );
  }

  // 4. #1402: live-studio filters null timelapse.events and current.agents
  const timelapseOk = tsFnHasNonNullFilter(
    loaded.liveStudioQueries,
    "normalizeLiveStudioTimelapse",
    /\bsource\.events\.filter\s*\(/,
  );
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
      "live-studio/queries.ts (normalizeLiveStudioTimelapse) and studio-approval-drawer.tsx (current.agents) must apply verified non-null filters (#1402).",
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
    bootstrapQueries: "apps/web/src/features/rooms/bootstrap-queries.ts",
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
