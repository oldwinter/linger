package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestPresetIdentitySharedServedName(t *testing.T) {
	const shared = "synth"
	spec := DirectPiModelSpec{
		Provider: "localmodels-lib-synth-q4", Model: shared, ModelID: "synth:q4",
		PiModel: "localmodels-lib-synth-q4/synth", Name: "Synth Q4", API: "openai-completions",
		BaseURL: "http://127.0.0.1:18080/v1", ContextTokens: 32768, Engine: "llama.cpp",
	}
	for _, frozen := range []bool{false, true} {
		state := t.TempDir()
		lib := &Library{stateDirectory: state, specs: []DirectPiModelSpec{spec}, current: &wire.LocalModelsSnapshot{
			Available: true, Models: []wire.LocalModel{
				{ID: shared, PiModel: "localmodels-lib-synth/synth", Engine: "llama.cpp", State: "loaded"},
				{ID: spec.ModelID, PiModel: spec.PiModel, Engine: spec.Engine, State: "loaded"},
			},
		}}
		preset := ModelPreset{ContextLength: presetUint64Ptr(4096), Temperature: presetFloat64Ptr(0), MaxTokens: presetUint64Ptr(1234)}
		if frozen {
			lib.FreezeLoadedPreset(shared, &preset)
		} else if _, _, err := lib.PresetStore().Set(shared, preset, ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 32768, shared)); err != nil {
			t.Fatal(err)
		}
		if own, found := lib.PresetForRuntimeModel("localmodels-lib-synth/synth"); !found || own.Temperature == nil || *own.Temperature != 0 {
			t.Fatalf("frozen=%t: lost the original model's explicit zero temperature", frozen)
		}
		if _, found := lib.PresetForRuntimeModel(spec.PiModel); found {
			t.Errorf("frozen=%t: runtime inherited a sibling preset", frozen)
		}
		piDir, _, err := syncLocalPiProfileWithActivePresets(state, t.TempDir(), lib.specs, spec.PiModel, lib.SnapshotLoadedPresets())
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		var doc piModelsFile
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		models := doc.Providers[spec.Provider].Models
		if len(models) != 1 {
			t.Fatalf("expected one Pi model, got %d", len(models))
		}
		got := models[0]
		if got.ContextWindow != spec.ContextTokens || got.MaxTokens == 1234 {
			t.Errorf("frozen=%t: Pi inherited a sibling preset: ctx=%d max=%d", frozen, got.ContextWindow, got.MaxTokens)
		}
	}
}

func TestPresetIdentityLegacyAndFrozenDefaults(t *testing.T) {
	spec := DirectPiModelSpec{Model: "synth", PiModel: "localmodels-lib-synth-q4/synth"}
	lib := &Library{specs: []DirectPiModelSpec{spec}}
	legacy := ModelPreset{MaxTokens: presetUint64Ptr(1234)}
	lib.FreezeLoadedPreset(spec.Model, &legacy)
	if got, ok := lib.PresetForRuntimeModel(legacyLocalPiPrefix + spec.PiModel); !ok || got.MaxTokens == nil || *got.MaxTokens != 1234 {
		t.Fatal("a legacy spec without a catalog ID must still resolve by served name")
	}

	spec.ModelID = "synth:q4"
	lib.specs = []DirectPiModelSpec{spec}
	if _, ok := lib.PresetForRuntimeModel(spec.PiModel); ok {
		t.Fatal("a known spec ID must isolate presets before the first snapshot")
	}
	lib.FreezeLoadedPreset(spec.ModelID, nil)
	if p, tracked := lookupPresetForSpec(lib.SnapshotLoadedPresets(), spec); !tracked || p != nil {
		t.Fatal("an explicit defaults freeze must suppress pending edits")
	}
}

func TestPresetIdentityAmbiguousSibling(t *testing.T) {
	lib := &Library{ambiguousModelIDs: map[string]bool{"synth": true}}
	specs := lib.annotateSpecOwnership([]DirectPiModelSpec{
		{ModelID: "synth:q4", Model: "synth", Engine: "llama.cpp"},
		{ModelID: "synth", Model: "other", Engine: "llama.cpp"},
		{Model: "synth", Engine: "llama.cpp"},
	})
	if !isSpecManagedForPresets(specs[0]) {
		t.Error("a distinct catalog ID must not inherit another model's ambiguity")
	}
	if isSpecManagedForPresets(specs[1]) || isSpecManagedForPresets(specs[2]) {
		t.Error("ambiguous catalog IDs and ambiguous legacy aliases must stay read-only")
	}
}
