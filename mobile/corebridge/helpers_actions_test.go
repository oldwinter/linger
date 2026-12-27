package corebridge

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func dispatchHelpersRaw(t *testing.T, rt *Runtime, actionType string, payload any) ActionResponse {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload for %s: %v", actionType, err)
		}
		rawPayload = b
	}
	reqBytes, err := json.Marshal(ActionRequest{
		V:       SchemaVersion,
		ID:      "req_" + actionType,
		Type:    actionType,
		Payload: rawPayload,
	})
	if err != nil {
		t.Fatalf("marshal request for %s: %v", actionType, err)
	}
	respBytes, _ := rt.Dispatch(reqBytes)
	var resp ActionResponse
	if err := json.Unmarshal(respBytes, &resp); err != nil {
		t.Fatalf("unmarshal response for %s: %v (%s)", actionType, err, string(respBytes))
	}
	return resp
}

func decodeActionData[T any](t *testing.T, resp ActionResponse) T {
	t.Helper()
	if !resp.OK {
		t.Fatalf("expected OK response, got code=%s message=%s", resp.Code, resp.Message)
	}
	b, err := json.Marshal(resp.Data)
	if err != nil {
		t.Fatalf("re-marshal response data: %v", err)
	}
	var out T
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("decode response data into %T: %v (%s)", out, err, string(b))
	}
	return out
}

func newHelpersTestRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	f.SeedAllFixtures()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		Platform: "android",
	})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		f.Close()
		t.Fatal(err)
	}
	if err := rt.store.ConfigurePreviewHost(t.Context(), f.URL, f.ValidToken, "", true); err != nil {
		_ = rt.Stop()
		f.Close()
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	t.Cleanup(func() {
		_ = rt.Stop()
		f.Close()
	})
	return rt, f
}

func TestHelpersRecommendAndSnapshotScope(t *testing.T) {
	t.Parallel()
	rt, _ := newHelpersTestRuntime(t)

	// Snapshot "helpers" scope returns real projected helpers without fake/demo fixtures.
	snapReq, _ := json.Marshal(SnapshotRequest{V: SchemaVersion, Scopes: []string{"helpers"}})
	snapBytes, err := rt.Snapshot(snapReq)
	if err != nil {
		t.Fatalf("Snapshot helpers: %v", err)
	}
	var snapResp SnapshotResponse
	if err := json.Unmarshal(snapBytes, &snapResp); err != nil || !snapResp.OK {
		t.Fatalf("unexpected snapshot response: %+v err=%v", snapResp, err)
	}
	if _, ok := snapResp.Data["helpers"]; !ok {
		t.Fatalf("missing helpers key in snapshot response: %+v", snapResp.Data)
	}

	// Local recommendation without network round trip + manual override.
	rec := decodeActionData[helpers.Recommendation](t, dispatchHelpersRaw(t, rt, "helpers.recommend", map[string]any{
		"input": "Remind me every morning to review bills",
	}))
	if rec.RecommendedKind != helpers.KindOngoing {
		t.Fatalf("expected ongoing recommendation, got %+v", rec)
	}

	overridden := decodeActionData[helpers.Recommendation](t, dispatchHelpersRaw(t, rt, "helpers.recommend", map[string]any{
		"input":         "Remind me every morning to review bills",
		"kind_override": "reference",
	}))
	if overridden.RecommendedKind != helpers.KindReference || !overridden.ManualOverride {
		t.Fatalf("expected overridden reference kind, got %+v", overridden)
	}
	if overridden.FollowUpKey != "helpers.followup.reference" {
		t.Fatalf("expected reference follow-up key, got %q", overridden.FollowUpKey)
	}
}

func TestHelpersLifecycleCreateReminderHandoffArchiveRestoreDelete(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	var (
		mu              sync.Mutex
		createdAgents   = map[string]api.TenantAgent{}
		createdRoutines = map[string]api.Routine{}
		createdRooms    = map[string]api.Room{}
		deletedMembers  []string
		deletedAgents   []string
		routineDisabled []string
		handoffMessages []string
		agentSeq        int
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		path := r.URL.Path

		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(path, "/agents"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			agentSeq++
			id := "agt_hlp_" + string(rune('a'+agentSeq))
			ag := api.TenantAgent{
				Actor: api.Actor{
					ID:          id,
					Kind:        "agent",
					DisplayName: body["name"].(string),
				},
				Description:           body["description"].(string),
				Instructions:          body["instructions"].(string),
				ConfigurationRevision: 1,
				CreatedAt:             time.Now().UTC(),
				UpdatedAt:             time.Now().UTC(),
			}
			createdAgents[id] = ag
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ag)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(path, "/agents"):
			mu.Lock()
			items := make([]api.TenantAgent, 0, len(createdAgents))
			for _, ag := range createdAgents {
				items = append(items, ag)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return

		case r.Method == http.MethodPatch && strings.Contains(path, "/agents/"):
			parts := strings.Split(path, "/")
			id := parts[len(parts)-1]
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			ag := createdAgents[id]
			if name, ok := body["name"].(string); ok && name != "" {
				ag.Actor.DisplayName = name
			}
			if desc, ok := body["description"].(string); ok {
				ag.Description = desc
			}
			if instr, ok := body["instructions"].(string); ok {
				ag.Instructions = instr
			}
			ag.ConfigurationRevision++
			ag.UpdatedAt = time.Now().UTC()
			createdAgents[id] = ag
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ag)
			return

		case r.Method == http.MethodDelete && strings.Contains(path, "/agents/"):
			parts := strings.Split(path, "/")
			id := parts[len(parts)-1]
			mu.Lock()
			deletedAgents = append(deletedAgents, id)
			delete(createdAgents, id)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/direct-rooms"):
			var body struct {
				PeerActorID string `json:"peer_actor_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			rmID := "room_dm_" + body.PeerActorID
			rm := api.Room{
				ID:       rmID,
				TenantID: f.TenantID,
				Name:     "DM " + body.PeerActorID,
				Kind:     "direct",
			}
			createdRooms[rmID] = rm
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(rm)
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/routines"):
			var body api.RoutineCreateInput
			_ = json.NewDecoder(r.Body).Decode(&body)
			enabled := body.Enabled != nil && *body.Enabled
			mu.Lock()
			rtID := "rt_" + body.Name
			rtObj := api.Routine{
				ID:          rtID,
				RoomID:      strings.Split(path, "/")[3],
				Name:        body.Name,
				Instruction: body.Instruction,
				Enabled:     enabled,
				Revision:    1,
			}
			createdRoutines[rtID] = rtObj
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(rtObj)
			return

		case r.Method == http.MethodPatch && strings.Contains(path, "/routines/"):
			parts := strings.Split(path, "/")
			rtID := parts[len(parts)-1]
			var body api.RoutineUpdateInput
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			rtObj := createdRoutines[rtID]
			if body.Enabled != nil {
				rtObj.Enabled = *body.Enabled
				if !*body.Enabled {
					routineDisabled = append(routineDisabled, rtID)
				}
			}
			rtObj.Revision++
			createdRoutines[rtID] = rtObj
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(rtObj)
			return

		case r.Method == http.MethodDelete && strings.Contains(path, "/members/"):
			mu.Lock()
			deletedMembers = append(deletedMembers, path)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/messages") && strings.Contains(path, "/room_dm_"):
			var body api.CreateMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			handoffMessages = append(handoffMessages, body.RawMessage)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:         "msg_handoff_1",
				RoomID:     strings.Split(path, "/")[3],
				RawMessage: body.RawMessage,
				CreatedAt:  time.Now().UTC(),
			})
			return
		}

		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	// 1. Creating an ongoing helper with reminder=true but reminder_confirmed=false MUST FAIL.
	unconfirmed := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":               "Weekly Bills",
		"kind":               "ongoing",
		"enable_reminder":    true,
		"reminder_confirmed": false,
	})
	if unconfirmed.OK || unconfirmed.Code != "CONFIRMATION_REQUIRED" {
		t.Fatalf("expected CONFIRMATION_REQUIRED for unconfirmed reminder, got %+v", unconfirmed)
	}

	// 2. Creating an ongoing helper with explicit reminder_confirmed=true succeeds.
	createdOngoing := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":               "Weekly Bills",
		"kind":               "ongoing",
		"description":        "Check recurring utility bills",
		"rule":               "Summarize due dates every Monday",
		"enable_reminder":    true,
		"reminder_confirmed": true,
		"reminder_cadence":   "weekly",
	}))
	if createdOngoing.Helper.Name != "Weekly Bills" {
		t.Fatalf("unexpected ongoing helper: %+v", createdOngoing.Helper)
	}

	// 3. Create a reference helper (target for opt-in handoff).
	createdRef := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":        "Home Docs",
		"kind":        "reference",
		"description": "Receipts and warranties",
	}))
	if createdRef.Helper.Name != "Home Docs" {
		t.Fatalf("unexpected reference helper: %+v", createdRef.Helper)
	}

	// 4. Create a goal helper with reused lessons ONLY (no chats/permissions).
	createdGoal := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":           "Tax Filing",
		"kind":           "goal",
		"initial_goal":   "Submit annual tax return",
		"reused_lessons": []string{"Verify employer form totals first"},
	}))
	if createdGoal.Helper.Name != "Tax Filing" {
		t.Fatalf("unexpected goal helper: %+v", createdGoal.Helper)
	}

	// Verify removeFromCollaboration is separate from archive/delete.
	remResp := dispatchHelpersRaw(t, rt, "helpers.removeFromCollaboration", map[string]any{
		"helper_id": createdGoal.Helper.ID,
		"room_id":   "room_group_collab",
	})
	if !remResp.OK {
		t.Fatalf("removeFromCollaboration failed: %+v", remResp)
	}
	mu.Lock()
	memberRemovedCount := len(deletedMembers)
	mu.Unlock()
	if memberRemovedCount != 1 {
		t.Fatalf("expected 1 collaboration removal, got %d", memberRemovedCount)
	}

	// 5. Delete requires matching confirm_name.
	badDel := dispatchHelpersRaw(t, rt, "helpers.delete", map[string]any{
		"helper_id":    createdGoal.Helper.ID,
		"confirm_name": "wrong name",
	})
	if badDel.OK || badDel.Code != "CONFIRMATION_REQUIRED" {
		t.Fatalf("expected CONFIRMATION_REQUIRED for mismatched delete confirm_name, got %+v", badDel)
	}
	goodDel := dispatchHelpersRaw(t, rt, "helpers.delete", map[string]any{
		"helper_id":    createdGoal.Helper.ID,
		"confirm_name": "Tax Filing",
	})
	if !goodDel.OK {
		t.Fatalf("expected delete to succeed with matching confirm_name, got %+v", goodDel)
	}
	mu.Lock()
	delAgentsCount := len(deletedAgents)
	mu.Unlock()
	if delAgentsCount != 1 {
		t.Fatalf("expected 1 agent deletion, got %d", delAgentsCount)
	}
}

func TestHelpersArchiveGuardsAndOfflineQuarantine(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	var archivedRemote atomic.Bool
	var messagePosts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages") && archivedRemote.Load() {
			messagePosts.Add(1)
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "room_archived",
					"message": "Room has been archived",
				},
			})
			return
		}
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	// Pick an existing projected helper from seeded fixtures.
	listDTO := decodeActionData[HelpersScopeDTO](t, dispatchHelpersRaw(t, rt, "helpers.list", nil))
	if len(listDTO.Helpers) == 0 {
		t.Fatalf("expected at least one helper from seeded fixtures")
	}
	target := listDTO.Helpers[0]

	// Archive preview returns impact cleanly.
	impact := decodeActionData[helpers.ArchiveImpact](t, dispatchHelpersRaw(t, rt, "helpers.archive.preview", map[string]any{
		"helper_id": target.ID,
	}))
	if impact.HelperID != target.ID {
		t.Fatalf("unexpected archive preview: %+v", impact)
	}

	// Offline message sent before remote archive is queued, then quarantined on reconnect,
	// and NEVER replayed on restore.
	rt.store.SetOnline(false)
	sendResp := dispatchHelpersRaw(t, rt, "helpers.sendMessage", map[string]any{
		"helper_id": target.ID,
		"text":      "Offline message queued before archive",
	})
	if !sendResp.OK {
		t.Fatalf("expected offline sendMessage to queue cleanly, got %+v", sendResp)
	}

	// Remote archives the helper's room while phone was offline.
	archivedRemote.Store(true)
	rt.store.SetOnline(true)
	_, _ = rt.store.DrainMessageOutbox(t.Context())

	// Quarantined draft appears in helpers scope and can be dismissed.
	afterDrain := decodeActionData[HelpersScopeDTO](t, dispatchHelpersRaw(t, rt, "helpers.list", nil))
	if len(afterDrain.RecoveredDrafts) != 1 {
		t.Fatalf("expected 1 recovered draft after remote archive quarantine, got %+v", afterDrain.RecoveredDrafts)
	}

	// Restore helper -> must NOT backfill missed runs, must NOT auto-enable reminders,
	// and must NOT replay the quarantined message.
	archivedRemote.Store(false)
	restoreResp := dispatchHelpersRaw(t, rt, "helpers.restore", map[string]any{
		"helper_id": target.ID,
	})
	if !restoreResp.OK {
		t.Fatalf("helpers.restore failed: %+v", restoreResp)
	}
	dataMap, _ := restoreResp.Data.(map[string]any)
	if backfill, _ := dataMap["backfill_missed_runs"].(bool); backfill {
		t.Fatalf("restore must never backfill missed runs")
	}
	if autoEnable, _ := dataMap["auto_enable_reminders"].(bool); autoEnable {
		t.Fatalf("restore must never auto-enable reminders")
	}
	postsBefore := messagePosts.Load()
	if _, err := rt.store.DrainMessageOutbox(t.Context()); err != nil {
		t.Fatalf("DrainMessageOutbox after restore: %v", err)
	}
	if messagePosts.Load() != postsBefore {
		t.Fatalf("quarantined pre-archive message replayed after restore!")
	}

	// Dismiss recovered draft cleanly.
	dismissResp := dispatchHelpersRaw(t, rt, "helpers.draft.dismiss", map[string]any{
		"draft_id": afterDrain.RecoveredDrafts[0].ID,
	})
	if !dismissResp.OK {
		t.Fatalf("helpers.draft.dismiss failed: %+v", dismissResp)
	}
	finalList := decodeActionData[HelpersScopeDTO](t, dispatchHelpersRaw(t, rt, "helpers.list", nil))
	if len(finalList.RecoveredDrafts) != 0 {
		t.Fatalf("expected 0 recovered drafts after dismiss, got %+v", finalList.RecoveredDrafts)
	}
}

func TestResolveDefaultHelperRuntimeFromComputers(t *testing.T) {
	t.Parallel()
	isDef := true
	snap := state.Snapshot{
		Computers: []api.LocalComputer{
			{
				ComputerID: "comp_offline",
				Status:     "offline",
				Runtimes:   []api.LocalComputerRuntime{{Type: "codex", Status: "ready"}},
				WorkspaceGrants: []api.LocalComputerWorkspaceGrant{
					{GrantID: "grant_off"},
				},
			},
			{
				ComputerID: "comp_online",
				Status:     "online",
				Runtimes: []api.LocalComputerRuntime{
					{
						Type:   "codex",
						Status: "ready",
						Models: []api.AgentModel{
							{ID: "codex-mini"},
							{ID: "codex-default", IsDefault: &isDef},
						},
					},
				},
				WorkspaceGrants: []api.LocalComputerWorkspaceGrant{
					{GrantID: "grant_files", Mode: "workspace-write"},
				},
			},
		},
	}
	cfg := resolveDefaultHelperRuntime(t.Context(), nil, "ten_1", snap, "", "")
	if cfg == nil || cfg.Placement == nil || cfg.Placement.ComputerID == nil || cfg.Placement.WorkspaceGrantID == nil {
		t.Fatalf("expected resolved local runtime placement, got %+v", cfg)
	}
	if cfg.Model != "codex-default" || *cfg.Placement.ComputerID != "comp_online" || *cfg.Placement.WorkspaceGrantID != "grant_files" || cfg.Placement.Type != "local" || cfg.Placement.RuntimeType != "codex" {
		t.Fatalf("unexpected resolved runtime: %+v placement=%+v", cfg, cfg.Placement)
	}
}

func TestResolveDefaultHelperRuntimePrefersAnotherMeOverModelSource(t *testing.T) {
	t.Parallel()
	isDef := true
	compLinger := "comp_linger"
	grantLinger := "grant_linger"
	effort := "xhigh"
	snap := state.Snapshot{
		ModelSource: &api.ModelSourceView{
			ComputerID: "comp_pi",
			Status: &api.ModelSourceStatus{
				Runtime:      "pi",
				RuntimeModel: "Spark-X2.6-4B",
			},
		},
		Computers: []api.LocalComputer{
			{
				ComputerID: "comp_pi",
				Status:     "online",
				Runtimes: []api.LocalComputerRuntime{
					{
						Type:   "pi",
						Status: "ready",
						Models: []api.AgentModel{
							{ID: "Spark-X2.6-4B", IsDefault: &isDef},
						},
					},
				},
				WorkspaceGrants: []api.LocalComputerWorkspaceGrant{
					{GrantID: "grant_pi", Mode: "workspace-write"},
				},
			},
		},
		Agents: []api.TenantAgent{
			{
				Actor:     api.Actor{ID: "actor_linger"},
				AgentType: "anotherme",
				Runtime: api.AgentRuntimeConfig{
					Model:           "gemini-4-neon",
					ReasoningEffort: &effort,
					Placement: &api.AgentRuntimePlacement{
						Type:             "local",
						ComputerID:       &compLinger,
						RuntimeType:      "antigravity",
						WorkspaceGrantID: &grantLinger,
					},
				},
			},
		},
	}

	inherited := resolveDefaultHelperRuntime(t.Context(), nil, "ten_1", snap, "", "")
	if inherited == nil || inherited.Placement == nil || inherited.Placement.ComputerID == nil || inherited.Placement.WorkspaceGrantID == nil {
		t.Fatalf("expected inherited Another Me runtime, got %+v", inherited)
	}
	if inherited.Placement.RuntimeType != "antigravity" || inherited.Model != "gemini-4-neon" || inherited.ReasoningEffort == nil || *inherited.ReasoningEffort != "xhigh" || *inherited.Placement.ComputerID != "comp_linger" || *inherited.Placement.WorkspaceGrantID != "grant_linger" {
		t.Fatalf("unexpected inherited runtime: %+v placement=%+v", inherited, inherited.Placement)
	}

	explicitComputer := resolveDefaultHelperRuntime(t.Context(), nil, "ten_1", snap, "comp_pi", "")
	if explicitComputer == nil || explicitComputer.Placement == nil || explicitComputer.Placement.RuntimeType != "pi" || explicitComputer.Model != "Spark-X2.6-4B" {
		t.Fatalf("expected explicit computer preference to override Another Me, got %+v", explicitComputer)
	}
}

func TestFilterGlobalRoutinesExcludesArchivedHelpers(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	archivedAgent := "agt_arch"
	activeAgent := "agt_act"
	peerArchived := true
	snap := state.Snapshot{
		Helpers: []helpers.Helper{
			{ID: archivedAgent, AgentID: archivedAgent, RoomID: "rm_arch", ArchivedAt: &now},
			{ID: activeAgent, AgentID: activeAgent, RoomID: "rm_act"},
		},
		Rooms: []api.RoomListItem{
			{ID: "rm_arch", DirectPeerArchived: &peerArchived},
			{ID: "rm_act"},
		},
	}
	routines := []api.Routine{
		{ID: "rt_arch_room", RoomID: "rm_arch", Name: "Archived direct room routine"},
		{ID: "rt_arch_mention", RoomID: "rm_shared", MentionActorID: &archivedAgent, Name: "Archived mention routine"},
		{ID: "rt_active", RoomID: "rm_act", MentionActorID: &activeAgent, Name: "Active helper routine"},
		{ID: "rt_shared", RoomID: "rm_shared", Name: "Shared room routine"},
	}
	got := filterGlobalRoutinesForActiveHelpers(snap, routines)
	if len(got) != 2 || got[0].ID != "rt_active" || got[1].ID != "rt_shared" {
		t.Fatalf("expected only active & shared routines in Global Routines, got %+v", got)
	}
}

func TestHelpersCreateEnforcesTeamHubRuntimeContractAndNeverStripsHelperFields(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	var (
		mu              sync.Mutex
		createBodies    []map[string]any
		updateBodies    []map[string]any
		rejectCreate400 bool
		rejectUpdate400 bool
		createdAgents   = map[string]api.TenantAgent{}
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		path := r.URL.Path
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(path, "/agents"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			createBodies = append(createBodies, body)
			fail400 := rejectCreate400
			mu.Unlock()

			// Enforce strict TeamHub ValidAgentRuntimeConfig contract on every request.
			rtMap, _ := body["runtime"].(map[string]any)
			plMap, _ := rtMap["placement"].(map[string]any)
			model, _ := rtMap["model"].(string)
			ptype, _ := plMap["type"].(string)
			cid, _ := plMap["computer_id"].(string)
			rtype, _ := plMap["runtime_type"].(string)
			gid, _ := plMap["workspace_grant_id"].(string)
			if fail400 || model == "" || ptype != "local" || cid == "" || rtype == "" || gid == "" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "INVALID_REQUEST",
						"message": "Agent name, instructions, and valid local runtime placement are required",
					},
				})
				return
			}
			purpose, _ := body["helper_purpose"].(string)
			rule, _ := body["helper_rule"].(string)
			dmID := "room_dm_agt_strict"
			ag := api.TenantAgent{
				Actor:                 api.Actor{ID: "agt_strict", Kind: "agent", DisplayName: body["name"].(string)},
				Description:           body["description"].(string),
				Instructions:          body["instructions"].(string),
				HelperPurpose:         &purpose,
				HelperRule:            &rule,
				DirectRoomID:          &dmID,
				ConfigurationRevision: 1,
				Runtime: api.AgentRuntimeConfig{
					Model: model,
					Placement: &api.AgentRuntimePlacement{
						Type:             ptype,
						ComputerID:       &cid,
						RuntimeType:      rtype,
						WorkspaceGrantID: &gid,
					},
				},
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			}
			mu.Lock()
			createdAgents[ag.Actor.ID] = ag
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(ag)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(path, "/agents"):
			mu.Lock()
			items := make([]api.TenantAgent, 0, len(createdAgents))
			for _, ag := range createdAgents {
				items = append(items, ag)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return

		case r.Method == http.MethodPatch && strings.Contains(path, "/agents/"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			updateBodies = append(updateBodies, body)
			fail400 := rejectUpdate400
			mu.Unlock()
			if fail400 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "INVALID_REQUEST", "message": "Invalid helper rule"},
				})
				return
			}
		}
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	// Case 1: No local computers and no valid local agent (cloud placement MUST be rejected, never silently used).
	f.Computers = nil
	f.Agents = []api.TenantAgent{{
		Actor: api.Actor{ID: "agt_cloud", Kind: "agent", DisplayName: "CloudOnly"},
		Runtime: api.AgentRuntimeConfig{
			Model:     "cloud-model",
			Placement: &api.AgentRuntimePlacement{Type: "cloud"},
		},
	}}
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	noRT := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name": "Blocked Helper",
		"kind": "goal",
	})
	if noRT.OK || noRT.Code != "RUNTIME_PLACEMENT_REQUIRED" {
		t.Fatalf("expected RUNTIME_PLACEMENT_REQUIRED when no local computer/model is configured, got %+v", noRT)
	}
	mu.Lock()
	if len(createBodies) != 0 {
		mu.Unlock()
		t.Fatalf("expected 0 POST /agents requests without local placement, got %d", len(createBodies))
	}
	mu.Unlock()

	// Case 2: Configure local computer + active ModelSource selection -> creation succeeds with exact device & model.
	f.Computers = []api.LocalComputer{{
		ComputerID:  "comp_mac_1",
		DisplayName: "Studio Mac",
		Status:      "online",
		Runtimes: []api.LocalComputerRuntime{{
			Type:   "pi",
			Status: "ready",
			Models: []api.AgentModel{{ID: "qwen3-4b:Q4_K_M", Label: "Qwen3 4B"}},
		}},
		WorkspaceGrants: []api.LocalComputerWorkspaceGrant{{
			GrantID: "grant_ws_1",
			Label:   "Primary Workspace",
			Mode:    "workspace-write",
		}},
	}}
	if err := rt.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}

	okCreate := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":        "Budget Helper",
		"kind":        "ongoing",
		"description": "Track household bills",
		"rule":        "Summarize every Monday",
	}))
	if okCreate.Helper.ID != "agt_strict" {
		t.Fatalf("unexpected created helper: %+v", okCreate.Helper)
	}
	mu.Lock()
	if len(createBodies) != 1 {
		mu.Unlock()
		t.Fatalf("expected exactly 1 POST /agents call, got %d", len(createBodies))
	}
	sentRT, _ := createBodies[0]["runtime"].(map[string]any)
	sentPL, _ := sentRT["placement"].(map[string]any)
	if sentPL["type"] != "local" || sentPL["computer_id"] != "comp_mac_1" || sentPL["runtime_type"] != "pi" || sentPL["workspace_grant_id"] != "grant_ws_1" {
		mu.Unlock()
		t.Fatalf("unexpected runtime placement sent: %+v", sentRT)
	}
	if createBodies[0]["helper_purpose"] != "ongoing_help" || createBodies[0]["helper_rule"] != "Summarize every Monday" || createBodies[0]["open_direct_room"] != true {
		mu.Unlock()
		t.Fatalf("helper fields missing from create body: %+v", createBodies[0])
	}
	// Case 3: HTTP 400 on create or update MUST NOT retry with stripped helper_* fields.
	rejectCreate400 = true
	rejectUpdate400 = true
	mu.Unlock()

	errCreate := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name": "Rejected Create",
		"kind": "goal",
		"rule": "Must keep rule",
	})
	if errCreate.OK || errCreate.Code != "INVALID_REQUEST" {
		t.Fatalf("expected INVALID_REQUEST without stripping helper fields, got %+v", errCreate)
	}
	mu.Lock()
	if len(createBodies) != 2 {
		mu.Unlock()
		t.Fatalf("400 on create must NOT retry with stripped helper fields (expected 2 total calls, got %d)", len(createBodies))
	}
	mu.Unlock()

	errUpdate := dispatchHelpersRaw(t, rt, "helpers.update", map[string]any{
		"helper_id": "agt_strict",
		"name":      "Budget Helper",
		"rule":      "Bad rule",
		"kind":      "ongoing",
	})
	if errUpdate.OK || errUpdate.Code != "INVALID_REQUEST" {
		t.Fatalf("expected INVALID_REQUEST on update without stripping helper fields, got %+v", errUpdate)
	}
	mu.Lock()
	if len(updateBodies) != 1 {
		mu.Unlock()
		t.Fatalf("400 on update must NOT retry with stripped helper fields (expected 1 call, got %d)", len(updateBodies))
	}
	if updateBodies[0]["helper_purpose"] != "ongoing_help" {
		mu.Unlock()
		t.Fatalf("expected helper_purpose on update body: %+v", updateBodies[0])
	}
	mu.Unlock()
}

func TestHelpersGoalCompleteAuthoritativePreviewSelectiveHandoffStalePartialRetryAndZeroSelection(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	now := time.Now().UTC()
	purposeGoal := "one_time_goal"
	purposeRef := "on_demand_qa"
	dmSrc := "room_dm_src"
	dmDst := "room_dm_dst"
	compID := "comp_mac_1"
	grantID := "grant_mac_1"
	f.Agents = []api.TenantAgent{
		{
			Actor:                 api.Actor{ID: "agt_src", TenantID: f.TenantID, Kind: "agent", DisplayName: "Move Planner"},
			AgentType:             "general",
			Status:                "active",
			HelperPurpose:         &purposeGoal,
			DirectRoomID:          &dmSrc,
			ConfigurationRevision: 1,
			Runtime: api.AgentRuntimeConfig{
				Model:     "qwen3-4b:Q4_K_M",
				Placement: &api.AgentRuntimePlacement{Type: "local", ComputerID: &compID, RuntimeType: "pi", WorkspaceGrantID: &grantID},
			},
			CreatedAt: now, UpdatedAt: now,
		},
		{
			Actor:                 api.Actor{ID: "agt_dst", TenantID: f.TenantID, Kind: "agent", DisplayName: "Home Reference"},
			AgentType:             "general",
			Status:                "active",
			HelperPurpose:         &purposeRef,
			DirectRoomID:          &dmDst,
			ConfigurationRevision: 1,
			Runtime: api.AgentRuntimeConfig{
				Model:     "qwen3-4b:Q4_K_M",
				Placement: &api.AgentRuntimePlacement{Type: "local", ComputerID: &compID, RuntimeType: "pi", WorkspaceGrantID: &grantID},
			},
			CreatedAt: now, UpdatedAt: now,
		},
	}
	f.WorkItems = []api.WorkItem{
		{
			ID: "wi_goal_1", TenantID: f.TenantID, Kind: "issue", State: "open", Version: 1,
			Title: "Apartment Move", Description: "Move boxes cleanly",
			Assignees: []api.WorkItemAssignment{{Actor: api.ActorRef{ID: "agt_src", DisplayName: "Move Planner"}}},
			CreatedAt: now, UpdatedAt: now,
		},
		{
			ID: "wi_goal_2", TenantID: f.TenantID, Kind: "issue", State: "open", Version: 1,
			Title: "Return Keys", Description: "Hand back old keys",
			Assignees: []api.WorkItemAssignment{{Actor: api.ActorRef{ID: "agt_src", DisplayName: "Move Planner"}}},
			CreatedAt: now, UpdatedAt: now,
		},
		{
			ID: "wi_goal_3", TenantID: f.TenantID, Kind: "issue", State: "open", Version: 1,
			Title: "Final Deposit", Description: "Verify deposit refund",
			Assignees: []api.WorkItemAssignment{{Actor: api.ActorRef{ID: "agt_src", DisplayName: "Move Planner"}}},
			CreatedAt: now, UpdatedAt: now,
		},
	}

	var (
		mu                   sync.Mutex
		failNextCommit503    bool
		corruptCommitCount   bool
		candidateNote3Active = true
		completeCalls        int
		commitCalls          int
		committedByKey       = map[string]api.HelperHandoffCommitResponse{}
		deliveredItems       []api.HelperHandoffItemInput
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		path := r.URL.Path
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(path, "/work-items"):
			mu.Lock()
			items := append([]api.WorkItem(nil), f.WorkItems...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/handoffs/preview"):
			var req api.HelperHandoffPreviewRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			cands := []api.HelperHandoffCandidate{
				{CandidateID: "work_item_1", Title: "Apartment Move", Content: "Move boxes cleanly", SourceKind: "work_item_summary", SourceRef: "wi_goal_1", SelectedByDefault: true},
			}
			// Simulate real TeamHub CompleteHelperGoal(summary != "") appending a deliverable
			// that shifts subsequent candidate indices by +1!
			if completeCalls > 0 {
				cands = append(cands, api.HelperHandoffCandidate{
					CandidateID: "deliverable_2", Title: "Goal completion summary", Content: "Finished cleanly", SourceKind: "deliverable", SelectedByDefault: true,
				})
				cands = append(cands, api.HelperHandoffCandidate{
					CandidateID: "note_3", Title: "Meter Reading Tip", Content: "Photograph utility meters before returning keys", SourceKind: "knowledge_note", SourceRef: "aks_meter", SelectedByDefault: true,
				})
			} else {
				cands = append(cands, api.HelperHandoffCandidate{
					CandidateID: "note_2", Title: "Meter Reading Tip", Content: "Photograph utility meters before returning keys", SourceKind: "knowledge_note", SourceRef: "aks_meter", SelectedByDefault: true,
				})
			}
			if candidateNote3Active {
				cands = append(cands, api.HelperHandoffCandidate{
					CandidateID: "note_3", Title: "Private Lease Code", Content: "Do not share door PIN", SourceKind: "knowledge_note", SourceRef: "aks_pin", SelectedByDefault: true,
				})
			}
			mu.Unlock()
			confirmed := req.SelectedItems
			digest := "sha256_valid_digest_0123456789abcdef0123456789abcdef0123456789ab"
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.HelperHandoffPreview{
				SourceAgentActorID: "agt_src",
				SourceAgentName:    "Move Planner",
				Mode:               req.Mode,
				TargetAgentActorID: req.TargetAgentActorID,
				CandidateItems:     cands,
				ConfirmedItems:     confirmed,
				PayloadSHA256:      digest,
			})
			return

		case r.Method == http.MethodPost && strings.Contains(path, "/goals/") && strings.HasSuffix(path, "/complete"):
			parts := strings.Split(path, "/")
			wiID := parts[len(parts)-2]
			mu.Lock()
			completeCalls++
			var resolved api.WorkItem
			for i := range f.WorkItems {
				if f.WorkItems[i].ID == wiID {
					f.WorkItems[i].State = "resolved"
					f.WorkItems[i].Version++
					resolved = f.WorkItems[i]
				}
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.HelperGoalCompleteResponse{WorkItem: resolved})
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/handoffs"):
			var req api.HelperHandoffCommitRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			idemKey := r.Header.Get("Idempotency-Key")
			mu.Lock()
			if existing, ok := committedByKey[idemKey]; ok && idemKey != "" {
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(existing)
				return
			}
			if failNextCommit503 {
				failNextCommit503 = false
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "TEMPORARILY_UNAVAILABLE", "message": "Transient handoff store error"},
				})
				return
			}
			commitCalls++
			itemsOut := req.ConfirmedItems
			if corruptCommitCount {
				corruptCommitCount = false
				itemsOut = nil
			}
			deliveredItems = append([]api.HelperHandoffItemInput(nil), itemsOut...)
			resp := api.HelperHandoffCommitResponse{
				Handoff: api.HelperHandoff{
					ID:                 "hhf_1",
					SourceAgentActorID: "agt_src",
					TargetAgentActorID: *req.TargetAgentActorID,
					Mode:               req.Mode,
					Items:              itemsOut,
				},
			}
			for i, it := range itemsOut {
				resp.CreatedKnowledgeSources = append(resp.CreatedKnowledgeSources, api.HelperKnowledgeSource{
					ID: fmt.Sprintf("aks_out_%d", i+1), Title: it.Title, Content: it.Content,
				})
			}
			if idemKey != "" {
				committedByKey[idemKey] = resp
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(resp)
			return
		}
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	// 1. Authoritative preview returns server candidate_ids and forces Selected=false on all of them.
	prev := decodeActionData[helpers.CompletionHandoffPreview](t, dispatchHelpersRaw(t, rt, "helpers.goal.completePreview", map[string]any{
		"helper_id": "agt_src",
		"goal_id":   "wi_goal_1",
	}))
	if prev.PreviewSource != "server" || prev.PreviewToken == "" || len(prev.Items) != 3 {
		t.Fatalf("expected 3 authoritative server candidates with preview token, got %+v", prev)
	}
	if prev.Items[0].ID != "work_item_1" || prev.Items[1].ID != "note_2" || prev.Items[2].ID != "note_3" {
		t.Fatalf("expected server candidate IDs, got %+v", prev.Items)
	}
	for _, it := range prev.Items {
		if it.Selected {
			t.Fatalf("candidate %q must default unchecked even when server selected_by_default=true", it.ID)
		}
	}

	// 2. Stale/expired candidate ID aborts BEFORE completing goal (never silently hands off 0 items!).
	staleIDResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_expired_99"},
	})
	if staleIDResp.OK || staleIDResp.Code != "HANDOFF_PREVIEW_STALE" {
		t.Fatalf("expected HANDOFF_PREVIEW_STALE for unknown candidate ID, got %+v", staleIDResp)
	}
	if completeCalls != 0 {
		t.Fatalf("stale candidate ID must abort before goal completion, completeCalls=%d", completeCalls)
	}

	// 3. Expected count mismatch aborts BEFORE completing goal.
	mismatchResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_2"},
		"expected_handoff_count":   2,
	})
	if mismatchResp.OK || mismatchResp.Code != "HANDOFF_COUNT_MISMATCH" {
		t.Fatalf("expected HANDOFF_COUNT_MISMATCH, got %+v", mismatchResp)
	}

	// 4. Stale preview token detected when server candidates changed before commit.
	mu.Lock()
	candidateNote3Active = false
	mu.Unlock()
	staleTokResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_2"},
		"preview_token":            prev.PreviewToken,
	})
	if staleTokResp.OK || staleTokResp.Code != "HANDOFF_PREVIEW_STALE" {
		t.Fatalf("expected HANDOFF_PREVIEW_STALE after candidate list changed, got %+v", staleTokResp)
	}
	if completeCalls != 0 {
		t.Fatalf("stale preview token must abort before goal completion, completeCalls=%d", completeCalls)
	}

	// Refresh preview cleanly -> 2 items now.
	freshPrev := decodeActionData[helpers.CompletionHandoffPreview](t, dispatchHelpersRaw(t, rt, "helpers.goal.completePreview", map[string]any{
		"helper_id": "agt_src",
		"goal_id":   "wi_goal_1",
	}))

	// 5. Partial failure: goal completes, handoff fails 503 -> explicit GOAL_COMPLETED_HANDOFF_FAILED with retryable metadata.
	mu.Lock()
	failNextCommit503 = true
	mu.Unlock()
	attemptKey := "mob_done_retry_test_001"
	partialResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_2"},
		"preview_token":            freshPrev.PreviewToken,
		"expected_handoff_count":   1,
		"idempotency_key":          attemptKey,
	})
	if partialResp.OK || partialResp.Code != "GOAL_COMPLETED_HANDOFF_FAILED" {
		t.Fatalf("expected GOAL_COMPLETED_HANDOFF_FAILED on commit 503, got %+v", partialResp)
	}
	partialData, _ := partialResp.Data.(map[string]any)
	if gc, _ := partialData["goal_completed"].(bool); !gc {
		t.Fatalf("expected goal_completed=true in partial failure metadata, got %+v", partialData)
	}
	if retryable, _ := partialData["retryable"].(bool); !retryable {
		t.Fatalf("expected retryable=true in partial failure metadata, got %+v", partialData)
	}

	// 6. Retry with SAME idempotency_key completes handoff with ONLY note_2 and ZERO duplicate completion or handoff!
	retryOK := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_2"},
		"preview_token":            freshPrev.PreviewToken,
		"expected_handoff_count":   1,
		"idempotency_key":          attemptKey,
	})
	if !retryOK.OK {
		t.Fatalf("idempotent retry after partial failure failed: %+v", retryOK)
	}
	retryMap, _ := retryOK.Data.(map[string]any)
	if retryMap["handoff_status"] != "committed" || int(retryMap["handed_off_count"].(float64)) != 1 {
		t.Fatalf("unexpected retry success payload: %+v", retryMap)
	}
	if completeCalls != 1 {
		t.Fatalf("retry must NOT re-complete already-completed goal, completeCalls=%d", completeCalls)
	}
	if commitCalls != 1 || len(deliveredItems) != 1 || deliveredItems[0].Title != "Meter Reading Tip" || deliveredItems[0].SourceRef != "aks_meter" {
		t.Fatalf("expected exactly 1 selectively handed-off item (note_2), commitCalls=%d delivered=%+v", commitCalls, deliveredItems)
	}

	// Duplicate replay with SAME idempotency_key must NOT create a second handoff!
	replayOK := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_1",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{"note_2"},
		"preview_token":            freshPrev.PreviewToken,
		"expected_handoff_count":   1,
		"idempotency_key":          attemptKey,
	})
	if !replayOK.OK || commitCalls != 1 {
		t.Fatalf("duplicate replay must be idempotent without creating duplicate handoff: resp=%+v commitCalls=%d", replayOK, commitCalls)
	}

	// 7. Intentional 0-selection completes goal cleanly with handoff_status="skipped_by_user" and 0 handoff calls.
	zeroSelResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":              "agt_src",
		"goal_id":                "wi_goal_2",
		"selected_item_ids":      []string{},
		"expected_handoff_count": 0,
		"idempotency_key":        "mob_done_zero_001",
	})
	if !zeroSelResp.OK {
		t.Fatalf("intentional 0-selection should succeed cleanly, got %+v", zeroSelResp)
	}
	zeroMap, _ := zeroSelResp.Data.(map[string]any)
	if zeroMap["handoff_status"] != "skipped_by_user" || int(zeroMap["handed_off_count"].(float64)) != 0 {
		t.Fatalf("expected skipped_by_user with 0 handed off, got %+v", zeroMap)
	}
	if commitCalls != 1 {
		t.Fatalf("intentional 0-selection must not call handoff commit, commitCalls=%d", commitCalls)
	}

	// 8. Server returning fewer committed handoff items than selected MUST surface HANDOFF_COUNT_MISMATCH explicitly.
	mu.Lock()
	corruptCommitCount = true
	mu.Unlock()
	prev3 := decodeActionData[helpers.CompletionHandoffPreview](t, dispatchHelpersRaw(t, rt, "helpers.goal.completePreview", map[string]any{
		"helper_id": "agt_src",
		"goal_id":   "wi_goal_3",
	}))
	badCountResp := dispatchHelpersRaw(t, rt, "helpers.goal.complete", map[string]any{
		"helper_id":                "agt_src",
		"goal_id":                  "wi_goal_3",
		"handoff_target_helper_id": "agt_dst",
		"selected_item_ids":        []string{prev3.Items[len(prev3.Items)-1].ID},
		"preview_token":            prev3.PreviewToken,
		"expected_handoff_count":   1,
		"idempotency_key":          "mob_done_mismatch_003",
	})
	if badCountResp.OK || badCountResp.Code != "HANDOFF_COUNT_MISMATCH" {
		t.Fatalf("expected HANDOFF_COUNT_MISMATCH when commit delivers 0 of 1 items, got %+v", badCountResp)
	}
}

func TestHelpersGoalCreateAndInitialGoalUseIssueKindAndRetryWithoutDuplicates(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	var (
		mu               sync.Mutex
		failWorkItemOnce = true
		agentCreateCalls int
		workItemCreates  []api.WorkItemCreateInput
		workItemsByKey   = map[string]api.WorkItem{}
		createdAgents    = map[string]api.TenantAgent{}
		createdWorkItems []api.WorkItem
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		path := r.URL.Path
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(path, "/agents"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			agentCreateCalls++
			id := fmt.Sprintf("agt_goal_%d", agentCreateCalls)
			dmID := "room_dm_" + id
			purpose, _ := body["helper_purpose"].(string)
			ag := api.TenantAgent{
				Actor:                 api.Actor{ID: id, TenantID: f.TenantID, Kind: "agent", DisplayName: body["name"].(string)},
				AgentType:             "general",
				Status:                "active",
				HelperPurpose:         &purpose,
				DirectRoomID:          &dmID,
				Description:           body["description"].(string),
				ConfigurationRevision: 1,
				CreatedAt:             time.Now().UTC(),
				UpdatedAt:             time.Now().UTC(),
			}
			createdAgents[id] = ag
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(ag)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(path, "/agents"):
			mu.Lock()
			items := make([]api.TenantAgent, 0, len(createdAgents))
			for _, ag := range createdAgents {
				items = append(items, ag)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return

		case r.Method == http.MethodPost && strings.HasSuffix(path, "/work-items"):
			var in api.WorkItemCreateInput
			_ = json.NewDecoder(r.Body).Decode(&in)
			idemKey := r.Header.Get("Idempotency-Key")
			// Enforce exact real TeamHub CreateForHuman contract: kind="task" -> 503 WORK_ITEMS_UNAVAILABLE!
			if in.Kind != "issue" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "WORK_ITEMS_UNAVAILABLE", "message": "human work item creation requires kind=issue"},
				})
				return
			}
			mu.Lock()
			if existing, ok := workItemsByKey[idemKey]; ok && idemKey != "" {
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(existing)
				return
			}
			if failWorkItemOnce {
				failWorkItemOnce = false
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "TEMPORARILY_UNAVAILABLE", "message": "transient work item failure"},
				})
				return
			}
			workItemCreates = append(workItemCreates, in)
			wi := api.WorkItem{
				ID:        fmt.Sprintf("wi_created_%d", len(workItemCreates)),
				TenantID:  f.TenantID,
				Kind:      in.Kind,
				State:     "open",
				Version:   1,
				Title:     in.Title,
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			}
			for _, aid := range in.AssigneeActorIDs {
				wi.Assignees = append(wi.Assignees, api.WorkItemAssignment{Actor: api.ActorRef{ID: aid}})
			}
			createdWorkItems = append(createdWorkItems, wi)
			if idemKey != "" {
				workItemsByKey[idemKey] = wi
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(wi)
			return

		case r.Method == http.MethodGet && strings.HasSuffix(path, "/work-items"):
			mu.Lock()
			items := append([]api.WorkItem(nil), createdWorkItems...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return
		}
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, f.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	// 1. helpers.create with initial_goal when work-item creation fails 503 MUST NOT swallow the error!
	createKey := "mob_create_partial_001"
	firstTry := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Dentist Search",
		"kind":            "goal",
		"description":     "Compare dentist clinics",
		"initial_goal":    "Book dentist checkup",
		"idempotency_key": createKey,
	})
	if firstTry.OK || firstTry.Code != "HELPER_CREATED_INITIAL_GOAL_FAILED" {
		t.Fatalf("expected HELPER_CREATED_INITIAL_GOAL_FAILED on initial goal 503, got %+v", firstTry)
	}
	firstData, _ := firstTry.Data.(map[string]any)
	if hc, _ := firstData["helper_created"].(bool); !hc {
		t.Fatalf("expected helper_created=true in partial failure data, got %+v", firstData)
	}

	// 2. Retrying helpers.create with SAME idempotency_key finishes initial goal WITHOUT creating a 2nd helper or duplicate goal!
	secondTry := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Dentist Search",
		"kind":            "goal",
		"description":     "Compare dentist clinics",
		"initial_goal":    "Book dentist checkup",
		"idempotency_key": createKey,
	}))
	if secondTry.Helper.ID != "agt_goal_1" {
		t.Fatalf("expected resumed helper agt_goal_1, got %+v", secondTry.Helper)
	}
	// Even a 3rd replay with SAME idempotency_key creates ZERO extra helpers and ZERO extra goals!
	thirdTry := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Dentist Search",
		"kind":            "goal",
		"description":     "Compare dentist clinics",
		"initial_goal":    "Book dentist checkup",
		"idempotency_key": createKey,
	})
	if !thirdTry.OK {
		t.Fatalf("idempotent replay of helpers.create failed: %+v", thirdTry)
	}
	mu.Lock()
	if agentCreateCalls != 1 {
		mu.Unlock()
		t.Fatalf("retry must NEVER create a duplicate helper: agentCreateCalls=%d", agentCreateCalls)
	}
	if len(workItemCreates) != 1 || workItemCreates[0].Kind != "issue" || workItemCreates[0].Title != "Book dentist checkup" {
		mu.Unlock()
		t.Fatalf("expected exactly 1 initial goal with kind=issue, got %+v", workItemCreates)
	}
	mu.Unlock()

	// 3. helpers.goal.create on existing helper sends kind="issue" and deduplicates retries with same idempotency_key!
	goalKey := "mob_goal_add_001"
	g1 := dispatchHelpersRaw(t, rt, "helpers.goal.create", map[string]any{
		"helper_id":       "agt_goal_1",
		"title":           "Verify insurance coverage",
		"done_criteria":   "Confirm copay amount",
		"idempotency_key": goalKey,
	})
	if !g1.OK {
		t.Fatalf("helpers.goal.create failed: %+v", g1)
	}
	g1Replay := dispatchHelpersRaw(t, rt, "helpers.goal.create", map[string]any{
		"helper_id":       "agt_goal_1",
		"title":           "Verify insurance coverage",
		"done_criteria":   "Confirm copay amount",
		"idempotency_key": goalKey,
	})
	if !g1Replay.OK {
		t.Fatalf("helpers.goal.create replay failed: %+v", g1Replay)
	}
	mu.Lock()
	if len(workItemCreates) != 2 || workItemCreates[1].Kind != "issue" || workItemCreates[1].Title != "Verify insurance coverage" {
		mu.Unlock()
		t.Fatalf("expected 2 total goals both with kind=issue (no duplicate on replay), got %+v", workItemCreates)
	}
	mu.Unlock()
}
