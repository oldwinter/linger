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

	sendCmd := func(actionName string, modelID string, includeSF bool, selected any, expectWireValid bool) protocol.Event {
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
			"action":           actionName,
		}
		if modelID != "" {
			body["model_id"] = modelID
		}
		if includeSF {
			body["selected_files"] = selected
		}
		raw, _ := json.Marshal(body)
		if expectWireValid {
			if _, err := wire.Discriminate(raw, wire.AgentToDaemonMessages); err != nil {
				t.Fatalf("wire.Discriminate failed: %v", err)
			}
			var wireCheck wire.CapabilityLocalModelsExecute
			if err := wire.Decode(raw, &wireCheck); err != nil {
				t.Fatalf("strict wire.Decode failed on valid frame: %v", err)
			}
		}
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
			t.Fatalf("handleLocalModelsCommand(%s, %v): %v", actionName, selected, err)
		}
		if len(stream.events) != 1 {
			t.Fatalf("expected 1 response event, got %+v", stream.events)
		}
		return stream.events[0]
	}

	// 1. Valid unique selected_files forwarded end-to-end into localModels.Act.
	evOK := sendCmd(localmodels.ActionDownload, "qwen3-8b:4bit", true, []string{"model-00001-of-00002.safetensors"}, true)
	if evOK.Type != protocol.EventCapabilityLocalModelsAccepted {
		t.Fatalf("expected accepted event, got %+v", evOK)
	}
	// Omitted selected_files remains accepted on download and load.
	evOmitLoad := sendCmd(localmodels.ActionLoad, "qwen3-8b:4bit", false, nil, true)
	if evOmitLoad.Type != protocol.EventCapabilityLocalModelsAccepted {
		t.Fatalf("expected omitted selected_files load accepted, got %+v", evOmitLoad)
	}
	fakeLM.mu.Lock()
	actions := slices.Clone(fakeLM.actions)
	fakeLM.mu.Unlock()
	if len(actions) != 2 || actions[0].Name != localmodels.ActionDownload || actions[0].Model != "qwen3-8b:4bit" ||
		!slices.Equal(actions[0].SelectedFiles, []string{"model-00001-of-00002.safetensors"}) ||
		actions[1].Name != localmodels.ActionLoad {
		t.Fatalf("unexpected forwarded actions: %+v", actions)
	}

	// 2. Malformed / duplicate / empty / null selected_files on download refused fail-closed.
	for _, bad := range []any{
		[]string{"../evil.safetensors"},
		[]string{"config.json", "config.json"},
		[]string{},
		nil,
	} {
		evBad := sendCmd(localmodels.ActionDownload, "qwen3-8b:4bit", true, bad, false)
		if evBad.Type != protocol.EventCapabilityLocalModelsRefused {
			t.Fatalf("expected refusal event for download selected_files=%v, got %+v", bad, evBad)
		}
	}

	// 3. ANY selected_files presence on non-download actions (including [] and null) is refused fail-closed!
	for _, tc := range []struct {
		action string
		model  string
		val    any
	}{
		{localmodels.ActionRefresh, "", []string{"config.json"}},
		{localmodels.ActionRefresh, "", []string{}},
		{localmodels.ActionLoad, "qwen3-8b:4bit", []string{"config.json"}},
		{localmodels.ActionLoad, "qwen3-8b:4bit", []string{}},
		{localmodels.ActionLoad, "qwen3-8b:4bit", nil},
		{localmodels.ActionUnload, "qwen3-8b:4bit", []string{"config.json"}},
		{localmodels.ActionRemove, "qwen3-8b:4bit", []string{"config.json"}},
		{localmodels.ActionCancel, "qwen3-8b:4bit", []string{"config.json"}},
		{localmodels.ActionUpgradeEngine, "qwen3-8b:4bit", []string{"config.json"}},
	} {
		evNonDL := sendCmd(tc.action, tc.model, true, tc.val, false)
		if evNonDL.Type != protocol.EventCapabilityLocalModelsRefused {
			t.Fatalf("action=%s with selected_files=%v must be refused, got %+v", tc.action, tc.val, evNonDL)
		}
	}

	fakeLM.mu.Lock()
	countAfterBad := len(fakeLM.actions)
	fakeLM.mu.Unlock()
	if countAfterBad != 2 {
		t.Fatalf("invalid/non-download selected_files commands must not call localModels.Act, got %d total calls", countAfterBad)
	}
}

func TestRawPiHTTP503MetalOOMFlowsEndToEndToDaemonRetryAndLocalHealth(t *testing.T) {
	stateDir := t.TempDir()
	d := &Daemon{stateDirectory: stateDir}
	if err := d.InitLocalHealth(nil); err != nil {
		t.Fatalf("InitLocalHealth: %v", err)
	}
	t.Cleanup(d.CloseLocalHealth)

	runRawPiMessage := func(engine, rawErrorMessage string) (retryable bool, detail string, recordedMetalOOM bool) {
		parsed, ok := native.ParseStructuredAPIError(rawErrorMessage)
		if !ok {
			t.Fatalf("ParseStructuredAPIError(%q) = false", rawErrorMessage)
		}
		failureCode, diag := native.ClassifyStructuredAPIError(parsed)
		res := provider.Result{
			Status:      "failed",
			FailureCode: failureCode,
			Diagnostics: diag,
		}
		spec := provider.OperationSpec{
			Provider:    "pi",
			Model:       "omlx/qwen3-8b:4bit",
			LocalEngine: engine,
		}
		payload := terminalPayloadForWithQuotaAndWorktree(spec, res, true, false, usageProviderFeatures{}, nil)
		var decoded struct {
			Retryable bool `json:"retryable"`
			Failure   struct {
				Code   string `json:"code"`
				Detail string `json:"detail"`
			} `json:"failure"`
		}
		if err := json.Unmarshal(payload, &decoded); err != nil {
			t.Fatalf("decode terminal payload: %v", err)
		}
		if res.Diagnostics.StatusCode != nil {
			if cls, ok := localmodels.ClassifyOMLXStructuredFailure(d.resolveOperationLocalEngine(spec), *res.Diagnostics.StatusCode, res.Diagnostics.Code, nil); ok && cls.IsMetalOOM {
				d.recordHealthOMLXMetalOOM(spec.Model, engine, cls)
				recordedMetalOOM = true
			}
		}
		return decoded.Retryable, decoded.Failure.Detail, recordedMetalOOM
	}

	// 1. Negative raw Pi cases MUST NOT classify as Metal OOM or record incidents.
	for _, tc := range []struct {
		name   string
		engine string
		raw    string
	}{
		{"generic_omlx_503_service_unavailable", localmodels.EngineOMLX, `503 {"error":{"code":"service_unavailable","message":"Metal OOM prose only"}}`},
		{"generic_mlx_503_metal_oom", localmodels.EngineMLX, `503 {"error":{"code":"metal_oom","type":"out_of_memory"}}`},
		{"llamacpp_503_metal_oom", "llama.cpp", `503 {"error":{"code":"metal_oom","type":"out_of_memory"}}`},
		{"omlx_500_metal_oom", localmodels.EngineOMLX, `500 {"error":{"code":"metal_oom","message":"server crash"}}`},
		{"omlx_outer_500_with_nested_503_metal_oom", localmodels.EngineOMLX, `500 {"error":{"status":503,"code":"metal_oom","message":"nested spoofed 503"}}`},
		{"omlx_outer_json_500_with_nested_503_metal_oom", localmodels.EngineOMLX, `{"status":500,"error":{"status":503,"code":"metal_oom"}}`},
	} {
		retryable, detail, recorded := runRawPiMessage(tc.engine, tc.raw)
		if retryable || recorded || strings.Contains(detail, localmodels.OMLXFailureCodeMetalOOM) {
			t.Fatalf("%s must not classify as Metal OOM: retryable=%v recorded=%v detail=%q", tc.name, retryable, recorded, detail)
		}
	}
	if rec := d.LocalHealth().Recorder(); rec != nil {
		rec.Flush()
	}
	beforeIncidents, err := d.LocalHealth().Store().ListIncidents(time.Now().Add(-time.Hour).UnixMilli(), time.Now().Add(time.Minute).UnixMilli(), "omlx/qwen3-8b:4bit")
	if err != nil || len(beforeIncidents) != 0 {
		t.Fatalf("expected 0 incidents after negative cases, got %+v err=%v", beforeIncidents, err)
	}

	// 2. Genuine raw Pi structured HTTP 503 metal_oom on oMLX -> retryable + omlx_metal_oom detail + localhealth incident!
	retryable, detail, recorded := runRawPiMessage(
		localmodels.EngineOMLX,
		`503 {"error":{"code":"metal_oom","type":"out_of_memory","message":"Metal memory limit exceeded"}}`,
	)
	if !retryable || !recorded || !strings.Contains(detail, localmodels.OMLXFailureCodeMetalOOM) {
		t.Fatalf("raw Pi 503 metal_oom lost classification: retryable=%v recorded=%v detail=%q", retryable, recorded, detail)
	}
	if rec := d.LocalHealth().Recorder(); rec != nil {
		rec.Flush()
	}
	agg, err := d.LocalHealth().Store().ComputeWindowAggregate(time.Now().Add(-time.Hour).UnixMilli(), time.Now().Add(time.Minute).UnixMilli(), "omlx/qwen3-8b:4bit")
	if err != nil || agg.Metrics.OOMStepdownCount != 1 {
		t.Fatalf("expected OOMStepdownCount=1 after raw Pi 503 metal_oom, got %+v err=%v", agg, err)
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
	for _, action := range []localmodels.Action{
		{Name: localmodels.ActionRefresh, SelectedFiles: []string{"config.json"}},
		{Name: localmodels.ActionLoad, Model: "qwen3-8b:4bit", SelectedFiles: []string{"config.json"}},
		{Name: localmodels.ActionRemove, Model: "qwen3-8b:4bit", SelectedFiles: []string{"config.json"}},
		{Name: localmodels.ActionUpgradeEngine, Model: "qwen3-8b:4bit", SelectedFiles: []string{"config.json"}},
	} {
		if validLocalModelAction(action) {
			t.Fatalf("SelectedFiles on non-download action %q must be rejected", action.Name)
		}
	}
}
