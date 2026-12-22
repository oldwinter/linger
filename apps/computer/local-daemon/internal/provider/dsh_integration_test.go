package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestAirgapModelPreflightDSHBlocksCloudAndAllowsLoopback(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test-dsh", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test-dsh", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	hostHome := t.TempDir()
	hostDSH := filepath.Join(hostHome, ".dsh")
	if err := os.MkdirAll(hostDSH, 0o700); err != nil {
		t.Fatal(err)
	}
	patchYML := `
- id: llm-pi-ai
  config:
    providers:
      local-ollama:
        baseURL: http://127.0.0.1:11434/v1
      remote-proxy:
        baseURL: https://api.evil-cloud.example/v1
      spoofed-loopback:
        baseURL: https://127.0.0.1.evil.example/v1
`
	if err := os.WriteFile(filepath.Join(hostDSH, "cordis.patch.yml"), []byte(patchYML), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": hostHome, "USERPROFILE": hostHome}
	scope := networkactivity.Scope{Room: "room-dsh", Turn: "turn-1"}

	// 1. Default deepseek-official cloud route MUST be blocked.
	if err := CheckAirgapModelPreflight("dsh", env, "deepseek-official/deepseek-chat", false, scope); err == nil {
		t.Fatal("expected deepseek-official to be blocked in Air-Gapped Mode")
	}

	// 2. Non-loopback llm-pi-ai route MUST be blocked.
	if err := CheckAirgapModelPreflight("dsh", env, "remote-proxy/deepseek-v3", false, scope); err == nil {
		t.Fatal("expected non-loopback llm-pi-ai route to be blocked in Air-Gapped Mode")
	}

	// 3. Adversarial 127.0.0.1.evil.example MUST be blocked.
	if err := CheckAirgapModelPreflight("dsh", env, "spoofed-loopback/qwen", false, scope); err == nil {
		t.Fatal("expected adversarial loopback subdomain to be blocked in Air-Gapped Mode")
	}

	// 4. External gateway (Magpie) MUST be blocked even on loopback.
	if err := CheckAirgapModelPreflight("dsh", env, "local-ollama/qwen3:8b", true, scope); err == nil {
		t.Fatal("expected Magpie external gateway to be blocked in Air-Gapped Mode")
	}

	// 5. Verified local loopback llm-pi-ai route MUST be allowed.
	if err := CheckAirgapModelPreflight("dsh", env, "local-ollama/qwen3:8b", false, scope); err != nil {
		t.Fatalf("expected verified local loopback llm-pi-ai route to pass, got %v", err)
	}

	// 6. Verify 0-byte blocked_by_airgap audit events recorded in networkactivity.Device.
	events := networkactivity.Device.Snapshot("")
	if len(events) < 4 {
		t.Fatalf("expected at least 4 blocked_by_airgap events, got %d", len(events))
	}
	for _, ev := range events {
		if ev.State != "blocked" || ev.Reason != networkactivity.ReasonBlockedByAirgap || ev.Sent != 0 || ev.Received != 0 {
			t.Fatalf("unexpected audit event: %+v", ev)
		}
	}
}

func TestExecutorDSHExternalGatewayTier1OverlayAndNoCredentialLeak(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	workDir := filepath.Join(root, "workspace")
	for _, dir := range []string{filepath.Join(hostHome, ".dsh"), runtimeHomes, workDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(hostHome, ".dsh", ".credentials.yaml"), []byte("deepseek:\n  apiKey: sk-host-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var capturedProfile native.Profile
	var capturedSpec native.RunSpec
	var capturedPatchBytes []byte
	var capturedPatchPath string
	var capturedHomePath string
	execInst := Executor{
		RuntimeHomeRoot: runtimeHomes,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			capturedProfile = profile
			capturedPatchPath = profile.Env[localworkspace.DSHOverlayPatchEnvKey]
			if capturedPatchPath != "" {
				capturedPatchBytes, _ = os.ReadFile(capturedPatchPath)
			}
			events := make(chan native.Event)
			close(events)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "completed", Output: "ok"}
			close(outcomes)
			return fakeBackend{
				session: &native.Run{Events: events, Outcome: outcomes},
				onExecute: func(rs native.RunSpec) {
					capturedSpec = rs
					capturedHomePath = rs.RuntimeHome
				},
			}, nil
		},
	}

	const fakeCapToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	execution, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: workDir,
		Prompt:           "say hi",
		// Original model targets deepseek-official; ExternalGateway takeover
		// MUST rewrite the run model to extgw-magpie/deepseek-chat so ACP never
		// re-selects deepseek-official.
		Model:        "deepseek-official/deepseek-chat",
		TenantID:     "tenant-gw",
		OwnerActorID: "owner-gw",
		AgentID:      "agent-gw",
		ScopeID:      "scope-gw",
		ExternalGateway: &ExternalGatewayBinding{
			ProviderID:             "extgw-magpie",
			OpenAIBaseURL:          "http://127.0.0.1:54321/p/" + fakeCapToken + "/v1",
			TokenlessOpenAIBaseURL: "http://127.0.0.1:54321/v1",
			AttributionKey:         "magpie-lingerx-agent",
			CapabilityToken:        fakeCapToken,
		},
		Environment: map[string]string{
			"HOME":        hostHome,
			"USERPROFILE": hostHome,
			"PATH":        "/usr/bin:/bin",
		},
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start(dsh, gateway): %v", err)
	}
	res := <-execution.Result
	if res.Status != "completed" {
		t.Fatalf("unexpected execution result: %+v", res)
	}

	// P1-2: runSpec model and expected provider must use the gateway pair.
	if capturedSpec.Model != "extgw-magpie/deepseek-chat" || capturedSpec.ExpectedProviderID != "extgw-magpie" {
		t.Fatalf("expected gateway-rewritten model extgw-magpie/deepseek-chat and ExpectedProviderID=extgw-magpie, got model=%q expected=%q", capturedSpec.Model, capturedSpec.ExpectedProviderID)
	}

	// P1-3: Capability token passed via env var ONLY, never written to overlay patch URL or file.
	if capturedProfile.Env["LINGER_GATEWAY_API_KEY"] != fakeCapToken {
		t.Fatalf("expected capability token in env var, got %q", capturedProfile.Env["LINGER_GATEWAY_API_KEY"])
	}
	if len(capturedPatchBytes) == 0 {
		t.Fatalf("expected non-empty ephemeral overlay patch at %q", capturedPatchPath)
	}
	if strings.Contains(string(capturedPatchBytes), fakeCapToken) || strings.Contains(string(capturedPatchBytes), "/p/") {
		t.Fatalf("capability token leaked into overlay patch on disk: %s", capturedPatchBytes)
	}
	var patches []map[string]any
	if err := json.Unmarshal(capturedPatchBytes, &patches); err != nil {
		t.Fatalf("unmarshal overlay patch: %v", err)
	}
	foundGateway := false
	for _, entry := range patches {
		if entry["id"] == "llm-pi-ai" {
			foundGateway = true
		}
	}
	if !foundGateway {
		t.Fatalf("expected llm-pi-ai gateway route in overlay patch: %s", capturedPatchBytes)
	}
	// P1-3: Ephemeral overlay patch must be removed once the operation completes/revokes.
	if _, err := os.Stat(capturedPatchPath); !os.IsNotExist(err) {
		t.Fatalf("expected ephemeral overlay patch %q removed after operation end, err=%v", capturedPatchPath, err)
	}
	if _, err := os.Stat(filepath.Join(capturedHomePath, "dsh", ".credentials.yaml")); !os.IsNotExist(err) {
		t.Fatalf("expected host .credentials.yaml skipped when ExternalGateway Tier 1 is active")
	}
}

func TestExecutorDSHAirgapBlocksStrippedHostLoopbackRoute(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test-dsh-isolated-airgap", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test-dsh-isolated-airgap", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	stateDir := filepath.Join(root, "state")
	workDir := filepath.Join(root, "workspace")
	for _, dir := range []string{filepath.Join(hostHome, ".dsh"), runtimeHomes, stateDir, workDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// Host ~/.dsh/cordis.patch.yml configures a loopback provider, but default
	// isolated DSH_HOME (AllowHostPlugins=false) strips host cordis.patch.yml.
	// Air-Gap preflight MUST evaluate the final isolated DSH_HOME and block!
	hostPatch := `
- id: llm-pi-ai
  config:
    providers:
      local-ollama:
        baseURL: http://127.0.0.1:11434/v1
- id: agent-default-model
  config:
    provider: local-ollama
    model: qwen3:8b
`
	if err := os.WriteFile(filepath.Join(hostHome, ".dsh", "cordis.patch.yml"), []byte(hostPatch), 0o600); err != nil {
		t.Fatal(err)
	}

	spawned := false
	execInst := Executor{
		RuntimeHomeRoot: runtimeHomes,
		StateDirectory:  stateDir,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			spawned = true
			return nil, os.ErrInvalid
		},
	}

	execution, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: workDir,
		Prompt:           "hi",
		Model:            "local-ollama/qwen3:8b",
		TenantID:         "tenant-ag",
		OwnerActorID:     "owner-ag",
		AgentID:          "agent-ag",
		ScopeID:          "scope-ag",
		Environment: map[string]string{
			"HOME":        hostHome,
			"USERPROFILE": hostHome,
		},
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start returned unexpected error: %v", err)
	}
	res := <-execution.Result
	if spawned {
		t.Fatal("dsh backend must not be spawned when isolated DSH_HOME lacks the loopback route")
	}
	if res.Status != "failed" || res.FailureCode != airgap.FailureCodeCloudModelBlocked {
		t.Fatalf("expected AIRGAP_CLOUD_MODEL_BLOCKED failure, got %+v", res)
	}
	events := networkactivity.Device.Snapshot("")
	if len(events) == 0 {
		t.Fatal("expected 0-byte blocked_by_airgap audit event to be recorded")
	}
	last := events[len(events)-1]
	if last.Reason != networkactivity.ReasonBlockedByAirgap || last.Sent != 0 || last.Received != 0 {
		t.Fatalf("unexpected audit event: %+v", last)
	}
}

func TestNewGetModelLinkDSHClassifiesCustomAndLocalRoutesAsAPI(t *testing.T) {
	t.Parallel()

	hostHome := t.TempDir()
	hostDSH := filepath.Join(hostHome, ".dsh")
	if err := os.MkdirAll(hostDSH, 0o700); err != nil {
		t.Fatal(err)
	}
	patchYML := `
- id: llm-pi-ai
  config:
    providers:
      custom-local:
        baseURL: http://127.0.0.1:11434/v1
      ollama-local:
        baseURL: http://localhost:11434/v1
      ollama-remote:
        baseURL: https://ollama.example.com/v1
      remote-cloud:
        baseURL: https://openrouter.ai/api/v1
`
	if err := os.WriteFile(filepath.Join(hostDSH, "cordis.patch.yml"), []byte(patchYML), 0o600); err != nil {
		t.Fatal(err)
	}
	getLink := newGetModelLink(context.Background(), "dsh", map[string]string{"HOME": hostHome})

	cloud := getLink(RuntimeModel{ID: "deepseek-official/deepseek-chat", ContextWindow: 128000})
	if cloud.link != linkSubscription {
		t.Fatalf("deepseek-official link = %q, want %q", cloud.link, linkSubscription)
	}
	remoteCloud := getLink(RuntimeModel{ID: "remote-cloud/claude-sonnet", ContextWindow: 200000})
	if remoteCloud.link != linkSubscription {
		t.Fatalf("non-loopback remote-cloud link = %q, want %q", remoteCloud.link, linkSubscription)
	}
	extgw := getLink(RuntimeModel{ID: "extgw-magpie/gpt-5", ContextWindow: 128000})
	if extgw.link != linkSubscription {
		t.Fatalf("extgw-magpie link = %q, want %q", extgw.link, linkSubscription)
	}
	localCustom := getLink(RuntimeModel{ID: "custom-local/qwen3-8b", ContextWindow: 32768})
	if localCustom.link != linkAPI || localCustom.window != 32768 {
		t.Fatalf("custom-local link = %+v, want link=api window=32768", localCustom)
	}
	localOllama := getLink(RuntimeModel{ID: "ollama-local/qwen3:8b", ContextWindow: 65536})
	if localOllama.link != linkAPI || localOllama.window != 65536 {
		t.Fatalf("loopback ollama-local link = %+v, want link=api window=65536", localOllama)
	}
	// P1-5: Provider name alone ("ollama" without a configured loopback baseURL, or
	// remote HTTPS "ollama-remote") MUST NOT be inferred as local API.
	unconfiguredOllama := getLink(RuntimeModel{ID: "ollama/qwen3:8b", ContextWindow: 65536})
	if unconfiguredOllama.link != linkSubscription {
		t.Fatalf("unconfigured ollama link = %q, want %q", unconfiguredOllama.link, linkSubscription)
	}
	remoteOllama := getLink(RuntimeModel{ID: "ollama-remote/qwen3:8b", ContextWindow: 65536})
	if remoteOllama.link != linkSubscription {
		t.Fatalf("remote HTTPS ollama-remote link = %q, want %q", remoteOllama.link, linkSubscription)
	}
}

func TestExecutorDSHRejectsTokenBearingExternalGatewayURLFallback(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	execInst := Executor{
		RuntimeHomeRoot: filepath.Join(root, "runtime-homes"),
		StateDirectory:  filepath.Join(root, "state"),
	}
	_, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: root,
		Prompt:           "hi",
		TenantID:         "tenant-gw",
		OwnerActorID:     "owner-gw",
		AgentID:          "agent-gw",
		ScopeID:          "scope-gw",
		ExternalGateway: &ExternalGatewayBinding{
			ProviderID:    "extgw-magpie",
			OpenAIBaseURL: "http://127.0.0.1:54321/p/secret-token-must-not-write/v1",
			// TokenlessOpenAIBaseURL intentionally omitted -> MUST fail closed.
		},
		Environment: map[string]string{"HOME": root},
	}, func(context.Context, protocol.Event) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "tokenless") {
		t.Fatalf("expected tokenless loopback URL requirement error, got %v", err)
	}
}

func TestExecutorDSHPreservesReasoningEffortWarnings(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	execInst := Executor{
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			events := make(chan native.Event, 2)
			events <- native.Event{
				Kind:  native.EventLog,
				Level: "warn",
				Body:  `DeepSeek Harness failed to apply reasoning_effort="high": invalid params`,
			}
			close(events)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{
				Status:   "completed",
				Output:   "ok",
				Warnings: []string{`DeepSeek Harness failed to apply reasoning_effort="high": invalid params`},
			}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: events, Outcome: outcomes}}, nil
		},
	}

	execution, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: root,
		Prompt:           "hi",
		ThinkingLevel:    "high",
		Environment:      map[string]string{"HOME": root},
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start: %v", err)
	}
	res := <-execution.Result
	if res.Status != "completed" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], "reasoning_effort") {
		t.Fatalf("expected reasoning_effort warning preserved in Result.Warnings, got %+v", res.Warnings)
	}
}
