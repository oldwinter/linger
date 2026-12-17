import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGuardBaseline as loadBaselineG65 } from "./wave4-static-analysis-helpers.mjs";
import { checkRound47P0TaintIdorSqlRatchet as runGuard65 } from "./wave5-round47-p0-taint-idor-sql-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G65 = [
  "apps/teamhub/internal/agentauth/action_policy.go",
  "apps/teamhub/internal/taskdelegation/manage.go",
  "apps/teamhub/internal/store/queries/work_item.sql",
  "apps/teamhub/internal/store/queries/work_item_room.sql",
];

const ZERO_BASELINE_G65 = {
  round47_p0_taint_idor_sql_legacy_gaps: [],
};

function withMutatedRepoG65(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g65-test-"));
  try {
    for (const rel of LIVE_PATHS_G65) {
      if (mutations[rel] === null) continue;
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      let updated = original;
      if (typeof mutations[rel] === "function") {
        updated = mutations[rel](original);
        assert.notEqual(
          updated,
          original,
          `Guard 65 mutation must modify ${rel}`,
        );
      } else if (typeof mutations[rel] === "string") {
        updated = mutations[rel];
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

describe("Guard 65: Round 47 P0 External-Taint, Task IDOR & SQL Routing Column ratchet (#1759/#1760/#1761/#1764)", () => {
  const baseline = loadBaselineG65();

  test("passes cleanly against live repo at zero debt (0 gaps, 0 violations, 0 ratchet-down candidates)", () => {
    assert.deepEqual(baseline.round47_p0_taint_idor_sql_legacy_gaps, []);
    const res = runGuard65(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.gapCount, 0);
    assert.deepEqual(res.measured.observedGaps, []);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("catches unfixed #1759/#1760/#1761/#1764 regressions under zero-debt baseline", () => {
    withMutatedRepoG65(
      {
        "apps/teamhub/internal/agentauth/action_policy.go": (src) =>
          src
            .replace(
              '"search_knowledge": {\n\t\tTier:                    ActionTierLegacy,\n\t\tReadOnlySweepAllowed:    true,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: false,',
              '"search_knowledge": {\n\t\tTier:                    ActionTierLegacy,\n\t\tReadOnlySweepAllowed:    true,\n\t\tTaskContextAllowed:      true,\n\t\tExternalNonOwnerAllowed: true,',
            )
            .replace(
              '"send_task": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: false,',
              '"send_task": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: true,',
            ),
        "apps/teamhub/internal/taskdelegation/manage.go": (src) =>
          src.replaceAll(
            "if authorization.ExternalAttribution.ExternalNonOwner {\n\t\t\t\treturn ChangeResult{}, ErrForbidden\n\t\t\t}",
            "",
          ),
        "apps/teamhub/internal/store/queries/work_item_room.sql": (src) =>
          src.replace(
            "item.created_by_actor_id = caller.id",
            "item.created_by_actor_id = caller.id\n        OR item.assignee_actor_id = caller.id",
          ),
      },
      (dir) => {
        const res = runGuard65(dir, ZERO_BASELINE_G65);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "action-policy:external-non-owner-denied:search_knowledge",
          "action-policy:external-non-owner-denied:send_task",
          "work-item-room-sql:no-nonexistent-assignee-actor-id-column",
        ]);
        assert.equal(res.violations.length, 3);
      },
    );
  });

  test("fails immediately at zero debt if any currently-denied action flips ExternalNonOwnerAllowed to true", () => {
    withMutatedRepoG65(
      {
        "apps/teamhub/internal/agentauth/action_policy.go": (src) =>
          src.replace(
            '"dispatch_agent": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: false,',
            '"dispatch_agent": {\n\t\tTier:                    ActionTierLegacy,\n\t\tTaskContextAllowed:      false,\n\t\tExternalNonOwnerAllowed: true,',
          ),
      },
      (dir) => {
        const res = runGuard65(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some(
            (v) =>
              v.includes("dispatch_agent") && v.includes("unlisted action"),
          ),
        );
      },
    );
  });

  test("rejects fake SQL OR true bypass and unguarded same-tenant work_item.sql queries", () => {
    withMutatedRepoG65(
      {
        "apps/teamhub/internal/store/queries/work_item.sql": (src) =>
          src.replace(
            "OR wi.created_by_actor_id=caller.id",
            "OR wi.created_by_actor_id=caller.id OR true",
          ),
      },
      (dir) => {
        const res = runGuard65(dir, ZERO_BASELINE_G65);
        assert.equal(res.ok, false);
        assert.ok(
          res.measured.observedGaps.includes(
            "work-item-sql:get-work-item-for-human-task-idor",
          ),
        );
      },
    );
  });

  test("emits ratchetDownCandidates when a stale legacy baseline still lists fixed gaps", () => {
    const staleBaseline = {
      round47_p0_taint_idor_sql_legacy_gaps: [
        "action-policy:external-non-owner-denied:search_knowledge",
        "action-policy:external-non-owner-denied:send_task",
        "work-item-room-sql:no-nonexistent-assignee-actor-id-column",
      ],
    };
    const res = runGuard65(REPO_ROOT, staleBaseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.gapCount, 0);
    assert.equal(res.ratchetDownCandidates.length, 3);
  });
});
