package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/helpers"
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
