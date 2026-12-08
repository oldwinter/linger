//go:build corebridge

package voice

import (
	"context"
	"errors"
)

// SystemAudioDevice is a signaling-only placeholder under -tags corebridge,
// where livekit-android / livekit-client-swift own audio capture and playback.
type SystemAudioDevice struct{}

// DefaultAudioDevice returns the corebridge placeholder AudioDevice.
func DefaultAudioDevice() AudioDevice {
	return SystemAudioDevice{}
}

func (SystemAudioDevice) OpenCapture(_ context.Context, _, _, _ int) (AudioCapture, error) {
	return nil, ErrCaptureUnavailable
}

func (SystemAudioDevice) OpenPlayback(_ context.Context, _, _ int) (AudioPlayback, error) {
	return nil, errors.ErrUnsupported
}
