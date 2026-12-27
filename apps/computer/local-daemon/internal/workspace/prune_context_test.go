package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPruneOperationTempsContextHonorsCancellation(t *testing.T) {
	base := t.TempDir()
	staleDir := filepath.Join(base, TaskTempDirPrefix+"canceled-test")
	if err := os.MkdirAll(staleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	removed, _, err := PruneOperationTempsContext(ctx, base, nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("PruneOperationTempsContext(canceled) err = %v, want context.Canceled", err)
	}
	if removed != 0 {
		t.Fatalf("expected 0 removed when canceled before start, got %d", removed)
	}
	if _, statErr := os.Stat(staleDir); statErr != nil {
		t.Fatalf("expected stale dir untouched after pre-canceled prune, stat err=%v", statErr)
	}
}

func TestPruneRuntimeHomesContextHonorsCancellation(t *testing.T) {
	root := t.TempDir()
	homeDir := filepath.Join(root, "antigravity", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err := os.MkdirAll(homeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	report, err := PruneRuntimeHomesContext(ctx, root, DefaultRuntimeHomePruneOptions(), nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("PruneRuntimeHomesContext(canceled) err = %v, want context.Canceled", err)
	}
	if report.TotalRemovedDirs != 0 {
		t.Fatalf("expected 0 removed dirs when canceled before start, got %d", report.TotalRemovedDirs)
	}
	if _, statErr := os.Stat(homeDir); statErr != nil {
		t.Fatalf("expected runtime home untouched after pre-canceled prune, stat err=%v", statErr)
	}
}
