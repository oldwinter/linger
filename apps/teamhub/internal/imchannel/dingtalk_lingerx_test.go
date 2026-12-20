package imchannel

import (
	"errors"
	"strings"
	"testing"
)

func TestDingTalkProviderDescriptorAndCredentialValidation(t *testing.T) {
	desc, ok := LookupProvider("dingtalk")
	if !ok || desc.DisplayName != "DingTalk" || desc.AirgapTargetHost != "api.dingtalk.com" || !desc.RequiresOwnerPairingCode {
		t.Fatalf("unexpected DingTalk descriptor: %+v, %v", desc, ok)
	}
	credentials, err := desc.NormalizeCredentials(map[string]any{"client_id": " cli_mock ", "client_secret": " secret_mock "})
	if err != nil || credentials["client_id"] != "cli_mock" || credentials["client_secret"] != "secret_mock" {
		t.Fatalf("normalized DingTalk credentials = %#v, %v", credentials, err)
	}
	if _, err := desc.NormalizeCredentials(map[string]any{"client_id": "cli_mock", "client_secret": strings.Repeat("x", dingTalkClientSecretMaxLen+1)}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected oversized DingTalk secret to fail, got %v", err)
	}
	cfg, err := desc.NormalizeConfig(map[string]any{"card_template_id": "template_mock", "display_label": "My DingTalk"})
	if err != nil || cfg["card_template_id"] != "template_mock" {
		t.Fatalf("normalized DingTalk config = %#v, %v", cfg, err)
	}
}
