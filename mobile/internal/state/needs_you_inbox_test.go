package state_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func pairingURIForFakeServer(srv *testutil.FakeServer) string {
	hostPort := strings.TrimPrefix(srv.URL, "https://")
	tlsFlag := "1"
	if !srv.TLS {
		hostPort = strings.TrimPrefix(srv.URL, "http://")
		tlsFlag = "0"
	}
	host, port, _ := strings.Cut(hostPort, ":")
	uri := fmt.Sprintf("lingerx://pair?v=1&host=%s&port=%s&tls=%s&code=%s&name=Studio+Mac", host, port, tlsFlag, srv.PairCode)
	if srv.TLS && srv.Fingerprint != "" {
		uri += "&fp=" + srv.Fingerprint
	}
	return uri
}

func newPairedStoreForTest(t *testing.T, srv *testutil.FakeServer) *state.AppStore {
	t.Helper()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(st.Disconnect)

	if _, err := st.PairWithURI(context.Background(), pairingURIForFakeServer(srv), !srv.TLS); err != nil {
		t.Fatalf("PairWithURI: %v", err)
	}
	return st
}

func TestNeedsYouInboxRetiresLegacyRoomScanAndSupportsFlexTurnAndSnooze(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	// Add 15 rooms total so room #15 is well past the legacy 12-room cap.
	now := time.Now().UTC()
	srv.Rooms = nil
	for i := 1; i <= 15; i++ {
		srv.Rooms = append(srv.Rooms, api.RoomListItem{
			ID:        fmt.Sprintf("room_%02d", i),
			TenantID:  srv.TenantID,
			Kind:      "group",
			Name:      fmt.Sprintf("Room %02d", i),
			UpdatedAt: now,
		})
	}

	var mu sync.Mutex
	var listMessagesCalls int
	snoozed := map[string]time.Time{
		"decision:dec_snoozed": now.Add(2 * time.Hour),
	}
	var resumedStates []string
	var repliedTexts []string

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.Path
		if strings.HasPrefix(path, "/v0/rooms/") && strings.HasSuffix(path, "/messages") && r.Method == http.MethodGet {
			mu.Lock()
			listMessagesCalls++
			mu.Unlock()
			return false
		}
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you" && r.Method == http.MethodGet {
			mu.Lock()
			defer mu.Unlock()
			var decItems []map[string]any

			// Room #15 pending decision (past legacy 12-room cap!).
			dec15 := map[string]any{
				"decision_id": "dec_room15",
				"room_id":     "room_15",
				"room_name":   "Room 15",
				"snoozed":     false,
				"card": map[string]any{
					"card_type":   "decision_requested",
					"decision_id": "dec_room15",
					"kind":        "ask_user",
					"status":      "pending",
					"title":       "Approve Room 15 rollout",
					"summary":     "Needs explicit go-ahead",
				},
			}
			if until, ok := snoozed["decision:dec_room15"]; ok {
				dec15["snoozed"] = true
				dec15["snoozed_until"] = until.Format(time.RFC3339)
			}
			decItems = append(decItems, dec15)

			decSn := map[string]any{
				"decision_id": "dec_snoozed",
				"room_id":     "room_01",
				"room_name":   "Room 01",
				"snoozed":     false,
				"card": map[string]any{
					"card_type":   "decision_requested",
					"decision_id": "dec_snoozed",
					"kind":        "ask_user",
					"status":      "pending",
					"title":       "Already snoozed decision",
				},
			}
			if until, ok := snoozed["decision:dec_snoozed"]; ok {
				decSn["snoozed"] = true
				decSn["snoozed_until"] = until.Format(time.RFC3339)
			}
			decItems = append(decItems, decSn)

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"decisions": decItems,
				"waiting_work_items": []map[string]any{
					{
						"work_item": map[string]any{
							"id":          "wi_wait_1",
							"tenant_id":   srv.TenantID,
							"number":      42,
							"kind":        "task",
							"title":       "Wait for deploy verification",
							"state":       "waiting",
							"version":     3,
							"wait_reason": "Awaiting canary soak window",
							"wake_source": "manual",
							"created_at":  now.Format(time.RFC3339),
							"updated_at":  now.Format(time.RFC3339),
						},
						"origin_room_name": "Room 15",
						"needs_approval":   true,
					},
				},
				"herdr_terminals": []map[string]any{
					{
						"id":              "term_int_turn",
						"computer_id":     "comp_1",
						"computer_name":   "Studio Mac",
						"computer_online": true,
						"address":         "dev:0.1",
						"title":           "Build Shell",
						"status":          "blocked",
						"turn":            4, // Real TeamHub encodes turn as int64.
						"block_kind":      "approval",
						"block_reason":    "Confirm rm -rf dist",
						"tail":            "Proceed? [y/N]",
					},
					{
						"id":              "term_str_turn",
						"computer_id":     "comp_1",
						"computer_name":   "Studio Mac",
						"computer_online": true,
						"address":         "dev:0.2",
						"status":          "blocked",
						"turn":            "blocked", // Legacy fixture encodes turn as string.
						"block_reason":    "Enter token",
					},
				},
			})
			return true
		}
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you/snooze" && r.Method == http.MethodPost {
			var req struct {
				ItemKind     string `json:"item_kind"`
				ItemID       string `json:"item_id"`
				SnoozedUntil string `json:"snoozed_until"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return true
			}
			until, _ := time.Parse(time.RFC3339, req.SnoozedUntil)
			mu.Lock()
			snoozed[req.ItemKind+":"+req.ItemID] = until
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.NeedsYouSnoozeResponse{
				ItemKind:     req.ItemKind,
				ItemID:       req.ItemID,
				SnoozedUntil: &until,
			})
			return true
		}
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you/unsnooze" && r.Method == http.MethodPost {
			var req struct {
				ItemKind string `json:"item_kind"`
				ItemID   string `json:"item_id"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return true
			}
			mu.Lock()
			delete(snoozed, req.ItemKind+":"+req.ItemID)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.NeedsYouSnoozeResponse{
				ItemKind: req.ItemKind,
				ItemID:   req.ItemID,
			})
			return true
		}
		if path == "/v0/work-items/wi_wait_1/transitions" && r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			resumedStates = append(resumedStates, fmt.Sprint(body["state"]))
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.WorkItem{
				ID:        "wi_wait_1",
				TenantID:  srv.TenantID,
				Number:    42,
				Title:     "Wait for deploy verification",
				State:     "in_progress",
				Version:   4,
				CreatedAt: now,
				UpdatedAt: now,
			})
			return true
		}
		if path == "/companion/v1/herdr-core/terminal/send" && r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			repliedTexts = append(repliedTexts, fmt.Sprint(body["text"]))
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return true
		}
		return false
	})

	st := newPairedStoreForTest(t, srv)
	if err := st.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}

	snap := st.Snapshot()
	if !snap.NeedsYouAvailable {
		t.Fatal("expected NeedsYouAvailable == true when /inbox/needs-you succeeds")
	}
	mu.Lock()
	calls := listMessagesCalls
	mu.Unlock()
	if calls != 0 {
		t.Fatalf("expected 0 legacy ListMessages calls when /inbox/needs-you is supported, got %d", calls)
	}
	if len(snap.PendingDecisions) != 1 || snap.PendingDecisions[0].Card.DecisionID != "dec_room15" || snap.PendingDecisions[0].RoomID != "room_15" {
		t.Fatalf("expected active Room #15 decision only, got %+v", snap.PendingDecisions)
	}
	if len(snap.SnoozedDecisions) != 1 || snap.SnoozedDecisions[0].Card.DecisionID != "dec_snoozed" {
		t.Fatalf("expected 1 snoozed decision, got %+v", snap.SnoozedDecisions)
	}
	if len(snap.WaitingWorkItems) != 1 || snap.WaitingWorkItems[0].WorkItem.ID != "wi_wait_1" {
		t.Fatalf("expected 1 waiting work item, got %+v", snap.WaitingWorkItems)
	}
	if len(snap.BlockedTerminals) != 2 {
		t.Fatalf("expected 2 blocked terminals (int & string FlexTurn), got %+v", snap.BlockedTerminals)
	}
	if string(snap.BlockedTerminals[0].Turn) != "4" || string(snap.BlockedTerminals[1].Turn) != "blocked" {
		t.Fatalf("unexpected FlexTurn values: %q and %q", snap.BlockedTerminals[0].Turn, snap.BlockedTerminals[1].Turn)
	}

	// Snooze dec_room15 -> moves from PendingDecisions to SnoozedDecisions.
	until := api.ComputeSnoozeUntil(api.SnoozePreset1h, now)
	if !until.After(now) {
		t.Fatalf("ComputeSnoozeUntil(1h) = %v, want after %v", until, now)
	}
	if err := st.SnoozeNeedsYouItem(context.Background(), api.NeedsYouItemKindDecision, "dec_room15", until); err != nil {
		t.Fatalf("SnoozeNeedsYouItem: %v", err)
	}
	snap = st.Snapshot()
	if len(snap.PendingDecisions) != 0 || len(snap.SnoozedDecisions) != 2 {
		t.Fatalf("after snooze: pending=%d snoozed=%d, want 0 and 2", len(snap.PendingDecisions), len(snap.SnoozedDecisions))
	}

	// Unsnooze dec_snoozed -> returns to PendingDecisions.
	if err := st.UnsnoozeNeedsYouItem(context.Background(), api.NeedsYouItemKindDecision, "dec_snoozed"); err != nil {
		t.Fatalf("UnsnoozeNeedsYouItem: %v", err)
	}
	snap = st.Snapshot()
	if len(snap.PendingDecisions) != 1 || snap.PendingDecisions[0].Card.DecisionID != "dec_snoozed" {
		t.Fatalf("after unsnooze: pending=%+v", snap.PendingDecisions)
	}

	// Resume waiting work item -> PATCH state=in_progress.
	if _, err := st.ResumeWaitingWorkItem(context.Background(), "wi_wait_1", 3); err != nil {
		t.Fatalf("ResumeWaitingWorkItem: %v", err)
	}
	mu.Lock()
	gotResumed := append([]string(nil), resumedStates...)
	mu.Unlock()
	if len(gotResumed) != 1 || gotResumed[0] != "in_progress" {
		t.Fatalf("expected PATCH state=in_progress, got %v", gotResumed)
	}

	// Reply to blocked terminal -> sends text + enter.
	if err := st.ReplyBlockedTerminal(context.Background(), snap.BlockedTerminals[0], "y"); err != nil {
		t.Fatalf("ReplyBlockedTerminal: %v", err)
	}
	mu.Lock()
	gotReplies := append([]string(nil), repliedTexts...)
	mu.Unlock()
	if len(gotReplies) != 1 || gotReplies[0] != "y" {
		t.Fatalf("expected terminal reply 'y', got %v", gotReplies)
	}

	// Verify later_today and tomorrow presets also resolve into the future.
	for _, preset := range []string{api.SnoozePreset1h, api.SnoozePresetLaterToday, api.SnoozePresetTomorrow} {
		if got := api.ComputeSnoozeUntil(preset, now); !got.After(now) {
			t.Fatalf("ComputeSnoozeUntil(%q) = %v, want after %v", preset, got, now)
		}
	}
}

func TestNeedsYouInboxGracefulFallbackOnOlderHost(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	// Older host without /inbox/needs-you returns 404; legacy scan must still discover pending decisions.
	st := newPairedStoreForTest(t, srv)
	if err := st.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	snap := st.Snapshot()
	if snap.NeedsYouAvailable {
		t.Fatal("expected NeedsYouAvailable == false on host without /inbox/needs-you")
	}
	if len(snap.PendingDecisions) == 0 {
		t.Fatal("expected fallback room scan to populate PendingDecisions")
	}
}

func TestRefreshActiveHostFetchesRoutinesAcrossAllRooms(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	now := time.Now().UTC()
	srv.Rooms = []api.RoomListItem{
		{ID: "room_a", TenantID: srv.TenantID, Kind: "group", Name: "Room A", UpdatedAt: now},
		{ID: "room_b", TenantID: srv.TenantID, Kind: "group", Name: "Room B", UpdatedAt: now},
		{ID: "room_c", TenantID: srv.TenantID, Kind: "group", Name: "Room C", UpdatedAt: now},
	}

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v0/rooms/") && strings.HasSuffix(r.URL.Path, "/routines") {
			roomID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v0/rooms/"), "/routines")
			var items []api.Routine
			switch roomID {
			case "room_a":
				items = []api.Routine{
					{ID: "rt_a1", RoomID: "room_a", Name: "Alpha Standup", Enabled: true, CreatedAt: now, UpdatedAt: now},
				}
			case "room_b":
				items = []api.Routine{
					{ID: "rt_b1", RoomID: "room_b", Name: "Beta Digest", Enabled: true, CreatedAt: now, UpdatedAt: now},
					{ID: "rt_a1", RoomID: "room_a", Name: "Alpha Standup", Enabled: true, CreatedAt: now, UpdatedAt: now}, // duplicate to test dedup
				}
			case "room_c":
				items = []api.Routine{
					{ID: "rt_c1", RoomID: "room_c", Name: "Gamma Check", Enabled: false, CreatedAt: now, UpdatedAt: now},
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoutineList{Items: items})
			return true
		}
		return false
	})

	st := newPairedStoreForTest(t, srv)
	if err := st.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}

	snap := st.Snapshot()
	if len(snap.Routines) != 3 {
		t.Fatalf("expected 3 deduplicated routines across all 3 rooms, got %d: %+v", len(snap.Routines), snap.Routines)
	}
	seen := map[string]bool{}
	for _, rt := range snap.Routines {
		seen[rt.ID] = true
	}
	for _, want := range []string{"rt_a1", "rt_b1", "rt_c1"} {
		if !seen[want] {
			t.Fatalf("missing routine %q from multi-room fetch; got %+v", want, snap.Routines)
		}
	}
}

func TestPairWithURIReportsCurrentAppVersion(t *testing.T) {
	origBuild := updater.BuildVersion
	updater.BuildVersion = "2.9.4-test"
	t.Cleanup(func() { updater.BuildVersion = origBuild })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var mu sync.Mutex
	var gotAppVersion string
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/pair" && r.Method == http.MethodPost {
			var body api.PairRequest
			if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
				mu.Lock()
				gotAppVersion = body.AppVersion
				mu.Unlock()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.PairResponse{
				DeviceID:       srv.DeviceID,
				Token:          srv.ValidToken,
				HostID:         srv.HostID,
				HostName:       srv.HostName,
				TLSFingerprint: srv.Fingerprint,
				TenantID:       srv.TenantID,
				APIVersion:     "v0",
				SessionMode:    "bearer",
			})
			return true
		}
		return false
	})

	_ = newPairedStoreForTest(t, srv)

	mu.Lock()
	got := gotAppVersion
	mu.Unlock()
	if got != "2.9.4-test" {
		t.Fatalf("pair app_version = %q, want %q (not hardcoded 0.1.0)", got, "2.9.4-test")
	}
}
