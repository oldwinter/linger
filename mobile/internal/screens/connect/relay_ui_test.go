package connect_test

import (
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/screens/connect"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestConnectionHubRelayHostBadgeAndRelayURIPreviewBilingual(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Relay Studio Mac",
		HostKey: relaytransport.EncodeKey(kp.Public),
		Invite:  "inv_ui_test",
		Relay:   "wss://relay.heylinger.com",
	})
	if err != nil {
		t.Fatal(err)
	}

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		if err := cfgStore.UpsertHost(config.HostProfile{
			ID:             "relay_ui_host",
			Name:           "Relay Studio Mac",
			Mode:           config.HostModeRelay,
			RelayURL:       "wss://relay.heylinger.com",
			HostPublicKey:  relaytransport.EncodeKey(kp.Public),
			RelayHostID:    relaytransport.HostIDOf(kp.Public),
			PreferredRoute: config.RoutePreferenceAuto,
		}); err != nil {
			t.Fatal(err)
		}
		_ = cfgStore.SetActiveHost("relay_ui_host")

		store := state.NewAppStore(state.Options{
			ConfigStore:      cfgStore,
			DataDir:          t.TempDir(),
			LanguageOverride: &lang,
		})
		hub := connect.NewHub(store)
		hub.PrefillPairURI(relayURI)

		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				hub.View(c)
			})
		}, testutil.StandardMobileViewports[0])
		tt.Frame()

		if !tt.HasText(i18n.T("connect.relay_noise_badge")) {
			t.Errorf("locale %s: expected Noise_XK badge in Connection Hub", lang)
		}
		if !tt.HasText(i18n.T("connect.mode.relay")) {
			t.Errorf("locale %s: expected E2EE Relay mode badge in Connection Hub", lang)
		}

		// Opening the saved Relay-only host ActionSheet displays its RelayURL instead of blank.
		hub.SelectSegment(0)
		tt.Frame()
		if err := tt.Click(i18n.Tf("connect.host_a11y", map[string]any{"name": "Relay Studio Mac"})); err != nil {
			t.Errorf("locale %s: click saved relay host row: %v", lang, err)
		} else {
			tt.Frame()
			if !tt.HasText("wss://relay.heylinger.com") {
				t.Errorf("locale %s: expected RelayURL in ActionSheet for Relay-only host, texts=%v", lang, tt.Texts())
			}
			tt.Key(0, ui.KeyEscape)
			tt.Frame()
		}

		// Direct login plain-HTTP switch exposes an accessible label.
		hub.SelectSegment(2)
		tt.Frame()
		if _, ok := tt.AccessByRole(ui.RoleSwitch, i18n.T("connect.allow_plain_http_direct")); !ok {
			t.Errorf("locale %s: expected accessible switch label on Direct Login plain-HTTP toggle", lang)
		}
		store.Disconnect()
	}
}
