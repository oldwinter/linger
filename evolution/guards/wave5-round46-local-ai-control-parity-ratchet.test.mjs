import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound46LocalAiControlDispatchParity as runGuard63 } from "./wave5-round46-local-ai-control-parity-ratchet.mjs";
import { loadGuardBaseline as loadBaselineG63 } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

function copyDirTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirTree(s, d);
    else if (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) {
      fs.copyFileSync(s, d);
    }
  }
}

const SINGLE_FILES_G63 = [
  "contracts/runner-gateway/envelope.schema.json",
  "contracts/generated/typescript/src/generated/runner-gateway/types.ts",
  "contracts/openapi/components/local-ai-lab.yaml",
  "apps/node-services/src/agent/runner-gateway/local-computer-management.ts",
  "apps/node-services/src/agent/executor/http/local-computer-http.ts",
];

function withMutatedRepoG63(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g63-test-"));
  try {
    copyDirTree(
      path.join(REPO_ROOT, "apps/computer/local-daemon/internal/daemon"),
      path.join(dir, "apps/computer/local-daemon/internal/daemon"),
    );
    copyDirTree(
      path.join(REPO_ROOT, "apps/teamhub/internal/app"),
      path.join(dir, "apps/teamhub/internal/app"),
    );
    copyDirTree(
      path.join(REPO_ROOT, "apps/teamhub/internal/localhealth"),
      path.join(dir, "apps/teamhub/internal/localhealth"),
    );
    for (const rel of SINGLE_FILES_G63) {
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
    }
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
        `Guard 63 mutation must modify ${rel}`,
      );
      fs.writeFileSync(dst, updated, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Guard 63: Cross-stack LocalAiControlAction dispatch parity (#1755 / PR #1758)", () => {
  const baseline = loadBaselineG63();

  test("passes cleanly at zero debt against live repository after PR #1758", () => {
    const res = runGuard63(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.daemonActionCount >= 64,
      `expected daemonActionCount >= 64, got ${res.measured.daemonActionCount}`,
    );
    assert.ok(res.measured.teamhubActionCount >= 35);
    assert.equal(res.measured.gapCount, 0);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails closed when a new unwired action is added to daemon executeP2Action", () => {
    withMutatedRepoG63(
      {
        "apps/computer/local-daemon/internal/daemon/local_ai_control_p2.go": (
          src,
        ) =>
          src.replace(
            'case "local_perf_rollup":',
            'case "unwired_new_action":\n\t\treturn nil, nil\n\tcase "local_perf_rollup":',
          ),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes('"unwired_new_action"')),
        );
      },
    );
  });

  test("fails closed immediately when TeamHub dispatches an action missing from daemon", () => {
    withMutatedRepoG63(
      {
        "apps/teamhub/internal/app/handlers_local_ai_lab.go": (src) =>
          src.replace('"mesh_status"', '"ghost_unhandled_action"'),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some(
            (v) =>
              v.includes("ghost_unhandled_action") &&
              v.includes("no handler in local-daemon"),
          ),
        );
      },
    );
  });

  test("catches dropping a registered action from envelope, wire types, HTTP registry, or OpenAPI", () => {
    withMutatedRepoG63(
      {
        "contracts/runner-gateway/envelope.schema.json": (src) =>
          src.replace('        "autoreview_evaluate",\n', ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("autoreview_evaluate")),
        );
      },
    );
    withMutatedRepoG63(
      {
        "apps/node-services/src/agent/executor/http/local-computer-http.ts": (
          src,
        ) => src.replace("  mesh_status: true,\n", ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("mesh_status")));
      },
    );
    withMutatedRepoG63(
      {
        "contracts/generated/typescript/src/generated/runner-gateway/types.ts":
          (src) => src.replace('  | "update_org_policy"\n', ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("update_org_policy")));
      },
    );
    withMutatedRepoG63(
      {
        "contracts/openapi/components/local-ai-lab.yaml": (src) =>
          src.replace("            - purge_vault\n", ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("purge_vault")));
      },
    );
  });

  test("catches dropping satisfies exhaustiveness or weakening isLocalAiControlAction gate", () => {
    withMutatedRepoG63(
      {
        "apps/node-services/src/agent/executor/http/local-computer-http.ts": (
          src,
        ) =>
          src.replace(
            "} as const satisfies Record<LocalAiControlActionName, true>;",
            "} as const;",
          ),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("satisfies")));
      },
    );
    withMutatedRepoG63(
      {
        "apps/node-services/src/agent/executor/http/local-computer-http.ts": (
          src,
        ) =>
          src.replace(
            "if (!isRecord(rawBody) || !isLocalAiControlAction(rawBody.action)) {",
            "if (!isRecord(rawBody) || (false && !isLocalAiControlAction(rawBody.action))) {",
          ),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("isLocalAiControlAction")),
        );
      },
    );
  });
});
