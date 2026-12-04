package integration_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/retention"
)

func TestAgentTemplatesEditableMemoryUndoRetentionAndDeterministicJournal(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, business, roomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)

	// Seed a Human in another Tenant to verify strict cross-Tenant isolation.
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO accounts(id,email,password_hash) VALUES('account_carol_tpl','carol-tpl@example.com',$1)`,
		lowCostIntegrationPasswordHash("carol-tpl@example.com", bobPassword)); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES('actor_other_carol_tpl','tenant_other','human','carol','account_carol_tpl')`); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carol := env.login("carol-tpl@example.com", bobPassword)

	// 1. Built-in Agent Template Catalog (Public API + filtering + cross-Tenant isolation).
	status, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agent-templates", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list agent templates = %d %s", status, body)
	}
	var tplResp struct {
		Items []struct {
			ID                 string   `json:"id"`
			Name               string   `json:"name"`
			Category           string   `json:"category"`
			Prompt             string   `json:"prompt"`
			RecommendedSkills  []string `json:"recommended_skills"`
			RequiredConnectors []string `json:"required_connectors"`
			ReportFirstRules   []string `json:"report_first_rules"`
			PresetSchedules    []struct {
				ID      string `json:"id"`
				Enabled bool   `json:"enabled"`
			} `json:"preset_schedules"`
		} `json:"items"`
	}
	decode(t, body, &tplResp)
	if len(tplResp.Items) < 16 || len(tplResp.Items) > 24 {
		t.Fatalf("template count = %d, want 16..24", len(tplResp.Items))
	}
	for _, tpl := range tplResp.Items {
		for _, schedule := range tpl.PresetSchedules {
			if schedule.Enabled {
				t.Fatalf("template %s schedule %s enabled=true, want false", tpl.ID, schedule.ID)
			}
		}
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agent-templates?category=personal&q=feishu", nil, "")
	if status != http.StatusOK {
		t.Fatalf("filter agent templates = %d %s", status, body)
	}
	decode(t, body, &tplResp)
	if len(tplResp.Items) != 1 || tplResp.Items[0].ID != "feishu-office-assistant" {
		t.Fatalf("filtered templates = %+v", tplResp.Items)
	}

	status, _, _ = env.request(carol, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agent-templates", nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("cross-tenant template list = %d, want 404", status)
	}

	// Agent API template listing works from a Meta Room Context.
	caller := agentCommandCaller{t: t, env: env, token: business.AccessToken}.in("room", roomID)
	status, body = caller.post("agents/templates", map[string]any{"category": "coding"})
	if status != http.StatusOK {
		t.Fatalf("agent API templates = %d %s", status, body)
	}
	decode(t, body, &tplResp)
	if len(tplResp.Items) < 4 {
		t.Fatalf("agent API coding templates = %d, want >= 4", len(tplResp.Items))
	}

	// 2. Editable Agent Memory + Optimistic Concurrency + Tenant/Sponsor Isolation.
	var agentActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT actor_id FROM agent_registrations WHERE agent_management_id = $1`, business.AgentID).Scan(&agentActorID); err != nil {
		t.Fatalf("resolve agent actor_id: %v", err)
	}
	memPath := "/v0/tenants/" + acmeTenant + "/agents/" + agentActorID + "/memory"
	historyPath := memPath + "/history"
	undoPath := memPath + "/undo"

	// Non-sponsor in same Tenant is forbidden (403); cross-Tenant Human gets 404.
	if status, _, _ = env.request(bob, http.MethodGet, memPath, nil, ""); status != http.StatusForbidden {
		t.Fatalf("non-sponsor memory GET = %d, want 403", status)
	}
	if status, _, _ = env.request(bob, http.MethodPut, memPath, map[string]any{"expected_revision": 0, "memory": "hacked"}, ""); status != http.StatusForbidden {
		t.Fatalf("non-sponsor memory PUT = %d, want 403", status)
	}
	if status, _, _ = env.request(carol, http.MethodGet, memPath, nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant memory GET = %d, want 404", status)
	}
	if status, _, _ = env.request(carol, http.MethodGet, historyPath, nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant memory history = %d, want 404", status)
	}

	// Sponsor reads initial empty memory.
	status, _, body = env.request(alice, http.MethodGet, memPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("sponsor memory GET = %d %s", status, body)
	}
	var state struct {
		AgentActorID  string `json:"agent_actor_id"`
		Revision      int    `json:"revision"`
		Summary       string `json:"summary"`
		Memory        string `json:"memory"`
		JournalMonths []struct {
			Month      string `json:"month"`
			Markdown   string `json:"markdown"`
			EntryCount int    `json:"entry_count"`
		} `json:"journal_months"`
	}
	decode(t, body, &state)
	if state.Revision != 0 || state.Memory != "" || state.AgentActorID != agentActorID {
		t.Fatalf("initial memory state = %+v", state)
	}

	// Edit #1 (rev 0 -> 1).
	v1Memory := "## Rules\n\n- Keep PRs focused.\n- Legacy note.\n"
	status, _, body = env.request(alice, http.MethodPut, memPath, map[string]any{
		"expected_revision": 0,
		"memory":            v1Memory,
		"summary":           "Rules v1",
		"note":              "Initial working rules",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("memory edit #1 = %d %s", status, body)
	}
	var updateResp struct {
		State struct {
			Revision int    `json:"revision"`
			Summary  string `json:"summary"`
			Memory   string `json:"memory"`
		} `json:"state"`
		RevisionEntry struct {
			ID           string `json:"id"`
			Revision     int    `json:"revision"`
			Source       string `json:"source"`
			AddedLines   int    `json:"added_lines"`
			RemovedLines int    `json:"removed_lines"`
		} `json:"revision_entry"`
	}
	decode(t, body, &updateResp)
	if updateResp.State.Revision != 1 || updateResp.RevisionEntry.Source != "human_edit" || updateResp.RevisionEntry.AddedLines < 2 {
		t.Fatalf("update #1 = %+v", updateResp)
	}

	// Stale revision rejected with 409 conflict.
	status, _, _ = env.request(alice, http.MethodPut, memPath, map[string]any{
		"expected_revision": 0,
		"memory":            "stale overwrite",
	}, "")
	if status != http.StatusConflict {
		t.Fatalf("stale memory edit = %d, want 409", status)
	}

	// Edit #2 (rev 1 -> 2): remove "- Legacy note." and add "- Temp preference."
	v2Memory := "## Rules\n\n- Keep PRs focused.\n- Temp preference.\n"
	status, _, body = env.request(alice, http.MethodPut, memPath, map[string]any{
		"expected_revision": 1,
		"memory":            v2Memory,
		"note":              "Replace legacy note",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("memory edit #2 = %d %s", status, body)
	}
	decode(t, body, &updateResp)
	rev2ID := updateResp.RevisionEntry.ID

	// Edit #3 (rev 2 -> 3): add "- Ship only when CI is green."
	v3Memory := "## Rules\n\n- Keep PRs focused.\n- Temp preference.\n- Ship only when CI is green.\n"
	status, _, body = env.request(alice, http.MethodPut, memPath, map[string]any{
		"expected_revision": 2,
		"memory":            v3Memory,
		"note":              "Add CI gate rule",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("memory edit #3 = %d %s", status, body)
	}

	// Insert an expired (>90 days) revision row and verify history excludes it and retention deletes it.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_memory_revisions(id, agent_id, revision, source, note, before_memory, after_memory, created_at)
		VALUES('amrev_expired_91d', $1, 1, 'human_edit', 'Old expired', '', 'old', clock_timestamp() - interval '91 days')`,
		business.AgentID,
	); err != nil {
		t.Fatalf("insert expired revision: %v", err)
	}
	status, _, body = env.request(alice, http.MethodGet, historyPath+"?limit=2", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list history page 1 = %d %s", status, body)
	}
	var histResp struct {
		Items []struct {
			ID       string `json:"id"`
			Revision int    `json:"revision"`
			Source   string `json:"source"`
		} `json:"items"`
		NextCursor string `json:"next_cursor"`
		HasMore    bool   `json:"has_more"`
	}
	decode(t, body, &histResp)
	if len(histResp.Items) != 2 || !histResp.HasMore || histResp.NextCursor == "" {
		t.Fatalf("history page 1 = %+v", histResp)
	}
	status, _, body = env.request(alice, http.MethodGet, historyPath+"?limit=10&cursor="+histResp.NextCursor, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list history page 2 = %d %s", status, body)
	}
	decode(t, body, &histResp)
	for _, item := range histResp.Items {
		if item.ID == "amrev_expired_91d" {
			t.Fatalf("expired 91-day revision leaked into history")
		}
	}
	if err := retention.Sweep(t.Context(), env.pool, retention.Core); err != nil {
		t.Fatalf("retention sweep: %v", err)
	}
	if count := countRows(t, env, `SELECT count(*) FROM agent_memory_revisions WHERE id='amrev_expired_91d'`); count != 0 {
		t.Fatalf("expired revision count after retention sweep = %d, want 0", count)
	}

	// 3. Conflict-aware Undo of rev2 while preserving rev3's newer line!
	if status, _, _ = env.request(alice, http.MethodPost, undoPath, map[string]any{
		"expected_revision": 2,
		"revision_id":       rev2ID,
	}, ""); status != http.StatusConflict {
		t.Fatalf("stale undo = %d, want 409", status)
	}
	status, _, body = env.request(alice, http.MethodPost, undoPath, map[string]any{
		"expected_revision": 3,
		"revision_id":       rev2ID,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("conflict-aware undo = %d %s", status, body)
	}
	var undoResp struct {
		State struct {
			Revision int    `json:"revision"`
			Memory   string `json:"memory"`
		} `json:"state"`
		RevisionEntry struct {
			Source                 string `json:"source"`
			RestoredFromRevisionID string `json:"restored_from_revision_id"`
		} `json:"revision_entry"`
		SkippedConflicts []string `json:"skipped_conflicts"`
	}
	decode(t, body, &undoResp)
	if undoResp.State.Revision != 4 || undoResp.RevisionEntry.Source != "undo" || undoResp.RevisionEntry.RestoredFromRevisionID != rev2ID {
		t.Fatalf("undo response = %+v", undoResp)
	}
	if !strings.Contains(undoResp.State.Memory, "- Legacy note.") {
		t.Fatalf("expected undo to restore '- Legacy note.', got:\n%s", undoResp.State.Memory)
	}
	if strings.Contains(undoResp.State.Memory, "- Temp preference.") {
		t.Fatalf("expected undo to remove '- Temp preference.', got:\n%s", undoResp.State.Memory)
	}
	if !strings.Contains(undoResp.State.Memory, "- Ship only when CI is green.") {
		t.Fatalf("expected undo to preserve newer rev3 line, got:\n%s", undoResp.State.Memory)
	}

	// 4. Deterministic zero-LLM journal/YYYY-MM.md on WorkItem resolution (and idempotency).
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Ship Agent memory undo UI",
		"origin_room_id":     roomID,
		"assignee_actor_ids": []string{agentActorID},
		"external_links": []map[string]any{
			{"kind": "pr", "label": "PR #255", "url": "https://github.com/oldwinter/linger/pull/255"},
		},
	}, "create-journal-wi")
	if status != http.StatusCreated {
		t.Fatalf("create work item = %d %s", status, body)
	}
	var wi struct {
		ID      string `json:"id"`
		Number  int64  `json:"number"`
		Version int64  `json:"version"`
	}
	decode(t, body, &wi)

	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+wi.ID+"/transitions", map[string]any{
		"expected_version": wi.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "resolve-journal-wi-1")
	if status != http.StatusOK {
		t.Fatalf("resolve work item = %d %s", status, body)
	}
	decode(t, body, &wi)

	// Reopen and re-resolve the same Work Item to verify strict idempotency (no duplicate journal lines).
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+wi.ID+"/transitions", map[string]any{
		"expected_version": wi.Version,
		"state":            "open",
	}, "reopen-journal-wi")
	if status != http.StatusOK {
		t.Fatalf("reopen work item = %d %s", status, body)
	}
	decode(t, body, &wi)
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+wi.ID+"/transitions", map[string]any{
		"expected_version": wi.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "resolve-journal-wi-2")
	if status != http.StatusOK {
		t.Fatalf("re-resolve work item = %d %s", status, body)
	}

	status, _, body = env.request(alice, http.MethodGet, memPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("read memory with journal = %d %s", status, body)
	}
	decode(t, body, &state)
	if len(state.JournalMonths) != 1 || state.JournalMonths[0].EntryCount != 1 {
		t.Fatalf("expected 1 deterministic journal month with 1 entry, got %+v", state.JournalMonths)
	}
	if !strings.Contains(state.JournalMonths[0].Markdown, "Ship Agent memory undo UI") ||
		!strings.Contains(state.JournalMonths[0].Markdown, "PR #255") {
		t.Fatalf("journal markdown missing work item summary:\n%s", state.JournalMonths[0].Markdown)
	}

	// Verify internal Runtime ReadMemory also carries journals for agent-memory/journal/YYYY-MM.md projection.
	rawRuntimeDoc, err := agentruntimestate.New(env.pool).ReadMemory(t.Context(), business.AgentID)
	if err != nil {
		t.Fatalf("ReadMemory = %v", err)
	}
	var runtimeDoc struct {
		Journals map[string]string `json:"journals"`
	}
	if err := json.Unmarshal(rawRuntimeDoc, &runtimeDoc); err != nil {
		t.Fatalf("unmarshal runtime doc: %v", err)
	}
	monthKey := state.JournalMonths[0].Month
	if !strings.Contains(runtimeDoc.Journals[monthKey], "Ship Agent memory undo UI") {
		t.Fatalf("runtime memory journals[%q] = %q", monthKey, runtimeDoc.Journals[monthKey])
	}
}
