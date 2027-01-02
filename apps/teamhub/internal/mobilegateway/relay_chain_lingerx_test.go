package mobilegateway

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func generateSelfSignedBareIPCert(t *testing.T) (tls.Certificate, string, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create self-signed cert: %v", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse cert: %v", err)
	}
	certHex, spkiHex := ComputeCertAndSPKIFingerprints(leaf)
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
		Leaf:        leaf,
	}, certHex, spkiHex
}

func newSelfSignedBareIPHTTPSServer(t *testing.T, handler http.Handler) (addr, certSHA256, spkiSHA256 string, cleanup func()) {
	t.Helper()
	tlsCert, certHex, spkiHex := generateSelfSignedBareIPCert(t)
	ln, err := tls.Listen("tcp4", "127.0.0.1:0", &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{tlsCert},
	})
	if err != nil {
		t.Fatalf("tls listen: %v", err)
	}
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = srv.Serve(ln)
	}()
	return ln.Addr().String(), certHex, spkiHex, func() {
		_ = srv.Close()
		_ = ln.Close()
		wg.Wait()
	}
}

func newRelayWSUpgradeHandler(expectedBearer string) http.Handler {
	mux := http.NewServeMux()
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux.HandleFunc("/v1/host", func(w http.ResponseWriter, r *http.Request) {
		if expectedBearer != "" && r.Header.Get("Authorization") != "Bearer "+expectedBearer {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_, _, _ = conn.ReadMessage()
	})
	return mux
}

func newEphemeralSelfSignedBareIPTLSServer(t *testing.T) (addr, certSHA256, spkiSHA256 string, cleanup func()) {
	t.Helper()
	return newSelfSignedBareIPHTTPSServer(t, newRelayWSUpgradeHandler(""))
}

func newTestRelayChainGateway(t *testing.T) (*Gateway, string, *networkactivity.Ledger) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "mobile-relay-chain.json")
	key, err := NewStaticKey([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("static key: %v", err)
	}
	var ledger networkactivity.Ledger
	g := New(Config{
		Key:                    key,
		RelayChainSettingsPath: path,
		ActivityLedger:         &ledger,
	}, http.NotFoundHandler(), nil, nil)
	return g, path, &ledger
}

func TestRelayChainCapacityCapsAndURLValidation(t *testing.T) {
	t.Parallel()
	g, path, _ := newTestRelayChainGateway(t)

	// Reject malformed URLs, non-TLS schemes, credentials, queries, and control chars.
	for _, bad := range []string{
		"",
		"http://relay.example.com",
		"ws://relay.example.com",
		"ftp://relay.example.com",
		"wss://user:pass@relay.example.com",
		"https://relay.example.com/custom-path",
		"https://relay.example.com?token=abc",
		"https://relay.example.com\r\nX-Inject: 1",
		"https://169.254.169.254:443",
		"https://0x7f000001:443",
		"https://[fe80::1%eth0]:443",
	} {
		if _, err := g.AddRelayChainEntry(RelayChainEntry{URL: bad, Enabled: true}, ""); !errors.Is(err, ErrRelayChainInvalid) {
			t.Fatalf("URL %q: expected ErrRelayChainInvalid, got %v", bad, err)
		}
	}

	// Add 5 enabled relays + 3 disabled relays = 8 stored (hard cap).
	for i := range MaxEnabledRelays {
		u := fmt.Sprintf("wss://relay-%d.example.com:8443", i+1)
		status, err := g.AddRelayChainEntry(RelayChainEntry{
			Label:   fmt.Sprintf("Node %d", i+1),
			URL:     u,
			Enabled: true,
		}, fmt.Sprintf("secret-token-%d", i+1))
		if err != nil {
			t.Fatalf("add enabled %d: %v", i+1, err)
		}
		if status.EnabledCount != i+1 || status.StoredCount != i+1 {
			t.Fatalf("unexpected counts after add %d: %+v", i+1, status)
		}
	}

	// Dedupe across https:// and wss:// on same host:port.
	if _, err := g.AddRelayChainEntry(RelayChainEntry{URL: "https://RELAY-1.example.com:8443", Enabled: false}, ""); !errors.Is(err, ErrRelayDuplicate) {
		t.Fatalf("expected ErrRelayDuplicate for https/wss collision, got %v", err)
	}

	// Enabling a 6th relay on add must fail with ErrEnabledRelayLimitExceeded.
	if _, err := g.AddRelayChainEntry(RelayChainEntry{URL: "wss://relay-6.example.com:8443", Enabled: true}, ""); !errors.Is(err, ErrEnabledRelayLimitExceeded) {
		t.Fatalf("expected ErrEnabledRelayLimitExceeded on 6th enabled relay, got %v", err)
	}

	// Adding relays 6, 7, 8 as disabled succeeds.
	for i := MaxEnabledRelays; i < MaxStoredRelays; i++ {
		u := fmt.Sprintf("https://relay-%d.example.com", i+1)
		if _, err := g.AddRelayChainEntry(RelayChainEntry{URL: u, Enabled: false}, ""); err != nil {
			t.Fatalf("add disabled %d: %v", i+1, err)
		}
	}

	// Enabling the 6th disabled relay via toggle must also fail with ErrEnabledRelayLimitExceeded.
	current := g.RelayChain()
	if current.StoredCount != MaxStoredRelays || current.EnabledCount != MaxEnabledRelays {
		t.Fatalf("expected 8 stored / 5 enabled, got %d / %d", current.StoredCount, current.EnabledCount)
	}
	if _, err := g.SetRelayChainEntryEnabled(current.Relays[5].ID, true); !errors.Is(err, ErrEnabledRelayLimitExceeded) {
		t.Fatalf("expected ErrEnabledRelayLimitExceeded on toggle, got %v", err)
	}

	// Adding a 9th relay must fail with ErrRelayLimitExceeded.
	if _, err := g.AddRelayChainEntry(RelayChainEntry{URL: "wss://relay-9.example.com", Enabled: false}, ""); !errors.Is(err, ErrRelayLimitExceeded) {
		t.Fatalf("expected ErrRelayLimitExceeded on 9th relay, got %v", err)
	}

	// Verify file permissions (0600) and zero plaintext secrets written to JSON or returned in status.
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat config file: %v", err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("expected 0600 permissions, got %o", mode)
	}
	diskBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read config file: %v", err)
	}
	if strings.Contains(string(diskBytes), "secret-token-") {
		t.Fatalf("persisted JSON leaked plaintext secret token: %s", string(diskBytes))
	}
	statusJSON, err := json.Marshal(g.RelayChain())
	if err != nil {
		t.Fatalf("marshal status: %v", err)
	}
	if strings.Contains(string(statusJSON), "secret-token-") {
		t.Fatalf("status JSON leaked plaintext secret token: %s", string(statusJSON))
	}
	if !current.Relays[0].HasAuthToken {
		t.Fatalf("expected HasAuthToken=true for first relay")
	}
}

func TestBareIPSHA256CertPinningRealTLS(t *testing.T) {
	t.Parallel()
	addr, certHex, spkiHex, cleanup := newEphemeralSelfSignedBareIPTLSServer(t)
	defer cleanup()

	endpoint := "https://" + addr
	colonCertHex := FormatCertPinSHA256(certHex)
	wrongHex := strings.Repeat("a", 64)
	if wrongHex == certHex {
		wrongHex = strings.Repeat("b", 64)
	}

	// 1. Exact leaf cert SHA-256 pin (64-hex and colon-separated) PASSES.
	for _, pin := range []string{certHex, colonCertHex, "sha256:" + certHex, spkiHex} {
		tlsCfg, err := NewRelayTLSConfig(endpoint, pin, nil, nil)
		if err != nil {
			t.Fatalf("NewRelayTLSConfig(%s): %v", pin, err)
		}
		conn, err := tls.Dial("tcp4", addr, tlsCfg)
		if err != nil {
			t.Fatalf("pinned bare-IP TLS dial failed for valid pin %q: %v", pin, err)
		}
		_ = conn.Close()
	}

	// 2. Wrong pin FAILS CLOSED with observed fingerprint.
	wrongCfg, err := NewRelayTLSConfig(endpoint, wrongHex, nil, nil)
	if err != nil {
		t.Fatalf("NewRelayTLSConfig(wrong): %v", err)
	}
	conn, err := tls.Dial("tcp4", addr, wrongCfg)
	if err == nil {
		_ = conn.Close()
		t.Fatal("wrong bare-IP pin unexpectedly succeeded")
	}
	var mismatch *RelayPinMismatchError
	if !errors.As(err, &mismatch) || !errors.Is(err, ErrRelayPinMismatch) || mismatch.PinRequired {
		t.Fatalf("expected RelayPinMismatchError(PinRequired=false), got %v", err)
	}
	if mismatch.ObservedCertSHA256 != certHex || mismatch.ObservedSPKISHA256 != spkiHex {
		t.Fatalf("observed fingerprints mismatch: got cert=%s spki=%s want cert=%s spki=%s",
			mismatch.ObservedCertSHA256, mismatch.ObservedSPKISHA256, certHex, spkiHex)
	}

	// 3. Missing pin on self-signed bare IP FAILS CLOSED with PinRequired=true & observed fingerprint.
	unpinnedCfg, err := NewRelayTLSConfig(endpoint, "", nil, nil)
	if err != nil {
		t.Fatalf("NewRelayTLSConfig(unpinned): %v", err)
	}
	conn, err = tls.Dial("tcp4", addr, unpinnedCfg)
	if err == nil {
		_ = conn.Close()
		t.Fatal("unpinned self-signed bare-IP unexpectedly succeeded")
	}
	var reqErr *RelayPinMismatchError
	if !errors.As(err, &reqErr) || !errors.Is(err, ErrRelayPinRequired) || !reqErr.PinRequired {
		t.Fatalf("expected RelayPinMismatchError(PinRequired=true), got %v", err)
	}
	if reqErr.ObservedCertSHA256 != certHex {
		t.Fatalf("expected observed cert %s, got %s", certHex, reqErr.ObservedCertSHA256)
	}

	// 4. End-to-end probe on Gateway records pin_required, pin_mismatch, and healthy states accurately.
	g, _, ledger := newTestRelayChainGateway(t)
	g.relayChain.allowInsecureLocalhost = true

	// Unpinned self-signed bare-IP -> RelayHealthPinRequired + observed cert hash.
	st, err := g.AddRelayChainEntry(RelayChainEntry{Label: "Bare IP", URL: endpoint, Enabled: true}, "")
	if err != nil {
		t.Fatalf("add bare-IP relay: %v", err)
	}
	relayID := st.Relays[0].ID
	probed := g.ProbeRelayChain(t.Context())
	if probed.Relays[0].Health != RelayHealthPinRequired || probed.Relays[0].ObservedCertSHA256 != certHex {
		t.Fatalf("expected pin_required with observed cert, got %+v", probed.Relays[0])
	}

	// Update in place with wrong pin -> RelayHealthPinMismatch.
	if _, err := g.UpdateRelayEndpointInPlace(relayID, endpoint, wrongHex, false, nil, false); err != nil {
		t.Fatalf("update with wrong pin: %v", err)
	}
	probed = g.ProbeRelayChain(t.Context())
	if probed.Relays[0].Health != RelayHealthPinMismatch || probed.Relays[0].ObservedCertSHA256 != certHex {
		t.Fatalf("expected pin_mismatch, got %+v", probed.Relays[0])
	}

	// Update in place with exact colon-separated pin -> RelayHealthHealthy!
	if _, err := g.UpdateRelayEndpointInPlace(relayID, endpoint, colonCertHex, false, nil, false); err != nil {
		t.Fatalf("update with exact pin: %v", err)
	}
	probed = g.ProbeRelayChain(t.Context())
	if probed.Relays[0].Health != RelayHealthHealthy || !probed.Relays[0].Pinned || probed.Relays[0].RTTMS <= 0 {
		t.Fatalf("expected healthy pinned bare-IP relay, got %+v", probed.Relays[0])
	}
	events := ledger.Snapshot("")
	if len(events) == 0 {
		t.Fatal("expected networkactivity ledger events for relay chain probes/rejections")
	}
}

func TestRelayChainFailoverFailbackHysteresisAndAutoBestLatency(t *testing.T) {
	t.Parallel()
	g, _, _ := newTestRelayChainGateway(t)

	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	g.relayChain.now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	g.relayChain.failbackCooldown = 30 * time.Second

	for i := range 3 {
		if _, err := g.AddRelayChainEntry(RelayChainEntry{
			ID:      fmt.Sprintf("relay_%d", i+1),
			Label:   fmt.Sprintf("Relay %d", i+1),
			URL:     fmt.Sprintf("wss://r%d.example.com", i+1),
			Enabled: true,
		}, ""); err != nil {
			t.Fatalf("add relay %d: %v", i+1, err)
		}
	}

	outcomes := map[string]RelayProbeOutcome{
		"relay_1": {Health: RelayHealthHealthy, RTTMS: 45},
		"relay_2": {Health: RelayHealthHealthy, RTTMS: 60},
		"relay_3": {Health: RelayHealthHealthy, RTTMS: 80},
	}
	g.relayChain.probeFn = func(_ context.Context, entry RelayChainEntry) RelayProbeOutcome {
		mu.Lock()
		o := outcomes[entry.ID]
		o.ProbedAt = now
		mu.Unlock()
		return o
	}

	// Priority mode: relay_1 is active initially.
	st := g.ProbeRelayChain(t.Context())
	if st.ActiveRelayID != "relay_1" {
		t.Fatalf("expected relay_1 active, got %s", st.ActiveRelayID)
	}

	// Primary fails -> IMMEDIATE failover to relay_2.
	mu.Lock()
	now = now.Add(5 * time.Second)
	outcomes["relay_1"] = RelayProbeOutcome{Health: RelayHealthUnreachable, ErrorCode: "RELAY_UNREACHABLE"}
	mu.Unlock()
	st = g.ProbeRelayChain(t.Context())
	if st.ActiveRelayID != "relay_2" || st.LastSwitchReason != "failover" {
		t.Fatalf("expected immediate failover to relay_2, got active=%s reason=%s", st.ActiveRelayID, st.LastSwitchReason)
	}

	// Primary recovers after 10s (< 30s cooldown) -> stays on relay_2 (anti-flap hysteresis).
	mu.Lock()
	now = now.Add(10 * time.Second)
	outcomes["relay_1"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 40}
	mu.Unlock()
	st = g.ProbeRelayChain(t.Context())
	if st.ActiveRelayID != "relay_2" {
		t.Fatalf("flapped back too early before cooldown: active=%s", st.ActiveRelayID)
	}

	// Still healthy 31s after recovery -> clean automatic failback to relay_1!
	mu.Lock()
	now = now.Add(31 * time.Second)
	mu.Unlock()
	st = g.ProbeRelayChain(t.Context())
	if st.ActiveRelayID != "relay_1" || st.LastSwitchReason != "failback" {
		t.Fatalf("expected failback to relay_1 after cooldown, got active=%s reason=%s", st.ActiveRelayID, st.LastSwitchReason)
	}

	// Switch policy to auto_best_latency.
	if _, err := g.SetRelayChainPolicy(RelaySelectionAutoBestLatency); err != nil {
		t.Fatalf("set auto_best_latency: %v", err)
	}

	// Small improvement (relay_3 at 35ms vs relay_1 at ~43ms: < 20ms & < 25%) -> stays on relay_1 (hysteresis).
	mu.Lock()
	now = now.Add(35 * time.Second)
	outcomes["relay_1"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 42}
	outcomes["relay_2"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 55}
	outcomes["relay_3"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 35}
	mu.Unlock()
	st = g.ProbeRelayChain(t.Context())
	if st.ActiveRelayID != "relay_1" {
		t.Fatalf("switched on minor RTT noise: active=%s", st.ActiveRelayID)
	}

	// Substantially faster relay_3 (10ms vs relay_1 ~42ms after EWMA settles & cooldown elapsed) -> switches!
	for range 6 {
		mu.Lock()
		now = now.Add(10 * time.Second)
		outcomes["relay_1"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 120}
		outcomes["relay_3"] = RelayProbeOutcome{Health: RelayHealthHealthy, RTTMS: 15}
		mu.Unlock()
		st = g.ProbeRelayChain(t.Context())
	}
	if st.ActiveRelayID != "relay_3" || st.LastSwitchReason != "auto_best_latency" {
		t.Fatalf("expected auto_best_latency switch to relay_3, got active=%s reason=%s", st.ActiveRelayID, st.LastSwitchReason)
	}
}

func TestInPlaceRelayUpdatePreservesIdentityAndRollsBackOnFailure(t *testing.T) {
	t.Parallel()
	g, path, _ := newTestRelayChainGateway(t)

	hostIDBefore := g.HostID()
	pubKeyBefore := append([]byte(nil), g.PublicKey()...)
	pin1 := strings.Repeat("1", 64)
	pin2 := strings.Repeat("2", 64)

	st, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:            "relay_primary",
		Label:         "Home Relay",
		URL:           "https://203.0.113.10:8443",
		Enabled:       true,
		CertPinSHA256: pin1,
	}, "keep-this-token")
	if err != nil {
		t.Fatalf("add primary: %v", err)
	}
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "relay_backup",
		Label:   "Office Relay",
		URL:     "wss://backup.example.com",
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add backup: %v", err)
	}
	if len(st.Relays) != 1 || st.Relays[0].ID != "relay_primary" {
		t.Fatalf("unexpected initial state: %+v", st)
	}

	// Invalid URL update -> must fail and leave existing entry untouched.
	if _, err := g.UpdateRelayEndpointInPlace("relay_primary", "http://insecure.example.com", pin2, false, nil, false); !errors.Is(err, ErrRelayChainInvalid) {
		t.Fatalf("expected ErrRelayChainInvalid, got %v", err)
	}
	// Duplicate URL colliding with relay_backup -> must fail and roll back.
	if _, err := g.UpdateRelayEndpointInPlace("relay_primary", "https://backup.example.com", "", true, nil, false); !errors.Is(err, ErrRelayDuplicate) {
		t.Fatalf("expected ErrRelayDuplicate, got %v", err)
	}
	// Invalid pin -> must fail and roll back.
	if _, err := g.UpdateRelayEndpointInPlace("relay_primary", "https://203.0.113.20:8443", "not-a-sha256", false, nil, false); !errors.Is(err, ErrRelayPinInvalid) {
		t.Fatalf("expected ErrRelayPinInvalid, got %v", err)
	}

	afterFailures := g.RelayChain()
	if afterFailures.Relays[0].URL != "https://203.0.113.10:8443" || afterFailures.Relays[0].CertPinSHA256 != pin1 {
		t.Fatalf("failed update mutated state: %+v", afterFailures.Relays[0])
	}

	// Valid in-place update rotates IP + pin while preserving relay ID, token, HostID, and PublicKey!
	updated, err := g.UpdateRelayEndpointInPlace("relay_primary", "https://203.0.113.99:9443", FormatCertPinSHA256(pin2), false, nil, false)
	if err != nil {
		t.Fatalf("in-place update failed: %v", err)
	}
	if updated.Relays[0].ID != "relay_primary" || updated.Relays[0].Label != "Home Relay" ||
		updated.Relays[0].URL != "https://203.0.113.99:9443" || updated.Relays[0].CertPinSHA256 != pin2 ||
		!updated.Relays[0].HasAuthToken {
		t.Fatalf("unexpected updated entry: %+v", updated.Relays[0])
	}
	if g.HostID() != hostIDBefore || string(g.PublicKey()) != string(pubKeyBefore) {
		t.Fatal("in-place relay update altered host pairing identity")
	}
	activeRelays := g.ActiveChainRelays()
	if len(activeRelays) != 2 || activeRelays[0].AuthToken != "keep-this-token" || activeRelays[0].CertPinSHA256 != pin2 {
		t.Fatalf("in-place update lost active relay binding: %+v", activeRelays)
	}

	// Persistence reload check: new Gateway reads exact updated chain cleanly.
	reloaded := New(Config{Key: g.key, RelayChainSettingsPath: path}, http.NotFoundHandler(), nil, nil)
	rs := reloaded.RelayChain()
	if len(rs.Relays) != 2 || rs.Relays[0].URL != "https://203.0.113.99:9443" || rs.Relays[0].CertPinSHA256 != pin2 {
		t.Fatalf("reloaded chain mismatch: %+v", rs)
	}
}

func TestMultiHostPerHost15sTimeoutDoesNotBlockOnlineHosts(t *testing.T) {
	t.Parallel()
	if DefaultPerHostTimeout != 15*time.Second {
		t.Fatalf("DefaultPerHostTimeout must be 15s, got %v", DefaultPerHostTimeout)
	}
	if got := clampPerHostTimeout(60 * time.Second); got != 15*time.Second {
		t.Fatalf("clampPerHostTimeout(60s) = %v, want 15s", got)
	}

	g, _, _ := newTestRelayChainGateway(t)
	// Inject a short bounded per-host timeout for deterministic fast CI execution
	// while exercising the exact per-host timeout isolation code path.
	const testHostTimeout = 180 * time.Millisecond
	g.relayChain.perHostTimeout = testHostTimeout

	for _, item := range []struct {
		id  string
		url string
	}{
		{"hung_host", "wss://hung.example.com"},
		{"fast_host_a", "wss://fast-a.example.com"},
		{"fast_host_b", "wss://fast-b.example.com"},
	} {
		if _, err := g.AddRelayChainEntry(RelayChainEntry{ID: item.id, URL: item.url, Enabled: true}, ""); err != nil {
			t.Fatalf("add %s: %v", item.id, err)
		}
	}

	g.relayChain.probeFn = func(ctx context.Context, entry RelayChainEntry) RelayProbeOutcome {
		if entry.ID == "hung_host" {
			// Simulate a black-holed / offline host stalling indefinitely until its per-host timeout fires.
			<-ctx.Done()
			return RelayProbeOutcome{RelayID: entry.ID, Health: RelayHealthTimeout, ErrorCode: "PER_HOST_TIMEOUT"}
		}
		return RelayProbeOutcome{RelayID: entry.ID, Health: RelayHealthHealthy, RTTMS: 8, ProbedAt: time.Now()}
	}

	started := time.Now()
	var (
		mu          sync.Mutex
		arrivalAt   = make(map[string]time.Duration)
		arrivalList []string
	)
	status := g.ProbeRelayChainStream(t.Context(), func(o RelayProbeOutcome) {
		mu.Lock()
		arrivalAt[o.RelayID] = time.Since(started)
		arrivalList = append(arrivalList, o.RelayID)
		mu.Unlock()
	})
	totalElapsed := time.Since(started)

	mu.Lock()
	fastA := arrivalAt["fast_host_a"]
	fastB := arrivalAt["fast_host_b"]
	hungAt := arrivalAt["hung_host"]
	mu.Unlock()

	if fastA >= 80*time.Millisecond || fastB >= 80*time.Millisecond {
		t.Fatalf("online hosts were blocked by hung host: fastA=%v fastB=%v hung=%v", fastA, fastB, hungAt)
	}
	if hungAt < testHostTimeout-30*time.Millisecond {
		t.Fatalf("hung host returned before per-host timeout: %v", hungAt)
	}
	if totalElapsed > 1*time.Second {
		t.Fatalf("per-host timeout did not bound total fan-out: %v", totalElapsed)
	}

	healthByID := make(map[string]RelayHealthState)
	for _, r := range status.Relays {
		healthByID[r.ID] = r.Health
	}
	if healthByID["hung_host"] != RelayHealthTimeout {
		t.Fatalf("expected hung_host timeout, got %s", healthByID["hung_host"])
	}
	if healthByID["fast_host_a"] != RelayHealthHealthy || healthByID["fast_host_b"] != RelayHealthHealthy {
		t.Fatalf("expected online hosts healthy, got %+v", healthByID)
	}
	if status.ActiveRelayID != "fast_host_a" {
		t.Fatalf("expected failover to fast_host_a, got %s", status.ActiveRelayID)
	}
}

func newGatedSlowBareIPTLSServer(t *testing.T) (addr, certSHA256 string, arrived <-chan struct{}, release func(), cleanup func()) {
	t.Helper()
	tlsCert, certHex, _ := generateSelfSignedBareIPCert(t)
	rawLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("tcp listen: %v", err)
	}
	arrivedCh := make(chan struct{}, 4)
	releaseCh := make(chan struct{})
	var releaseOnce sync.Once
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, acceptErr := rawLn.Accept()
			if acceptErr != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				select {
				case arrivedCh <- struct{}{}:
				default:
				}
				<-releaseCh
				tc := tls.Server(c, &tls.Config{
					MinVersion:   tls.VersionTLS12,
					Certificates: []tls.Certificate{tlsCert},
				})
				_ = tc.Handshake()
			}(conn)
		}
	}()
	rel := func() { releaseOnce.Do(func() { close(releaseCh) }) }
	return rawLn.Addr().String(), certHex, arrivedCh, rel, func() {
		rel()
		_ = rawLn.Close()
		wg.Wait()
	}
}

func TestProbeRelayChainStaleInFlightDoesNotOverwriteUpdatedOrResurrectDeleted(t *testing.T) {
	t.Parallel()
	oldAddr, oldCertHex, oldArrived, releaseOld, cleanupOld := newGatedSlowBareIPTLSServer(t)
	defer cleanupOld()
	delAddr, _, delArrived, releaseDel, cleanupDel := newGatedSlowBareIPTLSServer(t)
	defer cleanupDel()
	newAddr, newCertHex, _, cleanupNew := newEphemeralSelfSignedBareIPTLSServer(t)
	defer cleanupNew()

	g, _, _ := newTestRelayChainGateway(t)
	g.relayChain.allowInsecureLocalhost = true

	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "r_race",
		Label:   "Race Relay",
		URL:     "https://" + oldAddr,
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add r_race: %v", err)
	}
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "r_del",
		Label:   "Delete Relay",
		URL:     "https://" + delAddr,
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add r_del: %v", err)
	}

	probeDone := make(chan RelayChainStatus, 1)
	go func() {
		probeDone <- g.ProbeRelayChain(t.Context())
	}()

	<-oldArrived
	<-delArrived

	if _, err := g.UpdateRelayEndpointInPlace("r_race", "https://"+newAddr, newCertHex, false, nil, false); err != nil {
		t.Fatalf("update r_race in place: %v", err)
	}
	if _, err := g.RemoveRelayChainEntry("r_del"); err != nil {
		t.Fatalf("remove r_del: %v", err)
	}

	releaseOld()
	releaseDel()
	status := <-probeDone

	if len(status.Relays) != 1 || status.Relays[0].ID != "r_race" {
		t.Fatalf("deleted relay resurrected or missing r_race: %+v", status.Relays)
	}
	if status.Relays[0].ObservedCertSHA256 == oldCertHex {
		t.Fatalf("stale probe overwrote updated relay with old cert %s", oldCertHex)
	}
	if status.Relays[0].Health != RelayHealthUnknown {
		t.Fatalf("expected unknown health after stale outcome discard, got %+v", status.Relays[0])
	}
	g.relayChain.mu.Lock()
	_, resurrectedInRuntime := g.relayChain.runtime["r_del"]
	g.relayChain.mu.Unlock()
	if resurrectedInRuntime {
		t.Fatal("deleted relay ID resurrected in runtime map")
	}

	probedNew := g.ProbeRelayChain(t.Context())
	if probedNew.Relays[0].Health != RelayHealthHealthy || probedNew.Relays[0].ObservedCertSHA256 != "" {
		t.Fatalf("expected healthy new endpoint after fresh probe, got %+v", probedNew.Relays[0])
	}
}

func TestRelayChainSecretRehydrationAfterRestartAndAuthProbe(t *testing.T) {
	t.Parallel()
	const secret = "SECRET_TOKEN_RELAY_A"
	addr, certHex, _, cleanup := newSelfSignedBareIPHTTPSServer(t, newRelayWSUpgradeHandler(secret))
	defer cleanup()

	g, path, _ := newTestRelayChainGateway(t)
	g.relayChain.allowInsecureLocalhost = true

	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:            "relay_a",
		Label:         "Auth Relay A",
		URL:           "https://" + addr,
		Enabled:       true,
		CertPinSHA256: certHex,
	}, secret); err != nil {
		t.Fatalf("add relay_a: %v", err)
	}

	// Simulate TeamHub restart reloading persisted mobile-relay-chain.json.
	reloaded := New(Config{Key: g.key, RelayChainSettingsPath: path}, http.NotFoundHandler(), nil, nil)
	reloaded.relayChain.allowInsecureLocalhost = true

	before := reloaded.RelayChain()
	if len(before.Relays) != 1 || before.Relays[0].HasAuthToken || !before.Relays[0].AuthTokenNeedsReentry {
		t.Fatalf("expected auth_token_needs_reentry=true and has_auth_token=false before rehydration, got %+v", before.Relays)
	}
	if activeBefore := reloaded.ActiveChainRelays(); len(activeBefore) != 1 || activeBefore[0].AuthToken != "" {
		t.Fatalf("expected empty runtime secret before rehydration, got %+v", activeBefore)
	}
	unhydratedProbe := reloaded.ProbeRelayChain(t.Context())
	if unhydratedProbe.Relays[0].Health == RelayHealthHealthy || unhydratedProbe.Relays[0].LastErrorCode != "AUTH_TOKEN_NEEDS_REENTRY" {
		t.Fatalf("expected AUTH_TOKEN_NEEDS_REENTRY before rehydration, got %+v", unhydratedProbe.Relays[0])
	}

	// Rehydrate secrets from Desktop encrypted keychain store.
	hydrated, err := reloaded.HydrateRelayChainSecrets(map[string]string{"relay_a": secret})
	if err != nil {
		t.Fatalf("HydrateRelayChainSecrets: %v", err)
	}
	if !hydrated.Relays[0].HasAuthToken || hydrated.Relays[0].AuthTokenNeedsReentry {
		t.Fatalf("expected has_auth_token=true after rehydration, got %+v", hydrated.Relays[0])
	}
	activeAfter := reloaded.ActiveChainRelays()
	if len(activeAfter) != 1 || activeAfter[0].AuthToken != secret {
		t.Fatalf("expected restored AuthToken=%q, got %+v", secret, activeAfter)
	}
	probedAfter := reloaded.ProbeRelayChain(t.Context())
	if probedAfter.Relays[0].Health != RelayHealthHealthy {
		t.Fatalf("expected healthy authenticated probe after rehydration, got %+v", probedAfter.Relays[0])
	}
}

func TestDefaultProbeRejectsBroken502Proxy401And302RedirectUnderAutoBestLatency(t *testing.T) {
	t.Parallel()
	brokenDone := make(chan struct{})
	var brokenOnce sync.Once

	brokenAddr, brokenPin, _, cleanupBroken := newSelfSignedBareIPHTTPSServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "bad gateway", http.StatusBadGateway)
		brokenOnce.Do(func() { close(brokenDone) })
	}))
	defer cleanupBroken()

	healthyUp := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	healthyAddr, healthyPin, _, cleanupHealthy := newSelfSignedBareIPHTTPSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Ensure broken_502 always completes faster than healthy_wan.
		<-brokenDone
		if r.URL.Path != "/v1/host" {
			http.NotFound(w, r)
			return
		}
		conn, err := healthyUp.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		_, _, _ = conn.ReadMessage()
	}))
	defer cleanupHealthy()

	authAddr, authPin, _, cleanupAuth := newSelfSignedBareIPHTTPSServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer cleanupAuth()

	var redirectTrapHits atomic.Int32
	trapAddr, _, _, cleanupTrap := newSelfSignedBareIPHTTPSServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTrapHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cleanupTrap()

	redirAddr, redirPin, _, cleanupRedir := newSelfSignedBareIPHTTPSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://"+trapAddr+"/steal", http.StatusFound)
	}))
	defer cleanupRedir()

	g, _, _ := newTestRelayChainGateway(t)
	g.relayChain.allowInsecureLocalhost = true

	for _, item := range []struct {
		id    string
		url   string
		pin   string
		token string
	}{
		{"broken_502", "https://" + brokenAddr, brokenPin, ""},
		{"healthy_wan", "https://" + healthyAddr, healthyPin, ""},
		{"auth_401", "https://" + authAddr, authPin, "wrong-token"},
		{"redir_302", "https://" + redirAddr, redirPin, "secret-no-leak"},
	} {
		if _, err := g.AddRelayChainEntry(RelayChainEntry{
			ID:            item.id,
			Label:         item.id,
			URL:           item.url,
			Enabled:       true,
			CertPinSHA256: item.pin,
		}, item.token); err != nil {
			t.Fatalf("add %s: %v", item.id, err)
		}
	}
	if _, err := g.SetRelayChainPolicy(RelaySelectionAutoBestLatency); err != nil {
		t.Fatalf("set policy: %v", err)
	}

	status := g.ProbeRelayChain(t.Context())
	if status.ActiveRelayID != "healthy_wan" {
		t.Fatalf("expected healthy_wan to win auto_best_latency, got active=%s relays=%+v", status.ActiveRelayID, status.Relays)
	}
	byID := make(map[string]RelayRuntimeStatus, len(status.Relays))
	for _, r := range status.Relays {
		byID[r.ID] = r
	}
	if byID["broken_502"].Health == RelayHealthHealthy || byID["broken_502"].LastErrorCode != "RELAY_HTTP_UNHEALTHY" {
		t.Fatalf("broken_502 must not be healthy, got %+v", byID["broken_502"])
	}
	if byID["auth_401"].Health != RelayHealthDegraded || byID["auth_401"].LastErrorCode != "RELAY_AUTH_FAILED" {
		t.Fatalf("auth_401 expected degraded/RELAY_AUTH_FAILED, got %+v", byID["auth_401"])
	}
	if byID["redir_302"].Health != RelayHealthUnreachable || byID["redir_302"].LastErrorCode != "RELAY_REDIRECT_REJECTED" {
		t.Fatalf("redir_302 expected unreachable/RELAY_REDIRECT_REJECTED, got %+v", byID["redir_302"])
	}
	if redirectTrapHits.Load() != 0 {
		t.Fatalf("probe followed 302 redirect (%d hits)", redirectTrapHits.Load())
	}
}

func TestTrailingDotIPv4RejectionBareIPClearPinAndPlaintextTLSConfig(t *testing.T) {
	t.Parallel()
	if !IsBareIPHost("203.0.113.10.") || !IsBareIPHost("127.0.0.1.") {
		t.Fatal("IsBareIPHost must classify trailing-dot IPv4 as bare IP")
	}
	for _, bad := range []string{
		"https://203.0.113.10.:8443",
		"wss://203.0.113.10.",
		"https://127.0.0.1.:8443",
	} {
		if _, err := ParseRelayEndpointURL(bad, true); !errors.Is(err, ErrRelayChainInvalid) {
			t.Fatalf("ParseRelayEndpointURL(%q) = %v, want ErrRelayChainInvalid", bad, err)
		}
	}

	// Valid FQDN trailing dot normalizes DedupeKey to match non-dotted domain.
	fqdn, err := ParseRelayEndpointURL("wss://relay.example.com.", false)
	if err != nil {
		t.Fatalf("ParseRelayEndpointURL FQDN: %v", err)
	}
	plain, err := ParseRelayEndpointURL("https://relay.example.com", false)
	if err != nil {
		t.Fatalf("ParseRelayEndpointURL domain: %v", err)
	}
	if fqdn.DedupeKey != plain.DedupeKey {
		t.Fatalf("FQDN dedupe mismatch: %q vs %q", fqdn.DedupeKey, plain.DedupeKey)
	}

	// P2-7: NewRelayTLSConfig unconditionally rejects http:// and ws:// even without a pin.
	for _, plaintext := range []string{"http://relay.example.com", "ws://127.0.0.1:8080"} {
		if _, err := NewRelayTLSConfig(plaintext, "", nil, nil); !errors.Is(err, ErrRelayChainInvalid) {
			t.Fatalf("NewRelayTLSConfig(%q, unpinned) = %v, want ErrRelayChainInvalid", plaintext, err)
		}
		if _, err := NewRelayTLSConfig(plaintext, strings.Repeat("a", 64), nil, nil); !errors.Is(err, ErrRelayPlaintextPinned) {
			t.Fatalf("NewRelayTLSConfig(%q, pinned) = %v, want ErrRelayPlaintextPinned", plaintext, err)
		}
	}

	// P1-6: UpdateRelayEndpointInPlace rejects clearPin on bare IP and domain->unpinned bare IP atomically.
	g, _, _ := newTestRelayChainGateway(t)
	pin := strings.Repeat("a", 64)
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:            "r_ip",
		Label:         "Bare IP",
		URL:           "https://203.0.113.10:8443",
		Enabled:       true,
		CertPinSHA256: pin,
	}, ""); err != nil {
		t.Fatalf("add r_ip: %v", err)
	}
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "r_dom",
		Label:   "Domain",
		URL:     "wss://relay.example.com",
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add r_dom: %v", err)
	}

	if _, err := g.UpdateRelayEndpointInPlace("r_ip", "https://203.0.113.10:8443", "", true, nil, false); !errors.Is(err, ErrRelayPinRequired) {
		t.Fatalf("clearPin on bare IP: got %v, want ErrRelayPinRequired", err)
	}
	if _, err := g.UpdateRelayEndpointInPlace("r_dom", "https://203.0.113.20:8443", "", false, nil, false); !errors.Is(err, ErrRelayPinRequired) {
		t.Fatalf("domain to unpinned bare IP: got %v, want ErrRelayPinRequired", err)
	}
	after := g.RelayChain()
	if after.Relays[0].CertPinSHA256 != pin || after.Relays[1].URL != "wss://relay.example.com" {
		t.Fatalf("rejected update mutated state: %+v", after.Relays)
	}
}

func TestFanOutStreamRecoversSingleHostPanic(t *testing.T) {
	t.Parallel()
	g, _, _ := newTestRelayChainGateway(t)
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "panic_host",
		URL:     "wss://panic.example.com",
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add panic_host: %v", err)
	}
	if _, err := g.AddRelayChainEntry(RelayChainEntry{
		ID:      "ok_host",
		URL:     "wss://ok.example.com",
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add ok_host: %v", err)
	}
	g.relayChain.probeFn = func(_ context.Context, entry RelayChainEntry) RelayProbeOutcome {
		if entry.ID == "panic_host" {
			panic("simulated single-host probe crash")
		}
		return RelayProbeOutcome{RelayID: entry.ID, Health: RelayHealthHealthy, RTTMS: 12, ProbedAt: time.Now()}
	}

	status := g.ProbeRelayChain(t.Context())
	if status.ActiveRelayID != "ok_host" {
		t.Fatalf("expected ok_host active after panic isolation, got %s", status.ActiveRelayID)
	}
	for _, r := range status.Relays {
		if r.ID == "panic_host" && (r.Health != RelayHealthUnreachable || r.LastErrorCode != "RELAY_PROBE_PANIC") {
			t.Fatalf("expected panic_host unreachable/RELAY_PROBE_PANIC, got %+v", r)
		}
		if r.ID == "ok_host" && r.Health != RelayHealthHealthy {
			t.Fatalf("expected ok_host healthy, got %+v", r)
		}
	}
}
