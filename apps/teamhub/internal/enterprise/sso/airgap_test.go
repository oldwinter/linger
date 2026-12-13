package sso

import (
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestSafeOIDCClientBlocksNonLoopbackUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	client := NewSafeHTTPClient(SSRFPolicy{
		RequestTimeout:        2 * time.Second,
		AllowPrivateLANIssuer: true,
	})
	for _, target := range []string{
		"https://idp.example.com/.well-known/openid-configuration",
		"https://192.168.10.20/.well-known/openid-configuration",
	} {
		resp, err := client.Get(target)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("target %s: expected airgap.ErrBlocked, got %v", target, err)
		}
	}
	if got := networkactivity.Device.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got < 2 {
		t.Fatalf("expected >= 2 blocked_by_airgap events recorded for enterprise SSO client, got %d", got)
	}
}
