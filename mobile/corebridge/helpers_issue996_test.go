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
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestIssue996HelpersUpdatePreservesCustomInstructionsAndDistinguishesOmitVsExplicitClear(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	const customInstructions = "Custom Desktop runbook:\n- Verify SHA-256 signatures\n- Confirmed lesson: always check staging first"
	now := time.Now().UTC()
	purpose := "one_time_goal"
	rule := "Coordinate builds and deployments."
	dmID := "room_dm_upd_1"

	var mu sync.Mutex
	storedAgent := api.TenantAgent{
		Actor:                 api.Actor{ID: "agt_upd_1", TenantID: f.TenantID, Kind: "agent", DisplayName: "Release Helper"},
		AgentType:             "general",
		Status:                "active",
		Description:           "Release automation specialist",
		Instructions:          customInstructions,
		HelperPurpose:         &purpose,
		HelperRule:            &rule,
		ConfigurationRevision: 3,
		UpdatedAt:             now,
	}
	dmRoom := api.RoomListItem{
		ID:         dmID,
		TenantID:   f.TenantID,
		Kind:       "direct",
		Name:       "Release Helper",
		DirectPeer: &api.ActorRef{ID: "agt_upd_1", Kind: "agent", DisplayName: "Release Helper"},
		UpdatedAt:  now,
	}
	var patchBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
			mu.Lock()
			ag := storedAgent
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.TenantAgentPage{Items: []api.TenantAgent{ag}})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/rooms":
			mu.Lock()
			items := append([]api.RoomListItem(nil), f.Rooms...)
			items = append(items, dmRoom)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: items})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents/agt_upd_1/helper-overview":
			mu.Lock()
			ag := storedAgent
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.HelperOverview{
				Agent:        ag,
				DirectRoomID: &dmID,
			})
			return
		case r.Method == http.MethodPatch && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents/agt_upd_1":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, `{"code":"INVALID_REQUEST"}`, http.StatusBadRequest)
				return
			}
			mu.Lock()
			patchBodies = append(patchBodies, body)
			if name, ok := body["name"].(string); ok {
				storedAgent.Actor.DisplayName = strings.TrimSpace(name)
			}
			if desc, ok := body["description"].(string); ok {
				storedAgent.Description = strings.TrimSpace(desc)
			}
			if instr, ok := body["instructions"].(string); ok {
				storedAgent.Instructions = instr
			}
			if hp, ok := body["helper_purpose"].(string); ok {
				pVal := hp
				storedAgent.HelperPurpose = &pVal
			}
			// Match real TeamHub agent_registration.go: empty helper_rule is serialized as omitted (nil).
			if hr, ok := body["helper_rule"].(string); ok {
				trimmed := strings.TrimSpace(hr)
				if trimmed == "" {
					storedAgent.HelperRule = nil
				} else {
					storedAgent.HelperRule = &trimmed
				}
			}
			storedAgent.ConfigurationRevision++
			storedAgent.UpdatedAt = time.Now().UTC()
			respAg := storedAgent
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(respAg)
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

	// 1. Rename-only (description/rule/kind omitted) MUST preserve custom instructions,
	// description, and rule, and MUST NOT send "instructions", "description", or "helper_rule".
	renameResp := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.update", map[string]any{
		"helper_id": "agt_upd_1",
		"name":      "Release Guard",
	}))
	mu.Lock()
	if len(patchBodies) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 PATCH for rename-only, got %d", len(patchBodies))
	}
	p1 := patchBodies[0]
	gotInstr1 := storedAgent.Instructions
	mu.Unlock()
	if _, hasInstr := p1["instructions"]; hasInstr {
		t.Fatalf("rename-only PATCH must NOT send instructions (would overwrite custom instructions), got body=%+v", p1)
	}
	if _, hasDesc := p1["description"]; hasDesc {
		t.Fatalf("rename-only PATCH with omitted description must NOT send description, got body=%+v", p1)
	}
	if _, hasRule := p1["helper_rule"]; hasRule {
		t.Fatalf("rename-only PATCH with omitted rule must NOT send helper_rule, got body=%+v", p1)
	}
	if gotInstr1 != customInstructions {
		t.Fatalf("custom instructions were overwritten: got %q want %q", gotInstr1, customInstructions)
	}
	if renameResp.Helper.Name != "Release Guard" || renameResp.Helper.Description != "Release automation specialist" || renameResp.Helper.Rule != "Coordinate builds and deployments." {
		t.Fatalf("rename-only unexpectedly altered description/rule: %+v", renameResp.Helper)
	}

	// 2. Explicit empty description:"" and rule:"" MUST send empty values to clear them
	// while still omitting instructions so custom instructions stay intact.
	clearResp := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.update", map[string]any{
		"helper_id":   "agt_upd_1",
		"name":        "Release Guard",
		"description": "",
		"rule":        "",
	}))
	mu.Lock()
	if len(patchBodies) != 2 {
		mu.Unlock()
		t.Fatalf("expected 2 PATCH calls total, got %d", len(patchBodies))
	}
	p2 := patchBodies[1]
	gotInstr2 := storedAgent.Instructions
	gotDesc2 := storedAgent.Description
	gotRule2 := storedAgent.HelperRule
	mu.Unlock()
	if _, hasInstr := p2["instructions"]; hasInstr {
		t.Fatalf("clear PATCH must NOT overwrite instructions, got body=%+v", p2)
	}
	if descVal, ok := p2["description"].(string); !ok || descVal != "" {
		t.Fatalf("explicit clear must send description=\"\", got body=%+v", p2)
	}
	if ruleVal, ok := p2["helper_rule"].(string); !ok || ruleVal != "" {
		t.Fatalf("explicit clear must send helper_rule=\"\", got body=%+v", p2)
	}
	if gotInstr2 != customInstructions {
		t.Fatalf("custom instructions changed on clear: got %q", gotInstr2)
	}
	if gotDesc2 != "" || gotRule2 != nil {
		t.Fatalf("server description/rule not cleared: desc=%q rule=%v", gotDesc2, gotRule2)
	}
	if clearResp.Helper.Description != "" || clearResp.Helper.Rule != "" {
		t.Fatalf("projected helper did not reflect cleared description/rule (must not resurrect instructions as rule): %+v", clearResp.Helper)
	}
	detail := decodeActionData[HelperDetailDTO](t, dispatchHelpersRaw(t, rt, "helpers.detail", map[string]any{
		"helper_id": "agt_upd_1",
		"refresh":   false,
	}))
	if detail.Helper.Description != "" || detail.Helper.Rule != "" {
		t.Fatalf("helpers.detail resurrected cleared description/rule: %+v", detail.Helper)
	}

	// 3. No-op update (no updatable fields) and explicit blank name MUST fail with INVALID_PAYLOAD and 0 PATCHes.
	emptyUpd := dispatchHelpersRaw(t, rt, "helpers.update", map[string]any{"helper_id": "agt_upd_1"})
	if emptyUpd.OK || emptyUpd.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for empty update, got %+v", emptyUpd)
	}
	blankName := dispatchHelpersRaw(t, rt, "helpers.update", map[string]any{"helper_id": "agt_upd_1", "name": "   "})
	if blankName.OK || blankName.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for blank name, got %+v", blankName)
	}
	mu.Lock()
	totalPatches := len(patchBodies)
	mu.Unlock()
	if totalPatches != 2 {
		t.Fatalf("invalid updates must not call PATCH, got %d total", totalPatches)
	}
}

func TestIssue996ReuseCreateRunsConfirmedReminderAndSourceNoteIdempotentlyWithReceiptAndHostIsolation(t *testing.T) {
	t.Parallel()
	newReuseEnv := func(t *testing.T, idPrefix string) (
		*testutil.FakeServer,
		*httptest.Server,
		*sync.Mutex,
		*int, *int, *int, *int, *int,
		*[]map[string]any,
		*atomic.Bool, *atomic.Bool, *atomic.Bool,
	) {
		t.Helper()
		f, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatal(err)
		}
		f.SeedAllFixtures()
		now := time.Now().UTC()
		srcPurpose := "one_time_goal"
		srcAgent := api.TenantAgent{
			Actor:                 api.Actor{ID: "agt_src_reuse", TenantID: f.TenantID, Kind: "agent", DisplayName: "Archive Mentor"},
			AgentType:             "general",
			Status:                "active",
			Description:           "Prior checklist helper",
			HelperPurpose:         &srcPurpose,
			ConfigurationRevision: 1,
			UpdatedAt:             now,
		}
		f.Agents = []api.TenantAgent{srcAgent}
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
		var handoffCalls, agentCalls, wiCalls, routineCalls, ksCalls int
		var routineBodies []map[string]any
		var failNextRoutine atomic.Bool
		var failNextKS atomic.Bool
		var lagRoomsAndGoals atomic.Bool
		var createdAgents []api.TenantAgent
		var createdRooms []api.RoomListItem
		var createdWIs []api.WorkItem

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents/agt_src_reuse/handoffs/preview":
				var req api.HelperHandoffPreviewRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.HelperHandoffPreview{
					SourceAgentActorID: "agt_src_reuse",
					SourceAgentName:    "Archive Mentor",
					Mode:               req.Mode,
					ConfirmedItems:     req.SelectedItems,
					PayloadSHA256:      "sha256_reuse_test_digest",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents/agt_src_reuse/handoffs":
				var req api.HelperHandoffCommitRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				mu.Lock()
				handoffCalls++
				idx := handoffCalls
				aid := fmt.Sprintf("%s_reused_agt_%d", idPrefix, idx)
				rid := fmt.Sprintf("%s_reused_dm_%d", idPrefix, idx)
				wid := fmt.Sprintf("%s_reused_wi_%d", idPrefix, idx)
				purpose := req.NewHelper.HelperPurpose
				rule := req.NewHelper.HelperRule
				ag := api.TenantAgent{
					Actor:                 api.Actor{ID: aid, TenantID: f.TenantID, Kind: "agent", DisplayName: req.NewHelper.Name},
					AgentType:             "general",
					Status:                "active",
					Description:           req.NewHelper.Description,
					Instructions:          req.NewHelper.Instructions,
					HelperPurpose:         &purpose,
					ConfigurationRevision: 1,
					UpdatedAt:             now,
				}
				if rule != "" {
					ag.HelperRule = &rule
				}
				createdAgents = append(createdAgents, ag)
				createdRooms = append(createdRooms, api.RoomListItem{
					ID:         rid,
					TenantID:   f.TenantID,
					Kind:       "direct",
					Name:       req.NewHelper.Name,
					DirectPeer: &api.ActorRef{ID: aid, Kind: "agent", DisplayName: req.NewHelper.Name},
					UpdatedAt:  now,
				})
				var createdWI *api.WorkItem
				if strings.TrimSpace(req.NewHelper.InitialGoalTitle) != "" {
					wi := api.WorkItem{
						ID:           wid,
						TenantID:     f.TenantID,
						Kind:         "issue",
						Title:        strings.TrimSpace(req.NewHelper.InitialGoalTitle),
						State:        "open",
						OriginRoomID: &rid,
						Assignees:    []api.WorkItemAssignment{{Actor: api.ActorRef{ID: aid, Kind: "agent"}}},
						UpdatedAt:    now,
					}
					createdWIs = append(createdWIs, wi)
					createdWI = &wi
				}
				respAg := ag
				respAg.DirectRoomID = &rid
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(api.HelperHandoffCommitResponse{
					Handoff:         api.HelperHandoff{ID: fmt.Sprintf("%s_hhf_%d", idPrefix, idx), TargetAgentActorID: aid},
					TargetAgent:     respAg,
					DirectRoomID:    &rid,
					CreatedWorkItem: createdWI,
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
				mu.Lock()
				agentCalls++
				mu.Unlock()
				http.Error(w, `{"code":"UNEXPECTED"}`, http.StatusInternalServerError)
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/work-items":
				mu.Lock()
				wiCalls++
				mu.Unlock()
				http.Error(w, `{"code":"UNEXPECTED"}`, http.StatusInternalServerError)
				return
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/routines"):
				var raw map[string]any
				_ = json.NewDecoder(r.Body).Decode(&raw)
				mu.Lock()
				routineCalls++
				routineBodies = append(routineBodies, raw)
				mu.Unlock()
				if failNextRoutine.CompareAndSwap(true, false) {
					http.Error(w, `{"code":"TEMPORARILY_UNAVAILABLE","message":"routine db busy"}`, http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(api.Routine{
					ID:          fmt.Sprintf("%s_rt_%d", idPrefix, routineCalls),
					RoomID:      strings.Split(r.URL.Path, "/")[3],
					Name:        fmt.Sprint(raw["name"]),
					Instruction: fmt.Sprint(raw["instruction"]),
					Enabled:     true,
					Revision:    1,
				})
				return
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/knowledge-sources"):
				mu.Lock()
				ksCalls++
				mu.Unlock()
				if failNextKS.CompareAndSwap(true, false) {
					http.Error(w, `{"code":"INTERNAL","message":"note store error"}`, http.StatusInternalServerError)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(api.HelperKnowledgeSource{ID: fmt.Sprintf("%s_ks_%d", idPrefix, ksCalls), Title: "Ops Runbook", Content: "Check alerts"})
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
		return f, srv, &mu, &handoffCalls, &agentCalls, &wiCalls, &routineCalls, &ksCalls, &routineBodies, &failNextRoutine, &failNextKS, &lagRoomsAndGoals
	}

	fA, srvA, muA, hhfA, agA, wiA, rtA, ksA, rtBodiesA, failRtA, failKSA, lagA := newReuseEnv(t, "hostA")
	defer fA.Close()
	defer srvA.Close()

	fB, srvB, muB, hhfB, _, _, rtB, ksB, _, _, _, _ := newReuseEnv(t, "hostB")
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

	// 1. Unconfirmed reminder on reuse create MUST reject BEFORE any handoff/helper creation!
	unconfirmed := dispatchHelpersRaw(t, rt, "helpers.create", map[string]any{
		"name":                "Weekly Ops Reuse",
		"kind":                "ongoing",
		"source_helper_id":    "agt_src_reuse",
		"reused_lessons":      []string{"Check staging before prod"},
		"enable_reminder":     true,
		"reminder_confirmed":  false,
		"reminder_cadence":    "daily",
		"reminder_hour":       9,
		"reminder_minute":     30,
		"source_note_content": "Always archive incident logs",
		"idempotency_key":     "reuse-unconfirmed",
	})
	if unconfirmed.OK || unconfirmed.Code != "CONFIRMATION_REQUIRED" {
		t.Fatalf("expected CONFIRMATION_REQUIRED for unconfirmed reminder, got %+v", unconfirmed)
	}
	muA.Lock()
	if *hhfA != 0 || *rtA != 0 || *ksA != 0 {
		muA.Unlock()
		t.Fatalf("unconfirmed reminder caused side effects: hhf=%d rt=%d ks=%d", *hhfA, *rtA, *ksA)
	}
	muA.Unlock()

	// 2. Confirmed reuse create with reminder + source note + initial goal + partial failures + lagging refresh.
	failRtA.Store(true)
	failKSA.Store(true)
	lagA.Store(true)
	reusePayload := map[string]any{
		"name":                    "Weekly Ops Reuse",
		"kind":                    "ongoing",
		"description":             "Monitor weekly ops",
		"rule":                    "Escalate red checks",
		"initial_goal":            "Verify Monday health",
		"source_helper_id":        "agt_src_reuse",
		"reused_lessons":          []string{"Check staging before prod"},
		"enable_reminder":         true,
		"reminder_confirmed":      true,
		"reminder_cadence":        "every_n_hours",
		"reminder_interval_hours": 4,
		"reminder_timezone":       "Asia/Shanghai",
		"source_note_title":       "Ops Runbook",
		"source_note_content":     "Always archive incident logs",
		"idempotency_key":         "reuse-full-1",
	}

	// Try 1: handoff succeeds, reminder fails transiently -> HELPER_CREATED_SETUP_FAILED.
	try1 := dispatchHelpersRaw(t, rt, "helpers.create", reusePayload)
	if try1.OK || try1.Code != "HELPER_CREATED_SETUP_FAILED" {
		t.Fatalf("Try 1: expected HELPER_CREATED_SETUP_FAILED when reminder fails, got %+v", try1)
	}

	// Try 2 (same idempotency_key): skips handoff & goal, retries reminder (succeeds), source note fails -> HELPER_CREATED_SETUP_FAILED.
	try2 := dispatchHelpersRaw(t, rt, "helpers.create", reusePayload)
	if try2.OK || try2.Code != "HELPER_CREATED_SETUP_FAILED" {
		t.Fatalf("Try 2: expected HELPER_CREATED_SETUP_FAILED when note fails, got %+v", try2)
	}

	// Try 3 (same idempotency_key): skips handoff, goal, AND reminder; retries source note (succeeds) -> OK!
	try3 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", reusePayload))
	if try3.Helper.ID != "hostA_reused_agt_1" || try3.Helper.RoomID != "hostA_reused_dm_1" {
		t.Fatalf("Try 3: lost authoritative room/helper receipt under lagging refresh: %+v", try3.Helper)
	}
	if len(try3.Helper.Goals) != 1 || try3.Helper.Goals[0].ID != "hostA_reused_wi_1" || try3.Helper.ActiveGoalCount != 1 {
		t.Fatalf("Try 3: lost authoritative initial goal receipt under lagging refresh: %+v", try3.Helper)
	}

	// Try 4 (idempotent replay after full success): zero duplicate writes!
	try4 := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", reusePayload))
	if try4.Helper.ID != "hostA_reused_agt_1" || try4.Helper.RoomID != "hostA_reused_dm_1" || len(try4.Helper.Goals) != 1 {
		t.Fatalf("Try 4 replay lost receipts: %+v", try4.Helper)
	}

	muA.Lock()
	if *hhfA != 1 || *agA != 0 || *wiA != 0 || *rtA != 2 || *ksA != 2 {
		muA.Unlock()
		t.Fatalf("expected hhf=1 ag=0 wi=0 rt=2(1 fail+1 ok) ks=2(1 fail+1 ok), got hhf=%d ag=%d wi=%d rt=%d ks=%d", *hhfA, *agA, *wiA, *rtA, *ksA)
	}
	lastCad, _ := (*rtBodiesA)[len(*rtBodiesA)-1]["cadence"].(map[string]any)
	muA.Unlock()
	if lastCad["kind"] != "every_n_hours" || lastCad["interval_hours"] != float64(4) || lastCad["timezone"] != "Asia/Shanghai" {
		t.Fatalf("unexpected routine cadence sent on reuse create: %+v", lastCad)
	}
	if _, hasHour := lastCad["hour"]; hasHour {
		t.Fatalf("every_n_hours cadence must not include hour: %+v", lastCad)
	}
	if _, hasMin := lastCad["minute"]; hasMin {
		t.Fatalf("every_n_hours cadence must not include minute: %+v", lastCad)
	}

	// 3. Switch to Host B with SAME tenantID & idempotency_key -> MUST create fresh helper + reminder + note on Host B!
	if err := rt.store.ConfigurePreviewHost(t.Context(), srvB.URL, fB.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	hostBResp := decodeActionData[HelperMutationDTO](t, dispatchHelpersRaw(t, rt, "helpers.create", reusePayload))
	if hostBResp.Helper.ID != "hostB_reused_agt_1" || hostBResp.Helper.RoomID != "hostB_reused_dm_1" {
		t.Fatalf("Host B cross-host isolation failed: %+v", hostBResp.Helper)
	}
	muB.Lock()
	if *hhfB != 1 || *rtB != 1 || *ksB != 1 {
		muB.Unlock()
		t.Fatalf("expected fresh hhf=1 rt=1 ks=1 on Host B, got hhf=%d rt=%d ks=%d", *hhfB, *rtB, *ksB)
	}
	muB.Unlock()
}

func TestIssue996RoutineCadenceContractValidationAndPayloads(t *testing.T) {
	t.Parallel()
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()

	now := time.Now().UTC()
	purposeOngoing := "ongoing_help"
	dmID := "room_dm_cad_1"
	f.Agents = []api.TenantAgent{{
		Actor:                 api.Actor{ID: "agt_cad_1", TenantID: f.TenantID, Kind: "agent", DisplayName: "Cadence Helper"},
		AgentType:             "general",
		Status:                "active",
		HelperPurpose:         &purposeOngoing,
		ConfigurationRevision: 1,
		UpdatedAt:             now,
	}}
	f.Rooms = append(f.Rooms, api.RoomListItem{
		ID:         dmID,
		TenantID:   f.TenantID,
		Kind:       "direct",
		Name:       "Cadence Helper",
		DirectPeer: &api.ActorRef{ID: "agt_cad_1", Kind: "agent", DisplayName: "Cadence Helper"},
		UpdatedAt:  now,
	})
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
	var agentCreates, routineCreates, routineUpdates int
	var capturedCreates []map[string]any
	var capturedUpdates []map[string]any
	var storedRoutines []api.Routine

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+f.TenantID+"/agents":
			mu.Lock()
			agentCreates++
			mu.Unlock()
			http.Error(w, `{"code":"UNEXPECTED_CREATE"}`, http.StatusInternalServerError)
			return
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/routines"):
			mu.Lock()
			items := append([]api.Routine(nil), storedRoutines...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
			return
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/routines"):
			var raw map[string]any
			_ = json.NewDecoder(r.Body).Decode(&raw)
			mu.Lock()
			routineCreates++
			capturedCreates = append(capturedCreates, raw)
			cadBytes, _ := json.Marshal(raw["cadence"])
			rtObj := api.Routine{
				ID:          fmt.Sprintf("rt_cad_%d", routineCreates),
				RoomID:      dmID,
				Name:        fmt.Sprint(raw["name"]),
				Instruction: fmt.Sprint(raw["instruction"]),
				Cadence:     cadBytes,
				Enabled:     true,
				Revision:    1,
			}
			storedRoutines = []api.Routine{rtObj}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(rtObj)
			return
		case r.Method == http.MethodPatch && strings.Contains(r.URL.Path, "/routines/"):
			var raw map[string]any
			_ = json.NewDecoder(r.Body).Decode(&raw)
			mu.Lock()
			routineUpdates++
			capturedUpdates = append(capturedUpdates, raw)
			rtObj := storedRoutines[0]
			rtObj.Revision++
			if en, ok := raw["enabled"].(bool); ok {
				rtObj.Enabled = en
			}
			storedRoutines[0] = rtObj
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(rtObj)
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

	// 1. Invalid / incomplete cadences MUST reject BEFORE any side effects on helpers.create
	// (0 POST /agents, 0 POST /routines) and MUST NOT coerce unknown kinds to daily!
	badCreates := []struct {
		name    string
		payload map[string]any
	}{
		{
			name: "every_n_hours missing interval_hours",
			payload: map[string]any{
				"name": "Bad Hours", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "every_n_hours", "reminder_hour": 9, "reminder_minute": 30,
			},
		},
		{
			name: "every_n_hours out of range",
			payload: map[string]any{
				"name": "Bad Hours Range", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "every_n_hours", "reminder_interval_hours": 169,
			},
		},
		{
			name: "every_n_minutes missing interval_minutes",
			payload: map[string]any{
				"name": "Bad Mins", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "every_n_minutes", "reminder_hour": 9, "reminder_minute": 30,
			},
		},
		{
			name: "every_n_minutes invalid increment",
			payload: map[string]any{
				"name": "Bad Mins Step", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "every_n_minutes", "reminder_interval_minutes": 15,
			},
		},
		{
			name: "once missing run_at",
			payload: map[string]any{
				"name": "Bad Once", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "once", "reminder_hour": 9, "reminder_minute": 30,
			},
		},
		{
			name: "once invalid run_at",
			payload: map[string]any{
				"name": "Bad Once Parse", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "once", "reminder_run_at": "not-a-timestamp",
			},
		},
		{
			name: "unknown cadence kind must not coerce to daily",
			payload: map[string]any{
				"name": "Bad Kind", "kind": "ongoing", "enable_reminder": true, "reminder_confirmed": true,
				"reminder_cadence": "biweekly",
			},
		},
	}
	for _, tc := range badCreates {
		resp := dispatchHelpersRaw(t, rt, "helpers.create", tc.payload)
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("%s: expected INVALID_PAYLOAD, got %+v", tc.name, resp)
		}
	}
	// Same invalid checks on helpers.reminder.configure (must fail BEFORE any HTTP call).
	for _, badCfg := range []map[string]any{
		{"helper_id": "agt_cad_1", "enabled": true, "confirmed": true, "cadence_kind": "every_n_hours", "hour": 9, "minute": 30},
		{"helper_id": "agt_cad_1", "enabled": true, "confirmed": true, "cadence_kind": "every_n_minutes", "interval_minutes": 5},
		{"helper_id": "agt_cad_1", "enabled": true, "confirmed": true, "cadence_kind": "once"},
		{"helper_id": "agt_cad_1", "enabled": true, "confirmed": true, "cadence_kind": "hourly"},
		{"helper_id": "agt_cad_1", "enabled": true, "confirmed": true, "cadence_kind": "weekly", "weekdays": []string{"funday"}},
	} {
		resp := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", badCfg)
		if resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("bad configure %+v: expected INVALID_PAYLOAD, got %+v", badCfg, resp)
		}
	}
	mu.Lock()
	if agentCreates != 0 || routineCreates != 0 || routineUpdates != 0 {
		mu.Unlock()
		t.Fatalf("invalid cadences caused side effects: agents=%d routineCreates=%d routineUpdates=%d", agentCreates, routineCreates, routineUpdates)
	}
	mu.Unlock()

	// 2. Valid every_n_hours on createRoutine (POST /routines) sends ONLY kind, timezone, interval_hours.
	rHours := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":      "agt_cad_1",
		"enabled":        true,
		"confirmed":      true,
		"cadence_kind":   "every_n_hours",
		"interval_hours": 3,
		"timezone":       "UTC",
		"instruction":    "Check status every 3h",
	})
	if !rHours.OK {
		t.Fatalf("valid every_n_hours configure failed: %+v", rHours)
	}
	mu.Lock()
	cadHours, _ := capturedCreates[0]["cadence"].(map[string]any)
	mu.Unlock()
	if cadHours["kind"] != "every_n_hours" || cadHours["interval_hours"] != float64(3) || cadHours["timezone"] != "UTC" {
		t.Fatalf("unexpected every_n_hours cadence: %+v", cadHours)
	}
	for _, forbidden := range []string{"hour", "minute", "weekdays", "interval_minutes", "run_at"} {
		if _, exists := cadHours[forbidden]; exists {
			t.Fatalf("every_n_hours must not include %q: %+v", forbidden, cadHours)
		}
	}

	// 3. Valid every_n_minutes on updateRoutine (PATCH /routines/:id).
	rMins := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":        "agt_cad_1",
		"routine_id":       "rt_cad_1",
		"enabled":          true,
		"confirmed":        true,
		"cadence_kind":     "every_n_minutes",
		"interval_minutes": 30,
		"timezone":         "UTC",
	})
	if !rMins.OK {
		t.Fatalf("valid every_n_minutes update failed: %+v", rMins)
	}
	mu.Lock()
	cadMins, _ := capturedUpdates[0]["cadence"].(map[string]any)
	mu.Unlock()
	if cadMins["kind"] != "every_n_minutes" || cadMins["interval_minutes"] != float64(30) {
		t.Fatalf("unexpected every_n_minutes cadence: %+v", cadMins)
	}
	for _, forbidden := range []string{"hour", "minute", "weekdays", "interval_hours", "run_at"} {
		if _, exists := cadMins[forbidden]; exists {
			t.Fatalf("every_n_minutes must not include %q: %+v", forbidden, cadMins)
		}
	}

	// 4. Valid once on updateRoutine (PATCH /routines/:id).
	rOnce := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":    "agt_cad_1",
		"routine_id":   "rt_cad_1",
		"enabled":      true,
		"confirmed":    true,
		"cadence_kind": "once",
		"run_at":       "2026-12-20T09:30:00+08:00",
		"timezone":     "Asia/Shanghai",
	})
	if !rOnce.OK {
		t.Fatalf("valid once update failed: %+v", rOnce)
	}
	mu.Lock()
	cadOnce, _ := capturedUpdates[1]["cadence"].(map[string]any)
	mu.Unlock()
	if cadOnce["kind"] != "once" || cadOnce["timezone"] != "Asia/Shanghai" || cadOnce["run_at"] != "2026-12-20T01:30:00Z" {
		t.Fatalf("unexpected once cadence: %+v", cadOnce)
	}
	for _, forbidden := range []string{"hour", "minute", "weekdays", "interval_hours", "interval_minutes"} {
		if _, exists := cadOnce[forbidden]; exists {
			t.Fatalf("once must not include %q: %+v", forbidden, cadOnce)
		}
	}

	// 5. Valid daily and weekly remain intact.
	rDaily := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":    "agt_cad_1",
		"routine_id":   "rt_cad_1",
		"enabled":      true,
		"confirmed":    true,
		"cadence_kind": "daily",
		"hour":         8,
		"minute":       45,
		"timezone":     "Asia/Shanghai",
	})
	if !rDaily.OK {
		t.Fatalf("valid daily update failed: %+v", rDaily)
	}
	rWeekly := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":    "agt_cad_1",
		"routine_id":   "rt_cad_1",
		"enabled":      true,
		"confirmed":    true,
		"cadence_kind": "weekly",
		"hour":         9,
		"minute":       0,
		"weekdays":     []string{"Monday", "friday"},
		"timezone":     "UTC",
	})
	if !rWeekly.OK {
		t.Fatalf("valid weekly update failed: %+v", rWeekly)
	}
	// 6. Pause without cadence_kind MUST omit cadence in PATCH so existing schedule is preserved.
	rPause := dispatchHelpersRaw(t, rt, "helpers.reminder.configure", map[string]any{
		"helper_id":  "agt_cad_1",
		"routine_id": "rt_cad_1",
		"enabled":    false,
		"confirmed":  false,
	})
	if !rPause.OK {
		t.Fatalf("pause reminder failed: %+v", rPause)
	}
	mu.Lock()
	cadDaily, _ := capturedUpdates[2]["cadence"].(map[string]any)
	cadWeekly, _ := capturedUpdates[3]["cadence"].(map[string]any)
	_, pauseHasCad := capturedUpdates[4]["cadence"]
	mu.Unlock()
	if cadDaily["kind"] != "daily" || cadDaily["hour"] != float64(8) || cadDaily["minute"] != float64(45) {
		t.Fatalf("unexpected daily cadence: %+v", cadDaily)
	}
	if cadWeekly["kind"] != "weekly" || cadWeekly["hour"] != float64(9) || cadWeekly["minute"] != float64(0) {
		t.Fatalf("unexpected weekly cadence: %+v", cadWeekly)
	}
	if pauseHasCad {
		t.Fatalf("pausing without cadence_kind must omit cadence in PATCH: %+v", capturedUpdates[4])
	}
}
