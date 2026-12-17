import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound45WebNullPayloadCrashRatchet as runGuard62 } from "./wave5-round45-web-null-payload-crash-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G62 = [
  "apps/web/src/features/rooms/members/room-spoken-face.ts",
  "apps/web/src/features/library/document-display-name.ts",
  "apps/web/src/features/rooms/chat/use-room-work-items.ts",
  "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-model.ts",
  "apps/web/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-panel.tsx",
  "apps/web/src/features/rooms/room-navigation.tsx",
  "apps/web/src/features/rooms/documents/use-unified-document-page-model.ts",
  "apps/web/src/features/rooms/documents/use-room-document-session.ts",
];

const ZERO_BASELINE_G62 = {
  round45_web_null_payload_crash_legacy_gaps: [],
};

function withMutatedLiveRepoG62(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g62-test-"));
  try {
    for (const rel of LIVE_PATHS_G62) {
      if (mutations[rel] === null) continue;
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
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
  test("passes monotonically on live repo and detects all 4 active #1732 crash paths", () => {
    const res = runGuard62(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.observedGaps.length, 4);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails with all 4 violations under zero-debt baseline on unfixed live repo", () => {
    const res = runGuard62(REPO_ROOT, ZERO_BASELINE_G62);
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 4);
  });

  test("clears all 4 gaps and emits 4 ratchetDownCandidates when all #1732 fixes land", () => {
    withMutatedLiveRepoG62(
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

        const liveBaseRes = runGuard62(dir);
        assert.equal(liveBaseRes.ok, true);
        assert.equal(liveBaseRes.ratchetDownCandidates.length, 4);
      },
    );
  });

  test("closes #1769 G62-1..G62-3 false-green probes on spokenRoomFace and documentLogicalTitle", () => {
    // G62-1: members.slice() + parenthesized (member.id !== author.id)
    withMutatedLiveRepoG62(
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
    withMutatedLiveRepoG62(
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
    withMutatedLiveRepoG62(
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
    withMutatedLiveRepoG62(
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
    withMutatedLiveRepoG62(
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
    withMutatedLiveRepoG62(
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
