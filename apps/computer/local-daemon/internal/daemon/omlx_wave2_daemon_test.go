package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestOMLXHTTP503MetalOOMDistinctFrom500InDaemonOperationPayload(t *testing.T) {
	status503 := http.StatusServiceUnavailable
	status500 := http.StatusInternalServerError

	specOMLX := provider.OperationSpec{
		Provider:    "pi",
		Model:       "omlx/qwen3-8b:4bit",
		LocalEngine: localmodels.EngineOMLX,
	}

	// 1. Genuine oMLX inference 503 with structured Metal OOM code -> retryable + omlx_metal_oom detail.
	raw503 := terminalPayloadForWithQuotaAndWorktree(
		specOMLX,
		provider.Result{
			Status:      "failed",
			FailureCode: "model_service_error",
			Diagnostics: native.RuntimeFailureDiagnostics{
				StatusCode: &status503,
				Code:       "metal_oom",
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

	// 2. Generic/non-OOM 503 (e.g. proxy or warming-up service_unavailable) MUST NOT classify as Metal OOM!
	rawGeneric503 := terminalPayloadForWithQuotaAndWorktree(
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
	var decodedGeneric503 struct {
		Retryable bool `json:"retryable"`
		Failure   struct {
			Detail string `json:"detail"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(rawGeneric503, &decodedGeneric503); err != nil {
		t.Fatalf("decode generic 503 payload: %v", err)
	}
	if decodedGeneric503.Retryable || strings.Contains(decodedGeneric503.Failure.Detail, localmodels.OMLXFailureCodeMetalOOM) {
		t.Fatalf("generic non-OOM 503 must not be classified as Metal OOM: %s", string(rawGeneric503))
	}

	// 3. HTTP 500 server crash stays non-retryable and distinct from Metal OOM.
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

	// 4. Non-oMLX engines (including generic "mlx" and "llama.cpp") MUST NOT classify as oMLX Metal OOM.
	for _, engine := range []string{"llama.cpp", localmodels.EngineMLX, "polystrata", ""} {
		rawNonOMLX := terminalPayloadForWithQuotaAndWorktree(
			provider.OperationSpec{
				Provider:    "pi",
				Model:       "localmodels-lib/qwen3-8b:Q4_K_M",
				LocalEngine: engine,
			},
			provider.Result{
				Status:      "failed",
				FailureCode: "model_service_error",
				Diagnostics: native.RuntimeFailureDiagnostics{
					StatusCode: &status503,
					Code:       "metal_oom",
				},
			},
			true,
			false,
			usageProviderFeatures{},
			nil,
		)
		if strings.Contains(string(rawNonOMLX), localmodels.OMLXFailureCodeMetalOOM) {
			t.Fatalf("%q 503 must not be classified as omlx_metal_oom: %s", engine, string(rawNonOMLX))
		}
	}
}

func TestRecordHealthOMLXMetalOOMPersistsIncidentAndMatchesOperationBinding(t *testing.T) {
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

	// Verify resolveOperationLocalEngine prefers spec.LocalEngine (operation's actual binding)
	// even when spec.Model is empty or Pi profile points elsewhere.
	if got := d.resolveOperationLocalEngine(provider.OperationSpec{
		Provider:    "pi",
		Model:       "",
		LocalEngine: localmodels.EngineOMLX,
	}); got != localmodels.EngineOMLX {
		t.Fatalf("resolveOperationLocalEngine = %q, want %q", got, localmodels.EngineOMLX)
	}

	// Generic 503 without structured OOM code must not classify as Metal OOM.
	if cls, ok := localmodels.ClassifyOMLXStructuredFailure("omlx", http.StatusServiceUnavailable, "service_unavailable", nil); ok && cls.IsMetalOOM {
		t.Fatalf("generic 503 should not classify as Metal OOM: %+v", cls)
	}
	// Generic "mlx" must not classify as oMLX Metal OOM.
	if _, ok := localmodels.ClassifyOMLXStructuredFailure(localmodels.EngineMLX, http.StatusServiceUnavailable, "metal_oom", nil); ok {
		t.Fatal("generic mlx engine must not classify as oMLX Metal OOM")
	}

	cls, ok := localmodels.ClassifyOMLXStructuredFailure("omlx", http.StatusServiceUnavailable, "metal_oom", nil)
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

func TestDaemonHandleLocalModelsCommandForwardsSelectedFiles(t *testing.T) {
	fakeLM := &fakeLocalModels{}
	d := &Daemon{
		computerID:  "comp-1",
		localModels: fakeLM,
		owners:      []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	}

	sendCmd := func(selected []string) protocol.Event {
		t.Helper()
		body := map[string]any{
			"type":             "execute",
			"kind":             wire.KindLocalModels,
			"protocol_version": "2",
			"command_id":       "cmd-1",
			"runner_id":        "comp-1",
			"tenant_id":        "tenant-1",
			"owner_actor_id":   "owner-1",
			"connection_epoch": 1,
			"expires_at":       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			"action":           localmodels.ActionDownload,
			"model_id":         "qwen3-8b:4bit",
			"selected_files":   selected,
		}
		raw, _ := json.Marshal(body)
		stream := &browserEventStream{}
		d.localModelsStream = stream
		cmd := protocol.Command{
			Type:            protocol.CommandCapabilityLocalModels,
			CommandID:       "cmd-1",
			ProtocolVersion: "2",
			RunnerID:        "comp-1",
			ConnectionEpoch: 1,
			Payload:         raw,
		}
		if err := d.handleLocalModelsCommand(context.Background(), stream, cmd); err != nil {
			t.Fatalf("handleLocalModelsCommand(%v): %v", selected, err)
		}
		if len(stream.events) != 1 {
			t.Fatalf("expected 1 response event, got %+v", stream.events)
		}
		return stream.events[0]
	}

	// 1. Valid selected_files forwarded end-to-end into localModels.Act.
	evOK := sendCmd([]string{"model-00001-of-00002.safetensors"})
	if evOK.Type != protocol.EventCapabilityLocalModelsAccepted {
		t.Fatalf("expected accepted event, got %+v", evOK)
	}
	fakeLM.mu.Lock()
	actions := slices.Clone(fakeLM.actions)
	fakeLM.mu.Unlock()
	if len(actions) != 1 || actions[0].Name != localmodels.ActionDownload || actions[0].Model != "qwen3-8b:4bit" ||
		!slices.Equal(actions[0].SelectedFiles, []string{"model-00001-of-00002.safetensors"}) {
		t.Fatalf("unexpected forwarded action: %+v", actions)
	}

	// 2. Traversal selected_files refused fail-closed before calling localModels.Act.
	evBad := sendCmd([]string{"../evil.safetensors"})
	if evBad.Type != protocol.EventCapabilityLocalModelsRefused {
		t.Fatalf("expected refusal event for traversal selected_files, got %+v", evBad)
	}
	fakeLM.mu.Lock()
	countAfterBad := len(fakeLM.actions)
	fakeLM.mu.Unlock()
	if countAfterBad != 1 {
		t.Fatalf("invalid traversal command must not call localModels.Act, got %d total calls", countAfterBad)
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
