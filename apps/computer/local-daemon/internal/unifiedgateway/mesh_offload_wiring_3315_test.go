package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func TestNewMeshOffloadHTTPClient_3315_NoPanicWhenDefaultTransportWrappedAndBlocksLoopback(t *testing.T) {
	origDefault := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = origDefault })

	// 1. Non-*http.Transport wrapper (e.g. airgap.WrapTransport or test RoundTripper).
	http.DefaultTransport = testMeshRoundTripperFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("wrapper should never be called")
	})
	clientWrapped := newMeshOffloadHTTPClient()
	assertHardenedMeshHTTPClient(t, clientWrapped)

	// 2. Nil DefaultTransport.
	http.DefaultTransport = nil
	clientNil := newMeshOffloadHTTPClient()
	assertHardenedMeshHTTPClient(t, clientNil)

	// 3. Concrete *http.Transport carrying custom Proxy / DialTLSContext must have them stripped.
	http.DefaultTransport = &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialTLSContext: func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("custom DialTLSContext must be cleared")
		},
	}
	clientCloned := newMeshOffloadHTTPClient()
	assertHardenedMeshHTTPClient(t, clientCloned)

	// 4. Prove the production client refuses live loopback connections with 0 requests & 0 Bearer tokens sent.
	const secretToken = "sk-lx-dial-guard-secret-3315"
	var (
		hits         atomic.Int64
		leakedTokens atomic.Int64
	)
	victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), secretToken) {
			leakedTokens.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(victim.Close)

	victimHostPort := hostPortFromTestURL(t, victim.URL)
	_, victimPort, _ := strings.Cut(victimHostPort, ":")

	blockedURLs := []string{
		fmt.Sprintf("http://127.0.0.1:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://127.1.2.3:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://[::1]:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://[::ffff:127.0.0.1]:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://localhost:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://foo.localhost:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://localhost.:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://0.0.0.0:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://[::]:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://2130706433:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://0x7f000001:%s/v1/chat/completions", victimPort),
		fmt.Sprintf("http://0177.0.0.1:%s/v1/chat/completions", victimPort),
		"http://169.254.169.254:80/latest/meta-data",
	}

	for _, targetURL := range blockedURLs {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, targetURL, strings.NewReader(`{}`))
		if err != nil {
			continue
		}
		req.Header.Set("Authorization", "Bearer "+secretToken)
		resp, doErr := clientWrapped.Do(req)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if doErr == nil {
			t.Fatalf("clientWrapped.Do(%q) unexpectedly succeeded", targetURL)
		}
		if !errors.Is(doErr, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("clientWrapped.Do(%q) err = %v, want ErrDisallowedOffloadEndpoint", targetURL, doErr)
		}
	}

	if hits.Load() != 0 || leakedTokens.Load() != 0 {
		t.Fatalf("production mesh client contacted loopback victim: hits=%d leakedTokens=%d, want 0/0",
			hits.Load(), leakedTokens.Load())
	}
}

func assertHardenedMeshHTTPClient(t *testing.T, client *http.Client) {
	t.Helper()
	if client == nil {
		t.Fatal("newMeshOffloadHTTPClient returned nil")
	}
	tr, ok := client.Transport.(*http.Transport)
	if !ok || tr == nil {
		t.Fatalf("mesh client transport = %T, want non-nil *http.Transport", client.Transport)
	}
	if tr.Proxy != nil {
		t.Fatal("mesh transport must disable ambient Proxy")
	}
	if tr.DialContext == nil {
		t.Fatal("mesh transport must install SSRF-guarded DialContext")
	}
	if tr.Dial != nil || tr.DialTLS != nil || tr.DialTLSContext != nil {
		t.Fatal("mesh transport must clear Dial/DialTLS/DialTLSContext so HTTPS cannot bypass DialContext")
	}
	if client.CheckRedirect == nil || !errors.Is(client.CheckRedirect(nil, nil), http.ErrUseLastResponse) {
		t.Fatal("mesh client CheckRedirect must block 3xx redirects with http.ErrUseLastResponse")
	}
}

func TestNewMeshOffloadDialContext_3315_BlocksDNSRebindingAndPreDNSLoopback(t *testing.T) {
	t.Parallel()

	const secretToken = "sk-lx-dns-rebind-secret-3315"
	var (
		victimHits   atomic.Int64
		leakedTokens atomic.Int64
	)
	victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		victimHits.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), secretToken) {
			leakedTokens.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(victim.Close)

	victimHostPort := hostPortFromTestURL(t, victim.URL)
	_, victimPort, _ := strings.Cut(victimHostPort, ":")

	// 1. DNS rebinding on syntactically valid mDNS (.local) and Tailscale (.ts.net) hostnames.
	rebindCases := []struct {
		name string
		host string
		ips  []netip.Addr
	}{
		{name: "rebind_ipv4_loopback", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("127.0.0.1")}},
		{name: "rebind_ipv4_loopback_subnet", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("127.1.2.3")}},
		{name: "rebind_ipv6_loopback", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("::1")}},
		{name: "rebind_ipv4_mapped_loopback", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("::ffff:127.0.0.1")}},
		{name: "rebind_mixed_loopback_and_lan", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("192.168.1.50")}},
		{name: "rebind_unspecified_v4", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("0.0.0.0")}},
		{name: "rebind_unspecified_v6", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("::")}},
		{name: "rebind_imds_aws_v4", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("169.254.169.254")}},
		{name: "rebind_imds_alibaba", host: "evil.tail99aa.ts.net", ips: []netip.Addr{netip.MustParseAddr("100.100.100.200")}},
		{name: "rebind_imds_aws_v6", host: "evil.tail99aa.ts.net", ips: []netip.Addr{netip.MustParseAddr("fd00:ec2::254")}},
		{name: "rebind_mixed_imds_and_lan", host: "evil.tail99aa.ts.net", ips: []netip.Addr{netip.MustParseAddr("169.254.169.254"), netip.MustParseAddr("100.64.1.5")}},
		{name: "rebind_link_local_v6", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("fe80::1")}},
		{name: "rebind_multicast", host: "evil-peer.local", ips: []netip.Addr{netip.MustParseAddr("224.0.0.1")}},
		{name: "rebind_public_ip", host: "evil.tail99aa.ts.net", ips: []netip.Addr{netip.MustParseAddr("8.8.8.8")}},
	}

	for _, tc := range rebindCases {
		t.Run(tc.name, func(t *testing.T) {
			dialFn := newMeshOffloadDialContext(2*time.Second, func(context.Context, string, string) ([]netip.Addr, error) {
				return tc.ips, nil
			})
			client := &http.Client{
				Transport: &http.Transport{
					Proxy:       nil,
					DialContext: dialFn,
				},
			}
			req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost,
				fmt.Sprintf("http://%s:%s/v1/chat/completions", tc.host, victimPort), strings.NewReader(`{}`))
			req.Header.Set("Authorization", "Bearer "+secretToken)
			resp, err := client.Do(req)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
				t.Fatalf("DNS rebind %s err = %v, want ErrDisallowedOffloadEndpoint", tc.name, err)
			}
		})
	}

	// 2. Disallowed hostnames must fail closed BEFORE any DNS lookup is issued.
	var lookupCount atomic.Int64
	noDNS := newMeshOffloadDialContext(2*time.Second, func(context.Context, string, string) ([]netip.Addr, error) {
		lookupCount.Add(1)
		return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
	})
	for _, host := range []string{
		"localhost",
		"foo.localhost",
		"localhost.",
		"localhost.local",
		"127.0.0.1.nip.io",
		"api.openai.com",
		"2130706433",
		"0x7f000001",
		"0177.0.0.1",
	} {
		conn, err := noDNS(context.Background(), "tcp", net.JoinHostPort(host, victimPort))
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("pre-DNS dial(%q) err = %v, want ErrDisallowedOffloadEndpoint", host, err)
		}
	}
	if lookupCount.Load() != 0 {
		t.Fatalf("expected 0 DNS lookups for disallowed hosts, got %d", lookupCount.Load())
	}

	if victimHits.Load() != 0 || leakedTokens.Load() != 0 {
		t.Fatalf("DNS rebinding reached loopback victim: hits=%d leakedTokens=%d, want 0/0",
			victimHits.Load(), leakedTokens.Load())
	}
}

func TestNewMeshOffloadDialContext_3315_AirgapFailsClosedPreDNS(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test_cleanup", false)
	})
	if _, err := airgap.SetEnabled(true, "test_3315", false); err != nil {
		t.Fatalf("airgap.SetEnabled(true): %v", err)
	}

	var lookupCount atomic.Int64
	dialFn := newMeshOffloadDialContext(2*time.Second, func(context.Context, string, string) ([]netip.Addr, error) {
		lookupCount.Add(1)
		return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
	})
	for _, target := range []string{"192.168.1.50:18080", "100.64.1.5:18080", "mac-studio.local:18080", "127.0.0.1:18080"} {
		conn, err := dialFn(context.Background(), "tcp", target)
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("airgap dial(%q) err = %v, want airgap.ErrBlocked", target, err)
		}
	}
	if lookupCount.Load() != 0 {
		t.Fatalf("expected 0 DNS lookups while airgap is enabled, got %d", lookupCount.Load())
	}
}

func TestNewMeshOffloadDialContext_3315_DualStackMDNSFiltersNonLANAndPassesValidPeerIP(t *testing.T) {
	t.Parallel()

	// Cancel context before TCP dial completes so we can prove dual-stack mDNS
	// resolution [fe80::1, 240e::5, 192.168.1.50] passes validation (does NOT
	// return ErrDisallowedOffloadEndpoint) and reaches the dial step with 192.168.1.50.
	ctx, cancel := context.WithCancel(context.Background())
	dialFn := newMeshOffloadDialContext(2*time.Second, func(context.Context, string, string) ([]netip.Addr, error) {
		cancel()
		return []netip.Addr{
			netip.MustParseAddr("fe80::1"),
			netip.MustParseAddr("240e:1234::5"),
			netip.MustParseAddr("192.168.1.50"),
		}, nil
	})
	conn, err := dialFn(ctx, "tcp", "mac-studio.local:18080")
	if conn != nil {
		_ = conn.Close()
	}
	if errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
		t.Fatalf("dual-stack mDNS with valid RFC1918 IP was wrongly rejected: %v", err)
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("dual-stack mDNS err = %v, want context.Canceled after filtering to 192.168.1.50", err)
	}
}
