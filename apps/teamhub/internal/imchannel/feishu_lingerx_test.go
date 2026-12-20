package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestFeishuProviderNormalizesCredentialsAndRegions(t *testing.T) {
	provider, ok := LookupProvider("feishu")
	if !ok || provider.DisplayName != "Feishu / Lark" || provider.AirgapTargetHost != "open.feishu.cn" {
		t.Fatalf("unexpected Feishu descriptor: %+v, %v", provider, ok)
	}
	credentials, err := provider.NormalizeCredentials(map[string]any{
		"app_id":     "  cli_mock  ",
		"app_secret": "  secret-value  ",
	})
	if err != nil || credentials["app_id"] != "cli_mock" || credentials["app_secret"] != "secret-value" {
		t.Fatalf("normalized credentials = %#v, %v", credentials, err)
	}
	for _, bad := range []map[string]any{
		{"app_id": "", "app_secret": "secret"},
		{"app_id": "cli_mock", "app_secret": strings.Repeat("x", feishuAppSecretMaxLen+1)},
		{"app_id": "cli\nmock", "app_secret": "secret"},
	} {
		if _, err := provider.NormalizeCredentials(bad); err == nil {
			t.Fatalf("expected invalid credentials to fail: %#v", bad)
		}
	}
	config, err := provider.NormalizeConfig(map[string]any{"region": " LARK ", "display_label": "  My bot  "})
	if err != nil || config["region"] != "lark" || config["display_label"] != "My bot" {
		t.Fatalf("normalized config = %#v, %v", config, err)
	}
	if _, err := provider.NormalizeConfig(map[string]any{"region": "https://evil.example"}); err == nil {
		t.Fatal("expected arbitrary region URL to be rejected")
	}
}

func TestFeishuPublicBindingEchoesRegionWithoutCredentials(t *testing.T) {
	row := store.ImChannelBinding{
		ID:            "imc_mock",
		Provider:      "feishu",
		Enabled:       true,
		ConfigJson:    []byte(`{"region":"lark","display_label":"Mock Lark"}`),
		RuntimeStatus: "connected",
		CreatedAt:     pgtype.Timestamptz{Time: time.Unix(1, 0), Valid: true},
		UpdatedAt:     pgtype.Timestamptz{Time: time.Unix(2, 0), Valid: true},
	}
	binding := bindingFromRowAt(row, time.Unix(3, 0))
	if binding.Region != "lark" {
		t.Fatalf("region = %q, want lark", binding.Region)
	}
	if strings.Contains(string(mustJSON(t, binding)), "secret-value") {
		t.Fatal("public binding unexpectedly contains a credential")
	}
}

func TestFeishuProviderTestAirgapAndSafeDiagnostics(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "ou_mock"}}
	svc := New(newFakeStore(), &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	if result, err := svc.TestProvider(
		context.Background(),
		"feishu",
		map[string]any{"app_id": "", "app_secret": "secret"},
		nil,
	); err != nil || result.ErrorCode != "INVALID_FEISHU_CREDENTIALS" {
		t.Fatalf("invalid Feishu credentials = %+v, %v", result, err)
	}
	if result, err := svc.TestProvider(
		context.Background(),
		"feishu",
		map[string]any{"app_id": "cli_mock", "app_secret": "secret"},
		map[string]any{"region": "feishu"},
	); err != nil || !result.OK {
		t.Fatalf("Feishu China test = %+v, %v", result, err)
	}
	if result, err := svc.TestProvider(
		context.Background(),
		"feishu",
		map[string]any{"app_id": "cli_mock", "app_secret": "secret"},
		map[string]any{"region": "lark"},
	); err != nil || !result.OK {
		t.Fatalf("Lark test = %+v, %v", result, err)
	}
	fn.mu.Lock()
	if len(fn.testInputs) < 2 || fn.testInputs[0].provider != "feishu" || fn.testInputs[0].config["region"] != "feishu" || fn.testInputs[1].provider != "feishu" || fn.testInputs[1].config["region"] != "lark" {
		t.Fatalf("Feishu/Lark test targets = %#v", fn.testInputs)
	}
	callsBeforeAirgap := fn.testCalls
	fn.mu.Unlock()
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	if _, err := svc.TestProvider(
		context.Background(),
		"feishu",
		map[string]any{"app_id": "cli_mock", "app_secret": "secret"},
		map[string]any{"region": "lark"},
	); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("expected Feishu airgap rejection, got %v", err)
	}
	fn.mu.Lock()
	callsAfterAirgap := fn.testCalls
	fn.mu.Unlock()
	if callsAfterAirgap != callsBeforeAirgap {
		t.Fatalf("airgap test unexpectedly called Node Services")
	}
	events := networkactivity.Device.Snapshot("")
	for _, event := range events {
		if event.Source == "channel" && event.Kind == "auth" && event.State == "blocked" {
			return
		}
	}
	t.Fatal("expected blocked Lark network activity")
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}
