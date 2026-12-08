//go:build !ios && !android && !corebridge

package qrscan

import (
	"context"
	"errors"

	"github.com/egoist/mygo"
)

type unsupportedBackend struct{}

// NewDefaultBackend returns an unsupported camera backend on desktop preview builds
// so desktop previews degrade cleanly without prompting desktop OS camera dialogs.
func NewDefaultBackend() CameraBackend {
	return unsupportedBackend{}
}

func (unsupportedBackend) Supported(_ *mygo.Window) bool {
	return false
}

func (unsupportedBackend) Open(_ context.Context, _ *mygo.Window, _ OpenOptions, _ SessionCallbacks) (PreviewSession, error) {
	return nil, errors.ErrUnsupported
}
