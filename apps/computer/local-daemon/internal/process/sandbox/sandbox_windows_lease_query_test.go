//go:build windows

package sandbox

import (
	"errors"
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
	useIsolatedWindowsJournalDir(t)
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
	useIsolatedWindowsJournalDir(t)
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
	useIsolatedWindowsJournalDir(t)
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
	exclusionDone := make(chan struct{})
	sealDone := make(chan error, 1)
	var (
		exSkipped bool
		exErr     error
	)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(exclusionDone)
		exSkipped, exErr = WithWindowsACLLeaseExclusion(cliDir, func() error {
			close(entered)
			<-releaseFn
			return nil
		})
	}()
	enterTimer := time.NewTimer(2 * time.Second)
	defer enterTimer.Stop()
	select {
	case <-entered:
	case <-exclusionDone:
		wg.Wait()
		t.Fatalf("expected uncontested exclusion to run fn, got skipped=%v err=%v", exSkipped, exErr)
	case <-enterTimer.C:
		close(releaseFn)
		t.Fatal("timed out waiting for WithWindowsACLLeaseExclusion to enter fn")
	}
	go func() {
		sealDone <- SealReadOnlyPath(cliDir)
	}()
	select {
	case err := <-sealDone:
		close(releaseFn)
		wg.Wait()
		t.Fatalf("SealReadOnlyPath completed while WithWindowsACLLeaseExclusion held exclusion: %v", err)
	case <-time.After(40 * time.Millisecond):
	}
	close(releaseFn)
	wg.Wait()
	if exErr != nil || exSkipped {
		t.Fatalf("expected uncontested exclusion to run fn, got skipped=%v err=%v", exSkipped, exErr)
	}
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

func testWindowsFileIdentityForPath(t *testing.T, path string) WindowsFileIdentity {
	t.Helper()
	target, err := openPinnedWindowsTarget(path, windows.FILE_READ_ATTRIBUTES)
	if err != nil {
		t.Fatalf("openPinnedWindowsTarget(%s): %v", path, err)
	}
	defer target.Close()
	if !target.hasFileID {
		t.Fatalf("expected valid NTFS file identity for %s", path)
	}
	return WindowsFileIdentity{
		VolumeSerialNumber: target.fileID.volumeSerial,
		FileIndexHigh:      target.fileID.fileIndexHigh,
		FileIndexLow:       target.fileID.fileIndexLow,
	}
}

func TestWindowsACLLeaseQueryMatchesByNTFSFileIDAcrossDifferentPaths(t *testing.T) {
	useIsolatedWindowsJournalDir(t)
	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	cliID := testWindowsFileIdentityForPath(t, cliDir)
	cfgID := testWindowsFileIdentityForPath(t, cfgPath)
	unrelatedID := WindowsFileIdentity{VolumeSerialNumber: cliID.VolumeSerialNumber, FileIndexHigh: 0x0000FFFF, FileIndexLow: 0x0000FFFE}

	if err := SealReadOnlyPath(cliDir); err != nil {
		t.Fatalf("SealReadOnlyPath: %v", err)
	}
	t.Cleanup(func() { _ = UnlockPath(cliDir) })

	// Query through a completely different subst/aliased path string supplying
	// the pinned NTFS File-ID (either target or ancestor).
	const substPath = `Z:\aliased-context\cli`
	if !HasActiveWindowsACLLease(substPath, cliID) {
		t.Fatal("expected HasActiveWindowsACLLease to match active seal by NTFS File-ID across aliased path")
	}
	if !HasActiveWindowsACLLease(substPath, unrelatedID, cliID) {
		t.Fatal("expected HasActiveWindowsACLLease to match active seal by ancestor NTFS File-ID")
	}
	called := false
	skipped, err := WithWindowsACLLeaseExclusionWithFileIDs(substPath, []WindowsFileIdentity{unrelatedID, cliID}, func() error {
		called = true
		return nil
	})
	if err != nil || !skipped || called {
		t.Fatalf("WithWindowsACLLeaseExclusionWithFileIDs = (skipped=%v, called=%v, err=%v), want (true, false, nil)", skipped, called, err)
	}

	// Verify scoped exclusion checks an individually sealed child File-ID under
	// the already-held windowsSealMu without deadlocking.
	if err := UnlockPath(cliDir); err != nil {
		t.Fatalf("UnlockPath(cliDir): %v", err)
	}
	if err := SealReadOnlyPath(cfgPath); err != nil {
		t.Fatalf("SealReadOnlyPath(cfgPath): %v", err)
	}
	t.Cleanup(func() { _ = UnlockPath(cfgPath) })

	var childMatched, unrelatedMatched bool
	skipped, err = WithWindowsACLLeaseExclusionScoped(substPath, []WindowsFileIdentity{cliID}, func(hasActiveFileID func(WindowsFileIdentity) bool) error {
		childMatched = hasActiveFileID(cfgID)
		unrelatedMatched = hasActiveFileID(unrelatedID)
		return nil
	})
	if err != nil || skipped {
		t.Fatalf("WithWindowsACLLeaseExclusionScoped(substPath, cliID) = (skipped=%v, err=%v), want (false, nil)", skipped, err)
	}
	if !childMatched || unrelatedMatched {
		t.Fatalf("scoped child check = (child=%v, unrelated=%v), want (true, false)", childMatched, unrelatedMatched)
	}
}

func TestWindowsACLLeaseQueryHonorsPersistentJournalEntries(t *testing.T) {
	journalDir := useIsolatedWindowsJournalDir(t)
	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	otherDir := filepath.Join(t.TempDir(), "unrelated-cli")
	if err := os.MkdirAll(otherDir, 0o700); err != nil {
		t.Fatalf("mkdir otherDir: %v", err)
	}
	cliID := testWindowsFileIdentityForPath(t, cliDir)
	otherID := testWindowsFileIdentityForPath(t, otherDir)

	owner, err := currentWindowsLeaseOwner()
	if err != nil {
		t.Fatalf("currentWindowsLeaseOwner: %v", err)
	}
	store := openWindowsACLJournalStore(journalDir)
	baseline := windowsACLJournalEntry{
		CanonicalPath:      cliDir,
		NormalizedPath:     normalizeWindowsSealPath(cliDir),
		IsDir:              true,
		VolumeSerialNumber: cliID.VolumeSerialNumber,
		FileIndexHigh:      cliID.FileIndexHigh,
		FileIndexLow:       cliID.FileIndexLow,
		OriginalSDDL:       "D:P(A;OICI;FA;;;SY)",
		OriginalProtected:  true,
	}

	// 1. Live peer owner preserved by RecoverStaleWindowsACLLeases (with ZERO
	// in-process windowsSealState entries!) must block repair both by path and
	// by NTFS File-ID even after recovery latches.
	reg, err := store.registerOwner(baseline, owner.withMode(windowsSealModeReadOnly), nil)
	if err != nil {
		t.Fatalf("registerOwner(live): %v", err)
	}
	if err := RecoverStaleWindowsACLLeases(); err != nil {
		t.Fatalf("RecoverStaleWindowsACLLeases(live): %v", err)
	}
	assertWindowsACLRepairBlocked(t, cliDir)
	if !HasActiveWindowsACLLease(`Z:\different-drive\cli`, cliID) {
		t.Fatal("expected persistent live-owner journal entry to match by NTFS File-ID")
	}
	if HasActiveWindowsACLLease(otherDir, otherID) {
		t.Fatal("unrelated directory falsely blocked by another directory's valid journal entry")
	}

	// 2. Unknown/elevated owner preserved by RecoverStaleWindowsACLLeases must
	// also block repair.
	prevLiveness := windowsProcessLivenessFn
	windowsProcessLivenessFn = func(int, uint64) windowsProcessLiveness { return windowsProcessUnknown }
	t.Cleanup(func() { windowsProcessLivenessFn = prevLiveness })
	if err := RecoverStaleWindowsACLLeases(); err != nil {
		t.Fatalf("RecoverStaleWindowsACLLeases(unknown): %v", err)
	}
	if isWindowsACLRecoveryLatched(journalDir) {
		t.Fatal("expected recovery latch to stay cleared for unknown-liveness owner")
	}
	assertWindowsACLRepairBlocked(t, cliDir)
	windowsProcessLivenessFn = prevLiveness

	if err := os.Remove(filepath.Join(journalDir, reg.filename)); err != nil {
		t.Fatalf("remove live journal: %v", err)
	}

	// 3. Corrupt, oversize (>64 KiB), and legacy-v1 missing-File-ID journal
	// files must all fail closed for any target.
	for _, tc := range []struct {
		name    string
		content []byte
	}{
		{"corrupt", []byte("{corrupt")},
		{"oversize", []byte(`{"pad":"` + strings.Repeat("x", maxWindowsACLLeaseJournalBytes+128) + `"}`)},
		{"legacy_v1", []byte(`{"version":1,"canonical_path":"C:\\legacy\\cli","normalized_path":"c:\\legacy\\cli","is_dir":true,"orig_sddl":"D:","was_protected":false,"owner_pid":999,"owner_create_time":1234}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			badFile := filepath.Join(journalDir, tc.name+".json")
			if err := os.WriteFile(badFile, tc.content, 0o600); err != nil {
				t.Fatalf("write %s: %v", tc.name, err)
			}
			t.Cleanup(func() { _ = os.Remove(badFile) })
			assertWindowsACLRepairBlocked(t, otherDir)
		})
	}
}

func TestWindowsACLLeaseQueryPendingJournalOpsSyncOwnerModeAndRemoveOwner(t *testing.T) {
	journalDir := useIsolatedWindowsJournalDir(t)
	idA := WindowsFileIdentity{VolumeSerialNumber: 0x10203040, FileIndexHigh: 0x00000001, FileIndexLow: 0x0000AA01}
	idB := WindowsFileIdentity{VolumeSerialNumber: 0x10203040, FileIndexHigh: 0x00000001, FileIndexLow: 0x0000BB02}
	canonicalA := `C:\State\ctx-a\workspace\.teamhub\cli`
	aliasA := `C:\State\CTX-A~1\workspace\.teamhub\cli`
	canonicalB := `C:\State\ctx-b\workspace\.teamhub\cli`
	aliasB := `C:\State\CTX-B~1\workspace\.teamhub\cli`

	keyA := windowsPendingJournalOpKey{journalDir: normalizeWindowsSealPath(journalDir), entryID: idA.JournalEntryID(), kind: windowsPendingJournalOpSyncOwnerMode}
	keyB := windowsPendingJournalOpKey{journalDir: normalizeWindowsSealPath(journalDir), entryID: idB.JournalEntryID(), kind: windowsPendingJournalOpRemoveOwner}
	idC := WindowsFileIdentity{VolumeSerialNumber: 0x10203040, FileIndexHigh: 0x00000001, FileIndexLow: 0x0000CC03}
	keyC := windowsPendingJournalOpKey{journalDir: normalizeWindowsSealPath(journalDir), entryID: idC.JournalEntryID(), kind: windowsPendingJournalOpSyncOwnerMode}

	windowsSealMu.Lock()
	windowsPendingJournalOps[keyA] = windowsPendingJournalOp{
		kind:          windowsPendingJournalOpSyncOwnerMode,
		key:           windowsSealKey{fileID: toInternalWindowsFileIdentity(idA), hasFileID: true},
		journalDir:    journalDir,
		entryID:       idA.JournalEntryID(),
		canonicalPath: canonicalA,
		aliases:       []string{aliasA},
		fileID:        toInternalWindowsFileIdentity(idA),
		hasFileID:     true,
	}
	windowsPendingJournalOps[keyB] = windowsPendingJournalOp{
		kind:          windowsPendingJournalOpRemoveOwner,
		key:           windowsSealKey{fileID: toInternalWindowsFileIdentity(idB), hasFileID: true},
		journalDir:    journalDir,
		entryID:       idB.JournalEntryID(),
		canonicalPath: canonicalB,
		aliases:       []string{aliasB},
		fileID:        toInternalWindowsFileIdentity(idB),
		hasFileID:     true,
	}
	// File-ID-only op with empty canonicalPath and empty aliases must still
	// match solely via op.key (NTFS File-ID).
	windowsPendingJournalOps[keyC] = windowsPendingJournalOp{
		kind:       windowsPendingJournalOpSyncOwnerMode,
		key:        windowsSealKey{fileID: toInternalWindowsFileIdentity(idC), hasFileID: true},
		journalDir: journalDir,
		entryID:    idC.JournalEntryID(),
	}
	windowsSealMu.Unlock()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		delete(windowsPendingJournalOps, keyA)
		delete(windowsPendingJournalOps, keyB)
		delete(windowsPendingJournalOps, keyC)
		windowsSealMu.Unlock()
	})

	// Match by NTFS File-ID even when queried via an unrelated path string.
	if !HasActiveWindowsACLLease(`Z:\unmapped-a`, idA) {
		t.Fatal("SyncOwnerMode pending op did not match by NTFS File-ID")
	}
	if !HasActiveWindowsACLLease(`Z:\unmapped-b`, idB) {
		t.Fatal("RemoveOwner pending op did not match by NTFS File-ID")
	}
	if !HasActiveWindowsACLLease(`Z:\unmapped-c`, idC) {
		t.Fatal("File-ID-only pending op with empty paths did not match by op.key")
	}
	// Match by populated canonicalPath and aliases.
	for _, p := range []string{canonicalA, aliasA, filepath.Join(canonicalA, "token"), canonicalB, aliasB} {
		assertWindowsACLRepairBlocked(t, p)
	}
	// Unrelated path + File-ID must not match.
	otherID := WindowsFileIdentity{VolumeSerialNumber: 0x10203040, FileIndexHigh: 0x00000009, FileIndexLow: 0x0000CCCC}
	if HasActiveWindowsACLLease(`C:\State\ctx-c\workspace\.teamhub\cli`, otherID) {
		t.Fatal("unrelated path/File-ID matched SyncOwnerMode/RemoveOwner pending ops")
	}
}

func TestWindowsPendingJournalOpEnqueuePopulatesPathAliasesAndFileID(t *testing.T) {
	journalDir := useIsolatedWindowsJournalDir(t)
	windowsSealMu.Lock()
	prevSchedule := windowsPendingRetrySchedule
	windowsPendingRetrySchedule = nil
	clear(windowsPendingJournalOps)
	wakePendingRetryWorkerLocked()
	windowsSealMu.Unlock()
	mustWaitForWindowsRetryWorkerIdle(t)
	t.Cleanup(func() {
		windowsSealMu.Lock()
		clear(windowsPendingJournalOps)
		wakePendingRetryWorkerLocked()
		windowsSealMu.Unlock()
		waitForWindowsRetryWorkerIdle(t)
		windowsSealMu.Lock()
		windowsPendingRetrySchedule = prevSchedule
		windowsSealMu.Unlock()
	})

	// 1. RemoveOwner via handleStaleAliasUnlock populates canonicalPath,
	// aliases, and NTFS File-ID on the queued op.
	t.Run("remove_owner_populates_metadata", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "stale-cli")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Normalize to the canonical long path so runners with 8.3 temp
		// directories (e.g. RUNNER~1) record a single alias and deterministically
		// exercise handleStaleAliasUnlock's removeOwnerOnly -> RemoveOwner queue
		// path instead of the surviving-alias finishTransitionWithSlot branch.
		if longDir := expandWindowsLongPathAlias(dir); longDir != "" {
			dir = longDir
		}
		filePath := filepath.Join(dir, "config.json")
		if err := os.WriteFile(filePath, []byte(`{}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if longFile := expandWindowsLongPathAlias(filePath); longFile != "" {
			filePath = longFile
		}
		fileID := testWindowsFileIdentityForPath(t, filePath)
		if err := SealReadOnlyPath(filePath); err != nil {
			t.Fatalf("SealReadOnlyPath: %v", err)
		}
		t.Cleanup(func() {
			sealKey := makeWindowsSealKey(filePath, toInternalWindowsFileIdentity(fileID), true)
			windowsSealMu.Lock()
			if st, ok := windowsSealState[sealKey]; ok {
				st.closePinHandle()
				deleteWindowsSealEntryLocked(sealKey, st)
			}
			windowsSealMu.Unlock()
		})
		if err := os.Remove(filePath); err != nil {
			t.Fatalf("Remove sealed file: %v", err)
		}

		prevRemove := windowsACLJournalRemoveFn
		windowsACLJournalRemoveFn = func(string) error { return errors.New("injected unlink failure") }
		t.Cleanup(func() { windowsACLJournalRemoveFn = prevRemove })

		if err := UnlockPath(filePath); err == nil {
			t.Fatal("expected UnlockPath on deleted file to return journal remove error")
		}

		opKey := windowsPendingJournalOpKey{
			journalDir: normalizeWindowsSealPath(journalDir),
			entryID:    fileID.JournalEntryID(),
			kind:       windowsPendingJournalOpRemoveOwner,
		}
		windowsSealMu.Lock()
		op, ok := windowsPendingJournalOps[opKey]
		windowsSealMu.Unlock()
		if !ok {
			t.Fatalf("expected queued RemoveOwner op for %s", fileID.JournalEntryID())
		}
		if strings.TrimSpace(op.canonicalPath) == "" || !op.key.hasFileID || !op.hasFileID {
			t.Fatalf("RemoveOwner op missing path or File-ID metadata: %+v", op)
		}
		// Remove journal file on disk so we prove HasActiveWindowsACLLease
		// matches the queued op itself (both by path and by File-ID).
		_ = os.Remove(filepath.Join(journalDir, fileID.JournalEntryID()+".json"))
		if !HasActiveWindowsACLLease(filePath) {
			t.Fatal("queued RemoveOwner op did not match by populated path")
		}
		if !HasActiveWindowsACLLease(`Z:\mapped-drive\file`, fileID) {
			t.Fatal("queued RemoveOwner op did not match by NTFS File-ID")
		}
		windowsSealMu.Lock()
		delete(windowsPendingJournalOps, opKey)
		windowsSealMu.Unlock()
	})

	// 2. SyncOwnerMode via failed ParentPin -> ReadOnly upgrade rollback
	// populates canonicalPath, aliases, and NTFS File-ID on the queued op.
	t.Run("sync_owner_mode_populates_metadata", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "upgrade-cli")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		dirID := testWindowsFileIdentityForPath(t, dir)
		lease, _, err := sealParentPinPathLease(dir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease: %v", err)
		}
		t.Cleanup(func() { _ = releaseWindowsSealLease(lease) })

		prevApply := applyWindowsSDDLToHandleFn
		prevWrite := windowsACLJournalWriteFn
		writeCount := 0
		applyWindowsSDDLToHandleFn = func(windows.Handle, string, windows.SECURITY_INFORMATION) error {
			return errors.New("injected apply failure")
		}
		windowsACLJournalWriteFn = func(path string, data []byte, overwrite bool) error {
			writeCount++
			if writeCount >= 2 {
				return errors.New("injected rollback write failure")
			}
			return newWindowsACLJournalStore(journalDir).writeFn(path, data, overwrite)
		}
		t.Cleanup(func() {
			applyWindowsSDDLToHandleFn = prevApply
			windowsACLJournalWriteFn = prevWrite
		})

		if err := SealReadOnlyPath(dir); err == nil {
			t.Fatal("expected SealReadOnlyPath upgrade to fail on injected apply + rollback error")
		}

		opKey := windowsPendingJournalOpKey{
			journalDir: normalizeWindowsSealPath(journalDir),
			entryID:    dirID.JournalEntryID(),
			kind:       windowsPendingJournalOpSyncOwnerMode,
		}
		windowsSealMu.Lock()
		op, ok := windowsPendingJournalOps[opKey]
		windowsSealMu.Unlock()
		if !ok {
			t.Fatalf("expected queued SyncOwnerMode op for %s", dirID.JournalEntryID())
		}
		if strings.TrimSpace(op.canonicalPath) == "" || !op.key.hasFileID || !op.hasFileID {
			t.Fatalf("SyncOwnerMode op missing path or File-ID metadata: %+v", op)
		}
		windowsSealMu.Lock()
		delete(windowsPendingJournalOps, opKey)
		windowsSealMu.Unlock()
	})
}
