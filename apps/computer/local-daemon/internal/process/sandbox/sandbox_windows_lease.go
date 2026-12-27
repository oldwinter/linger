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

var (
	windowsSealMu             sync.Mutex
	windowsSealState          = make(map[windowsSealKey]*windowsSealedState)
	windowsSealPathToKey      = make(map[string]windowsSealKey)
	windowsPendingRetryActive bool

	// Bounded retry schedules and test seams; never mutated in production.
	restoreRetryBackoffs        = []time.Duration{10 * time.Millisecond, 25 * time.Millisecond, 50 * time.Millisecond}
	windowsPendingRetrySchedule = []time.Duration{100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second}
	lstatWindowsSealFn          = os.Lstat
	sealReadOnlyPathLeaseFn     = sealReadOnlyPathLease
	releaseWindowsSealLeaseFn   = releaseWindowsSealLease
	restoreWindowsDACLHandleFn  = restoreWindowsDACLHandle
)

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
	target, err := openPinnedWindowsTarget(clean, windows.READ_CONTROL|windows.WRITE_DAC)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	defer target.Close()
	if target.skip {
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

	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()

	if state, ok := windowsSealState[key]; ok {
		if state.refCount > 0 {
			state.refCount++
			state.pendingRestore = false
			state.deferredByAncestor = false
			recordWindowsSealAliasLocked(key, state, normPath)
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
			return lease, false, nil
		}
	}

	origSDDL, wasProtected, sealedSDDL, err := snapshotAndBuildReadOnlySDDLFromHandle(target.handle, target.isDir)
	if err != nil {
		return windowsSealLease{}, false, err
	}
	if err := applyWindowsSDDLToHandle(target.handle, sealedSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		return windowsSealLease{}, false, err
	}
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
	return lease, false, nil
}

// UnlockPath releases one seal reference on a Windows file or directory
// previously sealed with SealReadOnlyPath. When the final reference drops, it
// pins ancestors, opens the target handle, verifies NTFS file identity, and
// restores the original DACL on that same handle. If an active strict ancestor
// directory is still sealed, restoration is deferred until the last sealed
// ancestor unlocks. If no active snapshot exists, UnlockPath is a strict no-op.
func UnlockPath(path string) error {
	clean, err := canonicalCleanWindowsPath(path)
	if err != nil {
		return err
	}
	normPath := normalizeWindowsSealPath(clean)
	if _, statErr := lstatWindowsSealFn(clean); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			windowsSealMu.Lock()
			defer windowsSealMu.Unlock()
			return handleDeletedAliasLocked(normPath)
		}
		return statErr
	}

	currentID, hasCurrentID := lookupWindowsFileIdentity(clean)

	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()

	if hasCurrentID {
		currentKey := makeWindowsSealKey(clean, currentID, true)
		if _, ok := windowsSealState[currentKey]; ok {
			return releaseWindowsSealKeyLocked(currentKey, clean)
		}
	}
	if prevKey, mapped := windowsSealPathToKey[normPath]; mapped {
		if prevState, exists := windowsSealState[prevKey]; exists {
			if hasCurrentID && prevState.hasFileID && prevState.fileID != currentID {
				return handleIdentityMismatchLocked(prevKey, prevState, normPath)
			}
			// Transient lookupWindowsFileIdentity failure or fallback-key entry:
			// still attempt handle-pinned verified restore via the mapped key.
			return releaseWindowsSealKeyLocked(prevKey, clean)
		}
		delete(windowsSealPathToKey, normPath)
	}
	return nil
}

// RetryPendingUnlocks retries DACL restoration for any Windows seals whose
// final unlock failed transiently. It attempts every pending entry shallowest
// first, deletes entries that succeed (or whose original object is gone or
// replaced), and returns any remaining errors joined together.
func RetryPendingUnlocks() error {
	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()
	return retryPendingUnlocksLocked()
}

func retryPendingUnlocksLocked() error {
	type pendingEntry struct {
		key   windowsSealKey
		path  string
		depth int
	}
	entries := make([]pendingEntry, 0)
	for key, state := range windowsSealState {
		if state.refCount == 0 && state.pendingRestore && !hasActiveSealedAncestorLocked(key, state) {
			entries = append(entries, pendingEntry{
				key:   key,
				path:  state.path,
				depth: windowsPathDepth(state.normPath),
			})
		}
	}
	if len(entries) == 0 {
		return nil
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].depth != entries[j].depth {
			return entries[i].depth < entries[j].depth
		}
		if len(entries[i].path) != len(entries[j].path) {
			return len(entries[i].path) < len(entries[j].path)
		}
		return entries[i].path < entries[j].path
	})

	var errs []error
	for _, entry := range entries {
		if err := releaseWindowsSealKeyLocked(entry.key, entry.path); err != nil {
			errs = append(errs, fmt.Errorf("retry unlock %s: %w", entry.path, err))
		}
	}
	return errors.Join(errs...)
}

func releaseWindowsSealLease(lease windowsSealLease) error {
	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()
	return releaseWindowsSealKeyLocked(lease.key, lease.path)
}

func releaseWindowsSealKeyLocked(key windowsSealKey, targetPath string) error {
	state, ok := windowsSealState[key]
	if !ok {
		return nil
	}
	if state.refCount > 1 {
		state.refCount--
		return nil
	}
	// If any strict ancestor directory is still actively sealed, defer restoring
	// this descendant's DACL until the last active sealed ancestor unlocks.
	if hasActiveSealedAncestorLocked(key, state) {
		state.refCount = 0
		state.deferredByAncestor = true
		state.pendingRestore = false
		return nil
	}

	restorePath := targetPath
	if restorePath == "" {
		restorePath = state.path
	}
	wasDir := state.isDir
	gone, err := verifyAndRestoreWindowsDACL(restorePath, state.origSDDL, state.wasProtected, state.fileID, state.hasFileID)
	if gone || err == nil {
		deleteWindowsSealEntryLocked(key, state)
		if wasDir {
			if childErr := releaseDeferredChildrenLocked(); childErr != nil {
				return childErr
			}
		}
		return nil
	}
	if errors.Is(err, errSealIdentityMismatch) {
		deleteWindowsSealEntryLocked(key, state)
		return err
	}
	// Preserve the original DACL snapshot for subsequent retry without leaving
	// a dangling active refCount.
	state.refCount = 0
	state.pendingRestore = true
	state.deferredByAncestor = false
	state.path = restorePath
	schedulePendingRestoreRetryLocked()
	return err
}

func hasActiveSealedAncestorLocked(selfKey windowsSealKey, child *windowsSealedState) bool {
	for candKey, cand := range windowsSealState {
		if candKey == selfKey || !cand.isDir || cand.refCount <= 0 {
			continue
		}
		if isStrictWindowsAncestor(cand.normPath, child.normPath) {
			return true
		}
		for alias := range child.aliases {
			if isStrictWindowsAncestor(cand.normPath, alias) {
				return true
			}
		}
	}
	return false
}

func releaseDeferredChildrenLocked() error {
	type deferredEntry struct {
		key   windowsSealKey
		path  string
		depth int
	}
	var ready []deferredEntry
	for key, state := range windowsSealState {
		if state.refCount == 0 && state.deferredByAncestor && !hasActiveSealedAncestorLocked(key, state) {
			ready = append(ready, deferredEntry{
				key:   key,
				path:  state.path,
				depth: windowsPathDepth(state.normPath),
			})
		}
	}
	if len(ready) == 0 {
		return nil
	}
	sort.Slice(ready, func(i, j int) bool {
		if ready[i].depth != ready[j].depth {
			return ready[i].depth < ready[j].depth
		}
		return ready[i].path < ready[j].path
	})
	var errs []error
	for _, item := range ready {
		if state, ok := windowsSealState[item.key]; ok {
			state.deferredByAncestor = false
		}
		if err := releaseWindowsSealKeyLocked(item.key, item.path); err != nil {
			errs = append(errs, fmt.Errorf("unlock deferred %s: %w", item.path, err))
		}
	}
	return errors.Join(errs...)
}

func handleDeletedAliasLocked(normPath string) error {
	key, ok := windowsSealPathToKey[normPath]
	if !ok {
		return nil
	}
	state, exists := windowsSealState[key]
	if !exists {
		delete(windowsSealPathToKey, normPath)
		return nil
	}
	if state.refCount > 1 {
		state.refCount--
		// Remove the deleted alias so repeated UnlockPath calls on the same
		// deleted path cannot drain active aliases' refCount to zero.
		delete(state.aliases, normPath)
		delete(windowsSealPathToKey, normPath)
		return nil
	}
	deleteWindowsSealEntryLocked(key, state)
	return nil
}

func handleIdentityMismatchLocked(key windowsSealKey, state *windowsSealedState, normPath string) error {
	if state.refCount > 1 {
		state.refCount--
		delete(state.aliases, normPath)
		if mapped, ok := windowsSealPathToKey[normPath]; ok && mapped == key {
			delete(windowsSealPathToKey, normPath)
		}
		return errSealIdentityMismatch
	}
	deleteWindowsSealEntryLocked(key, state)
	return errSealIdentityMismatch
}

func verifyAndRestoreWindowsDACL(cleanPath, origSDDL string, wasProtected bool, expectedID windowsFileIdentity, checkID bool) (gone bool, err error) {
	if _, statErr := lstatWindowsSealFn(cleanPath); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return true, nil
		}
		return false, statErr
	}
	target, err := openPinnedWindowsTarget(cleanPath, windows.READ_CONTROL|windows.WRITE_DAC)
	if err != nil {
		if isWindowsNotFoundError(err) {
			return true, nil
		}
		return false, err
	}
	defer target.Close()

	if target.skip {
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
		defer func() {
			windowsSealMu.Lock()
			windowsPendingRetryActive = false
			windowsSealMu.Unlock()
		}()
		for _, delay := range schedule {
			if delay > 0 {
				time.Sleep(delay)
			}
			windowsSealMu.Lock()
			if !hasPendingRestoresLocked() {
				windowsSealMu.Unlock()
				return
			}
			_ = retryPendingUnlocksLocked()
			done := !hasPendingRestoresLocked()
			windowsSealMu.Unlock()
			if done {
				return
			}
		}
	}()
}

func hasPendingRestoresLocked() bool {
	for _, state := range windowsSealState {
		if state.refCount == 0 && state.pendingRestore {
			return true
		}
	}
	return false
}

func recordWindowsSealAliasLocked(key windowsSealKey, state *windowsSealedState, normPath string) {
	if state.aliases == nil {
		state.aliases = make(map[string]struct{})
	}
	state.aliases[normPath] = struct{}{}
	windowsSealPathToKey[normPath] = key
}

func deleteWindowsSealEntryLocked(key windowsSealKey, state *windowsSealedState) {
	delete(windowsSealState, key)
	for alias := range state.aliases {
		if mapped, ok := windowsSealPathToKey[alias]; ok && mapped == key {
			delete(windowsSealPathToKey, alias)
		}
	}
}
