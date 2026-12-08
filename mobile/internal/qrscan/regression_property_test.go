//go:build !corebridge

package qrscan

import (
	"context"
	"errors"
	"fmt"
	"image"
	"math"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"pgregory.net/rapid"
)

// Covers commits: 1676f4588, 5179c6399
// Bug classes:
// - qrscan-frame-dimension-and-bomb-guards
// - qrscan-payload-sanitization-and-shutdown-safety
// - qrscan-invalid-error-ttl-generation-guard

type fakePreviewSession struct {
	mu        sync.Mutex
	destroyed int
}

func (s *fakePreviewSession) View() ui.NativeWebView                { return nil }
func (s *fakePreviewSession) SetTorch(context.Context, bool) error  { return nil }
func (s *fakePreviewSession) SetPaused(context.Context, bool) error { return nil }
func (s *fakePreviewSession) Destroy() {
	s.mu.Lock()
	s.destroyed++
	s.mu.Unlock()
}

type fakeCameraBackend struct{}

func (fakeCameraBackend) Supported(*mygo.Window) bool { return true }
func (fakeCameraBackend) Open(_ context.Context, _ *mygo.Window, _ OpenOptions, cb SessionCallbacks) (PreviewSession, error) {
	if cb.OnReady != nil {
		cb.OnReady(true)
	}
	return &fakePreviewSession{}, nil
}

type fakePermProvider struct{}

func (fakePermProvider) Check(context.Context) (PermissionStatus, error) {
	return PermissionGranted, nil
}
func (fakePermProvider) Request(context.Context) (PermissionStatus, error) {
	return PermissionGranted, nil
}
func (fakePermProvider) OpenSettings() error { return nil }

func TestProperty_FrameDimensionAndBombGuards_5179c6399(t *testing.T) {
	dimGen := rapid.OneOf(
		rapid.SampledFrom([]int{math.MinInt32, -100, -1, 0, 1, 16, 4096, 4097, 8192, 8193, 65536, math.MaxInt32}),
		rapid.IntRange(-50, 10000),
	)

	rapid.Check(t, func(t *rapid.T) {
		w := dimGen.Draw(t, "w")
		h := dimGen.Draw(t, "h")

		err := validateFrameDimensions(w, h)
		switch {
		case w <= 0 || h <= 0:
			if !errors.Is(err, ErrEmptyFrame) {
				t.Fatalf("validateFrameDimensions(%d,%d) = %v, want ErrEmptyFrame", w, h, err)
			}
		case w > maxQRImageDimension || h > maxQRImageDimension || int64(w)*int64(h) > maxQRImagePixels:
			if !errors.Is(err, ErrFrameTooLarge) {
				t.Fatalf("validateFrameDimensions(%d,%d) = %v, want ErrFrameTooLarge", w, h, err)
			}
		default:
			if err != nil {
				t.Fatalf("validateFrameDimensions(%d,%d) failed unexpectedly: %v", w, h, err)
			}
		}

		// DecodeGray rejects invalid dimensions or truncated luma buffers without panicking.
		smallBuf := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "luma")
		_, grayErr := DecodeGray(w, h, smallBuf)
		if w <= 0 || h <= 0 {
			if !errors.Is(grayErr, ErrEmptyFrame) {
				t.Fatalf("DecodeGray(%d,%d) = %v, want ErrEmptyFrame", w, h, grayErr)
			}
		} else if w > maxQRImageDimension || h > maxQRImageDimension || int64(w)*int64(h) > maxQRImagePixels {
			if !errors.Is(grayErr, ErrFrameTooLarge) {
				t.Fatalf("DecodeGray(%d,%d) = %v, want ErrFrameTooLarge", w, h, grayErr)
			}
		} else if int64(len(smallBuf)) < int64(w)*int64(h) {
			if !errors.Is(grayErr, ErrEmptyFrame) {
				t.Fatalf("DecodeGray truncated buffer returned %v, want ErrEmptyFrame", grayErr)
			}
		}

		// DecodeBytes on arbitrary small malformed byte slices never panics.
		rawBytes := rapid.SliceOfN(rapid.Byte(), 0, 128).Draw(t, "rawBytes")
		_, decErr := DecodeBytes(rawBytes)
		if len(rawBytes) == 0 && !errors.Is(decErr, ErrEmptyFrame) {
			t.Fatalf("DecodeBytes(empty) = %v, want ErrEmptyFrame", decErr)
		}
	})

	// Nil image and oversized encoded payload (> 16 MiB) fail closed immediately.
	if _, err := DecodeImage(nil); !errors.Is(err, ErrEmptyFrame) {
		t.Fatalf("DecodeImage(nil) = %v, want ErrEmptyFrame", err)
	}
	oversized := make([]byte, maxQREncodedBytes+1)
	if _, err := DecodeBytes(oversized); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("DecodeBytes(>16MiB) = %v, want ErrFrameTooLarge", err)
	}
}

func TestProperty_PayloadSanitizationAndShutdownSafety_5179c6399(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		// 1. sanitizeInvalidQRPreview produces valid UTF-8, zero control chars, and <= maxRunes content runes.
		maxRunes := rapid.IntRange(1, 64).Draw(t, "maxRunes")
		parts := rapid.SliceOfN(rapid.SampledFrom([]string{
			"abc", "\x00", "\x07", "\r", "\n", "\x1f", "\x7f",
			"\u4e2d\u6587", "\U0001F680", " ", "linger://pair?k=1",
		}), 0, 30).Draw(t, "parts")
		raw := strings.Join(parts, "")
		preview := sanitizeInvalidQRPreview(raw, maxRunes)
		if !utf8.ValidString(preview) {
			t.Fatalf("sanitizeInvalidQRPreview produced invalid UTF-8: %q", preview)
		}
		if containsControlChar(preview) {
			t.Fatalf("sanitizeInvalidQRPreview left control char in %q", preview)
		}
		trimmedPreview := strings.TrimSuffix(preview, "...")
		if utf8.RuneCountInString(trimmedPreview) > maxRunes {
			t.Fatalf("sanitizeInvalidQRPreview exceeded maxRunes=%d: %q", maxRunes, preview)
		}

		// 2. Oversized payloads (> maxQRPayloadBytes) fail with ErrPayloadTooLarge; control chars fail with ErrInvalidControlChars.
		var gotErr error
		var errMu sync.Mutex
		ctrl := NewController(Dependencies{
			Backend:           fakeCameraBackend{},
			Permissions:       fakePermProvider{},
			DuplicateCooldown: -1,
			InvalidErrorTTL:   -1,
			OnInvalidQR: func(_ string, err error) {
				errMu.Lock()
				gotErr = err
				errMu.Unlock()
			},
		})
		ctrl.Open(nil)
		// Wait briefly for startFlow to transition to scanning.
		deadline := time.Now().Add(200 * time.Millisecond)
		for time.Now().Before(deadline) {
			if ctrl.Snapshot().Phase == PhaseScanning {
				break
			}
			time.Sleep(time.Millisecond)
		}

		extra := rapid.IntRange(1, 256).Draw(t, "extra")
		ctrl.InjectPayload(strings.Repeat("a", maxQRPayloadBytes+extra))
		errMu.Lock()
		bigErr := gotErr
		gotErr = nil
		errMu.Unlock()
		if !errors.Is(bigErr, ErrPayloadTooLarge) {
			t.Fatalf("oversized QR payload yielded %v, want ErrPayloadTooLarge", bigErr)
		}

		ctrlByte := rapid.SampledFrom([]byte{0x00, 0x01, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f}).Draw(t, "ctrlByte")
		ctrl.InjectPayload("linger://pair?x=" + string([]byte{ctrlByte}) + "y")
		errMu.Lock()
		cErr := gotErr
		errMu.Unlock()
		if !errors.Is(cErr, ErrInvalidControlChars) {
			t.Fatalf("control-char QR payload yielded %v, want ErrInvalidControlChars", cErr)
		}
		ctrl.Shutdown()
	})

	// 3. Concurrent lifecycle ops racing with Shutdown never race bgWG.Add vs bgWG.Wait under -race.
	dummyImg := image.NewGray(image.Rect(0, 0, 8, 8))
	rapid.Check(t, func(t *rapid.T) {
		ctrl := NewController(Dependencies{
			Backend:           fakeCameraBackend{},
			Permissions:       fakePermProvider{},
			FrameInterval:     -1,
			DuplicateCooldown: -1,
			InvalidErrorTTL:   5 * time.Millisecond,
		})
		nOps := rapid.IntRange(3, 8).Draw(t, "nOps")
		ops := make([]int, nOps)
		for i := range ops {
			ops[i] = rapid.IntRange(0, 6).Draw(t, fmt.Sprintf("op_%d", i))
		}
		var wg sync.WaitGroup
		for _, op := range ops {
			wg.Add(1)
			go func(code int) {
				defer wg.Done()
				switch code {
				case 0:
					ctrl.Open(nil)
				case 1:
					ctrl.Retry()
				case 2:
					ctrl.ToggleTorch()
				case 3:
					ctrl.SetSuspended(true)
				case 4:
					ctrl.SetSuspended(false)
				case 5:
					ctrl.ProcessFrame(dummyImg)
				case 6:
					ctrl.Close()
				}
			}(op)
		}
		ctrl.Shutdown()
		wg.Wait()
	})
}

func TestProperty_InvalidErrorTTLGenerationGuard_1676f4588(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		ttlMs := rapid.IntRange(10, 20).Draw(t, "ttlMs")
		ttl := time.Duration(ttlMs) * time.Millisecond
		ctrl := NewController(Dependencies{
			Backend:           fakeCameraBackend{},
			Permissions:       fakePermProvider{},
			DuplicateCooldown: -1,
			InvalidErrorTTL:   ttl,
		})
		defer ctrl.Shutdown()

		ctrl.Open(nil)
		deadline := time.Now().Add(200 * time.Millisecond)
		for time.Now().Before(deadline) {
			if ctrl.Snapshot().Phase == PhaseScanning {
				break
			}
			time.Sleep(time.Millisecond)
		}

		// Trigger first invalid error, then replace it quickly with a second invalid error before TTL expires.
		ctrl.InjectPayload("invalid-first-qr")
		if ctrl.Snapshot().InvalidQRError == "" {
			t.Fatalf("expected invalidQRError after first invalid QR")
		}
		ctrl.InjectPayload("invalid-second-qr")
		if snap := ctrl.Snapshot(); snap.InvalidQRText != "invalid-second-qr" || snap.InvalidQRError == "" {
			t.Fatalf("expected second invalid QR error to replace first: %+v", snap)
		}

		// After TTL elapses with no replacement, invalidQRError auto-clears.
		clearDeadline := time.Now().Add(ttl + 200*time.Millisecond)
		for time.Now().Before(clearDeadline) {
			if ctrl.Snapshot().InvalidQRError == "" {
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
		if snap := ctrl.Snapshot(); snap.InvalidQRError != "" || snap.InvalidQRText != "" {
			t.Fatalf("unreplaced invalid QR error did not auto-clear after TTL %v: %+v", ttl, snap)
		}

		// Session transition (Retry / Close / SetSuspended) stops timer and clears error immediately.
		ctrl.InjectPayload("invalid-before-transition")
		action := rapid.IntRange(0, 2).Draw(t, "transition")
		switch action {
		case 0:
			ctrl.Retry()
		case 1:
			ctrl.SetSuspended(true)
		default:
			ctrl.Close()
		}
		if snap := ctrl.Snapshot(); snap.InvalidQRError != "" {
			t.Fatalf("transition %d did not clear invalidQRError", action)
		}
	})
}
