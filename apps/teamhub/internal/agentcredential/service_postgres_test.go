package agentcredential

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestAuthenticateAndRevalidateEnterpriseMembershipPostgres1587(t *testing.T) {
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
	tenantID := "ten_ac1587_" + suffix
	orgID := "org_ac1587_" + suffix
	accOwner := "acc_ac1587_o_" + suffix
	accMember := "acc_ac1587_m_" + suffix
	actorOwner := "act_ac1587_o_" + suffix
	actorMember := "act_ac1587_m_" + suffix
	actorAgent := "act_ac1587_a_" + suffix
	agentID := "agent_ac1587_" + suffix
	computerID := "comp_ac1587_" + suffix
	memberID := "mem_ac1587_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM agent_run_tokens WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM local_computers WHERE owner_tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM enterprise_memberships WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM enterprise_organizations WHERE id = $1`, []any{orgID}},
			{`DELETE FROM actors WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id IN ($1, $2)`, []any{accOwner, accMember}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash'), ($3, $4, 'hash')`,
			[]any{accOwner, "owner1587_" + suffix + "@example.com", accMember, "member1587_" + suffix + "@example.com"},
		},
		{
			`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
				($1, $4, 'human', 'Owner', $2, NULL),
				($3, $4, 'human', 'Member', $5, NULL),
				($6, $4, 'agent', 'Member Agent', NULL, $7)`,
			[]any{actorOwner, accOwner, actorMember, tenantID, accMember, actorAgent, "ag1587_" + suffix},
		},
		{
			`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES ($1, $2, $3, 'Org 1587', 'active')`,
			[]any{orgID, tenantID, "org1587-" + suffix},
		},
		{
			`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
				($1, $2, $3, $4, $5, 'member', 'active', true)`,
			[]any{memberID, orgID, tenantID, accMember, actorMember},
		},
		{
			`INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES
				($1, 'Member Laptop', 'online', $2, $3, now())`,
			[]any{computerID, tenantID, actorMember},
		},
		{
			`INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
			) VALUES ($1, $2, $3, 'active', 'Instructions', 'test-model', $4, $5, 'codex', 'grant_1')`,
			[]any{actorAgent, tenantID, agentID, actorOwner, computerID},
		},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL %q: %v", stmt.sql, err)
		}
	}

	svc := NewWithSigningKey(pool, []byte("test-signing-key-1587-32-bytes!!"))
	issued, err := svc.IssueManagedFor(ctx, agentID, "test-1587", time.Hour)
	if err != nil {
		t.Fatalf("IssueManagedFor: %v", err)
	}

	principal, err := svc.Authenticate(ctx, issued.AccessToken)
	if err != nil {
		t.Fatalf("Authenticate active member computer agent failed (regression #1587?): %v", err)
	}
	if principal.AgentID != agentID {
		t.Fatalf("principal.AgentID = %q, want %q", principal.AgentID, agentID)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("pool.Begin: %v", err)
	}
	if err := RevalidateInTx(ctx, tx, principal); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("RevalidateInTx active member failed: %v", err)
	}
	_ = tx.Rollback(ctx)

	// Suspending the computer owner's enterprise membership must immediately deny Authenticate & RevalidateInTx.
	if _, err := pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'suspended' WHERE id = $1`, memberID); err != nil {
		t.Fatalf("suspend membership: %v", err)
	}
	if _, err := svc.Authenticate(ctx, issued.AccessToken); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Authenticate after member suspend = %v, want ErrInvalid", err)
	}
	tx2, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("pool.Begin: %v", err)
	}
	if err := RevalidateInTx(ctx, tx2, principal); !errors.Is(err, ErrInvalid) {
		_ = tx2.Rollback(ctx)
		t.Fatalf("RevalidateInTx after member suspend = %v, want ErrInvalid", err)
	}
	_ = tx2.Rollback(ctx)
}
