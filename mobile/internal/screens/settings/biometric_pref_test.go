package settings_test

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestBiometricLockSwitchBlockedUntilSupported(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	scr := settings.New(settings.Deps{
		Store: store,
		CheckBiometrics: func(_ context.Context) (biometrics.Kind, error) {
			return biometrics.None, nil
		},
	})
	scr.SelectSection(settings.SectionPreferences)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])

	// 1. Before Refresh completes (bioChecked == false), switch cannot be toggled ON.
	tt.Frame()
	if err := tt.Click(i18n.T("settings.prefs.biometric_a11y")); err == nil {
		tt.Frame()
	}
	if store.Snapshot().Prefs.BiometricLock {
		t.Fatal("BiometricLock MUST NOT turn ON before hardware capability check finishes")
	}

	// 2. After Refresh confirms biometrics unsupported, switch still cannot be toggled ON.
	scr.Refresh(context.Background())
	tt.Frame()
	if err := tt.Click(i18n.T("settings.prefs.biometric_a11y")); err == nil {
		tt.Frame()
	}
	if store.Snapshot().Prefs.BiometricLock {
		t.Fatal("BiometricLock MUST NOT turn ON when biometrics are unsupported")
	}

	// 3. When BiometricLock was already ON, an unlocked user can still turn it OFF in Settings.
	_ = store.SetBiometricPreference(true)
	tt.Frame()
	if err := tt.Click(i18n.T("settings.prefs.biometric_a11y")); err != nil {
		t.Fatalf("expected already-enabled BiometricLock switch clickable to turn OFF: %v", err)
	}
	tt.Frame()
	if store.Snapshot().Prefs.BiometricLock {
		t.Fatal("expected already-enabled BiometricLock switch to turn OFF when tapped in unlocked Settings")
	}
}
