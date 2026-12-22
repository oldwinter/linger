package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func writeRelocationFixture(t *testing.T, root string) string {
	t.Helper()
	source := filepath.Join(root, "old", "models")
	if err := os.MkdirAll(filepath.Join(source, "model-a"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "model-a", "model.gguf"), []byte("weights-a"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "model-b.bin"), []byte("weights-b"), 0o600); err != nil {
		t.Fatal(err)
	}
	return source
}

func waitForPhase(t *testing.T, r *DirRelocator, want string) RelocationStatus {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		status := r.Status()
		if status.Phase == want {
			return status
		}
		if status.Phase == RelocationPhaseFailed || status.Phase == RelocationPhaseCancelled {
			t.Fatalf("relocation ended at %s (%s: %s), want %s", status.Phase, status.ErrorCode, status.ErrorMessage, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("relocation did not reach %s; last=%+v", want, r.Status())
	return RelocationStatus{}
}

func TestRelocationSameFilesystemRenameSwitchesAndCleans(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "newdrive", "models")
	var persisted atomic.Value
	r := NewDirRelocator(source, func() (bool, string) { return false, "" }, func(_ context.Context, newDir string) error {
		persisted.Store(newDir)
		return nil
	})
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := waitForPhase(t, r, RelocationPhaseDone)
	if status.FilesCopied != 2 || status.BytesCopied != status.BytesTotal {
		t.Fatalf("done status = %+v", status)
	}
	if got, _ := persisted.Load().(string); got != target {
		t.Fatalf("persisted dir = %q, want %q", got, target)
	}
	if _, err := os.Stat(filepath.Join(target, "model-a", "model.gguf")); err != nil {
		t.Fatalf("target file missing: %v", err)
	}
	if _, err := os.Stat(source); !os.IsNotExist(err) {
		t.Fatalf("source must be gone after same-fs rename (err=%v)", err)
	}
}

func TestRelocationConfigFailureRollsBackSameFilesystem(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "newdrive", "models")
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error {
		return errors.New("config write failed")
	})
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	waitForPhase(t, r, RelocationPhaseFailed)
	if _, err := os.Stat(filepath.Join(source, "model-b.bin")); err != nil {
		t.Fatalf("source must be restored after rollback: %v", err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("target must not remain after rollback (err=%v)", err)
	}
}

func TestRelocationCrossFilesystemCopyVerifyAndSwitch(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	target := filepath.Join(root, "otherdrive", "models")
	same := false
	var persisted atomic.Value
	r := NewDirRelocator(source, nil, func(_ context.Context, newDir string) error {
		persisted.Store(newDir)
		return nil
	})
	r.forceSameFilesystem = &same
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := waitForPhase(t, r, RelocationPhaseDone)
	if status.FilesCopied != 2 {
		t.Fatalf("cross-fs status = %+v", status)
	}
	body, err := os.ReadFile(filepath.Join(target, "model-a", "model.gguf"))
	if err != nil || string(body) != "weights-a" {
		t.Fatalf("copied content = %q err=%v", body, err)
	}
	if _, err := os.Stat(source); !os.IsNotExist(err) {
		t.Fatalf("old source must be cleaned after switch (err=%v)", err)
	}
	if got, _ := persisted.Load().(string); got != target {
		t.Fatalf("persisted = %q want %q", got, target)
	}
	entries, _ := os.ReadDir(filepath.Dir(target))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".linger-models-staging-") {
			t.Fatalf("staging dir leaked: %s", e.Name())
		}
	}
}

func TestRelocationCancelKeepsSourceAndCleansStaging(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)
	// Add a large-ish file so cancellation lands mid-copy deterministically
	// via a pre-cancelled context on the cross-filesystem runner.
	big := make([]byte, 4<<20)
	if err := os.WriteFile(filepath.Join(source, "big.bin"), big, 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "otherdrive", "models")
	r := NewDirRelocator(source, nil, func(_ context.Context, _ string) error { return nil })
	// Seed a job slot, then run the cross-filesystem path with a cancelled ctx.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r.mu.Lock()
	r.job = &relocationJob{cancel: cancel, status: RelocationStatus{Phase: RelocationPhaseCopying, SourceDir: source, TargetDir: target}}
	r.mu.Unlock()
	r.runCrossFilesystem(ctx, source, target, RelocationPreflight{SourceDir: source, TargetDir: target, FilesTotal: 3, BytesTotal: int64(len(big)) + 18})
	status := r.Status()
	if status.Phase != RelocationPhaseCancelled {
		t.Fatalf("phase = %s, want cancelled (%+v)", status.Phase, status)
	}
	if _, err := os.Stat(filepath.Join(source, "big.bin")); err != nil {
		t.Fatalf("source must be untouched after cancel: %v", err)
	}
	entries, _ := os.ReadDir(filepath.Dir(target))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".linger-models-staging-") {
			t.Fatalf("staging leaked after cancel: %s", e.Name())
		}
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("target must not exist after cancel (err=%v)", err)
	}
}

func TestRelocationPreflightRefusals(t *testing.T) {
	root := t.TempDir()
	source := writeRelocationFixture(t, root)

	busy := NewDirRelocator(source, func() (bool, string) { return true, "busy" }, nil)
	if _, err := busy.Preflight(context.Background(), filepath.Join(root, "x", "models")); !errors.Is(err, ErrRelocationBusyModels) {
		t.Fatalf("busy err = %v", err)
	}

	r := NewDirRelocator(source, nil, nil)
	if _, err := CanonicalizeRelocationTarget(source, filepath.Join(source, "inside")); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("inside-source err = %v", err)
	}
	if _, err := CanonicalizeRelocationTarget(source, "relative/path"); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("relative err = %v", err)
	}
	if _, err := CanonicalizeRelocationTarget(source, source); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("same-path err = %v", err)
	}

	// Non-empty target refused.
	occupied := filepath.Join(root, "occupied", "models")
	if err := os.MkdirAll(occupied, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(occupied, "keep.txt"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Preflight(context.Background(), occupied); !errors.Is(err, ErrRelocationInvalidPath) {
		t.Fatalf("occupied err = %v", err)
	}

	// Insufficient space on a cross-filesystem target refused.
	same := false
	r2 := NewDirRelocator(source, nil, nil)
	r2.forceSameFilesystem = &same
	r2.FreeSpace = func(string) (uint64, error) { return 1, nil }
	if _, err := r2.Preflight(context.Background(), filepath.Join(root, "far", "models")); !errors.Is(err, ErrRelocationInsufficientSpace) {
		t.Fatalf("space err = %v", err)
	}

	// Symlink escape inside source refused.
	if runtime.GOOS != "windows" {
		outside := filepath.Join(root, "outside.txt")
		if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(source, "escape")); err != nil {
			t.Fatal(err)
		}
		if _, err := r.Preflight(context.Background(), filepath.Join(root, "y", "models")); !errors.Is(err, ErrRelocationSymlinkEscape) {
			t.Fatalf("symlink err = %v", err)
		}
	}
}

func TestRelocationSingleFlightRefusesConcurrentStart(t *testing.T) {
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
	target := filepath.Join(root, "newdrive", "models")
	if _, err := r.Start(context.Background(), target); err != nil {
		t.Fatalf("first Start: %v", err)
	}
	<-entered
	if _, err := r.Start(context.Background(), filepath.Join(root, "other", "models")); !errors.Is(err, ErrRelocationInProgress) {
		t.Fatalf("concurrent err = %v, want ErrRelocationInProgress", err)
	}
	close(release)
	waitForPhase(t, r, RelocationPhaseDone)
}

func TestResolveRelocationTargetNaming(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "old", "models")
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	final, base, err := resolveRelocationTarget(source, filepath.Join(root, "drive"))
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(final) != "models" || base != filepath.Dir(final) {
		t.Fatalf("container rule = final=%q base=%q", final, base)
	}
	final2, _, err := resolveRelocationTarget(source, filepath.Join(root, "drive2", "models"))
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Base(final2) != "models" || strings.Count(final2, "models") != 1 {
		t.Fatalf("models-named rule = %q", final2)
	}
}
