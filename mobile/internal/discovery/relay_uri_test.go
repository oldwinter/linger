package discovery

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestParseAndFormatRelayPairingURI(t *testing.T) {
	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	in := RelayPairingPayload{
		Version:   1,
		Name:      "Studio Mac",
		HostKey:   relaytransport.EncodeKey(kp.Public),
		Invite:    "inv_test_123456",
		ExpiresAt: time.Now().UTC().Add(10 * time.Minute).Format(time.RFC3339),
		Relay:     "wss://relay.heylinger.com",
		Relays: []RelayEndpoint{
			{ID: "official", URL: "wss://relay.heylinger.com", Label: "Official"},
			{ID: "custom", URL: "wss://relay.example.com/", Label: "Custom"},
		},
		LAN: []string{"ws://192.168.1.20:7787", "ws://100.88.12.3:7787"},
	}

	uri, err := FormatRelayPairingURI(in)
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}
	if !IsRelayPairingURI(uri) {
		t.Fatalf("expected IsRelayPairingURI=true for %q", uri)
	}

	// Verify both lingerx:// and upstream linger:// schemes parse identically.
	for _, candidate := range []string{uri, strings.Replace(uri, "lingerx://", "linger://", 1)} {
		got, err := ParseRelayPairingURI(candidate)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(%q): %v", candidate, err)
		}
		if got.Name != in.Name || got.Invite != in.Invite || got.HostKey != in.HostKey {
			t.Fatalf("parsed payload mismatch: got %+v", got)
		}
		if got.HostID() != relaytransport.HostIDOf(kp.Public) {
			t.Fatalf("HostID mismatch: got %q", got.HostID())
		}
		if len(got.RelayURLs()) != 2 {
			t.Fatalf("RelayURLs = %v, want 2 unique relays", got.RelayURLs())
		}
		if len(got.LANEndpoints()) != 1 || got.LANEndpoints()[0] != "ws://192.168.1.20:7787" {
			t.Fatalf("LANEndpoints = %v", got.LANEndpoints())
		}
		if len(got.TailscaleEndpoints()) != 1 || got.TailscaleEndpoints()[0] != "ws://100.88.12.3:7787" {
			t.Fatalf("TailscaleEndpoints = %v", got.TailscaleEndpoints())
		}
		if got.Expired(time.Now().UTC()) {
			t.Fatalf("expected payload not expired")
		}
	}
}

func TestCompanionPairingURIWithOptionalRelayFallback(t *testing.T) {
	kp, _ := relaytransport.GenerateKeyPair()
	fp := ComputeSPKIFingerprint([]byte("synthetic-spki"))
	uri, err := FormatPairingURI(PairingPayload{
		Host:           "192.168.1.10",
		Port:           48210,
		TLS:            true,
		TLSFingerprint: fp,
		Code:           "ABCD-1234",
		Name:           "MacBook Pro",
		TailscaleHost:  "100.101.102.103",
		RelayURL:       "wss://relay.heylinger.com/",
		HostKey:        relaytransport.EncodeKey(kp.Public),
	})
	if err != nil {
		t.Fatalf("FormatPairingURI: %v", err)
	}
	if IsRelayPairingURI(uri) {
		t.Fatalf("companion URI should not be detected as pure relay URI")
	}
	parsed, err := ParsePairingURI(uri)
	if err != nil {
		t.Fatalf("ParsePairingURI: %v", err)
	}
	if parsed.RelayURL != "wss://relay.heylinger.com" || parsed.HostKey != relaytransport.EncodeKey(kp.Public) {
		t.Fatalf("optional relay fields not preserved: %+v", parsed)
	}
}

func TestResolveThreeTierEndpointFailoverAndPinning(t *testing.T) {
	lan := &EndpointTarget{URL: "https://192.168.1.20:48210", Via: "primary"}
	ts := &EndpointTarget{URL: "https://100.88.1.2:48210", Via: "fallback"}
	relay := &EndpointTarget{URL: "wss://relay.heylinger.com", Via: "relay"}

	var visited []string
	res, err := ResolveThreeTierEndpoint(
		context.Background(),
		lan, ts, relay, RouteAuto,
		func(_ context.Context, target EndpointTarget) error {
			visited = append(visited, target.Via)
			if target.Via != "relay" {
				return errors.New("unreachable")
			}
			return nil
		},
		200*time.Millisecond,
		200*time.Millisecond,
	)
	if err != nil {
		t.Fatalf("ResolveThreeTierEndpoint auto failover: %v", err)
	}
	if res.Target.Via != "relay" {
		t.Fatalf("got Via=%q, want relay", res.Target.Via)
	}
	if strings.Join(visited, ",") != "primary,fallback,relay" {
		t.Fatalf("visited = %v, want [primary fallback relay]", visited)
	}

	// Pinning RouteRelay skips LAN and Tailscale completely.
	visited = nil
	res, err = ResolveThreeTierEndpoint(
		context.Background(),
		lan, ts, relay, RouteRelay,
		func(_ context.Context, target EndpointTarget) error {
			visited = append(visited, target.Via)
			return nil
		},
		200*time.Millisecond,
		200*time.Millisecond,
	)
	if err != nil || res.Target.Via != "relay" || len(visited) != 1 || visited[0] != "relay" {
		t.Fatalf("pinned relay route failed: res=%+v visited=%v err=%v", res, visited, err)
	}
}

func TestParseRelayPairingURIUTF8SafeNameTruncation(t *testing.T) {
	kp, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	cjkUnit := "\u4e2d\u6587\u5de5\u4f5c\u5ba4\u4e3b\u673a\u540d" // 8 CJK runes = 24 bytes
	cases := []struct {
		name string
		raw  string
	}{
		{"cjk_144_bytes", strings.Repeat(cjkUnit, 6)},
		{"emoji_161_bytes", "M" + strings.Repeat("\U0001f680", 40)},
		{"mixed_cjk_emoji", "Studio-" + strings.Repeat("\u5de5\u4f5c\u5ba4\U0001f389", 15)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			uri, err := FormatRelayPairingURI(RelayPairingPayload{
				Version: 1,
				Name:    tc.raw,
				HostKey: relaytransport.EncodeKey(kp.Public),
				Invite:  "inv_utf8_test_01",
				Relay:   "wss://relay.heylinger.com",
			})
			if err != nil {
				t.Fatalf("FormatRelayPairingURI: %v", err)
			}
			got, err := ParseRelayPairingURI(uri)
			if err != nil {
				t.Fatalf("ParseRelayPairingURI: %v", err)
			}
			if !utf8.ValidString(got.Name) {
				t.Fatalf("ParseRelayPairingURI produced invalid UTF-8 name: %x", []byte(got.Name))
			}
			if len(got.Name) == 0 || len(got.Name) > 128 {
				t.Fatalf("len(got.Name) = %d, want 1..128", len(got.Name))
			}
			if !strings.HasPrefix(tc.raw, got.Name) {
				t.Fatalf("truncated name %q is not a clean rune prefix of input", got.Name)
			}
		})
	}
}
