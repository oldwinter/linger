package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestAirgapModelPreflightRefusesCloudAndAllowsLoopback(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	// 1. External gateway (Magpie on 127.0.0.1) MUST be refused even though it listens on loopback.
	if err := CheckAirgapModelPreflight("pi", nil, "local/qwen", true, networkactivity.Scope{Room: "r1", Turn: "t1"}); err == nil {
		t.Fatal("expected Magpie external gateway to be refused in Air-Gapped Mode")
	}

	// 2. Built-in cloud Claude / Codex / Antigravity / cloud Pi MUST be refused.
	for _, rt := range []string{"claude", "codex", "antigravity"} {
		if err := CheckAirgapModelPreflight(rt, map[string]string{}, "", false, networkactivity.Scope{}); err == nil {
			t.Errorf("expected cloud %s to be refused in Air-Gapped Mode", rt)
		}
	}
	if err := CheckAirgapModelPreflight("pi", map[string]string{}, "openai/gpt-5", false, networkactivity.Scope{}); err == nil {
		t.Fatal("expected built-in cloud Pi provider to be refused in Air-Gapped Mode")
	}

	// 3. Claude configured with strict loopback ANTHROPIC_BASE_URL is allowed.
	if err := CheckAirgapModelPreflight("claude", map[string]string{
		"ANTHROPIC_BASE_URL": "http://127.0.0.1:11434",
	}, "", false, networkactivity.Scope{}); err != nil {
		t.Fatalf("expected loopback Claude endpoint to pass, got %v", err)
	}

	// 4. Claude configured with adversarial subdomain 127.0.0.1.evil.com MUST be refused.
	if err := CheckAirgapModelPreflight("claude", map[string]string{
		"ANTHROPIC_BASE_URL": "https://127.0.0.1.evil.com",
	}, "", false, networkactivity.Scope{}); err == nil {
		t.Fatal("expected adversarial 127.0.0.1.evil.com endpoint to be refused")
	}

	// 5. Pi configured with local loopback provider in models.json is allowed.
	piDir := t.TempDir()
	modelsPayload := map[string]any{
		"providers": map[string]any{
			"ollama": map[string]any{
				"baseUrl": "http://127.0.0.1:11434/v1",
			},
			"cloud-custom": map[string]any{
				"baseUrl": "https://api.openai.com/v1",
			},
		},
	}
	raw, _ := json.Marshal(modelsPayload)
	if err := os.WriteFile(filepath.Join(piDir, "models.json"), raw, 0o600); err != nil {
		t.Fatalf("write models.json: %v", err)
	}
	piEnv := map[string]string{"PI_CODING_AGENT_DIR": piDir}
	if err := CheckAirgapModelPreflight("pi", piEnv, "ollama/qwen3:8b", false, networkactivity.Scope{}); err != nil {
		t.Fatalf("expected local loopback Pi model to pass, got %v", err)
	}
	if err := CheckAirgapModelPreflight("pi", piEnv, "cloud-custom/gpt-5", false, networkactivity.Scope{}); err == nil {
		t.Fatal("expected remote custom Pi provider to be refused")
	}

	// 6. Executor.Start returns structured AIRGAP_CLOUD_MODEL_BLOCKED without spawning backend.
	execReal := Executor{}
	execution, err := execReal.Start(context.Background(), OperationSpec{
		Provider:         "claude",
		ExecutablePath:   "/nonexistent/claude",
		WorkingDirectory: t.TempDir(),
		Environment:      map[string]string{},
		ScopeID:          `["meta","a1","room","room-1"]`,
		AgentID:          "a1",
		ExecutionRunRef:  "run-1",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start returned error instead of structured failure: %v", err)
	}
	res := <-execution.Result
	if res.Status != "failed" || res.FailureCode != airgap.FailureCodeCloudModelBlocked {
		t.Fatalf("unexpected result: %+v", res)
	}
	if !strings.Contains(res.Error, "Air-Gapped Mode") {
		t.Fatalf("expected clear guidance message, got %q", res.Error)
	}

	// Verify networkactivity recorded blocked_by_airgap events with 0 bytes.
	events := networkactivity.Device.Snapshot("")
	if len(events) == 0 {
		t.Fatal("expected blocked_by_airgap events in networkactivity.Device")
	}
	for _, ev := range events {
		if ev.State != "blocked" || ev.Boundary != "blocked" || ev.Reason != networkactivity.ReasonBlockedByAirgap || ev.Sent != 0 || ev.Received != 0 {
			t.Errorf("unexpected blocked event: %+v", ev)
		}
	}
}

func TestAirgapRefusesRemoteKitPiEvenWithLocalEngineAndAllowsLoopbackKit(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	const (
		remoteProv    = "localmodels-lib-remote.0123456789abcdef01234567"
		loopbackProv  = "localmodels-lib-remote.fedcba9876543210fedcba98"
		remoteModel   = remoteProv + "/qwen3-8b"
		loopbackModel = loopbackProv + "/qwen3-8b"
	)
	piDir := t.TempDir()
	raw, _ := json.Marshal(map[string]any{
		"providers": map[string]any{
			remoteProv:   map[string]any{"baseUrl": "https://remote-kit.example.com/v1"},
			loopbackProv: map[string]any{"baseUrl": "http://127.0.0.1:41234/v1"},
		},
	})
	if err := os.WriteFile(filepath.Join(piDir, "models.json"), raw, 0o600); err != nil {
		t.Fatalf("write models.json: %v", err)
	}
	piEnv := map[string]string{"PI_CODING_AGENT_DIR": piDir}

	// 1. Remote non-loopback Kit must fail preflight even when LocalEngine is populated.
	if err := CheckAirgapModelPreflight("pi", piEnv, remoteModel, false, networkactivity.Scope{}); err == nil {
		t.Fatal("expected remote Kit Pi model to be blocked in Air-Gapped Mode")
	}
	execReal := Executor{}
	execution, err := execReal.Start(context.Background(), OperationSpec{
		Provider:         "pi",
		Model:            remoteModel,
		LocalEngine:      "llama.cpp",
		ExecutablePath:   "/nonexistent/pi",
		WorkingDirectory: t.TempDir(),
		Environment:      piEnv,
		ScopeID:          `["meta","a1","room","room-1"]`,
		AgentID:          "a1",
		ExecutionRunRef:  "run-remote-kit",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start returned error instead of structured failure: %v", err)
	}
	res := <-execution.Result
	if res.Status != "failed" || res.FailureCode != airgap.FailureCodeCloudModelBlocked {
		t.Fatalf("remote Kit Executor.Start result = %+v, want failure_code=%s", res, airgap.FailureCodeCloudModelBlocked)
	}

	// 2. Model invocation path (invokeWithAirgapGuard) must also reject remote Kit.
	invRes := invokeWithAirgapGuard(
		context.Background(),
		ModelInvoker{},
		ModelInvokeRequest{RuntimeType: "pi", Model: remoteModel},
		ModelInvokeRuntime{Environment: piEnv, Version: "0.0.0-test"},
	)
	if invRes.Outcome != ModelInvokeFailed || !strings.Contains(invRes.Reason, airgap.ErrorCodeCloudModelBlocked) {
		t.Fatalf("remote Kit invokeWithAirgapGuard = %+v, want %s", invRes, airgap.ErrorCodeCloudModelBlocked)
	}

	// 3. Loopback Kit model must continue passing Air-Gapped Mode preflight.
	if err := CheckAirgapModelPreflight("pi", piEnv, loopbackModel, false, networkactivity.Scope{}); err != nil {
		t.Fatalf("expected loopback Kit model to pass Air-Gapped Mode preflight, got %v", err)
	}
}
