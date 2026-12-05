package shell

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestBiometricLockFailsClosedOnUnsupportedHardware(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfg.SetPreferences(config.AppPreferences{BiometricLock: true})
	store := state.NewAppStore(state.Options{
		ConfigStore: cfg,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()

	appShell := New(store, func() bool { return false })
	defer appShell.Close()
	var authErr error = errors.ErrUnsupported
	appShell.authenticateFn = func(_ context.Context, _ string) error {
		return authErr
	}

	tt := testutil.NewPhoneTester(appShell.View, testutil.StandardMobileViewports[1])
	tt.Frame()
	if !store.Snapshot().BiometricLocked {
		t.Fatal("expected shell to start locked when BiometricLock preference is enabled")
	}

	if err := tt.Click("Unlock"); err != nil {
		t.Fatalf("click Unlock: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if tt.HasText("Enable a device passcode in system settings") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Must remain strictly LOCKED on ErrUnsupported with NO zero-auth disable bypass!
	if !store.Snapshot().BiometricLocked {
		t.Fatal("expected BiometricLock to fail closed when biometrics returns ErrUnsupported")
	}
	if tt.HasText("Disable Biometric Lock") {
		t.Fatalf("lock gate MUST NOT expose zero-auth Disable Biometric Lock bypass, texts=%v", tt.Texts())
	}
	if !tt.HasText("Enable a device passcode in system settings") {
		t.Fatalf("expected OS passcode guidance when biometrics unsupported, texts=%v", tt.Texts())
	}
	if !store.Snapshot().Prefs.BiometricLock {
		t.Fatal("expected BiometricLock preference to remain enabled while locked")
	}

	// Once OS device passcode / biometrics succeeds, Unlock clears the lock cleanly.
	authErr = nil
	if err := tt.Click("Unlock"); err != nil {
		t.Fatalf("second click Unlock: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if !store.Snapshot().BiometricLocked {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if store.Snapshot().BiometricLocked {
		t.Fatal("expected unlock after OS authentication succeeds")
	}
}
