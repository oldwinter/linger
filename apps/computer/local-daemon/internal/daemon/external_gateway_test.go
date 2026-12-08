package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestExternalGatewayServiceLifecycleAndBindOperation(t *testing.T) {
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
	if code, err := svc.BindOperation(&specA); err != nil || code != "" {
		t.Fatalf("BindOperation(A): %s %v", code, err)
	}
	if code, err := svc.BindOperation(&specB); err != nil || code != "" {
		t.Fatalf("BindOperation(B): %s %v", code, err)
	}
	if specA.ExternalGateway == nil || specB.ExternalGateway == nil {
		t.Fatal("expected ExternalGateway bindings for both bots")
	}
	if specA.ExternalGateway.AnthropicBaseURL == specB.ExternalGateway.AnthropicBaseURL {
		t.Fatal("expected distinct capability leases for concurrent bots")
	}
	if strings.Contains(specA.ExternalGateway.AnthropicBaseURL, ":"+portStr) {
		t.Fatalf("real Magpie port leaked in lease URL: %s", specA.ExternalGateway.AnthropicBaseURL)
	}
	if specA.ExternalGateway.AttributionKey != "magpie-lingerx-actor-alpha-01" ||
		specB.ExternalGateway.AttributionKey != "magpie-lingerx-actor-beta-02" {
		t.Fatalf("unexpected attribution keys: %q vs %q", specA.ExternalGateway.AttributionKey, specB.ExternalGateway.AttributionKey)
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
