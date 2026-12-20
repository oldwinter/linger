import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGuardBaseline as loadBaselineG68 } from "./wave4-static-analysis-helpers.mjs";
import { checkRound49ModelQueueConcurrencyRatchet as runGuard68 } from "./wave5-round49-model-queue-concurrency-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const LIVE_PATHS_G68 = [
  "apps/node-services/src/agent/runner-gateway/model-queue-config.ts",
  "apps/node-services/src/agent/runner-gateway/model-queue.ts",
  "apps/node-services/src/agent/runner-gateway/model-queue-helpers.ts",
  "apps/node-services/src/agent/runner-gateway/model-queue-health.ts",
  "apps/node-services/src/agent/runner-gateway/host-admission.ts",
  "apps/node-services/src/agent/runner-gateway/runner-gateway.ts",
  "apps/node-services/src/agent/runner-gateway/runner-gateway-context.ts",
  "apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts",
  "apps/node-services/src/agent/runner-gateway/runner-operations.ts",
  "apps/node-services/src/agent/runner-gateway/runner-session-compaction.ts",
  "apps/node-services/src/agent/config.ts",
  "apps/node-services/src/agent/main.ts",
  "apps/node-services/src/hybrid-router/routes.ts",
  "apps/computer/local-daemon/internal/resourcemanager/policy.go",
  "apps/computer/local-daemon/internal/daemon/memory_pressure.go",
  "apps/desktop/src/main/resource-manager-wire.ts",
  "apps/web/src/features/resource-manager/resource-manager-client.ts",
  "apps/web/src/features/rooms/chat/live-run-capsule.tsx",
  "apps/web/src/features/local-models/local-ai-topology-panel.tsx",
];
const ZERO_BASELINE_G68 = {
  round49_model_queue_concurrency_legacy_gaps: [],
};

function withMutatedRepoG68(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g68-test-"));
  try {
    for (const rel of LIVE_PATHS_G68) {
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const mutation = mutations[rel];
      const updated =
        typeof mutation === "function" ? mutation(original) : original;
      if (typeof mutation === "function") {
        assert.notEqual(
          updated,
          original,
          `Guard 68 mutation must modify ${rel}`,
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

describe("Guard 68: Cloud/proxy passthrough and protected local Pi ModelQueue boundary", () => {
  test("passes cleanly against the live repository at zero debt", () => {
    const baseline = loadBaselineG68();
    assert.deepEqual(baseline.round49_model_queue_concurrency_legacy_gaps, []);
    const result = runGuard68(REPO_ROOT, baseline);
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(result.measured.gapCount, 0);
    assert.deepEqual(result.measured.observedGaps, []);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.ratchetDownCandidates, []);
  });

  test("catches cloud/proxy passthrough classification and RunnerGateway wiring regressions", () => {
    withMutatedRepoG68(
      {
        "apps/node-services/src/agent/runner-gateway/model-queue-helpers.ts": (
          source,
        ) => source.replace('runtimeType !== "pi"', 'runtimeType === "never"'),
        "apps/node-services/src/agent/runner-gateway/runner-gateway.ts": (
          source,
        ) =>
          source.replace(
            "context.modelQueueConcurrency,\n          endpoint.runtimeType,",
            "",
          ),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:cloud-proxy-passthrough-classification",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "gateway:runtime-type-and-concurrency-wiring",
          ),
        );
      },
    );
  });

  test("catches ModelQueue passthrough bypass removal, waiterCap drift, and suspend bot-lease leaks", () => {
    withMutatedRepoG68(
      {
        "apps/node-services/src/agent/runner-gateway/model-queue.ts": (
          source,
        ) =>
          source
            .replace("if (limit.range.passthrough) return;", "")
            .replaceAll(
              "probeCap ?? waiterCap(limit, waiter)",
              "probeCap ?? (this.botDesiredConcurrency !== undefined ? limit.value : waiterCap(limit, waiter))",
            )
            .replace("this.#releaseBotLease(work.botId);", ""),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:passthrough-zero-wait-execution",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:local-pi-consistent-caps",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:local-pi-suspend-releases-bot-lease",
          ),
        );
      },
    );
  });

  test("catches host-admission pressure staggering re-enabling and web UI regressions", () => {
    withMutatedRepoG68(
      {
        "apps/computer/local-daemon/internal/resourcemanager/policy.go": (
          source,
        ) =>
          source.replace(
            "PressureStaggerEnabled: false,",
            "PressureStaggerEnabled: true,",
          ),
        "apps/web/src/features/rooms/chat/live-run-capsule.tsx": (source) =>
          source.replace(
            "...(showLocalWaitStage ? [{ id: 0 as const, label: t(m.phaseQueued) }] : []),",
            "{ id: 0, label: t(m.phaseQueued) },",
          ),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "host-admission:cloud-exempt-and-stagger-default-off",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "web:three-stage-stepper-and-topology-separation",
          ),
        );
      },
    );
  });

  test("catches health projection and control input sanitization regressions", () => {
    withMutatedRepoG68(
      {
        "apps/node-services/src/agent/runner-gateway/model-queue-health.ts": (
          source,
        ) => source.replace("lanes.slice(0, 128)", "lanes"),
        "apps/node-services/src/hybrid-router/routes.ts": (source) =>
          source.replace("key.length > 256 ||", ""),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "health:passthrough-mode-projection-and-bounded-controls",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "controls:bounded-endpoint-and-key-input",
          ),
        );
      },
    );
  });

  test("emits ratchet-down candidates when a stale baseline lists fixed gaps", () => {
    const stale = {
      round49_model_queue_concurrency_legacy_gaps: [
        "queue:cloud-proxy-passthrough-classification",
        "host-admission:cloud-exempt-and-stagger-default-off",
      ],
    };
    const result = runGuard68(REPO_ROOT, stale);
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(result.ratchetDownCandidates.length, 2);
  });
});
