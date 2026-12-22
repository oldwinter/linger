package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestTrashDeleteRefusesMissingSecondShardInDedicatedDir(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	weights := filepath.Join(dir, "model.gguf")
	// Second shard listed present=true but absent on disk.
	entry["storage"].(map[string]any)["files"] = []any{
		map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true},
		map[string]any{"path": filepath.Join(dir, "shard-00002.bin"), "role": "weights", "size_bytes": 5, "present": true},
	}
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for missing present shard", err)
	}
	if _, err := os.Stat(weights); err != nil {
		t.Fatalf("primary weights must be untouched: %v", err)
	}
}

func TestTrashDeleteIgnoresUnprovenDeployDirPointingAtModelsFolder(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX Trash layout test")
	}
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	modelsDir := modelsDirOf(fake)
	foreign := filepath.Join(modelsDir, "other-model", "weights.gguf")
	writeModelFile(t, foreign, "other model weights")
	recordDir := filepath.Join(fake.tool.StateDirectory, "library", "models")
	if err := os.MkdirAll(recordDir, 0o700); err != nil {
		t.Fatal(err)
	}
	record := map[string]any{
		"id":   storageTestModel,
		"plan": map[string]any{"service": map[string]any{"deploy_dir": modelsDir}},
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recordDir, "qwen3.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
	if err != nil {
		t.Fatalf("TrashDeleteModel: %v", err)
	}
	if !result.Trashed {
		t.Fatalf("result = %+v, want trashed dedicated dir only", result)
	}
	if _, err := os.Stat(modelsDir); err != nil {
		t.Fatalf("models folder must remain: %v", err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("another model's files must never move via deploy_dir: %v", err)
	}
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("dedicated dir must be trashed (err=%v)", err)
	}
}

func TestVerifiedFreedBytesCreditsOnlyLastLink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX hard link test")
	}
	root := t.TempDir()
	linked := filepath.Join(root, "linked.gguf")
	alias := filepath.Join(root, "alias.gguf")
	solo := filepath.Join(root, "solo.gguf")
	writeModelFile(t, linked, "12345678")
	if err := os.Link(linked, alias); err != nil {
		t.Fatal(err)
	}
	writeModelFile(t, solo, "abcd")
	storage := &wire.LocalModelStorage{Files: []wire.LocalModelStorageFile{
		{Path: linked, Present: true, Role: "weights"},
		{Path: solo, Present: true, Role: "weights"},
	}}
	candidates := permanentFreedCandidates(storage)
	if len(candidates) != 2 {
		t.Fatalf("candidates = %v, want 2", candidates)
	}
	// Simulate the authoritative delete unlinking both model paths; the
	// retained alias keeps the linked bytes alive.
	if err := os.Remove(linked); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(solo); err != nil {
		t.Fatal(err)
	}
	if got := verifiedFreedBytes(candidates); got != 4 {
		t.Fatalf("verified freed = %d, want 4 (only the nlink==1 file)", got)
	}
	if _, err := os.Stat(alias); err != nil {
		t.Fatalf("retained alias must still exist: %v", err)
	}
}

func TestPruneModelDiskRecordsAggregatesUnreadableJSON(t *testing.T) {
	fake := newFakeTool(t)
	recordDir := filepath.Join(fake.tool.StateDirectory, "library", "models")
	if err := os.MkdirAll(recordDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recordDir, "broken.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	indexDoc := map[string]any{
		"schema": "localmodels.runtime-index/v1",
		"models": []any{map[string]any{"id": storageTestModel}},
	}
	encoded, err := json.Marshal(indexDoc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fake.tool.StateDirectory, "runtime-index.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	library := newLibrary(t, fake, &recorder{}, time.Second)
	if err := library.pruneModelDiskRecords(storageTestModel); err == nil {
		t.Fatal("prune must error when a per-model JSON record is unreadable, even though the v1 index pruned cleanly")
	}
}
