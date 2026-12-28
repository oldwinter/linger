//go:build windows

package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

const waitAbandoned uint32 = 0x00000080

func windowsACLJournalMutexName(journalDir, entryID string) string {
	normDir := strings.ToLower(filepath.Clean(strings.TrimSpace(journalDir)))
	sum := sha256.Sum256([]byte(normDir + "|" + strings.TrimSpace(entryID)))
	return `Local\LingerWinACLLease-` + hex.EncodeToString(sum[:16])
}

// acquireWindowsACLJournalObjectLock acquires a file-free Windows kernel named
// mutex scoped to (journalDir, entryID). Using a kernel mutex eliminates stray
// .lock files on disk and guarantees automatic OS release (WAIT_ABANDONED) if
// a peer process crashes while holding the lock.
func acquireWindowsACLJournalObjectLock(journalDir, entryID string) (func(), error) {
	mutexName := windowsACLJournalMutexName(journalDir, entryID)
	nameUTF16, err := windows.UTF16PtrFromString(mutexName)
	if err != nil {
		return nil, fmt.Errorf("encode Windows ACL journal mutex name %s: %w", mutexName, err)
	}
	handle, err := windows.CreateMutex(nil, false, nameUTF16)
	if err != nil && handle == 0 {
		return nil, fmt.Errorf("create Windows ACL journal mutex %s: %w", mutexName, err)
	}
	timeoutMs := uint32(windowsACLJournalLockTimeout / time.Millisecond)
	if timeoutMs == 0 {
		timeoutMs = 1
	}
	waitRes, waitErr := windows.WaitForSingleObject(handle, timeoutMs)
	switch waitRes {
	case windows.WAIT_OBJECT_0, waitAbandoned:
		var once sync.Once
		return func() {
			once.Do(func() {
				_ = windows.ReleaseMutex(handle)
				_ = windows.CloseHandle(handle)
			})
		}, nil
	case uint32(windows.WAIT_TIMEOUT):
		_ = windows.CloseHandle(handle)
		return nil, fmt.Errorf("timed out waiting for Windows ACL journal mutex %s", mutexName)
	default:
		_ = windows.CloseHandle(handle)
		if waitErr != nil {
			return nil, fmt.Errorf("wait Windows ACL journal mutex %s: %w", mutexName, waitErr)
		}
		return nil, fmt.Errorf("wait Windows ACL journal mutex %s returned %d", mutexName, waitRes)
	}
}
