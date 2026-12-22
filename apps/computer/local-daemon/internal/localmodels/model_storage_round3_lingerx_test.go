package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestTrashDeleteRefusesWrongPrimaryWeight(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	primary := filepath.Join(modelsDirOf(fake), "primary.bin")
	other := filepath.Join(modelsDirOf(fake), "other.gguf")
	writeModelFile(t, primary, "primary")
	writeModelFile(t, other, "weights!")
	entry := model(storageTestModel, "idle")
	entry["storage"] = map[string]any{
		"dir": modelsDirOf(fake), "primary_path": primary,
		"dedicated_dir": false, "disk_bytes": 17, "files_present": true,
		"files": []any{
			map[string]any{"path": primary, "role": "other", "size_bytes": 7, "present": true},
			map[string]any{"path": other, "role": "weights", "size_bytes": 8, "present": true},
		},
	}
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for wrong primary weight", err)
	}
	for _, p := range []string{primary, other} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("%s must be untouched: %v", p, err)
		}
	}
}

func TestTrashDeleteRefusesMissingDedicatedPrimary(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	entry["storage"].(map[string]any)["primary_path"] = filepath.Join(modelsDirOf(fake), "qwen3-4b-q4-k-m", "missing.gguf")
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for missing dedicated primary", err)
	}
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	if _, err := os.Stat(filepath.Join(dir, "model.gguf")); err != nil {
		t.Fatalf("dedicated weights must be untouched: %v", err)
	}
}

func TestRestoreIsolatedNoReplacePreservesCollision(t *testing.T) {
	root := t.TempDir()
	orig := filepath.Join(root, "model.bin")
	isolated := filepath.Join(root, ".linger-relocate-isolate-test")
	if err := os.WriteFile(orig, []byte("brand-new"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(isolated, []byte("isolated-old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := restoreIsolatedNoReplace(isolated, orig); err == nil {
		t.Fatal("restore onto existing orig must fail, never overwrite")
	}
	if body, _ := os.ReadFile(orig); string(body) != "brand-new" {
		t.Fatalf("orig must be preserved, got %q", body)
	}
	if body, _ := os.ReadFile(isolated); string(body) != "isolated-old" {
		t.Fatalf("isolated file must stay intact at its path, got %q", body)
	}
	// Free orig: restore succeeds and the isolated name disappears.
	if err := os.Remove(orig); err != nil {
		t.Fatal(err)
	}
	if err := restoreIsolatedNoReplace(isolated, orig); err != nil {
		t.Fatalf("restore onto free orig: %v", err)
	}
	if body, _ := os.ReadFile(orig); string(body) != "isolated-old" {
		t.Fatalf("restored content = %q", body)
	}
	if _, err := os.Stat(isolated); !os.IsNotExist(err) {
		t.Fatalf("isolated name must be gone after restore (err=%v)", err)
	}
}

func TestPermanentDeleteDoesNotCreditHardLinkedBytes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX hard link test")
	}
	fake := newFakeTool(t)
	weights := filepath.Join(modelsDirOf(fake), "model.gguf")
	writeModelFile(t, weights, "12345678")
	alias := filepath.Join(modelsDirOf(fake), "alias.gguf")
	if err := os.Link(weights, alias); err != nil {
		t.Fatal(err)
	}
	files := []map[string]any{
		{"path": weights, "role": "weights", "size_bytes": 8, "present": true},
	}
	fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	fake.script("remove", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(storageTestModel)}},
		StatusAfter: statusAfterAbsent(),
	})
	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, true)
	if err != nil {
		t.Fatalf("permanent delete: %v", err)
	}
	if result.FreedBytes != 0 {
		t.Fatalf("freed_bytes = %d, want 0 when a retained hard link keeps the bytes", result.FreedBytes)
	}
}

func TestTrashDeleteSurfacesPendingForUnreadableJSONRecord(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows Trash fails closed before prune; POSIX layout test")
	}
	for _, tc := range []struct {
		name        string
		brokenJSON  bool
		wantWarning string
	}{
		{name: "control without broken JSON", brokenJSON: false, wantWarning: ""},
		{name: "broken JSON surfaces pending", brokenJSON: true, wantWarning: "files_moved_record_cleanup_pending"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			trashHomeForTest(t)
			fake := newFakeTool(t)
			pathA := filepath.Join(modelsDirOf(fake), "model-a.gguf")
			writeModelFile(t, pathA, "weights-a")
			files := []map[string]any{
				{"path": pathA, "role": "weights", "size_bytes": 9, "present": true},
			}
			fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
			recordDir := filepath.Join(fake.tool.StateDirectory, "library", "models")
			if err := os.MkdirAll(recordDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if tc.brokenJSON {
				if err := os.WriteFile(filepath.Join(recordDir, "broken.json"), []byte("{not json"), 0o600); err != nil {
					t.Fatal(err)
				}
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
			library.Refresh(context.Background())
			// Post-delete refresh must report the model absent (real
			// deletion outcome), so any warning can only come from prune.
			fake.write("status.json", json.RawMessage(statusAfterAbsent()))
			result, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
			if err != nil {
				t.Fatalf("TrashDeleteModel: %v", err)
			}
			if !result.Trashed {
				t.Fatalf("result = %+v, want trashed", result)
			}
			if result.Warning != tc.wantWarning {
				t.Fatalf("warning = %q, want %q", result.Warning, tc.wantWarning)
			}
			snap := library.Snapshot()
			if snap == nil || !snap.Available {
				t.Fatalf("post-delete snapshot must be Available=true, got %+v", snap)
			}
			for _, row := range snap.Models {
				if row.ID == storageTestModel && row.State != "absent" {
					t.Fatalf("deleted model must be absent after refresh, got state %q", row.State)
				}
			}
			rawIndex, err := os.ReadFile(filepath.Join(fake.tool.StateDirectory, "runtime-index.json"))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawIndex), storageTestModel) {
				t.Fatalf("runtime index must be cleared of the model: %s", rawIndex)
			}
			if _, err := os.Stat(pathA); !os.IsNotExist(err) {
				t.Fatalf("weights must be in Trash (err=%v)", err)
			}
		})
	}
}
