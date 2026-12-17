#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 62 (Round 45 Chaos QA P1 #1732 4-path Chrome [null] payload crash):
// - web-rooms:spoken-face-null-member-guard: room-spoken-face.ts spokenRoomFace crashes on member_preview:[null]
// - web-library:document-logical-title-null-guard: document-display-name.ts documentLogicalTitle crashes on title:null (.trim())
// - web-rooms:work-items-null-entry-guard: use-room-work-items.ts, agent-task-sidebar-model.ts, and agent-task-sidebar-panel.tsx crash on work-items:[null]
// - web-documents:document-from-null-source-guard: room-navigation.tsx, use-unified-document-page-model.ts, and use-room-document-session.ts crash on document.from:[null]

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateMonotonicGaps,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG62 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
  loadSourceFiles,
  stripDeadFalseBranches,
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

function hasNullGuardedFromAccess(liveSrc) {
  // Reject any unguarded `source.binding_kind` inside `.some(...)` or `.find(...)`
  // unless preceded by `source?.binding_kind` or explicit null check on `source`.
  const unsafeCallbackRe =
    /\.(?:some|find)\s*\(\s*\(\s*([A-Za-z_$]\w*)\s*(?::[^)]*)?\)\s*=>\s*(?!\{?\s*(?:Boolean\s*\(\s*\1\s*\)|typeof\s+\1\b|\1\s*!={1,2}\s*(?:null|undefined)|\1\s*&&|\1\?\.\s*binding_kind|\breturn\s+(?:Boolean\s*\(\s*\1\s*\)|typeof\s+\1\b|\1\s*!={1,2}\s*(?:null|undefined)|\1\s*&&|\1\?\.\s*binding_kind)))[^;]*?\b\1\.binding_kind\b/g;
  return !unsafeCallbackRe.test(liveSrc);
}

function inspectRound45NullCrashGaps(loaded, gaps) {
  // 1. spokenRoomFace: bare `member.id` without null guard on members
  const faceFn = liveTsFn(loaded.spokenFace, "spokenRoomFace");
  const unsafeMemberFilter =
    /\bmembers\.filter\s*\(\s*\(\s*([A-Za-z_$]\w*)\s*(?::[^)]*)?\)\s*=>\s*\1\.id\b/.test(
      faceFn,
    );
  const returnsRawMembers = /\breturn\s*\[\s*\.\.\.\s*members\s*\]/.test(
    faceFn,
  );
  if (!faceFn || unsafeMemberFilter || returnsRawMembers) {
    gaps.add("web-rooms:spoken-face-null-member-guard");
  }

  // 2. documentLogicalTitle: bare `document.title.trim()` without null/string guard
  const titleFn = liveTsFn(loaded.docDisplayName, "documentLogicalTitle");
  const bareTitleTrim = /\bdocument\.title\.trim\s*\(\s*\)/.test(titleFn);
  const ternaryTitleGuard =
    /\btypeof\s+document(?:\?)?\.title\s*===\s*"string"\s*\?\s*document(?:\?)?\.title\.trim\s*\(\s*\)\s*:/.test(
      titleFn,
    );
  const earlyReturnTitleGuard = hasLiveTsIf(
    titleFn,
    (c) =>
      /\btypeof\s+document(?:\?)?\.title\s*!==\s*"string"/.test(c) ||
      /!\s*document(?:\?)?\.title\b/.test(c),
    (b) => /\breturn\b/.test(b),
  );
  if (
    !titleFn ||
    (bareTitleTrim && !ternaryTitleGuard && !earlyReturnTitleGuard)
  ) {
    gaps.add("web-library:document-logical-title-null-guard");
  }

  // 3. Room work-items [null] across use-room-work-items, sidebar model, and sidebar panel
  const workItemsSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.roomWorkItems),
  );
  const execFn = liveTsFn(loaded.roomWorkItems, "isRoomWorkItemExecuting");
  const partFn = liveTsFn(loaded.roomWorkItems, "partitionDirectRoomWorkItems");
  const modelSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.sidebarModel),
  );
  const panelSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.sidebarPanel),
  );
  const bareExecRead =
    /\bitem\.task_execution\b/.test(execFn) &&
    !/!\s*item\b|typeof\s+item\b|item\s*=={1,2}\s*null/.test(execFn);
  const barePartRead =
    /\bfor\s*\(\s*const\s+([A-Za-z_$]\w*)\s+of\s+items\s*\)\s*\{\s*if\s*\(\s*\1\.archived_at\s*\)/.test(
      partFn,
    );
  const bareModelFilter =
    /\bitems\.filter\s*\(\s*\(\s*([A-Za-z_$]\w*)\s*(?::[^)]*)?\)\s*=>\s*!\s*\1\.archived_at\s*\)/.test(
      modelSrc,
    );
  const barePanelFilter =
    /\bworkItemsQuery\.all\.filter\s*\(\s*\(\s*([A-Za-z_$]\w*)\s*(?::[^)]*)?\)\s*=>\s*!\s*\1\.archived_at\s*\)/.test(
      panelSrc,
    );
  if (
    !workItemsSrc ||
    bareExecRead ||
    barePartRead ||
    bareModelFilter ||
    barePanelFilter
  ) {
    gaps.add("web-rooms:work-items-null-entry-guard");
  }

  // 4. Document page document.from:[null] across all 3 document-route files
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
