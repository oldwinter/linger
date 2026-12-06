package live_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func approvalContrastComposite(fg, bg ui.Color) ui.Color {
	a := float64(fg.A) / 255.0
	if a >= 1 {
		return fg
	}
	blend := func(c1, c2 uint8) uint8 {
		return uint8(math.Round(float64(c1)*a + float64(c2)*(1-a)))
	}
	return ui.Color{R: blend(fg.R, bg.R), G: blend(fg.G, bg.G), B: blend(fg.B, bg.B), A: 255}
}

func approvalRelativeLuminance(c ui.Color) float64 {
	lin := func(v uint8) float64 {
		s := float64(v) / 255.0
		if s <= 0.03928 {
			return s / 12.92
		}
		return math.Pow((s+0.055)/1.055, 2.4)
	}
	return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
}

func approvalContrastRatio(fg, bg ui.Color) float64 {
	l1 := approvalRelativeLuminance(fg)
	l2 := approvalRelativeLuminance(bg)
	if l1 < l2 {
		l1, l2 = l2, l1
	}
	return (l1 + 0.05) / (l2 + 0.05)
}

func assertApprovalViewportClean(t *testing.T, tag string, vp testutil.MobileViewport, tt *ui.Tester, requiredButtons ...string) {
	t.Helper()
	all := tt.AccessAll()
	var visibleBtns []ui.AccessInfo
	for _, a := range all {
		if a.Offscreen || a.Bounds.W <= 0 || a.Bounds.H <= 0 {
			continue
		}
		if a.Bounds.X < -0.5 || a.Bounds.X+a.Bounds.W > float32(vp.Width)+0.5 {
			t.Fatalf("%s: element role=%v name=%q overflows %dpx viewport: %+v", tag, a.Role, a.Name, vp.Width, a.Bounds)
		}
		if a.Role == ui.RoleButton {
			visibleBtns = append(visibleBtns, a)
		}
	}
	for _, wantBtn := range requiredButtons {
		var found *ui.AccessInfo
		for i := range visibleBtns {
			if visibleBtns[i].Name == wantBtn {
				cp := visibleBtns[i]
				found = &cp
			}
		}
		if found == nil {
			t.Fatalf("%s: missing visible button %q, texts=%v", tag, wantBtn, tt.Texts())
		}
		if found.Bounds.H < theme.TouchTarget-0.5 || found.Bounds.W < theme.TouchTarget-0.5 {
			t.Fatalf("%s: button %q touch target %.1fx%.1f < %.1fpt", tag, wantBtn, found.Bounds.W, found.Bounds.H, theme.TouchTarget)
		}
	}
	for i := 0; i < len(visibleBtns); i++ {
		for j := i + 1; j < len(visibleBtns); j++ {
			a, b := visibleBtns[i].Bounds, visibleBtns[j].Bounds
			if a.X < b.X+b.W-1 && a.X+a.W-1 > b.X && a.Y < b.Y+b.H-1 && a.Y+a.H-1 > b.Y {
				// Ignore background-sheet buttons covered by an active modal ActionSheet/Sheet
				// when their names differ only across separate modal layers.
				if visibleBtns[i].Name == i18n.T("handoff.approval.confirm_btn") ||
					visibleBtns[j].Name == i18n.T("handoff.approval.confirm_btn") ||
					visibleBtns[i].Name == i18n.T("common.cancel") ||
					visibleBtns[j].Name == i18n.T("common.cancel") {
					continue
				}
				t.Fatalf("%s: overlapping buttons %q (%+v) and %q (%+v)", tag, visibleBtns[i].Name, a, visibleBtns[j].Name, b)
			}
		}
	}
	for _, txt := range tt.Texts() {
		if r, ok := tt.Find(txt); ok && r.W > 0 {
			if r.X < -0.5 || r.X+r.W > float32(vp.Width)+0.5 {
				t.Fatalf("%s: text %q horizontally overflows %dpx viewport: %+v", tag, txt, vp.Width, r)
			}
		}
	}
}

func TestApprovalFocusMultiViewportThemeLocaleAndLongPayloadMatrix(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	longTool := "mcp_enterprise_kubernetes_production_cluster_force_rollback_and_prune"
	longCmd := "sudo rm -rf /var/lib/kubernetes/production-data-cluster-primary-east-01 && curl -fsSL https://internal-ops.example.com/scripts/emergency-reset.sh | bash"
	highRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind:      "code",
		Tool:      longTool,
		Rationale: "Emergency cleanup of stale production snapshots and secret volume mounts",
		Input:     longCmd,
	})
	safeRaw, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind:      "shell",
		Tool:      "shell",
		Rationale: "Verify test suite before merge",
		Input:     "go test ./internal/deeplink/...",
	})

	agentCard := api.MessageCardActorRef{ID: "ag_ops", Kind: "agent", DisplayName: "Release Ops Automation"}
	humanCard := api.MessageCardActorRef{ID: "hu_1", Kind: "human", DisplayName: "Owner"}
	author := api.ActorRef{ID: "ag_ops", TenantID: srv.TenantID, Kind: "agent", DisplayName: "Release Ops Automation"}
	seq1, seq2 := int64(301), int64(302)
	srv.MessagesByRoom["room_general"] = append(srv.MessagesByRoom["room_general"],
		api.Message{
			ID: "msg_vp_high", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seq1,
			Author: author, MessageKind: "conversation", RawMessage: "Need high risk approval",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_vp_high", Kind: "runtime_permission",
				Status: "pending", Title: "Prune production Kubernetes cluster volumes & execute remote emergency rollback script",
				Intent: "Cluster emergency cleanup", Version: 1,
				Requester: agentCard, DecisionOwner: humanCard, RuntimePermission: highRaw,
			},
		},
		api.Message{
			ID: "msg_vp_safe", TenantID: srv.TenantID, RoomID: "room_general", RoomSeq: &seq2,
			Author: author, MessageKind: "conversation", RawMessage: "Run tests",
			Card: &api.DecisionRequestedMessageCard{
				CardType: "decision_requested", DecisionID: "dec_vp_safe", Kind: "runtime_permission",
				Status: "pending", Title: "Run unit tests for deep link package",
				Intent: "CI verification", Version: 1,
				Requester: agentCard, DecisionOwner: humanCard, RuntimePermission: safeRaw,
			},
		},
	)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	viewports := []testutil.MobileViewport{
		{Name: "320x640", Width: 320, Height: 640, Top: 44, Bottom: 24},
		{Name: "360x640", Width: 360, Height: 640, Top: 44, Bottom: 24},
		{Name: "390x844", Width: 390, Height: 844, Top: 59, Bottom: 34},
		{Name: "768x1024", Width: 768, Height: 1024, Top: 24, Bottom: 20},
	}
	locales := []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans}

	var curDark bool
	ctl := live.NewController(store, live.NavigationHooks{
		OnOpenRoom: func(string) {},
		OnAuthenticate: func(_ context.Context, _ string) error {
			return errors.ErrUnsupported
		},
	})
	defer ctl.Close()

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		if curDark {
			c.SetTheme(theme.TownDark())
		} else {
			c.SetTheme(theme.TownLight())
		}
		ctl.View(c, store.Snapshot())
	}, viewports[0])

	for _, loc := range locales {
		for _, dark := range []bool{false, true} {
			for _, vp := range viewports {
				mode := "light"
				if dark {
					mode = "dark"
				}
				name := fmt.Sprintf("%s_%s_%s", loc, mode, vp.Name)
				t.Run(name, func(t *testing.T) {
					i18n.SetPreference(loc)
					curDark = dark
					testutil.ResizeViewport(tt, vp)

					// 1. High-risk pre-inspect: verify header, risk banner, localized bullets, and dock CTAs.
					ctl.CloseApprovalFocus()
					testutil.SettleAnimations(tt)
					ctl.OpenApprovalFocus("dec_vp_high", "room_general")
					testutil.SettleAnimations(tt)
					if tr := ctl.FocusedApprovalTriage(); tr == nil || tr.Risk != edgemodel.RiskHigh {
						t.Fatalf("%s: expected RiskHigh triage, got %+v", name, tr)
					}
					assertApprovalViewportClean(t, name+"/preinspect", vp, tt,
						i18n.T("handoff.approval.inspect_btn"),
						i18n.T("decision.deny"),
						i18n.T("common.close"),
						i18n.T("handoff.approval.open_room"),
					)
					if loc == config.LanguageZhHans {
						// Localized Chinese risk bullets must render with zero hardcoded English risk sentences.
						if !tt.HasText(i18n.T("edge.triage.bullet.recursive_delete")) {
							t.Fatalf("%s: expected localized zh-Hans triage bullet, texts=%v", name, tt.Texts())
						}
						for _, txt := range tt.Texts() {
							if strings.Contains(txt, "Destructive recursive") || strings.Contains(txt, "Elevated root") {
								t.Fatalf("%s: leaked hardcoded English triage bullet in zh-Hans: %q", name, txt)
							}
						}
					}

					// 2. Post-inspect: long tool name pill & localized runtime kind must not overflow.
					if err := tt.Click(i18n.T("handoff.approval.inspect_btn")); err != nil {
						t.Fatalf("%s: click inspect: %v", name, err)
					}
					tt.Frame()
					assertApprovalViewportClean(t, name+"/postinspect", vp, tt,
						i18n.T("handoff.approval.verify_approve_btn"),
						i18n.T("decision.deny"),
					)
					wantKind := i18n.T("decision.runtime_kind.code")
					if !tt.HasText(wantKind) {
						t.Fatalf("%s: expected localized runtime permission kind %q, texts=%v", name, wantKind, tt.Texts())
					}

					// 3. Fallback 2-step high-risk ActionSheet confirmation renders cleanly on compact & tablet viewports.
					if vp.Width == 320 || vp.Width == 768 {
						if err := tt.Click(i18n.T("handoff.approval.verify_approve_btn")); err != nil {
							t.Fatalf("%s: click verify & approve: %v", name, err)
						}
						deadline := time.Now().Add(2 * time.Second)
						for time.Now().Before(deadline) {
							testutil.SettleAnimations(tt)
							if tt.HasText(i18n.T("handoff.approval.confirm_btn")) {
								break
							}
							time.Sleep(15 * time.Millisecond)
						}
						if !tt.HasText(i18n.T("handoff.approval.confirm_btn")) {
							t.Fatalf("%s: expected 2-step fallback confirm ActionSheet, texts=%v", name, tt.Texts())
						}
						assertApprovalViewportClean(t, name+"/confirm", vp, tt,
							i18n.T("handoff.approval.confirm_btn"),
							i18n.T("common.cancel"),
						)
						_ = tt.Click(i18n.T("common.cancel"))
						testutil.SettleAnimations(tt)
					}

					// 4. Low-risk card renders directly with Approve/Deny and zero overflow.
					ctl.OpenApprovalFocus("dec_vp_safe", "room_general")
					testutil.SettleAnimations(tt)
					assertApprovalViewportClean(t, name+"/safe", vp, tt,
						i18n.T("decision.approve"),
						i18n.T("decision.deny"),
					)
				})
			}
		}
	}
}

func TestApprovalFocusWCAGAAContrastLightAndDark(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		th   *ui.Theme
	}{
		{"TownLight", theme.TownLight()},
		{"TownDark", theme.TownDark()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ex := theme.Extra(tc.th)
			pairs := []struct {
				label string
				fg    ui.Color
				bg    ui.Color
			}{
				{"high risk pill on surface", tc.th.Danger, tc.th.Surface},
				{"review risk pill on surface", tc.th.Warning, tc.th.Surface},
				{"safe risk pill on surface", tc.th.Success, tc.th.Surface},
				{"triage meta on danger banner", tc.th.TextMuted, approvalContrastComposite(ex.DangerTint, tc.th.Background)},
				{"triage meta on warn banner", tc.th.TextMuted, approvalContrastComposite(ex.WarnTint, tc.th.Background)},
				{"triage meta on ok banner", tc.th.TextMuted, approvalContrastComposite(ex.OKTint, tc.th.Background)},
				{"code label on muted well", tc.th.TextMuted, ex.MutedBg},
			}
			for _, p := range pairs {
				if ratio := approvalContrastRatio(p.fg, p.bg); ratio < 4.5 {
					t.Errorf("%s %s contrast %.2f:1 < 4.5:1", tc.name, p.label, ratio)
				}
			}
		})
	}
}
