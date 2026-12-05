package netaddr

import (
	"encoding/json"
	"net/http"
	"net/netip"
	"os"
	"testing"
	"time"
)

type vectorFile struct {
	IPVectors   []ipVector   `json:"ip_vectors"`
	HostVectors []hostVector `json:"host_vectors"`
}

type ipVector struct {
	Input      string `json:"input"`
	Public     bool   `json:"public"`
	Private    bool   `json:"private"`
	Disallowed bool   `json:"disallowed"`
}

type hostVector struct {
	Input           string `json:"input"`
	SyntaxValid     bool   `json:"syntax_valid"`
	PublicHostValid bool   `json:"public_host_valid"`
}

func TestSharedContractVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatalf("read vectors.json: %v", err)
	}
	var vf vectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal vectors.json: %v", err)
	}
	if len(vf.IPVectors) == 0 || len(vf.HostVectors) == 0 {
		t.Fatal("vectors.json must contain IP and host vectors")
	}

	for _, tc := range vf.IPVectors {
		addr, err := netip.ParseAddr(tc.Input)
		if err != nil {
			t.Fatalf("ParseAddr(%q): %v", tc.Input, err)
		}
		if got := IsPublicIP(addr); got != tc.Public {
			t.Errorf("IsPublicIP(%q) = %v, want %v", tc.Input, got, tc.Public)
		}
		if got := IsPrivateIP(addr); got != tc.Private {
			t.Errorf("IsPrivateIP(%q) = %v, want %v", tc.Input, got, tc.Private)
		}
		if got := IsDisallowedMetadataOrSpecial(addr); got != tc.Disallowed {
			t.Errorf("IsDisallowedMetadataOrSpecial(%q) = %v, want %v", tc.Input, got, tc.Disallowed)
		}
	}

	for _, tc := range vf.HostVectors {
		syntaxErr := ValidateHostSyntax(tc.Input)
		if (syntaxErr == nil) != tc.SyntaxValid {
			t.Errorf("ValidateHostSyntax(%q) err=%v, want valid=%v", tc.Input, syntaxErr, tc.SyntaxValid)
		}
		pubErr := ValidatePublicHostSyntax(tc.Input)
		if (pubErr == nil) != tc.PublicHostValid {
			t.Errorf("ValidatePublicHostSyntax(%q) err=%v, want valid=%v", tc.Input, pubErr, tc.PublicHostValid)
		}
	}
}

func TestInvalidZeroAddrIsDisallowed(t *testing.T) {
	var zero netip.Addr
	if IsPublicIP(zero) {
		t.Fatal("zero Addr must not be public")
	}
	if IsPrivateIP(zero) {
		t.Fatal("zero Addr must not be private")
	}
	if !IsDisallowedMetadataOrSpecial(zero) {
		t.Fatal("zero Addr must be disallowed")
	}
}

func TestFilterAddrsPolicies(t *testing.T) {
	// PolicyPublicOnly fails closed if any resolved address is non-public.
	if _, err := FilterAddrs([]netip.Addr{
		netip.MustParseAddr("93.184.216.34"),
		netip.MustParseAddr("127.0.0.1"),
	}, PolicyPublicOnly); err == nil {
		t.Fatal("PolicyPublicOnly must fail closed when any address is non-public")
	}

	// PolicyPrivateOnly filters out link-local IPv6 on dual-stack mDNS hosts.
	allowed, err := FilterAddrs([]netip.Addr{
		netip.MustParseAddr("fe80::1%en0"),
		netip.MustParseAddr("192.168.1.42"),
	}, PolicyPrivateOnly)
	if err != nil || len(allowed) != 1 || allowed[0] != netip.MustParseAddr("192.168.1.42") {
		t.Fatalf("dual-stack private filter = (%v, %v), want [192.168.1.42]", allowed, err)
	}
}

func TestNewHTTPClientDisablesProxyAndRedirectsByDefault(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:9999")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9999")

	client := NewHTTPClient(ClientOptions{
		Policy:  PolicyPublicOnly,
		Timeout: 5 * time.Second,
	})
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("unexpected transport type %T", client.Transport)
	}
	if transport.Proxy != nil {
		t.Fatal("NewHTTPClient must disable implicit ProxyFromEnvironment by default")
	}
	if client.CheckRedirect == nil {
		t.Fatal("NewHTTPClient must set CheckRedirect")
	}
	if err := client.CheckRedirect(&http.Request{}, nil); err != http.ErrUseLastResponse {
		t.Fatalf("CheckRedirect returned %v, want http.ErrUseLastResponse", err)
	}
}
