package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestSlackProviderValidationRedactionPairingAndRoom(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "slack-test", false)
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "slack-test", false)
		networkactivity.Device.Clear("")
	})

	provider, ok := LookupProvider("slack")
	if !ok || provider.DisplayName != "Slack" || provider.AirgapTargetHost != "slack.com" {
		t.Fatalf("unexpected Slack provider descriptor: %+v, %v", provider, ok)
	}
	if _, err := provider.NormalizeCredentials(map[string]any{
		"app_token": "xoxb-wrong",
		"bot_token": "xapp-wrong",
	}); err == nil {
		t.Fatal("expected swapped Slack tokens to fail validation")
	}
	appToken := "xapp-1-test-app-token"
	botToken := "xoxb-1-test-bot-token"
	normalized, err := provider.NormalizeCredentials(map[string]any{
		"app_token": "  " + appToken + "  ",
		"bot_token": "  " + botToken + "  ",
	})
	if err != nil || normalized["app_token"] != appToken || normalized["bot_token"] != botToken {
		t.Fatalf("normalized Slack credentials = %#v, %v", normalized, err)
	}
	for _, bad := range []map[string]any{
		{"app_token": "xapp-", "bot_token": botToken},
		{"app_token": appToken, "bot_token": "xoxb-"},
		{"app_token": "xapp-token\n", "bot_token": botToken},
		{"app_token": strings.Repeat("xapp-a", 100), "bot_token": botToken},
	} {
		if _, err := provider.NormalizeCredentials(bad); err == nil {
			t.Fatalf("expected invalid Slack credentials to fail: %#v", bad)
		}
	}

	fs := newFakeStore()
	fs.channelRooms["ten_1:act_1:slack"] = fs.channelRooms["ten_1:act_1:wechat"]
	fn := &fakeNode{testResult: NodeTestResult{
		OK:           true,
		BotID:        "BMOCK123",
		BotUsername:  "lingerx_slack_bot",
		DisplayLabel: "Mock Workspace / Slack",
	}}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)

	invalid, err := svc.TestProvider(context.Background(), "slack", map[string]any{
		"app_token": "xapp-invalid",
		"bot_token": "xoxb-invalid",
	}, nil)
	if err != nil || !invalid.OK {
		t.Fatalf("mock Slack TestProvider = %+v, %v", invalid, err)
	}
	if _, err := airgap.SetEnabled(true, "slack-test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	if _, err := svc.TestProvider(context.Background(), "slack", normalized, nil); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("Slack TestProvider under AirGap = %v, want ErrAirgapBlocked", err)
	}
	if fn.testCalls != 1 {
		t.Fatalf("AirGap must stop Slack Node call, got %d calls", fn.testCalls)
	}
	foundBlocked := false
	for _, event := range networkactivity.Device.Snapshot("") {
		if event.Source == "channel" && event.Target == "slack.com" && event.State == "blocked" {
			foundBlocked = true
			break
		}
	}
	if !foundBlocked {
		t.Fatal("expected Slack AirGap network activity")
	}
	_, _ = airgap.SetEnabled(false, "slack-test", false)

	configured, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "slack", normalized, nil)
	if err != nil {
		t.Fatalf("ConfigureProvider Slack: %v", err)
	}
	publicJSON, _ := json.Marshal(configured.Binding)
	if strings.Contains(string(publicJSON), appToken) || strings.Contains(string(publicJSON), botToken) || strings.Contains(string(publicJSON), configured.PairingCode) {
		t.Fatalf("Slack public binding leaked credentials or pairing code: %s", publicJSON)
	}
	stored := fs.bindings[configured.Binding.ID]
	if strings.Contains(string(stored.ConfigJson), appToken) || strings.Contains(string(stored.ConfigJson), botToken) {
		t.Fatalf("Slack config JSON leaked credentials: %s", stored.ConfigJson)
	}
	if strings.Contains(stored.PairingCodeHash.String, configured.PairingCode) {
		t.Fatal("Slack pairing hash contains plaintext code")
	}

	claim, err := svc.ClaimPairingCode(context.Background(), configured.Binding.ID, ClaimInput{
		SenderExternalID:  "UMOCKOWNER",
		Code:              configured.PairingCode,
		AdapterStatePatch: map[string]any{"dm_channel_id": "DMOCK123"},
	})
	if err != nil || !claim.Claimed || claim.RemoteUserID != "UMOCKOWNER" {
		t.Fatalf("Slack pairing claim = %+v, %v", claim, err)
	}
	if fs.bindings[configured.Binding.ID].AdapterStateJson == nil || !strings.Contains(string(fs.bindings[configured.Binding.ID].AdapterStateJson), "DMOCK123") {
		t.Fatal("Slack pairing did not persist adapter state")
	}
	refreshed, err := svc.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "slack")
	if err != nil || refreshed.Binding.ID == configured.Binding.ID {
		t.Fatalf("Slack pairing refresh = %+v, %v", refreshed.Binding, err)
	}
	if len(fn.revokeSnapshot()) == 0 {
		t.Fatal("Slack binding rotation did not record a pending revoke")
	}
}
