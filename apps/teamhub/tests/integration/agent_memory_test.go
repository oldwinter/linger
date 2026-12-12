package integration_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAgentMemoryScopePublication(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, business, _ := newAgentCLIIdentity(t)
	ctx := t.Context()
	service := agentruntimestate.New(env.pool)
	endpoint := "/v0/agent-runtime/agents/" + business.AgentID + "/memory"
	document := map[string]any{"revision": 0, "summary": "Orchard", "memory": "release alpha", "sessions": map[string]any{}, "cursors": map[string]any{}}
	code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusOK {
		t.Fatalf("initial publish: %d %s", code, body)
	}
	var published struct {
		Revision int    `json:"revision"`
		Memory   string `json:"memory"`
	}
	decode(t, body, &published)
	if published.Revision != 1 || published.Memory != "release alpha" {
		t.Fatalf("unexpected publication: %+v", published)
	}
	code, _, _ = taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusConflict {
		t.Fatalf("stale memory publish allowed: %d", code)
	}
	document["revision"] = 1
	document["memory"] = "release beta"
	code, _, _ = taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusOK {
		t.Fatalf("next publish: %d", code)
	}
	value, err := service.ReadMemory(ctx, business.AgentID)
	if err != nil || json.Unmarshal(value, &published) != nil || published.Revision != 2 || published.Memory != "release beta" {
		t.Fatalf("persisted Memory: %s %v", value, err)
	}
	if _, err := service.ReadMemory(ctx, "different-agent"); !errors.Is(err, agentruntimestate.ErrNotFound) {
		t.Fatalf("cross-Agent read: %v", err)
	}
}

func TestAgentMemoryReadUsesRevisionColumn(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, business, _ := newAgentCLIIdentity(t)
	ctx := t.Context()
	service := agentruntimestate.New(env.pool)
	endpoint := "/v0/agent-runtime/agents/" + business.AgentID + "/memory"
	document := map[string]any{"revision": 0, "summary": "Orchard", "memory": "release alpha", "sessions": map[string]any{}, "cursors": map[string]any{}}
	code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusOK {
		t.Fatalf("initial publish: %d %s", code, body)
	}
	// The revision column can move ahead of document.revision.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_memories SET revision = revision + 1 WHERE agent_id=$1`, business.AgentID); err != nil {
		t.Fatalf("bump revision column: %v", err)
	}
	value, err := service.ReadMemory(ctx, business.AgentID)
	if err != nil {
		t.Fatalf("read memory: %v", err)
	}
	var read struct {
		Revision int64 `json:"revision"`
	}
	if err := json.Unmarshal(value, &read); err != nil || read.Revision != 2 {
		t.Fatalf("read revision must follow the column (want 2): %s %v", value, err)
	}
	document["revision"] = read.Revision
	document["memory"] = "release beta"
	code, _, body = taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusOK {
		t.Fatalf("commit with read revision: %d %s", code, body)
	}
	var column, documentRevision int64
	if err := env.pool.QueryRow(ctx, `SELECT revision, (document->>'revision')::bigint FROM agent_memories WHERE agent_id=$1`, business.AgentID).Scan(&column, &documentRevision); err != nil {
		t.Fatalf("read stored revisions: %v", err)
	}
	if column != 3 || documentRevision != 3 {
		t.Fatalf("stored revisions after commit: column=%d document=%d, want 3/3", column, documentRevision)
	}
	document["revision"] = 1
	code, _, _ = taskWorkerJSONRequest(t, env, http.MethodPost, endpoint, teamHubInternalToken, document, nil)
	if code != http.StatusConflict {
		t.Fatalf("stale memory revision allowed: %d", code)
	}
}

func TestWave2SchemaIndexesAndAgentMemoryDBSizeCaps(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, business, _ := newAgentCLIIdentity(t)
	ctx := t.Context()

	// Verify all Wave-2 hot-path PostgreSQL indexes exist.
	for _, idxName := range []string{
		"needs_you_inbox_snoozes_herdr_terminal_idx",
		"webhook_deliveries_dedupe_lookup_idx",
		"webhook_deliveries_rate_limit_idx",
		"proactive_pending_wakes_webhook_endpoint_idx",
		"agent_memory_revisions_agent_revision_idx",
		"agent_memory_journal_entries_work_item_idx",
	} {
		var exists bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1)`, idxName).Scan(&exists); err != nil {
			t.Fatalf("query pg_indexes for %s: %v", idxName, err)
		}
		if !exists {
			t.Errorf("expected Wave-2 index %q to exist in public schema", idxName)
		}
	}

	// Verify DB-level CHECK constraints enforce JSON object structure and 200KB / 8KB byte caps
	// even if a caller invokes CommitMemory directly bypassing HTTP validation.
	service := agentruntimestate.New(env.pool)
	nonObjectDoc := json.RawMessage(`["not","an","object"]`)
	if _, err := service.CommitMemory(ctx, business.AgentID, 0, nonObjectDoc); err == nil {
		t.Fatal("expected CommitMemory to reject non-object JSON payload at DB boundary")
	}

	oversizedMemory, _ := json.Marshal(map[string]any{
		"revision": 0,
		"summary":  "ok",
		"memory":   strings.Repeat("a", 200001),
		"sessions": map[string]any{},
		"cursors":  map[string]any{},
	})
	if _, err := service.CommitMemory(ctx, business.AgentID, 0, oversizedMemory); err == nil {
		t.Fatal("expected CommitMemory to reject >200KB memory payload at DB boundary")
	}

	oversizedSummary, _ := json.Marshal(map[string]any{
		"revision": 0,
		"summary":  strings.Repeat("s", 8001),
		"memory":   "ok",
		"sessions": map[string]any{},
		"cursors":  map[string]any{},
	})
	if _, err := service.CommitMemory(ctx, business.AgentID, 0, oversizedSummary); err == nil {
		t.Fatal("expected CommitMemory to reject >8KB summary payload at DB boundary")
	}

	validDoc, _ := json.Marshal(map[string]any{
		"revision": 0,
		"summary":  strings.Repeat("s", 8000),
		"memory":   strings.Repeat("a", 200000),
		"sessions": map[string]any{},
		"cursors":  map[string]any{},
	})
	if _, err := service.CommitMemory(ctx, business.AgentID, 0, validDoc); err != nil {
		t.Fatalf("expected exact-limit 200KB/8KB memory commit to succeed, got %v", err)
	}
}

func TestAgentMemorySalvageJournalsRetiredLedgerAndUnifiedForget(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, business, _ := newAgentCLIIdentity(t)
	ctx := t.Context()
	service := agentruntimestate.New(env.pool)

	// 1. Verify CommitMemory atomically persists Stage-0 salvaged journals + 14-day
	//    retired_entries and projects both back on ReadMemory.
	now := time.Now().UTC()
	sum := sha256.Sum256([]byte("pr 412 commit 9f8a2b1 ci green"))
	fp := hex.EncodeToString(sum[:])
	salvageDoc, _ := json.Marshal(map[string]any{
		"revision":        0,
		"summary":         "Agent index",
		"memory":          "## Preferences\n\n- Keep durable preference\n- Old staging password policy: rotate weekly\n",
		"sessions":        map[string]any{},
		"cursors":         map[string]any{},
		"revision_source": "salvage",
		"salvaged_journals": []map[string]any{
			{
				"month_key":   "2026-12",
				"entry_line":  "- 2026-12-10 PR #412 commit 9f8a2b1 CI green",
				"occurred_at": now.Format(time.RFC3339),
			},
		},
		"retired_entries": []map[string]any{
			{
				"normalized_text": "- 2026-12-10 PR #412 commit 9f8a2b1 CI green",
				"fingerprint":     fp,
				"reason":          "salvaged",
				"retired_at":      now.Format(time.RFC3339),
				"expires_at":      now.Add(14 * 24 * time.Hour).Format(time.RFC3339),
			},
		},
	})
	if _, err := service.CommitMemory(ctx, business.AgentID, 0, salvageDoc); err != nil {
		t.Fatalf("CommitMemory with salvage/retired failed: %v", err)
	}

	readRaw, err := service.ReadMemory(ctx, business.AgentID)
	if err != nil {
		t.Fatalf("ReadMemory after salvage failed: %v", err)
	}
	var projected struct {
		Revision       int               `json:"revision"`
		Memory         string            `json:"memory"`
		Journals       map[string]string `json:"journals"`
		RetiredEntries []struct {
			Fingerprint string `json:"fingerprint"`
			Reason      string `json:"reason"`
		} `json:"retired_entries"`
	}
	if err := json.Unmarshal(readRaw, &projected); err != nil {
		t.Fatalf("decode ReadMemory: %v", err)
	}
	if projected.Revision != 1 {
		t.Fatalf("expected revision 1, got %d", projected.Revision)
	}
	if !strings.Contains(projected.Journals["2026-12"], "PR #412 commit 9f8a2b1 CI green") {
		t.Fatalf("expected salvaged journal projected under 2026-12, got %#v", projected.Journals)
	}
	if len(projected.RetiredEntries) != 1 || projected.RetiredEntries[0].Fingerprint != fp {
		t.Fatalf("expected 1 projected retired entry matching %s, got %#v", fp, projected.RetiredEntries)
	}

	// 2. Seed L1 user_memory_revisions, L3 tracking_items + session_facts, and
	//    verify unified atomic ForgetMemory removes matches across all layers and
	//    records 14-day anti-resurrection guards + explicit forget revision.
	var tenantID, ownerActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT tenant_id, created_by_actor_id
		FROM public.agent_registrations
		WHERE agent_management_id = $1`, business.AgentID).Scan(&tenantID, &ownerActorID); err != nil {
		t.Fatalf("resolve agent owner: %v", err)
	}
	userSections := `{"profile":[{"text":"Uses old staging password policy","date":"2026-12-01"},{"text":"Alice Chen","date":"2026-12-01"}],"career":[],"interests":[],"communication_and_working_style":[],"milestones":[]}`
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO public.user_memory_revisions (
			tenant_id, owner_actor_id, version, sections, markdown, source, change_note, evidence
		) VALUES ($1, $2, 1, $3::jsonb, '# Memory', 'profile', 'seed', '[]'::jsonb)`,
		tenantID, ownerActorID, userSections); err != nil {
		t.Fatalf("seed user_memory_revisions: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO memory_index.tracking_items (
			id, tenant_id, owner_actor_id, kind, content, source_ref, source_timezone
		) VALUES ('ti_0123456789abcdef0123456789abcdef', $1, $2, 'todo', 'Review old staging password policy', 'room:test', 'UTC')`,
		tenantID, ownerActorID); err != nil {
		t.Fatalf("seed tracking_items: %v", err)
	}

	res, err := service.ForgetMemory(ctx, agentruntimestate.ForgetMemoryInput{
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		CallerActorID: ownerActorID,
		Fact:          "old staging password policy",
		Scope:         httpapi.MemoryForgetScopeAll,
		Reason:        "Superseded by SSO",
	})
	if err != nil {
		t.Fatalf("ForgetMemory failed: %v", err)
	}
	if !res.UserMemory.Updated || res.UserMemory.RemovedCount != 1 {
		t.Fatalf("expected L1 user memory removal, got %+v", res.UserMemory)
	}
	if res.AgentMemory.AgentsUpdated != 1 || res.AgentMemory.RemovedCount != 1 || res.AgentMemory.RetiredRecorded < 1 {
		t.Fatalf("expected L2 agent memory removal + retired guard, got %+v", res.AgentMemory)
	}
	if res.Knowledge.TrackingItemsRemoved != 1 {
		t.Fatalf("expected L3 tracking item removal, got %+v", res.Knowledge)
	}

	// Verify L2 memory no longer contains the forgotten line and preserves unrelated lines.
	afterRaw, err := service.ReadMemory(ctx, business.AgentID)
	if err != nil {
		t.Fatalf("ReadMemory after forget failed: %v", err)
	}
	if strings.Contains(string(afterRaw), "rotate weekly") {
		t.Fatalf("expected forgotten line absent from agent memory: %s", afterRaw)
	}
	if !strings.Contains(string(afterRaw), "Keep durable preference") {
		t.Fatalf("expected unrelated durable preference preserved: %s", afterRaw)
	}

	// Verify explicit 'forget' revision source was audited in agent_memory_revisions.
	var latestRevSource string
	if err := env.pool.QueryRow(ctx, `
		SELECT source FROM public.agent_memory_revisions
		WHERE agent_id = $1 ORDER BY revision DESC LIMIT 1`, business.AgentID).Scan(&latestRevSource); err != nil {
		t.Fatalf("read latest agent memory revision: %v", err)
	}
	if latestRevSource != "forget" {
		t.Fatalf("expected latest revision source 'forget', got %q", latestRevSource)
	}
}
