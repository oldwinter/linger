package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	credvault "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
)

func TestOpenDaemonVaultsDisablesPrivateFSFallbackByDefault(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	_, vaultSvc, closeVaults, err := openDaemonVaults(stateDir)
	if err != nil {
		t.Fatalf("openDaemonVaults: %v", err)
	}
	defer func() { _ = closeVaults() }()

	st := vaultSvc.Status()
	if st.StorageBackend == credvault.BackendPrivateFS {
		t.Fatalf("production openDaemonVaults must not default to privatefs backend: %+v", st)
	}
	if st.Available {
		t.Fatalf("production openDaemonVaults must not report available before OS keychain unlock: %+v", st)
	}

	_, err = vaultSvc.SaveEntry(credvault.SaveEntryRequest{
		VaultRef: "vault_blocked",
		Kind:     credvault.KindLogin,
		Title:    "Blocked",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "ShouldNotWriteFallbackKey!",
	})
	var vErr *credvault.VaultError
	if !errors.As(err, &vErr) || vErr.Code != "VAULT_LOCKED" {
		t.Fatalf("expected VAULT_LOCKED when saving before Desktop unlock, got %v", err)
	}

	fallbackKey := filepath.Join(stateDir, "credential-vault", "credential-vault.fallback.key")
	if _, statErr := os.Stat(fallbackKey); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("fallback key file must never be created by default production wiring, stat err=%v", statErr)
	}
}
