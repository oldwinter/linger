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

	windowsJournalDirMu        sync.Mutex
	windowsJournalConfigured   string
	windowsJournalRecoveryMu   sync.Mutex
	windowsJournalRecoveredDir = make(map[string]struct{})

	// Test seams; never mutated in production.
	windowsACLJournalDirFn          = defaultWindowsACLJournalDir
	windowsProcessLivenessFn        = probeWindowsProcessLiveness
	openWindowsProcessForLivenessFn = openWindowsProcessForLiveness
	getWindowsProcessExitCodeFn     = getWindowsProcessExitCode
	getWindowsProcessCreateTimeFn   = getWindowsProcessCreateTime
	closeWindowsProcessHandleFn     = windows.CloseHandle
	verifyWindowsBaselineHandleFn   = verifyHandleMatchesBaseline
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
	return recErr == nil && summary.Failed == 0 && summary.SkippedUnknownOwner == 0
}

// ensureWindowsACLJournalRecovered runs startup recovery for the active journal
// directory and latches completion ONLY when recovery finishes with zero
// failures AND zero indeterminate (windowsProcessUnknown) owner probes. Any
// transient error or ERROR_ACCESS_DENIED probe leaves the latch unset so
// subsequent calls can re-probe cleanly.
func ensureWindowsACLJournalRecovered() error {
	dir, err := windowsACLJournalDirFn()
	if err != nil || strings.TrimSpace(dir) == "" {
		return err
	}
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	if _, done := windowsJournalRecoveredDir[normDir]; done {
		windowsJournalRecoveryMu.Unlock()
		return nil
	}
	windowsJournalRecoveryMu.Unlock()

	summary, recErr := recoverWindowsACLLeasesFromDir(dir)
	if canLatchWindowsACLRecoveryDone(summary, recErr) {
		windowsJournalRecoveryMu.Lock()
		windowsJournalRecoveredDir[normDir] = struct{}{}
		windowsJournalRecoveryMu.Unlock()
	}
	return recErr
}

// RecoverStaleWindowsACLLeases scans the persistent Windows ACL lease journal
// under per-object cross-process locks, prunes confirmed-dead owners while
// conservatively skipping alive or indeterminate owners, reconciles mixed
// ReadOnly/ParentPin peer modes on crash, verifies exact NTFS File-ID without
// following reparse points, restores pre-seal DACLs when zero owners remain,
// and removes recovered or obsolete journal entries.
func RecoverStaleWindowsACLLeases() error {
	dir, err := windowsACLJournalDirFn()
	if err != nil {
		return err
	}
	summary, recErr := recoverWindowsACLLeasesFromDir(dir)
	if canLatchWindowsACLRecoveryDone(summary, recErr) {
		normDir := normalizeWindowsSealPath(dir)
		windowsJournalRecoveryMu.Lock()
		windowsJournalRecoveredDir[normDir] = struct{}{}
		windowsJournalRecoveryMu.Unlock()
	}
	return recErr
}

func recoverWindowsACLLeasesFromDir(dir string) (windowsACLRecoverySummary, error) {
	if strings.TrimSpace(dir) == "" {
		return windowsACLRecoverySummary{}, errors.New("Windows ACL journal directory is empty")
	}
	store := openWindowsACLJournalStore(dir)
	// Enforce strict global lock order: in-process keySlot -> cross-process
	// <entryID>.lock -> windowsSealMu.
	beforeEntryLock := func(entry windowsACLJournalEntry) func() {
		expectedID := windowsFileIdentity{
			volumeSerial:  entry.VolumeSerialNumber,
			fileIndexHigh: entry.FileIndexHigh,
			fileIndexLow:  entry.FileIndexLow,
		}
		key := makeWindowsSealKey(entry.CanonicalPath, expectedID, isValidWindowsFileIdentity(expectedID))
		return acquireWindowsSealKeySlot(key)
	}
	return recoverWindowsACLJournalEntries(
		store,
		windowsProcessLivenessFn,
		beforeEntryLock,
		downgradeJournalEntryOnWindowsLocked,
		restoreJournalEntryOnWindowsLocked,
	)
}

func downgradeJournalEntryOnWindowsLocked(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
	return applyJournalRecoveryTargetOnWindowsLocked(entry, entry.ParentPinSDDL, true)
}

func restoreJournalEntryOnWindowsLocked(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
	return applyJournalRecoveryTargetOnWindowsLocked(entry, entry.OriginalSDDL, entry.OriginalProtected)
}

func applyJournalRecoveryTargetOnWindowsLocked(entry windowsACLJournalEntry, targetSDDL string, targetProtected bool) (windowsACLRecoveryOutcome, error) {
	expectedID := windowsFileIdentity{
		volumeSerial:  entry.VolumeSerialNumber,
		fileIndexHigh: entry.FileIndexHigh,
		fileIndexLow:  entry.FileIndexLow,
	}
	if !isValidWindowsFileIdentity(expectedID) {
		return windowsACLRecoveryFailed, errInvalidWindowsFileIdentity
	}
	if strings.TrimSpace(targetSDDL) == "" {
		return windowsACLRecoveryFailed, errors.New("Windows ACL journal target SDDL is empty")
	}
	key := makeWindowsSealKey(entry.CanonicalPath, expectedID, true)

	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok && state.refCount > 0 {
		windowsSealMu.Unlock()
		return windowsACLRecoverySkippedActive, nil
	}
	windowsSealMu.Unlock()

	gone, err := verifyAndRestoreWindowsDACL(
		entry.CanonicalPath,
		targetSDDL,
		targetProtected,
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

type windowsACLJournalAcquireResult struct {
	dir           string
	entryID       string
	owner         windowsACLLeaseJournalOwner
	snap          windowsDACLSnapshot
	effectiveMode windowsSealMode
}

// persistWindowsACLJournalBaselineWithCapture acquires the per-object
// cross-process lock BEFORE capturing the fresh on-disk DACL baseline from
// handle so a peer process performing final restore immediately beforehand can
// never cause us to persist a stale sealed DACL as baseline.
func persistWindowsACLJournalBaselineWithCapture(
	handle windows.Handle,
	cleanPath, normPath string,
	isDir bool,
	fileID windowsFileIdentity,
	hasFileID bool,
	mode windowsSealMode,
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
	entry := windowsACLJournalEntry{
		Version:            windowsACLJournalSchemaVersion,
		CanonicalPath:      cleanPath,
		NormalizedPath:     normPath,
		IsDir:              isDir,
		VolumeSerialNumber: fileID.volumeSerial,
		FileIndexHigh:      fileID.fileIndexHigh,
		FileIndexLow:       fileID.fileIndexLow,
	}

	var capturedSnap windowsDACLSnapshot
	reg, err := openWindowsACLJournalStore(dir).registerOwnerWithCapture(
		entry,
		owner,
		windowsProcessLivenessFn,
		func() (windowsACLJournalCapturedBaseline, error) {
			curID, validID, curIsDir, idErr := fileIdentityFromHandle(handle)
			if idErr != nil {
				return windowsACLJournalCapturedBaseline{}, idErr
			}
			if !validID || curID != fileID || curIsDir != isDir {
				return windowsACLJournalCapturedBaseline{}, errSealIdentityMismatch
			}
			snap, snapErr := snapshotWindowsDACLFromHandle(handle, isDir)
			if snapErr != nil {
				return windowsACLJournalCapturedBaseline{}, snapErr
			}
			capturedSnap = snap
			return windowsACLJournalCapturedBaseline{
				origSDDL:      snap.origSDDL,
				origProtected: snap.wasProtected,
				parentPinSDDL: snap.parentPinSDDL,
			}, nil
		},
	)
	if err != nil {
		return windowsACLJournalAcquireResult{}, err
	}
	capturedSnap.origSDDL = reg.origSDDL
	capturedSnap.wasProtected = reg.origProtected
	if isDir && reg.parentPinSDDL != "" && capturedSnap.parentPinSDDL == "" {
		capturedSnap.parentPinSDDL = reg.parentPinSDDL
	}
	return windowsACLJournalAcquireResult{
		dir:           dir,
		entryID:       reg.entryID,
		owner:         owner,
		snap:          capturedSnap,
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
		if sd.String() != origSDDL {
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

// rollbackFailedInitialSealJournal runs when the initial SetSecurityInfo fails
// after journal registration. Under the per-object cross-process lock it
// preserves any peer live/unknown owners without touching the on-disk DACL;
// when we are the sole remaining owner it verifies that the on-disk DACL is
// still at baseline (or restores it first) BEFORE deleting the journal. If
// on-disk state cannot be verified clean, the journal entry is retained for
// crash recovery and the failure is returned. Any journal delete error is also
// propagated.
func rollbackFailedInitialSealJournal(
	handle windows.Handle,
	cleanPath string,
	isDir bool,
	journalDir, journalEntryID string,
	owner windowsACLLeaseJournalOwner,
	origSDDL string,
	wasProtected bool,
) error {
	verifyOrRestore := func(baselineSDDL string, baselineProtected bool) (bool, error) {
		if verifyErr := verifyWindowsBaselineHandleFn(handle, isDir, baselineSDDL, baselineProtected); verifyErr != nil {
			if restoreErr := restoreWindowsDACLWithRetry(handle, cleanPath, baselineSDDL, baselineProtected); restoreErr != nil {
				return false, fmt.Errorf("retain Windows ACL journal %s after failed seal rollback: %w", journalEntryID, errors.Join(verifyErr, restoreErr))
			}
		}
		return true, nil
	}
	if strings.TrimSpace(journalDir) == "" || strings.TrimSpace(journalEntryID) == "" {
		_, err := verifyOrRestore(origSDDL, wasProtected)
		return err
	}
	_, _, err := openWindowsACLJournalStore(journalDir).releaseOwnerAndRestore(
		journalEntryID,
		owner,
		origSDDL,
		wasProtected,
		windowsProcessLivenessFn,
		nil,
		verifyOrRestore,
	)
	if err != nil {
		return fmt.Errorf("rollback Windows ACL journal %s: %w", journalEntryID, err)
	}
	return nil
}
