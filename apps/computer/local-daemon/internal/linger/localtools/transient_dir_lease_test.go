package localtools

import (
	"context"
	"errors"
	"io"
	"os"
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

// TestVerifyUserChromeStartAndCloseDoubleFailureRetainsDirAndLease proves P1-1:
// when startClientWith returns (client != nil, err != nil) because both init
// and close failed, verifyUserChrome keeps the browser-verify-* directory on
// disk, retains the transient dir lease (blocking Storage Manager cleanup), and
// registers the retained operation in m.operations until releaseDirectories().
func TestVerifyUserChromeStartAndCloseDoubleFailureRetainsDirAndLease(t *testing.T) {
	stateDir := t.TempDir()
	nodeBin := filepath.Join(stateDir, "node")
	pwEntry := filepath.Join(stateDir, "playwright.js")
	if err := os.WriteFile(nodeBin, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pwEntry, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	var verifyDir string
	stdinR, stdinW := io.Pipe()
	t.Cleanup(func() {
		_ = stdinR.Close()
		_ = stdinW.Close()
	})
	unconfirmedClient := &mcpClient{
		stdin:  stdinW,
		done:   make(chan struct{}),
		exited: make(chan struct{}),
		stop:   func() {},
	}
	m := &Manager{
		options: Options{
			StateDirectory:  stateDir,
			NodePath:        nodeBin,
			PlaywrightEntry: pwEntry,
		},
		operations: map[*operation]bool{},
		startVerifyUserChromeClientFn: func(_ context.Context, op *operation, _ *browserConnection) (*mcpClient, error) {
			verifyDir = op.directory
			if err := os.WriteFile(filepath.Join(verifyDir, "probe.dat"), []byte("live"), 0o600); err != nil {
				t.Fatalf("write probe file: %v", err)
			}
			// Simulate startClientWith double failure: init failed AND close failed.
			return unconfirmedClient, errors.New("init failed; close timed out")
		},
	}

	err := m.verifyUserChrome(context.Background(), &browserConnection{Token: "token-12345678901234567890"})
	if err == nil {
		t.Fatalf("expected verifyUserChrome to return error on start+close double failure")
	}
	if verifyDir == "" {
		t.Fatalf("expected verifyDir to be populated")
	}

	// Directory and file MUST remain intact while child exit is unconfirmed.
	if _, statErr := os.Stat(filepath.Join(verifyDir, "probe.dat")); statErr != nil {
		t.Fatalf("verify directory was prematurely deleted on start+close double failure: %v", statErr)
	}
	// Transient dir lease MUST remain held and reject Storage Manager cleanup claims.
	if _, ok := m.TryClaimTransientDirForCleanup(verifyDir); ok {
		t.Fatalf("expected cleanup claim rejected while unconfirmed verify child is retained")
	}
	if snap := m.ActiveTransientDirsSnapshot(); !slices.Contains(snap, filepath.Clean(verifyDir)) {
		t.Fatalf("expected ActiveTransientDirsSnapshot to contain %q, got %v", verifyDir, snap)
	}

	// Find the retained operation and confirm it holds unconfirmedClient and is marked for retryCleanup.
	m.mu.Lock()
	var retained *operation
	for op := range m.operations {
		if op.directory == verifyDir {
			retained = op
		}
	}
	m.mu.Unlock()
	if retained == nil || retained.browser != unconfirmedClient {
		t.Fatalf("expected retained operation holding unconfirmedClient, got %+v", retained)
	}

	// P2-1: Once the child process finishes exiting (exited + done closed),
	// standard Manager.retryCleanup() automatically closes op, deletes verifyDir,
	// removes op from m.operations, and releases the active transient dir lease!
	close(unconfirmedClient.exited)
	close(unconfirmedClient.done)
	m.retryCleanup()

	if _, statErr := os.Stat(verifyDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected verifyDir removed after retryCleanup, stat err=%v", statErr)
	}
	m.mu.Lock()
	remainingOps := len(m.operations)
	m.mu.Unlock()
	if remainingOps != 0 {
		t.Fatalf("expected 0 retained operations after retryCleanup, got %d", remainingOps)
	}
	releaseClaim, claimOK := m.TryClaimTransientDirForCleanup(verifyDir)
	if !claimOK {
		t.Fatalf("expected cleanup claim to succeed after retryCleanup")
	}
	releaseClaim()
}
