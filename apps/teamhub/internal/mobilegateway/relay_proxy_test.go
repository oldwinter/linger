package mobilegateway

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func generateTestRelayCert(t *testing.T, dnsNames []string) (tls.Certificate, *x509.CertPool, string) {
	t.Helper()

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Linger Test Relay CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTemplate := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: dnsNames[0]},
		DNSNames:     dnsNames,
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTemplate, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	leafCert, err := x509.ParseCertificate(leafDER)
	if err != nil {
		t.Fatal(err)
	}
	spkiSum := sha256.Sum256(leafCert.RawSubjectPublicKeyInfo)
	spkiPin := base64.RawURLEncoding.EncodeToString(spkiSum[:])

	pool := x509.NewCertPool()
	pool.AddCert(caCert)
	return tls.Certificate{
		Certificate: [][]byte{leafDER, caDER},
		PrivateKey:  leafKey,
		Leaf:        leafCert,
	}, pool, spkiPin
}

type testConnectProxy struct {
	addr                   string
	acceptHits             atomic.Int32
	connectHits            atomic.Int32
	postReleaseClientBytes atomic.Int64
	mu                     sync.Mutex
	lastAuth               string
	lastTarget             string
	customStatus           string
	customHeaders          string
	beforeConnect          func(host string)
	onConnDone             func()
}

func startTestConnectProxy(t *testing.T, targetMap map[string]string) *testConnectProxy {
	t.Helper()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &testConnectProxy{addr: ln.Addr().String()}

	go func() {
		for {
			clientConn, err := ln.Accept()
			if err != nil {
				return
			}
			p.acceptHits.Add(1)
			go func(c net.Conn) {
				defer func() {
					_ = c.Close()
					p.mu.Lock()
					onDone := p.onConnDone
					p.mu.Unlock()
					if onDone != nil {
						onDone()
					}
				}()
				br := bufio.NewReader(c)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				if req.Method != http.MethodConnect {
					_, _ = io.WriteString(c, "HTTP/1.1 405 Method Not Allowed\r\n\r\n")
					return
				}
				p.connectHits.Add(1)
				p.mu.Lock()
				p.lastAuth = req.Header.Get("Proxy-Authorization")
				p.lastTarget = req.Host
				customStatus := p.customStatus
				customHeaders := p.customHeaders
				beforeConnect := p.beforeConnect
				p.mu.Unlock()

				if beforeConnect != nil {
					beforeConnect(req.Host)
				}
				if customStatus != "" {
					_, _ = io.WriteString(c, "HTTP/1.1 "+customStatus+"\r\n"+customHeaders+"\r\n")
					return
				}
				backendAddr, ok := targetMap[req.Host]
				if !ok {
					_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
					return
				}
				upConn, err := net.DialTimeout("tcp", backendAddr, 2*time.Second)
				if err != nil {
					_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
					return
				}
				defer upConn.Close()
				_, _ = io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n")
				done := make(chan struct{}, 2)
				go func() {
					n, _ := io.Copy(upConn, br)
					p.postReleaseClientBytes.Add(n)
					done <- struct{}{}
				}()
				go func() { _, _ = io.Copy(c, upConn); done <- struct{}{} }()
				<-done
			}(clientConn)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return p
}

func startTestTLSRelayServer(t *testing.T, cert tls.Certificate, handler http.Handler) string {
	t.Helper()

	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tlsLn := tls.NewListener(rawLn, &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
	})
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(tlsLn) }()
	t.Cleanup(func() { _ = srv.Close() })
	return rawLn.Addr().String()
}

func emptyEnv(string) string { return "" }

func envMap(values map[string]string) func(string) string {
	return func(key string) string {
		return values[key]
	}
}

func emptySystemProxyResolver() *systemProxyResolver {
	return newSystemProxyResolver(time.Minute, time.Second, time.Now, func(context.Context) (systemProxyConfig, error) {
		return systemProxyConfig{}, nil
	})
}

func fixedSystemProxyResolver(cfg systemProxyConfig) *systemProxyResolver {
	return newSystemProxyResolver(time.Minute, time.Second, time.Now, func(context.Context) (systemProxyConfig, error) {
		return cfg, nil
	})
}

// Scenario A: Direct TUN Fake-IP (198.18.0.0/15) without a usable local proxy
// stays fail-closed and returns an actionable diagnostic hint.
func TestRelayDirectTUNFakeIPWithoutProxyFailsClosedWithHint(t *testing.T) {
	t.Parallel()

	for _, fakeIP := range []string{"198.18.0.53", "198.19.255.254", "::ffff:198.18.0.9"} {
		t.Run("direct_dns_"+fakeIP, func(t *testing.T) {
			t.Parallel()
			dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
				publicOnly: true,
				endpoint:   "wss://relay.test.example/v1/host",
				getenv:     emptyEnv,
				sysProxy:   emptySystemProxyResolver(),
				directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
					return []netip.Addr{netip.MustParseAddr(fakeIP)}, nil
				},
			})
			if err != nil {
				t.Fatalf("relayDialerForLinkWithOptions: %v", err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			conn, resp, err := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if conn != nil {
				_ = conn.Close()
				t.Fatal("expected direct TUN Fake-IP dial to fail closed")
			}
			if !errors.Is(err, errRelayAddress) {
				t.Fatalf("err = %v, want errors.Is(_, errRelayAddress)", err)
			}
			if !errors.Is(err, errRelayTUNFakeIP) {
				t.Fatalf("err = %v, want errors.Is(_, errRelayTUNFakeIP)", err)
			}
			msg := err.Error()
			if !strings.Contains(msg, "198.18.0.0/15") || !strings.Contains(msg, "proxy") {
				t.Fatalf("expected actionable TUN Fake-IP diagnostic hint, got: %s", msg)
			}
		})
	}

	t.Run("no_proxy_bypasses_env_and_system_proxy_and_fails_closed", func(t *testing.T) {
		t.Parallel()
		proxy := startTestConnectProxy(t, map[string]string{})
		dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
			publicOnly: true,
			endpoint:   "wss://relay.test.example/v1/host",
			getenv: envMap(map[string]string{
				"HTTPS_PROXY": "http://" + proxy.addr,
				"NO_PROXY":    "relay.test.example",
			}),
			sysProxy: fixedSystemProxyResolver(parseDarwinScutilProxy(
				"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n",
			)),
			directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr("198.18.0.53")}, nil
			},
		})
		if err != nil {
			t.Fatalf("relayDialerForLinkWithOptions: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, resp, err := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(err, errRelayAddress) || !errors.Is(err, errRelayTUNFakeIP) {
			t.Fatalf("err = %v, want errRelayAddress + errRelayTUNFakeIP", err)
		}
		if proxy.connectHits.Load() != 0 {
			t.Fatalf("NO_PROXY host contacted proxy %d times, want 0", proxy.connectHits.Load())
		}
	})
}

// Scenario B: Under TUN Fake-IP, a public wss:// relay connects through a local
// loopback HTTP CONNECT proxy with full end-to-end TLS (CA + SNI and SPKI pin),
// Ed25519 challenge verification, and WebSocket frame exchange.
func TestRelayTUNFakeIPConnectsViaLoopbackConnectProxy(t *testing.T) {
	t.Parallel()

	idPub, idPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	idPubB64 := base64.RawURLEncoding.EncodeToString(idPub)

	cert, pool, spkiPin := generateTestRelayCert(t, []string{"relay.test.example"})
	relaySrv := &testRelayServer{identityPub: idPub, identityPriv: idPriv, sign: true}
	var observedSNI atomic.Value
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
		if r.TLS != nil {
			observedSNI.Store(r.TLS.ServerName)
		}
		relaySrv.handleHost(w, r)
	})
	mux.HandleFunc("/v1/host/data/conn-1", func(w http.ResponseWriter, r *http.Request) {
		u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		conn, upErr := u.Upgrade(w, r, nil)
		if upErr != nil {
			return
		}
		defer conn.Close()
		kind, payload, readErr := conn.ReadMessage()
		if readErr != nil {
			return
		}
		_ = conn.WriteMessage(kind, append([]byte("echo:"), payload...))
	})
	backendAddr := startTestTLSRelayServer(t, cert, mux)

	modes := []struct {
		name       string
		useEnv     bool
		useSPKIPin bool
	}{
		{name: "explicit_https_proxy_ca_sni", useEnv: true, useSPKIPin: false},
		{name: "system_loopback_proxy_ca_sni", useEnv: false, useSPKIPin: false},
		{name: "explicit_https_proxy_spki_pin", useEnv: true, useSPKIPin: true},
	}

	for _, tc := range modes {
		t.Run(tc.name, func(t *testing.T) {
			proxy := startTestConnectProxy(t, map[string]string{
				"relay.test.example:443": backendAddr,
			})
			var dnsCalls atomic.Int32

			key, keyErr := NewStaticKey(make([]byte, 32))
			if keyErr != nil {
				t.Fatal(keyErr)
			}
			gw := New(Config{
				Key:          key,
				ComputerName: "FakeIPHost",
			}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))

			_, proxyPort, splitErr := net.SplitHostPort(proxy.addr)
			if splitErr != nil {
				t.Fatal(splitErr)
			}
			gw.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
				opts.rootCAs = pool
				opts.directLookup = func(context.Context, string, string) ([]netip.Addr, error) {
					dnsCalls.Add(1)
					return []netip.Addr{netip.MustParseAddr("198.18.0.53")}, nil
				}
				if tc.useEnv {
					opts.getenv = envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr})
					opts.sysProxy = emptySystemProxyResolver()
				} else {
					opts.getenv = emptyEnv
					opts.sysProxy = fixedSystemProxyResolver(parseDarwinScutilProxy(
						"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : " + proxyPort + "\n",
					))
				}
				return opts
			}

			link := &relayLink{
				url:             "wss://relay.test.example",
				publicOnly:      true,
				staticPublicKey: idPubB64,
			}
			if tc.useSPKIPin {
				link.spkiPins = []string{spkiPin}
			}

			// 1. Control link reaches ready over CONNECT tunnel + TLS + Ed25519 challenge.
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			errCh := make(chan error, 1)
			go func() { errCh <- gw.relayControl(ctx, link) }()

			deadline := time.Now().Add(2 * time.Second)
			for time.Now().Before(deadline) && !link.ready.Load() {
				time.Sleep(10 * time.Millisecond)
			}
			if !link.ready.Load() {
				cancel()
				t.Fatalf("relay control did not become ready via proxy; err=%v", <-errCh)
			}

			// 2. Data socket exchanges binary frames over CONNECT tunnel + TLS.
			wire := gw.dialRelaySocket(ctx, link, "conn-1", "ticket-1")
			if wire == nil {
				cancel()
				t.Fatal("dialRelaySocket returned nil over loopback proxy")
			}
			if err := wire.Write(ctx, []byte("ping-frame")); err != nil {
				wire.Close(websocket.CloseNormalClosure, "")
				cancel()
				t.Fatalf("wire.Write: %v", err)
			}
			gotFrame, err := wire.Read(ctx)
			wire.Close(websocket.CloseNormalClosure, "")
			if err != nil {
				cancel()
				t.Fatalf("wire.Read: %v", err)
			}
			if string(gotFrame) != "echo:ping-frame" {
				cancel()
				t.Fatalf("data frame = %q, want %q", string(gotFrame), "echo:ping-frame")
			}

			cancel()
			<-errCh

			if dnsCalls.Load() != 0 {
				t.Fatalf("expected 0 local DNS Fake-IP lookups when proxied, got %d", dnsCalls.Load())
			}
			if proxy.connectHits.Load() < 2 {
				t.Fatalf("expected >= 2 CONNECT tunnels (control + data), got %d", proxy.connectHits.Load())
			}
			if gotSNI, _ := observedSNI.Load().(string); gotSNI != "relay.test.example" {
				t.Fatalf("TLS SNI = %q, want %q", gotSNI, "relay.test.example")
			}
		})
	}
}

// Scenario C: Even when an explicit or system loopback proxy is active,
// IP literals, local/internal hostnames, non-wss schemes, invalid TLS certs,
// wrong SNI, and HTTP 302 redirects to private targets are 100% blocked.
func TestRelayProxyBlocksSSRFBadTLSWrongSNIAndRedirects(t *testing.T) {
	t.Parallel()

	t.Run("ssrf_targets_and_non_wss_never_touch_proxy", func(t *testing.T) {
		t.Parallel()
		proxy := startTestConnectProxy(t, map[string]string{})
		_, proxyPort, err := net.SplitHostPort(proxy.addr)
		if err != nil {
			t.Fatal(err)
		}

		blockedTargets := []string{
			"wss://127.0.0.1:443/v1/host",
			"wss://169.254.169.254/v1/host",
			"wss://198.18.0.53/v1/host",
			"wss://localhost/v1/host",
			"wss://[::1]/v1/host",
			"wss://relay.local/v1/host",
			"wss://10.0.0.1/v1/host",
			"wss://relay.internal/v1/host",
			"wss://metadata.google.internal/v1/host",
			"wss://0x7f000001/v1/host",
			"wss://singlelabel/v1/host",
			"ws://relay.test.example/v1/host",
			"http://relay.test.example/v1/host",
			"https://relay.test.example/v1/host",
		}

		for _, target := range blockedTargets {
			t.Run(target, func(t *testing.T) {
				before := proxy.connectHits.Load()
				dialer, dialerErr := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
					publicOnly: true,
					endpoint:   target,
					getenv:     envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr}),
					sysProxy: fixedSystemProxyResolver(parseDarwinScutilProxy(
						"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : " + proxyPort + "\n",
					)),
					directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
						return []netip.Addr{netip.MustParseAddr("198.18.0.53")}, nil
					},
				})
				if dialerErr != nil {
					t.Fatalf("relayDialerForLinkWithOptions(%q): %v", target, dialerErr)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				conn, resp, err := dialer.DialContext(ctx, target, nil)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if conn != nil {
					_ = conn.Close()
					t.Fatalf("target %q unexpectedly connected", target)
				}
				if err == nil {
					t.Fatalf("target %q succeeded, want rejection", target)
				}
				if proxy.connectHits.Load() != before {
					t.Fatalf("target %q reached proxy (%d hits), want 0", target, proxy.connectHits.Load()-before)
				}
			})
		}
	})

	t.Run("invalid_tls_cert_and_wrong_sni_rejected_over_proxy", func(t *testing.T) {
		t.Parallel()
		wrongCert, wrongPool, _ := generateTestRelayCert(t, []string{"other.test.example"})
		_, trustedOtherPool, _ := generateTestRelayCert(t, []string{"relay.test.example"})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
			u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			if c, err := u.Upgrade(w, r, nil); err == nil {
				_ = c.Close()
			}
		})
		wrongBackend := startTestTLSRelayServer(t, wrongCert, mux)
		proxy := startTestConnectProxy(t, map[string]string{
			"relay.test.example:443": wrongBackend,
		})

		cases := []struct {
			name    string
			rootCAs *x509.CertPool
		}{
			{name: "wrong_sni_valid_ca", rootCAs: wrongPool},
			{name: "untrusted_ca", rootCAs: trustedOtherPool},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
					publicOnly: true,
					endpoint:   "wss://relay.test.example/v1/host",
					getenv:     envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr}),
					sysProxy:   emptySystemProxyResolver(),
					rootCAs:    tc.rootCAs,
				})
				if err != nil {
					t.Fatalf("relayDialerForLinkWithOptions: %v", err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				conn, resp, err := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if conn != nil {
					_ = conn.Close()
					t.Fatalf("%s: unexpectedly accepted invalid TLS certificate", tc.name)
				}
				if err == nil {
					t.Fatalf("%s: expected TLS verification error", tc.name)
				}
			})
		}
	})

	t.Run("http_302_redirect_to_private_target_blocked_at_relay_and_proxy", func(t *testing.T) {
		t.Parallel()
		var victimHits atomic.Int32
		victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			victimHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer victim.Close()

		// 1. Relay responds with HTTP 302 pointing at loopback victim.
		cert, pool, _ := generateTestRelayCert(t, []string{"relay.test.example"})
		redirectMux := http.NewServeMux()
		redirectMux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, victim.URL+"/internal", http.StatusFound)
		})
		redirectBackend := startTestTLSRelayServer(t, cert, redirectMux)
		proxy := startTestConnectProxy(t, map[string]string{
			"relay.test.example:443": redirectBackend,
		})

		dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
			publicOnly: true,
			endpoint:   "wss://relay.test.example/v1/host",
			getenv:     envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr}),
			sysProxy:   emptySystemProxyResolver(),
			rootCAs:    pool,
		})
		if err != nil {
			t.Fatalf("relayDialerForLinkWithOptions: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		conn, resp, err := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		if !errors.Is(err, websocket.ErrBadHandshake) {
			t.Fatalf("relay 302 err = %v, want websocket.ErrBadHandshake", err)
		}

		// 2. Proxy itself answers CONNECT with HTTP 302 pointing at loopback victim.
		proxy.mu.Lock()
		proxy.customStatus = "302 Found"
		proxy.customHeaders = "Location: " + victim.URL + "/proxy-redirect\r\n"
		proxy.mu.Unlock()

		conn2, resp2, err2 := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
		if resp2 != nil && resp2.Body != nil {
			_ = resp2.Body.Close()
		}
		if conn2 != nil {
			_ = conn2.Close()
		}
		if err2 == nil {
			t.Fatal("proxy 302 CONNECT unexpectedly succeeded")
		}
		if victimHits.Load() != 0 {
			t.Fatalf("private redirect target received %d hits, want 0", victimHits.Load())
		}
	})

	t.Run("disallowed_explicit_proxy_urls_fail_closed", func(t *testing.T) {
		t.Parallel()
		for _, badProxy := range []string{
			"http://169.254.169.254:80",
			"http://198.18.0.1:7890",
			"http://metadata.google.internal:80",
			"ftp://127.0.0.1:7890",
			"http://127.0.0.1:99999",
		} {
			dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
				publicOnly: true,
				endpoint:   "wss://relay.test.example/v1/host",
				getenv:     envMap(map[string]string{"HTTPS_PROXY": badProxy}),
				sysProxy:   emptySystemProxyResolver(),
			})
			if err != nil {
				t.Fatalf("relayDialerForLinkWithOptions(%q): %v", badProxy, err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			_, resp, dialErr := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
			cancel()
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(dialErr, errRelayProxyConfig) {
				t.Fatalf("badProxy %q dialErr = %v, want errRelayProxyConfig", badProxy, dialErr)
			}
		}
	})
}

// Scenario D: Air-Gapped mode blocks all outbound proxy connections across
// pre-dial, post-construction/pre-DialContext, and genuine in-flight CONNECT
// toggles (both global airgap.SetEnabled and per-Gateway SetAirGapped).
func TestRelayAirGappedBlocksLoopbackProxyWithZeroConnections(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	proxy := startTestConnectProxy(t, map[string]string{})
	_, proxyPort, err := net.SplitHostPort(proxy.addr)
	if err != nil {
		t.Fatal(err)
	}
	var sysProbes atomic.Int32
	sysResolver := newSystemProxyResolver(time.Minute, time.Second, time.Now, func(context.Context) (systemProxyConfig, error) {
		sysProbes.Add(1)
		return parseDarwinScutilProxy("HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : " + proxyPort + "\n"), nil
	})

	t.Setenv("HTTPS_PROXY", "http://"+proxy.addr)

	// 1. Pre-dial per-Gateway Air-Gapped mode.
	ledger := &networkactivity.Ledger{}
	key, err := NewStaticKey(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{
		Key:            key,
		ComputerName:   "AirgapProxyHost",
		ActivityLedger: ledger,
	}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	gw.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
		opts.sysProxy = sysResolver
		return opts
	}
	gw.SetAirGapped(true)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err = gw.relayControl(ctx, &relayLink{url: "wss://relay.test.example", publicOnly: true})
	if !errors.Is(err, networkactivity.ErrBlocked) {
		t.Fatalf("gateway airgap relayControl err = %v, want networkactivity.ErrBlocked", err)
	}

	// 2. Pre-dial global airgap.SetEnabled(true) with direct dialer construction.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	dialer, err := relayDialerForLinkWithOptions(ctx, relayDialOptions{
		publicOnly: true,
		endpoint:   "wss://relay.test.example/v1/host",
		ledger:     ledger,
		sysProxy:   sysResolver,
	})
	if err != nil {
		t.Fatalf("relayDialerForLinkWithOptions under airgap: %v", err)
	}
	_, resp, dialErr := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(dialErr, airgap.ErrBlocked) {
		t.Fatalf("global airgap DialContext err = %v, want airgap.ErrBlocked", dialErr)
	}

	// 3. Post-construction / pre-DialContext toggle: dialer constructed with
	// Air-Gapped OFF, then enabled before DialContext starts.
	if _, err := airgap.SetEnabled(false, "test", false); err != nil {
		t.Fatal(err)
	}
	preBuiltDialer, err := relayDialerForLinkWithOptions(ctx, relayDialOptions{
		publicOnly: true,
		endpoint:   "wss://relay.test.example/v1/host",
		ledger:     ledger,
		getenv:     envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr}),
		sysProxy:   emptySystemProxyResolver(),
	})
	if err != nil {
		t.Fatalf("preBuiltDialer: %v", err)
	}
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	_, resp2, dialErr2 := preBuiltDialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
	if resp2 != nil && resp2.Body != nil {
		_ = resp2.Body.Close()
	}
	if !errors.Is(dialErr2, airgap.ErrBlocked) {
		t.Fatalf("post-construction/pre-DialContext airgap err = %v, want airgap.ErrBlocked", dialErr2)
	}

	if proxy.acceptHits.Load() != 0 || proxy.connectHits.Load() != 0 {
		t.Fatalf("loopback proxy received accept=%d connect=%d before in-flight tests, want 0/0",
			proxy.acceptHits.Load(), proxy.connectHits.Load())
	}
	if sysProbes.Load() != 0 {
		t.Fatalf("fixture system proxy probed %d times under Air-Gapped mode, want 0", sysProbes.Load())
	}
	if gotBlocked := countBlockedRelayEvents(ledger); gotBlocked < 3 {
		t.Fatalf("expected >= 3 blocked relay events in ledger, got %d", gotBlocked)
	}

	// 4. Genuine in-flight / mid-dial toggle during active CONNECT handshake
	// (global airgap.SetEnabled(true) AND per-Gateway gw.SetAirGapped(true)).
	for _, tc := range []struct {
		name      string
		useGlobal bool
	}{
		{name: "in_flight_mid_dial_global_airgap", useGlobal: true},
		{name: "in_flight_mid_dial_gateway_airgap", useGlobal: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := airgap.SetEnabled(false, "test", false); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

			var backendHits atomic.Int32
			cert, pool, _ := generateTestRelayCert(t, []string{"relay.test.example"})
			mux := http.NewServeMux()
			mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
				backendHits.Add(1)
				u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
				if c, upErr := u.Upgrade(w, r, nil); upErr == nil {
					_ = c.Close()
				}
			})
			backendAddr := startTestTLSRelayServer(t, cert, mux)

			connectEntered := make(chan struct{}, 1)
			releaseProxy := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseProxy) }) }
			defer release()

			proxyHandlerDone := make(chan struct{}, 1)
			inFlightProxy := startTestConnectProxy(t, map[string]string{
				"relay.test.example:443": backendAddr,
			})
			inFlightProxy.mu.Lock()
			inFlightProxy.beforeConnect = func(string) {
				select {
				case connectEntered <- struct{}{}:
				default:
				}
				<-releaseProxy
			}
			inFlightProxy.onConnDone = func() {
				select {
				case proxyHandlerDone <- struct{}{}:
				default:
				}
			}
			inFlightProxy.mu.Unlock()

			subLedger := &networkactivity.Ledger{}
			subKey, keyErr := NewStaticKey(make([]byte, 32))
			if keyErr != nil {
				t.Fatal(keyErr)
			}
			subGW := New(Config{
				Key:            subKey,
				ComputerName:   "MidDialAirgapHost",
				ActivityLedger: subLedger,
			}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
			subGW.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
				opts.rootCAs = pool
				opts.getenv = envMap(map[string]string{"HTTPS_PROXY": "http://" + inFlightProxy.addr})
				opts.sysProxy = emptySystemProxyResolver()
				return opts
			}

			dialCtx, dialCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer dialCancel()
			errCh := make(chan error, 1)
			go func() {
				errCh <- subGW.relayControl(dialCtx, &relayLink{
					url:        "wss://relay.test.example",
					publicOnly: true,
				})
			}()

			// Wait until CONNECT has genuinely reached the loopback proxy and is paused in flight.
			select {
			case <-connectEntered:
			case dialErr := <-errCh:
				t.Fatalf("dial returned before reaching CONNECT barrier: %v", dialErr)
			case <-time.After(2 * time.Second):
				t.Fatal("timed out waiting for in-flight CONNECT to reach proxy barrier")
			}

			// Flip Air-Gapped ON while CONNECT is genuinely in flight.
			if tc.useGlobal {
				if _, err := airgap.SetEnabled(true, "test", false); err != nil {
					t.Fatal(err)
				}
			} else {
				subGW.SetAirGapped(true)
			}

			// Dial must abort promptly BEFORE releaseProxy is closed.
			select {
			case gotErr := <-errCh:
				if !errors.Is(gotErr, airgap.ErrBlocked) {
					t.Fatalf("%s err = %v, want airgap.ErrBlocked", tc.name, gotErr)
				}
			case <-time.After(time.Second):
				t.Fatalf("%s: in-flight CONNECT did not abort promptly on Air-Gapped toggle", tc.name)
			}

			// Release the CONNECT barrier and join the proxy handler BEFORE
			// asserting post-release client payload and backend request counts.
			release()
			select {
			case <-proxyHandlerDone:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s: timed out waiting for proxy connection handler to finish after release", tc.name)
			}

			if inFlightProxy.acceptHits.Load() != 1 || inFlightProxy.connectHits.Load() != 1 {
				t.Fatalf("%s: expected 1 proxy TCP accept and 1 CONNECT, got accept=%d connect=%d",
					tc.name, inFlightProxy.acceptHits.Load(), inFlightProxy.connectHits.Load())
			}
			if gotBytes := inFlightProxy.postReleaseClientBytes.Load(); gotBytes != 0 {
				t.Fatalf("%s: proxy forwarded %d client byte(s) after Air-Gapped toggle, want 0", tc.name, gotBytes)
			}
			if backendHits.Load() != 0 {
				t.Fatalf("%s: relay backend received %d HTTP/WS request(s) after mid-dial Air-Gapped toggle, want 0", tc.name, backendHits.Load())
			}
			if gotBlocked := countBlockedRelayEvents(subLedger); gotBlocked < 1 {
				t.Fatalf("%s: expected >= 1 blocked relay ledger event, got %d", tc.name, gotBlocked)
			}
		})
	}
}

func countBlockedRelayEvents(ledger *networkactivity.Ledger) int {
	n := 0
	for _, ev := range ledger.Snapshot("") {
		if ev.Source == networkactivity.SourceRelay && ev.State == "blocked" && ev.Boundary == "blocked" && ev.Sent == 0 && ev.Received == 0 {
			n++
		}
	}
	return n
}

// Scenario E: Credentialed HTTPS_PROXY=http://user:secret@127.0.0.1:<port>
// never leaks username, password, or basic auth token in errors or slog logs.
func TestRelayProxyErrorAndLogNeverLeakCredentials(t *testing.T) {
	t.Parallel()

	proxy := startTestConnectProxy(t, map[string]string{})
	basicToken := base64.StdEncoding.EncodeToString([]byte("user:secret"))
	proxy.mu.Lock()
	// Hostile/verbose proxy echoing credentials in the HTTP status line.
	proxy.customStatus = "407 Proxy Auth Failed for user:secret (" + basicToken + ")"
	proxy.mu.Unlock()

	closedLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedAddr := closedLn.Addr().String()
	_ = closedLn.Close()

	cases := []struct {
		name     string
		proxyEnv string
	}{
		{name: "proxy_407_echoing_credentials", proxyEnv: "http://user:secret@" + proxy.addr},
		{name: "proxy_connection_refused", proxyEnv: "http://user:secret@" + closedAddr},
		{name: "disallowed_proxy_scheme", proxyEnv: "ftp://user:secret@127.0.0.1:7890"},
		{name: "disallowed_proxy_imds", proxyEnv: "http://user:secret@169.254.169.254:80"},
		{name: "malformed_proxy_port", proxyEnv: "http://user:secret@127.0.0.1:badport"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var logBuf bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
			key, keyErr := NewStaticKey(make([]byte, 32))
			if keyErr != nil {
				t.Fatal(keyErr)
			}
			gw := New(Config{
				Key:          key,
				ComputerName: "RedactHost",
			}, http.NotFoundHandler(), nil, logger)
			gw.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
				opts.getenv = envMap(map[string]string{"HTTPS_PROXY": tc.proxyEnv})
				opts.sysProxy = emptySystemProxyResolver()
				return opts
			}

			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			dialErr := gw.relayControl(ctx, &relayLink{
				url:        "wss://relay.test.example",
				publicOnly: true,
			})
			if dialErr == nil {
				t.Fatalf("%s: expected error, got nil", tc.name)
			}
			logger.Warn("mobile.relay_disconnected", "relay", "wss://relay.test.example", "error", dialErr)

			checkNoSecret := func(label, text string) {
				t.Helper()
				for _, forbidden := range []string{"user", "secret", basicToken} {
					if strings.Contains(text, forbidden) {
						t.Fatalf("%s leaked %q in %q", label, forbidden, text)
					}
				}
			}
			checkNoSecret("error", dialErr.Error())
			if unwrapped := errors.Unwrap(dialErr); unwrapped != nil {
				checkNoSecret("unwrapped error", unwrapped.Error())
			}
			checkNoSecret("slog JSON", logBuf.String())
		})
	}
}

func TestRelaySystemProxyExceptionsRespectWSSPort(t *testing.T) {
	t.Parallel()
	resolver := newSystemProxyResolver(0, 0, nil, func(context.Context) (systemProxyConfig, error) {
		return parseWindowsInternetSettingsProxy(true, "127.0.0.1:7890",
			"relay.test.example:443;*.mesh.example:8443;all.test.example"), nil
	})
	for _, tc := range []struct {
		authority string
		wantProxy bool
	}{
		{"relay.test.example", false},
		{"relay.test.example:443", false},
		{"relay.test.example:8443", true},
		{"relay.mesh.example", true},
		{"relay.mesh.example:8443", false},
		{"all.test.example:8443", false},
	} {
		t.Run(tc.authority, func(t *testing.T) {
			target, err := validateProxyRelayTarget("wss://" + tc.authority + "/v1/host")
			if err != nil {
				t.Fatal(err)
			}
			choice, err := resolveRelayProxy(t.Context(), target, func(string) string { return "" }, resolver)
			if err != nil {
				t.Fatal(err)
			}
			if got := choice != nil; got != tc.wantProxy {
				t.Errorf("using system proxy = %v, want %v", got, tc.wantProxy)
			}
		})
	}
}

func TestRelayProxyExceptionNormalizationAndEdgeCases(t *testing.T) {
	t.Parallel()

	t.Run("matchesProxyException", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name       string
			authority  string
			exceptions []string
			want       bool
		}{
			// 1. Leading-zero numeric ports (domain and IPv6 brackets).
			{
				name:       "leading_zero_port_matches_default_wss_port",
				authority:  "relay.test.example",
				exceptions: []string{"relay.test.example:0443"},
				want:       true,
			},
			{
				name:       "leading_zero_port_matches_explicit_port",
				authority:  "relay.test.example:443",
				exceptions: []string{"relay.test.example:000443"},
				want:       true,
			},
			{
				name:       "leading_zero_custom_port_matches",
				authority:  "relay.test.example:8443",
				exceptions: []string{"relay.test.example:08443"},
				want:       true,
			},
			{
				name:       "leading_zero_target_port_matches_canonical_exception",
				authority:  "relay.test.example:0443",
				exceptions: []string{"relay.test.example:443"},
				want:       true,
			},
			{
				name:       "leading_zero_port_mismatch_does_not_bypass",
				authority:  "relay.test.example:8443",
				exceptions: []string{"relay.test.example:0443"},
				want:       false,
			},
			{
				name:       "ipv6_bracketed_leading_zero_port_matches",
				authority:  "[::1]:443",
				exceptions: []string{"[::1]:0443"},
				want:       true,
			},
			{
				name:       "ipv6_bracketed_unexpanded_matches_canonical",
				authority:  "[0:0:0:0:0:0:0:1]:0443",
				exceptions: []string{"[::1]:443"},
				want:       true,
			},
			{
				name:       "ipv6_bracketed_port_mismatch_does_not_bypass",
				authority:  "[::1]:8443",
				exceptions: []string{"[::1]:0443"},
				want:       false,
			},
			// Invalid ports rejected fail-closed.
			{
				name:       "invalid_port_zero_rejected",
				authority:  "relay.test.example",
				exceptions: []string{"relay.test.example:0", "relay.test.example:0000"},
				want:       false,
			},
			{
				name:       "invalid_port_above_65535_rejected",
				authority:  "relay.test.example:443",
				exceptions: []string{"relay.test.example:65536", "relay.test.example:99999"},
				want:       false,
			},
			{
				name:       "invalid_port_negative_sign_alpha_empty_rejected",
				authority:  "relay.test.example:443",
				exceptions: []string{"relay.test.example:-1", "relay.test.example:+443", "relay.test.example:abc", "relay.test.example:"},
				want:       false,
			},
			{
				name:       "invalid_target_port_rejected_fail_closed",
				authority:  "relay.test.example:65536",
				exceptions: []string{"*"},
				want:       false,
			},
			{
				name:       "invalid_target_port_zero_rejected_fail_closed",
				authority:  "relay.test.example:0",
				exceptions: []string{"relay.test.example:*"},
				want:       false,
			},
			{
				name:       "extra_colon_in_exception_rejected",
				authority:  "relay.test.example:443",
				exceptions: []string{"relay.test.example:443:443"},
				want:       false,
			},

			// 2. Wildcard port :*.
			{
				name:       "wildcard_port_matches_default_port",
				authority:  "relay.test.example",
				exceptions: []string{"relay.test.example:*"},
				want:       true,
			},
			{
				name:       "wildcard_port_matches_custom_port",
				authority:  "relay.test.example:8443",
				exceptions: []string{"relay.test.example:*"},
				want:       true,
			},
			{
				name:       "wildcard_port_ipv6_matches_any_port",
				authority:  "[::1]:8443",
				exceptions: []string{"[::1]:*"},
				want:       true,
			},
			{
				name:       "wildcard_port_with_wildcard_subdomain_matches",
				authority:  "relay.test.example:9443",
				exceptions: []string{"*.test.example:*"},
				want:       true,
			},
			{
				name:       "wildcard_port_with_leading_dot_subdomain_matches",
				authority:  "relay.test.example:9443",
				exceptions: []string{".test.example:*"},
				want:       true,
			},
			{
				name:       "wildcard_host_and_wildcard_port_matches",
				authority:  "relay.test.example:9443",
				exceptions: []string{"*:*"},
				want:       true,
			},
			{
				name:       "wildcard_port_does_not_match_other_host",
				authority:  "other.example.org:443",
				exceptions: []string{"relay.test.example:*"},
				want:       false,
			},
			{
				name:       "malformed_wildcard_ports_rejected",
				authority:  "relay.test.example:443",
				exceptions: []string{"relay.test.example:**", "relay.test.example:44*", "relay.test.example:*43", ":*"},
				want:       false,
			},

			// 3. WinINET scheme prefix.
			{
				name:       "wininet_https_scheme_matches_default_port",
				authority:  "relay.test.example",
				exceptions: []string{"https://relay.test.example"},
				want:       true,
			},
			{
				name:       "wininet_https_scheme_uppercase_matches",
				authority:  "relay.test.example:8443",
				exceptions: []string{"HTTPS://RELAY.TEST.EXAMPLE"},
				want:       true,
			},
			{
				name:       "wininet_https_scheme_with_leading_zero_port",
				authority:  "relay.test.example",
				exceptions: []string{"https://relay.test.example:0443"},
				want:       true,
			},
			{
				name:       "wininet_https_scheme_with_mismatched_port_does_not_bypass",
				authority:  "relay.test.example:8443",
				exceptions: []string{"https://relay.test.example:443"},
				want:       false,
			},
			{
				name:       "wininet_https_scheme_with_wildcard_port",
				authority:  "relay.test.example:8443",
				exceptions: []string{"https://relay.test.example:*"},
				want:       true,
			},
			{
				name:       "wininet_wss_scheme_matches",
				authority:  "relay.test.example:8443",
				exceptions: []string{"wss://relay.test.example:08443"},
				want:       true,
			},
			{
				name:       "wininet_https_scheme_with_wildcard_host_and_ipv6",
				authority:  "[::1]:443",
				exceptions: []string{"https://[::1]:0443"},
				want:       true,
			},
			{
				name:       "wininet_http_scheme_does_not_bypass_wss_target",
				authority:  "relay.test.example:8080",
				exceptions: []string{"http://relay.test.example:8080", "http://relay.test.example"},
				want:       false,
			},
			{
				name:       "wininet_ws_and_ftp_schemes_do_not_bypass_wss_target",
				authority:  "relay.test.example",
				exceptions: []string{"ws://relay.test.example", "ftp://relay.test.example"},
				want:       false,
			},
			{
				name:       "wininet_malformed_scheme_path_userinfo_rejected",
				authority:  "relay.test.example",
				exceptions: []string{"://relay.test.example", "https://", "https://relay.test.example/v1/host", "https://user:pass@relay.test.example"},
				want:       false,
			},
			{
				name:       "wininet_scheme_with_cidr_like_path_rejected",
				authority:  "10.1.2.3:443",
				exceptions: []string{"https://10.0.0.0/8"},
				want:       false,
			},

			// 4. Trailing DNS root dot (FQDN) and malformed dots/CIDR/IP preservation.
			{
				name:       "fqdn_target_root_dot_matches_plain_exception",
				authority:  "relay.test.example.",
				exceptions: []string{"relay.test.example"},
				want:       true,
			},
			{
				name:       "plain_target_matches_fqdn_exception_root_dot",
				authority:  "relay.test.example",
				exceptions: []string{"relay.test.example."},
				want:       true,
			},
			{
				name:       "fqdn_both_sides_with_scheme_and_leading_zero_port",
				authority:  "relay.test.example.:0443",
				exceptions: []string{"https://relay.test.example.:443"},
				want:       true,
			},
			{
				name:       "fqdn_target_matches_wildcard_and_leading_dot_fqdn_exceptions",
				authority:  "relay.test.example.",
				exceptions: []string{"*.test.example."},
				want:       true,
			},
			{
				name:       "bare_dot_and_wildcard_dot_do_not_match",
				authority:  "relay.test.example",
				exceptions: []string{".", "..", "*.", "*.:443", ".:443"},
				want:       false,
			},
			{
				name:       "double_dot_exception_rejected_fail_closed",
				authority:  "relay.test.example",
				exceptions: []string{"relay.test.example..", "relay..test.example"},
				want:       false,
			},
			{
				name:       "double_dot_target_rejected_fail_closed",
				authority:  "relay.test.example..",
				exceptions: []string{"relay.test.example", "*"},
				want:       false,
			},
			{
				name:       "ip_literal_with_trailing_dot_rejected",
				authority:  "127.0.0.1:443",
				exceptions: []string{"127.0.0.1.", "::1."},
				want:       false,
			},
			{
				name:       "cidr_exceptions_preserved_for_ip_targets",
				authority:  "10.20.30.40:443",
				exceptions: []string{"10.0.0.0/8"},
				want:       true,
			},
			{
				name:       "cidr_ipv6_exception_preserved",
				authority:  "[::1]:8443",
				exceptions: []string{"::1/128"},
				want:       true,
			},
			{
				name:       "cidr_exception_does_not_match_unrelated_ip_or_domain",
				authority:  "relay.test.example:443",
				exceptions: []string{"10.0.0.0/8", "10.0.0.0/8."},
				want:       false,
			},
			{
				name:       "subdomain_exception_does_not_match_suffix_spoofed_host",
				authority:  "eviltest.example:443",
				exceptions: []string{"*.test.example", ".test.example"},
				want:       false,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				if got := matchesProxyException(tc.authority, tc.exceptions); got != tc.want {
					t.Errorf("matchesProxyException(%q, %v) = %v, want %v", tc.authority, tc.exceptions, got, tc.want)
				}
			})
		}
	})

	t.Run("no_proxy_and_resolveRelayProxy_end_to_end", func(t *testing.T) {
		t.Parallel()
		sysResolver := fixedSystemProxyResolver(parseWindowsInternetSettingsProxy(
			true,
			"127.0.0.1:7890",
			"relay.test.example:0443;wild.test.example:*;https://wininet.test.example;wss://wss-only.test.example:08443;http://http-only.test.example:8080;fqdn.test.example.",
		))

		cases := []struct {
			name      string
			endpoint  string
			env       map[string]string
			wantProxy bool
		}{
			{
				name:      "fqdn_target_matches_no_proxy_without_root_dot",
				endpoint:  "wss://relay.test.example./v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "relay.test.example"},
				wantProxy: false,
			},
			{
				name:      "plain_target_matches_no_proxy_with_root_dot",
				endpoint:  "wss://relay.test.example/v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "relay.test.example."},
				wantProxy: false,
			},
			{
				name:      "no_proxy_leading_zero_port_matches_default_wss_port",
				endpoint:  "wss://relay.test.example/v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "relay.test.example:0443"},
				wantProxy: false,
			},
			{
				name:      "no_proxy_wildcard_port_matches_custom_wss_port",
				endpoint:  "wss://relay.test.example:8443/v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "relay.test.example:*"},
				wantProxy: false,
			},
			{
				name:      "no_proxy_invalid_ports_and_dots_do_not_bypass",
				endpoint:  "wss://other.test.example/v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "other.test.example:0,other.test.example:65536,other.test.example:abc,other.test.example:-1,.,other.test.example.."},
				wantProxy: true,
			},
			{
				name:      "no_proxy_cidr_and_domain_coexist",
				endpoint:  "wss://relay.test.example./v1/host",
				env:       map[string]string{"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "10.0.0.0/8,relay.test.example"},
				wantProxy: false,
			},
			{
				name:      "system_proxy_leading_zero_port_bypasses_default_port",
				endpoint:  "wss://relay.test.example/v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
			{
				name:      "system_proxy_leading_zero_port_does_not_bypass_other_port",
				endpoint:  "wss://relay.test.example:8443/v1/host",
				env:       map[string]string{},
				wantProxy: true,
			},
			{
				name:      "system_proxy_wildcard_port_bypasses_any_port",
				endpoint:  "wss://wild.test.example:9443/v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
			{
				name:      "system_proxy_wininet_https_prefix_bypasses",
				endpoint:  "wss://wininet.test.example/v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
			{
				name:      "system_proxy_wininet_wss_prefix_with_leading_zero_port_bypasses",
				endpoint:  "wss://wss-only.test.example:8443/v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
			{
				name:      "system_proxy_wininet_http_prefix_does_not_bypass_wss",
				endpoint:  "wss://http-only.test.example:8080/v1/host",
				env:       map[string]string{},
				wantProxy: true,
			},
			{
				name:      "system_proxy_fqdn_exception_bypasses_plain_target",
				endpoint:  "wss://fqdn.test.example/v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
			{
				name:      "system_proxy_fqdn_target_bypasses_plain_exception",
				endpoint:  "wss://relay.test.example./v1/host",
				env:       map[string]string{},
				wantProxy: false,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				target, err := validateProxyRelayTarget(tc.endpoint)
				if err != nil {
					t.Fatalf("validateProxyRelayTarget(%q): %v", tc.endpoint, err)
				}
				choice, err := resolveRelayProxy(t.Context(), target, envMap(tc.env), sysResolver)
				if err != nil {
					t.Fatalf("resolveRelayProxy(%q): %v", tc.endpoint, err)
				}
				if got := choice != nil; got != tc.wantProxy {
					t.Errorf("using proxy = %v, want %v", got, tc.wantProxy)
				}
			})
		}

		t.Run("double_dot_target_rejected_by_validateProxyRelayTarget", func(t *testing.T) {
			t.Parallel()
			if _, err := validateProxyRelayTarget("wss://relay.test.example../v1/host"); !errors.Is(err, errRelayProxyTarget) {
				t.Fatalf("err = %v, want errRelayProxyTarget", err)
			}
		})
	})

	t.Run("isNoProxyMatch_direct_edge_cases", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name    string
			rawURL  string
			noProxy string
			want    bool
		}{
			{
				name:    "fqdn_target_matches_plain_no_proxy",
				rawURL:  "wss://relay.test.example./v1/host",
				noProxy: "relay.test.example",
				want:    true,
			},
			{
				name:    "plain_target_matches_fqdn_no_proxy",
				rawURL:  "wss://relay.test.example/v1/host",
				noProxy: "relay.test.example.",
				want:    true,
			},
			{
				name:    "leading_zero_port_matches",
				rawURL:  "wss://relay.test.example/v1/host",
				noProxy: "relay.test.example:0443",
				want:    true,
			},
			{
				name:    "wildcard_port_matches_custom_port",
				rawURL:  "wss://relay.test.example:8443/v1/host",
				noProxy: "relay.test.example:*",
				want:    true,
			},
			{
				name:    "ipv4_cidr_preserved",
				rawURL:  "https://10.20.30.40/v1/host",
				noProxy: "10.0.0.0/8",
				want:    true,
			},
			{
				name:    "ipv6_bracketed_leading_zero_port",
				rawURL:  "https://[2001:db8::1]:8443/v1/host",
				noProxy: "[2001:db8::1]:08443",
				want:    true,
			},
			{
				name:    "ipv6_bracketed_wildcard_port",
				rawURL:  "https://[2001:db8::1]:8443/v1/host",
				noProxy: "[2001:db8::1]:*",
				want:    true,
			},
			{
				name:    "bare_dot_and_double_dot_do_not_bypass",
				rawURL:  "wss://relay.test.example./v1/host",
				noProxy: ".,..,relay.test.example..",
				want:    false,
			},
			{
				name:    "invalid_ports_do_not_bypass",
				rawURL:  "wss://relay.test.example/v1/host",
				noProxy: "relay.test.example:0,relay.test.example:65536,relay.test.example:abc,relay.test.example:-1",
				want:    false,
			},
			{
				name:    "double_dot_target_fails_closed",
				rawURL:  "wss://relay.test.example../v1/host",
				noProxy: "relay.test.example,*",
				want:    false,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				u, err := url.Parse(tc.rawURL)
				if err != nil {
					t.Fatalf("url.Parse(%q): %v", tc.rawURL, err)
				}
				if got := isNoProxyMatch(u, tc.noProxy); got != tc.want {
					t.Errorf("isNoProxyMatch(%q, %q) = %v, want %v", tc.rawURL, tc.noProxy, got, tc.want)
				}
			})
		}
	})
}

// Scenario F: macOS `scutil --proxy` and Windows Internet Settings parsing,
// loopback-only enforcement, ExceptionsList matching, safe malformed fallback,
// TTL caching, concurrent coalescing, and bounded timeout.
func TestDarwinScutilAndWindowsSystemProxyParsingCacheAndTimeout(t *testing.T) {
	t.Parallel()

	t.Run("scutil_https_enable_and_exceptions", func(t *testing.T) {
		t.Parallel()
		sample := `<dictionary> {
  ExceptionsList : <array> {
    0 : *zhihu.com
    1 : localhost
    2 : *.local
    3 : bypass.example.com
  }
  HTTPEnable : 1
  HTTPPort : 7891
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}`
		cfg := parseDarwinScutilProxy(sample)
		if cfg.proxyURL == nil || cfg.proxyURL.String() != "http://127.0.0.1:7890" {
			t.Fatalf("proxyURL = %v, want http://127.0.0.1:7890", cfg.proxyURL)
		}
		if !matchesProxyException("bypass.example.com", cfg.exceptionsList) {
			t.Fatal("expected bypass.example.com to match ExceptionsList")
		}
		if !matchesProxyException("www.zhihu.com", cfg.exceptionsList) {
			t.Fatal("expected www.zhihu.com to match *zhihu.com")
		}
		if matchesProxyException("relay.test.example", cfg.exceptionsList) {
			t.Fatal("relay.test.example should not match ExceptionsList")
		}
	})

	t.Run("scutil_http_fallback_when_https_disabled", func(t *testing.T) {
		t.Parallel()
		sample := `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
}`
		cfg := parseDarwinScutilProxy(sample)
		if cfg.proxyURL == nil || cfg.proxyURL.String() != "http://127.0.0.1:7890" {
			t.Fatalf("proxyURL = %v, want http://127.0.0.1:7890", cfg.proxyURL)
		}
	})

	t.Run("scutil_ipv6_and_localhost_loopback_accepted", func(t *testing.T) {
		t.Parallel()
		cfg6 := parseDarwinScutilProxy("HTTPSEnable : 1\nHTTPSProxy : ::1\nHTTPSPort : 7890\n")
		if cfg6.proxyURL == nil || cfg6.proxyURL.String() != "http://[::1]:7890" {
			t.Fatalf("IPv6 loopback proxyURL = %v, want http://[::1]:7890", cfg6.proxyURL)
		}
		cfgLocal := parseDarwinScutilProxy("HTTPEnable : 1\nHTTPProxy : localhost\nHTTPPort : 8888\n")
		if cfgLocal.proxyURL == nil || cfgLocal.proxyURL.String() != "http://localhost:8888" {
			t.Fatalf("localhost proxyURL = %v, want http://localhost:8888", cfgLocal.proxyURL)
		}
	})

	t.Run("scutil_non_loopback_proxies_ignored", func(t *testing.T) {
		t.Parallel()
		for _, host := range []string{
			"192.168.1.5",
			"10.0.0.2",
			"198.18.0.1",
			"169.254.169.254",
			"proxy.corp.example",
			"api.localhost",
			"::ffff:127.0.0.1",
			"0.0.0.0",
		} {
			raw := "HTTPSEnable : 1\nHTTPSProxy : " + host + "\nHTTPSPort : 7890\nHTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890\n"
			cfg := parseDarwinScutilProxy(raw)
			if cfg.proxyURL != nil {
				t.Fatalf("non-loopback HTTPSProxy %q was not ignored: got %v", host, cfg.proxyURL)
			}
		}
	})

	t.Run("scutil_malformed_and_oversized_degrade_safely", func(t *testing.T) {
		t.Parallel()
		for _, bad := range []string{
			"",
			"garbage without colons\n{{{",
			"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 0\n",
			"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 99999\n",
			"HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : notaport\n",
			"HTTPSEnable : 1\nHTTPSProxy : user:pass@127.0.0.1\nHTTPSPort : 7890\n",
			strings.Repeat("x", maxSystemProxyOutputBytes+1024),
		} {
			cfg := parseDarwinScutilProxy(bad)
			if cfg.proxyURL != nil {
				t.Fatalf("malformed scutil input produced non-nil proxy %v", cfg.proxyURL)
			}
		}
	})

	t.Run("windows_internet_settings_parser", func(t *testing.T) {
		t.Parallel()
		cfg := parseWindowsInternetSettingsProxy(true, "http=127.0.0.1:7891;https=127.0.0.1:7890", "localhost;*.bypass.example;<local>")
		if cfg.proxyURL == nil || cfg.proxyURL.String() != "http://127.0.0.1:7890" {
			t.Fatalf("windows https proxy = %v, want http://127.0.0.1:7890", cfg.proxyURL)
		}
		if !matchesProxyException("a.bypass.example", cfg.exceptionsList) {
			t.Fatal("expected ProxyOverride entry to match")
		}
		bare := parseWindowsInternetSettingsProxy(true, "127.0.0.1:7890", "")
		if bare.proxyURL == nil || bare.proxyURL.String() != "http://127.0.0.1:7890" {
			t.Fatalf("windows bare proxy = %v, want http://127.0.0.1:7890", bare.proxyURL)
		}
		nonLoopback := parseWindowsInternetSettingsProxy(true, "10.0.0.5:8080", "")
		if nonLoopback.proxyURL != nil {
			t.Fatalf("windows non-loopback proxy was not ignored: %v", nonLoopback.proxyURL)
		}
		disabled := parseWindowsInternetSettingsProxy(false, "127.0.0.1:7890", "")
		if disabled.proxyURL != nil {
			t.Fatalf("windows disabled proxy was not ignored: %v", disabled.proxyURL)
		}
	})

	t.Run("cache_ttl_and_concurrent_coalescing", func(t *testing.T) {
		t.Parallel()
		var (
			clockMu sync.Mutex
			now     = time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
			calls   atomic.Int32
			started = make(chan struct{}, 1)
			release = make(chan struct{})
		)
		resolver := newSystemProxyResolver(
			10*time.Second,
			time.Second,
			func() time.Time {
				clockMu.Lock()
				defer clockMu.Unlock()
				return now
			},
			func(context.Context) (systemProxyConfig, error) {
				n := calls.Add(1)
				if n == 1 {
					select {
					case started <- struct{}{}:
					default:
					}
					<-release
				}
				return parseDarwinScutilProxy("HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n"), nil
			},
		)

		var wg sync.WaitGroup
		results := make([]systemProxyConfig, 4)
		for i := range results {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx] = resolver.Resolve(context.Background())
			}(i)
		}
		<-started
		time.Sleep(15 * time.Millisecond)
		close(release)
		wg.Wait()

		if calls.Load() != 1 {
			t.Fatalf("concurrent resolves invoked probe %d times, want 1", calls.Load())
		}
		for i, res := range results {
			if res.proxyURL == nil || res.proxyURL.String() != "http://127.0.0.1:7890" {
				t.Fatalf("results[%d] = %v, want http://127.0.0.1:7890", i, res.proxyURL)
			}
		}

		// Within TTL -> cached hit.
		_ = resolver.Resolve(context.Background())
		if calls.Load() != 1 {
			t.Fatalf("within-TTL resolve invoked probe %d times, want 1", calls.Load())
		}

		// Past TTL -> refreshes.
		clockMu.Lock()
		now = now.Add(11 * time.Second)
		clockMu.Unlock()
		_ = resolver.Resolve(context.Background())
		if calls.Load() != 2 {
			t.Fatalf("post-TTL resolve invoked probe %d times, want 2", calls.Load())
		}
	})

	t.Run("bounded_timeout_degrades_without_blocking", func(t *testing.T) {
		t.Parallel()
		unblock := make(chan struct{})
		defer close(unblock)

		resolver := newSystemProxyResolver(
			10*time.Second,
			40*time.Millisecond,
			time.Now,
			func(ctx context.Context) (systemProxyConfig, error) {
				select {
				case <-ctx.Done():
					return systemProxyConfig{}, ctx.Err()
				case <-unblock:
					return systemProxyConfig{}, nil
				}
			},
		)
		start := time.Now()
		cfg := resolver.Resolve(context.Background())
		elapsed := time.Since(start)
		if cfg.proxyURL != nil {
			t.Fatalf("timed-out probe returned non-nil proxy %v", cfg.proxyURL)
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("timed-out probe took %v, expected bounded timeout near 40ms", elapsed)
		}
	})

	t.Run("bounded_stdout_pipe_cap_rejects_oversized_output", func(t *testing.T) {
		t.Parallel()
		exact, err := readBoundedReader(strings.NewReader(strings.Repeat("a", maxSystemProxyOutputBytes)), maxSystemProxyOutputBytes)
		if err != nil || len(exact) != maxSystemProxyOutputBytes {
			t.Fatalf("exact cap read = (%d, %v), want (%d, nil)", len(exact), err, maxSystemProxyOutputBytes)
		}
		var bytesRead atomic.Int64
		infinite := &countingReader{read: &bytesRead}
		_, overErr := readBoundedReader(infinite, maxSystemProxyOutputBytes)
		if !errors.Is(overErr, errSystemProxyOutputTooLarge) {
			t.Fatalf("oversized read err = %v, want errSystemProxyOutputTooLarge", overErr)
		}
		if got := bytesRead.Load(); got > maxSystemProxyOutputBytes+1 {
			t.Fatalf("bounded reader consumed %d bytes from unbounded stream, want <= %d", got, maxSystemProxyOutputBytes+1)
		}
	})
}

type countingReader struct {
	read *atomic.Int64
}

func (r *countingReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	r.read.Add(int64(len(p)))
	return len(p), nil
}

// Regression test for RFC 6555 dual-stack Happy Eyeballs fallback on direct
// connections through production relayDialerForLinkWithOptions.
func TestRelayDirectDualStackHappyEyeballsFallback(t *testing.T) {
	t.Parallel()

	cert, pool, _ := generateTestRelayCert(t, []string{"relay.test.example"})
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
		u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		conn, err := u.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		kind, msg, readErr := conn.ReadMessage()
		if readErr != nil {
			return
		}
		_ = conn.WriteMessage(kind, append([]byte("direct:"), msg...))
	})
	backendAddr := startTestTLSRelayServer(t, cert, mux)

	const (
		publicIPv4 = "93.184.216.34"
		publicIPv6 = "2606:2800:220:1:248:1893:25c8:1946"
	)

	cases := []struct {
		name          string
		resolved      []netip.Addr
		stalledTarget string
		healthyTarget string
		wantFirstHost string
	}{
		{
			name:          "ipv4_slow_falls_back_to_ipv6_within_budget",
			resolved:      []netip.Addr{netip.MustParseAddr(publicIPv4), netip.MustParseAddr(publicIPv6)},
			stalledTarget: net.JoinHostPort(publicIPv4, "443"),
			healthyTarget: net.JoinHostPort(publicIPv6, "443"),
			wantFirstHost: net.JoinHostPort(publicIPv4, "443"),
		},
		{
			name:          "preserves_ipv6_first_resolver_preference_and_falls_back_to_ipv4",
			resolved:      []netip.Addr{netip.MustParseAddr(publicIPv6), netip.MustParseAddr(publicIPv4)},
			stalledTarget: net.JoinHostPort(publicIPv6, "443"),
			healthyTarget: net.JoinHostPort(publicIPv4, "443"),
			wantFirstHost: net.JoinHostPort(publicIPv6, "443"),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var (
				orderMu       sync.Mutex
				dialOrder     []string
				stalledCancel atomic.Bool
				inFlight      atomic.Int32
			)
			dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
				publicOnly: true,
				endpoint:   "wss://relay.test.example/v1/host",
				getenv:     emptyEnv,
				sysProxy:   emptySystemProxyResolver(),
				rootCAs:    pool,
				directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
					return tc.resolved, nil
				},
				directDial: func(ctx context.Context, network, addr string) (net.Conn, error) {
					inFlight.Add(1)
					defer inFlight.Add(-1)
					orderMu.Lock()
					dialOrder = append(dialOrder, addr)
					orderMu.Unlock()

					if addr == tc.stalledTarget {
						timer := time.NewTimer(850 * time.Millisecond)
						defer timer.Stop()
						select {
						case <-ctx.Done():
							stalledCancel.Store(true)
							return nil, ctx.Err()
						case <-timer.C:
							return nil, context.DeadlineExceeded
						}
					}
					if addr == tc.healthyTarget {
						return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", backendAddr)
					}
					return nil, errors.New("unexpected target: " + addr)
				},
			})
			if err != nil {
				t.Fatalf("relayDialerForLinkWithOptions: %v", err)
			}

			// Total budget (650ms) is strictly shorter than the stalled primary
			// family (850ms) and comfortably above production 300ms FallbackDelay.
			ctx, cancel := context.WithTimeout(context.Background(), 650*time.Millisecond)
			defer cancel()
			start := time.Now()
			conn, resp, dialErr := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
			elapsed := time.Since(start)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if dialErr != nil {
				t.Fatalf("dual-stack fallback dial failed after %v: %v", elapsed, dialErr)
			}
			defer conn.Close()

			if err := conn.WriteMessage(websocket.BinaryMessage, []byte("hello")); err != nil {
				t.Fatalf("WriteMessage: %v", err)
			}
			_, got, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("ReadMessage: %v", err)
			}
			if string(got) != "direct:hello" {
				t.Fatalf("echo = %q, want %q", string(got), "direct:hello")
			}

			orderMu.Lock()
			firstDialed := ""
			if len(dialOrder) > 0 {
				firstDialed = dialOrder[0]
			}
			orderMu.Unlock()

			if firstDialed != tc.wantFirstHost {
				t.Fatalf("first dialed target = %q, want %q (preserve resolver order)", firstDialed, tc.wantFirstHost)
			}
			cleanupDeadline := time.Now().Add(500 * time.Millisecond)
			for time.Now().Before(cleanupDeadline) && (!stalledCancel.Load() || inFlight.Load() != 0) {
				time.Sleep(5 * time.Millisecond)
			}
			if !stalledCancel.Load() {
				t.Fatal("stalled primary family dial was not cancelled after fallback won")
			}
			if active := inFlight.Load(); active != 0 {
				t.Fatalf("leaked %d in-flight dial goroutine(s) after dial returned", active)
			}
		})
	}

	t.Run("primary_fast_failure_wakes_fallback_immediately", func(t *testing.T) {
		t.Parallel()
		dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
			publicOnly: true,
			endpoint:   "wss://relay.test.example/v1/host",
			getenv:     emptyEnv,
			sysProxy:   emptySystemProxyResolver(),
			rootCAs:    pool,
			directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr(publicIPv4), netip.MustParseAddr(publicIPv6)}, nil
			},
			directDial: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
				if addr == net.JoinHostPort(publicIPv4, "443") {
					return nil, errors.New("connection refused")
				}
				return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", backendAddr)
			},
		})
		if err != nil {
			t.Fatalf("relayDialerForLinkWithOptions: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		start := time.Now()
		conn, resp, dialErr := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
		elapsed := time.Since(start)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if dialErr != nil {
			t.Fatalf("fast fallback dial failed: %v", dialErr)
		}
		_ = conn.Close()
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("fast primary failure waited %v for fallback, expected immediate wake (<250ms)", elapsed)
		}
	})

	t.Run("mixed_public_and_fakeip_still_fails_closed", func(t *testing.T) {
		t.Parallel()
		var dialAttempts atomic.Int32
		dialer, err := relayDialerForLinkWithOptions(context.Background(), relayDialOptions{
			publicOnly: true,
			endpoint:   "wss://relay.test.example/v1/host",
			getenv:     emptyEnv,
			sysProxy:   emptySystemProxyResolver(),
			directLookup: func(context.Context, string, string) ([]netip.Addr, error) {
				return []netip.Addr{netip.MustParseAddr(publicIPv4), netip.MustParseAddr("198.18.0.53")}, nil
			},
			directDial: func(context.Context, string, string) (net.Conn, error) {
				dialAttempts.Add(1)
				return nil, errors.New("should not dial")
			},
		})
		if err != nil {
			t.Fatalf("relayDialerForLinkWithOptions: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_, resp, dialErr := dialer.DialContext(ctx, "wss://relay.test.example/v1/host", nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if !errors.Is(dialErr, errRelayAddress) || !errors.Is(dialErr, errRelayTUNFakeIP) {
			t.Fatalf("mixed public+Fake-IP err = %v, want errRelayAddress + errRelayTUNFakeIP", dialErr)
		}
		if dialAttempts.Load() != 0 {
			t.Fatalf("mixed public+Fake-IP attempted %d dial(s), want 0", dialAttempts.Load())
		}
	})

	// Non-cooperative losing racer regression test: primary ignores ctx.Done()
	// and blocks past the dial budget until released AFTER secondary completes
	// full TLS WSS ready. Winner must be handed off immediately without waiting
	// on the blocked primary, and the late losing conn must be closed cleanly.
	for _, tc := range cases {
		t.Run("non_cooperative_"+tc.name, func(t *testing.T) {
			t.Parallel()
			idPub, idPriv, keyErr := ed25519.GenerateKey(rand.Reader)
			if keyErr != nil {
				t.Fatal(keyErr)
			}
			idPubB64 := base64.RawURLEncoding.EncodeToString(idPub)
			relaySrv := &testRelayServer{identityPub: idPub, identityPriv: idPriv, sign: true}
			readyMux := http.NewServeMux()
			readyMux.HandleFunc("/v1/host", relaySrv.handleHost)
			readyBackend := startTestTLSRelayServer(t, cert, readyMux)

			var (
				inFlight         atomic.Int32
				primaryEntered   = make(chan struct{}, 1)
				releasePrimary   = make(chan struct{})
				releaseOnce      sync.Once
				release          = func() { releaseOnce.Do(func() { close(releasePrimary) }) }
				losingCloseCount atomic.Int32
			)
			defer release()

			gwKey, err := NewStaticKey(make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			gw := New(Config{
				Key:          gwKey,
				ComputerName: "NonCoopDualStack",
			}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
			gw.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
				opts.rootCAs = pool
				opts.getenv = emptyEnv
				opts.sysProxy = emptySystemProxyResolver()
				opts.directLookup = func(context.Context, string, string) ([]netip.Addr, error) {
					return tc.resolved, nil
				}
				opts.directDial = func(ctx context.Context, _ string, addr string) (net.Conn, error) {
					inFlight.Add(1)
					defer inFlight.Add(-1)
					if addr == tc.stalledTarget {
						select {
						case primaryEntered <- struct{}{}:
						default:
						}
						// Intentionally ignore ctx.Done() to simulate a non-cooperative
						// kernel connect or blocking httptrace callback.
						<-releasePrimary
						c1, c2 := net.Pipe()
						_ = c2.Close()
						return &closeCountingConn{Conn: c1, closes: &losingCloseCount}, nil
					}
					if addr == tc.healthyTarget {
						return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", readyBackend)
					}
					return nil, errors.New("unexpected target: " + addr)
				}
				return opts
			}

			link := &relayLink{
				url:             "wss://relay.test.example",
				publicOnly:      true,
				staticPublicKey: idPubB64,
			}
			ctrlCtx, ctrlCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer ctrlCancel()
			errCh := make(chan error, 1)
			start := time.Now()
			go func() { errCh <- gw.relayControl(ctrlCtx, link) }()

			<-primaryEntered
			readyDeadline := time.Now().Add(650 * time.Millisecond)
			for time.Now().Before(readyDeadline) && !link.ready.Load() {
				time.Sleep(10 * time.Millisecond)
			}
			elapsed := time.Since(start)
			if !link.ready.Load() {
				release()
				ctrlCancel()
				t.Fatalf("%s: secondary did not reach WSS ready while primary was blocked (elapsed=%v, err=%v)", tc.name, elapsed, <-errCh)
			}
			if inFlight.Load() != 1 {
				release()
				ctrlCancel()
				t.Fatalf("%s: expected non-cooperative primary still blocked when secondary reached ready, got inFlight=%d", tc.name, inFlight.Load())
			}

			// Now release the non-cooperative primary and verify its late conn is closed cleanly.
			release()
			drainDeadline := time.Now().Add(time.Second)
			for time.Now().Before(drainDeadline) && (inFlight.Load() != 0 || losingCloseCount.Load() != 1) {
				time.Sleep(5 * time.Millisecond)
			}
			if inFlight.Load() != 0 {
				t.Fatalf("%s: leaked %d in-flight dial goroutine(s) after releasing primary", tc.name, inFlight.Load())
			}
			if got := losingCloseCount.Load(); got != 1 {
				t.Fatalf("%s: losing conn close count = %d, want 1", tc.name, got)
			}

			ctrlCancel()
			<-errCh
		})
	}
}

type closeCountingConn struct {
	net.Conn
	closes *atomic.Int32
}

func (c *closeCountingConn) Close() error {
	n := c.closes.Add(1)
	err := c.Conn.Close()
	if n > 1 && err == nil {
		return net.ErrClosed
	}
	return err
}

func TestAirgapGuardedConnSingleCloseAndHookCleanup(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test", false) })

	t.Run("trip_then_close_invokes_underlying_close_once_and_deregisters_hooks", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c2.Close()

		var closes atomic.Int32
		var activeHooks atomic.Int32
		onAirGapped := func(fn func()) func() {
			activeHooks.Add(1)
			var once sync.Once
			return func() {
				once.Do(func() { activeHooks.Add(-1) })
			}
		}

		ledger := &networkactivity.Ledger{}
		guarded := wrapConnWithAirgapGuard(
			&closeCountingConn{Conn: c1, closes: &closes},
			func() bool { return false },
			onAirGapped,
			ledger,
			"control",
			"relay.test.example",
		)
		if activeHooks.Load() != 1 {
			t.Fatalf("expected 1 registered gateway hook, got %d", activeHooks.Load())
		}

		// trip() must close underlying conn once AND deregister hooks immediately.
		guarded.trip()
		if closes.Load() != 1 {
			t.Fatalf("after trip(), underlying Close count = %d, want 1", closes.Load())
		}
		if activeHooks.Load() != 0 {
			t.Fatalf("after trip(), active hooks = %d, want 0", activeHooks.Load())
		}

		// Subsequent wrapper Close() must be idempotent (no second raw Close, no ErrClosed).
		if err := guarded.Close(); err != nil {
			t.Fatalf("Close() after trip() returned %v, want nil", err)
		}
		if closes.Load() != 1 {
			t.Fatalf("after trip()+Close(), underlying Close count = %d, want 1", closes.Load())
		}
	})

	t.Run("close_then_trip_invokes_underlying_close_once", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c2.Close()

		var closes atomic.Int32
		var activeHooks atomic.Int32
		onAirGapped := func(fn func()) func() {
			activeHooks.Add(1)
			var once sync.Once
			return func() {
				once.Do(func() { activeHooks.Add(-1) })
			}
		}

		guarded := wrapConnWithAirgapGuard(
			&closeCountingConn{Conn: c1, closes: &closes},
			func() bool { return false },
			onAirGapped,
			&networkactivity.Ledger{},
			"control",
			"relay.test.example",
		)
		if err := guarded.Close(); err != nil {
			t.Fatalf("Close() returned %v, want nil", err)
		}
		guarded.trip()
		if closes.Load() != 1 {
			t.Fatalf("after Close()+trip(), underlying Close count = %d, want 1", closes.Load())
		}
		if activeHooks.Load() != 0 {
			t.Fatalf("after Close()+trip(), active hooks = %d, want 0", activeHooks.Load())
		}
	})

	t.Run("concurrent_trip_during_registration_leaves_zero_hooks_and_single_close", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c2.Close()

		var closes atomic.Int32
		var activeHooks atomic.Int32
		onAirGapped := func(fn func()) func() {
			activeHooks.Add(1)
			// Simulate an Air-Gapped flip firing synchronously during registration.
			fn()
			var once sync.Once
			return func() {
				once.Do(func() { activeHooks.Add(-1) })
			}
		}

		guarded := wrapConnWithAirgapGuard(
			&closeCountingConn{Conn: c1, closes: &closes},
			func() bool { return false },
			onAirGapped,
			&networkactivity.Ledger{},
			"control",
			"relay.test.example",
		)
		if activeHooks.Load() != 0 {
			t.Fatalf("active hooks after concurrent trip during registration = %d, want 0", activeHooks.Load())
		}
		if closes.Load() != 1 {
			t.Fatalf("underlying Close count = %d, want 1", closes.Load())
		}
		if err := guarded.Close(); err != nil {
			t.Fatalf("subsequent Close() = %v, want nil", err)
		}
		if closes.Load() != 1 {
			t.Fatalf("underlying Close count after Close() = %d, want 1", closes.Load())
		}
	})

	t.Run("httptrace_gotconn_panic_cleans_up_socket_and_gateway_hooks", func(t *testing.T) {
		cert, pool, _ := generateTestRelayCert(t, []string{"relay.test.example"})
		mux := http.NewServeMux()
		mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
			u := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
			if c, err := u.Upgrade(w, r, nil); err == nil {
				_ = c.Close()
			}
		})
		backendAddr := startTestTLSRelayServer(t, cert, mux)
		proxy := startTestConnectProxy(t, map[string]string{
			"relay.test.example:443": backendAddr,
		})

		key, err := NewStaticKey(make([]byte, 32))
		if err != nil {
			t.Fatal(err)
		}
		gw := New(Config{
			Key:          key,
			ComputerName: "PanicCleanupHost",
		}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
		gw.relayDialOpts = func(opts relayDialOptions) relayDialOptions {
			opts.rootCAs = pool
			opts.getenv = envMap(map[string]string{"HTTPS_PROXY": "http://" + proxy.addr})
			opts.sysProxy = emptySystemProxyResolver()
			return opts
		}

		traceCtx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
			GotConn: func(httptrace.GotConnInfo) {
				panic("simulated GotConn panic")
			},
		})
		ctx, cancel := context.WithTimeout(traceCtx, 2*time.Second)
		defer cancel()

		var panicked bool
		func() {
			defer func() {
				if r := recover(); r != nil {
					panicked = true
				}
			}()
			_ = gw.relayControl(ctx, &relayLink{
				url:        "wss://relay.test.example",
				publicOnly: true,
			})
		}()
		if !panicked {
			t.Fatal("expected GotConn panic to propagate")
		}

		gw.mu.Lock()
		residualHooks := len(gw.airgapHooks)
		gw.mu.Unlock()
		if residualHooks != 0 {
			t.Fatalf("expected 0 residual Gateway airgap hooks after GotConn panic, got %d", residualHooks)
		}
	})
}
