package qrscan

import (
	"context"
	"errors"
	"image"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/discovery"
)

// Phase represents the lifecycle state of the QR scanner overlay and camera hardware.
type Phase int

const (
	PhaseClosed Phase = iota
	PhaseRequestingPermission
	PhaseStarting
	PhaseScanning
	PhaseDetected
	PhasePermissionDenied
	PhaseUnsupported
	PhaseError
)

func (p Phase) String() string {
	switch p {
	case PhaseRequestingPermission:
		return "requesting_permission"
	case PhaseStarting:
		return "starting"
	case PhaseScanning:
		return "scanning"
	case PhaseDetected:
		return "detected"
	case PhasePermissionDenied:
		return "permission_denied"
	case PhaseUnsupported:
		return "unsupported"
	case PhaseError:
		return "error"
	default:
		return "closed"
	}
}

// Snapshot is an immutable view of Controller state for UI rendering and assertions.
type Snapshot struct {
	Open           bool
	Phase          Phase
	Permission     PermissionStatus
	HasTorch       bool
	TorchOn        bool
	ErrorCode      string
	ErrorMessage   string
	InvalidQRText  string
	InvalidQRError string
	InvalidCount   int
	LastValidURI   string
}

// Dependencies configures injectable services and callbacks for Controller.
type Dependencies struct {
	Backend           CameraBackend
	Permissions       PermissionProvider
	FrameInterval     time.Duration
	DuplicateCooldown time.Duration
	Now               func() time.Time
	OnChange          func()
	OnPairingScanned  func(rawURI string, payload discovery.PairingPayload)
	OnInvalidQR       func(raw string, err error)
}

const (
	defaultFrameInterval     = 150 * time.Millisecond
	defaultDuplicateCooldown = 2 * time.Second
)

// Controller manages the QR camera scanner state machine, OS camera permission flow,
// live frame throttling/debouncing, duplicate suppression, and deterministic hardware cleanup.
type Controller struct {
	mu                sync.Mutex
	backend           CameraBackend
	perm              PermissionProvider
	frameInterval     time.Duration
	duplicateCooldown time.Duration
	nowFn             func() time.Time
	onChange          func()
	onPairingScanned  func(rawURI string, payload discovery.PairingPayload)
	onInvalidQR       func(raw string, err error)

	open            bool
	phase           Phase
	permission      PermissionStatus
	gen             uint64
	win             *mygo.Window
	session         PreviewSession
	sessionCancel   context.CancelFunc
	hasTorch        bool
	torchOn         bool
	errorCode       string
	errorMsg        string
	invalidQRText   string
	invalidQRError  string
	invalidCount    int
	lastInvalidText string
	lastInvalidAt   time.Time
	lastValidURI    string
	detected        bool
	pausedBySuspend bool

	decoding    bool
	lastFrameAt time.Time
	bgWG        sync.WaitGroup
}

// NewController constructs a QR scanner Controller with sensible defaults.
func NewController(deps Dependencies) *Controller {
	backend := deps.Backend
	if backend == nil {
		backend = NewDefaultBackend()
	}
	perm := deps.Permissions
	if perm == nil {
		perm = SystemCameraPermission{}
	}
	frameInterval := deps.FrameInterval
	if frameInterval == 0 {
		frameInterval = defaultFrameInterval
	} else if frameInterval < 0 {
		frameInterval = 0
	}
	dupCooldown := deps.DuplicateCooldown
	if dupCooldown == 0 {
		dupCooldown = defaultDuplicateCooldown
	} else if dupCooldown < 0 {
		dupCooldown = 0
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Controller{
		backend:           backend,
		perm:              perm,
		frameInterval:     frameInterval,
		duplicateCooldown: dupCooldown,
		nowFn:             nowFn,
		onChange:          deps.OnChange,
		onPairingScanned:  deps.OnPairingScanned,
		onInvalidQR:       deps.OnInvalidQR,
		phase:             PhaseClosed,
	}
}

// SetBackend replaces the camera backend (primarily for tests and E2E harnesses).
func (c *Controller) SetBackend(b CameraBackend) {
	if b == nil {
		b = NewDefaultBackend()
	}
	c.mu.Lock()
	c.backend = b
	c.mu.Unlock()
}

// SetPermissionProvider replaces the camera permission provider (primarily for tests).
func (c *Controller) SetPermissionProvider(p PermissionProvider) {
	if p == nil {
		p = SystemCameraPermission{}
	}
	c.mu.Lock()
	c.perm = p
	c.mu.Unlock()
}

// Snapshot returns a copy of the current scanner state.
func (c *Controller) Snapshot() Snapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	return Snapshot{
		Open:           c.open,
		Phase:          c.phase,
		Permission:     c.permission,
		HasTorch:       c.hasTorch,
		TorchOn:        c.torchOn,
		ErrorCode:      c.errorCode,
		ErrorMessage:   c.errorMsg,
		InvalidQRText:  c.invalidQRText,
		InvalidQRError: c.invalidQRError,
		InvalidCount:   c.invalidCount,
		LastValidURI:   c.lastValidURI,
	}
}

// PreviewView returns the active native camera preview for ui.WebView, or nil when inactive.
func (c *Controller) PreviewView() ui.NativeWebView {
	c.mu.Lock()
	sess := c.session
	c.mu.Unlock()
	if sess == nil {
		return nil
	}
	return sess.View()
}

// Open presents the QR scanner overlay and begins the permission + camera startup sequence.
// Calling Open while already open is a no-op to prevent duplicate camera sessions.
func (c *Controller) Open(win *mygo.Window) {
	c.mu.Lock()
	if c.open && c.phase != PhaseClosed && c.phase != PhaseDetected {
		c.mu.Unlock()
		return
	}
	c.win = win
	c.invalidQRText = ""
	c.invalidQRError = ""
	c.lastInvalidText = ""
	c.lastInvalidAt = time.Time{}
	c.errorCode = ""
	c.errorMsg = ""
	c.torchOn = false
	c.hasTorch = false
	c.detected = false
	c.pausedBySuspend = false

	backend := c.backend
	if !backend.Supported(win) {
		c.open = true
		c.phase = PhaseUnsupported
		c.mu.Unlock()
		c.notify()
		return
	}

	c.gen++
	gen := c.gen
	prevCancel := c.sessionCancel
	prevSess := c.session
	ctx, cancel := context.WithCancel(context.Background())
	c.sessionCancel = cancel
	c.session = nil
	c.open = true
	c.phase = PhaseRequestingPermission
	c.permission = PermissionUnknown
	c.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevSess != nil {
		prevSess.Destroy()
	}
	c.notify()
	c.launchAsync(func() {
		c.startFlow(ctx, gen, win, false)
	})
}

// Retry re-runs permission verification and camera startup from denied, error, or unsupported states.
func (c *Controller) Retry() {
	c.mu.Lock()
	if !c.open {
		c.mu.Unlock()
		return
	}
	win := c.win
	backend := c.backend
	c.invalidQRText = ""
	c.invalidQRError = ""
	c.errorCode = ""
	c.errorMsg = ""
	c.torchOn = false
	c.hasTorch = false
	c.detected = false
	c.pausedBySuspend = false

	if !backend.Supported(win) {
		c.phase = PhaseUnsupported
		c.mu.Unlock()
		c.notify()
		return
	}

	c.gen++
	gen := c.gen
	prevCancel := c.sessionCancel
	prevSess := c.session
	ctx, cancel := context.WithCancel(context.Background())
	c.sessionCancel = cancel
	c.session = nil
	c.phase = PhaseRequestingPermission
	c.mu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}
	if prevSess != nil {
		prevSess.Destroy()
	}
	c.notify()
	c.launchAsync(func() {
		c.startFlow(ctx, gen, win, true)
	})
}

// OpenSettings opens the OS settings page so the user can grant camera access.
func (c *Controller) OpenSettings() {
	c.mu.Lock()
	perm := c.perm
	c.mu.Unlock()
	c.launchAsync(func() {
		if err := perm.OpenSettings(); err != nil {
			c.mu.Lock()
			if c.open && c.phase == PhasePermissionDenied {
				c.errorMsg = err.Error()
			}
			c.mu.Unlock()
			c.notify()
		}
	})
}

// ToggleTorch switches the device camera flashlight when supported by the active session.
func (c *Controller) ToggleTorch() {
	c.mu.Lock()
	sess := c.session
	if !c.open || sess == nil || !c.hasTorch {
		c.mu.Unlock()
		return
	}
	next := !c.torchOn
	gen := c.gen
	c.mu.Unlock()

	c.launchAsync(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := sess.SetTorch(ctx, next); err != nil {
			return
		}
		c.mu.Lock()
		if c.gen == gen && c.open {
			c.torchOn = next
		}
		c.mu.Unlock()
		c.notify()
	})
}

// Close closes the scanner overlay and synchronously releases any active camera session.
func (c *Controller) Close() {
	c.mu.Lock()
	wasOpen := c.open || c.session != nil || c.phase != PhaseClosed
	c.gen++
	c.open = false
	c.phase = PhaseClosed
	c.hasTorch = false
	c.torchOn = false
	c.invalidQRText = ""
	c.invalidQRError = ""
	c.errorCode = ""
	c.errorMsg = ""
	c.pausedBySuspend = false
	cancel := c.sessionCancel
	c.sessionCancel = nil
	sess := c.session
	c.session = nil
	c.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if sess != nil {
		sess.Destroy()
	}
	if wasOpen {
		c.notify()
	}
}

// Shutdown closes any active scanner session and waits for background goroutines to exit.
func (c *Controller) Shutdown() {
	c.Close()
	c.bgWG.Wait()
}

// SetSuspended releases hardware camera resources when the app moves to the background,
// and resumes or re-checks permissions automatically when returning to the foreground.
func (c *Controller) SetSuspended(suspended bool) {
	if suspended {
		c.mu.Lock()
		if !c.open || (c.phase != PhaseStarting && c.phase != PhaseScanning) {
			c.mu.Unlock()
			return
		}
		c.gen++
		c.pausedBySuspend = true
		c.torchOn = false
		c.phase = PhaseStarting
		cancel := c.sessionCancel
		c.sessionCancel = nil
		sess := c.session
		c.session = nil
		c.mu.Unlock()

		if cancel != nil {
			cancel()
		}
		if sess != nil {
			sess.Destroy()
		}
		c.notify()
		return
	}

	c.mu.Lock()
	if !c.open {
		c.mu.Unlock()
		return
	}
	if c.pausedBySuspend {
		c.pausedBySuspend = false
		win := c.win
		c.gen++
		gen := c.gen
		ctx, cancel := context.WithCancel(context.Background())
		c.sessionCancel = cancel
		c.phase = PhaseStarting
		c.mu.Unlock()
		c.notify()
		c.launchAsync(func() {
			c.startFlow(ctx, gen, win, false)
		})
		return
	}
	if c.phase == PhasePermissionDenied {
		win := c.win
		gen := c.gen
		perm := c.perm
		c.mu.Unlock()
		c.launchAsync(func() {
			st, err := perm.Check(context.Background())
			if err != nil || st != PermissionGranted {
				return
			}
			c.mu.Lock()
			if !c.open || c.gen != gen || c.phase != PhasePermissionDenied {
				c.mu.Unlock()
				return
			}
			c.gen++
			nextGen := c.gen
			ctx, cancel := context.WithCancel(context.Background())
			c.sessionCancel = cancel
			c.permission = PermissionGranted
			c.phase = PhaseStarting
			c.errorCode = ""
			c.errorMsg = ""
			c.mu.Unlock()
			c.notify()
			c.startFlow(ctx, nextGen, win, false)
		})
		return
	}
	c.mu.Unlock()
}

// ProcessFrame queues a live camera image frame for throttled, off-thread QR decoding.
// Frames arriving faster than FrameInterval or while a previous decode is still running are dropped.
func (c *Controller) ProcessFrame(img image.Image) {
	if img == nil {
		return
	}
	c.mu.Lock()
	if !c.open || c.detected || (c.phase != PhaseScanning && c.phase != PhaseStarting) {
		c.mu.Unlock()
		return
	}
	now := c.nowFn()
	if c.decoding || (c.frameInterval > 0 && !c.lastFrameAt.IsZero() && now.Sub(c.lastFrameAt) < c.frameInterval) {
		c.mu.Unlock()
		return
	}
	c.decoding = true
	c.lastFrameAt = now
	gen := c.gen
	c.mu.Unlock()

	c.launchAsync(func() {
		defer func() {
			c.mu.Lock()
			c.decoding = false
			c.mu.Unlock()
		}()
		txt, err := DecodeImage(img)
		if err != nil || txt == "" {
			return
		}
		c.handleQRForGen(gen, txt)
	})
}

// InjectFrame synchronously decodes a synthetic or captured QR image frame and feeds the
// decoded payload through the live scanner validation and pairing pipeline.
func (c *Controller) InjectFrame(img image.Image) (string, error) {
	txt, err := DecodeImage(img)
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	gen := c.gen
	c.mu.Unlock()
	c.handleQRForGen(gen, txt)
	return txt, nil
}

// InjectPayload feeds a raw QR text string directly through the scanner validation,
// deduplication, and pairing callback pipeline (used by native QR metadata callbacks and tests).
func (c *Controller) InjectPayload(raw string) {
	c.mu.Lock()
	gen := c.gen
	c.mu.Unlock()
	c.handleQRForGen(gen, raw)
}

func (c *Controller) startFlow(ctx context.Context, gen uint64, win *mygo.Window, forceRequest bool) {
	c.mu.Lock()
	perm := c.perm
	backend := c.backend
	c.mu.Unlock()

	st, err := perm.Check(ctx)
	if err == nil && (st == PermissionNotDetermined || (forceRequest && st != PermissionGranted)) {
		st, err = perm.Request(ctx)
	}
	if ctx.Err() != nil {
		return
	}

	c.mu.Lock()
	if c.gen != gen || !c.open {
		c.mu.Unlock()
		return
	}
	c.permission = st
	if st == PermissionDenied {
		c.phase = PhasePermissionDenied
		c.errorCode = "PermissionDenied"
		c.errorMsg = ""
		c.mu.Unlock()
		c.notify()
		return
	}
	if err != nil && !errors.Is(err, errors.ErrUnsupported) && st != PermissionGranted {
		c.phase = PhaseError
		c.errorCode = "PermissionError"
		c.errorMsg = err.Error()
		c.mu.Unlock()
		c.notify()
		return
	}
	c.permission = PermissionGranted
	c.phase = PhaseStarting
	c.mu.Unlock()
	c.notify()

	cb := SessionCallbacks{
		OnReady: func(hasTorch bool) {
			c.mu.Lock()
			if c.gen != gen || !c.open || c.detected {
				c.mu.Unlock()
				return
			}
			c.phase = PhaseScanning
			c.hasTorch = hasTorch
			c.errorCode = ""
			c.errorMsg = ""
			c.mu.Unlock()
			c.notify()
		},
		OnQRText: func(text string) {
			c.handleQRForGen(gen, text)
		},
		OnFrame: func(img image.Image) {
			c.ProcessFrame(img)
		},
		OnPermissionDenied: func(reason string) {
			c.mu.Lock()
			if c.gen != gen || !c.open {
				c.mu.Unlock()
				return
			}
			sess := c.session
			c.session = nil
			c.phase = PhasePermissionDenied
			c.permission = PermissionDenied
			c.hasTorch = false
			c.torchOn = false
			c.errorCode = "PermissionDenied"
			c.errorMsg = strings.TrimSpace(reason)
			c.mu.Unlock()
			if sess != nil {
				sess.Destroy()
			}
			c.notify()
		},
		OnError: func(code, message string) {
			c.mu.Lock()
			if c.gen != gen || !c.open {
				c.mu.Unlock()
				return
			}
			sess := c.session
			c.session = nil
			c.hasTorch = false
			c.torchOn = false
			c.errorCode = strings.TrimSpace(code)
			c.errorMsg = strings.TrimSpace(message)
			if code == "NoCamera" {
				c.phase = PhaseUnsupported
			} else {
				c.phase = PhaseError
			}
			c.mu.Unlock()
			if sess != nil {
				sess.Destroy()
			}
			c.notify()
		},
	}

	sess, openErr := backend.Open(ctx, win, OpenOptions{Front: false}, cb)
	c.mu.Lock()
	if c.gen != gen || !c.open || ctx.Err() != nil || c.detected || (c.phase != PhaseStarting && c.phase != PhaseScanning) {
		c.mu.Unlock()
		if sess != nil {
			sess.Destroy()
		}
		return
	}
	if openErr != nil {
		if errors.Is(openErr, errors.ErrUnsupported) {
			c.phase = PhaseUnsupported
			c.errorCode = "Unsupported"
			c.errorMsg = ""
		} else {
			c.phase = PhaseError
			c.errorCode = "OpenFailed"
			c.errorMsg = openErr.Error()
		}
		c.mu.Unlock()
		c.notify()
		return
	}
	c.session = sess
	c.mu.Unlock()
	c.notify()
}

func (c *Controller) handleQRForGen(gen uint64, raw string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return
	}

	var (
		payload  discovery.PairingPayload
		parseErr error
	)
	if discovery.IsRelayPairingURI(trimmed) {
		var relayPayload discovery.RelayPairingPayload
		relayPayload, parseErr = discovery.ParseRelayPairingURI(trimmed)
		if parseErr == nil {
			relayURL := ""
			if relays := relayPayload.RelayURLs(); len(relays) > 0 {
				relayURL = relays[0]
			}
			payload = discovery.PairingPayload{
				Version:  relayPayload.Version,
				Name:     relayPayload.Name,
				TLS:      true,
				RelayURL: relayURL,
				HostKey:  relayPayload.HostKey,
			}
		}
	} else {
		payload, parseErr = discovery.ParsePairingURI(trimmed)
	}

	c.mu.Lock()
	if c.gen != gen || !c.open || c.detected || (c.phase != PhaseScanning && c.phase != PhaseStarting) {
		c.mu.Unlock()
		return
	}

	if parseErr != nil {
		now := c.nowFn()
		if trimmed == c.lastInvalidText && c.duplicateCooldown > 0 && !c.lastInvalidAt.IsZero() && now.Sub(c.lastInvalidAt) < c.duplicateCooldown {
			c.mu.Unlock()
			return
		}
		c.lastInvalidText = trimmed
		c.lastInvalidAt = now
		c.invalidQRText = trimmed
		c.invalidQRError = parseErr.Error()
		c.invalidCount++
		onInvalid := c.onInvalidQR
		c.mu.Unlock()
		c.notify()
		if onInvalid != nil {
			onInvalid(trimmed, parseErr)
		}
		return
	}

	// Valid pairing QR detected: immediately halt scanning, release hardware camera, and fire callback once.
	c.detected = true
	c.open = false
	c.phase = PhaseDetected
	c.lastValidURI = trimmed
	c.invalidQRText = ""
	c.invalidQRError = ""
	c.hasTorch = false
	c.torchOn = false
	c.gen++
	cancel := c.sessionCancel
	c.sessionCancel = nil
	sess := c.session
	c.session = nil
	onScanned := c.onPairingScanned
	c.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if sess != nil {
		sess.Destroy()
	}
	c.notify()
	if onScanned != nil {
		onScanned(trimmed, payload)
	}
}

func (c *Controller) notify() {
	c.mu.Lock()
	fn := c.onChange
	c.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func (c *Controller) launchAsync(fn func()) {
	c.bgWG.Add(1)
	go func() {
		defer c.bgWG.Done()
		fn()
	}()
}
