package relaytransport

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestNormalizeRelayEndpointKeyCanonicalForms(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want string
	}{
		// Default ports omitted for matching schemes.
		{name: "wss explicit 443", raw: "wss://relay.example.com:443", want: "wss://relay.example.com"},
		{name: "wss explicit 443 with path", raw: "wss://relay.example.com:443/v1/connect/abc", want: "wss://relay.example.com"},
		{name: "https explicit 443", raw: "HTTPS://Relay.Example.COM:443/", want: "wss://relay.example.com"},
		{name: "wss leading-zero 0443", raw: "wss://relay.example.com:0443/v1", want: "wss://relay.example.com"},
		{name: "ws explicit 80", raw: "ws://relay.example.com:80", want: "ws://relay.example.com"},
		{name: "http explicit 80", raw: "HTTP://Relay.Example.COM:80/v1", want: "ws://relay.example.com"},
		{name: "ws leading-zero 080", raw: "ws://relay.example.com:0080", want: "ws://relay.example.com"},

		// Non-default ports strictly preserved (including cross-scheme 80/443).
		{name: "wss custom 8443", raw: "wss://relay.example.com:8443/", want: "wss://relay.example.com:8443"},
		{name: "wss leading-zero custom port", raw: "wss://relay.example.com:08443/", want: "wss://relay.example.com:8443"},
		{name: "wss non-default port 80", raw: "wss://relay.example.com:80", want: "wss://relay.example.com:80"},
		{name: "ws non-default port 443", raw: "ws://relay.example.com:443", want: "ws://relay.example.com:443"},
		{name: "https non-default port 80", raw: "https://relay.example.com:80/ws", want: "wss://relay.example.com:80"},
		{name: "http non-default port 443", raw: "http://relay.example.com:443/ws", want: "ws://relay.example.com:443"},

		// Trailing DNS root dot and empty-port colon.
		{name: "wss trailing root dot", raw: "wss://relay.example.com.", want: "wss://relay.example.com"},
		{name: "wss trailing root dot and 443", raw: "wss://RELAY.EXAMPLE.COM.:443/v1", want: "wss://relay.example.com"},
		{name: "wss trailing root dot and custom port", raw: "wss://relay.example.com.:8443", want: "wss://relay.example.com:8443"},
		{name: "wss empty port colon", raw: "wss://relay.example.com:", want: "wss://relay.example.com"},
		{name: "wss trailing dot with empty port colon", raw: "wss://relay.example.com.:/v1", want: "wss://relay.example.com"},
		{name: "double trailing dot not collapsed", raw: "wss://relay.example.com..", want: "wss://relay.example.com.."},
		{name: "bare root dot rejected", raw: "wss://./v1", want: ""},
		{name: "ipv4 trailing dot not collapsed into ipv4", raw: "wss://127.0.0.1.:443", want: "wss://127.0.0.1."},

		// IPv6 canonicalization, compression, zones, and IPv4-mapped IPv6.
		{name: "ipv6 expanded with default 443", raw: "wss://[2001:0db8:0000:0000::0001]:443/ws", want: "wss://[2001:db8::1]"},
		{name: "ipv6 uppercase bare", raw: "HTTPS://[2001:0DB8::1]", want: "wss://[2001:db8::1]"},
		{name: "ipv6 custom port", raw: "wss://[2001:0db8::0001]:8443", want: "wss://[2001:db8::1]:8443"},
		{name: "ipv6 empty port colon", raw: "wss://[::1]:", want: "wss://[::1]"},
		{name: "ipv6 loopback default ws port", raw: "ws://[0:0:0:0:0:0:0:1]:80", want: "ws://[::1]"},
		{name: "ipv6 zone id preserved and idempotent", raw: "wss://[FE80::0001%25eth0]:443", want: "wss://[fe80::1%25eth0]"},
		{name: "ipv4-mapped ipv6 hex form", raw: "wss://[::ffff:c000:0201]:443", want: "wss://[::ffff:192.0.2.1]"},
		{name: "ipv4-mapped ipv6 dotted form", raw: "wss://[::ffff:192.0.2.1]", want: "wss://[::ffff:192.0.2.1]"},

		// Empty, hostless, and malformed inputs rejected cleanly.
		{name: "empty", raw: "", want: ""},
		{name: "whitespace only", raw: "   ", want: ""},
		{name: "hostless wss path rejected", raw: "wss:///path", want: ""},
		{name: "hostless https rejected", raw: "https://", want: ""},
		{name: "hostless http path rejected", raw: "http:///v1/connect", want: ""},
		{name: "schemeless bare host rejected", raw: "relay.example.com", want: ""},
		{name: "port zero rejected", raw: "wss://relay.example.com:0", want: ""},
		{name: "port overflow rejected", raw: "wss://relay.example.com:65536", want: ""},
		{name: "non-numeric port rejected", raw: "wss://relay.example.com:abc", want: ""},
		{name: "missing hostname rejected", raw: "wss://:443", want: ""},
		{name: "scheme-relative rejected", raw: "//relay.example.com:443", want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeRelayEndpointKey(tc.raw)
			if got != tc.want {
				t.Fatalf("NormalizeRelayEndpointKey(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			// Every normalized key must be strictly idempotent.
			if again := NormalizeRelayEndpointKey(got); again != got {
				t.Fatalf("NormalizeRelayEndpointKey not idempotent: %q -> %q -> %q", tc.raw, got, again)
			}
		})
	}
}

func TestTransportPinAndStaticKeySymmetricLookupParity(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	relayStaticPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	canonicalStatic := EncodeKey(relayStaticPub)
	pin := ComputeSPKIPin([]byte("relay-leaf-spki-material"))

	equivalenceGroups := []struct {
		name     string
		variants []string
		distinct []string
	}{
		{
			name: "wss_domain_default_port_and_root_dot",
			variants: []string{
				"wss://relay.example.com",
				"wss://relay.example.com:443",
				"wss://relay.example.com:0443/v1/connect/host",
				"wss://relay.example.com.",
				"wss://RELAY.EXAMPLE.COM.:443/",
				"https://relay.example.com:443/v1",
				"https://relay.example.com.",
				"wss://relay.example.com:",
			},
			distinct: []string{
				"wss://relay.example.com:8443",
				"wss://relay.example.com:80",
				"ws://relay.example.com",
				"ws://relay.example.com:443",
			},
		},
		{
			name: "ws_domain_default_port",
			variants: []string{
				"ws://relay.example.com",
				"ws://relay.example.com:80",
				"ws://relay.example.com:080/ws",
				"http://RELAY.EXAMPLE.COM.:80/",
				"ws://relay.example.com:",
			},
			distinct: []string{
				"ws://relay.example.com:443",
				"wss://relay.example.com",
				"wss://relay.example.com:80",
			},
		},
		{
			name: "wss_ipv6_canonical_and_default_port",
			variants: []string{
				"wss://[2001:db8::1]",
				"wss://[2001:0db8::0001]:443",
				"https://[2001:0DB8:0:0::1]:0443/v1",
				"wss://[2001:db8::1]:",
			},
			distinct: []string{
				"wss://[2001:db8::1]:8443",
				"wss://[2001:db8::1]:80",
				"ws://[2001:db8::1]:443",
			},
		},
	}

	for _, group := range equivalenceGroups {
		t.Run(group.name, func(t *testing.T) {
			// Test both directions: register each variant (bare OR decorated) and query all variants.
			for _, regURL := range group.variants {
				tr, err := NewTransport(TransportConfig{
					HostPublicKey:         hostKey.Public,
					PhoneKey:              phoneKey,
					RelaySPKIPins:         map[string][]string{regURL: {pin}},
					RelayStaticPublicKeys: map[string]string{regURL: canonicalStatic},
				})
				if err != nil {
					t.Fatalf("NewTransport(reg=%q): %v", regURL, err)
				}

				for _, dialURL := range group.variants {
					if gotPins := tr.SPKIPinsFor(dialURL); !slices.Equal(gotPins, []string{pin}) {
						_ = tr.Close()
						t.Fatalf("reg=%q dial=%q: SPKIPinsFor = %v, want [%s]", regURL, dialURL, gotPins, pin)
					}
					if gotKey := tr.StaticPublicKeyFor(dialURL); gotKey != canonicalStatic {
						_ = tr.Close()
						t.Fatalf("reg=%q dial=%q: StaticPublicKeyFor = %q, want %q", regURL, dialURL, gotKey, canonicalStatic)
					}
				}
				for _, otherURL := range group.distinct {
					if gotPins := tr.SPKIPinsFor(otherURL); len(gotPins) != 0 {
						_ = tr.Close()
						t.Fatalf("reg=%q distinct=%q: unexpectedly matched SPKI pins %v", regURL, otherURL, gotPins)
					}
					if gotKey := tr.StaticPublicKeyFor(otherURL); gotKey != "" {
						_ = tr.Close()
						t.Fatalf("reg=%q distinct=%q: unexpectedly matched static key %q", regURL, otherURL, gotKey)
					}
				}
				_ = tr.Close()
			}
		})
	}
}

func TestTransportDialEnforcesPinsAcrossEquivalentEndpointSpellings(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	gw := &mockGatewayServer{key: hostKey, handler: mux}
	srv := gw.startTLS(t, nil)
	parsedSrv, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port := parsedSrv.Port()
	goodPin := ComputeSPKIPin(srv.Certificate().RawSubjectPublicKeyInfo)
	wrongPin := ComputeSPKIPin([]byte("mismatched-relay-spki-pin"))

	// Register a mismatched pin using a leading-zero port + uppercase https scheme,
	// then dial using bare wss://127.0.0.1:<port> — must STILL enforce pin and fail closed.
	regEquivalent := "HTTPS://127.0.0.1:0" + port + "/v1/connect"
	dialCanonical := "wss://127.0.0.1:" + port

	trFail, err := NewTransport(TransportConfig{
		HostPublicKey:     hostKey.Public,
		PhoneKey:          phoneKey,
		RelayEndpoints:    []string{dialCanonical},
		RelaySPKIPins:     map[string][]string{regEquivalent: {wrongPin}},
		PreferredRoute:    RouteRelay,
		DialTimeout:       2 * time.Second,
		KeepaliveInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewTransport: %v", err)
	}
	defer func() { _ = trFail.Close() }()

	if _, err := trFail.EnsureConnected(context.Background()); !errors.Is(err, ErrSPKIPinMismatch) {
		t.Fatalf("EnsureConnected with mismatched pin under equivalent URL = %v, want ErrSPKIPinMismatch", err)
	}

	// Updating pin under canonical spelling allows dialing the equivalent variant and reports SPKIPinned.
	if err := trFail.SetRelaySPKIPins(dialCanonical, []string{goodPin}); err != nil {
		t.Fatalf("SetRelaySPKIPins: %v", err)
	}
	sess, err := trFail.EnsureConnected(context.Background())
	if err != nil {
		t.Fatalf("EnsureConnected after matching pin: %v", err)
	}
	defer func() { _ = sess.Close() }()
	diag := trFail.Diagnostics()
	if !diag.SPKIPinned || diag.SPKIPinCount != 1 {
		t.Fatalf("expected SPKIPinned diagnostics, got %+v", diag)
	}

	// Reverse direction: register good pin under bare spelling and verify lookup under leading-zero variant.
	if got := trFail.SPKIPinsFor(strings.ToUpper(regEquivalent)); !slices.Equal(got, []string{goodPin}) {
		t.Fatalf("SPKIPinsFor(%q) = %v, want [%s]", regEquivalent, got, goodPin)
	}
}

func TestTransportDeterministicAliasConflictRejectionAndDeduplication(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pinA := ComputeSPKIPin([]byte("relay-spki-pin-a"))
	pinB := ComputeSPKIPin([]byte("relay-spki-pin-b"))

	staticPubA, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	staticPubB, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keyA := EncodeKey(staticPubA)
	keyB := EncodeKey(staticPubB)

	// 64 repeated trials eliminate map iteration nondeterminism.
	const trials = 64

	t.Run("identical_aliases_deduplicate_cleanly", func(t *testing.T) {
		for i := 0; i < trials; i++ {
			tr, err := NewTransport(TransportConfig{
				HostPublicKey: hostKey.Public,
				PhoneKey:      phoneKey,
				RelaySPKIPins: map[string][]string{
					"wss://relay.example.com":         {pinA, pinB},
					"wss://relay.example.com:443":     {"sha256//" + pinB, pinA},
					"https://RELAY.EXAMPLE.COM.:443/": {pinA, pinB},
				},
				RelayStaticPublicKeys: map[string]string{
					"wss://relay.example.com":     keyA,
					"wss://relay.example.com:443": keyA,
					"wss://relay.example.com.":    keyA,
				},
			})
			if err != nil {
				t.Fatalf("trial %d: identical aliases rejected unexpectedly: %v", i, err)
			}
			if got := tr.StaticPublicKeyFor("wss://relay.example.com"); got != keyA {
				_ = tr.Close()
				t.Fatalf("trial %d: StaticPublicKeyFor = %q, want %q", i, got, keyA)
			}
			if gotPins := tr.SPKIPinsFor("wss://relay.example.com:443"); len(gotPins) != 2 {
				_ = tr.Close()
				t.Fatalf("trial %d: SPKIPinsFor = %v, want 2 pins", i, gotPins)
			}
			_ = tr.Close()
		}
	})

	t.Run("conflicting_spki_pins_fail_closed_deterministically", func(t *testing.T) {
		for i := 0; i < trials; i++ {
			tr, err := NewTransport(TransportConfig{
				HostPublicKey: hostKey.Public,
				PhoneKey:      phoneKey,
				RelaySPKIPins: map[string][]string{
					"wss://relay.example.com":     {pinA},
					"wss://relay.example.com:443": {pinB},
				},
			})
			if tr != nil {
				_ = tr.Close()
			}
			if !errors.Is(err, ErrConflictingRelaySPKIPins) {
				t.Fatalf("trial %d: NewTransport err = %v, want ErrConflictingRelaySPKIPins", i, err)
			}
		}
	})

	t.Run("conflicting_static_keys_fail_closed_deterministically", func(t *testing.T) {
		for i := 0; i < trials; i++ {
			tr, err := NewTransport(TransportConfig{
				HostPublicKey: hostKey.Public,
				PhoneKey:      phoneKey,
				RelayStaticPublicKeys: map[string]string{
					"wss://relay.example.com":     keyA,
					"https://relay.example.com./": keyB,
				},
			})
			if tr != nil {
				_ = tr.Close()
			}
			if !errors.Is(err, ErrConflictingRelayStaticKey) {
				t.Fatalf("trial %d: NewTransport err = %v, want ErrConflictingRelayStaticKey", i, err)
			}
		}
	})

	t.Run("hostless_inputs_rejected_by_setters", func(t *testing.T) {
		tr, err := NewTransport(TransportConfig{
			HostPublicKey: hostKey.Public,
			PhoneKey:      phoneKey,
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer func() { _ = tr.Close() }()

		for _, hostless := range []string{"wss:///path", "https://", "http:///v1", ""} {
			if err := tr.SetRelaySPKIPins(hostless, []string{pinA}); err == nil {
				t.Fatalf("SetRelaySPKIPins(%q) succeeded, want error", hostless)
			}
			if err := tr.SetRelayStaticPublicKey(hostless, keyA); err == nil {
				t.Fatalf("SetRelayStaticPublicKey(%q) succeeded, want error", hostless)
			}
		}
	})
}

func TestExtractRelaySecurityBatchAndMergeStaticPublicKeys(t *testing.T) {
	t.Parallel()

	pinA := ComputeSPKIPin([]byte("batch-spki-A"))
	pinB := ComputeSPKIPin([]byte("batch-spki-B"))
	pubA, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubC, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keyA := EncodeKey(pubA)
	keyB := EncodeKey(pubB)
	keyC := EncodeKey(pubC)

	t.Run("identical_aliases_deduplicate_cleanly", func(t *testing.T) {
		pins, keys, err := ExtractRelaySecurityBatch([]RelayEndpoint{
			{URL: "wss://relay.example.com", SPKIPins: []string{pinA, pinB}, StaticPublicKey: keyA},
			{URL: "https://RELAY.EXAMPLE.COM.:443/", SPKIPins: []string{"sha256//" + pinB, pinA}, StaticPublicKey: keyA},
		})
		if err != nil {
			t.Fatalf("ExtractRelaySecurityBatch identical aliases: %v", err)
		}
		if len(pins) != 1 || !slices.Equal(pins["wss://relay.example.com"], []string{pinA, pinB}) {
			t.Fatalf("pins = %v", pins)
		}
		if len(keys) != 1 || keys["wss://relay.example.com"] != keyA {
			t.Fatalf("keys = %v", keys)
		}
	})

	t.Run("conflicting_pins_and_keys_fail_closed_in_both_orders", func(t *testing.T) {
		pinOrders := [][]RelayEndpoint{
			{
				{URL: "wss://relay.example.com", SPKIPins: []string{pinA}},
				{URL: "wss://relay.example.com:443", SPKIPins: []string{pinB}},
			},
			{
				{URL: "wss://relay.example.com:443", SPKIPins: []string{pinB}},
				{URL: "wss://relay.example.com", SPKIPins: []string{pinA}},
			},
		}
		for i, batch := range pinOrders {
			pins, keys, err := ExtractRelaySecurityBatch(batch)
			if !errors.Is(err, ErrConflictingRelaySPKIPins) || pins != nil || keys != nil {
				t.Fatalf("pin order %d: got pins=%v keys=%v err=%v, want nil, nil, ErrConflictingRelaySPKIPins", i, pins, keys, err)
			}
		}

		keyOrders := [][]RelayEndpoint{
			{
				{URL: "wss://relay.example.com", StaticPublicKey: keyA},
				{URL: "wss://relay.example.com:443", StaticPublicKey: keyB},
			},
			{
				{URL: "wss://relay.example.com:443", StaticPublicKey: keyB},
				{URL: "wss://relay.example.com", StaticPublicKey: keyA},
			},
		}
		for i, batch := range keyOrders {
			pins, keys, err := ExtractRelaySecurityBatch(batch)
			if !errors.Is(err, ErrConflictingRelayStaticKey) || pins != nil || keys != nil {
				t.Fatalf("key order %d: got pins=%v keys=%v err=%v, want nil, nil, ErrConflictingRelayStaticKey", i, pins, keys, err)
			}

			existing := map[string]string{"wss://relay.example.com": keyC}
			got := MergeRelayStaticPublicKeys(existing, batch)
			if got["wss://relay.example.com"] != keyC || len(got) != 1 {
				t.Fatalf("key order %d: MergeRelayStaticPublicKeys mutated dst on conflict: %v", i, got)
			}
		}
	})

	t.Run("merge_rotates_cleanly_on_consistent_batch_and_replaces_stale_alias", func(t *testing.T) {
		dst := map[string]string{"wss://relay.example.com:443": keyA}
		got := MergeRelayStaticPublicKeys(dst, []RelayEndpoint{
			{URL: "https://relay.example.com./", StaticPublicKey: keyB},
		})
		if len(got) != 1 || got["wss://relay.example.com"] != keyB {
			t.Fatalf("MergeRelayStaticPublicKeys rotation = %v, want single canonical key %q", got, keyB)
		}
	})

	t.Run("merge_fails_closed_when_identical_static_key_has_conflicting_spki_pins", func(t *testing.T) {
		orders := [][]RelayEndpoint{
			{
				{URL: "wss://relay.example.com", StaticPublicKey: keyB, SPKIPins: []string{pinA}},
				{URL: "wss://relay.example.com:443", StaticPublicKey: keyB, SPKIPins: []string{pinB}},
			},
			{
				{URL: "wss://relay.example.com:443", StaticPublicKey: keyB, SPKIPins: []string{pinB}},
				{URL: "wss://relay.example.com", StaticPublicKey: keyB, SPKIPins: []string{pinA}},
			},
		}
		for i, batch := range orders {
			existing := map[string]string{"wss://relay.example.com": keyC}
			got := MergeRelayStaticPublicKeys(existing, batch)
			if len(got) != 1 || got["wss://relay.example.com"] != keyC {
				t.Fatalf("order %d: MergeRelayStaticPublicKeys mutated dst despite conflicting SPKI pins: %v", i, got)
			}
		}
	})
}
