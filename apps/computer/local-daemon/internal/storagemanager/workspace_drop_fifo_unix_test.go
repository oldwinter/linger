//go:build unix

package storagemanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestWorkspaceDropWatcherAndRulesDoNotHangOnFIFO(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	rules := DefaultDropRules()
	rules.Enabled = true
	rules.DebounceSec = 1
	if _, err := EnsureDropInboxScaffold(wsDir, rules); err != nil {
		t.Fatal(err)
	}

	inboxDir := filepath.Join(wsDir, DropInboxDirName)
	fifoDrop := filepath.Join(inboxDir, "trap.fifo")
	if err := syscall.Mkfifo(fifoDrop, 0o600); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}

	var rejected []RejectedDropFile
	w := NewWorkspaceDropWatcher(DropWatcherOptions{
		OnBatch: func(_ context.Context, _ DropBatchEvent) error { return nil },
		OnRejected: func(_ string, rej RejectedDropFile) {
			rejected = append(rejected, rej)
		},
	})
	if err := w.Register(DropTarget{AgentID: "agent_fifo", WorkspaceDir: wsDir}); err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		w.ScanOnce(context.Background())
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("ScanOnce hung on FIFO in Inbox/")
	}
	if len(rejected) != 1 || rejected[0].Name != "trap.fifo" || rejected[0].Reason != "non_regular_rejected" {
		t.Fatalf("expected non_regular_rejected for FIFO, got %+v", rejected)
	}

	// Replace _RULES.md with a FIFO and verify ReadDropRulesFromWorkspace fails
	// closed immediately without hanging.
	rulesPath := filepath.Join(inboxDir, DropRulesFileName)
	if err := os.Remove(rulesPath); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(rulesPath, 0o600); err != nil {
		t.Fatal(err)
	}
	readDone := make(chan error, 1)
	go func() {
		_, _, err := ReadDropRulesFromWorkspace(wsDir)
		readDone <- err
	}()
	select {
	case err := <-readDone:
		if !errors.Is(err, ErrUnsafeWorkspacePath) {
			t.Fatalf("expected ErrUnsafeWorkspacePath for FIFO _RULES.md, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ReadDropRulesFromWorkspace hung on FIFO _RULES.md")
	}
}
