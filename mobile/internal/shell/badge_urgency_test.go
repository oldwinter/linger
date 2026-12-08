package shell

import (
	"context"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func TestNavTabBadgeUrgencySemanticsAndNonAndroidMoreGate(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	sh := New(store, func() bool { return false })
	t.Cleanup(sh.Close)

	captureSpecs := func(snap state.Snapshot) []navTabSpec {
		var specs []navTabSpec
		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			specs = sh.navTabSpecs(c, snap)
		}, testutil.StandardMobileViewports[1])
		tt.Frame()
		return specs
	}

	light := theme.TownLight()
	ex := theme.Extra(light)

	// Case 1: Unread chat messages + blocking Needs You approvals + non-Android pending release.
	specs := captureSpecs(state.Snapshot{
		Rooms: []api.RoomListItem{
			{ID: "r1", UnreadMessageCount: 4},
		},
		PendingDecisions: []state.PendingDecisionItem{
			{RoomID: "r1", Card: api.DecisionRequestedMessageCard{DecisionID: "d1"}},
		},
		BlockedTerminals: []api.NeedsYouInboxHerdrTerminalItem{
			{ID: "term_1"},
		},
		Update: updater.Snapshot{
			CanSelfInstall: false, // iOS / non-Android must NEVER badge More tab!
			Status:         updater.StatusAvailable,
			Release:        &updater.ReleaseInfo{Version: "9.9.9"},
		},
	})

	roomsSpec := specs[state.TabRooms]
	if roomsSpec.Badge != "4" {
		t.Fatalf("TabRooms badge = %q, want 4", roomsSpec.Badge)
	}
	if roomsSpec.BadgeColor != ex.Brand || roomsSpec.BadgeText != ex.OnBrand {
		t.Fatalf("TabRooms unread badge must use calm brand color (not danger red): got bg=%v fg=%v, want bg=%v fg=%v",
			roomsSpec.BadgeColor, roomsSpec.BadgeText, ex.Brand, ex.OnBrand)
	}

	liveSpec := specs[state.TabLive]
	if liveSpec.Badge != "2" || liveSpec.BadgeDot {
		t.Fatalf("TabLive blocking Needs You badge = %q dot=%v, want '2' dot=false", liveSpec.Badge, liveSpec.BadgeDot)
	}
	if liveSpec.BadgeColor != light.Danger || liveSpec.BadgeText != ex.OnDanger {
		t.Fatalf("TabLive blocking Needs You must use Danger color: got bg=%v fg=%v, want bg=%v fg=%v",
			liveSpec.BadgeColor, liveSpec.BadgeText, light.Danger, ex.OnDanger)
	}

	moreSpec := specs[state.TabMore]
	if moreSpec.Badge != "" {
		t.Fatalf("TabMore must NOT show update badge when CanSelfInstall==false (iOS/non-Android), got %q", moreSpec.Badge)
	}

	// Case 2: Zero blocking Needs You items + passive ActiveRuns > 0 -> subtle dot only (no noisy count!).
	specsPassive := captureSpecs(state.Snapshot{
		ActiveRuns: []api.RoomRunStatus{
			{RunID: "run_1", Status: "active"},
			{RunID: "run_2", Status: "active"},
		},
		Update: updater.Snapshot{
			CanSelfInstall: true, // Android CAN show "1" update badge.
			Status:         updater.StatusAvailable,
			Release:        &updater.ReleaseInfo{Version: "9.9.9"},
		},
	})
	livePassive := specsPassive[state.TabLive]
	if livePassive.Badge != "" || !livePassive.BadgeDot {
		t.Fatalf("TabLive passive active runs should render subtle dot only (Badge='', BadgeDot=true), got Badge=%q BadgeDot=%v",
			livePassive.Badge, livePassive.BadgeDot)
	}
	if livePassive.BadgeColor != ex.Brand {
		t.Fatalf("TabLive passive dot color = %v, want Brand %v", livePassive.BadgeColor, ex.Brand)
	}
	if specsPassive[state.TabMore].Badge != "1" {
		t.Fatalf("TabMore Android update badge = %q, want '1'", specsPassive[state.TabMore].Badge)
	}

	// Case 3: Zero blocking Needs You items + zero active Meta runs + RunningTasks > 0 -> subtle dot only.
	specsBgTasks := captureSpecs(state.Snapshot{
		RunningTasks: []api.TenantRunningTask{
			{TaskID: "bg_1", OriginRoomID: "r1", Status: api.TenantRunningTaskStatusRunning},
		},
	})
	liveBgTasks := specsBgTasks[state.TabLive]
	if liveBgTasks.Badge != "" || !liveBgTasks.BadgeDot {
		t.Fatalf("TabLive running background tasks should render subtle dot only (Badge='', BadgeDot=true), got Badge=%q BadgeDot=%v",
			liveBgTasks.Badge, liveBgTasks.BadgeDot)
	}
	if liveBgTasks.BadgeColor != ex.Brand {
		t.Fatalf("TabLive background tasks dot color = %v, want Brand %v", liveBgTasks.BadgeColor, ex.Brand)
	}
}

func TestNavTabBadge99PlusGeometryDoesNotOccludeIconCenterOrClipPillTop(t *testing.T) {
	iconWrap := ui.Rect{X: 10, Y: 5, W: tabIconWrapWidth, H: tabIconWrapHeight}
	cx := iconWrap.X + iconWrap.W/2
	iconLeft := cx - tabIconGlyphSize/2
	iconRight := cx + tabIconGlyphSize/2

	for _, badge := range []string{"1", "42", "99+"} {
		br := tabBadgeRect(iconWrap, badge)
		if br.X <= cx {
			t.Errorf("badge %q X=%.1f must stay to the right of icon center %.1f (icon=[%.1f..%.1f])",
				badge, br.X, cx, iconLeft, iconRight)
		}
		overlap := iconRight - br.X
		if overlap > tabIconGlyphSize*0.38 {
			t.Errorf("badge %q horizontal overlap %.1fpt exceeds 38%% of %.0fpt icon width",
				badge, overlap, tabIconGlyphSize)
		}
		// Active tab pill has 5pt top padding; badge halo extends 1.5pt above br.Y.
		haloTopInPill := 5 + (br.Y - iconWrap.Y) - 1.5
		if haloTopInPill < 2.0 {
			t.Errorf("badge %q halo top clearance %.1fpt inside active pill is too tight (<2pt)", badge, haloTopInPill)
		}
		// Narrowest 320px bottom dock tab pill half-width is 28pt.
		haloRightFromCenter := (br.X + br.W + 1.5) - cx
		if haloRightFromCenter > 28.0 {
			t.Errorf("badge %q halo right edge +%.1fpt from center overflows 320px tab pill half-width (28pt)", badge, haloRightFromCenter)
		}
	}
	if got := tabBadgeFontSize("99+"); got >= 8.5 {
		t.Errorf("expected tighter font size for 3-char 99+ badge, got %.1f", got)
	}
}

func TestLiveTabTopBarChineseTitleFitsAt390pxAnd320px(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageZhHans)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfg.SetPreferences(config.AppPreferences{
		Theme:    config.ThemeDark,
		Language: config.LanguageZhHans,
	})
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	store.SetRTTMs(18)
	store.SetActiveTab(state.TabLive)

	sh := New(store, func() bool { return true })
	t.Cleanup(sh.Close)

	title := i18n.T("live.title") // 5 CJK chars in zh-Hans
	for _, tc := range []struct {
		vp           testutil.MobileViewport
		minTitleW    float32
		expectChipTx bool
	}{
		{testutil.StandardMobileViewports[1], 100, true}, // 390x844 (20pt bold 5 CJK chars ~= 97pt)
		{testutil.StandardMobileViewports[0], 90, false}, // 320x640 (18pt bold 5 CJK chars ~= 87pt)
	} {
		t.Run(tc.vp.Name, func(t *testing.T) {
			tt := testutil.NewPhoneTester(sh.View, tc.vp)
			testutil.SettleAnimations(tt)

			r, ok := tt.Find(title)
			if !ok {
				t.Fatalf("%s: TabLive title %q not found, texts=%v", tc.vp.Name, title, tt.Texts())
			}
			if r.W < tc.minTitleW {
				t.Errorf("%s: TabLive title %q width %.1fpt < %.1fpt (risk of ellipsis truncation)",
					tc.vp.Name, title, r.W, tc.minTitleW)
			}
			if tc.expectChipTx {
				wantChip := i18n.T("conn.badge.tls_pinned")
				if !tt.HasText(wantChip) {
					t.Errorf("%s: expected visible connection status pill %q, texts=%v", tc.vp.Name, wantChip, tt.Texts())
				}
			}
			// Verify the 3 top bar action buttons & connection chip all keep >= 44pt touch targets.
			for _, a11yKey := range []string{"briefing.nav_a11y", "ws.nav_a11y", "terminals.nav_a11y"} {
				lbl := i18n.T(a11yKey)
				br, found := tt.Find(lbl)
				if !found {
					t.Fatalf("%s: top bar button %q not found", tc.vp.Name, lbl)
				}
				if br.W < theme.TouchTarget-0.5 || br.H < theme.TouchTarget-0.5 {
					t.Errorf("%s: top bar button %q size %.1fx%.1f < 44pt", tc.vp.Name, lbl, br.W, br.H)
				}
			}
		})
	}
}
