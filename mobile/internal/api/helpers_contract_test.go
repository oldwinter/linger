package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHelperEndpointsWireContractV1(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	purpose := "ongoing_help"
	rule := "Check Monday mornings"
	dmID := "rm_dm_1"
	sha := strings.Repeat("a", 64)

	var (
		gotArchiveIdem  string
		gotRestoreIdem  string
		gotCompleteIdem string
		gotSourceIdem   string
		gotHandoffIdem  string
		gotConvIdem     string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/agents":
			if r.URL.Query().Get("status") != "all" || r.URL.Query().Get("purpose") != "ongoing_help" || r.URL.Query().Get("q") != "bills" {
				t.Errorf("unexpected list agents query: %s", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(TenantAgentPage{
				Items: []TenantAgent{{
					Actor:                 Actor{ID: "agt_1", Kind: "agent", DisplayName: "Bill Helper"},
					Status:                "active",
					HelperPurpose:         &purpose,
					HelperRule:            &rule,
					DirectRoomID:          &dmID,
					ConfigurationRevision: 3,
				}},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/helper-overview":
			_ = json.NewEncoder(w).Encode(HelperOverview{
				Agent:          TenantAgent{Actor: Actor{ID: "agt_1", Kind: "agent", DisplayName: "Bill Helper"}, Status: "active", HelperPurpose: &purpose, ConfigurationRevision: 3},
				DirectRoomID:   &dmID,
				Goals:          []HelperGoalSummary{{ID: "wi_1", Number: 1, Title: "Audit bills", Kind: "task", State: "in_progress", Version: 2, CanComplete: true, UpdatedAt: now}},
				ActiveRunCount: 1,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/archive-preview":
			_ = json.NewEncoder(w).Encode(AgentArchivePreview{
				AgentActorID:          "agt_1",
				Status:                "active",
				ConfigurationRevision: 3,
				CanArchiveImmediately: false,
				ActiveRuns:            []AgentArchiveActiveRun{{RunID: "run_1", ContextKey: "ctx_1", Status: "running"}},
				Effects: AgentArchiveEffects{
					PreservesHistoryReadOnly:     true,
					PreservesSearch:              true,
					PausesDirectRoutines:         true,
					PreservesSharedRooms:         true,
					AutoReopensRoutinesOnRestore: false,
					ReplaysMissedWorkOnRestore:   false,
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/archive":
			gotArchiveIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req AgentArchiveRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode archive req: %v", err)
			}
			if req.ExpectedConfigurationRevision != 3 || req.ActiveRunPolicy != "cancel_and_archive" {
				t.Errorf("unexpected archive req: %+v", req)
			}
			_ = json.NewEncoder(w).Encode(AgentArchiveResponse{
				Agent:            TenantAgent{Actor: Actor{ID: "agt_1"}, Status: "archived", ArchivedAt: &now, ConfigurationRevision: 4},
				PausedRoutineIDs: []string{"rt_1"},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/restore":
			gotRestoreIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req AgentRestoreRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode restore req: %v", err)
			}
			_ = json.NewEncoder(w).Encode(AgentRestoreResponse{
				Agent:              TenantAgent{Actor: Actor{ID: "agt_1"}, Status: "active", ConfigurationRevision: 5},
				PausedRoutineCount: 1,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/goals/wi_1/complete":
			gotCompleteIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperGoalCompleteRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode complete req: %v", err)
			}
			_ = json.NewEncoder(w).Encode(HelperGoalCompleteResponse{
				WorkItem:                WorkItem{ID: "wi_1", State: "resolved", Version: 3},
				Agent:                   TenantAgent{Actor: Actor{ID: "agt_1"}, Status: "active"},
				SuggestedHandoffTargets: []HelperReference{{ActorID: "agt_2", Name: "Docs Helper"}},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/knowledge-sources":
			gotSourceIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperKnowledgeSourceCreateRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode source req: %v", err)
			}
			_ = json.NewEncoder(w).Encode(HelperKnowledgeSource{
				ID: "ks_1", AgentActorID: "agt_1", SourceKind: req.SourceKind, Title: req.Title, Content: req.Content, CreatedAt: now, UpdatedAt: now,
			})

		case r.Method == http.MethodDelete && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/knowledge-sources/ks_1":
			w.WriteHeader(http.StatusNoContent)

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/handoffs/preview":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperHandoffPreviewRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode handoff preview req: %v", err)
			}
			_ = json.NewEncoder(w).Encode(HelperHandoffPreview{
				SourceAgentActorID: "agt_1",
				SourceAgentName:    "Bill Helper",
				Mode:               req.Mode,
				CandidateItems:     []HelperHandoffCandidate{{CandidateID: "c1", Title: "Lesson", Content: "Verify invoice total", SourceKind: "knowledge_note", SelectedByDefault: false}},
				ConfirmedItems:     []HelperHandoffItemInput{{Title: "Lesson", Content: "Verify invoice total", SourceKind: "knowledge_note"}},
				PayloadSHA256:      sha,
				IsolationNotice:    HelperHandoffIsolationNotice{CopiesChatHistory: false, CopiesCredentials: false, CopiesRoutines: false, AltersSourceHelper: false},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/agents/agt_1/handoffs":
			gotHandoffIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperHandoffCommitRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode handoff commit req: %v", err)
			}
			if req.ConfirmedPayloadSHA256 != sha {
				t.Errorf("expected sha %s, got %s", sha, req.ConfirmedPayloadSHA256)
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(HelperHandoffCommitResponse{
				Handoff:     HelperHandoff{ID: "ho_1", TenantID: "ten_1", SourceAgentActorID: "agt_1", TargetAgentActorID: "agt_2", Mode: req.Mode, ConfirmedPayloadSHA256: sha, CreatedAt: now},
				TargetAgent: TenantAgent{Actor: Actor{ID: "agt_2", DisplayName: "Docs Helper"}},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/helpers/intake-plan":
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperIntakePlanRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode intake plan req: %v", err)
			}
			_ = json.NewEncoder(w).Encode(HelperIntakePlanResponse{
				SelectedPurpose:         "one_time_goal",
				DefaultRuntimeAvailable: true,
				ConsentRequired:         true,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/helpers/from-conversation":
			gotConvIdem = r.Header.Get("Idempotency-Key")
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			var req HelperFromConversationRequest
			if err := dec.Decode(&req); err != nil {
				t.Errorf("strict decode from-conversation req: %v", err)
			}
			if !req.Confirmed {
				t.Errorf("expected confirmed=true")
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(HelperFromConversationResponse{
				Action:       req.Action,
				Agent:        TenantAgent{Actor: Actor{ID: "agt_3", DisplayName: req.Name}},
				DirectRoomID: "rm_dm_3",
			})

		default:
			t.Errorf("unexpected route: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{BaseURL: srv.URL, Token: "tok_test", AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	page, err := client.ListTenantAgentsFiltered(ctx, "ten_1", "all", "ongoing_help", "bills")
	if err != nil || len(page.Items) != 1 || page.Items[0].HelperPurpose == nil || *page.Items[0].HelperPurpose != "ongoing_help" {
		t.Fatalf("ListTenantAgentsFiltered: %+v err=%v", page, err)
	}

	ov, err := client.GetHelperOverview(ctx, "ten_1", "agt_1")
	if err != nil || ov.ActiveRunCount != 1 || len(ov.Goals) != 1 {
		t.Fatalf("GetHelperOverview: %+v err=%v", ov, err)
	}

	prev, err := client.PreviewTenantAgentArchive(ctx, "ten_1", "agt_1")
	if err != nil || prev.CanArchiveImmediately || prev.Effects.ReplaysMissedWorkOnRestore {
		t.Fatalf("PreviewTenantAgentArchive: %+v err=%v", prev, err)
	}

	arch, err := client.ArchiveTenantAgent(ctx, "ten_1", "agt_1", AgentArchiveRequest{
		ExpectedConfigurationRevision: 3,
		ActiveRunPolicy:               "cancel_and_archive",
	}, "idem_arch_1")
	if err != nil || arch.Agent.Status != "archived" || gotArchiveIdem != "idem_arch_1" {
		t.Fatalf("ArchiveTenantAgent: %+v idem=%q err=%v", arch, gotArchiveIdem, err)
	}

	rest, err := client.RestoreTenantAgent(ctx, "ten_1", "agt_1", AgentRestoreRequest{ExpectedConfigurationRevision: 4}, "idem_rest_1")
	if err != nil || rest.Agent.Status != "active" || rest.PausedRoutineCount != 1 || gotRestoreIdem != "idem_rest_1" {
		t.Fatalf("RestoreTenantAgent: %+v idem=%q err=%v", rest, gotRestoreIdem, err)
	}

	comp, err := client.CompleteHelperGoal(ctx, "ten_1", "agt_1", "wi_1", HelperGoalCompleteRequest{ExpectedVersion: 2}, "idem_comp_1")
	if err != nil || comp.WorkItem.State != "resolved" || gotCompleteIdem != "idem_comp_1" {
		t.Fatalf("CompleteHelperGoal: %+v idem=%q err=%v", comp, gotCompleteIdem, err)
	}

	ks, err := client.CreateHelperKnowledgeSource(ctx, "ten_1", "agt_1", HelperKnowledgeSourceCreateRequest{
		SourceKind: "note", Title: "Receipt note", Content: "Warranty ends 2027",
	}, "idem_ks_1")
	if err != nil || ks.ID != "ks_1" || gotSourceIdem != "idem_ks_1" {
		t.Fatalf("CreateHelperKnowledgeSource: %+v idem=%q err=%v", ks, gotSourceIdem, err)
	}
	if err := client.DeleteHelperKnowledgeSource(ctx, "ten_1", "agt_1", "ks_1"); err != nil {
		t.Fatalf("DeleteHelperKnowledgeSource: %v", err)
	}

	targetID := "agt_2"
	hoPrev, err := client.PreviewHelperHandoff(ctx, "ten_1", "agt_1", HelperHandoffPreviewRequest{
		Mode:               "to_existing_helper",
		TargetAgentActorID: &targetID,
	})
	if err != nil || hoPrev.PayloadSHA256 != sha || hoPrev.IsolationNotice.CopiesChatHistory {
		t.Fatalf("PreviewHelperHandoff: %+v err=%v", hoPrev, err)
	}

	hoCommit, err := client.CommitHelperHandoff(ctx, "ten_1", "agt_1", HelperHandoffCommitRequest{
		Mode:                   "to_existing_helper",
		ConfirmedPayloadSHA256: hoPrev.PayloadSHA256,
		ConfirmedItems:         hoPrev.ConfirmedItems,
		TargetAgentActorID:     &targetID,
	}, "idem_ho_1")
	if err != nil || hoCommit.Handoff.ID != "ho_1" || gotHandoffIdem != "idem_ho_1" {
		t.Fatalf("CommitHelperHandoff: %+v idem=%q err=%v", hoCommit, gotHandoffIdem, err)
	}

	plan, err := client.PlanHelperIntake(ctx, "ten_1", HelperIntakePlanRequest{Intent: "Plan home repairs"})
	if err != nil || plan.SelectedPurpose != "one_time_goal" || !plan.ConsentRequired {
		t.Fatalf("PlanHelperIntake: %+v err=%v", plan, err)
	}

	fromConv, err := client.CreateOrReuseHelperFromConversation(ctx, "ten_1", HelperFromConversationRequest{
		Confirmed:        true,
		Action:           "create_helper",
		ConfirmedSummary: "Track repair quotes",
		Name:             "Repair Helper",
		HelperPurpose:    "one_time_goal",
	}, "idem_conv_1")
	if err != nil || fromConv.DirectRoomID != "rm_dm_3" || gotConvIdem != "idem_conv_1" {
		t.Fatalf("CreateOrReuseHelperFromConversation: %+v idem=%q err=%v", fromConv, gotConvIdem, err)
	}
}
