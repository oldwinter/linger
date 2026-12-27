package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestRelocationRequiresManagedSource(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	t.Chdir(source)
	target := filepath.Join(root, "new", "models")
	for _, dir := range []string{"", ".", "../models"} {
		if _, err := NewDirRelocator(dir, nil, nil).Preflight(t.Context(), target); !errors.Is(err, ErrRelocationInvalidPath) {
			t.Errorf("preflight with source %q returned %v", dir, err)
		}
	}
	lib := &Library{toolHandle: NewToolHandle(nil)}
	handler := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
	check := func(want int) {
		t.Helper()
		rec := httptest.NewRecorder()
		payload := fmt.Sprintf(`{"target_dir":%q}`, target)
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/storage/preflight", strings.NewReader(payload)))
		if rec.Code != want {
			t.Errorf("preflight got %d, want %d: %s", rec.Code, want, rec.Body)
		}
	}
	check(http.StatusBadRequest)
	lib.current = &wire.LocalModelsSnapshot{Host: &wire.LocalModelHost{ModelsDir: source}}
	check(http.StatusBadRequest)
	lib.toolHandle.Swap(&Tool{BaseDirectory: filepath.Dir(source)})
	check(http.StatusOK)
	lib.toolHandle.Swap(&Tool{BaseDirectory: filepath.Join(root, "other")})
	check(http.StatusBadRequest)
}

func TestRelocationRechecksPublishedCopyBeforeCleanup(t *testing.T) {
	for _, mode := range []string{"unavailable", "changed", "rollback_failed"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			source := writeRelocationFixture(t, root)
			target := filepath.Join(root, "drive", "models")
			persisted, active := source, source
			r := NewDirRelocator(source, nil, func(_ context.Context, dir string) error {
				if dir == source && mode == "rollback_failed" {
					return errors.New("config unavailable")
				}
				persisted = dir
				return nil
			})
			r.OnSwitched = func(_ context.Context, dir string) {
				active = dir
				r.SetSourceDir(dir)
				if dir != target {
					return
				}
				if mode == "unavailable" {
					if err := os.Rename(target, target+".offline"); err != nil {
						t.Fatal(err)
					}
				} else if err := os.WriteFile(filepath.Join(target, "model-b.bin"), []byte("changed-b"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			r.job = &relocationJob{ctx: t.Context()}
			r.runCrossFilesystem(t.Context(), source, target, RelocationPreflight{FilesTotal: 2})
			status := r.Status()
			if status.Phase != RelocationPhaseFailed {
				t.Errorf("unexpected result: %+v", status)
			}
			want := source
			if mode == "rollback_failed" {
				want = target
				if !strings.Contains(status.ErrorMessage, "config unavailable") {
					t.Errorf("rollback failure was not reported: %+v", status)
				}
			}
			if persisted != want || active != want || r.currentSourceDir() != want {
				t.Errorf("persisted=%q active=%q source=%q, want %q", persisted, active, r.currentSourceDir(), want)
			}
			for rel, contents := range map[string]string{"model-a/model.gguf": "weights-a", "model-b.bin": "weights-b"} {
				if body, err := os.ReadFile(filepath.Join(source, rel)); err != nil || string(body) != contents {
					t.Errorf("lost original %s: %q, %v", rel, body, err)
				}
			}
			if mode != "unavailable" {
				if body, err := os.ReadFile(filepath.Join(target, "model-b.bin")); err != nil || string(body) != "changed-b" {
					t.Errorf("changed destination lost: %q, %v", body, err)
				}
			}
		})
	}
}

func TestRelocationRollbackKeepsCopyWhenOriginalChanged(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "drive", "models")
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error {
		if err := os.WriteFile(filepath.Join(source, "model-b.bin"), []byte("changed-b"), 0o600); err != nil {
			t.Fatal(err)
		}
		return errors.New("config write failed")
	})
	r.job = &relocationJob{ctx: t.Context()}
	r.runCrossFilesystem(t.Context(), source, target, RelocationPreflight{FilesTotal: 2})
	if body, err := os.ReadFile(filepath.Join(target, "model-b.bin")); err != nil || string(body) != "weights-b" {
		t.Fatalf("rollback lost the only verified copy: %q, %v", body, err)
	}
	if status := r.Status(); status.Phase != RelocationPhaseFailed || !strings.Contains(status.ErrorMessage, "model-b.bin") {
		t.Fatalf("retained copy not reported: %+v", status)
	}
}

func TestPublishStagingDirNeverDeletesUnownedTarget(t *testing.T) {
	root := t.TempDir()
	staging := filepath.Join(root, "staging")
	if err := os.MkdirAll(staging, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, "model.gguf"), []byte("weights"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Regular file at target: refuse and preserve it.
	fileTarget := filepath.Join(root, "file-target")
	if err := os.WriteFile(fileTarget, []byte("user file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := publishStagingDir(staging, fileTarget); !errors.Is(err, errTargetConflict) {
		t.Fatalf("file target err = %v, want conflict", err)
	}
	if body, _ := os.ReadFile(fileTarget); string(body) != "user file" {
		t.Fatalf("user file must be preserved, got %q", body)
	}

	// Non-empty directory at target: refuse and preserve contents.
	dirTarget := filepath.Join(root, "occupied")
	if err := os.MkdirAll(dirTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirTarget, "keep.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := publishStagingDir(staging, dirTarget); !errors.Is(err, errTargetConflict) {
		t.Fatalf("occupied target err = %v, want conflict", err)
	}
	if _, err := os.Stat(filepath.Join(dirTarget, "keep.txt")); err != nil {
		t.Fatalf("occupied target must be preserved: %v", err)
	}

	// Existing empty directory at target: refuse (never remove/replace).
	emptyTarget := filepath.Join(root, "empty-target")
	if err := os.MkdirAll(emptyTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := publishStagingDir(staging, emptyTarget); !errors.Is(err, errTargetConflict) {
		t.Fatalf("empty target err = %v, want conflict", err)
	}
	if _, err := os.Stat(emptyTarget); err != nil {
		t.Fatalf("empty target dir must be preserved: %v", err)
	}

	// Missing target: publish succeeds.
	missing := filepath.Join(root, "fresh", "models")
	if err := os.MkdirAll(filepath.Dir(missing), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := publishStagingDir(staging, missing); err != nil {
		t.Fatalf("publish to missing target: %v", err)
	}
	if _, err := os.Stat(filepath.Join(missing, "model.gguf")); err != nil {
		t.Fatalf("published file missing: %v", err)
	}
}

func TestRelocationCrossFilesystemPreservesLateWrites(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "otherdrive", "models")
	same := false
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error { return nil })
	r.forceSameFilesystem = &same
	r.OnSwitched = func(_ context.Context, _ string) {
		// A late write lands in the old folder after verification.
		_ = os.WriteFile(filepath.Join(source, "late.bin"), []byte("late"), 0o600)
		_ = os.WriteFile(filepath.Join(source, "model-b.bin"), []byte("changed-after-copy"), 0o600)
	}
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := waitForPhase(t, r, RelocationPhaseDone)
	if status.Warning == "" {
		t.Fatalf("done status must warn about preserved late writes: %+v", status)
	}
	if _, err := os.Stat(filepath.Join(source, "late.bin")); err != nil {
		t.Fatalf("late write must be preserved untouched: %v", err)
	}
	body, err := os.ReadFile(filepath.Join(source, "model-b.bin"))
	if err != nil || string(body) != "changed-after-copy" {
		t.Fatalf("changed file must be preserved, got %q err=%v", body, err)
	}
	// Verified files were cleaned from the source.
	if _, err := os.Stat(filepath.Join(source, "model-a", "model.gguf")); !os.IsNotExist(err) {
		t.Fatalf("verified copied file should be cleaned (err=%v)", err)
	}
	if _, err := os.Stat(filepath.Join(target, "model-a", "model.gguf")); err != nil {
		t.Fatalf("target copy missing: %v", err)
	}
}

func TestRelocationRejectsExistingEmptyTargetDir(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "newdrive", "models")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatal(err)
	}
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error { return nil })
	if _, err := r.Preflight(context.Background(), target); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("preflight err = %v, want ErrRelocationInvalidPath for existing empty target", err)
	}
	if _, err := r.Start(context.Background(), target); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("Start err = %v, want ErrRelocationInvalidPath", err)
	}
	if _, err := os.Stat(filepath.Join(source, "model-b.bin")); err != nil {
		t.Fatalf("source must be untouched after rejection: %v", err)
	}
	if _, err := os.Stat(source); err != nil {
		t.Fatalf("source dir must remain: %v", err)
	}
}

func TestRelocationCommitGateCancelSemantics(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	r := NewDirRelocator(source, nil, nil)

	// Cancelled before commit: gate refuses.
	ctx, cancel := context.WithCancel(context.Background())
	r.mu.Lock()
	r.job = &relocationJob{ctx: ctx, cancel: cancel, status: RelocationStatus{Phase: RelocationPhaseCopying, SourceDir: source}}
	r.mu.Unlock()
	cancel()
	if r.tryBeginCommit() {
		t.Fatal("commit gate must refuse a cancelled job")
	}

	// Committing: Cancel returns false.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	r.mu.Lock()
	r.job = &relocationJob{ctx: ctx2, cancel: cancel2, status: RelocationStatus{Phase: RelocationPhaseCopying, SourceDir: source}}
	r.mu.Unlock()
	if !r.tryBeginCommit() {
		t.Fatal("commit gate must accept a live job")
	}
	if r.Cancel() {
		t.Fatal("Cancel during commit must return false")
	}
	if r.Status().Phase != RelocationPhaseSwitching {
		t.Fatalf("phase = %s, want switching", r.Status().Phase)
	}
}

func TestRelocationPreflightRejectsReadonlyParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission probe test")
	}
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	parent := filepath.Join(root, "ro")
	if err := os.MkdirAll(parent, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(parent, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(parent, 0o700) })
	r := NewDirRelocator(source, nil, nil)
	if _, err := r.Preflight(context.Background(), filepath.Join(parent, "models")); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("readonly parent err = %v, want ErrRelocationInvalidPath", err)
	}
}

func TestVerifyTreesIdenticalCancelledContext(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	dest := filepath.Join(root, "copy")
	if err := os.MkdirAll(dest, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := verifyTreesIdentical(ctx, source, dest); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

func TestRelocationConcurrentStatusPreflightSetSourceDirCancelRace(t *testing.T) {
	root := t.TempDir()
	sourceA := writeRelocationFixture(t, filepath.Join(root, "a-root"))
	sourceB := writeRelocationFixture(t, filepath.Join(root, "b-root"))
	r := NewDirRelocator(sourceA, nil, nil)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	worker := func(fn func(i int)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				fn(i)
			}
		}()
	}
	worker(func(int) { _ = r.Status() })
	worker(func(i int) {
		_, _ = r.Preflight(context.Background(), filepath.Join(root, fmt.Sprintf("target-%d", i%8), "models"))
	})
	worker(func(i int) {
		if i%2 == 0 {
			r.SetSourceDir(sourceA)
		} else {
			r.SetSourceDir(sourceB)
		}
	})
	worker(func(int) { _ = r.Cancel() })
	time.Sleep(400 * time.Millisecond)
	close(stop)
	wg.Wait()
}
