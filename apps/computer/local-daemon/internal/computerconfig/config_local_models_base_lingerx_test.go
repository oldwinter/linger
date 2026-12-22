package computerconfig

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestUpdateLocalModelsBaseDirectoryPreservesOtherFields(t *testing.T) {
	root := t.TempDir()
	python := filepath.Join(root, "kit", "python3")
	module := filepath.Join(root, "kit")
	stateDir := filepath.Join(root, "state")
	oldBase := filepath.Join(root, "models")
	configPath, env := writeLocalModelsConfigFixture(t, fmt.Sprintf(
		`,"preferred_runtime":"pi","local_models":{"python":%q,"module_directory":%q,"state_directory":%q,"base_directory":%q,"update_channel":"beta"}`,
		python, module, stateDir, oldBase))

	newBase := filepath.Join(root, "external", "models-base")
	if err := UpdateLocalModelsBaseDirectory(configPath, newBase); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(configPath, env)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.LocalModels == nil || loaded.LocalModels.BaseDirectory != newBase {
		t.Fatalf("base_directory = %+v, want %q", loaded.LocalModels, newBase)
	}
	if loaded.LocalModels.Python != python || loaded.LocalModels.ModuleDirectory != module ||
		loaded.LocalModels.StateDirectory != stateDir {
		t.Fatalf("other local_models fields changed: %+v", loaded.LocalModels)
	}
	if loaded.PreferredRuntime != "pi" {
		t.Fatalf("unrelated field changed: preferred_runtime=%q", loaded.PreferredRuntime)
	}
	// Idempotent second write.
	if err := UpdateLocalModelsBaseDirectory(configPath, newBase); err != nil {
		t.Fatal(err)
	}
	if err := UpdateLocalModelsBaseDirectory(configPath, "relative/base"); err == nil {
		t.Fatal("expected error for relative base_directory")
	}
}
