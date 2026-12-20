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
	for _, bad := range []map[string]any{
		{"client_id": "", "client_secret": "secret"},
		{"client_id": "cli_mock", "client_secret": "secret\nvalue"},
		{"client_id": strings.Repeat("x", dingTalkClientIDMaxLen+1), "client_secret": "secret"},
	} {
		if _, err := desc.NormalizeCredentials(bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected invalid DingTalk credentials to fail: %#v, %v", bad, err)
		}
	}
}

func TestDingTalkPublicBindingAndConnectionDiagnostics(t *testing.T) {
	row := store.ImChannelBinding{
		ID:            "imc_dt_mock",
		Provider:      "dingtalk",
		Enabled:       true,
		ConfigJson:    []byte(`{"bot_id":"cli_mock","card_template_id":"template_mock","display_label":"Mock DingTalk"}`),
		RuntimeStatus: "connected",
		CreatedAt:     pgtype.Timestamptz{Time: time.Unix(1, 0), Valid: true},
		UpdatedAt:     pgtype.Timestamptz{Time: time.Unix(2, 0), Valid: true},
	}
	binding := bindingFromRowAt(row, time.Unix(3, 0))
	encoded, err := json.Marshal(binding)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "client_secret") || strings.Contains(string(encoded), "secret") {
		t.Fatalf("public DingTalk binding leaked credentials: %s", encoded)
	}

	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})
	fn := &fakeNode{testResult: NodeTestResult{OK: false, ErrorCode: "DINGTALK_PERMISSION_DENIED", Message: "Stream permission missing"}}
	svc := New(newFakeStore(), &fakeCollab{}, &fakeDecisions{}, testSecretBox(t), fn, nil)
	result, err := svc.TestProvider(context.Background(), "dingtalk", map[string]any{
		"client_id":     "cli_mock",
		"client_secret": "secret_mock",
	}, map[string]any{"card_template_id": "template_mock"})
	if err != nil || result.OK || result.ErrorCode != "DINGTALK_PERMISSION_DENIED" {
		t.Fatalf("DingTalk structured failure = %+v, %v", result, err)
	}
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.TestProvider(context.Background(), "dingtalk", map[string]any{
		"client_id":     "cli_mock",
		"client_secret": "secret_mock",
	}, nil); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("expected Air-Gapped Mode rejection, got %v", err)
	}
}

func TestDingTalkEditBlankSecretPreservesSealedSecretAndCardTemplate(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})
	box := testSecretBox(t)
	sealed, err := box.Seal([]byte(`{"client_id":"cli_existing","client_secret":"secret_existing"}`))
	if err != nil {
		t.Fatal(err)
	}
	fs := newFakeStore()
	fs.bindings["imc_dt_existing"] = store.ImChannelBinding{
		ID:                "imc_dt_existing",
		TenantID:          "ten_1",
		AccountID:         "acc_1",
		HumanActorID:      "act_1",
		Provider:          "dingtalk",
		Enabled:           true,
		SealedCredentials: sealed,
		ConfigJson:        []byte(`{"card_template_id":"template_existing"}`),
	}
	fn := &fakeNode{testResult: NodeTestResult{OK: true, BotID: "cli_existing", BotUsername: "cli_existing"}}
	svc := New(fs, &fakeCollab{}, &fakeDecisions{}, box, fn, nil)
	if _, err := svc.ConfigureProvider(context.Background(), "ten_1", "acc_1", "act_1", "dingtalk", map[string]any{
		"client_id":     "cli_existing",
		"client_secret": "",
	}, nil); err != nil {
		t.Fatalf("blank-secret DingTalk edit failed: %v", err)
	}
	var configured store.ImChannelBinding
	for _, candidate := range fs.bindings {
		if candidate.Provider == "dingtalk" {
			configured = candidate
			break
		}
	}
	plaintext, err := box.Open(configured.SealedCredentials)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(plaintext), "secret_existing") {
		t.Fatalf("sealed secret was not preserved: %s", plaintext)
	}
	var cfg map[string]any
	if err := json.Unmarshal(configured.ConfigJson, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg["card_template_id"] != "template_existing" {
		t.Fatalf("card template was not preserved: %#v", cfg)
	}
}
