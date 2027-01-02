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

func TestRevalidatePrincipalInTxRunTokenHydrationAndTamperRejection(t *testing.T) {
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
	tenantID := "ten_rtrev_" + suffix
	accOwner := "acc_rtrev_" + suffix
	actorOwner := "act_rtrev_o_" + suffix
	actorAgent := "act_rtrev_a_" + suffix
	agentID := "agent_rtrev_" + suffix
	roomID := "room_rtrev_" + suffix
	ctxKey := "ctx_rtrev_" + suffix
	runID := "run_rtrev_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM agent_run_tokens WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_local_runs WHERE run_id = $1`, []any{runID}},
			{`DELETE FROM agent_execution_contexts WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM room_members WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM rooms WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM actors WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id = $1`, []any{accOwner}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
			[]any{accOwner, "rtrev_" + suffix + "@example.com"}},
		{`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
			($1, $2, 'human', 'Owner', $3, NULL),
			($4, $2, 'agent', 'Agent', NULL, $5)`,
			[]any{actorOwner, tenantID, accOwner, actorAgent, "ag_rtrev_" + suffix}},
		{`INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Instructions', 'test-model', $4, 'comp_1', 'codex', 'grant_1')`,
			[]any{actorAgent, tenantID, agentID, actorOwner}},
		{`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Room', $3)`,
			[]any{roomID, tenantID, actorOwner}},
		{`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES
			($1, $2, $3, 'owner', $3),
			($1, $2, $4, 'member', $3)`,
			[]any{roomID, tenantID, actorOwner, actorAgent}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL %q: %v", stmt.sql, err)
		}
	}
	var membershipEpochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id = $1 AND actor_id = $2`,
		roomID, actorAgent).Scan(&membershipEpochID); err != nil {
		t.Fatalf("membership_epoch_id: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO agent_execution_contexts(
		context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
		target_residency, room_id, membership_epoch_id, room_kind
	) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, $6, 'collaboration')`,
		ctxKey, tenantID, actorAgent, agentID, roomID, membershipEpochID); err != nil {
		t.Fatalf("insert execution context: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO agent_local_runs(
		run_id, context_key, status, started_at, policy_mode, external_taint
	) VALUES ($1, $2, 'running', clock_timestamp(), 'read_only_sweep', '{"tainted":true,"asker_display_name":"Eve"}'::jsonb)`,
		runID, ctxKey); err != nil {
		t.Fatalf("insert local run: %v", err)
	}

	svc := NewWithSigningKey(pool, []byte("test-signing-key-rtrev-32-bytes!"))
	issued, err := svc.IssueRunToken(ctx, IssueRunTokenInput{
		AgentID:     agentID,
		RunID:       runID,
		ContextKind: ContextKindRoom,
		ContextID:   roomID,
		PolicyMode:  PolicyModeReadOnlySweep,
	})
	if err != nil {
		t.Fatalf("IssueRunToken: %v", err)
	}
	authed, err := svc.Authenticate(ctx, issued.AccessToken)
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}

	// 1. Bare principal without RunToken struct hydrates authoritative policy_mode and external_taint from DB.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("pool.Begin: %v", err)
	}
	bare := Principal{
		CredentialID: issued.JTI,
		TenantID:     tenantID,
		AgentActorID: actorAgent,
		AgentID:      agentID,
	}
	hydrated, err := RevalidatePrincipalInTx(ctx, tx, bare)
	_ = tx.Rollback(ctx)
	if err != nil {
		t.Fatalf("RevalidatePrincipalInTx(bare): %v", err)
	}
	if hydrated.RunToken == nil || !hydrated.IsReadOnlySweep() || !hydrated.IsExternalNonOwner() ||
		hydrated.RunToken.ContextKind != ContextKindRoom || hydrated.RunToken.ContextID != roomID {
		t.Fatalf("hydrated principal=%+v runToken=%+v", hydrated, hydrated.RunToken)
	}

	// 2. Tampering in-memory RunToken claims fails closed with ErrInvalid.
	for name, mutate := range map[string]func(*RunTokenClaims){
		"downgraded policy mode":  func(c *RunTokenClaims) { c.PolicyMode = PolicyModeDefault },
		"stripped external taint": func(c *RunTokenClaims) { c.ExternalNonOwner = false },
		"changed context id":      func(c *RunTokenClaims) { c.ContextID = "room_other" },
		"changed run id":          func(c *RunTokenClaims) { c.RunID = "run_other" },
		"expired exp claim":       func(c *RunTokenClaims) { c.EXP = time.Now().UTC().Add(-time.Minute).Unix() },
	} {
		t.Run(name, func(t *testing.T) {
			tampered := authed
			claimsCopy := *authed.RunToken
			mutate(&claimsCopy)
			tampered.RunToken = &claimsCopy
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			_, err = RevalidatePrincipalInTx(ctx, tx, tampered)
			_ = tx.Rollback(ctx)
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("RevalidatePrincipalInTx(%s) err=%v, want ErrInvalid", name, err)
			}
		})
	}
}

func TestAuthenticateAndRevalidateAuditorForbiddenAndRoleHydrationPostgres(t *testing.T) {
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
	tenantID := "ten_ac3539_" + suffix
	orgID := "org_ac3539_" + suffix
	accOwner := "acc_ac3539_o_" + suffix
	accMember := "acc_ac3539_m_" + suffix
	accAuditor := "acc_ac3539_u_" + suffix
	actorOwner := "act_ac3539_o_" + suffix
	actorMember := "act_ac3539_m_" + suffix
	actorAuditor := "act_ac3539_u_" + suffix
	agentMemberActor := "act_ac3539_am_" + suffix
	agentMemberID := "agent_ac3539_m_" + suffix
	agentAuditorActor := "act_ac3539_au_" + suffix
	agentAuditorID := "agent_ac3539_u_" + suffix
	agentCompAuditorActor := "act_ac3539_acu_" + suffix
	agentCompAuditorID := "agent_ac3539_cu_" + suffix
	ownerCompID := "comp_ac3539_o_" + suffix
	auditorCompID := "comp_ac3539_u_" + suffix
	memOwnerID := "mem_ac3539_o_" + suffix
	memMemberID := "mem_ac3539_m_" + suffix
	memAuditorID := "mem_ac3539_u_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM agent_run_tokens WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_look_around_configs WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM local_computers WHERE owner_tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM enterprise_memberships WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM enterprise_organizations WHERE id = $1`, []any{orgID}},
			{`DELETE FROM actors WHERE tenant_id = $1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id IN ($1, $2, $3)`, []any{accOwner, accMember, accAuditor}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO accounts(id, email, password_hash) VALUES
				($1, $2, 'hash'),
				($3, $4, 'hash'),
				($5, $6, 'hash')`,
			[]any{
				accOwner, "owner3539_" + suffix + "@example.com",
				accMember, "member3539_" + suffix + "@example.com",
				accAuditor, "auditor3539_" + suffix + "@example.com",
			},
		},
		{
			`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
				($1, $4, 'human', 'Owner', $2, NULL),
				($3, $4, 'human', 'Member', $5, NULL),
				($6, $4, 'human', 'Auditor', $7, NULL),
				($8, $4, 'agent', 'Member AnotherMe', NULL, $9),
				($10, $4, 'agent', 'Auditor AnotherMe', NULL, $11),
				($12, $4, 'agent', 'Auditor Hosted Agent', NULL, $13)`,
			[]any{
				actorOwner, accOwner,
				actorMember, tenantID, accMember,
				actorAuditor, accAuditor,
				agentMemberActor, "agm3539_" + suffix,
				agentAuditorActor, "agu3539_" + suffix,
				agentCompAuditorActor, "agcu3539_" + suffix,
			},
		},
		{
			`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES ($1, $2, $3, 'Org 3539', 'active')`,
			[]any{orgID, tenantID, "org3539-" + suffix},
		},
		{
			`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
				($1, $2, $3, $4, $5, 'owner', 'active', true),
				($6, $2, $3, $7, $8, 'member', 'active', true),
				($9, $2, $3, $10, $11, 'auditor', 'active', true)`,
			[]any{
				memOwnerID, orgID, tenantID, accOwner, actorOwner,
				memMemberID, accMember, actorMember,
				memAuditorID, accAuditor, actorAuditor,
			},
		},
		{
			`INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES
				($1, 'Owner Laptop', 'online', $2, $3, now()),
				($4, 'Auditor Laptop', 'online', $2, $5, now())`,
			[]any{ownerCompID, tenantID, actorOwner, auditorCompID, actorAuditor},
		},
		// Member's AnotherMe created by owner on owner's computer must still resolve to 'member' (least privilege), never 'owner'.
		{
			`INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_type, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
				computer_id, local_runtime_type, workspace_grant_id, assignment_revision
			) VALUES ($1, $2, 'anotherme', $3, 'active', 'Instructions', 'test-model', $4, $5, $5, $6, 'codex', 'grant_1', 1)`,
			[]any{agentMemberActor, tenantID, agentMemberID, actorOwner, actorMember, ownerCompID},
		},
		// Auditor's AnotherMe created by owner on owner's computer must resolve to 'auditor' and fail closed with ErrAuditorForbidden.
		{
			`INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_type, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
				computer_id, local_runtime_type, workspace_grant_id, assignment_revision
			) VALUES ($1, $2, 'anotherme', $3, 'active', 'Instructions', 'test-model', $4, $5, $5, $6, 'codex', 'grant_1', 1)`,
			[]any{agentAuditorActor, tenantID, agentAuditorID, actorOwner, actorAuditor, ownerCompID},
		},
		// Owner-created general agent hosted on auditor's computer must also resolve to 'auditor'.
		{
			`INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_type, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id, assignment_revision
			) VALUES ($1, $2, 'general', $3, 'active', 'Instructions', 'test-model', $4, $5, 'codex', 'grant_1', 1)`,
			[]any{agentCompAuditorActor, tenantID, agentCompAuditorID, actorOwner, auditorCompID},
		},
		{
			`INSERT INTO agent_look_around_configs(agent_actor_id, tenant_id, enabled, last_status) VALUES
				($1, $2, true, 'running')`,
			[]any{agentAuditorActor, tenantID},
		},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL %q: %v", stmt.sql, err)
		}
	}

	svc := NewWithSigningKey(pool, []byte("test-signing-key-3539-32-bytes!!"))

	memberIssued, err := svc.IssueManagedFor(ctx, agentMemberID, "member-3539", time.Hour)
	if err != nil {
		t.Fatalf("IssueManagedFor(member): %v", err)
	}
	auditorIssued, err := svc.IssueManagedFor(ctx, agentAuditorID, "auditor-3539", time.Hour)
	if err != nil {
		t.Fatalf("IssueManagedFor(auditor): %v", err)
	}
	compAuditorIssued, err := svc.IssueManagedFor(ctx, agentCompAuditorID, "comp-auditor-3539", time.Hour)
	if err != nil {
		t.Fatalf("IssueManagedFor(comp-auditor): %v", err)
	}
	auditorRun, err := svc.IssueRunToken(ctx, IssueRunTokenInput{
		AgentID:     agentAuditorID,
		RunID:       "run_aud_3539_" + suffix,
		ContextKind: ContextKindLookAround,
		ContextID:   "sweep_aud_3539",
		PolicyMode:  PolicyModeReadOnlySweep,
		TTL:         time.Hour,
	})
	if err != nil {
		t.Fatalf("IssueRunToken(auditor): %v", err)
	}

	// 1. Member agent resolves least-privileged 'member' role (not owner creator).
	memberP, err := svc.Authenticate(ctx, memberIssued.AccessToken)
	if err != nil {
		t.Fatalf("Authenticate(member): %v", err)
	}
	if memberP.EnterpriseRole != "member" || memberP.EnterpriseOrgID != orgID || memberP.EnterpriseAccountID != accMember {
		t.Fatalf("member principal enterprise metadata = (%q, %q, %q), want (member, %q, %q)",
			memberP.EnterpriseRole, memberP.EnterpriseOrgID, memberP.EnterpriseAccountID, orgID, accMember)
	}

	// 2. Auditor th_agent_*, th_run_*, and auditor-computer-hosted tokens all fail closed with ErrAuditorForbidden (wrapping ErrForbidden) while hydrating auditor metadata.
	for name, tok := range map[string]string{
		"auditor_durable":  auditorIssued.AccessToken,
		"auditor_run":      auditorRun.AccessToken,
		"auditor_computer": compAuditorIssued.AccessToken,
	} {
		p, authErr := svc.Authenticate(ctx, tok)
		if !errors.Is(authErr, ErrAuditorForbidden) || !errors.Is(authErr, ErrForbidden) {
			t.Fatalf("%s Authenticate err = %v, want ErrAuditorForbidden/ErrForbidden", name, authErr)
		}
		if p.EnterpriseRole != "auditor" || p.EnterpriseOrgID != orgID || p.EnterpriseAccountID != accAuditor {
			t.Fatalf("%s hydrated auditor principal = (%q, %q, %q), want (auditor, %q, %q)",
				name, p.EnterpriseRole, p.EnterpriseOrgID, p.EnterpriseAccountID, orgID, accAuditor)
		}
	}

	// 3. RevalidateInTx rejects mid-flight demotion from member to auditor.
	if _, err := pool.Exec(ctx, `UPDATE enterprise_memberships SET role = 'auditor' WHERE id = $1`, memMemberID); err != nil {
		t.Fatalf("demote member to auditor: %v", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("pool.Begin: %v", err)
	}
	revErr := RevalidateInTx(ctx, tx, memberP)
	_ = tx.Rollback(ctx)
	if !errors.Is(revErr, ErrAuditorForbidden) || !errors.Is(revErr, ErrForbidden) {
		t.Fatalf("RevalidateInTx after demotion to auditor err = %v, want ErrAuditorForbidden", revErr)
	}
}
