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

const storageTestModel = "qwen3-4b:Q4_K_M"

func statusAfterAbsent() []byte {
	encoded, _ := json.Marshal(status(model(storageTestModel, "absent")))
	return encoded
}

func storageModelEntry(t *testing.T, fake *fakeTool, state string, withStorage bool) map[string]any {
	t.Helper()
	entry := model(storageTestModel, state)
	if withStorage {
		dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		weights := filepath.Join(dir, "model.gguf")
		if err := os.WriteFile(weights, []byte("weights"), 0o600); err != nil {
			t.Fatal(err)
		}
		entry["storage"] = map[string]any{
			"dir": dir, "primary_path": weights, "dedicated_dir": true,
			"disk_bytes": 4, "files_present": true,
			"files": []any{map[string]any{"path": weights, "role": "weights", "size_bytes": 4, "present": true}},
		}
	}
	return entry
}

func trashHomeForTest(t *testing.T) string {
	t.Helper()
	home := filepath.Join(t.TempDir(), "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	return home
}

func TestTrashDeleteMovesDedicatedDirToOSTrashAndReconciles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX Trash layout test")
	}
	home := trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	fake.write("status.json", status(entry))
	record := &recorder{}
	library := newLibrary(t, fake, record, time.Second)
	library.Refresh(context.Background())

	fake.script("remove", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(storageTestModel)}},
		StatusAfter: statusAfterAbsent(),
	})
	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
	if err != nil {
		t.Fatalf("TrashDeleteModel: %v", err)
	}
	if !result.Trashed || result.Permanent {
		t.Fatalf("result = %+v, want trashed non-permanent", result)
	}
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("model dir still present after trash (stat err=%v)", err)
	}
	trashFiles := filepath.Join(home, ".Trash")
	if runtime.GOOS != "darwin" {
		trashFiles = filepath.Join(home, ".local", "share", "Trash", "files")
	}
	entries, err := os.ReadDir(trashFiles)
	if err != nil || len(entries) == 0 {
		t.Fatalf("Trash entries = %v, err=%v", entries, err)
	}
	// Restore from Trash must work cleanly.
	restored := filepath.Join(trashFiles, entries[0].Name())
	if err := RestoreFromTrashBestEffort(restored, dir); err != nil {
		t.Fatalf("restore from Trash: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "model.gguf")); err != nil {
		t.Fatalf("restored model file missing: %v", err)
	}
}

func TestTrashDeleteRefusesBusyModelAndLeavesFiles(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "loaded", true)
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageBusy) {
		t.Fatalf("err = %v, want ErrModelStorageBusy", err)
	}
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("busy model dir must be untouched: %v", err)
	}
}

func TestTrashDeleteFailsClosedWhenStorageUnknown(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	fake.write("status.json", status(model(storageTestModel, "idle")))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown (fail closed)", err)
	}
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove ") {
			t.Fatalf("remove must not run when Trash cannot proceed: %q", call)
		}
	}
}

func TestTrashDeletePermanentUsesAuthoritativeRemove(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(storageTestModel, "idle")))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	fake.script("remove", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(storageTestModel)}},
		StatusAfter: statusAfterAbsent(),
	})
	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, true)
	if err != nil {
		t.Fatalf("permanent TrashDeleteModel: %v", err)
	}
	if result.Trashed || !result.Permanent {
		t.Fatalf("result = %+v, want permanent non-trashed", result)
	}
	found := false
	for _, call := range fake.calls() {
		if strings.HasPrefix(call, "remove "+storageTestModel) {
			found = true
		}
	}
	if !found {
		t.Fatalf("authoritative remove call missing from %q", fake.calls())
	}
}

func TestModelStorageHTTPBusyAndStorageEndpoints(t *testing.T) {
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "loaded", true)
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	handler := NewModelStorageHTTPHandler(ModelStorageOptions{Library: library})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/storage", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"busy":true`) {
		t.Fatalf("GET storage = %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(strings.ReplaceAll(rec.Body.String(), `\\`, `\`), filepath.Join("models", "models")) {
		t.Fatalf("GET storage models_dir = %s", rec.Body.String())
	}

	body := strings.NewReader(`{"model_id":"` + storageTestModel + `","permanent":false}`)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/trash-delete", body))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "MODEL_BUSY") {
		t.Fatalf("POST trash-delete busy = %d %s", rec.Code, rec.Body.String())
	}
}

func TestMoveToOSTrashRejectsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink test")
	}
	trashHomeForTest(t)
	root := t.TempDir()
	target := filepath.Join(root, "real.txt")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link.txt")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := MoveToOSTrash(context.Background(), link); !errors.Is(err, ErrTrashInvalidPath) {
		t.Fatalf("err = %v, want ErrTrashInvalidPath", err)
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("symlink target must be untouched: %v", err)
	}
}
