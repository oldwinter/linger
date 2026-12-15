import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDaemonWorktreePrecheckAndSweepConfinementBoundary,
  checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary,
} from "./wave2-worktree-sweep-offboarding-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave2-worktree-sweep-offboarding-ratchet.mjs",
);
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

const HERDR_CORE_REL =
  "apps/computer/local-daemon/internal/daemon/herdr_core.go";
const HERDR_WT_REL =
  "apps/computer/local-daemon/internal/daemon/herdr_core_worktree.go";
const PRECHECK_VAL_REL =
  "apps/computer/local-daemon/internal/precheck/validator.go";
const SWEEP_REL =
  "apps/computer/local-daemon/internal/permission/read_only_sweep.go";
const ENT_REPO_REL =
  "apps/teamhub/internal/enterprise/service/postgres_repository.go";
const ENT_MEMBERS_REL =
  "apps/teamhub/internal/enterprise/service/members_service.go";
const ENT_SSO_REL = "apps/teamhub/internal/enterprise/service/sso_service.go";
const AGENT_CRED_REL = "apps/teamhub/internal/agentcredential/service.go";

function runInTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-wt-offboard-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCleanDaemonFixtures(overrides = {}) {
  return {
    [HERDR_CORE_REL]: `package daemon
func (d *Daemon) callHerdrCore(cCtx, callCtx context.Context, ep uint64, agentID, name string, args json.RawMessage) (map[string]any, error) {
	switch name {
	case "worktree_tree":
		return d.herdrCoreWorktreeTree(callCtx, agentID, args), nil
	case "worktree_file":
		return d.herdrCoreWorktreeFile(callCtx, agentID, args), nil
	}
	return nil, nil
}
`,
    [HERDR_WT_REL]: `package daemon
func (d *Daemon) authorizeWorktreePath(agentID, target string) error {
	resolved, err := filepath.EvalSymlinks(target)
	if err != nil { return err }
	if !d.hasWorkspaceGrant(agentID, resolved) { return errForbidden }
	return nil
}
func (d *Daemon) herdrCoreWorktreeTree(ctx context.Context, agentID string, args json.RawMessage) map[string]any {
	if err := d.authorizeWorktreePath(agentID, req.Path); err != nil { return map[string]any{"status": "forbidden"} }
	return nil
}
func (d *Daemon) herdrCoreWorktreeFile(ctx context.Context, agentID string, args json.RawMessage) map[string]any {
	if err := d.authorizeWorktreePath(agentID, req.Path); err != nil { return map[string]any{"status": "forbidden"} }
	return nil
}
`,
    [PRECHECK_VAL_REL]: `package precheck
func validatePrecheckGit(inv gitInv, resolvedRoot string) error {
	for _, arg := range inv.Args {
		if strings.HasPrefix(arg, "-") { continue }
		if _, err := ConfinePath(resolvedRoot, arg); err != nil { return err }
	}
	return nil
}
`,
    [SWEEP_REL]: `package permission
func checkReadOnlySweepProtectedPaths(toolName, rawArgs, ws string) string {
	var payload map[string]any
	if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil {
		return "malformed tool arguments rejected in read_only_sweep"
	}
	for _, p := range paths {
		resolved, err := filepath.EvalSymlinks(p)
		if err != nil || !isPathWithinWorkspace(resolved, ws) {
			return "outside workspace"
		}
	}
	return ""
}
`,
    ...overrides,
  };
}

function makeCleanEnterpriseFixtures(overrides = {}) {
  return {
    [ENT_REPO_REL]: `package service
func (r *PostgresRepository) OffboardMemberTx(ctx context.Context, p OffboardParams) (OffboardResult, error) {
	_, _ = tx.Exec(ctx, "UPDATE agent_access_credentials SET expires_at = now() WHERE tenant_id = $1", p.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE agent_registrations SET status = 'inactive' WHERE tenant_id = $1", p.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE enterprise_member_invitations SET revoked_at = now() WHERE org_id = $1", p.OrgID)
	return OffboardResult{}, nil
}
func (r *PostgresRepository) AcceptInvitationTx(ctx context.Context, p AcceptParams) (AcceptResult, error) {
	if existing.Status == MemberStatusOffboarded || existing.Status == MemberStatusSuspended {
		return AcceptResult{}, ErrMemberOffboarded
	}
	_, _ = upsertAndLoadMemberTx(ctx, q, params)
	return AcceptResult{}, nil
}
func (r *PostgresRepository) UpdateMembershipTx(ctx context.Context, p UpdateParams) (Member, error) {
	if p.Status == MemberStatusSuspended {
		_, _ = tx.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1", acctID)
	}
	return Member{}, nil
}
`,
    [ENT_MEMBERS_REL]: `package service
func (s *Service) UpdateMember(ctx context.Context, tid, mid string, in UpdateMemberInput, actor AuditActor) (Member, error) {
	m, err := s.repo.UpdateMembershipTx(ctx, params)
	if err == nil && nextStatus == MemberStatusSuspended && s.sessionRevoker != nil {
		s.sessionRevoker.NotifyAccountSessionsRevoked(ctx, m.AccountID, nil)
	}
	return m, err
}
`,
    [ENT_SSO_REL]: `package service
func sanitizePostLoginPath(raw string) string {
	for _, r := range raw {
		if r < 0x20 || r == 0x7f { return "/" }
	}
	return raw
}
`,
    [AGENT_CRED_REL]: `package agentcredential
func AuthenticateInTx(ctx context.Context, tx pgx.Tx, tok string) (Principal, error) {
	_ = tx.QueryRow(ctx, "SELECT true FROM enterprise_memberships WHERE status = 'active'")
	return Principal{}, nil
}
func RevalidateInTx(ctx context.Context, tx rowQuerier, p Principal) error {
	_ = tx.QueryRow(ctx, "SELECT true FROM enterprise_memberships WHERE status = 'active'")
	return nil
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 41-42 (Daemon worktree/precheck/sweep & TeamHub offboarding/SSO)", () => {
  test("Guard 41: daemon-worktree-precheck-and-sweep-confinement-boundary passes within monotonic #1430/#1431 baseline", () => {
    const res = checkDaemonWorktreePrecheckAndSweepConfinementBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.daemon_worktree_precheck_sweep_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 41 gap: ${gap}`);
    }
  });

  test("Guard 42: teamhub-enterprise-offboarding-suspension-and-sso-redirect-boundary passes within monotonic #1432/#1439 baseline", () => {
    const res =
      checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
        REPO_ROOT,
        LIVE_BASELINE,
      );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.teamhub_enterprise_offboarding_sso_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 42 gap: ${gap}`);
    }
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

describe("evolution/guards synthetic Guards 41-42 regression proofs", () => {
  test("Guard 41 catches all 4 #1430/#1431 escapes (including uncalled dead helpers) and ratchets down cleanly", () => {
    runInTempDir(
      makeCleanDaemonFixtures({
        [HERDR_CORE_REL]: `package daemon
func (d *Daemon) callHerdrCore(cCtx, callCtx context.Context, ep uint64, agentID, name string, args json.RawMessage) (map[string]any, error) {
	if name == "attach" && agentID != ownerHerdrCoreAgentID { return map[string]any{"status": "forbidden"}, nil }
	switch name {
	case "worktree_tree":
		return d.herdrCoreWorktreeTree(callCtx, args), nil
	case "worktree_file":
		return d.herdrCoreWorktreeFile(callCtx, args), nil
	}
	return nil, nil
}
`,
        [PRECHECK_VAL_REL]: `package precheck
func validatePrecheckGit(inv gitInv, resolvedRoot string) error {
	for _, arg := range inv.Args {
		if expectPathNext {
			_, _ = ConfinePath(resolvedRoot, arg)
			continue
		}
		if strings.HasPrefix(arg, "-") {
			_, _ = ConfinePath(resolvedRoot, arg)
			continue
		}
		if afterDoubleDash || looksLikeExternalPath(arg) {
			if _, err := ConfinePath(resolvedRoot, arg); err != nil { return err }
		}
		_ = confineGitColonPaths(arg, resolvedRoot)
	}
	return nil
}
`,
        [SWEEP_REL]: `package permission
func checkReadOnlySweepProtectedPaths(toolName, rawArgs, ws string) string {
	var payload map[string]any
	if err := json.Unmarshal([]byte(rawArgs), &payload); err != nil { return "" }
	return ""
}
func deadHelperWithEvalSymlinks(p string) { _, _ = filepath.EvalSymlinks(p) }
`,
      }),
      (dir) => {
        const res = checkDaemonWorktreePrecheckAndSweepConfinementBoundary(
          dir,
          { daemon_worktree_precheck_sweep_legacy_gaps: [] },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "herdr-worktree:workspace-grant-and-symlink-confinement",
          "precheck-git:positional-arg-confine-path",
          "read-only-sweep:malformed-json-fail-closed",
          "read-only-sweep:read-grep-symlink-and-workspace-confinement",
        ]);
      },
    );

    runInTempDir(makeCleanDaemonFixtures(), (dir) => {
      const res = checkDaemonWorktreePrecheckAndSweepConfinementBoundary(dir, {
        daemon_worktree_precheck_sweep_legacy_gaps: [
          "herdr-worktree:workspace-grant-and-symlink-confinement",
          "precheck-git:positional-arg-confine-path",
          "read-only-sweep:malformed-json-fail-closed",
          "read-only-sweep:read-grep-symlink-and-workspace-confinement",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 4);
    });
  });

  test("Guard 42 catches all 6 #1432/#1439 bypasses and ratchets down cleanly", () => {
    runInTempDir(
      makeCleanEnterpriseFixtures({
        [ENT_REPO_REL]: `package service
func (r *PostgresRepository) OffboardMemberTx(ctx context.Context, p OffboardParams) (OffboardResult, error) {
	_, _ = tx.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1", p.AccountID)
	return OffboardResult{}, nil
}
func (r *PostgresRepository) AcceptInvitationTx(ctx context.Context, p AcceptParams) (AcceptResult, error) {
	_, _ = upsertAndLoadMemberTx(ctx, q, params)
	return AcceptResult{}, nil
}
func (r *PostgresRepository) UpdateMembershipTx(ctx context.Context, p UpdateParams) (Member, error) {
	return Member{}, nil
}
`,
        [ENT_MEMBERS_REL]: `package service
func (s *Service) UpdateMember(ctx context.Context, tid, mid string, in UpdateMemberInput, actor AuditActor) (Member, error) {
	return s.repo.UpdateMembershipTx(ctx, params)
}
`,
        [ENT_SSO_REL]: `package service
func sanitizePostLoginPath(raw string) string {
	if strings.ContainsAny(raw, "\\r\\n\\\\") { return "/" }
	return raw
}
`,
        [AGENT_CRED_REL]: `package agentcredential
func AuthenticateInTx(ctx context.Context, tx pgx.Tx, tok string) (Principal, error) { return Principal{}, nil }
func RevalidateInTx(ctx context.Context, tx rowQuerier, p Principal) error { return nil }
`,
      }),
      (dir) => {
        const res =
          checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
            dir,
            { teamhub_enterprise_offboarding_sso_legacy_gaps: [] },
          );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "enterprise-offboard:accept-invitation-block-offboarded-overwrite",
          "enterprise-offboard:agentcredential-membership-check",
          "enterprise-offboard:revoke-agent-credentials-tx",
          "enterprise-offboard:revoke-pending-invitations",
          "enterprise-sso:sanitize-post-login-path-control-chars",
          "enterprise-suspend:revoke-sessions-and-sever-sse",
        ]);
      },
    );

    runInTempDir(makeCleanEnterpriseFixtures(), (dir) => {
      const res =
        checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(dir, {
          teamhub_enterprise_offboarding_sso_legacy_gaps: [
            "enterprise-offboard:accept-invitation-block-offboarded-overwrite",
            "enterprise-offboard:agentcredential-membership-check",
            "enterprise-offboard:revoke-agent-credentials-tx",
            "enterprise-offboard:revoke-pending-invitations",
            "enterprise-sso:sanitize-post-login-path-control-chars",
            "enterprise-suspend:revoke-sessions-and-sever-sse",
          ],
        });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 6);
    });
  });

  test("Guard 41 (#1471) catches swapped precheck gate order and blanked json.Unmarshal error", () => {
    runInTempDir(
      makeCleanDaemonFixtures({
        [PRECHECK_VAL_REL]: `package precheck
func validatePrecheckGit(cmd gitInv, rootDir string) error {
	for _, arg := range cmd.Args {
		if strings.HasPrefix(arg, "-") { continue }
		if looksLikeExternalPath(arg) || afterDoubleDash {
			if _, err := ConfinePath(rootDir, arg); err != nil { return err }
		}
		_ = confineGitColonPaths(arg, rootDir)
	}
	return nil
}
`,
        [SWEEP_REL]: `package permission
func checkReadOnlySweepProtectedPaths(tName, bodyStr, workDir string) string {
	var parsed map[string]any
	_ = json.Unmarshal([]byte(bodyStr), &parsed)
	if err != nil { return "unrelated error" }
	resolved, err := filepath.EvalSymlinks(workDir)
	if err != nil || !isPathWithinWorkspace(resolved, workDir) { return "outside" }
	return ""
}
`,
      }),
      (dir) => {
        const res = checkDaemonWorktreePrecheckAndSweepConfinementBoundary(
          dir,
          { daemon_worktree_precheck_sweep_legacy_gaps: [] },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "precheck-git:positional-arg-confine-path",
          "read-only-sweep:malformed-json-fail-closed",
        ]);
      },
    );
  });

  test("Guard 42 (#1471) catches suspended-only AcceptInvitationTx, uncoupled UpdateMember, and len(trimmed) < 32", () => {
    runInTempDir(
      makeCleanEnterpriseFixtures({
        [ENT_REPO_REL]: `package service
func (r *PostgresRepository) OffboardMemberTx(ctx context.Context, req OffboardParams) (OffboardResult, error) {
	_, _ = tx.Exec(ctx, "UPDATE agent_access_credentials SET expires_at = now() WHERE tenant_id = $1", req.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE agent_registrations SET status = 'inactive' WHERE tenant_id = $1", req.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE enterprise_member_invitations SET revoked_at = now() WHERE org_id = $1", req.OrgID)
	return OffboardResult{}, nil
}
func (r *PostgresRepository) AcceptInvitationTx(ctx context.Context, req AcceptParams) (AcceptResult, error) {
	if existing.Status == MemberStatusSuspended {
		return AcceptResult{}, ErrMemberSuspended
	}
	_, _ = upsertAndLoadMemberTx(ctx, q, req)
	return AcceptResult{}, nil
}
func (r *PostgresRepository) UpdateMembershipTx(ctx context.Context, req UpdateParams) (Member, error) {
	if req.Status == MemberStatusSuspended { _ = 1 }
	_ = "auth_sessions"
	return Member{}, nil
}
`,
        [ENT_MEMBERS_REL]: `package service
func (s *Service) UpdateMember(ctx context.Context, orgTid, memberKey string, upd UpdateMemberInput, by AuditActor) (Member, error) {
	m, err := s.repo.UpdateMembershipTx(ctx, params)
	if err == nil && nextStatus == MemberStatusActive && s.sessionRevoker != nil {
		s.sessionRevoker.NotifyAccountSessionsRevoked(ctx, m.AccountID, nil)
	}
	return m, err
}
`,
        [ENT_SSO_REL]: `package service
func sanitizePostLoginPath(input string) string {
	trimmed := strings.TrimSpace(input)
	if len(trimmed) < 32 || len(trimmed) == 127 { return "/" }
	return trimmed
}
`,
      }),
      (dir) => {
        const res =
          checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
            dir,
            { teamhub_enterprise_offboarding_sso_legacy_gaps: [] },
          );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "enterprise-offboard:accept-invitation-block-offboarded-overwrite",
          "enterprise-sso:sanitize-post-login-path-control-chars",
          "enterprise-suspend:revoke-sessions-and-sever-sse",
        ]);
      },
    );

    // Also verify quoted "suspended" string literal works when properly branch-coupled (#1471).
    runInTempDir(
      makeCleanEnterpriseFixtures({
        [ENT_REPO_REL]: `package service
func (r *PostgresRepository) OffboardMemberTx(ctx context.Context, req OffboardParams) (OffboardResult, error) {
	_, _ = tx.Exec(ctx, "UPDATE agent_access_credentials SET expires_at = now() WHERE tenant_id = $1", req.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE agent_registrations SET status = 'inactive' WHERE tenant_id = $1", req.TenantID)
	_, _ = tx.Exec(ctx, "UPDATE enterprise_member_invitations SET revoked_at = now() WHERE org_id = $1", req.OrgID)
	return OffboardResult{}, nil
}
func (r *PostgresRepository) AcceptInvitationTx(ctx context.Context, req AcceptParams) (AcceptResult, error) {
	if existing.Status == "offboarded" { return AcceptResult{}, ErrMemberOffboarded }
	_, _ = upsertAndLoadMemberTx(ctx, q, req)
	return AcceptResult{}, nil
}
func (r *PostgresRepository) UpdateMembershipTx(ctx context.Context, req UpdateParams) (Member, error) {
	if req.Status == "suspended" {
		_, _ = tx.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE account_id = $1", acctID)
	}
	return Member{}, nil
}
`,
        [ENT_MEMBERS_REL]: `package service
func (s *Service) UpdateMember(ctx context.Context, orgTid, memberKey string, upd UpdateMemberInput, by AuditActor) (Member, error) {
	m, err := s.repo.UpdateMembershipTx(ctx, params)
	if err == nil && nextStatus == "suspended" && s.revoker != nil {
		s.revoker.NotifyAccountSessionsRevoked(m.AccountID)
	}
	return m, err
}
`,
      }),
      (dir) => {
        const res =
          checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
            dir,
            { teamhub_enterprise_offboarding_sso_legacy_gaps: [] },
          );
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, []);
      },
    );
  });
});
