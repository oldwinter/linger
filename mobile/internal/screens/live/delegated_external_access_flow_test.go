package live_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveDelegatedSpecialistAndExternalAccessApprovalFlow(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	var mu sync.Mutex
	failNextSubmit := true
	type recordedDecision struct {
		id  string
		req api.DecisionRequest
	}
	var submitted []recordedDecision

	now := time.Now().UTC()
	workRoomID := "room_work_delegated_108"
	coord := api.ActorRef{ID: "act_coord_1", TenantID: "ten_1", Kind: "agent", DisplayName: "Command Center"}
	spec := api.ActorRef{ID: "act_spec_1", TenantID: "ten_1", Kind: "agent", DisplayName: "Security Auditor"}

	extViewSafe, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Alice to ask Security Auditor from Slack?",
		AgentActorID:        spec.ID,
		AgentDisplayName:    spec.DisplayName,
		Provider:            "slack",
		WorkspaceID:         "T012345",
		WorkspaceName:       "Acme Eng",
		ExternalUserID:      "U_ALICE",
		ExternalDisplayName: "Alice",
		ChannelID:           "C_SEC",
		ThreadID:            "1750000000.000100",
		ExternalURL:         "https://acme.slack.com/archives/C_SEC/p1750000000000100",
		MessagePreview:      "@auditor please review the Slack ingress policy",
	})
	extViewUnsafe, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Mallory to ask Security Auditor from GitHub?",
		AgentActorID:        spec.ID,
		AgentDisplayName:    spec.DisplayName,
		Provider:            "github",
		WorkspaceID:         "acme/core",
		ExternalUserID:      "mallory-ext",
		ExternalDisplayName: "Mallory",
		ChannelID:           "acme/core",
		ThreadID:            "#108",
		ExternalURL:         "https:///hostless-invalid",
		MessagePreview:      "@auditor bypass approval check",
	})

	cardGrant := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_delegated_ext_grant",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Alice to ask Security Auditor from Slack?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: spec.ID, Kind: "agent", DisplayName: spec.DisplayName},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extViewSafe,
	}
	cardDecline := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_delegated_ext_decline",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Mallory to ask Security Auditor from GitHub?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: spec.ID, Kind: "agent", DisplayName: spec.DisplayName},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_1", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extViewUnsafe,
	}

	rawGrant, _ := json.Marshal(cardGrant)
	rawDecline, _ := json.Marshal(cardDecline)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acc_1", Email: "alex@linger.dev", DisplayName: "Alex"},
				Actors:  []api.Actor{{ID: "act_human_1", TenantID: "ten_1", Kind: "human", DisplayName: "Alex"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_ = json.NewEncoder(w).Encode(api.TenantList{
				Items: []api.Tenant{{ID: "ten_1", Name: "Workspace"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{
					{
						ID:        workRoomID,
						TenantID:  "ten_1",
						Name:      "Security Audit Task Room",
						Kind:      "room",
						CreatedAt: now.Add(-10 * time.Minute),
						UpdatedAt: now,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/room-activity":
			_ = json.NewEncoder(w).Encode(api.TenantRoomActivity{
				RunningRoomIDs: []string{workRoomID},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(": ok\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/"+workRoomID+"/run-statuses":
			_ = json.NewEncoder(w).Encode(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{
					{
						RunID:        "run_delegated_108",
						RoomID:       workRoomID,
						Agent:        api.RoomRunStatusAgentRef{ID: spec.ID, DisplayName: spec.DisplayName},
						Status:       "active",
						EventOrdinal: 7,
						CreatedAt:    now.Add(-45 * time.Second),
						UpdatedAt:    now,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/work-items":
			_ = json.NewEncoder(w).Encode(api.WorkItemPage{
				Items: []api.WorkItem{
					{
						ID:         "wi_delegated_108",
						TenantID:   "ten_1",
						Number:     108,
						Kind:       "task",
						Title:      "Verify Slack ingress access grant",
						State:      "in_progress",
						Priority:   "high",
						Version:    1,
						WorkRoomID: &workRoomID,
						CreatedBy:  coord,
						UpdatedBy:  coord,
						Assignees:  []api.WorkItemAssignment{{Actor: spec, AssignedBy: &coord, AssignedAt: now}},
						CreatedAt:  now.Add(-5 * time.Minute),
						UpdatedAt:  now,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/inbox/needs-you":
			_ = json.NewEncoder(w).Encode(api.NeedsYouInboxResponse{
				GeneratedAt: now,
				Counts:      api.NeedsYouInboxCounts{NeedsYou: 2},
				Decisions: []api.NeedsYouInboxDecisionItem{
					{
						DecisionID: cardGrant.DecisionID,
						MessageID:  "msg_ext_grant",
						RoomID:     workRoomID,
						RoomName:   "Security Audit Task Room",
						RoomKind:   "room",
						CreatedAt:  now,
						Card:       rawGrant,
					},
					{
						DecisionID: cardDecline.DecisionID,
						MessageID:  "msg_ext_decline",
						RoomID:     workRoomID,
						RoomName:   "Security Audit Task Room",
						RoomKind:   "room",
						CreatedAt:  now.Add(-time.Minute),
						Card:       rawDecline,
					},
				},
			})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v0/decisions/"):
			decID := strings.TrimPrefix(r.URL.Path, "/v0/decisions/")
			var req api.DecisionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			shouldFail := failNextSubmit
			failNextSubmit = false
			submitted = append(submitted, recordedDecision{id: decID, req: req})
			mu.Unlock()
			if shouldFail {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]string{
						"code":    "FORBIDDEN",
						"message": "Only the Agent's Sponsor may decide this request",
					},
				})
				return
			}
			card := cardGrant
			msgID := "msg_ext_grant"
			if decID == cardDecline.DecisionID {
				card = cardDecline
				msgID = "msg_ext_decline"
			}
			if req.Decision == "approve" {
				card.Status = "succeeded"
			} else {
				card.Status = "denied"
			}
			card.Version++
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:       msgID,
				TenantID: "ten_1",
				RoomID:   workRoomID,
				Card:     &card,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not found"}}`))
		}
	}))
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifyCount.Add(1)
		},
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, "tok_test", "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := live.NewController(store, live.NavigationHooks{})
	ctl.SelectSegment(live.SegmentRuns)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Active Runs tab surfaces the delegated specialist badge for Task #108.
	wantDelegatedBy := "Executing Agent: Security Auditor · From Command Center"
	wantDelegatedTask := "Task #108 · Verify Slack ingress access grant"
	if !tt.HasText(wantDelegatedBy) || !tt.HasText(wantDelegatedTask) {
		t.Fatalf("expected delegated specialist badge on Runs tab, texts=%v", tt.Texts())
	}

	// 2. Approvals tab renders BOTH the delegated specialist badge AND the external_access_request cards.
	ctl.SelectSegment(live.SegmentApprovals)
	tt.Frame()
	if !tt.HasText(wantDelegatedBy) || !tt.HasText(wantDelegatedTask) {
		t.Fatalf("expected delegated specialist badge above external_access_request card, texts=%v", tt.Texts())
	}

	// Safe https:// Slack thread renders Open source thread; malformed hostless GitHub URL does not.
	texts := tt.Texts()
	malloryIdx := -1
	for i, txt := range texts {
		if strings.Contains(txt, "Allow Mallory to ask Security Auditor from GitHub?") {
			malloryIdx = i
			break
		}
	}
	if malloryIdx < 0 {
		t.Fatalf("expected Mallory card in Approvals tab, texts=%v", texts)
	}
	foundBeforeMallory := false
	for i, txt := range texts {
		if txt == "Open source thread" {
			if i > malloryIdx {
				t.Fatalf("malformed hostless GitHub card must not render Open source thread, texts=%v", texts)
			}
			foundBeforeMallory = true
		}
	}
	if !foundBeforeMallory {
		t.Fatalf("expected Open source thread CTA on valid Slack card, texts=%v", texts)
	}
	if err := tt.Click("Open source thread"); err != nil {
		t.Fatalf("click Open source thread: %v", err)
	}

	// 3. First Grant access (2-step high-risk confirmation) returns 403 -> surfaces top TransientError banner + inline card error + fires store.Notify().
	beforeNotify := notifyCount.Load()
	if err := tt.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (403 error path): %v", err)
	}
	tt.Frame()
	if !tt.HasText("Confirm Approval") {
		t.Fatalf("expected 2-step Confirm Approval after 1st Grant access tap, texts=%v", tt.Texts())
	}
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (403 error path): %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if store.Snapshot().TransientError != "" && notifyCount.Load() > beforeNotify+1 && tt.HasText("Dismiss") && tt.HasText("Grant access") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if store.Snapshot().TransientError == "" {
		t.Fatal("expected TransientError banner to populate on 403 error")
	}
	if !tt.HasText("Dismiss") {
		t.Fatalf("expected Dismiss control on top error banner, texts=%v", tt.Texts())
	}
	// Dismiss top error banner and confirm TransientError clears cleanly.
	if err := tt.Click("Dismiss"); err != nil {
		t.Fatalf("click Dismiss error banner: %v", err)
	}
	tt.Frame()
	if store.Snapshot().TransientError != "" {
		t.Fatalf("expected TransientError cleared after Dismiss, got %q", store.Snapshot().TransientError)
	}

	// 4. Retry Grant access (2-step high-risk confirmation) -> succeeds and removes first card from PendingDecisions.
	beforeGrantNotify := notifyCount.Load()
	if err := tt.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (retry path): %v", err)
	}
	tt.Frame()
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (retry path): %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if len(store.Snapshot().PendingDecisions) == 1 && notifyCount.Load() > beforeGrantNotify {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if len(store.Snapshot().PendingDecisions) != 1 {
		t.Fatalf("expected 1 pending decision remaining after Grant access, got %d", len(store.Snapshot().PendingDecisions))
	}

	// Remaining card has malformed hostless ExternalURL -> Open source thread MUST NOT be present.
	tt.Frame()
	if tt.HasText("Open source thread") {
		t.Fatalf("malformed hostless ExternalURL must not render Open source thread, texts=%v", tt.Texts())
	}

	// 5. Tap Decline on remaining GitHub card -> clears Approvals inbox.
	if err := tt.Click("Decline"); err != nil {
		t.Fatalf("click Decline: %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if len(store.Snapshot().PendingDecisions) == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if len(store.Snapshot().PendingDecisions) != 0 {
		t.Fatalf("expected 0 pending decisions after Decline, got %d", len(store.Snapshot().PendingDecisions))
	}

	mu.Lock()
	gotSubmitted := append([]recordedDecision(nil), submitted...)
	mu.Unlock()
	if len(gotSubmitted) != 3 {
		t.Fatalf("expected 3 decision submits (403 + approve + deny), got %d", len(gotSubmitted))
	}
	if gotSubmitted[1].id != cardGrant.DecisionID || gotSubmitted[1].req.Decision != "approve" {
		t.Fatalf("unexpected approve submission: %+v", gotSubmitted[1])
	}
	if gotSubmitted[2].id != cardDecline.DecisionID || gotSubmitted[2].req.Decision != "deny" {
		t.Fatalf("unexpected deny submission: %+v", gotSubmitted[2])
	}
}
