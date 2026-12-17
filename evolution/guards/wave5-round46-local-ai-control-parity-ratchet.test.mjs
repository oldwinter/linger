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

describe("Guard 63: Cross-stack LocalAiControlAction dispatch parity (#1755)", () => {
  const baseline = loadBaselineG63();

  test("passes cleanly against live repository with exact #1755 monotonic baseline", () => {
    const res = runGuard63(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.daemonActionCount, 45);
    assert.ok(res.measured.teamhubActionCount >= 35);
    assert.equal(res.measured.gapCount, 44);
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

  test("catches dropping an existing registered action from envelope, gateway type, HTTP allowlist, or OpenAPI", () => {
    withMutatedRepoG63(
      {
        "contracts/runner-gateway/envelope.schema.json": (src) =>
          src.replace('        "local_vault_list",\n', ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("local_vault_list")));
      },
    );
    withMutatedRepoG63(
      {
        "apps/node-services/src/agent/executor/http/local-computer-http.ts": (
          src,
        ) => src.replace('  "mesh_status",\n', ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("mesh_status")));
      },
    );
    withMutatedRepoG63(
      {
        "apps/node-services/src/agent/runner-gateway/local-computer-management.ts":
          (src) => src.replace('  | "airlock_status"\n', ""),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("airlock_status")));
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

  test("catches weakening isLocalAiControlAction gate in local-computer-http.ts", () => {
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

  test("emits ratchetDownCandidates when an #1755 action is registered across contracts and node-services", () => {
    withMutatedRepoG63(
      {
        "contracts/runner-gateway/envelope.schema.json": (src) =>
          src.replace(
            '"local_vault_update_access"',
            '"local_vault_update_access",\n        "autoreview_status"',
          ),
        "apps/node-services/src/agent/runner-gateway/local-computer-management.ts":
          (src) =>
            src.replace(
              '| "local_vault_update_access";',
              '| "local_vault_update_access"\n  | "autoreview_status";',
            ),
        "apps/node-services/src/agent/executor/http/local-computer-http.ts": (
          src,
        ) =>
          src.replace(
            '"local_vault_update_access",',
            '"local_vault_update_access",\n  "autoreview_status",',
          ),
        "contracts/openapi/components/local-ai-lab.yaml": (src) =>
          src.replace(
            "- local_vault_update_access",
            "- local_vault_update_access\n            - autoreview_status",
          ),
      },
      (dir) => {
        const res = runGuard63(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.measured.gapCount, 40);
        assert.ok(res.ratchetDownCandidates.length >= 1);
      },
    );
  });
});
