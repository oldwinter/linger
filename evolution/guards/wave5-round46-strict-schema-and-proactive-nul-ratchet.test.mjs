import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound46StrictSchemaAndProactiveNul as runGuard64 } from "./wave5-round46-strict-schema-and-proactive-nul-ratchet.mjs";
import { loadGuardBaseline as loadBaselineG64 } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

function copyMatchingTree(src, dst, predicate) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      copyMatchingTree(s, d, predicate);
    } else if (predicate(s)) {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}

function withMutatedRepoG64(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g64-test-"));
  try {
    copyMatchingTree(
      path.join(REPO_ROOT, "apps/teamhub/internal"),
      path.join(dir, "apps/teamhub/internal"),
      (abs) => {
        if (!abs.endsWith(".go") || abs.endsWith("_test.go")) return false;
        const base = path.basename(abs);
        if (
          base === "routes_agent_api.go" ||
          base === "routes_public.go" ||
          base === "document.go"
        ) {
          return true;
        }
        return fs.readFileSync(abs, "utf8").includes(".Structured(");
      },
    );
    copyMatchingTree(
      path.join(REPO_ROOT, "apps/node-services/src"),
      path.join(dir, "apps/node-services/src"),
      (abs) => {
        if (!abs.endsWith(".ts") || abs.endsWith(".test.ts")) return false;
        return fs.readFileSync(abs, "utf8").includes("additionalProperties");
      },
    );
    for (const [rel, mut] of Object.entries(mutations)) {
      const dst = path.join(dir, rel);
      if (mut === null) {
        fs.rmSync(dst, { force: true });
        continue;
      }
      const original = fs.readFileSync(dst, "utf8");
      const updated = typeof mut === "function" ? mut(original) : mut;
      assert.notEqual(
        updated,
        original,
        `Guard 64 mutation must modify ${rel}`,
      );
      fs.writeFileSync(dst, updated, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Guard 64: Repo-wide Strict JSON Schema & Proactive NUL ratchet (#1747, #1748)", () => {
  const baseline = loadBaselineG64();

  test("passes cleanly against live repository at zero debt (0 gaps, 0 violations, 0 ratchet-down candidates)", () => {
    assert.deepEqual(
      baseline.round46_strict_schema_and_proactive_nul_legacy_gaps,
      [],
    );
    const res = runGuard64(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(res.measured.goSchemaFiles >= 10);
    assert.ok(res.measured.tsSchemaFiles >= 11);
    assert.equal(res.measured.checkedProactiveRoutes, 5);
    assert.equal(res.measured.gapCount, 0);
    assert.deepEqual(res.measured.gaps, []);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("catches regression on already-compliant TS, Go raw JSON, and Go map strict schemas", () => {
    withMutatedRepoG64(
      {
        "apps/node-services/src/agent/agent-features/proactive/triage.ts": (
          src,
        ) =>
          src.replace(
            'required: ["action", "reason", "tracking_title", "summary"],',
            'required: ["action", "reason"],',
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some(
            (v) => v.includes("triage.ts") && v.includes("tracking_title"),
          ),
        );
      },
    );
    withMutatedRepoG64(
      {
        "apps/teamhub/internal/permissionreview/judge.go": (src) =>
          src.replace(
            '"required": ["risk_level", "user_authorization", "decision", "rationale"],',
            '"required": ["risk_level", "decision"],',
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some(
            (v) => v.includes("judge.go") && v.includes("rationale"),
          ),
        );
      },
    );
    withMutatedRepoG64(
      {
        "apps/teamhub/internal/voicecaptureqa/voicecaptureqa.go": (src) =>
          src.replace(
            '"required": []string{"kind", "answer", "answered", "source_segments", "task_title"},',
            '"required": []string{"kind", "answer", "answered"},',
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some(
            (v) => v.includes("voicecaptureqa.go") && v.includes("task_title"),
          ),
        );
      },
    );
  });

  test("catches weakening dynamic Object.keys(properties) or Go documentSchema helper", () => {
    withMutatedRepoG64(
      {
        "apps/node-services/src/memory-agent.ts": (src) =>
          src.replace("required: Object.keys(properties),", "required: [],"),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("memory-agent.ts")));
      },
    );
    withMutatedRepoG64(
      {
        "apps/teamhub/internal/personalprofile/document.go": (src) =>
          src.replace(
            "required = append(required, name)",
            "// dropped required append",
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("document.go")));
      },
    );
  });

  test("catches unguarded new proactive write route or removing rejectJSONNUL from hardened route (#1748)", () => {
    withMutatedRepoG64(
      {
        "apps/teamhub/internal/app/routes_agent_api.go": (src) =>
          src.replace(
            'route(http.MethodPost, "/api/agent/v1/proactive/subscriptions/drop", nil, a.rejectJSONNUL(8<<10), a.dropAgentProactiveSubscription),',
            'route(http.MethodPost, "/api/agent/v1/proactive/subscriptions/drop", nil, a.dropAgentProactiveSubscription),',
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes("/api/agent/v1/proactive/subscriptions/drop"),
          ),
        );
      },
    );
  });

  test("catches regressions when fixed #1747 schemas or #1748 routes revert to unfixed state", () => {
    withMutatedRepoG64(
      {
        "apps/teamhub/internal/proactive/triage.go": (src) =>
          src.replace(
            '"required": ["action", "reason", "tracking_title", "summary"],',
            '"required": ["action", "reason"],',
          ),
        "apps/node-services/src/wiki-lint-core.ts": (src) =>
          src.replace(
            'required: ["claim", "concern", "source_ref", "source_line", "severity"],',
            'required: ["claim", "concern", "source_ref", "severity"],',
          ),
        "apps/teamhub/internal/app/routes_agent_api.go": (src) =>
          src.replace(
            'route(http.MethodPost, "/api/agent/v1/proactive/acts", nil, a.rejectJSONNUL(64<<10), a.actUnderProactiveMandate),',
            'route(http.MethodPost, "/api/agent/v1/proactive/acts", nil, a.actUnderProactiveMandate),',
          ),
        "apps/teamhub/internal/app/routes_public.go": (src) =>
          src.replace(
            'route(http.MethodPatch, "/v0/tenants/:tenantId/me/proactive-rules/:ruleId", nil, a.rejectJSONNUL(1<<20), session, a.editProactiveRule),',
            'route(http.MethodPatch, "/v0/tenants/:tenantId/me/proactive-rules/:ruleId", nil, session, a.editProactiveRule),',
          ),
      },
      (dir) => {
        const res = runGuard64(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.measured.gapCount, 5);
        assert.equal(res.violations.length, 5);
        assert.ok(res.violations.some((v) => v.includes("triage.go")));
        assert.ok(res.violations.some((v) => v.includes("wiki-lint-core.ts")));
        assert.ok(
          res.violations.some((v) =>
            v.includes("/api/agent/v1/proactive/acts"),
          ),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("/v0/tenants/:tenantId/me/proactive-rules/:ruleId"),
          ),
        );
      },
    );
  });

  test("emits ratchetDownCandidates when a stale legacy baseline still lists fixed #1747 and #1748 gaps", () => {
    const staleBaseline = {
      round46_strict_schema_and_proactive_nul_legacy_gaps: [
        "strict-schema:apps/teamhub/internal/proactive/triage.go:triageOutputSchema:missing-required:tracking_title",
        "strict-schema:apps/node-services/src/wiki-lint-core.ts:WIKI_LINT_OUTPUT_SCHEMA.warnings.items:missing-required:source_line",
        "proactive-nul:agent-route:/api/agent/v1/proactive/acts",
        "proactive-nul:public-route:PATCH:/v0/tenants/:tenantId/me/proactive-rules/:ruleId",
      ],
    };
    const res = runGuard64(REPO_ROOT, staleBaseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.gapCount, 0);
    assert.equal(res.ratchetDownCandidates.length, 4);
  });
});
