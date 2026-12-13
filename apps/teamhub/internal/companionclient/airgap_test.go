package companionclient

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestCloudClientHardBlocksUnderGlobalAirgap(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	ledger := &networkactivity.Ledger{}
	client := NewCloudClient(nil, ledger, nil)

	_, err := client.CurrentEntitlement(context.Background(), "https://198.51.100.72", "token")
	if !errors.Is(err, ErrAirGapped) {
		t.Fatalf("expected ErrAirGapped under global Air-Gapped Mode, got %v", err)
	}
	if ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatal("expected blocked_by_airgap event recorded to companionclient ledger")
	}
}
