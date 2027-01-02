package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestExternalGatewayServiceLifecycleAndBindOperation(t *testing.T) {
	t.Parallel()
	fakeMagpie := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/hello":
			_, _ = w.Write([]byte(`{"name":"magpie","version":"0.9.1"}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"anthropic/claude-sonnet-4-5","display_name":"Claude Sonnet 4.5","owned_by":"anthropic","reasoning":true,"reasoning_levels":["low","high"],"context_window":200000,"modalities":["text","image"]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer fakeMagpie.Close()
	_, portStr, _ := net.SplitHostPort(fakeMagpie.Listener.Addr().String())
	magpiePort, _ := strconv.Atoi(portStr)

	stateDir := t.TempDir()
	hostHome := t.TempDir()
	ctrl := NewLocalAiController("comp-m1b")
	recycledCalls := 0
	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir: stateDir,
		HostHome: hostHome,
		Airlock:  ctrl,
		Prober: localmodels.NewExternalGatewayProber(localmodels.ExternalGatewayProberOptions{
			HostHome:     hostHome,
			PortOverride: magpiePort,
		}),
		StopResidents: func() (int, error) {
			recycledCalls++
			return 2, nil
		},
	})
	defer svc.Close()
	ctrl.SetExternalGateway(svc)

	// 1. local_gateway_status reports ready probe, dynamic 8-runtime matrix, and install disclosures.
	statusRes, err := ctrl.ExecuteContext(context.Background(), "local_gateway_status", json.RawMessage(`{"force":true}`))
	if err != nil {
		t.Fatalf("local_gateway_status: %v", err)
	}
	if statusRes["enabled"] != false || statusRes["model_count"] != 1 || statusRes["airlock_active"] != true {
		t.Fatalf("unexpected initial status: %+v", statusRes)
	}

	// 2. local_gateway_models returns chat-only catalog.
	modelsRes, err := ctrl.ExecuteContext(context.Background(), "local_gateway_models", nil)
	if err != nil {
		t.Fatalf("local_gateway_models: %v", err)
	}
	if modelsRes["total"] != 1 {
		t.Fatalf("expected 1 model, got %+v", modelsRes)
	}

	// 3. Reject gemini (fail-closed) and hermes (direct-only) on takeover.
	if _, err := ctrl.ExecuteContext(context.Background(), "local_gateway_takeover", json.RawMessage(`{"runtimes":["gemini"]}`)); err == nil {
		t.Fatal("expected takeover(gemini) to fail")
	} else {
		var gwErr *ExternalGatewayActionError
		if !errors.As(err, &gwErr) || gwErr.Code != localmodels.ExternalGatewayErrAirlockUnsupportedProtocol {
			t.Fatalf("unexpected gemini error: %v", err)
		}
	}
	if _, err := ctrl.ExecuteContext(context.Background(), "local_gateway_takeover", json.RawMessage(`{"runtimes":["hermes"]}`)); err == nil {
		t.Fatal("expected takeover(hermes) to fail")
	} else {
		var gwErr *ExternalGatewayActionError
		if !errors.As(err, &gwErr) || gwErr.Code != "EXTGW_HERMES_IGNORE_USER_CONFIG" {
			t.Fatalf("unexpected hermes error: %v", err)
		}
	}

	// 4. Takeover eligible Tier 1 runtimes; verify resident recycle and no real Magpie port in shared pi-home.
	takeRes, err := ctrl.ExecuteContext(context.Background(), "local_gateway_takeover", json.RawMessage(`{"runtimes":["claude","codex","pi","opencode"]}`))
	if err != nil {
		t.Fatalf("local_gateway_takeover: %v", err)
	}
	if takeRes["enabled"] != true || takeRes["proxy_running"] != true || recycledCalls != 1 {
		t.Fatalf("unexpected takeover result: %+v (recycledCalls=%d)", takeRes, recycledCalls)
	}
	piModelsRaw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatalf("read shared pi models.json: %v", err)
	}
	if strings.Contains(string(piModelsRaw), ":"+portStr) {
		t.Fatalf("real Magpie port %s leaked into shared pi-home/models.json: %s", portStr, piModelsRaw)
	}

	// 5. BindOperation gives concurrent Bots isolated leases without exposing real Magpie port.
	specA := provider.OperationSpec{Provider: "claude", AgentID: "actor_alpha_01", ScopeID: "room-1"}
	specB := provider.OperationSpec{Provider: "codex", AgentID: "actor_beta_02", ScopeID: "room-1"}
	specOC := provider.OperationSpec{Provider: "opencode", AgentID: "actor_gamma_03", ScopeID: "room-1"}
	if code, err := svc.BindOperation(&specA); err != nil || code != "" {
		t.Fatalf("BindOperation(A): %s %v", code, err)
	}
	if code, err := svc.BindOperation(&specB); err != nil || code != "" {
		t.Fatalf("BindOperation(B): %s %v", code, err)
	}
	if code, err := svc.BindOperation(&specOC); err != nil || code != "" {
		t.Fatalf("BindOperation(OC): %s %v", code, err)
	}
	if specA.ExternalGateway == nil || specB.ExternalGateway == nil || specOC.ExternalGateway == nil {
		t.Fatal("expected ExternalGateway bindings for all taken-over bots")
	}
	if specA.ExternalGateway.AnthropicBaseURL == specB.ExternalGateway.AnthropicBaseURL {
		t.Fatal("expected distinct capability leases for concurrent bots")
	}
	if specOC.ExternalGateway.OpenAIBaseURL == "" || specOC.ExternalGateway.OpenAIBaseURL == specB.ExternalGateway.OpenAIBaseURL {
		t.Fatalf("expected distinct OpenAI lease URL for opencode, got %q vs %q", specOC.ExternalGateway.OpenAIBaseURL, specB.ExternalGateway.OpenAIBaseURL)
	}
	if strings.Contains(specA.ExternalGateway.AnthropicBaseURL, ":"+portStr) || strings.Contains(specOC.ExternalGateway.OpenAIBaseURL, ":"+portStr) {
		t.Fatalf("real Magpie port leaked in lease URLs: claude=%s opencode=%s", specA.ExternalGateway.AnthropicBaseURL, specOC.ExternalGateway.OpenAIBaseURL)
	}
	if !specOC.ExternalGateway.SkipNativeOAuth {
		t.Fatal("expected opencode ExternalGateway binding to set SkipNativeOAuth=true")
	}
	if specA.ExternalGateway.SkipNativeOAuth || specB.ExternalGateway.SkipNativeOAuth {
		t.Fatalf("unexpected SkipNativeOAuth on non-BYOR runtimes: claude=%v codex=%v", specA.ExternalGateway.SkipNativeOAuth, specB.ExternalGateway.SkipNativeOAuth)
	}
	if specA.ExternalGateway.AttributionKey != "magpie-lingerx-actor-alpha-01" ||
		specB.ExternalGateway.AttributionKey != "magpie-lingerx-actor-beta-02" ||
		specOC.ExternalGateway.AttributionKey != "magpie-lingerx-actor-gamma-03" {
		t.Fatalf("unexpected attribution keys: %q vs %q vs %q", specA.ExternalGateway.AttributionKey, specB.ExternalGateway.AttributionKey, specOC.ExternalGateway.AttributionKey)
	}

	// Direct local oMLX and BYOK Pi models stay unproxied.
	localPi := provider.OperationSpec{Provider: "pi", Model: "localmodels-lib-omlx-qwen/qwen3", AgentID: "actor_alpha_01"}
	if _, err := svc.BindOperation(&localPi); err != nil || localPi.ExternalGateway != nil {
		t.Fatalf("expected direct local Pi model to bypass Magpie, got binding=%+v err=%v", localPi.ExternalGateway, err)
	}
	byokPi := provider.OperationSpec{Provider: "pi", Model: "localmodels-byok/vendor/m", AgentID: "actor_alpha_01"}
	if _, err := svc.BindOperation(&byokPi); err != nil || byokPi.ExternalGateway != nil {
		t.Fatalf("expected direct BYOK Pi model to bypass Magpie, got binding=%+v err=%v", byokPi.ExternalGateway, err)
	}

	// 6. Restore disables overlay, closes proxy (dropping leases), and recycles residents.
	restoreRes, err := ctrl.ExecuteContext(context.Background(), "local_gateway_restore", nil)
	if err != nil {
		t.Fatalf("local_gateway_restore: %v", err)
	}
	if restoreRes["enabled"] != false || restoreRes["proxy_running"] != false || recycledCalls != 2 {
		t.Fatalf("unexpected restore result: %+v (recycledCalls=%d)", restoreRes, recycledCalls)
	}
	specA.ExternalGateway.Release()
	specB.ExternalGateway.Release()
	specOC.ExternalGateway.Release()

	// 7. Pre-existing local-gateway.json containing "gemini" still fails closed on BindOperation.
	if err := localmodels.WriteExternalGatewayState(stateDir, localmodels.ExternalGatewayState{
		Enabled:           true,
		Port:              magpiePort,
		TakenOverRuntimes: []string{"gemini"},
	}); err != nil {
		t.Fatalf("WriteExternalGatewayState: %v", err)
	}
	gemSpec := provider.OperationSpec{Provider: "gemini", AgentID: "actor_gem"}
	if code, err := svc.BindOperation(&gemSpec); err == nil || code != localmodels.ExternalGatewayErrAirlockUnsupportedProtocol {
		t.Fatalf("expected gemini BindOperation fail-closed %s, got code=%q err=%v", localmodels.ExternalGatewayErrAirlockUnsupportedProtocol, code, err)
	}
}

func startMockMagpieServer(t *testing.T, modelID string) (*httptest.Server, int) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/hello":
			_, _ = w.Write([]byte(`{"name":"magpie","version":"0.9.2"}`))
		case "/v1/models":
			_, _ = fmt.Fprintf(w, `{"data":[{"id":%q,"display_name":"Mock Model","owned_by":"anthropic","reasoning":true}]}`, modelID)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	_, portStr, err := net.SplitHostPort(srv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatalf("Atoi(%q): %v", portStr, err)
	}
	return srv, port
}

func TestExternalGatewayServiceCustomPortStatusModelsAndRestart(t *testing.T) {
	t.Parallel()
	_, customPort := startMockMagpieServer(t, "anthropic/claude-custom-port")
	stateDir := t.TempDir()
	hostHome := t.TempDir()

	// Do not pass a PortOverride prober: default prober resolves settings.json or 3425.
	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir:      stateDir,
		HostHome:      hostHome,
		StopResidents: func() (int, error) { return 0, nil },
	})
	defer svc.Close()

	takePayload := fmt.Sprintf(`{"port":%d,"runtimes":["claude","pi"]}`, customPort)
	takeRes, err := svc.TakeoverPayload(context.Background(), json.RawMessage(takePayload))
	if err != nil {
		t.Fatalf("TakeoverPayload(customPort=%d): %v", customPort, err)
	}
	if takeRes["enabled"] != true || takeRes["port"] != customPort || takeRes["model_count"] != 1 {
		t.Fatalf("unexpected takeover result: %+v", takeRes)
	}

	// StatusPayload and ModelsPayload must probe customPort instead of 3425.
	statusRes, err := svc.StatusPayload(context.Background(), json.RawMessage(`{"force":true}`))
	if err != nil {
		t.Fatalf("StatusPayload after custom-port takeover: %v", err)
	}
	probeMap, ok := statusRes["probe"].(map[string]any)
	if !ok || probeMap["ready"] != true || probeMap["port"] != customPort || statusRes["port"] != customPort || statusRes["model_count"] != 1 {
		t.Fatalf("StatusPayload probed wrong port or missed models: %+v", statusRes)
	}

	modelsRes, err := svc.ModelsPayload(context.Background())
	if err != nil {
		t.Fatalf("ModelsPayload after custom-port takeover: %v", err)
	}
	if modelsRes["port"] != customPort || modelsRes["total"] != 1 {
		t.Fatalf("ModelsPayload probed wrong port: %+v", modelsRes)
	}

	// Simulate daemon restart with only persisted local-gateway.json on disk.
	restarted := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir:      stateDir,
		HostHome:      hostHome,
		StopResidents: func() (int, error) { return 0, nil },
	})
	defer restarted.Close()

	restartedStatus, err := restarted.StatusPayload(context.Background(), nil)
	if err != nil {
		t.Fatalf("restarted StatusPayload: %v", err)
	}
	restartedProbe, _ := restartedStatus["probe"].(map[string]any)
	if restartedProbe["ready"] != true || restartedProbe["port"] != customPort || restartedStatus["model_count"] != 1 {
		t.Fatalf("restarted StatusPayload probed wrong port: %+v", restartedStatus)
	}

	restartedModels, err := restarted.ModelsPayload(context.Background())
	if err != nil {
		t.Fatalf("restarted ModelsPayload: %v", err)
	}
	if restartedModels["port"] != customPort || restartedModels["total"] != 1 {
		t.Fatalf("restarted ModelsPayload probed wrong port: %+v", restartedModels)
	}
}

func TestExternalGatewayServiceTakeoverValidationNoProxyLeakOrMutationAndRollback(t *testing.T) {
	t.Parallel()
	_, portA := startMockMagpieServer(t, "anthropic/claude-a")
	_, portB := startMockMagpieServer(t, "anthropic/claude-b")
	stateDir := t.TempDir()
	hostHome := t.TempDir()

	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir:      stateDir,
		HostHome:      hostHome,
		StopResidents: func() (int, error) { return 0, nil },
	})
	defer svc.Close()

	// 1. Invalid fallback_policy on initial takeover must not leak a proxy listener or write state.
	badInitial := fmt.Sprintf(`{"port":%d,"runtimes":["claude"],"fallback_policy":"bogus_policy"}`, portA)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(badInitial)); err == nil {
		t.Fatal("expected invalid fallback_policy to fail")
	} else {
		var gwErr *ExternalGatewayActionError
		if !errors.As(err, &gwErr) || gwErr.Code != "EXTGW_INVALID_REQUEST" {
			t.Fatalf("unexpected error for invalid fallback_policy: %v", err)
		}
	}
	svc.mu.Lock()
	leakedProxy := svc.proxy
	svc.mu.Unlock()
	if leakedProxy != nil {
		t.Fatalf("failed initial takeover leaked proxy listening on %s", leakedProxy.Addr())
	}
	if state, err := localmodels.ReadExternalGatewayState(stateDir); err != nil || state != nil {
		t.Fatalf("expected no persisted state after failed initial takeover, got state=%+v err=%v", state, err)
	}

	// 2. Valid takeover on portA starts proxy targeting portA.
	goodInitial := fmt.Sprintf(`{"port":%d,"runtimes":["claude"]}`, portA)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(goodInitial)); err != nil {
		t.Fatalf("valid takeover on portA failed: %v", err)
	}
	svc.mu.Lock()
	liveProxy := svc.proxy
	svc.mu.Unlock()
	if liveProxy == nil || liveProxy.UpstreamPort() != portA {
		t.Fatalf("expected live proxy targeting %d, got %+v", portA, liveProxy)
	}

	// 3. Failed second takeover targeting portB must not mutate the live proxy port or disk state.
	badSecond := fmt.Sprintf(`{"port":%d,"runtimes":["claude"],"fallback_policy":"bogus_policy"}`, portB)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(badSecond)); err == nil {
		t.Fatal("expected second takeover with bogus fallback_policy to fail")
	}
	if gotPort := liveProxy.UpstreamPort(); gotPort != portA {
		t.Fatalf("failed takeover mutated live proxy upstream port from %d to %d", portA, gotPort)
	}
	if state, err := localmodels.ReadExternalGatewayState(stateDir); err != nil || state == nil || state.Port != portA {
		t.Fatalf("disk state changed after failed takeover: state=%+v err=%v", state, err)
	}

	// 4. Proxy update failure (self-loop to proxy's own bound port) rolls back disk state to portA.
	_, boundPortStr, err := net.SplitHostPort(liveProxy.Addr())
	if err != nil {
		t.Fatalf("SplitHostPort(proxy): %v", err)
	}
	boundPort, err := strconv.Atoi(boundPortStr)
	if err != nil {
		t.Fatalf("Atoi(proxy port): %v", err)
	}
	svc.requireLiveOnTake = false
	selfLoopReq := fmt.Sprintf(`{"port":%d,"runtimes":["claude"]}`, boundPort)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(selfLoopReq)); err == nil {
		t.Fatal("expected self-loop takeover to fail with EXTGW_PROXY_FAILED")
	} else {
		var gwErr *ExternalGatewayActionError
		if !errors.As(err, &gwErr) || gwErr.Code != "EXTGW_PROXY_FAILED" {
			t.Fatalf("expected EXTGW_PROXY_FAILED on self-loop, got %v", err)
		}
	}
	if gotPort := liveProxy.UpstreamPort(); gotPort != portA {
		t.Fatalf("self-loop failure mutated live proxy port from %d to %d", portA, gotPort)
	}
	if state, err := localmodels.ReadExternalGatewayState(stateDir); err != nil || state == nil || !state.Enabled || state.Port != portA {
		t.Fatalf("expected disk state rolled back to enabled port %d, got state=%+v err=%v", portA, state, err)
	}
}

func TestExternalGatewayServiceSecondaryTakeoverRemovesPiProvider(t *testing.T) {
	t.Parallel()
	_, customPort := startMockMagpieServer(t, "anthropic/claude-sonnet-4-5")
	stateDir := t.TempDir()
	hostHome := t.TempDir()

	// Seed managed pi-home with an existing user provider and pre-takeover default.
	piDir := localmodels.ManagedPiDir(stateDir)
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatalf("MkdirAll(piDir): %v", err)
	}
	seedModels := `{"providers":{"localmodels-byok":{"baseUrl":"http://127.0.0.1:11434/v1","api":"openai-completions","apiKey":"none","models":[{"id":"seed-model"}]}}}`
	if err := os.WriteFile(filepath.Join(piDir, "models.json"), []byte(seedModels), 0o600); err != nil {
		t.Fatalf("WriteFile(models.json): %v", err)
	}
	seedSettings := `{"defaultProvider":"localmodels-byok","defaultModel":"seed-model"}`
	if err := os.WriteFile(filepath.Join(piDir, "settings.json"), []byte(seedSettings), 0o600); err != nil {
		t.Fatalf("WriteFile(settings.json): %v", err)
	}

	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir:      stateDir,
		HostHome:      hostHome,
		StopResidents: func() (int, error) { return 0, nil },
	})
	defer svc.Close()

	// First takeover includes "pi" and sets Pi default to extgw-magpie.
	firstReq := fmt.Sprintf(`{"port":%d,"runtimes":["claude","pi"],"set_pi_default":true}`, customPort)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(firstReq)); err != nil {
		t.Fatalf("first takeover: %v", err)
	}
	modelsAfterFirst, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json after first takeover: %v", err)
	}
	if !strings.Contains(string(modelsAfterFirst), localmodels.ExternalGatewayProviderMagpie) {
		t.Fatalf("expected %s in models.json after first takeover: %s", localmodels.ExternalGatewayProviderMagpie, modelsAfterFirst)
	}

	// Second takeover omits port (must keep customPort) and removes "pi".
	secondRes, err := svc.TakeoverPayload(context.Background(), json.RawMessage(`{"runtimes":["claude"]}`))
	if err != nil {
		t.Fatalf("second takeover removing pi: %v", err)
	}
	if secondRes["port"] != customPort {
		t.Fatalf("expected second takeover without port to keep %d, got %+v", customPort, secondRes["port"])
	}
	modelsAfterSecond, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json after second takeover: %v", err)
	}
	if strings.Contains(string(modelsAfterSecond), localmodels.ExternalGatewayProviderMagpie) {
		t.Fatalf("expected %s to be removed from models.json when pi is dropped: %s", localmodels.ExternalGatewayProviderMagpie, modelsAfterSecond)
	}
	if !strings.Contains(string(modelsAfterSecond), "localmodels-byok") {
		t.Fatalf("expected existing managed provider to remain in models.json: %s", modelsAfterSecond)
	}
	settingsAfterSecond, err := os.ReadFile(filepath.Join(piDir, "settings.json"))
	if err != nil {
		t.Fatalf("read settings.json after second takeover: %v", err)
	}
	if !strings.Contains(string(settingsAfterSecond), `"localmodels-byok"`) {
		t.Fatalf("expected pre-takeover defaultProvider restored in settings.json, got %s", settingsAfterSecond)
	}
}

func TestExternalGatewayServiceBindOperationLogsWarnOnCorruptState(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	if err := os.WriteFile(localmodels.ExternalGatewayStatePath(stateDir), []byte(`{corrupt`), 0o600); err != nil {
		t.Fatalf("WriteFile corrupt local-gateway.json: %v", err)
	}
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir: stateDir,
		HostHome: t.TempDir(),
		Logger:   logger,
	})
	defer svc.Close()

	spec := provider.OperationSpec{Provider: "claude", AgentID: "actor_alpha"}
	if code, err := svc.BindOperation(&spec); err != nil || code != "" || spec.ExternalGateway != nil {
		t.Fatalf("expected direct fallback on corrupt state, got code=%q err=%v binding=%+v", code, err, spec.ExternalGateway)
	}
	logged := logBuf.String()
	if !strings.Contains(logged, "level=WARN") || !strings.Contains(logged, "external_gateway.state_read_failed") || !strings.Contains(logged, "bind_operation") {
		t.Fatalf("expected WARN log for unreadable local-gateway state, got: %s", logged)
	}
}

func TestExternalGatewayServiceStateChangeClearsExternalGatewayCooldowns(t *testing.T) {
	t.Parallel()
	fakeMagpie := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/hello":
			_, _ = w.Write([]byte(`{"name":"magpie","version":"0.9.1"}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"gpt-5.4","display_name":"GPT-5.4","owned_by":"openai","reasoning":true,"reasoning_levels":["low","high"],"context_window":200000,"modalities":["text"]}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer fakeMagpie.Close()
	_, portStr, _ := net.SplitHostPort(fakeMagpie.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	stateDir := t.TempDir()
	hostHome := t.TempDir()
	now := time.Date(2027, 1, 2, 6, 6, 8, 0, time.UTC)
	tracker := provider.NewQuotaCooldownTracker(func() time.Time { return now })

	svc := NewExternalGatewayService(ExternalGatewayServiceOptions{
		StateDir:      stateDir,
		HostHome:      hostHome,
		StopResidents: func() (int, error) { return 0, nil },
		OnStateChanged: func(context.Context) {
			tracker.ClearExternalGatewayCooldowns()
		},
	})
	defer svc.Close()

	// Seed an active external-gateway cooldown and an unrelated direct cooldown.
	tracker.Record("codex:extgw:extgw-magpie:model:default", provider.QuotaLimitEvent{
		Runtime:  "codex",
		ResetsAt: now.Add(15 * time.Minute),
	})
	tracker.Record("codex", provider.QuotaLimitEvent{
		Runtime:  "codex",
		ResetsAt: now.Add(2 * time.Hour),
	})

	req := fmt.Sprintf(`{"port":%d,"runtimes":["codex"]}`, port)
	if _, err := svc.TakeoverPayload(context.Background(), json.RawMessage(req)); err != nil {
		t.Fatalf("TakeoverPayload: %v", err)
	}
	if _, active := tracker.Active("codex:extgw:extgw-magpie:model:default"); active {
		t.Fatalf("expected TakeoverPayload OnStateChanged to clear external gateway cooldown")
	}
	if _, active := tracker.Active("codex"); !active {
		t.Fatalf("expected direct single-account cooldown to remain intact")
	}

	// Re-seed and verify RestorePayload also clears external gateway cooldown.
	tracker.Record("codex:extgw:extgw-magpie:model:default", provider.QuotaLimitEvent{
		Runtime:  "codex",
		ResetsAt: now.Add(15 * time.Minute),
	})
	if _, err := svc.RestorePayload(context.Background()); err != nil {
		t.Fatalf("RestorePayload: %v", err)
	}
	if _, active := tracker.Active("codex:extgw:extgw-magpie:model:default"); active {
		t.Fatalf("expected RestorePayload OnStateChanged to clear external gateway cooldown")
	}
}
