//go:build !corebridge

package qrscan_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/qrscan"
)

const testSPKIFP = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"

func testValidPairingURI(t *testing.T, tlsEnabled bool) string {
	t.Helper()
	uri, err := discovery.FormatPairingURI(discovery.PairingPayload{
		Version:        1,
		Host:           "192.168.1.42",
		Port:           48210,
		TLS:            tlsEnabled,
		TLSFingerprint: testSPKIFP,
		Code:           "secret_pair_code_12345",
		Name:           "Studio Mac",
		TailscaleHost:  "100.64.0.10",
	})
	if err != nil {
		t.Fatalf("FormatPairingURI: %v", err)
	}
	return uri
}

func invertImage(src image.Image) image.Image {
	b := src.Bounds()
	dst := image.NewGray(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			g := color.GrayModel.Convert(src.At(x, y)).(color.Gray)
			dst.SetGray(x-b.Min.X, y-b.Min.Y, color.Gray{Y: 255 - g.Y})
		}
	}
	return dst
}

func toGrayBytes(src image.Image) (int, int, []byte) {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	out := make([]byte, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			g := color.GrayModel.Convert(src.At(b.Min.X+x, b.Min.Y+y)).(color.Gray)
			out[y*w+x] = g.Y
		}
	}
	return w, h, out
}

func TestDecodeValidPairingQRStandardInvertedGrayAndPNG(t *testing.T) {
	uri := testValidPairingURI(t, true)
	img, err := qrscan.EncodeQRImage(uri, 360)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}

	// 1. Standard image.Image decode.
	got, err := qrscan.DecodeImage(img)
	if err != nil {
		t.Fatalf("DecodeImage(standard): %v", err)
	}
	if got != uri {
		t.Fatalf("DecodeImage = %q, want %q", got, uri)
	}
	parsed, err := discovery.ParsePairingURI(got)
	if err != nil {
		t.Fatalf("ParsePairingURI(decoded): %v", err)
	}
	if parsed.Host != "192.168.1.42" || parsed.Port != 48210 || !parsed.TLS || parsed.TLSFingerprint != testSPKIFP || parsed.TailscaleHost != "100.64.0.10" {
		t.Fatalf("unexpected parsed payload: %+v", parsed)
	}

	// 2. Inverted dark-mode QR decode.
	invGot, err := qrscan.DecodeImage(invertImage(img))
	if err != nil {
		t.Fatalf("DecodeImage(inverted): %v", err)
	}
	if invGot != uri {
		t.Fatalf("DecodeImage(inverted) = %q, want %q", invGot, uri)
	}

	// 3. Raw 8-bit grayscale Y-plane decode.
	w, h, luma := toGrayBytes(img)
	grayGot, err := qrscan.DecodeGray(w, h, luma)
	if err != nil {
		t.Fatalf("DecodeGray: %v", err)
	}
	if grayGot != uri {
		t.Fatalf("DecodeGray = %q, want %q", grayGot, uri)
	}

	// 4. Encoded PNG bytes decode.
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	bytesGot, err := qrscan.DecodeBytes(buf.Bytes())
	if err != nil {
		t.Fatalf("DecodeBytes: %v", err)
	}
	if bytesGot != uri {
		t.Fatalf("DecodeBytes = %q, want %q", bytesGot, uri)
	}

	// 5. Legacy linger://pair?... scheme remains supported.
	legacyURI := "linger://pair?v=1&host=192.168.1.50&port=48210&tls=1&fp=" + testSPKIFP + "&code=legacy123&name=Legacy+Mac"
	legacyImg, err := qrscan.EncodeQRImage(legacyURI, 360)
	if err != nil {
		t.Fatalf("EncodeQRImage(legacy): %v", err)
	}
	legacyGot, err := qrscan.DecodeImage(legacyImg)
	if err != nil {
		t.Fatalf("DecodeImage(legacy): %v", err)
	}
	if _, err := discovery.ParsePairingURI(legacyGot); err != nil {
		t.Fatalf("ParsePairingURI(legacy): %v", err)
	}
}

func TestDecodeEmptyAndNonQRFrames(t *testing.T) {
	if _, err := qrscan.DecodeImage(nil); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("DecodeImage(nil) = %v, want ErrEmptyFrame", err)
	}
	if _, err := qrscan.DecodeImage(image.NewGray(image.Rect(0, 0, 0, 0))); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("DecodeImage(0x0) = %v, want ErrEmptyFrame", err)
	}
	if _, err := qrscan.DecodeGray(10, 10, make([]byte, 5)); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("DecodeGray(short) = %v, want ErrEmptyFrame", err)
	}
	if _, err := qrscan.DecodeBytes(nil); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("DecodeBytes(nil) = %v, want ErrEmptyFrame", err)
	}

	blank := image.NewGray(image.Rect(0, 0, 200, 200))
	for i := range blank.Pix {
		blank.Pix[i] = 255
	}
	if _, err := qrscan.DecodeImage(blank); !errors.Is(err, qrscan.ErrNoQRCode) {
		t.Fatalf("DecodeImage(blank) = %v, want ErrNoQRCode", err)
	}
}

func TestDecodeDensePairingQRWithInteriorFinderCollision(t *testing.T) {
	// Deterministic regression vector whose encoded data modules trigger an interior
	// 1:1:3:1:1 false finder collision in gozxing's single-symbol QRCodeReader
	// (previously failing with NotFoundException: dimension = 27).
	const hardURI = "lingerx://pair?v=1&host=127.0.0.1&port=50152&tls=1&fp=sha256:RddltuGZ9HBg5AToHYdfHr1l0mPI-CFEuHJi2xNOkAQ&code=pair_code_secret_123&name=Studio+Mac"

	img, err := qrscan.EncodeQRImage(hardURI, 420)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}
	got, err := qrscan.DecodeImage(img)
	if err != nil {
		t.Fatalf("DecodeImage(standalone hard URI): %v", err)
	}
	if got != hardURI {
		t.Fatalf("DecodeImage(standalone hard URI) = %q, want %q", got, hardURI)
	}

	// Verify decode also succeeds when embedded inside a darker simulated camera frame
	// (where PURE_BARCODE cannot apply and MultiQR finder fallback must recover it).
	b := img.Bounds()
	cam := image.NewGray(image.Rect(0, 0, b.Dx()+240, b.Dy()+360))
	draw.Draw(cam, cam.Bounds(), image.NewUniform(color.Gray{Y: 40}), image.Point{}, draw.Src)
	draw.Draw(cam, image.Rect(110, 170, 110+b.Dx(), 170+b.Dy()), img, b.Min, draw.Src)
	camGot, err := qrscan.DecodeImage(cam)
	if err != nil {
		t.Fatalf("DecodeImage(camera-framed hard URI): %v", err)
	}
	if camGot != hardURI {
		t.Fatalf("DecodeImage(camera-framed hard URI) = %q, want %q", camGot, hardURI)
	}

	// Verify 200 deterministic pairing URIs decode reliably without flakes.
	for i := 0; i < 200; i++ {
		h := sha256.Sum256([]byte(fmt.Sprintf("pairing-uri-seed-%d", i)))
		fp := "sha256:" + base64.RawURLEncoding.EncodeToString(h[:])
		uri := fmt.Sprintf("lingerx://pair?v=1&host=127.0.0.1&port=%d&tls=1&fp=%s&code=pair_code_secret_123&name=Studio+Mac", 50000+i, fp)
		frame, err := qrscan.EncodeQRImage(uri, 420)
		if err != nil {
			t.Fatalf("EncodeQRImage(%d): %v", i, err)
		}
		decoded, err := qrscan.DecodeImage(frame)
		if err != nil {
			t.Fatalf("DecodeImage(%d, uri=%q): %v", i, uri, err)
		}
		if decoded != uri {
			t.Fatalf("DecodeImage(%d) = %q, want %q", i, decoded, uri)
		}
	}
}

type fakePermProvider struct {
	mu           sync.Mutex
	checkStatus  qrscan.PermissionStatus
	checkErr     error
	reqStatus    qrscan.PermissionStatus
	reqErr       error
	checkCalls   int
	requestCalls int
	settingsCnt  int
}

func (f *fakePermProvider) Check(_ context.Context) (qrscan.PermissionStatus, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.checkCalls++
	return f.checkStatus, f.checkErr
}

func (f *fakePermProvider) Request(_ context.Context) (qrscan.PermissionStatus, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requestCalls++
	if f.reqErr == nil {
		f.checkStatus = f.reqStatus
	}
	return f.reqStatus, f.reqErr
}

func (f *fakePermProvider) OpenSettings() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settingsCnt++
	return nil
}

type fakeSession struct {
	mu        sync.Mutex
	destroyed atomic.Int32
	torchOn   bool
	torchErr  error
	paused    bool
	cb        qrscan.SessionCallbacks
}

func (s *fakeSession) View() ui.NativeWebView { return nil }
func (s *fakeSession) SetTorch(_ context.Context, on bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.torchErr != nil {
		return s.torchErr
	}
	s.torchOn = on
	return nil
}
func (s *fakeSession) SetPaused(_ context.Context, paused bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paused = paused
	return nil
}
func (s *fakeSession) Destroy() {
	s.destroyed.Add(1)
}

type fakeBackend struct {
	mu        sync.Mutex
	supported bool
	openErr   error
	autoReady bool
	hasTorch  bool
	openDelay time.Duration
	openCount int
	sessions  []*fakeSession
}

func (b *fakeBackend) Supported(_ *mygo.Window) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.supported
}

func (b *fakeBackend) Open(ctx context.Context, _ *mygo.Window, _ qrscan.OpenOptions, cb qrscan.SessionCallbacks) (qrscan.PreviewSession, error) {
	b.mu.Lock()
	delay := b.openDelay
	b.mu.Unlock()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	b.mu.Lock()
	b.openCount++
	if b.openErr != nil {
		err := b.openErr
		b.mu.Unlock()
		return nil, err
	}
	sess := &fakeSession{cb: cb}
	b.sessions = append(b.sessions, sess)
	autoReady := b.autoReady
	hasTorch := b.hasTorch
	b.mu.Unlock()
	if autoReady && cb.OnReady != nil {
		cb.OnReady(hasTorch)
	}
	return sess, nil
}

func (b *fakeBackend) latestSession() *fakeSession {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.sessions) == 0 {
		return nil
	}
	return b.sessions[len(b.sessions)-1]
}

func waitForPhase(t *testing.T, ctl *qrscan.Controller, want qrscan.Phase) qrscan.Snapshot {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		snap := ctl.Snapshot()
		if snap.Phase == want {
			return snap
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for phase %s (got %s)", want, ctl.Snapshot().Phase)
	return qrscan.Snapshot{}
}

func TestControllerUnsupportedDesktopDoesNotPromptPermission(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionNotDetermined}
	backend := &fakeBackend{supported: false}
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:     backend,
		Permissions: perm,
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	snap := ctl.Snapshot()
	if !snap.Open || snap.Phase != qrscan.PhaseUnsupported {
		t.Fatalf("expected Open+PhaseUnsupported, got %+v", snap)
	}
	if perm.checkCalls != 0 || perm.requestCalls != 0 {
		t.Fatalf("desktop unsupported flow must not query OS permissions, got check=%d req=%d", perm.checkCalls, perm.requestCalls)
	}
}

func TestControllerPermissionDeniedSettingsAndAutoResume(t *testing.T) {
	perm := &fakePermProvider{
		checkStatus: qrscan.PermissionNotDetermined,
		reqStatus:   qrscan.PermissionDenied,
	}
	backend := &fakeBackend{supported: true, autoReady: true, hasTorch: true}
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:     backend,
		Permissions: perm,
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	snap := waitForPhase(t, ctl, qrscan.PhasePermissionDenied)
	if !snap.Open || snap.Permission != qrscan.PermissionDenied {
		t.Fatalf("expected PhasePermissionDenied, got %+v", snap)
	}
	if backend.openCount != 0 {
		t.Fatalf("camera backend should not open when permission denied, openCount=%d", backend.openCount)
	}

	ctl.OpenSettings()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		perm.mu.Lock()
		cnt := perm.settingsCnt
		perm.mu.Unlock()
		if cnt == 1 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Simulate user enabling camera permission in OS settings and returning to app.
	perm.mu.Lock()
	perm.checkStatus = qrscan.PermissionGranted
	perm.mu.Unlock()

	ctl.SetSuspended(false)
	snap = waitForPhase(t, ctl, qrscan.PhaseScanning)
	if !snap.HasTorch || snap.Permission != qrscan.PermissionGranted {
		t.Fatalf("expected auto-resumed scanning with torch, got %+v", snap)
	}
}

func TestControllerValidQRAutoClosesReleasesCameraAndFiresOnce(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true}

	var scannedMu sync.Mutex
	var scannedURIs []string
	var scannedPayloads []discovery.PairingPayload

	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:     backend,
		Permissions: perm,
		OnPairingScanned: func(rawURI string, payload discovery.PairingPayload) {
			scannedMu.Lock()
			scannedURIs = append(scannedURIs, rawURI)
			scannedPayloads = append(scannedPayloads, payload)
			scannedMu.Unlock()
		},
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)
	sess := backend.latestSession()
	if sess == nil {
		t.Fatal("expected active session")
	}

	uri := testValidPairingURI(t, true)
	qrImg, err := qrscan.EncodeQRImage(uri, 320)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}

	decoded, err := ctl.InjectFrame(qrImg)
	if err != nil {
		t.Fatalf("InjectFrame: %v", err)
	}
	if decoded != uri {
		t.Fatalf("decoded = %q, want %q", decoded, uri)
	}

	// Duplicate follow-up payload must be ignored.
	ctl.InjectPayload(uri)

	snap := ctl.Snapshot()
	if snap.Open {
		t.Fatalf("scanner should close automatically on valid QR, got %+v", snap)
	}
	if snap.Phase != qrscan.PhaseDetected {
		t.Fatalf("phase = %s, want detected", snap.Phase)
	}
	if sess.destroyed.Load() != 1 {
		t.Fatalf("expected camera session destroyed once, got %d", sess.destroyed.Load())
	}
	scannedMu.Lock()
	defer scannedMu.Unlock()
	if len(scannedURIs) != 1 || scannedURIs[0] != uri || scannedPayloads[0].Name != "Studio Mac" {
		t.Fatalf("unexpected scanned callbacks: uris=%v payloads=%+v", scannedURIs, scannedPayloads)
	}
}

func TestControllerInvalidQRDebounceAndKeepScanning(t *testing.T) {
	nowMu := sync.Mutex{}
	now := time.Date(2026, 12, 4, 1, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true}
	var invalidCallbacks atomic.Int32

	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:           backend,
		Permissions:       perm,
		DuplicateCooldown: 2 * time.Second,
		Now:               getNow,
		OnInvalidQR: func(_ string, _ error) {
			invalidCallbacks.Add(1)
		},
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)
	sess := backend.latestSession()

	badImg, err := qrscan.EncodeQRImage("https://example.com/not-linger", 300)
	if err != nil {
		t.Fatalf("EncodeQRImage(bad): %v", err)
	}

	// First scan triggers invalid feedback; camera stays open.
	if _, err := ctl.InjectFrame(badImg); err != nil {
		t.Fatalf("InjectFrame(bad1): %v", err)
	}
	// Repeat within 2s cooldown must be debounced.
	advance(500 * time.Millisecond)
	if _, err := ctl.InjectFrame(badImg); err != nil {
		t.Fatalf("InjectFrame(bad2): %v", err)
	}
	snap := ctl.Snapshot()
	if !snap.Open || snap.Phase != qrscan.PhaseScanning {
		t.Fatalf("scanner should stay open after invalid QR, got %+v", snap)
	}
	if snap.InvalidCount != 1 || invalidCallbacks.Load() != 1 {
		t.Fatalf("expected debounced invalid count 1, got count=%d cb=%d", snap.InvalidCount, invalidCallbacks.Load())
	}
	if sess.destroyed.Load() != 0 {
		t.Fatal("camera must not be destroyed on invalid QR")
	}

	// After cooldown elapses, repeated invalid QR reports again.
	advance(3 * time.Second)
	if _, err := ctl.InjectFrame(badImg); err != nil {
		t.Fatalf("InjectFrame(bad3): %v", err)
	}
	if ctl.Snapshot().InvalidCount != 2 || invalidCallbacks.Load() != 2 {
		t.Fatalf("expected invalid count 2 after cooldown, got %d / %d", ctl.Snapshot().InvalidCount, invalidCallbacks.Load())
	}
}

func TestControllerDoubleOpenCancelAndSuspendLifecycle(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true, hasTorch: true, openDelay: 30 * time.Millisecond}
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:     backend,
		Permissions: perm,
	})
	defer ctl.Shutdown()

	// Rapid double-open must open only one session.
	ctl.Open(nil)
	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)
	if backend.openCount != 1 {
		t.Fatalf("expected exactly 1 camera open on double-tap, got %d", backend.openCount)
	}
	firstSess := backend.latestSession()

	// Torch toggle works while active.
	ctl.ToggleTorch()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && !ctl.Snapshot().TorchOn {
		time.Sleep(5 * time.Millisecond)
	}
	if !ctl.Snapshot().TorchOn {
		t.Fatal("expected TorchOn=true after ToggleTorch")
	}

	// Background suspend releases hardware camera immediately while keeping overlay open.
	ctl.SetSuspended(true)
	if firstSess.destroyed.Load() != 1 {
		t.Fatalf("expected camera destroyed on suspend, got %d", firstSess.destroyed.Load())
	}
	if !ctl.Snapshot().Open {
		t.Fatal("expected scanner overlay to remain logically open across suspend")
	}

	// Resume restarts camera cleanly with a new session.
	ctl.SetSuspended(false)
	waitForPhase(t, ctl, qrscan.PhaseScanning)
	if backend.openCount != 2 {
		t.Fatalf("expected new session on resume, openCount=%d", backend.openCount)
	}
	secondSess := backend.latestSession()

	// Cancel/Close releases camera and ignores stale callbacks from closed session.
	ctl.Close()
	if secondSess.destroyed.Load() != 1 {
		t.Fatalf("expected second session destroyed on Close, got %d", secondSess.destroyed.Load())
	}
	secondSess.cb.OnError("BindFailed", "stale error")
	secondSess.cb.OnQRText(testValidPairingURI(t, true))
	if snap := ctl.Snapshot(); snap.Open || snap.Phase != qrscan.PhaseClosed {
		t.Fatalf("stale callbacks mutated closed controller: %+v", snap)
	}
}

func TestControllerProcessFrameThrottlingAndAsyncDecode(t *testing.T) {
	nowMu := sync.Mutex{}
	now := time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true}
	detectedCh := make(chan discovery.PairingPayload, 1)

	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:       backend,
		Permissions:   perm,
		FrameInterval: 150 * time.Millisecond,
		Now:           getNow,
		OnPairingScanned: func(_ string, payload discovery.PairingPayload) {
			detectedCh <- payload
		},
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)

	blank := image.NewGray(image.Rect(0, 0, 120, 120))
	uri := testValidPairingURI(t, true)
	validImg, err := qrscan.EncodeQRImage(uri, 300)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}

	// First frame starts decoding; immediate second frame within 150ms is throttled.
	ctl.ProcessFrame(blank)
	ctl.ProcessFrame(validImg)
	time.Sleep(40 * time.Millisecond)
	if ctl.Snapshot().Phase != qrscan.PhaseScanning {
		t.Fatalf("expected throttled second frame to be skipped, got phase=%s", ctl.Snapshot().Phase)
	}

	// Advance clock past FrameInterval and submit valid QR frame.
	advance(200 * time.Millisecond)
	ctl.ProcessFrame(validImg)

	select {
	case p := <-detectedCh:
		if p.Name != "Studio Mac" {
			t.Fatalf("unexpected payload: %+v", p)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for async ProcessFrame QR decode")
	}
}

func TestDecodeGrayOverflowAndOversizedImageRejection(t *testing.T) {
	// Integer overflow dimensions must not panic or allocate.
	if _, err := qrscan.DecodeGray(1<<30, 1<<30, []byte{1, 2, 3}); !errors.Is(err, qrscan.ErrFrameTooLarge) {
		t.Fatalf("DecodeGray(overflow) = %v, want ErrFrameTooLarge", err)
	}
	// Exceeding pixel cap (e.g. 5000x5000 = 25MP > 16MP) must be rejected before allocation.
	if _, err := qrscan.DecodeGray(5000, 5000, make([]byte, 16)); !errors.Is(err, qrscan.ErrFrameTooLarge) {
		t.Fatalf("DecodeGray(5000x5000) = %v, want ErrFrameTooLarge", err)
	}
	// Craft a valid PNG IHDR claiming 10000x10000 pixels (decompression bomb header).
	ihdrChunk := []byte{
		'I', 'H', 'D', 'R',
		0x00, 0x00, 0x27, 0x10, // width = 10000
		0x00, 0x00, 0x27, 0x10, // height = 10000
		0x08, 0x00, 0x00, 0x00, 0x00, // 8-bit grayscale
	}
	var pngHeader bytes.Buffer
	pngHeader.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
	_ = binary.Write(&pngHeader, binary.BigEndian, uint32(13))
	pngHeader.Write(ihdrChunk)
	_ = binary.Write(&pngHeader, binary.BigEndian, crc32.ChecksumIEEE(ihdrChunk))
	if _, err := qrscan.DecodeBytes(pngHeader.Bytes()); !errors.Is(err, qrscan.ErrFrameTooLarge) {
		t.Fatalf("DecodeBytes(10000x10000 PNG bomb) = %v, want ErrFrameTooLarge", err)
	}
}

func TestControllerRejectsMalformedOversizedAndControlCharQRPayloads(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true}

	var (
		mu       sync.Mutex
		lastErr  error
		lastText string
	)
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:           backend,
		Permissions:       perm,
		DuplicateCooldown: -1,
		OnInvalidQR: func(raw string, err error) {
			mu.Lock()
			lastText = raw
			lastErr = err
			mu.Unlock()
		},
	})
	defer ctl.Shutdown()

	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)

	// 1. Oversized payload (>8 KiB) must be rejected and preview truncated cleanly.
	huge := "lingerx://pair?d=" + strings.Repeat("A", 16*1024)
	ctl.InjectPayload(huge)
	mu.Lock()
	gotErr, gotText := lastErr, lastText
	mu.Unlock()
	if !errors.Is(gotErr, qrscan.ErrPayloadTooLarge) {
		t.Fatalf("oversized payload err = %v, want ErrPayloadTooLarge", gotErr)
	}
	if len([]rune(gotText)) > 260 {
		t.Fatalf("oversized InvalidQRText was not truncated: len=%d", len([]rune(gotText)))
	}

	// 2. Control characters (NUL / CRLF / ANSI ESC) must be rejected and stripped from preview.
	ctl.InjectPayload("lingerx://pair?v=1\x00\x1b[31m\r\n&host=127.0.0.1")
	mu.Lock()
	gotErr, gotText = lastErr, lastText
	mu.Unlock()
	if !errors.Is(gotErr, qrscan.ErrInvalidControlChars) {
		t.Fatalf("control-char payload err = %v, want ErrInvalidControlChars", gotErr)
	}
	if strings.ContainsAny(gotText, "\x00\x1b\r\n") {
		t.Fatalf("sanitized InvalidQRText still contains control chars: %q", gotText)
	}

	// 3. Invalid base64url / JSON relay URI must keep scanner open and report invalid.
	ctl.InjectPayload("lingerx://pair?d=!!!not-valid-base64!!!")
	snap := ctl.Snapshot()
	if !snap.Open || snap.Phase != qrscan.PhaseScanning || snap.InvalidCount < 3 {
		t.Fatalf("scanner should stay open after malformed relay URI: %+v", snap)
	}
}

type ctxBlockingPermProvider struct {
	started chan struct{}
	once    sync.Once
}

func (p *ctxBlockingPermProvider) Check(ctx context.Context) (qrscan.PermissionStatus, error) {
	p.once.Do(func() { close(p.started) })
	<-ctx.Done()
	return qrscan.PermissionUnknown, ctx.Err()
}

func (p *ctxBlockingPermProvider) Request(ctx context.Context) (qrscan.PermissionStatus, error) {
	return p.Check(ctx)
}

func (p *ctxBlockingPermProvider) OpenSettings() error { return nil }

func TestControllerConcurrentStartStopCallbacksAndShutdownRaceSafe(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true, hasTorch: true, openDelay: 2 * time.Millisecond}
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:           backend,
		Permissions:       perm,
		FrameInterval:     -1,
		DuplicateCooldown: -1,
	})

	blank := image.NewGray(image.Rect(0, 0, 80, 80))
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range 20 {
				switch (id + j) % 6 {
				case 0:
					ctl.Open(nil)
				case 1:
					ctl.Retry()
				case 2:
					ctl.ProcessFrame(blank)
				case 3:
					ctl.ToggleTorch()
				case 4:
					ctl.SetSuspended(j%2 == 0)
				case 5:
					ctl.Close()
				}
				_ = ctl.Snapshot()
			}
		}(i)
	}
	time.Sleep(15 * time.Millisecond)
	ctl.Shutdown()
	wg.Wait()

	// Verify Shutdown cancels a blocked permission re-check on resume cleanly.
	blockPerm := &ctxBlockingPermProvider{started: make(chan struct{})}
	denyFirst := &fakePermProvider{checkStatus: qrscan.PermissionDenied}
	ctl2 := qrscan.NewController(qrscan.Dependencies{
		Backend:     &fakeBackend{supported: true, autoReady: true},
		Permissions: denyFirst,
	})
	ctl2.Open(nil)
	waitForPhase(t, ctl2, qrscan.PhasePermissionDenied)
	ctl2.SetPermissionProvider(blockPerm)
	ctl2.SetSuspended(false)
	<-blockPerm.started

	shutdownDone := make(chan struct{})
	go func() {
		ctl2.Shutdown()
		close(shutdownDone)
	}()
	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown blocked on uncanceled permission check")
	}
}

func TestControllerInvalidQRErrorAutoDismissesAndCancelsCleanly(t *testing.T) {
	perm := &fakePermProvider{checkStatus: qrscan.PermissionGranted}
	backend := &fakeBackend{supported: true, autoReady: true}
	var changes atomic.Int32
	ctl := qrscan.NewController(qrscan.Dependencies{
		Backend:           backend,
		Permissions:       perm,
		FrameInterval:     -1,
		DuplicateCooldown: -1,
		InvalidErrorTTL:   40 * time.Millisecond,
		OnChange:          func() { changes.Add(1) },
	})
	t.Cleanup(ctl.Shutdown)

	ctl.Open(nil)
	waitForPhase(t, ctl, qrscan.PhaseScanning)

	badImg, err := qrscan.EncodeQRImage("https://example.com/not-lingerx", 300)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}
	if _, err := ctl.InjectFrame(badImg); err != nil {
		t.Fatalf("InjectFrame(bad): %v", err)
	}
	if got := ctl.Snapshot().InvalidQRError; got == "" {
		t.Fatal("expected InvalidQRError set immediately after stray QR")
	}

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if ctl.Snapshot().InvalidQRError == "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := ctl.Snapshot().InvalidQRError; got != "" {
		t.Fatalf("expected InvalidQRError to auto-dismiss after TTL, still %q", got)
	}

	// Re-trigger invalid error and immediately close/shutdown to verify zero timer leak or race.
	if _, err := ctl.InjectFrame(badImg); err != nil {
		t.Fatalf("InjectFrame(bad): %v", err)
	}
	if ctl.Snapshot().InvalidQRError == "" {
		t.Fatal("expected InvalidQRError set on second stray QR")
	}
	ctl.Close()
	if ctl.Snapshot().InvalidQRError != "" {
		t.Fatal("expected Close() to clear InvalidQRError immediately")
	}
	time.Sleep(60 * time.Millisecond)
}
