package relaytransport

import (
	"context"
	"slices"
	"testing"
	"time"
)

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
