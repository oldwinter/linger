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
	waitAbandoned    uint32 = 0x00000080
	mutexModifyState uint32 = 0x00000001
	mutexAccessMask  uint32 = windows.SYNCHRONIZE | mutexModifyState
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

func createOrOpenWindowsJournalMutex(sa *windows.SecurityAttributes, fullName string) (windows.Handle, error) {
	nameUTF16, err := windows.UTF16PtrFromString(fullName)
	if err != nil {
		return 0, fmt.Errorf("encode Windows ACL journal mutex name %s: %w", fullName, err)
	}
	handle, err := windows.CreateMutex(sa, false, nameUTF16)
	if handle != 0 {
		return handle, nil
	}
	// If the named mutex already exists with least-privilege SYNCHRONIZE |
	// MUTEX_MODIFY_STATE DACL, CreateMutex fails with ERROR_ACCESS_DENIED;
	// OpenMutex requesting exact SYNCHRONIZE | MUTEX_MODIFY_STATE succeeds.
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		if openHandle, openErr := windows.OpenMutex(mutexAccessMask, false, nameUTF16); openErr == nil && openHandle != 0 {
			return openHandle, nil
		}
	}
	return 0, err
}

// acquireWindowsACLJournalObjectLock acquires a file-free Windows kernel named
// mutex scoped to (journalDir, entryID). It prefers Global\ with an explicit
// SYSTEM + current-user SECURITY_ATTRIBUTES so Session 0 and Session 1
// processes coordinate cleanly, falling back to Local\ only when
// ERROR_ACCESS_DENIED indicates the caller lacks SeCreateGlobalPrivilege.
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
	mutexName := `Global\` + suffix
	handle, err := createOrOpenWindowsJournalMutex(sa, mutexName)
	if err != nil && errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		mutexName = `Local\` + suffix
		handle, err = createOrOpenWindowsJournalMutex(sa, mutexName)
	}
	runtime.KeepAlive(sd)
	if err != nil || handle == 0 {
		return nil, fmt.Errorf("acquire Windows ACL journal mutex %s: %w", mutexName, err)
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
