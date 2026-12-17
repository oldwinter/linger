import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGuardBaseline as loadBaselineG66 } from "./wave4-static-analysis-helpers.mjs";
import { checkRound47MeshEnterpriseAirgapRatchet as runGuard66 } from "./wave5-round47-mesh-enterprise-airgap-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

const LIVE_PATHS_G66 = [
  "apps/desktop/src/main/mesh/gateway.ts",
  "apps/teamhub/internal/app/handlers_local_identity.go",
  "apps/teamhub/internal/enterprise/service/inference_pool_service.go",
  "apps/teamhub/internal/app/feature_enterprise.go",
  "apps/computer/local-daemon/internal/linger/webaccess/funnel.go",
  "apps/computer/local-daemon/internal/linger/webaccess/free_sources.go",
];

const ZERO_BASELINE_G66 = {
  round47_mesh_enterprise_airgap_legacy_gaps: [],
};

function withMutatedRepoG66(mutations, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-g66-test-"));
  try {
    for (const rel of LIVE_PATHS_G66) {
      if (mutations[rel] === null) continue;
      const original = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      let updated = original;
      if (typeof mutations[rel] === "function") {
        updated = mutations[rel](original);
        assert.notEqual(
          updated,
          original,
          `Guard 66 mutation must modify ${rel}`,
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

const LEGACY_BASELINE_G66 = {
  round47_mesh_enterprise_airgap_legacy_gaps: [
    "enterprise-audit-ingest:restrict-member-writes",
    "enterprise-rbac:inference-token-can-manage-role",
    "enterprise-zero-egress:block-external-askers-and-threads",
    "enterprise-zero-egress:block-google-direct",
    "local-identity:require-local-display",
    "mesh-gateway:reject-non-origin-form-request-target",
  ],
};

describe("Guard 66: Round 47 P1 Mesh Absolute-Form, Enterprise RBAC/Zero-Egress & Upstream Air-Gap Funnel ratchet (#1762/#1763/PR #1776)", () => {
  const baseline = loadBaselineG66();

  test("passes cleanly against live repo at zero debt (0 tracked gaps and 0 Air-Gap regressions)", () => {
    const res = runGuard66(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.gapCount, 0);
    assert.deepEqual(res.measured.observedGaps, []);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.deepEqual(baseline.round47_mesh_enterprise_airgap_legacy_gaps, []);
  });

  test("fails closed immediately at zero debt if PR #1776 webaccess Air-Gap or SSRF guards regress", () => {
    withMutatedRepoG66(
      {
        "apps/computer/local-daemon/internal/linger/webaccess/funnel.go": (
          src,
        ) =>
          src.replace(
            'if err := requireOnline(ctx, networkactivity.SourceSearch, "search"); err != nil {\n\t\treturn SearchResponse{}, err\n\t}',
            "",
          ),
      },
      (dir) => {
        const res = runGuard66(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("funnel.go")));
      },
    );
    withMutatedRepoG66(
      {
        "apps/computer/local-daemon/internal/linger/webaccess/funnel.go": (
          src,
        ) =>
          src.replace(
            'if requireOnline(f.baseCtx, networkactivity.SourceSearch, "search") != nil {\n\t\treturn\n\t}',
            "",
          ),
      },
      (dir) => {
        const res = runGuard66(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("funnel.go")));
      },
    );
    withMutatedRepoG66(
      {
        "apps/computer/local-daemon/internal/linger/webaccess/free_sources.go":
          (src) =>
            src.replace(
              "transport.Proxy = nil",
              "transport.Proxy = nil\n\t\ttransport.Proxy = http.ProxyFromEnvironment",
            ),
      },
      (dir) => {
        const res = runGuard66(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("free_sources.go")));
      },
    );
  });

  test("fails with all 6 violations under zero-debt baseline if #1762 and #1763 fixes regress, and emits ratchetDownCandidates against legacy baseline on live repo", () => {
    const legacyRes = runGuard66(REPO_ROOT, LEGACY_BASELINE_G66);
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.measured.gapCount, 0);
    assert.equal(legacyRes.ratchetDownCandidates.length, 6);

    withMutatedRepoG66(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (src) =>
          src
            .replace(
              'if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {\n    return true;\n  }',
              "",
            )
            .replace(
              'const rawUrl = req.url;\n    if (\n      typeof rawUrl !== "string" ||\n      !rawUrl.startsWith("/") ||\n      rawUrl.startsWith("//") ||\n      /[\\r\\n\\0\\\\]/u.test(rawUrl)\n    ) {\n      sendJson(res, 400, { ok: false, error: "INVALID_REQUEST_TARGET" });\n      return;\n    }\n\n    const pathname = rawUrl.split("?", 1)[0] ?? "/";',
              'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
            )
            .replace(
              'const rawUrl = req.url;\n    if (\n      typeof rawUrl !== "string" ||\n      !rawUrl.startsWith("/") ||\n      rawUrl.startsWith("//") ||\n      /[\\r\\n\\0\\\\]/u.test(rawUrl)\n    ) {\n      socket.end("HTTP/1.1 400 Bad Request\\r\\nconnection: close\\r\\n\\r\\n");\n      return;\n    }',
              "",
            ),
        "apps/teamhub/internal/app/handlers_local_identity.go": (src) =>
          src
            .replace(
              '\tif !localDisplay(c.Request) {\n\t\ta.writeError(c, http.StatusForbidden, "FORBIDDEN", "local identity is available on this computer only")\n\t\treturn\n\t}\n',
              "",
            )
            .replace(
              '\tif !localDisplay(c.Request) {\n\t\ta.writeError(c, http.StatusForbidden, "FORBIDDEN", "local session is available on this computer only")\n\t\treturn\n\t}\n',
              "",
            ),
        "apps/teamhub/internal/enterprise/service/inference_pool_service.go": (
          src,
        ) =>
          src
            .replace(
              "\tif targetAccountID != actor.AccountID && !CanManageRole(actor.Role, targetMember.Role) {\n\t\treturn CreatedInferenceToken{}, ErrForbidden\n\t}\n",
              "",
            )
            .replace(
              "\t\t} else if !CanManageRole(actor.Role, targetMember.Role) {\n\t\t\treturn ErrForbidden\n\t\t}\n",
              "\t\t}\n",
            ),
        "apps/teamhub/internal/app/feature_enterprise.go": (src) =>
          src
            .replace(
              '\tengine.POST("/v0/tenants/:tenantId/enterprise/audit/ingest",\n\t\tsession, entMode,\n\t\ta.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin),\n\t\ta.ingestEnterpriseAuditEvents)',
              '\tengine.POST("/v0/tenants/:tenantId/enterprise/audit/ingest",\n\t\tsession, entMode, a.requireNotAuditor(), a.ingestEnterpriseAuditEvents)',
            )
            .replace(
              '\t\t\tstrings.Contains(path, "/connectors/google-direct"):',
              '\t\t\tpath == "/v0/external-apps/provider-key":',
            )
            .replace(
              '\t\t\tstrings.Contains(path, "/external-askers") ||\n\t\t\tstrings.Contains(path, "/external-threads"):',
              '\t\t\tstrings.Contains(path, "/external-channels"):',
            ),
      },
      (dir) => {
        const zeroRes = runGuard66(dir, ZERO_BASELINE_G66);
        assert.equal(zeroRes.ok, false);
        assert.equal(zeroRes.measured.gapCount, 6);
        assert.equal(zeroRes.violations.length, 6);

        const baseRes = runGuard66(dir, LEGACY_BASELINE_G66);
        assert.equal(baseRes.ok, true, baseRes.violations.join("\n"));
        assert.equal(baseRes.ratchetDownCandidates.length, 0);
      },
    );
  });
});
