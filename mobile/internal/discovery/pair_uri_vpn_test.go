package discovery

import (
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestRelayPairingURIVPNBackwardCompatibilityAndValidation(t *testing.T) {
	t.Parallel()

	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 1)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)

	t.Run("legacy URI without vpn field parses cleanly", func(t *testing.T) {
		rawJSON := map[string]any{
			"v":        1,
			"name":     "Legacy Mac",
			"host_key": hostKey,
			"invite":   "legacy_invite_01",
			"lan":      []string{"ws://192.168.1.42:39081", "ws://100.88.1.2:39081"},
			"relay":    "wss://relay.example.test",
		}
		encoded, _ := json.Marshal(rawJSON)
		uri := "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString(encoded)

		parsed, err := ParseRelayPairingURI(uri)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI legacy: %v", err)
		}
		if len(parsed.VPNEndpoints()) != 0 {
			t.Fatalf("VPNEndpoints = %v, want empty", parsed.VPNEndpoints())
		}
		if !slices.Equal(parsed.LANEndpoints(), []string{"ws://192.168.1.42:39081"}) {
			t.Fatalf("LANEndpoints = %v", parsed.LANEndpoints())
		}
		if !slices.Equal(parsed.TailscaleEndpoints(), []string{"ws://100.88.1.2:39081"}) {
			t.Fatalf("TailscaleEndpoints = %v", parsed.TailscaleEndpoints())
		}
	})

	t.Run("URI with vpn field round-trips and supports vpn-only pairing", func(t *testing.T) {
		uri, err := FormatRelayPairingURI(RelayPairingPayload{
			Version: 1,
			Name:    "VPN Studio",
			HostKey: hostKey,
			Invite:  "vpn_invite_02",
			VPN: []string{
				"ws://10.126.126.2:39081/",
				"ws://10.200.0.2:39081",
				"ws://10.126.126.2:39081",
				"ws://100.88.9.9:39081",
			},
		})
		if err != nil {
			t.Fatalf("FormatRelayPairingURI vpn-only: %v", err)
		}
		parsed, err := ParseRelayPairingURI(uri)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI vpn-only: %v", err)
		}
		if !slices.Equal(parsed.VPNEndpoints(), []string{"ws://10.126.126.2:39081", "ws://10.200.0.2:39081"}) {
			t.Fatalf("VPNEndpoints = %v", parsed.VPNEndpoints())
		}
		if !slices.Equal(parsed.TailscaleEndpoints(), []string{"ws://100.88.9.9:39081"}) {
			t.Fatalf("TailscaleEndpoints = %v", parsed.TailscaleEndpoints())
		}
		if len(parsed.LANEndpoints()) != 0 {
			t.Fatalf("LANEndpoints = %v, want empty", parsed.LANEndpoints())
		}
	})

	t.Run("rejects unsafe vpn endpoint with embedded credentials or invalid scheme", func(t *testing.T) {
		for _, bad := range []string{"ws://user:pass@10.126.126.2:39081", "ftp://10.126.126.2:39081"} {
			rawJSON := map[string]any{
				"v":        1,
				"name":     "Bad Mac",
				"host_key": hostKey,
				"invite":   "vpn_invite_bad",
				"vpn":      []string{bad},
			}
			encoded, _ := json.Marshal(rawJSON)
			uri := "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString(encoded)
			if _, err := ParseRelayPairingURI(uri); err == nil {
				t.Errorf("ParseRelayPairingURI(%q) succeeded, want error", bad)
			}
		}
	})

	t.Run("format omits empty vpn field for wire compatibility", func(t *testing.T) {
		uri, err := FormatRelayPairingURI(RelayPairingPayload{
			Version: 1,
			Name:    "Compact",
			HostKey: hostKey,
			Invite:  "compact_01",
			LAN:     []string{"ws://192.168.1.42:39081"},
		})
		if err != nil {
			t.Fatal(err)
		}
		encoded := strings.TrimPrefix(uri, "lingerx://pair?d=")
		decoded, err := base64.RawURLEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(decoded), `"vpn"`) {
			t.Fatalf("expected omitted vpn key when empty, got %s", string(decoded))
		}
	})

	t.Run("hybrid lan+vpn, vpn+relay, and lan+vpn+relay payloads preserve all vpn endpoints", func(t *testing.T) {
		vpnEndpoints := []string{"ws://10.66.0.5:48220", "wss://vpn-hidden.example.net:48220"}
		combos := []struct {
			name    string
			payload RelayPairingPayload
			wantLAN []string
			wantRel []string
		}{
			{
				name: "lan+vpn",
				payload: RelayPairingPayload{
					Version: 1,
					Name:    "Hybrid LAN+VPN",
					HostKey: hostKey,
					Invite:  "inv_hyb_1",
					LAN:     []string{"ws://192.168.1.55:48220"},
					VPN:     vpnEndpoints,
				},
				wantLAN: []string{"ws://192.168.1.55:48220"},
			},
			{
				name: "vpn+relay",
				payload: RelayPairingPayload{
					Version: 1,
					Name:    "Hybrid VPN+Relay",
					HostKey: hostKey,
					Invite:  "inv_hyb_2",
					Relay:   "wss://relay.linger.example/ws",
					VPN:     vpnEndpoints,
				},
				wantRel: []string{"wss://relay.linger.example/ws"},
			},
			{
				name: "lan+vpn+relay",
				payload: RelayPairingPayload{
					Version: 1,
					Name:    "Full Hybrid",
					HostKey: hostKey,
					Invite:  "inv_hyb_3",
					Relay:   "wss://relay.linger.example/ws",
					LAN:     []string{"ws://192.168.1.55:48220"},
					VPN:     vpnEndpoints,
				},
				wantLAN: []string{"ws://192.168.1.55:48220"},
				wantRel: []string{"wss://relay.linger.example/ws"},
			},
		}

		for _, tc := range combos {
			t.Run(tc.name, func(t *testing.T) {
				uri, err := FormatRelayPairingURI(tc.payload)
				if err != nil {
					t.Fatalf("FormatRelayPairingURI(%s): %v", tc.name, err)
				}
				parsed, err := ParseRelayPairingURI(uri)
				if err != nil {
					t.Fatalf("ParseRelayPairingURI(%s): %v", tc.name, err)
				}
				if !slices.Equal(parsed.VPNEndpoints(), vpnEndpoints) {
					t.Fatalf("VPNEndpoints = %v, want %v", parsed.VPNEndpoints(), vpnEndpoints)
				}
				if len(tc.wantLAN) > 0 && !slices.Equal(parsed.LANEndpoints(), tc.wantLAN) {
					t.Fatalf("LANEndpoints = %v, want %v", parsed.LANEndpoints(), tc.wantLAN)
				}
				if len(tc.wantRel) > 0 && !slices.Equal(parsed.RelayURLs(), tc.wantRel) {
					t.Fatalf("RelayURLs = %v, want %v", parsed.RelayURLs(), tc.wantRel)
				}
			})
		}
	})

	t.Run("rejects malformed json types and invalid ports while matching explicit empty relays precedence", func(t *testing.T) {
		encodeRaw := func(raw string) string {
			return "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString([]byte(raw))
		}

		// Non-array relays with valid vpn must fail closed.
		nonArrayRelays := encodeRaw(`{"v":1,"name":"Bad Relays","host_key":"` + hostKey + `","invite":"inv_1","relays":123,"vpn":["ws://10.66.0.5:48220"]}`)
		if _, err := ParseRelayPairingURI(nonArrayRelays); err == nil {
			t.Fatalf("expected non-array relays payload to be rejected")
		}

		// Explicit empty relays array takes precedence over legacy singular relay.
		emptyRelaysWithVPN := encodeRaw(`{"v":1,"name":"VPN Override","host_key":"` + hostKey + `","invite":"inv_2","relays":[],"relay":"wss://legacy.example.com","vpn":["ws://10.66.0.5:48220"]}`)
		parsed, err := ParseRelayPairingURI(emptyRelaysWithVPN)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(empty relays + vpn): %v", err)
		}
		if len(parsed.RelayURLs()) != 0 {
			t.Fatalf("RelayURLs = %v, want empty when explicit relays=[]", parsed.RelayURLs())
		}
		if !slices.Equal(parsed.VPNEndpoints(), []string{"ws://10.66.0.5:48220"}) {
			t.Fatalf("VPNEndpoints = %v", parsed.VPNEndpoints())
		}

		// Explicit empty relays with only legacy relay and no lan/vpn must fail closed.
		emptyRelaysOnly := encodeRaw(`{"v":1,"name":"No Routes","host_key":"` + hostKey + `","invite":"inv_3","relays":[],"relay":"wss://legacy.example.com"}`)
		if _, err := ParseRelayPairingURI(emptyRelaysOnly); err == nil {
			t.Fatalf("expected explicit empty relays without lan/vpn to fail closed")
		}

		// Invalid ports (:0, :65536, empty trailing :) must be rejected across vpn, lan, and relay.
		badPorts := []string{
			"ws://10.66.0.5:0",
			"ws://10.66.0.5:65536",
			"ws://10.66.0.5:",
			"ws://[::1]:",
			"ws://[::1]:0",
			"ws://10.66.0.5:abc",
		}
		for _, badURL := range badPorts {
			if err := ValidateRelayURL(badURL); err == nil {
				t.Errorf("ValidateRelayURL(%q) succeeded, want error", badURL)
			}
			uri := encodeRaw(`{"v":1,"name":"Bad Port","host_key":"` + hostKey + `","invite":"inv_port","vpn":["` + badURL + `"]}`)
			if _, err := ParseRelayPairingURI(uri); err == nil {
				t.Errorf("ParseRelayPairingURI with bad vpn port %q succeeded, want error", badURL)
			}
		}
	})
}
