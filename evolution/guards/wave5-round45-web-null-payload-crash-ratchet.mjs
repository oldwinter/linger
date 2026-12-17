#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 62 (Round 45 Chaos QA P1 #1732 4-path Chrome [null] payload crash,
// hardened for #1769 G62-1..G62-6b with strict positive null-safety verification):
// - web-rooms:spoken-face-null-member-guard: room-spoken-face.ts spokenRoomFace must positively filter null members and never return raw members
// - web-library:document-logical-title-null-guard: document-display-name.ts documentLogicalTitle must positively guard document.title before any .trim()
// - web-rooms:work-items-null-entry-guard: use-room-work-items.ts, agent-task-sidebar-model.ts, and agent-task-sidebar-panel.tsx must positively guard null items before reading .archived_at or .task_execution
// - web-documents:document-from-null-source-guard: room-navigation.tsx, use-unified-document-page-model.ts, and use-room-document-session.ts must positively guard null entries in every document.from .some/.find callback

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG62 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
  loadSourceFiles,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import { hasLiveTsIf } from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round45-web-null-payload-crash-ratchet";
const BASELINE_KEY = "round45_web_null_payload_crash_legacy_gaps";

const FILES = {
  spokenFace: path.posix.join(
    "apps/web/src/features/rooms/members",
    "room-spoken-face.ts",
  ),
  docDisplayName: path.posix.join(
    "apps/web/src/features/library",
    "document-display-name.ts",
  ),
  roomWorkItems: path.posix.join(
    "apps/web/src/features/rooms/chat",
    "use-room-work-items.ts",
  ),
  sidebarModel: path.posix.join(
    "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar",
    "agent-task-sidebar-model.ts",
  ),
  sidebarPanel: path.posix.join(
    "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar",
    "agent-task-sidebar-panel.tsx",
  ),
  roomNav: path.posix.join(
    "apps/web/src/features/rooms",
    "room-navigation.tsx",
  ),
  unifiedDocModel: path.posix.join(
    "apps/web/src/features/rooms/documents",
    "use-unified-document-page-model.ts",
  ),
  roomDocSession: path.posix.join(
    "apps/web/src/features/rooms/documents",
    "use-room-document-session.ts",
  ),
};

const VIOLATION_MESSAGES = {
  "web-rooms:spoken-face-null-member-guard":
    "apps/web/src/features/rooms/members/room-spoken-face.ts spokenRoomFace must filter out null/non-object entries in members before reading member.id or returning members (#1732).",
  "web-library:document-logical-title-null-guard":
    "apps/web/src/features/library/document-display-name.ts documentLogicalTitle must guard document.title against null/undefined/non-string before calling .trim() (#1732).",
  "web-rooms:work-items-null-entry-guard":
    "apps/web/src/features/rooms/chat/use-room-work-items.ts, agent-task-sidebar-model.ts, and agent-task-sidebar-panel.tsx must guard null entries in room work-items payloads before reading .archived_at or .task_execution (#1732).",
  "web-documents:document-from-null-source-guard":
    "room-navigation.tsx, use-unified-document-page-model.ts, and use-room-document-session.ts must guard null entries in document.from before reading source.binding_kind (#1732).",
};

function liveTsFn(src, name) {
  const fn = extractTsFnG62(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findFirstBareMemberAccess(code, ident) {
  const re = new RegExp(`\\b${escapeRe(ident)}\\.(?!\\.)`);
  const m = re.exec(code);
  return m ? m.index : -1;
}

function isPositiveNullRejectDisjunct(disjunct, ident) {
  const d = unwrapOuterParens(disjunct.trim());
  if (!d || /&&/.test(d)) return false;
  const id = escapeRe(ident);
  return (
    new RegExp(`^!\\s*${id}(?![\\w$.])`).test(d) ||
    new RegExp(`^typeof\\s+${id}(?![\\w$.])\\s*!==?\\s*"object"$`).test(d) ||
    new RegExp(`^${id}\\s*===?\\s*(?:null|undefined)$`).test(d) ||
    new RegExp(`^(?:null|undefined)\\s*===?\\s*${id}$`).test(d)
  );
}

function isPositiveTruthyGuard(conjunct, ident, allowOptionalEq = false) {
  const c = unwrapOuterParens(conjunct.trim());
  if (!c || /\|\|/.test(c)) return false;
  const id = escapeRe(ident);
  if (new RegExp(`^${id}$`).test(c)) return true;
  if (new RegExp(`^${id}\\s*!==?\\s*(?:null|undefined)$`).test(c)) return true;
  if (new RegExp(`^(?:null|undefined)\\s*!==?\\s*${id}$`).test(c)) return true;
  if (new RegExp(`^typeof\\s+${id}\\s*===?\\s*"object"$`).test(c)) return true;
  if (
    new RegExp(
      `^typeof\\s+${id}\\?\\.[A-Za-z_$]\\w*\\s*===?\\s*"string"$`,
    ).test(c)
  ) {
    return true;
  }
  const boolCall = /^Boolean\s*\(([\s\S]+)\)$/.exec(c);
  if (boolCall) {
    const inner = unwrapOuterParens(boolCall[1].trim());
    if (splitTopLevelOp(inner, "||").length !== 1) return false;
    const innerConj = splitTopLevelOp(inner, "&&");
    return innerConj.some((part) =>
      isPositiveTruthyGuard(part, ident, allowOptionalEq),
    );
  }
  if (
    allowOptionalEq &&
    new RegExp(
      `^${id}\\?\\.[A-Za-z_$]\\w*\\s*===?\\s*(?:"[^"]*"|'[^']*'|[A-Za-z_$][\\w$]*)`,
    ).test(c)
  ) {
    return true;
  }
  return false;
}

function parseCallback(parensBlock) {
  if (
    !parensBlock ||
    !parensBlock.startsWith("(") ||
    !parensBlock.endsWith(")")
  ) {
    return null;
  }
  const inner = parensBlock.slice(1, -1).trim();
  const arrowParen =
    /^\(\s*([A-Za-z_$]\w*)(?:\s*:[^)]*)?\)\s*(?::[^=>{]+)?=>\s*([\s\S]+)$/.exec(
      inner,
    );
  const arrowBare = /^([A-Za-z_$]\w*)\s*=>\s*([\s\S]+)$/.exec(inner);
  const fnExpr =
    /^function\s*\(\s*([A-Za-z_$]\w*)(?:\s*:[^)]*)?\)\s*(?::[^{]+)?(\{[\s\S]+\})$/.exec(
      inner,
    );
  const m = arrowParen ?? arrowBare ?? fnExpr;
  if (!m) return null;
  const param = m[1];
  const body = m[2].trim();
  return { param, body, isBlock: body.startsWith("{") && body.endsWith("}") };
}

function isExpressionNullSafe(exprRaw, param, requireObjectFilter) {
  const expr = unwrapOuterParens(exprRaw.trim());
  if (!expr) return false;
  if (!requireObjectFilter && findFirstBareMemberAccess(expr, param) < 0) {
    return true;
  }
  if (splitTopLevelOp(expr, "||").length !== 1) return false;
  const conjuncts = splitTopLevelOp(expr, "&&");
  let guarded = false;
  for (const conj of conjuncts) {
    if (isPositiveTruthyGuard(conj, param, !requireObjectFilter)) {
      guarded = true;
      continue;
    }
    if (findFirstBareMemberAccess(conj, param) >= 0 && !guarded) {
      return false;
    }
  }
  return guarded;
}

function isCallbackNullSafe(parensBlock, requireObjectFilter) {
  const cb = parseCallback(parensBlock);
  if (!cb) return false;
  const { param, body, isBlock } = cb;
  if (!isBlock) {
    return isExpressionNullSafe(body, param, requireObjectFilter);
  }
  const inner = stripDeadFalseBranches(body.slice(1, -1));
  const firstBareIdx = findFirstBareMemberAccess(inner, param);
  if (!requireObjectFilter && firstBareIdx < 0) {
    return true;
  }
  const prefix = firstBareIdx >= 0 ? inner.slice(0, firstBareIdx) : inner;
  const hasEarlyFalseIf = hasLiveTsIf(
    prefix,
    (c) =>
      splitTopLevelOp(unwrapOuterParens(c), "||").some((d) =>
        isPositiveNullRejectDisjunct(d, param),
      ),
    (b) => /\breturn\s+false\b/.test(b),
  );
  if (hasEarlyFalseIf) return true;

  // Check `return <expr>` when no bare `param.` appeared before `return`
  const retRe = /\breturn\s+([^;\n}]+)/g;
  for (const match of inner.matchAll(retRe)) {
    if (firstBareIdx >= 0 && match.index > firstBareIdx) break;
    if (isExpressionNullSafe(match[1], param, requireObjectFilter)) {
      return true;
    }
  }
  return false;
}

function collectMethodCalls(src, callPrefixRe) {
  const calls = [];
  for (const match of src.matchAll(callPrefixRe)) {
    const openIdx = src.indexOf("(", match.index + match[0].length - 1);
    const parens = openIdx >= 0 ? readBalancedParens(src, openIdx) : null;
    if (parens) calls.push({ index: match.index, parens });
  }
  return calls;
}

function isSpokenRoomFaceSafe(faceFn) {
  if (!faceFn) return false;
  // Positive requirement: sanitize `members` into a filtered array (dropping null entries)
  // AND never return raw `members` via `[...members]`, `members.slice()`, or `members`.
  const filterDeclRe =
    /\b(?:const|let)\s+([A-Za-z_$]\w*)\s*=\s*members\.filter\s*\(/g;
  let hasSafeList = false;
  for (const match of faceFn.matchAll(filterDeclRe)) {
    const openIdx = faceFn.indexOf("(", match.index + match[0].length - 1);
    const parens = readBalancedParens(faceFn, openIdx);
    if (parens && isCallbackNullSafe(parens, true)) {
      hasSafeList = true;
      break;
    }
  }
  if (!hasSafeList) return false;
  // Every return statement must use the sanitized array, never raw `members`
  const returnRe = /\breturn\s+([^;\n}]+)/g;
  for (const match of faceFn.matchAll(returnRe)) {
    if (/\bmembers\b/.test(match[1])) return false;
  }
  return true;
}

function isDocumentLogicalTitleSafe(titleFn) {
  if (!titleFn) return false;
  const trimIdx = titleFn.search(/\.trim\s*\(\s*\)/);
  if (trimIdx < 0) return false;

  const aliases = ["document\\.title", "document\\?\\.title"];
  for (const m of titleFn.matchAll(
    /\b(?:const|let)\s+([A-Za-z_$]\w*)\s*=\s*document(?:\?)?\.title\b(?!\s*\.\s*trim)/g,
  )) {
    aliases.push(escapeRe(m[1]));
  }
  const targetPat = `(?:${aliases.join("|")})`;

  // Form A: early-return guard BEFORE the first .trim() with standalone top-level disjunct
  const beforeTrim = titleFn.slice(0, trimIdx);
  const hasEarlyGuard = hasLiveTsIf(
    beforeTrim,
    (c) =>
      splitTopLevelOp(unwrapOuterParens(c), "||").some((d) => {
        const u = unwrapOuterParens(d.trim());
        if (!u || /&&/.test(u)) return false;
        return (
          new RegExp(`^typeof\\s+${targetPat}\\s*!==?\\s*"string"$`).test(u) ||
          new RegExp(`^!\\s*${targetPat}(?![\\w$.])`).test(u) ||
          new RegExp(`^${targetPat}\\s*===?\\s*(?:null|undefined)$`).test(u) ||
          new RegExp(`^(?:null|undefined)\\s*===?\\s*${targetPat}$`).test(u)
        );
      }),
    (b) => /\breturn\b/.test(b),
  );
  if (hasEarlyGuard) return true;

  // Form B: inline typeof === "string" ? target.trim() : ... OR (target ?? "").trim()
  const inlineTernary = new RegExp(
    `\\btypeof\\s+${targetPat}\\s*===\\s*"string"\\s*\\?\\s*${targetPat}\\.trim\\s*\\(\\s*\\)\\s*:`,
  ).test(titleFn);
  const inlineNullish = new RegExp(
    `\\(\\s*${targetPat}\\s*\\?\\?\\s*(?:""|'')\\s*\\)\\.trim\\s*\\(\\s*\\)`,
  ).test(titleFn);
  if (!inlineTernary && !inlineNullish) return false;

  // Ensure no OTHER bare unguarded target.trim() exists outside the guarded ternary
  const strippedGuarded = titleFn
    .replace(
      new RegExp(
        `\\btypeof\\s+${targetPat}\\s*===\\s*"string"\\s*\\?\\s*${targetPat}\\.trim\\s*\\(\\s*\\)`,
        "g",
      ),
      "",
    )
    .replace(
      new RegExp(
        `\\(\\s*${targetPat}\\s*\\?\\?\\s*(?:""|'')\\s*\\)\\.trim\\s*\\(\\s*\\)`,
        "g",
      ),
      "",
    );
  return !new RegExp(`\\b${targetPat}\\.trim\\s*\\(\\s*\\)`).test(
    strippedGuarded,
  );
}

function isRoomWorkItemsSafe(loaded) {
  const execFn = liveTsFn(loaded.roomWorkItems, "isRoomWorkItemExecuting");
  const partFn = liveTsFn(loaded.roomWorkItems, "partitionDirectRoomWorkItems");
  const modelSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.sidebarModel),
  );
  const panelSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.sidebarPanel),
  );
  if (!execFn || !partFn || !modelSrc || !panelSrc) return false;

  // 1. isRoomWorkItemExecuting: positive null guard on `item` before any bare `item.` read
  const execBareIdx = findFirstBareMemberAccess(execFn, "item");
  const execSafe =
    execBareIdx < 0 ||
    hasLiveTsIf(
      execFn.slice(0, execBareIdx),
      (c) =>
        splitTopLevelOp(unwrapOuterParens(c), "||").some((d) =>
          isPositiveNullRejectDisjunct(d, "item"),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    );
  if (!execSafe) return false;

  // 2. partitionDirectRoomWorkItems: for-of loop must guard `item` before any bare `item.` read
  const forMatch =
    /\bfor\s*\(\s*const\s+([A-Za-z_$]\w*)\s+of\s+([A-Za-z_$]\w*)\s*\)\s*\{/.exec(
      partFn,
    );
  if (!forMatch) return false;
  const loopVar = forMatch[1];
  const loopSrcName = forMatch[2];
  const loopBody =
    readBalancedBraces(partFn, partFn.indexOf("{", forMatch.index)) ?? "";
  let partSafe = false;
  if (loopSrcName !== "items") {
    const preFilterCalls = collectMethodCalls(
      partFn.slice(0, forMatch.index),
      /\bitems\.filter\s*\(/g,
    );
    partSafe = preFilterCalls.some((c) => isCallbackNullSafe(c.parens, true));
  }
  if (!partSafe) {
    const innerLoop = loopBody.slice(1, -1);
    const firstBareInLoop = findFirstBareMemberAccess(innerLoop, loopVar);
    // Allow either `if (!item) continue;` before first bare access OR `if (!item || item.archived_at) continue;`
    // as long as no bare access precedes that `if` and the null-reject disjunct precedes any bare disjunct!
    const ifRe = /\bif\s*\(/g;
    for (const m of innerLoop.matchAll(ifRe)) {
      if (firstBareInLoop >= 0 && m.index > firstBareInLoop) break;
      const condParens = readBalancedParens(
        innerLoop,
        innerLoop.indexOf("(", m.index),
      );
      if (!condParens) continue;
      const afterCond = innerLoop
        .slice(m.index + m[0].length - 1 + condParens.length)
        .trimStart();
      const hasContinue = afterCond.startsWith("{")
        ? /\bcontinue\b/.test(readBalancedBraces(afterCond, 0) ?? "")
        : /^continue\b/.test(afterCond);
      if (!hasContinue) continue;
      const disjuncts = splitTopLevelOp(
        unwrapOuterParens(condParens.slice(1, -1)),
        "||",
      );
      let sawRejectBeforeBare = false;
      for (const d of disjuncts) {
        if (isPositiveNullRejectDisjunct(d, loopVar)) {
          sawRejectBeforeBare = true;
          break;
        }
        if (findFirstBareMemberAccess(d, loopVar) >= 0) break;
      }
      if (sawRejectBeforeBare) {
        partSafe = true;
        break;
      }
    }
  }
  if (!partSafe) return false;

  // 3. agent-task-sidebar-model.ts: every items.filter(...) must drop null items positively
  const modelCalls = collectMethodCalls(modelSrc, /\bitems\.filter\s*\(/g);
  if (
    modelCalls.length === 0 ||
    !modelCalls.every((c) => isCallbackNullSafe(c.parens, true))
  ) {
    return false;
  }

  // 4. agent-task-sidebar-panel.tsx: every workItemsQuery.all.filter(...) must drop null items positively
  const panelCalls = collectMethodCalls(
    panelSrc,
    /\bworkItemsQuery\.all\.filter\s*\(/g,
  );
  if (
    panelCalls.length === 0 ||
    !panelCalls.every((c) => isCallbackNullSafe(c.parens, true))
  ) {
    return false;
  }
  return true;
}

function hasNullGuardedFromAccess(liveSrc) {
  const calls = collectMethodCalls(liveSrc, /\.(?:some|find)\s*\(/g).filter(
    (c) => /\bbinding_kind\b/.test(c.parens),
  );
  if (calls.length === 0) return false;
  return calls.every((c) => isCallbackNullSafe(c.parens, false));
}

function inspectRound45NullCrashGaps(loaded, gaps) {
  const faceFn = liveTsFn(loaded.spokenFace, "spokenRoomFace");
  if (!isSpokenRoomFaceSafe(faceFn)) {
    gaps.add("web-rooms:spoken-face-null-member-guard");
  }

  const titleFn = liveTsFn(loaded.docDisplayName, "documentLogicalTitle");
  if (!isDocumentLogicalTitleSafe(titleFn)) {
    gaps.add("web-library:document-logical-title-null-guard");
  }

  if (!isRoomWorkItemsSafe(loaded)) {
    gaps.add("web-rooms:work-items-null-entry-guard");
  }

  const navSrc = stripDeadFalseBranches(stripCStyleComments(loaded.roomNav));
  const unifiedSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.unifiedDocModel),
  );
  const sessionSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.roomDocSession),
  );
  const allDocFromGuarded =
    Boolean(navSrc) &&
    Boolean(unifiedSrc) &&
    Boolean(sessionSrc) &&
    hasNullGuardedFromAccess(navSrc) &&
    hasNullGuardedFromAccess(unifiedSrc) &&
    hasNullGuardedFromAccess(sessionSrc);
  if (!allDocFromGuarded) {
    gaps.add("web-documents:document-from-null-source-guard");
  }
}

export function checkRound45WebNullPayloadCrashRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const gaps = new Set();
  if (missing.length === 0) {
    inspectRound45NullCrashGaps(loaded, gaps);
  }
  const prefixedMessages = Object.fromEntries(
    Object.entries(VIOLATION_MESSAGES).map(([k, v]) => [
      k,
      `[${GUARD_ID}] ${v}`,
    ]),
  );
  const evaluated = evaluateMonotonicGaps({
    guardId: GUARD_ID,
    baselineKey: BASELINE_KEY,
    observedGaps: [...gaps],
    allowedLegacyGaps: resolvedBaseline[BASELINE_KEY] ?? [],
    violationMessages: prefixedMessages,
    ratchetReason: (gap) =>
      `Round 45 Chaos QA null-payload crash gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1732).`,
  });
  const violations = [...missing, ...evaluated.violations];
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      observedGaps: [...gaps].sort(),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: evaluated.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound45WebNullPayloadCrashRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
