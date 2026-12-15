package worldradio

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"testing"
)

func TestUpstreamGuardRejectsNonPublicAndBadSchemes(t *testing.T) {
	guard := NewUpstreamGuard(SSRFClientOptions{})
	blockedURLs := []string{
		"http://127.0.0.1:8000/stream",
		"http://localhost:8000/stream",
		"http://[::1]:8000/stream",
		"http://0.0.0.0:8000/stream",
		"http://10.0.0.1/stream",
		"http://172.16.5.4/stream",
		"http://192.168.1.10/stream",
		"http://100.64.0.1/stream",
		"http://100.100.100.200/latest/meta-data/",
		"http://169.254.169.254/latest/meta-data/",
		"http://[fe80::1]/stream",
		"http://[fc00::1]/stream",
		"http://[fd00:ec2::254]/latest/meta-data/",
		"http://224.0.0.1/stream",
		"http://[ff02::1]/stream",
		"http://[::ffff:127.0.0.1]/stream",
		"http://[::ffff:169.254.169.254]/stream",
		"http://0177.0.0.1/stream",
		"http://2130706433/stream",
		"http://0x7f000001/stream",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://user:pass@93.184.216.34/stream",
		"file:///etc/passwd",
		"ftp://93.184.216.34/stream.mp3",
		"gopher://93.184.216.34/1",
	}

	for _, raw := range blockedURLs {
		t.Run(raw, func(t *testing.T) {
			if _, err := guard.ValidateURL(raw); err == nil {
				t.Fatalf("ValidateURL(%q) succeeded, expected SSRF/scheme block", raw)
			}
		})
	}

	allowedURLs := []string{
		"https://ice1.somafm.com/groovesalad-128-mp3",
		"http://93.184.216.34:8000/live",
		"https://[2606:2800:220:1:248:1893:25c8:1946]:8443/stream",
	}
	for _, raw := range allowedURLs {
		t.Run("allow_"+raw, func(t *testing.T) {
			if _, err := guard.ValidateURL(raw); err != nil {
				t.Fatalf("ValidateURL(%q) returned unexpected error: %v", raw, err)
			}
		})
	}
}

func TestUpstreamGuardBlocksDNSRebindingToPrivateIP(t *testing.T) {
	guard := NewUpstreamGuard(SSRFClientOptions{
		LookupNetIP: func(context.Context, string, string) ([]netip.Addr, error) {
			return []netip.Addr{
				netip.MustParseAddr("93.184.216.34"),
				netip.MustParseAddr("169.254.169.254"),
			}, nil
		},
	})
	client := guard.NewHTTPClient()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://rebind.radio.example/live", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("err = %v, want ErrSSRFBlocked", err)
	}
}

func TestUpstreamGuardRedirectChecksAndHopLimit(t *testing.T) {
	t.Run("blocks redirect to disallowed target", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", "http://169.254.169.254/latest/meta-data/")
			w.WriteHeader(http.StatusFound)
		}))
		defer srv.Close()

		guard := NewUpstreamGuard(SSRFClientOptions{
			ValidateAddr: func(addr netip.Addr) error {
				if addr.Unmap() == netip.MustParseAddr("127.0.0.1") {
					return nil
				}
				return errors.New("non-test IP blocked")
			},
		})
		client := guard.NewHTTPClient()
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/start", nil)
		resp, err := client.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("err = %v, want ErrSSRFBlocked", err)
		}
	})

	t.Run("enforces max 5 redirects", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hop, _ := strconv.Atoi(r.URL.Query().Get("hop"))
			if hop < 10 {
				w.Header().Set("Location", "/next?hop="+strconv.Itoa(hop+1))
				w.WriteHeader(http.StatusFound)
				return
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		guard := NewUpstreamGuard(SSRFClientOptions{
			ValidateAddr: func(netip.Addr) error { return nil },
		})
		client := guard.NewHTTPClient()
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/next?hop=0", nil)
		resp, err := client.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrTooManyRedirects) {
			t.Fatalf("err = %v, want ErrTooManyRedirects", err)
		}
	})
}

type staticAirGapChecker bool

func (s staticAirGapChecker) IsAirGapped() bool {
	return bool(s)
}

func TestUpstreamGuardTUNFakeIPPolicy(t *testing.T) {
	t.Run("allows DNS-resolved 198.18.x.x for public domain when TUN Fake-IP interface is active", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		var dialedAddr string
		guard := NewUpstreamGuard(SSRFClientOptions{
			LookupNetIP: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("198.18.0.28")}, nil
			},
			HasTUNFakeIPInterface: func() bool { return true },
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				dialedAddr = address
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
		})
		if _, err := guard.ValidateURL("http://stream.zeno.fm/jazz"); err != nil {
			t.Fatalf("ValidateURL(public domain) failed: %v", err)
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://stream.zeno.fm/jazz", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := guard.NewHTTPClient().Do(req)
		if err != nil {
			t.Fatalf("client.Do under active TUN Fake-IP failed: %v", err)
		}
		_ = resp.Body.Close()
		if dialedAddr != "198.18.0.28:80" {
			t.Fatalf("dialedAddr = %q, want 198.18.0.28:80", dialedAddr)
		}
	})

	t.Run("blocks DNS-resolved 198.18.x.x when no TUN Fake-IP interface exists", func(t *testing.T) {
		guard := NewUpstreamGuard(SSRFClientOptions{
			LookupNetIP: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("198.18.0.28")}, nil
			},
			HasTUNFakeIPInterface: func() bool { return false },
		})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://stream.zeno.fm/jazz", nil)
		resp, err := guard.NewHTTPClient().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("err = %v, want ErrSSRFBlocked", err)
		}
	})

	t.Run("blocks literal 198.18.x.x URL even when TUN Fake-IP interface is active", func(t *testing.T) {
		guard := NewUpstreamGuard(SSRFClientOptions{
			HasTUNFakeIPInterface: func() bool { return true },
		})
		if _, err := guard.ValidateURL("http://198.18.0.28:8000/stream"); !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("ValidateURL(literal 198.18.0.28) = %v, want ErrSSRFBlocked", err)
		}
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://198.18.0.28:8000/stream", nil)
		resp, err := guard.NewHTTPClient().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("client.Do(literal 198.18.0.28) = %v, want ErrSSRFBlocked", err)
		}
	})

	t.Run("blocks under Air-Gap mode even when TUN Fake-IP interface is active", func(t *testing.T) {
		guard := NewUpstreamGuard(SSRFClientOptions{
			AirGap: staticAirGapChecker(true),
			LookupNetIP: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("198.18.0.28")}, nil
			},
			HasTUNFakeIPInterface: func() bool { return true },
		})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://stream.zeno.fm/jazz", nil)
		resp, err := guard.NewHTTPClient().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrAirGapped) {
			t.Fatalf("err = %v, want ErrAirGapped", err)
		}
	})

	t.Run("blocks mixed DNS reply containing IMDS IP alongside 198.18.x.x", func(t *testing.T) {
		guard := NewUpstreamGuard(SSRFClientOptions{
			LookupNetIP: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{
					netip.MustParseAddr("198.18.0.28"),
					netip.MustParseAddr("169.254.169.254"),
				}, nil
			},
			HasTUNFakeIPInterface: func() bool { return true },
		})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://rebind.zeno.fm/jazz", nil)
		resp, err := guard.NewHTTPClient().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, ErrSSRFBlocked) {
			t.Fatalf("err = %v, want ErrSSRFBlocked", err)
		}
	})

	t.Run("per-dial Control allows only exact resolved Fake-IP and blocks other 198.18 or private IPs", func(t *testing.T) {
		ctrl := dialControlForAllowedFakeIPs(map[netip.Addr]struct{}{
			netip.MustParseAddr("198.18.0.28"): {},
		})
		if err := ctrl("tcp4", "198.18.0.28:443", nil); err != nil {
			t.Fatalf("expected resolved Fake-IP 198.18.0.28 to pass Control, got %v", err)
		}
		for _, blocked := range []string{"198.18.0.99:443", "169.254.169.254:80", "127.0.0.1:8000"} {
			if err := ctrl("tcp4", blocked, nil); !errors.Is(err, ErrSSRFBlocked) {
				t.Fatalf("Control(%q) = %v, want ErrSSRFBlocked", blocked, err)
			}
		}
	})
}
