package netguard

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func TestClassifyHostBlocksMetadataAndDisallowedIPs(t *testing.T) {
	for _, tc := range []struct {
		host        string
		wantPrivate bool
		wantErr     error
	}{
		{host: "", wantErr: ErrEmptyHost},
		{host: "metadata.google.internal", wantErr: ErrMetadataHost},
		{host: "metadata.goog.", wantErr: ErrMetadataHost},
		{host: "instance-data.ec2.internal", wantErr: ErrMetadataHost},
		{host: "169.254.169.254", wantErr: ErrDisallowedIP},
		{host: "100.100.100.200", wantErr: ErrDisallowedIP},
		{host: "fd00:ec2::254", wantErr: ErrDisallowedIP},
		{host: "fd00:ec2::254%en0", wantErr: ErrDisallowedIP},
		{host: "fe80::1%en0", wantErr: ErrDisallowedIP},
		{host: "::1%lo0", wantErr: ErrDisallowedIP},
		{host: "2852039166", wantErr: ErrDisallowedIP},
		{host: "0xa9fea9fe", wantErr: ErrDisallowedIP},
		{host: "0177.0.0.1", wantErr: ErrDisallowedIP},
		{host: "169.254.43518", wantErr: ErrDisallowedIP},
		{host: "0.0.0.0", wantErr: ErrDisallowedIP},
		{host: "0.1.2.3", wantErr: ErrDisallowedIP},
		{host: "64:ff9b::7f00:1", wantErr: ErrDisallowedIP},
		{host: "64:ff9b:1::1", wantErr: ErrDisallowedIP},
		{host: "2002:7f00:1::", wantErr: ErrDisallowedIP},
		{host: "2001::1", wantErr: ErrDisallowedIP},
		{host: "198.18.0.1", wantErr: ErrDisallowedIP},
		{host: "240.0.0.1", wantErr: ErrDisallowedIP},
		{host: "255.255.255.255", wantErr: ErrDisallowedIP},
		{host: "fe80::1", wantErr: ErrDisallowedIP},
		{host: "100::1", wantErr: ErrDisallowedIP},
		{host: "fec0::1", wantErr: ErrDisallowedIP},
		{host: "::ffff:169.254.169.254", wantErr: ErrDisallowedIP},
		{host: "::ffff:100.100.100.200", wantErr: ErrDisallowedIP},
		{host: "127.0.0.1", wantPrivate: true},
		{host: "::1", wantPrivate: true},
		{host: "100.88.1.5", wantPrivate: true},
		{host: "fd12:3456:789a::1", wantPrivate: true},
		{host: "mac-studio.local", wantPrivate: true},
		{host: "ollama", wantPrivate: true},
		{host: "api.anthropic.com", wantPrivate: false},
		{host: "2001:db8::1", wantPrivate: false},
	} {
		private, err := ClassifyHost(tc.host)
		if !errors.Is(err, tc.wantErr) {
			t.Fatalf("ClassifyHost(%q) err = %v, want %v", tc.host, err, tc.wantErr)
		}
		if err == nil && private != tc.wantPrivate {
			t.Fatalf("ClassifyHost(%q) private = %v, want %v", tc.host, private, tc.wantPrivate)
		}
	}
}

func TestIsDisallowedPrivateAndPublicIPVectors(t *testing.T) {
	disallowed := []string{
		"fd00:ec2::254%en0",
		"fe80::1%en0",
		"::1%lo0",
		"0.1.2.3",
		"64:ff9b::7f00:1",
		"2002:7f00:1::",
		"2001::1",
		"198.18.0.1",
		"240.0.0.1",
		"169.254.169.254",
		"100.100.100.200",
		"fd00:ec2::254",
		"::ffff:0.1.2.3",
	}
	for _, raw := range disallowed {
		addr := netip.MustParseAddr(raw)
		if !IsDisallowedIP(addr) {
			t.Errorf("IsDisallowedIP(%q) = false, want true", raw)
		}
		if IsPrivateIP(addr) {
			t.Errorf("IsPrivateIP(%q) = true, want false", raw)
		}
		if IsPublicIP(addr) {
			t.Errorf("IsPublicIP(%q) = true, want false", raw)
		}
	}
	if !IsDisallowedIP(netip.Addr{}) {
		t.Error("IsDisallowedIP(zero) = false, want true")
	}

	for _, raw := range []string{"127.0.0.1", "::1", "10.0.0.8", "192.168.1.20", "100.64.0.1", "fd12:3456:789a::1"} {
		addr := netip.MustParseAddr(raw)
		if !IsPrivateIP(addr) {
			t.Errorf("IsPrivateIP(%q) = false, want true", raw)
		}
		if IsPublicIP(addr) {
			t.Errorf("IsPublicIP(%q) = true, want false", raw)
		}
	}
	for _, raw := range []string{"192.0.2.1", "198.51.100.1", "203.0.113.1", "2001:db8::1"} {
		addr := netip.MustParseAddr(raw)
		if IsPublicIP(addr) {
			t.Errorf("IsPublicIP(%q) = true, want false", raw)
		}
	}
	for _, raw := range []string{"93.184.216.34", "120.26.232.218", "2606:4700:4700::1111"} {
		addr := netip.MustParseAddr(raw)
		if !IsPublicIP(addr) {
			t.Errorf("IsPublicIP(%q) = false, want true", raw)
		}
	}
}

func TestDialContextRejectsZonedAlternativeAndSpecialIPs(t *testing.T) {
	dial := DialContext(false, time.Second)
	for _, host := range []string{
		"fd00:ec2::254%en0",
		"fe80::1%en0",
		"2852039166",
		"0xa9fea9fe",
		"0.1.2.3",
		"64:ff9b::7f00:1",
		"2002:7f00:1::",
		"2001::1",
		"198.18.0.1",
		"240.0.0.1",
	} {
		addr := net.JoinHostPort(host, "80")
		conn, err := dial(context.Background(), "tcp", addr)
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, ErrDisallowedIP) {
			t.Errorf("DialContext(%q) err = %v, want ErrDisallowedIP", addr, err)
		}
	}
	conn, err := dial(context.Background(), "tcp", "metadata.google.internal:80")
	if conn != nil {
		_ = conn.Close()
	}
	if !errors.Is(err, ErrMetadataHost) {
		t.Fatalf("DialContext(metadata.google.internal) err = %v, want ErrMetadataHost", err)
	}
}

func TestNewHTTPClientDisablesImplicitEnvProxyForPublicAndPrivateHosts(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")

	for _, private := range []bool{false, true} {
		client := NewHTTPClient(private, false, 2*time.Second)
		transport, ok := client.Transport.(*http.Transport)
		if !ok {
			t.Fatalf("private=%v: transport = %T, want *http.Transport", private, client.Transport)
		}
		if transport.Proxy != nil {
			t.Fatalf("private=%v: transport.Proxy must be nil to prevent proxy SSRF bypass", private)
		}
		if err := client.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
			t.Fatalf("private=%v: CheckRedirect err = %v, want ErrUseLastResponse", private, err)
		}
	}
}

func TestFilterDialAddrsHandlesDualStackAndPlainHTTP(t *testing.T) {
	allowed, err := FilterDialAddrs([]netip.Addr{
		netip.MustParseAddr("fe80::1"),
		netip.MustParseAddr("192.168.1.42"),
	}, true)
	if err != nil || len(allowed) != 1 || allowed[0] != netip.MustParseAddr("192.168.1.42") {
		t.Fatalf("dual-stack .local = (%v, %v), want [192.168.1.42]", allowed, err)
	}
	if _, err := FilterDialAddrs([]netip.Addr{netip.MustParseAddr("93.184.216.34")}, true); !errors.Is(err, ErrPlainHTTPPublic) {
		t.Fatalf("public IP with requirePrivate = %v, want ErrPlainHTTPPublic", err)
	}
	if _, err := FilterDialAddrs([]netip.Addr{netip.MustParseAddr("100.100.100.200")}, false); !errors.Is(err, ErrDisallowedIP) {
		t.Fatalf("Alibaba IMDS = %v, want ErrDisallowedIP", err)
	}
}

func TestPreferIPv4OrdersIPv4AheadOfIPv6PreservingOrder(t *testing.T) {
	input := []netip.Addr{
		netip.MustParseAddr("::1"),
		netip.MustParseAddr("2001:db8::1"),
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("10.0.0.2"),
	}
	got := PreferIPv4(input)
	want := []netip.Addr{
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("10.0.0.2"),
		netip.MustParseAddr("::1"),
		netip.MustParseAddr("2001:db8::1"),
	}
	if len(got) != len(want) {
		t.Fatalf("preferIPv4 len = %d, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("preferIPv4[%d] = %s, want %s (all=%v)", i, got[i], want[i], got)
		}
	}
}

func TestIsTUNFakeIPAndIsPublicHostname(t *testing.T) {
	for _, raw := range []string{"198.18.0.1", "198.18.42.99", "198.19.255.254", "::ffff:198.18.0.5"} {
		if !IsTUNFakeIP(netip.MustParseAddr(raw)) {
			t.Errorf("IsTUNFakeIP(%q) = false, want true", raw)
		}
	}
	for _, raw := range []string{"198.17.255.254", "198.20.0.1", "10.0.0.1", "127.0.0.1", "169.254.169.254", "93.184.216.34", "fe80::1%en0"} {
		if IsTUNFakeIP(netip.MustParseAddr(raw)) {
			t.Errorf("IsTUNFakeIP(%q) = true, want false", raw)
		}
	}
	if IsTUNFakeIP(netip.Addr{}) {
		t.Error("IsTUNFakeIP(zero) = true, want false")
	}

	for _, host := range []string{"huggingface.co", "modelscope.cn", "api.openai.com", "api.anthropic.com."} {
		if !IsPublicHostname(host) {
			t.Errorf("IsPublicHostname(%q) = false, want true", host)
		}
	}
	for _, host := range []string{
		"", ".", "198.18.0.1", "93.184.216.34", "::1", "::ffff:198.18.0.1",
		"3323068417", "0xc6120001", "0177.0.0.1",
		"localhost", "api.localhost", "mac-studio.local", "service.internal", "router.home.arpa",
		"metadata.google.internal", "metadata.goog", "ollama",
		"evil.com\r\n",
	} {
		if IsPublicHostname(host) {
			t.Errorf("IsPublicHostname(%q) = true, want false", host)
		}
	}
}

func TestDialContextTUNFakeIPPolicy1756(t *testing.T) {
	fakeIP := netip.MustParseAddr("198.18.0.42")

	t.Run("allows DNS-resolved 198.18.0.0/15 for validated public hostname when active TUN and requirePrivate=false", func(t *testing.T) {
		var dialed []string
		dial := dialContextWithDeps(false, time.Second, dialDeps{
			lookup: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host != "api.openai.com" {
					t.Fatalf("unexpected lookup host %q", host)
				}
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				dialed = append(dialed, address)
				c1, c2 := net.Pipe()
				_ = c2.Close()
				return c1, nil
			},
		})
		conn, err := dial(context.Background(), "tcp", "api.openai.com:443")
		if err != nil {
			t.Fatalf("expected TUN Fake-IP dial to succeed, got %v", err)
		}
		_ = conn.Close()
		if len(dialed) != 1 || dialed[0] != "198.18.0.42:443" {
			t.Fatalf("dialed = %v, want [198.18.0.42:443]", dialed)
		}
	})

	t.Run("rejects DNS-resolved 198.18.0.0/15 when no active TUN interface exists", func(t *testing.T) {
		dial := dialContextWithDeps(false, time.Second, dialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return false },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial %s when TUN is inactive", address)
				return nil, nil
			},
		})
		if _, err := dial(context.Background(), "tcp", "api.openai.com:443"); !errors.Is(err, ErrDisallowedIP) {
			t.Fatalf("err = %v, want ErrDisallowedIP", err)
		}
	})

	t.Run("rejects literal 198.18.x.x even when TUN interface is active", func(t *testing.T) {
		dial := dialContextWithDeps(false, time.Second, dialDeps{
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial literal Fake-IP %s", address)
				return nil, nil
			},
		})
		for _, host := range []string{"198.18.0.1", "198.19.0.5", "::ffff:198.18.0.1", "0xc6120001", "3323068417"} {
			if _, err := dial(context.Background(), "tcp", net.JoinHostPort(host, "443")); !errors.Is(err, ErrDisallowedIP) {
				t.Fatalf("DialContext(%q) err = %v, want ErrDisallowedIP", host, err)
			}
		}
	})

	t.Run("rejects 198.18.x.x when requirePrivate=true (plain HTTP private endpoint)", func(t *testing.T) {
		dial := dialContextWithDeps(true, time.Second, dialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial Fake-IP %s when requirePrivate=true", address)
				return nil, nil
			},
		})
		if _, err := dial(context.Background(), "tcp", "api.openai.com:80"); !errors.Is(err, ErrDisallowedIP) {
			t.Fatalf("err = %v, want ErrDisallowedIP", err)
		}
	})

	t.Run("rejects 198.18.x.x for local, internal, single-label, and metadata hostnames even with TUN active", func(t *testing.T) {
		dial := dialContextWithDeps(false, time.Second, dialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP:  func() bool { return true },
			airgapEnabled: func() bool { return false },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial Fake-IP %s for non-public hostname", address)
				return nil, nil
			},
		})
		for _, host := range []string{"localhost", "box.local", "svc.internal", "router.home.arpa", "ollama"} {
			if _, err := dial(context.Background(), "tcp", net.JoinHostPort(host, "443")); !errors.Is(err, ErrDisallowedIP) {
				t.Fatalf("DialContext(%q) err = %v, want ErrDisallowedIP", host, err)
			}
		}
		if _, err := dial(context.Background(), "tcp", "metadata.google.internal:80"); !errors.Is(err, ErrMetadataHost) {
			t.Fatalf("DialContext(metadata.google.internal) err = %v, want ErrMetadataHost", err)
		}
	})

	t.Run("rejects IMDS, link-local, multicast, and unspecified IPs even when TUN is active", func(t *testing.T) {
		for _, badIP := range []string{"169.254.169.254", "100.100.100.200", "fd00:ec2::254", "fe80::1", "224.0.0.1", "0.0.0.0"} {
			dial := dialContextWithDeps(false, time.Second, dialDeps{
				lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
					return []netip.Addr{netip.MustParseAddr(badIP)}, nil
				},
				hasTUNFakeIP:  func() bool { return true },
				airgapEnabled: func() bool { return false },
				rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
					t.Fatalf("must not dial disallowed IP %s", address)
					return nil, nil
				},
			})
			if _, err := dial(context.Background(), "tcp", "api.openai.com:443"); !errors.Is(err, ErrDisallowedIP) {
				t.Fatalf("DNS->%s err = %v, want ErrDisallowedIP", badIP, err)
			}
		}
	})

	t.Run("rejects TUN Fake-IP when Air-Gap mode is enabled", func(t *testing.T) {
		_, _ = airgap.SetEnabled(true, "test-netguard-1756", false)
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test-netguard-1756", false)
		})
		dial := dialContextWithDeps(false, time.Second, dialDeps{
			lookup: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
				t.Fatal("must fail closed before DNS lookup when Air-Gap is ON")
				return []netip.Addr{fakeIP}, nil
			},
			hasTUNFakeIP: func() bool { return true },
			rawDial: func(_ context.Context, _, address string) (net.Conn, error) {
				t.Fatalf("must not dial %s when Air-Gap is ON", address)
				return nil, nil
			},
		})
		if _, err := dial(context.Background(), "tcp", "api.openai.com:443"); !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("err = %v, want airgap.ErrBlocked", err)
		}
	})

	t.Run("socket control blocks arbitrary Fake-IPs not in the per-dial allowlist", func(t *testing.T) {
		ctrl := dialControlForNetguard(false, map[netip.Addr]struct{}{fakeIP: {}}, func() bool { return false })
		if err := ctrl("tcp4", "198.18.0.42:443", nil); err != nil {
			t.Fatalf("expected allowlisted Fake-IP to pass control, got %v", err)
		}
		if err := ctrl("tcp4", "198.18.0.99:443", nil); !errors.Is(err, ErrDisallowedIP) {
			t.Fatalf("expected non-allowlisted Fake-IP to fail control, got %v", err)
		}
		if err := ctrl("tcp4", "169.254.169.254:80", nil); !errors.Is(err, ErrDisallowedIP) {
			t.Fatalf("expected IMDS to fail control, got %v", err)
		}
		pubCtrl := dialControlWithPublicOnly(ctrl, true)
		if err := pubCtrl("tcp4", "192.168.1.10:443", nil); !errors.Is(err, ErrDisallowedIP) {
			t.Fatalf("expected private IP to fail public-only control, got %v", err)
		}
		if err := pubCtrl("tcp4", "93.184.216.34:443", nil); err != nil {
			t.Fatalf("expected public IP to pass public-only control, got %v", err)
		}
	})

	t.Run("SetTUNFakeIPDetectorForTest overrides and restores detector", func(t *testing.T) {
		restore := SetTUNFakeIPDetectorForTest(func() bool { return true })
		if !HasActiveTUNFakeIPInterface() {
			t.Fatal("expected overridden detector to return true")
		}
		restore2 := SetTUNFakeIPDetectorForTest(func() bool { return false })
		if HasActiveTUNFakeIPInterface() {
			t.Fatal("expected nested override to return false")
		}
		restore2()
		if !HasActiveTUNFakeIPInterface() {
			t.Fatal("expected restore2 to revert to previous override")
		}
		restore()
	})
}
