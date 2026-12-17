import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound45WebNullPayloadCrashRatchet as runGuard62 } from "./wave5-round45-web-null-payload-crash-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const BASELINE_KEY = "round45_web_null_payload_crash_legacy_gaps";
const ZERO_BASELINE_G62 = {
  [BASELINE_KEY]: [],
};
const LEGACY_FOUR_GAP_BASELINE_G62 = {
  [BASELINE_KEY]: [
    "web-documents:document-from-null-source-guard",
    "web-library:document-logical-title-null-guard",
    "web-rooms:spoken-face-null-member-guard",
    "web-rooms:work-items-null-entry-guard",
  ],
};

// Explicit pre-fix #1732 source snapshots so regression and false-green probe
// tests stay deterministic after the live repo ratchets down to zero debt.
const UNFIXED_G62 = {
  "apps/web/src/features/rooms/members/room-spoken-face.ts": `export function spokenRoomFace(
  members: readonly TeamHubActorRef[],
  author: TeamHubActorRef | undefined,
): TeamHubActorRef[] {
  if (!author || members.length === 0 || members[0]?.id === author.id) {
    return [...members];
  }
  return [author, ...members.filter((member) => member.id !== author.id)];
}
`,
  "apps/web/src/features/library/document-display-name.ts": `export function documentLogicalTitle(document: DocumentDisplayNameInput) {
  const title = document.title.trim();
  if (document.draft_capability === "none") return title;
  return title;
}
`,
  "apps/web/src/features/rooms/chat/use-room-work-items.ts": `export function isRoomWorkItemExecuting(item: TeamHubWorkItem): boolean {
  const status = item.task_execution?.status;
  return status === "running" || status === "waiting_for_approval";
}

export function partitionDirectRoomWorkItems(items: readonly TeamHubWorkItem[]) {
  const active: TeamHubWorkItem[] = [];
  for (const item of items) {
    if (item.archived_at) continue;
    active.push(item);
  }
  return { active, all: items, other: [], recentlyCompleted: [] };
}
`,
  "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-model.ts": `export function buildAgentSidebarGroups({ items }: { items: readonly TeamHubWorkItem[] }) {
  const visibleItems = items.filter((item) => !item.archived_at);
  return { visibleItems };
}
`,
  "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-panel.tsx": `export function AgentTaskSidebarPanel({ workItemsQuery }: { workItemsQuery: { all: TeamHubWorkItem[] } }) {
  const hasAnyItems = workItemsQuery.all.filter((item) => !item.archived_at).length > 0;
  return hasAnyItems;
}
`,
  "apps/web/src/features/rooms/room-navigation.tsx": `export function RoomNavigation(document: { data?: { from?: { binding_kind: string }[] } }) {
  return (
    Array.isArray(document.data?.from) &&
    document.data.from.some((source) => source.binding_kind === "wiki_page")
  );
}
`,
  "apps/web/src/features/rooms/documents/use-unified-document-page-model.ts": `export function useUnifiedDocumentPageModel(document: { from?: { binding_kind: string; context_id?: string }[] }) {
  const isWikiPage =
    Array.isArray(document?.from) &&
    document.from.some((source) => source.binding_kind === "wiki_page");
  const roomId = Array.isArray(document?.from)
    ? document.from.find((source) => source.binding_kind === "room")?.context_id
    : undefined;
  return { isWikiPage, roomId };
}
`,
  "apps/web/src/features/rooms/documents/use-room-document-session.ts": `export function useRoomDocumentSession(document: { from?: { binding_kind: string; context_id?: string }[] }, roomId: string) {
  const sources = Array.isArray(document.from) ? document.from : [];
  const valid = sources.some(
    (source) => source.binding_kind === "room" && source.context_id === roomId,
  );
  const matches =
    Array.isArray(document?.from) &&
    document.from.some(
      (source) => source.binding_kind === "room" && source.context_id === roomId,
    );
  return valid && matches;
}
`,
};

function withFixtureG62(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g62-test-"));
  try {
    for (const [rel, original] of Object.entries(UNFIXED_G62)) {
      if (mutations[rel] === null) continue;
      let content = original;
      if (typeof mutations[rel] === "function") {
        content = mutations[rel](original);
        assert.notEqual(
          content,
          original,
          `Guard 62 mutation must modify ${rel}`,
        );
      } else if (typeof mutations[rel] === "string") {
        content = mutations[rel];
      }
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FIX_SPOKEN_FACE = (src) =>
  src
    .replace(
      "if (!author || members.length === 0 || members[0]?.id === author.id) {\n    return [...members];\n  }",
      'const safe = members.filter((m): m is TeamHubActorRef => Boolean(m && typeof m === "object"));\n  if (!author || safe.length === 0 || safe[0]?.id === author.id) {\n    return [...safe];\n  }',
    )
    .replace(
      "return [author, ...members.filter((member) => member.id !== author.id)];",
      "return [author, ...safe.filter((m) => m.id !== author.id)];",
    );

const FIX_DOC_TITLE = (src) =>
  src.replace(
    "const title = document.title.trim();",
    'const title = typeof document.title === "string" ? document.title.trim() : "";',
  );

const FIX_ROOM_WORK_ITEMS = (src) =>
  src
    .replace(
      "const status = item.task_execution?.status;",
      'if (!item || typeof item !== "object") return false;\n  const status = item.task_execution?.status;',
    )
    .replace(
      "for (const item of items) {\n    if (item.archived_at) continue;",
      "for (const item of items) {\n    if (!item || item.archived_at) continue;",
    );

const FIX_SIDEBAR_MODEL = (src) =>
  src.replace(
    "const visibleItems = items.filter((item) => !item.archived_at);",
    "const visibleItems = items.filter((item) => Boolean(item) && !item.archived_at);",
  );

const FIX_SIDEBAR_PANEL = (src) =>
  src.replace(
    "workItemsQuery.all.filter((item) => !item.archived_at).length > 0",
    "workItemsQuery.all.filter((item) => Boolean(item) && !item.archived_at).length > 0",
  );

const FIX_FROM_ACCESS = (src) =>
  src.replaceAll("source.binding_kind", "source?.binding_kind");

describe("Guard 62: Round 45 Web [null] payload Chrome crash monotonic ratchet (#1732 / #1769)", () => {
  test("passes with zero debt on live repo after all 4 #1732 crash paths are fixed", () => {
    const res = runGuard62(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, []);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails with all 4 violations under zero-debt baseline on unfixed fixture", () => {
    withFixtureG62({}, (dir) => {
      const res = runGuard62(dir, ZERO_BASELINE_G62);
      assert.equal(res.ok, false);
      assert.equal(res.measured.observedGaps.length, 4);
      assert.equal(res.violations.length, 4);
    });
  });

  test("clears all 4 gaps and emits 4 ratchetDownCandidates when all #1732 fixes land", () => {
    withFixtureG62(
      {
        "apps/web/src/features/rooms/members/room-spoken-face.ts":
          FIX_SPOKEN_FACE,
        "apps/web/src/features/library/document-display-name.ts": FIX_DOC_TITLE,
        "apps/web/src/features/rooms/chat/use-room-work-items.ts":
          FIX_ROOM_WORK_ITEMS,
        "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-model.ts":
          FIX_SIDEBAR_MODEL,
        "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-panel.tsx":
          FIX_SIDEBAR_PANEL,
        "apps/web/src/features/rooms/room-navigation.tsx": FIX_FROM_ACCESS,
        "apps/web/src/features/rooms/documents/use-unified-document-page-model.ts":
          FIX_FROM_ACCESS,
        "apps/web/src/features/rooms/documents/use-room-document-session.ts":
          FIX_FROM_ACCESS,
      },
      (dir) => {
        const zeroRes = runGuard62(dir, ZERO_BASELINE_G62);
        assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
        assert.deepEqual(zeroRes.measured.observedGaps, []);

        const legacyBaseRes = runGuard62(dir, LEGACY_FOUR_GAP_BASELINE_G62);
        assert.equal(legacyBaseRes.ok, true);
        assert.equal(legacyBaseRes.ratchetDownCandidates.length, 4);
      },
    );
  });

  test("closes #1769 G62-1..G62-3 false-green probes on spokenRoomFace and documentLogicalTitle", () => {
    // G62-1: members.slice() + parenthesized (member.id !== author.id)
    withFixtureG62(
      {
        "apps/web/src/features/rooms/members/room-spoken-face.ts": (src) =>
          src
            .replace("return [...members];", "return members.slice();")
            .replace(
              "members.filter((member) => member.id !== author.id)",
              "members.filter((member) => (member.id !== author.id))",
            ),
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-rooms:spoken-face-null-member-guard",
          ),
        );
      },
    );
    // G62-2: aliased const raw = document.title; const title = raw.trim();
    withFixtureG62(
      {
        "apps/web/src/features/library/document-display-name.ts": (src) =>
          src.replace(
            "const title = document.title.trim();",
            "const raw = document.title;\n  const title = raw.trim();",
          ),
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-library:document-logical-title-null-guard",
          ),
        );
      },
    );
    // G62-3: compound if (!document.title && document.draft_capability === "none") return "";
    withFixtureG62(
      {
        "apps/web/src/features/library/document-display-name.ts": (src) =>
          src.replace(
            "const title = document.title.trim();",
            'if (!document.title && document.draft_capability === "none") return "";\n  const title = document.title.trim();',
          ),
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-library:document-logical-title-null-guard",
          ),
        );
      },
    );
  });

  test("closes #1769 G62-4..G62-6b false-green probes on work-items and document.from", () => {
    // G62-4: `!item.task_execution` word-boundary trap + `const archived = item.archived_at`
    withFixtureG62(
      {
        "apps/web/src/features/rooms/chat/use-room-work-items.ts": (src) =>
          src
            .replace(
              "const status = item.task_execution?.status;",
              "if (!item.task_execution) return false;\n  const status = item.task_execution?.status;",
            )
            .replace(
              "if (item.archived_at) continue;",
              "const archived = item.archived_at;\n    if (archived) continue;",
            ),
        "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-model.ts":
          FIX_SIDEBAR_MODEL,
        "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-panel.tsx":
          FIX_SIDEBAR_PANEL,
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-rooms:work-items-null-entry-guard",
          ),
        );
      },
    );
    // G62-5: bare unparenthesized arrow `source => source.binding_kind`
    withFixtureG62(
      {
        "apps/web/src/features/rooms/room-navigation.tsx": (src) =>
          src.replace(
            '(source) => source.binding_kind === "wiki_page"',
            'source => source.binding_kind === "wiki_page"',
          ),
        "apps/web/src/features/rooms/documents/use-unified-document-page-model.ts":
          FIX_FROM_ACCESS,
        "apps/web/src/features/rooms/documents/use-room-document-session.ts":
          FIX_FROM_ACCESS,
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-documents:document-from-null-source-guard",
          ),
        );
      },
    );
    // G62-6b: block callback with leading semicolon statement before unguarded source.binding_kind
    withFixtureG62(
      {
        "apps/web/src/features/rooms/room-navigation.tsx": (src) =>
          src.replace(
            '(source) => source.binding_kind === "wiki_page"',
            '(source) => { const kind = "wiki_page"; return source.binding_kind === kind; }',
          ),
        "apps/web/src/features/rooms/documents/use-unified-document-page-model.ts":
          FIX_FROM_ACCESS,
        "apps/web/src/features/rooms/documents/use-room-document-session.ts":
          FIX_FROM_ACCESS,
      },
      (dir) => {
        const res = runGuard62(dir, ZERO_BASELINE_G62);
        assert.ok(
          res.measured.observedGaps.includes(
            "web-documents:document-from-null-source-guard",
          ),
        );
      },
    );
  });
});
