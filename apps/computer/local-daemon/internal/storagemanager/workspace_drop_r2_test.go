package storagemanager

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkspaceDropWatcherArchivesInBatchAndCrossBatchDuplicates(t *testing.T) {
	var failDispatch atomic.Bool
	var mu sync.Mutex
	var batches []DropBatchEvent
	w, target, scan := newDropTestWatcher(t, true, func(_ context.Context, batch DropBatchEvent) error {
		if failDispatch.Load() {
			return errors.New("dispatch failed")
		}
		mu.Lock()
		batches = append(batches, batch)
		mu.Unlock()
		return nil
	})
	inboxDir := filepath.Join(target.WorkspaceDir, DropInboxDirName)
	processedDir := filepath.Join(inboxDir, DropProcessedDirName)

	// 1. Drop identical a.txt and b.txt while dispatch fails: neither is archived.
	failDispatch.Store(true)
	writeDropTestFile(t, target, "a.txt", "same-body")
	writeDropTestFile(t, target, "b.txt", "same-body")
	for range 4 {
		scan()
	}
	for _, name := range []string{"a.txt", "b.txt"} {
		if _, err := os.Stat(filepath.Join(inboxDir, name)); err != nil {
			t.Fatalf("failed dispatch must keep %s in Inbox/: %v", name, err)
		}
		if _, err := os.Stat(filepath.Join(processedDir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed dispatch must not archive %s into _processed/: %v", name, err)
		}
	}

	// 2. Allow dispatch to succeed: single batch [a.txt], BOTH a.txt and b.txt archived.
	failDispatch.Store(false)
	for range 4 {
		scan()
	}
	mu.Lock()
	gotBatches := len(batches)
	var firstBatch []DroppedFileItem
	if gotBatches > 0 {
		firstBatch = batches[0].Files
	}
	mu.Unlock()
	if gotBatches != 1 || len(firstBatch) != 1 || firstBatch[0].Name != "a.txt" {
		t.Fatalf("expected single batch [a.txt], got batches=%d files=%+v", gotBatches, firstBatch)
	}
	for _, name := range []string{"a.txt", "b.txt"} {
		if _, err := os.Stat(filepath.Join(inboxDir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s moved out of Inbox/, stat err=%v", name, err)
		}
		if _, err := os.Stat(filepath.Join(processedDir, name)); err != nil {
			t.Fatalf("expected %s archived in _processed/: %v", name, err)
		}
	}

	// 3. Cross-batch duplicate c.txt triggers 0 new batches and is also archived.
	writeDropTestFile(t, target, "c.txt", "same-body")
	for range 4 {
		scan()
	}
	mu.Lock()
	gotBatches = len(batches)
	mu.Unlock()
	if gotBatches != 1 {
		t.Fatalf("cross-batch duplicate should not trigger new batch, got %d", gotBatches)
	}
	if _, err := os.Stat(filepath.Join(inboxDir, "c.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected cross-batch duplicate c.txt moved out of Inbox/, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(processedDir, "c.txt")); err != nil {
		t.Fatalf("expected cross-batch duplicate c.txt archived in _processed/: %v", err)
	}
	_ = w
}

func TestWorkspaceDropWatcherDuplicateBombRespectsBatchCapsAndContext(t *testing.T) {
	t.Run("byte_cap_bounds_duplicate_hashing_per_scan", func(t *testing.T) {
		wsDir := filepath.Join(t.TempDir(), "ws")
		rules := DefaultDropRules()
		rules.Enabled = true
		rules.DebounceSec = 1
		rules.MoveToProcessed = false
		if _, err := EnsureDropInboxScaffold(wsDir, rules); err != nil {
			t.Fatal(err)
		}
		inboxDir := filepath.Join(wsDir, DropInboxDirName)
		payload := strings.Repeat("x", 30)
		for i := range 20 {
			name := fmt.Sprintf("dup-%02d.txt", i)
			if err := os.WriteFile(filepath.Join(inboxDir, name), []byte(payload), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		var batches int
		w := NewWorkspaceDropWatcher(DropWatcherOptions{
			MaxBatchFiles: 20,
			MaxFileBytes:  100,
			MaxBatchBytes: 100, // At most 3 x 30B = 90B per scan.
			Now:           func() time.Time { return now },
			OnBatch: func(_ context.Context, _ DropBatchEvent) error {
				batches++
				return nil
			},
		})
		if err := w.Register(DropTarget{AgentID: "agent_bomb", WorkspaceDir: wsDir}); err != nil {
			t.Fatal(err)
		}

		// Observe -> stabilize -> trigger exactly one debounced scan.
		w.ScanOnce(context.Background())
		now = now.Add(500 * time.Millisecond)
		w.ScanOnce(context.Background())
		now = now.Add(2 * time.Second)
		w.ScanOnce(context.Background())

		if batches != 1 {
			t.Fatalf("expected 1 batch dispatched, got %d", batches)
		}
		if got := w.hashCount.Load(); got > 3 {
			t.Fatalf("duplicate bomb hashed %d files in one scan, want <= 3 (MaxBatchBytes=100)", got)
		}
		if got := w.hashBytes.Load(); got > 100 {
			t.Fatalf("duplicate bomb read %d bytes in one scan, want <= 100", got)
		}
	})

	t.Run("file_cap_bounds_duplicate_hashing_per_scan", func(t *testing.T) {
		wsDir := filepath.Join(t.TempDir(), "ws")
		rules := DefaultDropRules()
		rules.Enabled = true
		rules.DebounceSec = 1
		rules.MoveToProcessed = false
		if _, err := EnsureDropInboxScaffold(wsDir, rules); err != nil {
			t.Fatal(err)
		}
		inboxDir := filepath.Join(wsDir, DropInboxDirName)
		for i := range 20 {
			name := fmt.Sprintf("tiny-%02d.txt", i)
			if err := os.WriteFile(filepath.Join(inboxDir, name), []byte("a"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		w := NewWorkspaceDropWatcher(DropWatcherOptions{
			MaxBatchFiles: 4,
			MaxFileBytes:  1024,
			MaxBatchBytes: 1024,
			Now:           func() time.Time { return now },
			OnBatch:       func(_ context.Context, _ DropBatchEvent) error { return nil },
		})
		if err := w.Register(DropTarget{AgentID: "agent_cap", WorkspaceDir: wsDir}); err != nil {
			t.Fatal(err)
		}

		w.ScanOnce(context.Background())
		now = now.Add(500 * time.Millisecond)
		w.ScanOnce(context.Background())
		now = now.Add(2 * time.Second)
		w.ScanOnce(context.Background())

		if got := w.hashCount.Load(); got > 4 {
			t.Fatalf("duplicate bomb hashed %d files in one scan, want <= 4 (MaxBatchFiles=4)", got)
		}
	})

	t.Run("canceled_context_aborts_hashRootRegularFile_cleanly", func(t *testing.T) {
		wsDir := filepath.Join(t.TempDir(), "ws")
		rules := DefaultDropRules()
		rules.Enabled = true
		if _, err := EnsureDropInboxScaffold(wsDir, rules); err != nil {
			t.Fatal(err)
		}
		inboxRoot, err := openDropInbox(wsDir)
		if err != nil {
			t.Fatal(err)
		}
		defer inboxRoot.Close()
		filePath := filepath.Join(wsDir, DropInboxDirName, "sample.txt")
		if err := os.WriteFile(filePath, []byte("hello"), 0o600); err != nil {
			t.Fatal(err)
		}
		info, err := inboxRoot.Lstat("sample.txt")
		if err != nil {
			t.Fatal(err)
		}
		w := NewWorkspaceDropWatcher(DropWatcherOptions{})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, hashErr := w.hashRootRegularFile(ctx, inboxRoot, "sample.txt", info); !errors.Is(hashErr, context.Canceled) {
			t.Fatalf("expected context.Canceled from hashRootRegularFile, got %v", hashErr)
		}
	})
}

func TestWorkspaceDropWatcherDetectsSameSizeSameMtimeInPlaceEdit(t *testing.T) {
	var batches []DropBatchEvent
	w, target, scan := newDropTestWatcher(t, false, func(_ context.Context, batch DropBatchEvent) error {
		batches = append(batches, batch)
		return nil
	})
	stayPath := filepath.Join(target.WorkspaceDir, DropInboxDirName, "stay.txt")
	if err := os.WriteFile(stayPath, []byte("aaaa"), 0o600); err != nil {
		t.Fatal(err)
	}
	origInfo, err := os.Stat(stayPath)
	if err != nil {
		t.Fatal(err)
	}
	origMod := origInfo.ModTime()

	for range 4 {
		scan()
	}
	sumA := sha256.Sum256([]byte("aaaa"))
	if len(batches) != 1 || len(batches[0].Files) != 1 || batches[0].Files[0].SHA256 != hex.EncodeToString(sumA[:]) {
		t.Fatalf("unexpected initial batch: %+v", batches)
	}

	// Overwrite stay.txt in-place (preserving inode and exact 4-byte size) and
	// reset ModTime back to origMod via os.Chtimes.
	time.Sleep(15 * time.Millisecond)
	f, err := os.OpenFile(stayPath, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte("bbbb")); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(stayPath, origMod, origMod); err != nil {
		t.Fatal(err)
	}
	afterInfo, err := os.Stat(stayPath)
	if err != nil {
		t.Fatal(err)
	}
	if afterInfo.Size() != origInfo.Size() || !afterInfo.ModTime().Equal(origMod) || !os.SameFile(origInfo, afterInfo) {
		t.Fatalf("fixture did not preserve size/mtime/inode: before=%+v after=%+v", origInfo, afterInfo)
	}

	for range 4 {
		scan()
	}
	sumB := sha256.Sum256([]byte("bbbb"))
	if len(batches) != 2 {
		t.Fatalf("watcher missed same-size + same-mtime in-place edit: batches=%d hashes=%d", len(batches), w.hashCount.Load())
	}
	if len(batches[1].Files) != 1 || batches[1].Files[0].SHA256 != hex.EncodeToString(sumB[:]) {
		t.Fatalf("unexpected updated batch: %+v", batches[1].Files)
	}
}

func TestWorkspaceDropWatcherRejectsHardlinks(t *testing.T) {
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret-outside.txt")
	if err := os.WriteFile(outsideFile, []byte("OUTSIDE_SECRET_CONTENT"), 0o600); err != nil {
		t.Fatal(err)
	}

	wsDir := filepath.Join(outsideDir, "ws")
	rules := DefaultDropRules()
	rules.Enabled = true
	rules.DebounceSec = 1
	if _, err := EnsureDropInboxScaffold(wsDir, rules); err != nil {
		t.Fatal(err)
	}
	hardlinkPath := filepath.Join(wsDir, DropInboxDirName, "hardlinked.txt")
	if err := os.Link(outsideFile, hardlinkPath); err != nil {
		t.Skipf("hardlinks unavailable on this filesystem: %v", err)
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	var batches []DropBatchEvent
	var rejected []RejectedDropFile
	w := NewWorkspaceDropWatcher(DropWatcherOptions{
		Now: func() time.Time { return now },
		OnBatch: func(_ context.Context, batch DropBatchEvent) error {
			batches = append(batches, batch)
			return nil
		},
		OnRejected: func(_ string, rej RejectedDropFile) {
			rejected = append(rejected, rej)
		},
	})
	if err := w.Register(DropTarget{AgentID: "agent_hl", WorkspaceDir: wsDir}); err != nil {
		t.Fatal(err)
	}

	for range 4 {
		now = now.Add(2 * time.Second)
		w.ScanOnce(context.Background())
	}

	if len(batches) != 0 {
		t.Fatalf("hardlink must never be dispatched, got %d batches", len(batches))
	}
	if w.hashCount.Load() != 0 {
		t.Fatalf("hardlink must never be hashed, got hashCount=%d", w.hashCount.Load())
	}
	if len(rejected) != 1 || rejected[0].Name != "hardlinked.txt" || rejected[0].Reason != "hardlink_rejected" {
		t.Fatalf("expected single hardlink_rejected event, got %+v", rejected)
	}
	_, rejCount, _ := w.Stats("agent_hl")
	if rejCount != 1 {
		t.Fatalf("expected rejectedCount=1, got %d", rejCount)
	}
}

func TestWorkspaceDropWatcherDeduplicatesRulesErrorLogs(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	if _, err := EnsureDropInboxScaffold(wsDir, DefaultDropRules()); err != nil {
		t.Fatal(err)
	}
	rulesPath := filepath.Join(wsDir, DropInboxDirName, DropRulesFileName)
	if err := os.WriteFile(rulesPath, []byte("---\nenabled: [\n---\nbad\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	w := NewWorkspaceDropWatcher(DropWatcherOptions{Logger: logger})
	if err := w.Register(DropTarget{AgentID: "agent_log", WorkspaceDir: wsDir}); err != nil {
		t.Fatal(err)
	}

	for range 5 {
		w.ScanOnce(context.Background())
	}
	if count := strings.Count(logBuf.String(), "drop_watcher.rules_error"); count != 1 {
		t.Fatalf("expected rules_error logged once across 5 identical scans, got %d:\n%s", count, logBuf.String())
	}

	// Repair then break again -> logs one fresh warning.
	if err := os.WriteFile(rulesPath, RenderDropRulesMarkdown(DefaultDropRules()), 0o600); err != nil {
		t.Fatal(err)
	}
	w.ScanOnce(context.Background())
	if err := os.WriteFile(rulesPath, []byte("---\nenabled: [\n---\nbad again\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	w.ScanOnce(context.Background())
	w.ScanOnce(context.Background())
	if count := strings.Count(logBuf.String(), "drop_watcher.rules_error"); count != 2 {
		t.Fatalf("expected 2 total rules_error warnings after recovery+recurrence, got %d:\n%s", count, logBuf.String())
	}
}
