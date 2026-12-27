package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func modelsDirOf(fake *fakeTool) string {
	return filepath.Join(fake.tool.BaseDirectory, "models")
}

func writeModelFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func storageEntryWithFiles(t *testing.T, fake *fakeTool, files []map[string]any) map[string]any {
	t.Helper()
	entry := model(storageTestModel, "idle")
	entry["storage"] = map[string]any{
		"dir": modelsDirOf(fake), "primary_path": files[0]["path"],
		"dedicated_dir": false, "disk_bytes": 11, "files_present": true,
		"files": files,
	}
	return entry
}

func TestTrashDeleteRefusesDeployOnlyWithoutWeightOwnership(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	deployDir := filepath.Join(fake.tool.StateDirectory, "deployments", "qwen3")
	writeModelFile(t, filepath.Join(deployDir, "api-key"), "secret")
	recordDir := filepath.Join(fake.tool.StateDirectory, "library", "models")
	if err := os.MkdirAll(recordDir, 0o700); err != nil {
		t.Fatal(err)
	}
	record := map[string]any{
		"id":   storageTestModel,
		"plan": map[string]any{"service": map[string]any{"deploy_dir": deployDir}},
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recordDir, "qwen3.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	fake.write("status.json", status(model(storageTestModel, "idle")))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown (deploy-only must fail closed)", err)
	}
	if _, err := os.Stat(filepath.Join(deployDir, "api-key")); err != nil {
		t.Fatalf("deploy dir must be untouched: %v", err)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove ") {
			t.Fatalf("permanent remove must not run: %q", call)
		}
	}
}

func TestTrashDeleteRefusesTruncatedInventory(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	weights := filepath.Join(modelsDirOf(fake), "model.gguf")
	writeModelFile(t, weights, "weights")
	files := make([]map[string]any, 0, 256)
	for range 256 {
		files = append(files, map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true})
	}
	fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for truncated-risk inventory", err)
	}
	if _, err := os.Stat(weights); err != nil {
		t.Fatalf("weights must be untouched: %v", err)
	}
}

func TestTrashDeleteRefusesSharedOrMissingWeightFiles(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files func(t *testing.T, fake *fakeTool) []map[string]any
	}{
		{
			name: "shared present file",
			files: func(t *testing.T, fake *fakeTool) []map[string]any {
				a := filepath.Join(modelsDirOf(fake), "a.gguf")
				b := filepath.Join(modelsDirOf(fake), "shared.bin")
				writeModelFile(t, a, "aaaa")
				writeModelFile(t, b, "bbbb")
				return []map[string]any{
					{"path": a, "role": "weights", "size_bytes": 4, "present": true},
					{"path": b, "role": "other", "size_bytes": 4, "present": true, "shared": true},
				}
			},
		},
		{
			name: "listed file missing on disk",
			files: func(t *testing.T, fake *fakeTool) []map[string]any {
				missing := filepath.Join(modelsDirOf(fake), "gone.gguf")
				return []map[string]any{
					{"path": missing, "role": "weights", "size_bytes": 4, "present": true},
				}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			trashHomeForTest(t)
			fake := newFakeTool(t)
			files := tc.files(t, fake)
			fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
			library := newLibrary(t, fake, &recorder{}, time.Second)
			library.Refresh(context.Background())
			if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
				t.Fatalf("err = %v, want ErrModelStorageUnknown", err)
			}
			for _, f := range files {
				if _, err := os.Stat(f["path"].(string)); err == nil {
					if _, serr := os.Stat(f["path"].(string)); serr != nil {
						t.Fatalf("stat: %v", serr)
					}
				}
			}
		})
	}
}

func TestTrashDeleteNonDedicatedMovesExclusiveFilesWithoutPermanentRemove(t *testing.T) {
	// Calls helper with t.Setenv; keep non-parallel.
	if runtime.GOOS == "windows" {
		t.Skip("POSIX Trash layout test")
	}
	home := trashHomeForTest(t)
	fake := newFakeTool(t)
	pathA := filepath.Join(modelsDirOf(fake), "model-a.gguf")
	pathB := filepath.Join(modelsDirOf(fake), "model-b.bin")
	writeModelFile(t, pathA, "weights-a")
	writeModelFile(t, pathB, "weights-b!")
	files := []map[string]any{
		{"path": pathA, "role": "weights", "size_bytes": 9, "present": true},
		{"path": pathB, "role": "other", "size_bytes": 10, "present": true},
	}
	fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
	if err != nil {
		t.Fatalf("TrashDeleteModel: %v", err)
	}
	if !result.Trashed || result.Permanent {
		t.Fatalf("result = %+v, want trashed non-permanent", result)
	}
	if result.FreedBytes != 0 {
		t.Fatalf("freed_bytes = %d, want 0 for Trash (space frees when Trash is emptied)", result.FreedBytes)
	}
	for _, p := range []string{pathA, pathB} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s still present after trash (err=%v)", p, err)
		}
	}
	trashFiles := filepath.Join(home, ".Trash")
	if runtime.GOOS != "darwin" {
		trashFiles = filepath.Join(home, ".local", "share", "Trash", "files")
	}
	entries, err := os.ReadDir(trashFiles)
	if err != nil || len(entries) < 2 {
		t.Fatalf("Trash entries = %v, err=%v, want both weight files", entries, err)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove ") {
			t.Fatalf("general permanent remove must never run after trashing: %q", call)
		}
	}
}

func TestModelStorageSnapshotCountsOnlyPresentPhysicalFiles(t *testing.T) {
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	absent := model("llama-8b:Q4_K_M", "absent")
	fake.write("status.json", status(entry, absent))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	handler := NewModelStorageHTTPHandler(ModelStorageOptions{Library: library})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/storage", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET storage = %d %s", rec.Code, rec.Body.String())
	}
	// storageModelEntry writes a 7-byte weights file; the absent model must
	// contribute 0 rather than its download estimate.
	if !strings.Contains(rec.Body.String(), `"total_bytes":7`) {
		t.Fatalf("total_bytes must reflect present physical files only: %s", rec.Body.String())
	}
}
