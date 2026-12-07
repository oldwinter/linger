package voice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"
)

const (
	publisherIdentityPrefix = "publisher-"
	attrVoiceReadyGen       = "linger.voice_ready_generation"
	attrVoiceProviderReady  = "linger.voice_provider_ready"
	attrDictationFailure    = "linger.voice_dictation_failure"
	attrDictationFailCode   = "linger.voice_dictation_failure_code"
	attrDictationFailGen    = "linger.voice_dictation_failure_generation"
	maxConsecutivePLCFrames = 5
)

// ErrLoopbackLiveKitEndpoint indicates TeamHub advertised a loopback LiveKit URL
// that a remote mobile device cannot reach over LAN or Tailscale.
var ErrLoopbackLiveKitEndpoint = errors.New("voice: LiveKit endpoint points to loopback from a remote host")

// RoomConnectConfig configures one LiveKit WebRTC room join.
type RoomConnectConfig struct {
	Endpoint             string
	Token                string
	Purpose              string
	Generation           int64
	SubscribeRemoteAudio bool
	ReplyTrackName       string
}

// RoomCallbacks delivers real-time WebRTC media, data-channel, and connection events.
type RoomCallbacks struct {
	OnRemoteAudioPCM               func(samples []float32, sampleRate, channels int)
	OnDataPacket                   func(topic, senderIdentity string, payload []byte)
	OnParticipantAttributesChanged func(identity string, isAgent bool, attrs map[string]string)
	OnRuntimeDisconnected          func(identity string)
	OnReconnecting                 func()
	OnReconnected                  func()
	OnDisconnected                 func(reason string)
}

// RoomSession represents one active WebRTC participant connection to a LiveKit room.
type RoomSession interface {
	PublishOpusFrame(packet []byte, duration time.Duration) error
	SetMuted(muted bool) error
	SendData(topic string, payload []byte, reliable bool) error
	CheckRuntimeReadiness(generation int64) (ready bool, providerKnown bool, providerReady bool)
	Disconnect() error
}

// RoomTransport opens LiveKit WebRTC room sessions.
type RoomTransport interface {
	Connect(ctx context.Context, cfg RoomConnectConfig, cb RoomCallbacks) (RoomSession, error)
}

// ValidateLiveKitEndpoint checks that endpoint is a valid ws:// or wss:// URI
// without embedded credentials or control characters, and detects unreachable
// loopback endpoints when talking to a remote TeamHub host.
func ValidateLiveKitEndpoint(endpoint, apiBaseURL string) error {
	trimmed := strings.TrimSpace(endpoint)
	if trimmed == "" {
		return fmt.Errorf("voice: invalid LiveKit endpoint %q", endpoint)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return errors.New("voice: LiveKit endpoint contains invalid control or whitespace characters")
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || strings.TrimSpace(parsed.Hostname()) == "" {
		return fmt.Errorf("voice: invalid LiveKit endpoint %q", endpoint)
	}
	if parsed.User != nil {
		return errors.New("voice: LiveKit endpoint must not contain embedded credentials")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return fmt.Errorf("voice: unsupported LiveKit scheme %q", parsed.Scheme)
	}
	if isLoopbackHost(parsed.Hostname()) && strings.TrimSpace(apiBaseURL) != "" {
		if base, bErr := url.Parse(strings.TrimSpace(apiBaseURL)); bErr == nil && base.Hostname() != "" && !isLoopbackHost(base.Hostname()) {
			return fmt.Errorf("%w (%s via %s)", ErrLoopbackLiveKitEndpoint, parsed.Host, base.Hostname())
		}
	}
	return nil
}

func isLoopbackHost(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}
