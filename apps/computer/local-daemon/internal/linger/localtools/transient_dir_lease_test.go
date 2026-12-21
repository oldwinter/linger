package localtools

import (
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// TestTransientDirCleanupClaimMutualExclusionAndFailedCloseRetention proves P1-1:
//  1. Active transient dirs reject cleanup claims.
//  2. Active cleanup claims block concurrent acquireTransientDir until released.
//  3. Failed transport close retains op in m.operations AND keeps its transient
//     dir lease held (rejecting cleanup claims and appearing in
//     ActiveTransientDirsSnapshot) until releaseDirectories() finally succeeds.
func TestTransientDirCleanupClaimMutualExclusionAndFailedCloseRetention(t *testing.T) {
	stateDir := t.TempDir()
	m := &Manager{
		options:    Options{StateDirectory: stateDir},
		operations: map[*operation]bool{},
	}
	catalogDir := filepath.Join(stateDir, "computer-tools", "catalog")

	// 1. Held transient lease blocks TryClaimTransientDirForCleanup.
	releaseLease := m.acquireTransientDir(catalogDir)
	if _, ok := m.TryClaimTransientDirForCleanup(catalogDir); ok {
		t.Fatalf("expected cleanup claim to be rejected while transient dir lease is held")
	}
	releaseLease()

	// 2. Held cleanup claim blocks concurrent acquireTransientDir until released.
	releaseClaim, ok := m.TryClaimTransientDirForCleanup(catalogDir)
	if !ok {
		t.Fatalf("expected cleanup claim to succeed when dir is idle")
	}
	acquired := make(chan func(), 1)
	go func() {
		acquired <- m.acquireTransientDir(catalogDir)
	}()
	select {
	case <-acquired:
		t.Fatalf("acquireTransientDir proceeded while cleanup claim was still held")
	case <-time.After(35 * time.Millisecond):
	}
	releaseClaim()
	var afterRelease func()
	select {
	case afterRelease = <-acquired:
	case <-time.After(2 * time.Second):
		t.Fatalf("acquireTransientDir did not unblock after cleanup claim released")
	}
	afterRelease()

	// 3. Simulated failed-close Prewarm op retains lease + m.operations entry.
	prewarmLease := m.acquireTransientDir(catalogDir)
	op := &operation{
		manager:             m,
		directory:           catalogDir,
		cancel:              func() {},
		releaseTransientDir: prewarmLease,
	}
	// Mark an unconfirmed error so op.close() fails and retains op in m.operations.
	op.closeErr = errors.New("simulated transport close failure")
	if err := op.close(); err == nil {
		t.Fatalf("expected op.close() to return error")
	}
	if _, claimOK := m.TryClaimTransientDirForCleanup(catalogDir); claimOK {
		t.Fatalf("expected cleanup claim rejected while failed-close op is retained")
	}
	if snap := m.ActiveTransientDirsSnapshot(); !slices.Contains(snap, filepath.Clean(catalogDir)) {
		t.Fatalf("expected ActiveTransientDirsSnapshot to include %q, got %v", catalogDir, snap)
	}

	// Once transport cleanup succeeds and releaseDirectories() runs, lease releases.
	op.releaseDirectories()
	if snap := m.ActiveTransientDirsSnapshot(); slices.Contains(snap, filepath.Clean(catalogDir)) {
		t.Fatalf("expected catalogDir released after releaseDirectories, still in %v", snap)
	}
	finalClaim, finalOK := m.TryClaimTransientDirForCleanup(catalogDir)
	if !finalOK {
		t.Fatalf("expected cleanup claim to succeed after releaseDirectories")
	}
	finalClaim()
}
