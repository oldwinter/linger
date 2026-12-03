package qrscan

import (
	"context"
	"image"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

const pluginID = "linger_qr_scanner"

// OpenOptions configures which physical camera lens to open.
type OpenOptions struct {
	Front bool
}

// SessionCallbacks receives asynchronous lifecycle and detection events from
// a running camera preview session.
type SessionCallbacks struct {
	OnReady            func(hasTorch bool)
	OnQRText           func(text string)
	OnFrame            func(img image.Image)
	OnPermissionDenied func(reason string)
	OnError            func(code, message string)
}

// PreviewSession represents a live camera preview bound to a host window.
type PreviewSession interface {
	// View returns the native preview handle to mount with ui.WebView, or nil for headless/mock sessions.
	View() ui.NativeWebView
	// SetTorch toggles the camera flashlight if supported by the device.
	SetTorch(ctx context.Context, on bool) error
	// SetPaused pauses or resumes live frame scanning without destroying the preview.
	SetPaused(ctx context.Context, paused bool) error
	// Destroy stops scanning and permanently releases camera hardware. Must be idempotent.
	Destroy()
}

// CameraBackend abstracts opening a live camera preview session on iOS, Android,
// desktop preview, or headless tests.
type CameraBackend interface {
	// Supported reports whether live camera preview is supported for win on this platform.
	Supported(win *mygo.Window) bool
	// Open starts a live camera preview and QR scanning session.
	Open(ctx context.Context, win *mygo.Window, opts OpenOptions, cb SessionCallbacks) (PreviewSession, error)
}
