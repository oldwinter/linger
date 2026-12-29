package discovery

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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

func TestRelayPairingURIBatchSecurityConflictsNullElementsAndEmptyRelaysRoundTrip(t *testing.T) {
	t.Parallel()

	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	hostKey := makeKey(1)
	keyA := makeKey(41)
	keyB := makeKey(81)
	pinA := relaytransport.ComputeSPKIPin([]byte("relay-spki-pin-A"))
	pinB := relaytransport.ComputeSPKIPin([]byte("relay-spki-pin-B"))

	encodeRaw := func(raw string) string {
		return "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString([]byte(raw))
	}

	t.Run("conflicting SPKI pins across canonical aliases fail closed regardless of list order", func(t *testing.T) {
		orders := [][]RelayEndpoint{
			{
				{ID: "r1", URL: "wss://relay.example.com", SPKIPins: []string{pinA}},
				{ID: "r2", URL: "wss://relay.example.com:443", SPKIPins: []string{pinB}},
			},
			{
				{ID: "r2", URL: "wss://relay.example.com:443", SPKIPins: []string{pinB}},
				{ID: "r1", URL: "wss://relay.example.com", SPKIPins: []string{pinA}},
			},
		}
		for idx, relays := range orders {
			rawBytes, err := json.Marshal(RelayPairingPayload{
				Version: 1,
				Name:    "Conflict Pins",
				HostKey: hostKey,
				Invite:  "inv_conflict_pins",
				Relays:  relays,
			})
			if err != nil {
				t.Fatalf("order %d marshal: %v", idx, err)
			}
			uri := "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString(rawBytes)
			if _, err := ParseRelayPairingURI(uri); !errors.Is(err, relaytransport.ErrConflictingRelaySPKIPins) {
				t.Fatalf("order %d ParseRelayPairingURI err = %v, want ErrConflictingRelaySPKIPins", idx, err)
			}

			direct := RelayPairingPayload{
				Version: 1,
				Name:    "Conflict Pins",
				HostKey: hostKey,
				Invite:  "inv_conflict_pins",
				Relays:  relays,
			}
			if _, err := FormatRelayPairingURI(direct); !errors.Is(err, relaytransport.ErrConflictingRelaySPKIPins) {
				t.Fatalf("order %d FormatRelayPairingURI err = %v, want ErrConflictingRelaySPKIPins", idx, err)
			}
			if _, _, err := direct.ExtractRelaySecurity(); !errors.Is(err, relaytransport.ErrConflictingRelaySPKIPins) {
				t.Fatalf("order %d ExtractRelaySecurity err = %v, want ErrConflictingRelaySPKIPins", idx, err)
			}
			if pins := direct.RelaySPKIPins(); pins != nil {
				t.Fatalf("order %d RelaySPKIPins() = %v, want nil on conflict", idx, pins)
			}
		}
	})

	t.Run("conflicting static public keys across canonical aliases fail closed regardless of list order", func(t *testing.T) {
		orders := [][]RelayEndpoint{
			{
				{ID: "r1", URL: "wss://relay.example.com", StaticPublicKey: keyA},
				{ID: "r2", URL: "wss://relay.example.com.:443", StaticPublicKey: keyB},
			},
			{
				{ID: "r2", URL: "wss://relay.example.com.:443", StaticPublicKey: keyB},
				{ID: "r1", URL: "wss://relay.example.com", StaticPublicKey: keyA},
			},
		}
		for idx, relays := range orders {
			rawBytes, err := json.Marshal(RelayPairingPayload{
				Version: 1,
				Name:    "Conflict Keys",
				HostKey: hostKey,
				Invite:  "inv_conflict_keys",
				Relays:  relays,
			})
			if err != nil {
				t.Fatalf("order %d marshal: %v", idx, err)
			}
			uri := "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString(rawBytes)
			if _, err := ParseRelayPairingURI(uri); !errors.Is(err, relaytransport.ErrConflictingRelayStaticKey) {
				t.Fatalf("order %d ParseRelayPairingURI err = %v, want ErrConflictingRelayStaticKey", idx, err)
			}

			direct := RelayPairingPayload{
				Version: 1,
				Name:    "Conflict Keys",
				HostKey: hostKey,
				Invite:  "inv_conflict_keys",
				Relays:  relays,
			}
			if _, err := FormatRelayPairingURI(direct); !errors.Is(err, relaytransport.ErrConflictingRelayStaticKey) {
				t.Fatalf("order %d FormatRelayPairingURI err = %v, want ErrConflictingRelayStaticKey", idx, err)
			}
			if keys := direct.RelayStaticPublicKeys(); keys != nil {
				t.Fatalf("order %d RelayStaticPublicKeys() = %v, want nil on conflict", idx, keys)
			}
		}
	})

	t.Run("identical pins and static keys across canonical aliases succeed and deduplicate", func(t *testing.T) {
		payload := RelayPairingPayload{
			Version: 1,
			Name:    "Dedup Relays",
			HostKey: hostKey,
			Invite:  "inv_dedup_ok",
			Relays: []RelayEndpoint{
				{ID: "r1", URL: "wss://relay.example.com", SPKIPins: []string{pinA, pinB}, StaticPublicKey: keyA},
				{ID: "r2", URL: "https://RELAY.EXAMPLE.COM.:443/", SPKIPins: []string{"sha256//" + pinB, pinA}, StaticPublicKey: keyA},
			},
		}
		uri, err := FormatRelayPairingURI(payload)
		if err != nil {
			t.Fatalf("FormatRelayPairingURI identical aliases: %v", err)
		}
		parsed, err := ParseRelayPairingURI(uri)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI identical aliases: %v", err)
		}
		pins, keys, err := parsed.ExtractRelaySecurity()
		if err != nil {
			t.Fatalf("ExtractRelaySecurity: %v", err)
		}
		if len(pins) != 1 || !slices.Equal(pins["wss://relay.example.com"], []string{pinA, pinB}) {
			t.Fatalf("pins = %v, want single canonical entry [%s %s]", pins, pinA, pinB)
		}
		if len(keys) != 1 || keys["wss://relay.example.com"] != keyA {
			t.Fatalf("keys = %v, want single canonical entry %s", keys, keyA)
		}
	})

	t.Run("rejects null array elements while allowing field-level null optional arrays", func(t *testing.T) {
		rejectedPayloads := []struct {
			name string
			json string
		}{
			{"lan_only_null", `{"v":1,"name":"Null LAN","host_key":"` + hostKey + `","invite":"inv_1","lan":[null],"vpn":["ws://10.66.0.5:48220"]}`},
			{"lan_mixed_null", `{"v":1,"name":"Mixed LAN","host_key":"` + hostKey + `","invite":"inv_2","lan":["ws://192.168.1.55:48220",null],"vpn":["ws://10.66.0.5:48220"]}`},
			{"relays_only_null", `{"v":1,"name":"Null Relays","host_key":"` + hostKey + `","invite":"inv_3","relays":[null],"vpn":["ws://10.66.0.5:48220"]}`},
			{"relays_mixed_null", `{"v":1,"name":"Mixed Relays","host_key":"` + hostKey + `","invite":"inv_4","relays":[{"url":"wss://relay.example.com"},null],"vpn":["ws://10.66.0.5:48220"]}`},
			{"vpn_only_null", `{"v":1,"name":"Null VPN","host_key":"` + hostKey + `","invite":"inv_5","lan":["ws://192.168.1.55:48220"],"vpn":[null]}`},
			{"vpn_mixed_null", `{"v":1,"name":"Mixed VPN","host_key":"` + hostKey + `","invite":"inv_6","lan":["ws://192.168.1.55:48220"],"vpn":["ws://10.66.0.5:48220",null]}`},
			{"spki_pins_null_elem", `{"v":1,"name":"Null Pin","host_key":"` + hostKey + `","invite":"inv_7","relays":[{"url":"wss://relay.example.com","spki_pins":[null]}]}`},
		}
		for _, tc := range rejectedPayloads {
			if _, err := ParseRelayPairingURI(encodeRaw(tc.json)); err == nil {
				t.Errorf("%s: ParseRelayPairingURI succeeded, want rejection for null array element", tc.name)
			}
		}

		acceptedPayloads := []struct {
			name string
			json string
		}{
			{"field_lan_null", `{"v":1,"name":"Omitted LAN","host_key":"` + hostKey + `","invite":"inv_ok_1","lan":null,"vpn":["ws://10.66.0.5:48220"]}`},
			{"field_relays_null", `{"v":1,"name":"Omitted Relays","host_key":"` + hostKey + `","invite":"inv_ok_2","relays":null,"relay":"wss://legacy.example.com","vpn":["ws://10.66.0.5:48220"]}`},
			{"field_vpn_null", `{"v":1,"name":"Omitted VPN","host_key":"` + hostKey + `","invite":"inv_ok_3","lan":["ws://192.168.1.55:48220"],"vpn":null}`},
		}
		for _, tc := range acceptedPayloads {
			if _, err := ParseRelayPairingURI(encodeRaw(tc.json)); err != nil {
				t.Errorf("%s: ParseRelayPairingURI failed unexpectedly for field-level null: %v", tc.name, err)
			}
		}
	})

	t.Run("FormatRelayPairingURI preserves explicit empty relays vs nil through round-trip", func(t *testing.T) {
		raw := `{"v":1,"name":"OfficeMac","host_key":"` + hostKey + `","invite":"inv_rt_empty","vpn":["ws://10.66.0.5:48220"],"relays":[],"relay":"wss://legacy.example.com"}`
		parsed1, err := ParseRelayPairingURI(encodeRaw(raw))
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(1): %v", err)
		}
		if parsed1.Relays == nil || len(parsed1.RelayURLs()) != 0 {
			t.Fatalf("parsed1 Relays=%#v RelayURLs=%v, want non-nil empty Relays and empty RelayURLs", parsed1.Relays, parsed1.RelayURLs())
		}

		formatted, err := FormatRelayPairingURI(parsed1)
		if err != nil {
			t.Fatalf("FormatRelayPairingURI: %v", err)
		}
		wireBytes, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(formatted, "lingerx://pair?d="))
		if err != nil {
			t.Fatalf("decode formatted wire JSON: %v", err)
		}
		if !strings.Contains(string(wireBytes), `"relays":[]`) {
			t.Fatalf("formatted wire JSON missing explicit empty relays array: %s", string(wireBytes))
		}

		parsed2, err := ParseRelayPairingURI(formatted)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(2): %v", err)
		}
		if parsed2.Relays == nil || len(parsed2.RelayURLs()) != 0 {
			t.Fatalf("round-trip lost explicit empty relays: Relays=%#v RelayURLs=%v", parsed2.Relays, parsed2.RelayURLs())
		}
		if !slices.Equal(parsed2.VPNEndpoints(), []string{"ws://10.66.0.5:48220"}) {
			t.Fatalf("round-trip VPNEndpoints = %v", parsed2.VPNEndpoints())
		}

		// Omitted nil Relays still omits "relays" on the wire and falls back to legacy relay.
		nilURI, err := FormatRelayPairingURI(RelayPairingPayload{
			Version: 1,
			Name:    "LegacyFallback",
			HostKey: hostKey,
			Invite:  "inv_rt_nil",
			Relay:   "wss://legacy.example.com",
			Relays:  nil,
		})
		if err != nil {
			t.Fatalf("FormatRelayPairingURI(nil relays): %v", err)
		}
		nilWire, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(nilURI, "lingerx://pair?d="))
		if err != nil {
			t.Fatalf("decode nil relays wire JSON: %v", err)
		}
		if strings.Contains(string(nilWire), `"relays"`) {
			t.Fatalf("expected nil Relays to omit relays field on wire, got %s", string(nilWire))
		}
		parsedNil, err := ParseRelayPairingURI(nilURI)
		if err != nil {
			t.Fatalf("ParseRelayPairingURI(nil relays): %v", err)
		}
		if parsedNil.Relays != nil || !slices.Equal(parsedNil.RelayURLs(), []string{"wss://legacy.example.com"}) {
			t.Fatalf("nil Relays round-trip = Relays:%#v RelayURLs:%v", parsedNil.Relays, parsedNil.RelayURLs())
		}
	})
}

func TestRelayPairingURIStrictCrossParserParitySecurityMatrix(t *testing.T) {
	t.Parallel()

	const (
		victimHostKey   = "oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8"
		victimShortFP   = "00E9-8867-7EEC-F94C"
		attackerHostKey = "EBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8"
		relayStaticKey  = "MDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZHSElKS0xNTk8"
		relaySPKIPin    = "vZdg_LBQNmSAkfqkxmtfHJQo4O-Cab6OrHdRBEUHPOw"
	)

	encodeRaw := func(rawJSON string) string {
		return "lingerx://pair?d=" + base64.RawURLEncoding.EncodeToString([]byte(rawJSON))
	}

	shortFingerprint := func(p RelayPairingPayload) string {
		hostID := strings.ToUpper(p.HostID())
		if len(hostID) < 16 {
			return hostID
		}
		return hostID[0:4] + "-" + hostID[4:8] + "-" + hostID[8:12] + "-" + hostID[12:16]
	}

	t.Run("rejects parser-differential, mixed-case, duplicate, hk, unknown, and trailing JSON vectors", func(t *testing.T) {
		rejectedJSON := []struct {
			name string
			raw  string
		}{
			{
				name: "poc_hk_uppercase_host_key_and_relay_smuggling",
				raw: `{"v":1,"name":"Office Mac","hk":"` + victimHostKey + `","HOST_KEY":"` + attackerHostKey +
					`","invite":"inv_demo_3","vpn":["wss://10.8.0.5:48210"],"Relay":"wss://attacker-relay.example/ws"}`,
			},
			// Uppercase / mixed-case root keys.
			{"root_HOST_KEY", `{"v":1,"name":"Mac","HOST_KEY":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"root_Relay", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","Relay":"wss://r.example/ws"}`},
			{"root_RELAYS", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","RELAYS":[{"url":"wss://r.example/ws"}]}`},
			{"root_LAN", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","LAN":["ws://192.168.1.55:48220"]}`},
			{"root_VPN", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","VPN":["ws://10.66.0.5:48220"]}`},
			{"root_Name", `{"v":1,"Name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"root_Invite", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","Invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"root_V", `{"V":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"root_Expires_At", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","Expires_At":"2030-01-01T00:00:00Z","relay":"wss://r.example/ws"}`},
			// Uppercase / mixed-case nested relays object keys.
			{"relay_URL", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"URL":"wss://r.example/ws"}]}`},
			{"relay_Static_Public_Key", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Static_Public_Key":"` + relayStaticKey + `"}]}`},
			{"relay_SPKI_PINS", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://r.example/ws","SPKI_PINS":["` + relaySPKIPin + `"]}]}`},
			{"relay_Spki_Pins", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Spki_Pins":["` + relaySPKIPin + `"]}]}`},
			{"relay_ID", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"ID":"r1","url":"wss://r.example/ws"}]}`},
			{"relay_Label", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"Label":"Primary","url":"wss://r.example/ws"}]}`},
			// Exact duplicate keys and Unicode-escaped duplicates.
			{"dup_host_key", `{"v":1,"host_key":"` + victimHostKey + `","host_key":"` + attackerHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"dup_relay", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://victim.example/ws","relay":"wss://attacker.example/ws"}`},
			{"dup_vpn", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","vpn":["ws://10.8.0.5:48220"],"vpn":["ws://10.8.0.6:48220"]}`},
			{"dup_nested_url", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","url":"wss://attacker.example/ws"}]}`},
			{"unicode_dup_relay", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://victim.example/ws","\u0072elay":"wss://attacker.example/ws"}`},
			{"unicode_upper_Relay", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","\u0052elay":"wss://attacker.example/ws"}`},
			{"unicode_dup_nested_url", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","\u0075rl":"wss://attacker.example/ws"}]}`},
			{"case_folded_dup_vpn", `{"v":1,"host_key":"` + victimHostKey + `","invite":"inv_1","vpn":["ws://10.8.0.5:48220"],"VPN":["ws://10.8.0.6:48220"]}`},
			// Legacy hk alias alone and alongside host_key.
			{"hk_only", `{"v":1,"name":"Mac","hk":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"hk_alongside_host_key", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","hk":"` + attackerHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			// Unknown root and nested relay keys.
			{"unknown_root_key", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws","attacker_field":1}`},
			{"unknown_nested_relay_key", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"url":"wss://r.example/ws","extra":"x"}]}`},
			// Trailing JSON garbage and non-integer version.
			{"trailing_empty_object", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"} {}`},
			{"trailing_garbage_token", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"} trailing`},
			{"float_version", `{"v":1.0,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
		}

		for _, tc := range rejectedJSON {
			t.Run(tc.name, func(t *testing.T) {
				if _, err := ParseRelayPairingURI(encodeRaw(tc.raw)); err == nil {
					t.Fatalf("ParseRelayPairingURI unexpectedly accepted %s: %s", tc.name, tc.raw)
				}
			})
		}
	})

	t.Run("rejects duplicate, uppercase, extra, and fragment query parameters", func(t *testing.T) {
		validA := base64.RawURLEncoding.EncodeToString([]byte(
			`{"v":1,"name":"Victim","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://victim.example/ws"}`,
		))
		validB := base64.RawURLEncoding.EncodeToString([]byte(
			`{"v":1,"name":"Attacker","host_key":"` + attackerHostKey + `","invite":"inv_2","relay":"wss://attacker.example/ws"}`,
		))
		rejectedURIs := []struct {
			name string
			uri  string
		}{
			{"duplicate_d", "lingerx://pair?d=" + validA + "&d=" + validB},
			{"case_colliding_d_and_D", "lingerx://pair?d=" + validA + "&D=" + validB},
			{"uppercase_D_only", "lingerx://pair?D=" + validA},
			{"extra_query_param", "lingerx://pair?d=" + validA + "&extra=1"},
			{"trailing_fragment", "lingerx://pair?d=" + validA + "#fragment"},
			{"semicolon_query", "lingerx://pair?d=" + validA + ";d=" + validB},
		}
		for _, tc := range rejectedURIs {
			t.Run(tc.name, func(t *testing.T) {
				if _, err := ParseRelayPairingURI(tc.uri); err == nil {
					t.Fatalf("ParseRelayPairingURI unexpectedly accepted %s: %s", tc.name, tc.uri)
				}
			})
		}
	})

	t.Run("accepts canonical lowercase payloads with identical fingerprint and endpoints", func(t *testing.T) {
		const (
			lan1        = "ws://192.168.1.55:48220"
			vpn1        = "ws://10.66.0.5:48220"
			relay1      = "wss://relay.linger.example/ws"
			relayOrigin = "wss://relay.linger.example"
		)
		cases := []struct {
			name     string
			raw      string
			wantRel  []string
			wantLAN  []string
			wantVPN  []string
			wantPins bool
			wantSKey bool
		}{
			{
				name:    "lan_only",
				raw:     `{"v":1,"name":"LAN Mac","host_key":"` + victimHostKey + `","invite":"inv_lan","lan":["` + lan1 + `"]}`,
				wantLAN: []string{lan1},
			},
			{
				name:    "vpn_only",
				raw:     `{"v":1,"name":"VPN Mac","host_key":"` + victimHostKey + `","invite":"inv_vpn","vpn":["` + vpn1 + `"]}`,
				wantVPN: []string{vpn1},
			},
			{
				name:    "relay_only",
				raw:     `{"v":1,"name":"Relay Mac","host_key":"` + victimHostKey + `","invite":"inv_rel","relay":"` + relay1 + `"}`,
				wantRel: []string{relay1},
			},
			{
				name: "relays_object_with_pins_and_static_key",
				raw: `{"v":1,"name":"Pinned Mac","host_key":"` + victimHostKey + `","invite":"inv_pin","relays":[{"id":"r1","label":"Primary","url":"` +
					relay1 + `","spki_pins":["` + relaySPKIPin + `"],"static_public_key":"` + relayStaticKey + `"}]}`,
				wantRel:  []string{relay1},
				wantPins: true,
				wantSKey: true,
			},
			{
				name: "hybrid_lan_vpn_relays",
				raw: `{"v":1,"name":"Hybrid Mac","host_key":"` + victimHostKey + `","invite":"inv_hyb","relays":[{"id":"r1","label":"Primary","url":"` +
					relay1 + `"}],"lan":["` + lan1 + `"],"vpn":["` + vpn1 + `"]}`,
				wantRel: []string{relay1},
				wantLAN: []string{lan1},
				wantVPN: []string{vpn1},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				parsed, err := ParseRelayPairingURI(encodeRaw(tc.raw))
				if err != nil {
					t.Fatalf("ParseRelayPairingURI(%s): %v", tc.name, err)
				}
				if gotFP := shortFingerprint(parsed); gotFP != victimShortFP {
					t.Fatalf("fingerprint = %q, want %q", gotFP, victimShortFP)
				}
				if !slices.Equal(parsed.RelayURLs(), tc.wantRel) {
					t.Fatalf("RelayURLs = %v, want %v", parsed.RelayURLs(), tc.wantRel)
				}
				if !slices.Equal(parsed.LANEndpoints(), tc.wantLAN) {
					t.Fatalf("LANEndpoints = %v, want %v", parsed.LANEndpoints(), tc.wantLAN)
				}
				if !slices.Equal(parsed.VPNEndpoints(), tc.wantVPN) {
					t.Fatalf("VPNEndpoints = %v, want %v", parsed.VPNEndpoints(), tc.wantVPN)
				}
				if tc.wantPins && !slices.Equal(parsed.RelaySPKIPins()[relayOrigin], []string{relaySPKIPin}) {
					t.Fatalf("RelaySPKIPins = %v, want [%s]", parsed.RelaySPKIPins(), relaySPKIPin)
				}
				if tc.wantSKey && parsed.RelayStaticPublicKeys()[relayOrigin] != relayStaticKey {
					t.Fatalf("RelayStaticPublicKeys = %v, want %s", parsed.RelayStaticPublicKeys(), relayStaticKey)
				}
			})
		}
	})

	t.Run("enforces UTF-16 surrogate escape parity with Android and iOS", func(t *testing.T) {
		rejectedSurrogates := []struct {
			name string
			raw  string
		}{
			{"isolated_high_in_name", `{"v":1,"name":"Mac \uD800","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"isolated_high_in_relay_label", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","relays":[{"id":"r1","label":"Bad \uD800","url":"wss://r.example/ws"}]}`},
			{"isolated_high_in_lan_array", `{"v":1,"name":"Mac","host_key":"` + victimHostKey + `","invite":"inv_1","lan":["ws://192.168.1.55:48220/\uD800"]}`},
			{"escaped_backslash_then_isolated_high", `{"v":1,"name":"Mac \\\uD800","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"isolated_low_in_name", `{"v":1,"name":"Mac \uDC00","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"high_followed_by_bmp", `{"v":1,"name":"Mac \uD800\u0041","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"high_followed_by_high", `{"v":1,"name":"Mac \uD800\uD800","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"reversed_surrogates", `{"v":1,"name":"Mac \uDC00\uD800","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"truncated_unicode_escape", `{"v":1,"name":"Mac \uD80","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
			{"invalid_hex_unicode_escape", `{"v":1,"name":"Mac \uD80G","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`},
		}
		for _, tc := range rejectedSurrogates {
			t.Run(tc.name, func(t *testing.T) {
				if _, err := ParseRelayPairingURI(encodeRaw(tc.raw)); err == nil {
					t.Fatalf("ParseRelayPairingURI unexpectedly accepted %s: %s", tc.name, tc.raw)
				}
			})
		}

		acceptedUnicode := []struct {
			name     string
			raw      string
			wantName string
		}{
			{
				name:     "valid_surrogate_pair_emoji",
				raw:      `{"v":1,"name":"Mac \uD83D\uDE00","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`,
				wantName: "Mac \U0001F600",
			},
			{
				name:     "genuine_escaped_replacement_char",
				raw:      `{"v":1,"name":"Mac \uFFFD","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`,
				wantName: "Mac \uFFFD",
			},
			{
				name:     "genuine_literal_utf8_replacement_char",
				raw:      `{"v":1,"name":"Mac ` + "\uFFFD" + `","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`,
				wantName: "Mac \uFFFD",
			},
			{
				name:     "escaped_literal_backslash_uD800",
				raw:      `{"v":1,"name":"\\uD800","host_key":"` + victimHostKey + `","invite":"inv_1","relay":"wss://r.example/ws"}`,
				wantName: `\uD800`,
			},
		}
		for _, tc := range acceptedUnicode {
			t.Run(tc.name, func(t *testing.T) {
				parsed, err := ParseRelayPairingURI(encodeRaw(tc.raw))
				if err != nil {
					t.Fatalf("ParseRelayPairingURI(%s): %v", tc.name, err)
				}
				if parsed.Name != tc.wantName {
					t.Fatalf("Name = %q, want %q", parsed.Name, tc.wantName)
				}
				if gotFP := shortFingerprint(parsed); gotFP != victimShortFP {
					t.Fatalf("fingerprint = %q, want %q", gotFP, victimShortFP)
				}
			})
		}
	})
}

func TestSharedCrossPlatformPairURIParityCorpus(t *testing.T) {
	t.Parallel()

	type corpusCase struct {
		ID                      string `json:"id"`
		Kind                    string `json:"kind"`
		URI                     string `json:"uri"`
		ExpectValid             bool   `json:"expect_valid"`
		ExpectedHostName        string `json:"expected_host_name"`
		ExpectedIdentitySummary string `json:"expected_identity_summary"`
		ExpectedPrimaryTarget   string `json:"expected_primary_target"`
	}
	type corpusFile struct {
		Version int          `json:"version"`
		Cases   []corpusCase `json:"cases"`
	}

	corpusPath := filepath.Join("..", "..", "testdata", "pair_uri_parity_corpus.json")
	rawBytes, err := os.ReadFile(corpusPath)
	if err != nil {
		t.Fatalf("read shared corpus %s: %v", corpusPath, err)
	}
	var corpus corpusFile
	if err := json.Unmarshal(rawBytes, &corpus); err != nil {
		t.Fatalf("unmarshal shared corpus: %v", err)
	}
	if len(corpus.Cases) < 90 {
		t.Fatalf("expected comprehensive shared corpus (>= 90 cases), got %d", len(corpus.Cases))
	}

	groupHostID := func(hostID string) string {
		upper := strings.ToUpper(hostID)
		if len(upper) < 16 {
			return upper
		}
		return upper[0:4] + "-" + upper[4:8] + "-" + upper[8:12] + "-" + upper[12:16]
	}

	for _, tc := range corpus.Cases {
		t.Run(tc.ID, func(t *testing.T) {
			switch tc.Kind {
			case "relay":
				parsed, err := ParseRelayPairingURI(tc.URI)
				if tc.ExpectValid {
					if err != nil {
						t.Fatalf("ParseRelayPairingURI unexpectedly rejected %s: %v", tc.ID, err)
					}
					if parsed.Name != tc.ExpectedHostName {
						t.Fatalf("Name = %q, want %q", parsed.Name, tc.ExpectedHostName)
					}
					if gotID := groupHostID(parsed.HostID()); gotID != tc.ExpectedIdentitySummary {
						t.Fatalf("identity = %q, want %q", gotID, tc.ExpectedIdentitySummary)
					}
					var gotTarget string
					if relays := parsed.RelayURLs(); len(relays) > 0 {
						gotTarget = relays[0]
					} else if len(parsed.LAN) > 0 {
						gotTarget = parsed.LAN[0]
					} else if len(parsed.VPN) > 0 {
						gotTarget = parsed.VPN[0]
					}
					if gotTarget != tc.ExpectedPrimaryTarget {
						t.Fatalf("primaryTarget = %q, want %q", gotTarget, tc.ExpectedPrimaryTarget)
					}
				} else {
					if err == nil {
						t.Fatalf("ParseRelayPairingURI unexpectedly accepted %s: %+v", tc.ID, parsed)
					}
					if _, compErr := ParsePairingURI(tc.URI); compErr == nil {
						t.Fatalf("ParsePairingURI unexpectedly accepted rejected relay case %s", tc.ID)
					}
				}

			case "companion":
				parsed, err := ParsePairingURI(tc.URI)
				if tc.ExpectValid {
					if err != nil {
						t.Fatalf("ParsePairingURI unexpectedly rejected %s: %v", tc.ID, err)
					}
					if parsed.Name != tc.ExpectedHostName {
						t.Fatalf("Name = %q, want %q", parsed.Name, tc.ExpectedHostName)
					}
					var gotID string
					if parsed.TLSFingerprint != "" {
						short, fpErr := ShortFingerprint(parsed.TLSFingerprint)
						if fpErr != nil {
							t.Fatalf("ShortFingerprint: %v", fpErr)
						}
						gotID = short
					} else if parsed.HostKey != "" {
						pub, kErr := relaytransport.ParseKey(parsed.HostKey)
						if kErr != nil {
							t.Fatalf("ParseKey: %v", kErr)
						}
						gotID = groupHostID(relaytransport.HostIDOf(pub))
					}
					if gotID != tc.ExpectedIdentitySummary {
						t.Fatalf("identity = %q, want %q", gotID, tc.ExpectedIdentitySummary)
					}
					if gotTarget := parsed.PrimaryURL(); gotTarget != tc.ExpectedPrimaryTarget {
						t.Fatalf("PrimaryURL = %q, want %q", gotTarget, tc.ExpectedPrimaryTarget)
					}
				} else {
					if err == nil {
						t.Fatalf("ParsePairingURI unexpectedly accepted %s: %+v", tc.ID, parsed)
					}
					if _, relErr := ParseRelayPairingURI(tc.URI); relErr == nil {
						t.Fatalf("ParseRelayPairingURI unexpectedly accepted rejected companion case %s", tc.ID)
					}
				}

			default:
				t.Fatalf("unknown corpus case kind %q", tc.Kind)
			}
		})
	}
}

func TestFormatAndParseLargeFourRelayPairingURIRoundTrip(t *testing.T) {
	t.Parallel()

	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	hostKey := makeKey(0xA0)
	pinA := relaytransport.ComputeSPKIPin([]byte("r2-four-relay-pin-primary"))
	pinB := relaytransport.ComputeSPKIPin([]byte("r2-four-relay-pin-backup"))

	relays := make([]RelayEndpoint, 4)
	for i := range relays {
		relays[i] = RelayEndpoint{
			ID:              "relay_region_" + string(rune('1'+i)),
			URL:             "wss://relay-east-" + string(rune('1'+i)) + ".linger.example.com:443/ws",
			Label:           "Linger Edge Relay Region " + string(rune('1'+i)) + " Primary Cluster",
			SPKIPins:        []string{pinA, pinB},
			StaticPublicKey: makeKey(byte(0x30 + i*17)),
		}
	}

	payload := RelayPairingPayload{
		Version:   1,
		Name:      "Four Relay Studio",
		HostKey:   hostKey,
		Invite:    "inv_four_relays_roundtrip",
		ExpiresAt: "2030-01-01T00:00:00Z",
		Relay:     relays[0].URL,
		Relays:    relays,
		LAN:       []string{"ws://192.168.1.55:48220", "ws://100.88.12.3:48220"},
		VPN:       []string{"ws://10.66.0.5:48220", "wss://vpn-gateway-alpha.corporate.example.net:48220/ws"},
	}

	uri, err := FormatRelayPairingURI(payload)
	if err != nil {
		t.Fatalf("FormatRelayPairingURI(4 relays): %v", err)
	}
	dParam := strings.TrimPrefix(uri, "lingerx://pair?d=")
	if len(dParam) <= 2048 {
		t.Fatalf("expected 4-relay d parameter > 2048 bytes to exercise cap, got %d bytes", len(dParam))
	}
	if len(uri) > MaxPairingURILength {
		t.Fatalf("formatted URI length = %d, exceeds MaxPairingURILength (%d)", len(uri), MaxPairingURILength)
	}

	parsed, err := ParseRelayPairingURI(uri)
	if err != nil {
		t.Fatalf("ParseRelayPairingURI(4 relays, len=%d, d=%d): %v", len(uri), len(dParam), err)
	}
	if parsed.Name != payload.Name || len(parsed.Relays) != 4 || len(parsed.RelayURLs()) != 4 {
		t.Fatalf("round-trip mismatch: name=%q relays=%d urls=%v", parsed.Name, len(parsed.Relays), parsed.RelayURLs())
	}
	if pins := parsed.RelaySPKIPins(); len(pins) != 4 {
		t.Fatalf("RelaySPKIPins count = %d, want 4", len(pins))
	}
	if keys := parsed.RelayStaticPublicKeys(); len(keys) != 4 {
		t.Fatalf("RelayStaticPublicKeys count = %d, want 4", len(keys))
	}

	// Oversized payloads that would exceed MaxPairingURILength must fail closed
	// in FormatRelayPairingURI so Format never emits a URI that Parse rejects.
	tooManyRelays := make([]RelayEndpoint, 16)
	for i := range tooManyRelays {
		tooManyRelays[i] = RelayEndpoint{
			ID:              "relay_oversized_" + string(rune('a'+i)),
			URL:             "wss://relay-oversized-" + string(rune('a'+i)) + ".linger.example.com:443/ws",
			Label:           "Oversized Cluster Region Entry",
			SPKIPins:        []string{pinA, pinB},
			StaticPublicKey: makeKey(byte(0x10 + i*7)),
		}
	}
	if oversizedURI, err := FormatRelayPairingURI(RelayPairingPayload{
		Version: 1,
		Name:    "Oversized Host",
		HostKey: hostKey,
		Invite:  "inv_too_large",
		Relays:  tooManyRelays,
	}); err == nil {
		t.Fatalf("expected FormatRelayPairingURI to reject oversized URI (got len=%d)", len(oversizedURI))
	}
}

func TestFormatRelayPairingURIRejectsUnparseableInviteAndVersion(t *testing.T) {
	t.Parallel()

	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(0x40 + i)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)

	basePayload := func() RelayPairingPayload {
		return RelayPairingPayload{
			Version: 1,
			Name:    "Studio Mac",
			HostKey: hostKey,
			Invite:  "inv_valid_01",
			Relay:   "wss://relay.example.com/ws",
		}
	}

	// Version 0 defaults to CompanionProtocolVersion (1) and round-trips cleanly.
	pZero := basePayload()
	pZero.Version = 0
	uriZero, err := FormatRelayPairingURI(pZero)
	if err != nil {
		t.Fatalf("FormatRelayPairingURI(Version=0) unexpected error: %v", err)
	}
	parsedZero, err := ParseRelayPairingURI(uriZero)
	if err != nil || parsedZero.Version != CompanionProtocolVersion {
		t.Fatalf("ParseRelayPairingURI(Version=0) = %+v, err=%v", parsedZero, err)
	}

	// Invite at exact 256-byte cap succeeds and round-trips cleanly.
	pMaxInvite := basePayload()
	pMaxInvite.Invite = strings.Repeat("a", 256)
	uriMaxInvite, err := FormatRelayPairingURI(pMaxInvite)
	if err != nil {
		t.Fatalf("FormatRelayPairingURI(256B invite) unexpected error: %v", err)
	}
	parsedMaxInvite, err := ParseRelayPairingURI(uriMaxInvite)
	if err != nil || parsedMaxInvite.Invite != pMaxInvite.Invite {
		t.Fatalf("ParseRelayPairingURI(256B invite) mismatch: len=%d err=%v", len(parsedMaxInvite.Invite), err)
	}

	// Unsupported versions and >256-byte invite must fail closed before emitting a URI.
	rejectCases := []struct {
		name   string
		mutate func(*RelayPairingPayload)
	}{
		{
			name: "version_2_rejected",
			mutate: func(p *RelayPairingPayload) {
				p.Version = 2
			},
		},
		{
			name: "version_negative_rejected",
			mutate: func(p *RelayPairingPayload) {
				p.Version = -1
			},
		},
		{
			name: "invite_257_bytes_rejected",
			mutate: func(p *RelayPairingPayload) {
				p.Invite = strings.Repeat("a", 257)
			},
		},
	}
	for _, tc := range rejectCases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			p := basePayload()
			tc.mutate(&p)
			if uri, err := FormatRelayPairingURI(p); err == nil {
				t.Fatalf("FormatRelayPairingURI(%s) unexpectedly succeeded with %q", tc.name, uri)
			}
		})
	}
}
