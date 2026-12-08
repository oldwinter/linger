//go:build !corebridge

// Package qrscan provides live mobile camera QR code scanning, OS camera
// permission handling, pure-Go QR frame decoding, and lifecycle-safe state
// management for LingerX Desktop pairing.
package qrscan

import (
	"context"
	"errors"

	"github.com/egoist/mygo/plugins/permissionflow"
)

// PermissionStatus represents the OS camera authorization state.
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

// PermissionProvider abstracts OS camera permission inspection, prompting,
// and system settings navigation for iOS, Android, and tests.
type PermissionProvider interface {
	Check(ctx context.Context) (PermissionStatus, error)
	Request(ctx context.Context) (PermissionStatus, error)
	OpenSettings() error
}

// SystemCameraPermission delegates camera permission flows to MyGo's native
// permissionflow plugin (AVCaptureDevice on iOS, Manifest.permission.CAMERA on Android).
type SystemCameraPermission struct{}

// Check returns the current OS camera authorization state without prompting.
func (SystemCameraPermission) Check(_ context.Context) (PermissionStatus, error) {
	st, err := permissionflow.Check(permissionflow.Camera)
	if errors.Is(err, errors.ErrUnsupported) {
		return PermissionGranted, nil
	}
	if err != nil {
		return PermissionUnknown, err
	}
	return mapPermissionStatus(st), nil
}

// Request prompts the user for camera access when not yet determined or re-checks on Android.
func (SystemCameraPermission) Request(ctx context.Context) (PermissionStatus, error) {
	st, err := permissionflow.Request(ctx, permissionflow.Camera)
	if errors.Is(err, errors.ErrUnsupported) {
		return PermissionGranted, nil
	}
	return mapPermissionStatus(st), err
}

// OpenSettings opens the OS app settings page where the user can enable camera access.
func (SystemCameraPermission) OpenSettings() error {
	return permissionflow.OpenSettings(permissionflow.Camera)
}

func mapPermissionStatus(st permissionflow.Status) PermissionStatus {
	switch st {
	case permissionflow.Granted:
		return PermissionGranted
	case permissionflow.Denied:
		return PermissionDenied
	case permissionflow.NotDetermined:
		return PermissionNotDetermined
	default:
		return PermissionUnknown
	}
}
