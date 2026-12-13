package netaddr

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func TestEnterprisePolicyStrictAirgap(t *testing.T) {
	compiled, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode: EnterpriseNetworkStrictAirgap,
		RegisteredPrivateEndpoints: []string{
			"192.168.10.50",        // Mac Studio inference node (any port)
			"10.20.0.10:11434",     // Port-pinned inference node
			"macstudio.corp.local", // Registered LAN inference hostname
			"oidc.corp.local",      // Internal OIDC IdP
			"fd00:1234::50",        // Internal ULA IPv6 node
		},
		AllowedDomains:     []string{"api.openai.com"}, // Must be ignored in strict_airgap
		AllowPublicDomains: true,                       // Must be ignored in strict_airgap
	})
	if err != nil {
		t.Fatalf("CompileEnterpriseEgressPolicy: %v", err)
	}

	// Loopback is allowed by default.
	for _, host := range []string{"127.0.0.1", "::1", "localhost", "api.localhost"} {
		if err := compiled.CheckHost(host); err != nil {
			t.Errorf("strict_airgap should allow loopback host %q, got %v", host, err)
		}
	}

	// Registered Mac Studio inference pool nodes and internal OIDC IdP are allowed.
	for _, host := range []string{"192.168.10.50", "macstudio.corp.local", "OIDC.CORP.LOCAL.", "fd00:1234::50"} {
		if err := compiled.CheckHost(host); err != nil {
			t.Errorf("strict_airgap should allow registered internal node %q, got %v", host, err)
		}
	}

	// Port-pinned registered node allows only its pinned port.
	if err := compiled.CheckHostPort("10.20.0.10", "11434"); err != nil {
		t.Errorf("strict_airgap should allow port-pinned node on 11434, got %v", err)
	}
	if err := compiled.CheckHostPort("10.20.0.10", "22"); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("strict_airgap must reject wrong port on pinned node, got %v", err)
	}

	// 100% of public IPs, public domains, cloud IMDS, link-local, and unregistered LAN nodes are blocked.
	blockedCases := []struct {
		target string
		wantIs error
	}{
		{"8.8.8.8", ErrEnterpriseEgressBlocked},
		{"1.1.1.1", ErrEnterpriseEgressBlocked},
		{"93.184.216.34", ErrEnterpriseEgressBlocked},
		{"2606:4700:4700::1111", ErrEnterpriseEgressBlocked},
		{"api.openai.com", ErrEnterpriseEgressBlocked},
		{"example.com", ErrEnterpriseEgressBlocked},
		{"192.168.99.99", ErrEnterpriseEgressBlocked}, // Unregistered private IP
		{"10.0.0.99", ErrEnterpriseEgressBlocked},     // Unregistered private IP
		{"unknown.corp.local", ErrEnterpriseEgressBlocked},
		{"169.254.169.254", ErrDisallowedIP}, // Cloud IMDS
		{"169.254.0.1", ErrDisallowedIP},     // IPv4 link-local
		{"fe80::1", ErrDisallowedIP},         // IPv6 link-local
		{"fe80::1%en0", ErrZonedIP},          // Zoned IPv6 link-local
		{"100.100.100.200", ErrDisallowedIP}, // Alibaba IMDS
		{"fd00:ec2::254", ErrDisallowedIP},   // AWS IPv6 IMDS
		{"metadata.google.internal", ErrMetadataHost},
		{"instance-data.ec2.internal", ErrMetadataHost},
		{"0x7f000001", ErrNonCanonicalIP},
		{"2852039166", ErrNonCanonicalIP}, // 169.254.169.254 decimal
	}
	for _, tc := range blockedCases {
		err := compiled.CheckHost(tc.target)
		if !errors.Is(err, tc.wantIs) {
			t.Errorf("strict_airgap CheckHost(%q) = %v, want %v", tc.target, err, tc.wantIs)
		}
	}

	// Resolved DNS for registered OIDC IdP & Mac Studio must strictly be private IPs.
	allowed, err := compiled.FilterResolvedAddrs("oidc.corp.local", []netip.Addr{
		netip.MustParseAddr("10.20.1.5"),
	})
	if err != nil || len(allowed) != 1 || allowed[0] != netip.MustParseAddr("10.20.1.5") {
		t.Fatalf("FilterResolvedAddrs(oidc.corp.local, private) = (%v, %v), want [10.20.1.5]", allowed, err)
	}

	// Dual-stack mDNS host with fe80::1 + private IPv4 filters out fe80::1 and retains private IPv4.
	allowed, err = compiled.FilterResolvedAddrs("macstudio.corp.local", []netip.Addr{
		netip.MustParseAddr("fe80::1%en0"),
		netip.MustParseAddr("192.168.10.50"),
	})
	if err != nil || len(allowed) != 1 || allowed[0] != netip.MustParseAddr("192.168.10.50") {
		t.Fatalf("FilterResolvedAddrs(dual-stack mDNS) = (%v, %v), want [192.168.10.50]", allowed, err)
	}

	// DNS rebinding to cloud IMDS or public IP must fail closed even when mixed with a private IP.
	if _, err := compiled.FilterResolvedAddrs("oidc.corp.local", []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("10.20.1.5"),
	}); !errors.Is(err, ErrDisallowedIP) {
		t.Errorf("DNS rebinding to IMDS must fail closed with ErrDisallowedIP, got %v", err)
	}
	if _, err := compiled.FilterResolvedAddrs("oidc.corp.local", []netip.Addr{
		netip.MustParseAddr("8.8.8.8"),
		netip.MustParseAddr("10.20.1.5"),
	}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("DNS rebinding to public IP must fail closed with ErrEnterpriseEgressBlocked, got %v", err)
	}
	if _, err := compiled.FilterResolvedAddrs("oidc.corp.local", []netip.Addr{
		netip.MustParseAddr("fe80::1"),
	}); !errors.Is(err, ErrDisallowedIP) {
		t.Errorf("link-local-only DNS resolution must fail with ErrDisallowedIP, got %v", err)
	}
}

func TestEnterprisePolicyLANAllowlist(t *testing.T) {
	compiled, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode: EnterpriseNetworkLANAllowlist,
		AllowedDomains: []string{
			"idp.corp.local",
			"*.inference.corp.local",
		},
		AllowedPrivateCIDRs: []string{
			"192.168.10.0/24",
			"10.20.0.0/16",
			"100.64.0.0/10", // CGNAT/Tailscale (must still block 100.100.100.200!)
			"fc00::/7",      // ULA IPv6 (must still block fd00:ec2::254!)
		},
	})
	if err != nil {
		t.Fatalf("CompileEnterpriseEgressPolicy: %v", err)
	}

	// Allowed exact domains, wildcard subdomains, private CIDRs, and loopback.
	for _, host := range []string{
		"127.0.0.1",
		"::1",
		"localhost",
		"192.168.10.50",
		"10.20.1.5",
		"100.64.1.10",
		"fd12:3456::1",
		"idp.corp.local",
		"macstudio.inference.corp.local",
		"gpu-01.us.inference.corp.local",
	} {
		if err := compiled.CheckHost(host); err != nil {
			t.Errorf("lan_allowlist should allow %q, got %v", host, err)
		}
	}

	// Blocked unauthorized hosts, bare wildcard base, spoofed suffix, public IPs, and cloud IMDS.
	for _, host := range []string{
		"inference.corp.local",     // Wildcard *.inference.corp.local does not match apex
		"evilinference.corp.local", // Suffix spoofing
		"api.openai.com",           // Unauthorized public domain
		"8.8.8.8",                  // Public IP
		"172.16.0.1",               // Private IP outside AllowedPrivateCIDRs
		"169.254.169.254",          // Cloud IMDS
		"169.254.12.34",            // Link-local IPv4
		"fe80::1",                  // Link-local IPv6
		"100.100.100.200",          // Alibaba IMDS inside 100.64.0.0/10 MUST remain blocked
		"fd00:ec2::254",            // AWS IPv6 IMDS inside fc00::/7 MUST remain blocked
		"metadata.google.internal", // Cloud metadata hostname
	} {
		if err := compiled.CheckHost(host); err == nil {
			t.Errorf("lan_allowlist must block %q, got nil", host)
		}
	}

	// By default lan_allowlist blocks public IP resolution even for an allowlisted domain.
	if _, err := compiled.FilterResolvedAddrs("idp.corp.local", []netip.Addr{
		netip.MustParseAddr("93.184.216.34"),
	}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("default lan_allowlist must block public IP for allowlisted domain, got %v", err)
	}

	// When AllowPublicDomains is explicitly enabled in lan_allowlist, an allowlisted domain
	// may resolve to a public IP while unauthorized domains and IMDS remain blocked.
	optIn, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode:               EnterpriseNetworkLANAllowlist,
		AllowedDomains:     []string{"sso.example.com"},
		AllowPublicDomains: true,
	})
	if err != nil {
		t.Fatalf("CompileEnterpriseEgressPolicy optIn: %v", err)
	}
	if addrs, err := optIn.FilterResolvedAddrs("sso.example.com", []netip.Addr{
		netip.MustParseAddr("93.184.216.34"),
	}); err != nil || len(addrs) != 1 {
		t.Errorf("opt-in AllowPublicDomains should allow sso.example.com public IP, got (%v, %v)", addrs, err)
	}
	if _, err := optIn.FilterResolvedAddrs("sso.example.com", []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
	}); !errors.Is(err, ErrDisallowedIP) {
		t.Errorf("opt-in AllowPublicDomains must still block 169.254.169.254, got %v", err)
	}
	if err := optIn.CheckHost("evil.example.com"); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("opt-in AllowPublicDomains must still block unauthorized domains, got %v", err)
	}
}

func TestEnterprisePolicyCompileRejectsUnsafeConfig(t *testing.T) {
	badPolicies := []struct {
		name   string
		policy EnterpriseEgressPolicy
	}{
		{
			name:   "empty mode",
			policy: EnterpriseEgressPolicy{},
		},
		{
			name:   "unknown mode",
			policy: EnterpriseEgressPolicy{Mode: "open_internet"},
		},
		{
			name: "registered cloud IMDS IP",
			policy: EnterpriseEgressPolicy{
				Mode:                       EnterpriseNetworkStrictAirgap,
				RegisteredPrivateEndpoints: []string{"169.254.169.254"},
			},
		},
		{
			name: "registered link-local IPv6",
			policy: EnterpriseEgressPolicy{
				Mode:                       EnterpriseNetworkStrictAirgap,
				RegisteredPrivateEndpoints: []string{"fe80::1"},
			},
		},
		{
			name: "registered public IP",
			policy: EnterpriseEgressPolicy{
				Mode:                       EnterpriseNetworkStrictAirgap,
				RegisteredPrivateEndpoints: []string{"8.8.8.8"},
			},
		},
		{
			name: "registered metadata hostname",
			policy: EnterpriseEgressPolicy{
				Mode:                       EnterpriseNetworkStrictAirgap,
				RegisteredPrivateEndpoints: []string{"metadata.google.internal"},
			},
		},
		{
			name: "CIDR 169.254.0.0/16 link-local/IMDS",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"169.254.0.0/16"},
			},
		},
		{
			name: "CIDR fe80::/10 link-local IPv6",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"fe80::/10"},
			},
		},
		{
			name: "CIDR 0.0.0.0/0 wildcard",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"0.0.0.0/0"},
			},
		},
		{
			name: "CIDR public range 8.8.8.0/24",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"8.8.8.0/24"},
			},
		},
		{
			name: "CIDR Alibaba IMDS /32",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"100.100.100.200/32"},
			},
		},
		{
			name: "CIDR AWS IPv6 IMDS /128",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"fd00:ec2::254/128"},
			},
		},
		{
			name: "CIDR overbroad 10.0.0.0/7",
			policy: EnterpriseEgressPolicy{
				Mode:                EnterpriseNetworkLANAllowlist,
				AllowedPrivateCIDRs: []string{"10.0.0.0/7"},
			},
		},
		{
			name: "wildcard bare star",
			policy: EnterpriseEgressPolicy{
				Mode:           EnterpriseNetworkLANAllowlist,
				AllowedDomains: []string{"*"},
			},
		},
		{
			name: "wildcard single-label *.local",
			policy: EnterpriseEgressPolicy{
				Mode:           EnterpriseNetworkLANAllowlist,
				AllowedDomains: []string{"*.local"},
			},
		},
		{
			name: "domain metadata.google.internal",
			policy: EnterpriseEgressPolicy{
				Mode:           EnterpriseNetworkLANAllowlist,
				AllowedDomains: []string{"metadata.google.internal"},
			},
		},
	}

	for _, tc := range badPolicies {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := CompileEnterpriseEgressPolicy(tc.policy); !errors.Is(err, ErrInvalidEnterprisePolicy) {
				t.Fatalf("CompileEnterpriseEgressPolicy(%s) = %v, want ErrInvalidEnterprisePolicy", tc.name, err)
			}
		})
	}
}

func TestEnterpriseHTTPClientEndToEndDialGuard(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:9999")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9999")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "http://8.8.8.8/", http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()

	// Resolve "macstudio.corp.local" to the local test server's loopback IP to
	// exercise hostname matching, DNS filtering, and socket Control hook end-to-end.
	srvAddr := srv.Listener.Addr().String()
	ap := netip.MustParseAddrPort(srvAddr)

	client, err := NewEnterpriseHTTPClient(EnterpriseEgressPolicy{
		Mode:                       EnterpriseNetworkStrictAirgap,
		RegisteredPrivateEndpoints: []string{"macstudio.corp.local"},
		LookupNetIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			switch NormalizeHost(host) {
			case "macstudio.corp.local":
				return []netip.Addr{ap.Addr()}, nil
			case "evil-rebind.corp.local":
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			default:
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
		},
	}, EnterpriseClientOptions{
		Timeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewEnterpriseHTTPClient: %v", err)
	}

	// 1. Registered Mac Studio hostname succeeds and does not use HTTP_PROXY.
	resp, err := client.Get("http://macstudio.corp.local:" + srvAddr[len(ap.Addr().String())+1:] + "/v1/models")
	if err != nil {
		t.Fatalf("GET registered macstudio.corp.local failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	// 2. 3xx redirect to public IP is NOT followed.
	redirResp, err := client.Get("http://macstudio.corp.local:" + srvAddr[len(ap.Addr().String())+1:] + "/redirect")
	if err != nil {
		t.Fatalf("GET redirect endpoint failed: %v", err)
	}
	_ = redirResp.Body.Close()
	if redirResp.StatusCode != http.StatusFound {
		t.Fatalf("redirect status = %d, want 302 (not followed)", redirResp.StatusCode)
	}

	// 3. Direct request to 169.254.169.254 is blocked before connecting.
	if _, err := client.Get("http://169.254.169.254/latest/meta-data/"); !errors.Is(err, ErrDisallowedIP) {
		t.Errorf("GET 169.254.169.254 = %v, want ErrDisallowedIP", err)
	}

	// 4. Direct request to public IP 8.8.8.8 is blocked before connecting.
	if _, err := client.Get("http://8.8.8.8/"); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("GET 8.8.8.8 = %v, want ErrEnterpriseEgressBlocked", err)
	}

	// 5. Direct request to unregistered public domain is blocked before DNS.
	if _, err := client.Get("https://api.openai.com/v1/chat/completions"); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Errorf("GET api.openai.com = %v, want ErrEnterpriseEgressBlocked", err)
	}
}

func TestProperty_EnterpriseEgressNeverPermitsPublicOrIMDSInStrictAirgap(t *testing.T) {
	strict, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode:                       EnterpriseNetworkStrictAirgap,
		RegisteredPrivateEndpoints: []string{"192.168.10.50", "10.20.1.5", "fd00:1234::1"},
	})
	if err != nil {
		t.Fatalf("compile strict: %v", err)
	}
	lan, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode:                EnterpriseNetworkLANAllowlist,
		AllowedPrivateCIDRs: []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"},
	})
	if err != nil {
		t.Fatalf("compile lan: %v", err)
	}
	unrestricted, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode: EnterpriseNetworkUnrestricted,
	})
	if err != nil {
		t.Fatalf("compile unrestricted: %v", err)
	}

	rapid.Check(t, func(t *rapid.T) {
		addr := genDiverseAddr(t)

		// In ALL modes, disallowed metadata/link-local/special/zoned IPs are never permitted.
		if IsDisallowedMetadataOrSpecial(addr) {
			if err := strict.CheckAddr(addr); err == nil {
				t.Fatalf("strict_airgap allowed disallowed addr %v", addr)
			}
			if err := lan.CheckAddr(addr); err == nil {
				t.Fatalf("lan_allowlist allowed disallowed addr %v", addr)
			}
			if err := unrestricted.CheckAddr(addr); err == nil {
				t.Fatalf("unrestricted allowed disallowed addr %v", addr)
			}
		}

		// In strict_airgap and lan_allowlist, 100% of public IPs are blocked.
		if IsPublicIP(addr) {
			if err := strict.CheckAddr(addr); err == nil {
				t.Fatalf("strict_airgap allowed public IP %v", addr)
			}
			if err := lan.CheckAddr(addr); err == nil {
				t.Fatalf("lan_allowlist allowed public IP literal %v", addr)
			}
		}

		// In strict_airgap, CheckAddr may succeed ONLY for loopback or explicitly registered private IPs.
		if err := strict.CheckAddr(addr); err == nil {
			ip := addr.Unmap()
			if !IsPrivateIP(ip) {
				t.Fatalf("strict_airgap allowed non-private IP %v", addr)
			}
			if !ip.IsLoopback() &&
				ip != netip.MustParseAddr("192.168.10.50") &&
				ip != netip.MustParseAddr("10.20.1.5") &&
				ip != netip.MustParseAddr("fd00:1234::1") {
				t.Fatalf("strict_airgap allowed unregistered private IP %v", addr)
			}
		}
	})
}

func TestEnterprisePolicyDNSResolutionEnforcesDisallowLoopbackAndAllowedPrivateCIDRs(t *testing.T) {
	t.Parallel()

	// 1. strict_airgap with DisallowLoopback=true must reject DNS resolution to 127.0.0.1 / ::1 both in filter and live dial.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("SHOULD_NOT_CONNECT"))
	}))
	defer srv.Close()
	srvAP := netip.MustParseAddrPort(srv.Listener.Addr().String())

	strictNoLoop, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode:                       EnterpriseNetworkStrictAirgap,
		RegisteredPrivateEndpoints: []string{"pool.corp.local"},
		DisallowLoopback:           true,
		LookupNetIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{srvAP.Addr()}, nil
		},
	})
	if err != nil {
		t.Fatalf("compile strictNoLoop: %v", err)
	}
	if _, err := strictNoLoop.FilterResolvedAddrs("pool.corp.local", []netip.Addr{netip.MustParseAddr("127.0.0.1")}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Fatalf("strict_airgap DisallowLoopback=true allowed 127.0.0.1: err=%v", err)
	}
	if _, err := strictNoLoop.FilterResolvedAddrs("pool.corp.local", []netip.Addr{netip.MustParseAddr("::1")}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Fatalf("strict_airgap DisallowLoopback=true allowed ::1: err=%v", err)
	}
	client := strictNoLoop.NewHTTPClient(EnterpriseClientOptions{Timeout: 5 * time.Second})
	if resp, err := client.Get("http://pool.corp.local:" + srv.Listener.Addr().String()[len(srvAP.Addr().String())+1:] + "/v1/models"); err == nil {
		_ = resp.Body.Close()
		t.Fatal("strict_airgap live dial succeeded to 127.0.0.1 despite DisallowLoopback=true")
	} else if !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Fatalf("strict_airgap live dial err=%v, want ErrEnterpriseEgressBlocked", err)
	}

	// 2. lan_allowlist with AllowedPrivateCIDRs=[10.20.0.0/16] and DisallowLoopback=true must reject
	// out-of-CIDR private IPs (192.168.99.5) and loopback (127.0.0.1), while permitting 10.20.1.5.
	lanPolicy, err := CompileEnterpriseEgressPolicy(EnterpriseEgressPolicy{
		Mode:                EnterpriseNetworkLANAllowlist,
		AllowedDomains:      []string{"pool.corp.local"},
		AllowedPrivateCIDRs: []string{"10.20.0.0/16"},
		DisallowLoopback:    true,
	})
	if err != nil {
		t.Fatalf("compile lanPolicy: %v", err)
	}
	if got, err := lanPolicy.FilterResolvedAddrs("pool.corp.local", []netip.Addr{
		netip.MustParseAddr("192.168.99.5"),
		netip.MustParseAddr("127.0.0.1"),
	}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Fatalf("lan_allowlist allowed out-of-CIDR/loopback addrs %v (err=%v), want ErrEnterpriseEgressBlocked", got, err)
	}
	if got, err := lanPolicy.FilterResolvedAddrs("pool.corp.local", []netip.Addr{
		netip.MustParseAddr("192.168.99.5"),
		netip.MustParseAddr("10.20.1.5"),
	}); !errors.Is(err, ErrEnterpriseEgressBlocked) {
		t.Fatalf("lan_allowlist mixed out-of-CIDR/in-CIDR allowed %v (err=%v), want fail-closed ErrEnterpriseEgressBlocked", got, err)
	}
	if got, err := lanPolicy.FilterResolvedAddrs("pool.corp.local", []netip.Addr{
		netip.MustParseAddr("10.20.1.5"),
	}); err != nil || len(got) != 1 || got[0] != netip.MustParseAddr("10.20.1.5") {
		t.Fatalf("lan_allowlist valid in-CIDR IP = (%v, %v), want [10.20.1.5]", got, err)
	}
}
