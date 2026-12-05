package pushbridge_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakeAndroidProgressNotifier struct {
	mu      sync.Mutex
	shown   []pushbridge.AndroidProgressNotification
	cancels []string
}

func (f *fakeAndroidProgressNotifier) ShowOrUpdate(n pushbridge.AndroidProgressNotification) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.shown = append(f.shown, n)
	return nil
}

func (f *fakeAndroidProgressNotifier) Cancel(hostID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cancels = append(f.cancels, hostID)
	return nil
}

func TestParseTokenSupportsAPNsLiveActivity(t *testing.T) {
	t.Parallel()

	hex64 := strings.Repeat("ab", 32)
	parsed, ok := pushbridge.ParseToken("apns-la:" + hex64)
	if !ok {
		t.Fatal("expected apns-la token to parse cleanly")
	}
	if parsed.Kind != pushbridge.TokenKindAPNsLiveActivity || parsed.Platform != "ios_liveactivity" || parsed.Canonical != "apns-la:"+hex64 {
		t.Fatalf("unexpected parsed apns-la token: %+v", parsed)
	}
	if _, ok := pushbridge.ParseToken("apns-la:not-hex!"); ok {
		t.Fatal("expected invalid hex apns-la token to be rejected")
	}
}

func TestParseLiveActivityPushFlatFCMAndNestedAPNs(t *testing.T) {
	t.Parallel()

	fcmRaw := []byte(`{
		"kind": "liveactivity",
		"event": "start",
		"timestamp": "1760000100",
		"host_id": "host_mac_1",
		"host_name": "Mac Studio\n\u202eHidden",
		"room_id": "room_general",
		"event_id": "evt_10",
		"decision_id": "dec_42",
		"active_count": "2",
		"primary_agent_label": "Build Engineer with an intentionally very long label beyond 32 runes",
		"state": "needs_you",
		"progress_current": "3",
		"progress_total": "5",
		"needs_you_count": "1",
		"risk_tier": "high"
	}`)
	got, ok := pushbridge.ParseLiveActivityPush(fcmRaw)
	if !ok {
		t.Fatal("expected flat FCM liveactivity payload to parse")
	}
	if got.Event != pushbridge.LiveActivityEventStart || got.State != "needs_you" || got.RiskTier != "high" {
		t.Fatalf("unexpected flat FCM payload: %+v", got)
	}
	if strings.ContainsAny(got.HostName, "\n\u202e") {
		t.Fatalf("expected HostName sanitized, got %q", got.HostName)
	}
	if len([]rune(got.PrimaryAgentLabel)) > 32 {
		t.Fatalf("expected PrimaryAgentLabel capped to 32 runes, got %d (%q)", len([]rune(got.PrimaryAgentLabel)), got.PrimaryAgentLabel)
	}
	if !strings.HasPrefix(got.DeepLinkURI(), "lingerx://approval/dec_42") {
		t.Fatalf("expected decision deep link, got %q", got.DeepLinkURI())
	}

	apnsRaw := []byte(`{
		"aps": {
			"event": "update",
			"timestamp": 1760000200,
			"content-state": {
				"active_count": 1,
				"primary_agent_label": "Mobile Specialist",
				"state": "working",
				"progress_current": 4,
				"progress_total": 5,
				"needs_you_count": 0,
				"risk_tier": "low",
				"handle": {
					"host_id": "host_mac_1",
					"room_id": "room_general",
					"event_id": "evt_11"
				}
			}
		}
	}`)
	gotAPNs, ok := pushbridge.ParseLiveActivityPush(apnsRaw)
	if !ok {
		t.Fatal("expected nested APNs liveactivity envelope to parse")
	}
	if gotAPNs.Event != pushbridge.LiveActivityEventUpdate || gotAPNs.ProgressCurrent != 4 || !strings.HasPrefix(gotAPNs.DeepLinkURI(), "lingerx://room/room_general") {
		t.Fatalf("unexpected nested APNs payload: %+v", gotAPNs)
	}

	if _, ok := pushbridge.ParseLiveActivityPush([]byte(`{"kind":"liveactivity","event":"invalid","state":"working"}`)); ok {
		t.Fatal("expected unknown event to fail parsing")
	}
	if _, ok := pushbridge.ParseLiveActivityPush([]byte(`{"kind":"liveactivity","event":"start","state":"bogus_state"}`)); ok {
		t.Fatal("expected unknown state to fail parsing")
	}
}

func TestHandoffProgressTrackerLifecycleZeroZombies(t *testing.T) {
	t.Parallel()

	notifier := &fakeAndroidProgressNotifier{}
	var states []*pushbridge.LiveHandoffState
	tracker := pushbridge.NewHandoffProgressTracker(notifier, func(st *pushbridge.LiveHandoffState) {
		states = append(states, st)
	})

	startPayload := pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         1000,
		HostID:            "host_mac_1",
		RoomID:            "room_general",
		ActiveCount:       2,
		PrimaryAgentLabel: "Mobile Specialist",
		State:             "working",
		ProgressCurrent:   1,
		ProgressTotal:     4,
		RiskTier:          "low",
	}
	st := tracker.Apply(startPayload)
	if st == nil || !st.Active || len(notifier.shown) != 1 || !notifier.shown[0].Ongoing {
		t.Fatalf("expected active ongoing Android notification on start, st=%+v shown=%+v", st, notifier.shown)
	}

	// Out-of-order stale timestamp must be ignored.
	stale := startPayload
	stale.Event = pushbridge.LiveActivityEventUpdate
	stale.Timestamp = 900
	stale.ProgressCurrent = 3
	st = tracker.Apply(stale)
	if st == nil || st.Payload.ProgressCurrent != 1 {
		t.Fatalf("expected stale timestamp ignored, got %+v", st)
	}

	// Valid update advances progress.
	upd := startPayload
	upd.Event = pushbridge.LiveActivityEventUpdate
	upd.Timestamp = 1010
	upd.ProgressCurrent = 3
	upd.NeedsYouCount = 1
	upd.DecisionID = "dec_1"
	upd.RiskTier = "high"
	st = tracker.Apply(upd)
	if st == nil || st.Payload.ProgressCurrent != 3 || !strings.HasPrefix(st.DeepLinkURI, "lingerx://approval/dec_1") {
		t.Fatalf("expected updated active state with approval deep link, got %+v", st)
	}

	// End event clears state and cancels Android ongoing notification (zero zombies).
	end := upd
	end.Event = pushbridge.LiveActivityEventEnd
	end.Timestamp = 1020
	end.DismissalDate = 1020
	end.ActiveCount = 0
	end.NeedsYouCount = 0
	st = tracker.Apply(end)
	if st != nil || tracker.Active() != nil {
		t.Fatalf("expected nil active state after end event, got %+v", st)
	}
	if len(notifier.cancels) != 1 || notifier.cancels[0] != "host_mac_1" {
		t.Fatalf("expected AndroidProgressNotifier.Cancel(host_mac_1), got %+v", notifier.cancels)
	}
}

func TestManagerSyncAndClearLiveActivityGrantAndPushTapRouting(t *testing.T) {
	t.Parallel()

	relayPush := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     "sealed_la_grant",
			ExpiresAt: "2030-01-01T00:00:00Z",
		})
	}))
	defer relayPush.Close()

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	mgr := pushbridge.NewManager(pushbridge.Options{
		HTTPClient: relayPush.Client(),
	})

	host := config.HostProfile{
		ID:             "host_local",
		RelayHostID:    "0123456789abcdef0123456789abcdef",
		PushServiceURL: relayPush.URL,
	}
	enabled := true
	resp, err := mgr.SyncLiveActivityGrant(
		context.Background(),
		cl,
		host,
		"en",
		api.LiveActivityTokenKindPushToStart,
		"apns-la:"+strings.Repeat("cd", 32),
		"",
		&enabled,
	)
	if err != nil {
		t.Fatalf("SyncLiveActivityGrant: %v", err)
	}
	if resp.Grant != "sealed_la_grant" || !mgr.Status().LiveActivityGrantActive {
		t.Fatalf("expected active LiveActivity grant status, resp=%+v status=%+v", resp, mgr.Status())
	}

	if err := mgr.ClearLiveActivityGrant(context.Background(), cl, ""); err != nil {
		t.Fatalf("ClearLiveActivityGrant: %v", err)
	}
	if mgr.Status().LiveActivityGrantActive {
		t.Fatal("expected LiveActivityGrantActive cleared after delete-all")
	}

	// Verify incoming liveactivity message updates tracker and tap routes deep link.
	var openedURI string
	var latestState *pushbridge.LiveHandoffState
	mgr.SetLiveActivityCallbacks(func(st *pushbridge.LiveHandoffState) {
		latestState = st
	}, func(rawURI string) {
		openedURI = rawURI
	})

	payload, ok := pushbridge.ParseLiveActivityPush([]byte(`{
		"kind":"liveactivity","event":"start","timestamp":2000,
		"host_id":"host_local","room_id":"room_general","decision_id":"dec_88",
		"active_count":1,"primary_agent_label":"Code Agent","state":"needs_you",
		"progress_current":2,"progress_total":3,"needs_you_count":1,"risk_tier":"high"
	}`))
	if !ok {
		t.Fatal("ParseLiveActivityPush failed")
	}
	mgr.HandoffTracker().Apply(payload)
	if latestState == nil || !latestState.Active {
		t.Fatalf("expected active handoff state callback, got %+v", latestState)
	}
	if openedURI != "" {
		t.Fatalf("expected openedURI empty before tap, got %q", openedURI)
	}
}
