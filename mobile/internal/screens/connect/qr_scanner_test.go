package connect_test

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type mockScannerPerm struct {
	mu           sync.Mutex
	status       qrscan.PermissionStatus
	requestRes   qrscan.PermissionStatus
	settingsOpen atomic.Int32
}

func (m *mockScannerPerm) Check(_ context.Context) (qrscan.PermissionStatus, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status, nil
}

func (m *mockScannerPerm) Request(_ context.Context) (qrscan.PermissionStatus, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.status = m.requestRes
	return m.requestRes, nil
}

func (m *mockScannerPerm) OpenSettings() error {
	m.settingsOpen.Add(1)
	return nil
}

type mockCameraSession struct {
	destroyed atomic.Int32
	torchOn   atomic.Bool
}

func (m *mockCameraSession) View() ui.NativeWebView { return nil }
func (m *mockCameraSession) SetTorch(_ context.Context, on bool) error {
	m.torchOn.Store(on)
	return nil
}
func (m *mockCameraSession) SetPaused(_ context.Context, _ bool) error { return nil }
func (m *mockCameraSession) Destroy()                                  { m.destroyed.Add(1) }

type mockCameraBackend struct {
	mu        sync.Mutex
	supported bool
	hasTorch  bool
	sessions  []*mockCameraSession
}

func (b *mockCameraBackend) Supported(_ *mygo.Window) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.supported
}

func (b *mockCameraBackend) Open(_ context.Context, _ *mygo.Window, _ qrscan.OpenOptions, cb qrscan.SessionCallbacks) (qrscan.PreviewSession, error) {
	b.mu.Lock()
	s := &mockCameraSession{}
	b.sessions = append(b.sessions, s)
	hasTorch := b.hasTorch
	b.mu.Unlock()
	if cb.OnReady != nil {
		cb.OnReady(hasTorch)
	}
	return s, nil
}

func (b *mockCameraBackend) lastSession() *mockCameraSession {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.sessions) == 0 {
		return nil
	}
	return b.sessions[len(b.sessions)-1]
}

func waitScannerPhase(t *testing.T, tt *ui.Tester, ctl *qrscan.Controller, want qrscan.Phase) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if ctl.Snapshot().Phase == want {
			tt.Frame()
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for scanner phase %s (got %s)", want, ctl.Snapshot().Phase)
}

func TestHubQRScannerUnsupportedDesktopFallback(t *testing.T) {
	_, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	tt.Frame()

	if !tt.HasText("Camera Scanner Unavailable") {
		t.Fatalf("expected unsupported modal on desktop preview, texts=%v", tt.Texts())
	}
	if !tt.HasText("Paste Pairing Link") || !tt.HasText("Use 6-Digit PIN") {
		t.Fatalf("expected fallback CTAs inside unsupported modal, texts=%v", tt.Texts())
	}

	// Clicking Paste Pairing Link closes modal and opens Advanced pairing URI field.
	if err := tt.Click("Paste Pairing Link"); err != nil {
		t.Fatalf("click Paste Pairing Link: %v", err)
	}
	tt.Frame()
	if hub.Scanner().Snapshot().Open {
		t.Fatal("expected scanner overlay to close after tapping Paste Pairing Link")
	}
	if !tt.HasText("Pairing Link") {
		t.Fatalf("expected Pairing Link field expanded after fallback, texts=%v", tt.Texts())
	}
}

func TestHubQRScannerPermissionDeniedSettingsAndRetryUI(t *testing.T) {
	_, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	perm := &mockScannerPerm{
		status:     qrscan.PermissionNotDetermined,
		requestRes: qrscan.PermissionDenied,
	}
	backend := &mockCameraBackend{supported: true, hasTorch: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhasePermissionDenied)

	if !tt.HasText("Camera Access Needed") || !tt.HasText("Open Settings") {
		t.Fatalf("expected permission denied recovery UI, texts=%v", tt.Texts())
	}

	if err := tt.Click("Open Settings"); err != nil {
		t.Fatalf("click Open Settings: %v", err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && perm.settingsOpen.Load() == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	if perm.settingsOpen.Load() != 1 {
		t.Fatal("expected OpenSettings to be called once")
	}

	// Grant permission and tap Try Again -> enters live scanning overlay.
	perm.mu.Lock()
	perm.status = qrscan.PermissionGranted
	perm.requestRes = qrscan.PermissionGranted
	perm.mu.Unlock()

	if err := tt.Click("Try Again"); err != nil {
		t.Fatalf("click Try Again: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	if !tt.HasText("Scan Pairing QR Code") || !tt.HasText("Torch") {
		t.Fatalf("expected live scanner overlay with Torch control, texts=%v", tt.Texts())
	}

	// Cancel closes overlay and destroys hardware camera session.
	sess := backend.lastSession()
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("click Cancel: %v", err)
	}
	tt.Frame()
	if hub.Scanner().Snapshot().Open {
		t.Fatal("expected scanner closed after Cancel")
	}
	if sess == nil || sess.destroyed.Load() != 1 {
		t.Fatal("expected camera session destroyed on Cancel")
	}
}

func TestHubQRScannerEndToEndValidQRFrameAutoPairsAndReleasesCamera(t *testing.T) {
	store, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	var connectedToast atomic.Value
	hub.SetOnConnected(func(msg string) {
		connectedToast.Store(msg)
	})

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true, hasTorch: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	sess := backend.lastSession()
	if sess == nil {
		t.Fatal("expected active camera session")
	}

	// 1. Non-pairing QR shows friendly inline hint and keeps camera running.
	badQR, err := qrscan.EncodeQRImage("https://example.com/unrelated", 320)
	if err != nil {
		t.Fatalf("EncodeQRImage(bad): %v", err)
	}
	if _, err := hub.InjectQRFrame(badQR); err != nil {
		t.Fatalf("InjectQRFrame(bad): %v", err)
	}
	tt.Frame()
	if !tt.HasText("Not a valid LingerX pairing QR code.") {
		t.Fatalf("expected inline invalid QR feedback, texts=%v", tt.Texts())
	}
	if !hub.Scanner().Snapshot().Open || sess.destroyed.Load() != 0 {
		t.Fatal("expected scanner to remain open after non-pairing QR")
	}

	// 2. Real TLS-pinned lingerx://pair QR image closes camera and completes pairing with FakeServer.
	hostPort := strings.TrimPrefix(srv.URL, "https://")
	host, portStr, _ := strings.Cut(hostPort, ":")
	pairURI := "lingerx://pair?v=1&host=" + host + "&port=" + portStr + "&tls=1&fp=" + srv.Fingerprint + "&code=" + srv.PairCode + "&name=Studio+Mac"
	validQR, err := qrscan.EncodeQRImage(pairURI, 420)
	if err != nil {
		t.Fatalf("EncodeQRImage(valid): %v", err)
	}
	if _, err := hub.InjectQRFrame(validQR); err != nil {
		t.Fatalf("InjectQRFrame(valid): %v", err)
	}

	if hub.Scanner().Snapshot().Open {
		t.Fatal("scanner overlay must close immediately on valid pairing QR")
	}
	if sess.destroyed.Load() != 1 {
		t.Fatalf("camera session must be destroyed immediately, got %d", sess.destroyed.Load())
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if v := connectedToast.Load(); v != nil && v.(string) != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if v := connectedToast.Load(); v == nil || !strings.Contains(v.(string), "Studio Mac") {
		t.Fatalf("expected onConnected toast for Studio Mac, got %v (texts=%v)", v, tt.Texts())
	}
	if snap := store.Snapshot(); len(snap.Hosts) != 1 || snap.Hosts[0].Name != "Studio Mac" {
		t.Fatalf("expected Studio Mac saved after QR scan pairing, got %+v", snap.Hosts)
	}
}

func TestHubQRScannerPlainHTTPRequiresExplicitOptIn(t *testing.T) {
	store, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	sess := backend.lastSession()

	plainURI := "lingerx://pair?v=1&host=192.168.1.90&port=48210&tls=0&code=plaincode123&name=Dev+Box"
	plainQR, err := qrscan.EncodeQRImage(plainURI, 360)
	if err != nil {
		t.Fatalf("EncodeQRImage(plain): %v", err)
	}
	if _, err := hub.InjectQRFrame(plainQR); err != nil {
		t.Fatalf("InjectQRFrame(plain): %v", err)
	}
	tt.Frame()

	if hub.Scanner().Snapshot().Open || sess.destroyed.Load() != 1 {
		t.Fatal("expected camera released after scanning plain HTTP QR")
	}
	if len(store.Snapshot().Hosts) != 0 {
		t.Fatal("plain HTTP QR must NOT auto-pair without explicit opt-in")
	}
	if !tt.HasText("Scanned a plain-HTTP pairing QR for Dev Box.") {
		t.Fatalf("expected explicit plain-HTTP review notice, texts=%v", tt.Texts())
	}
}

func TestHubQRScannerFallbackPINSegmentSwitchAndBilingualViewports(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	store, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	store.InjectDiscoveredHosts([]discovery.DiscoveredHost{
		{
			HostID:      "host_nearby",
			Name:        "Office Mac",
			Host:        "192.168.1.77",
			Port:        48210,
			TLS:         false,
			PairingOpen: true,
		},
	})
	hub.SelectSegment(1)

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true, hasTorch: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	// Verify zh-Hans + light/dark across standard mobile viewports.
	i18n.SetPreference(config.LanguageZhHans)
	for _, vp := range testutil.StandardMobileViewports {
		for _, dark := range []bool{false, true} {
			tt := testutil.NewPhoneTester(func(c *ui.Context) {
				if dark {
					c.SetTheme(theme.TownDark())
				} else {
					c.SetTheme(theme.TownLight())
				}
				ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
					hub.View(c)
				})
			}, vp)
			hub.Scanner().Open(nil)
			waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
			if !tt.HasText(i18n.T("connect.qr_scanner_title")) {
				t.Fatalf("expected zh-Hans scanner title on %s (dark=%v)", vp.Name, dark)
			}
			// Switching segment away from Pair releases camera cleanly.
			sess := backend.lastSession()
			hub.SelectSegment(0)
			tt.Frame()
			if hub.Scanner().Snapshot().Open || sess.destroyed.Load() != 1 {
				t.Fatalf("expected segment switch to release camera on %s", vp.Name)
			}
			hub.SelectSegment(1)
		}
	}

	// Verify Use 6-Digit PIN fallback opens PIN sheet for discovered host and releases camera.
	i18n.SetPreference(config.LanguageEN)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	sess := backend.lastSession()

	if err := tt.Click("Use 6-Digit PIN"); err != nil {
		t.Fatalf("click Use 6-Digit PIN: %v", err)
	}
	tt.Frame()
	if hub.Scanner().Snapshot().Open || sess.destroyed.Load() != 1 {
		t.Fatal("expected Use 6-Digit PIN to close scanner and destroy camera")
	}
	if !tt.HasText("Pair with 6-Digit PIN") {
		t.Fatalf("expected PIN sheet open after fallback tap, texts=%v", tt.Texts())
	}
}

func TestHubQRScannerFallbackPINOpensManualSheetWhenZeroDiscovered(t *testing.T) {
	_, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)

	// Zero discovered LAN hosts (e.g. Tailscale / isolated Wi-Fi): tapping Use 6-Digit PIN
	// must open the direct manual address + 6-digit PIN modal instead of silently failing.
	if err := tt.Click("Use 6-Digit PIN"); err != nil {
		t.Fatalf("click Use 6-Digit PIN: %v", err)
	}
	tt.Frame()
	if hub.Scanner().Snapshot().Open {
		t.Fatal("expected scanner closed after tapping Use 6-Digit PIN")
	}
	if !tt.HasText("Enter Computer Address & 6-Digit PIN") || !tt.HasText("Computer Address") {
		t.Fatalf("expected manual address + 6-digit PIN sheet, texts=%v", tt.Texts())
	}
}

func TestHubQRScannerPlainHTTPConfirmSheetCancelAndTrustPair(t *testing.T) {
	store, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	// Plain-HTTP FakeServer (tls=false).
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer(plain): %v", err)
	}
	defer srv.Close()

	var connectedMsg atomic.Value
	hub.SetOnConnected(func(msg string) { connectedMsg.Store(msg) })

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	hostPort := strings.TrimPrefix(srv.URL, "http://")
	host, portStr, _ := strings.Cut(hostPort, ":")
	plainURI := "lingerx://pair?v=1&host=" + host + "&port=" + portStr + "&tls=0&code=" + srv.PairCode + "&name=Dev+Box"
	plainQR, err := qrscan.EncodeQRImage(plainURI, 420)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}

	// 1. Scan plain HTTP QR -> explicit warning confirmation sheet; tapping Cancel aborts without pairing.
	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	if _, err := hub.InjectQRFrame(plainQR); err != nil {
		t.Fatalf("InjectQRFrame: %v", err)
	}
	for range 5 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
	if !tt.HasText("Unencrypted HTTP Network") || !tt.HasText("Trust this network & pair") {
		t.Fatalf("expected explicit plain HTTP warning confirmation sheet, texts=%v", tt.Texts())
	}
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("click Cancel: %v", err)
	}
	for range 5 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
	if len(store.Snapshot().Hosts) != 0 {
		t.Fatal("Cancel must not pair plain HTTP host")
	}

	// 2. Scan again and tap "Trust this network & pair" -> pairs cleanly.
	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code (2): %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)
	if _, err := hub.InjectQRFrame(plainQR); err != nil {
		t.Fatalf("InjectQRFrame (2): %v", err)
	}
	for range 5 {
		tt.Frame()
		tt.Advance(300 * time.Millisecond)
		tt.Frame()
	}
	if err := tt.Click("Trust this network & pair"); err != nil {
		t.Fatalf("click Trust this network & pair: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if v := connectedMsg.Load(); v != nil && v.(string) != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if len(store.Snapshot().Hosts) != 1 || !store.Snapshot().Hosts[0].AllowPlainHTTP {
		t.Fatalf("expected plain HTTP host paired with AllowPlainHTTP=true after explicit trust confirmation, got %+v", store.Snapshot().Hosts)
	}
}

func TestHubQRScannerPairingProgressAndScanAgainOnError(t *testing.T) {
	_, hub := newTestStoreAndHub(t)
	t.Cleanup(hub.Close)
	hub.SelectSegment(1)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	// Gate /companion/v1/pair so we can deterministically observe the Pairing progress spinner,
	// then fail the request so we verify the one-tap "Scan Again" action button!
	claimStarted := make(chan struct{})
	releaseClaim := make(chan struct{})
	var closeOnce sync.Once
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/pair" {
			closeOnce.Do(func() { close(claimStarted) })
			<-releaseClaim
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"INVALID_CODE","message":"expired QR"}}`))
			return true
		}
		return false
	})

	perm := &mockScannerPerm{status: qrscan.PermissionGranted}
	backend := &mockCameraBackend{supported: true}
	hub.SetScannerPermissions(perm)
	hub.SetScannerBackend(backend)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			hub.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Scan QR Code"); err != nil {
		t.Fatalf("click Scan QR Code: %v", err)
	}
	waitScannerPhase(t, tt, hub.Scanner(), qrscan.PhaseScanning)

	hostPort := strings.TrimPrefix(srv.URL, "https://")
	host, portStr, _ := strings.Cut(hostPort, ":")
	pairURI := "lingerx://pair?v=1&host=" + host + "&port=" + portStr + "&tls=1&fp=" + srv.Fingerprint + "&code=" + srv.PairCode + "&name=Studio+Mac"
	validQR, err := qrscan.EncodeQRImage(pairURI, 420)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}
	if _, err := hub.InjectQRFrame(validQR); err != nil {
		t.Fatalf("InjectQRFrame: %v", err)
	}

	// Pump frames so Hub drains EnqueueUI from onQRPairingScanned and launches pairURIAsync.
	waitDeadline := time.Now().Add(2 * time.Second)
	started := false
	for time.Now().Before(waitDeadline) && !started {
		tt.Frame()
		select {
		case <-claimStarted:
			started = true
		default:
			time.Sleep(10 * time.Millisecond)
		}
	}
	if !started {
		t.Fatal("timed out waiting for pair request to start")
	}

	tt.Frame()
	if !tt.HasText("Pairing with Studio Mac\u2026") {
		t.Fatalf("expected visible pairing-in-progress feedback after camera closes, texts=%v", tt.Texts())
	}

	close(releaseClaim)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if tt.HasText("Scan Again") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Scan Again") {
		t.Fatalf("expected one-tap 'Scan Again' CTA on QR pairing failure banner, texts=%v", tt.Texts())
	}
}
