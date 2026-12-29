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

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestTrashDeleteRefusesDedicatedDirWithSharedWeights(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	dir := filepath.Join(modelsDirOf(fake), "qwen3-4b-q4-k-m")
	weights := filepath.Join(dir, "model.gguf")
	writeModelFile(t, weights, "weights")
	entry := model(storageTestModel, "idle")
	entry["storage"] = map[string]any{
		"dir": dir, "primary_path": weights, "dedicated_dir": true,
		"disk_bytes": 7, "files_present": true,
		"files": []any{
			map[string]any{"path": weights, "role": "weights", "size_bytes": 7, "present": true, "shared": true},
		},
	}
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for shared dedicated weights", err)
	}
	if _, err := os.Stat(weights); err != nil {
		t.Fatalf("shared weights must be untouched: %v", err)
	}
}

func TestTrashDeleteRefusesDedicatedDirWithForeignFile(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	dir := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m")
	writeModelFile(t, filepath.Join(dir, "foreign.bin"), "foreign")
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown for foreign file in dedicated dir", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "model.gguf")); err != nil {
		t.Fatalf("dedicated weights must be untouched: %v", err)
	}
}

func TestTrashDeleteRefusesTokenizerOnlyInventory(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	tok := filepath.Join(modelsDirOf(fake), "tokenizer.json")
	writeModelFile(t, tok, "{}")
	files := []map[string]any{
		{"path": tok, "role": "other", "size_bytes": 2, "present": true},
	}
	fake.write("status.json", status(storageEntryWithFiles(t, fake, files)))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageUnknown) {
		t.Fatalf("err = %v, want ErrModelStorageUnknown without exclusive weights", err)
	}
	if _, err := os.Stat(tok); err != nil {
		t.Fatalf("tokenizer must be untouched: %v", err)
	}
}

func TestTrashDeleteBusyWhileRelocationHoldsStorageReservation(t *testing.T) {
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	release := make(chan struct{})
	entered := make(chan struct{}, 1)
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return nil
	})
	if _, err := r.Start(context.Background(), filepath.Join(root, "newdrive", "models")); err != nil {
		t.Fatalf("Start relocation: %v", err)
	}
	<-entered
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrStorageMutationBusy) {
		t.Fatalf("trash err = %v, want ErrStorageMutationBusy during relocation", err)
	}
	if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, true); !errors.Is(err, ErrStorageMutationBusy) {
		t.Fatalf("permanent err = %v, want ErrStorageMutationBusy during relocation", err)
	}
	close(release)
	waitForPhase(t, r, RelocationPhaseDone)
	// Reservation released: a fresh acquire succeeds.
	res := tryAcquireStorageReservation()
	if res == nil {
		t.Fatal("storage reservation must be free after relocation completes")
	}
	res.release()
}

func TestRelocationStartBusyWhileTrashHoldsReservation(t *testing.T) {
	res := tryAcquireStorageReservation()
	if res == nil {
		t.Fatal("expected free storage reservation")
	}
	defer res.release()
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	r := NewDirRelocator(source, nil, nil)
	if _, err := r.Start(context.Background(), filepath.Join(root, "newdrive", "models")); !errors.Is(err, ErrStorageMutationBusy) {
		t.Fatalf("Start err = %v, want ErrStorageMutationBusy", err)
	}
}

func TestRelocationPreservesSameMtimeSameSizeReplacement(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	targetPath := filepath.Join(source, "model-b.bin")
	infoBefore, err := os.Stat(targetPath)
	if err != nil {
		t.Fatal(err)
	}
	original := "weights-b"
	replacement := "weights-C"
	if len(replacement) != len(original) {
		t.Fatalf("fixture contents must be same size")
	}
	target := filepath.Join(root, "otherdrive", "models")
	same := false
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error { return nil })
	r.forceSameFilesystem = &same
	r.OnSwitched = func(_ context.Context, _ string) {
		if err := os.WriteFile(targetPath, []byte(replacement), 0o600); err != nil {
			t.Error(err)
			return
		}
		if err := os.Chtimes(targetPath, infoBefore.ModTime(), infoBefore.ModTime()); err != nil {
			t.Error(err)
		}
	}
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := waitForPhase(t, r, RelocationPhaseDone)
	if status.Warning == "" {
		t.Fatalf("replaced file must produce a preservation warning: %+v", status)
	}
	body, err := os.ReadFile(targetPath)
	if err != nil || string(body) != replacement {
		t.Fatalf("replaced file must be preserved untouched, got %q err=%v", body, err)
	}
}

func TestRelocationRollbackPreservesLateTargetFile(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "otherdrive", "models")
	same := false
	r := NewDirRelocator(source, nil, func(_ context.Context, newDir string) error {
		if err := os.WriteFile(filepath.Join(newDir, "late.txt"), []byte("user late file"), 0o600); err != nil {
			return err
		}
		return errors.New("config write failed")
	})
	r.forceSameFilesystem = &same
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := waitForPhase(t, r, RelocationPhaseFailed)
	if !strings.Contains(status.ErrorMessage, "late.txt") {
		t.Fatalf("rollback failure must report retained late file: %+v", status)
	}
	if _, err := os.Stat(filepath.Join(target, "late.txt")); err != nil {
		t.Fatalf("late user file in published tree must be preserved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(target, "model-b.bin")); !os.IsNotExist(err) {
		t.Fatalf("verified copied file must be rolled back (err=%v)", err)
	}
	if _, err := os.Stat(filepath.Join(source, "model-b.bin")); err != nil {
		t.Fatalf("source must be intact after rollback: %v", err)
	}
}

func TestPhysicalStorageTotalDeduplicatesHardLinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX hard link test")
	}
	root := t.TempDir()
	a := filepath.Join(root, "a.gguf")
	b := filepath.Join(root, "b.gguf")
	writeModelFile(t, a, "12345678")
	if err := os.Link(a, b); err != nil {
		t.Fatal(err)
	}
	storage := &wire.LocalModelStorage{Files: []wire.LocalModelStorageFile{
		{Path: a, Present: true},
		{Path: b, Present: true},
	}}
	total := physicalStorageTotal([]wire.LocalModel{{Storage: storage}})
	if total != 8 {
		t.Fatalf("physical total = %d, want 8 (hard links counted once)", total)
	}
}

func TestTrashDeleteSurfacesPendingWhenPerModelRecordRemovalFails(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission test")
	}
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
	encoded, err := json.Marshal(map[string]any{"id": storageTestModel})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recordDir, "qwen3.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(recordDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(recordDir, 0o700) })
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	result, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
	if err != nil {
		t.Fatalf("TrashDeleteModel: %v", err)
	}
	if !result.Trashed {
		t.Fatalf("result = %+v, want trashed", result)
	}
	if result.Warning != "files_moved_record_cleanup_pending" {
		t.Fatalf("warning = %q, want files_moved_record_cleanup_pending (read-only record dir must surface)", result.Warning)
	}
}

func TestPermanentDeleteTimeoutReturnsUnconfirmed(t *testing.T) {
	old := trashDeleteActTimeout
	trashDeleteActTimeout = 60 * time.Millisecond
	t.Cleanup(func() { trashDeleteActTimeout = old })

	t.Run("library sentinel", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(storageTestModel, "idle")))
		library := newLibrary(t, fake, &recorder{}, time.Second)
		library.bgRefreshDelay = 0
		library.Refresh(context.Background())
		fake.script("remove", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(storageTestModel), DelayMS: 600}},
			StatusAfter: statusAfterAbsent(),
		})
		if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, true); !errors.Is(err, ErrDeleteOutcomeUnconfirmed) {
			t.Fatalf("err = %v, want ErrDeleteOutcomeUnconfirmed", err)
		}
	})

	t.Run("http 504 code", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("status.json", status(model(storageTestModel, "idle")))
		library := newLibrary(t, fake, &recorder{}, time.Second)
		library.bgRefreshDelay = 0
		library.Refresh(context.Background())
		fake.script("remove", fakeScript{
			Lines:       []fakeLine{{Line: resultLine(storageTestModel), DelayMS: 600}},
			StatusAfter: statusAfterAbsent(),
		})
		// Block every subsequent status refresh behind a gate file: a
		// synchronous refresh before answering would stall the 504 for
		// the gate's lifetime, while the async refresh must not.
		gate := filepath.Join(fake.state, "status-wait")
		if err := os.WriteFile(gate, []byte("blocked"), 0o600); err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = os.Remove(gate)
		}()
		handler := NewModelStorageHTTPHandler(ModelStorageOptions{Library: library})
		rec := httptest.NewRecorder()
		body := strings.NewReader(`{"model_id":"` + storageTestModel + `","permanent":true}`)
		started := time.Now()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/trash-delete", body))
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Fatalf("504 response took %v with refresh blocked; it must return immediately (~150ms)", elapsed)
		}
		if rec.Code != http.StatusGatewayTimeout || !strings.Contains(rec.Body.String(), "DELETE_OUTCOME_UNCONFIRMED") {
			t.Fatalf("HTTP = %d %s, want 504 DELETE_OUTCOME_UNCONFIRMED", rec.Code, rec.Body.String())
		}
		waitFor(t, "async status refresh to reach gate", func() bool {
			_, err := os.Stat(filepath.Join(fake.state, "status-entered"))
			return err == nil
		})
	})
}
