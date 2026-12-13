package transport

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestGatewayControlPlaneBlocksNonLoopbackAndProxyUnderAirgap(t *testing.T) {
	networkactivity.Device.Clear("")
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		networkactivity.Device.Clear("")
	})

	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxySrv.Close()
	proxyURL, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatal(err)
	}

	plane := GatewayControlPlane{
		URL:         "wss://198.51.100.46/v1/runner-gateway",
		BearerToken: "test-token",
		Dialer: &websocket.Dialer{
			Proxy: http.ProxyURL(proxyURL),
		},
	}
	_, connectErr := plane.Connect(context.Background(), Hello{})
	if !errors.Is(connectErr, airgap.ErrBlocked) {
		t.Fatalf("expected airgap.ErrBlocked, got %v", connectErr)
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("forged proxy received %d hit(s) under airgap, want 0", proxyHits.Load())
	}
	events := networkactivity.Device.Snapshot("")
	found := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == "gateway" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected blocked_by_airgap gateway event, got %+v", events)
	}
}
