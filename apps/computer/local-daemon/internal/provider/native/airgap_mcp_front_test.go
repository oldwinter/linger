package native

import (
	"errors"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestMCPFrontTransportBlocksNonLoopbackUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	front, err := newMCPFront()
	if err != nil {
		t.Fatal(err)
	}
	defer front.Close()

	client := &http.Client{Transport: front.transport}
	resp, reqErr := client.Get("https://198.51.100.45/mcp")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(reqErr, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked, got %v", reqErr)
	}
	events := networkactivity.Device.Snapshot("")
	found := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == "mcp" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected blocked_by_airgap mcp event, got %+v", events)
	}
}
