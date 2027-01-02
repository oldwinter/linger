//go:build windows

package sandbox

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

const (
	windowsACLJournalSubdir   = "LingerSandboxACLJournal"
	windowsProcessStillActive = uint32(259)
)

var (
	windowsProcessOwnerOnce sync.Once
	windowsProcessOwner     windowsACLLeaseJournalOwner
	windowsProcessOwnerErr  error

	windowsJournalDirMu      sync.Mutex
	windowsJournalConfigured string

	windowsJournalRecoveryMu   sync.Mutex
	windowsJournalCurrentGen   = make(map[string]uint64)
	windowsJournalRecoveredGen = make(map[string]uint64)

	// Test seams; never mutated in production.
	windowsACLJournalDirFn          = defaultWindowsACLJournalDir
	windowsProcessLivenessFn        = probeWindowsProcessLiveness
	openWindowsProcessForLivenessFn = openWindowsProcessForLiveness
	getWindowsProcessExitCodeFn     = getWindowsProcessExitCode
	getWindowsProcessCreateTimeFn   = getWindowsProcessCreateTime
	closeWindowsProcessHandleFn     = windows.CloseHandle
	verifyWindowsBaselineHandleFn   = verifyHandleMatchesBaseline
	windowsACLJournalWriteFn        func(path string, data []byte, overwrite bool) error
	windowsACLJournalRemoveFn       func(path string) error
)

// ConfigureWindowsACLJournalDir sets the directory used to persist Windows ACL
// lease baseline journals (and returns the previously configured path). Passing
// an empty string restores the default user-cache directory.
func ConfigureWindowsACLJournalDir(dir string) string {
	cleaned := strings.TrimSpace(dir)
	if cleaned != "" {
		cleaned = filepath.Clean(cleaned)
	}
	windowsJournalDirMu.Lock()
	prev := windowsJournalConfigured
	windowsJournalConfigured = cleaned
	windowsJournalDirMu.Unlock()
	return prev
}

func defaultWindowsACLJournalDir() (string, error) {
	windowsJournalDirMu.Lock()
	configured := windowsJournalConfigured
	windowsJournalDirMu.Unlock()
	if configured != "" {
		return configured, nil
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && strings.TrimSpace(cacheDir) != "" {
		return filepath.Join(filepath.Clean(cacheDir), windowsACLJournalSubdir), nil
	}
	tempDir := strings.TrimSpace(os.TempDir())
	if tempDir == "" {
		return "", errors.New("cannot resolve Windows ACL journal directory")
	}
	return filepath.Join(filepath.Clean(tempDir), windowsACLJournalSubdir), nil
}

func openWindowsACLJournalStore(dir string) windowsACLJournalStore {
	store := newWindowsACLJournalStore(dir)
	if windowsACLJournalWriteFn != nil {
		store.writeFn = windowsACLJournalWriteFn
	}
	if windowsACLJournalRemoveFn != nil {
		store.removeFn = windowsACLJournalRemoveFn
	}
	return store
}

func currentWindowsLeaseOwner() (windowsACLLeaseJournalOwner, error) {
	windowsProcessOwnerOnce.Do(func() {
		pid := os.Getpid()
		var created, exited, kernel, userTime windows.Filetime
		if err := windows.GetProcessTimes(windows.CurrentProcess(), &created, &exited, &kernel, &userTime); err != nil {
			windowsProcessOwnerErr = fmt.Errorf("query current process creation time: %w", err)
			return
		}
		stamp := uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
		if stamp == 0 {
			windowsProcessOwnerErr = errors.New("current process creation time is zero")
			return
		}
		var nonce [16]byte
		if _, err := rand.Read(nonce[:]); err != nil {
			windowsProcessOwnerErr = fmt.Errorf("generate journal instance id: %w", err)
			return
		}
		windowsProcessOwner = windowsACLLeaseJournalOwner{
			PID:          pid,
			CreationTime: stamp,
			InstanceID:   hex.EncodeToString(nonce[:]),
			Mode:         windowsSealModeReadOnly.String(),
		}
	})
	return windowsProcessOwner, windowsProcessOwnerErr
}

func openWindowsProcessForLiveness(pid uint32) (windows.Handle, error) {
	return windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
}

func getWindowsProcessExitCode(handle windows.Handle) (uint32, error) {
	var code uint32
	err := windows.GetExitCodeProcess(handle, &code)
	return code, err
}

func getWindowsProcessCreateTime(handle windows.Handle) (uint64, error) {
	var created, exited, kernel, userTime windows.Filetime
	if err := windows.GetProcessTimes(handle, &created, &exited, &kernel, &userTime); err != nil {
		return 0, err
	}
	return uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime), nil
}

// probeWindowsProcessLiveness conservatively classifies a recorded (pid,
// createTime) generation into Alive, Dead, or Unknown. ERROR_ACCESS_DENIED and
// other indeterminate OS errors always return windowsProcessUnknown so recovery
// never strips an active lease belonging to an elevated or restricted peer.
func probeWindowsProcessLiveness(pid int, createTime uint64) windowsProcessLiveness {
	if pid < 1 || uint64(pid) > uint64(^uint32(0)) || createTime == 0 {
		return windowsProcessUnknown
	}
	if self, selfErr := currentWindowsLeaseOwner(); selfErr == nil && pid == self.PID {
		if createTime == self.CreationTime {
			return windowsProcessAlive
		}
		return windowsProcessDead
	}

	handle, err := openWindowsProcessForLivenessFn(uint32(pid))
	if err != nil {
		if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
			return windowsProcessDead
		}
		return windowsProcessUnknown
	}
	defer func() { _ = closeWindowsProcessHandleFn(handle) }()

	exitCode, err := getWindowsProcessExitCodeFn(handle)
	if err != nil {
		return windowsProcessUnknown
	}
	if exitCode != windowsProcessStillActive {
		return windowsProcessDead
	}

	stamp, err := getWindowsProcessCreateTimeFn(handle)
	if err != nil || stamp == 0 {
		return windowsProcessUnknown
	}
	if stamp != createTime {
		return windowsProcessDead
	}
	return windowsProcessAlive
}

func canLatchWindowsACLRecoveryDone(summary windowsACLRecoverySummary, recErr error) bool {
	return recErr == nil &&
		summary.Failed == 0 &&
		summary.SkippedUnknownOwner == 0 &&
		summary.SkippedActive == 0
}

func invalidateWindowsACLRecoveryLatch(dir string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	windowsJournalCurrentGen[normDir]++
	delete(windowsJournalRecoveredGen, normDir)
	windowsJournalRecoveryMu.Unlock()
}

func beginWindowsACLRecoverySweep(dir string, skipIfLatched bool) (startGen uint64, alreadyDone bool) {
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	defer windowsJournalRecoveryMu.Unlock()
	startGen = windowsJournalCurrentGen[normDir]
	if skipIfLatched {
		if latchedGen, ok := windowsJournalRecoveredGen[normDir]; ok && latchedGen == startGen {
			return startGen, true
		}
	}
	return startGen, false
}

// finishWindowsACLRecoverySweep updates the generation-guarded recovery latch:
// it latches completion ONLY if recovery succeeded with zero errors/unknowns/
// skipped-active entries AND no concurrent invalidation or lease registration
// bumped the directory generation while the sweep was in flight.
func finishWindowsACLRecoverySweep(dir string, startGen uint64, summary windowsACLRecoverySummary, recErr error) {
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	defer windowsJournalRecoveryMu.Unlock()
	if canLatchWindowsACLRecoveryDone(summary, recErr) {
		if windowsJournalCurrentGen[normDir] == startGen {
			windowsJournalRecoveredGen[normDir] = startGen
		}
		return
	}
	windowsJournalCurrentGen[normDir]++
	delete(windowsJournalRecoveredGen, normDir)
}

func isWindowsACLRecoveryLatched(dir string) bool {
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	defer windowsJournalRecoveryMu.Unlock()
	latchedGen, ok := windowsJournalRecoveredGen[normDir]
	return ok && latchedGen == windowsJournalCurrentGen[normDir]
}

// ensureWindowsACLJournalRecovered runs startup recovery for the active journal
// directory and latches completion ONLY under a matching monotonic generation
// when recovery finishes cleanly with zero failures, zero unknown probes, and
// zero skipped active reconciliations.
func ensureWindowsACLJournalRecovered() error {
	dir, err := windowsACLJournalDirFn()
	if err != nil || strings.TrimSpace(dir) == "" {
		return err
	}
	startGen, alreadyDone := beginWindowsACLRecoverySweep(dir, true)
	if alreadyDone {
		return nil
	}
	summary, recErr := recoverWindowsACLLeasesFromDir(dir)
	finishWindowsACLRecoverySweep(dir, startGen, summary, recErr)
	return recErr
}

// RecoverStaleWindowsACLLeases scans the persistent Windows ACL lease journal
// under file-free per-object cross-process mutexes, prunes confirmed-dead
// owners while conservatively skipping alive or indeterminate owners,
// reconciles dead ReadOnly peers alongside active local ParentPin leases,
// verifies exact NTFS File-ID across all persisted aliases without following
// reparse points, restores pre-seal DACLs when zero owners remain, and removes
// recovered or obsolete journal entries.
func RecoverStaleWindowsACLLeases() error {
	dir, err := windowsACLJournalDirFn()
	if err != nil {
		return err
	}
	startGen, _ := beginWindowsACLRecoverySweep(dir, false)
	summary, recErr := recoverWindowsACLLeasesFromDir(dir)
	finishWindowsACLRecoverySweep(dir, startGen, summary, recErr)
	return recErr
}

func recoverWindowsACLLeasesFromDir(dir string) (windowsACLRecoverySummary, error) {
	if strings.TrimSpace(dir) == "" {
		return windowsACLRecoverySummary{}, errors.New("Windows ACL journal directory is empty")
	}
	store := openWindowsACLJournalStore(dir)
	// Enforce strict global lock order: in-process keySlot -> cross-process
	// named mutex -> windowsSealMu.
	beforeEntryLock := func(entry windowsACLJournalEntry) func() {
		expectedID := windowsFileIdentity{
			volumeSerial:  entry.VolumeSerialNumber,
			fileIndexHigh: entry.FileIndexHigh,
			fileIndexLow:  entry.FileIndexLow,
		}
		key := makeWindowsSealKey(entry.CanonicalPath, expectedID, isValidWindowsFileIdentity(expectedID))
		return acquireWindowsSealKeySlot(key)
	}
	summary, recErr := recoverWindowsACLJournalEntries(
		store,
		windowsProcessLivenessFn,
		beforeEntryLock,
		downgradeJournalEntryOnWindowsLocked,
		restoreJournalEntryOnWindowsLocked,
	)
	if summary.Recovered > 0 || summary.Downgraded > 0 {
		if childErr := RetryPendingUnlocks(); childErr != nil {
			summary.Failed++
			recErr = errors.Join(recErr, childErr)
		}
	}
	return summary, recErr
}

// downgradeJournalEntryOnWindowsLocked reconciles a dead cross-process ReadOnly
// peer when surviving owners hold only ParentPin, including when our own local
// process holds an active ParentPin on the same directory.
func downgradeJournalEntryOnWindowsLocked(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
	expectedID := windowsFileIdentity{
		volumeSerial:  entry.VolumeSerialNumber,
		fileIndexHigh: entry.FileIndexHigh,
		fileIndexLow:  entry.FileIndexLow,
	}
	if !isValidWindowsFileIdentity(expectedID) {
		return windowsACLRecoveryFailed, errInvalidWindowsFileIdentity
	}
	if strings.TrimSpace(entry.ParentPinSDDL) == "" {
		return windowsACLRecoveryFailed, errors.New("Windows ACL journal ParentPin SDDL is empty")
	}
	key := makeWindowsSealKey(entry.CanonicalPath, expectedID, true)

	hasLocalPin := false
	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok {
		switch {
		case state.effectiveReadOnlyRefs() > 0 || state.reconcilingReadOnly:
			windowsSealMu.Unlock()
			return windowsACLRecoverySkippedActive, nil
		case state.parentPinRefs > 0:
			if hasActiveSealedAncestorLocked(key, state) {
				windowsSealMu.Unlock()
				return windowsACLRecoverySkippedActive, nil
			}
			hasLocalPin = true
		}
	}
	windowsSealMu.Unlock()

	gone, err := verifyAndRestoreWindowsDACLWithAliases(
		entry.CanonicalPath,
		entry.Aliases,
		entry.ParentPinSDDL,
		true,
		expectedID,
		true,
		entry.IsDir,
		true,
	)
	if gone {
		return windowsACLRecoveryTargetMissing, nil
	}
	if err == nil {
		if hasLocalPin {
			windowsSealMu.Lock()
			if state, ok := windowsSealState[key]; ok && state.desiredMode() == windowsSealModeParentPin {
				state.appliedMode = windowsSealModeParentPin
				state.awaitingPeerAncestor = false
				state.pendingRestore = false
				state.deferredByAncestor = false
			}
			windowsSealMu.Unlock()
		}
		return windowsACLRecoveryRestored, nil
	}
	if errors.Is(err, errSealIdentityMismatch) ||
		errors.Is(err, errUnsafeAncestorReparsePoint) ||
		errors.Is(err, errUnsafeTargetReparsePoint) {
		return windowsACLRecoveryIdentityMismatch, nil
	}
	return windowsACLRecoveryFailed, err
}

func restoreJournalEntryOnWindowsLocked(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
	expectedID := windowsFileIdentity{
		volumeSerial:  entry.VolumeSerialNumber,
		fileIndexHigh: entry.FileIndexHigh,
		fileIndexLow:  entry.FileIndexLow,
	}
	if !isValidWindowsFileIdentity(expectedID) {
		return windowsACLRecoveryFailed, errInvalidWindowsFileIdentity
	}
	if strings.TrimSpace(entry.OriginalSDDL) == "" {
		return windowsACLRecoveryFailed, errors.New("Windows ACL journal original SDDL is empty")
	}
	key := makeWindowsSealKey(entry.CanonicalPath, expectedID, true)

	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok && state.refCount > 0 {
		windowsSealMu.Unlock()
		return windowsACLRecoverySkippedActive, nil
	}
	windowsSealMu.Unlock()

	gone, err := verifyAndRestoreWindowsDACLWithAliases(
		entry.CanonicalPath,
		entry.Aliases,
		entry.OriginalSDDL,
		entry.OriginalProtected,
		expectedID,
		true,
		entry.IsDir,
		true,
	)
	if gone {
		return windowsACLRecoveryTargetMissing, nil
	}
	if err == nil {
		return windowsACLRecoveryRestored, nil
	}
	if errors.Is(err, errSealIdentityMismatch) ||
		errors.Is(err, errUnsafeAncestorReparsePoint) ||
		errors.Is(err, errUnsafeTargetReparsePoint) {
		return windowsACLRecoveryIdentityMismatch, nil
	}
	return windowsACLRecoveryFailed, err
}

func deriveWindowsSealedSDDLsFromHandle(handle windows.Handle, isDir bool) (readOnlySDDL, parentPinSDDL string, err error) {
	sd, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return "", "", err
	}
	if sd == nil {
		return "", "", errNilWindowsSD
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return "", "", err
	}
	if dacl == nil {
		return "", "", errNilWindowsDACL
	}
	preserveCallerWriteDAC, err := shouldPreserveCallerWriteDAC(sd, dacl)
	if err != nil {
		return "", "", fmt.Errorf("check windows owner: %w", err)
	}
	readOnlySDDL, err = buildReadOnlySealedSDDL(dacl, isDir, preserveCallerWriteDAC)
	if err != nil {
		return "", "", fmt.Errorf("build read-only DACL: %w", err)
	}
	if isDir {
		parentPinSDDL, err = buildParentPinSealedSDDL(dacl, preserveCallerWriteDAC)
		if err != nil {
			return "", "", fmt.Errorf("build parent-pin DACL: %w", err)
		}
	}
	return readOnlySDDL, parentPinSDDL, nil
}

type windowsACLJournalAcquireResult struct {
	dir           string
	entryID       string
	owner         windowsACLLeaseJournalOwner
	snap          windowsDACLSnapshot
	effectiveMode windowsSealMode
}

// acquireWindowsACLJournalAndApply performs the complete cross-process journal
// read -> fresh baseline capture (ONLY if no existing live journal exists) ->
// owner registration -> effective-mode calculation -> disk SetSecurityInfo ->
// rollback-on-failure sequence strictly INSIDE the file-free per-object mutex.
func acquireWindowsACLJournalAndApply(
	handle windows.Handle,
	cleanPath, normPath string,
	extraAliases []string,
	isDir bool,
	fileID windowsFileIdentity,
	hasFileID bool,
	mode windowsSealMode,
	applyInsideLockFn func(effectiveMode windowsSealMode, snap windowsDACLSnapshot, dir, entryID string, owner windowsACLLeaseJournalOwner) error,
) (windowsACLJournalAcquireResult, error) {
	if !hasFileID || !isValidWindowsFileIdentity(fileID) {
		return windowsACLJournalAcquireResult{}, errInvalidWindowsFileIdentity
	}
	dir, err := windowsACLJournalDirFn()
	if err != nil {
		return windowsACLJournalAcquireResult{}, err
	}
	baseOwner, err := currentWindowsLeaseOwner()
	if err != nil {
		return windowsACLJournalAcquireResult{}, err
	}
	owner := baseOwner.withMode(mode)
	initialAliases, aliasErr := mergeWindowsJournalAliasesChecked(nil, cleanPath, extraAliases...)
	if aliasErr != nil {
		return windowsACLJournalAcquireResult{}, aliasErr
	}
	entry := windowsACLJournalEntry{
		Version:            windowsACLJournalSchemaVersion,
		CanonicalPath:      cleanPath,
		NormalizedPath:     normPath,
		Aliases:            initialAliases,
		IsDir:              isDir,
		VolumeSerialNumber: fileID.volumeSerial,
		FileIndexHigh:      fileID.fileIndexHigh,
		FileIndexLow:       fileID.fileIndexLow,
	}
	entryID := entry.entryID()

	var resolvedSnap windowsDACLSnapshot
	verifyHandleID := func() error {
		curID, validID, curIsDir, idErr := fileIdentityFromHandle(handle)
		if idErr != nil {
			return idErr
		}
		if !validID || curID != fileID || curIsDir != isDir {
			return errSealIdentityMismatch
		}
		return nil
	}

	reg, err := openWindowsACLJournalStore(dir).acquireOwnerAndApply(
		entry,
		owner,
		windowsProcessLivenessFn,
		windowsACLJournalAcquireHooks{
			captureFreshBaselineFn: func() (windowsACLJournalCapturedBaseline, error) {
				if idErr := verifyHandleID(); idErr != nil {
					return windowsACLJournalCapturedBaseline{}, idErr
				}
				snap, snapErr := snapshotWindowsDACLFromHandle(handle, isDir)
				if snapErr != nil {
					return windowsACLJournalCapturedBaseline{}, snapErr
				}
				resolvedSnap = snap
				return windowsACLJournalCapturedBaseline{
					origSDDL:      snap.origSDDL,
					origProtected: snap.wasProtected,
					parentPinSDDL: snap.parentPinSDDL,
				}, nil
			},
			deriveExistingSDDLsFn: func(existing windowsACLJournalEntry) (string, error) {
				if idErr := verifyHandleID(); idErr != nil {
					return "", idErr
				}
				roSDDL, pinSDDL, drvErr := deriveWindowsSealedSDDLsFromHandle(handle, isDir)
				if drvErr != nil {
					return "", drvErr
				}
				if isDir && existing.ParentPinSDDL != "" {
					pinSDDL = existing.ParentPinSDDL
				}
				// Strictly preserve the existing immutable baseline descriptor;
				// never overwrite OriginalSDDL/OriginalProtected from current disk.
				resolvedSnap = windowsDACLSnapshot{
					origSDDL:      existing.OriginalSDDL,
					wasProtected:  existing.OriginalProtected,
					readOnlySDDL:  roSDDL,
					parentPinSDDL: pinSDDL,
				}
				return pinSDDL, nil
			},
			applyInsideLockFn: func(effectiveMode windowsSealMode, activeEntry windowsACLJournalEntry) error {
				resolvedSnap.origSDDL = activeEntry.OriginalSDDL
				resolvedSnap.wasProtected = activeEntry.OriginalProtected
				if isDir && activeEntry.ParentPinSDDL != "" {
					resolvedSnap.parentPinSDDL = activeEntry.ParentPinSDDL
				}
				if applyInsideLockFn == nil {
					return nil
				}
				return applyInsideLockFn(effectiveMode, resolvedSnap, dir, entryID, owner)
			},
			rollbackIfSoleOwnerFn: func(origSDDL string, origProtected bool) (bool, error) {
				if verifyErr := verifyWindowsBaselineHandleFn(handle, isDir, origSDDL, origProtected); verifyErr != nil {
					if restoreErr := restoreWindowsDACLWithRetry(handle, cleanPath, origSDDL, origProtected); restoreErr != nil {
						return false, fmt.Errorf("retain Windows ACL journal %s after failed seal rollback: %w", entryID, errors.Join(verifyErr, restoreErr))
					}
				}
				return true, nil
			},
		},
	)
	if err != nil {
		if errors.Is(err, errWindowsJournalRollbackFailed) {
			enqueuePendingJournalOp(windowsPendingJournalOp{
				kind:          windowsPendingJournalOpRollbackAcquire,
				key:           makeWindowsSealKey(cleanPath, fileID, hasFileID),
				journalDir:    dir,
				entryID:       entryID,
				owner:         owner,
				aliases:       append([]string(nil), entry.Aliases...),
				canonicalPath: cleanPath,
				origSDDL:      resolvedSnap.origSDDL,
				origProtected: resolvedSnap.wasProtected,
				fileID:        fileID,
				hasFileID:     hasFileID,
				isDir:         isDir,
			})
		}
		return windowsACLJournalAcquireResult{}, err
	}
	return windowsACLJournalAcquireResult{
		dir:           dir,
		entryID:       reg.entryID,
		owner:         owner,
		snap:          resolvedSnap,
		effectiveMode: reg.effectiveMode,
	}, nil
}

func verifyHandleMatchesBaseline(handle windows.Handle, isDir bool, origSDDL string, wasProtected bool) error {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read current security descriptor: %w", err)
	}
	if sd == nil {
		return errNilWindowsSD
	}
	control, _, err := sd.Control()
	if err != nil {
		return err
	}
	curProtected := control&windows.SE_DACL_PROTECTED != 0
	if curProtected != wasProtected {
		return fmt.Errorf("protection bit changed (got protected=%v, want %v)", curProtected, wasProtected)
	}
	if wasProtected {
		if extractWindowsSDDLDACLSection(sd.String()) != extractWindowsSDDLDACLSection(origSDDL) {
			return errors.New("protected DACL differs from baseline")
		}
		return nil
	}
	curDACL, _, err := sd.DACL()
	if err != nil {
		return err
	}
	curRestoreSDDL, err := buildUnprotectedRestoreSDDL(curDACL, isDir)
	if err != nil {
		return err
	}
	if curRestoreSDDL != origSDDL {
		return errors.New("unprotected explicit DACL differs from baseline")
	}
	return nil
}
