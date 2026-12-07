package live_test

import (
	"context"
	"fmt"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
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

func setupStudioTestHarness(t *testing.T) (*testutil.FakeServer, *state.AppStore, *live.Controller, *string) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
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

	var openedRoom string
	ctl := live.NewController(store, live.NavigationHooks{
		OnOpenRoom: func(roomID string) { openedRoom = roomID },
		OnWatchRun: func(string, string) {},
	})
	t.Cleanup(ctl.Close)
	ctl.SetStudioFixedTime(time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC))
	return srv, store, ctl, &openedRoom
}

func makeCrewAgents(n int) []api.LiveStudioAgentEntry {
	now := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	keys := []string{
		"figure:fox:356B70",
		"figure:panther:3B6969",
		"figure:axolotl:4B6188",
		"figure:hermit_crab:BA8C3E",
		"figure:narwhal:317277",
		"figure:frog:4A644E",
		"figure:pelican:3D618B",
		"figure:zebra:D2A356",
	}
	states := []api.StudioAgentState{
		api.StudioAgentStateWorking,
		api.StudioAgentStateNeedsYou,
		api.StudioAgentStateLookAround,
		api.StudioAgentStateWorking,
		api.StudioAgentStateError,
		api.StudioAgentStateDone,
		api.StudioAgentStateIdle,
		api.StudioAgentStateWaitingQuota,
	}
	out := make([]api.LiveStudioAgentEntry, n)
	for i := 0; i < n; i++ {
		st := states[i%len(states)]
		entry := api.LiveStudioAgentEntry{
			ActorID:       fmt.Sprintf("act_crew_%d", i+1),
			DisplayName:   fmt.Sprintf("Crew%d", i+1),
			AvatarKey:     keys[i%len(keys)],
			Role:          "Engineer",
			State:         st,
			ActivityLabel: "Active studio task",
			RoomID:        "room_general",
			UpdatedAt:     &now,
		}
		if st == api.StudioAgentStateNeedsYou {
			entry.DecisionID = "dec_1"
		}
		if st == api.StudioAgentStateError {
			entry.ErrorStreak = 3
		}
		if i == 3 {
			entry.Compacting = true
		}
		out[i] = entry
	}
	return out
}

func TestLiveStudioCollapseExpandCrewSizesAndTouchTargets(t *testing.T) {
	srv, store, ctl, _ := setupStudioTestHarness(t)

	// 1. Default 6 active agents -> expanded automatically on Live > Runs (strictly 4 segments!).
	if !ctl.IsStudioExpanded() {
		t.Fatal("expected inline Studio expanded by default when >= 1 active agent")
	}

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	ctl.SelectSegment(live.SegmentRuns)
	tt.Frame()

	// Strict UI/UX Redline: Tab 2 Live MUST keep strictly 4 segments (no 5th Studio segment tab).
	for _, segTitle := range []string{"Runs", "Approvals", "Agents", "Compute"} {
		if !tt.HasText(segTitle) {
			t.Fatalf("missing required segment %q", segTitle)
		}
	}
	if _, ok := tt.AccessByRole(ui.RoleImage, i18n.T("studio.canvas_a11y")); !ok {
		t.Fatal("expected inline 2.5D Studio canvas mounted when expanded")
	}

	// Verify all visible Studio buttons meet >= 44pt touch target & zero horizontal overflow.
	for _, label := range []string{
		i18n.T("studio.btn.replay_a11y"),
		i18n.T("studio.btn.fullscreen_a11y"),
		i18n.T("studio.btn.collapse_a11y"),
	} {
		info, ok := tt.AccessByRole(ui.RoleButton, label)
		if !ok {
			t.Fatalf("missing studio control %q", label)
		}
		if info.Bounds.W < theme.TouchTarget-0.5 || info.Bounds.H < theme.TouchTarget-0.5 {
			t.Fatalf("studio control %q size %.1fx%.1f < %.1fpt", label, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
		}
		if info.Bounds.X+info.Bounds.W > 390.5 {
			t.Fatalf("studio control %q overflows 390px: %+v", label, info.Bounds)
		}
	}

	// 2. Collapse & Re-expand toggle.
	if err := tt.Click(i18n.T("studio.btn.collapse_a11y")); err != nil {
		t.Fatalf("click collapse: %v", err)
	}
	tt.Frame()
	if ctl.IsStudioExpanded() {
		t.Fatal("expected Studio collapsed after clicking Hide")
	}
	if _, ok := tt.AccessByRole(ui.RoleImage, i18n.T("studio.canvas_a11y")); ok {
		t.Fatal("expected inline canvas unmounted when collapsed so animation stops")
	}
	if err := tt.Click(i18n.T("studio.btn.expand_a11y")); err != nil {
		t.Fatalf("click expand: %v", err)
	}
	tt.Frame()
	if !ctl.IsStudioExpanded() {
		t.Fatal("expected Studio re-expanded after clicking Open")
	}

	// 3. Zero active agents -> defaults collapsed to 1-line Ceramic summary strip.
	ctl.ResetForHostChange()
	ctl.SetStudioFixedTime(time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC))
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.Snapshot.Agents = []api.LiveStudioAgentEntry{
			{ActorID: "act_idle", DisplayName: "Scout", AvatarKey: "figure:fox:356B70", State: api.StudioAgentStateIdle},
		}
	})
	if err := store.RefreshStudioSnapshot(context.Background()); err != nil {
		t.Fatalf("RefreshStudioSnapshot(idle): %v", err)
	}
	if ctl.IsStudioExpanded() {
		t.Fatal("expected 0 active agents to default collapsed")
	}
	tt.Frame()
	if !tt.HasText(i18n.T("studio.collapsed_idle")) {
		t.Fatalf("expected collapsed idle strip copy, texts=%v", tt.Texts())
	}

	// 4. Test 1-bot cozy loft, 6-bot open studio, and 8-bot overflow (+2 crew bubble + full roster in sheet).
	for _, count := range []int{1, 6, 8} {
		t.Run(fmt.Sprintf("%d_bots", count), func(t *testing.T) {
			srv.ConfigureStudio(func(st *testutil.StudioServerState) {
				st.Snapshot.Agents = makeCrewAgents(count)
			})
			if err := store.RefreshStudioSnapshot(context.Background()); err != nil {
				t.Fatalf("RefreshStudioSnapshot(%d): %v", count, err)
			}
			ctl.SetStudioExpanded(true)
			for _, vp := range []testutil.MobileViewport{
				testutil.StandardMobileViewports[1], // 390x844
				testutil.FoldableViewports[1],       // 720x840
			} {
				testutil.ResizeViewport(tt, vp)
				tt.Frame()
				if img := tt.Image(); img == nil {
					t.Fatalf("nil rendered image for %d bots at %s", count, vp.Name)
				}
				for _, info := range tt.AccessAll() {
					if info.Offscreen || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
						continue
					}
					if info.Role == ui.RoleButton && info.Bounds.X+info.Bounds.W > float32(vp.Width)+1.5 {
						t.Fatalf("%d bots %s: button %q overflows %.0f: %+v", count, vp.Name, info.Name, float32(vp.Width), info.Bounds)
					}
				}
			}
			if count == 8 {
				ctl.OpenStudioFullScreen()
				testutil.SettleAnimations(tt)
				if !tt.HasText("Studio Crew (8)") {
					t.Fatalf("expected full-screen sheet listing all 8 crew members, texts=%v", tt.Texts())
				}
				ctl.CloseStudioFullScreen()
				testutil.SettleAnimations(tt)
			}
		})
	}
}

func TestLiveStudioDeskClickRoutesToApprovalFocusAndRoom(t *testing.T) {
	_, store, ctl, openedRoom := setupStudioTestHarness(t)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	ctl.SelectSegment(live.SegmentRuns)
	tt.Frame()

	// 1. Tapping a working agent chip ("Scout") opens its room ("room_general").
	scoutLabel := i18n.Tf("studio.agent_chip_a11y", map[string]any{
		"name":  "Scout",
		"state": i18n.T("studio.state.working"),
	})
	if err := tt.Click(scoutLabel); err != nil {
		t.Fatalf("click Scout chip: %v", err)
	}
	tt.Frame()
	if *openedRoom != "room_general" {
		t.Fatalf("openedRoom = %q, want room_general", *openedRoom)
	}

	// 2. Tapping a needs_you agent chip ("Builder" with decision_id="dec_1") opens Approval Focus in-place!
	builderLabel := i18n.Tf("studio.agent_chip_a11y", map[string]any{
		"name":  "Builder",
		"state": i18n.T("studio.state.needs_you"),
	})
	if err := tt.Click(builderLabel); err != nil {
		t.Fatalf("click Builder needs_you chip: %v", err)
	}
	testutil.SettleAnimations(tt)
	if !ctl.IsApprovalFocusOpen() || ctl.FocusedApprovalDecisionID() != "dec_1" {
		t.Fatalf("expected ApprovalFocus open for dec_1, open=%v id=%q", ctl.IsApprovalFocusOpen(), ctl.FocusedApprovalDecisionID())
	}

	// 3. Direct canvas desk hit-testing enforces the 2-tap Spotlight-then-Open mobile gesture!
	ctl.CloseApprovalFocus()
	ctl.SelectSegment(live.SegmentRuns)
	testutil.SettleAnimations(tt)
	tt.Frame()
	// Builder is slot 1 (middle top desk at x=0.50, y=0.43 in 6-desk open studio).
	canvasInfo, ok := tt.AccessByRole(ui.RoleImage, i18n.T("studio.canvas_a11y"))
	if !ok {
		t.Fatal("missing studio inline canvas")
	}
	hit := ctl.TapStudioCanvasPoint(canvasInfo.Bounds.W*0.50, canvasInfo.Bounds.H*0.43)
	if !hit {
		t.Fatal("expected first TapStudioCanvasPoint on center back desk to hit Builder")
	}
	if ctl.StudioSpotlightActorID() != "act_agent_2" {
		t.Fatalf("expected first tap to spotlight Builder (act_agent_2), got %q", ctl.StudioSpotlightActorID())
	}
	if ctl.IsApprovalFocusOpen() {
		t.Fatal("expected first canvas tap to spotlight without immediately navigating")
	}
	tt.Frame()
	if !tt.HasText(i18n.T("studio.spotlight.review_approval")) {
		t.Fatalf("expected bottom >=44pt Spotlight Review CTA bar, texts=%v", tt.Texts())
	}

	// Tap empty studio floor clears Spotlight cleanly.
	_ = ctl.TapStudioCanvasPoint(canvasInfo.Bounds.W*0.04, canvasInfo.Bounds.H*0.08)
	if ctl.StudioSpotlightActorID() != "" {
		t.Fatalf("expected empty floor tap to clear spotlight, got %q", ctl.StudioSpotlightActorID())
	}

	// Two consecutive taps on Builder spotlight then navigate straight into Approval Focus dec_1.
	if !ctl.TapStudioCanvasPoint(canvasInfo.Bounds.W*0.50, canvasInfo.Bounds.H*0.43) {
		t.Fatal("expected re-tap to spotlight Builder")
	}
	if !ctl.TapStudioCanvasPoint(canvasInfo.Bounds.W*0.50, canvasInfo.Bounds.H*0.43) {
		t.Fatal("expected second tap on spotlighted Builder to navigate")
	}
	if !ctl.IsApprovalFocusOpen() || ctl.FocusedApprovalDecisionID() != "dec_1" {
		t.Fatalf("expected second canvas desk tap on Builder to open ApprovalFocus dec_1, open=%v id=%q", ctl.IsApprovalFocusOpen(), ctl.FocusedApprovalDecisionID())
	}
}

func TestLuminousHandoffLanesTwoPointZero(t *testing.T) {
	// 1. Bidirectional twin arches (A->B and B->A) separate symmetrically with zero overlap.
	midAB, midBA := live.ComputeBidirectionalArchMidpoints(ui.Point{X: 80, Y: 100}, ui.Point{X: 200, Y: 100}, 1.0)
	dx := float64(midAB.X - midBA.X)
	dy := float64(midAB.Y - midBA.Y)
	sep := dx*dx + dy*dy
	if sep < 14*14 {
		t.Fatalf("expected bidirectional arch midpoints separated by >= 14dp, got midAB=%+v midBA=%+v", midAB, midBA)
	}

	// 2. Directional causal role mapping covers Out, In, and Both accurately.
	edges := []api.LiveStudioHandoffEdge{
		{FromActorID: "a", ToActorID: "b", Kind: api.LiveStudioHandoffEdgeKindRecentHandoff},
		{FromActorID: "b", ToActorID: "a", Kind: api.LiveStudioHandoffEdgeKindRecentHandoff},
		{FromActorID: "a", ToActorID: "c", Kind: api.LiveStudioHandoffEdgeKindProtocol},
		{FromActorID: "d", ToActorID: "a", Kind: api.LiveStudioHandoffEdgeKindProtocol},
		{FromActorID: "e", ToActorID: "f", Kind: api.LiveStudioHandoffEdgeKindProtocol},
	}
	roles, related := live.ComputeStudioEdgeRoles("a", edges)
	if roles["a"] != live.StudioDeskRoleBoth || roles["b"] != live.StudioDeskRoleBoth ||
		roles["c"] != live.StudioDeskRoleIn || roles["d"] != live.StudioDeskRoleOut {
		t.Fatalf("unexpected directional roles: %+v", roles)
	}
	if related["e"] || related["f"] {
		t.Fatalf("unrelated desks e/f must be dimmed, got related=%+v", related)
	}

	// 3. Defensive label scrubbing redacts secret-like patterns and applies localized defaults.
	if got := live.SanitizeStudioLaneLabel("Authorization: Bearer topsecret123", api.LiveStudioHandoffEdgeKindRecentHandoff); got != i18n.T("studio.lanes.pill_redacted") {
		t.Fatalf("expected bearer token redacted, got %q", got)
	}
	if got := live.SanitizeStudioLaneLabel("using sk-live-98765", api.LiveStudioHandoffEdgeKindProtocol); got != i18n.T("studio.lanes.pill_redacted") {
		t.Fatalf("expected sk- token redacted, got %q", got)
	}
	if got := live.SanitizeStudioLaneLabel("   ", api.LiveStudioHandoffEdgeKindProtocol); got != i18n.T("studio.lanes.default_protocol") {
		t.Fatalf("expected default protocol label, got %q", got)
	}

	// 4. Full-screen Studio 3-state Lanes toggle cycling, >= 44x44dp hit targets, and single Flight Pill routing.
	_, store, ctl, openedRoom := setupStudioTestHarness(t)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	ctl.SelectSegment(live.SegmentRuns)
	ctl.OpenStudioFullScreen()
	testutil.SettleAnimations(tt)

	if ctl.StudioLaneMode() != live.StudioLaneModeSmartActive {
		t.Fatalf("expected default lane mode SmartActive, got %v", ctl.StudioLaneMode())
	}
	hits := ctl.StudioLaneHitBounds()
	if len(hits) != 4 {
		t.Fatalf("expected 4 lane hit targets in default fixture, got %d (%v)", len(hits), hits)
	}
	for key, b := range hits {
		if b.W < theme.TouchTarget-0.1 || b.H < theme.TouchTarget-0.1 {
			t.Fatalf("lane %q midpoint touch target %.1fx%.1f < %.1fdp", key, b.W, b.H, theme.TouchTarget)
		}
	}

	// Cycle Smart -> X-Ray -> Hidden -> Smart via accessible toggle button.
	toggleInfo, ok := tt.AccessByRole(ui.RoleButton, i18n.T("studio.lanes.toggle_a11y"))
	if !ok {
		t.Fatal("missing 3-state lane toggle button")
	}
	if toggleInfo.Bounds.H < theme.TouchTarget-0.5 || toggleInfo.Bounds.W < theme.TouchTarget-0.5 {
		t.Fatalf("lane toggle size %.1fx%.1f < %.1fpt", toggleInfo.Bounds.W, toggleInfo.Bounds.H, theme.TouchTarget)
	}
	if err := tt.Click(i18n.T("studio.lanes.toggle_a11y")); err != nil {
		t.Fatalf("click lane toggle (to X-Ray): %v", err)
	}
	tt.Frame()
	if ctl.StudioLaneMode() != live.StudioLaneModeXRayAll {
		t.Fatalf("expected XRayAll after 1st click, got %v", ctl.StudioLaneMode())
	}

	// Tap a lane midpoint -> expands single Flight Pill & shows bottom Open Room CTA.
	opsKey := "act_agent_3->act_agent_6:protocol:room_ops"
	opsBounds, ok := ctl.StudioLaneHitBounds()[opsKey]
	if !ok {
		t.Fatalf("missing lane hit for %s", opsKey)
	}
	if !ctl.TapStudioCanvasPoint(opsBounds.X+opsBounds.W*0.5, opsBounds.Y+opsBounds.H*0.5) {
		t.Fatal("expected midpoint tap on Loom->Moss lane to hit")
	}
	if ctl.SelectedStudioLaneKey() != opsKey {
		t.Fatalf("selected lane = %q, want %q", ctl.SelectedStudioLaneKey(), opsKey)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("studio.lanes.flight_open_room")) {
		t.Fatalf("expected Flight Pill Open Room CTA bar, texts=%v", tt.Texts())
	}
	// Selecting a different lane replaces the previous Flight Pill (strictly 1 expanded at a time).
	liveKey := "act_agent_1->act_agent_2:recent_handoff:room_general"
	ctl.SelectStudioLane(liveKey)
	if ctl.SelectedStudioLaneKey() != liveKey {
		t.Fatalf("selected lane = %q, want %q", ctl.SelectedStudioLaneKey(), liveKey)
	}
	// Clicking Open Room routes cleanly to room_general.
	tt.Frame()
	if err := tt.Click(i18n.T("studio.lanes.flight_open_room")); err != nil {
		t.Fatalf("click Flight Pill Open Room: %v", err)
	}
	tt.Frame()
	if *openedRoom != "room_general" {
		t.Fatalf("openedRoom = %q, want room_general", *openedRoom)
	}

	// Re-open full screen and cycle X-Ray -> Hidden -> Smart.
	ctl.OpenStudioFullScreen()
	testutil.SettleAnimations(tt)
	if err := tt.Click(i18n.T("studio.lanes.toggle_a11y")); err != nil {
		t.Fatalf("click lane toggle (to Hidden): %v", err)
	}
	tt.Frame()
	if ctl.StudioLaneMode() != live.StudioLaneModeHidden {
		t.Fatalf("expected Hidden after 2nd click, got %v", ctl.StudioLaneMode())
	}
	if len(ctl.StudioLaneHitBounds()) != 0 {
		t.Fatalf("expected 0 lane hits in Hidden mode, got %d", len(ctl.StudioLaneHitBounds()))
	}
	if err := tt.Click(i18n.T("studio.lanes.toggle_a11y")); err != nil {
		t.Fatalf("click lane toggle (to Smart): %v", err)
	}
	tt.Frame()
	if ctl.StudioLaneMode() != live.StudioLaneModeSmartActive {
		t.Fatalf("expected SmartActive after 3rd click, got %v", ctl.StudioLaneMode())
	}

	// 5. ReduceMotion paints static arched lanes with zero pending animation frames.
	ctl.SetStudioFixedTime(time.Time{})
	tt.SetPreferences(ui.Preferences{ReduceMotion: true})
	tt.Frame()
	if tt.FramePending() {
		t.Fatal("expected zero pending animation frames in Full-Screen Studio under ReduceMotion")
	}
	tt.SetPreferences(ui.Preferences{ReduceMotion: false})

	// 6. ResetForHostChange resets lane mode, spotlight, and selected lane cleanly.
	ctl.SetStudioLaneMode(live.StudioLaneModeXRayAll)
	ctl.SetStudioSpotlight("act_agent_1")
	ctl.ResetForHostChange()
	if ctl.StudioLaneMode() != live.StudioLaneModeSmartActive || ctl.StudioSpotlightActorID() != "" || ctl.SelectedStudioLaneKey() != "" {
		t.Fatalf("ResetForHostChange left lane state dirty: mode=%v spot=%q lane=%q",
			ctl.StudioLaneMode(), ctl.StudioSpotlightActorID(), ctl.SelectedStudioLaneKey())
	}
}

func TestStudioTimelapseRedactionConfirm404ZeroSavingsReduceMotionAndHostReset(t *testing.T) {
	srv, store, ctl, _ := setupStudioTestHarness(t)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	ctl.SelectSegment(live.SegmentRuns)
	ctl.SetTimelapseFixedProgress(0.50)

	// 1. Open Timelapse -> defaults to Redacted ON and sends redact=true.
	ctl.OpenStudioTimelapse()
	testutil.SettleAnimations(tt)
	if !ctl.IsTimelapseOpen() || !ctl.IsTimelapseRedacted() {
		t.Fatalf("expected timelapse open & redacted by default, open=%v redacted=%v", ctl.IsTimelapseOpen(), ctl.IsTimelapseRedacted())
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if len(srv.SnapshotStudioTimelapseQueries()) >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	qs := srv.SnapshotStudioTimelapseQueries()
	if len(qs) == 0 || !strings.Contains(qs[0], "redact=true") {
		t.Fatalf("expected initial timelapse query redact=true, got %v", qs)
	}

	// 2. Clicking Redacted toggle opens explicit confirmation ActionSheet before requesting redact=false!
	if err := tt.Click(i18n.T("studio.timelapse.redact_toggle_a11y")); err != nil {
		t.Fatalf("click Redacted toggle: %v", err)
	}
	testutil.SettleAnimations(tt)
	if !tt.HasText(i18n.T("studio.timelapse.unredact_confirm_title")) {
		t.Fatalf("expected unredact confirmation ActionSheet, texts=%v", tt.Texts())
	}
	if !ctl.IsTimelapseRedacted() {
		t.Fatal("timelapse switched to unredacted before user confirmed ActionSheet")
	}

	// Cancel keeps redacted safely with zero redact=false queries.
	if err := tt.Click(i18n.T("studio.timelapse.unredact_keep_safe")); err != nil {
		t.Fatalf("click Keep Redacted: %v", err)
	}
	testutil.SettleAnimations(tt)
	if !ctl.IsTimelapseRedacted() {
		t.Fatal("expected timelapse still redacted after Keep Redacted")
	}
	for _, q := range srv.SnapshotStudioTimelapseQueries() {
		if strings.Contains(q, "redact=false") {
			t.Fatalf("unexpected redact=false query after cancel: %v", q)
		}
	}

	// Re-open ActionSheet and explicitly confirm Show Full Titles -> sends redact=false.
	if err := tt.Click(i18n.T("studio.timelapse.redact_toggle_a11y")); err != nil {
		t.Fatalf("re-click Redacted toggle: %v", err)
	}
	testutil.SettleAnimations(tt)
	if err := tt.Click(i18n.T("studio.timelapse.unredact_confirm_btn")); err != nil {
		t.Fatalf("click Show Full Titles: %v", err)
	}
	testutil.SettleAnimations(tt)
	if ctl.IsTimelapseRedacted() {
		t.Fatal("expected timelapse unredacted after explicit confirmation")
	}
	deadline = time.Now().Add(2 * time.Second)
	foundUnredact := false
	for time.Now().Before(deadline) {
		for _, q := range srv.SnapshotStudioTimelapseQueries() {
			if strings.Contains(q, "redact=false") {
				foundUnredact = true
			}
		}
		if foundUnredact {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !foundUnredact {
		t.Fatalf("expected redact=false request after confirmation, got %v", srv.SnapshotStudioTimelapseQueries())
	}

	// 3. HTTP 404 degrades gracefully to localized Sample Preview (both EN and zh-Hans!).
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.FailTimelapseStatus = http.StatusNotFound
	})
	_ = store.RefreshStudioTimelapse(context.Background(), false)
	tt.Frame()
	if !tt.HasText(i18n.T("studio.timelapse.unavailable_sample_hint")) {
		t.Fatalf("expected 404 sample preview hint, texts=%v", tt.Texts())
	}
	i18n.SetPreference(config.LanguageZhHans)
	tt.Frame()
	if !tt.HasText(i18n.T("studio.timelapse.unavailable_sample_hint")) {
		t.Fatalf("expected localized zh-Hans 404 sample preview hint, texts=%v", tt.Texts())
	}
	i18n.SetPreference(config.LanguageEN)

	// 4. Zero $0.00 invariant: LocalSavingsUSD == nil or <= 0 MUST omit Local Savings tile!
	zero := 0.0
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.FailTimelapseStatus = 0
		st.Timelapse.Summary.LocalSavingsUSD = &zero
	})
	if err := store.RefreshStudioTimelapse(context.Background(), false); err != nil {
		t.Fatalf("RefreshStudioTimelapse(zero): %v", err)
	}
	if store.Snapshot().StudioTimelapse.Summary.LocalSavingsUSD != nil {
		t.Fatal("expected zero LocalSavingsUSD stripped to nil")
	}
	ctl.SetTimelapseFixedProgress(0.92)
	tt.Frame()
	if tt.HasText("$0.00") {
		t.Fatal("forbidden $0.00 rendered in timelapse morning report")
	}

	// 5. ReduceMotion freezes playback cleanly on Act 3 dawn poster keyframe without pending animation frames.
	ctl.SetTimelapseFixedProgress(-1) // unpin so ReduceMotion path is exercised
	tt.SetPreferences(ui.Preferences{ReduceMotion: true})
	tt.Frame()
	if tt.FramePending() {
		t.Fatal("expected zero pending animation frames under ReduceMotion")
	}
	tt.SetPreferences(ui.Preferences{ReduceMotion: false})

	// 6. ResetForHostChange closes studio/timelapse sheets and resets redaction to safe default ON.
	ctl.OpenStudioFullScreen()
	ctl.ResetForHostChange()
	tt.Frame()
	if ctl.IsStudioFullScreenOpen() || ctl.IsTimelapseOpen() || !ctl.IsTimelapseRedacted() {
		t.Fatalf("ResetForHostChange failed to clear studio state: sheet=%v tl=%v redacted=%v",
			ctl.IsStudioFullScreenOpen(), ctl.IsTimelapseOpen(), ctl.IsTimelapseRedacted())
	}
}

func saveTesterPreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
	t.Helper()
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir previews dir: %v", err)
	}
	img := tt.Image()
	if img == nil {
		t.Fatalf("nil image for preview %s", name)
	}
	outPath := filepath.Join(dir, name)
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create %s: %v", outPath, err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatalf("encode %s: %v", outPath, err)
	}
}

func TestLiveStudioAndTimelapseGoldenSnapshots(t *testing.T) {
	srv, store, ctl, _ := setupStudioTestHarness(t)
	previewDir := strings.TrimSpace(os.Getenv("STUDIO_EXPORT_PREVIEWS_DIR"))

	fixed := time.Date(2026, 12, 6, 6, 30, 0, 0, time.UTC)
	ctl.SetStudioFixedTime(fixed)
	if err := store.RefreshStudioTimelapse(context.Background(), false); err != nil {
		t.Fatalf("RefreshStudioTimelapse: %v", err)
	}
	baseSnap := store.Snapshot()
	baseSnap.RTTMs = 12
	for i := range baseSnap.ActiveRuns {
		baseSnap.ActiveRuns[i].CreatedAt = time.Time{} // keep Elapsed deterministic ("0s") across runs
	}
	for i := range baseSnap.RunningTasks {
		baseSnap.RunningTasks[i].StartedAt = time.Time{}
	}

	// 1. Live Studio Theater — Light 390x844
	ctl.SelectSegment(live.SegmentRuns)
	ctl.SetStudioExpanded(true)
	ttLight := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.MatchGolden(t, ttLight, "testdata/live_studio_theater_light_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "01_studio_theater_light_390x844.png", ttLight)

	// 2. Live Studio Theater — Dark 390x844
	ttDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.MatchGolden(t, ttDark, "testdata/live_studio_theater_dark_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "02_studio_theater_dark_390x844.png", ttDark)

	// 3. Live Studio Theater — Foldable 720x840 Light
	ttFold := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.FoldableViewports[1])
	testutil.MatchGolden(t, ttFold, "testdata/live_studio_theater_foldable_720x840.png")
	saveTesterPreviewPNG(t, previewDir, "03_studio_theater_foldable_720x840.png", ttFold)

	// 4. Overnight Timelapse Act 1 (0.14 · 16:9 · lamps clicking on + camera push-in)
	ctl.OpenStudioTimelapse()
	ctl.SetTimelapseAspect("16:9")
	ctl.SetTimelapseFixedProgress(0.14)
	ttAct1 := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttAct1)
	testutil.MatchGolden(t, ttAct1, "testdata/live_studio_timelapse_act1_16x9_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "04_timelapse_act1_16x9_390x844.png", ttAct1)

	// 5. Overnight Timelapse Act 2 (0.50 · 16:9 · concurrent multi-desk hustle + comedy props + caption)
	ctl.SetTimelapseFixedProgress(0.50)
	ttAct2 := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttAct2)
	testutil.MatchGolden(t, ttAct2, "testdata/live_studio_timelapse_act2_16x9_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "05_timelapse_act2_16x9_390x844.png", ttAct2)

	// 6. Overnight Timelapse Act 3 (0.92 · 16:9 · 32-deg golden dawn sunbeams + Morning Report)
	ctl.SetTimelapseFixedProgress(0.92)
	ttAct3 := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttAct3)
	testutil.MatchGolden(t, ttAct3, "testdata/live_studio_timelapse_act3_16x9_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "06_timelapse_act3_16x9_390x844.png", ttAct3)

	// 7. Overnight Timelapse Act 3 (0.92 · 9:16 portrait preview)
	ctl.SetTimelapseAspect("9:16")
	ttAct3Portrait := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, baseSnap)
		})
	}, testutil.StandardMobileViewports[1])
	testutil.SettleAnimations(ttAct3Portrait)
	testutil.MatchGolden(t, ttAct3Portrait, "testdata/live_studio_timelapse_act3_9x16_390x844.png")
	saveTesterPreviewPNG(t, previewDir, "07_timelapse_act3_9x16_390x844.png", ttAct3Portrait)

	// Optional bonus preview exports (night_quota_wait + zh-Hans + full-screen studio) when previewDir is set.
	if previewDir != "" {
		// 8. Full-Screen Studio Theater (Dark 390x844)
		ctl.CloseStudioTimelapse()
		ctl.OpenStudioFullScreen()
		ttFull := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, baseSnap)
			})
		}, testutil.StandardMobileViewports[1])
		testutil.SettleAnimations(ttFull)
		saveTesterPreviewPNG(t, previewDir, "08_studio_fullscreen_dark_390x844.png", ttFull)

		// 9. Night Quota Wait cozy studio lighting + countdown (390x844)
		resetAt := fixed.Add(4*time.Minute + 12*time.Second)
		srv.ConfigureStudio(func(st *testutil.StudioServerState) {
			st.Snapshot.StudioLighting = api.StudioLightingNightQuotaWait
			st.Snapshot.QuotaResetAt = &resetAt
			for i := range st.Snapshot.Agents {
				st.Snapshot.Agents[i].State = api.StudioAgentStateWaitingQuota
				st.Snapshot.Agents[i].Compacting = false
			}
		})
		_ = store.RefreshStudioSnapshot(context.Background())
		quotaSnap := store.Snapshot()
		quotaSnap.RTTMs = 12
		ttQuota := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, quotaSnap)
			})
		}, testutil.StandardMobileViewports[1])
		testutil.SettleAnimations(ttQuota)
		saveTesterPreviewPNG(t, previewDir, "09_studio_night_quota_wait_390x844.png", ttQuota)

		// 10. zh-Hans Dawn Morning Report (Act 3, 16:9, 390x844 Light)
		i18n.SetPreference(config.LanguageZhHans)
		ctl.CloseStudioFullScreen()
		ctl.OpenStudioTimelapse()
		ctl.SetTimelapseAspect("16:9")
		ctl.SetTimelapseFixedProgress(0.92)
		ttZh := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, baseSnap)
			})
		}, testutil.StandardMobileViewports[1])
		testutil.SettleAnimations(ttZh)
		saveTesterPreviewPNG(t, previewDir, "10_timelapse_act3_zh_light_390x844.png", ttZh)
		i18n.SetPreference(config.LanguageEN)

		// 11. Luminous Handoff Lanes 2.0 — Spotlight mode (Dark 390x844, dims unrelated desks & shows → Out / ← In / ⇄ Both)
		ctl.CloseStudioTimelapse()
		ctl.OpenStudioFullScreen()
		ctl.SetStudioLaneMode(live.StudioLaneModeSmartActive)
		ctl.SetStudioSpotlight("act_agent_1")
		ttSpot := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, baseSnap)
			})
		}, testutil.StandardMobileViewports[1])
		testutil.SettleAnimations(ttSpot)
		saveTesterPreviewPNG(t, previewDir, "11_studio_spotlight_dark_390x844.png", ttSpot)

		// 12. Luminous Handoff Lanes 2.0 — X-Ray All + Single Expanded Flight Pill (Dark 390x844)
		ctl.SetStudioSpotlight("")
		ctl.SetStudioLaneMode(live.StudioLaneModeXRayAll)
		ctl.SelectStudioLane("act_agent_1->act_agent_2:recent_handoff:room_general")
		ttXRay := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownDark())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				ctl.View(c, baseSnap)
			})
		}, testutil.StandardMobileViewports[1])
		testutil.SettleAnimations(ttXRay)
		saveTesterPreviewPNG(t, previewDir, "12_studio_xray_flight_pill_390x844.png", ttXRay)
		ctl.SelectStudioLane("")
		ctl.SetStudioLaneMode(live.StudioLaneModeSmartActive)
	}
}
