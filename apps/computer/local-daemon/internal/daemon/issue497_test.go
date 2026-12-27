package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type issue497PiProfileLibrary struct {
	fakeLocalModels
	piDir string
	model string
}

func (l *issue497PiProfileLibrary) ResolvePiModel(model string) localmodels.PiModelBinding {
	if model == l.model {
		return localmodels.PiModelBinding{Directory: l.piDir}
	}
	return localmodels.PiModelBinding{}
}

func TestApplyLocalModelPiProfileFourStepLoadSwitchUnloadRegression(t *testing.T) {
	stateDir := t.TempDir()
	personalPiDir := filepath.Join(t.TempDir(), ".pi", "agent")
	managedPiDir := localmodels.ManagedPiDir(stateDir)
	localQualified := "localmodels-lib-inkling-2-mini/inkling-2-mini"
	localSpec := localmodels.DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling-2-mini",
		Model:         "inkling-2-mini",
		PiModel:       localQualified,
		Name:          "Inkling 2 Mini",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18100/v1",
		ContextTokens: 65536,
		Efforts:       []string{"none", "low", "medium", "high"},
		DefaultEffort: "medium",
	}
	if _, _, err := localmodels.SyncLocalPiProfile(stateDir, []localmodels.DirectPiModelSpec{localSpec}, localQualified); err != nil {
		t.Fatalf("SyncLocalPiProfile(load): %v", err)
	}

	d := &Daemon{
		localModels:         &issue497PiProfileLibrary{piDir: managedPiDir, model: localQualified},
		localModelsStateDir: stateDir,
		basePiAgentDir:      personalPiDir,
	}

	// Step 1: Run on loaded local model receives managed pi-home.
	localRun := &provider.OperationSpec{
		Provider:    "pi",
		Model:       localQualified,
		Environment: map[string]string{"PI_CODING_AGENT_DIR": personalPiDir},
	}
	d.applyLocalModelPiProfile(localRun)
	if got := localRun.Environment["PI_CODING_AGENT_DIR"]; got != managedPiDir {
		t.Fatalf("step 1 local run PI_CODING_AGENT_DIR = %q, want %q", got, managedPiDir)
	}

	// Step 2: Managed extgw-magpie run stays on managed pi-home.
	gatewayRun := &provider.OperationSpec{
		Provider:    "pi",
		Model:       "extgw-magpie/cursor/grok-4.7@500k",
		Environment: map[string]string{"PI_CODING_AGENT_DIR": managedPiDir},
	}
	d.applyLocalModelPiProfile(gatewayRun)
	if got := gatewayRun.Environment["PI_CODING_AGENT_DIR"]; got != managedPiDir {
		t.Fatalf("step 2 gateway run PI_CODING_AGENT_DIR = %q, want %q", got, managedPiDir)
	}

	// Step 3: Unload local model -> managed models.json has no active local providers.
	if _, _, err := localmodels.SyncLocalPiProfile(stateDir, nil, ""); err != nil {
		t.Fatalf("SyncLocalPiProfile(unload): %v", err)
	}

	// Step 4: Unnamed default Pi run clears unloaded local DefaultModel while keeping managed pi-home pinned.
	afterUnload := &provider.OperationSpec{
		Provider:     "pi",
		Model:        "",
		DefaultModel: localQualified,
		Environment:  map[string]string{"PI_CODING_AGENT_DIR": managedPiDir},
	}
	d.applyLocalModelPiProfile(afterUnload)
	if got := afterUnload.Environment["PI_CODING_AGENT_DIR"]; got != managedPiDir {
		t.Fatalf("step 4 after-unload PI_CODING_AGENT_DIR = %q, want %q", got, managedPiDir)
	}
	if afterUnload.DefaultModel != "" {
		t.Fatalf("step 4 after-unload DefaultModel = %q, want empty", afterUnload.DefaultModel)
	}
}

func TestClassifyAndLogModelNotOffered(t *testing.T) {
	offered := []offeredRuntimeModel{
		{
			ID:                     "localmodels-lib-inkling/inkling",
			AllowedReasoningEffort: []string{"none", "low", "medium"},
		},
	}
	cases := []struct {
		name     string
		offered  []offeredRuntimeModel
		model    string
		thinking string
		want     string
	}{
		{"empty catalog", nil, "magpie/grok", "high", "catalog_empty"},
		{"model missing", offered, "magpie/cursor/grok-4.7@500k", "high", "model_missing"},
		{"thinking unsupported", offered, "localmodels-lib-inkling/inkling", "xhigh", "thinking_unsupported"},
		{"thinking off maps to none", offered, "localmodels-lib-inkling/inkling", "off", "runtime_rejected"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyModelNotOfferedReason("pi", tc.model, tc.thinking, tc.offered); got != tc.want {
				t.Fatalf("classifyModelNotOfferedReason = %q, want %q", got, tc.want)
			}
		})
	}

	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	diagJSON, err := json.Marshal([]map[string]any{{
		"type":   "pi",
		"status": "ready",
		"models": offered,
	}})
	if err != nil {
		t.Fatal(err)
	}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.operationStream = stream
	d.inventoryMu.Lock()
	d.runtimeDiagnostics = diagJSON
	d.inventoryMu.Unlock()

	start := daemonOperationStart("op-497", "agent-1")
	start.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(start)); err != nil {
		t.Fatal(err)
	}
	_, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	d.activeOperations[start.OperationID] = &activeOperation{identity: operationIdentity(start), cancel: cancel}

	d.finishOperation(t.Context(), start, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
		Model:         "magpie/cursor/grok-4.7@500k",
		ThinkingLevel: "high",
	}, provider.Result{
		Status:      "failed",
		Error:       "Model not found: magpie/cursor/grok-4.7@500k",
		FailureCode: "model_not_offered",
	})

	type warnRecord struct {
		Level             string `json:"level"`
		Msg               string `json:"msg"`
		OperationID       string `json:"operation_id"`
		RuntimeType       string `json:"runtime_type"`
		RequestedModel    string `json:"requested_model"`
		RequestedThinking string `json:"requested_thinking"`
		OfferedModels     int    `json:"offered_models"`
		Reason            string `json:"reason"`
	}
	var found *warnRecord
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec warnRecord
		if json.Unmarshal([]byte(line), &rec) == nil && rec.Msg == "runner.model_not_offered" {
			found = &rec
			break
		}
	}
	if found == nil {
		t.Fatalf("expected runner.model_not_offered WARN log, got: %s", buf.String())
	}
	if found.Level != "WARN" || found.OperationID != "op-497" || found.RuntimeType != "pi" ||
		found.RequestedModel != "magpie/cursor/grok-4.7@500k" || found.RequestedThinking != "high" ||
		found.OfferedModels != 1 || found.Reason != "model_missing" {
		t.Fatalf("unexpected runner.model_not_offered log: %+v", *found)
	}
}
