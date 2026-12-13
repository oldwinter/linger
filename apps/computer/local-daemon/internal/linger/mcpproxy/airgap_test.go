package mcpproxy

import (
	"errors"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestSSRFGuardedTransportBlocksNonLoopbackUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	client := &http.Client{Transport: NewSSRFGuardedTransport(false)}
	resp, err := client.Get("https://198.51.100.42/mcp")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked, got %v", err)
	}
	events := networkactivity.Device.Snapshot("")
	found := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == "mcp" && ev.Sent == 0 && ev.Received == 0 {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected blocked_by_airgap mcp event in networkactivity.Device, got %+v", events)
	}
}
