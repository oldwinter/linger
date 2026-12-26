package trustnet_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestHTTPPeerRelayClientBlocksSSRFTargetsByDefault(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var internalHits atomic.Int32
	internalSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		internalHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer internalSrv.Close()

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		internalHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer tlsSrv.Close()

	customTr := tlsSrv.Client().Transport.(*http.Transport)
	origProxy := customTr.Proxy
	origDial := customTr.DialContext

	clients := []struct {
		name   string
		client *trustnet.HTTPPeerRelayClient
		target string
	}{
		{name: "nil_transport_loopback", client: trustnet.NewHTTPPeerRelayClient(nil, nil, nil), target: internalSrv.URL},
		{name: "default_transport_loopback", client: trustnet.NewHTTPPeerRelayClient(http.DefaultTransport, nil, nil), target: internalSrv.URL},
		{name: "tls_transport_loopback", client: trustnet.NewHTTPPeerRelayClient(customTr, nil, nil), target: tlsSrv.URL},
	}
	for _, tc := range clients {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.client.ListEnvelopes(ctx, tc.target, "secret-token", "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
				t.Fatalf("%s ListEnvelopes err = %v, want ErrCloudUpstream", tc.name, err)
			}
		})
	}

	// Caller's custom transport must never be mutated in place.
	if (customTr.Proxy == nil) != (origProxy == nil) || (customTr.DialContext == nil) != (origDial == nil) {
		t.Fatal("NewHTTPPeerRelayClient mutated caller *http.Transport")
	}

	pubClient := trustnet.NewHTTPPeerRelayClient(nil, nil, nil)
	blockedEndpoints := []string{
		"http://127.0.0.1:8080",
		"http://localhost:8080",
		"http://[::1]:8080",
		"http://10.0.0.1",
		"http://172.16.0.1",
		"http://192.168.1.1",
		"http://100.64.0.1",
		"http://169.254.169.254",
		"http://100.100.100.200",
		"http://[fd00:ec2::254]",
		"http://metadata.google.internal",
		"http://0x7f000001",
		"http://2130706433",
		"http://0177.0.0.1",
		"http://0.0.0.0:8080",
		"file:///etc/passwd",
		"gopher://127.0.0.1:80",
		"https://user:pass@companion.example.com",
	}
	for _, endpoint := range blockedEndpoints {
		if _, err := pubClient.ListEnvelopes(ctx, endpoint, "secret-token", "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
			t.Errorf("PolicyPublicOnly ListEnvelopes(%q) err = %v, want ErrCloudUpstream", endpoint, err)
		}
	}

	// Even PolicyAllowPrivate must still block IMDS, metadata hostnames, unspecified, and non-canonical IPs.
	privClient := trustnet.NewHTTPPeerRelayClientWithPolicy(nil, nil, nil, netaddr.PolicyAllowPrivate)
	alwaysBlocked := []string{
		"http://169.254.169.254",
		"http://100.100.100.200",
		"http://[fd00:ec2::254]",
		"http://metadata.google.internal",
		"http://0x7f000001",
		"http://2130706433",
		"http://0.0.0.0:8080",
	}
	for _, endpoint := range alwaysBlocked {
		if _, err := privClient.ListEnvelopes(ctx, endpoint, "secret-token", "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
			t.Errorf("PolicyAllowPrivate ListEnvelopes(%q) err = %v, want ErrCloudUpstream", endpoint, err)
		}
	}

	if internalHits.Load() != 0 {
		t.Fatalf("loopback servers received %d hits under PolicyPublicOnly, want 0", internalHits.Load())
	}
}

func TestHTTPPeerRelayClientBlocksAllRedirectsAndHTTPSDowngradeBearerLeak(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var (
		victimHits atomic.Int32
		authMu     sync.Mutex
		leakedAuth string
	)
	victimSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		victimHits.Add(1)
		if auth := r.Header.Get("Authorization"); auth != "" {
			authMu.Lock()
			leakedAuth = auth
			authMu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer victimSrv.Close()

	redirectStatuses := []int{
		http.StatusMovedPermanently,  // 301
		http.StatusFound,             // 302
		http.StatusSeeOther,          // 303
		http.StatusTemporaryRedirect, // 307
		http.StatusPermanentRedirect, // 308
	}

	const secretBearer = "secret-companion-bearer-token"

	for _, code := range redirectStatuses {
		t.Run(fmt.Sprintf("http_redirect_%d", code), func(t *testing.T) {
			redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, victimSrv.URL+"/v1/peers/envelopes", code)
			}))
			defer redirectSrv.Close()

			client := trustnet.NewHTTPPeerRelayClientWithPolicy(nil, nil, nil, netaddr.PolicyAllowPrivate)
			if _, err := client.ListEnvelopes(ctx, redirectSrv.URL, secretBearer, "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
				t.Fatalf("GET %d redirect err = %v, want ErrCloudUpstream", code, err)
			}
			if _, err := client.DepositEnvelope(ctx, redirectSrv.URL, secretBearer, trustnet.CloudDepositEnvelopeRequest{
				SenderHostID:    "host_a",
				RecipientHostID: "host_b",
				CipherKind:      "sealed_a2a",
				CiphertextB64:   "ZmFrZQ",
			}); !errors.Is(err, trustnet.ErrCloudUpstream) {
				t.Fatalf("POST %d redirect err = %v, want ErrCloudUpstream", code, err)
			}
		})

		t.Run(fmt.Sprintf("https_to_http_downgrade_%d", code), func(t *testing.T) {
			tlsRedirectSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, victimSrv.URL+"/v1/peers/envelopes", code)
			}))
			defer tlsRedirectSrv.Close()

			client := trustnet.NewHTTPPeerRelayClientWithPolicy(tlsRedirectSrv.Client().Transport, nil, nil, netaddr.PolicyAllowPrivate)
			if _, err := client.ListEnvelopes(ctx, tlsRedirectSrv.URL, secretBearer, "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
				t.Fatalf("HTTPS->HTTP GET %d redirect err = %v, want ErrCloudUpstream", code, err)
			}
			if _, err := client.DepositEnvelope(ctx, tlsRedirectSrv.URL, secretBearer, trustnet.CloudDepositEnvelopeRequest{
				SenderHostID:    "host_a",
				RecipientHostID: "host_b",
				CipherKind:      "sealed_a2a",
				CiphertextB64:   "ZmFrZQ",
			}); !errors.Is(err, trustnet.ErrCloudUpstream) {
				t.Fatalf("HTTPS->HTTP POST %d redirect err = %v, want ErrCloudUpstream", code, err)
			}
		})
	}

	// Same-host redirect must also be rejected (never follow 3xx).
	var sameHostTargetHits atomic.Int32
	sameHostTLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect-target" {
			sameHostTargetHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"envelopes":[]}`))
			return
		}
		http.Redirect(w, r, "/redirect-target", http.StatusFound)
	}))
	defer sameHostTLS.Close()

	sameHostClient := trustnet.NewHTTPPeerRelayClientWithPolicy(sameHostTLS.Client().Transport, nil, nil, netaddr.PolicyAllowPrivate)
	if _, err := sameHostClient.ListEnvelopes(ctx, sameHostTLS.URL, secretBearer, "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
		t.Fatalf("same-host 302 err = %v, want ErrCloudUpstream", err)
	}
	if sameHostTargetHits.Load() != 0 {
		t.Fatalf("same-host redirect target hit %d times, want 0", sameHostTargetHits.Load())
	}

	authMu.Lock()
	gotLeak := leakedAuth
	authMu.Unlock()
	if victimHits.Load() != 0 || gotLeak != "" {
		t.Fatalf("redirect target hit %d times with Authorization=%q, want 0 hits and empty Authorization", victimHits.Load(), gotLeak)
	}
}

func TestHTTPPeerRelayClientIgnoresAmbientProxyEnv(t *testing.T) {
	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer proxySrv.Close()

	t.Setenv("HTTP_PROXY", proxySrv.URL)
	t.Setenv("HTTPS_PROXY", proxySrv.URL)
	t.Setenv("ALL_PROXY", proxySrv.URL)

	ctx := context.Background()

	// Public-only clients must never route through HTTP_PROXY even when given a transport with ProxyFromEnvironment.
	for _, client := range []*trustnet.HTTPPeerRelayClient{
		trustnet.NewHTTPPeerRelayClient(nil, nil, nil),
		trustnet.NewHTTPPeerRelayClient(http.DefaultTransport, nil, nil),
		trustnet.NewHTTPPeerRelayClient(&http.Transport{Proxy: http.ProxyFromEnvironment}, nil, nil),
	} {
		if _, err := client.ListEnvelopes(ctx, "http://169.254.169.254", "secret-token", "host_1", 10); err == nil {
			t.Fatal("expected IMDS call to fail without touching ambient proxy")
		}
	}

	// Compliant private-policy client also bypasses HTTP_PROXY and talks directly to the real endpoint.
	var directHits atomic.Int32
	directSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		directHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer directSrv.Close()

	privClient := trustnet.NewHTTPPeerRelayClientWithPolicy(&http.Transport{Proxy: http.ProxyFromEnvironment}, nil, nil, netaddr.PolicyAllowPrivate)
	if _, err := privClient.ListEnvelopes(ctx, directSrv.URL, "tok", "host_1", 10); err != nil {
		t.Fatalf("direct ListEnvelopes failed: %v", err)
	}
	if directHits.Load() != 1 {
		t.Fatalf("directHits = %d, want 1", directHits.Load())
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("ambient proxy received %d requests, want 0", proxyHits.Load())
	}
}

func TestHTTPPeerRelayClientPublicOnlyBlocksLoopbackUnderAirGap(t *testing.T) {
	var loopbackHits atomic.Int32
	loopbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		loopbackHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"envelopes":[]}`))
	}))
	defer loopbackSrv.Close()

	_, _ = airgap.SetEnabled(true, "test", false)
	defer func() { _, _ = airgap.SetEnabled(false, "test", false) }()

	ledger := &networkactivity.Ledger{}
	client := trustnet.NewHTTPPeerRelayClient(nil, ledger, nil)
	ctx := context.Background()

	// Under Air-Gapped Mode, PolicyPublicOnly must still reject loopback rather than routing to airgap's loopbackPool.
	if _, err := client.ListEnvelopes(ctx, loopbackSrv.URL, "secret-token", "host_1", 10); !errors.Is(err, trustnet.ErrCloudUpstream) {
		t.Fatalf("loopback under Air-Gapped Mode err = %v, want ErrCloudUpstream", err)
	}
	if loopbackHits.Load() != 0 {
		t.Fatalf("loopback server hit %d times under Air-Gapped Mode, want 0", loopbackHits.Load())
	}

	// Public destinations still fail with ErrAirGapped under Air-Gapped Mode.
	if _, err := client.ListEnvelopes(ctx, "https://companion.example.invalid", "secret-token", "host_1", 10); !errors.Is(err, trustnet.ErrAirGapped) {
		t.Fatalf("public host under Air-Gapped Mode err = %v, want ErrAirGapped", err)
	}
}

func TestServicePassesTenantAndAccountScopeToTransportAirGapGuard(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var (
		inviteHits       atomic.Int32
		midflightAirGap  atomic.Bool
		seenMu           sync.Mutex
		seenEmptyScope   bool
		seenScopedChecks int
	)

	relaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/peers/hosts/challenge":
			kp, _ := trustnet.GenerateStaticKeypair()
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"challenge_id":      "pch_scope_1",
				"nonce":             base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x24}, 32)),
				"server_public_key": trustnet.EncodePublicKey(kp.Public),
				"expires_at":        time.Now().UTC().Add(2 * time.Minute).Format(time.RFC3339Nano),
			})
		case "/v1/peers/hosts":
			// Flip per-account Air-Gap state AFTER RegisterHost completes so the
			// transport-level allow guard must enforce the real tenant/account scope
			// before CreateInvite dials the relay.
			if r.Header.Get("Authorization") == "Bearer tok-midflight" {
				midflightAirGap.Store(true)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case "/v1/peers/invites":
			inviteHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"invite_code_hash":"h","creator_host_id":"host","creator_public_key":"pk","status":"pending"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer relaySrv.Close()

	repo := trustnet.NewMemoryRepository()
	svc := trustnet.NewService(repo, testBox(t), trustnet.Options{
		AllowPrivateEndpointsForTest: true,
		CompanionLink: func(_ context.Context, tenantID, accountID string) trustnet.CompanionLink {
			seenMu.Lock()
			if tenantID == "" || accountID == "" {
				seenEmptyScope = true
			} else {
				seenScopedChecks++
			}
			seenMu.Unlock()

			if tenantID == "ten_a" && accountID == "acc_midflight" {
				return trustnet.CompanionLink{
					EndpointURL: relaySrv.URL,
					RelayURL:    "wss://relay.example.test/v1/connect",
					AuthToken:   "tok-midflight",
					AirGapped:   midflightAirGap.Load(),
				}
			}
			if tenantID == "ten_a" && accountID == "acc_allowed" {
				return trustnet.CompanionLink{
					EndpointURL: relaySrv.URL,
					RelayURL:    "wss://relay.example.test/v1/connect",
					AuthToken:   "tok-allowed",
					AirGapped:   false,
				}
			}
			return trustnet.CompanionLink{}
		},
	})

	// Mid-flight per-account Air-Gap toggle must block CreateInvite at the transport layer.
	inv, err := svc.CreateInvite(ctx, "ten_a", "acc_midflight", trustnet.CreateInviteInput{
		DisplayName: "Alice",
		Label:       "Midflight Airgap",
	})
	if err != nil {
		t.Fatalf("CreateInvite with midflight airgap returned unexpected error: %v", err)
	}
	if inv.ID == "" {
		t.Fatal("expected local invite record when cloud publish is blocked by Air-Gap")
	}
	if inviteHits.Load() != 0 {
		t.Fatalf("CreateInvite dialed /v1/peers/invites %d times after mid-flight per-account airgap, want 0", inviteHits.Load())
	}

	// Unrelated account in the same tenant is NOT blocked and succeeds cleanly.
	if _, err := svc.CreateInvite(ctx, "ten_a", "acc_allowed", trustnet.CreateInviteInput{
		DisplayName: "Bob",
		Label:       "Allowed Peer",
	}); err != nil {
		t.Fatalf("CreateInvite for acc_allowed failed: %v", err)
	}
	if inviteHits.Load() != 1 {
		t.Fatalf("inviteHits = %d, want 1 (only acc_allowed)", inviteHits.Load())
	}

	seenMu.Lock()
	empty := seenEmptyScope
	scoped := seenScopedChecks
	seenMu.Unlock()
	if empty {
		t.Fatal("CompanionLink/isAirGapped was invoked with empty tenantID or accountID")
	}
	if scoped == 0 {
		t.Fatal("expected scoped tenantID/accountID checks")
	}
}

func TestHTTPPeerRelayClientHappyPathCompliantRelay(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	const expectedBearer = "valid-peer-relay-token"
	var gotAuthHeaders []string
	var authMu sync.Mutex

	serverKP, err := trustnet.GenerateStaticKeypair()
	if err != nil {
		t.Fatalf("GenerateStaticKeypair server: %v", err)
	}
	defer serverKP.Zeroize()

	clientKP, err := trustnet.GenerateStaticKeypair()
	if err != nil {
		t.Fatalf("GenerateStaticKeypair client: %v", err)
	}
	defer clientKP.Zeroize()

	relaySrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authMu.Lock()
		gotAuthHeaders = append(gotAuthHeaders, r.Header.Get("Authorization"))
		authMu.Unlock()

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/peers/hosts/challenge":
			_ = json.NewEncoder(w).Encode(trustnet.CloudHostBindChallenge{
				ChallengeID:     "pch_happy_1",
				Nonce:           base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x11}, 32)),
				ServerPublicKey: trustnet.EncodePublicKey(serverKP.Public),
				ExpiresAt:       time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/peers/hosts":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/peers/envelopes":
			_ = json.NewEncoder(w).Encode(trustnet.CloudEnvelopeRecord{
				EnvelopeID:      "env_1",
				SenderHostID:    "host_sender",
				RecipientHostID: "host_recipient",
				CipherKind:      "sealed_a2a",
				CiphertextB64:   "Y2lwaGVy",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/peers/envelopes":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"envelopes": []trustnet.CloudEnvelopeRecord{{
					EnvelopeID:      "env_1",
					SenderHostID:    "host_sender",
					RecipientHostID: "host_recipient",
					CipherKind:      "sealed_a2a",
					CiphertextB64:   "Y2lwaGVy",
				}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/peers/envelopes/env_1/ack":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer relaySrv.Close()

	client := trustnet.NewHTTPPeerRelayClientWithPolicy(relaySrv.Client().Transport, nil, nil, netaddr.PolicyAllowPrivate)
	hostID := trustnet.HostIDFromPublicKey(clientKP.Public)
	pubB64 := trustnet.EncodePublicKey(clientKP.Public)

	if err := client.RegisterHost(ctx, relaySrv.URL, expectedBearer, hostID, pubB64, clientKP.Private); err != nil {
		t.Fatalf("RegisterHost: %v", err)
	}
	deposited, err := client.DepositEnvelope(ctx, relaySrv.URL, expectedBearer, trustnet.CloudDepositEnvelopeRequest{
		SenderHostID:    "host_sender",
		RecipientHostID: "host_recipient",
		CipherKind:      "sealed_a2a",
		CiphertextB64:   "Y2lwaGVy",
	})
	if err != nil || deposited.EnvelopeID != "env_1" {
		t.Fatalf("DepositEnvelope: got=%+v err=%v", deposited, err)
	}
	listed, err := client.ListEnvelopes(ctx, relaySrv.URL, expectedBearer, "host_recipient", 10)
	if err != nil || len(listed) != 1 || listed[0].EnvelopeID != "env_1" {
		t.Fatalf("ListEnvelopes: got=%+v err=%v", listed, err)
	}
	if err := client.AckEnvelope(ctx, relaySrv.URL, expectedBearer, "env_1"); err != nil {
		t.Fatalf("AckEnvelope: %v", err)
	}

	authMu.Lock()
	defer authMu.Unlock()
	if len(gotAuthHeaders) != 5 {
		t.Fatalf("got %d requests, want 5", len(gotAuthHeaders))
	}
	for i, h := range gotAuthHeaders {
		if h != "Bearer "+expectedBearer {
			t.Fatalf("request %d Authorization = %q, want %q", i, h, "Bearer "+expectedBearer)
		}
	}
}
