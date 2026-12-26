package trustnet_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

func TestHTTPPeerRelayClientBlocksSSRFAndRedirectTokenLeak(t *testing.T) {
	t.Parallel()

	var internalHits atomic.Int32
	var authMu sync.Mutex
	var leakedAuth string

	internalSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		internalHits.Add(1)
		if auth := r.Header.Get("Authorization"); auth != "" {
			authMu.Lock()
			leakedAuth = auth
			authMu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer internalSrv.Close()

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, internalSrv.URL+"/v1/peers/envelopes", http.StatusFound)
	}))
	defer redirectSrv.Close()

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, internalSrv.URL+"/v1/peers/envelopes", http.StatusFound)
	}))
	defer tlsSrv.Close()

	ctx := context.Background()
	const bearer = "secret-companion-bearer-token"

	t.Run("default_transport_blocks_loopback_and_redirect", func(t *testing.T) {
		client := trustnet.NewHTTPPeerRelayClient(http.DefaultTransport, nil, nil)
		if _, err := client.ListEnvelopes(ctx, redirectSrv.URL, bearer, "host-1", 10); err == nil {
			t.Fatal("ListEnvelopes unexpectedly succeeded against loopback redirect server")
		}
		if internalHits.Load() != 0 {
			t.Fatalf("internal loopback server hit %d times, want 0", internalHits.Load())
		}
	})

	t.Run("tls_transport_blocks_https_to_http_downgrade_and_loopback", func(t *testing.T) {
		client := trustnet.NewHTTPPeerRelayClient(tlsSrv.Client().Transport, nil, nil)
		if _, err := client.ListEnvelopes(ctx, tlsSrv.URL, bearer, "host-1", 10); err == nil {
			t.Fatal("ListEnvelopes unexpectedly succeeded against TLS downgrade redirect server")
		}
		if internalHits.Load() != 0 {
			t.Fatalf("internal server hit %d times, want 0", internalHits.Load())
		}
	})

	t.Run("check_redirect_blocks_302_and_https_downgrade_even_with_custom_roundtripper", func(t *testing.T) {
		// Wrap tlsSrv.Client().Transport in a non-*http.Transport RoundTripper so the
		// initial request reaches redirectSrv / tlsSrv (simulating a compromised public
		// relay returning 302) and verify CheckRedirect independently blocks every hop.
		rawTLS := tlsSrv.Client().Transport
		client := trustnet.NewHTTPPeerRelayClient(roundTripFunc(func(req *http.Request) (*http.Response, error) {
			return rawTLS.RoundTrip(req)
		}), nil, nil)

		if _, err := client.ListEnvelopes(ctx, redirectSrv.URL, bearer, "host-1", 10); err == nil {
			t.Fatal("ListEnvelopes followed 302 redirect via custom RoundTripper")
		}
		if _, err := client.ListEnvelopes(ctx, tlsSrv.URL, bearer, "host-1", 10); err == nil {
			t.Fatal("ListEnvelopes followed HTTPS->HTTP downgrade redirect via custom RoundTripper")
		}
		if internalHits.Load() != 0 {
			t.Fatalf("internal server hit %d times after redirect attempts, want 0", internalHits.Load())
		}
		authMu.Lock()
		gotAuth := leakedAuth
		authMu.Unlock()
		if gotAuth != "" {
			t.Fatalf("Authorization header leaked across redirect: %q", gotAuth)
		}
	})
}

func TestTrustServicePassesTenantAndAccountContextToAirgapGuard(t *testing.T) {
	t.Parallel()

	var seenMu sync.Mutex
	type lookupCall struct {
		tenantID  string
		accountID string
	}
	var calls []lookupCall
	var callNum atomic.Int32

	// Flip airgap on right after resolveCompanionLink (when CompanionLink is called
	// the 2nd time inside the HTTPPeerRelayClient allow callback) and return
	// AirGapped=false for empty tenantID/accountID so the transport guard can only
	// block when real caller context is propagated.
	ledger := &networkactivity.Ledger{}
	svc := trustnet.NewService(trustnet.NewMemoryRepository(), testBox(t), trustnet.Options{
		Ledger: ledger,
		CompanionLink: func(_ context.Context, tenantID, accountID string) trustnet.CompanionLink {
			n := callNum.Add(1)
			seenMu.Lock()
			calls = append(calls, lookupCall{tenantID: tenantID, accountID: accountID})
			seenMu.Unlock()
			isAir := n >= 2 && tenantID == "ten_scoped" && accountID == "acc_scoped"
			return trustnet.CompanionLink{
				EndpointURL: "https://companion.example.invalid",
				RelayURL:    "wss://companion.example.invalid/v1/connect",
				AuthToken:   "tok_scoped",
				AirGapped:   isAir,
			}
		},
	})

	_, err := svc.SyncWithCloud(context.Background(), "ten_scoped", "acc_scoped")
	if !errors.Is(err, trustnet.ErrAirGapped) {
		t.Fatalf("SyncWithCloud err = %v, want ErrAirGapped from transport allow guard", err)
	}

	seenMu.Lock()
	snapshot := append([]lookupCall(nil), calls...)
	seenMu.Unlock()
	if len(snapshot) < 2 {
		t.Fatalf("expected CompanionLink called by both service and transport guard, got %+v", snapshot)
	}
	for i, c := range snapshot {
		if c.tenantID != "ten_scoped" || c.accountID != "acc_scoped" {
			t.Fatalf("CompanionLink call[%d] = %+v, want tenantID=ten_scoped accountID=acc_scoped", i, c)
		}
	}
}
