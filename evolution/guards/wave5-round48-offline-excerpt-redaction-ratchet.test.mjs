import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGuardBaseline as loadBaselineG67 } from "./wave4-static-analysis-helpers.mjs";
import { checkRound48OfflineExcerptRedactionRatchet as runGuard67 } from "./wave5-round48-offline-excerpt-redaction-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const LIVE_PATHS_G67 = [
  "apps/web/src/features/rooms/sharing/offline-excerpt.ts",
  "apps/web/src/features/rooms/sharing/offline-excerpt-source.ts",
  "apps/web/src/features/rooms/sharing/offline-excerpt-dialog.tsx",
];
const ZERO_BASELINE_G67 = {
  round48_offline_excerpt_redaction_legacy_gaps: [],
};

function withMutatedRepoG67(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g67-test-"));
  try {
    for (const rel of LIVE_PATHS_G67) {
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      let updated = original;
      const mutation = mutations[rel];
      if (typeof mutation === "function") {
        updated = mutation(original);
        assert.notEqual(
          updated,
          original,
          `Guard 67 mutation must modify ${rel}`,
        );
      }
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, updated, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Guard 67: offline Room excerpt redaction and stale-scope lock (#1806)", () => {
  const baseline = loadBaselineG67();

  test("passes cleanly against live repo at zero debt", () => {
    assert.deepEqual(
      baseline.round48_offline_excerpt_redaction_legacy_gaps,
      [],
    );
    const result = runGuard67(REPO_ROOT, baseline);
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(result.measured.gapCount, 0);
    assert.deepEqual(result.measured.observedGaps, []);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.ratchetDownCandidates, []);
  });

  test("catches rich-message projection and fail-open redaction regressions", () => {
    withMutatedRepoG67(
      {
        [LIVE_PATHS_G67[0]]: (source) =>
          source
            .replace('message.message_kind !== "conversation" ||', "")
            .replace(
              "stripPointChatEnvelopeFromSegments(message.segments)",
              "message.segments",
            )
            .replace(
              'if (scan.truncatedScan)\n    return [{ start: 0, end: text.length, risk: "secret" as const }];',
              "if (scan.truncatedScan) return [];",
            )
            .replace(
              "const body = visible(",
              "const raw = message.raw_message;\n  const body = visible(",
            ),
      },
      (dir) => {
        const result = runGuard67(dir, ZERO_BASELINE_G67);
        assert.equal(result.ok, false);
        assert.deepEqual(result.measured.observedGaps, [
          "excerpt-line:conversation-only",
          "excerpt-line:no-rich-message-fields",
          "excerpt-line:strip-point-chat-envelope",
          "redaction:truncated-scan-fail-closed",
        ]);
      },
    );
  });

  test("catches stale authorization and message scope regressions", () => {
    withMutatedRepoG67(
      {
        [LIVE_PATHS_G67[1]]: (source) =>
          source
            .replace('cache: "no-store"', 'cache: "force-cache"')
            .replace(
              'room.participation !== "joined"',
              'room.participation !== "left"',
            )
            .replace("await authorizeExcerpt(client, scope, signal);", "")
            .replace(
              "message.tenant_id !== tenantId",
              "message.tenant_id === tenantId",
            )
            .replace(
              "message.author?.tenant_id !== tenantId",
              "message.author?.tenant_id === tenantId",
            ),
      },
      (dir) => {
        const result = runGuard67(dir, ZERO_BASELINE_G67);
        assert.equal(result.ok, false);
        assert.deepEqual(result.measured.observedGaps, [
          "authorization:message-scope",
          "authorization:no-store-revalidation",
          "authorization:page-revalidates-before-messages",
          "authorization:room-membership-binding",
        ]);
      },
    );
  });

  test("catches stale preview download and Blob lifecycle regressions", () => {
    withMutatedRepoG67(
      {
        [LIVE_PATHS_G67[2]]: (source) =>
          source
            .replace(
              "await authorizeExcerpt(client, scope, controller.signal);",
              "",
            )
            .replace("if (controller.signal.aborted) return;", "")
            .replace("downloadExcerpt(text);", 'downloadExcerpt("raw");'),
        [LIVE_PATHS_G67[1]]: (source) =>
          source.replace("URL.revokeObjectURL(url);", "// leaked blob"),
      },
      (dir) => {
        const result = runGuard67(dir, ZERO_BASELINE_G67);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "download:reauthorize-before-save",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "download:abort-and-reviewed-bytes",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes("download:plain-text-revoke"),
        );
      },
    );
  });

  test("emits ratchet-down candidates when a stale legacy baseline lists fixed gaps", () => {
    const stale = {
      round48_offline_excerpt_redaction_legacy_gaps: [
        "redaction:truncated-scan-fail-closed",
        "authorization:page-revalidates-before-messages",
      ],
    };
    const result = runGuard67(REPO_ROOT, stale);
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(result.ratchetDownCandidates.length, 2);
  });
});
