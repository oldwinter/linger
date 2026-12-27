//go:build windows

package uiruntime

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func assertCUAHintsFilePrivatePermissions(t *testing.T, path string) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("expected hints file on disk after explicit confirm: %v", err)
	}
	if !fi.Mode().IsRegular() {
		t.Fatalf("expected regular hints file, got mode %v", fi.Mode())
	}
	if err := privatefs.CheckPath(path, "file", true); err != nil {
		t.Fatalf("expected Windows owner-only private DACL on %s: %v", path, err)
	}
	sd, err := windows.GetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", path, err)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("security descriptor Control(%s): %v", path, err)
	}
	if control&windows.SE_DACL_PROTECTED == 0 {
		t.Fatalf("expected protected (non-inheriting) DACL on %s", path)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("expected explicit DACL on %s, err=%v", path, err)
	}
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatalf("GetAce(%d): %v", i, err)
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			t.Fatalf("unexpected inherited ACE at index %d on %s", i, path)
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !windows.EqualSid(sid, userSID) &&
			!sid.IsWellKnown(windows.WinLocalSystemSid) &&
			!sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
			t.Fatalf("unexpected non-owner ACE SID %s on %s", sid.String(), path)
		}
	}
}

func openWindowsReadLockWithoutDeleteShare(t *testing.T, path string) windows.Handle {
	t.Helper()
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%s): %v", path, err)
	}
	// Simulates Windows Defender or Search Indexer holding a short read lock
	// without FILE_SHARE_DELETE, which triggers ERROR_ACCESS_DENIED or
	// ERROR_SHARING_VIOLATION on rename/replace.
	h, err := windows.CreateFile(
		ptr,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile read-lock(%s): %v", path, err)
	}
	return h
}

func TestCUAHintsStore_WindowsOwnerOnlyDACLAndReadLockRetry(t *testing.T) {
	t.Run("transient_read_lock_recovers_and_preserves_owner_only_dacl", func(t *testing.T) {
		wsDir := t.TempDir()
		store := NewCUAHintsStore(wsDir)
		if _, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Q4 Report",
			ConciseHint:        "Click Export CSV",
		}, nil); err != nil {
			t.Fatalf("initial Remember failed: %v", err)
		}
		hintsPath := filepath.Join(wsDir, CUAHintsFileName)
		assertCUAHintsFilePrivatePermissions(t, hintsPath)

		lockHandle := openWindowsReadLockWithoutDeleteShare(t, hintsPath)
		released := make(chan struct{})
		go func() {
			defer close(released)
			time.Sleep(50 * time.Millisecond)
			_ = windows.CloseHandle(lockHandle)
		}()

		if _, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Q4 Report",
			ConciseHint:        "Choose Last Month",
		}, nil); err != nil {
			<-released
			t.Fatalf("Remember failed under transient Defender-style read lock: %v", err)
		}
		<-released

		assertCUAHintsFilePrivatePermissions(t, hintsPath)
		hints, err := store.List()
		if err != nil || len(hints) != 2 {
			t.Fatalf("expected 2 persisted hints after retry recovery, got len=%d err=%v", len(hints), err)
		}
		entries, err := os.ReadDir(wsDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("unexpected stray temp file %q after retry recovery", entry.Name())
			}
		}
	})

	t.Run("persistent_read_lock_exhausts_retries_and_cleans_up_temp", func(t *testing.T) {
		wsDir := t.TempDir()
		store := NewCUAHintsStore(wsDir)
		store.retryBackoffs = []time.Duration{5 * time.Millisecond, 10 * time.Millisecond}
		if _, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Q4 Report",
			ConciseHint:        "Initial Hint",
		}, nil); err != nil {
			t.Fatalf("initial Remember failed: %v", err)
		}
		hintsPath := filepath.Join(wsDir, CUAHintsFileName)
		lockHandle := openWindowsReadLockWithoutDeleteShare(t, hintsPath)
		defer func() { _ = windows.CloseHandle(lockHandle) }()

		if _, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Q4 Report",
			ConciseHint:        "Blocked Hint",
		}, nil); err == nil {
			t.Fatalf("expected error when read lock outlives bounded retries")
		}
		entries, err := os.ReadDir(wsDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("unexpected stray temp file %q after retry exhaustion", entry.Name())
			}
		}
	})

	t.Run("isTransientHintsRenameError_classifies_windows_errors", func(t *testing.T) {
		for _, transient := range []error{
			windows.ERROR_SHARING_VIOLATION,
			windows.ERROR_ACCESS_DENIED,
			windows.ERROR_LOCK_VIOLATION,
			&os.LinkError{Op: "rename", Err: windows.ERROR_SHARING_VIOLATION},
			&os.LinkError{Op: "rename", Err: windows.ERROR_ACCESS_DENIED},
			&os.LinkError{Op: "rename", Err: windows.ERROR_LOCK_VIOLATION},
		} {
			if !isTransientHintsRenameError(transient) {
				t.Errorf("isTransientHintsRenameError(%v) = false, want true", transient)
			}
		}
		for _, fatal := range []error{
			nil,
			windows.ERROR_FILE_NOT_FOUND,
			&os.LinkError{Op: "rename", Err: windows.ERROR_PATH_NOT_FOUND},
			errors.New("unrelated error"),
		} {
			if isTransientHintsRenameError(fatal) {
				t.Errorf("isTransientHintsRenameError(%v) = true, want false", fatal)
			}
		}
	})
}
