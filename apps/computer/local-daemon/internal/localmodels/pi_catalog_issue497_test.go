package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func writePersonalPiModelsJSON(t *testing.T, home string) string {
	t.Helper()
	piDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	doc := map[string]any{
		"providers": map[string]any{
			"magpie": map[string]any{
				"baseUrl": "https://magpie.example/v1",
				"api":     "openai-completions",
				"apiKey":  "secret-personal-key",
				"models": []map[string]any{
					{
						"id":            "cursor/grok-4.7@500k",
						"name":          "Grok 4.7",
						"reasoning":     true,
						"contextWindow": 500000,
					},
				},
			},
			"sub2api": map[string]any{
				"baseUrl": "https://sub2api.example/v1",
				"api":     "openai-completions",
				"apiKey":  "secret-sub2-key",
				"models": []map[string]any{
					{
						"id":            "gpt-5.4",
						"name":          "GPT 5.4",
						"reasoning":     true,
						"contextWindow": 200000,
					},
				},
			},
		},
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(piDir, "models.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return piDir
}

func TestPiCatalogPreservesPersonalModelsWhenLocalModelLoaded(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	writePersonalPiModelsJSON(t, home)
	baseEnv := map[string]string{"HOME": home}

	localQualified := "localmodels-lib-inkling-2-mini-q3-poly-ud-q3-k-xl/inkling-2-mini-ud-q3_k_xl"
	localSpec := DirectPiModelSpec{
		Provider:      "localmodels-lib-inkling-2-mini-q3-poly-ud-q3-k-xl",
		Model:         "inkling-2-mini-ud-q3_k_xl",
		PiModel:       localQualified,
		Name:          "Inkling 2 Mini (UD-Q3_K_XL)",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18100/v1",
		ContextTokens: 65536,
		Efforts:       []string{"none", "low", "medium", "high"},
		DefaultEffort: "medium",
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{localSpec}, localQualified); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}

	// OverlayEnvironment must not shadow personal ~/.pi/agent in nil or subscription mode.
	overlayEnv := OverlayEnvironment(baseEnv, stateDir)
	if got := overlayEnv["PI_CODING_AGENT_DIR"]; got != "" {
		t.Fatalf("OverlayEnvironment shadowed personal Pi dir with %q", got)
	}

	snap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      "inkling-2-mini-q3-poly:UD-Q3_K_XL",
				Name:    localSpec.Name,
				State:   "loaded",
				PiModel: localQualified,
			},
		},
	}

	catalog := NewPiCatalog(t.TempDir())
	personalModels := []provider.RuntimeModel{
		{ID: "magpie/cursor/grok-4.7@500k", Label: "Grok 4.7", AllowedReasoningEffort: []string{"low", "medium", "high"}, DefaultReasoningEffort: "high", IsDefault: true},
		{ID: "sub2api/gpt-5.4", Label: "GPT 5.4", AllowedReasoningEffort: []string{"low", "medium", "high"}},
	}

	// Non-managed probe (user personal ~/.pi/agent) merges managed loaded local model alongside personal remote models.
	nonManagedMerged := catalog.MergeWithContext(
		[]provider.RuntimeDiagnostic{{Type: "pi", Status: "ready", Models: personalModels}},
		nil,
		snap,
		stateDir,
		baseEnv,
		false,
	)
	ids := modelIDs(nonManagedMerged[0])
	for _, want := range []string{"magpie/cursor/grok-4.7@500k", "sub2api/gpt-5.4", localQualified} {
		if !slices.Contains(ids, want) {
			t.Fatalf("non-managed merged Pi models = %v, missing %q", ids, want)
		}
	}

	// Managed probe in local mode must still keep personal remote models offered (never collapse to 1).
	localOnlyDiag := []provider.RuntimeDiagnostic{{
		Type:   "pi",
		Status: "ready",
		Models: []provider.RuntimeModel{{
			ID:                     localQualified,
			Label:                  localSpec.Name,
			AllowedReasoningEffort: []string{"none", "low", "medium", "high"},
			DefaultReasoningEffort: "medium",
			IsDefault:              true,
		}},
	}}
	managedMerged := catalog.MergeWithContext(
		localOnlyDiag,
		&OverlayState{Mode: "local", Runtime: "pi", RuntimeModel: localQualified},
		snap,
		stateDir,
		baseEnv,
		true,
	)
	managedIDs := modelIDs(managedMerged[0])
	if len(managedIDs) < 3 {
		t.Fatalf("managed local mode collapsed Pi catalog to %v, want >= 3 models", managedIDs)
	}
	for _, want := range []string{localQualified, "magpie/cursor/grok-4.7@500k", "sub2api/gpt-5.4"} {
		if !slices.Contains(managedIDs, want) {
			t.Fatalf("managed local mode Pi models = %v, missing %q", managedIDs, want)
		}
	}

	// Even when personal models.json is absent (OAuth/env-key models), cached lastPersonal keeps them offered.
	emptyHomeEnv := map[string]string{"HOME": t.TempDir()}
	cachedMerged := catalog.MergeWithContext(
		localOnlyDiag,
		&OverlayState{Mode: "local", Runtime: "pi", RuntimeModel: localQualified},
		snap,
		stateDir,
		emptyHomeEnv,
		true,
	)
	cachedIDs := modelIDs(cachedMerged[0])
	if !slices.Contains(cachedIDs, "magpie/cursor/grok-4.7@500k") {
		t.Fatalf("managed local mode lost cached personal OAuth/env model: %v", cachedIDs)
	}
}

func TestHasPersonalPiProfileDetectsNonEmptyAuthJSON(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	piDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(piDir, 0o700); err != nil {
		t.Fatal(err)
	}
	baseEnv := map[string]string{"HOME": home}
	if err := os.WriteFile(filepath.Join(piDir, "auth.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if HasPersonalPiProfile(baseEnv, stateDir) {
		t.Fatal("empty {} auth.json should not mark personal Pi profile present")
	}
	if err := os.WriteFile(filepath.Join(piDir, "auth.json"), []byte(`{"anthropic":{"type":"oauth"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !HasPersonalPiProfile(baseEnv, stateDir) {
		t.Fatal("non-empty auth.json should mark personal Pi profile present")
	}
}

func TestPiCatalogLogsStructuredCatalogWritten(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	catalog := NewPiCatalog(t.TempDir())
	localID := "localmodels-lib-qwen35/qwen35-9b"
	loadedSnap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{ID: "qwen35-9b", Name: "Qwen3.5 9B", State: "loaded", PiModel: localID},
		},
	}
	catalog.Merge(
		[]provider.RuntimeDiagnostic{{
			Type:   "pi",
			Status: "ready",
			Models: []provider.RuntimeModel{{
				ID:                     localID,
				Label:                  "Qwen3.5 9B",
				AllowedReasoningEffort: []string{"none", "low", "medium"},
				DefaultReasoningEffort: "medium",
				ContextWindow:          32768,
				Link:                   "api",
			}},
		}},
		nil,
		loadedSnap,
	)

	// Now remove the local model from the snapshot and confirm removed=[localID] is logged.
	emptySnap := &wire.LocalModelsSnapshot{Available: true}
	catalog.Merge(
		[]provider.RuntimeDiagnostic{{Type: "pi", Status: "ready"}},
		nil,
		emptySnap,
	)

	type logEntry struct {
		Msg     string   `json:"msg"`
		Source  string   `json:"source"`
		Models  int      `json:"models"`
		IDs     []string `json:"ids"`
		Removed []string `json:"removed"`
	}
	var entries []logEntry
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry logEntry
		if err := json.Unmarshal([]byte(line), &entry); err == nil && entry.Msg == "local_models.catalog_written" {
			entries = append(entries, entry)
		}
	}
	if len(entries) < 2 {
		t.Fatalf("expected 2 local_models.catalog_written logs, got %d (%s)", len(entries), buf.String())
	}
	if entries[0].Source != "pi" || entries[0].Models != 1 || !slices.Equal(entries[0].IDs, []string{localID}) || len(entries[0].Removed) != 0 {
		t.Fatalf("first catalog_written = %+v", entries[0])
	}
	if entries[1].Source != "pi" || entries[1].Models != 0 || len(entries[1].IDs) != 0 || !slices.Equal(entries[1].Removed, []string{localID}) {
		t.Fatalf("second catalog_written = %+v", entries[1])
	}
}

type stubUnloadableBackend struct {
	mu       sync.Mutex
	loaded   bool
	modelID  string
	piModel  string
	spec     DirectPiModelSpec
	unloaded int
}

func (b *stubUnloadableBackend) Name() string { return "omlx" }
func (b *stubUnloadableBackend) Healthy(context.Context) bool {
	return true
}
func (b *stubUnloadableBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *stubUnloadableBackend) Close(context.Context) error                   { return nil }
func (b *stubUnloadableBackend) HandlesModel(model wire.LocalModel) bool {
	return model.ID == b.modelID
}
func (b *stubUnloadableBackend) UnloadModel(context.Context, string) error {
	b.mu.Lock()
	b.loaded = false
	b.unloaded++
	b.mu.Unlock()
	return nil
}
func (b *stubUnloadableBackend) Snapshot(context.Context, time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	loaded := b.loaded
	b.mu.Unlock()
	state := "downloaded"
	var specs []DirectPiModelSpec
	var endpoint *wire.LocalModelEndpoint
	if loaded {
		state = "loaded"
		endpoint = &wire.LocalModelEndpoint{BaseURL: b.spec.BaseURL}
		specs = []DirectPiModelSpec{b.spec}
	}
	return wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID:       b.modelID,
			Name:     b.spec.Name,
			State:    state,
			Engine:   "omlx",
			PiModel:  b.piModel,
			Endpoint: endpoint,
		}},
	}, specs, nil
}

func TestLibraryUnloadFiresOnModelUnloadedAndClearsManagedPiProvider(t *testing.T) {
	stateDir := t.TempDir()
	backend := &stubUnloadableBackend{
		loaded:  true,
		modelID: "Qwen3.5-9B-MLX-4bit",
		piModel: "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
		spec: DirectPiModelSpec{
			Provider:      "localmodels-lib-omlx-qwen35",
			Model:         "Qwen3.5-9B-MLX-4bit",
			PiModel:       "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
			Name:          "Qwen3.5 9B",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18100/v1",
			ContextTokens: 32768,
		},
	}

	var mu sync.Mutex
	var unloadedIDs []string
	lib := New(Options{
		StateDirectory: stateDir,
		Backends:       []LocalModelBackend{backend},
		OnModelUnloaded: func(modelID string) {
			mu.Lock()
			unloadedIDs = append(unloadedIDs, modelID)
			mu.Unlock()
		},
	})
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	if !ManagedPiHasModel(stateDir, backend.piModel) {
		t.Fatalf("expected managed Pi profile to contain %q before unload", backend.piModel)
	}

	refusal, answered := lib.Act(context.Background(), Action{
		Name:  ActionUnload,
		Model: backend.modelID,
	}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("Act(unload) answered=%v refused=%+v", answered, refusal)
	}

	mu.Lock()
	gotUnloaded := slices.Clone(unloadedIDs)
	mu.Unlock()
	if !slices.Equal(gotUnloaded, []string{backend.modelID}) {
		t.Fatalf("OnModelUnloaded received %v, want [%s]", gotUnloaded, backend.modelID)
	}
	if ManagedPiHasModel(stateDir, backend.piModel) {
		t.Fatalf("expected managed Pi profile to remove %q immediately on unload", backend.piModel)
	}
}

func TestModelSourceApplyLocalPreservesUserPiProvidersFromHome(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	writePersonalPiModelsJSON(t, home)

	backend := &stubUnloadableBackend{
		loaded:  true,
		modelID: "Qwen3.5-9B-MLX-4bit",
		piModel: "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
		spec: DirectPiModelSpec{
			Provider:      "localmodels-lib-omlx-qwen35",
			Model:         "Qwen3.5-9B-MLX-4bit",
			PiModel:       "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
			Name:          "Qwen3.5 9B",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18100/v1",
			ContextTokens: 32768,
		},
	}
	lib := New(Options{
		StateDirectory: stateDir,
		Environment:    map[string]string{"HOME": home},
		Backends:       []LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)

	source := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		Library:        lib,
		Environment:    map[string]string{"HOME": home},
	})
	t.Cleanup(source.Close)

	if _, err := source.Apply(context.Background(), ModelSourceApply{
		Mode:         "local",
		LocalModelID: backend.modelID,
	}); err != nil {
		t.Fatalf("ModelSource.Apply(local) = %v", err)
	}
	if !ManagedPiHasModel(stateDir, backend.piModel) {
		t.Fatalf("expected local model %q in managed pi-home after Apply(local)", backend.piModel)
	}
	if !ManagedPiHasModel(stateDir, "magpie/cursor/grok-4.7@500k") {
		t.Fatal("expected personal ~/.pi/agent/models.json provider to survive ModelSource.Apply(local)")
	}
}

func TestResetStateAfterStopPreservesUserPiProvidersAndFiresOnModelUnloaded(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	writePersonalPiModelsJSON(t, home)

	backend := &stubUnloadableBackend{
		loaded:  true,
		modelID: "Qwen3.5-9B-MLX-4bit",
		piModel: "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
		spec: DirectPiModelSpec{
			Provider:      "localmodels-lib-omlx-qwen35",
			Model:         "Qwen3.5-9B-MLX-4bit",
			PiModel:       "localmodels-lib-omlx-qwen35/Qwen3.5-9B-MLX-4bit",
			Name:          "Qwen3.5 9B",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:18100/v1",
			ContextTokens: 32768,
		},
	}
	var mu sync.Mutex
	var unloadedIDs []string
	lib := New(Options{
		StateDirectory: stateDir,
		Environment:    map[string]string{"HOME": home},
		Backends:       []LocalModelBackend{backend},
		OnModelUnloaded: func(modelID string) {
			mu.Lock()
			unloadedIDs = append(unloadedIDs, modelID)
			mu.Unlock()
		},
	})
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	if !ManagedPiHasModel(stateDir, backend.piModel) || !ManagedPiHasModel(stateDir, "magpie/cursor/grok-4.7@500k") {
		t.Fatal("expected both local and personal providers in managed pi-home before stop")
	}

	lib.resetStateAfterStop(stateDir)

	mu.Lock()
	gotUnloaded := slices.Clone(unloadedIDs)
	mu.Unlock()
	if !slices.Equal(gotUnloaded, []string{backend.modelID}) {
		t.Fatalf("resetStateAfterStop OnModelUnloaded = %v, want [%s]", gotUnloaded, backend.modelID)
	}
	if ManagedPiHasModel(stateDir, backend.piModel) {
		t.Fatalf("expected unloaded local model %q removed after resetStateAfterStop", backend.piModel)
	}
	if !ManagedPiHasModel(stateDir, "magpie/cursor/grok-4.7@500k") {
		t.Fatal("expected personal ~/.pi/agent/models.json provider preserved after resetStateAfterStop")
	}
}
