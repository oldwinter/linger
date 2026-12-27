package state

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
)

func newTestAppStore(t *testing.T, onNav func(tab int, path string)) *AppStore {
	t.Helper()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
		OnNavigate:  onNav,
	})
	t.Cleanup(store.Disconnect)
	return store
}

func TestHandleLiveRoomEventNestedTeamHubPayloadAndPhase2BFields(t *testing.T) {
	t.Parallel()
	store := newTestAppStore(t, nil)
	now := time.Now().UTC().Truncate(time.Second)

	// 1. Newly interrupted resumable aborted run delivered via TeamHub nested envelope.
	abortedEv := api.RoomEventEnvelope{
		RoomID:     "room_1",
		EventType:  "agent_run.status_changed",
		OccurredAt: now,
		Payload: json.RawMessage(`{
			"kind": "agent_run.status_changed",
			"run": {
				"run_id": "run_interrupted_0",
				"room_id": "room_1",
				"agent": {"id": "agent_1", "display_name": "Another Me"},
				"status": "aborted",
				"event_ordinal": 3,
				"replied": false,
				"resume_available": true,
				"recovery_suppression_reason": "manual_quit",
				"recovery_interrupted_cause": "manual_quit",
				"recovery_attempt_number": 1,
				"recovery_max_attempts": 2
			}
		}`),
	}
	store.handleLiveRoomEvent(context.Background(), 0, abortedEv)

	snap := store.Snapshot()
	if len(snap.ActiveRuns) != 1 {
		t.Fatalf("expected 1 resumable aborted run in ActiveRuns, got %d", len(snap.ActiveRuns))
	}
	r0 := snap.ActiveRuns[0]
	if r0.RunID != "run_interrupted_0" || r0.Status != "aborted" || r0.ResumeAvailable == nil || !*r0.ResumeAvailable {
		t.Fatalf("unexpected aborted run record: %+v", r0)
	}
	if r0.RecoverySuppressionReason == nil || *r0.RecoverySuppressionReason != "manual_quit" {
		t.Fatalf("missing recovery_suppression_reason: %+v", r0)
	}
	if r0.RecoveryInterruptedCause == nil || *r0.RecoveryInterruptedCause != "manual_quit" {
		t.Fatalf("missing recovery_interrupted_cause: %+v", r0)
	}
	if r0.RecoveryAttemptNumber == nil || *r0.RecoveryAttemptNumber != 1 || r0.RecoveryMaxAttempts == nil || *r0.RecoveryMaxAttempts != 2 {
		t.Fatalf("missing recovery attempt bounds: %+v", r0)
	}

	// 2. Auto-resumed active run delivered via TeamHub nested envelope.
	resumedEv := api.RoomEventEnvelope{
		RoomID:     "room_1",
		EventType:  "agent_run.status_changed",
		OccurredAt: now.Add(2 * time.Second),
		Payload: json.RawMessage(`{
			"kind": "agent_run.status_changed",
			"run": {
				"run_id": "run_resumed_1",
				"room_id": "room_1",
				"agent": {"id": "agent_1", "display_name": "Another Me"},
				"status": "active",
				"event_ordinal": 4,
				"replied": false,
				"recovery_origin": "auto_restart",
				"resumed_from_run_id": "run_interrupted_0",
				"resume_available": false,
				"recovery_interrupted_cause": "update_install",
				"recovery_attempt_number": 2,
				"recovery_max_attempts": 2
			}
		}`),
	}
	store.handleLiveRoomEvent(context.Background(), 0, resumedEv)

	snap = store.Snapshot()
	if len(snap.ActiveRuns) != 2 {
		t.Fatalf("expected 2 runs in ActiveRuns, got %d", len(snap.ActiveRuns))
	}
	var foundResumed *api.RoomRunStatus
	for i := range snap.ActiveRuns {
		if snap.ActiveRuns[i].RunID == "run_resumed_1" {
			foundResumed = &snap.ActiveRuns[i]
			break
		}
	}
	if foundResumed == nil || foundResumed.RecoveryOrigin == nil || *foundResumed.RecoveryOrigin != "auto_restart" {
		t.Fatalf("expected auto_restart recovery_origin on run_resumed_1, got %+v", foundResumed)
	}
	if foundResumed.ResumedFromRunID == nil || *foundResumed.ResumedFromRunID != "run_interrupted_0" {
		t.Fatalf("expected resumed_from_run_id on run_resumed_1, got %+v", foundResumed)
	}
}

func TestRefreshActiveHostPreservesFailedRoomsAndCurrentRoomResumeRuns(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	resumeAvail := true
	cause := "host_restart"
	var mu sync.Mutex
	resumeStatus := "not_resumable"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v0/me":
			_, _ = w.Write([]byte(`{"account":{"id":"acct_1","email":"u@example.com","display_name":"Alex"},"memberships":[{"tenant_id":"ten_1","role":"owner"}]}`))
		case r.URL.Path == "/v0/tenants":
			_, _ = w.Write([]byte(`{"items":[{"id":"ten_1","name":"Home"}]}`))
		case r.URL.Path == "/v0/tenants/ten_1/room-activity":
			_ = json.NewEncoder(w).Encode(api.TenantRoomActivity{
				RunningRoomIDs: []string{},
				FailedRoomIDs:  []string{"room_failed"},
			})
		case r.URL.Path == "/v0/rooms/room_failed/run-statuses":
			_ = json.NewEncoder(w).Encode(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{{
					RunID:                    "run_failed_resumable",
					RoomID:                   "room_failed",
					Agent:                    api.RoomRunStatusAgentRef{ID: "ag_1", DisplayName: "Helper"},
					Status:                   "aborted",
					ResumeAvailable:          &resumeAvail,
					RecoveryInterruptedCause: &cause,
					CreatedAt:                now.Add(-time.Minute),
					UpdatedAt:                now,
				}},
			})
		case r.URL.Path == "/v0/rooms/room_open/run-statuses":
			_ = json.NewEncoder(w).Encode(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{{
					RunID:                    "run_open_resumable",
					RoomID:                   "room_open",
					Agent:                    api.RoomRunStatusAgentRef{ID: "ag_1", DisplayName: "Helper"},
					Status:                   "aborted",
					ResumeAvailable:          &resumeAvail,
					RecoveryInterruptedCause: &cause,
					CreatedAt:                now.Add(-2 * time.Minute),
					UpdatedAt:                now.Add(-time.Second),
				}},
			})
		case r.URL.Path == "/v0/rooms/room_open/messages":
			_ = json.NewEncoder(w).Encode(api.MessagePage{Items: []api.Message{}, SnapshotRoomSeq: 1})
		case strings.HasPrefix(r.URL.Path, "/v1/rooms/room_open/runs/") && strings.HasSuffix(r.URL.Path, "/resume") && r.Method == http.MethodPost:
			mu.Lock()
			st := resumeStatus
			mu.Unlock()
			var newID *string
			if st == "resumed" || st == "already_resumed" {
				id := "run_resumed_42"
				newID = &id
			}
			_ = json.NewEncoder(w).Encode(api.RoomRunResumeResult{
				SourceRunID:  "run_open_resumable",
				Status:       st,
				ResumedRunID: newID,
			})
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"items":[]}`))
		}
	}))
	defer srv.Close()

	store := newTestAppStore(t, nil)
	profile := config.HostProfile{
		ID:             "host_test",
		Name:           "Test Hub",
		PrimaryURL:     srv.URL,
		AllowPlainHTTP: true,
	}
	if err := store.cfg.UpsertHost(profile); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := store.cfg.SetActiveHost(profile.ID); err != nil {
		t.Fatalf("SetActiveHost: %v", err)
	}
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	store.mu.Lock()
	store.client = client
	store.tenantID = "ten_1"
	store.identityHostID = profile.ID
	store.routineSession = &routineSession{tenant: "ten_1"}
	store.roomBodies.current = "room_open"
	store.mu.Unlock()

	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	runs := store.Snapshot().ActiveRuns
	foundFailed, foundOpen := false, false
	for _, r := range runs {
		if r.RunID == "run_failed_resumable" && r.ResumeAvailable != nil && *r.ResumeAvailable {
			foundFailed = true
		}
		if r.RunID == "run_open_resumable" && r.ResumeAvailable != nil && *r.ResumeAvailable {
			foundOpen = true
		}
	}
	if !foundFailed || !foundOpen {
		t.Fatalf("RefreshActiveHost wiped resumable runs: foundFailed=%v foundOpen=%v runs=%+v", foundFailed, foundOpen, runs)
	}

	// Verify all 4 HTTP 200 ResumeRun outcomes (#1226).
	cases := []struct {
		status        string
		wantMsg       string
		wantErr       string
		forbidResumed bool
	}{
		{status: "not_resumable", wantErr: i18n.T("state.toast.run_not_resumable"), forbidResumed: true},
		{status: "already_resumed", wantMsg: i18n.T("state.toast.run_already_resumed")},
		{status: "already_active", wantMsg: i18n.T("state.toast.run_already_active")},
		{status: "resumed", wantMsg: i18n.T("state.toast.run_resumed")},
	}
	for _, tc := range cases {
		mu.Lock()
		resumeStatus = tc.status
		mu.Unlock()
		store.SetStatusMessage("")
		store.SetTransientError("")

		res, err := store.ResumeRun(context.Background(), "room_open", "run_open_resumable", "req_"+tc.status)
		if err != nil {
			t.Fatalf("ResumeRun(%s): %v", tc.status, err)
		}
		if res.Status != tc.status {
			t.Fatalf("ResumeRun(%s) status=%q", tc.status, res.Status)
		}
		snap := store.Snapshot()
		if tc.forbidResumed && snap.StatusMessage == i18n.T("state.toast.run_resumed") {
			t.Fatalf("ResumeRun(%s) falsely reported run_resumed toast", tc.status)
		}
		if tc.wantMsg != "" && snap.StatusMessage != tc.wantMsg {
			t.Fatalf("ResumeRun(%s) StatusMessage=%q, want %q", tc.status, snap.StatusMessage, tc.wantMsg)
		}
		if tc.wantErr != "" && snap.TransientError != tc.wantErr {
			t.Fatalf("ResumeRun(%s) TransientError=%q, want %q", tc.status, snap.TransientError, tc.wantErr)
		}
	}
}

func TestHandlePushOpenedBiometricLockAndRoomIDValidation(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var navPaths []string
	store := newTestAppStore(t, func(_ int, p string) {
		mu.Lock()
		navPaths = append(navPaths, p)
		mu.Unlock()
	})

	// Clear initial startup navigation (/more/connect when no host is configured).
	mu.Lock()
	navPaths = nil
	mu.Unlock()

	// 1. Biometric lock blocks tab/deeplink mutation completely (#1325).
	initialTab := store.Snapshot().ActiveTab
	store.SetBiometricLocked(true)
	store.HandlePushOpened(pushbridge.PushHandle{
		Kind:    "terminal_blocked",
		RoomID:  "needs_you",
		EventID: "term_spoof",
	})
	store.HandlePushOpened(pushbridge.PushHandle{
		Kind:       "decision",
		DecisionID: "dec_attacker_99",
		RoomID:     "room_victim",
		EventID:    "evt_1",
	})
	lockedSnap := store.Snapshot()
	if lockedSnap.ActiveTab != initialTab || lockedSnap.PendingDeepLink != "" {
		t.Fatalf("biometric-locked HandlePushOpened mutated state: tab=%d (want %d) pending=%q", lockedSnap.ActiveTab, initialTab, lockedSnap.PendingDeepLink)
	}

	// 2. When unlocked, malformed/traversal RoomID is rejected fail-closed without navigating.
	store.SetBiometricLocked(false)
	for _, badRoomID := range []string{"../settings/security", "room_1?admin=1", "room/sub", "room with spaces"} {
		store.HandlePushOpened(pushbridge.PushHandle{
			Kind:   "reply",
			RoomID: badRoomID,
		})
	}
	mu.Lock()
	badNavCount := len(navPaths)
	mu.Unlock()
	if badNavCount != 0 {
		t.Fatalf("expected invalid RoomID push handles to be rejected without navigating, got %v", navPaths)
	}

	// 3. Valid unlocked RoomID routes cleanly.
	store.HandlePushOpened(pushbridge.PushHandle{
		Kind:   "reply",
		RoomID: "room_valid_42",
	})
	mu.Lock()
	gotPaths := append([]string(nil), navPaths...)
	mu.Unlock()
	if len(gotPaths) != 1 || gotPaths[0] != "/rooms/room_valid_42" {
		t.Fatalf("valid RoomID navigation paths = %v, want [/rooms/room_valid_42]", gotPaths)
	}
}
