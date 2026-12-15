#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for Mobile push intent/CoreBridge path
// boundaries and TeamHub watermark/MCP/redaction + Node-Services recovery:
// - Guard 35: Android push trampoline & biometric lock hardening (#1325) +
//   Mobile CoreBridge/API path-traversal & NUL-byte guard (#1360/#1410)
// - Guard 36: TeamHub HTML watermark script double-escaped closer (#1185),
//   Agent widgets include_html & unified StripHostPaths (#1258/#1236),
//   Enterprise MCP partial-PATCH & web-search capability policies (#1321/#1320),
//   and Node-Services RuntimeRecoveryCoordinator queued-run settlement (#1361)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

export function stripCStyleComments(source) {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < source.length) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

export function readBalancedBraces(src, openBraceIdx) {
  if (openBraceIdx < 0 || src[openBraceIdx] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIdx; i < src.length; i += 1) {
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
      if (depth === 0) return src.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

function extractKotlinFnBlocks(strippedKt, re) {
  const blocks = [];
  let m;
  while ((m = re.exec(strippedKt)) !== null) {
    let i = m.index + m[0].length;
    let parenDepth = 1;
    while (i < strippedKt.length && parenDepth > 0) {
      if (strippedKt[i] === "(") parenDepth += 1;
      else if (strippedKt[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const braceIdx = strippedKt.indexOf("{", i);
    const eqIdx = strippedKt.indexOf("=", i);
    const nlIdx = strippedKt.indexOf("\n", i);
    if (
      eqIdx >= 0 &&
      (braceIdx < 0 || eqIdx < braceIdx) &&
      (nlIdx < 0 || eqIdx < nlIdx)
    ) {
      const tail = strippedKt.slice(eqIdx);
      const nextFnRel =
        /\n[ \t]*(?:(?:private|public|internal|protected|override)\s+)*fun\b|\n\s*\n|\n[ \t]*\}/.exec(
          tail,
        );
      const end = nextFnRel ? eqIdx + nextFnRel.index : strippedKt.length;
      blocks.push(strippedKt.slice(m.index, end));
      continue;
    }
    if (braceIdx >= 0) {
      const body = readBalancedBraces(strippedKt, braceIdx);
      if (body) blocks.push(strippedKt.slice(m.index, braceIdx) + body);
    }
  }
  return blocks;
}

export function readKotlinFnBlocks(strippedKt, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return extractKotlinFnBlocks(
    strippedKt,
    new RegExp(`\\bfun\\s+${escaped}\\s*\\(`, "g"),
  );
}

export function readAllKotlinFnBlocks(strippedKt) {
  return extractKotlinFnBlocks(strippedKt, /\bfun\s+[A-Za-z_]\w*\s*\(/g);
}

export function findTsBodyOpenBrace(src, afterParenIdx) {
  let i = afterParenIdx;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (src[i] === "{") return i;
  if (src[i] !== ":") return -1;
  i += 1;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (angle === 0 && paren === 0 && bracket === 0) {
      if (ch === ";") return -1;
      if (ch === "{") {
        const block = readBalancedBraces(src, i);
        if (!block) return -1;
        let look = i + block.length;
        while (look < src.length && /\s/.test(src[look])) look += 1;
        if (src[look] === ";" || src[look] === "|" || src[look] === "&") {
          i = look;
          continue;
        }
        return src[look] === "{" ? look : i;
      }
    }
    i += 1;
  }
  return -1;
}

export function kotlinBlockEnforcesBiometricLock(block) {
  if (!block) return false;
  const ifRe =
    /\bif\s*\(([^)\n]*\bbiometricLocked\b[^)\n]*)\)\s*(\{|return\b)/g;
  const invertedBiometricRe =
    /!\s*[A-Za-z0-9_.?()]*\bbiometricLocked\b|\bbiometricLocked\b\s*(?:===?\s*false|!==?\s*true)\b|\b(?:false\s*===?|true\s*!==?)\s*[A-Za-z0-9_.?()]*\bbiometricLocked\b/;
  let m;
  while ((m = ifRe.exec(block)) !== null) {
    if (invertedBiometricRe.test(m[1])) continue;
    if (m[2] === "return") return true;
    const branch = readBalancedBraces(block, m.index + m[0].length - 1);
    if (branch && /\breturn\b/.test(branch)) return true;
  }
  return false;
}

export function readTsMethodBlock(strippedTs, methodName) {
  const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `(?:^|\\n)[ \\t]*(?:(?:private|public|protected|async|static)\\s+)*${escaped}\\s*\\(`,
    "gm",
  );
  let m;
  while ((m = re.exec(strippedTs)) !== null) {
    let i = m.index + m[0].length;
    let parenDepth = 1;
    while (i < strippedTs.length && parenDepth > 0) {
      if (strippedTs[i] === "(") parenDepth += 1;
      else if (strippedTs[i] === ")") parenDepth -= 1;
      i += 1;
    }
    const openIdx = findTsBodyOpenBrace(strippedTs, i);
    if (openIdx < 0) continue;
    const body = readBalancedBraces(strippedTs, openIdx);
    if (body) return strippedTs.slice(m.index, openIdx) + body;
  }
  return null;
}

export function readAllNonTestGoInDir(absDir) {
  if (!fs.existsSync(absDir)) return "";
  const chunks = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".go") ||
      entry.name.endsWith("_test.go")
    ) {
      continue;
    }
    chunks.push(
      stripGoSourceComments(
        fs.readFileSync(path.join(absDir, entry.name), "utf8"),
      ),
    );
  }
  return chunks.join("\n");
}

export function evaluateMonotonicGaps({
  guardId,
  baselineKey,
  observedGaps,
  allowedLegacyGaps,
  violationMessages,
  ratchetReason,
}) {
  const allowedSet = new Set(allowedLegacyGaps ?? []);
  const observedSet = new Set(observedGaps);
  const violations = [];
  const ratchetDownCandidates = [];

  for (const gap of [...observedSet].sort()) {
    if (!allowedSet.has(gap)) {
      violations.push(
        violationMessages[gap] ??
          `[${guardId}] Unlisted regression gap detected: ${gap}.`,
      );
    }
  }
  for (const legacyGap of [...allowedSet].sort()) {
    if (!observedSet.has(legacyGap)) {
      ratchetDownCandidates.push({
        guard: guardId,
        file: baselineKey,
        baseline: legacyGap,
        actual: "fixed",
        reason: ratchetReason(legacyGap),
      });
    }
  }
  return { violations, ratchetDownCandidates };
}

function collectCallArgs(fnBody, validatorName) {
  const escaped = validatorName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const callRe = new RegExp(`\\b${escaped}\\s*\\(([^\\n)]*)\\)`, "g");
  const args = [];
  let m;
  while ((m = callRe.exec(fnBody)) !== null) {
    args.push(m[1]);
  }
  return args;
}

function argsCoverRequiredIds(validatedArgs, requiredIds) {
  if (!requiredIds || requiredIds.length === 0) return validatedArgs.length > 0;
  if (validatedArgs.length === 0) return false;
  // Accept passing the whole payload struct `p` / `&p`, never field accesses like `p.RoomID` (#1471).
  const passesWholePayloadStruct = validatedArgs.some((argList) =>
    argList.split(",").some((part) => /^\s*&?\s*p\s*$/.test(part)),
  );
  if (passesWholePayloadStruct) return true;
  const joinedArgs = validatedArgs.join(" ");
  return requiredIds.every((idName) =>
    new RegExp(`\\b(?:p\\.)?${idName}\\b`, "i").test(joinedArgs),
  );
}

function goBodyValidatesPathSegment(
  fnBody,
  packageCombinedGo,
  requiredIds = [],
) {
  if (!fnBody) return false;

  const hasInlineTraversalCheck =
    (fnBody.includes('".."') || fnBody.includes('"."')) &&
    (fnBody.includes("\\x00") ||
      fnBody.includes("'\\x00'") ||
      /<\s*0x20|unicode\.IsControl|strings\.ContainsAny/.test(fnBody));
  if (hasInlineTraversalCheck) return true;

  const validatedArgs = [];
  if (/\bdeeplink\.IsValidID\s*\(/.test(fnBody)) {
    validatedArgs.push(...collectCallArgs(fnBody, "IsValidID"));
  }

  // Accept calls to safe-ID/path-segment validator helpers defined in the SAME package
  // only (never cross-package API client calls such as client.CreateRoomRoutineTyped).
  const seenCallees = new Set();
  const callRe = /\b(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(fnBody)) !== null) {
    const receiver = cm[1] ?? "";
    const callee = cm[2];
    if (
      seenCallees.has(callee) ||
      receiver === "client" ||
      receiver === "api" ||
      receiver === "http"
    ) {
      continue;
    }
    if (
      !/(?:Valid|Check|Safe|Sanitize|Require|Clean|ID|Id|Segment|Path)/i.test(
        callee,
      )
    ) {
      continue;
    }
    seenCallees.add(callee);
    const helperBody = readGoFnBlock(packageCombinedGo, callee);
    if (!helperBody || helperBody === fnBody) continue;
    const helperBlocksDotAndControl =
      /\bdeeplink\.IsValidID\s*\(/.test(helperBody) ||
      ((helperBody.includes('".."') ||
        /\^\[\s*A-Za-z0-9/.test(helperBody) ||
        helperBody.includes("idSegmentRE")) &&
        (helperBody.includes("\\x00") ||
          helperBody.includes("'\\x00'") ||
          /<\s*0x20|unicode\.IsControl|strings\.ContainsAny|\^\[\s*A-Za-z0-9/.test(
            helperBody,
          )));
    if (helperBlocksDotAndControl) {
      validatedArgs.push(...collectCallArgs(fnBody, callee));
    }
  }
  return argsCoverRequiredIds(validatedArgs, requiredIds);
}

function goResolveUrlBlocksDotAndEncodedControl(
  fnBody,
  packageCombinedGo,
  depth = 0,
) {
  if (!fnBody || depth > 2) return false;
  const hasDotCheck =
    fnBody.includes('".."') || /path\.Clean\s*\([^)]*\)\s*!=/.test(fnBody);
  const hasEncodedControlCheck =
    /%00/i.test(fnBody) ||
    /\burl\.PathUnescape\s*\(|\burl\.QueryUnescape\s*\(|unescape|decodeHex|hexByte/i.test(
      fnBody,
    );
  if (hasDotCheck && hasEncodedControlCheck) return true;

  const callRe = /\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(fnBody)) !== null) {
    const callee = cm[1];
    if (!/(?:Path|URL|Url|Segment|Request|Normalize|Validate)/i.test(callee)) {
      continue;
    }
    const helperBody = readGoFnBlock(packageCombinedGo, callee);
    if (
      helperBody &&
      helperBody !== fnBody &&
      goResolveUrlBlocksDotAndEncodedControl(
        helperBody,
        packageCombinedGo,
        depth + 1,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Guard 35 (#1325 zero-debt + #1360/#1410 monotonic subset):
 * - Zero-debt (#1325 / PR #1357): Locks Android non-exported
 *   PushNotificationTrampolineActivity (`android:exported="false"`),
 *   SecureRandom per-process nonce + constant-time MessageDigest.isEqual
 *   verification, extra stripping/dropping on untrusted external Intents,
 *   and biometric-lock fail-closed enforcement across Kotlin ViewModel,
 *   Go corebridge `push.notificationOpened`, and Go `AppStore.HandlePushOpened`.
 * - Monotonic (#1360/#1410): Independently tracks dot-segment (`".."`) and
 *   NUL/encoded-control path validation across `mobile/corebridge` (`work.routine.*`
 *   plus destructive `rooms.removeMember`/`rooms.revokeShare`/`docs.delete`) and
 *   `mobile/internal/api` (`c2_ext.go` routine methods + centralized
 *   `Client.resolveRequestURL`) without cross-package helper contamination.
 */
export function checkMobilePushIntentAndCoreBridgePathBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "mobile-push-intent-and-corebridge-path-boundary";
  const rels = {
    manifest: "mobile/android/app/src/main/AndroidManifest.xml",
    trampoline:
      "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushNotificationTrampolineActivity.kt",
    pushHost:
      "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushBridgeHost.kt",
    viewModel:
      "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt",
    bridge: "mobile/corebridge/bridge.go",
    storeRelay: "mobile/internal/state/store_relay.go",
    routineActions: "mobile/corebridge/work_routine_actions.go",
    roomAdmin: "mobile/corebridge/room_admin.go",
    docsActions: "mobile/corebridge/docs_actions.go",
    apiC2Ext: "mobile/internal/api/c2_ext.go",
    apiClient: "mobile/internal/api/client.go",
  };
  const missing = [];
  const raw = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    raw[k] = fs.readFileSync(abs, "utf8");
  }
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

  // 1. AndroidManifest.xml: PushNotificationTrampolineActivity must be android:exported="false".
  const manifestXml = stripXmlComments(raw.manifest);
  const trampolineTagMatch =
    /<activity\b[^>]*PushNotificationTrampolineActivity[^>]*>/i.exec(
      manifestXml,
    );
  if (
    !trampolineTagMatch ||
    !/android:exported\s*=\s*"false"/i.test(trampolineTagMatch[0]) ||
    /android:exported\s*=\s*"true"/i.test(trampolineTagMatch[0])
  ) {
    violations.push(
      `[${guardId}] ${rels.manifest} must declare PushNotificationTrampolineActivity with android:exported="false" (#1325).`,
    );
  }

  // 2. PushNotificationTrampolineActivity.kt onCreate forwards through buildAuthenticatedMainActivityIntent.
  const trampolineKt = stripCStyleComments(raw.trampoline);
  const trampolineOnCreate = readKotlinFnBlocks(trampolineKt, "onCreate");
  if (
    trampolineOnCreate.length === 0 ||
    !trampolineOnCreate.some((b) =>
      b.includes("PushBridgeHost.buildAuthenticatedMainActivityIntent("),
    )
  ) {
    violations.push(
      `[${guardId}] onCreate in ${rels.trampoline} must forward notification taps via PushBridgeHost.buildAuthenticatedMainActivityIntent() (#1325).`,
    );
  }

  // 3. PushBridgeHost.kt: SecureRandom nonce, constant-time MessageDigest.isEqual, trampoline PendingIntents, extra stripping.
  const pushHostKt = stripCStyleComments(raw.pushHost);
  if (
    !pushHostKt.includes("EXTRA_INTERNAL_TAP_NONCE") ||
    !/\bSecureRandom\s*\(/.test(pushHostKt)
  ) {
    violations.push(
      `[${guardId}] ${rels.pushHost} must generate a per-process SecureRandom EXTRA_INTERNAL_TAP_NONCE (#1325).`,
    );
  }
  const verifyNonceBlocks = readKotlinFnBlocks(
    pushHostKt,
    "hasValidInternalTapNonce",
  );
  if (
    verifyNonceBlocks.length === 0 ||
    !verifyNonceBlocks.some((b) => b.includes("MessageDigest.isEqual("))
  ) {
    violations.push(
      `[${guardId}] hasValidInternalTapNonce in ${rels.pushHost} must verify the internal tap nonce in constant time via MessageDigest.isEqual() (#1325).`,
    );
  }
  for (const fnName of ["postLocalAlert", "handleAndroidProgressOp"]) {
    const blocks = readKotlinFnBlocks(pushHostKt, fnName);
    if (
      blocks.length === 0 ||
      !blocks.some(
        (b) =>
          b.includes("PushNotificationTrampolineActivity::class.java") &&
          !b.includes("MainActivity::class.java"),
      )
    ) {
      violations.push(
        `[${guardId}] ${fnName} in ${rels.pushHost} must route notification PendingIntents through non-exported PushNotificationTrampolineActivity, never directly to exported MainActivity (#1325).`,
      );
    }
  }
  const extractTapBlocks = readKotlinFnBlocks(
    pushHostKt,
    "extractNotificationTap",
  );
  const intentExtractBlock = extractTapBlocks.find((b) =>
    /\bintent\s*:\s*Intent\?/.test(b),
  );
  if (
    !intentExtractBlock ||
    !intentExtractBlock.includes("hasValidInternalTapNonce(") ||
    !intentExtractBlock.includes("removeExtra(EXTRA_INTERNAL_TAP_NONCE)") ||
    !intentExtractBlock.includes("removeExtra(EXTRA_PUSH_PAYLOAD)") ||
    !intentExtractBlock.includes("removeExtra(EXTRA_DEEP_LINK)")
  ) {
    violations.push(
      `[${guardId}] extractNotificationTap(intent) in ${rels.pushHost} must verify hasValidInternalTapNonce() and strip EXTRA_INTERNAL_TAP_NONCE, EXTRA_PUSH_PAYLOAD, and EXTRA_DEEP_LINK (#1325).`,
    );
  }

  // 4. LingerAppViewModel.kt notifyPushOpened biometric lock guard.
  const viewModelKt = stripCStyleComments(raw.viewModel);
  const notifyOpenedBlocks = readKotlinFnBlocks(
    viewModelKt,
    "notifyPushOpened",
  );
  if (
    notifyOpenedBlocks.length === 0 ||
    !notifyOpenedBlocks.every((b) => kotlinBlockEnforcesBiometricLock(b))
  ) {
    violations.push(
      `[${guardId}] notifyPushOpened in ${rels.viewModel} must abort when biometricLocked is true (#1325).`,
    );
  }

  // 5. mobile/corebridge/bridge.go push.notificationOpened BIOMETRIC_LOCKED guard.
  const bridgeGo = stripGoSourceComments(raw.bridge);
  const pushOpenedCaseIdx = bridgeGo.indexOf('case "push.notificationOpened":');
  const nextCaseIdx =
    pushOpenedCaseIdx >= 0
      ? bridgeGo.indexOf("\n\tcase ", pushOpenedCaseIdx + 1)
      : -1;
  const pushOpenedCaseBlock =
    pushOpenedCaseIdx >= 0
      ? bridgeGo.slice(
          pushOpenedCaseIdx,
          nextCaseIdx > pushOpenedCaseIdx
            ? nextCaseIdx
            : pushOpenedCaseIdx + 600,
        )
      : "";
  if (
    !pushOpenedCaseBlock.includes("IsBiometricLocked()") ||
    !pushOpenedCaseBlock.includes('"BIOMETRIC_LOCKED"')
  ) {
    violations.push(
      `[${guardId}] case "push.notificationOpened" in ${rels.bridge} must fail closed with BIOMETRIC_LOCKED when IsBiometricLocked() is true (#1325).`,
    );
  }

  // 6. mobile/internal/state/store_relay.go HandlePushOpened biometric lock + deeplink.IsValidID.
  const storeRelayGo = stripGoSourceComments(raw.storeRelay);
  const handlePushFn = readGoFnBlock(storeRelayGo, "HandlePushOpened");
  if (
    !handlePushFn ||
    !handlePushFn.includes("IsBiometricLocked()") ||
    !handlePushFn.includes("deeplink.IsValidID(")
  ) {
    violations.push(
      `[${guardId}] HandlePushOpened in ${rels.storeRelay} must enforce IsBiometricLocked() and validate push IDs via deeplink.IsValidID() (#1325).`,
    );
  }

  // 7. Monotonic #1360/#1410: Independent CoreBridge and Mobile API path-segment validation.
  // Keep corebridgeCombined strictly scoped to mobile/corebridge (never merge mobile/internal/api)
  // so API-only fixes cannot falsely satisfy CoreBridge handler invariants (#1410).
  const observedGaps = [];
  const routineActionsGo = stripGoSourceComments(raw.routineActions);
  const roomAdminGo = stripGoSourceComments(raw.roomAdmin);
  const docsActionsGo = stripGoSourceComments(raw.docsActions);
  const corebridgeCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "mobile/corebridge"),
  );
  const corebridgeRoutineHandlers = [
    ["handleWorkRoutineCreate", ["roomID"]],
    ["handleWorkRoutineUpdate", ["routineID"]],
    ["handleWorkRoutineRunNow", ["routineID"]],
    ["handleWorkRoutineDelete", ["routineID"]],
    ["handleWorkRoutineRuns", ["routineID"]],
    ["handleWorkRoutineRunCancel", ["routineID", "runID"]],
  ];
  const corebridgeProtected = corebridgeRoutineHandlers.every(
    ([fnName, reqIds]) =>
      goBodyValidatesPathSegment(
        readGoFnBlock(routineActionsGo, fnName),
        corebridgeCombined,
        reqIds,
      ),
  );
  if (!corebridgeProtected) {
    observedGaps.push("corebridge:work-routine-id-validation");
  }

  const destructiveRoomDocProtected = [
    [roomAdminGo, "handleRoomsRemoveMember", ["roomID", "actorID"]],
    [roomAdminGo, "handleRoomsRevokeShare", ["roomID", "shareID"]],
    [docsActionsGo, "handleDocsDelete", ["docID"]],
  ].every(([src, fnName, reqIds]) =>
    goBodyValidatesPathSegment(
      readGoFnBlock(src, fnName),
      corebridgeCombined,
      reqIds,
    ),
  );
  if (!destructiveRoomDocProtected) {
    observedGaps.push("corebridge:destructive-room-doc-id-validation");
  }

  const apiC2ExtGo = stripGoSourceComments(raw.apiC2Ext);
  const apiClientGo = stripGoSourceComments(raw.apiClient);
  const apiCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "mobile/internal/api"),
  );
  const resolveUrlFn = readGoFnBlock(apiClientGo, "resolveRequestURL");
  const resolveUrlBlocksDotAndNul = goResolveUrlBlocksDotAndEncodedControl(
    resolveUrlFn,
    apiCombined,
  );
  if (!resolveUrlBlocksDotAndNul) {
    observedGaps.push("mobile-api:resolve-request-url-dot-nul-guard");
  }
  const apiRoutineMethods = [
    "CreateRoomRoutineTyped",
    "UpdateRoutineTyped",
    "RunRoutineNowTyped",
    "ListRoutineRuns",
    "CancelRoutineRun",
    "DeleteRoutineWithRevision",
  ];
  const apiMethodsProtected =
    resolveUrlBlocksDotAndNul ||
    apiRoutineMethods.every((fnName) =>
      goBodyValidatesPathSegment(
        readGoFnBlock(apiC2ExtGo, fnName),
        apiCombined,
      ),
    );
  if (!apiMethodsProtected) {
    observedGaps.push("mobile-api:routine-path-segment-guard");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "mobile_corebridge_path_traversal_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.mobile_corebridge_path_traversal_legacy_gaps,
    violationMessages: {
      "corebridge:destructive-room-doc-id-validation": `[${guardId}] Destructive handlers handleRoomsRemoveMember/handleRoomsRevokeShare (${rels.roomAdmin}) and handleDocsDelete (${rels.docsActions}) must validate room_id/actor_id/share_id/doc_id against dot-segments and NUL/control bytes (#1410).`,
      "corebridge:work-routine-id-validation": `[${guardId}] All 6 work.routine.* handlers in ${rels.routineActions} must reject dot-segments ("..") and NUL/control characters in room_id/routine_id/run_id (#1360/#1410).`,
      "mobile-api:resolve-request-url-dot-nul-guard": `[${guardId}] Client.resolveRequestURL in ${rels.apiClient} must centrally reject dot-segments ("..") and percent-encoded control/NUL bytes (e.g. %00 via url.PathUnescape) (#1410).`,
      "mobile-api:routine-path-segment-guard": `[${guardId}] Routine API methods in ${rels.apiC2Ext} (or resolveRequestURL in ${rels.apiClient}) must reject dot-segments ("..") and NUL bytes before issuing HTTP requests (#1360).`,
    },
    ratchetReason: (gap) =>
      `Mobile path-traversal/NUL guard gap "${gap}" is now fixed; tighten mobile_corebridge_path_traversal_legacy_gaps in ratchet-baselines.json (#1360/#1410).`,
  });
  violations.push(...monotonic.violations);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function blockCallsFailQueuedRun(blockText, fullTsStripped) {
  if (!blockText) return false;
  if (/\bfailQueuedRun\s*\(/.test(blockText)) return true;
  const helperCallRe = /\bthis\.(#?[A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = helperCallRe.exec(blockText)) !== null) {
    const helperBody = readTsMethodBlock(fullTsStripped, m[1]);
    if (helperBody && /\bfailQueuedRun\s*\(/.test(helperBody)) {
      return true;
    }
  }
  return false;
}

function evaluateRecoveryCoordinatorSettlement(strippedTs) {
  const runStepBody = readTsMethodBlock(strippedTs, "#runStep");
  if (!runStepBody) {
    return {
      cleanupErrorFailsQueued: false,
      resolveActivationModeGuarded: false,
    };
  }

  // 1. Check ContextRuntimeCleanupError branch inside beginActivation catch block.
  let cleanupErrorFailsQueued = false;
  const beginIdx = runStepBody.indexOf("beginActivation(");
  if (beginIdx >= 0) {
    const afterBegin = runStepBody.slice(beginIdx);
    const cleanupIfRe =
      /\bif\s*\([^)]*instanceof\s+ContextRuntimeCleanupError[^)]*\)\s*\{/g;
    const cleanupMatch = cleanupIfRe.exec(afterBegin);
    if (cleanupMatch) {
      const branchBody = readBalancedBraces(
        afterBegin,
        cleanupMatch.index + cleanupMatch[0].length - 1,
      );
      cleanupErrorFailsQueued = blockCallsFailQueuedRun(branchBody, strippedTs);
    }
  }

  // 2. Check resolveActivationMode() sits inside a try/catch that settles failQueuedRun.
  let resolveActivationModeGuarded = false;
  const resolveIdx = runStepBody.indexOf("resolveActivationMode(");
  if (resolveIdx >= 0) {
    const tryRe = /\btry\s*\{/g;
    let tm;
    while ((tm = tryRe.exec(runStepBody)) !== null) {
      const openIdx = tm.index + tm[0].length - 1;
      const tryBody = readBalancedBraces(runStepBody, openIdx);
      if (!tryBody) continue;
      const closeIdx = openIdx + tryBody.length - 1;
      if (openIdx < resolveIdx && resolveIdx < closeIdx) {
        const afterTry = runStepBody.slice(closeIdx + 1);
        const catchMatch = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(afterTry);
        if (catchMatch) {
          const catchBody = readBalancedBraces(
            afterTry,
            catchMatch.index + catchMatch[0].length - 1,
          );
          if (blockCallsFailQueuedRun(catchBody, strippedTs)) {
            resolveActivationModeGuarded = true;
            break;
          }
        }
      }
    }
  }

  return {
    cleanupErrorFailsQueued,
    resolveActivationModeGuarded,
  };
}

/**
 * Guard 36 (#1185 / #1258 / #1236 / #1321 / #1320 zero-debt + #1361 monotonic subset):
 * - Zero-debt (PR #1351): Locks WHATWG HTML watermark script double-escaped closer,
 *   Agent pinned widgets `include_html` redact gate & room filter, centralized
 *   `agentruntimestate.StripHostPaths` / `RedactRoutineRunText` delegation,
 *   Enterprise MCP partial-PATCH persisted server name lookup, and Enterprise
 *   `CapabilityWebSearch` checks on all 4 web-search write handlers.
 * - Monotonic (#1361): Tracks `RuntimeRecoveryCoordinator` queued-run terminal
 *   settlement on `ContextRuntimeCleanupError` and `resolveActivationMode` throws.
 */
export function checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "teamhub-watermark-mcp-redaction-and-recovery-boundary";
  const rels = {
    watermark: "apps/teamhub/internal/externalchannel/watermark.go",
    agentWidgets: "apps/teamhub/internal/app/contract_server_agent_widgets.go",
    redact: "apps/teamhub/internal/agentruntimestate/redact.go",
    decisionAction: "apps/teamhub/internal/typedcard/decision_cli_action.go",
    cliFacade: "apps/teamhub/internal/app/cli_facade.go",
    featureMcp: "apps/teamhub/internal/app/feature_mcp_servers.go",
    mcpService: "apps/teamhub/internal/mcpserver/service.go",
    featureWebSearch: "apps/teamhub/internal/app/feature_web_search.go",
    recoveryCoord:
      "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts",
  };
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".go")
      ? stripGoSourceComments(text)
      : stripCStyleComments(text);
  }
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

  // 1. #1185 HTML attribution watermark WHATWG script double-escaped closer.
  const scriptCloseFn = readGoFnBlock(
    loaded.watermark,
    "findHTMLScriptCloseTag",
  );
  if (
    !scriptCloseFn ||
    !scriptCloseFn.includes("scriptDataDoubleEscaped") ||
    !scriptCloseFn.includes('" --></script>"')
  ) {
    violations.push(
      `[${guardId}] findHTMLScriptCloseTag in ${rels.watermark} must track WHATWG scriptDataDoubleEscaped state and emit " --></script>" on double-escaped EOF (#1185).`,
    );
  }

  // 2. #1258 Agent pinned widgets include_html redact gate & cross-room filter.
  const listWidgetsFn = readGoFnBlock(
    loaded.agentWidgets,
    "listAgentPinnedWidgets",
  );
  if (
    !listWidgetsFn ||
    (!listWidgetsFn.includes("resolveAgentRedactFlag(") &&
      !listWidgetsFn.includes("ResolveEffectiveRedact(")) ||
    !listWidgetsFn.includes("canAgentReadPinnedWidget(")
  ) {
    violations.push(
      `[${guardId}] listAgentPinnedWidgets in ${rels.agentWidgets} must gate include_html=true via resolveAgentRedactFlag() and filter cross-room widgets via canAgentReadPinnedWidget() (#1258).`,
    );
  }

  // 3. #1236 Unified host-path & secret redaction delegation.
  const typedStripFn = readGoFnBlock(loaded.decisionAction, "StripHostPaths");
  if (
    !typedStripFn ||
    !typedStripFn.includes("agentruntimestate.StripHostPaths(")
  ) {
    violations.push(
      `[${guardId}] StripHostPaths in ${rels.decisionAction} must delegate to centralized agentruntimestate.StripHostPaths() (#1236).`,
    );
  }
  const facadeSanitizeFn = readGoFnBlock(
    loaded.cliFacade,
    "SanitizeAgentSensitiveText",
  );
  if (
    !facadeSanitizeFn ||
    !facadeSanitizeFn.includes("StripHostPaths(") ||
    !facadeSanitizeFn.includes("agentruntimestate.RedactRoutineRunText(")
  ) {
    violations.push(
      `[${guardId}] SanitizeAgentSensitiveText in ${rels.cliFacade} must delegate to StripHostPaths() and agentruntimestate.RedactRoutineRunText() (#1236).`,
    );
  }
  if (
    !/\(\?i\)[^\n]*Users/.test(loaded.redact) ||
    !loaded.redact.includes("~/") ||
    !loaded.redact.includes("file://") ||
    !/\\\\\{2,4\}|\\\\\\\\/.test(loaded.redact)
  ) {
    violations.push(
      `[${guardId}] ${rels.redact} must preserve case-insensitive Users, ~/, file://, and Windows UNC host-path redaction rules (#1236).`,
    );
  }

  // 4. #1321 Enterprise MCP partial PATCH persisted server name lookup BEFORE EnforceMCPPolicy.
  const updateMcpFn = readGoFnBlock(loaded.featureMcp, "updateAgentMcpServer");
  const resolveMcpNameFn = readGoFnBlock(
    loaded.featureMcp,
    "resolveAgentMcpServerPolicyName",
  );
  const serviceLookupFn = readGoFnBlock(
    loaded.mcpService,
    "LookupAgentServerNameForWrite",
  );
  const enforceMcpIdx = updateMcpFn
    ? updateMcpFn.indexOf("EnforceMCPPolicy(")
    : -1;
  const directLookupIdx = updateMcpFn
    ? updateMcpFn.indexOf("LookupAgentServerNameForWrite(")
    : -1;
  const resolveHelperIdx = updateMcpFn
    ? updateMcpFn.indexOf("resolveAgentMcpServerPolicyName(")
    : -1;
  const lookupPrecedesEnforce =
    enforceMcpIdx >= 0 &&
    ((directLookupIdx >= 0 && directLookupIdx < enforceMcpIdx) ||
      (resolveHelperIdx >= 0 &&
        resolveHelperIdx < enforceMcpIdx &&
        Boolean(
          resolveMcpNameFn &&
          resolveMcpNameFn.includes("LookupAgentServerNameForWrite("),
        )));
  const mcpLookupWired = lookupPrecedesEnforce && Boolean(serviceLookupFn);
  if (!mcpLookupWired) {
    violations.push(
      `[${guardId}] updateAgentMcpServer in ${rels.featureMcp} must resolve persisted MCP server names via LookupAgentServerNameForWrite() (${rels.mcpService}) before EnforceMCPPolicy() (#1321).`,
    );
  }

  // 5. #1320 Enterprise CapabilityWebSearch policy on all 4 web-search write handlers.
  const enforceWsPolicyFn = readGoFnBlock(
    loaded.featureWebSearch,
    "enforceEnterpriseWebSearchPolicy",
  );
  if (
    !enforceWsPolicyFn ||
    !enforceWsPolicyFn.includes("EnforceExternalCapability(") ||
    !enforceWsPolicyFn.includes("CapabilityWebSearch")
  ) {
    violations.push(
      `[${guardId}] enforceEnterpriseWebSearchPolicy in ${rels.featureWebSearch} must enforce policy.CapabilityWebSearch via EnforceExternalCapability() (#1320).`,
    );
  }
  for (const wsHandler of [
    "saveWebSearchKey",
    "deleteWebSearchKey",
    "setWebSearchDefault",
    "clearWebSearchDefault",
  ]) {
    const fnBody = readGoFnBlock(loaded.featureWebSearch, wsHandler);
    if (
      !fnBody ||
      (!fnBody.includes("enforceEnterpriseWebSearchPolicy(") &&
        !(
          fnBody.includes("EnforceExternalCapability(") &&
          fnBody.includes("CapabilityWebSearch")
        ))
    ) {
      violations.push(
        `[${guardId}] ${wsHandler} in ${rels.featureWebSearch} must enforce Enterprise CapabilityWebSearch policy before mutating web-search settings (#1320).`,
      );
    }
  }

  // 6. Monotonic #1361: RuntimeRecoveryCoordinator queued-run terminal settlement.
  const recovery = evaluateRecoveryCoordinatorSettlement(loaded.recoveryCoord);
  const observedGaps = [];
  if (!recovery.cleanupErrorFailsQueued) {
    observedGaps.push("recovery-coordinator:cleanup-error-fail-queued-run");
  }
  if (!recovery.resolveActivationModeGuarded) {
    observedGaps.push(
      "recovery-coordinator:resolve-activation-mode-try-boundary",
    );
  }
  observedGaps.sort();

  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "node_services_recovery_coordinator_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.node_services_recovery_coordinator_legacy_gaps,
    violationMessages: {
      "recovery-coordinator:cleanup-error-fail-queued-run": `[${guardId}] ContextRuntimeCleanupError catch branch in ${rels.recoveryCoord} must settle queued runs via failQueuedRun() before returning (#1361).`,
      "recovery-coordinator:resolve-activation-mode-try-boundary": `[${guardId}] resolveActivationMode() in ${rels.recoveryCoord} must run inside a try/catch boundary that settles queued runs via failQueuedRun() on throw (#1361).`,
    },
    ratchetReason: (gap) =>
      `Node-Services recovery coordinator gap "${gap}" is now fixed; tighten node_services_recovery_coordinator_legacy_gaps in ratchet-baselines.json (#1361).`,
  });
  violations.push(...monotonic.violations);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      recovery,
      observedGaps,
    },
    violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const results = [
    checkMobilePushIntentAndCoreBridgePathBoundary(),
    checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(),
  ];
  const ok = results.every((r) => r.ok);
  if (process.argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok, checks: results }, null, 2)}\n`,
    );
  } else {
    for (const r of results) {
      process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.id}\n`);
      for (const v of r.violations) {
        process.stderr.write(`  - ${v}\n`);
      }
    }
  }
  process.exitCode = ok ? 0 : 1;
}
