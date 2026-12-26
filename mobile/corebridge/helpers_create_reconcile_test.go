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
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestHelpersCreateReconcilesAuthoritativeReceiptsAcrossStaleIncompleteFailedRefreshPartialRetryAndHostSwitch(t *testing.T) {
	t.Parallel()
	newHelperEnv := func(t *testing.T, idPrefix string) (*testutil.FakeServer, *httptest.Server, *sync.Mutex, *int, *int, *atomic.Bool, *atomic.Bool, *atomic.Bool, *atomic.Bool) {
		t.Helper()
		f, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatal(err)
		}
		f.SeedAllFixtures()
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

		var mu sync.Mutex
		var agentCreates int
		var wiCreates int
		var lagRoomsAndGoals atomic.Bool
		var failPostCreateRefresh atomic.Bool
		var failNextKnowledgeSource atomic.Bool
		var omitDirectRoom atomic.Bool

		now := time.Now().UTC()
		var createdAgents []api.TenantAgent
		var createdRooms []api.RoomListItem
		var createdWIs []api.WorkItem

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
				if failPostCreateRefresh.Load() {
					http.Error(w, `{"code":"INTERNAL","message":"transient refresh error"}`, http.StatusInternalServerError)
					return
				}
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				mu.Lock()
				agentCreates++
				idx := agentCreates
				aid := fmt.Sprintf("%s_agt_%d", idPrefix, idx)
				rid := fmt.Sprintf("%s_dm_%d", idPrefix, idx)
				purpose, _ := body["helper_purpose"].(string)
				name, _ := body["name"].(string)
				desc, _ := body["description"].(string)
				ag := api.TenantAgent{
					Actor:                 api.Actor{ID: aid, TenantID: f.TenantID, Kind: "agent", DisplayName: name},
					AgentType:             "general",
					Status:                "active",
					Description:           desc,
					HelperPurpose:         &purpose,
					ConfigurationRevision: 1,
					UpdatedAt:             now,
				}
				// Match real TeamHub: GET /agents does NOT return direct_room_id; only POST /agents returns it!
				createdAgents = append(createdAgents, ag)
				respAg := ag
				if !omitDirectRoom.Load() {
					respAg.DirectRoomID = &rid
					createdRooms = append(createdRooms, api.RoomListItem{
						ID:         rid,
						TenantID:   f.TenantID,
						Kind:       "direct",
						Name:       name,
						DirectPeer: &api.ActorRef{ID: aid, Kind: "agent", DisplayName: name},
						UpdatedAt:  now,
					})
				}
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(respAg)
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/direct-rooms":
				if omitDirectRoom.Load() {
					http.Error(w, `{"code":"NOT_FOUND","message":"no dm"}`, http.StatusNotFound)
					return
				}
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/work-items":
				var in api.WorkItemCreateInput
				_ = json.NewDecoder(r.Body).Decode(&in)
				mu.Lock()
				wiCreates++
				wi := api.WorkItem{
					ID:           fmt.Sprintf("%s_wi_%d", idPrefix, wiCreates),
					TenantID:     f.TenantID,
					Kind:         in.Kind,
					Title:        in.Title,
					State:        "open",
					OriginRoomID: in.OriginRoomID,
					UpdatedAt:    now,
				}
				for _, asgnID := range in.AssigneeActorIDs {
					wi.Assignees = append(wi.Assignees, api.WorkItemAssignment{Actor: api.ActorRef{ID: asgnID, Kind: "agent"}})
				}
				createdWIs = append(createdWIs, wi)
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(wi)
				return
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/knowledge-sources"):
				if failNextKnowledgeSource.CompareAndSwap(true, false) {
					http.Error(w, `{"code":"INTERNAL","message":"note transient error"}`, http.StatusInternalServerError)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(api.HelperKnowledgeSource{ID: "ks_1", Title: "Meter rule", Content: "Check photo"})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
				mu.Lock()
				items := append([]api.TenantAgent(nil), f.Agents...)
				items = append(items, createdAgents...)
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.TenantAgentPage{Items: items})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/rooms":
				mu.Lock()
				items := append([]api.RoomListItem(nil), f.Rooms...)
				if !lagRoomsAndGoals.Load() {
					items = append(items, createdRooms...)
				}
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: items})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/work-items":
				mu.Lock()
				items := []api.WorkItem{}
				if !lagRoomsAndGoals.Load() {
					items = append(items, createdWIs...)
				}
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.WorkItemPage{Items: items})
				return
			}
			f.Server.Config.Handler.ServeHTTP(w, r)
		}))
		return f, srv, &mu, &agentCreates, &wiCreates, &lagRoomsAndGoals, &failPostCreateRefresh, &failNextKnowledgeSource, &omitDirectRoom
	}

	fA, srvA, muA, agCountA, wiCountA, lagA, failRefreshA, failKSA, omitDMA := newHelperEnv(t, "hostA")
	defer fA.Close()
	defer srvA.Close()

	fB, srvB, muB, agCountB, wiCountB, _, _, _, _ := newHelperEnv(t, "hostB")
	defer fB.Close()
	defer srvB.Close()

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srvA.URL, fA.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}

	// Case 1 (exact 19:54 QA failure): GET /agents sees new helper WITHOUT direct_room_id,
	// while GET /rooms and GET /work-items lag (still missing room_dm and initial goal).
	lagA.Store(true)
	goalTitle := "Confirm Web opens Mobile R3 goal"
	c1 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Mobile R3 CrossHelper",
		"kind":            "goal",
		"description":     "Created from mobile",
		"initial_goal":    goalTitle,
		"idempotency_key": "r3-lag-create",
	}))
	if c1.Helper.ID != "hostA_agt_1" || c1.Helper.RoomID != "hostA_dm_1" {
		t.Fatalf("Case 1: expected authoritative ID & RoomID even when rooms/work-items lagged, got %+v", c1.Helper)
	}
	if len(c1.Helper.Goals) != 1 || c1.Helper.Goals[0].ID != "hostA_wi_1" || c1.Helper.Goals[0].Title != goalTitle || c1.Helper.ActiveGoalCount != 1 {
		t.Fatalf("Case 1: expected authoritative initial goal & active_goal_count=1, got goals=%+v active=%d", c1.Helper.Goals, c1.Helper.ActiveGoalCount)
	}
	// Helpers list in response AND immediate store snapshot must agree with Helper!
	var inList helpers.Helper
	var inListOK bool
	for _, it := range c1.Helpers {
		if it.ID == c1.Helper.ID {
			inList, inListOK = it, true
			break
		}
	}
	if !inListOK || inList.RoomID != "hostA_dm_1" || len(inList.Goals) != 1 || inList.ActiveGoalCount != 1 {
		t.Fatalf("Case 1: response Helpers slice disagrees with Helper: found=%v %+v", inListOK, inList)
	}
	snapScope := decodeActionData[HelpersScopeDTO](t, dispatchHelpersRaw(t, rt, "helpers.list", map[string]any{"refresh": false}))
	var inSnapOK bool
	for _, it := range snapScope.Helpers {
		if it.ID == "hostA_agt_1" && it.RoomID == "hostA_dm_1" && len(it.Goals) == 1 && it.ActiveGoalCount == 1 {
			inSnapOK = true
		}
	}
	if !inSnapOK {
		t.Fatalf("Case 1: immediate cached helpers.list missing reconciled room_id/goals: %+v", snapScope.Helpers)
	}

	// Case 2: Post-create RefreshActiveHost fails transiently (GET /me returns 500).
	lagA.Store(false)
	failRefreshA.Store(true)
	c2 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Refresh Fail Helper",
		"kind":            "goal",
		"initial_goal":    "Survive refresh failure",
		"idempotency_key": "r3-refresh-fail",
	}))
	failRefreshA.Store(false)
	if c2.Helper.ID != "hostA_agt_2" || c2.Helper.RoomID != "hostA_dm_2" || len(c2.Helper.Goals) != 1 || c2.Helper.Goals[0].ID != "hostA_wi_2" || c2.Helper.ActiveGoalCount != 1 {
		t.Fatalf("Case 2: expected authoritative receipts preserved on RefreshActiveHost error, got %+v", c2.Helper)
	}

	// Case 3: Normal create with NO initial_goal and NO server room -> NEVER fabricate room_id or goals!
	omitDMA.Store(true)
	c3 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Plain Reference Helper",
		"kind":            "reference",
		"idempotency_key": "r3-no-fabricate",
	}))
	omitDMA.Store(false)
	if c3.Helper.ID != "hostA_agt_3" || c3.Helper.RoomID != "" || len(c3.Helper.Goals) != 0 || c3.Helper.ActiveGoalCount != 0 {
		t.Fatalf("Case 3: must NOT fabricate room_id or goals when server returned none, got %+v", c3.Helper)
	}

	// Case 4: Partial failure after goal creation + idempotent retry under lagging refresh -> 0 duplicate writes & authoritative goal preserved!
	lagA.Store(true)
	failKSA.Store(true)
	partKey := "r3-partial-retry"
	p1 := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":                "Partial Retry Helper",
		"kind":                "goal",
		"initial_goal":        "Keep exact goal on retry",
		"source_note_title":   "Meter rule",
		"source_note_content": "Check photo",
		"idempotency_key":     partKey,
	})
	if p1.OK || p1.Code != "HELPER_CREATED_SETUP_FAILED" {
		t.Fatalf("Case 4: expected HELPER_CREATED_SETUP_FAILED on first try, got %+v", p1)
	}
	p2 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":                "Partial Retry Helper",
		"kind":                "goal",
		"initial_goal":        "Keep exact goal on retry",
		"source_note_title":   "Meter rule",
		"source_note_content": "Check photo",
		"idempotency_key":     partKey,
	}))
	if p2.Helper.ID != "hostA_agt_4" || p2.Helper.RoomID != "hostA_dm_4" || len(p2.Helper.Goals) != 1 || p2.Helper.Goals[0].ID != "hostA_wi_3" || p2.Helper.ActiveGoalCount != 1 {
		t.Fatalf("Case 4: retry lost authoritative room_id or goal under lagging refresh: %+v", p2.Helper)
	}
	muA.Lock()
	if *agCountA != 4 || *wiCountA != 3 {
		muA.Unlock()
		t.Fatalf("Case 4: retry duplicated writes on Host A: agents=%d workItems=%d (want 4, 3)", *agCountA, *wiCountA)
	}
	muA.Unlock()

	// Case 5: Switch to Host B (same tenantID="ten_1", same idempotency_key/name/kind) -> MUST NOT reuse Host A attempt!
	if err := rt.store.ConfigurePreviewHost(t.Context(), srvB.URL, fB.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	cB := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":            "Partial Retry Helper",
		"kind":            "goal",
		"initial_goal":    "Keep exact goal on retry",
		"idempotency_key": partKey,
	}))
	if cB.Helper.ID != "hostB_agt_1" || cB.Helper.RoomID != "hostB_dm_1" || len(cB.Helper.Goals) != 1 || cB.Helper.Goals[0].ID != "hostB_wi_1" {
		t.Fatalf("Case 5: cross-host attempt leaked Host A state onto Host B: %+v", cB.Helper)
	}
	muB.Lock()
	if *agCountB != 1 || *wiCountB != 1 {
		muB.Unlock()
		t.Fatalf("Case 5: expected fresh create on Host B (1 agent, 1 goal), got %d, %d", *agCountB, *wiCountB)
	}
	muB.Unlock()

	// Case 6: host.disconnect clears cached create/handoff attempts.
	if resp := dispatchHelpersRaw(t, rt, "host.disconnect", nil); !resp.OK {
		t.Fatalf("Case 6: host.disconnect failed: %+v", resp)
	}
	rt.mu.RLock()
	remainingAttempts := len(rt.createAttempts) + len(rt.handoffAttempts)
	rt.mu.RUnlock()
	if remainingAttempts != 0 {
		t.Fatalf("Case 6: expected host.disconnect to clear helper attempts, got %d", remainingAttempts)
	}
}
