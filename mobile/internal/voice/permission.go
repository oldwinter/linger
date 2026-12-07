package voice

import (
	"context"
	"errors"
)

// PermissionStatus represents the OS microphone authorization state.
type PermissionStatus int

const (
	PermissionUnknown PermissionStatus = iota
	PermissionNotDetermined
	PermissionGranted
	PermissionDenied
)

func (s PermissionStatus) String() string {
	switch s {
	case PermissionNotDetermined:
		return "not_determined"
	case PermissionGranted:
		return "granted"
	case PermissionDenied:
		return "denied"
	default:
		return "unknown"
	}
}

var (
	// ErrPermissionDenied indicates the user or OS denied microphone access.
	ErrPermissionDenied = errors.New("voice: microphone permission denied")
	// ErrPermissionRevoked indicates microphone access or hardware was revoked mid-session.
	ErrPermissionRevoked = errors.New("voice: microphone access revoked or interrupted")
	// ErrCaptureUnavailable indicates no native microphone capture backend is available on this platform.
	ErrCaptureUnavailable = errors.New("voice: native microphone capture is unavailable on this platform")
	// ErrPolicyBlocked indicates TeamHub's Voice Media Policy disallows the requested voice session.
	ErrPolicyBlocked = errors.New("voice: blocked by voice media policy")
)

// MicPermissionProvider abstracts OS microphone permission inspection, prompting,
// and system settings guidance for iOS, Android, macOS, and headless tests.
type MicPermissionProvider interface {
	Check(ctx context.Context) (PermissionStatus, error)
	Request(ctx context.Context) (PermissionStatus, error)
	OpenSettings() error
}
