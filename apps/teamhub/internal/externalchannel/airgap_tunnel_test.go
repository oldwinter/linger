package externalchannel

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestTunnelClientDropsActiveWSOnAirgapAndSuppressesProxy(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	// 1. Proxy must be nil on WS dialer so ambient HTTP_PROXY cannot tunnel out.
	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxySrv.Close()
	t.Setenv("HTTP_PROXY", proxySrv.URL)
	t.Setenv("HTTPS_PROXY", proxySrv.URL)

	ledger := &networkactivity.Ledger{}
	secret := []byte("0123456789abcdef0123456789abcdef")

	remoteClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:   "https://198.51.100.55",
		HostID:         "host_airgap_test",
		IngressSecret:  secret,
		Ingest:         func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
		ActivityLedger: ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	if remoteClient.dialer.Proxy != nil {
		t.Fatal("externalchannel WS dialer.Proxy must be nil")
	}

	_, _ = airgap.SetEnabled(true, "test", false)
	if _, resp, dialErr := remoteClient.dialer.DialContext(context.Background(), remoteClient.relayWSURL, nil); dialErr == nil {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		t.Fatal("expected remote externalchannel WS dial to fail under Air-Gapped Mode")
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("proxy received %d hit(s) under Air-Gapped Mode, want 0", proxyHits.Load())
	}
	if ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatal("expected blocked_by_airgap event recorded to tunnel ActivityLedger")
	}

	// 2. Active WS session must close immediately when Air-Gapped Mode turns ON.
	_, _ = airgap.SetEnabled(false, "test", false)
	closedCh := make(chan struct{}, 1)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				select {
				case closedCh <- struct{}{}:
				default:
				}
				return
			}
		}
	}))
	defer srv.Close()

	localClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:   srv.URL,
		HostID:         "host_airgap_ws",
		IngressSecret:  secret,
		Ingest:         func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
		ActivityLedger: ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, resp, err := localClient.dialer.DialContext(context.Background(), wsURL, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}

	sessionDone := make(chan struct{})
	go func() {
		defer close(sessionDone)
		_, _ = localClient.runWSSession(context.Background(), conn)
	}()

	time.Sleep(50 * time.Millisecond)
	_, _ = airgap.SetEnabled(true, "test", false)

	select {
	case <-sessionDone:
	case <-time.After(3 * time.Second):
		t.Fatal("active externalchannel WS session did not terminate on Air-Gapped Mode enable")
	}
	select {
	case <-closedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("server did not observe externalchannel WS close on Air-Gapped Mode enable")
	}
}
