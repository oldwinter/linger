package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func malformedDedicatedEntry(t *testing.T, fake *fakeTool) (map[string]any, string, string) {
	t.Helper()
	entry := storageModelEntry(t, fake, "idle", true)
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	weights := filepath.Join(dir, "model.gguf")
	unrelated := filepath.Join(dir, "part-2.bin")
	writeModelFile(t, unrelated, "unrelated")
	entry["storage"].(map[string]any)["files"] = []any{
		map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true},
		map[string]any{"path": unrelated + " ", "role": "weights", "size_bytes": 9, "present": true},
	}
	return entry, weights, unrelated
}

func TestTrashDeleteDuplicateCleanEntryDoesNotClearMalformed(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	malformed, weights, unrelated := malformedDedicatedEntry(t, fake)
	clean := storageModelEntry(t, fake, "idle", true)
	fake.write("status.json", status(malformed, clean))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	snap := library.Snapshot()
	if snap == nil {
		t.Fatal("snapshot is nil")
	}
	rows := 0
	for _, row := range snap.Models {
		if row.ID == storageTestModel {
			rows++
			if row.Storage != nil {
				t.Fatalf("first (malformed) entry must win with nil storage, got %+v", row.Storage)
			}
		}
	}
	if rows != 1 {
		t.Fatalf("duplicate model rows in snapshot = %d, want 1", rows)
	}
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown (HTTP 409 fail-closed)", err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatalf("unrelated file must be preserved: %v", err)
	}
	if _, err := os.Stat(weights); err != nil {
		t.Fatalf("primary weights must be preserved: %v", err)
	}
}

func TestTrashDeleteMalformedSurvivesSeparateCleanParse(t *testing.T) {
	// Calls helper with t.Setenv; must remain non-parallel.
	trashHomeForTest(t)
	fake := newFakeTool(t)
	malformed, weights, unrelated := malformedDedicatedEntry(t, fake)
	fake.write("status.json", status(malformed))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	// A separate library parses a clean snapshot for the same model ID;
	// with stateless nil-storage this cannot clear the first library.
	otherFake := newFakeTool(t)
	otherClean := storageModelEntry(t, otherFake, "idle", true)
	otherFake.write("status.json", status(otherClean))
	otherLibrary := newLibrary(t, otherFake, &recorder{}, time.Second)
	otherLibrary.Refresh(context.Background())

	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown (HTTP 409 fail-closed)", err)
	}
	if _, err := os.Stat(unrelated); err != nil {
		t.Fatalf("unrelated file must be preserved: %v", err)
	}
	if _, err := os.Stat(weights); err != nil {
		t.Fatalf("primary weights must be preserved: %v", err)
	}
}
