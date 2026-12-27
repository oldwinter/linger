package pushbridge_test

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

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakeAndroidProgressNotifier struct {
	mu             sync.Mutex
	shown          []pushbridge.AndroidProgressNotification
	cancels        []string
	stampedCancels []pushbridge.AndroidProgressCancelRequest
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

func (f *fakeAndroidProgressNotifier) CancelStamped(req pushbridge.AndroidProgressCancelRequest) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cancels = append(f.cancels, req.HostID)
	f.stampedCancels = append(f.stampedCancels, req)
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

type fakeLiveActivityProvider struct {
	mu      sync.Mutex
	onMsg   func([]byte)
	onOpen  func([]byte)
	onToken func(string)
}

func (f *fakeLiveActivityProvider) Configure(context.Context, pushbridge.FirebaseConfig) error {
	return nil
}
func (f *fakeLiveActivityProvider) Register(context.Context) (string, error) {
	return "ExpoPushToken[live_activity_test_tok_1234]", nil
}
func (f *fakeLiveActivityProvider) OnToken(fn func(string)) func() {
	f.mu.Lock()
	f.onToken = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakeLiveActivityProvider) OnMessage(fn func([]byte)) func() {
	f.mu.Lock()
	f.onMsg = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakeLiveActivityProvider) OnOpened(fn func([]byte)) func() {
	f.mu.Lock()
	f.onOpen = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakeLiveActivityProvider) emitMessage(raw []byte) {
	f.mu.Lock()
	cb := f.onMsg
	f.mu.Unlock()
	if cb != nil {
		cb(raw)
	}
}

func TestManagerOnMessageGatesLiveActivityAndFencesOldGeneration(t *testing.T) {
	t.Parallel()

	notifier := &fakeAndroidProgressNotifier{}
	prov := &fakeLiveActivityProvider{}
	mgr := pushbridge.NewManager(pushbridge.Options{
		Provider:                prov,
		AndroidProgressNotifier: notifier,
	})

	var (
		allowedHost atomic.Value
		currentGen  atomic.Uint64
		locked      atomic.Bool
		msgCount    atomic.Int32
	)
	allowedHost.Store("host_a")
	currentGen.Store(1)
	locked.Store(true)

	mgr.SetLiveActivityAuthorizer(func(p pushbridge.LiveActivityPushPayload) (uint64, bool) {
		if locked.Load() {
			return 0, false
		}
		if p.HostID != allowedHost.Load().(string) {
			return 0, false
		}
		return currentGen.Load(), true
	})
	mgr.Start(nil, func(_ pushbridge.PushHandle) {
		msgCount.Add(1)
	}, nil)
	defer mgr.Close()

	makePayload := func(hostID string, ts int64, label string) []byte {
		raw, _ := json.Marshal(map[string]any{
			"kind":                pushbridge.KindLiveActivity,
			"event":               pushbridge.LiveActivityEventStart,
			"timestamp":           ts,
			"host_id":             hostID,
			"room_id":             "room_1",
			"active_count":        1,
			"primary_agent_label": label,
			"state":               "working",
			"risk_tier":           "low",
		})
		return raw
	}

	// 1. Locked state must discard incoming OnMessage liveactivity payloads before tracker/notifier.
	prov.emitMessage(makePayload("host_a", 1000, "Locked Secret"))
	notifier.mu.Lock()
	shownLocked := len(notifier.shown)
	notifier.mu.Unlock()
	if shownLocked != 0 || mgr.HandoffTracker().Active() != nil || msgCount.Load() != 0 {
		t.Fatalf("locked OnMessage leaked liveactivity: shown=%d active=%+v msgs=%d", shownLocked, mgr.HandoffTracker().Active(), msgCount.Load())
	}

	// 2. Unlocked, wrong host must be discarded before tracker/notifier.
	locked.Store(false)
	prov.emitMessage(makePayload("host_other", 1001, "Wrong Workspace"))
	notifier.mu.Lock()
	shownWrong := len(notifier.shown)
	notifier.mu.Unlock()
	if shownWrong != 0 || mgr.HandoffTracker().Active() != nil || msgCount.Load() != 0 {
		t.Fatalf("cross-workspace OnMessage leaked liveactivity: shown=%d active=%+v msgs=%d", shownWrong, mgr.HandoffTracker().Active(), msgCount.Load())
	}

	// 3. Unlocked, matching host and generation succeeds.
	prov.emitMessage(makePayload("host_a", 1002, "Host A Active"))
	notifier.mu.Lock()
	shownOK := len(notifier.shown)
	notifier.mu.Unlock()
	if shownOK != 1 || mgr.HandoffTracker().Active() == nil || msgCount.Load() != 1 {
		t.Fatalf("authorized OnMessage did not deliver: shown=%d active=%+v msgs=%d", shownOK, mgr.HandoffTracker().Active(), msgCount.Load())
	}

	// 4. Fencing to generation 2 discards any payload carrying old generation 1.
	mgr.FenceWorkspace(2)
	if st, ok := mgr.ApplyLiveActivity(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventUpdate,
		Timestamp:         1003,
		HostID:            "host_a",
		RoomID:            "room_1",
		ActiveCount:       1,
		PrimaryAgentLabel: "Old Gen 1",
		State:             "working",
		RiskTier:          "low",
	}); ok || st != nil {
		t.Fatalf("stale generation payload was not fenced: ok=%v st=%+v", ok, st)
	}

	// 5. ResetWorkspaceState clears tracker and cancels AndroidProgressNotifier asynchronously.
	mgr.ResetWorkspaceState()
	if mgr.HandoffTracker().Active() != nil {
		t.Fatalf("expected tracker cleared on ResetWorkspaceState, got %+v", mgr.HandoffTracker().Active())
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		notifier.mu.Lock()
		cancels := len(notifier.cancels)
		notifier.mu.Unlock()
		if cancels >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for AndroidProgressNotifier.Cancel after ResetWorkspaceState")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestManagerSessionAuthorizerStampsAndroidProgressNotificationAtSource(t *testing.T) {
	t.Parallel()

	notifier := &fakeAndroidProgressNotifier{}
	prov := &fakeLiveActivityProvider{}
	mgr := pushbridge.NewManager(pushbridge.Options{
		Provider:                prov,
		AndroidProgressNotifier: notifier,
	})

	const relayHost32 = "0123456789abcdef0123456789abcdef"
	var currentEpoch atomic.Uint64
	var currentPrivacyEpoch atomic.Uint64
	currentEpoch.Store(7)
	currentPrivacyEpoch.Store(3)

	mgr.SetLiveActivitySessionAuthorizer(func(p pushbridge.LiveActivityPushPayload) (pushbridge.LiveActivitySessionStamp, bool) {
		if p.HostID != relayHost32 {
			return pushbridge.LiveActivitySessionStamp{}, false
		}
		return pushbridge.LiveActivitySessionStamp{
			WorkspaceGeneration: currentEpoch.Load(),
			WorkspaceScope:      "scope_alpha",
			HostProfileID:       "relay_0123456789ab",
			PrivacyEpoch:        currentPrivacyEpoch.Load(),
		}, true
	})
	mgr.Start(nil, nil, nil)
	defer mgr.Close()

	raw, _ := json.Marshal(map[string]any{
		"kind":                pushbridge.KindLiveActivity,
		"event":               pushbridge.LiveActivityEventStart,
		"timestamp":           2000,
		"host_id":             relayHost32,
		"room_id":             "room_1",
		"active_count":        1,
		"primary_agent_label": "Relay Worker",
		"state":               "working",
		"progress_current":    1,
		"progress_total":      3,
		"risk_tier":           "low",
	})
	prov.emitMessage(raw)

	notifier.mu.Lock()
	if len(notifier.shown) != 1 {
		notifier.mu.Unlock()
		t.Fatalf("expected 1 AndroidProgressNotification, got %d", len(notifier.shown))
	}
	got := notifier.shown[0]
	notifier.mu.Unlock()

	if got.SessionEpoch != 7 || got.WorkspaceScope != "scope_alpha" || got.HostProfileID != "relay_0123456789ab" || got.PrivacyEpoch != 3 {
		t.Fatalf("expected source-captured session + privacy stamp on AndroidProgressNotification, got %+v", got)
	}
	if got.Payload.HostID != relayHost32 {
		t.Fatalf("expected payload HostID=%q preserved, got %q", relayHost32, got.Payload.HostID)
	}

	// End event must stamp CancelStamped with full session + privacy tuple (R9 Fix #2).
	endRaw, _ := json.Marshal(map[string]any{
		"kind":                pushbridge.KindLiveActivity,
		"event":               pushbridge.LiveActivityEventEnd,
		"timestamp":           2004,
		"host_id":             relayHost32,
		"room_id":             "room_1",
		"active_count":        0,
		"primary_agent_label": "Relay Worker",
		"state":               "done",
		"risk_tier":           "low",
	})
	prov.emitMessage(endRaw)

	notifier.mu.Lock()
	if len(notifier.stampedCancels) != 1 {
		notifier.mu.Unlock()
		t.Fatalf("expected 1 stamped cancel on end event, got %d", len(notifier.stampedCancels))
	}
	gotCancel := notifier.stampedCancels[0]
	notifier.mu.Unlock()
	if gotCancel.HostID != relayHost32 || gotCancel.SessionEpoch != 7 || gotCancel.WorkspaceScope != "scope_alpha" ||
		gotCancel.HostProfileID != "relay_0123456789ab" || gotCancel.PrivacyEpoch != 3 {
		t.Fatalf("expected full source-captured stamp on CancelStamped, got %+v", gotCancel)
	}

	// Fencing to epoch 8 must reject stale epoch-7 ApplyFencedWithStamp deliveries fail-closed.
	mgr.FenceWorkspace(8)
	stalePayload := got.Payload
	stalePayload.Event = pushbridge.LiveActivityEventUpdate
	stalePayload.Timestamp = 2005
	if st, ok := mgr.HandoffTracker().ApplyFencedWithStamp(
		stalePayload,
		mgr.HandoffTracker().ResetEpoch(),
		pushbridge.LiveActivitySessionStamp{
			WorkspaceGeneration: 7,
			WorkspaceScope:      "scope_alpha",
			HostProfileID:       "relay_0123456789ab",
			PrivacyEpoch:        3,
		},
		nil,
	); ok || st != nil {
		t.Fatalf("expected fenced stale epoch-7 update dropped, got ok=%v st=%+v", ok, st)
	}
	notifier.mu.Lock()
	finalShown := len(notifier.shown)
	notifier.mu.Unlock()
	if finalShown != 1 {
		t.Fatalf("stale epoch-7 update must not notify AndroidProgressNotifier, got %d", finalShown)
	}

	// R10 Fix #2: Untracked Clear(relayHost32) must populate full session + privacy stamp via authorizer,
	// whereas untracked Clear("foreign_host") must emit zero unstamped/foreign cancels!
	currentEpoch.Store(9)
	currentPrivacyEpoch.Store(5)
	mgr.HandoffTracker().Clear(relayHost32)
	mgr.HandoffTracker().Clear("foreign_host_untracked")

	notifier.mu.Lock()
	defer notifier.mu.Unlock()
	if len(notifier.stampedCancels) != 2 {
		t.Fatalf("expected exactly 2 stamped cancels (end + authorized untracked clear; foreign dropped), got %d (%+v)", len(notifier.stampedCancels), notifier.stampedCancels)
	}
	untrackedCancel := notifier.stampedCancels[1]
	if untrackedCancel.HostID != relayHost32 || untrackedCancel.SessionEpoch != 9 ||
		untrackedCancel.WorkspaceScope != "scope_alpha" || untrackedCancel.HostProfileID != "relay_0123456789ab" ||
		untrackedCancel.PrivacyEpoch != 5 {
		t.Fatalf("unexpected stamped untracked clear cancel: %+v", untrackedCancel)
	}
}
