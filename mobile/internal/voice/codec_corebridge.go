//go:build corebridge

package voice

import "errors"

// OpusEncoder is unused under -tags corebridge because native LiveKit SDKs
// (livekit-android / livekit-client-swift) own Opus encoding and WebRTC media.
type OpusEncoder struct{}

// NewOpusEncoder returns errors.ErrUnsupported under -tags corebridge.
func NewOpusEncoder() (*OpusEncoder, error) {
	return nil, errors.ErrUnsupported
}

func (*OpusEncoder) EncodeFloat32(_ []float32) ([]byte, error) {
	return nil, errors.ErrUnsupported
}

// OpusDecoder is unused under -tags corebridge.
type OpusDecoder struct{}

// NewOpusDecoder returns errors.ErrUnsupported under -tags corebridge.
func NewOpusDecoder() (*OpusDecoder, error) {
	return nil, errors.ErrUnsupported
}

func (*OpusDecoder) DecodeFloat32(_ []byte) ([]float32, error) {
	return nil, errors.ErrUnsupported
}

func (*OpusDecoder) DecodePLC(_ int) ([]float32, error) {
	return nil, errors.ErrUnsupported
}
