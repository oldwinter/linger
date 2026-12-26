package discovery

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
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
		Relay:     "wss://companion.example",
		Relays: []RelayEndpoint{
			{ID: "relay_companion", URL: "wss://companion.example", Label: "Companion"},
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

func TestResolveThreeTierEndpointNewPreferences(t *testing.T) {
	lan := &EndpointTarget{URL: "https://192.168.1.20:48210", Via: "primary"}
	ts := &EndpointTarget{URL: "https://100.88.1.2:48210", Via: "fallback"}
	vpn := []*EndpointTarget{{URL: "https://10.126.126.2:48210", Via: RouteVPN}}
	relay := &EndpointTarget{URL: "wss://relay.heylinger.com", Via: "relay"}

	t.Run("skip_virtual_lan_excludes_tailscale_and_vpn", func(t *testing.T) {
		var visited []string
		res, err := ResolveFourTierEndpoint(
			context.Background(),
			lan, ts, vpn, relay, RouteSkipVirtualLAN,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				if target.Via != "relay" {
					return errors.New("lan down")
				}
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err != nil || res.Target.Via != "relay" {
			t.Fatalf("skip_virtual_lan failed: res=%+v err=%v", res, err)
		}
		if strings.Join(visited, ",") != lan.URL+","+relay.URL {
			t.Fatalf("skip_virtual_lan visited = %v, want only [lan relay]", visited)
		}

		// When primary itself is a Tailscale URL, skip_virtual_lan excludes it too.
		visited = nil
		tsAsPrimary := &EndpointTarget{URL: "https://100.88.1.9:48210", Via: "primary"}
		res, err = ResolveThreeTierEndpoint(
			context.Background(),
			tsAsPrimary, ts, relay, RouteSkipVirtualLAN,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err != nil || res.Target.Via != "relay" || len(visited) != 1 || visited[0] != relay.URL {
			t.Fatalf("skip_virtual_lan with tailscale primary visited=%v err=%v", visited, err)
		}
	})

	t.Run("virtual_lan_only_excludes_lan_and_relay", func(t *testing.T) {
		var visited []string
		res, err := ResolveFourTierEndpoint(
			context.Background(),
			lan, ts, vpn, relay, RouteVirtualLANOnly,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				if target.URL == ts.URL {
					return errors.New("ts down")
				}
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err != nil || res.Target.URL != vpn[0].URL {
			t.Fatalf("virtual_lan_only failed: res=%+v err=%v", res, err)
		}
		if strings.Join(visited, ",") != ts.URL+","+vpn[0].URL {
			t.Fatalf("virtual_lan_only visited = %v, want [ts vpn]", visited)
		}

		// When both ts and vpn fail, must NOT fall back to lan or relay.
		visited = nil
		_, err = ResolveThreeTierEndpoint(
			context.Background(),
			lan, ts, relay, RouteVirtualLANOnly,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				return errors.New("down")
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err == nil || strings.Join(visited, ",") != ts.URL {
			t.Fatalf("virtual_lan_only fallback check: visited=%v err=%v", visited, err)
		}
	})

	t.Run("vpn_strictly_allows_only_vpn_candidates", func(t *testing.T) {
		var visited []string
		res, err := ResolveFourTierEndpoint(
			context.Background(),
			lan, ts, vpn, relay, RouteVPN,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err != nil || res.Target.URL != vpn[0].URL || len(visited) != 1 || visited[0] != vpn[0].URL {
			t.Fatalf("vpn preference failed: res=%+v visited=%v err=%v", res, visited, err)
		}

		// Without any VPN target, ResolveThreeTierEndpoint(RouteVPN) must not try lan, tailscale, or relay.
		visited = nil
		_, err = ResolveThreeTierEndpoint(
			context.Background(),
			lan, ts, relay, RouteVPN,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err == nil || len(visited) != 0 {
			t.Fatalf("vpn without vpn targets should fail with 0 probes: visited=%v err=%v", visited, err)
		}
	})

	t.Run("auto_tries_lan_tailscale_vpn_relay_in_order", func(t *testing.T) {
		var visited []string
		res, err := ResolveFourTierEndpoint(
			context.Background(),
			lan, ts, vpn, relay, RouteAuto,
			func(_ context.Context, target EndpointTarget) error {
				visited = append(visited, target.URL)
				if target.Via != "relay" {
					return errors.New("unreachable")
				}
				return nil
			},
			100*time.Millisecond,
			100*time.Millisecond,
		)
		if err != nil || res.Target.Via != "relay" {
			t.Fatalf("auto 4-tier failed: res=%+v err=%v", res, err)
		}
		want := strings.Join([]string{lan.URL, ts.URL, vpn[0].URL, relay.URL}, ",")
		if strings.Join(visited, ",") != want {
			t.Fatalf("auto visited = %v, want %s", visited, want)
		}
	})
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
				Relay:   "wss://companion.example",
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

func TestParseAndFormatCompanionCloudRelayURI(t *testing.T) {
	hostKP, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalStaticKey := relaytransport.EncodeKey(relayPub)
	hexStaticKey := hex.EncodeToString(relayPub)
	primaryPin := ComputeSPKIPingerprintForTest("companion-relay-primary")
	backupPin := ComputeSPKIPingerprintForTest("companion-relay-backup")

	payload := RelayPairingPayload{
		Version:   1,
		Name:      "Companion Desktop",
		HostKey:   relaytransport.EncodeKey(hostKP.Public),
		Invite:    "inv_companion_cloud_001",
		ExpiresAt: time.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339),
		Relay:     "wss://relay.lingerx.cloud/",
		Relays: []RelayEndpoint{
			{
				ID:              "relay_companion",
				URL:             "wss://relay.lingerx.cloud/",
				Label:           "LingerX Companion Relay",
				SPKIPins:        []string{"sha256//" + primaryPin, backupPin, primaryPin},
				StaticPublicKey: hexStaticKey,
			},
		},
		LAN: []string{"ws://192.168.1.42:7787", "ws://100.64.10.2:7787"},
	}

	formatted, err := FormatRelayPairingURI(payload)
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}
	if !strings.HasPrefix(formatted, "lingerx://pair?d=") {
		t.Fatalf("unexpected formatted URI: %q", formatted)
	}

	for _, schemeURI := range []string{
		formatted,
		strings.Replace(formatted, "lingerx://", "linger://", 1),
	} {
		got, err := ParseRelayPairingURI(schemeURI)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(%q): %v", schemeURI, err)
		}
		if len(got.Relays) != 1 {
			t.Fatalf("len(Relays) = %d, want 1", len(got.Relays))
		}
		rel := got.Relays[0]
		if rel.ID != "relay_companion" || rel.URL != "wss://relay.lingerx.cloud" || rel.Label != "LingerX Companion Relay" {
			t.Fatalf("relay metadata mismatch: %+v", rel)
		}
		if rel.StaticPublicKey != canonicalStaticKey {
			t.Fatalf("StaticPublicKey = %q, want canonical %q", rel.StaticPublicKey, canonicalStaticKey)
		}
		if len(rel.SPKIPins) != 2 || rel.SPKIPins[0] != primaryPin || rel.SPKIPins[1] != backupPin {
			t.Fatalf("SPKIPins = %v, want [%s %s]", rel.SPKIPins, primaryPin, backupPin)
		}
		pinsMap := got.RelaySPKIPins()
		if pins := pinsMap["wss://relay.lingerx.cloud"]; len(pins) != 2 || pins[0] != primaryPin || pins[1] != backupPin {
			t.Fatalf("RelaySPKIPins = %v", pinsMap)
		}
		keysMap := got.RelayStaticPublicKeys()
		if k := keysMap["wss://relay.lingerx.cloud"]; k != canonicalStaticKey {
			t.Fatalf("RelayStaticPublicKeys = %v, want %q", keysMap, canonicalStaticKey)
		}
	}
}

func TestParseCompanionCloudRelayURIValidationErrors(t *testing.T) {
	hostKP, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	validPin := ComputeSPKIPingerprintForTest("valid-pin")
	validStatic := relaytransport.EncodeKey(relayPub)

	makeURI := func(relays []RelayEndpoint) string {
		raw, err := json.Marshal(RelayPairingPayload{
			Version: 1,
			Name:    "Host",
			HostKey: relaytransport.EncodeKey(hostKP.Public),
			Invite:  "inv_validation_test",
			Relays:  relays,
		})
		if err != nil {
			t.Fatal(err)
		}
		return "linger://pair?d=" + base64.RawURLEncoding.EncodeToString(raw)
	}

	cases := []struct {
		name   string
		relays []RelayEndpoint
	}{
		{
			name: "invalid_static_public_key",
			relays: []RelayEndpoint{{
				ID:              "relay_companion",
				URL:             "wss://relay.lingerx.cloud",
				StaticPublicKey: "not-a-valid-32-byte-key",
			}},
		},
		{
			name: "invalid_spki_pin",
			relays: []RelayEndpoint{{
				ID:       "relay_companion",
				URL:      "wss://relay.lingerx.cloud",
				SPKIPins: []string{"short_pin"},
			}},
		},
		{
			name: "plaintext_ws_with_spki_pin",
			relays: []RelayEndpoint{{
				ID:       "relay_companion",
				URL:      "ws://relay.lingerx.cloud",
				SPKIPins: []string{validPin},
			}},
		},
		{
			name: "static_key_without_url",
			relays: []RelayEndpoint{{
				ID:              "relay_companion",
				StaticPublicKey: validStatic,
			}},
		},
		{
			name: "spki_pin_without_url",
			relays: []RelayEndpoint{{
				ID:       "relay_companion",
				SPKIPins: []string{validPin},
			}},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseRelayPairingURI(makeURI(tc.relays)); err == nil {
				t.Fatalf("expected ParseRelayPairingURI to fail for %s", tc.name)
			}
			if _, err := FormatRelayPairingURI(RelayPairingPayload{
				Version: 1,
				Name:    "Host",
				HostKey: relaytransport.EncodeKey(hostKP.Public),
				Invite:  "inv_validation_test",
				Relays:  tc.relays,
			}); err == nil {
				t.Fatalf("expected FormatRelayPairingURI to fail for %s", tc.name)
			}
		})
	}
}

func ComputeSPKIPingerprintForTest(seed string) string {
	return ComputeSPKIFingerprint([]byte(seed))
}
