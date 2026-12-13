package daemon

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// P1-1 regression: operationPreparationFingerprint must incorporate sorted
// LocalVaultIDs so a vaultless prepare is never reused for a run with attached
// vaults, and detached/changed vaults never reuse stale MCP bindings.
func TestOperationPreparationFingerprintIncludesSortedLocalVaultIDs(t *testing.T) {
	base := provider.OperationSpec{
		Provider:        "codex",
		OperationKind:   "run.start",
		ResumeSessionID: "thread-1",
		TenantID:        "ten_1",
		AgentID:         "agt_1",
		ComputerID:      "comp_1",
		ScopeID:         "ctx_1",
	}
	fpNoVault, err := operationPreparationFingerprint(base)
	if err != nil {
		t.Fatalf("fingerprint without vaults: %v", err)
	}

	withVault := base
	withVault.LocalVaultIDs = []string{"lvlt_alpha123456"}
	fpWithVault, err := operationPreparationFingerprint(withVault)
	if err != nil {
		t.Fatalf("fingerprint with vault: %v", err)
	}
	if fpNoVault == fpWithVault {
		t.Fatal("expected LocalVaultIDs to change operationPreparationFingerprint")
	}

	orderA := base
	orderA.LocalVaultIDs = []string{"lvlt_alpha123456", "lvlt_beta789012"}
	orderB := base
	orderB.LocalVaultIDs = []string{"lvlt_beta789012", "lvlt_alpha123456"}
	fpA, err := operationPreparationFingerprint(orderA)
	if err != nil {
		t.Fatalf("fingerprint orderA: %v", err)
	}
	fpB, err := operationPreparationFingerprint(orderB)
	if err != nil {
		t.Fatalf("fingerprint orderB: %v", err)
	}
	if fpA != fpB {
		t.Fatalf("expected order-independent LocalVaultIDs fingerprint, got %s != %s", fpA, fpB)
	}
}
