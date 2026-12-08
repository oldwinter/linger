package rooms

import (
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestRoomsResetForHostChangeStopsDecisionCardTimers(t *testing.T) {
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

	now := time.Now().UTC()
	exp := now.Add(75 * time.Millisecond)
	cliRaw, err := json.Marshal(api.CliActionConfirmationDecisionView{
		ActionCode:   "models.remove",
		Domain:       "models",
		RiskLevel:    "critical",
		RiskFlags:    api.CliActionRiskFlags{Irreversible: true},
		ActionDigest: strings.Repeat("a", 64),
	})
	if err != nil {
		t.Fatalf("marshal cli view: %v", err)
	}
	card := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_host_reset_timer",
		Kind:                  "cli_action_confirmation",
		Status:                "pending",
		Title:                 "Ignored",
		Version:               1,
		ExpiresAt:             &exp,
		DecisionOwner:         api.MessageCardActorRef{ID: "hu_1", Kind: "human", DisplayName: "Owner"},
		CliActionConfirmation: cliRaw,
	}

	var fired atomic.Int32
	st := ctl.decisionStateFor(card.DecisionID)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		components.DecisionCardView(c, "room_1", "Room", card, st, components.DecisionCardCallbacks{
			CurrentActorID: "hu_1",
			Now:            func() time.Time { return now },
			OnExpireNotify: func() { fired.Add(1) },
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Switching hosts must stop all scheduled decision timers and drop cached state.
	ctl.ResetForHostChange()
	ctl.mu.Lock()
	remaining := len(ctl.decisionStates)
	ctl.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected decisionStates to be cleared on host reset, got %d", remaining)
	}

	time.Sleep(150 * time.Millisecond)
	if got := fired.Load(); got != 0 {
		t.Fatalf("expected stopped timer not to fire after ResetForHostChange, got %d callbacks", got)
	}
}

func TestCurrentActorIDForTenantFailsClosedOnTenantMismatch(t *testing.T) {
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

	snapNoTenant := state.Snapshot{
		TenantID: "",
		Identity: snap.Identity,
	}
	if got := currentActorIDForTenant(snapNoTenant); got != "act_a" {
		t.Fatalf("empty tenant fallback actor ID = %q, want act_a", got)
	}
}
