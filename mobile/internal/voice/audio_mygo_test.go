//go:build !corebridge

package voice_test

import (
	"testing"

	"github.com/oldwinter/linger/mobile/internal/voice"
)

func TestMyGoAudioPlaybackNilSafety(t *testing.T) {
	var nilPB *voice.MyGoAudioPlayback
	if err := nilPB.WriteSamples([]float32{0.1}, voice.SampleRate, voice.Channels); err != nil {
		t.Fatalf("nilPB.WriteSamples: %v", err)
	}
	nilPB.SetMuted(true)
	if err := nilPB.Close(); err != nil {
		t.Fatalf("nilPB.Close: %v", err)
	}
}
