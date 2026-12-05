package voice

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"time"
)

const (
	wavFormatPCM        uint16 = 1
	wavFormatIEEEFloat  uint16 = 3
	wavFormatExtensible uint16 = 0xFFFE

	maxWAVChannels   = 8
	maxWAVSampleRate = 192000
	maxWAVSamples    = 6 << 20 // 6M float32 samples (~24 MiB hard cap per decoded clip)
)

// WAVAudio holds decoded interleaved float32 PCM samples and stream metadata.
type WAVAudio struct {
	Samples       []float32
	SampleRate    int
	Channels      int
	BitsPerSample int
	Duration      time.Duration
}

// DecodeWAV parses a standard RIFF/WAVE audio buffer in pure Go without CGO.
// It supports PCM 8-bit unsigned, PCM 16-bit signed little-endian, and IEEE 32-bit
// float samples, skipping metadata chunks such as LIST, JUNK, and FACT cleanly.
func DecodeWAV(raw []byte) (WAVAudio, error) {
	if len(raw) < 12 {
		return WAVAudio{}, errors.New("voice: WAV buffer too short")
	}
	if string(raw[0:4]) != "RIFF" || string(raw[8:12]) != "WAVE" {
		return WAVAudio{}, errors.New("voice: invalid RIFF/WAVE header")
	}

	var (
		hasFmt        bool
		hasData       bool
		audioFormat   uint16
		channels      uint16
		sampleRate    uint32
		bitsPerSample uint16
		dataBytes     []byte
	)

	offset := 12
	for offset+8 <= len(raw) {
		chunkID := string(raw[offset : offset+4])
		chunkSize := int(binary.LittleEndian.Uint32(raw[offset+4 : offset+8]))
		dataStart := offset + 8
		if chunkSize < 0 || dataStart > len(raw) {
			break
		}
		dataEnd := dataStart + chunkSize
		if dataEnd > len(raw) {
			dataEnd = len(raw)
		}
		payload := raw[dataStart:dataEnd]

		switch chunkID {
		case "fmt ":
			if len(payload) < 16 {
				return WAVAudio{}, errors.New("voice: WAV fmt chunk too short")
			}
			audioFormat = binary.LittleEndian.Uint16(payload[0:2])
			channels = binary.LittleEndian.Uint16(payload[2:4])
			sampleRate = binary.LittleEndian.Uint32(payload[4:8])
			bitsPerSample = binary.LittleEndian.Uint16(payload[14:16])
			if audioFormat == wavFormatExtensible && len(payload) >= 40 {
				// SubFormat GUID starts at offset 24; first two bytes carry the PCM/IEEE format tag.
				audioFormat = binary.LittleEndian.Uint16(payload[24:26])
			}
			hasFmt = true
		case "data":
			dataBytes = payload
			hasData = true
		}

		// RIFF chunks are word-aligned (padded by 1 byte when chunkSize is odd).
		nextOffset := dataStart + chunkSize
		if chunkSize%2 == 1 {
			nextOffset++
		}
		if nextOffset <= offset {
			break
		}
		offset = nextOffset
		if hasFmt && hasData {
			break
		}
	}

	if !hasFmt {
		return WAVAudio{}, errors.New("voice: WAV missing fmt chunk")
	}
	if !hasData {
		return WAVAudio{}, errors.New("voice: WAV missing data chunk")
	}
	if channels == 0 || int(channels) > maxWAVChannels {
		return WAVAudio{}, fmt.Errorf("voice: unsupported WAV channel count %d", channels)
	}
	if sampleRate == 0 || int(sampleRate) > maxWAVSampleRate {
		return WAVAudio{}, fmt.Errorf("voice: unsupported WAV sample rate %d", sampleRate)
	}

	var samples []float32
	switch {
	case audioFormat == wavFormatPCM && bitsPerSample == 16:
		sampleCount := len(dataBytes) / 2
		if sampleCount > maxWAVSamples {
			return WAVAudio{}, fmt.Errorf("voice: WAV sample count %d exceeds limit", sampleCount)
		}
		samples = make([]float32, sampleCount)
		for i := 0; i < sampleCount; i++ {
			v := int16(binary.LittleEndian.Uint16(dataBytes[2*i : 2*i+2]))
			samples[i] = float32(v) / 32768.0
		}
	case audioFormat == wavFormatPCM && bitsPerSample == 8:
		sampleCount := len(dataBytes)
		if sampleCount > maxWAVSamples {
			return WAVAudio{}, fmt.Errorf("voice: WAV sample count %d exceeds limit", sampleCount)
		}
		samples = make([]float32, sampleCount)
		for i, b := range dataBytes {
			samples[i] = (float32(b) - 128.0) / 128.0
		}
	case audioFormat == wavFormatIEEEFloat && bitsPerSample == 32:
		sampleCount := len(dataBytes) / 4
		if sampleCount > maxWAVSamples {
			return WAVAudio{}, fmt.Errorf("voice: WAV sample count %d exceeds limit", sampleCount)
		}
		samples = make([]float32, sampleCount)
		for i := 0; i < sampleCount; i++ {
			bits := binary.LittleEndian.Uint32(dataBytes[4*i : 4*i+4])
			v := math.Float32frombits(bits)
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				v = 0
			} else if v > 1 {
				v = 1
			} else if v < -1 {
				v = -1
			}
			samples[i] = v
		}
	default:
		return WAVAudio{}, fmt.Errorf("voice: unsupported WAV format=%d bits=%d", audioFormat, bitsPerSample)
	}

	// Trim any partial trailing frame so interleaved length is a multiple of channels.
	ch := int(channels)
	aligned := len(samples) - (len(samples) % ch)
	samples = samples[:aligned]
	frames := len(samples) / ch
	dur := time.Duration(int64(frames) * int64(time.Second) / int64(sampleRate))

	return WAVAudio{
		Samples:       samples,
		SampleRate:    int(sampleRate),
		Channels:      ch,
		BitsPerSample: int(bitsPerSample),
		Duration:      dur,
	}, nil
}

// DownmixToMono averages interleaved multi-channel PCM frames into mono float32 samples.
func DownmixToMono(samples []float32, channels int) []float32 {
	if channels <= 1 || len(samples) == 0 {
		out := make([]float32, len(samples))
		copy(out, samples)
		return out
	}
	frames := len(samples) / channels
	out := make([]float32, frames)
	inv := float32(1.0 / float64(channels))
	for f := 0; f < frames; f++ {
		var sum float32
		base := f * channels
		for c := 0; c < channels; c++ {
			sum += samples[base+c]
		}
		out[f] = sum * inv
	}
	return out
}

// EncodeMonoWAV16 encodes mono float32 PCM samples (clamped to [-1, 1]) into a
// standard 16-bit little-endian RIFF/WAVE clip suitable for local ASR transcription.
func EncodeMonoWAV16(samples []float32, sampleRate int) ([]byte, error) {
	if sampleRate <= 0 || sampleRate > maxWAVSampleRate {
		return nil, fmt.Errorf("voice: invalid WAV sample rate %d", sampleRate)
	}
	if len(samples) == 0 {
		return nil, errors.New("voice: cannot encode empty WAV clip")
	}
	if len(samples) > maxWAVSamples {
		return nil, fmt.Errorf("voice: WAV sample count %d exceeds limit", len(samples))
	}

	dataSize := uint32(len(samples) * 2)
	riffSize := uint32(36) + dataSize
	byteRate := uint32(sampleRate * 2)

	var buf bytes.Buffer
	buf.Grow(44 + int(dataSize))
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, riffSize)
	buf.WriteString("WAVE")

	// fmt sub-chunk (16 bytes for PCM16 mono).
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, wavFormatPCM)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, byteRate)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))

	// data sub-chunk.
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, dataSize)

	var sampleBuf [2]byte
	for _, s := range samples {
		if math.IsNaN(float64(s)) || math.IsInf(float64(s), 0) {
			s = 0
		} else if s > 1 {
			s = 1
		} else if s < -1 {
			s = -1
		}
		v := int16(math.Round(float64(s) * 32767.0))
		binary.LittleEndian.PutUint16(sampleBuf[:], uint16(v))
		buf.Write(sampleBuf[:])
	}
	return buf.Bytes(), nil
}
