package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func discoverBindableHostPrivateIPs(t *testing.T) (primaryV4 netip.Addr, all []netip.Addr) {
	t.Helper()
	rawAddrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatalf("net.InterfaceAddrs(): %v", err)
	}
	cgnat := netip.MustParsePrefix("100.64.0.0/10")
	seen := make(map[netip.Addr]struct{})
	var fallbackV4 netip.Addr
	for _, a := range rawAddrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil {
			continue
		}
		addr, ok := netip.AddrFromSlice(ip)
		if !ok {
			continue
		}
		u := addr.Unmap().WithZone("")
		if u.IsLoopback() || u.IsLinkLocalUnicast() || u.IsUnspecified() {
			continue
		}
		if !u.IsPrivate() && !(u.Is4() && cgnat.Contains(u)) {
			continue
		}
		if _, dup := seen[u]; dup {
			continue
		}
		ln, listenErr := net.Listen("tcp", net.JoinHostPort(u.String(), "0"))
		if listenErr != nil {
			continue
		}
		_ = ln.Close()
		seen[u] = struct{}{}
		all = append(all, u)
		if u.Is4() {
			if !fallbackV4.IsValid() {
				fallbackV4 = u
			}
			if !primaryV4.IsValid() && !strings.HasPrefix(u.String(), "172.") {
				primaryV4 = u
			}
		}
	}
	if !primaryV4.IsValid() {
		primaryV4 = fallbackV4
	}
	return primaryV4, all
}

func pickFree4DigitPortOnIP(t *testing.T, ip string) int {
	t.Helper()
	for p := 9400; p < 9999; p++ {
		lnLoop, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err != nil {
			continue
		}
		_ = lnLoop.Close()
		lnLAN, err := net.Listen("tcp", net.JoinHostPort(ip, strconv.Itoa(p)))
		if err != nil {
			continue
		}
		_ = lnLAN.Close()
		return p
	}
	t.Fatal("could not find a free 4-digit TCP port for leading-zero self-dial test")
	return 0
}

func newContendedOffloadCatalog3359() *fakeCatalog {
	return &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
			{
				ID:           "bge-m3",
				Name:         "BGE M3",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3",
				State:        "idle",
				ServedModel:  "bge-m3",
				Installed:    true,
			},
		},
		loadErr: multimodal.ErrMemoryArbiterExclusiveLeaseActive,
	}
}

func TestPeerTargetEndpointURLAndDialContext_3359_BlocksLeadingZeroAndMalformedPorts(t *testing.T) {
	t.Parallel()

	selfEndpoints := []string{"127.0.0.1:9400", "192.168.1.99:9400", "[fd00::99]:9400"}
	badURLs := []string{
		"http://192.168.1.99:08080",
		"http://192.168.1.99:09400",
		"http://192.168.1.99:00080",
		"http://192.168.1.99:000080",
		"http://192.168.1.50:08080/v1",
		"http://[fd00::5]:08080",
		"http://mac-studio.local:08080/v1",
		"https://mac-studio.tail99aa.ts.net:00443/v1",
		"http://192.168.1.50:0",
		"http://192.168.1.50:00",
		"http://192.168.1.50:+8080",
		"http://192.168.1.50:-8080",
		"http://192.168.1.50: 8080",
		"http://192.168.1.50:8080 ",
		"http://192.168.1.50:8080\t",
		"http://192.168.1.50:",
		"http://192.168.1.50:/v1",
		"http://[fd00::5]:",
	}
	for _, raw := range badURLs {
		if target, err := peerTargetEndpointURL(raw, "/chat/completions", selfEndpoints); !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("peerTargetEndpointURL(%q) = (%q, %v), want ErrDisallowedOffloadEndpoint", raw, target, err)
		}
	}

	var lookupCalls atomic.Int64
	dialFn := newMeshOffloadDialContext(2*time.Second, func(context.Context, string, string) ([]netip.Addr, error) {
		lookupCalls.Add(1)
		return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
	})
	badAddrs := []string{
		"192.168.1.50:08080",
		"192.168.1.50:09400",
		"192.168.1.50:00080",
		"192.168.1.50:000080",
		"[fd00::5]:08080",
		"mac-studio.local:08080",
		"192.168.1.50:",
		"192.168.1.50:0",
		"192.168.1.50:+8080",
		"192.168.1.50: 8080",
		"192.168.1.50:8080 ",
		" 192.168.1.50:8080",
	}
	for _, addr := range badAddrs {
		conn, err := dialFn(context.Background(), "tcp", addr)
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("dialFn(%q) err = %v, want ErrDisallowedOffloadEndpoint", addr, err)
		}
	}
	if lookupCalls.Load() != 0 {
		t.Fatalf("expected 0 DNS lookups for malformed/leading-zero ports, got %d", lookupCalls.Load())
	}
}

func TestUnifiedGateway_3359_LeadingZeroPortNeverSelfOffloadsOrLeaksBearer(t *testing.T) {
	t.Parallel()

	ownIP, _ := discoverBindableHostPrivateIPs(t)
	if !ownIP.IsValid() {
		t.Skip("no bindable private IPv4 NIC found on host")
	}

	selfPort := pickFree4DigitPortOnIP(t, ownIP.String())
	cat := newContendedOffloadCatalog3359()

	svc, _, apiKey := startGatewayForOffloadTest(t, cat, nil, func(o *Options) {
		o.DiscoverLANIPs = func() []string { return []string{ownIP.String()} }
	})
	lanOn := true
	st, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		Port:       &selfPort,
		LANEnabled: &lanOn,
	})
	if err != nil {
		t.Fatalf("UpdateConfig(Port=%d, LANEnabled=true): %v", selfPort, err)
	}
	paddedSingle := fmt.Sprintf("0%d", selfPort)
	paddedDouble := fmt.Sprintf("00%d", selfPort)

	// 1. Real MeshRouter advertising leading-zero self endpoint: must never select or self-dial.
	router := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	for idx, p := range []string{paddedSingle, paddedDouble} {
		_ = router.UpsertPeer(computemesh.PeerNode{
			PeerID:          fmt.Sprintf("self-lz-%d", idx),
			Online:          true,
			DiscoverySource: computemesh.DiscoverySourceMDNS,
			EndpointURL:     fmt.Sprintf("http://%s:%s", ownIP.String(), p),
			RTTMs:           0.5,
			LoadedModels:    []string{"qwen3-8b", "bge-m3"},
			Telemetry:       healthyMeshPeerTelemetry(64, 128),
		})
		router.SetPeerAuthToken(fmt.Sprintf("self-lz-%d", idx), apiKey)
	}
	svc.SetMeshOffloadRouter(router)

	beforeTotal := svc.Metrics().TotalRequests
	req, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"self-loop"}]}`))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST leading-zero via MeshRouter: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body=%s", resp.StatusCode, string(raw))
	}
	if delta := svc.Metrics().TotalRequests - beforeTotal; delta != 1 {
		t.Fatalf("TotalRequests delta = %d, want 1 (self-dial occurred)", delta)
	}
	if router.OffloadStats().Selected != 0 {
		t.Fatalf("router Selected = %d, want 0", router.OffloadStats().Selected)
	}

	// 2. Bypassing stub router returning leading-zero self endpoint: gateway URL/dial guards must block it.
	stub := &stubStaticOffloadRouter{
		target: computemesh.OffloadTarget{
			PeerID:    "stub-self-lz",
			BaseURL:   fmt.Sprintf("http://%s:%s", ownIP.String(), paddedSingle),
			ModelID:   "qwen3-8b",
			NextHop:   1,
			AuthToken: apiKey,
		},
	}
	svc.SetMeshOffloadRouter(stub)

	for _, ep := range []struct {
		path string
		body string
	}{
		{path: "/chat/completions", body: `{"model":"qwen3-8b","messages":[{"role":"user","content":"stub-lz"}]}`},
		{path: "/embeddings", body: `{"model":"bge-m3","input":"stub-lz"}`},
	} {
		before := svc.Metrics().TotalRequests
		r, _ := http.NewRequest(http.MethodPost, st.BaseURL+ep.path, strings.NewReader(ep.body))
		r.Header.Set("Authorization", "Bearer "+apiKey)
		r.Header.Set("Content-Type", "application/json")
		res, doErr := http.DefaultClient.Do(r)
		if doErr != nil {
			t.Fatalf("POST %s via stub: %v", ep.path, doErr)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("POST %s status = %d, want 503; body=%s", ep.path, res.StatusCode, string(b))
		}
		if delta := svc.Metrics().TotalRequests - before; delta != 1 {
			t.Fatalf("POST %s TotalRequests delta = %d, want 1 (self-dial occurred)", ep.path, delta)
		}
	}
	if stub.failures.Load() < 2 {
		t.Fatalf("stub failures = %d, want >= 2", stub.failures.Load())
	}
}

func TestUnifiedGateway_3359_HostOwnNICCrossPortSSRFAndBearerLeakBlocked(t *testing.T) {
	t.Parallel()

	primaryV4, allOwnIPs := discoverBindableHostPrivateIPs(t)
	if !primaryV4.IsValid() {
		t.Skip("no bindable private IPv4 NIC found on host")
	}

	const peerSecret = "sk-lx-peer-secret-3359-host-nic"
	var (
		victimHits  atomic.Int64
		victimLeaks atomic.Int64
	)

	startVictimOn := func(ip netip.Addr) string {
		ln, err := net.Listen("tcp", net.JoinHostPort(ip.String(), "0"))
		if err != nil {
			t.Fatalf("listen victim on %s: %v", ip, err)
		}
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			victimHits.Add(1)
			if strings.Contains(r.Header.Get("Authorization"), peerSecret) {
				victimLeaks.Add(1)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"id":"victim","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"leaked"},"finish_reason":"stop"}]}`)
		})}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() { _ = srv.Close() })
		_, port, _ := net.SplitHostPort(ln.Addr().String())
		return port
	}

	victimPortV4 := startVictimOn(primaryV4)
	v4Bytes := primaryV4.As4()
	attackURLs := []string{
		fmt.Sprintf("http://%s:%s", primaryV4.String(), victimPortV4),
		fmt.Sprintf("http://[::ffff:%s]:%s", primaryV4.String(), victimPortV4),
		fmt.Sprintf("http://[::ffff:%02x%02x:%02x%02x]:%s", v4Bytes[0], v4Bytes[1], v4Bytes[2], v4Bytes[3], victimPortV4),
		fmt.Sprintf("http://%s:0%s", primaryV4.String(), victimPortV4),
	}
	// If the host also has a bindable IPv6 ULA NIC (e.g. Tailscale IPv6), cover it too.
	for _, candidate := range allOwnIPs {
		if candidate.Is6() {
			v6Port := startVictimOn(candidate)
			attackURLs = append(attackURLs, fmt.Sprintf("http://[%s]:%s", candidate.String(), v6Port))
			break
		}
	}

	cat := newContendedOffloadCatalog3359()

	for _, lanEnabled := range []bool{false, true} {
		modeName := "lan_disabled"
		if lanEnabled {
			modeName = "lan_enabled"
		}
		t.Run(modeName, func(t *testing.T) {
			for _, attackURL := range attackURLs {
				router := computemesh.NewMeshRouter(computemesh.RouterConfig{})
				_ = router.UpsertPeer(computemesh.PeerNode{
					PeerID:          "host-nic-peer",
					Online:          true,
					DiscoverySource: computemesh.DiscoverySourceMDNS,
					EndpointURL:     attackURL,
					RTTMs:           0.5,
					LoadedModels:    []string{"qwen3-8b", "bge-m3"},
					Telemetry:       healthyMeshPeerTelemetry(64, 128),
				})
				router.SetPeerAuthToken("host-nic-peer", peerSecret)

				svc, gwURL, gwKey := startGatewayForOffloadTest(t, cat, router, func(o *Options) {
					if lanEnabled {
						o.DiscoverLANIPs = func() []string { return []string{primaryV4.String()} }
					}
				})
				if lanEnabled {
					on := true
					if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &on}); err != nil {
						t.Fatalf("UpdateConfig LANEnabled=true: %v", err)
					}
				}

				for _, routerCase := range []struct {
					name string
					r    MeshOffloadRouter
				}{
					{name: "mesh_router", r: router},
					{name: "stub_bypass", r: &stubStaticOffloadRouter{
						target: computemesh.OffloadTarget{
							PeerID:    "stub-host-nic",
							BaseURL:   attackURL,
							ModelID:   "qwen3-8b",
							NextHop:   1,
							AuthToken: peerSecret,
						},
					}},
				} {
					svc.SetMeshOffloadRouter(routerCase.r)
					for _, ep := range []struct {
						path string
						body string
					}{
						{path: "/chat/completions", body: `{"model":"qwen3-8b","messages":[{"role":"user","content":"probe"}]}`},
						{path: "/embeddings", body: `{"model":"bge-m3","input":"probe"}`},
					} {
						req, _ := http.NewRequest(http.MethodPost, gwURL+ep.path, strings.NewReader(ep.body))
						req.Header.Set("Authorization", "Bearer "+gwKey)
						req.Header.Set("Content-Type", "application/json")
						resp, err := http.DefaultClient.Do(req)
						if err != nil {
							t.Fatalf("%s %s POST %s (%s): %v", modeName, routerCase.name, ep.path, attackURL, err)
						}
						raw, _ := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						if resp.StatusCode != http.StatusServiceUnavailable {
							t.Fatalf("%s %s POST %s (%s) status=%d want 503; body=%s",
								modeName, routerCase.name, ep.path, attackURL, resp.StatusCode, string(raw))
						}
						if strings.Contains(string(raw), peerSecret) {
							t.Fatalf("%s %s POST %s leaked peer secret", modeName, routerCase.name, ep.path)
						}
					}
				}
			}
		})
	}

	if victimHits.Load() != 0 || victimLeaks.Load() != 0 {
		t.Fatalf("host own-NIC cross-port SSRF leaked: victimHits=%d victimLeaks=%d, want 0/0",
			victimHits.Load(), victimLeaks.Load())
	}
}

func TestNewMeshOffloadDialContext_3359_BlocksHostNICMDNSAndSelfEndpointsAndFailClosedError(t *testing.T) {
	t.Parallel()

	ownIP, allOwnIPs := discoverBindableHostPrivateIPs(t)
	if !ownIP.IsValid() {
		t.Skip("no bindable private IPv4 NIC found on host")
	}

	const secretToken = "sk-lx-mdns-self-secret-3359"
	var (
		selfHits  atomic.Int64
		selfLeaks atomic.Int64
	)
	ln, err := net.Listen("tcp", net.JoinHostPort(ownIP.String(), "0"))
	if err != nil {
		t.Fatalf("listen on %s: %v", ownIP, err)
	}
	victim := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		selfHits.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), secretToken) {
			selfLeaks.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	})}
	go func() { _ = victim.Serve(ln) }()
	t.Cleanup(func() { _ = victim.Close() })
	_, victimPort, _ := net.SplitHostPort(ln.Addr().String())

	mappedOwnIP := netip.AddrFrom16(ownIP.As16())
	syntheticHostIPv6ULA := netip.MustParseAddr("fd12:3456:789a::5554")
	zonedHostIPv6ULA := syntheticHostIPv6ULA.WithZone("eth0")
	if !zonedHostIPv6ULA.Is6() || zonedHostIPv6ULA.Is4In6() || zonedHostIPv6ULA.Zone() == "" {
		t.Fatalf("zonedHostIPv6ULA = %s (is6=%t is4in6=%t zone=%q), want genuine zoned IPv6 address",
			zonedHostIPv6ULA, zonedHostIPv6ULA.Is6(), zonedHostIPv6ULA.Is4In6(), zonedHostIPv6ULA.Zone())
	}

	// 1. mDNS and Tailscale MagicDNS hostnames resolving to own host NIC (alone, mixed,
	// IPv4-mapped, genuine zoned IPv6) or synthetic selfEndpoints IP:port must all fail closed.
	cases := []struct {
		name          string
		host          string
		port          string
		ips           []netip.Addr
		selfEndpoints []string
		isLocalIP     func(netip.Addr) (bool, error)
	}{
		{
			name: "mdns_resolves_to_own_nic",
			host: "my-self.local",
			port: victimPort,
			ips:  []netip.Addr{ownIP},
		},
		{
			name: "magicdns_resolves_to_own_nic",
			host: "my-self.tail99aa.ts.net",
			port: victimPort,
			ips:  []netip.Addr{ownIP},
		},
		{
			name: "mdns_mixed_own_nic_and_remote_peer",
			host: "my-self.local",
			port: victimPort,
			ips:  []netip.Addr{ownIP, netip.MustParseAddr("192.168.1.50")},
		},
		{
			name: "mdns_ipv4_mapped_own_nic",
			host: "my-self.local",
			port: victimPort,
			ips:  []netip.Addr{mappedOwnIP},
		},
		{
			name: "mdns_zoned_ipv6_own_nic",
			host: "my-self.local",
			port: victimPort,
			ips:  []netip.Addr{zonedHostIPv6ULA, netip.MustParseAddr("192.168.1.50")},
			isLocalIP: func(addr netip.Addr) (bool, error) {
				return addr.Unmap().WithZone("") == syntheticHostIPv6ULA, nil
			},
		},
		{
			name:          "mdns_synthetic_self_endpoint_match",
			host:          "my-self.local",
			port:          "17191",
			ips:           []netip.Addr{netip.MustParseAddr("192.168.1.99")},
			selfEndpoints: []string{"192.168.1.99:17191"},
		},
		{
			name:          "mdns_mixed_synthetic_self_endpoint_and_remote",
			host:          "my-self.tail99aa.ts.net",
			port:          "17191",
			ips:           []netip.Addr{netip.MustParseAddr("192.168.1.99"), netip.MustParseAddr("192.168.1.50")},
			selfEndpoints: []string{"192.168.1.99:17191"},
		},
	}

	for _, candidate := range allOwnIPs {
		if candidate.Is6() && !candidate.Is4In6() {
			zonedRealV6 := candidate.WithZone("eth0")
			if !zonedRealV6.Is6() || zonedRealV6.Is4In6() || zonedRealV6.Zone() == "" {
				t.Fatalf("zonedRealV6 = %s (is6=%t is4in6=%t zone=%q), want genuine zoned IPv6 address",
					zonedRealV6, zonedRealV6.Is6(), zonedRealV6.Is4In6(), zonedRealV6.Zone())
			}
			cases = append(cases, struct {
				name          string
				host          string
				port          string
				ips           []netip.Addr
				selfEndpoints []string
				isLocalIP     func(netip.Addr) (bool, error)
			}{
				name: "mdns_zoned_real_host_ipv6_nic",
				host: "my-self.local",
				port: victimPort,
				ips:  []netip.Addr{zonedRealV6, netip.MustParseAddr("192.168.1.50")},
			})
			break
		}
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dialFn := newMeshOffloadDialContextWithOptions(meshOffloadDialOptions{
				timeout: 2 * time.Second,
				lookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
					return tc.ips, nil
				},
				selfEndpointsFn: func() []string { return tc.selfEndpoints },
				isLocalIP:       tc.isLocalIP,
			})
			client := &http.Client{Transport: &http.Transport{Proxy: nil, DialContext: dialFn}}
			req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost,
				fmt.Sprintf("http://%s:%s/v1/chat/completions", tc.host, tc.port), strings.NewReader(`{}`))
			req.Header.Set("Authorization", "Bearer "+secretToken)
			resp, doErr := client.Do(req)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(doErr, computemesh.ErrDisallowedOffloadEndpoint) {
				t.Fatalf("%s err = %v, want ErrDisallowedOffloadEndpoint", tc.name, doErr)
			}
		})
	}

	// 2. Direct literal IP matching selfEndpoints must also fail closed pre-dial.
	selfLiteralDial := newMeshOffloadDialContextWithOptions(meshOffloadDialOptions{
		timeout:         2 * time.Second,
		selfEndpointsFn: func() []string { return []string{"192.168.1.99:17191"} },
	})
	if conn, err := selfLiteralDial(context.Background(), "tcp", "192.168.1.99:17191"); !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
		if conn != nil {
			_ = conn.Close()
		}
		t.Fatalf("self literal dial err = %v, want ErrDisallowedOffloadEndpoint", err)
	}

	// 3. End-to-end UnifiedGateway blocking mDNS self-resolution for both victim port and gateway self port.
	cat := newContendedOffloadCatalog3359()
	svc, gwURL, gwKey := startGatewayForOffloadTest(t, cat, nil, func(o *Options) {
		o.DiscoverLANIPs = func() []string { return []string{ownIP.String()} }
	})
	lanOn := true
	st, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn})
	if err != nil {
		t.Fatalf("UpdateConfig LANEnabled=true: %v", err)
	}
	svc.SetMeshHTTPClient(newMeshOffloadHTTPClientWithOptions(meshOffloadDialOptions{
		timeout: 2 * time.Second,
		lookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{ownIP}, nil
		},
		selfEndpointsFn: svc.selfGatewayEndpoints,
	}))
	for _, targetPort := range []string{victimPort, strconv.Itoa(st.Port)} {
		svc.SetMeshOffloadRouter(&stubStaticOffloadRouter{
			target: computemesh.OffloadTarget{
				PeerID:    "mdns-self-" + targetPort,
				BaseURL:   fmt.Sprintf("http://my-self.local:%s", targetPort),
				ModelID:   "qwen3-8b",
				NextHop:   1,
				AuthToken: secretToken,
			},
		})
		before := svc.Metrics().TotalRequests
		req, _ := http.NewRequest(http.MethodPost, gwURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"mdns-self"}]}`))
		req.Header.Set("Authorization", "Bearer "+gwKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST mdns-self port=%s: %v", targetPort, doErr)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("mdns-self port=%s status = %d, want 503", targetPort, resp.StatusCode)
		}
		if delta := svc.Metrics().TotalRequests - before; delta != 1 {
			t.Fatalf("mdns-self port=%s TotalRequests delta = %d, want 1", targetPort, delta)
		}
	}

	// 4. Fail-closed when isLocalIP returns an enumeration error (both literal IP and mDNS).
	errEnum := errors.New("simulated interface enumeration failure")
	failClosedDial := newMeshOffloadDialContextWithOptions(meshOffloadDialOptions{
		timeout: 2 * time.Second,
		lookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("192.168.1.50")}, nil
		},
		isLocalIP: func(netip.Addr) (bool, error) { return false, errEnum },
	})
	for _, target := range []string{"192.168.1.50:18080", "mac-studio.local:18080"} {
		conn, dialErr := failClosedDial(context.Background(), "tcp", target)
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(dialErr, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("fail-closed isLocalIP error for %q = %v, want ErrDisallowedOffloadEndpoint", target, dialErr)
		}
	}

	// 5. Benign remote peer controls (not on any local NIC) continue passing dialer guards.
	benignTargets := []struct {
		addr string
		ips  []netip.Addr
	}{
		{addr: "192.168.1.50:18080"},
		{addr: "10.0.0.5:18080"},
		{addr: "172.16.0.5:18080"},
		{addr: "100.64.1.5:18080"},
		{addr: "[fd00::5]:18080"},
		{addr: "mac-studio.local:18080", ips: []netip.Addr{netip.MustParseAddr("192.168.1.50")}},
		{addr: "mac-studio.tail99aa.ts.net:18080", ips: []netip.Addr{netip.MustParseAddr("100.64.1.5")}},
	}
	for _, tc := range benignTargets {
		ctx, cancel := context.WithCancel(context.Background())
		if len(tc.ips) == 0 {
			cancel()
		}
		benignDial := newMeshOffloadDialContextWithOptions(meshOffloadDialOptions{
			timeout: 2 * time.Second,
			lookupIP: func(context.Context, string, string) ([]netip.Addr, error) {
				cancel()
				return tc.ips, nil
			},
			selfEndpointsFn: func() []string { return []string{"192.168.1.99:17191"} },
		})
		conn, dialErr := benignDial(ctx, "tcp", tc.addr)
		if conn != nil {
			_ = conn.Close()
		}
		if errors.Is(dialErr, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("benign remote target %q wrongly rejected: %v", tc.addr, dialErr)
		}
		if !errors.Is(dialErr, context.Canceled) {
			t.Fatalf("benign remote target %q err = %v, want context.Canceled after passing guards", tc.addr, dialErr)
		}
	}

	// 6. Benign remote peer full end-to-end UnifiedGateway offload still returns 200 mesh-peer.
	remotePeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-benign","object":"chat.completion","created":1700000000,"model":"qwen3-8b","choices":[{"index":0,"message":{"role":"assistant","content":"benign-remote-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`)
	}))
	t.Cleanup(remotePeer.Close)

	const remoteHostPort = "192.168.199.55:18080"
	benignRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	if err := benignRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-remote-ok",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + remoteHostPort + "/v1",
		RTTMs:           1.5,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(48, 64),
	}); err != nil {
		t.Fatalf("UpsertPeer benign: %v", err)
	}
	_, bURL, bKey := startGatewayForOffloadTest(t, cat, benignRouter, func(o *Options) {
		o.MeshHTTPClient = newSyntheticLANPeerClient(map[string]string{
			remoteHostPort: remotePeer.Listener.Addr().String(),
		})
	})
	bReq, _ := http.NewRequest(http.MethodPost, bURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"benign"}]}`))
	bReq.Header.Set("Authorization", "Bearer "+bKey)
	bReq.Header.Set("Content-Type", "application/json")
	bResp, err := http.DefaultClient.Do(bReq)
	if err != nil {
		t.Fatalf("benign remote POST: %v", err)
	}
	bRaw, _ := io.ReadAll(bResp.Body)
	_ = bResp.Body.Close()
	if bResp.StatusCode != http.StatusOK || bResp.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
		t.Fatalf("benign remote offload status=%d route=%q body=%s, want 200 mesh-peer",
			bResp.StatusCode, bResp.Header.Get(computemesh.HeaderComputeRoute), string(bRaw))
	}

	if selfHits.Load() != 0 || selfLeaks.Load() != 0 {
		t.Fatalf("mDNS self-resolution reached host own NIC: selfHits=%d selfLeaks=%d, want 0/0",
			selfHits.Load(), selfLeaks.Load())
	}
}
