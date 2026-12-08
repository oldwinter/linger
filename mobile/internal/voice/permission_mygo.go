//go:build !corebridge

package voice

import (
	"context"
	"errors"

	"github.com/egoist/mygo/plugins/permissionflow"
)

// SystemMicPermission delegates microphone permission flows to MyGo's native
// permissionflow plugin (AVCaptureDevice on iOS/macOS, RECORD_AUDIO on Android).
type SystemMicPermission struct{}

// Check returns the current OS microphone authorization state without prompting.
func (SystemMicPermission) Check(_ context.Context) (PermissionStatus, error) {
	st, err := permissionflow.Check(permissionflow.Microphone)
	if errors.Is(err, errors.ErrUnsupported) {
		return PermissionGranted, nil
	}
	if err != nil {
		return PermissionUnknown, err
	}
	return mapPermissionStatus(st), nil
}

// Request asks the OS to prompt the user for microphone access when not yet determined.
func (SystemMicPermission) Request(ctx context.Context) (PermissionStatus, error) {
	st, err := permissionflow.Request(ctx, permissionflow.Microphone)
	if errors.Is(err, errors.ErrUnsupported) {
		return PermissionGranted, nil
	}
	if err != nil {
		return mapPermissionStatus(st), err
	}
	return mapPermissionStatus(st), nil
}

// OpenSettings opens the OS privacy settings page for microphone authorization.
func (SystemMicPermission) OpenSettings() error {
	return permissionflow.OpenSettings(permissionflow.Microphone)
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
