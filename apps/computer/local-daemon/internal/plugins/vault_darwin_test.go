//go:build darwin

package plugins

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

// TestR13P1B_KeychainVaultClassifiesExit44AndTimeoutWithoutProcessStateRace
// verifies Codex R13 P1-B directly in internal/plugins/vault.go using a fake
// security executable (never touching the host login Keychain): exit 44 maps
// to keyring.ErrNotFound via errors.As, non-44 errors propagate, and timeouts
// propagate cleanly under -race without reading cmd.ProcessState.
func TestR13P1B_KeychainVaultClassifiesExit44AndTimeoutWithoutProcessStateRace(t *testing.T) {
	account := strings.Repeat("a", 64)

	writeFakeSecurity := func(t *testing.T, script string) string {
		t.Helper()
		bin := filepath.Join(t.TempDir(), "fake-security")
		if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		return bin
	}

	withFakeSecurity := func(t *testing.T, script string) {
		t.Helper()
		prev := keychainSecurityBin
		keychainSecurityBin = writeFakeSecurity(t, script)
		t.Cleanup(func() {
			keychainSecurityBin = prev
		})
	}

	t.Run("exit_44_maps_to_err_not_found", func(t *testing.T) {
		withFakeSecurity(t, "exit 44")
		_, err := keychainVault(t.Context(), "open", account)
		if !errors.Is(err, keyring.ErrNotFound) {
			t.Fatalf("expected keyring.ErrNotFound on exit 44, got %v", err)
		}
	})

	t.Run("non_44_error_propagates", func(t *testing.T) {
		withFakeSecurity(t, "exit 1")
		_, err := keychainVault(t.Context(), "open", account)
		if err == nil || errors.Is(err, keyring.ErrNotFound) {
			t.Fatalf("expected non-ErrNotFound failure on exit 1, got %v", err)
		}
	})

	t.Run("timeout_propagates_without_race", func(t *testing.T) {
		withFakeSecurity(t, "exec /bin/sleep 2")
		ctx, cancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
		defer cancel()
		_, err := keychainVault(ctx, "open", account)
		if err == nil || errors.Is(err, keyring.ErrNotFound) {
			t.Fatalf("expected timeout error, got %v", err)
		}
	})

	t.Run("valid_secret_decodes_base64", func(t *testing.T) {
		rawKey := []byte("0123456789abcdef0123456789abcdef")
		encodedKey := base64.StdEncoding.EncodeToString(rawKey)
		keyringPayload := "go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(encodedKey))
		withFakeSecurity(t, "printf '%s\\n' '"+keyringPayload+"'")
		got, err := keychainVault(t.Context(), "open", account)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if string(got) != string(rawKey) {
			t.Fatalf("decoded key mismatch: got %q want %q", got, rawKey)
		}
	})
}
