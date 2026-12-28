//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func assertUnreadableDirOutcome(t *testing.T, label string, applyPaths []string, unreadableDir, writableChild string) {
	t.Helper()
	origChildDACL := captureExactDACL(t, writableChild)

	pinned, probeErr := openPinnedWindowsTarget(unreadableDir, windows.FILE_READ_ATTRIBUTES)
	if probeErr == nil {
		pinned.Close()
	}
	_, readDirErr := os.ReadDir(unreadableDir)

	if probeErr != nil || readDirErr != nil {
		// Standard non-elevated environment: inspection or traversal cannot open
		// unreadableDir, so Apply must fail closed rather than reporting Enforced.
		if probeErr != nil && !errors.Is(probeErr, windows.ERROR_ACCESS_DENIED) {
			t.Fatalf("%s: unexpected probe error %v, want ERROR_ACCESS_DENIED", label, probeErr)
		}
		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlyPaths: applyPaths,
		}, ApplyOptions{RequireEnforcement: false})
		if err != nil {
			t.Fatalf("%s: Apply(RequireEnforcement=false) unexpected error: %v", label, err)
		}
		if applied.Enforced || applied.Backend != BackendNone {
			if applied.Cleanup != nil {
				applied.Cleanup()
			}
			t.Fatalf("%s: expected fail-closed non-Enforced result, got %+v", label, applied)
		}
		if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlyPaths: applyPaths,
		}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
			t.Fatalf("%s: Apply(RequireEnforcement=true) = %v, want ErrSandboxUnavailable", label, reqErr)
		}
		assertExactDACLEqual(t, label+" writableChild untouched after fail-closed", origChildDACL, captureExactDACL(t, writableChild))
		return
	}

	// Elevated environment (e.g. SeBackupPrivilege active on CI runner):
	// FILE_FLAG_BACKUP_SEMANTICS legitimately opens and traverses unreadableDir,
	// so Apply must genuinely seal writableChild and restore its exact DACL.
	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: applyPaths,
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("%s (elevated): Apply(RequireEnforcement=true) failed: %v", label, err)
	}
	if !applied.Enforced || applied.Cleanup == nil {
		t.Fatalf("%s (elevated): expected Enforced=true with Cleanup, got %+v", label, applied)
	}
	if writeErr := os.WriteFile(writableChild, []byte("tampered"), 0o600); writeErr == nil {
		applied.Cleanup()
		t.Fatalf("%s (elevated): writableChild %q remained writable while sealed", label, writableChild)
	}
	applied.Cleanup()
	assertExactDACLEqual(t, label+" (elevated) writableChild restored", origChildDACL, captureExactDACL(t, writableChild))
	if err := os.WriteFile(writableChild, []byte("restored"), 0o600); err != nil {
		t.Fatalf("%s (elevated): expected writableChild writable after cleanup: %v", label, err)
	}
}

func TestWindowsSandboxUnreadableDirectoryWithWritableChildFailsClosed(t *testing.T) {
	useIsolatedWindowsJournalDir(t)
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	childSDDL := "O:" + sidStr + "D:P(A;;FA;;;" + sidStr + ")(A;;FA;;;SY)"
	denyUserSDDL := "O:" + sidStr + "D:P(A;OICI;FA;;;SY)"

	// 1. Top-level ReadOnlyPaths directory that strips current-user rights while
	// containing a writable child file reachable via SeChangeNotifyPrivilege.
	unreadableDir := filepath.Join(root, "unreadable-top")
	if err := os.MkdirAll(unreadableDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writableChild := filepath.Join(unreadableDir, "writable.txt")
	if err := os.WriteFile(writableChild, []byte("initial"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(unreadableDir, sidStr, true)
		_ = restoreTestFullControl(writableChild, sidStr, false)
	})
	if err := applyWindowsSDDL(win32SealPath(writableChild), childSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed writableChild DACL: %v", err)
	}
	if err := applyWindowsSDDL(win32SealPath(unreadableDir), denyUserSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed unreadableDir DACL: %v", err)
	}
	if err := os.WriteFile(writableChild, []byte("still-writable"), 0o600); err != nil {
		t.Fatalf("expected writableChild to remain writable via traverse: %v", err)
	}
	assertUnreadableDirOutcome(t, "top-level unreadableDir", []string{unreadableDir}, unreadableDir, writableChild)

	// 2. Unreadable subdirectory nested inside a readable ReadOnlyPaths parent.
	parentDir := filepath.Join(root, "readable-parent")
	nestedUnreadable := filepath.Join(parentDir, "unreadable-sub")
	if err := os.MkdirAll(nestedUnreadable, 0o700); err != nil {
		t.Fatal(err)
	}
	nestedWritable := filepath.Join(nestedUnreadable, "writable.txt")
	if err := os.WriteFile(nestedWritable, []byte("nested"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(nestedUnreadable, sidStr, true)
		_ = restoreTestFullControl(nestedWritable, sidStr, false)
	})
	if err := applyWindowsSDDL(win32SealPath(nestedWritable), childSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed nestedWritable DACL: %v", err)
	}
	if err := applyWindowsSDDL(win32SealPath(nestedUnreadable), denyUserSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed nestedUnreadable DACL: %v", err)
	}
	assertUnreadableDirOutcome(t, "nested unreadable subdir", []string{parentDir}, nestedUnreadable, nestedWritable)
}

func TestWindowsSandboxAccessDeniedInspectionAndTraversalAlwaysFailClosed(t *testing.T) {
	useIsolatedWindowsJournalDir(t)
	root := t.TempDir()
	goodFile := filepath.Join(root, "good.txt")
	if err := os.WriteFile(goodFile, []byte("good"), 0o600); err != nil {
		t.Fatal(err)
	}
	parentDir := filepath.Join(root, "parent")
	nestedSub := filepath.Join(parentDir, "sub")
	if err := os.MkdirAll(nestedSub, 0o700); err != nil {
		t.Fatal(err)
	}
	nestedFile := filepath.Join(nestedSub, "writable.txt")
	if err := os.WriteFile(nestedFile, []byte("writable"), 0o600); err != nil {
		t.Fatal(err)
	}
	origGood := captureExactDACL(t, goodFile)
	origParent := captureExactDACL(t, parentDir)
	origNestedFile := captureExactDACL(t, nestedFile)

	assertFailClosed := func(label string, paths []string) {
		t.Helper()
		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlyPaths: paths,
		}, ApplyOptions{RequireEnforcement: false})
		if err != nil {
			t.Fatalf("%s: Apply(RequireEnforcement=false) unexpected error: %v", label, err)
		}
		if applied.Enforced || applied.Backend != BackendNone {
			if applied.Cleanup != nil {
				applied.Cleanup()
			}
			t.Fatalf("%s: expected fail-closed non-Enforced result, got %+v", label, applied)
		}
		if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlyPaths: paths,
		}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
			t.Fatalf("%s: Apply(RequireEnforcement=true) = %v, want ErrSandboxUnavailable", label, reqErr)
		}
		assertExactDACLEqual(t, label+" goodFile untouched", origGood, captureExactDACL(t, goodFile))
		assertExactDACLEqual(t, label+" parentDir untouched", origParent, captureExactDACL(t, parentDir))
		assertExactDACLEqual(t, label+" nestedFile untouched", origNestedFile, captureExactDACL(t, nestedFile))
	}

	// 1. Top-level ReadOnlyPaths target hits ERROR_ACCESS_DENIED in addCandidate
	// (inspectPinnedCandidate -> openPinnedWindowsTargetFn).
	origOpenTarget := openPinnedWindowsTargetFn
	openPinnedWindowsTargetFn = func(rawPath string, access uint32) (*pinnedWindowsTarget, error) {
		if strings.EqualFold(filepath.Clean(rawPath), filepath.Clean(parentDir)) {
			return nil, &os.PathError{Op: "open target", Path: rawPath, Err: windows.ERROR_ACCESS_DENIED}
		}
		return origOpenTarget(rawPath, access)
	}
	t.Cleanup(func() { openPinnedWindowsTargetFn = origOpenTarget })
	assertFailClosed("addCandidate open target access denied", []string{goodFile, parentDir})
	openPinnedWindowsTargetFn = origOpenTarget

	// 2. collectProtectedDescendants hits ERROR_ACCESS_DENIED opening root dir.
	origOpenChild := openChildHandleUnderPinnedParentFn
	openChildHandleUnderPinnedParentFn = func(childPath string, isDirHint bool, parentHandle windows.Handle, parentPath string, access uint32) (windows.Handle, childHandleInfo, bool, error) {
		if strings.EqualFold(filepath.Clean(childPath), filepath.Clean(parentDir)) {
			return 0, childHandleInfo{}, false, &os.PathError{Op: "open target", Path: childPath, Err: windows.ERROR_ACCESS_DENIED}
		}
		return origOpenChild(childPath, isDirHint, parentHandle, parentPath, access)
	}
	t.Cleanup(func() { openChildHandleUnderPinnedParentFn = origOpenChild })
	assertFailClosed("collectProtectedDescendants root access denied", []string{goodFile, parentDir})

	// 3. collectProtectedDescendants hits ERROR_ACCESS_DENIED opening nested subdir.
	openChildHandleUnderPinnedParentFn = func(childPath string, isDirHint bool, parentHandle windows.Handle, parentPath string, access uint32) (windows.Handle, childHandleInfo, bool, error) {
		if strings.EqualFold(filepath.Clean(childPath), filepath.Clean(nestedSub)) {
			return 0, childHandleInfo{}, false, &os.PathError{Op: "open target", Path: childPath, Err: windows.ERROR_ACCESS_DENIED}
		}
		return origOpenChild(childPath, isDirHint, parentHandle, parentPath, access)
	}
	assertFailClosed("collectProtectedDescendants subdir access denied", []string{goodFile, parentDir})
	openChildHandleUnderPinnedParentFn = origOpenChild
}
