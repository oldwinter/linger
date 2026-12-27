package airgap

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
	"weak"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func resetAirgapForTest(t *testing.T) {
	t.Helper()
	SetStateFilePath("")
	_, _ = SetEnabled(false, "test", false)
	ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		SetStateFilePath("")
		_, _ = SetEnabled(false, "test", false)
		ResetBlockedCount()
		networkactivity.Device.Clear("")
	})
}

func TestStrictLoopbackAdversarialVectors(t *testing.T) {
	resetAirgapForTest(t)
	if _, err := SetEnabled(true, "test", false); err != nil {
		t.Fatalf("SetEnabled: %v", err)
	}

	allowed := []string{
		"http://127.0.0.1:11434/v1/chat/completions",
		"http://127.0.0.2:8080/health",
		"http://localhost:8080/v1/models",
		"http://LOCALHOST.:8080/v1/models",
		"http://[::1]:8080/v1/models",
		"ws://127.0.0.1:3000/ws",
		"wss://[::1]:3000/ws",
	}
	for _, raw := range allowed {
		if err := CheckURL(raw); err != nil {
			t.Errorf("CheckURL(%q) = %v, want nil", raw, err)
		}
	}

	blocked := []string{
		"https://api.openai.com/v1/chat/completions",
		"https://127.0.0.1.evil.com/steal",
		"https://localhost.evil.com/steal",
		"http://api.localhost:8080/steal",
		"http://localhost..:8080/steal",
		"http://0177.0.0.1:8080/steal",
		"http://0x7f000001:8080/steal",
		"http://2130706433:8080/steal",
		"http://127.1:8080/steal",
		"http://0.0.0.0:8080/steal",
		"http://[::]:8080/steal",
		"http://[::1%25lo0]:8080/steal",
		"http://[::ffff:127.0.0.1]:8080/steal",
		"http://[::ffff:8.8.8.8]:8080/steal",
		"http://192.168.1.10:8080/lan",
		"http://10.0.0.5:8080/lan",
		"http://100.64.0.1:8080/tailscale",
		"http://169.254.169.254/latest/meta-data",
		"http://127.0.0.1.:8080/trailing-dot",
		"file:///etc/passwd",
	}
	for _, raw := range blocked {
		if err := CheckURL(raw); !errors.Is(err, ErrBlocked) {
			t.Errorf("CheckURL(%q) = %v, want ErrBlocked", raw, err)
		}
	}
}

func TestZeroByteLeakAgainstControlledTargetsRedirectAndProxy(t *testing.T) {
	resetAirgapForTest(t)

	// 1. Controlled proxy trap: must receive 0 connections and 0 bytes even when
	// HTTP_PROXY/HTTPS_PROXY point directly to it.
	var proxyConns atomic.Int64
	proxyLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen proxy trap: %v", err)
	}
	defer proxyLn.Close()
	go func() {
		for {
			conn, acceptErr := proxyLn.Accept()
			if acceptErr != nil {
				return
			}
			proxyConns.Add(1)
			_ = conn.Close()
		}
	}()
	t.Setenv("HTTP_PROXY", "http://"+proxyLn.Addr().String())
	t.Setenv("HTTPS_PROXY", "http://"+proxyLn.Addr().String())

	// 2. Legitimate local loopback model server.
	var localHits atomic.Int64
	localServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer localServer.Close()

	// 3. Loopback redirect escape trap -> tries to 302 into external host.
	redirectTrap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://127.0.0.1.evil.com/exfil", http.StatusFound)
	}))
	defer redirectTrap.Close()

	var ledger networkactivity.Ledger
	client := &http.Client{
		Transport: WrapTransport(http.DefaultTransport.(*http.Transport).Clone(), &ledger, "search", "query"),
		Timeout:   5 * time.Second,
	}

	if _, err := SetEnabled(true, "test", false); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	// Direct external host must be blocked pre-dial with 0 bytes and logged.
	if _, err := client.Get("https://api.openai.com/v1/models"); !errors.Is(err, ErrBlocked) {
		t.Fatalf("external request err = %v, want ErrBlocked", err)
	}

	// Redirect from loopback to external host must be blocked on the second hop!
	if _, err := client.Get(redirectTrap.URL); !errors.Is(err, ErrBlocked) {
		t.Fatalf("redirect escape err = %v, want ErrBlocked", err)
	}

	// Legitimate loopback endpoint must succeed even with hostile HTTP_PROXY set.
	resp, err := client.Get(localServer.URL)
	if err != nil {
		t.Fatalf("local loopback request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != `{"ok":true}` || localHits.Load() != 1 {
		t.Fatalf("unexpected local response body=%q hits=%d", string(body), localHits.Load())
	}

	// Proxy trap must have received ZERO connections!
	if got := proxyConns.Load(); got != 0 {
		t.Fatalf("hostile proxy trap received %d connections, want 0", got)
	}

	// Verify blocked_by_airgap events recorded with 0 sent and 0 received.
	events := ledger.Snapshot("")
	if len(events) < 2 {
		t.Fatalf("expected >= 2 blocked events, got %d", len(events))
	}
	for _, ev := range events {
		if ev.State != "blocked" || ev.Boundary != "blocked" || ev.Reason != networkactivity.ReasonBlockedByAirgap {
			t.Errorf("unexpected event %+v", ev)
		}
		if ev.Sent != 0 || ev.Received != 0 {
			t.Errorf("blocked event must report 0 bytes, got sent=%d recv=%d", ev.Sent, ev.Received)
		}
	}

	// Verify netaddr.DialContext(PolicyPublicOnly) also fails closed when airgap is on.
	pubDial := netaddr.DialContext(netaddr.PolicyPublicOnly, 2*time.Second)
	if _, err := pubDial(context.Background(), "tcp", "93.184.216.34:443"); !errors.Is(err, netaddr.ErrNonLoopbackIP) {
		t.Fatalf("PolicyPublicOnly dial under airgap = %v, want ErrNonLoopbackIP", err)
	}
}

func TestPersistenceAndColdStartInit(t *testing.T) {
	resetAirgapForTest(t)
	home := t.TempDir()
	InitFromEnvOrFile(home)
	if Enabled() {
		t.Fatal("fresh home must default to airgap disabled")
	}

	if _, err := SetEnabled(true, "cli", true); err != nil {
		t.Fatalf("SetEnabled(true, persist): %v", err)
	}
	disk, found, err := ReadStateFile(filepath.Join(home, StateFileName))
	if err != nil || !found || !disk.Enabled || disk.Source != "cli" {
		t.Fatalf("unexpected persisted state: disk=%+v found=%v err=%v", disk, found, err)
	}

	// Simulate fresh process restart reading from disk.
	_, _ = SetEnabled(false, "reset", false)
	if Enabled() {
		t.Fatal("expected disabled before re-init")
	}
	reloaded := InitFromEnvOrFile(home)
	if !reloaded.Enabled || !Enabled() {
		t.Fatalf("cold-start InitFromEnvOrFile did not restore enabled=true: %+v", reloaded)
	}
}

func TestStatePathFallbackWhenHomeEmptyAndCorruptFileFailsClosed(t *testing.T) {
	resetAirgapForTest(t)
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)

	expectedPath := filepath.Join(fakeHome, ".linger", StateFileName)
	if got := StatePathForHome(""); got != expectedPath {
		t.Fatalf("StatePathForHome(\"\") = %q, want %q", got, expectedPath)
	}

	// Persisting without explicit LINGER_HOME writes ~/.linger/airgap-state.json.
	InitFromEnvOrFile("")
	if _, err := SetEnabled(true, "cli", true); err != nil {
		t.Fatalf("SetEnabled persist fallback: %v", err)
	}
	if _, err := os.Stat(expectedPath); err != nil {
		t.Fatalf("expected state file at %s: %v", expectedPath, err)
	}

	// Corrupt existing airgap-state.json must fail CLOSED (enabled=true).
	_, _ = SetEnabled(false, "test", false)
	if err := os.WriteFile(expectedPath, []byte("{corrupt-json"), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	reloaded := InitFromEnvOrFile("")
	if !reloaded.Enabled || !Enabled() {
		t.Fatalf("corrupt airgap-state.json must fail closed, got %+v", reloaded)
	}
}

func TestNetaddrNewHTTPClientSuppressesExplicitProxyUnderAirgap(t *testing.T) {
	resetAirgapForTest(t)

	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxySrv.Close()
	proxyURL, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatal(err)
	}

	client := netaddr.NewHTTPClient(netaddr.ClientOptions{
		Policy:  netaddr.PolicyPublicOnly,
		Timeout: 2 * time.Second,
		Proxy:   http.ProxyURL(proxyURL),
	})

	if _, err := SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	resp, reqErr := client.Get("http://198.51.100.12:8080/leak")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if reqErr == nil {
		t.Fatal("expected Air-Gapped Mode to block proxied non-loopback request")
	}
	if proxyHits.Load() != 0 {
		t.Fatalf("explicit loopback proxy received %d hit(s) under Air-Gapped Mode, want 0", proxyHits.Load())
	}
}

func TestAirgapInstanceIDAndMonotonicGeneration(t *testing.T) {
	resetAirgapForTest(t)

	id := InstanceID()
	if id == "" {
		t.Fatal("InstanceID() must return a non-empty boot UUID")
	}
	snap1 := Snapshot()
	if snap1.InstanceID != id {
		t.Fatalf("Snapshot().InstanceID = %q, want %q", snap1.InstanceID, id)
	}
	if snap1.Generation == 0 {
		t.Fatal("Snapshot().Generation must be >= 1")
	}

	snap2, err := SetEnabled(true, "test-gen", false)
	if err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	if snap2.InstanceID != id {
		t.Fatalf("InstanceID changed across toggle: got %q, want %q", snap2.InstanceID, id)
	}
	if snap2.Generation <= snap1.Generation {
		t.Fatalf("Generation did not advance: before=%d after=%d", snap1.Generation, snap2.Generation)
	}

	other := newInstanceID()
	if other == "" || other == id {
		t.Fatalf("newInstanceID() must produce distinct boot UUIDs, got %q vs %q", other, id)
	}
}

type countingCloser struct {
	closed atomic.Int32
}

func (c *countingCloser) CloseIdleConnections() {
	c.closed.Add(1)
}

func TestRegisterAndUnregisterTransportNoLeak(t *testing.T) {
	resetAirgapForTest(t)

	runtime.GC()
	before := RegisteredTransportCount()
	tr := &http.Transport{IdleConnTimeout: 5 * time.Second}
	wp := weak.Make(tr)
	RegisterTransport(tr)
	afterFirst := RegisteredTransportCount()
	if afterFirst > before+1 {
		t.Fatalf("RegisteredTransportCount after register = %d, want <= %d", afterFirst, before+1)
	}
	RegisterTransport(tr) // idempotent
	if got := RegisteredTransportCount(); got > afterFirst {
		t.Fatalf("RegisteredTransportCount grew on duplicate register: got %d, want <= %d", got, afterFirst)
	}
	stateMu.RLock()
	_, trRegistered := weakTransports[wp]
	stateMu.RUnlock()
	if !trRegistered {
		t.Fatal("expected *http.Transport to be present in weakTransports after RegisterTransport")
	}
	UnregisterTransport(tr)
	stateMu.RLock()
	_, trStillRegistered := weakTransports[wp]
	stateMu.RUnlock()
	if trStillRegistered {
		t.Fatal("expected *http.Transport to be removed from weakTransports after UnregisterTransport")
	}
	if got := RegisteredTransportCount(); got > before {
		t.Fatalf("RegisteredTransportCount after unregister = %d, want <= %d", got, before)
	}
	runtime.KeepAlive(tr)

	cc := &countingCloser{}
	RegisterTransport(cc)
	stateMu.RLock()
	_, ccRegistered := transports[cc]
	stateMu.RUnlock()
	if !ccRegistered {
		t.Fatal("expected closer to be present in transports after RegisterTransport")
	}
	if got := RegisteredTransportCount(); got > before+1 {
		t.Fatalf("RegisteredTransportCount with closer = %d, want <= %d", got, before+1)
	}
	if _, err := SetEnabled(true, "test-evict", false); err != nil {
		t.Fatal(err)
	}
	if cc.closed.Load() != 1 {
		t.Fatalf("CloseIdleConnections calls = %d, want 1", cc.closed.Load())
	}
	UnregisterTransport(cc)
	stateMu.RLock()
	_, ccStillRegistered := transports[cc]
	stateMu.RUnlock()
	if ccStillRegistered {
		t.Fatal("expected closer to be removed from transports after UnregisterTransport")
	}
	if _, err := SetEnabled(false, "test-reset", false); err != nil {
		t.Fatal(err)
	}
	if _, err := SetEnabled(true, "test-evict-2", false); err != nil {
		t.Fatal(err)
	}
	if cc.closed.Load() != 1 {
		t.Fatalf("CloseIdleConnections called after UnregisterTransport: got %d, want 1", cc.closed.Load())
	}
	if got := RegisteredTransportCount(); got > before {
		t.Fatalf("RegisteredTransportCount final = %d, want <= %d", got, before)
	}
}
