package shell

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func seedApprovalDecisionCards(srv *testutil.FakeServer) {
	safeRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind:      "code",
		Tool:      "shell",
		Rationale: "Run unit tests in read-only mode",
		Input:     "go test ./internal/deeplink/...",
	})
	highRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind:      "code",
		Tool:      "shell",
		Rationale: "Force push and prune host data",
		Input:     "sudo rm -rf /var/lib/data && git push --force",
	})
	seqSafe := int64(101)
	seqHigh := int64(102)
	agentCard := api.MessageCardActorRef{ID: "actor_agent_1", Kind: "agent", DisplayName: "Build Agent"}
	humanCard := api.MessageCardActorRef{ID: "actor_human_1", Kind: "human", DisplayName: "Human Owner"}
	agentAuthor := api.ActorRef{ID: agentCard.ID, TenantID: srv.TenantID, Kind: agentCard.Kind, DisplayName: agentCard.DisplayName}

	msgs := srv.MessagesByRoom["room_general"]
	msgs = append(msgs,
		api.Message{
			ID:          "msg_dec_safe",
			TenantID:    srv.TenantID,
			RoomID:      "room_general",
			RoomSeq:     &seqSafe,
			Author:      agentAuthor,
			MessageKind: "conversation",
			RawMessage:  "Requesting permission to run unit tests.",
			Card: &api.DecisionRequestedMessageCard{
				CardType:          "decision_requested",
				DecisionID:        "dec_safe_1",
				Kind:              "runtime_permission",
				Status:            "pending",
				Title:             "Run unit tests",
				Intent:            "Verify deep link package",
				Version:           1,
				Requester:         agentCard,
				DecisionOwner:     humanCard,
				RuntimePermission: safeRaw,
			},
		},
		api.Message{
			ID:          "msg_dec_high",
			TenantID:    srv.TenantID,
			RoomID:      "room_general",
			RoomSeq:     &seqHigh,
			Author:      agentAuthor,
			MessageKind: "conversation",
			RawMessage:  "Requesting destructive host cleanup.",
			Card: &api.DecisionRequestedMessageCard{
				CardType:          "decision_requested",
				DecisionID:        "dec_high_1",
				Kind:              "runtime_permission",
				Status:            "pending",
				Title:             "Cleanup host and force push",
				Intent:            "Dangerous shell execution",
				Version:           1,
				Requester:         agentCard,
				DecisionOwner:     humanCard,
				RuntimePermission: highRaw,
			},
		},
	)
	srv.MessagesByRoom["room_general"] = msgs
}

func waitShellCondition(t *testing.T, timeout time.Duration, pred func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func settleSheet(tt *ui.Tester) {
	testutil.SettleAnimations(tt)
}

func clickTopmostVisibleButton(t *testing.T, tt *ui.Tester, label string) {
	t.Helper()
	var match *ui.AccessInfo
	for _, info := range tt.AccessAll() {
		if info.Role == ui.RoleButton && info.Name == label &&
			info.Bounds.W > 0 && info.Bounds.H > 0 &&
			info.Bounds.Y >= 0 && info.Bounds.Y+info.Bounds.H <= 844 {
			cp := info
			match = &cp
		}
	}
	if match == nil {
		t.Fatalf("expected on-screen button %q within 390x844 viewport, access=%+v", label, tt.AccessAll())
	}
	if match.Bounds.H < 44 {
		t.Fatalf("button %q bounds=%+v height %.1fpt < 44pt touch target", label, match.Bounds, match.Bounds.H)
	}
	tt.ClickAt(match.Bounds.X+match.Bounds.W/2, match.Bounds.Y+match.Bounds.H/2)
}

func setupPocketHandoffShell(t *testing.T) (*testutil.FakeServer, *state.AppStore, *Shell) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	seedApprovalDecisionCards(srv)
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	appShell := New(store, func() bool { return false })
	t.Cleanup(appShell.Close)
	return srv, store, appShell
}

func TestPocketHandoffApprovalFocusLowRiskAndHighRiskAntiBlindApprove(t *testing.T) {
	srv, store, appShell := setupPocketHandoffShell(t)
	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])

	// 1. Low-Risk deep link: lingerx://approval/dec_safe_1 -> direct Approve works cleanly.
	if !appShell.HandleDeepLink("lingerx://approval/dec_safe_1?room_id=room_general") {
		t.Fatal("HandleDeepLink(dec_safe_1) returned false")
	}
	settleSheet(tt)
	if store.Snapshot().ActiveTab != state.TabLive || !appShell.Live().IsApprovalFocusOpen() {
		t.Fatalf("expected TabLive + ApprovalFocus open, tab=%v open=%v", store.Snapshot().ActiveTab, appShell.Live().IsApprovalFocusOpen())
	}
	triage := appShell.Live().FocusedApprovalTriage()
	if triage == nil || triage.Risk != edgemodel.RiskSafe {
		t.Fatalf("expected RiskSafe triage for dec_safe_1, got %+v", triage)
	}
	if !tt.HasText("Low risk") || !tt.HasText("Approve") {
		t.Fatalf("expected Low risk banner and Approve CTA visible on 390x844, texts=%v", tt.Texts())
	}
	clickTopmostVisibleButton(t, tt, "Approve")
	waitShellCondition(t, 2*time.Second, func() bool {
		return srv.SnapshotDecisionRequest("dec_safe_1").Decision == "approve"
	}, "dec_safe_1 approved on server")
	tt.Frame()
	if appShell.Live().IsApprovalFocusOpen() {
		t.Fatal("expected Approval Focus sheet to close after approving dec_safe_1")
	}

	// 2. High-Risk deep link: lingerx://approval/dec_high_1 -> anti-blind-approve enforced!
	var authMu sync.Mutex
	var authErr error = biometrics.ErrCanceled
	authCalls := 0
	getAuthCalls := func() int {
		authMu.Lock()
		defer authMu.Unlock()
		return authCalls
	}
	setAuthErr := func(err error) {
		authMu.Lock()
		authErr = err
		authMu.Unlock()
	}
	appShell.authenticateFn = func(_ context.Context, _ string) error {
		authMu.Lock()
		defer authMu.Unlock()
		authCalls++
		return authErr
	}

	if !appShell.HandleDeepLink("lingerx://approval/dec_high_1?room_id=room_general") {
		t.Fatal("HandleDeepLink(dec_high_1) returned false")
	}
	settleSheet(tt)
	highTriage := appShell.Live().FocusedApprovalTriage()
	if highTriage == nil || highTriage.Risk != edgemodel.RiskHigh {
		t.Fatalf("expected RiskHigh triage for dec_high_1, got %+v", highTriage)
	}
	if !tt.HasText("Inspect full details") {
		t.Fatalf("expected High-Risk pinned Inspect full details CTA before inspection, texts=%v", tt.Texts())
	}
	if tt.HasText("Verify & Approve") {
		t.Fatal("Verify & Approve must NOT be active before full details are inspected")
	}

	// Inspect full details via pinned bottom CTA -> ONLY reveals destructive shell input
	// (zero auth/approve calls!) and transitions dock CTA to Verify & Approve.
	clickTopmostVisibleButton(t, tt, "Inspect full details")
	tt.Frame()
	if getAuthCalls() != 0 || srv.SnapshotDecisionRequest("dec_high_1").Decision != "" {
		t.Fatalf("expected Inspect full details to never trigger auth/approve, authCalls=%d req=%+v", getAuthCalls(), srv.SnapshotDecisionRequest("dec_high_1"))
	}
	if !tt.HasText("Verify & Approve") || !tt.HasText("sudo rm -rf /var/lib/data && git push --force") {
		t.Fatalf("expected full details and Verify & Approve after inspect, texts=%v", tt.Texts())
	}

	// Step A: Canceled biometric must NOT approve!
	if err := tt.Click("Verify & Approve"); err != nil {
		t.Fatalf("expected Verify & Approve clickable after inspect: %v", err)
	}
	waitShellCondition(t, 2*time.Second, func() bool {
		return getAuthCalls() == 1
	}, "first biometric prompt")
	tt.Frame()
	if srv.SnapshotDecisionRequest("dec_high_1").Decision != "" {
		t.Fatalf("canceled biometric MUST NOT submit approval, got %+v", srv.SnapshotDecisionRequest("dec_high_1"))
	}
	if !tt.HasText("Biometric verification was canceled.") {
		t.Fatalf("expected canceled biometric feedback banner, texts=%v", tt.Texts())
	}

	// Step B: Unsupported biometric hardware opens explicit 2-step confirmation modal (never auto-approves!).
	setAuthErr(errors.ErrUnsupported)
	if err := tt.Click("Verify & Approve"); err != nil {
		t.Fatalf("expected Verify & Approve clickable for fallback test: %v", err)
	}
	waitShellCondition(t, 2*time.Second, func() bool {
		return getAuthCalls() == 2
	}, "second biometric prompt (unsupported)")
	settleSheet(tt)
	if srv.SnapshotDecisionRequest("dec_high_1").Decision != "" {
		t.Fatal("ErrUnsupported MUST NOT auto-approve without explicit 2-step confirmation")
	}
	if !tt.HasText("Confirm high-risk action") || !tt.HasText("Approve high-risk action") {
		t.Fatalf("expected 2-step fallback confirmation sheet, texts=%v", tt.Texts())
	}
	if err := tt.Click("Approve high-risk action"); err != nil {
		t.Fatalf("expected 2-step Approve high-risk action button clickable: %v", err)
	}
	waitShellCondition(t, 2*time.Second, func() bool {
		return srv.SnapshotDecisionRequest("dec_high_1").Decision == "approve"
	}, "dec_high_1 approved after explicit 2-step fallback confirm")
}

func TestPocketHandoffBiometricLockGateAndDeepLinksAndLiveBanner(t *testing.T) {
	srv, store, appShell := setupPocketHandoffShell(t)
	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])

	// 1. Biometric Lock Gate MUST hold incoming deep links until unlocked!
	store.SetBiometricLocked(true)
	if !store.SetPendingDeepLink("lingerx://approval/dec_safe_1?room_id=room_general") {
		t.Fatal("SetPendingDeepLink returned false")
	}
	tt.Frame()
	if !tt.HasText("LingerX Mobile is Locked") {
		t.Fatal("expected Biometric Lock Gate overlay")
	}
	if appShell.Live().IsApprovalFocusOpen() || store.PeekPendingDeepLink() == "" {
		t.Fatalf("deep link MUST remain queued while BiometricLocked, open=%v pending=%q", appShell.Live().IsApprovalFocusOpen(), store.PeekPendingDeepLink())
	}

	// Unlock -> queued deep link executes automatically on the next unlocked frame.
	store.SetBiometricLocked(false)
	tt.Frame()
	if !appShell.Live().IsApprovalFocusOpen() || store.PeekPendingDeepLink() != "" {
		t.Fatalf("expected queued approval deep link consumed after unlock, open=%v pending=%q", appShell.Live().IsApprovalFocusOpen(), store.PeekPendingDeepLink())
	}
	appShell.Live().CloseApprovalFocus()
	tt.Frame()

	// 2. lingerx://briefing -> opens Briefing; lingerx://talk -> minimizes Briefing & opens Quick-Talk (no stacked sheets).
	if !appShell.HandleDeepLink("lingerx://briefing") {
		t.Fatal("HandleDeepLink(briefing) failed")
	}
	tt.Frame()
	if !appShell.BriefingScreen().IsOpen() {
		t.Fatal("expected Briefing sheet open after lingerx://briefing")
	}

	if !appShell.HandleDeepLink("lingerx://talk?source=action_button") {
		t.Fatal("HandleDeepLink(talk) failed")
	}
	tt.Frame()
	if !appShell.QuickTalkScreen().IsOpen() || appShell.BriefingScreen().IsOpen() {
		t.Fatalf("expected Quick-Talk open and Briefing minimized, qtOpen=%v briefOpen=%v", appShell.QuickTalkScreen().IsOpen(), appShell.BriefingScreen().IsOpen())
	}
	appShell.QuickTalkScreen().Dismiss()
	appShell.BriefingScreen().MinimizeIfOpen()
	tt.Frame()

	// 3. lingerx://room/room_general routes to TabRooms, and desktop pinned-card
	// links with ?message=<msgId> route to the room and focus the target message.
	store.SetActiveTab(state.TabWork)
	if !appShell.HandleDeepLink("lingerx://room/room_general") {
		t.Fatal("HandleDeepLink(room) failed")
	}
	tt.Frame()
	if store.Snapshot().ActiveTab != state.TabRooms {
		t.Fatalf("expected TabRooms after lingerx://room/room_general, got %v", store.Snapshot().ActiveTab)
	}
	store.SetActiveTab(state.TabWork)
	if !appShell.HandleDeepLink("lingerx://room/room_general?message=msg_1") {
		t.Fatal("HandleDeepLink(room with ?message=msg_1) failed")
	}
	tt.Frame()
	if store.Snapshot().ActiveTab != state.TabRooms || store.Routers[state.TabRooms].Path() != "/rooms/room_general" {
		t.Fatalf("expected TabRooms /rooms/room_general after ?message=msg_1, tab=%v path=%q",
			store.Snapshot().ActiveTab, store.Routers[state.TabRooms].Path())
	}
	if got := appShell.Rooms().FocusedMessageID("room_general"); got != "msg_1" {
		t.Fatalf("FocusedMessageID(room_general) = %q, want msg_1", got)
	}
	if err := tt.Click(i18n.T("common.dismiss")); err != nil {
		t.Fatalf("expected focused message banner dismissible: %v (texts=%v)", err, tt.Texts())
	}
	tt.Frame()
	if got := appShell.Rooms().FocusedMessageID("room_general"); got != "" {
		t.Fatalf("expected focused message cleared after Dismiss, got %q", got)
	}
	if appShell.HandleDeepLink("lingerx://room/room_general?message=msg_1&extra=1") {
		t.Fatal("HandleDeepLink must still fail closed on unknown query parameters alongside ?message=")
	}

	// 3b. Security P0-1: unknown host_id MUST be rejected (never silently dispatched to active host)
	// and MUST NOT auto-submit quick-ask!
	if appShell.HandleDeepLink("lingerx://talk?host_id=unknown_host_id&utterance=check+status") {
		t.Fatal("HandleDeepLink MUST reject unknown host_id")
	}
	tt.Frame()
	if appShell.QuickTalkScreen().IsOpen() {
		t.Fatal("unknown host_id deep link MUST NOT open Quick-Talk on current host")
	}
	if got := srv.SnapshotQuickAskRequests(); len(got) != 0 {
		t.Fatalf("unknown host_id deep link MUST submit 0 quick-ask requests, got %+v", got)
	}
	if !tt.HasText("This link refers to a Mac that is not paired on this phone.") {
		t.Fatalf("expected unknown host warning toast, texts=%v", tt.Texts())
	}

	// 3c. Malformed, unknown-action, duplicate-param, and invalid-ID lingerx:// links
	// fail closed and surface localized degraded warning feedback without side effects.
	for _, loc := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(loc)
		badCases := []struct {
			uri     string
			wantKey string
		}{
			{"lingerx://unsupported_action/run", "handoff.deeplink.unknown_action"},
			{"lingerx://approval/dec_safe_1?action=auto_approve", "handoff.deeplink.unknown_action"},
			{"lingerx://room/room$bad", "handoff.deeplink.invalid_target"},
			{"lingerx://talk?host_id=a&host_id=b", "handoff.deeplink.invalid_target"},
			{"lingerx://talk?utterance=bad%00ctrl", "handoff.deeplink.invalid"},
		}
		for _, bc := range badCases {
			if appShell.HandleDeepLink(bc.uri) {
				t.Fatalf("locale %s: HandleDeepLink(%q) must fail closed", loc, bc.uri)
			}
			tt.Frame()
			want := i18n.T(bc.wantKey)
			if !tt.HasText(want) {
				t.Fatalf("locale %s: HandleDeepLink(%q) expected degraded toast %q, texts=%v", loc, bc.uri, want, tt.Texts())
			}
			if appShell.Live().IsApprovalFocusOpen() || appShell.QuickTalkScreen().IsOpen() || appShell.BriefingScreen().IsOpen() {
				t.Fatalf("locale %s: HandleDeepLink(%q) must not open any sheet on failure", loc, bc.uri)
			}
		}
	}
	i18n.SetPreference(config.LanguageEN)

	// 4. Pocket Handoff live progress banner renders when active, routes on tap, and clears cleanly on end (zero zombies).
	activeHostID := ""
	if ah := store.Snapshot().ActiveHost; ah != nil {
		activeHostID = ah.ID
	}
	store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         5000,
		HostID:            activeHostID,
		RoomID:            "room_general",
		DecisionID:        "dec_safe_1",
		ActiveCount:       1,
		PrimaryAgentLabel: "Build Agent",
		State:             "needs_you",
		ProgressCurrent:   2,
		ProgressTotal:     4,
		NeedsYouCount:     1,
		RiskTier:          "high",
	})
	tt.Frame()
	if !tt.HasText("Build Agent · Step 2/4") {
		t.Fatalf("expected Pocket Handoff live banner visible, texts=%v", tt.Texts())
	}
	if err := tt.Click("Open"); err != nil {
		t.Fatalf("expected Pocket Handoff live banner Open button clickable: %v", err)
	}
	tt.Frame()
	if !appShell.Live().IsApprovalFocusOpen() {
		t.Fatal("expected tapping Pocket Handoff live banner to open Approval Focus")
	}
	appShell.Live().CloseApprovalFocus()

	store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:          pushbridge.KindLiveActivity,
		Event:         pushbridge.LiveActivityEventEnd,
		Timestamp:     5010,
		DismissalDate: 5010,
		HostID:        activeHostID,
		ActiveCount:   0,
		NeedsYouCount: 0,
		State:         "idle",
		RiskTier:      "none",
	})
	tt.Frame()
	if tt.HasText("Build Agent · Step 2/4") {
		t.Fatal("expected Pocket Handoff live banner dismissed with zero zombies on end event")
	}
}

type gatedEdgeBridge struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (b *gatedEdgeBridge) Name() edgemodel.BackendKind { return edgemodel.BackendLlamaCpp }
func (b *gatedEdgeBridge) Probe(_ context.Context) (edgemodel.ProbeResult, error) {
	return edgemodel.ProbeResult{
		Reachable: true,
		Backend:   edgemodel.BackendLlamaCpp,
		Models:    []string{string(edgemodel.ModelTinyText05B)},
	}, nil
}
func (b *gatedEdgeBridge) Embed(_ context.Context, _ []string) ([][]float32, error) {
	return nil, nil
}
func (b *gatedEdgeBridge) GenerateText(ctx context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	b.once.Do(func() { close(b.started) })
	select {
	case <-b.release:
		return edgemodel.TextResponse{Text: "Elevated recursive wipe and force push detected by local LLM."}, nil
	case <-ctx.Done():
		return edgemodel.TextResponse{}, ctx.Err()
	}
}

func TestPocketHandoffCrossHostDeepLinkDefersAndFastTriageNonBlocking(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	srvA.HostID = "host_a"
	srvA.HostName = "Mac Studio A"
	srvA.SeedAllFixtures()
	seedApprovalDecisionCards(srvA)
	defer srvA.Close()

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	srvB.HostID = "host_b"
	srvB.HostName = "MacBook Pro B"
	srvB.SeedAllFixtures()
	seedApprovalDecisionCards(srvB)
	defer srvB.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	if err := cfgStore.UpsertHost(config.HostProfile{
		ID:             "host_a",
		Name:           "Mac Studio A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvA.URL,
		TLS:            true,
		TLSFingerprint: srvA.Fingerprint,
	}); err != nil {
		t.Fatalf("UpsertHost A: %v", err)
	}
	_ = cfgStore.SaveSecret("host_a", srvA.ValidToken)
	if err := cfgStore.UpsertHost(config.HostProfile{
		ID:             "host_b",
		Name:           "MacBook Pro B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvB.URL,
		TLS:            true,
		TLSFingerprint: srvB.Fingerprint,
	}); err != nil {
		t.Fatalf("UpsertHost B: %v", err)
	}
	_ = cfgStore.SaveSecret("host_b", srvB.ValidToken)

	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	if err := store.ConnectHost(context.Background(), "host_a"); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}

	// Register a channel-gated local bridge on EdgeModel to deterministically prove
	// Approval Focus frame 1 renders without waiting on local-LLM inference!
	bridge := &gatedEdgeBridge{
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
	var releaseOnce sync.Once
	releaseBridge := func() { releaseOnce.Do(func() { close(bridge.release) }) }
	defer releaseBridge()
	store.EdgeModel().SetBridgeEngine(bridge)
	store.EdgeModel().ProbeBridge(context.Background())

	appShell := New(store, func() bool { return false })
	defer appShell.Close()
	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Security P0-1: Cross-host lingerx://talk?host_id=host_b&utterance=... must defer until host_b connects,
	// pre-fill the composer for explicit user confirmation, and NEVER auto-submit to host_a or host_b!
	if !appShell.HandleDeepLink("lingerx://talk?host_id=host_b&utterance=Ping+Host+B&source=action_button") {
		t.Fatal("HandleDeepLink(talk -> host_b) failed")
	}
	waitShellCondition(t, 5*time.Second, func() bool {
		snap := store.Snapshot()
		return snap.ActiveHost != nil && snap.ActiveHost.ID == "host_b" && snap.Phase == state.PhaseConnected && snap.TenantID != ""
	}, "host switch to host_b")

	// Render frames after host_b connects so maybeSyncTabsForConnection resets first, then opens pre-filled Quick-Talk.
	settleSheet(tt)
	if !appShell.QuickTalkScreen().IsOpen() {
		t.Fatal("expected Quick-Talk sheet to stay open on host_b after host switch reset")
	}
	if gotA := srvA.SnapshotQuickAskRequests(); len(gotA) != 0 {
		t.Fatalf("old host_a MUST receive 0 quick-ask requests on cross-host deep link, got %+v", gotA)
	}
	if gotB := srvB.SnapshotQuickAskRequests(); len(gotB) != 0 {
		t.Fatalf("host_b MUST NOT auto-submit deep-link utterance without user confirmation, got %+v", gotB)
	}
	if !tt.HasText("Pre-filled from link. Review below and tap Send when ready.") {
		t.Fatalf("expected prefill confirmation banner on Quick-Talk sheet, texts=%v", tt.Texts())
	}
	// Explicit user click on Send delivers to host_b only.
	clickTopmostVisibleButton(t, tt, "Send")
	waitShellCondition(t, 3*time.Second, func() bool {
		return len(srvB.SnapshotQuickAskRequests()) == 1
	}, "explicitly confirmed quick-ask delivered to host_b")
	if gotA := srvA.SnapshotQuickAskRequests(); len(gotA) != 0 {
		t.Fatalf("old host_a MUST still have 0 quick-ask requests, got %+v", gotA)
	}
	if gotB := srvB.SnapshotQuickAskRequests(); len(gotB) != 1 || gotB[0].Utterance != "Ping Host B" {
		t.Fatalf("unexpected quick-ask delivered to host_b: %+v", gotB)
	}
	appShell.QuickTalkScreen().Dismiss()
	tt.Frame()

	// 2. Cross-host lingerx://approval/dec_high_1?host_id=host_a -> defers until host_a connects,
	// survives host reset, and frame 1 deterministic triage completes without blocking on 220ms bridge!
	if !appShell.HandleDeepLink("lingerx://approval/dec_high_1?host_id=host_a&room_id=room_general") {
		t.Fatal("HandleDeepLink(approval -> host_a) failed")
	}
	waitShellCondition(t, 5*time.Second, func() bool {
		snap := store.Snapshot()
		return snap.ActiveHost != nil && snap.ActiveHost.ID == "host_a" && snap.Phase == state.PhaseConnected && snap.TenantID != ""
	}, "host switch back to host_a")

	// Frame 1 renders while bridge.release is still blocked: proves zero synchronous bridge wait!
	tt.Frame()
	if !appShell.Live().IsApprovalFocusOpen() {
		t.Fatal("expected Approval Focus sheet to stay open after switching to host_a")
	}
	triage := appShell.Live().FocusedApprovalTriage()
	if triage == nil || triage.Risk != edgemodel.RiskHigh {
		t.Fatalf("expected immediate deterministic RiskHigh floor on frame 1, got %+v", triage)
	}
	// Verify background goroutine reached bridge while UI frame already returned, then release it.
	select {
	case <-bridge.started:
	case <-time.After(4 * time.Second):
		t.Fatal("expected background triage enrichment goroutine to invoke local bridge")
	}
	releaseBridge()
	// Background enrichment updates bullets asynchronously while preserving RiskHigh!
	waitShellCondition(t, 4*time.Second, func() bool {
		tr := appShell.Live().FocusedApprovalTriage()
		return tr != nil && tr.Risk == edgemodel.RiskHigh && len(tr.Bullets) > 0 &&
			tr.Bullets[0] == "Elevated recursive wipe and force push detected by local LLM."
	}, "async EdgeModel enrichment preserving RiskHigh")
}
