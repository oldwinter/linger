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
  "apps/node-services/src/agent/runner-gateway/runner-gateway.ts",
  "apps/node-services/src/agent/runner-gateway/runner-gateway-context.ts",
  "apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts",
  "apps/node-services/src/agent/runner-gateway/runner-operations.ts",
  "apps/node-services/src/agent/runner-gateway/runner-session-compaction.ts",
  "apps/node-services/src/agent/config.ts",
  "apps/node-services/src/agent/main.ts",
  "apps/node-services/src/hybrid-router/routes.ts",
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

describe("Guard 68: ModelQueue Bot concurrency and visible control boundary (#1810)", () => {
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

  test("catches unvalidated defaults and environment wiring bypasses", () => {
    withMutatedRepoG68(
      {
        [LIVE_PATHS_G68[0]]: (source) =>
          source.replace(
            "Number.isSafeInteger(value)",
            "Number.isInteger(value)",
          ),
        [LIVE_PATHS_G68[9]]: (source) =>
          source.replace(
            "parseModelQueueConcurrency(\n      environment.LINGER_AGENT_MODEL_QUEUE_CONCURRENCY,\n    )",
            "Number(environment.LINGER_AGENT_MODEL_QUEUE_CONCURRENCY)",
          ),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.deepEqual(result.measured.observedGaps, [
          "config:positive-safe-integer-default",
          "config:validated-wiring",
        ]);
      },
    );
  });

  test("catches Bot-capacity admission and release-accounting regressions", () => {
    withMutatedRepoG68(
      {
        [LIVE_PATHS_G68[1]]: (source) =>
          source
            .replaceAll("if (this.#botAtCapacity(waiter)) continue;", "")
            .replace("this.#releaseBotLease(work.botId);", "")
            .replace(
              "const active = (this.#botActive.get(botId) ?? 1) - 1;",
              "const active = this.#botActive.get(botId) ?? 1;",
            ),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.deepEqual(result.measured.observedGaps, [
          "queue:bot-capacity-admission",
          "queue:bot-lease-accounting",
        ]);
      },
    );
  });

  test("catches missing release wake-up and missing Bot identity on any lane", () => {
    withMutatedRepoG68(
      {
        [LIVE_PATHS_G68[1]]: (source) =>
          source.replaceAll(
            "this.refreshComputer(state.endpoint.computerId);",
            "",
          ),
        [LIVE_PATHS_G68[6]]: (source) =>
          source.replace("botId: request.agentId,", ""),
        [LIVE_PATHS_G68[7]]: (source) =>
          source.replace("botId: target.agentId,", ""),
        [LIVE_PATHS_G68[8]]: (source) =>
          source.replace("botId: target.agentId,", ""),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:bot-capacity-release-wakes-waiters",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:all-model-lanes-bind-bot",
          ),
        );
      },
    );
  });

  test("catches endpoint classification, health projection, and control input regressions", () => {
    withMutatedRepoG68(
      {
        [LIVE_PATHS_G68[2]]: (source) =>
          source.replace("targetIsByok ||", "false ||"),
        [LIVE_PATHS_G68[3]]: (source) =>
          source
            .replace("...(waiter.botId ? { botId: waiter.botId } : {}),", "")
            .replace("lanes.slice(0, 128)", "lanes"),
        [LIVE_PATHS_G68[4]]: (source) =>
          source.replace(
            "if (!isSupportedLocalRuntimeType(endpoint.runtime_type)) return false;",
            "if (true) return false;",
          ),
        [LIVE_PATHS_G68[11]]: (source) =>
          source
            .replace("computerId.length > MAX_MODEL_ID_LENGTH ||", "")
            .replace("key.length > 256 ||", ""),
      },
      (dir) => {
        const result = runGuard68(dir, ZERO_BASELINE_G68);
        assert.equal(result.ok, false);
        assert.ok(
          result.measured.observedGaps.includes(
            "queue:endpoint-classification",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "health:bounded-bot-aware-projection",
          ),
        );
        assert.ok(
          result.measured.observedGaps.includes(
            "controls:pauseModelQueue:runtime-and-lane-resolution",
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
        "queue:bot-capacity-admission",
        "controls:bounded-endpoint-and-key-input",
      ],
    };
    const result = runGuard68(REPO_ROOT, stale);
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(result.ratchetDownCandidates.length, 2);
  });
});
