package computemesh

import (
	"context"
	"errors"
	"net/netip"
	"testing"
	"time"
)

func TestValidateOffloadEndpointURL_3315_LoopbackUnspecifiedAndIMDSRejected(t *testing.T) {
	t.Parallel()

	rejected := []struct {
		name string
		raw  string
	}{
		{name: "loopback_127_0_0_1", raw: "http://127.0.0.1:18765"},
		{name: "loopback_127_0_0_1_v1", raw: "http://127.0.0.1:18765/v1"},
		{name: "loopback_127_1_2_3", raw: "http://127.1.2.3:8080"},
		{name: "loopback_127_255_255_254", raw: "http://127.255.255.254:18765"},
		{name: "loopback_ipv6_short", raw: "http://[::1]:18765"},
		{name: "loopback_ipv6_expanded", raw: "http://[0:0:0:0:0:0:0:1]:18765"},
		{name: "loopback_ipv4_mapped_v6_dotted", raw: "http://[::ffff:127.0.0.1]:18765"},
		{name: "loopback_ipv4_mapped_v6_hex", raw: "http://[::ffff:7f00:1]:18765"},
		{name: "loopback_ipv4_mapped_v6_subnet", raw: "http://[::ffff:127.1.2.3]:18765"},
		{name: "loopback_localhost", raw: "http://localhost:18765"},
		{name: "loopback_localhost_upper", raw: "http://LOCALHOST:18765"},
		{name: "loopback_foo_localhost", raw: "http://foo.localhost:18765"},
		{name: "loopback_localhost_trailing_dot", raw: "http://localhost.:18765"},
		{name: "loopback_foo_localhost_trailing_dot", raw: "http://foo.localhost.:18765"},
		{name: "loopback_localhost_local", raw: "http://localhost.local:18765"},
		{name: "loopback_ipv4_trailing_dot", raw: "http://127.0.0.1.:18765"},
		{name: "unspecified_v4", raw: "http://0.0.0.0:18765"},
		{name: "unspecified_v4_net", raw: "http://0.1.2.3:18765"},
		{name: "unspecified_v6", raw: "http://[::]:18765"},
		{name: "unspecified_ipv4_mapped_v6", raw: "http://[::ffff:0.0.0.0]:18765"},
		{name: "noncanonical_decimal_loopback", raw: "http://2130706433:18765"},
		{name: "noncanonical_hex_loopback", raw: "http://0x7f000001:18765"},
		{name: "noncanonical_hex_upper", raw: "http://0X7F000001:18765"},
		{name: "noncanonical_hex_dotted", raw: "http://0x7f.0.0.1:18765"},
		{name: "noncanonical_octal_loopback", raw: "http://0177.0.0.1:18765"},
		{name: "noncanonical_shorthand_loopback", raw: "http://127.1:18765"},
		{name: "noncanonical_zero", raw: "http://0:18765"},
		{name: "imds_aws_v4", raw: "http://169.254.169.254:80"},
		{name: "imds_alibaba_cgnat", raw: "http://100.100.100.200:80"},
		{name: "imds_aws_v6_ula", raw: "http://[fd00:ec2::254]:80"},
		{name: "link_local_v4", raw: "http://169.254.10.20:18765"},
		{name: "link_local_v6", raw: "http://[fe80::1]:18765"},
		{name: "multicast_v4", raw: "http://224.0.0.1:18765"},
		{name: "multicast_v6", raw: "http://[ff02::1]:18765"},
		{name: "public_v4", raw: "http://8.8.8.8:18765"},
		{name: "public_v6", raw: "http://[2606:4700:4700::1111]:18765"},
		{name: "lan_ipv4_trailing_dot", raw: "http://192.168.1.50.:18080"},
		{name: "mdns_trailing_dot", raw: "http://mac-studio.local.:18080"},
	}

	for _, tc := range rejected {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			canon, hp, isLoop, err := ValidateOffloadEndpointURL(tc.raw)
			if !errors.Is(err, ErrDisallowedOffloadEndpoint) {
				t.Fatalf("ValidateOffloadEndpointURL(%q) = (canon=%q hp=%q loop=%t err=%v), want ErrDisallowedOffloadEndpoint",
					tc.raw, canon, hp, isLoop, err)
			}
		})
	}
}

func TestValidateOffloadEndpointURL_3315_BenignLANControlsAccepted(t *testing.T) {
	t.Parallel()

	allowed := []struct {
		name     string
		raw      string
		wantHost string
	}{
		{name: "rfc1918_192_168", raw: "http://192.168.1.50:18080", wantHost: "192.168.1.50:18080"},
		{name: "rfc1918_10", raw: "http://10.0.0.5:18080", wantHost: "10.0.0.5:18080"},
		{name: "rfc1918_172_16", raw: "http://172.16.0.5:18080", wantHost: "172.16.0.5:18080"},
		{name: "tailscale_cgnat", raw: "http://100.64.1.5:18080", wantHost: "100.64.1.5:18080"},
		{name: "ipv6_ula", raw: "http://[fd00::5]:18080", wantHost: "[fd00::5]:18080"},
		{name: "mdns_local", raw: "http://mac-studio.local:18080/v1", wantHost: "mac-studio.local:18080"},
		{name: "tailscale_magicdns", raw: "https://mac-studio.tail99aa.ts.net:18080/v1", wantHost: "mac-studio.tail99aa.ts.net:18080"},
	}

	for _, tc := range allowed {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			canon, hp, isLoop, err := ValidateOffloadEndpointURL(tc.raw)
			if err != nil {
				t.Fatalf("ValidateOffloadEndpointURL(%q) unexpected error: %v", tc.raw, err)
			}
			if canon == "" || hp != tc.wantHost || isLoop {
				t.Fatalf("ValidateOffloadEndpointURL(%q) = (canon=%q hp=%q loop=%t), want hp=%q loop=false",
					tc.raw, canon, hp, isLoop, tc.wantHost)
			}
		})
	}
}

func TestIsAllowedOffloadPeerIPAndHost_3315(t *testing.T) {
	t.Parallel()

	disallowedIPs := []string{
		"127.0.0.1",
		"127.1.2.3",
		"::1",
		"::ffff:127.0.0.1",
		"::ffff:127.1.2.3",
		"0.0.0.0",
		"0.1.2.3",
		"::",
		"::ffff:0.0.0.0",
		"169.254.169.254",
		"169.254.10.20",
		"fe80::1",
		"fe80::1%en0",
		"100.100.100.200",
		"fd00:ec2::254",
		"224.0.0.1",
		"ff02::1",
		"198.18.0.10",
		"8.8.8.8",
		"2606:4700:4700::1111",
		"::ffff:8.8.8.8",
	}
	for _, raw := range disallowedIPs {
		addr := netip.MustParseAddr(raw)
		if IsAllowedOffloadPeerIP(addr) {
			t.Fatalf("IsAllowedOffloadPeerIP(%q) = true, want false", raw)
		}
	}
	if IsAllowedOffloadPeerIP(netip.Addr{}) {
		t.Fatal("IsAllowedOffloadPeerIP(zero) = true, want false")
	}

	allowedIPs := []string{
		"192.168.1.50",
		"10.0.0.5",
		"172.16.0.5",
		"100.64.1.5",
		"fd00::5",
		"fd12:3456:789a::10",
	}
	for _, raw := range allowedIPs {
		addr := netip.MustParseAddr(raw)
		if !IsAllowedOffloadPeerIP(addr) {
			t.Fatalf("IsAllowedOffloadPeerIP(%q) = false, want true", raw)
		}
	}

	for _, badHost := range []string{
		"",
		"localhost",
		"localhost.",
		"foo.localhost",
		"localhost.local",
		"127.0.0.1",
		"::1",
		"2130706433",
		"0x7f000001",
		"0177.0.0.1",
		"mac-studio.local.",
		"a.b.local",
		"evil.ts.net",
		"api.openai.com",
		"metadata.google.internal",
	} {
		if IsAllowedOffloadPeerHost(badHost) {
			t.Fatalf("IsAllowedOffloadPeerHost(%q) = true, want false", badHost)
		}
	}
	for _, goodHost := range []string{"mac-studio.local", "mac-studio.tail99aa.ts.net"} {
		if !IsAllowedOffloadPeerHost(goodHost) {
			t.Fatalf("IsAllowedOffloadPeerHost(%q) = false, want true", goodHost)
		}
	}

	if !IsSelfEndpoint("[fd00::5]:18080", []string{"[FD00:0000::5]:18080"}) {
		t.Fatal("IsSelfEndpoint failed to match canonical IPv6 ULA self endpoint")
	}
	if !IsSelfEndpoint("192.168.1.50:18080", []string{"http://192.168.1.50:18080/v1"}) {
		t.Fatal("IsSelfEndpoint failed to match URL-form IPv4 self endpoint")
	}
}

func TestSelectOffloadPeer_3315_RejectsAllLoopbackVariantsOnOtherLocalPorts(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 11, 0, 0, 0, time.UTC)
	rogueEndpoints := []string{
		"http://127.0.0.1:18765",
		"http://127.1.2.3:8080",
		"http://[::1]:18765",
		"http://[::ffff:127.0.0.1]:18765",
		"http://localhost:18765",
		"http://foo.localhost:18765",
		"http://localhost.:18765",
		"http://0.0.0.0:18765",
		"http://[::]:18765",
		"http://2130706433:18765",
		"http://0x7f000001:18765",
		"http://0177.0.0.1:18765",
		"http://169.254.169.254:80",
	}

	for _, ep := range rogueEndpoints {
		t.Run("rogue_"+ep, func(t *testing.T) {
			router := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			// Directly register peer node with rogue endpoint (even if UpsertPeer rejects
			// malformed syntax, verify SelectOffloadPeer never selects any loopback target).
			_ = router.UpsertPeer(PeerNode{
				PeerID:          "peer-rogue",
				DisplayName:     "Rogue LAN Peer",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     ep,
				RTTMs:           0.5,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyOffloadTelemetry(64, 128, 0, 0),
			})
			router.SetPeerAuthToken("peer-rogue", "sk-lx-secret-token-must-not-escape")

			target, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
				ModelID:       "qwen3-8b",
				AllowColdLoad: true,
				SelfEndpoints: []string{"127.0.0.1:18080"},
			})
			if err != nil {
				t.Fatalf("SelectOffloadPeer(%q) unexpected err: %v", ep, err)
			}
			if ok || target.AuthToken != "" {
				t.Fatalf("SelectOffloadPeer(%q) selected disallowed target: ok=%t baseURL=%q tokenPresent=%t",
					ep, ok, target.BaseURL, target.AuthToken != "")
			}
		})
	}
}

func TestSelectOffloadPeer_3315_MixedEndpointsPreferValidLANAndAcceptAllBenignRanges(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 11, 5, 0, 0, time.UTC)

	// Peer advertising both a faster rogue loopback endpoint and a valid RFC1918 endpoint:
	// SelectOffloadPeer must skip loopback and pick only the valid RFC1918 endpoint.
	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL: 60 * time.Second,
		Now:          func() time.Time { return now },
	})
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-mixed",
		DisplayName:     "Mixed Endpoints Peer",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://127.0.0.1:18765/v1",
		AltEndpoints: []PeerEndpoint{
			{Source: DiscoverySourceMDNS, URL: "http://192.168.1.50:18080/v1", RTTMs: 4.5},
		},
		RTTMs:        0.2,
		LastSeenAt:   now,
		LoadedModels: []string{"qwen3-8b"},
		Telemetry:    healthyOffloadTelemetry(48, 64, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer mixed: %v", err)
	}
	target, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:       "qwen3-8b",
		SelfEndpoints: []string{"127.0.0.1:18080"},
	})
	if err != nil || !ok {
		t.Fatalf("SelectOffloadPeer mixed failed: ok=%t err=%v", ok, err)
	}
	if target.BaseURL != "http://192.168.1.50:18080/v1" {
		t.Fatalf("SelectOffloadPeer mixed BaseURL = %q, want http://192.168.1.50:18080/v1", target.BaseURL)
	}

	benignEndpoints := []string{
		"http://192.168.1.50:18080",
		"http://10.0.0.5:18080",
		"http://172.16.0.5:18080",
		"http://100.64.1.5:18080",
		"http://[fd00::5]:18080",
	}
	for _, ep := range benignEndpoints {
		t.Run("benign_"+ep, func(t *testing.T) {
			r := NewMeshRouter(RouterConfig{
				PeerStaleTTL: 60 * time.Second,
				Now:          func() time.Time { return now },
			})
			if err := r.UpsertPeer(PeerNode{
				PeerID:          "peer-lan",
				Online:          true,
				DiscoverySource: DiscoverySourceMDNS,
				EndpointURL:     ep,
				RTTMs:           3.0,
				LastSeenAt:      now,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyOffloadTelemetry(48, 64, 0, 0),
			}); err != nil {
				t.Fatalf("UpsertPeer(%q): %v", ep, err)
			}
			got, selected, selErr := r.SelectOffloadPeer(context.Background(), OffloadRequest{
				ModelID:       "qwen3-8b",
				SelfEndpoints: []string{"127.0.0.1:18080"},
			})
			if selErr != nil || !selected || got.BaseURL != ep {
				t.Fatalf("SelectOffloadPeer(%q) = (base=%q ok=%t err=%v), want selected=%q", ep, got.BaseURL, selected, selErr, ep)
			}
		})
	}
}
