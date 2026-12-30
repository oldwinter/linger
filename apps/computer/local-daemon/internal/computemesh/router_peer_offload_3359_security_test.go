package computemesh

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsValidPort_3359_RejectsLeadingZerosAndNonCanonical(t *testing.T) {
	t.Parallel()

	invalid := []string{
		"",
		"0",
		"00",
		"00000",
		"01",
		"08080",
		"09400",
		"00080",
		"000080",
		"+80",
		"-80",
		" 80",
		"80 ",
		"\t80",
		"80\t",
		"80\n",
		"65536",
		"99999",
		"100000",
		"80a",
		"http",
		"\u0668\u0660",
		"\uff18\uff10",
	}
	for _, port := range invalid {
		if isValidPort(port) {
			t.Fatalf("isValidPort(%q) = true, want false", port)
		}
		if IsValidPort(port) {
			t.Fatalf("IsValidPort(%q) = true, want false", port)
		}
	}

	valid := []string{"1", "80", "443", "8080", "9400", "65535"}
	for _, port := range valid {
		if !isValidPort(port) {
			t.Fatalf("isValidPort(%q) = false, want true", port)
		}
		if !IsValidPort(port) {
			t.Fatalf("IsValidPort(%q) = false, want true", port)
		}
	}
}

func TestValidateOffloadEndpointURL_3359_RejectsNonCanonicalPortsAndTrailingColon(t *testing.T) {
	t.Parallel()

	rejected := []struct {
		name string
		raw  string
	}{
		{name: "leading_zero_08080", raw: "http://192.168.1.99:08080"},
		{name: "leading_zero_09400", raw: "http://192.168.1.99:09400/v1"},
		{name: "leading_zero_00080", raw: "http://192.168.1.99:00080"},
		{name: "leading_zero_000080", raw: "http://192.168.1.99:000080"},
		{name: "leading_zero_ipv6_ula", raw: "http://[fd00::5]:08080"},
		{name: "leading_zero_mdns", raw: "http://mac-studio.local:08080/v1"},
		{name: "leading_zero_tailscale", raw: "https://mac-studio.tail99aa.ts.net:00443/v1"},
		{name: "port_zero", raw: "http://192.168.1.99:0"},
		{name: "port_double_zero", raw: "http://192.168.1.99:00"},
		{name: "port_overflow", raw: "http://192.168.1.99:65536"},
		{name: "port_plus_sign", raw: "http://192.168.1.99:+8080"},
		{name: "port_minus_sign", raw: "http://192.168.1.99:-8080"},
		{name: "port_leading_space", raw: "http://192.168.1.99: 8080"},
		{name: "port_leading_tab", raw: "http://192.168.1.99:\t8080"},
		{name: "trailing_space_after_port", raw: "http://192.168.1.99:8080 "},
		{name: "trailing_tab_after_port", raw: "http://192.168.1.99:8080\t"},
		{name: "leading_space_before_scheme", raw: " http://192.168.1.99:8080"},
		{name: "trailing_empty_colon_ipv4", raw: "http://192.168.1.99:"},
		{name: "trailing_empty_colon_slash", raw: "http://192.168.1.99:/"},
		{name: "trailing_empty_colon_path", raw: "http://192.168.1.99:/v1"},
		{name: "trailing_empty_colon_ipv6", raw: "http://[fd00::5]:"},
		{name: "trailing_empty_colon_ipv6_path", raw: "http://[fd00::5]:/v1"},
		{name: "non_ascii_port_digits", raw: "http://192.168.1.99:\u0668\u0660"},
	}

	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			canon, hp, isLoop, err := ValidateOffloadEndpointURL(tc.raw)
			if !errors.Is(err, ErrDisallowedOffloadEndpoint) {
				t.Fatalf("ValidateOffloadEndpointURL(%q) = (canon=%q hp=%q loop=%t err=%v), want ErrDisallowedOffloadEndpoint",
					tc.raw, canon, hp, isLoop, err)
			}
		})
	}

	benign := []struct {
		raw      string
		wantHost string
	}{
		{raw: "http://192.168.1.50:8080", wantHost: "192.168.1.50:8080"},
		{raw: "http://10.0.0.5:9400/v1", wantHost: "10.0.0.5:9400"},
		{raw: "http://172.16.0.5:18080", wantHost: "172.16.0.5:18080"},
		{raw: "http://100.64.1.5:18080", wantHost: "100.64.1.5:18080"},
		{raw: "http://[fd00::5]:18080", wantHost: "[fd00::5]:18080"},
		{raw: "http://mac-studio.local:18080/v1", wantHost: "mac-studio.local:18080"},
		{raw: "https://mac-studio.tail99aa.ts.net:443/v1", wantHost: "mac-studio.tail99aa.ts.net:443"},
	}
	for _, tc := range benign {
		canon, hp, isLoop, err := ValidateOffloadEndpointURL(tc.raw)
		if err != nil || canon == "" || hp != tc.wantHost || isLoop {
			t.Fatalf("ValidateOffloadEndpointURL(%q) = (canon=%q hp=%q loop=%t err=%v), want hp=%q nil err",
				tc.raw, canon, hp, isLoop, err, tc.wantHost)
		}
	}
}

func TestIsSelfEndpoint_3359_CanonicalizesLeadingZeroPorts(t *testing.T) {
	t.Parallel()

	matches := []struct {
		name   string
		target string
		self   []string
	}{
		{name: "single_leading_zero_08080", target: "192.168.1.99:08080", self: []string{"192.168.1.99:8080"}},
		{name: "single_leading_zero_09400", target: "192.168.1.99:09400", self: []string{"192.168.1.99:9400"}},
		{name: "triple_leading_zero_00080", target: "192.168.1.99:00080", self: []string{"192.168.1.99:80"}},
		{name: "six_digit_leading_zero_000080", target: "192.168.1.99:000080", self: []string{"192.168.1.99:80"}},
		{name: "leading_zero_vs_default_http_port", target: "192.168.1.99:000080", self: []string{"http://192.168.1.99/v1"}},
		{name: "leading_zero_url_form", target: "http://192.168.1.99:08080/v1", self: []string{"192.168.1.99:8080"}},
		{name: "leading_zero_ipv4_mapped", target: "[::ffff:192.168.1.99]:08080", self: []string{"192.168.1.99:8080"}},
		{name: "leading_zero_ipv6_ula", target: "[FD00:0000::5]:08080", self: []string{"[fd00::5]:8080"}},
		{name: "leading_zero_on_self_list_side", target: "192.168.1.99:8080", self: []string{"192.168.1.99:08080"}},
	}
	for _, tc := range matches {
		t.Run("match_"+tc.name, func(t *testing.T) {
			if !IsSelfEndpoint(tc.target, tc.self) {
				t.Fatalf("IsSelfEndpoint(%q, %v) = false, want true", tc.target, tc.self)
			}
		})
	}

	nonMatches := []struct {
		name   string
		target string
		self   []string
	}{
		{name: "different_port", target: "192.168.1.99:08081", self: []string{"192.168.1.99:8080"}},
		{name: "port_zero", target: "192.168.1.99:0", self: []string{"192.168.1.99:0"}},
		{name: "port_double_zero", target: "192.168.1.99:00", self: []string{"192.168.1.99:80"}},
		{name: "trailing_empty_colon", target: "http://192.168.1.99:", self: []string{"192.168.1.99:80"}},
		{name: "signed_port", target: "192.168.1.99:+8080", self: []string{"192.168.1.99:8080"}},
		{name: "whitespace_port", target: "192.168.1.99: 8080", self: []string{"192.168.1.99:8080"}},
	}
	for _, tc := range nonMatches {
		t.Run("nomatch_"+tc.name, func(t *testing.T) {
			if IsSelfEndpoint(tc.target, tc.self) {
				t.Fatalf("IsSelfEndpoint(%q, %v) = true, want false", tc.target, tc.self)
			}
		})
	}
}

func TestSelectOffloadPeer_3359_BlocksLeadingZeroSelfBypass(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)
	cases := []struct {
		rawPort  string
		selfPort string
	}{
		{rawPort: "08080", selfPort: "8080"},
		{rawPort: "09400", selfPort: "9400"},
		{rawPort: "00080", selfPort: "80"},
		{rawPort: "000080", selfPort: "80"},
	}

	for _, tc := range cases {
		t.Run("port_"+tc.rawPort, func(t *testing.T) {
			epURL := fmt.Sprintf("http://192.168.1.99:%s", tc.rawPort)
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			_ = router.UpsertPeer(PeerNode{
				PeerID:          "peer-leading-zero",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     epURL,
				RTTMs:           0.5,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
			})
			router.SetPeerAuthToken("peer-leading-zero", "sk-lx-secret-must-not-select")

			// Also inject directly into router.peers to prove SelectOffloadPeer
			// fails closed independently of UpsertPeer validation.
			router.mu.Lock()
			if _, exists := router.peers["peer-leading-zero"]; !exists {
				router.peers["peer-leading-zero"] = &peerRecord{
					node: PeerNode{
						PeerID:          "peer-leading-zero",
						Online:          true,
						DiscoverySource: DiscoverySourceMDNS,
						EndpointURL:     epURL,
						RTTMs:           0.5,
						LastSeenAt:      now,
						LoadedModels:    []string{"qwen3-8b"},
						Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
					},
					endpoints: []trackedEndpoint{{
						source:        DiscoverySourceMDNS,
						url:           epURL,
						rttMs:         0.5,
						observedRTTAt: now,
					}},
					ttlAnchorAt: now,
				}
			}
			router.mu.Unlock()

			target, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
				ModelID:       "qwen3-8b",
				AllowColdLoad: true,
				SelfEndpoints: []string{"127.0.0.1:" + tc.selfPort, "192.168.1.99:" + tc.selfPort},
			})
			if err != nil {
				t.Fatalf("SelectOffloadPeer(%q) err = %v", epURL, err)
			}
			if ok || target.AuthToken != "" {
				t.Fatalf("SelectOffloadPeer(%q) selected leading-zero self target: ok=%t baseURL=%q tokenPresent=%t",
					epURL, ok, target.BaseURL, target.AuthToken != "")
			}
		})
	}
}

func TestHostOwnInterfaceIPs_3359_BlockedAcrossValidationAndSelection(t *testing.T) {
	t.Parallel()

	rawAddrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatalf("net.InterfaceAddrs(): %v", err)
	}
	var hostPrivateIPs []netip.Addr
	seen := make(map[netip.Addr]struct{})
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
		if u.IsPrivate() || (u.Is4() && netip.MustParsePrefix("100.64.0.0/10").Contains(u)) {
			if _, dup := seen[u]; !dup {
				seen[u] = struct{}{}
				hostPrivateIPs = append(hostPrivateIPs, u)
			}
		}
	}
	if len(hostPrivateIPs) == 0 {
		t.Skip("host has no non-loopback private/CGNAT/ULA interface address")
	}

	now := time.Date(2026, 12, 30, 14, 15, 0, 0, time.UTC)
	for _, ownIP := range hostPrivateIPs {
		isLocal, localErr := IsLocalInterfaceIP(ownIP)
		if localErr != nil || !isLocal {
			t.Fatalf("IsLocalInterfaceIP(%s) = (%t, %v), want (true, nil)", ownIP, isLocal, localErr)
		}
		if IsAllowedOffloadPeerIP(ownIP) {
			t.Fatalf("IsAllowedOffloadPeerIP(%s) = true, want false for host own NIC", ownIP)
		}

		endpointURL := "http://" + net.JoinHostPort(ownIP.String(), "18765")
		if _, _, _, valErr := ValidateOffloadEndpointURL(endpointURL); !errors.Is(valErr, ErrDisallowedOffloadEndpoint) {
			t.Fatalf("ValidateOffloadEndpointURL(%q) err = %v, want ErrDisallowedOffloadEndpoint", endpointURL, valErr)
		}

		if ownIP.Is4() {
			mapped := netip.AddrFrom16(ownIP.As16())
			mappedLocal, mappedErr := IsLocalInterfaceIP(mapped)
			if mappedErr != nil || !mappedLocal {
				t.Fatalf("IsLocalInterfaceIP(%s) = (%t, %v), want (true, nil)", mapped, mappedLocal, mappedErr)
			}
			if IsAllowedOffloadPeerIP(mapped) {
				t.Fatalf("IsAllowedOffloadPeerIP(%s) = true, want false", mapped)
			}
			mappedURL := fmt.Sprintf("http://[::ffff:%s]:18765", ownIP.String())
			if _, _, _, valErr := ValidateOffloadEndpointURL(mappedURL); !errors.Is(valErr, ErrDisallowedOffloadEndpoint) {
				t.Fatalf("ValidateOffloadEndpointURL(%q) err = %v, want ErrDisallowedOffloadEndpoint", mappedURL, valErr)
			}
		}

		router := NewMeshRouter(RouterConfig{PeerStaleTTL: 60 * time.Second, Now: func() time.Time { return now }})
		if err := router.UpsertPeer(PeerNode{
			PeerID:          "peer-own-nic",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     endpointURL,
			RTTMs:           0.5,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
		}); err != nil {
			t.Fatalf("UpsertPeer(%q): %v", endpointURL, err)
		}
		router.SetPeerAuthToken("peer-own-nic", "sk-lx-host-nic-secret")

		target, ok, selErr := router.SelectOffloadPeer(context.Background(), OffloadRequest{
			ModelID:       "qwen3-8b",
			AllowColdLoad: true,
			SelfEndpoints: []string{"127.0.0.1:18080"},
		})
		if selErr != nil {
			t.Fatalf("SelectOffloadPeer(%q) err = %v", endpointURL, selErr)
		}
		if ok || target.AuthToken != "" {
			t.Fatalf("SelectOffloadPeer(%q) selected host own NIC: ok=%t baseURL=%q tokenPresent=%t",
				endpointURL, ok, target.BaseURL, target.AuthToken != "")
		}
	}
}

func TestLocalInterfaceIPCache_3359_TypesTTLFailClosedAndConcurrentRace(t *testing.T) {
	t.Parallel()

	t.Run("handles_IPNet_IPAddr_mapped_zoned_and_nil", func(t *testing.T) {
		t.Parallel()
		var typedNilNet *net.IPNet
		var typedNilAddr *net.IPAddr
		cache := newLocalInterfaceIPCache(
			2*time.Second,
			func() time.Time { return time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC) },
			func() ([]net.Addr, error) {
				return []net.Addr{
					&net.IPNet{IP: net.IPv4(192, 168, 50, 10), Mask: net.CIDRMask(24, 32)},
					&net.IPAddr{IP: net.ParseIP("100.64.99.88")},
					&net.IPAddr{IP: net.ParseIP("fd12:3456::1"), Zone: "eth0"},
					&net.IPNet{IP: nil},
					&net.IPAddr{IP: nil},
					typedNilNet,
					typedNilAddr,
				}, nil
			},
		)

		for _, raw := range []string{
			"192.168.50.10",
			"::ffff:192.168.50.10",
			"100.64.99.88",
			"::ffff:100.64.99.88",
			"fd12:3456::1",
			"fd12:3456::1%en0",
		} {
			got, err := cache.contains(netip.MustParseAddr(raw))
			if err != nil || !got {
				t.Fatalf("cache.contains(%q) = (%t, %v), want (true, nil)", raw, got, err)
			}
		}

		got, err := cache.contains(netip.MustParseAddr("192.168.50.11"))
		if err != nil || got {
			t.Fatalf("cache.contains(remote) = (%t, %v), want (false, nil)", got, err)
		}
		gotInvalid, errInvalid := cache.contains(netip.Addr{})
		if errInvalid != nil || gotInvalid {
			t.Fatalf("cache.contains(invalid) = (%t, %v), want (false, nil)", gotInvalid, errInvalid)
		}
	})

	t.Run("ttl_cache_expiry_and_error_never_cached", func(t *testing.T) {
		t.Parallel()
		var clockMu sync.Mutex
		now := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)
		var calls atomic.Int64
		var state atomic.Int64

		errBoom := errors.New("netlink unavailable")
		cache := newLocalInterfaceIPCache(
			2*time.Second,
			func() time.Time {
				clockMu.Lock()
				defer clockMu.Unlock()
				return now
			},
			func() ([]net.Addr, error) {
				calls.Add(1)
				switch state.Load() {
				case 0:
					return nil, errBoom
				case 1:
					return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.77.10"), Mask: net.CIDRMask(24, 32)}}, nil
				default:
					return []net.Addr{&net.IPAddr{IP: net.ParseIP("192.168.77.20")}}, nil
				}
			},
		)

		ip10 := netip.MustParseAddr("192.168.77.10")
		ip20 := netip.MustParseAddr("192.168.77.20")

		// Error must fail closed and must NOT be cached across calls at the same timestamp.
		if _, err := cache.contains(ip10); !errors.Is(err, errBoom) {
			t.Fatalf("first error call err = %v, want %v", err, errBoom)
		}
		if _, err := cache.contains(ip10); !errors.Is(err, errBoom) {
			t.Fatalf("second error call err = %v, want %v", err, errBoom)
		}
		if calls.Load() != 2 {
			t.Fatalf("error was cached: addrsFn calls = %d, want 2", calls.Load())
		}

		// Recovery at the exact same timestamp succeeds immediately.
		state.Store(1)
		if found, err := cache.contains(ip10); err != nil || !found {
			t.Fatalf("post-recovery contains(ip10) = (%t, %v), want (true, nil)", found, err)
		}
		if found, err := cache.contains(ip20); err != nil || found {
			t.Fatalf("within-TTL contains(ip20) = (%t, %v), want (false, nil)", found, err)
		}
		if calls.Load() != 3 {
			t.Fatalf("expected cache hit within TTL: calls = %d, want 3", calls.Load())
		}

		// Advance past 2s TTL: cache refreshes and picks up ip20 while dropping ip10.
		state.Store(2)
		clockMu.Lock()
		now = now.Add(2*time.Second + time.Millisecond)
		clockMu.Unlock()

		if found, err := cache.contains(ip20); err != nil || !found {
			t.Fatalf("post-TTL contains(ip20) = (%t, %v), want (true, nil)", found, err)
		}
		if found, err := cache.contains(ip10); err != nil || found {
			t.Fatalf("post-TTL contains(ip10) = (%t, %v), want (false, nil)", found, err)
		}
		if calls.Load() != 4 {
			t.Fatalf("expected single refresh after TTL: calls = %d, want 4", calls.Load())
		}

		// Clock rollback refreshes cleanly instead of holding stale cache indefinitely.
		clockMu.Lock()
		now = now.Add(-10 * time.Second)
		clockMu.Unlock()
		if found, err := cache.contains(ip20); err != nil || !found {
			t.Fatalf("clock-rollback contains(ip20) = (%t, %v), want (true, nil)", found, err)
		}
		if calls.Load() != 5 {
			t.Fatalf("expected refresh on clock rollback: calls = %d, want 5", calls.Load())
		}

		// Error after TTL expiry must invalidate prior cache and fail closed.
		state.Store(0)
		clockMu.Lock()
		now = now.Add(3 * time.Second)
		clockMu.Unlock()
		if _, err := cache.contains(ip20); !errors.Is(err, errBoom) {
			t.Fatalf("post-TTL error err = %v, want %v", err, errBoom)
		}
		if calls.Load() != 6 {
			t.Fatalf("calls = %d, want 6", calls.Load())
		}
	})

	t.Run("concurrent_race_stress", func(t *testing.T) {
		t.Parallel()
		var tick atomic.Int64
		base := time.Date(2026, 12, 30, 14, 0, 0, 0, time.UTC)
		cache := newLocalInterfaceIPCache(
			5*time.Millisecond,
			func() time.Time {
				return base.Add(time.Duration(tick.Add(1)) * time.Millisecond)
			},
			func() ([]net.Addr, error) {
				n := tick.Load()
				if n%11 == 0 {
					return nil, errors.New("transient error")
				}
				if n%2 == 0 {
					return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.88.10"), Mask: net.CIDRMask(24, 32)}}, nil
				}
				return []net.Addr{&net.IPAddr{IP: net.ParseIP("192.168.88.20")}}, nil
			},
		)

		targets := []netip.Addr{
			netip.MustParseAddr("192.168.88.10"),
			netip.MustParseAddr("192.168.88.20"),
			netip.MustParseAddr("192.168.88.30"),
			netip.MustParseAddr("::ffff:192.168.88.10"),
		}
		var wg sync.WaitGroup
		for worker := range 32 {
			wg.Add(1)
			go func(w int) {
				defer wg.Done()
				for iter := range 150 {
					_, _ = cache.contains(targets[(w+iter)%len(targets)])
				}
			}(worker)
		}
		wg.Wait()
	})
}

func TestLocalInterfaceAddrsError_3359_FailsClosedEndToEndAndDoesNotCache(t *testing.T) {
	orig := defaultLocalInterfaceIPs.Load()
	t.Cleanup(func() {
		defaultLocalInterfaceIPs.Store(orig)
	})

	var failMode atomic.Bool
	failMode.Store(true)
	var addrsCalls atomic.Int64
	fixedNow := time.Date(2026, 12, 30, 14, 30, 0, 0, time.UTC)

	defaultLocalInterfaceIPs.Store(newLocalInterfaceIPCache(
		2*time.Second,
		func() time.Time { return fixedNow },
		func() ([]net.Addr, error) {
			addrsCalls.Add(1)
			if failMode.Load() {
				return nil, errors.New("simulated InterfaceAddrs failure")
			}
			return []net.Addr{
				&net.IPNet{IP: net.ParseIP("192.168.10.118"), Mask: net.CIDRMask(24, 32)},
			}, nil
		},
	))

	remoteIP := netip.MustParseAddr("192.168.1.50")
	if _, err := IsLocalInterfaceIP(remoteIP); err == nil {
		t.Fatal("IsLocalInterfaceIP returned nil error when InterfaceAddrs failed")
	}
	if IsAllowedOffloadPeerIP(remoteIP) {
		t.Fatal("IsAllowedOffloadPeerIP returned true when InterfaceAddrs failed; must fail closed")
	}
	if _, _, _, err := ValidateOffloadEndpointURL("http://192.168.1.50:18080"); !errors.Is(err, ErrDisallowedOffloadEndpoint) {
		t.Fatalf("ValidateOffloadEndpointURL err = %v, want ErrDisallowedOffloadEndpoint on InterfaceAddrs error", err)
	}

	router := NewMeshRouter(RouterConfig{PeerStaleTTL: 60 * time.Second, Now: func() time.Time { return fixedNow }})
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-remote",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.50:18080",
		RTTMs:           2.0,
		LastSeenAt:      fixedNow,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}
	router.SetPeerAuthToken("peer-remote", "sk-lx-remote-token")

	if tgt, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:       "qwen3-8b",
		SelfEndpoints: []string{"127.0.0.1:18080"},
	}); err != nil || ok || tgt.AuthToken != "" {
		t.Fatalf("SelectOffloadPeer during InterfaceAddrs error = (ok=%t token=%t err=%v), want fail-closed none",
			ok, tgt.AuthToken != "", err)
	}
	if addrsCalls.Load() < 4 {
		t.Fatalf("InterfaceAddrs errors were cached: calls = %d, want >= 4", addrsCalls.Load())
	}

	// Recover at the exact same timestamp -> remote peer immediately allowed, host NIC still blocked.
	failMode.Store(false)
	if !IsAllowedOffloadPeerIP(remoteIP) {
		t.Fatal("IsAllowedOffloadPeerIP(remote) = false after InterfaceAddrs recovery, want true")
	}
	if IsAllowedOffloadPeerIP(netip.MustParseAddr("192.168.10.118")) {
		t.Fatal("IsAllowedOffloadPeerIP(ownNIC) = true after recovery, want false")
	}
	tgt, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:       "qwen3-8b",
		SelfEndpoints: []string{"127.0.0.1:18080"},
	})
	if err != nil || !ok || tgt.BaseURL != "http://192.168.1.50:18080" {
		t.Fatalf("SelectOffloadPeer after recovery = (base=%q ok=%t err=%v), want http://192.168.1.50:18080",
			tgt.BaseURL, ok, err)
	}
}

func TestUpsertAndSelectOffloadPeer_3359_RejectsWhitespaceEndpointsBeforeTrim(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 15, 10, 0, 0, time.UTC)
	whitespaceCases := []struct {
		name string
		raw  string
	}{
		{name: "trailing_space", raw: "http://192.168.1.50:80 "},
		{name: "trailing_tab", raw: "http://192.168.1.50:80\t"},
		{name: "trailing_newline", raw: "http://192.168.1.50:80\n"},
		{name: "trailing_cr", raw: "http://192.168.1.50:80\r"},
		{name: "leading_space", raw: " http://192.168.1.50:8080"},
		{name: "leading_tab", raw: "\thttp://192.168.1.50:8080"},
		{name: "trailing_unicode_nbsp", raw: "http://192.168.1.50:80\u00a0"},
		{name: "trailing_unicode_ideographic_space", raw: "http://192.168.1.50:80\u3000"},
		{name: "embedded_port_space", raw: "http://192.168.1.50: 80"},
	}

	// 1. Primary endpoint with any whitespace must fail closed at UpsertPeer and SelectOffloadPeer
	// with zero stored peers and zero tokenResolver invocations.
	for _, tc := range whitespaceCases {
		t.Run("primary_"+tc.name, func(t *testing.T) {
			if isValidEndpointURL(tc.raw) {
				t.Fatalf("isValidEndpointURL(%q) = true, want false", tc.raw)
			}
			var resolverCalls atomic.Int64
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			router.SetPeerTokenResolver(func(string) string {
				resolverCalls.Add(1)
				return "sk-lx-must-not-resolve"
			})
			upErr := router.UpsertPeer(PeerNode{
				PeerID:          "peer-ws-" + tc.name,
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     tc.raw,
				RTTMs:           0.5,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
			})
			if !errors.Is(upErr, ErrInvalidPeer) {
				t.Fatalf("UpsertPeer(%q) err = %v, want ErrInvalidPeer", tc.raw, upErr)
			}
			if snaps := router.SnapshotPeers(); len(snaps) != 0 {
				t.Fatalf("UpsertPeer(%q) stored %d peers, want 0", tc.raw, len(snaps))
			}
			tgt, ok, selErr := router.SelectOffloadPeer(context.Background(), OffloadRequest{
				ModelID:       "qwen3-8b",
				AllowColdLoad: true,
				SelfEndpoints: []string{"127.0.0.1:18080"},
			})
			if selErr != nil || ok || tgt.AuthToken != "" {
				t.Fatalf("SelectOffloadPeer(%q) = (ok=%t base=%q token=%t err=%v), want none",
					tc.raw, ok, tgt.BaseURL, tgt.AuthToken != "", selErr)
			}
			if resolverCalls.Load() != 0 {
				t.Fatalf("tokenResolver calls = %d for rejected %q, want 0", resolverCalls.Load(), tc.raw)
			}
		})
	}

	// 2. Faster whitespace-padded alternate endpoint must never be trimmed, stored, or selected
	// over a slower clean primary endpoint.
	for _, tc := range whitespaceCases {
		t.Run("alt_"+tc.name, func(t *testing.T) {
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			if err := router.UpsertPeer(PeerNode{
				PeerID:          "peer-alt-ws",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     "http://192.168.1.51:8080",
				RTTMs:           12.0,
				AltEndpoints: []PeerEndpoint{
					{Source: DiscoverySourceMDNS, URL: tc.raw, RTTMs: 0.2},
				},
				LastSeenAt:   now,
				LoadedModels: []string{"qwen3-8b"},
				Telemetry:    healthyOffloadTelemetry(64, 128, 0, 0),
			}); err != nil {
				t.Fatalf("UpsertPeer clean primary + ws alt(%q): %v", tc.raw, err)
			}
			snaps := router.SnapshotPeers()
			if len(snaps) != 1 || snaps[0].EndpointURL != "http://192.168.1.51:8080" || len(snaps[0].AltEndpoints) != 0 {
				t.Fatalf("whitespace alt(%q) leaked into stored endpoints: %+v", tc.raw, snaps)
			}
			tgt, ok, selErr := router.SelectOffloadPeer(context.Background(), OffloadRequest{
				ModelID:       "qwen3-8b",
				SelfEndpoints: []string{"127.0.0.1:18080"},
			})
			if selErr != nil || !ok || tgt.BaseURL != "http://192.168.1.51:8080" {
				t.Fatalf("SelectOffloadPeer alt(%q) = (base=%q ok=%t err=%v), want http://192.168.1.51:8080",
					tc.raw, tgt.BaseURL, ok, selErr)
			}
		})
	}

	// 3. Whitespace-padded primary paired with a clean alternate must discard the padded primary
	// and retain only the clean alternate.
	routerFallback := NewMeshRouter(RouterConfig{
		PeerStaleTTL: 60 * time.Second,
		Now:          func() time.Time { return now },
	})
	if err := routerFallback.UpsertPeer(PeerNode{
		PeerID:          "peer-ws-primary-clean-alt",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.50:80 ",
		RTTMs:           0.2,
		AltEndpoints: []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.51:8080", RTTMs: 8.0},
		},
		LastSeenAt:   now,
		LoadedModels: []string{"qwen3-8b"},
		Telemetry:    healthyOffloadTelemetry(64, 128, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer ws primary + clean alt: %v", err)
	}
	tgt, ok, err := routerFallback.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:       "qwen3-8b",
		SelfEndpoints: []string{"127.0.0.1:18080"},
	})
	if err != nil || !ok || tgt.BaseURL != "http://192.168.1.51:8080" {
		t.Fatalf("SelectOffloadPeer ws primary + clean alt = (base=%q ok=%t err=%v), want http://192.168.1.51:8080",
			tgt.BaseURL, ok, err)
	}

	// 4. Benign clean endpoints continue to upsert and select cleanly.
	for _, cleanURL := range []string{
		"http://192.168.1.50:8080",
		"http://10.0.0.5:9400/v1",
		"http://[fd00::5]:18080",
	} {
		r := NewMeshRouter(RouterConfig{PeerStaleTTL: 60 * time.Second, Now: func() time.Time { return now }})
		if err := r.UpsertPeer(PeerNode{
			PeerID:          "peer-clean",
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     cleanURL,
			RTTMs:           2.0,
			LastSeenAt:      now,
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
		}); err != nil {
			t.Fatalf("UpsertPeer(%q): %v", cleanURL, err)
		}
		got, selOK, selErr := r.SelectOffloadPeer(context.Background(), OffloadRequest{
			ModelID:       "qwen3-8b",
			SelfEndpoints: []string{"127.0.0.1:18080"},
		})
		if selErr != nil || !selOK || got.BaseURL != cleanURL {
			t.Fatalf("SelectOffloadPeer(%q) = (base=%q ok=%t err=%v), want %q", cleanURL, got.BaseURL, selOK, selErr, cleanURL)
		}
	}
}
