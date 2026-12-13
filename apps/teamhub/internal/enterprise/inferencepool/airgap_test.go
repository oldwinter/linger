package inferencepool

import (
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestSafeNodeHTTPClientBlocksNonLoopbackUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	client := newSafeNodeHTTPClient(2*time.Second, nil, nil)
	resp, err := client.Get("https://198.51.100.70/v1/models")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked, got %v", err)
	}
	if networkactivity.Device.BlockedCount("", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatal("expected blocked_by_airgap event recorded for enterprise inferencepool")
	}
}
