//go:build windows

package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func assertWindowsACLRepairBlocked(t *testing.T, path string) {
	t.Helper()
	if !HasActiveWindowsACLLease(path) {
		t.Errorf("no tracked lease for %q", path)
	}
	skipped, err := WithWindowsACLLeaseExclusion(path, func() error {
		t.Errorf("unexpected repair of %q", path)
		return nil
	})
	if err != nil || !skipped {
		t.Errorf("exclusion for %q: skipped=%v err=%v", path, skipped, err)
	}
}

func TestWindowsACLLeaseQueryAliasPair(t *testing.T) {
	const (
		short = `c:\users\runner~1\workspace`
		long  = `c:\users\runner admin\workspace`
	)
	key := windowsSealKey{fallbackPath: long}
	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()
	windowsSealState[key] = &windowsSealedState{normPath: long, refCount: 1}
	defer delete(windowsSealState, key)
	if !hasTrackedWindowsACLLeaseLocked(short, long) ||
		!hasTrackedWindowsACLLeaseLocked(short+`\cli`, long+`\cli`) ||
		!hasTrackedWindowsACLLeaseLocked(short, filepath.Dir(long)) {
		t.Fatal("long spelling did not match the lease and its ancestors and descendants")
	}
	if !hasTrackedWindowsACLLeaseLocked(long, "") || hasTrackedWindowsACLLeaseLocked(short, long+"-other") {
		t.Fatal("unexpected exact path or sibling match")
	}
}

func TestWindowsACLLeaseQueryShortName(t *testing.T) {
	useIsolatedWindowsJournalDir(t)
	dir := filepath.Join(t.TempDir(), "Long Runtime Home Directory")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	src, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]uint16, len(dir)+64)
	n, err := windows.GetShortPathName(src, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 || int(n) >= len(buf) {
		t.Fatalf("GetShortPathName: n=%d err=%v", n, err)
	}
	short := windows.UTF16ToString(buf[:n])
	if strings.EqualFold(short, dir) {
		t.Skip("test volume does not generate 8.3 names")
	}
	if err := SealReadOnlyPath(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = UnlockPath(dir) })
	assertWindowsACLRepairBlocked(t, short)
}

func TestWindowsACLLeaseQueryPendingJournalPaths(t *testing.T) {
	root := t.TempDir()
	canonical := filepath.Join(root, "Canonical")
	alias := filepath.Join(root, "OtherName")
	fallback := filepath.Join(root, "Fallback")
	key := windowsPendingJournalOpKey{journalDir: root, entryID: "pending", kind: windowsPendingJournalOpRollbackAcquire}
	windowsSealMu.Lock()
	windowsPendingJournalOps[key] = windowsPendingJournalOp{
		key:           windowsSealKey{fallbackPath: normalizeWindowsSealPath(fallback)},
		canonicalPath: canonical,
		aliases:       []string{alias},
	}
	windowsSealMu.Unlock()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		delete(windowsPendingJournalOps, key)
		windowsSealMu.Unlock()
	})
	for _, path := range []string{root, canonical, filepath.Join(alias, "config.json"), fallback} {
		assertWindowsACLRepairBlocked(t, path)
	}
	if HasActiveWindowsACLLease(filepath.Join(root, "unrelated")) {
		t.Fatal("unrelated sibling matched a pending journal operation")
	}
}

func TestHasActiveWindowsACLLeaseOverlapAndRelease(t *testing.T) {
	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	unrelated := t.TempDir()

	if HasActiveWindowsACLLease(cliDir) {
		t.Fatal("expected no active lease before sealing")
	}

	if err := SealReadOnlyPath(cliDir); err != nil {
		t.Fatalf("SealReadOnlyPath: %v", err)
	}
	t.Cleanup(func() { _ = UnlockPath(cliDir) })

	if !HasActiveWindowsACLLease(cliDir) {
		t.Fatal("expected active lease on exact sealed directory")
	}
	if !HasActiveWindowsACLLease(cfgPath) {
		t.Fatal("expected active lease on descendant of sealed directory")
	}
	if !HasActiveWindowsACLLease(root) {
		t.Fatal("expected active lease on ancestor of sealed directory")
	}
	if HasActiveWindowsACLLease(unrelated) {
		t.Fatal("expected unrelated path not to report an active lease")
	}

	if err := UnlockPath(cliDir); err != nil {
		t.Fatalf("UnlockPath: %v", err)
	}
	if HasActiveWindowsACLLease(cliDir) || HasActiveWindowsACLLease(cfgPath) {
		t.Fatal("expected active lease to clear after UnlockPath")
	}
}

func TestWithWindowsACLLeaseExclusionHonorsTrackedBlockersAndSerializes(t *testing.T) {
	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}

	// 1. A zero-ref retained state entry (e.g. terminal journal blocker) in
	// windowsSealState must cause WithWindowsACLLeaseExclusion to skip.
	blockerNorm := normalizeWindowsSealPath(cliDir)
	blockerKey := windowsSealKey{fallbackPath: blockerNorm}
	windowsSealMu.Lock()
	windowsSealState[blockerKey] = &windowsSealedState{
		isDir:    true,
		path:     cliDir,
		normPath: blockerNorm,
		aliases:  map[string]struct{}{blockerNorm: {}},
	}
	windowsSealMu.Unlock()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		delete(windowsSealState, blockerKey)
		windowsSealMu.Unlock()
	})

	called := false
	skipped, err := WithWindowsACLLeaseExclusion(cfgPath, func() error {
		called = true
		return nil
	})
	if err != nil || !skipped || called {
		t.Fatalf("expected retained state entry to skip exclusion, got skipped=%v called=%v err=%v", skipped, called, err)
	}

	windowsSealMu.Lock()
	delete(windowsSealState, blockerKey)
	windowsSealMu.Unlock()

	// 2. While a per-key slot is busy in windowsSealBusy (in-flight seal/unlock),
	// WithWindowsACLLeaseExclusion must wait until the transition settles and
	// then observe the resulting windowsSealState atomically.
	busyKey := windowsSealKey{fallbackPath: blockerNorm}
	busyCh := make(chan struct{})
	windowsSealMu.Lock()
	windowsSealBusy[busyKey] = busyCh
	windowsSealMu.Unlock()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		if ch, ok := windowsSealBusy[busyKey]; ok {
			delete(windowsSealBusy, busyKey)
			close(ch)
		}
		delete(windowsSealState, busyKey)
		windowsSealMu.Unlock()
	})

	done := make(chan bool, 1)
	go func() {
		sk, exErr := WithWindowsACLLeaseExclusion(cliDir, func() error {
			called = true
			return nil
		})
		if exErr != nil {
			t.Errorf("WithWindowsACLLeaseExclusion error: %v", exErr)
		}
		done <- sk
	}()

	select {
	case <-done:
		t.Fatal("WithWindowsACLLeaseExclusion did not wait for in-flight windowsSealBusy slot")
	case <-time.After(40 * time.Millisecond):
	}

	// Simulate SealReadOnlyPath finishing its DACL write and inserting state
	// before releasing the busy slot.
	windowsSealMu.Lock()
	windowsSealState[busyKey] = &windowsSealedState{
		refCount: 1,
		isDir:    true,
		path:     cliDir,
		normPath: blockerNorm,
		aliases:  map[string]struct{}{blockerNorm: {}},
	}
	delete(windowsSealBusy, busyKey)
	close(busyCh)
	windowsSealMu.Unlock()

	select {
	case sk := <-done:
		if !sk || called {
			t.Fatalf("expected exclusion to observe newly inserted lease and skip, got skipped=%v called=%v", sk, called)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("WithWindowsACLLeaseExclusion timed out after busy slot released")
	}

	windowsSealMu.Lock()
	delete(windowsSealState, busyKey)
	windowsSealMu.Unlock()

	// 3. While WithWindowsACLLeaseExclusion holds windowsSealMu inside fn,
	// a concurrent SealReadOnlyPath must serialize behind fn rather than racing.
	entered := make(chan struct{})
	releaseFn := make(chan struct{})
	sealDone := make(chan error, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sk, exErr := WithWindowsACLLeaseExclusion(cliDir, func() error {
			close(entered)
			<-releaseFn
			return nil
		})
		if exErr != nil || sk {
			t.Errorf("expected uncontested exclusion to run fn, got skipped=%v err=%v", sk, exErr)
		}
	}()
	<-entered
	go func() {
		sealDone <- SealReadOnlyPath(cliDir)
	}()
	select {
	case err := <-sealDone:
		t.Fatalf("SealReadOnlyPath completed while WithWindowsACLLeaseExclusion held exclusion: %v", err)
	case <-time.After(40 * time.Millisecond):
	}
	close(releaseFn)
	wg.Wait()
	select {
	case err := <-sealDone:
		if err != nil {
			t.Fatalf("SealReadOnlyPath failed after exclusion released: %v", err)
		}
		t.Cleanup(func() { _ = UnlockPath(cliDir) })
	case <-time.After(2 * time.Second):
		t.Fatal("SealReadOnlyPath timed out after exclusion released")
	}
}
