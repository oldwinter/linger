//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

type windowsSealLease struct {
	key       windowsSealKey
	fileID    windowsFileIdentity
	hasFileID bool
	path      string
	normPath  string
	isDir     bool
}

type windowsSealedState struct {
	refCount           int
	pendingRestore     bool
	deferredByAncestor bool
	origSDDL           string
	wasProtected       bool
	isDir              bool
	fileID             windowsFileIdentity
	hasFileID          bool
	path               string
	normPath           string
	aliases            map[string]struct{}
}

const windowsSealModifyAccess = windows.FILE_READ_ATTRIBUTES | windows.READ_CONTROL | windows.WRITE_DAC

var (
	windowsSealMu             sync.Mutex
	windowsSealState          = make(map[windowsSealKey]*windowsSealedState)
	windowsSealPathToKey      = make(map[string]windowsSealKey)
	windowsSealBusy           = make(map[windowsSealKey]chan struct{})
	windowsPendingRetryActive bool

	// Bounded retry schedules and test seams; never mutated in production.
	restoreRetryBackoffs        = []time.Duration{10 * time.Millisecond, 25 * time.Millisecond, 50 * time.Millisecond}
	windowsPendingRetrySchedule = []time.Duration{100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second}
	lstatWindowsSealFn          = os.Lstat
	sealReadOnlyPathLeaseFn     = sealReadOnlyPathLease
	releaseWindowsSealLeaseFn   = releaseWindowsSealLease
	restoreWindowsDACLHandleFn  = restoreWindowsDACLHandle
)

// acquireWindowsSealKeySlot serializes Win32 DACL operations on the same
// windowsSealKey without holding windowsSealMu across I/O or retry backoffs.
// Callers never hold more than one key slot at a time, eliminating deadlocks
// while letting distinct targets seal, unlock, and retry concurrently.
func acquireWindowsSealKeySlot(key windowsSealKey) func() {
	for {
		windowsSealMu.Lock()
		waitCh, busy := windowsSealBusy[key]
		if !busy {
			done := make(chan struct{})
			windowsSealBusy[key] = done
			windowsSealMu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					windowsSealMu.Lock()
					delete(windowsSealBusy, key)
					close(done)
					windowsSealMu.Unlock()
				})
			}
		}
		windowsSealMu.Unlock()
		<-waitCh
	}
}

// SealReadOnlyPath seals an existing file or directory on Windows by pinning
// every ancestor directory (rejecting ancestor junctions/symlinks), opening a
// single handle on the target, monotonically attenuating its DACL (whitelisting
// only read/execute rights on non-SYSTEM allow ACEs), and snapshotting its
// original DACL and inheritance state so UnlockPath can restore it without
// permanent ACL damage. Concurrent seals on the same NTFS object share one
// reference count and snapshot.
func SealReadOnlyPath(path string) error {
	_, _, err := sealReadOnlyPathLease(path)
	return err
}

func sealReadOnlyPathLease(path string) (windowsSealLease, bool, error) {
	clean, err := canonicalCleanWindowsPath(path)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	if _, statErr := lstatWindowsSealFn(clean); statErr != nil {
		return windowsSealLease{}, false, statErr
	}
	target, err := openPinnedWindowsTarget(clean, windowsSealModifyAccess)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	defer target.Close()
	if target.isNameSurrogate {
		return windowsSealLease{}, false, fmt.Errorf("%w (%s)", errUnsafeTargetReparsePoint, target.cleanPath)
	}
	if target.isAppExecLink {
		return windowsSealLease{}, true, nil
	}

	normPath := normalizeWindowsSealPath(target.cleanPath)
	key := makeWindowsSealKey(target.cleanPath, target.fileID, target.hasFileID)
	lease := windowsSealLease{
		key:       key,
		fileID:    target.fileID,
		hasFileID: target.hasFileID,
		path:      target.cleanPath,
		normPath:  normPath,
		isDir:     target.isDir,
	}

	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok {
		if state.refCount > 0 {
			state.refCount++
			state.pendingRestore = false
			state.deferredByAncestor = false
			recordWindowsSealAliasLocked(key, state, normPath)
			windowsSealMu.Unlock()
			return lease, false, nil
		}
		if state.pendingRestore || state.deferredByAncestor {
			// Reuse the true pre-seal snapshot rather than snapshotting the
			// already-sealed DACL currently on disk.
			state.refCount = 1
			state.pendingRestore = false
			state.deferredByAncestor = false
			state.path = target.cleanPath
			state.normPath = normPath
			recordWindowsSealAliasLocked(key, state, normPath)
			windowsSealMu.Unlock()
			return lease, false, nil
		}
	}
	windowsSealMu.Unlock()

	// Snapshot and apply sealed DACL outside windowsSealMu while holding the
	// per-key slot so distinct targets proceed without global contention.
	origSDDL, wasProtected, sealedSDDL, err := snapshotAndBuildReadOnlySDDLFromHandle(target.handle, target.isDir)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	if err := applyWindowsSDDLToHandle(target.handle, sealedSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		return windowsSealLease{}, false, err
	}

	windowsSealMu.Lock()
	state := &windowsSealedState{
		refCount:     1,
		origSDDL:     origSDDL,
		wasProtected: wasProtected,
		isDir:        target.isDir,
		fileID:       target.fileID,
		hasFileID:    target.hasFileID,
		path:         target.cleanPath,
		normPath:     normPath,
		aliases:      map[string]struct{}{normPath: {}},
	}
	windowsSealState[key] = state
	windowsSealPathToKey[normPath] = key
	windowsSealMu.Unlock()
	return lease, false, nil
}

// UnlockPath releases one seal reference on a Windows file or directory
// previously sealed with SealReadOnlyPath. It pins all ancestor directories
// before resolving NTFS file identity so an ancestor junction cannot redirect
// UnlockPath onto an unrelated sealed target. When the final reference drops,
// it verifies identity and restores the original DACL on a single pinned
// handle. If an active strict ancestor directory is still sealed, restoration
// is deferred until the last sealed ancestor unlocks. If no active snapshot
// exists, UnlockPath is a strict no-op.
func UnlockPath(path string) error {
	clean, err := canonicalCleanWindowsPath(path)
	if err != nil {
		return err
	}
	normPath := normalizeWindowsSealPath(clean)
	if _, statErr := lstatWindowsSealFn(clean); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return handleDeletedAlias(normPath)
		}
		return statErr
	}

	target, openErr := openPinnedWindowsTarget(clean, windows.FILE_READ_ATTRIBUTES)
	if openErr != nil {
		if errors.Is(openErr, errUnsafeAncestorReparsePoint) {
			return openErr
		}
		if isWindowsNotFoundError(openErr) {
			return handleDeletedAlias(normPath)
		}
		// Fallback to path-mapped key only on non-security lookup errors so a
		// transiently unreadable handle still attempts verified restore.
		return unlockByResolvedOrMapped(clean, normPath, windowsFileIdentity{}, false)
	}
	fileID := target.fileID
	hasFileID := target.hasFileID
	isReparse := target.isNameSurrogate || target.isAppExecLink
	target.Close()

	if isReparse {
		return unlockReparseReplacement(normPath)
	}
	return unlockByResolvedOrMapped(clean, normPath, fileID, hasFileID)
}

func unlockReparseReplacement(normPath string) error {
	windowsSealMu.Lock()
	prevKey, mapped := windowsSealPathToKey[normPath]
	windowsSealMu.Unlock()
	if !mapped {
		return nil
	}
	return handleIdentityMismatch(prevKey, normPath)
}

func unlockByResolvedOrMapped(clean, normPath string, fileID windowsFileIdentity, hasFileID bool) error {
	windowsSealMu.Lock()
	if hasFileID {
		currentKey := makeWindowsSealKey(clean, fileID, true)
		if _, ok := windowsSealState[currentKey]; ok {
			windowsSealMu.Unlock()
			return releaseWindowsSealKey(currentKey, clean)
		}
	}
	if prevKey, mapped := windowsSealPathToKey[normPath]; mapped {
		prevState, exists := windowsSealState[prevKey]
		if !exists {
			delete(windowsSealPathToKey, normPath)
			windowsSealMu.Unlock()
			return nil
		}
		mismatch := hasFileID && prevState.hasFileID && prevState.fileID != fileID
		windowsSealMu.Unlock()
		if mismatch {
			return handleIdentityMismatch(prevKey, normPath)
		}
		return releaseWindowsSealKey(prevKey, clean)
	}
	windowsSealMu.Unlock()
	return nil
}

// RetryPendingUnlocks retries DACL restoration for any Windows seals whose
// final unlock failed transiently or whose blocking ancestor has since
// unlocked. It executes Win32 I/O and retry backoffs outside windowsSealMu
// (serialized per key) shallowest-first and returns any remaining errors.
func RetryPendingUnlocks() error {
	return drainReadyUnlocks()
}

func releaseDeferredChildren() error {
	return drainReadyUnlocks()
}

func drainReadyUnlocks() error {
	type readyEntry struct {
		key   windowsSealKey
		path  string
		depth int
	}
	windowsSealMu.Lock()
	var ready []readyEntry
	for key, state := range windowsSealState {
		if state.refCount != 0 {
			continue
		}
		if !state.pendingRestore && !state.deferredByAncestor {
			continue
		}
		if hasActiveSealedAncestorLocked(key, state) {
			continue
		}
		ready = append(ready, readyEntry{
			key:   key,
			path:  state.path,
			depth: windowsPathDepth(state.normPath),
		})
	}
	windowsSealMu.Unlock()
	if len(ready) == 0 {
		return nil
	}
	sort.Slice(ready, func(i, j int) bool {
		if ready[i].depth != ready[j].depth {
			return ready[i].depth < ready[j].depth
		}
		if len(ready[i].path) != len(ready[j].path) {
			return len(ready[i].path) < len(ready[j].path)
		}
		return ready[i].path < ready[j].path
	})
	var errs []error
	for _, entry := range ready {
		if err := releaseReadyKey(entry.key, entry.path); err != nil {
			errs = append(errs, fmt.Errorf("unlock %s: %w", entry.path, err))
		}
	}
	return errors.Join(errs...)
}

func releaseWindowsSealLease(lease windowsSealLease) error {
	return releaseWindowsSealKey(lease.key, lease.path)
}

func releaseWindowsSealKey(key windowsSealKey, targetPath string) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if !ok {
		windowsSealMu.Unlock()
		return nil
	}
	if state.refCount > 1 {
		state.refCount--
		windowsSealMu.Unlock()
		return nil
	}
	if hasActiveSealedAncestorLocked(key, state) {
		state.refCount = 0
		state.deferredByAncestor = true
		state.pendingRestore = false
		windowsSealMu.Unlock()
		return nil
	}
	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasDir := state.isDir
	origSDDL := state.origSDDL
	wasProtected := state.wasProtected
	fileID := state.fileID
	hasFileID := state.hasFileID
	windowsSealMu.Unlock()

	return finishRestoreWithSlot(key, releaseSlot, restorePath, wasDir, origSDDL, wasProtected, fileID, hasFileID)
}

func releaseReadyKey(key windowsSealKey, targetPath string) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if !ok || state.refCount != 0 || hasActiveSealedAncestorLocked(key, state) ||
		(!state.pendingRestore && !state.deferredByAncestor) {
		windowsSealMu.Unlock()
		return nil
	}
	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasDir := state.isDir
	origSDDL := state.origSDDL
	wasProtected := state.wasProtected
	fileID := state.fileID
	hasFileID := state.hasFileID
	windowsSealMu.Unlock()

	return finishRestoreWithSlot(key, releaseSlot, restorePath, wasDir, origSDDL, wasProtected, fileID, hasFileID)
}

func finishRestoreWithSlot(
	key windowsSealKey,
	releaseSlot func(),
	restorePath string,
	wasDir bool,
	origSDDL string,
	wasProtected bool,
	fileID windowsFileIdentity,
	hasFileID bool,
) error {
	defer releaseSlot()
	gone, err := verifyAndRestoreWindowsDACL(restorePath, origSDDL, wasProtected, fileID, hasFileID)

	triggerDeferred := false
	windowsSealMu.Lock()
	state, ok := windowsSealState[key]
	if ok {
		switch {
		case gone || err == nil:
			deleteWindowsSealEntryLocked(key, state)
			triggerDeferred = wasDir
			err = nil
		case errors.Is(err, errSealIdentityMismatch):
			deleteWindowsSealEntryLocked(key, state)
			triggerDeferred = wasDir
		default:
			state.refCount = 0
			state.pendingRestore = true
			state.deferredByAncestor = false
			state.path = restorePath
			schedulePendingRestoreRetryLocked()
		}
	}
	windowsSealMu.Unlock()
	// Release this key's slot before draining deferred descendants so no
	// goroutine ever holds more than one key slot at once.
	releaseSlot()

	if triggerDeferred {
		if childErr := releaseDeferredChildren(); childErr != nil {
			if err != nil {
				return errors.Join(err, childErr)
			}
			return childErr
		}
	}
	return err
}

func hasActiveSealedAncestorLocked(selfKey windowsSealKey, child *windowsSealedState) bool {
	for candKey, cand := range windowsSealState {
		if candKey == selfKey || !cand.isDir || (cand.refCount <= 0 && !cand.pendingRestore) {
			continue
		}
		if ancestorMatchesChildLocked(cand.normPath, child) {
			return true
		}
		for candAlias := range cand.aliases {
			if ancestorMatchesChildLocked(candAlias, child) {
				return true
			}
		}
	}
	return false
}

func ancestorMatchesChildLocked(ancestorNorm string, child *windowsSealedState) bool {
	if isStrictWindowsAncestor(ancestorNorm, child.normPath) {
		return true
	}
	for childAlias := range child.aliases {
		if isStrictWindowsAncestor(ancestorNorm, childAlias) {
			return true
		}
	}
	return false
}

func handleDeletedAlias(normPath string) error {
	windowsSealMu.Lock()
	key, ok := windowsSealPathToKey[normPath]
	windowsSealMu.Unlock()
	if !ok {
		return nil
	}

	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()
	windowsSealMu.Lock()
	mappedKey, ok := windowsSealPathToKey[normPath]
	if !ok || mappedKey != key {
		windowsSealMu.Unlock()
		return nil
	}
	state, exists := windowsSealState[key]
	if !exists {
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return nil
	}
	if state.refCount > 1 {
		state.refCount--
		// Remove the deleted alias so repeated UnlockPath calls on the same
		// deleted path cannot drain active aliases' refCount to zero.
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return nil
	}
	wasDir := state.isDir
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()
	releaseSlot()

	if wasDir {
		return releaseDeferredChildren()
	}
	return nil
}

func handleIdentityMismatch(key windowsSealKey, normPath string) error {
	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()
	windowsSealMu.Lock()
	mappedKey, ok := windowsSealPathToKey[normPath]
	if !ok || mappedKey != key {
		windowsSealMu.Unlock()
		return nil
	}
	state, exists := windowsSealState[key]
	if !exists {
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return nil
	}
	if state.refCount > 1 {
		state.refCount--
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		windowsSealMu.Unlock()
		return errSealIdentityMismatch
	}
	wasDir := state.isDir
	deleteWindowsSealEntryLocked(key, state)
	windowsSealMu.Unlock()
	releaseSlot()

	if wasDir {
		if childErr := releaseDeferredChildren(); childErr != nil {
			return errors.Join(errSealIdentityMismatch, childErr)
		}
	}
	return errSealIdentityMismatch
}

func verifyAndRestoreWindowsDACL(cleanPath, origSDDL string, wasProtected bool, expectedID windowsFileIdentity, checkID bool) (gone bool, err error) {
	if _, statErr := lstatWindowsSealFn(cleanPath); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return true, nil
		}
		return false, statErr
	}
	target, err := openPinnedWindowsTarget(cleanPath, windowsSealModifyAccess)
	if err != nil {
		if isWindowsNotFoundError(err) {
			return true, nil
		}
		return false, err
	}
	defer target.Close()

	if target.isNameSurrogate || target.isAppExecLink {
		return false, errSealIdentityMismatch
	}
	if checkID && (!target.hasFileID || target.fileID != expectedID) {
		return false, errSealIdentityMismatch
	}
	restoreErr := restoreWindowsDACLWithRetry(target.handle, target.cleanPath, origSDDL, wasProtected)
	if restoreErr != nil && isWindowsNotFoundError(restoreErr) {
		return true, nil
	}
	return false, restoreErr
}

func restoreWindowsDACLWithRetry(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
	err := restoreWindowsDACLHandleFn(handle, cleanPath, origSDDL, wasProtected)
	if err == nil || isWindowsNotFoundError(err) {
		return err
	}
	for _, backoff := range restoreRetryBackoffs {
		if backoff > 0 {
			time.Sleep(backoff)
		}
		err = restoreWindowsDACLHandleFn(handle, cleanPath, origSDDL, wasProtected)
		if err == nil || isWindowsNotFoundError(err) {
			return err
		}
	}
	return err
}

func restoreWindowsDACLHandle(handle windows.Handle, _ string, origSDDL string, wasProtected bool) error {
	var flag windows.SECURITY_INFORMATION = windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	if wasProtected {
		flag = windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return applyWindowsSDDLToHandle(handle, origSDDL, flag)
}

func isWindowsNotFoundError(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}

func schedulePendingRestoreRetryLocked() {
	if windowsPendingRetryActive || len(windowsPendingRetrySchedule) == 0 {
		return
	}
	schedule := append([]time.Duration(nil), windowsPendingRetrySchedule...)
	windowsPendingRetryActive = true
	go func() {
		cleared := false
		defer func() {
			if !cleared {
				windowsSealMu.Lock()
				windowsPendingRetryActive = false
				windowsSealMu.Unlock()
			}
		}()
		for _, delay := range schedule {
			if delay > 0 {
				time.Sleep(delay)
			}
			windowsSealMu.Lock()
			if !hasPendingRestoresLocked() {
				windowsPendingRetryActive = false
				cleared = true
				windowsSealMu.Unlock()
				return
			}
			windowsSealMu.Unlock()

			_ = RetryPendingUnlocks()

			windowsSealMu.Lock()
			if !hasPendingRestoresLocked() {
				windowsPendingRetryActive = false
				cleared = true
				windowsSealMu.Unlock()
				return
			}
			windowsSealMu.Unlock()
		}
		windowsSealMu.Lock()
		windowsPendingRetryActive = false
		cleared = true
		windowsSealMu.Unlock()
	}()
}

func hasPendingRestoresLocked() bool {
	for key, state := range windowsSealState {
		if state.refCount == 0 && (state.pendingRestore || state.deferredByAncestor) && !hasActiveSealedAncestorLocked(key, state) {
			return true
		}
	}
	return false
}

func recordWindowsSealAliasLocked(key windowsSealKey, state *windowsSealedState, normPath string) {
	if state.aliases == nil {
		state.aliases = make(map[string]struct{}, 2)
	}
	state.aliases[normPath] = struct{}{}
	windowsSealPathToKey[normPath] = key
}

func deleteWindowsSealEntryLocked(key windowsSealKey, state *windowsSealedState) {
	delete(windowsSealState, key)
	if state == nil {
		return
	}
	for alias := range state.aliases {
		if mapped, ok := windowsSealPathToKey[alias]; ok && mapped == key {
			delete(windowsSealPathToKey, alias)
		}
	}
	if mapped, ok := windowsSealPathToKey[state.normPath]; ok && mapped == key {
		delete(windowsSealPathToKey, state.normPath)
	}
}
