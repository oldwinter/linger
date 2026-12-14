package workspace

import (
	"context"
	"errors"
	"testing"
)

func TestAntigravityAccountIdentityFingerprintCheckedDistinguishesUnavailableFromNotFound(t *testing.T) {
	antigravityKeychainHooksMu.Lock()
	origGOOS := antigravityGOOS
	origProbe := antigravityKeychainMetaFn
	antigravityGOOS = func() string { return "darwin" }
	antigravityKeychainHooksMu.Unlock()
	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityGOOS = origGOOS
		antigravityKeychainMetaFn = origProbe
		antigravityKeychainHooksMu.Unlock()
	})

	setProbe := func(fn func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error)) {
		antigravityKeychainHooksMu.Lock()
		antigravityKeychainMetaFn = fn
		antigravityKeychainHooksMu.Unlock()
	}

	home := t.TempDir()
	env := map[string]string{"HOME": home}

	setProbe(func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		return AntigravityKeychainMetadata{CreatedAt: "2026-01-01", Account: "user@example.com"}, AntigravityKeychainFound, nil
	})
	foundFP, inconclusive := AntigravityAccountIdentityFingerprintChecked(env)
	if inconclusive || foundFP == "" {
		t.Fatalf("Found: got (%q, %v), want non-empty conclusive fingerprint", foundFP, inconclusive)
	}

	setProbe(func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, errors.New("keychain timeout")
	})
	unavailFP, inconclusive := AntigravityAccountIdentityFingerprintChecked(env)
	if !inconclusive || unavailFP != "" {
		t.Fatalf("Unavailable: got (%q, %v), want (\"\", true)", unavailFP, inconclusive)
	}

	setProbe(func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		return AntigravityKeychainMetadata{}, AntigravityKeychainNotFound, nil
	})
	notFoundFP, inconclusive := AntigravityAccountIdentityFingerprintChecked(env)
	if inconclusive || notFoundFP == "" || notFoundFP == foundFP {
		t.Fatalf("NotFound: got (%q, %v), want distinct conclusive fingerprint (found=%q)", notFoundFP, inconclusive, foundFP)
	}
}
