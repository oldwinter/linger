package workspace

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type OperationTemp struct {
	Path string
	lock *os.File
	once sync.Once
	mu   sync.Mutex
	refs int
	err  error
}

func PruneOperationTemps(base string, logger *slog.Logger) (int, int64, error) {
	return PruneOperationTempsContext(context.Background(), base, logger)
}

// PruneOperationTempsContext prunes unlocked Operation temp directories while
// honoring ctx cancellation between entries.
func PruneOperationTempsContext(ctx context.Context, base string, logger *slog.Logger) (int, int64, error) {
	report, err := PruneOperationTempsDetailedContext(ctx, base, logger)
	return report.Removed, report.FreedBytes, err
}

// PruneOperationTempsDetailed atomically claims unlocked Operation temp
// directories before deleting them, credits only files confirmed removed by
// this call, and surfaces deletion errors instead of swallowing them.
func PruneOperationTempsDetailed(base string, logger *slog.Logger) (TaskTempPruneReport, error) {
	return PruneOperationTempsDetailedContext(context.Background(), base, logger)
}

// PruneOperationTempsDetailedContext behaves like PruneOperationTempsDetailed
// while honoring ctx cancellation between directory entries.
func PruneOperationTempsDetailedContext(ctx context.Context, base string, logger *slog.Logger) (TaskTempPruneReport, error) {
	if !filepath.IsAbs(base) {
		return TaskTempPruneReport{}, fmt.Errorf("Operation temp base must be absolute")
	}
	return PruneTaskTempDirsDetailedContext(ctx, base, logger)
}

// PrepareOperationTemp allocates a lock-tracked, owner-only temporary directory
// under base.
func PrepareOperationTemp(base string) (*OperationTemp, error) {
	if !filepath.IsAbs(base) {
		return nil, fmt.Errorf("Operation temp base must be absolute")
	}
	if err := privatefs.EnsureDir(base); err != nil {
		return nil, fmt.Errorf("prepare Operation temp base: %w", err)
	}
	dir, err := os.MkdirTemp(base, TaskTempDirPrefix)
	if err != nil {
		return nil, fmt.Errorf("create Operation temp directory: %w", err)
	}
	if err := privatefs.EnsureDir(dir); err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("protect Operation temp directory: %w", err)
	}
	lock, err := LockTaskTempDir(dir)
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, err
	}
	return &OperationTemp{Path: dir, lock: lock, refs: 1}, nil
}

// Retain keeps the directory and its sweep lock alive for a native process
// whose lifetime can exceed the Operation. Release only after tree cleanup.
func (t *OperationTemp) Retain() (func() error, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.refs == 0 {
		return nil, fmt.Errorf("Operation temp directory has already been released")
	}
	t.refs++
	var once sync.Once
	var err error
	return func() error {
		once.Do(func() { err = t.release() })
		return err
	}, nil
}

func (t *OperationTemp) Close() error {
	if t == nil {
		return nil
	}
	t.once.Do(func() { _ = t.release() })
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.err
}

func (t *OperationTemp) release() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.refs--
	if t.refs == 0 {
		ReleaseTaskTempLock(t.lock)
		t.lock = nil
		t.err = RemoveTaskTempDir(t.Path)
	}
	return t.err
}

// PreparePrivateTemp allocates a reference-counted private temporary directory.
// When baseDir is non-empty, it delegates to PrepareOperationTemp so abandoned
// directories are swept on restart; when empty, it allocates under the OS temp
// directory and hardens permissions via privatefs.EnsureDir.
func PreparePrivateTemp(baseDir, prefix string) (*OperationTemp, error) {
	if baseDir != "" {
		return PrepareOperationTemp(baseDir)
	}
	root, err := os.MkdirTemp("", prefix)
	if err != nil {
		return nil, err
	}
	if err := privatefs.EnsureDir(root); err != nil {
		_ = RemoveTaskTempDir(root)
		return nil, err
	}
	return &OperationTemp{Path: root, refs: 1}, nil
}

// PrivateTempRoot allocates a private temporary directory. When baseDir is
// non-empty, it uses PrepareOperationTemp so the directory stays inside the
// Daemon's private state directory and abandoned directories are swept on
// restart. When empty, it falls back to the OS temp directory and hardens the
// created directory with privatefs. The returned cleanup function is idempotent
// and removes sealed read-only subtrees cleanly.
func PrivateTempRoot(baseDir, prefix string) (string, func() error, error) {
	opTemp, err := PreparePrivateTemp(baseDir, prefix)
	if err != nil {
		return "", nil, err
	}
	return opTemp.Path, opTemp.Close, nil
}
