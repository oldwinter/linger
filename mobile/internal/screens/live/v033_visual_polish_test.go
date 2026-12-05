package live_test

import (
	"context"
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

func TestLiveV033VisualPolishNoClippingAcrossViewportsAndLocales(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	// Seed long agent display name, long room name, running background task, waiting & snoozed items.
	now := time.Now().UTC()
	longOrigin := "Cross-Platform Release Operations & QA Verification Room"
	snoozeUntil := now.Add(3 * time.Hour)
	srv.Rooms[0].Name = longOrigin
	if len(srv.Agents) > 0 {
		srv.Agents[0].Actor.DisplayName = "Principal Release & Mobile Cross-Device QA Specialist"
	}
	srv.SetRunningTasks([]api.TenantRunningTask{
		{
			TaskID:          "task_polish_1",
			Title:           "Verify Android & iOS companion visual polish across dark and light themes",
			OriginRoomID:    srv.Rooms[0].ID,
			AssigneeAgentID: "act_agent_1",
			AssigneeName:    "Principal Release & Mobile Cross-Device QA Specialist",
			StartedAt:       now.Add(-5 * time.Minute),
			LatestSummary:   "Checking narrow 320px and 390px viewports",
			WorkItemID:      "wi_1",
			Status:          api.TenantRunningTaskStatusRunning,
		},
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := live.NewController(store, live.NavigationHooks{
		OnOpenRoom: func(string) {},
		OnWatchRun: func(string, string) {},
	})
	defer ctl.Close()

	// 1. Live > Approvals (390x844 EN Light): all 4 inbox filter pills including Snoozed MUST fit inside 390px with zero clipping!
	i18n.SetPreference(config.LanguageEN)
	ctl.SelectSegment(live.SegmentApprovals)
	ctl.SelectInboxFilter(live.InboxFilterNeedsYou)
	tt390 := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1]) // 390x844
	tt390.Frame()

	snoozedRect, ok := tt390.Find("Snoozed")
	if !ok {
		t.Fatalf("expected Snoozed inbox pill on 390x844, texts=%v", tt390.Texts())
	}
	if snoozedRect.X+snoozedRect.W > 390.5 {
		t.Fatalf("Snoozed inbox pill clipped past 390px viewport: %+v", snoozedRect)
	}

	// 2. Narrow 320x640 + 390x844 across EN & zh-Hans, Dark & Light:
	// Waiting card (long origin room + NeedsApproval), Snoozed card, Agents list (long name), and Runs (background tasks).
	for _, vp := range []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640
		testutil.StandardMobileViewports[1], // 390x844
	} {
		for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
			t.Run(vp.Name+"_"+string(lang), func(t *testing.T) {
				i18n.SetPreference(lang)

				snap := store.Snapshot()
				snap.NeedsYouAvailable = true
				snap.WaitingWorkItems = []api.NeedsYouInboxWorkItemEntry{
					{
						WorkItem: api.WorkItem{
							ID:      "wi_wait_long",
							Number:  42,
							Title:   "Approve final v0.3.3 release notes & tag",
							State:   "waiting",
							Version: 1,
						},
						OriginRoomName: &longOrigin,
						NeedsApproval:  true,
					},
				}
				snap.SnoozedDecisions = []state.PendingDecisionItem{
					{
						RoomID:       srv.Rooms[0].ID,
						RoomName:     longOrigin,
						Snoozed:      true,
						SnoozedUntil: &snoozeUntil,
						Card: api.DecisionRequestedMessageCard{
							DecisionID: "dec_sn_1",
							Kind:       "runtime_permission",
							Title:      "Run final cross-stack E2E suite",
							Status:     "pending",
						},
					},
				}

				checkOverflow := func(label string, tt *ui.Tester) {
					t.Helper()
					for _, info := range tt.AccessAll() {
						if info.Offscreen || info.Bounds.W <= 0 || info.Bounds.H <= 0 {
							continue
						}
						if info.Role == ui.RoleButton {
							if info.Bounds.X+info.Bounds.W > float32(vp.Width)+1.5 {
								t.Fatalf("%s (%s/%s): button %q overflows viewport %.0f: %+v",
									label, vp.Name, lang, info.Name, float32(vp.Width), info.Bounds)
							}
						}
					}
				}

				for _, check := range []struct {
					name   string
					seg    int
					filter int
				}{
					{"runs", live.SegmentRuns, live.InboxFilterNeedsYou},
					{"waiting", live.SegmentApprovals, live.InboxFilterWaiting},
					{"snoozed", live.SegmentApprovals, live.InboxFilterSnoozed},
					{"agents", live.SegmentAgents, live.InboxFilterNeedsYou},
				} {
					ctl.SelectSegment(check.seg)
					ctl.SelectInboxFilter(check.filter)
					tt := testutil.NewPhoneTester(func(c *ui.Context) {
						c.SetTheme(theme.TownDark())
						ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
							ctl.View(c, snap)
						})
					}, vp)
					tt.Frame()
					checkOverflow(check.name, tt)
				}
			})
		}
	}
}
