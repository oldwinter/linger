package relaytransport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"pgregory.net/rapid"
)

// Covers commits: d696855a7, 7b8da1b9e
// Bug classes:
// - mobile-relay-tls-spki-pin-verification-and-normalization
// - mobile-relay-transport-pin-registry
// - relaytransport-stream-window-saturation-and-lifecycle
// - relaytransport-transport-close-and-key-zero-safety
// - relaytransport-wswire-cancel-and-close-safety

func TestProperty_TLSSPKIPinVerificationAndNormalization_d696855a7(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		spkiDER := rapid.SliceOfN(rapid.Byte(), 1, 128).Draw(t, "spkiDER")
		otherDER := rapid.SliceOfN(rapid.Byte(), 1, 128).Draw(t, "otherDER")
		wantSum := sha256.Sum256(spkiDER)

		// ComputeSPKIPin / ParseSPKIPin round-trip across base64url, base64 std, hex, and prefixes.
		pin := ComputeSPKIPin(spkiDER)
		prefix := rapid.SampledFrom([]string{"", "sha256//", "sha256/", "sha256:"}).Draw(t, "prefix")
		stdB64 := base64.StdEncoding.EncodeToString(wantSum[:])
		encodings := []string{
			pin,
			stdB64,
			hex.EncodeToString(wantSum[:]),
			strings.ToUpper(hex.EncodeToString(wantSum[:])),
		}
		for _, enc := range encodings {
			got, err := ParseSPKIPin(" " + prefix + enc + " ")
			if err != nil || !bytes.Equal(got, wantSum[:]) {
				t.Fatalf("ParseSPKIPin(%q) failed: err=%v", prefix+enc, err)
			}
		}

		// Invalid pin strings must fail.
		badPin := rapid.SampledFrom([]string{"", "   ", "sha256//", "not-a-pin", strings.Repeat("z", 64), strings.Repeat("a", 42)}).Draw(t, "badPin")
		if _, err := ParseSPKIPin(badPin); err == nil {
			t.Fatalf("ParseSPKIPin unexpectedly accepted %q", badPin)
		}

		// NormalizeRelayEndpointKey idempotence, scheme mapping, lowercasing,
		// default-port & trailing root-dot normalization, and path/slash stripping.
		scheme := rapid.SampledFrom([]string{"http", "HTTP", "https", "HTTPS", "ws", "WS", "wss", "WSS"}).Draw(t, "scheme")
		host := rapid.StringMatching(`[A-Za-z][A-Za-z0-9-]{0,12}\.[A-Za-z]{2,6}`).Draw(t, "host")
		trailingDot := rapid.SampledFrom([]string{"", "."}).Draw(t, "trailingDot")
		port := rapid.SampledFrom([]string{"", ":", ":8443", ":443", ":0443", ":80", ":080"}).Draw(t, "port")
		path := rapid.SampledFrom([]string{"", "/", "/v1/connect/abc", "/foo///"}).Draw(t, "path")
		rawURL := " " + scheme + "://" + host + trailingDot + port + path + " "
		norm1 := NormalizeRelayEndpointKey(rawURL)
		norm2 := NormalizeRelayEndpointKey(norm1)
		if norm1 != norm2 {
			t.Fatalf("NormalizeRelayEndpointKey not idempotent: %q -> %q -> %q", rawURL, norm1, norm2)
		}
		wantScheme := strings.ToLower(scheme)
		if wantScheme == "https" {
			wantScheme = "wss"
		} else if wantScheme == "http" {
			wantScheme = "ws"
		}
		wantPort := ""
		switch port {
		case ":8443":
			wantPort = ":8443"
		case ":443", ":0443":
			if wantScheme != "wss" {
				wantPort = ":443"
			}
		case ":80", ":080":
			if wantScheme != "ws" {
				wantPort = ":80"
			}
		}
		wantKey := wantScheme + "://" + strings.ToLower(host) + wantPort
		if norm1 != wantKey {
			t.Fatalf("NormalizeRelayEndpointKey(%q) = %q, want %q", rawURL, norm1, wantKey)
		}

		// VerifySPKIPinsConnection rejects empty pin sets at construction.
		if _, err := VerifySPKIPinsConnection(nil); err == nil {
			t.Fatalf("VerifySPKIPinsConnection(nil) should fail")
		}

		// Dual-pin rotation: matching either primary or backup succeeds; downgrade < TLS 1.2 or missing/mismatched cert fails.
		backupPin := ComputeSPKIPin(otherDER)
		verifyFn, err := VerifySPKIPinsConnection([]string{backupPin, pin})
		if err != nil {
			t.Fatalf("VerifySPKIPinsConnection: %v", err)
		}
		goodCert := &x509.Certificate{RawSubjectPublicKeyInfo: spkiDER}
		if err := verifyFn(tls.ConnectionState{Version: tls.VersionTLS13, PeerCertificates: []*x509.Certificate{goodCert}}); err != nil {
			t.Fatalf("valid pinned cert rejected: %v", err)
		}
		lowVer := rapid.SampledFrom([]uint16{tls.VersionTLS10, tls.VersionTLS11, 0}).Draw(t, "lowVer")
		if err := verifyFn(tls.ConnectionState{Version: lowVer, PeerCertificates: []*x509.Certificate{goodCert}}); !errors.Is(err, ErrTLSDowngrade) {
			t.Fatalf("expected ErrTLSDowngrade for TLS 0x%04x, got %v", lowVer, err)
		}
		if err := verifyFn(tls.ConnectionState{Version: tls.VersionTLS13}); !errors.Is(err, ErrSPKIPinMismatch) {
			t.Fatalf("expected ErrSPKIPinMismatch for empty PeerCertificates, got %v", err)
		}
		wrongCert := &x509.Certificate{RawSubjectPublicKeyInfo: append([]byte("mismatch-"), spkiDER...)}
		if err := verifyFn(tls.ConnectionState{Version: tls.VersionTLS13, PeerCertificates: []*x509.Certificate{wrongCert}}); !errors.Is(err, ErrSPKIPinMismatch) {
			if !bytes.Equal(wrongCert.RawSubjectPublicKeyInfo, otherDER) {
				t.Fatalf("expected ErrSPKIPinMismatch for wrong cert, got %v", err)
			}
		}

		// NewPinnedTLSConfig enforces MinVersion >= TLS 1.2.
		tlsCfg, err := NewPinnedTLSConfig([]string{pin})
		if err != nil || tlsCfg.MinVersion < tls.VersionTLS12 || tlsCfg.VerifyConnection == nil {
			t.Fatalf("NewPinnedTLSConfig invalid: cfg=%+v err=%v", tlsCfg, err)
		}

		// dialerForRelay rejects non-wss:// URLs with ErrPlaintextPinnedRelay when spkiPins non-empty,
		// enforces MinVersion >= TLS 1.2, and chains existing VerifyConnection hooks.
		plainTarget := rapid.SampledFrom([]string{"ws://relay.example.com/v1/connect/x", "http://relay.example.com/v1/connect/x"}).Draw(t, "plainTarget")
		if _, err := dialerForRelay(nil, plainTarget, []string{pin}); !errors.Is(err, ErrPlaintextPinnedRelay) {
			t.Fatalf("dialerForRelay(%q) returned %v, want ErrPlaintextPinnedRelay", plainTarget, err)
		}

		prevCalled := false
		prevErr := errors.New("custom hook rejected")
		hookFails := rapid.Bool().Draw(t, "hookFails")
		baseDialer := &websocket.Dialer{
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS10,
				VerifyConnection: func(_ tls.ConnectionState) error {
					prevCalled = true
					if hookFails {
						return prevErr
					}
					return nil
				},
			},
		}
		effDialer, err := dialerForRelay(baseDialer, "wss://relay.example.com/v1/connect/x", []string{pin})
		if err != nil {
			t.Fatalf("dialerForRelay(wss): %v", err)
		}
		if effDialer.TLSClientConfig.MinVersion < tls.VersionTLS12 {
			t.Fatalf("dialerForRelay failed to raise MinVersion to TLS 1.2")
		}
		chainErr := effDialer.TLSClientConfig.VerifyConnection(tls.ConnectionState{
			Version:          tls.VersionTLS13,
			PeerCertificates: []*x509.Certificate{goodCert},
		})
		if !prevCalled {
			t.Fatalf("dialerForRelay did not chain previous VerifyConnection hook")
		}
		if hookFails && !errors.Is(chainErr, prevErr) {
			t.Fatalf("expected chained hook error, got %v", chainErr)
		}
		if !hookFails && chainErr != nil {
			t.Fatalf("chained hook + valid pin failed: %v", chainErr)
		}
	})

	// Verifies fix for Bug #12 (commit d696855a7): single-slash "sha256/" with
	// slash-leading standard base64 digests (digest[0] >= 0xfc) and rejection of
	// stacked sha256 prefixes.
	t.Run("Sha256SingleSlashPrefixAndStackedPrefixRejection", func(t *testing.T) {
		spkiDER := []byte{0x72, 0xe5}
		sum := sha256.Sum256(spkiDER)
		pin := "sha256/" + base64.StdEncoding.EncodeToString(sum[:])
		got, err := ParseSPKIPin(pin)
		if err != nil || !bytes.Equal(got, sum[:]) {
			t.Fatalf("ParseSPKIPin(%q) = (%x, %v), want %x", pin, got, err, sum[:])
		}
		rapid.Check(t, func(rt *rapid.T) {
			digest := rapid.SliceOfN(rapid.Byte(), sha256.Size, sha256.Size).Draw(rt, "digest")
			digest[0] = byte(rapid.IntRange(0xfc, 0xff).Draw(rt, "highByte"))
			stdB64 := base64.StdEncoding.EncodeToString(digest)
			if !strings.HasPrefix(stdB64, "/") {
				rt.Fatalf("expected leading '/' for digest[0]=0x%02x, got %q", digest[0], stdB64)
			}
			for _, pfx := range []string{"sha256/", "sha256//", "sha256:", ""} {
				parsed, pErr := ParseSPKIPin(pfx + stdB64)
				if pErr != nil || !bytes.Equal(parsed, digest) {
					rt.Fatalf("ParseSPKIPin(%q) = (%x, %v), want %x", pfx+stdB64, parsed, pErr, digest)
				}
			}
			canonical := base64.RawURLEncoding.EncodeToString(digest)
			stacked := rapid.SampledFrom([]string{
				"sha256//sha256/" + canonical,
				"sha256//sha256:" + canonical,
				"sha256/sha256:" + canonical,
				"sha256//sha256/sha256:" + canonical,
				"sha256//sha256/" + stdB64,
				"sha256/sha256/" + canonical,
			}).Draw(rt, "stacked")
			if parsed, pErr := ParseSPKIPin(stacked); pErr == nil {
				rt.Fatalf("ParseSPKIPin accepted stacked prefix %q -> %x", stacked, parsed)
			}
		})
	})
}

func TestProperty_TransportPinRegistryIsolationAndNormalization_d696855a7(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		hostKey := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "hostKey")
		phonePriv := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "phonePriv")
		phonePub := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "phonePub")

		// NewTransport rejects invalid pins.
		if _, err := NewTransport(TransportConfig{
			HostPublicKey: hostKey,
			PhoneKey:      KeyPair{Private: phonePriv, Public: phonePub},
			RelaySPKIPins: map[string][]string{"wss://relay.example.com": {"invalid-pin"}},
		}); err == nil {
			t.Fatalf("NewTransport accepted invalid SPKI pin")
		}

		tr, err := NewTransport(TransportConfig{
			HostPublicKey: hostKey,
			PhoneKey:      KeyPair{Private: phonePriv, Public: phonePub},
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}
		defer tr.Close()

		pin1 := ComputeSPKIPin(rapid.SliceOfN(rapid.Byte(), 4, 32).Draw(t, "p1"))
		pin2 := ComputeSPKIPin(rapid.SliceOfN(rapid.Byte(), 4, 32).Draw(t, "p2"))
		spellings := []string{
			"wss://Relay.Example.COM:8443/",
			"https://relay.example.com:8443/v1/connect/abc",
			"WSS://relay.example.com:8443",
		}
		setURL := rapid.SampledFrom(spellings).Draw(t, "setURL")
		queryURL := rapid.SampledFrom(spellings).Draw(t, "queryURL")

		inputPins := []string{pin1, pin2}
		if err := tr.SetRelaySPKIPins(setURL, inputPins); err != nil {
			t.Fatalf("SetRelaySPKIPins: %v", err)
		}
		// Mutate caller slice after setting -> must not corrupt stored pins.
		inputPins[0] = "MUTATED"
		got := tr.spkiPinsFor(queryURL)
		if !slices.Equal(got, []string{pin1, pin2}) {
			t.Fatalf("spkiPinsFor(%q) = %v, want [%s %s]", queryURL, got, pin1, pin2)
		}
		// Mutate returned slice -> must not corrupt stored pins.
		got[0] = "MUTATED2"
		if !slices.Equal(tr.spkiPinsFor(queryURL), []string{pin1, pin2}) {
			t.Fatalf("spkiPinsFor did not return defensive copy")
		}

		// Invalid update must fail without mutating stored pins.
		if err := tr.SetRelaySPKIPins(queryURL, []string{pin1, "bad"}); err == nil {
			t.Fatalf("SetRelaySPKIPins accepted invalid pin")
		}
		if !slices.Equal(tr.spkiPinsFor(setURL), []string{pin1, pin2}) {
			t.Fatalf("failed SetRelaySPKIPins mutated existing stored pins")
		}

		// Passing empty slice deletes the entry.
		if err := tr.SetRelaySPKIPins(queryURL, nil); err != nil {
			t.Fatalf("SetRelaySPKIPins(nil): %v", err)
		}
		if rem := tr.spkiPinsFor(setURL); len(rem) != 0 {
			t.Fatalf("expected cleared pins, got %v", rem)
		}
	})
}

func TestProperty_StreamWindowSaturationAndLifecycle_7b8da1b9e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		sCtx, sCancel := context.WithCancelCause(context.Background())
		defer sCancel(nil)
		sess := &Session{
			ctx:          sCtx,
			cancel:       sCancel,
			closed:       make(chan struct{}),
			out:          make(chan []byte, 16),
			urgent:       make(chan []byte, 16),
			nextStreamID: 1,
			streams:      make(map[uint32]*clientStream),
		}

		// 1. sendWindow saturation on arbitrary uint32 increments & takeWindow bounds.
		reqCtx, reqCancel := context.WithCancel(context.Background())
		defer reqCancel()
		st, err := sess.openStream(reqCtx)
		if err != nil || st == nil {
			t.Fatalf("openStream failed: st=%v err=%v", st, err)
		}
		// Start near MaxInt64 occasionally to stress overflow protection.
		if rapid.Bool().Draw(t, "nearMax") {
			st.mu.Lock()
			st.sendWindow = math.MaxInt64 - int64(rapid.IntRange(0, 1000).Draw(t, "headroom"))
			st.mu.Unlock()
		}
		nOps := rapid.IntRange(2, 20).Draw(t, "nOps")
		for i := 0; i < nOps; i++ {
			if rapid.Bool().Draw(t, fmt.Sprintf("isAdd_%d", i)) {
				inc := rapid.OneOf(
					rapid.Just(uint32(math.MaxUint32)),
					rapid.Uint32(),
				).Draw(t, fmt.Sprintf("inc_%d", i))
				st.addWindow(inc)
				st.mu.Lock()
				win := st.sendWindow
				st.mu.Unlock()
				if win < 0 {
					t.Fatalf("sendWindow overflowed negative: %d", win)
				}
			} else {
				want := rapid.IntRange(1, 65536).Draw(t, fmt.Sprintf("want_%d", i))
				st.mu.Lock()
				before := st.sendWindow
				st.mu.Unlock()
				if before > 0 {
					got, takeErr := st.takeWindow(reqCtx, want)
					if takeErr != nil {
						t.Fatalf("takeWindow failed with positive window %d: %v", before, takeErr)
					}
					if got <= 0 || int64(got) > before || got > want {
						t.Fatalf("takeWindow(%d) with window=%d returned invalid %d", want, before, got)
					}
				}
			}
		}

		// 2. deliverEOF before deliverResponse aborts with io.ErrUnexpectedEOF and clears chunks.
		stEarly, err := sess.openStream(context.Background())
		if err != nil || stEarly == nil {
			t.Fatalf("openStream early: %v", err)
		}
		stEarly.deliverData([]byte("orphan-chunk"))
		stEarly.deliverEOF()
		if _, wErr := stEarly.waitResponse(context.Background()); !errors.Is(wErr, io.ErrUnexpectedEOF) {
			t.Fatalf("deliverEOF before deliverResponse waitResponse err=%v, want io.ErrUnexpectedEOF", wErr)
		}
		stEarly.mu.Lock()
		earlyChunks := len(stEarly.chunks)
		stEarly.mu.Unlock()
		if earlyChunks != 0 {
			t.Fatalf("early EOF did not clear buffered chunks: %d remain", earlyChunks)
		}

		// 3. Concurrent streamBodyReader cancel vs Read/Close is race-free.
		rCtx, rCancel := context.WithCancel(context.Background())
		stBody, err := sess.openStream(rCtx)
		if err != nil || stBody == nil {
			t.Fatalf("openStream body: %v", err)
		}
		stBody.deliverResponse(ResponseHead{Status: http.StatusOK})
		stBody.deliverData([]byte("hello"))
		reader := newStreamBodyReader(rCtx, sess, stBody)
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			rCancel()
		}()
		go func() {
			defer wg.Done()
			buf := make([]byte, 16)
			_, _ = reader.Read(buf)
		}()
		go func() {
			defer wg.Done()
			_ = reader.Close()
		}()
		wg.Wait()

		// 4. Concurrent openStream vs shutdown never returns (nil, nil).
		var openWG sync.WaitGroup
		for i := 0; i < 4; i++ {
			openWG.Add(1)
			go func() {
				defer openWG.Done()
				s, e := sess.openStream(context.Background())
				if s == nil && e == nil {
					t.Errorf("openStream returned (nil, nil)")
				}
			}()
		}
		sess.shutdown(ErrSessionClosed)
		openWG.Wait()
	})
}

func TestProperty_TransportCloseKeyZeroAndRoundTripNilGuards_7b8da1b9e(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		hostKey := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "hostKey")
		phonePriv := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "phonePriv")
		phonePub := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "phonePub")

		tr, err := NewTransport(TransportConfig{
			HostPublicKey: hostKey,
			PhoneKey:      KeyPair{Private: phonePriv, Public: phonePub},
			DialTimeout:   30 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewTransport: %v", err)
		}

		// Nil request and nil URL are rejected safely.
		if _, err := tr.RoundTrip(nil); err == nil {
			t.Fatalf("RoundTrip(nil) should fail")
		}
		if _, err := tr.RoundTrip(&http.Request{}); err == nil {
			t.Fatalf("RoundTrip(nil URL) should fail")
		}

		// Concurrent EnsureConnected / ProbeAndSelect / RoundTrip vs Close never data-races key zeroing.
		var wg sync.WaitGroup
		wg.Add(4)
		go func() {
			defer wg.Done()
			_, _ = tr.EnsureConnected(context.Background())
		}()
		go func() {
			defer wg.Done()
			_, _, _ = tr.ProbeAndSelect(context.Background())
		}()
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, "http://linger.local/healthz", nil)
			_, _ = tr.RoundTrip(req)
		}()
		go func() {
			defer wg.Done()
			_ = tr.Close()
		}()
		wg.Wait()

		// Verify phoneKey is zeroed after Close.
		tr.mu.RLock()
		for _, b := range tr.phoneKey.Private {
			if b != 0 {
				tr.mu.RUnlock()
				t.Fatalf("phoneKey.Private was not zeroed on Close")
			}
		}
		tr.mu.RUnlock()

		// installSession returns false and closes any session arriving after Close.
		sCtx, sCancel := context.WithCancelCause(context.Background())
		closedCh := make(chan struct{})
		close(closedCh)
		fakeSess := &Session{
			wire:    &noopWire{},
			ctx:     sCtx,
			cancel:  sCancel,
			closed:  closedCh,
			streams: map[uint32]*clientStream{},
		}
		if tr.installSession(fakeSess, RouteLAN, "ws://127.0.0.1:1") {
			t.Fatalf("installSession returned true after Transport.Close")
		}
		if fakeSess.Err() == nil {
			t.Fatalf("rejected late session was not shut down by installSession")
		}
	})
}

type noopWire struct{}

func (*noopWire) Read(ctx context.Context) ([]byte, error) { return nil, io.EOF }
func (*noopWire) Write(ctx context.Context, _ []byte) error {
	return io.EOF
}
func (*noopWire) Close(int, string) {}

func TestProperty_WSWireCancelAndCloseSafety_7b8da1b9e(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	rapid.Check(t, func(t *rapid.T) {
		serverHold := make(chan struct{})
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer c.Close()
			<-serverHold
		}))
		defer func() {
			close(serverHold)
			ts.Close()
		}()

		wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
		conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		wire := NewWSWire(conn)
		defer wire.Close(CloseNormal, "done")

		// 1. Pre-canceled contexts immediately return context error on Read and Write.
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := wire.Read(canceledCtx); !errors.Is(err, context.Canceled) {
			t.Fatalf("Read(canceled) = %v, want context.Canceled", err)
		}
		if err := wire.Write(canceledCtx, []byte("abc")); !errors.Is(err, context.Canceled) {
			t.Fatalf("Write(canceled) = %v, want context.Canceled", err)
		}

		// 2. Concurrent cancellation of Read + concurrent Close never races or deadlocks.
		delayMs := rapid.IntRange(0, 5).Draw(t, "cancelDelay")
		readCtx, readCancel := context.WithCancel(context.Background())
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			_, _ = wire.Read(readCtx)
		}()
		go func() {
			defer wg.Done()
			if delayMs > 0 {
				time.Sleep(time.Duration(delayMs) * time.Millisecond)
			}
			readCancel()
		}()
		go func() {
			defer wg.Done()
			wire.Close(CloseNormal, "closing")
		}()
		wg.Wait()
	})
}
