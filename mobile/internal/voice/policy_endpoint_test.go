package voice_test

import (
	"errors"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/voice"
)

func boolPtrPolicy(v bool) *bool { return &v }

func TestValidateLiveKitEndpoint(t *testing.T) {
	t.Parallel()
	if err := voice.ValidateLiveKitEndpoint("ws://127.0.0.1:7880", "https://192.168.1.42:8788"); !errors.Is(err, voice.ErrLoopbackLiveKitEndpoint) {
		t.Fatalf("expected ErrLoopbackLiveKitEndpoint from LAN host, got %v", err)
	}
	if err := voice.ValidateLiveKitEndpoint("ws://127.0.0.1:7880", "https://127.0.0.1:8788"); err != nil {
		t.Fatalf("expected loopback LiveKit allowed when host is also localhost, got %v", err)
	}
	if err := voice.ValidateLiveKitEndpoint("wss://livekit.example.com", "https://192.168.1.42:8788"); err != nil {
		t.Fatalf("expected public wss endpoint valid, got %v", err)
	}
	if err := voice.ValidateLiveKitEndpoint("ftp://livekit.example.com", "https://192.168.1.42:8788"); err == nil {
		t.Fatal("expected unsupported scheme rejected")
	}
	for _, bad := range []string{
		"",
		"ws://:7880",
		"wss://user:secret@livekit.example.com",
		"wss://livekit.example.com\r\nX-Injected: 1",
		"wss://livekit.example.com/room with space",
	} {
		if err := voice.ValidateLiveKitEndpoint(bad, ""); err == nil {
			t.Errorf("ValidateLiveKitEndpoint(%q) succeeded unexpectedly", bad)
		}
	}
}

func TestPolicyEvaluationMatrix(t *testing.T) {
	t.Parallel()
	dec := voice.EvaluatePolicy(nil, api.VoicePurposeChatLive)
	if dec.Allowed || dec.Reason != voice.PolicyBlockUnavailable {
		t.Fatalf("nil policy = %+v, want unavailable", dec)
	}

	polDisabled := &api.VoiceMediaPolicyC2{VoiceAvailable: boolPtrPolicy(false)}
	dec = voice.EvaluatePolicy(polDisabled, api.VoicePurposeChatLive)
	if dec.Allowed || dec.Reason != voice.PolicyBlockUnavailable {
		t.Fatalf("disabled voice = %+v", dec)
	}

	polLiveDisabled := &api.VoiceMediaPolicyC2{
		VoiceAvailable:      boolPtrPolicy(true),
		VoiceMediaSupported: true,
		LiveSupported:       boolPtrPolicy(true),
		LiveEnabled:         boolPtrPolicy(false),
	}
	dec = voice.EvaluatePolicy(polLiveDisabled, api.VoicePurposeChatLive)
	if dec.Allowed || dec.Reason != voice.PolicyBlockLiveDisabled || dec.FallbackPurpose != api.VoicePurposeChatDictation {
		t.Fatalf("live disabled = %+v", dec)
	}
	purpose, defaultDec := voice.SelectDefaultPurpose(polLiveDisabled)
	if purpose != api.VoicePurposeChatDictation || !defaultDec.Allowed {
		t.Fatalf("SelectDefaultPurpose = (%s, %+v), want chat_dictation allowed", purpose, defaultDec)
	}

	polNoXai := &api.VoiceMediaPolicyC2{
		VoiceAvailable:      boolPtrPolicy(true),
		VoiceMediaSupported: false,
		LiveSupported:       boolPtrPolicy(false),
		LiveEnabled:         boolPtrPolicy(true),
	}
	dec = voice.EvaluatePolicy(polNoXai, api.VoicePurposeChatLive)
	if dec.Allowed || dec.Reason != voice.PolicyBlockXAIKeyMissing {
		t.Fatalf("missing xai = %+v", dec)
	}
	dec = voice.EvaluatePolicy(polNoXai, api.VoicePurposeChatDictation)
	if dec.Allowed || dec.Reason != voice.PolicyBlockSonioxKeyMissing {
		t.Fatalf("missing soniox = %+v", dec)
	}

	polBoth := &api.VoiceMediaPolicyC2{
		VoiceAvailable:      boolPtrPolicy(true),
		VoiceMediaSupported: true,
		LiveSupported:       boolPtrPolicy(true),
		LiveEnabled:         boolPtrPolicy(true),
	}
	purpose, defaultDec = voice.SelectDefaultPurpose(polBoth)
	if purpose != api.VoicePurposeChatLive || !defaultDec.Allowed {
		t.Fatalf("both enabled = (%s, %+v), want chat_live allowed", purpose, defaultDec)
	}
}
