//go:build !windows

package sandbox

import (
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type journalInProcessSlot struct {
	ch   chan struct{}
	refs int
}

var (
	journalInProcessLockMu sync.Mutex
	journalInProcessSlots  = make(map[string]*journalInProcessSlot)
)

// acquireWindowsACLJournalObjectLock provides a file-free keyed mutex on
// non-Windows test hosts so journal unit tests never create stray .lock files
// while still serializing concurrent access per (journalDir, entryID).
func acquireWindowsACLJournalObjectLock(journalDir, entryID string) (func(), error) {
	key := filepath.Clean(strings.TrimSpace(journalDir)) + "\x00" + strings.TrimSpace(entryID)
	journalInProcessLockMu.Lock()
	slot, ok := journalInProcessSlots[key]
	if !ok {
		slot = &journalInProcessSlot{ch: make(chan struct{}, 1)}
		journalInProcessSlots[key] = slot
	}
	slot.refs++
	journalInProcessLockMu.Unlock()

	timer := time.NewTimer(windowsACLJournalLockTimeout)
	defer timer.Stop()
	select {
	case slot.ch <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() {
				<-slot.ch
				journalInProcessLockMu.Lock()
				slot.refs--
				if slot.refs == 0 {
					delete(journalInProcessSlots, key)
				}
				journalInProcessLockMu.Unlock()
			})
		}, nil
	case <-timer.C:
		journalInProcessLockMu.Lock()
		slot.refs--
		if slot.refs == 0 {
			delete(journalInProcessSlots, key)
		}
		journalInProcessLockMu.Unlock()
		return nil, fmt.Errorf("timed out waiting for Windows ACL journal mutex %s", entryID)
	}
}
