package voice

import (
	"encoding/binary"
	"math"
	"time"
)

// WebRTC Opus voice audio pipeline constants.
const (
	SampleRate    = 48000
	Channels      = 1
	FrameDuration = 20 * time.Millisecond
	FrameSamples  = SampleRate / 50 // 960 samples per 20 ms mono frame
)

// ComputeRMSLevel maps a PCM float32 frame onto a perceptual [0, 1] meter level.
func ComputeRMSLevel(samples []float32) float32 {
	if len(samples) == 0 {
		return 0
	}
	var sum float64
	for _, s := range samples {
		v := float64(s)
		sum += v * v
	}
	rms := math.Sqrt(sum / float64(len(samples)))
	if rms < 1e-6 {
		return 0
	}
	// Map -55 dBFS..0 dBFS linearly into [0, 1] for responsive voice UI metering.
	db := 20.0 * math.Log10(rms)
	norm := (db + 55.0) / 55.0
	if norm < 0 {
		return 0
	}
	if norm > 1 {
		return 1
	}
	return float32(norm)
}

// PCM16ToFloat32 converts little-endian signed 16-bit PCM bytes to normalized float32 samples.
func PCM16ToFloat32(raw []byte) []float32 {
	n := len(raw) / 2
	out := make([]float32, n)
	for i := 0; i < n; i++ {
		s := int16(binary.LittleEndian.Uint16(raw[2*i : 2*i+2]))
		out[i] = float32(s) / 32768.0
	}
	return out
}

// Float32ToPCM16 converts normalized float32 samples to little-endian signed 16-bit PCM bytes.
func Float32ToPCM16(samples []float32) []byte {
	out := make([]byte, len(samples)*2)
	for i, s := range samples {
		if s > 1 {
			s = 1
		} else if s < -1 {
			s = -1
		}
		v := int16(math.Round(float64(s) * 32767.0))
		binary.LittleEndian.PutUint16(out[2*i:2*i+2], uint16(v))
	}
	return out
}
