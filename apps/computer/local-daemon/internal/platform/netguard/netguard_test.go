package netguard

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"testing"
	"time"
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
	got := preferIPv4(input)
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
