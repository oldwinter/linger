#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for TeamHub Routine ExternalNonOwner taint,
// Webhook/Receipt dedupe normalization, and Voice Briefing CLI/Companion boundaries:
// - Guard 43:
//   * Zero-debt (#1461): CLI briefing-audio-io.ts symlink/O_NOFOLLOW/O_EXCL &
//     protected-path confinement + TeamHub agent briefing companion facade auth
//     and non-empty SponsorAccountID / host-owner checks
//   * Monotonic (#1469): ExternalNonOwner taint redaction/denial on /routines/query
//     & /get (event_rules & webhook_id handle leak)
//   * Monotonic (#1470): webhookverify.SignedDedupeKey NUL/UTF-8/overlong normalization,
//     webhook/service.go lookup-vs-insert dedupe parity, and reminder/event_listener.go
//     stableEventID NUL/UTF-8 sanitization before InsertRoutineEventListenerReceipt

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readAllNonTestGoInDir,
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import {
  extractSwitchCaseBodies,
  readGoMapEntryBlock,
} from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { collectReachableGoBodies } from "./wave2-worktree-sweep-offboarding-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

export function stripStringLiterals(source) {
  let out = "";
  let inStr = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inStr) {
      if (ch === "\\" && inStr !== "`") {
        out += "  ";
        i += 1;
        continue;
      }
      if (ch === inStr) {
        inStr = null;
        out += ch;
      } else if (ch === "\n") {
        out += "\n";
      } else {
        out += " ";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function readBalancedParens(source, openIdx) {
  if (openIdx < 0 || source[openIdx] !== "(") return null;
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inStr) {
      if (ch === "\\" && inStr !== "`") {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx, i + 1);
    }
  }
  return null;
}

function splitTopLevelArgs(parenExpr) {
  const inner = parenExpr.slice(1, -1);
  const args = [];
  let cur = "";
  let depth = 0;
  let inStr = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inStr) {
      cur += ch;
      if (ch === "\\" && inStr !== "`") {
        cur += inner[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim().length > 0) args.push(cur.trim());
  return args;
}

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function tsBlockEnforcesSymlinkRefusal(fnBody) {
  if (!fnBody) return false;
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(fnBody)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < fnBody.length && depth > 0) {
      if (fnBody[i] === "(") depth += 1;
      else if (fnBody[i] === ")") depth -= 1;
      i += 1;
    }
    const cond = fnBody.slice(m.index + m[0].length, i - 1);
    if (!/\.\s*isSymbolicLink\s*\(\s*\)/.test(cond)) continue;
    // Reject inverted polarity like `!info.isSymbolicLink()` or `info.isSymbolicLink() === false`.
    if (
      /![^\n&|]*isSymbolicLink\s*\(/.test(cond) ||
      /\bisSymbolicLink\s*\(\s*\)\s*(?:===?|==)\s*false\b/.test(cond) ||
      /\bfalse\s*(?:===?|==)\s*[^\n&|]*isSymbolicLink\s*\(/.test(cond)
    ) {
      continue;
    }
    const braceIdx = fnBody.indexOf("{", i);
    if (braceIdx < 0) continue;
    const body = readBalancedBraces(fnBody, braceIdx);
    if (body && /\bthrow\b/.test(body)) {
      return true;
    }
  }
  return false;
}

function checkBriefingAudioIoSafety(strippedTs, relPath, guardId) {
  const violations = [];
  const ensureFn = readTsFunctionBlock(strippedTs, "ensureSafeAudioDirectory");
  const saveFn = readTsFunctionBlock(strippedTs, "saveBriefingAudioFile");

  if (!ensureFn) {
    violations.push(
      `[${guardId}] Missing ensureSafeAudioDirectory() in ${relPath} (#1461).`,
    );
  } else {
    const ensureCode = stripStringLiterals(ensureFn);
    const hasLstat = /\blstat\s*\(/.test(ensureCode);
    const refusesSymlinks = tsBlockEnforcesSymlinkRefusal(ensureCode);
    const usesRecursiveMkdir = /\bmkdir\s*\([^)]*recursive\s*:\s*true/.test(
      ensureCode,
    );
    // Require `assertNoProtectedPathSegments(<canonicalVar>, ...)` to receive the actual
    // result of `realpath(...)`, not the uncanonicalized `dirPath` (#1523).
    const realpathAssign =
      /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:await\s+)?realpath\s*\(/.exec(
        ensureCode,
      );
    let assertChecksCanonical = false;
    if (realpathAssign) {
      const canonicalVar = realpathAssign[1];
      const afterRealpath = ensureCode.slice(
        realpathAssign.index + realpathAssign[0].length,
      );
      assertChecksCanonical = new RegExp(
        `\\bassertNoProtectedPathSegments\\s*\\(\\s*${canonicalVar}\\b`,
      ).test(afterRealpath);
    } else if (
      /\bassertNoProtectedPathSegments\s*\(\s*(?:await\s+)?realpath\s*\(/.test(
        ensureCode,
      )
    ) {
      assertChecksCanonical = true;
    }

    if (
      !hasLstat ||
      !refusesSymlinks ||
      usesRecursiveMkdir ||
      !assertChecksCanonical
    ) {
      violations.push(
        `[${guardId}] ensureSafeAudioDirectory() in ${relPath} must walk parents with lstat()+isSymbolicLink() refusal, avoid recursive mkdir, and validate realpath() output via assertNoProtectedPathSegments(canonicalDir, ...) (#1461/#1523).`,
      );
    }
  }

  if (!saveFn) {
    violations.push(
      `[${guardId}] Missing saveBriefingAudioFile() in ${relPath} (#1461).`,
    );
  } else {
    // Strip string literals so mentioning "O_NOFOLLOW"/"O_EXCL" in a string cannot pass (#1523).
    const saveCode = stripStringLiterals(saveFn);
    const openMatch =
      /(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=\s*(?:await\s+)?open\s*\(/.exec(
        saveCode,
      );
    const openCallIdx = openMatch
      ? openMatch.index + openMatch[0].length - 1
      : -1;
    const handleVar = openMatch ? openMatch[1] : null;
    const preOpen = openMatch ? saveCode.slice(0, openMatch.index) : "";
    const callsSafeDirBeforeOpen = /\bensureSafeAudioDirectory\s*\(/.test(
      preOpen,
    );
    const callsProtectedCheckBeforeOpen =
      /\bassertNoProtectedPathSegments\s*\(/.test(preOpen);

    // Extract the actual 2nd argument (`flags`) passed to `open(target, flags, ...)`
    // and verify it bitwise-ORs O_CREAT, O_EXCL, and O_NOFOLLOW in real code (#1523).
    let openFlagsEnforced = false;
    if (openCallIdx >= 0) {
      const openArgsParen = readBalancedParens(saveCode, openCallIdx);
      const openArgs = openArgsParen ? splitTopLevelArgs(openArgsParen) : [];
      const flagsArg = openArgs[1] ?? "";
      let flagsExpr = flagsArg;
      if (/^[A-Za-z_]\w*$/.test(flagsArg)) {
        const assignRe = new RegExp(
          `\\b(?:const|let|var)\\s+${flagsArg}\\s*=\\s*([^;]+);`,
        );
        const fm = assignRe.exec(preOpen);
        flagsExpr = fm ? fm[1] : "";
      }
      openFlagsEnforced =
        /\bO_NOFOLLOW\b/.test(flagsExpr) &&
        /\bO_EXCL\b/.test(flagsExpr) &&
        /\bO_CREAT\b/.test(flagsExpr) &&
        /\|/.test(flagsExpr);
    }

    // Verify EVERY writeFile() call in saveBriefingAudioFile writes exclusively through the
    // handle returned by open() — blocking `writeFile(...)`, `fs.writeFile(...)`, and `fsPromises.writeFile(...)` (#1523).
    let usesOnlyOpenHandleWrite = false;
    if (handleVar) {
      const writeRe =
        /(?:([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\.)?\bwriteFile\s*\(/g;
      let wm;
      let sawHandleWrite = false;
      let sawForeignWrite = false;
      while ((wm = writeRe.exec(saveCode)) !== null) {
        if (wm[1] === handleVar) {
          sawHandleWrite = true;
        } else {
          sawForeignWrite = true;
        }
      }
      usesOnlyOpenHandleWrite = sawHandleWrite && !sawForeignWrite;
    }

    if (
      openCallIdx < 0 ||
      !callsSafeDirBeforeOpen ||
      !callsProtectedCheckBeforeOpen ||
      !openFlagsEnforced ||
      !usesOnlyOpenHandleWrite
    ) {
      violations.push(
        `[${guardId}] saveBriefingAudioFile() in ${relPath} must validate parent via ensureSafeAudioDirectory() + assertNoProtectedPathSegments() before open() with bitwise O_CREAT|O_EXCL|O_NOFOLLOW and write strictly through the opened handle (#1461/#1523).`,
      );
    }
  }

  return violations;
}

function goBriefingHandlerEnforcesSponsorGuard(fnBody, actionName, sinkRe) {
  if (!fnBody) return false;
  const sinkIdx = fnBody.search(sinkRe);
  if (sinkIdx < 0) return false;
  const preSink = fnBody.slice(0, sinkIdx);
  const authRe = new RegExp(
    `\\bauthorizeCliFacadeAction\\s*\\([^\\n]*["']${actionName}["']\\s*\\)`,
  );
  if (!authRe.test(preSink)) return false;
  if (!/\bif\s+!ok\s*\{[\s\S]{0,80}\breturn\b/.test(preSink)) return false;

  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(preSink)) !== null) {
    const braceIdx = preSink.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = preSink.slice(im.index + 2, braceIdx);
    if (
      /\bSponsorAccountID\b/.test(cond) &&
      /==\s*""/.test(cond) &&
      !/!=\s*""/.test(
        cond.slice(
          Math.max(0, cond.indexOf("SponsorAccountID") - 20),
          cond.indexOf("SponsorAccountID") + 40,
        ),
      )
    ) {
      const body = readBalancedBraces(preSink, braceIdx);
      if (
        body &&
        /\breturn\b/.test(body) &&
        /\b(?:StatusForbidden|OperationForbidden|writeAgentAPIError)\b/.test(
          body,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function goBriefingHandlerEnforcesHostOwnerGuard(fnBody, actionName) {
  if (!fnBody) return false;
  const upstreamIdx = fnBody.search(/\bcallNodeServicesVoiceCompanion\s*\(/);
  if (upstreamIdx < 0) return false;
  const preUpstream = fnBody.slice(0, upstreamIdx);
  const authRe = new RegExp(
    `\\bauthorizeCliFacadeAction\\s*\\([^\\n]*["']${actionName}["']\\s*\\)`,
  );
  if (!authRe.test(preUpstream)) return false;
  // Require strict logical OR (`||`) when combined so De Morgan inversion (`!ok && !require...`)
  // cannot skip host-owner enforcement (#1523), or two independent returning `if` checks.
  const combinedOrGuard =
    /\bif\s+!ok\s*\|\|\s*![a-z]\w*\.requireAgentBriefingHostOwner\s*\([^)]*\)\s*\{[\s\S]{0,80}\breturn\b/.test(
      preUpstream,
    ) ||
    /\bif\s+![a-z]\w*\.requireAgentBriefingHostOwner\s*\([^)]*\)\s*\|\|\s*!ok\s*\{[\s\S]{0,80}\breturn\b/.test(
      preUpstream,
    );
  const separateGuards =
    /\bif\s+!ok\s*\{[\s\S]{0,80}\breturn\b/.test(preUpstream) &&
    /\bif\s+![a-z]\w*\.requireAgentBriefingHostOwner\s*\([^)]*\)\s*\{[\s\S]{0,80}\breturn\b/.test(
      preUpstream,
    );
  return combinedOrGuard || separateGuards;
}

function goHandlerBlocksExternalNonOwnerBeforeJson(fnBody) {
  if (!fnBody) return false;
  const jsonIdx = fnBody.search(/\bc\.JSON\s*\(/);
  if (jsonIdx < 0) return false;
  const preJson = fnBody.slice(0, jsonIdx);
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(preJson)) !== null) {
    const braceIdx = preJson.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = preJson.slice(im.index + 2, braceIdx);
    if (!/\bExternalNonOwner\b/.test(cond)) continue;
    // Reject inverted `!authority...ExternalNonOwner` or `ExternalNonOwner == false`.
    if (
      /![^\n&|]*\bExternalNonOwner\b/.test(cond) ||
      /\bExternalNonOwner\s*==\s*false\b/.test(cond)
    ) {
      continue;
    }
    const body = readBalancedBraces(preJson, braceIdx);
    if (
      body &&
      /\b(?:return|writeAgentAPIError|writeError|ErrForbidden|StatusForbidden)\b/.test(
        body,
      )
    ) {
      return true;
    }
  }
  return false;
}

function routineModelRedactsForExternalNonOwner(
  listFn,
  getFn,
  routinesSource,
  appCombinedGo,
) {
  if (!listFn || !getFn) return false;
  // Option B1: Both handlers directly refuse ExternalNonOwner requests before c.JSON.
  if (
    goHandlerBlocksExternalNonOwnerBeforeJson(listFn) &&
    goHandlerBlocksExternalNonOwnerBeforeJson(getFn)
  ) {
    return true;
  }

  // Option B2: Both handlers delegate to agentRoutineModelForAuth (or filter event-listener routines)
  // AND the live call-graph redacts BOTH webhook_id encoding AND event_rules for ExternalNonOwner.
  if (
    !/\bagentRoutineModelForAuth\s*\(/.test(listFn) ||
    !/\bagentRoutineModelForAuth\s*\(/.test(getFn)
  ) {
    return false;
  }
  const modelFn = readGoFnBlock(routinesSource, "agentRoutineModelForAuth");
  if (!modelFn) return false;
  const modelGraph = collectReachableGoBodies(modelFn, appCombinedGo, 2).join(
    "\n",
  );
  if (!/\bExternalNonOwner\b/.test(modelGraph)) return false;

  // Inspect balanced `if` blocks on ExternalNonOwner so empty `if !ExternalNonOwner {}`
  // or inverted polarity never satisfies webhook-encoding or event-rules redaction.
  let gatesWebhookEncoder = false;
  let stripsEventRulesOnTaint = false;
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(modelGraph)) !== null) {
    const braceIdx = modelGraph.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = modelGraph.slice(im.index + 2, braceIdx);
    if (!/\bExternalNonOwner\b/.test(cond)) continue;
    const body = readBalancedBraces(modelGraph, braceIdx);
    if (!body) continue;
    const isNegatedTaint =
      /![^\n&|]*\bExternalNonOwner\b/.test(cond) ||
      /\bExternalNonOwner\s*==\s*false\b/.test(cond);
    if (isNegatedTaint) {
      if (/\b(?:encodeAgentWebhookID|encodeWebhook\s*=)\b/.test(body)) {
        gatesWebhookEncoder = true;
      }
      if (
        /\bEventRules\s*=|\bagentEventRulesToAPI\s*\(/.test(body) &&
        !/_\s*=\s*EventRules\b/.test(body)
      ) {
        stripsEventRulesOnTaint = true;
      }
    } else {
      if (
        /\b(?:encodeWebhook\s*=\s*nil|EventRules\s*=\s*nil|return\b)\b/.test(
          body,
        )
      ) {
        gatesWebhookEncoder = true;
      }
      if (
        /\b(?:EventRules\s*=\s*nil|Schedule\.EventRules\s*=\s*nil|redactEventRules\s*\(|stripEventRules\s*\()/.test(
          body,
        ) ||
        /\bagentRoutineModelWithWebhookEncoder\s*\([^)\n]*,\s*nil\s*\)/.test(
          body,
        )
      ) {
        stripsEventRulesOnTaint = true;
      }
    }
  }

  // Also accept handlers that actually reject/skip or clear EventRules in a positive ExternalNonOwner branch
  // (never no-op `_ = EventRules`, #1523).
  const bothHandlersFilterListeners = [listFn, getFn].every((fn) => {
    const hIfRe = /\bif\b/g;
    let hm;
    while ((hm = hIfRe.exec(fn)) !== null) {
      const bIdx = fn.indexOf("{", hm.index + 2);
      if (bIdx < 0) continue;
      const cond = fn.slice(hm.index + 2, bIdx);
      if (
        !/\bExternalNonOwner\b/.test(cond) ||
        /![^\n&|]*\bExternalNonOwner\b/.test(cond) ||
        /\bExternalNonOwner\s*==\s*false\b/.test(cond)
      ) {
        continue;
      }
      const body = readBalancedBraces(fn, bIdx);
      if (
        body &&
        /\b(?:continue|StatusForbidden|writeAgentAPIError|return\b|EventRules\s*=\s*nil|redactEventRules\s*\(|stripEventRules\s*\()/.test(
          body,
        )
      ) {
        return true;
      }
    }
    return false;
  });

  return (
    (gatesWebhookEncoder && stripsEventRulesOnTaint) ||
    bothHandlersFilterListeners
  );
}

function goSnippetHasDedupeNormalization(snippet, webhookVerifyCombinedGo) {
  const withoutFallback = snippet.replace(
    /\bsignedBodyDedupeKey\s*\(/g,
    "__fallback_skipped__(",
  );
  const graph = collectReachableGoBodies(
    withoutFallback,
    webhookVerifyCombinedGo,
    3,
  ).join("\n");
  const handlesNul =
    /\\x00|\\u0000|'\\x00'|0x00|\bbyte\s*\(\s*0\s*\)|\br\s*==\s*0\b/.test(
      graph,
    );
  const handlesUtf8 =
    /\b(?:strings\.ToValidUTF8|utf8\.ValidString|utf8\.Valid)\s*\(/.test(graph);
  const hashesOrBoundsOverlong =
    /\b(?:sha256\.Sum256|sha256\.New|signedBodyDedupeKey|hashDedupeKey)\s*\(/.test(
      graph,
    );
  return handlesNul && handlesUtf8 && hashesOrBoundsOverlong;
}

function signedDedupeKeyIsNormalized(signedDedupeFn, webhookVerifyCombinedGo) {
  if (!signedDedupeFn) return false;
  // Reject any provider branch in SignedDedupeKey that still returns raw unnormalized
  // `"slack:" + id`, `"pd:" + id`, `"stripe:" + id`, `"std:" + id`, or bare `return msgID`.
  if (
    /\breturn\s+"(?:slack|pd|stripe|std):"\s*\+\s*[A-Za-z_]\w*\b/.test(
      signedDedupeFn,
    ) ||
    /\breturn\s+msgID\b/.test(signedDedupeFn)
  ) {
    return false;
  }

  // If every provider branch delegates exclusively to signedBodyDedupeKey (pure hex SHA-256)
  // without extracting raw JSON IDs or webhook-id headers, NUL/UTF-8/overlong issues cannot occur.
  const extractsProviderId =
    /\bjson\.Unmarshal\s*\(|\bheaders\.Get\s*\(\s*"webhook-id"\s*\)/.test(
      signedDedupeFn,
    );
  if (
    !extractsProviderId &&
    /\bsignedBodyDedupeKey\s*\(/.test(signedDedupeFn)
  ) {
    return true;
  }

  // Per-provider verification (#1523): when SignedDedupeKey switches on provider, verify that
  // EVERY provider case extracting raw JSON/header IDs routes its return through a verified
  // normalizer (or assigns a shared variable normalized after the switch with no unnormalized early return).
  const swMatch = /\bswitch\b[^{]*\{/.exec(signedDedupeFn);
  if (swMatch) {
    const swOpenIdx = swMatch.index + swMatch[0].length - 1;
    const swBody = readBalancedBraces(signedDedupeFn, swOpenIdx);
    if (!swBody) return false;
    const postSwitch = signedDedupeFn.slice(swOpenIdx + swBody.length);
    const postSwitchNormalizes = goSnippetHasDedupeNormalization(
      postSwitch,
      webhookVerifyCombinedGo,
    );

    const clauses = extractSwitchCaseBodies(swBody);
    for (const clause of clauses) {
      const clauseExtractsId =
        /\bjson\.Unmarshal\s*\(|\bheaders\.Get\s*\(\s*"webhook-id"\s*\)/.test(
          clause.body,
        );
      if (!clauseExtractsId) continue;

      // Check every non-fallback `return` inside this provider case.
      const returnRe = /\breturn\s+([^\n]+)/g;
      let rm;
      let sawNonFallbackReturn = false;
      while ((rm = returnRe.exec(clause.body)) !== null) {
        const retExpr = rm[1].trim();
        if (/^signedBodyDedupeKey\s*\(/.test(retExpr)) continue;
        sawNonFallbackReturn = true;
        let checkExpr = retExpr;
        if (/^[A-Za-z_]\w*$/.test(retExpr)) {
          const preRet = clause.body.slice(0, rm.index);
          const varAssignRe = new RegExp(
            `\\b${retExpr}\\s*:?=\\s*([^\\n]+)`,
            "g",
          );
          let lastRhs = "";
          let am;
          while ((am = varAssignRe.exec(preRet)) !== null) {
            lastRhs = am[1].trim();
          }
          checkExpr = lastRhs;
        }
        if (
          !checkExpr ||
          !goSnippetHasDedupeNormalization(checkExpr, webhookVerifyCombinedGo)
        ) {
          return false;
        }
      }
      if (!sawNonFallbackReturn && !postSwitchNormalizes) {
        return false;
      }
    }
    return goSnippetHasDedupeNormalization(
      signedDedupeFn,
      webhookVerifyCombinedGo,
    );
  }

  return goSnippetHasDedupeNormalization(
    signedDedupeFn,
    webhookVerifyCombinedGo,
  );
}

function extractStructFieldExpr(source, structTypeName, fieldName) {
  const re = new RegExp(`\\b${structTypeName}\\s*\\{`, "g");
  let m;
  while ((m = re.exec(source)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const body = readBalancedBraces(source, braceIdx);
    if (!body) continue;
    const fieldRe = new RegExp(`\\b${fieldName}\\s*:\\s*([^,\\n}]+)`);
    const fm = fieldRe.exec(body);
    if (fm) return fm[1].trim();
  }
  return null;
}

function webhookServiceHasDedupeParity(
  receiveFn,
  recordDeliveryFn,
  webhookCombinedGo,
  signedDedupeNormalized,
) {
  if (!receiveFn || !recordDeliveryFn) return false;
  const lookupExpr = extractStructFieldExpr(
    receiveFn,
    "HasRecentWebhookDeliveryByDedupeKeyParams",
    "DedupeKey",
  );
  const insertExpr = extractStructFieldExpr(
    recordDeliveryFn,
    "InsertWebhookDeliveryParams",
    "DedupeKey",
  );
  if (!lookupExpr || !insertExpr) return false;

  const insertUsesTruncate = /\btruncateString\s*\(/.test(insertExpr);
  if (insertUsesTruncate) {
    // If recordDelivery still truncates to N, lookup MUST apply the exact same
    // truncation OR both must pass through a shared normalizer that bounds <= N.
    const limitMatch = /\btruncateString\s*\([^,]+,\s*(\d+)\s*\)/.exec(
      insertExpr,
    );
    const limit = limitMatch ? limitMatch[1] : null;
    if (
      limit &&
      new RegExp(`\\btruncateString\\s*\\([^,]+,\\s*${limit}\\s*\\)`).test(
        lookupExpr,
      )
    ) {
      return true;
    }
    // Check if Receive assigned `lookupExpr` from a shared normalizer (or `truncateString(..., limit)`)
    // before BOTH HasRecentWebhookDeliveryByDedupeKey and recordDelivery.
    const lookupVar = /^[A-Za-z_]\w*$/.test(lookupExpr) ? lookupExpr : null;
    if (lookupVar) {
      const assignRe = new RegExp(`\\b${lookupVar}\\s*:?=\\s*([^\\n]+)`);
      const am = assignRe.exec(receiveFn);
      if (am) {
        const rhs = am[1];
        if (
          (limit &&
            new RegExp(
              `\\btruncateString\\s*\\([^,]+,\\s*${limit}\\s*\\)`,
            ).test(rhs)) ||
          /\b(?:normalize\w*DedupeKey|NormalizeDedupeKey|CanonicalizeDedupeKey)\s*\(/i.test(
            rhs,
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  // Insert does NOT truncate asymmetrically: accept if lookup and insert invoke the same
  // normalizer, OR Receive/buildEvent normalizes DedupeKey, OR SignedDedupeKey is normalized.
  const normCallRe =
    /\b(?:normalize\w*DedupeKey|NormalizeDedupeKey|CanonicalizeDedupeKey)\s*\(/i;
  if (normCallRe.test(lookupExpr) && normCallRe.test(insertExpr)) {
    return true;
  }
  const receiveGraph = collectReachableGoBodies(
    receiveFn,
    webhookCombinedGo,
    2,
  ).join("\n");
  if (normCallRe.test(receiveGraph)) {
    return true;
  }
  return signedDedupeNormalized;
}

function eventListenerSanitizesStableEventIdBeforeInsert(
  fireFn,
  reminderCombinedGo,
) {
  if (!fireFn) return false;
  const insertIdx = fireFn.indexOf("InsertRoutineEventListenerReceipt(");
  if (insertIdx < 0) return false;
  const preInsert = fireFn.slice(0, insertIdx);

  // Scope strictly to the dataflow feeding `StableEventID:` in InsertRoutineEventListenerReceiptParams
  // so unrelated callees like DeriveEventFoldKey() (which use "\x00" as a hash separator) never mask
  // an unsanitized stableEventID.
  const stableExpr =
    extractStructFieldExpr(
      fireFn.slice(insertIdx),
      "InsertRoutineEventListenerReceiptParams",
      "StableEventID",
    ) || "stableEventID";
  const varNameMatch = /^[A-Za-z_]\w*$/.exec(stableExpr);
  const trackedVar = varNameMatch ? varNameMatch[0] : null;

  const relevantLines = [];
  if (trackedVar) {
    const varRe = new RegExp(`\\b(?:${trackedVar}|EventID)\\b`);
    const lines = preInsert.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (varRe.test(lines[i])) {
        relevantLines.push(lines[i]);
        // Include immediate body lines if this line starts an `if` block on the tracked var.
        if (/\bif\b[^{]*\{/.test(lines[i])) {
          for (let j = i + 1; j < Math.min(lines.length, i + 5); j += 1) {
            relevantLines.push(lines[j]);
            if (lines[j].includes("}")) break;
          }
        }
      }
    }
  } else {
    relevantLines.push(stableExpr);
  }

  const seedSnippet = relevantLines.join("\n");
  const dataflowGraph = collectReachableGoBodies(
    seedSnippet,
    reminderCombinedGo,
    2,
  ).join("\n");

  // Require BOTH NUL stripping/rejection AND UTF-8 repair/rejection to actually take effect
  // (reject empty `if strings.Contains(..., "\x00") {}` and discarded `_ = strings.ToValidUTF8(...)`, #1523).
  const assignsOrReturnsNulStrip =
    /(?:(?:[A-Za-z]\w*|_[A-Za-z0-9_]+)\s*:?=|\breturn\b)\s*[^\n;]*\b(?:strings\.ReplaceAll|strings\.Replace|strings\.NewReplacer\s*\([^)]*\)\.Replace|bytes\.ReplaceAll)\s*\([\s\S]{0,160}(?:\\x00|\\u0000|'\\x00'|0x00|,\s*0\s*\))/.test(
      dataflowGraph,
    ) ||
    /(?:(?:[A-Za-z]\w*|_[A-Za-z0-9_]+)\s*:?=|\breturn\b)\s*[^\n;]*\bstrings\.Map\s*\([\s\S]{0,160}(?:\\x00|\\u0000|'\\x00'|0x00|\br\s*==\s*0\b)/.test(
      dataflowGraph,
    );

  let rejectsNulInBranch = false;
  const nulIfRe = /\bif\b/g;
  let nm;
  while ((nm = nulIfRe.exec(dataflowGraph)) !== null) {
    const bIdx = dataflowGraph.indexOf("{", nm.index + 2);
    if (bIdx < 0) continue;
    const cond = dataflowGraph.slice(nm.index + 2, bIdx);
    if (
      /\b(?:strings\.Contains|strings\.ContainsAny|strings\.ContainsRune|strings\.IndexByte)\s*\([^)]*(?:\\x00|\\u0000|'\\x00'|0x00|,\s*0\s*\))/.test(
        cond,
      ) ||
      /\b(?:r|ch|b|c)\s*==\s*(?:'\\x00'|0x00|0\b)/.test(cond)
    ) {
      const body = readBalancedBraces(dataflowGraph, bIdx);
      if (
        body &&
        /\b(?:return\b|continue\b|stableEventID\s*=|[A-Za-z]\w*\s*=)/.test(body)
      ) {
        rejectsNulInBranch = true;
        break;
      }
    }
  }
  const stripsOrRejectsNul = assignsOrReturnsNulStrip || rejectsNulInBranch;

  const repairsUtf8Effective =
    /(?:(?:[A-Za-z]\w*|_[A-Za-z0-9_]+)\s*:?=|\breturn\b)\s*[^\n;]*\bstrings\.ToValidUTF8\s*\(/.test(
      dataflowGraph,
    );

  let rejectsInvalidUtf8 = false;
  const utf8IfRe = /\bif\b/g;
  let um;
  while ((um = utf8IfRe.exec(dataflowGraph)) !== null) {
    const bIdx = dataflowGraph.indexOf("{", um.index + 2);
    if (bIdx < 0) continue;
    const cond = dataflowGraph.slice(um.index + 2, bIdx);
    if (/!\s*utf8\.Valid(?:String)?\s*\(/.test(cond)) {
      const body = readBalancedBraces(dataflowGraph, bIdx);
      if (
        body &&
        /\b(?:return\b|stableEventID\s*=|[A-Za-z]\w*\s*=)/.test(body)
      ) {
        rejectsInvalidUtf8 = true;
        break;
      }
    }
  }

  return stripsOrRejectsNul && (repairsUtf8Effective || rejectsInvalidUtf8);
}

/**
 * Guard 43 (#1461 zero-debt + #1469/#1470 monotonic subset):
 * - Zero-debt (#1461):
 *   * `apps/teamhub-cli/src/briefing-audio-io.ts`: lstat/isSymbolicLink refusal,
 *     non-recursive mkdir, realpath -> assertNoProtectedPathSegments, O_CREAT|O_EXCL|O_NOFOLLOW
 *   * `apps/teamhub/internal/app/contract_server_agent_briefing_companion.go`:
 *     `authorizeCliFacadeAction` + non-empty `SponsorAccountID` / host-owner checks
 * - Monotonic (#1469 & #1470):
 *   * `agent-routines:external-non-owner-event-rules-redaction` (#1469)
 *   * `webhookverify:signed-dedupe-key-nul-utf8-length-normalization` (#1470)
 *   * `webhook-service:dedupe-lookup-insert-normalization-parity` (#1470)
 *   * `event-listener:receipt-stable-event-id-utf8-nul-guard` (#1470)
 */
export function checkTeamHubRoutineTaintWebhookDedupeAndBriefingIoBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId =
    "teamhub-routine-event-rules-taint-webhook-dedupe-and-briefing-io";
  const rels = {
    briefingAudioIo: "apps/teamhub-cli/src/briefing-audio-io.ts",
    briefingCompanion:
      "apps/teamhub/internal/app/contract_server_agent_briefing_companion.go",
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    agentRoutines:
      "apps/teamhub/internal/app/contract_server_agent_routines.go",
    webhookVerify: "packages/secguard-go/webhookverify/webhookverify.go",
    webhookService: "apps/teamhub/internal/webhook/service.go",
    eventListener: "apps/teamhub/internal/reminder/event_listener.go",
  };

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
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  // 1. Zero-debt locks on PR #1461 (CLI briefing audio I/O + Companion facade auth).
  const violations = [
    ...checkBriefingAudioIoSafety(
      loaded.briefingAudioIo,
      rels.briefingAudioIo,
      guardId,
    ),
  ];

  const getContextFn = readGoFnBlock(
    loaded.briefingCompanion,
    "getAgentBriefingContext",
  );
  if (
    !goBriefingHandlerEnforcesSponsorGuard(
      getContextFn,
      "briefing_context",
      /\bloadVoiceCompanionBriefingSources\s*\(/,
    )
  ) {
    violations.push(
      `[${guardId}] getAgentBriefingContext in ${rels.briefingCompanion} must enforce authorizeCliFacadeAction("briefing_context") and reject empty SponsorAccountID before loading briefing sources (#1461).`,
    );
  }

  const bargeInFn = readGoFnBlock(
    loaded.briefingCompanion,
    "submitAgentBriefingBargeIn",
  );
  if (
    !goBriefingHandlerEnforcesSponsorGuard(
      bargeInFn,
      "briefing_barge_in",
      /\b(?:resolveVoiceCompanionBargeInRoom|commitVoiceCompanionBargeInMsg)\s*\(/,
    )
  ) {
    violations.push(
      `[${guardId}] submitAgentBriefingBargeIn in ${rels.briefingCompanion} must enforce authorizeCliFacadeAction("briefing_barge_in") and reject empty SponsorAccountID before resolving/committing barge-in (#1461).`,
    );
  }

  const getLatestFn = readGoFnBlock(
    loaded.briefingCompanion,
    "getAgentBriefingLatest",
  );
  if (
    !goBriefingHandlerEnforcesHostOwnerGuard(getLatestFn, "briefing_latest")
  ) {
    violations.push(
      `[${guardId}] getAgentBriefingLatest in ${rels.briefingCompanion} must enforce authorizeCliFacadeAction("briefing_latest") + requireAgentBriefingHostOwner() before calling Voice Companion (#1461).`,
    );
  }

  const generateFn = readGoFnBlock(
    loaded.briefingCompanion,
    "generateAgentBriefing",
  );
  if (
    !goBriefingHandlerEnforcesHostOwnerGuard(generateFn, "briefing_generate")
  ) {
    violations.push(
      `[${guardId}] generateAgentBriefing in ${rels.briefingCompanion} must enforce authorizeCliFacadeAction("briefing_generate") + requireAgentBriefingHostOwner() before calling Voice Companion (#1461).`,
    );
  }

  // 2. Monotonic checks on #1469 & #1470.
  const observedGaps = [];
  const appCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/app"),
  );
  const webhookVerifyCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "packages/secguard-go/webhookverify"),
  );
  const webhookCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/webhook"),
  );
  const reminderCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/reminder"),
  );

  // 2a. #1469: ExternalNonOwner taint on listAgentRoutines / getAgentRoutine.
  const listRoutinesPolicy = readGoMapEntryBlock(
    loaded.actionPolicy,
    "list_routines",
  );
  const listRoutinesAllowsTainted =
    !listRoutinesPolicy ||
    /\bExternalNonOwnerAllowed\s*:\s*true\b/.test(listRoutinesPolicy);
  const listRoutinesFn = readGoFnBlock(
    loaded.agentRoutines,
    "listAgentRoutines",
  );
  const getRoutineFn = readGoFnBlock(loaded.agentRoutines, "getAgentRoutine");
  if (
    listRoutinesAllowsTainted &&
    !routineModelRedactsForExternalNonOwner(
      listRoutinesFn,
      getRoutineFn,
      loaded.agentRoutines,
      appCombined,
    )
  ) {
    observedGaps.push(
      "agent-routines:external-non-owner-event-rules-redaction",
    );
  }

  // 2b. #1470a: webhookverify.SignedDedupeKey NUL/UTF-8/overlong normalization.
  const signedDedupeFn = readGoFnBlock(loaded.webhookVerify, "SignedDedupeKey");
  const signedDedupeNormalized = signedDedupeKeyIsNormalized(
    signedDedupeFn,
    webhookVerifyCombined,
  );
  if (!signedDedupeNormalized) {
    observedGaps.push(
      "webhookverify:signed-dedupe-key-nul-utf8-length-normalization",
    );
  }

  // 2c. #1470b: webhook/service.go lookup-vs-insert dedupe parity.
  const receiveFn = readGoFnBlock(loaded.webhookService, "Receive");
  const recordDeliveryFn = readGoFnBlock(
    loaded.webhookService,
    "recordDelivery",
  );
  if (
    !webhookServiceHasDedupeParity(
      receiveFn,
      recordDeliveryFn,
      webhookCombined,
      signedDedupeNormalized,
    )
  ) {
    observedGaps.push(
      "webhook-service:dedupe-lookup-insert-normalization-parity",
    );
  }

  // 2d. #1470c: reminder/event_listener.go stableEventID NUL & UTF-8 sanitization.
  const fireFn = readGoFnBlock(loaded.eventListener, "fireOrFoldEventListener");
  if (
    !eventListenerSanitizesStableEventIdBeforeInsert(fireFn, reminderCombined)
  ) {
    observedGaps.push("event-listener:receipt-stable-event-id-utf8-nul-guard");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "teamhub_routine_taint_and_dedupe_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.teamhub_routine_taint_and_dedupe_legacy_gaps,
    violationMessages: {
      "agent-routines:external-non-owner-event-rules-redaction": `[${guardId}] listAgentRoutines / getAgentRoutine (${rels.agentRoutines}) and "list_routines" (${rels.actionPolicy}) must deny or redact event_rules and webhook_id handles when ExternalNonOwner is true (#1469).`,
      "event-listener:receipt-stable-event-id-utf8-nul-guard": `[${guardId}] fireOrFoldEventListener in ${rels.eventListener} must strip NUL bytes and repair/reject invalid UTF-8 on stableEventID before InsertRoutineEventListenerReceipt (#1470).`,
      "webhook-service:dedupe-lookup-insert-normalization-parity": `[${guardId}] Receive and recordDelivery in ${rels.webhookService} must use identically normalized/bounded dedupe keys between HasRecentWebhookDeliveryByDedupeKey and InsertWebhookDelivery (#1470).`,
      "webhookverify:signed-dedupe-key-nul-utf8-length-normalization": `[${guardId}] SignedDedupeKey in ${rels.webhookVerify} must strip NUL bytes, repair invalid UTF-8, and deterministically hash/bound overlong provider IDs instead of returning raw JSON IDs (#1470).`,
    },
    ratchetReason: (gap) =>
      `TeamHub routine taint / webhook dedupe gap "${gap}" is now fixed; tighten teamhub_routine_taint_and_dedupe_legacy_gaps in ratchet-baselines.json (#1469/#1470).`,
  });

  const allViolations = [...violations, ...monotonic.violations];
  return {
    id: guardId,
    ok: allViolations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations: allViolations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const checks = [checkTeamHubRoutineTaintWebhookDedupeAndBriefingIoBoundary()];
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
