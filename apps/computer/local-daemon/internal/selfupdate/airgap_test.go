package selfupdate

import (
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestScriptStagerClientBlocksNonLoopbackUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	resp, err := (ScriptStager{}).client().Get("https://198.51.100.43/app.tar.gz")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked, got %v", err)
	}
	events := networkactivity.Device.Snapshot("")
	found := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == "updater" && ev.Kind == "app_update" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected blocked_by_airgap updater event, got %+v", events)
	}
}
