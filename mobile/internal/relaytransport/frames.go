package relaytransport

import (
	"encoding/binary"
	"errors"
	"fmt"
)

// FrameType identifies one plaintext frame kind inside a Noise session,
// matching apps/teamhub/internal/mobilegateway/frames.go and docs/mobile.md.
type FrameType byte

// Wire frame types defined by the linger-mobile/1 protocol.
const (
	FrameRequest  FrameType = 1
	FrameData     FrameType = 2
	FrameEnd      FrameType = 3
	FrameResponse FrameType = 4
	FrameReset    FrameType = 5
	FrameSocket   FrameType = 6
	FrameText     FrameType = 7
	FrameControl  FrameType = 8
	FrameWindow   FrameType = 9
)

// Wire framing and flow-control limits matching mobilegateway and apps/relay.
const (
	FrameHeaderSize = 5
	// MaxNoiseMessage is the Noise transport message size limit (65535 bytes);
	// subtracting the 16-byte AEAD tag and 5-byte frame header leaves MaxFramePayload.
	MaxNoiseMessage = 65535
	MaxFramePayload = MaxNoiseMessage - 16 - FrameHeaderSize
	// DataChunk is the maximum body chunk size emitted per FrameData frame.
	DataChunk = 60 * 1024
	// StreamWindow is the initial unacknowledged request body window per stream.
	StreamWindow = 256 * 1024
	// MaxOpenStreams matches the gateway's per-session concurrent stream cap.
	MaxOpenStreams = 64
	// ControlStream carries session-level control JSON frames (ping/pong/approved).
	ControlStream uint32 = 0
	// RelayMaxMessage matches apps/relay's per-message byte limit.
	RelayMaxMessage = 70000
)

// ErrMalformedFrame indicates a frame header or payload violated the wire format.
var ErrMalformedFrame = errors.New("malformed frame")

// Frame is one decoded plaintext session frame.
type Frame struct {
	Kind    FrameType
	Stream  uint32
	Payload []byte
}

// EncodeFrame encodes a single session frame into a 5-byte header + payload.
func EncodeFrame(kind FrameType, stream uint32, payload []byte) ([]byte, error) {
	if kind < FrameRequest || kind > FrameWindow {
		return nil, fmt.Errorf("%w: unknown frame kind %d", ErrMalformedFrame, kind)
	}
	if len(payload) > MaxFramePayload {
		return nil, fmt.Errorf("frame payload of %d bytes exceeds %d", len(payload), MaxFramePayload)
	}
	out := make([]byte, FrameHeaderSize+len(payload))
	out[0] = byte(kind)
	binary.BigEndian.PutUint32(out[1:FrameHeaderSize], stream)
	copy(out[FrameHeaderSize:], payload)
	return out, nil
}

// DecodeFrame parses a decrypted session payload into a Frame.
func DecodeFrame(raw []byte) (Frame, error) {
	if len(raw) < FrameHeaderSize {
		return Frame{}, ErrMalformedFrame
	}
	kind := FrameType(raw[0])
	if kind < FrameRequest || kind > FrameWindow {
		return Frame{}, ErrMalformedFrame
	}
	return Frame{
		Kind:    kind,
		Stream:  binary.BigEndian.Uint32(raw[1:FrameHeaderSize]),
		Payload: raw[FrameHeaderSize:],
	}, nil
}

// WindowPayload encodes a 4-byte big-endian flow-control window increment.
func WindowPayload(increment uint32) []byte {
	out := make([]byte, 4)
	binary.BigEndian.PutUint32(out, increment)
	return out
}

// DecodeWindow parses a 4-byte big-endian flow-control window increment.
func DecodeWindow(payload []byte) (uint32, error) {
	if len(payload) != 4 {
		return 0, ErrMalformedFrame
	}
	return binary.BigEndian.Uint32(payload), nil
}
