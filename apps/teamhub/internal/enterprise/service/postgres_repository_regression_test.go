package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestEnterpriseRepositoryUsesValidSchemaColumnsAndRevocationReasons1587(t *testing.T) {
	t.Parallel()

	src, err := os.ReadFile("postgres_repository.go")
	if err != nil {
		t.Fatalf("read postgres_repository.go: %v", err)
	}
	text := string(src)
	if strings.Contains(text, "SELECT id FROM local_computers") {
		t.Fatal("postgres_repository.go still references nonexistent local_computers.id")
	}
	if strings.Contains(text, "THEN 'suspended'") {
		t.Fatal("postgres_repository.go writes invalid auth_sessions.revoked_reason 'suspended'")
	}

	// Verify MemoryRepository records 'admin_revoked' (matching auth_sessions_revocation_reason_check).
	repo := NewMemoryRepository()
	ctx := context.Background()
	now := time.Now().UTC()
	org, err := repo.EnsureOrganization(ctx, "ten_1587", "org-1587", "Org 1587", "fp")
	if err != nil {
		t.Fatalf("EnsureOrganization: %v", err)
	}
	if _, err := repo.EnsureOwnerMembership(ctx, org.ID, org.TenantID, "acc_owner"); err != nil {
		t.Fatalf("EnsureOwnerMembership: %v", err)
	}
	member, err := repo.UpsertMembership(ctx, Member{
		ID:           "mem_1587",
		OrgID:        org.ID,
		TenantID:     org.TenantID,
		AccountID:    "acc_mem",
		ActorID:      "act_mem",
		Email:        "mem@acme.local",
		Role:         RoleMember,
		Status:       MemberStatusActive,
		SeatOccupied: true,
	})
	if err != nil {
		t.Fatalf("UpsertMembership: %v", err)
	}
	tokenHash := sha256.Sum256([]byte("session-token-1587"))
	repo.SeedSession(MemorySessionRecord{
		ID:            "sess_1587",
		AccountID:     member.AccountID,
		Email:         member.Email,
		HumanActorID:  member.ActorID,
		HumanTenantID: org.TenantID,
		TokenHash:     tokenHash[:],
		CreatedAt:     now,
		ExpiresAt:     now.Add(time.Hour),
	})
	var revoked [][]byte
	if _, err := repo.UpdateMembershipTx(ctx, UpdateMembershipTxParams{
		OrgID:                     org.ID,
		TenantID:                  org.TenantID,
		MemberID:                  member.ID,
		Role:                      RoleMember,
		Status:                    MemberStatusSuspended,
		SeatOccupied:              true,
		RevokedSessionTokenHashes: &revoked,
	}); err != nil {
		t.Fatalf("UpdateMembershipTx suspend: %v", err)
	}
	if len(revoked) != 1 {
		t.Fatalf("revoked session hashes = %d, want 1", len(revoked))
	}
	sess := repo.sessions[hex.EncodeToString(tokenHash[:])]
	if sess == nil || sess.RevokedReason != "admin_revoked" {
		t.Fatalf("MemoryRepository suspended session revoked_reason = %+v, want admin_revoked", sess)
	}
}

func TestPostgresRepositorySuspendAndOffboardMember1587_1432(t *testing.T) {
	databaseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if databaseURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantID := "ten_ent1587_" + suffix
	orgID := "org_ent1587_" + suffix
	accOwner := "acc_ent1587_o_" + suffix
	accDave := "acc_ent1587_d_" + suffix
	accBob := "acc_ent1587_b_" + suffix
	actorOwner := "act_ent1587_o_" + suffix
	actorDave := "act_ent1587_d_" + suffix
	actorBob := "act_ent1587_b_" + suffix
	actorDaveAgent := "act_ent1587_da_" + suffix
	actorBobAgent := "act_ent1587_ba_" + suffix
	daveAgentID := "agent_ent1587_d_" + suffix
	bobAgentID := "agent_ent1587_b_" + suffix
	compDave := "comp_ent1587_d_" + suffix
	compBob := "comp_ent1587_b_" + suffix
	memOwner := "mem_ent1587_o_" + suffix
	memDave := "mem_ent1587_d_" + suffix
	memBob := "mem_ent1587_b_" + suffix
	sessDave := "sess_ent1587_d_" + suffix
	sessBob := "sess_ent1587_b_" + suffix
	daveEmail := "dave1587_" + suffix + "@example.com"
	bobEmail := "bob1587_" + suffix + "@example.com"

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM enterprise_audit_events WHERE org_id = $1`, []any{orgID}},
			{`DELETE FROM enterprise_member_invitations WHERE org_id = $1`, []any{orgID}},
			{`DELETE FROM agent_run_tokens WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM local_computers WHERE owner_tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM auth_sessions WHERE id IN ($1, $2)`, []any{sessDave, sessBob}},
			{`DELETE FROM enterprise_memberships WHERE org_id = $1`, []any{orgID}},
			{`DELETE FROM enterprise_organizations WHERE id = $1`, []any{orgID}},
			{`DELETE FROM actors WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id IN ($1, $2, $3)`, []any{accOwner, accDave, accBob}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	daveSessHash := sha256.Sum256([]byte("dave-sess-" + suffix))
	bobSessHash := sha256.Sum256([]byte("bob-sess-" + suffix))
	bobCredHash := sha256.Sum256([]byte("bob-cred-" + suffix))
	bobInviteHash := sha256.Sum256([]byte("bob-invite-" + suffix))

	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash'), ($3, $4, 'hash'), ($5, $6, 'hash')`,
			[]any{accOwner, "owner1587_" + suffix + "@example.com", accDave, daveEmail, accBob, bobEmail},
		},
		{
			`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
				($1, $4, 'human', 'Owner', $2, NULL),
				($3, $4, 'human', 'Dave', $5, NULL),
				($6, $4, 'human', 'Bob', $7, NULL),
				($8, $4, 'agent', 'Dave Bot', NULL, $9),
				($10, $4, 'agent', 'Bob Bot', NULL, $11)`,
			[]any{actorOwner, accOwner, actorDave, tenantID, accDave, actorBob, accBob, actorDaveAgent, "db1587_" + suffix, actorBobAgent, "bb1587_" + suffix},
		},
		{
			`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES ($1, $2, $3, 'Org 1587', 'active')`,
			[]any{orgID, tenantID, "orgent1587-" + suffix},
		},
		{
			`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
				($1, $4, $5, $6, $7, 'owner', 'active', true),
				($2, $4, $5, $8, $9, 'member', 'active', true),
				($3, $4, $5, $10, $11, 'member', 'active', true)`,
			[]any{memOwner, memDave, memBob, orgID, tenantID, accOwner, actorOwner, accDave, actorDave, accBob, actorBob},
		},
		{
			`INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES
				($1, 'Dave Mac', 'online', $3, $4, now()),
				($2, 'Bob Mac', 'online', $3, $5, now())`,
			[]any{compDave, compBob, tenantID, actorDave, actorBob},
		},
		{
			`INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
			) VALUES
				($1, $3, $4, 'active', 'Dave Bot', 'test-model', $5, $6, 'codex', 'grant_d'),
				($2, $3, $7, 'active', 'Bob Bot', 'test-model', $5, $8, 'codex', 'grant_b')`,
			[]any{actorDaveAgent, actorBobAgent, tenantID, daveAgentID, actorOwner, compDave, bobAgentID, compBob},
		},
		{
			`INSERT INTO agent_access_credentials(id, token_hash, tenant_id, agent_actor_id, agent_management_id, label, expires_at)
			 VALUES ($1, $2, $3, $4, $5, 'bob-cred', now() + interval '1 hour')`,
			[]any{"cred_ent1587_" + suffix, bobCredHash[:], tenantID, actorBobAgent, bobAgentID},
		},
		{
			`INSERT INTO agent_run_tokens(jti, tenant_id, agent_actor_id, agent_management_id, run_id, context_kind, context_id, assignment_revision, expires_at) VALUES
				($1, $3, $4, $5, 'run_d', 'room', 'room_d', 1, now() + interval '15 minutes'),
				($2, $3, $6, $7, 'run_b', 'room', 'room_b', 1, now() + interval '15 minutes')`,
			[]any{"run_token_d_" + suffix, "run_token_b_" + suffix, tenantID, actorDaveAgent, daveAgentID, actorBobAgent, bobAgentID},
		},
		{
			`INSERT INTO auth_sessions(id, account_id, token_hash, expires_at) VALUES
				($1, $2, $3, now() + interval '1 hour'),
				($4, $5, $6, now() + interval '1 hour')`,
			[]any{sessDave, accDave, daveSessHash[:], sessBob, accBob, bobSessHash[:]},
		},
		{
			`INSERT INTO enterprise_member_invitations(id, org_id, tenant_id, email, role, token_hash, status, invited_by_account_id, expires_at)
			 VALUES ($1, $2, $3, $4, 'member', $5, 'pending', $6, now() + interval '24 hours')`,
			[]any{"inv_ent1587_" + suffix, orgID, tenantID, bobEmail, bobInviteHash[:], accOwner},
		},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL %q: %v", stmt.sql, err)
		}
	}

	repo := NewPostgresRepository(pool)

	// 1. Suspend Dave with active auth_session + local_computer agent_run_token.
	var suspendedHashes [][]byte
	updatedDave, err := repo.UpdateMembershipTx(ctx, UpdateMembershipTxParams{
		OrgID:                     orgID,
		TenantID:                  tenantID,
		MemberID:                  memDave,
		Role:                      RoleMember,
		Status:                    MemberStatusSuspended,
		SeatOccupied:              true,
		RevokedSessionTokenHashes: &suspendedHashes,
	})
	if err != nil {
		t.Fatalf("UpdateMembershipTx suspend Dave failed (regression #1587?): %v", err)
	}
	if updatedDave.Status != MemberStatusSuspended {
		t.Fatalf("Dave status = %q, want suspended", updatedDave.Status)
	}
	if len(suspendedHashes) != 1 {
		t.Fatalf("suspended session hashes = %d, want 1", len(suspendedHashes))
	}
	var daveReason string
	if err := pool.QueryRow(ctx, `SELECT revoked_reason FROM auth_sessions WHERE id = $1`, sessDave).Scan(&daveReason); err != nil {
		t.Fatalf("query Dave auth_sessions: %v", err)
	}
	if daveReason != "admin_revoked" {
		t.Fatalf("Dave auth_sessions.revoked_reason = %q, want admin_revoked", daveReason)
	}
	var daveRunRevoked bool
	if err := pool.QueryRow(ctx, `SELECT revoked_at IS NOT NULL FROM agent_run_tokens WHERE jti = $1`, "run_token_d_"+suffix).Scan(&daveRunRevoked); err != nil {
		t.Fatalf("query Dave agent_run_tokens: %v", err)
	}
	if !daveRunRevoked {
		t.Fatal("expected Dave computer-owned agent_run_token to be revoked upon suspension")
	}

	// 2. Offboard Bob with active session, local_computer, agent credential/run token, and pending invite.
	res, err := repo.OffboardMemberTx(ctx, OffboardMemberTxParams{
		OrgID:          orgID,
		TenantID:       tenantID,
		MemberID:       memBob,
		ActorAccountID: accOwner,
		Reason:         "departed",
		Audit: AppendAuditInput{
			OrgID:      orgID,
			TenantID:   tenantID,
			Category:   "rbac",
			Action:     "member.offboarded",
			Outcome:    "success",
			Severity:   "high",
			TargetType: "enterprise_membership",
			TargetID:   memBob,
		},
	})
	if err != nil {
		t.Fatalf("OffboardMemberTx Bob failed (regression #1587?): %v", err)
	}
	if res.Member.Status != MemberStatusOffboarded || res.RevokedSessionsCount != 1 || res.InvalidatedComputersCount != 1 {
		t.Fatalf("unexpected OffboardResult: %+v", res)
	}
	var bobRegStatus string
	if err := pool.QueryRow(ctx, `SELECT status FROM agent_registrations WHERE actor_id = $1`, actorBobAgent).Scan(&bobRegStatus); err != nil {
		t.Fatalf("query Bob agent_registrations: %v", err)
	}
	if bobRegStatus != "revoked" {
		t.Fatalf("Bob agent_registrations.status = %q, want revoked", bobRegStatus)
	}

	// 3. Stale pending invite was revoked and cannot be accepted to self-reinstate Bob.
	if _, err := repo.AcceptInvitationTx(ctx, AcceptInvitationTxParams{
		TokenHash:   bobInviteHash[:],
		DisplayName: "Bob Rejoin",
	}); !errors.Is(err, ErrInvalidInviteToken) {
		t.Fatalf("AcceptInvitationTx stale invite after offboard = %v, want ErrInvalidInviteToken", err)
	}
}
