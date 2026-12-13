package agentregistry

import (
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSanitizeHelperLocalVaultMeta(t *testing.T) {
	t.Parallel()

	isObs := true
	name := "Research Vault"
	mode := httpapi.HelperLocalVaultAccessModeAppendInbox
	inbox := "Inbox/LingerX"
	count := 128

	encoded, vaultName, err := sanitizeHelperLocalVaultMeta(&httpapi.HelperLocalVaultMeta{
		IsObsidianVault: &isObs,
		VaultName:       &name,
		AccessMode:      &mode,
		WritableSubpath: &inbox,
		NoteCount:       &count,
	})
	if err != nil {
		t.Fatalf("sanitize valid meta: %v", err)
	}
	if vaultName != "Research Vault" {
		t.Fatalf("expected Research Vault, got %q", vaultName)
	}
	decoded := decodeHelperLocalVaultMeta(encoded)
	if decoded == nil || decoded.VaultName == nil || *decoded.VaultName != "Research Vault" ||
		decoded.WritableSubpath == nil || *decoded.WritableSubpath != "Inbox/LingerX" {
		t.Fatalf("unexpected decoded meta: %#v", decoded)
	}

	// Reject traversal / absolute subpath / invalid access mode
	badPaths := []string{"../secret", "/etc/passwd", `Inbox\foo`, "Inbox\x00bad"}
	for _, bad := range badPaths {
		sub := bad
		if _, _, err := sanitizeHelperLocalVaultMeta(&httpapi.HelperLocalVaultMeta{WritableSubpath: &sub}); err == nil {
			t.Fatalf("expected writable_subpath %q to be rejected", bad)
		}
	}
	badMode := httpapi.HelperLocalVaultAccessMode("read_write")
	if _, _, err := sanitizeHelperLocalVaultMeta(&httpapi.HelperLocalVaultMeta{AccessMode: &badMode}); err == nil {
		t.Fatal("expected unsupported access_mode to be rejected")
	}
}
