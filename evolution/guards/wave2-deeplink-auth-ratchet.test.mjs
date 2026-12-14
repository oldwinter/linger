import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkMobileDeepLinkRouteParity,
  checkTeamHubCrossHumanAuthAndEnterpriseRbac,
} from "./wave2-deeplink-auth-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-deeplink-auth-ratchet.mjs");
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-deeplink-auth-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeDeepLinkFixtures(overrides = {}) {
  return {
    "mobile/internal/deeplink/deeplink.go": `package deeplink
type Kind string
const (
  KindPair Kind = "pair"
  KindApproval Kind = "approval"
  KindTalk Kind = "talk"
  KindRoom Kind = "room"
  KindWidget Kind = "widget"
  KindHelpers Kind = "helpers"
)
func Parse(raw string) (Link, error) {
  switch route {
  case string(KindPair):
    return Link{}, nil
  case string(KindApproval):
    return Link{}, nil
  case string(KindTalk):
    return Link{}, nil
  case string(KindRoom):
    return Link{}, nil
  case string(KindWidget):
    return Link{}, nil
  case string(KindHelpers):
    return Link{}, nil
  }
  return Link{}, ErrInvalidURI
}
`,
    "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushBridgeHost.kt": `package dev.oldwinter.lingerx.core
// Comment mentioning lingerx://not-a-real-route should be ignored
val defaultUri = "lingerx://approval"
`,
    "mobile/native/ios/LingerPocketHandoff/Sources/Talk.swift": `let fallback = URL(string: "lingerx://talk")!
`,
    "apps/desktop/src/main/companion/pairing.ts": `export const pairUrl = \`lingerx://pair?v=1\`;
`,
    ...overrides,
  };
}

function makeTeamHubAuthFixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/agentcredential/service.go": `package agentcredential
func normalizePrincipalSponsor(p *Principal) {
  if p.AgentType == "anotherme" && p.UserArtifactOwnerActorID != "" {
    p.SponsorActorID = p.UserArtifactOwnerActorID
  }
}
func AuthenticateInTx(c context.Context, tx pgx.Tx, tok string) (Principal, error) {
  var p Principal
  normalizePrincipalSponsor(&p)
  return p, nil
}
`,
    "apps/teamhub/internal/agentcredential/run_token.go": `package agentcredential
func AuthenticateRunTokenInTx(c context.Context, tx pgx.Tx, tok string, key []byte) (Principal, error) {
  var p Principal
  normalizePrincipalSponsor(&p)
  return p, nil
}
`,
    "apps/teamhub/internal/app/contract_server_agent_cli_public_files.go": `package app
func (a *App) authenticatePublicAgentFile(ctx *gin.Context) (agentcredential.Principal, bool) {
  if p.RunToken != nil && p.RunToken.ExternalNonOwner { return agentcredential.Principal{}, false }
  return p, true
}
func (a *App) publicListAgentCLIFiles(c *gin.Context) {}
func (a *App) publicDownloadAgentCLIFile(c *gin.Context) {}
func (a *App) publicReplaceAgentCLIDocumentBody(c *gin.Context) {
  if p.IsReadOnlySweep() { return }
}
`,
    "apps/teamhub/internal/app/contract_server_agent_cli_document_assets.go": `package app
func (a *App) publicUploadAgentCLIDocumentAsset(c *gin.Context) {
  if p.IsReadOnlySweep() { return }
}
func (a *App) publicDownloadAgentCLIDocumentAsset(c *gin.Context) {}
`,
    "apps/teamhub/internal/agentauth/action_policy.go": `package agentauth
var ActionPolicyTable = map[string]ActionPolicy{
  "list_tracking_items": { ExternalNonOwnerAllowed: false },
  "add_tracking_item": { ExternalNonOwnerAllowed: false },
  "update_tracking_item": { ExternalNonOwnerAllowed: false },
  "complete_tracking_item": { ExternalNonOwnerAllowed: false },
}
`,
    "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  if strings.HasPrefix(path, "/v0/web-search/") || path == "/v0/external-apps/provider-key" || strings.HasPrefix(path, "/v0/voice-provider-keys/") {
    return true
  }
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
    "apps/teamhub/internal/app/routes_public.go": `package app
func (a *App) publicRoutes() []contractRoute {
  return []contractRoute{
    route(http.MethodPut, "/v0/external-apps/provider-key", nil, sess, a.saveExternalProviderKey),
    route(http.MethodPut, "/v0/voice-provider-keys/:provider", nil, sess, a.saveVoiceProviderKey),
    route(http.MethodPut, "/v0/web-search/default", nil, sess, a.setWebSearchDefault),
  }
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Mobile deep-link parity & TeamHub auth/RBAC ratchets", () => {
  test("Guard 31: mobile-deeplink-route-parity passes with zero legacy gaps (#1323 retired)", () => {
    const res = checkMobileDeepLinkRouteParity(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(res.measured.acceptedRoutes.includes("approval"));
    assert.ok(res.measured.acceptedRoutes.includes("approvals"));
    assert.ok(res.measured.acceptedRoutes.includes("pair"));
    assert.ok(res.measured.acceptedRoutes.includes("talk"));
    assert.ok(res.measured.acceptedRoutes.includes("widget"));
    assert.deepEqual(res.measured.observedGaps, []);
  });

  test("Guard 32: teamhub-cross-human-auth-and-enterprise-rbac passes with zero gaps (#1316/#1317/#1320 retired)", () => {
    const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, []);
  });

  test("standalone CLI exits 0 with 2 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});

describe("evolution/guards synthetic deep-link parity & TeamHub auth/RBAC proofs", () => {
  test("Guard 31 catches new unsupported Android/iOS deep-link route and ratchets down when #1323 is fixed either in Android or Go alias", () => {
    withTempRepo(
      makeDeepLinkFixtures({
        "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushBridgeHost.kt": `val u = "lingerx://unknown_dest"\n`,
        "mobile/native/ios/LingerPocketHandoff/Sources/Talk.swift": `let u = URL(string: "lingerx://bogus_ios")!\n`,
      }),
      (dir) => {
        const res = checkMobileDeepLinkRouteParity(dir, {
          mobile_deeplink_route_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("lingerx://unknown_dest")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("lingerx://bogus_ios")),
        );
      },
    );

    // Fix option A: Android normalized to lingerx://approval -> emits ratchetDownCandidate.
    withTempRepo(makeDeepLinkFixtures(), (dir) => {
      const res = checkMobileDeepLinkRouteParity(dir, {
        mobile_deeplink_route_legacy_gaps: ["android:approvals"],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 1);
    });

    // Fix option B: Go deeplink.Parse adds "approvals" alias -> also emits ratchetDownCandidate without false positives.
    withTempRepo(
      makeDeepLinkFixtures({
        "mobile/internal/deeplink/deeplink.go": `package deeplink
type Kind string
const (
  KindPair Kind = "pair"
  KindApproval Kind = "approval"
  KindTalk Kind = "talk"
)
func Parse(raw string) (Link, error) {
  switch route {
  case string(KindPair): return Link{}, nil
  case string(KindApproval), "approvals": return Link{}, nil
  case string(KindTalk): return Link{}, nil
  }
  return Link{}, ErrInvalidURI
}
`,
        "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushBridgeHost.kt": `val defaultUri = "lingerx://approvals"\n`,
      }),
      (dir) => {
        const res = checkMobileDeepLinkRouteParity(dir, {
          mobile_deeplink_route_legacy_gaps: ["android:approvals"],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.ratchetDownCandidates.length, 1);
      },
    );
  });

  test("Guard 31 recursively scans apps/desktop/src/main and single-quoted URIs while skipping *.test.ts (#1363)", () => {
    withTempRepo(
      makeDeepLinkFixtures({
        "apps/desktop/src/main/notifications.ts": `export const ghostLink = 'lingerx://ghost_route?id=1';\n`,
        "apps/desktop/src/main/notifications.test.ts": `export const ignoredFixture = "lingerx://ignored_test_route";\n`,
      }),
      (dir) => {
        const res = checkMobileDeepLinkRouteParity(dir, {
          mobile_deeplink_route_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("lingerx://ghost_route")),
          res.violations.join("\n"),
        );
        assert.ok(
          !res.violations.some((v) => v.includes("ignored_test_route")),
          res.violations.join("\n"),
        );
      },
    );
  });

  test("Guard 32 catches regressions in core RBAC and unguarded auth/policy/global-write paths (#1316/#1317/#1320)", () => {
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/agentcredential/service.go": `package agentcredential
func AuthenticateInTx(c context.Context, tx pgx.Tx, tok string) (Principal, error) { return Principal{}, nil }
`,
        "apps/teamhub/internal/agentcredential/run_token.go": `package agentcredential
func AuthenticateRunTokenInTx(c context.Context, tx pgx.Tx, tok string, key []byte) (Principal, error) { return Principal{}, nil }
`,
        "apps/teamhub/internal/app/contract_server_agent_cli_public_files.go": `package app
func (a *App) authenticatePublicAgentFile(ctx *gin.Context) (agentcredential.Principal, bool) { return p, true }
func (a *App) publicListAgentCLIFiles(c *gin.Context) {}
func (a *App) publicDownloadAgentCLIFile(c *gin.Context) {}
func (a *App) publicReplaceAgentCLIDocumentBody(c *gin.Context) {}
`,
        "apps/teamhub/internal/agentauth/action_policy.go": `package agentauth
var ActionPolicyTable = map[string]ActionPolicy{
  "list_tracking_items": { ExternalNonOwnerAllowed: true },
  "add_tracking_item": { ExternalNonOwnerAllowed: true },
  "update_tracking_item": { ExternalNonOwnerAllowed: true },
  "complete_tracking_item": { ExternalNonOwnerAllowed: true },
}
`,
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  // Step 3 external capability check must NOT be confused with RoleMember RBAC:
  if path == "/v0/external-apps/provider-key" { _ = a.enterprise.EnforceExternalCapability() }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("read_only_sweep")),
          res.violations.join("\n"),
        );
        assert.equal(res.measured.observedGaps.length, 10);
      },
    );
  });

  test("Guard 32 emits all 10 ratchetDownCandidates across SQL CASE, per-route requireOrgRole, and agentauth.Authorize fixes", () => {
    withTempRepo(makeTeamHubAuthFixtures(), (dir) => {
      const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
        teamhub_auth_rbac_legacy_gaps: [
          "action-policy:add_tracking_item",
          "action-policy:complete_tracking_item",
          "action-policy:list_tracking_items",
          "action-policy:update_tracking_item",
          "agent-files:external-non-owner-guard",
          "agentcredential:anotherme-sponsor-run-token",
          "agentcredential:anotherme-sponsor-tx",
          "enterprise-rbac:external-apps-provider-key",
          "enterprise-rbac:voice-provider-keys",
          "enterprise-rbac:web-search-global-write",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 10);
    });

    // Alternative valid remediation idiom: SQL CASE in agentcredential + per-route requireOrgRole on routes_public.go + agentauth.Authorize.
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/agentcredential/service.go": `package agentcredential
func AuthenticateInTx(c context.Context, tx pgx.Tx, tok string) (Principal, error) {
  const q = "SELECT CASE WHEN registration.agent_type = 'anotherme' THEN COALESCE(NULLIF(registration.user_artifact_owner_actor_id, ''), registration.created_by_actor_id) ELSE registration.created_by_actor_id END"
  _ = q
  return Principal{}, nil
}
`,
        "apps/teamhub/internal/agentcredential/run_token.go": `package agentcredential
func AuthenticateRunTokenInTx(c context.Context, tx pgx.Tx, tok string, key []byte) (Principal, error) {
  if p.AgentType == "anotherme" && p.UserArtifactOwnerActorID != "" { p.SponsorActorID = p.UserArtifactOwnerActorID }
  return p, nil
}
`,
        "apps/teamhub/internal/app/contract_server_agent_cli_public_files.go": `package app
func (a *App) authenticatePublicAgentFile(ctx *gin.Context) (agentcredential.Principal, bool) {
  _ = agentauth.Authorize(ctx, p, "read_file")
  return p, true
}
func (a *App) publicListAgentCLIFiles(c *gin.Context) {}
func (a *App) publicDownloadAgentCLIFile(c *gin.Context) {}
func (a *App) publicReplaceAgentCLIDocumentBody(c *gin.Context) {}
`,
        "apps/teamhub/internal/app/contract_server_agent_cli_document_assets.go": `package app
func (a *App) publicUploadAgentCLIDocumentAsset(c *gin.Context) {}
func (a *App) publicDownloadAgentCLIDocumentAsset(c *gin.Context) {}
`,
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
        "apps/teamhub/internal/app/routes_public.go": `package app
func (a *App) publicRoutes() []contractRoute {
  adminOnly := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin)
  return []contractRoute{
    route(http.MethodPut, "/v0/external-apps/provider-key", nil, session, adminOnly, a.saveExternalProviderKey),
    route(http.MethodPut, "/v0/voice-provider-keys/:provider", nil, session, adminOnly, a.saveVoiceProviderKey),
    route(http.MethodDelete, "/v0/web-search/backends/:backend/key", nil, session, a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin), a.deleteWebSearchKey),
    route(http.MethodPut, "/v0/web-search/default", nil, session, a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin), a.setWebSearchDefault),
  }
}
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [
            "action-policy:add_tracking_item",
            "action-policy:complete_tracking_item",
            "action-policy:list_tracking_items",
            "action-policy:update_tracking_item",
            "agent-files:external-non-owner-guard",
            "agentcredential:anotherme-sponsor-run-token",
            "agentcredential:anotherme-sponsor-tx",
            "enterprise-rbac:external-apps-provider-key",
            "enterprise-rbac:voice-provider-keys",
            "enterprise-rbac:web-search-global-write",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.ratchetDownCandidates.length, 10);
      },
    );
  });

  test("Guard 32 rejects post-CutPrefix dead rest checks, deleted /restart-resume-settings, and uncalled RoleAdmin helpers (#1363)", () => {
    // PoC 1: Putting /v0/web-search after strings.CutPrefix(path, "/v0/tenants/") on `rest` is unreachable dead code.
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  if path == "/v0/external-apps/provider-key" || strings.HasPrefix(path, "/v0/voice-provider-keys/") {
    return true
  }
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/v0/web-search") || strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "enterprise-rbac:web-search-global-write",
        ]);
        assert.equal(res.ratchetDownCandidates.length, 0);
      },
    );

    // PoC 2: Removing /restart-resume-settings from isTenantAdminMutationPath must fail core RBAC lock.
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  if strings.HasPrefix(path, "/v0/web-search/") || path == "/v0/external-apps/provider-key" || strings.HasPrefix(path, "/v0/voice-provider-keys/") {
    return true
  }
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers")
}
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("/restart-resume-settings")),
          res.violations.join("\n"),
        );
      },
    );

    // PoC 3: Uncalled dead RoleAdmin helper in voice_provider_keys.go must NOT satisfy Guard 32.
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  if strings.HasPrefix(path, "/v0/web-search/") || path == "/v0/external-apps/provider-key" {
    return true
  }
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
        "apps/teamhub/internal/app/voice_provider_keys.go": `package app
func unusedAdminStub() { _ = ent.RoleAdmin }
func (a *App) saveVoiceProviderKey(ctx *gin.Context) {}
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "enterprise-rbac:voice-provider-keys",
        ]);
      },
    );

    // Positive control: handler directly calling an RBAC helper in the same file passes cleanly.
    withTempRepo(
      makeTeamHubAuthFixtures({
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(ctx *gin.Context, pr principal) bool {
  if pr.OrgRole == ent.RoleAuditor {
    if !isAuditorPermittedPath(path, method) { return false }
  }
  if pr.OrgRole == ent.RoleMember && !isReadOnly {
    if isTenantAdminMutationPath(path) { return false }
  }
  return true
}
func isTenantAdminMutationPath(path string) bool {
  if strings.HasPrefix(path, "/v0/web-search/") || path == "/v0/external-apps/provider-key" {
    return true
  }
  trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
  if !ok { return false }
  _, rest, ok := strings.Cut(trimmed, "/")
  if !ok { return false }
  rest = "/" + rest
  return strings.HasPrefix(rest, "/webhooks") || strings.HasPrefix(rest, "/system-model-routes") || strings.HasPrefix(rest, "/mcp-servers") || strings.HasPrefix(rest, "/restart-resume-settings")
}
`,
        "apps/teamhub/internal/app/voice_provider_keys.go": `package app
func (a *App) checkVoiceKeyAdmin(ctx *gin.Context) bool { return pr.OrgRole == ent.RoleAdmin }
func (a *App) saveVoiceProviderKey(ctx *gin.Context) { if !a.checkVoiceKeyAdmin(ctx) { return } }
`,
      }),
      (dir) => {
        const res = checkTeamHubCrossHumanAuthAndEnterpriseRbac(dir, {
          teamhub_auth_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, []);
      },
    );
  });
});
