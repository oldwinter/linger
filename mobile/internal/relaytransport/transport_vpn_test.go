package relaytransport

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"testing"
	"time"
)

type noopTestWire struct{}

func (noopTestWire) Read(context.Context) ([]byte, error) { return nil, ErrSessionClosed }
func (noopTestWire) Write(context.Context, []byte) error  { return ErrSessionClosed }
func (noopTestWire) Close(int, string)                    {}

func TestTransportVPNRouteOrderingPoliciesAndAirplaneMode(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	tr, err := NewTransport(TransportConfig{
		HostPublicKey:      hostKey.Public,
		PhoneKey:           phoneKey,
		LANEndpoints:       []string{"ws://192.168.1.42:39081"},
		TailscaleEndpoints: []string{"ws://100.88.1.2:39081"},
		VPNEndpoints: []string{
			"ws://10.126.126.2:39081",
			"ws://10.200.0.2:39081",
			"ws://192.168.1.42:39081", // duplicate of LAN must be filtered from VPN
			"ws://100.88.9.9:39081",   // Tailscale CGNAT routed to tailscale tier
		},
		RelayEndpoints: []string{"wss://relay.example.test"},
		PreferredRoute: RouteAuto,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr.Close() }()

	checkCandidates := func(pref string, want []CandidateEndpoint) {
		t.Helper()
		tr.SetPreferredRoute(pref)
		got := tr.Candidates()
		if !slices.Equal(got, want) {
			t.Errorf("PreferredRoute=%q Candidates() = %+v, want %+v", pref, got, want)
		}
	}

	checkCandidates(RouteAuto, []CandidateEndpoint{
		{Tier: RouteLAN, URL: "ws://192.168.1.42:39081"},
		{Tier: RouteTailscale, URL: "ws://100.88.1.2:39081"},
		{Tier: RouteTailscale, URL: "ws://100.88.9.9:39081"},
		{Tier: RouteVPN, URL: "ws://10.126.126.2:39081"},
		{Tier: RouteVPN, URL: "ws://10.200.0.2:39081"},
		{Tier: RouteRelay, URL: "wss://relay.example.test"},
	})

	checkCandidates(RouteVPN, []CandidateEndpoint{
		{Tier: RouteVPN, URL: "ws://10.126.126.2:39081"},
		{Tier: RouteVPN, URL: "ws://10.200.0.2:39081"},
	})

	checkCandidates(RouteVirtualLANOnly, []CandidateEndpoint{
		{Tier: RouteTailscale, URL: "ws://100.88.1.2:39081"},
		{Tier: RouteTailscale, URL: "ws://100.88.9.9:39081"},
		{Tier: RouteVPN, URL: "ws://10.126.126.2:39081"},
		{Tier: RouteVPN, URL: "ws://10.200.0.2:39081"},
	})

	checkCandidates(RouteSkipVirtualLAN, []CandidateEndpoint{
		{Tier: RouteLAN, URL: "ws://192.168.1.42:39081"},
		{Tier: RouteRelay, URL: "wss://relay.example.test"},
	})

	checkCandidates(RouteRelay, []CandidateEndpoint{
		{Tier: RouteRelay, URL: "wss://relay.example.test"},
	})

	if routeTierRank(RouteLAN) >= routeTierRank(RouteTailscale) ||
		routeTierRank(RouteTailscale) >= routeTierRank(RouteVPN) ||
		routeTierRank(RouteVPN) >= routeTierRank(RouteRelay) {
		t.Fatalf("unexpected routeTierRank order: lan=%d ts=%d vpn=%d relay=%d",
			routeTierRank(RouteLAN), routeTierRank(RouteTailscale), routeTierRank(RouteVPN), routeTierRank(RouteRelay))
	}

	// Airplane mode / zero interfaces: empty non-nil candidate slice, zero panics,
	// immediate error without infinite retry loops.
	emptyTr, err := NewTransport(TransportConfig{
		HostPublicKey: hostKey.Public,
		PhoneKey:      phoneKey,
		DialTimeout:   200 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = emptyTr.Close() }()

	if cands := emptyTr.Candidates(); cands == nil || len(cands) != 0 {
		t.Fatalf("empty transport Candidates() = %#v, want non-nil empty slice", cands)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	start := time.Now()
	if _, err := emptyTr.EnsureConnected(ctx); err == nil {
		t.Fatal("expected EnsureConnected to fail cleanly when no endpoints exist")
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatalf("EnsureConnected took too long with zero endpoints: %v", time.Since(start))
	}
}

func TestIsTailscaleEndpointURLExactMatching(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		url  string
		want bool
	}{
		{"ws://100.64.0.1:39081", true},
		{"ws://100.127.255.254:39081", true},
		{"ws://mac-mini.tail1234.ts.net:39081", true},
		{"ws://[fd7a:115c:a1e0::1]:39081", true},
		{"ws://100.1.1.1:39081", false},
		{"ws://100.63.255.255:39081", false},
		{"ws://100.128.0.1:39081", false},
		{"ws://100.64.foo.bar:39081", false},
		{"ws://192.168.1.10:39081/path/.ts.net", false},
		{"ws://10.126.126.2:39081?next=mac.tail123.ts.net", false},
		{"ws://evil.ts.net:39081", false},
	} {
		if got := IsTailscaleEndpointURL(tc.url); got != tc.want {
			t.Errorf("IsTailscaleEndpointURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestTransportWelcomeClearsVPNOnExplicitEmptySliceAndPreservesOnOmitted(t *testing.T) {
	t.Parallel()

	hostKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	tr, err := NewTransport(TransportConfig{
		HostPublicKey:  hostKey.Public,
		PhoneKey:       phoneKey,
		LANEndpoints:   []string{"ws://192.168.1.42:39081"},
		VPNEndpoints:   []string{"ws://10.126.126.2:39081"},
		RelayEndpoints: []string{"wss://relay.example.test"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tr.Close() }()

	newOpenSession := func(w WelcomePayload) *Session {
		closedCh := make(chan struct{})
		var closeOnce sync.Once
		sCtx, sCancel := context.WithCancelCause(context.Background())
		return &Session{
			wire:   noopTestWire{},
			ctx:    sCtx,
			closed: closedCh,
			cancel: func(cause error) {
				sCancel(cause)
				closeOnce.Do(func() { close(closedCh) })
			},
			welcome: w,
		}
	}

	// Legacy server omits "vpn" -> JSON unmarshals VPN as nil -> existing VPNEndpoints preserved.
	var legacyWelcome WelcomePayload
	if err := json.Unmarshal([]byte(`{"type":"welcome","lan":["ws://192.168.1.42:39081"],"relays":[{"id":"r1","url":"wss://relay.example.test","label":"Relay"}]}`), &legacyWelcome); err != nil {
		t.Fatal(err)
	}
	if legacyWelcome.VPN != nil {
		t.Fatalf("legacy welcome without vpn key unmarshaled VPN = %#v, want nil", legacyWelcome.VPN)
	}
	legacySess := newOpenSession(legacyWelcome)
	if !tr.installSessionWithReason(legacySess, RouteLAN, "ws://192.168.1.42:39081", "resume", false) {
		t.Fatal("installSession legacy failed")
	}
	tr.SetPreferredRoute(RouteVPN)
	if cands := tr.Candidates(); len(cands) != 1 || cands[0].URL != "ws://10.126.126.2:39081" {
		t.Fatalf("legacy welcome should preserve vpn endpoints, got %+v", cands)
	}

	// New server sends explicit empty "vpn": [] -> clears stale VPNEndpoints.
	var clearedWelcome WelcomePayload
	if err := json.Unmarshal([]byte(`{"type":"welcome","lan":["ws://192.168.1.42:39081"],"vpn":[],"relays":[{"id":"r1","url":"wss://relay.example.test","label":"Relay"}]}`), &clearedWelcome); err != nil {
		t.Fatal(err)
	}
	if clearedWelcome.VPN == nil || len(clearedWelcome.VPN) != 0 {
		t.Fatalf("cleared welcome unmarshaled VPN = %#v, want non-nil empty slice", clearedWelcome.VPN)
	}
	clearedSess := newOpenSession(clearedWelcome)
	if !tr.installSessionWithReason(clearedSess, RouteLAN, "ws://192.168.1.42:39081", "resume", false) {
		t.Fatal("installSession cleared failed")
	}
	if cands := tr.Candidates(); len(cands) != 0 {
		t.Fatalf("explicit empty welcome.VPN should clear stale vpn endpoints, got %+v", cands)
	}
}
