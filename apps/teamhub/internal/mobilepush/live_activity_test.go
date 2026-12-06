package mobilepush

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeLiveActivityStore struct {
	fakePushStore
	laTargets              []store.ListLiveActivityTargetsForAccountRow
	evictedPushToStart     []store.EvictPairedPhonePushToStartGrantParams
	evictedActiveActivity  []store.EvictPairedPhoneActiveActivityGrantParams
	evictPushToStartErr    func(phoneID string) error
	evictActiveActivityErr func(phoneID string) error
	primaryPushGrantClears int
}

func (f *fakeLiveActivityStore) ListLiveActivityTargetsForAccount(context.Context, string) ([]store.ListLiveActivityTargetsForAccountRow, error) {
	return f.laTargets, nil
}

func (f *fakeLiveActivityStore) EvictPairedPhonePushToStartGrant(_ context.Context, arg store.EvictPairedPhonePushToStartGrantParams) error {
	f.mu.Lock()
	fn := f.evictPushToStartErr
	f.mu.Unlock()
	if fn != nil {
		if err := fn(arg.ID); err != nil {
			return err
		}
	}
	f.mu.Lock()
	f.evictedPushToStart = append(f.evictedPushToStart, arg)
	f.mu.Unlock()
	return nil
}

func (f *fakeLiveActivityStore) EvictPairedPhoneActiveActivityGrant(_ context.Context, arg store.EvictPairedPhoneActiveActivityGrantParams) error {
	f.mu.Lock()
	fn := f.evictActiveActivityErr
	f.mu.Unlock()
	if fn != nil {
		if err := fn(arg.ID); err != nil {
			return err
		}
	}
	f.mu.Lock()
	f.evictedActiveActivity = append(f.evictedActiveActivity, arg)
	f.mu.Unlock()
	return nil
}

func (f *fakeLiveActivityStore) ClearPairedPhonePushGrant(ctx context.Context, arg store.ClearPairedPhonePushGrantParams) error {
	f.mu.Lock()
	f.primaryPushGrantClears++
	f.mu.Unlock()
	return f.fakePushStore.ClearPairedPhonePushGrant(ctx, arg)
}

func TestSanitizeLiveActivityContentStateAndLabel(t *testing.T) {
	rawLabel := "Build\u202e Bot\u2066 https://secret.internal/pr/99 /Users/alice/repo/main.go C:\\Users\\secret\\key.pem\n\t\x00with extra long suffix beyond thirty two runes"
	got := SanitizeLiveActivityContentState(LiveActivityContentState{
		ActiveCount:       150,
		NeedsYouCount:     -2,
		PrimaryAgentLabel: rawLabel,
		PrimaryAvatarKey:  "../BAD/key",
		State:             "unknown_state",
		ProgressCurrent:   12,
		ProgressTotal:     10,
		RiskTier:          "critical",
	})

	if got.ActiveCount != 99 {
		t.Fatalf("ActiveCount=%d want 99", got.ActiveCount)
	}
	if got.NeedsYouCount != 0 {
		t.Fatalf("NeedsYouCount=%d want 0", got.NeedsYouCount)
	}
	if got.ProgressCurrent != 10 || got.ProgressTotal != 10 {
		t.Fatalf("progress=%d/%d want 10/10", got.ProgressCurrent, got.ProgressTotal)
	}
	if got.State != "working" {
		t.Fatalf("State=%q want working", got.State)
	}
	if got.RiskTier != "none" {
		t.Fatalf("RiskTier=%q want none", got.RiskTier)
	}
	if got.PrimaryAvatarKey != "" {
		t.Fatalf("PrimaryAvatarKey=%q want empty for invalid key", got.PrimaryAvatarKey)
	}
	if utf8.RuneCountInString(got.PrimaryAgentLabel) > 32 {
		t.Fatalf("PrimaryAgentLabel exceeded 32 runes: %q (%d)", got.PrimaryAgentLabel, utf8.RuneCountInString(got.PrimaryAgentLabel))
	}
	for _, forbidden := range []string{"https://", "/Users/", "C:\\", "\n", "\t", "\x00", "\u202e", "\u2066"} {
		if strings.Contains(got.PrimaryAgentLabel, forbidden) {
			t.Fatalf("PrimaryAgentLabel leaked %q: %q", forbidden, got.PrimaryAgentLabel)
		}
	}
	if DefaultLiveActivityAttributesType != "PocketHandoffActivityAttributes" {
		t.Fatalf("DefaultLiveActivityAttributesType=%q want PocketHandoffActivityAttributes", DefaultLiveActivityAttributesType)
	}

	if avatar := SanitizeLiveActivityAvatarKey(" Fox_Bot-1 "); avatar != "fox_bot-1" {
		t.Fatalf("valid avatar=%q want fox_bot-1", avatar)
	}
}

func TestSelectLiveActivityGrant(t *testing.T) {
	iosBoth := store.ListLiveActivityTargetsForAccountRow{
		ID:                  "phone_ios",
		Platform:            "ios",
		PushGrant:           "primary_apns_grant",
		PushToStartGrant:    "pts_grant",
		ActiveActivityGrant: "upd_grant",
		HandoffEnabled:      true,
	}
	if got := SelectLiveActivityGrant(LiveActivityEventStart, iosBoth); got.Grant != "pts_grant" || got.Kind != LiveActivityGrantKindPushToStart {
		t.Fatalf("ios start = %+v, want pts_grant", got)
	}
	if got := SelectLiveActivityGrant(LiveActivityEventUpdate, iosBoth); got.Grant != "upd_grant" || got.Kind != LiveActivityGrantKindActivityUpdate {
		t.Fatalf("ios update = %+v, want upd_grant", got)
	}
	if got := SelectLiveActivityGrant(LiveActivityEventEnd, iosBoth); got.Grant != "upd_grant" || got.Kind != LiveActivityGrantKindActivityUpdate {
		t.Fatalf("ios end = %+v, want upd_grant", got)
	}

	// iOS without push_to_start_grant never falls back to primary alert push_grant.
	iosPrimaryOnly := store.ListLiveActivityTargetsForAccountRow{
		ID:             "phone_ios_alert_only",
		Platform:       "ios",
		PushGrant:      "primary_apns_grant",
		HandoffEnabled: true,
	}
	if got := SelectLiveActivityGrant(LiveActivityEventStart, iosPrimaryOnly); got.Grant != "" {
		t.Fatalf("ios primary-only start = %+v, want empty", got)
	}

	// Android falls back to FCM push_grant when handoff_enabled is true.
	androidFallback := store.ListLiveActivityTargetsForAccountRow{
		ID:             "phone_android",
		Platform:       "android",
		PushGrant:      "fcm_grant",
		HandoffEnabled: true,
	}
	if got := SelectLiveActivityGrant(LiveActivityEventStart, androidFallback); got.Grant != "fcm_grant" || got.Kind != LiveActivityGrantKindAndroidFallback {
		t.Fatalf("android start fallback = %+v, want fcm_grant", got)
	}
	if got := SelectLiveActivityGrant(LiveActivityEventEnd, androidFallback); got.Grant != "fcm_grant" || got.Kind != LiveActivityGrantKindAndroidFallback {
		t.Fatalf("android end fallback = %+v, want fcm_grant", got)
	}

	// iOS with only push_to_start_grant NEVER falls back to push_to_start_grant
	// on update or end (APNs rejects non-start events on push-to-start tokens).
	iosPushToStartOnly := store.ListLiveActivityTargetsForAccountRow{
		ID:               "phone_ios_pts_only",
		Platform:         "ios",
		PushGrant:        "primary_apns_grant",
		PushToStartGrant: "pts_only_grant",
		HandoffEnabled:   true,
	}
	if got := SelectLiveActivityGrant(LiveActivityEventStart, iosPushToStartOnly); got.Grant != "pts_only_grant" || got.Kind != LiveActivityGrantKindPushToStart {
		t.Fatalf("ios pts-only start = %+v, want pts_only_grant", got)
	}
	if got := SelectLiveActivityGrant(LiveActivityEventUpdate, iosPushToStartOnly); got.Grant != "" || got.Kind != LiveActivityGrantKindNone {
		t.Fatalf("ios pts-only update = %+v, want empty (must never fall back to push_to_start_grant)", got)
	}
	if got := SelectLiveActivityGrant(LiveActivityEventEnd, iosPushToStartOnly); got.Grant != "" || got.Kind != LiveActivityGrantKindNone {
		t.Fatalf("ios pts-only end = %+v, want empty (must never fall back to push_to_start_grant)", got)
	}

	// Disabled handoff returns no grant.
	disabled := iosBoth
	disabled.HandoffEnabled = false
	if got := SelectLiveActivityGrant(LiveActivityEventStart, disabled); got.Grant != "" {
		t.Fatalf("disabled start = %+v, want empty", got)
	}
}

func TestLiveActivityWorkerWireFormatEvictionAndThrottle(t *testing.T) {
	var mu sync.Mutex
	var received []sendRequest
	statusByGrant := map[string]int{}

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/push/send" {
			http.NotFound(w, r)
			return
		}
		var req sendRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		received = append(received, req)
		status := statusByGrant[req.Grant]
		if status == 0 {
			status = http.StatusAccepted
		}
		mu.Unlock()
		w.WriteHeader(status)
	}))
	defer pushSrv.Close()

	const hostID = "0123456789abcdef0123456789abcdef"
	st := &fakeLiveActivityStore{
		laTargets: []store.ListLiveActivityTargetsForAccountRow{
			{
				ID:                  "phone_ios",
				AccountID:           "acct_1",
				Platform:            "ios",
				PushGrant:           "primary_ios_grant",
				PushServiceUrl:      "", // falls back to worker's defaultPushServiceURL
				PushToStartGrant:    "sealed_la_start",
				ActiveActivityGrant: "sealed_la_update",
				HandoffEnabled:      true,
			},
			{
				ID:             "phone_android",
				AccountID:      "acct_1",
				Platform:       "android",
				PushGrant:      "sealed_fcm_fallback",
				PushServiceUrl: pushSrv.URL,
				HandoffEnabled: true,
			},
		},
	}

	now := time.Date(2026, 12, 5, 14, 0, 0, 0, time.UTC)
	w := NewWorkerWithStore(st, hostID, pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	w.SetDefaultPushServiceURL(pushSrv.URL).SetHostName("Alex's MacBook /Users/alex/secret")
	w.now = func() time.Time { return now }

	lw := &LiveActivityWorker{parent: w}

	// 1. Start event sends attributes_type, attributes, and sanitized content_state.
	if err := lw.Work(context.Background(), &river.Job[LiveActivityArgs]{
		Args: LiveActivityArgs{
			AccountID: "acct_1",
			Event:     LiveActivityEventStart,
			EventID:   "handoff:start/1",
			ContentState: LiveActivityContentState{
				ActiveCount:       2,
				PrimaryAgentLabel: "Deploy Bot https://internal.local/1",
				PrimaryAvatarKey:  "fox",
				State:             "working",
				ProgressCurrent:   1,
				ProgressTotal:     4,
				NeedsYouCount:     0,
				RiskTier:          "low",
			},
		},
	}); err != nil {
		t.Fatalf("start Work: %v", err)
	}
	if len(received) != 2 {
		t.Fatalf("expected 2 start requests (iOS + Android fallback), got %d", len(received))
	}
	iosStart := received[0]
	if iosStart.Kind != KindLiveActivity || iosStart.Grant != "sealed_la_start" {
		t.Fatalf("unexpected iOS start envelope: %+v", iosStart)
	}
	if iosStart.Handle.HostID != hostID || iosStart.Handle.RoomID != "pocket_handoff" || iosStart.Handle.EventID != "handoff_start_1" {
		t.Fatalf("unexpected handle: %+v", iosStart.Handle)
	}
	if iosStart.LiveActivity == nil || iosStart.LiveActivity.Event != LiveActivityEventStart ||
		iosStart.LiveActivity.AttributesType != DefaultLiveActivityAttributesType ||
		iosStart.LiveActivity.Attributes == nil || iosStart.LiveActivity.Attributes.HostID != hostID ||
		strings.Contains(iosStart.LiveActivity.Attributes.HostName, "/Users/") {
		t.Fatalf("unexpected live_activity start payload: %+v", iosStart.LiveActivity)
	}
	if iosStart.LiveActivity.ContentState.PrimaryAgentLabel != "Deploy Bot" {
		t.Fatalf("expected sanitized label 'Deploy Bot', got %q", iosStart.LiveActivity.ContentState.PrimaryAgentLabel)
	}
	if received[1].Grant != "sealed_fcm_fallback" {
		t.Fatalf("expected Android fallback grant, got %q", received[1].Grant)
	}

	// 2. Rapid routine working update within cooldown is throttled; urgent needs_you bypasses throttle.
	now = now.Add(1 * time.Second)
	if err := w.DeliverLiveActivity(context.Background(), LiveActivityArgs{
		AccountID: "acct_1",
		Event:     LiveActivityEventUpdate,
		ContentState: LiveActivityContentState{
			ActiveCount:       2,
			PrimaryAgentLabel: "Deploy Bot",
			State:             "working",
			ProgressCurrent:   2,
			ProgressTotal:     4,
		},
	}); err != nil {
		t.Fatalf("throttled update: %v", err)
	}
	if len(received) != 2 {
		t.Fatalf("expected rapid routine update to be throttled, got %d total requests", len(received))
	}

	if err := w.DeliverLiveActivity(context.Background(), LiveActivityArgs{
		AccountID: "acct_1",
		Event:     LiveActivityEventUpdate,
		ContentState: LiveActivityContentState{
			ActiveCount:       2,
			PrimaryAgentLabel: "Deploy Bot",
			State:             "needs_you",
			NeedsYouCount:     1,
			RiskTier:          "high",
		},
	}); err != nil {
		t.Fatalf("urgent needs_you update: %v", err)
	}
	if len(received) != 4 {
		t.Fatalf("expected urgent needs_you update to bypass throttle, got %d requests", len(received))
	}
	if received[2].Grant != "sealed_la_update" || received[2].LiveActivity.Attributes != nil {
		t.Fatalf("expected update to use active_activity_grant without start attributes: %+v", received[2])
	}

	// 3. End event sends dismissal_date immediately even within cooldown.
	now = now.Add(500 * time.Millisecond)
	if err := w.DeliverLiveActivity(context.Background(), LiveActivityArgs{
		AccountID: "acct_1",
		Event:     LiveActivityEventEnd,
	}); err != nil {
		t.Fatalf("end DeliverLiveActivity: %v", err)
	}
	if len(received) != 6 {
		t.Fatalf("expected end event to deliver immediately, got %d requests", len(received))
	}
	endReq := received[4]
	if endReq.LiveActivity.Event != LiveActivityEventEnd || endReq.LiveActivity.DismissalDate != now.Unix() {
		t.Fatalf("expected end with immediate dismissal_date=%d, got %+v", now.Unix(), endReq.LiveActivity)
	}

	// 4. 410 Gone evicts ONLY the stale Live Activity grant and NEVER clobbers primary push_grant.
	mu.Lock()
	statusByGrant["sealed_la_start"] = http.StatusGone
	statusByGrant["sealed_la_update"] = http.StatusGone
	statusByGrant["sealed_fcm_fallback"] = http.StatusGone
	mu.Unlock()

	now = now.Add(10 * time.Second)
	if err := w.DeliverLiveActivity(context.Background(), LiveActivityArgs{
		AccountID: "acct_1",
		Event:     LiveActivityEventStart,
		ContentState: LiveActivityContentState{
			ActiveCount:       1,
			PrimaryAgentLabel: "Build Bot",
			State:             "working",
		},
	}); err != nil {
		t.Fatalf("410 start DeliverLiveActivity: %v", err)
	}
	if len(st.evictedPushToStart) != 1 || st.evictedPushToStart[0].ID != "phone_ios" || st.evictedPushToStart[0].PushToStartGrant != "sealed_la_start" {
		t.Fatalf("expected phone_ios push_to_start_grant evicted, got %+v", st.evictedPushToStart)
	}
	if len(st.evictedActiveActivity) != 0 {
		t.Fatalf("expected active_activity_grant untouched on start 410, got %+v", st.evictedActiveActivity)
	}
	if st.primaryPushGrantClears != 0 {
		t.Fatalf("primary alert push_grant must NEVER be clobbered, got %d clears", st.primaryPushGrantClears)
	}

	if err := w.DeliverLiveActivity(context.Background(), LiveActivityArgs{
		AccountID: "acct_1",
		Event:     LiveActivityEventEnd,
	}); err != nil {
		t.Fatalf("410 end DeliverLiveActivity: %v", err)
	}
	if len(st.evictedActiveActivity) != 1 || st.evictedActiveActivity[0].ID != "phone_ios" || st.evictedActiveActivity[0].ActiveActivityGrant != "sealed_la_update" {
		t.Fatalf("expected phone_ios active_activity_grant evicted, got %+v", st.evictedActiveActivity)
	}
	if st.primaryPushGrantClears != 0 {
		t.Fatalf("primary alert push_grant must NEVER be clobbered on end 410, got %d clears", st.primaryPushGrantClears)
	}
}

func TestResolveLiveActivityServiceURLVerifiesConfiguredHost(t *testing.T) {
	const configured = "https://relay.example.com"
	if got := ResolveLiveActivityServiceURL("", configured); got != configured {
		t.Fatalf("empty target fallback=%q want %q", got, configured)
	}
	if got := ResolveLiveActivityServiceURL("https://relay.example.com/custom", configured); got != "https://relay.example.com/custom" {
		t.Fatalf("matching host=%q want https://relay.example.com/custom", got)
	}
	for _, bad := range []string{
		"https://evil.attacker.com",
		"https://relay.example.com.evil.com",
		"http://relay.example.com",
		"https://user:pass@relay.example.com",
		"https://relay.example.com?foo=bar",
		"https://relay.example.com#frag",
	} {
		if got := ResolveLiveActivityServiceURL(bad, configured); got != "" {
			t.Fatalf("ResolveLiveActivityServiceURL(%q, %q) = %q, want empty", bad, configured, got)
		}
	}
	if got := ResolveLiveActivityServiceURL("https://relay.example.com", "http://insecure.local"); got != "" {
		t.Fatalf("invalid defaultURL must fail closed, got %q", got)
	}
}

func TestLiveActivityThrottleEnforcesHardCap(t *testing.T) {
	w := &Worker{}
	base := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)
	for i := 0; i < maxThrottleEntries+128; i++ {
		w.recordLiveActivitySent(
			"phone_"+strings.Repeat("x", 4)+time.Duration(i).String(),
			LiveActivityEventUpdate,
			"working",
			"digest",
			base.Add(time.Duration(i)*time.Millisecond),
		)
	}
	w.throttleMu.Lock()
	size := len(w.liveActivityThrottle)
	w.throttleMu.Unlock()
	if size > maxThrottleEntries {
		t.Fatalf("liveActivityThrottle size=%d exceeded hard cap %d", size, maxThrottleEntries)
	}
}

func TestLiveActivityWorkerPartialRetryDeduplication(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	sendsByGrant := map[string]int{}
	statusByGrant := map[string]int{}

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req sendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		sendsByGrant[req.Grant]++
		status := statusByGrant[req.Grant]
		if status == 0 {
			status = http.StatusAccepted
		}
		mu.Unlock()
		w.WriteHeader(status)
	}))
	defer pushSrv.Close()

	st := &fakeLiveActivityStore{
		laTargets: []store.ListLiveActivityTargetsForAccountRow{
			{
				ID:                  "phone_ios",
				AccountID:           "acct_1",
				Platform:            "ios",
				PushServiceUrl:      pushSrv.URL,
				PushToStartGrant:    "pts_ios",
				ActiveActivityGrant: "upd_ios",
				HandoffEnabled:      true,
			},
			{
				ID:             "phone_android",
				AccountID:      "acct_1",
				Platform:       "android",
				PushGrant:      "fcm_android",
				PushServiceUrl: pushSrv.URL,
				HandoffEnabled: true,
			},
		},
	}

	now := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)
	w := NewWorkerWithStore(st, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	w.SetDefaultPushServiceURL(pushSrv.URL)
	w.now = func() time.Time { return now }
	lw := &LiveActivityWorker{parent: w}

	// 1. Start partial retry: iOS succeeds, Android fails 502 -> retry skips iOS and delivers to Android.
	mu.Lock()
	statusByGrant["pts_ios"] = http.StatusAccepted
	statusByGrant["fcm_android"] = http.StatusBadGateway
	mu.Unlock()
	startJob := &river.Job[LiveActivityArgs]{
		JobRow: &rivertype.JobRow{ID: 501},
		Args: LiveActivityArgs{
			AccountID: "acct_1",
			Event:     LiveActivityEventStart,
			EventID:   "handoff_start_1",
			ContentState: LiveActivityContentState{
				ActiveCount: 1,
				State:       "working",
			},
		},
	}
	if err := lw.Work(t.Context(), startJob); err == nil {
		t.Fatal("expected start attempt 1 failure for Android")
	}
	mu.Lock()
	statusByGrant["fcm_android"] = http.StatusAccepted
	mu.Unlock()
	now = now.Add(5 * time.Second)
	if err := lw.Work(t.Context(), startJob); err != nil {
		t.Fatalf("start attempt 2 unexpected error: %v", err)
	}
	if sendsByGrant["pts_ios"] != 1 || sendsByGrant["fcm_android"] != 2 {
		t.Fatalf("start retry sends = %+v, want {pts_ios:1, fcm_android:2}", sendsByGrant)
	}

	// 2. Urgent needs_you update partial retry AFTER >3s throttle gap:
	//    iOS succeeds on attempt 1, Android fails 503. Attempt 2 runs 10s later (> DefaultLiveActivityMinUpdateGap);
	//    iOS must STILL be skipped by retry dedup before throttle evaluation.
	mu.Lock()
	sendsByGrant = map[string]int{}
	statusByGrant["upd_ios"] = http.StatusAccepted
	statusByGrant["fcm_android"] = http.StatusServiceUnavailable
	mu.Unlock()
	updateJob := &river.Job[LiveActivityArgs]{
		JobRow: &rivertype.JobRow{ID: 502},
		Args: LiveActivityArgs{
			AccountID: "acct_1",
			Event:     LiveActivityEventUpdate,
			EventID:   "handoff_urgent_1",
			ContentState: LiveActivityContentState{
				ActiveCount:   1,
				NeedsYouCount: 1,
				State:         "needs_you",
				RiskTier:      "high",
			},
		},
	}
	if err := lw.Work(t.Context(), updateJob); err == nil {
		t.Fatal("expected urgent update attempt 1 failure")
	}
	now = now.Add(DefaultLiveActivityMinUpdateGap + 10*time.Second)
	mu.Lock()
	statusByGrant["fcm_android"] = http.StatusAccepted
	mu.Unlock()
	if err := lw.Work(t.Context(), updateJob); err != nil {
		t.Fatalf("urgent update attempt 2 unexpected error: %v", err)
	}
	if sendsByGrant["upd_ios"] != 1 || sendsByGrant["fcm_android"] != 2 {
		t.Fatalf("urgent update retry (>3s gap) sends = %+v, want {upd_ios:1, fcm_android:2}", sendsByGrant)
	}

	// 3. End partial retry: iOS fails 503, Android succeeds -> retry skips Android and finishes iOS.
	mu.Lock()
	sendsByGrant = map[string]int{}
	statusByGrant["upd_ios"] = http.StatusServiceUnavailable
	statusByGrant["fcm_android"] = http.StatusAccepted
	mu.Unlock()
	endJob := &river.Job[LiveActivityArgs]{
		JobRow: &rivertype.JobRow{ID: 503},
		Args: LiveActivityArgs{
			AccountID: "acct_1",
			Event:     LiveActivityEventEnd,
			EventID:   "handoff_end_1",
		},
	}
	if err := lw.Work(t.Context(), endJob); err == nil {
		t.Fatal("expected end attempt 1 failure for iOS")
	}
	now = now.Add(4 * time.Second)
	mu.Lock()
	statusByGrant["upd_ios"] = http.StatusAccepted
	mu.Unlock()
	if err := lw.Work(t.Context(), endJob); err != nil {
		t.Fatalf("end attempt 2 unexpected error: %v", err)
	}
	if sendsByGrant["upd_ios"] != 2 || sendsByGrant["fcm_android"] != 1 {
		t.Fatalf("end retry sends = %+v, want {upd_ios:2, fcm_android:1}", sendsByGrant)
	}

	// 4. Distinct job.ID for a subsequent lock->unlock->lock cycle delivers to all phones again.
	mu.Lock()
	sendsByGrant = map[string]int{}
	statusByGrant["pts_ios"] = http.StatusAccepted
	statusByGrant["fcm_android"] = http.StatusAccepted
	mu.Unlock()
	nextCycleJob := &river.Job[LiveActivityArgs]{
		JobRow: &rivertype.JobRow{ID: 504},
		Args:   startJob.Args,
	}
	if err := lw.Work(t.Context(), nextCycleJob); err != nil {
		t.Fatalf("subsequent lock cycle start error: %v", err)
	}
	if sendsByGrant["pts_ios"] != 1 || sendsByGrant["fcm_android"] != 1 {
		t.Fatalf("next lock cycle sends = %+v, want {pts_ios:1, fcm_android:1}", sendsByGrant)
	}

	// 5. 410 Gone eviction DB failure retries iOS while skipping already-handled Android (400/429 terminal).
	mu.Lock()
	sendsByGrant = map[string]int{}
	statusByGrant["pts_ios"] = http.StatusGone
	statusByGrant["fcm_android"] = http.StatusBadRequest
	mu.Unlock()
	evictCalls := 0
	st.mu.Lock()
	st.evictPushToStartErr = func(phoneID string) error {
		if phoneID == "phone_ios" {
			evictCalls++
			if evictCalls == 1 {
				return errors.New("transient eviction DB error")
			}
		}
		return nil
	}
	st.mu.Unlock()

	evictJob := &river.Job[LiveActivityArgs]{
		JobRow: &rivertype.JobRow{ID: 505},
		Args:   startJob.Args,
	}
	if err := lw.Work(t.Context(), evictJob); err == nil {
		t.Fatal("expected attempt 1 failure when 410 eviction DB write fails")
	}
	if err := lw.Work(t.Context(), evictJob); err != nil {
		t.Fatalf("expected attempt 2 to succeed once eviction succeeds: %v", err)
	}
	if sendsByGrant["pts_ios"] != 2 || sendsByGrant["fcm_android"] != 1 {
		t.Fatalf("410 eviction retry sends = %+v, want {pts_ios:2, fcm_android:1}", sendsByGrant)
	}
	w.retryDedupMu.Lock()
	remaining := len(w.retryDelivered)
	w.retryDedupMu.Unlock()
	if remaining != 0 {
		t.Fatalf("retryDelivered should be empty after all Live Activity rounds finish, got %d", remaining)
	}
}
