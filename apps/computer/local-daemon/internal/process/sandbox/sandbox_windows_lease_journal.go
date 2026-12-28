//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

const windowsACLJournalSubdir = "LingerSandboxACLJournal"

var (
	windowsProcessOwnerOnce sync.Once
	windowsProcessOwnerPID  int
	windowsProcessOwnerTime uint64
	windowsProcessOwnerErr  error

	windowsJournalRecoveryMu   sync.Mutex
	windowsJournalRecoveredDir = make(map[string]struct{})

	// Test seams; never mutated in production.
	windowsACLJournalDirFn = defaultWindowsACLJournalDir
	windowsProcessAliveFn  = isWindowsProcessAlive
)

func defaultWindowsACLJournalDir() (string, error) {
	if cacheDir, err := os.UserCacheDir(); err == nil && strings.TrimSpace(cacheDir) != "" {
		return filepath.Join(filepath.Clean(cacheDir), windowsACLJournalSubdir), nil
	}
	tempDir := strings.TrimSpace(os.TempDir())
	if tempDir == "" {
		return "", errors.New("cannot resolve Windows ACL journal directory")
	}
	return filepath.Join(filepath.Clean(tempDir), windowsACLJournalSubdir), nil
}

func currentWindowsProcessOwner() (int, uint64, error) {
	windowsProcessOwnerOnce.Do(func() {
		windowsProcessOwnerPID = os.Getpid()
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
		windowsProcessOwnerTime = stamp
	})
	return windowsProcessOwnerPID, windowsProcessOwnerTime, windowsProcessOwnerErr
}

// isWindowsProcessAlive reports whether the recorded (pid, createTime) process
// generation is still alive. Comparing GetProcessTimes creation FILETIME
// ensures a reused PID after process exit or reboot is recognized as dead.
func isWindowsProcessAlive(pid int, createTime uint64) bool {
	if pid < 1 || uint64(pid) > uint64(^uint32(0)) || createTime == 0 {
		return false
	}
	selfPID, selfCreateTime, selfErr := currentWindowsProcessOwner()
	if selfErr == nil && pid == selfPID {
		return createTime == selfCreateTime
	}

	const queryAccess = windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.SYNCHRONIZE
	handle, err := windows.OpenProcess(queryAccess, false, uint32(pid))
	if err != nil {
		if errors.Is(err, windows.ERROR_INVALID_PARAMETER) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return false
		}
		// Unknown transient kernel error: stay conservative and skip recovery.
		return true
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	waitState, waitErr := windows.WaitForSingleObject(handle, 0)
	if waitErr != nil {
		return true
	}
	if waitState == windows.WAIT_OBJECT_0 {
		return false
	}

	var created, exited, kernel, userTime windows.Filetime
	if err := windows.GetProcessTimes(handle, &created, &exited, &kernel, &userTime); err != nil {
		return true
	}
	stamp := uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
	return stamp == createTime
}

func ensureWindowsACLJournalRecovered() {
	dir, err := windowsACLJournalDirFn()
	if err != nil || strings.TrimSpace(dir) == "" {
		return
	}
	normDir := normalizeWindowsSealPath(dir)
	windowsJournalRecoveryMu.Lock()
	if _, done := windowsJournalRecoveredDir[normDir]; done {
		windowsJournalRecoveryMu.Unlock()
		return
	}
	windowsJournalRecoveredDir[normDir] = struct{}{}
	windowsJournalRecoveryMu.Unlock()

	_, _ = recoverWindowsACLLeasesFromDir(dir)
}

// RecoverStaleWindowsACLLeases scans the persistent Windows ACL lease journal
// for entries owned by dead processes (verified by PID + creation FILETIME),
// verifies each target's NTFS file identity without following reparse points,
// restores the original pre-seal DACL (including unprotected inheritance when
// applicable), and removes recovered or obsolete journal entries.
func RecoverStaleWindowsACLLeases() error {
	dir, err := windowsACLJournalDirFn()
	if err != nil {
		return err
	}
	_, recErr := recoverWindowsACLLeasesFromDir(dir)
	return recErr
}

func recoverWindowsACLLeasesFromDir(dir string) (windowsACLRecoverySummary, error) {
	if strings.TrimSpace(dir) == "" {
		return windowsACLRecoverySummary{}, errors.New("Windows ACL journal directory is empty")
	}
	store := newWindowsACLJournalStore(dir)
	return recoverWindowsACLJournalEntries(store, windowsProcessAliveFn, restoreJournalEntryOnWindows)
}

func restoreJournalEntryOnWindows(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
	expectedID := windowsFileIdentity{
		volumeSerial:  entry.VolumeSerialNumber,
		fileIndexHigh: entry.FileIndexHigh,
		fileIndexLow:  entry.FileIndexLow,
	}
	key := makeWindowsSealKey(entry.CanonicalPath, expectedID, entry.HasFileID)

	releaseSlot := acquireWindowsSealKeySlot(key)
	defer releaseSlot()

	windowsSealMu.Lock()
	if state, ok := windowsSealState[key]; ok && state.refCount > 0 {
		windowsSealMu.Unlock()
		return windowsACLRecoverySkippedActive, nil
	}
	windowsSealMu.Unlock()

	gone, err := verifyAndRestoreWindowsDACL(
		entry.CanonicalPath,
		entry.OrigSDDL,
		entry.WasProtected,
		expectedID,
		entry.HasFileID,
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

func persistWindowsACLJournalBaseline(
	cleanPath, normPath string,
	isDir bool,
	fileID windowsFileIdentity,
	hasFileID bool,
	origSDDL string,
	wasProtected bool,
) (string, string, error) {
	dir, err := windowsACLJournalDirFn()
	if err != nil {
		return "", "", err
	}
	pid, createTime, err := currentWindowsProcessOwner()
	if err != nil {
		return "", "", err
	}
	entry := windowsACLJournalEntry{
		Version:            windowsACLJournalSchemaVersion,
		CanonicalPath:      cleanPath,
		NormalizedPath:     normPath,
		IsDir:              isDir,
		HasFileID:          hasFileID && isValidWindowsFileIdentity(fileID),
		VolumeSerialNumber: fileID.volumeSerial,
		FileIndexHigh:      fileID.fileIndexHigh,
		FileIndexLow:       fileID.fileIndexLow,
		OrigSDDL:           origSDDL,
		WasProtected:       wasProtected,
		OwnerPID:           pid,
		OwnerCreateTime:    createTime,
	}
	filename, err := newWindowsACLJournalStore(dir).writeEntry(entry)
	if err != nil {
		return "", "", err
	}
	return dir, filename, nil
}

func removeWindowsACLJournalBaseline(dir, filename string) {
	if strings.TrimSpace(dir) == "" || strings.TrimSpace(filename) == "" {
		return
	}
	_ = newWindowsACLJournalStore(dir).removeEntry(filename)
}
