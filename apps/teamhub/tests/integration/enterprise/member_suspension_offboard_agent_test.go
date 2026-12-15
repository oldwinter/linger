package enterprise_test

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
)

// TestEnterpriseMemberSuspensionAndOffboardingRevokeSessionsAndAgentCredentialsPG
// verifies against real PostgreSQL 17 that:
//  1. Authenticating active th_agent_* and th_run_* credentials succeeds against
//     local_computers.computer_id (no SQLSTATE 42703).
//  2. Suspending a member with active auth_sessions, local_computers,
//     agent_registrations, and agent_run_tokens succeeds (revoked_reason='admin_revoked',
//     no SQLSTATE 23514/42703), immediately revokes their session and run tokens,
//     and causes th_agent_* and th_run_* auth/revalidation to reject.
//  3. Offboarding a member with local_computers and agent credentials atomically
//     revokes sessions, credentials, run tokens, and registrations without SQL errors.
func TestEnterpriseMemberSuspensionAndOffboardingRevokeSessionsAndAgentCredentialsPG(t *testing.T) {
	env := newEnterprisePGEnv(t, enterpriseEnvOptions{})
	env.installActiveLicense(25, 4)
	ctx := t.Context()
	base := "/v0/tenants/" + e2eTenantID + "/enterprise"

	const signingKey = "0123456789abcdef0123456789abcdef"
	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingKey))

	suspendedMember := env.inviteAndLoginMember("suspend-agent@acme.example", ent.RoleMember, "Suspend Agent Member", "EnterprisePass123!")
	offboardMember := env.inviteAndLoginMember("offboard-agent@acme.example", ent.RoleMember, "Offboard Agent Member", "EnterprisePass123!")
	activeMember := env.inviteAndLoginMember("active-agent@acme.example", ent.RoleMember, "Active Agent Member", "EnterprisePass123!")

	seedAgentAndRunToken := func(prefix, ownerActorID, creatorActorID, compID string) (string, string, string, agentcredential.Principal, agentcredential.Principal) {
		t.Helper()
		grantID := "grant_" + prefix
		agentActorID := "actor_agent_" + prefix
		agentMgmtID := "agent_mgmt_" + prefix
		runID := "run_" + prefix

		if _, err := env.pool.Exec(ctx, `
			INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
			VALUES($1, $2, 'online', $3, $4, clock_timestamp())`,
			compID, "Workstation "+prefix, e2eTenantID, ownerActorID); err != nil {
			t.Fatalf("insert local_computers %s: %v", compID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO actors(id, tenant_id, kind, display_name, handle)
			VALUES($1, $2, 'agent', $3, $4)`,
			agentActorID, e2eTenantID, "Agent "+prefix, "agent-"+prefix); err != nil {
			t.Fatalf("insert agent actor %s: %v", agentActorID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_type, status, instructions,
				created_by_actor_id, agent_management_id, runtime_model,
				computer_id, local_runtime_type, workspace_grant_id, assignment_revision
			) VALUES($1, $2, 'general', 'active', 'test agent', $3, $4, 'codex-default', $5, 'codex', $6, 1)`,
			agentActorID, e2eTenantID, creatorActorID, agentMgmtID, compID, grantID); err != nil {
			t.Fatalf("insert agent_registrations %s: %v", agentActorID, err)
		}

		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, last_status)
			VALUES($1, $2, true, 'running')`,
			agentActorID, e2eTenantID); err != nil {
			t.Fatalf("insert agent_look_around_configs %s: %v", agentActorID, err)
		}

		issued, err := credSvc.IssueManagedFor(ctx, agentMgmtID, "e2e-cred-"+prefix, time.Hour)
		if err != nil {
			t.Fatalf("issue agent credential %s: %v", prefix, err)
		}

		issuedRun, err := credSvc.IssueRunToken(ctx, agentcredential.IssueRunTokenInput{
			AgentID:     agentMgmtID,
			RunID:       runID,
			ContextKind: agentcredential.ContextKindLookAround,
			ContextID:   "sweep_" + prefix,
			PolicyMode:  agentcredential.PolicyModeReadOnlySweep,
			TTL:         time.Hour,
		})
		if err != nil {
			t.Fatalf("issue run token %s: %v", prefix, err)
		}

		principal, err := credSvc.Authenticate(ctx, issued.AccessToken)
		if err != nil {
			t.Fatalf("authenticate active th_agent token %s: %v", prefix, err)
		}
		runPrincipal, err := credSvc.Authenticate(ctx, issuedRun.AccessToken)
		if err != nil {
			t.Fatalf("authenticate active th_run token %s: %v", prefix, err)
		}
		return issued.AccessToken, issuedRun.AccessToken, agentActorID, principal, runPrincipal
	}

	// Host suspendedMember's agent on suspendedMember's computer with a DIFFERENT
	// creator (activeMember) so the local_computers.computer_id join branch is
	// explicitly exercised in addition to direct actor ownership.
	suspCred, suspRunTok, suspAgentActor, suspPrincipal, suspRunPrincipal := seedAgentAndRunToken(
		"susp1", suspendedMember.actorID, activeMember.actorID, "comp_e2e_susp_1",
	)
	offCred, offRunTok, offAgentActor, _, _ := seedAgentAndRunToken(
		"off1", offboardMember.actorID, offboardMember.actorID, "comp_e2e_off_1",
	)
	actCred, actRunTok, _, actPrincipal, actRunPrincipal := seedAgentAndRunToken(
		"act1", activeMember.actorID, activeMember.actorID, "comp_e2e_act_1",
	)

	// 1. Suspend member with active session + local_computers + agent run token.
	suspStatus, suspBody := env.doJSON(env.ownerClient, http.MethodPatch, base+"/members/"+suspendedMember.memberID, map[string]any{
		"status": "suspended",
	})
	if suspStatus != http.StatusOK {
		t.Fatalf("suspend member: status=%d body=%s", suspStatus, string(suspBody))
	}

	if st, body := env.doJSON(suspendedMember.client, http.MethodGet, "/v0/me", nil); st != http.StatusUnauthorized {
		t.Fatalf("suspended member /v0/me: status=%d body=%s, want 401", st, string(body))
	}

	var suspRevokedReason string
	if err := env.pool.QueryRow(ctx, `
		SELECT revoked_reason FROM auth_sessions
		WHERE account_id = $1 AND revoked_at IS NOT NULL
		ORDER BY revoked_at DESC LIMIT 1`, suspendedMember.accountID).Scan(&suspRevokedReason); err != nil {
		t.Fatalf("query suspended auth_sessions revoked_reason: %v", err)
	}
	if suspRevokedReason != "admin_revoked" {
		t.Fatalf("suspended auth_sessions.revoked_reason = %q, want admin_revoked", suspRevokedReason)
	}

	var unrevokedRunTokens int
	if err := env.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM agent_run_tokens
		WHERE tenant_id = $1 AND agent_actor_id = $2 AND revoked_at IS NULL`,
		e2eTenantID, suspAgentActor).Scan(&unrevokedRunTokens); err != nil {
		t.Fatalf("count suspended member run tokens: %v", err)
	}
	if unrevokedRunTokens != 0 {
		t.Fatalf("suspended member still has %d unrevoked agent_run_tokens, want 0", unrevokedRunTokens)
	}

	if _, err := credSvc.Authenticate(ctx, suspCred); !errors.Is(err, agentcredential.ErrInvalid) {
		t.Fatalf("suspended computer-hosted th_agent auth err = %v, want ErrInvalid", err)
	}
	if _, err := credSvc.Authenticate(ctx, suspRunTok); !errors.Is(err, agentcredential.ErrInvalid) {
		t.Fatalf("suspended computer-hosted th_run auth err = %v, want ErrInvalid", err)
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin revalidate tx: %v", err)
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, suspPrincipal); !errors.Is(err, agentcredential.ErrInvalid) {
		_ = tx.Rollback(ctx)
		t.Fatalf("suspended computer-hosted th_agent RevalidateInTx err = %v, want ErrInvalid", err)
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, suspRunPrincipal); !errors.Is(err, agentcredential.ErrInvalid) {
		_ = tx.Rollback(ctx)
		t.Fatalf("suspended computer-hosted th_run RevalidateInTx err = %v, want ErrInvalid", err)
	}
	_ = tx.Rollback(ctx)

	// 2. Offboard member with local_computers + agent credentials + run tokens.
	offStatus, offBody := env.doJSON(env.ownerClient, http.MethodPost, base+"/members/"+offboardMember.memberID+"/offboard", map[string]any{
		"reason": "departed_with_agent",
	})
	if offStatus != http.StatusOK {
		t.Fatalf("offboard member: status=%d body=%s", offStatus, string(offBody))
	}
	if _, err := credSvc.Authenticate(ctx, offCred); !errors.Is(err, agentcredential.ErrInvalid) {
		t.Fatalf("offboarded th_agent auth err = %v, want ErrInvalid", err)
	}
	if _, err := credSvc.Authenticate(ctx, offRunTok); !errors.Is(err, agentcredential.ErrInvalid) {
		t.Fatalf("offboarded th_run auth err = %v, want ErrInvalid", err)
	}
	var regStatus string
	if err := env.pool.QueryRow(ctx, `
		SELECT status FROM agent_registrations WHERE tenant_id = $1 AND actor_id = $2`,
		e2eTenantID, offAgentActor).Scan(&regStatus); err != nil {
		t.Fatalf("query offboarded agent_registrations status: %v", err)
	}
	if regStatus != "revoked" {
		t.Fatalf("offboarded agent_registrations.status = %q, want revoked", regStatus)
	}

	// 3. Unrelated active member's credentials remain valid across auth and revalidation.
	if _, err := credSvc.Authenticate(ctx, actCred); err != nil {
		t.Fatalf("active member th_agent auth failed after peer suspend/offboard: %v", err)
	}
	if _, err := credSvc.Authenticate(ctx, actRunTok); err != nil {
		t.Fatalf("active member th_run auth failed after peer suspend/offboard: %v", err)
	}
	actTx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin active revalidate tx: %v", err)
	}
	if err := agentcredential.RevalidateInTx(ctx, actTx, actPrincipal); err != nil {
		_ = actTx.Rollback(ctx)
		t.Fatalf("active member th_agent RevalidateInTx failed: %v", err)
	}
	if err := agentcredential.RevalidateInTx(ctx, actTx, actRunPrincipal); err != nil {
		_ = actTx.Rollback(ctx)
		t.Fatalf("active member th_run RevalidateInTx failed: %v", err)
	}
	_ = actTx.Rollback(ctx)
}
