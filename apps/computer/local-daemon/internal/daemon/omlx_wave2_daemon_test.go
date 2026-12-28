package daemon

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestOMLXHTTP503MetalOOMDistinctFrom500InDaemonOperationPayload(t *testing.T) {
	status503 := http.StatusServiceUnavailable
	status500 := http.StatusInternalServerError

	specOMLX := provider.OperationSpec{
		Provider:    "pi",
		Model:       "omlx/qwen3-8b:4bit",
		LocalEngine: localmodels.EngineOMLX,
	}

	raw503 := terminalPayloadForWithQuotaAndWorktree(
		specOMLX,
		provider.Result{
			Status:      "failed",
			FailureCode: "model_service_error",
			Diagnostics: native.RuntimeFailureDiagnostics{
				StatusCode: &status503,
				Code:       "service_unavailable",
			},
		},
		true,
		false,
		usageProviderFeatures{},
		nil,
	)
	var decoded503 struct {
		Retryable bool `json:"retryable"`
		Failure   struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(raw503, &decoded503); err != nil {
		t.Fatalf("decode 503 payload: %v", err)
	}
	if !decoded503.Retryable {
		t.Fatalf("expected HTTP 503 Metal OOM payload retryable=true, got %s", string(raw503))
	}
	if decoded503.Failure.Code != "model_service_error" {
		t.Fatalf("expected wire-compatible failure.code=model_service_error, got %q", decoded503.Failure.Code)
	}
	if !strings.Contains(decoded503.Failure.Detail, localmodels.OMLXFailureCodeMetalOOM) ||
		!strings.Contains(decoded503.Failure.Detail, localmodels.OMLXActionEnableKVCacheCompression) {
		t.Fatalf("expected omlx_metal_oom detail and downshift actions, got %q", decoded503.Failure.Detail)
	}

	raw500 := terminalPayloadForWithQuotaAndWorktree(
		specOMLX,
		provider.Result{
			Status:      "failed",
			FailureCode: "model_service_error",
			Diagnostics: native.RuntimeFailureDiagnostics{
				StatusCode: &status500,
				Code:       "internal_error",
			},
		},
		true,
		false,
		usageProviderFeatures{},
		nil,
	)
	var decoded500 struct {
		Retryable bool `json:"retryable"`
		Failure   struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(raw500, &decoded500); err != nil {
		t.Fatalf("decode 500 payload: %v", err)
	}
	if decoded500.Retryable {
		t.Fatalf("HTTP 500 server crash must remain retryable=false: %s", string(raw500))
	}
	if strings.Contains(decoded500.Failure.Detail, localmodels.OMLXFailureCodeMetalOOM) {
		t.Fatalf("HTTP 500 must not be labeled omlx_metal_oom: %q", decoded500.Failure.Detail)
	}

	// Non-oMLX engine HTTP 503 must remain untouched.
	specLlama := provider.OperationSpec{
		Provider:    "pi",
		Model:       "localmodels-lib/qwen3-8b:Q4_K_M",
		LocalEngine: "llama.cpp",
	}
	rawLlama503 := terminalPayloadForWithQuotaAndWorktree(
		specLlama,
		provider.Result{
			Status:      "failed",
			FailureCode: "model_service_error",
			Diagnostics: native.RuntimeFailureDiagnostics{StatusCode: &status503},
		},
		true,
		false,
		usageProviderFeatures{},
		nil,
	)
	if strings.Contains(string(rawLlama503), localmodels.OMLXFailureCodeMetalOOM) {
		t.Fatalf("non-oMLX 503 must not be classified as omlx_metal_oom: %s", string(rawLlama503))
	}
}

func TestRecordHealthOMLXMetalOOMPersistsIncident(t *testing.T) {
	stateDir := t.TempDir()
	d := &Daemon{stateDirectory: stateDir}
	if err := d.InitLocalHealth(nil); err != nil {
		t.Fatalf("InitLocalHealth: %v", err)
	}
	t.Cleanup(d.CloseLocalHealth)

	svc := d.LocalHealth()
	if svc == nil {
		t.Fatal("expected localhealth service")
	}

	cls, ok := localmodels.ClassifyOMLXStructuredFailure("omlx", http.StatusServiceUnavailable, "", nil)
	if !ok || !cls.IsMetalOOM {
		t.Fatalf("expected Metal OOM classification, got %+v ok=%v", cls, ok)
	}
	d.recordHealthOMLXMetalOOM("qwen3-8b:4bit", "omlx", cls)

	// Flush recorder queue and verify OOM stepdown count incremented.
	if rec := svc.Recorder(); rec != nil {
		rec.Flush()
	}
	agg, err := svc.Store().ComputeWindowAggregate(time.Now().Add(-time.Hour).UnixMilli(), time.Now().Add(time.Minute).UnixMilli(), "qwen3-8b:4bit")
	if err != nil {
		t.Fatalf("ComputeWindowAggregate: %v", err)
	}
	if agg.Metrics.OOMStepdownCount < 1 {
		t.Fatalf("expected OOMStepdownCount >= 1 after oMLX HTTP 503 Metal OOM, got %+v", agg.Metrics)
	}
	incidents, err := svc.Store().ListIncidents(time.Now().Add(-time.Hour).UnixMilli(), time.Now().Add(time.Minute).UnixMilli(), "qwen3-8b:4bit")
	if err != nil || len(incidents) == 0 || incidents[0].Kind != lh.IncidentOOMStepdown || !strings.Contains(incidents[0].DetailJSON, localmodels.OMLXFailureCodeMetalOOM) {
		t.Fatalf("expected persisted omlx_metal_oom incident, got %+v err=%v", incidents, err)
	}
}

func TestValidLocalModelActionSelectedFilesValidation(t *testing.T) {
	if !validLocalModelAction(localmodels.Action{
		Name:          localmodels.ActionDownload,
		Model:         "qwen3-8b:4bit",
		SelectedFiles: []string{"config.json", "model-00001-of-00002.safetensors"},
	}) {
		t.Fatal("valid SelectedFiles on ActionDownload must be accepted")
	}
	if validLocalModelAction(localmodels.Action{
		Name:          localmodels.ActionDownload,
		Model:         "qwen3-8b:4bit",
		SelectedFiles: []string{"../escape.safetensors"},
	}) {
		t.Fatal("path traversal in SelectedFiles must be rejected")
	}
	if validLocalModelAction(localmodels.Action{
		Name:          localmodels.ActionRemove,
		Model:         "qwen3-8b:4bit",
		SelectedFiles: []string{"config.json"},
	}) {
		t.Fatal("SelectedFiles on non-download action must be rejected")
	}
}
