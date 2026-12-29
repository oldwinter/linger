//go:build windows

package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	waitAbandoned              uint32 = 0x00000080
	mutexModifyState           uint32 = 0x00000001
	mutexAccessMask            uint32 = windows.SYNCHRONIZE | mutexModifyState
	maxWindowsMutexOpenRetries        = 3
)

// Test seams for unit-testing Global\ -> Local\ fallback and OpenMutex error
// propagation; never mutated in production.
var (
	createWindowsMutexFn = windows.CreateMutex
	openWindowsMutexFn   = windows.OpenMutex
)

func windowsACLJournalMutexSuffix(journalDir, entryID string) string {
	normDir := strings.ToLower(filepath.Clean(strings.TrimSpace(journalDir)))
	sum := sha256.Sum256([]byte(normDir + "|" + strings.TrimSpace(entryID)))
	return "LingerWinACLLease-" + hex.EncodeToString(sum[:16])
}

func buildWindowsACLJournalMutexSA() (*windows.SecurityAttributes, *windows.SECURITY_DESCRIPTOR, error) {
	sid, err := currentWindowsUserSIDFn()
	if err != nil {
		return nil, nil, fmt.Errorf("resolve current user SID for mutex ACL: %w", err)
	}
	// Grant SYSTEM and the current user SYNCHRONIZE | MUTEX_MODIFY_STATE
	// (0x00100001) so Session 0 services and Session 1 interactive processes
	// for the same user coordinate across sessions with least privilege.
	sddl := fmt.Sprintf("D:P(A;;0x%08x;;;SY)(A;;0x%08x;;;%s)", mutexAccessMask, mutexAccessMask, sid.String())
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, nil, fmt.Errorf("build Windows ACL journal mutex SD: %w", err)
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
		InheritHandle:      0,
	}
	return sa, sd, nil
}

func createOrOpenWindowsJournalMutex(sa *windows.SecurityAttributes, fullName string) (handle windows.Handle, allowLocalFallback bool, err error) {
	nameUTF16, err := windows.UTF16PtrFromString(fullName)
	if err != nil {
		return 0, false, fmt.Errorf("encode Windows ACL journal mutex name %s: %w", fullName, err)
	}
	var lastErr error
	for attempt := range maxWindowsMutexOpenRetries {
		handle, createErr := createWindowsMutexFn(sa, false, nameUTF16)
		if handle != 0 {
			return handle, false, nil
		}
		if createErr == nil {
			createErr = errors.New("CreateMutex returned zero handle")
		}
		// If the named mutex already exists with least-privilege SYNCHRONIZE |
		// MUTEX_MODIFY_STATE DACL, CreateMutex fails with ERROR_ACCESS_DENIED;
		// OpenMutex requesting exact SYNCHRONIZE | MUTEX_MODIFY_STATE succeeds.
		if !errors.Is(createErr, windows.ERROR_ACCESS_DENIED) {
			return 0, false, fmt.Errorf("create mutex %s: %w", fullName, createErr)
		}
		openHandle, openErr := openWindowsMutexFn(mutexAccessMask, false, nameUTF16)
		if openErr == nil && openHandle != 0 {
			return openHandle, false, nil
		}
		if openErr == nil {
			openErr = errors.New("OpenMutex returned zero handle")
		}
		lastErr = fmt.Errorf("create mutex %s (%w); open mutex %s (%w)", fullName, createErr, fullName, openErr)
		// If OpenMutex returns ERROR_FILE_NOT_FOUND, a peer may have closed the
		// mutex between CreateMutex and OpenMutex: retry on the SAME Global\
		// name up to maxWindowsMutexOpenRetries times and NEVER downgrade to
		// Local\ on ERROR_FILE_NOT_FOUND.
		if errors.Is(openErr, windows.ERROR_FILE_NOT_FOUND) && attempt+1 < maxWindowsMutexOpenRetries {
			continue
		}
		// Fall back from Global\ to Local\ ONLY when OpenMutex also fails with
		// ERROR_ACCESS_DENIED; preserve all other errors directly without fallback.
		canFallback := errors.Is(openErr, windows.ERROR_ACCESS_DENIED)
		return 0, canFallback, lastErr
	}
	return 0, false, lastErr
}

func openWindowsACLJournalMutex(sa *windows.SecurityAttributes, suffix string) (windows.Handle, string, error) {
	globalName := `Global\` + suffix
	handle, canFallback, globalErr := createOrOpenWindowsJournalMutex(sa, globalName)
	if globalErr == nil && handle != 0 {
		return handle, globalName, nil
	}
	if !canFallback {
		return 0, globalName, fmt.Errorf("acquire Windows ACL journal mutex %s: %w", globalName, globalErr)
	}
	localName := `Local\` + suffix
	localHandle, _, localErr := createOrOpenWindowsJournalMutex(sa, localName)
	if localErr == nil && localHandle != 0 {
		return localHandle, localName, nil
	}
	return 0, localName, fmt.Errorf(
		"acquire Windows ACL journal mutex %s after %s fallback: %w",
		localName,
		globalName,
		errors.Join(globalErr, localErr),
	)
}

// acquireWindowsACLJournalObjectLock acquires a file-free Windows kernel named
// mutex scoped to (journalDir, entryID). It prefers Global\ with an explicit
// SYSTEM + current-user SECURITY_ATTRIBUTES so Session 0 and Session 1
// processes coordinate cleanly, falling back to Local\ only when
// ERROR_ACCESS_DENIED prevents creating or opening Global\.
// Because Windows mutex ownership is OS-thread-bound, runtime.LockOSThread is
// held across WaitForSingleObject through ReleaseMutex and released exactly
// once in the unlock closure (or on any error path).
func acquireWindowsACLJournalObjectLock(journalDir, entryID string) (func(), error) {
	sa, sd, err := buildWindowsACLJournalMutexSA()
	if err != nil {
		return nil, err
	}
	// Keep sd alive across CreateMutex calls via runtime.KeepAlive below.
	suffix := windowsACLJournalMutexSuffix(journalDir, entryID)
	handle, mutexName, err := openWindowsACLJournalMutex(sa, suffix)
	runtime.KeepAlive(sd)
	if err != nil || handle == 0 {
		return nil, err
	}

	timeoutMs := uint32(windowsACLJournalLockTimeout / time.Millisecond)
	if timeoutMs == 0 {
		timeoutMs = 1
	}

	runtime.LockOSThread()
	waitRes, waitErr := windows.WaitForSingleObject(handle, timeoutMs)
	switch waitRes {
	case windows.WAIT_OBJECT_0, waitAbandoned:
		var once sync.Once
		return func() {
			once.Do(func() {
				_ = windows.ReleaseMutex(handle)
				_ = windows.CloseHandle(handle)
				runtime.UnlockOSThread()
			})
		}, nil
	case uint32(windows.WAIT_TIMEOUT):
		_ = windows.CloseHandle(handle)
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("timed out waiting for Windows ACL journal mutex %s", mutexName)
	default:
		_ = windows.CloseHandle(handle)
		runtime.UnlockOSThread()
		if waitErr != nil {
			return nil, fmt.Errorf("wait Windows ACL journal mutex %s: %w", mutexName, waitErr)
		}
		return nil, fmt.Errorf("wait Windows ACL journal mutex %s returned %d", mutexName, waitRes)
	}
}
