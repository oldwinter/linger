//go:build corebridge

package voice

import (
	"context"
	"errors"
)

// SystemMicPermission is a placeholder under -tags corebridge where native
// Android/iOS shells request microphone permission directly.
type SystemMicPermission struct{}

func (SystemMicPermission) Check(_ context.Context) (PermissionStatus, error) {
	return PermissionUnknown, errors.ErrUnsupported
}

func (SystemMicPermission) Request(_ context.Context) (PermissionStatus, error) {
	return PermissionUnknown, errors.ErrUnsupported
}

func (SystemMicPermission) OpenSettings() error {
	return errors.ErrUnsupported
}
