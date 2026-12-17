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

describe("Guard 66: Round 47 P1 Mesh Absolute-Form, Enterprise RBAC/Zero-Egress & Upstream Air-Gap Funnel ratchet (#1762/#1763/PR #1776)", () => {
  const baseline = loadBaselineG66();

  test("passes cleanly against live repo with exact 6 tracked #1762/#1763 gaps and zero Air-Gap regressions", () => {
    const res = runGuard66(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.gapCount, 6);
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("fails with all 6 violations under zero-debt baseline on unfixed live repo", () => {
    const res = runGuard66(REPO_ROOT, ZERO_BASELINE_G66);
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 6);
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

  test("emits ratchetDownCandidates when #1762 and #1763 fixes land cleanly", () => {
    withMutatedRepoG66(
      {
        "apps/desktop/src/main/mesh/gateway.ts": (src) =>
          src
            .replace(
              'function isLocalOnlyPath(rawUrl = "/"): boolean {\n  try {',
              'function isLocalOnlyPath(rawUrl = "/"): boolean {\n  if (!rawUrl.startsWith("/")) return true;\n  try {',
            )
            .replace(
              'const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";',
              'if (typeof req.url !== "string" || !req.url.startsWith("/")) {\n      sendJson(res, 400, { ok: false, error: "INVALID_REQUEST_TARGET" });\n      return;\n    }\n    const pathname = req.url.split("?", 1)[0] ?? "/";',
            ),
        "apps/teamhub/internal/app/handlers_local_identity.go": (src) =>
          src
            .replace(
              "func (a *App) proveLocalIdentity(c *gin.Context) {",
              'func (a *App) proveLocalIdentity(c *gin.Context) {\n\tif !localDisplay(c.Request) {\n\t\ta.writeError(c, http.StatusForbidden, "FORBIDDEN", "local only")\n\t\treturn\n\t}',
            )
            .replace(
              "func (a *App) createLocalSession(c *gin.Context) {",
              'func (a *App) createLocalSession(c *gin.Context) {\n\tif !localDisplay(c.Request) {\n\t\ta.writeError(c, http.StatusForbidden, "FORBIDDEN", "local only")\n\t\treturn\n\t}',
            ),
        "apps/teamhub/internal/enterprise/service/inference_pool_service.go": (
          src,
        ) =>
          src
            .replace(
              "if targetMember.Status != MemberStatusActive {",
              "if targetAccountID != actor.AccountID && !CanManageRole(actor.Role, targetMember.Role) {\n\t\treturn CreatedInferenceToken{}, ErrForbidden\n\t}\n\tif targetMember.Status != MemberStatusActive {",
            )
            .replace(
              "} else if actor.Role != RoleOwner && actor.Role != RoleAdmin && actor.Role != RoleSecurityAdmin {\n\t\treturn ErrForbidden\n\t}",
              "} else if !CanManageRole(actor.Role, targetMember.Role) {\n\t\treturn ErrForbidden\n\t}",
            ),
        "apps/teamhub/internal/app/feature_enterprise.go": (src) =>
          src
            .replace(
              'engine.POST("/v0/tenants/:tenantId/enterprise/audit/ingest",\n\t\tsession, entMode, a.requireNotAuditor(), a.ingestEnterpriseAuditEvents)',
              'engine.POST("/v0/tenants/:tenantId/enterprise/audit/ingest",\n\t\tsession, entMode, a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin), a.ingestEnterpriseAuditEvents)',
            )
            .replace(
              'case strings.HasPrefix(path, "/v0/external-connections") || path == "/v0/external-apps/provider-key":',
              'case strings.HasPrefix(path, "/v0/external-connections") || path == "/v0/external-apps/provider-key" || strings.Contains(path, "/connectors/google-direct"):',
            )
            .replace(
              'case strings.HasPrefix(path, "/v0/channels") || strings.Contains(path, "/external-channels"):',
              'case strings.HasPrefix(path, "/v0/channels") || strings.Contains(path, "/external-channels") || strings.Contains(path, "/external-askers") || strings.Contains(path, "/external-threads"):',
            ),
      },
      (dir) => {
        const zeroRes = runGuard66(dir, ZERO_BASELINE_G66);
        assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
        assert.equal(zeroRes.measured.gapCount, 0);

        const baseRes = runGuard66(dir, baseline);
        assert.equal(baseRes.ok, true);
        assert.equal(baseRes.ratchetDownCandidates.length, 6);
      },
    );
  });
});
