package lookaround_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestListOpenSuggestionsForHumanIsolationReadOnlyAndOrderingPostgres(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("labatch_%d", time.Now().UnixNano())
	tenantA := "ten_a_" + suffix
	tenantB := "ten_b_" + suffix
	accAlice := "acc_alice_" + suffix
	accBob := "acc_bob_" + suffix
	accOther := "acc_other_" + suffix
	actorAlice := "actor_alice_" + suffix
	actorBob := "actor_bob_" + suffix
	actorOther := "actor_other_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM agent_suggestions WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM agent_look_around_configs WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM agent_registrations WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM actors WHERE tenant_id IN ($1, $2)`, tenantA, tenantB)
		_, _ = pool.Exec(cleanCtx, `DELETE FROM accounts WHERE id IN ($1, $2, $3)`, accAlice, accBob, accOther)
	})

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, sql)
		}
	}

	now := time.Now().UTC().Truncate(time.Second)

	// 1. Seed accounts and human actors in tenantA (Alice, Bob) and tenantB (Other).
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES
		($1, $1 || '@example.com', 'x'),
		($2, $2 || '@example.com', 'x'),
		($3, $3 || '@example.com', 'x')`,
		accAlice, accBob, accOther)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES
		($1, $4, 'human', 'Alice', $6),
		($2, $4, 'human', 'Bob', $7),
		($3, $5, 'human', 'Other', $8)`,
		actorAlice, actorBob, actorOther, tenantA, tenantB, accAlice, accBob, accOther)

	seedAgent := func(
		id, tenant, displayName, handle, status, agentType, visibility, createdBy string,
		representedHuman, artifactOwner *string,
	) {
		t.Helper()
		mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $4)`,
			id, tenant, displayName, handle)
		mustExec(`INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, agent_type, visibility_scope,
			represented_human_actor_id, user_artifact_owner_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, $4, 'batch test', 'test-model', $5, $6, $7, $8, $9, 'comp_la', 'codex', 'grant_la')`,
			id, tenant, "mgmt_"+id, status, createdBy, agentType, visibility, representedHuman, artifactOwner)
	}

	seedSuggestion := func(
		id, tenant, agentID, title, priority, status string,
		snoozedUntil *time.Time,
		updatedAt time.Time,
	) {
		t.Helper()
		mustExec(`INSERT INTO agent_suggestions (
			id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
			dedupe_key, status, snoozed_until, created_at, updated_at
		) VALUES ($1, $2, $3, $4, 'summary', '', 'general', $5, $6, $7, $8, $9, $9)`,
			id, tenant, agentID, title, priority, "dk_"+id, status, snoozedUntil, updatedAt)
	}

	// 2. Seed authorization matrix agents in tenantA plus a cross-tenant agent in tenantB.
	agentAlicePrivate := "ag_alice_priv_" + suffix
	agentAliceArtifact := "ag_alice_art_" + suffix
	agentAliceAM := "ag_alice_am_" + suffix
	agentWorkspace := "ag_ws_" + suffix
	agentBobPrivate := "ag_bob_priv_" + suffix
	agentBobAM := "ag_bob_am_" + suffix
	agentAliceRevoked := "ag_alice_rev_" + suffix
	agentOtherTenant := "ag_tenb_ws_" + suffix

	seedAgent(agentAlicePrivate, tenantA, "Alice Private", "alice-priv", "active", "general", "sponsor", actorAlice, nil, nil)
	seedAgent(agentAliceArtifact, tenantA, "Alice Artifact Owner", "alice-art", "active", "general", "sponsor", actorBob, nil, &actorAlice)
	seedAgent(agentAliceAM, tenantA, "Alice AnotherMe", "alice-am", "active", "anotherme", "sponsor", actorAlice, &actorAlice, &actorAlice)
	seedAgent(agentWorkspace, tenantA, "Shared Workspace Bot", "ws-bot", "active", "general", "workspace", actorBob, nil, nil)
	seedAgent(agentBobPrivate, tenantA, "Bob Private", "bob-priv", "active", "general", "sponsor", actorBob, nil, nil)
	seedAgent(agentBobAM, tenantA, "Bob AnotherMe", "bob-am", "active", "anotherme", "sponsor", actorBob, &actorBob, &actorBob)
	seedAgent(agentAliceRevoked, tenantA, "Alice Revoked", "alice-rev", "revoked", "general", "sponsor", actorAlice, nil, nil)
	seedAgent(agentOtherTenant, tenantB, "Other Tenant Bot", "other-ws", "active", "general", "workspace", actorOther, nil, nil)

	// 3. Seed suggestions covering every visibility/status branch.
	pastSnooze := now.Add(-10 * time.Minute)
	futureSnooze := now.Add(2 * time.Hour)

	suggAlicePrivateOpen := "sugg_alice_priv_open_" + suffix
	suggAliceArtifactOpen := "sugg_alice_art_open_" + suffix
	suggAliceAMExpiredSnooze := "sugg_alice_am_due_" + suffix
	suggAliceAMFutureSnooze := "sugg_alice_am_future_" + suffix
	suggWorkspaceOpen := "sugg_ws_open_" + suffix
	suggWorkspaceDismissed := "sugg_ws_dismissed_" + suffix
	suggWorkspacePromoted := "sugg_ws_promoted_" + suffix
	suggBobPrivateOpen := "sugg_bob_priv_open_" + suffix
	suggBobAMOpen := "sugg_bob_am_open_" + suffix
	suggAliceRevokedOpen := "sugg_alice_rev_open_" + suffix
	suggOtherTenantOpen := "sugg_tenb_open_" + suffix

	seedSuggestion(suggAlicePrivateOpen, tenantA, agentAlicePrivate, "ALICE_PRIVATE_OPEN", "high", "open", nil, now.Add(-5*time.Minute))
	seedSuggestion(suggAliceArtifactOpen, tenantA, agentAliceArtifact, "ALICE_ARTIFACT_OPEN", "medium", "open", nil, now.Add(-6*time.Minute))
	seedSuggestion(suggAliceAMExpiredSnooze, tenantA, agentAliceAM, "ALICE_AM_DUE_SNOOZE", "high", "snoozed", &pastSnooze, now.Add(-2*time.Minute))
	seedSuggestion(suggAliceAMFutureSnooze, tenantA, agentAliceAM, "ALICE_AM_FUTURE_SNOOZE", "urgent", "snoozed", &futureSnooze, now.Add(-1*time.Minute))
	seedSuggestion(suggWorkspaceOpen, tenantA, agentWorkspace, "WORKSPACE_OPEN", "medium", "open", nil, now.Add(-3*time.Minute))
	seedSuggestion(suggWorkspaceDismissed, tenantA, agentWorkspace, "WORKSPACE_DISMISSED", "urgent", "dismissed", nil, now)
	seedSuggestion(suggWorkspacePromoted, tenantA, agentWorkspace, "WORKSPACE_PROMOTED", "urgent", "promoted", nil, now)
	seedSuggestion(suggBobPrivateOpen, tenantA, agentBobPrivate, "BOB_PRIVATE_SECRET", "urgent", "open", nil, now)
	seedSuggestion(suggBobAMOpen, tenantA, agentBobAM, "BOB_AM_SECRET", "urgent", "open", nil, now)
	seedSuggestion(suggAliceRevokedOpen, tenantA, agentAliceRevoked, "ALICE_REVOKED_OPEN", "urgent", "open", nil, now)
	seedSuggestion(suggOtherTenantOpen, tenantB, agentOtherTenant, "OTHER_TENANT_SECRET", "urgent", "open", nil, now)

	// 4. Seed 35 extra active workspace agents (>30) with low-priority items on #1..#34
	//    and an urgent item on #35 to prove global ordering works beyond the legacy 30-agent cap.
	var agent35UrgentID string
	for i := 1; i <= 35; i++ {
		agID := fmt.Sprintf("ag_bulk_%02d_%s", i, suffix)
		seedAgent(agID, tenantA, fmt.Sprintf("Bulk Agent %02d", i), fmt.Sprintf("bulk-%02d", i), "active", "general", "workspace", actorAlice, nil, nil)
		prio := "low"
		if i == 35 {
			prio = "urgent"
		}
		suggID := fmt.Sprintf("sugg_bulk_%02d_%s", i, suffix)
		if i == 35 {
			agent35UrgentID = suggID
		}
		seedSuggestion(suggID, tenantA, agID, fmt.Sprintf("BULK_%02d", i), prio, "open", nil, now.Add(-time.Duration(40-i)*time.Minute))
	}

	svc := lookaround.New(pool, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.SetClock(func() time.Time { return now })

	// Verify Alice's batch result.
	aliceItems, err := svc.ListOpenSuggestionsForHuman(ctx, accAlice, tenantA, 16)
	if err != nil {
		t.Fatalf("ListOpenSuggestionsForHuman(Alice): %v", err)
	}
	if len(aliceItems) != 16 {
		t.Fatalf("Alice len(items) = %d, want 16 (clamped by limit)", len(aliceItems))
	}

	// Top items must respect global priority + recency across >30 agents:
	// [0] agent 35 urgent
	// [1] Alice AnotherMe expired snoozed (high, updated -2m)
	// [2] Alice Private open (high, updated -5m)
	// [3] Workspace open (medium, updated -3m)
	// [4] Alice Artifact Owner open (medium, updated -6m)
	wantTopIDs := []string{
		agent35UrgentID,
		suggAliceAMExpiredSnooze,
		suggAlicePrivateOpen,
		suggWorkspaceOpen,
		suggAliceArtifactOpen,
	}
	for i, wantID := range wantTopIDs {
		if aliceItems[i].Suggestion.Id != wantID {
			t.Fatalf("aliceItems[%d].Id = %q, want %q", i, aliceItems[i].Suggestion.Id, wantID)
		}
	}
	if aliceItems[0].AgentDisplayName != "Bulk Agent 35" {
		t.Fatalf("aliceItems[0].AgentDisplayName = %q, want Bulk Agent 35", aliceItems[0].AgentDisplayName)
	}
	// Expired snoozed row is returned as status="open" with SnoozedUntil == nil.
	if aliceItems[1].Suggestion.Status != httpapi.LookAroundSuggestionStatusOpen || aliceItems[1].Suggestion.SnoozedUntil != nil {
		t.Fatalf("expired snoozed item = (status=%q, snoozed_until=%v), want (open, nil)",
			aliceItems[1].Suggestion.Status, aliceItems[1].Suggestion.SnoozedUntil)
	}

	// Verify the GET query is strictly read-only: the expired snoozed row in PostgreSQL was NOT mutated.
	var rawStatus string
	var rawSnoozedUntil *time.Time
	if err := pool.QueryRow(ctx, `SELECT status, snoozed_until FROM agent_suggestions WHERE id = $1`, suggAliceAMExpiredSnooze).Scan(&rawStatus, &rawSnoozedUntil); err != nil {
		t.Fatalf("inspect snoozed row after read: %v", err)
	}
	if rawStatus != "snoozed" || rawSnoozedUntil == nil {
		t.Fatalf("read-only batch query mutated snoozed row: status=%q snoozed_until=%v", rawStatus, rawSnoozedUntil)
	}

	// Verify Alice NEVER sees Bob's private/AnotherMe, revoked, dismissed, promoted, future snoozed, or cross-tenant items.
	aliceFull, err := svc.ListOpenSuggestionsForHuman(ctx, accAlice, tenantA, 100)
	if err != nil {
		t.Fatalf("ListOpenSuggestionsForHuman(Alice, 100): %v", err)
	}
	forbiddenForAlice := map[string]bool{
		suggBobPrivateOpen:      true,
		suggBobAMOpen:           true,
		suggAliceRevokedOpen:    true,
		suggWorkspaceDismissed:  true,
		suggWorkspacePromoted:   true,
		suggAliceAMFutureSnooze: true,
		suggOtherTenantOpen:     true,
	}
	for _, item := range aliceFull {
		if forbiddenForAlice[item.Suggestion.Id] {
			t.Fatalf("Alice batch query leaked forbidden suggestion %q (%s)", item.Suggestion.Id, item.Suggestion.Title)
		}
	}

	// Verify Bob sees his own private/AnotherMe + workspace agents, and NEVER sees Alice's private/AnotherMe items.
	bobItems, err := svc.ListOpenSuggestionsForHuman(ctx, accBob, tenantA, 100)
	if err != nil {
		t.Fatalf("ListOpenSuggestionsForHuman(Bob, 100): %v", err)
	}
	bobSeen := make(map[string]bool, len(bobItems))
	for _, item := range bobItems {
		bobSeen[item.Suggestion.Id] = true
		if item.Suggestion.Id == suggAlicePrivateOpen || item.Suggestion.Id == suggAliceAMExpiredSnooze {
			t.Fatalf("Bob batch query leaked Alice private suggestion %q", item.Suggestion.Id)
		}
		if item.Suggestion.Id == suggOtherTenantOpen {
			t.Fatalf("Bob batch query leaked cross-tenant suggestion %q", item.Suggestion.Id)
		}
	}
	for _, wantForBob := range []string{suggBobPrivateOpen, suggBobAMOpen, suggWorkspaceOpen, agent35UrgentID} {
		if !bobSeen[wantForBob] {
			t.Fatalf("Bob missing authorized suggestion %q", wantForBob)
		}
	}
}
