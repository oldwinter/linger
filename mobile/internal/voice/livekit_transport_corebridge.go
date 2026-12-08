//go:build corebridge

package voice

import (
	"context"
	"errors"
)

// LiveKitTransport is a signaling-only stub under -tags corebridge so the
// shared Go library does not link livekit/server-sdk-go/v2 or pion/webrtc/v4.
// Native Android (livekit-android) and iOS (livekit-client-swift) SDKs dial
// LiveKit directly using credentials returned by corebridge voice.prepareSession.
type LiveKitTransport struct{}

// NewLiveKitTransport returns the signaling-only corebridge transport stub.
func NewLiveKitTransport() RoomTransport {
	return LiveKitTransport{}
}

func (LiveKitTransport) Connect(_ context.Context, _ RoomConnectConfig, _ RoomCallbacks) (RoomSession, error) {
	return nil, errors.ErrUnsupported
}
