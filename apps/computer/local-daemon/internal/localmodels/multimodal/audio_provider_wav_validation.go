package multimodal

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const (
	audioMaxASRRequestBytes    = 32 << 20
	audioMaxASRDurationSeconds = 600.0

	wavFormatPCM        uint16 = 0x0001
	wavFormatExtensible uint16 = 0xFFFE
	wavUnknownChunkSize uint64 = 0xFFFFFFFF
)

var errWAVZeroFrames = errors.New("empty WAV audio: zero audio frames")

var wavKSDATAFORMATSubtypePCM = [16]byte{
	0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
	0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
}

type parsedWAVMeta struct {
	numChannels     uint16
	sampleWidth     uint16
	sampleRate      uint32
	numFrames       uint64
	durationSeconds float64
}

func validateWAVPayload(wavBytes []byte, maxBytes int, maxDurationSeconds float64) (parsedWAVMeta, error) {
	totalLen := uint64(len(wavBytes))
	if totalLen < 44 {
		return parsedWAVMeta{}, errors.New("invalid WAV payload: shorter than 44-byte RIFF/WAVE header")
	}
	if maxBytes > 0 && len(wavBytes) > maxBytes {
		return parsedWAVMeta{}, fmt.Errorf("WAV payload exceeds %d-byte limit", maxBytes)
	}
	if !bytes.Equal(wavBytes[:4], []byte("RIFF")) || !bytes.Equal(wavBytes[8:12], []byte("WAVE")) {
		return parsedWAVMeta{}, errors.New("invalid RIFF/WAVE header")
	}

	riffSize := uint64(binary.LittleEndian.Uint32(wavBytes[4:8]))
	var riffEnd uint64
	if riffSize == wavUnknownChunkSize {
		riffEnd = totalLen
	} else {
		if riffSize < 36 {
			return parsedWAVMeta{}, errors.New("invalid WAV RIFF chunk size")
		}
		riffEnd = uint64(8) + riffSize
		if riffEnd > totalLen {
			return parsedWAVMeta{}, fmt.Errorf("truncated WAV container: RIFF declares %d bytes, got %d", riffEnd, totalLen)
		}
		paddedRiffEnd := riffEnd + (riffSize & 1)
		if totalLen > paddedRiffEnd {
			return parsedWAVMeta{}, fmt.Errorf("corrupt WAV container: %d unexpected trailing bytes after RIFF", totalLen-paddedRiffEnd)
		}
	}

	offset := uint64(12)
	seenFmt := false
	seenData := false
	var meta parsedWAVMeta
	var frameSize uint32

	for offset < riffEnd {
		if offset+8 > riffEnd {
			return parsedWAVMeta{}, errors.New("truncated WAV chunk header")
		}
		chunkID := wavBytes[offset : offset+4]
		rawChunkSize := uint64(binary.LittleEndian.Uint32(wavBytes[offset+4 : offset+8]))
		payloadStart := offset + 8
		isDataChunk := bytes.Equal(chunkID, []byte("data"))

		var chunkSize uint64
		var payloadEnd uint64
		if isDataChunk && rawChunkSize == wavUnknownChunkSize {
			if riffEnd != totalLen {
				return parsedWAVMeta{}, errors.New("corrupt WAV container: unknown-size data chunk conflicts with RIFF size")
			}
			chunkSize = totalLen - payloadStart
			payloadEnd = totalLen
		} else {
			chunkSize = rawChunkSize
			payloadEnd = payloadStart + rawChunkSize
			if payloadEnd > riffEnd {
				return parsedWAVMeta{}, fmt.Errorf("truncated WAV chunk %q: declares %d bytes, only %d remain", string(chunkID), rawChunkSize, riffEnd-payloadStart)
			}
		}

		switch {
		case bytes.Equal(chunkID, []byte("fmt ")):
			if seenFmt {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: duplicate fmt chunk")
			}
			if chunkSize < 16 {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV fmt chunk size: %d", chunkSize)
			}
			fmtBuf := wavBytes[payloadStart : payloadStart+chunkSize]
			audioFormat := binary.LittleEndian.Uint16(fmtBuf[0:2])
			numChannels := binary.LittleEndian.Uint16(fmtBuf[2:4])
			sampleRate := binary.LittleEndian.Uint32(fmtBuf[4:8])
			blockAlign := binary.LittleEndian.Uint16(fmtBuf[12:14])
			bitsPerSample := binary.LittleEndian.Uint16(fmtBuf[14:16])

			var validBitsPerSample uint16
			switch audioFormat {
			case wavFormatPCM:
			case wavFormatExtensible:
				if chunkSize < 40 {
					return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible fmt chunk size: %d", chunkSize)
				}
				cbSize := binary.LittleEndian.Uint16(fmtBuf[16:18])
				if cbSize < 22 || uint64(18)+uint64(cbSize) > chunkSize {
					return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible fmt cbSize: %d", cbSize)
				}
				validBitsPerSample = binary.LittleEndian.Uint16(fmtBuf[18:20])
				if !bytes.Equal(fmtBuf[24:40], wavKSDATAFORMATSubtypePCM[:]) {
					return parsedWAVMeta{}, errors.New("unsupported WAV extensible SubFormat GUID")
				}
			default:
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV audio format tag: %d", audioFormat)
			}

			if numChannels < 1 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV channel count: %d", numChannels)
			}
			if sampleRate < 1 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV sample rate: %d", sampleRate)
			}
			if bitsPerSample != 8 && bitsPerSample != 16 && bitsPerSample != 24 && bitsPerSample != 32 {
				return parsedWAVMeta{}, fmt.Errorf("unsupported WAV bits per sample: %d", bitsPerSample)
			}
			if audioFormat == wavFormatExtensible && validBitsPerSample > bitsPerSample {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV extensible valid bits per sample: %d exceeds %d", validBitsPerSample, bitsPerSample)
			}
			sampleWidth := bitsPerSample / 8
			expectedBlockAlign := uint32(numChannels) * uint32(sampleWidth)
			if expectedBlockAlign == 0 || expectedBlockAlign > 0xFFFF || uint32(blockAlign) != expectedBlockAlign {
				return parsedWAVMeta{}, fmt.Errorf("invalid WAV block align: %d (expected %d)", blockAlign, expectedBlockAlign)
			}
			meta.numChannels = numChannels
			meta.sampleWidth = sampleWidth
			meta.sampleRate = sampleRate
			frameSize = expectedBlockAlign
			seenFmt = true

		case isDataChunk:
			if !seenFmt {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: data chunk precedes fmt chunk")
			}
			if seenData {
				return parsedWAVMeta{}, errors.New("corrupt WAV audio: duplicate data chunk")
			}
			if chunkSize == 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			if chunkSize%uint64(frameSize) != 0 {
				return parsedWAVMeta{}, fmt.Errorf("corrupt WAV audio: data size %d is not aligned to frame size %d", chunkSize, frameSize)
			}
			numFrames := chunkSize / uint64(frameSize)
			if numFrames == 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			durSec := float64(numFrames) / float64(meta.sampleRate)
			if durSec <= 0 {
				return parsedWAVMeta{}, errWAVZeroFrames
			}
			if maxDurationSeconds > 0 && durSec > maxDurationSeconds {
				return parsedWAVMeta{}, fmt.Errorf("WAV audio duration %.1fs exceeds %.0fs limit", durSec, maxDurationSeconds)
			}
			meta.numFrames = numFrames
			meta.durationSeconds = durSec
			seenData = true
		}

		offset = payloadEnd
		if !(isDataChunk && rawChunkSize == wavUnknownChunkSize) && (rawChunkSize&1) == 1 && offset < riffEnd {
			offset++
		}
	}

	if !seenFmt || !seenData {
		return parsedWAVMeta{}, errors.New("invalid WAV audio: missing fmt or data chunk")
	}
	return meta, nil
}

func validateASRWAVPayload(wavBytes []byte) error {
	if _, err := validateWAVPayload(wavBytes, audioMaxASRRequestBytes, audioMaxASRDurationSeconds); err != nil {
		return &localmodels.SpeechTranscribeError{
			Code:      "INVALID_AUDIO",
			Message:   err.Error(),
			Retryable: false,
		}
	}
	return nil
}

func validateSynthesizedWAVResponse(wavBytes []byte) (parsedWAVMeta, error) {
	if len(wavBytes) == 0 {
		return parsedWAVMeta{}, &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_EMPTY_AUDIO",
			Message:   "Empty WAV response from audio worker.",
			Retryable: true,
		}
	}
	if len(wavBytes) > audioMaxWavResponseBytes {
		return parsedWAVMeta{}, &localmodels.TtsSynthesizeError{
			Code:      "AUDIO_TOO_LARGE",
			Message:   "Synthesized WAV exceeds frame limit.",
			Retryable: false,
		}
	}
	wavMeta, wavErr := validateWAVPayload(wavBytes, audioMaxWavResponseBytes, 0)
	if wavErr != nil {
		code := "SYNTHESIZE_FAILED"
		if errors.Is(wavErr, errWAVZeroFrames) {
			code = "SYNTHESIZE_EMPTY_AUDIO"
		}
		return parsedWAVMeta{}, &localmodels.TtsSynthesizeError{
			Code:      code,
			Message:   fmt.Sprintf("Invalid WAV response from audio worker: %v", wavErr),
			Retryable: true,
		}
	}
	return wavMeta, nil
}

func validatePCM16StreamEnd(pendingLen int, totalBytes, chunkCount uint64) error {
	if pendingLen != 0 {
		return &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_TRUNCATED_AUDIO",
			Message:   "Truncated PCM16 stream from audio worker: response ended on an odd byte count.",
			Retryable: chunkCount == 0,
		}
	}
	if totalBytes == 0 {
		return &localmodels.TtsSynthesizeError{
			Code:      "SYNTHESIZE_EMPTY_AUDIO",
			Message:   "Empty PCM16 stream from audio worker: zero audio samples synthesized.",
			Retryable: true,
		}
	}
	return nil
}

func decodeASRWorkerHTTPError(statusCode int, body []byte) error {
	var errPayload struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(body, &errPayload)
	code := strings.TrimSpace(errPayload.Code)
	if code == "" {
		if statusCode == http.StatusBadRequest {
			code = "INVALID_AUDIO"
		} else {
			code = "TRANSCRIBE_FAILED"
		}
	} else if statusCode == http.StatusBadRequest && code == "INVALID_REQUEST" {
		code = "INVALID_AUDIO"
	}
	msg := strings.TrimSpace(errPayload.Error)
	if msg == "" {
		msg = fmt.Sprintf("audio worker HTTP %d", statusCode)
	}
	return &localmodels.SpeechTranscribeError{
		Code:      code,
		Message:   msg,
		Retryable: statusCode >= http.StatusInternalServerError,
	}
}

func decodeTTSWorkerHTTPError(statusCode int, raw []byte) error {
	var errPayload struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &errPayload)
	code := strings.TrimSpace(errPayload.Code)
	switch code {
	case "":
		code = "SYNTHESIZE_FAILED"
	case "EMPTY_AUDIO":
		code = "SYNTHESIZE_EMPTY_AUDIO"
	case "TRUNCATED_AUDIO":
		code = "SYNTHESIZE_TRUNCATED_AUDIO"
	}
	msg := strings.TrimSpace(errPayload.Error)
	if msg == "" {
		msg = fmt.Sprintf("audio worker HTTP %d", statusCode)
	}
	return &localmodels.TtsSynthesizeError{
		Code:      code,
		Message:   msg,
		Retryable: statusCode >= http.StatusInternalServerError,
	}
}
