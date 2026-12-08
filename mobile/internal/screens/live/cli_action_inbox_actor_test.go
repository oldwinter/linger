package live

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveCurrentActorIDForTenantFailsClosed(t *testing.T) {
	snap := state.Snapshot{
		TenantID: "tenant_b",
		Identity: &api.CurrentIdentity{
			Actors: []api.Actor{
				{ID: "act_a", TenantID: "tenant_a", Kind: "human"},
			},
		},
	}
	if got := currentActorIDForTenant(snap); got != "" {
		t.Fatalf("mismatched tenant must fail-closed to empty actor ID, got %q", got)
	}

	snapMatch := state.Snapshot{
		TenantID: "tenant_a",
		Identity: snap.Identity,
	}
	if got := currentActorIDForTenant(snapMatch); got != "act_a" {
		t.Fatalf("matching tenant actor ID = %q, want act_a", got)
	}
}

func TestSnoozedCliActionUsesAuthoritativeTitle(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	ctl := NewController(store, NavigationHooks{})
	defer ctl.Close()

	cliRaw, err := json.Marshal(api.CliActionConfirmationDecisionView{
		ActionCode:   "privacy.vault.clear",
		Domain:       "privacy",
		RiskLevel:    "critical",
		RiskFlags:    api.CliActionRiskFlags{Irreversible: true},
		ActionDigest: strings.Repeat("a", 64),
	})
	if err != nil {
		t.Fatalf("marshal cli view: %v", err)
	}
	until := time.Now().Add(30 * time.Minute)
	snap := state.Snapshot{
		SnoozedDecisions: []state.PendingDecisionItem{
			{
				RoomID:       "room_1",
				RoomName:     "Security Ops",
				SnoozedUntil: &until,
				Card: api.DecisionRequestedMessageCard{
					CardType:              "decision_requested",
					DecisionID:            "dec_snoozed_cli",
					Kind:                  "cli_action_confirmation",
					Status:                "pending",
					Title:                 "SPOOFED SNOOZED TITLE",
					Version:               1,
					CliActionConfirmation: cliRaw,
				},
			},
		},
	}

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
				ctl.viewSnoozedBucket(c, snap)
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Clear session privacy vault") {
		t.Fatalf("expected authoritative snoozed title, texts=%v", tt.Texts())
	}
	if tt.HasText("SPOOFED SNOOZED TITLE") {
		t.Fatal("spoofed card.Title leaked into snoozed bucket")
	}
}
