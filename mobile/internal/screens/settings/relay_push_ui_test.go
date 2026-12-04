package settings_test

import (
	"context"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestSettingsRelayOverviewAndPushPreferencesCardBilingual(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		if err := cfgStore.UpsertHost(config.HostProfile{
			ID:             "relay_settings_host",
			Name:           "Relay MacBook",
			Mode:           config.HostModeRelay,
			RelayURL:       "wss://relay.heylinger.com",
			HostPublicKey:  relaytransport.EncodeKey(kp.Public),
			RelayHostID:    relaytransport.HostIDOf(kp.Public),
			PreferredRoute: config.RoutePreferenceAuto,
			PushEnabled:    true,
		}); err != nil {
			t.Fatal(err)
		}
		_ = cfgStore.SetActiveHost("relay_settings_host")

		var storeNotifies atomic.Int32
		store := state.NewAppStore(state.Options{
			ConfigStore:      cfgStore,
			DataDir:          t.TempDir(),
			LanguageOverride: &lang,
			OnNotify: func() {
				storeNotifies.Add(1)
			},
		})
		scr := settings.New(settings.Deps{
			Store: store,
			CheckBiometrics: func(context.Context) (biometrics.Kind, error) {
				return biometrics.None, nil
			},
		})

		tt := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
				scr.View(c)
			})
		}, testutil.StandardMobileViewports[0])
		tt.Frame()
		if !tt.HasText(i18n.T("settings.host.relay_e2ee")) {
			t.Errorf("locale %s: expected settings.host.relay_e2ee in Overview", lang)
		}

		// Preferences section renders Relay & Background Push card with controls.
		scr.SelectSection(settings.SectionPreferences)
		tt.Frame()
		for range 8 {
			if tt.HasText(i18n.T("settings.relay.title")) {
				break
			}
			tt.Scroll(195, 420, 0, 260)
			tt.Frame()
		}
		if !tt.HasText(i18n.T("settings.relay.title")) {
			t.Errorf("locale %s: expected Relay & Background Push card in Preferences", lang)
		}

		// Store.Notify fallback: switching section invokes Store OnNotify even when Screen.Deps.OnNotify is nil.
		before := storeNotifies.Load()
		scr.SelectSection(settings.SectionOverview)
		if storeNotifies.Load() <= before {
			t.Errorf("locale %s: expected Settings screen enqueueUI to fall back to Store.Notify()", lang)
		}
		store.Disconnect()
	}
}
