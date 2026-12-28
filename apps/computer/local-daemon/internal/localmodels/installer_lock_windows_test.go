//go:build windows

package localmodels

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func setWindowsLockSDDL(t *testing.T, targetPath, sddl string, protect bool) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("parse SDDL %q: %v", sddl, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("extract DACL from %q: %v", sddl, err)
	}
	info := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)
	if protect {
		info |= windows.PROTECTED_DACL_SECURITY_INFORMATION
	} else {
		info |= windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	}
	if err := windows.SetNamedSecurityInfo(targetPath, windows.SE_FILE_OBJECT, info, nil, nil, dacl, nil); err != nil {
		t.Fatalf("SetNamedSecurityInfo(%s): %v", targetPath, err)
	}
}

func ensureWindowsOwnerForTest(t *testing.T, targetPath string, ownerSID *windows.SID) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(targetPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", targetPath, err)
	}
	existing, _, err := sd.Owner()
	if err == nil && existing != nil && windows.EqualSid(existing, ownerSID) {
		return
	}
	if err := windows.SetNamedSecurityInfo(targetPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, ownerSID, nil, nil, nil); err != nil {
		t.Fatalf("SetNamedSecurityInfo owner(%s): %v", targetPath, err)
	}
}

// protectTestInstallerLockFile mirrors packages/local-installation/src/instance.ts:400-402
// on Windows by applying a protected owner + SYSTEM FullControl DACL on
// operation.sqlite and ensuring exact current-user SID ownership on both
// lockDir and operation.sqlite without mutating lockDir's DACL.
func protectTestInstallerLockFile(t *testing.T, lockPath string) {
	t.Helper()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	ensureWindowsOwnerForTest(t, filepath.Dir(lockPath), userSID)
	ensureWindowsOwnerForTest(t, lockPath, userSID)
	setWindowsLockSDDL(t, lockPath, "D:P(A;;FA;;;"+userSID.String()+")(A;;FA;;;SY)", true)
}

// holdEmptyInstallerLockForTest mirrors packages/local-installation/src/instance.ts:398-402
// by opening an empty operation.sqlite (no pre-created table), protecting
// operation.sqlite with a protected owner + SYSTEM DACL, and holding BEGIN
// EXCLUSIVE so SQLite creates a real operation.sqlite-journal inheriting the
// parent directory's DACL.
func holdEmptyInstallerLockForTest(t *testing.T, path string) func() {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(context.Background())
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(context.Background(), "PRAGMA busy_timeout=0"); err != nil {
		_ = conn.Close()
		_ = db.Close()
		t.Fatal(err)
	}
	protectTestInstallerLockFile(t, path)
	if _, err := conn.ExecContext(context.Background(), "BEGIN EXCLUSIVE"); err != nil {
		_ = conn.Close()
		_ = db.Close()
		t.Fatal(err)
	}
	released := false
	release := func() {
		if released {
			return
		}
		released = true
		_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		_ = conn.Close()
		_ = db.Close()
	}
	t.Cleanup(release)
	return release
}

func holdUnprotectedInstallerLockForTest(t *testing.T, path string) func() {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(context.Background(), "CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER)"); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(context.Background(), "BEGIN EXCLUSIVE"); err != nil {
		t.Fatal(err)
	}
	released := false
	release := func() {
		if released {
			return
		}
		released = true
		_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		_ = conn.Close()
		_ = db.Close()
	}
	t.Cleanup(release)
	return release
}

func createWindowsJunctionForTest(t *testing.T, linkPath, targetPath string) {
	t.Helper()
	if err := os.Mkdir(linkPath, 0o700); err != nil {
		t.Fatalf("mkdir junction placeholder %s: %v", linkPath, err)
	}
	t.Cleanup(func() { _ = os.Remove(linkPath) })
	name, err := windows.UTF16PtrFromString(linkPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%s): %v", linkPath, err)
	}
	handle, err := windows.CreateFile(
		name,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("open junction placeholder %s: %v", linkPath, err)
	}
	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: targetPath, IsMountPoint: true})
	var returned uint32
	ioErr := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil)
	closeErr := windows.CloseHandle(handle)
	if ioErr != nil {
		t.Fatalf("FSCTL_SET_REPARSE_POINT(%s -> %s): %v", linkPath, targetPath, ioErr)
	}
	if closeErr != nil {
		t.Fatalf("CloseHandle(%s): %v", linkPath, closeErr)
	}
}

func mustLstatForLockTest(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("os.Lstat(%s): %v", path, err)
	}
	return info
}

func mustDACLProtectedForLockTest(t *testing.T, path string) bool {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", path, err)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("sd.Control(%s): %v", path, err)
	}
	return control&windows.SE_DACL_PROTECTED != 0
}

func TestWindowsInstallerLockRejectsEveryoneFullControlAndHardlink(t *testing.T) {
	t.Parallel()

	t.Run("everyone_full_control_lock_file_does_not_block", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "lockdir")
		stateDir := filepath.Join(lockDir, "state")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		if err := privatefs.EnsureDir(stateDir); err != nil {
			t.Fatal(err)
		}

		lockPath := filepath.Join(lockDir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		setWindowsLockSDDL(t, lockPath, "D:P(A;;FA;;;WD)", true)

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted Everyone:FullControl operation.sqlite")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy returned true for Everyone:FullControl operation.sqlite")
		}

		started := time.Now()
		if err := waitForExistingInstallerLock(context.Background(), stateDir, 5*time.Second, 20*time.Millisecond); err != nil {
			t.Fatalf("waitForExistingInstallerLock blocked on Everyone:FullControl lock: %v", err)
		}
		if elapsed := time.Since(started); elapsed > time.Second {
			t.Fatalf("waitForExistingInstallerLock took %v on untrusted lock, want immediate return", elapsed)
		}
	})

	t.Run("hard_linked_lock_file_is_rejected", func(t *testing.T) {
		root := t.TempDir()
		externalDir := filepath.Join(root, "external")
		lockDir := filepath.Join(root, "lockdir")
		stateDir := filepath.Join(lockDir, "state")
		for _, dir := range []string{externalDir, lockDir, stateDir} {
			if err := privatefs.EnsureDir(dir); err != nil {
				t.Fatal(err)
			}
		}

		externalDB := filepath.Join(externalDir, "attacker.sqlite")
		holdInstallerLock(t, externalDB)

		lockPath := filepath.Join(lockDir, "operation.sqlite")
		if err := os.Link(externalDB, lockPath); err != nil {
			t.Fatalf("os.Link(%s, %s): %v", externalDB, lockPath, err)
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if singleLinkRegularFileAtPath(lockPath, lockInfo) {
			t.Fatal("singleLinkRegularFileAtPath accepted hard-linked operation.sqlite with NumberOfLinks == 2")
		}
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted hard-linked operation.sqlite")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy returned true for hard-linked operation.sqlite")
		}
		if err := waitForExistingInstallerLock(context.Background(), stateDir, 5*time.Second, 20*time.Millisecond); err != nil {
			t.Fatalf("waitForExistingInstallerLock blocked on hard-linked lock: %v", err)
		}
	})

	t.Run("hard_linked_everyone_full_control_exact_repro", func(t *testing.T) {
		root := t.TempDir()
		externalDir := filepath.Join(root, "external")
		lockDir := filepath.Join(root, "lockdir")
		stateDir := filepath.Join(lockDir, "state")
		for _, dir := range []string{externalDir, lockDir, stateDir} {
			if err := privatefs.EnsureDir(dir); err != nil {
				t.Fatal(err)
			}
		}

		externalDB := filepath.Join(externalDir, "external.sqlite")
		holdInstallerLock(t, externalDB)
		setWindowsLockSDDL(t, externalDB, "D:P(A;;FA;;;WD)", true)

		lockPath := filepath.Join(lockDir, "operation.sqlite")
		if err := os.Link(externalDB, lockPath); err != nil {
			t.Fatalf("os.Link(%s, %s): %v", externalDB, lockPath, err)
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if singleLinkRegularFileAtPath(lockPath, lockInfo) {
			t.Fatal("singleLinkRegularFileAtPath accepted hard-linked Everyone:FullControl DB")
		}
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted hard-linked Everyone:FullControl DB")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy returned true for hard-linked Everyone:FullControl DB")
		}
		if err := waitForExistingInstallerLock(context.Background(), stateDir, 5*time.Second, 20*time.Millisecond); err != nil {
			t.Fatalf("waitForExistingInstallerLock failed: %v", err)
		}
	})
}

func TestWindowsInstallerLockRejectsUntrustedACLs(t *testing.T) {
	t.Parallel()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	user := userSID.String()

	parentCases := []struct {
		name string
		sddl string
	}{
		{"everyone_full_control", "D:P(A;;FA;;;WD)"},
		{"everyone_inherited_full_control", "D:P(A;OICI;FA;;;WD)"},
		{"everyone_write", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;FW;;;WD)"},
		{"users_write", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;FW;;;BU)"},
		{"authenticated_users_modify", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;AU)"},
		{"inherit_only_everyone_full_control", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICIIO;FA;;;WD)"},
	}
	for _, tc := range parentCases {
		t.Run("parent_"+tc.name, func(t *testing.T) {
			lockDir := filepath.Join(t.TempDir(), "lockdir")
			if err := privatefs.EnsureDir(lockDir); err != nil {
				t.Fatal(err)
			}
			lockPath := filepath.Join(lockDir, "operation.sqlite")
			holdInstallerLock(t, lockPath)
			setWindowsLockSDDL(t, lockDir, tc.sddl, true)

			parentInfo := mustLstatForLockTest(t, lockDir)
			if hasTrustedWritePermissions(lockDir, parentInfo) {
				t.Fatalf("hasTrustedWritePermissions accepted %s (%s)", tc.name, tc.sddl)
			}
			if installerLockFileBusy(context.Background(), lockPath) {
				t.Fatalf("installerLockFileBusy accepted untrusted parent %s", tc.name)
			}
		})
	}

	fileCases := []struct {
		name string
		sddl string
	}{
		{"everyone_full_control", "D:P(A;;FA;;;WD)"},
		{"everyone_read", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FR;;;WD)"},
		{"users_read", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FR;;;BU)"},
		{"users_write", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FW;;;BU)"},
		{"authenticated_users_read", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FR;;;AU)"},
		{"authenticated_users_modify", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;0x1301bf;;;AU)"},
	}
	for _, tc := range fileCases {
		t.Run("file_"+tc.name, func(t *testing.T) {
			lockDir := filepath.Join(t.TempDir(), "lockdir")
			if err := privatefs.EnsureDir(lockDir); err != nil {
				t.Fatal(err)
			}
			lockPath := filepath.Join(lockDir, "operation.sqlite")
			holdInstallerLock(t, lockPath)
			setWindowsLockSDDL(t, lockPath, tc.sddl, true)

			parentInfo := mustLstatForLockTest(t, lockDir)
			lockInfo := mustLstatForLockTest(t, lockPath)
			if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
				t.Fatalf("hasTrustedLockFilePermissions accepted %s (%s)", tc.name, tc.sddl)
			}
			if installerLockFileBusy(context.Background(), lockPath) {
				t.Fatalf("installerLockFileBusy accepted untrusted lock file %s", tc.name)
			}
		})
	}

	t.Run("unprotected_operation_sqlite_missing_se_dacl_protected", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "lockdir")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		ensureWindowsOwnerForTest(t, lockDir, userSID)
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		release := holdUnprotectedInstallerLockForTest(t, lockPath)
		ensureWindowsOwnerForTest(t, lockPath, userSID)
		if mustDACLProtectedForLockTest(t, lockPath) {
			t.Fatal("precondition: fresh operation.sqlite unexpectedly has SE_DACL_PROTECTED")
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted unprotected operation.sqlite")
		}
		if pinRelease, ok := pinTrustedInstallerLock(lockDir, lockPath); ok {
			pinRelease()
			t.Fatal("pinTrustedInstallerLock accepted unprotected operation.sqlite")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted unprotected operation.sqlite")
		}

		// Explicitly clearing SE_DACL_PROTECTED after protection must also fail closed.
		setWindowsLockSDDL(t, lockPath, "D:(A;;FA;;;"+user+")(A;;FA;;;SY)", false)
		if mustDACLProtectedForLockTest(t, lockPath) {
			t.Fatal("precondition: expected SE_DACL_PROTECTED to be cleared")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted operation.sqlite with SE_DACL_PROTECTED cleared")
		}
		release()

		// Failed pins must close all partial handles cleanly so rename succeeds.
		renamed := lockPath + ".after-failed-pin"
		if err := os.Rename(lockPath, renamed); err != nil {
			t.Fatalf("os.Rename after rejected pin failed (leaked handle?): %v", err)
		}
	})

	t.Run("companion_journal_untrusted_write_and_hardlink", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			sddl string
		}{
			{"everyone_full_control", "D:P(A;;FA;;;WD)"},
			{"users_write", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FW;;;BU)"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				lockDir := filepath.Join(t.TempDir(), "lockdir")
				if err := privatefs.EnsureDir(lockDir); err != nil {
					t.Fatal(err)
				}
				lockPath := filepath.Join(lockDir, "operation.sqlite")
				holdInstallerLock(t, lockPath)
				journalPath := lockPath + "-journal"
				if err := os.WriteFile(journalPath, []byte("untrusted"), 0o600); err != nil {
					t.Fatal(err)
				}
				setWindowsLockSDDL(t, journalPath, tc.sddl, true)

				parentInfo := mustLstatForLockTest(t, lockDir)
				lockInfo := mustLstatForLockTest(t, lockPath)
				if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
					t.Fatalf("hasTrustedLockFilePermissions accepted -journal with %s", tc.name)
				}
				if installerLockFileBusy(context.Background(), lockPath) {
					t.Fatalf("installerLockFileBusy accepted -journal with %s", tc.name)
				}
			})
		}

		t.Run("hard_linked_journal", func(t *testing.T) {
			root := t.TempDir()
			lockDir := filepath.Join(root, "lockdir")
			if err := privatefs.EnsureDir(lockDir); err != nil {
				t.Fatal(err)
			}
			lockPath := filepath.Join(lockDir, "operation.sqlite")
			holdInstallerLock(t, lockPath)
			outside := filepath.Join(root, "outside.journal")
			if err := privatefs.WriteFile(outside, []byte("journal"), true); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(outside, lockPath+"-journal"); err != nil {
				t.Fatal(err)
			}

			parentInfo := mustLstatForLockTest(t, lockDir)
			lockInfo := mustLstatForLockTest(t, lockPath)
			if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
				t.Fatal("hasTrustedLockFilePermissions accepted hard-linked -journal companion")
			}
			if installerLockFileBusy(context.Background(), lockPath) {
				t.Fatal("installerLockFileBusy accepted hard-linked -journal companion")
			}
		})
	})

	t.Run("companion_wal_hard_linked", func(t *testing.T) {
		root := t.TempDir()
		lockDir := filepath.Join(root, "lockdir")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		outside := filepath.Join(root, "outside.wal")
		if err := privatefs.WriteFile(outside, []byte("wal"), true); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(outside, lockPath+"-wal"); err != nil {
			t.Fatal(err)
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted hard-linked -wal companion")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted hard-linked -wal companion")
		}
	})
}

func TestWindowsInstallerLockRejectsJunctionsAndAlternateDataStreams(t *testing.T) {
	t.Parallel()

	t.Run("junction_parent_and_ancestor", func(t *testing.T) {
		root := t.TempDir()
		realParent := filepath.Join(root, "real-parent")
		nestedDir := filepath.Join(realParent, "nested")
		if err := privatefs.EnsureDir(nestedDir); err != nil {
			t.Fatal(err)
		}
		holdInstallerLock(t, filepath.Join(realParent, "operation.sqlite"))
		holdInstallerLock(t, filepath.Join(nestedDir, "operation.sqlite"))

		junction := filepath.Join(root, "junction-parent")
		createWindowsJunctionForTest(t, junction, realParent)

		junctionInfo := mustLstatForLockTest(t, junction)
		if isNonReparseWindowsFileInfo(junctionInfo) {
			t.Fatal("isNonReparseWindowsFileInfo accepted directory junction")
		}
		if ownedByCurrentUserAtPath(junction, junctionInfo) {
			t.Fatal("ownedByCurrentUserAtPath accepted directory junction")
		}
		if hasTrustedWritePermissions(junction, junctionInfo) {
			t.Fatal("hasTrustedWritePermissions accepted directory junction")
		}
		if installerLockFileBusy(context.Background(), filepath.Join(junction, "operation.sqlite")) {
			t.Fatal("installerLockFileBusy accepted junction parent directory")
		}

		viaJunctionNested := filepath.Join(junction, "nested")
		viaJunctionNestedInfo := mustLstatForLockTest(t, viaJunctionNested)
		viaJunctionLock := filepath.Join(viaJunctionNested, "operation.sqlite")
		viaJunctionLockInfo := mustLstatForLockTest(t, viaJunctionLock)
		if hasTrustedWritePermissions(viaJunctionNested, viaJunctionNestedInfo) {
			t.Fatal("hasTrustedWritePermissions accepted directory behind junction ancestor")
		}
		if hasTrustedLockFilePermissions(viaJunctionNested, viaJunctionNestedInfo, viaJunctionLock, viaJunctionLockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted lock file behind junction ancestor")
		}
		if installerLockFileBusy(context.Background(), viaJunctionLock) {
			t.Fatal("installerLockFileBusy accepted lock file behind junction ancestor")
		}
	})

	t.Run("alternate_data_stream_path_rejected", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "lockdir")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		adsPath := lockPath + ":stream"
		if err := os.WriteFile(adsPath, []byte("ads"), 0o600); err != nil {
			t.Fatalf("write alternate data stream: %v", err)
		}
		adsInfo, err := os.Lstat(adsPath)
		if err != nil {
			adsInfo = mustLstatForLockTest(t, lockPath)
		}
		if singleLinkRegularFileAtPath(adsPath, adsInfo) {
			t.Fatal("singleLinkRegularFileAtPath accepted NTFS alternate data stream")
		}
		if ownedByCurrentUserAtPath(adsPath, adsInfo) {
			t.Fatal("ownedByCurrentUserAtPath accepted NTFS alternate data stream")
		}
		if installerLockFileBusy(context.Background(), adsPath) {
			t.Fatal("installerLockFileBusy accepted NTFS alternate data stream")
		}
	})
}

func TestWindowsInstallerLockOwnerAndDescriptorRules(t *testing.T) {
	t.Parallel()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	user := userSID.String()

	ownerCases := []struct {
		name string
		sddl string
		want bool
	}{
		{"current_user", "O:" + user + "D:P(A;;FA;;;" + user + ")", true},
		{"administrators_rejected", "O:BAD:P(A;;FA;;;" + user + ")", false},
		{"system_rejected", "O:SYD:P(A;;FA;;;" + user + ")", false},
		{"everyone_rejected", "O:WDD:P(A;;FA;;;" + user + ")", false},
		{"foreign_sid_rejected", "O:S-1-5-21-1-2-3-4D:P(A;;FA;;;" + user + ")", false},
	}
	for _, tc := range ownerCases {
		t.Run("owner_"+tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("parse SDDL %q: %v", tc.sddl, sdErr)
			}
			owner, _, ownerErr := sd.Owner()
			if ownerErr != nil {
				t.Fatalf("sd.Owner: %v", ownerErr)
			}
			if got := isCurrentUserWindowsOwner(owner, userSID); got != tc.want {
				t.Fatalf("isCurrentUserWindowsOwner(%s) = %v, want %v", owner.String(), got, tc.want)
			}
			if got := validateWindowsLockFileDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockFileDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
			if got := validateWindowsLockCompanionDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockCompanionDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
			if got := validateWindowsLockParentDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockParentDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
	if isCurrentUserWindowsOwner(nil, userSID) || isCurrentUserWindowsOwner(userSID, nil) {
		t.Fatal("isCurrentUserWindowsOwner accepted nil SID")
	}

	parentCases := []struct {
		name string
		sddl string
		want bool
	}{
		{"private_user_sy_ba", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true},
		{"inherited_localappdata_style", "O:" + user + "D:(A;OICIID;FA;;;" + user + ")(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)", true},
		{"inherit_only_creator_owner", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICIIO;GA;;;CO)", true},
		{"inherit_only_everyone_read", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FR;;;WD)", true},
		{"inherit_only_everyone_full_control", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FA;;;WD)", false},
		{"inherit_only_users_write", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FW;;;BU)", false},
		{"inherit_only_authenticated_users_modify", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;0x1301bf;;;AU)", false},
		{"inherit_only_callback_ace", "O:" + user + "D:P(A;OICI;FA;;;" + user + ")(XA;OICIIO;FA;;;" + user + ";(Exists LingerCheck))", false},
		{"administrators_owner", "O:BAD:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)", false},
		{"null_dacl", "O:" + user, false},
	}
	for _, tc := range parentCases {
		t.Run("parent_sd_"+tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("parse SDDL %q: %v", tc.sddl, sdErr)
			}
			if got := validateWindowsLockParentDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockParentDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
	if validateWindowsLockParentDescriptor(nil, userSID) {
		t.Fatal("validateWindowsLockParentDescriptor accepted nil descriptor")
	}

	fileCases := []struct {
		name string
		sddl string
		want bool
	}{
		{"protected_user_sy", "O:" + user + "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)", true},
		{"protected_user_sy_ba", "O:" + user + "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FA;;;BA)", true},
		{"unprotected_rejected_for_operation_sqlite", "O:" + user + "D:(A;;FA;;;" + user + ")(A;;FA;;;SY)", false},
		{"inherited_ace_in_protected_dacl_rejected", "O:" + user + "D:P(A;ID;FA;;;" + user + ")(A;;FA;;;SY)", false},
		{"empty_protected_dacl_missing_user", "O:" + user + "D:P", false},
		{"protected_system_only_missing_user", "O:" + user + "D:P(A;;FA;;;SY)", false},
		{"protected_everyone_read_rejected", "O:" + user + "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FR;;;WD)", false},
		{"protected_callback_ace_rejected", "O:" + user + "D:P(A;;FA;;;" + user + ")(XA;;FA;;;" + user + ";(Exists LingerCheck))", false},
		{"administrators_owner_rejected", "O:BAD:P(A;;FA;;;" + user + ")(A;;FA;;;SY)", false},
		{"null_dacl_rejected", "O:" + user, false},
	}
	for _, tc := range fileCases {
		t.Run("file_sd_"+tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("parse SDDL %q: %v", tc.sddl, sdErr)
			}
			if got := validateWindowsLockFileDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockFileDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
	if validateWindowsLockFileDescriptor(nil, userSID) {
		t.Fatal("validateWindowsLockFileDescriptor accepted nil descriptor")
	}

	companionCases := []struct {
		name string
		sddl string
		want bool
	}{
		{"inherited_user_sy_ba", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)(A;ID;FA;;;BA)", true},
		{"inherited_users_read_allowed", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)(A;ID;FR;;;BU)", true},
		{"inherited_au_read_exec_allowed", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)(A;ID;0x1200a9;;;AU)", true},
		{"explicit_users_read_rejected", "O:" + user + "D:(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FR;;;BU)", false},
		{"inherited_users_write_rejected", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)(A;ID;FW;;;BU)", false},
		{"explicit_users_write_rejected", "O:" + user + "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FW;;;BU)", false},
		{"everyone_full_control_rejected", "O:" + user + "D:P(A;;FA;;;WD)", false},
		{"inherited_foreign_write_dac_rejected", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;ID;0x00040000;;;S-1-5-21-1-2-3-4)", false},
		{"inherit_only_users_write_rejected", "O:" + user + "D:(A;ID;FA;;;" + user + ")(A;OICIIOID;FW;;;BU)", false},
		{"callback_ace_rejected", "O:" + user + "D:(A;ID;FA;;;" + user + ")(XA;ID;FA;;;" + user + ";(Exists LingerCheck))", false},
		{"administrators_owner_rejected", "O:BAD:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)", false},
		{"foreign_owner_rejected", "O:S-1-5-21-1-2-3-4D:(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)", false},
		{"missing_user_ace_rejected", "O:" + user + "D:(A;ID;FA;;;SY)(A;ID;FR;;;BU)", false},
		{"null_dacl_rejected", "O:" + user, false},
	}
	for _, tc := range companionCases {
		t.Run("companion_sd_"+tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("parse SDDL %q: %v", tc.sddl, sdErr)
			}
			if got := validateWindowsLockCompanionDescriptor(sd, userSID); got != tc.want {
				t.Fatalf("validateWindowsLockCompanionDescriptor(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
	if validateWindowsLockCompanionDescriptor(nil, userSID) {
		t.Fatal("validateWindowsLockCompanionDescriptor accepted nil descriptor")
	}

	t.Run("on_disk_administrators_owner_rejected_when_assignable", func(t *testing.T) {
		adminSID, sidErr := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
		if sidErr != nil {
			t.Fatalf("CreateWellKnownSid(Administrators): %v", sidErr)
		}
		lockDir := filepath.Join(t.TempDir(), "admin-owner-lock")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		holdInstallerLock(t, lockPath)

		if err := windows.SetNamedSecurityInfo(lockPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, adminSID, nil, nil, nil); err != nil {
			t.Logf("skipping on-disk Administrators owner mutation (non-elevated token): %v", err)
			return
		}
		t.Cleanup(func() {
			_ = windows.SetNamedSecurityInfo(lockPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, userSID, nil, nil, nil)
		})
		lockInfo := mustLstatForLockTest(t, lockPath)
		if ownedByCurrentUserAtPath(lockPath, lockInfo) {
			t.Fatal("ownedByCurrentUserAtPath accepted Administrators-owned operation.sqlite")
		}
		if pinRelease, ok := pinTrustedInstallerLock(lockDir, lockPath); ok {
			pinRelease()
			t.Fatal("pinTrustedInstallerLock accepted Administrators-owned operation.sqlite")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted Administrators-owned operation.sqlite")
		}

		// Also verify Administrators-owned -journal companion is rejected on disk.
		ensureWindowsOwnerForTest(t, lockPath, userSID)
		journalPath := lockPath + "-journal"
		if err := os.WriteFile(journalPath, []byte("journal"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := windows.SetNamedSecurityInfo(journalPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, adminSID, nil, nil, nil); err != nil {
			t.Fatalf("SetNamedSecurityInfo owner(%s): %v", journalPath, err)
		}
		t.Cleanup(func() {
			_ = windows.SetNamedSecurityInfo(journalPath, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, userSID, nil, nil, nil)
		})
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted Administrators-owned -journal companion")
		}
	})
}

func TestWindowsInstallerLockScopedPinBlocksConcurrentRenameSwapAndAllowsSQLiteProbe(t *testing.T) {
	t.Parallel()
	outerDir := filepath.Join(t.TempDir(), "outer")
	lockDir := filepath.Join(outerDir, "pinned-lock")
	if err := privatefs.EnsureDir(lockDir); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(lockDir, "operation.sqlite")
	releaseLock := holdInstallerLock(t, lockPath)

	releasePin, ok := pinTrustedInstallerLock(lockDir, lockPath)
	if !ok {
		t.Fatal("pinTrustedInstallerLock rejected legitimate protected current-user operation.sqlite")
	}
	defer releasePin()

	// SQLite probe must still detect BEGIN EXCLUSIVE as busy while the guard is held.
	if !installerLockFileBusy(context.Background(), lockPath) {
		t.Fatal("installerLockFileBusy = false while BEGIN EXCLUSIVE and pin guard are both held, want true")
	}

	// Release SQLite BEGIN EXCLUSIVE while keeping only our pin guard open so every
	// ERROR_SHARING_VIOLATION below is provably enforced by pinTrustedInstallerLock.
	releaseLock()
	if installerLockFileBusy(context.Background(), lockPath) {
		t.Fatal("installerLockFileBusy = true after SQLite lock release while pin guard is held, want false")
	}

	// Concurrent rename/delete of operation.sqlite, lockDir, and ancestor outerDir
	// must all fail with ERROR_SHARING_VIOLATION while the scoped guard is held.
	if err := os.Rename(lockPath, lockPath+".swapped"); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatalf("os.Rename(lockPath) while pinned = %v, want ERROR_SHARING_VIOLATION", err)
	}
	if err := os.Remove(lockPath); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatalf("os.Remove(lockPath) while pinned = %v, want ERROR_SHARING_VIOLATION", err)
	}
	if err := os.Rename(lockDir, lockDir+".swapped"); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatalf("os.Rename(lockDir) while pinned = %v, want ERROR_SHARING_VIOLATION", err)
	}
	if err := os.Rename(outerDir, outerDir+".swapped"); !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatalf("os.Rename(outerDir) while pinned = %v, want ERROR_SHARING_VIOLATION", err)
	}

	// Releasing the guard (idempotently) must close all handles so renames succeed.
	releasePin()
	releasePin()
	if err := os.Rename(lockPath, lockPath+".released"); err != nil {
		t.Fatalf("os.Rename(lockPath) after releasePin failed (leaked handle?): %v", err)
	}
	if err := os.Rename(lockDir, lockDir+".released"); err != nil {
		t.Fatalf("os.Rename(lockDir) after releasePin failed (leaked handle?): %v", err)
	}
	if err := os.Rename(outerDir, outerDir+".released"); err != nil {
		t.Fatalf("os.Rename(outerDir) after releasePin failed (leaked handle?): %v", err)
	}
}

func TestWindowsInstallerLockAcceptsLegitimatePrivateAndInheritedLock(t *testing.T) {
	t.Parallel()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	user := userSID.String()

	t.Run("privatefs_protected_dir", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "private-lock")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		release := holdInstallerLock(t, lockPath)

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if !ownedByCurrentUserAtPath(lockDir, parentInfo) {
			t.Fatal("ownedByCurrentUserAtPath rejected privatefs lock directory")
		}
		if !hasTrustedWritePermissions(lockDir, parentInfo) {
			t.Fatal("hasTrustedWritePermissions rejected privatefs lock directory")
		}
		if !singleLinkRegularFileAtPath(lockPath, lockInfo) {
			t.Fatal("singleLinkRegularFileAtPath rejected legitimate single-link operation.sqlite")
		}
		if !ownedByCurrentUserAtPath(lockPath, lockInfo) {
			t.Fatal("ownedByCurrentUserAtPath rejected legitimate operation.sqlite")
		}
		if !hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions rejected legitimate operation.sqlite")
		}
		if !installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = false while legitimate lock is held, want true")
		}
		release()
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = true after lock release, want false")
		}
	})

	t.Run("inherited_sy_ba_user_parent_with_protected_lock_file", func(t *testing.T) {
		outer := filepath.Join(t.TempDir(), "profile-root")
		if err := os.Mkdir(outer, 0o700); err != nil {
			t.Fatal(err)
		}
		setWindowsLockSDDL(t, outer, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;"+user+")", true)

		lockDir := filepath.Join(outer, "localmodels")
		if err := os.Mkdir(lockDir, 0o700); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(lockDir, "operation.sqlite")
		release := holdInstallerLock(t, lockPath)

		if mustDACLProtectedForLockTest(t, lockDir) {
			t.Fatal("precondition: expected inherited parent lockDir not to have SE_DACL_PROTECTED")
		}
		if !mustDACLProtectedForLockTest(t, lockPath) {
			t.Fatal("precondition: expected protected operation.sqlite to have SE_DACL_PROTECTED")
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if !ownedByCurrentUserAtPath(lockDir, parentInfo) {
			t.Fatal("ownedByCurrentUserAtPath rejected inherited SY/BA/user directory")
		}
		if !hasTrustedWritePermissions(lockDir, parentInfo) {
			t.Fatal("hasTrustedWritePermissions rejected inherited SY/BA/user directory")
		}
		if !singleLinkRegularFileAtPath(lockPath, lockInfo) {
			t.Fatal("singleLinkRegularFileAtPath rejected single-link lock file in inherited SY/BA/user dir")
		}
		if !hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions rejected protected lock file in inherited SY/BA/user dir")
		}
		if !installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = false on legitimate inherited parent + protected lock, want true")
		}
		release()
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = true after lock release, want false")
		}
	})

	t.Run("read_only_other_parent_with_private_lock_file", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "readonly-other-parent")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		setWindowsLockSDDL(t, lockDir, "D:P(A;OICI;FA;;;"+user+")(A;OICI;FA;;;SY)(A;OICI;FR;;;BU)", true)

		lockPath := filepath.Join(lockDir, "operation.sqlite")
		release := holdInstallerLock(t, lockPath)

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if !hasTrustedWritePermissions(lockDir, parentInfo) {
			t.Fatal("hasTrustedWritePermissions rejected parent with non-writable Users read ACE")
		}
		if !hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions rejected owner-only operation.sqlite inside read-only-other parent")
		}
		if !installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = false while legitimate lock is held, want true")
		}
		release()
	})

	t.Run("empty_db_begin_exclusive_journal_inherits_users_read_ace", func(t *testing.T) {
		lockDir := filepath.Join(t.TempDir(), "empty-db-users-read-parent")
		if err := privatefs.EnsureDir(lockDir); err != nil {
			t.Fatal(err)
		}
		setWindowsLockSDDL(t, lockDir, "D:P(A;OICI;FA;;;"+user+")(A;OICI;FA;;;SY)(A;OICI;FR;;;BU)", true)

		lockPath := filepath.Join(lockDir, "operation.sqlite")
		release := holdEmptyInstallerLockForTest(t, lockPath)

		journalPath := lockPath + "-journal"
		journalInfo, statErr := os.Lstat(journalPath)
		if statErr != nil {
			t.Fatalf("expected SQLite to create %s on empty-DB BEGIN EXCLUSIVE: %v", journalPath, statErr)
		}
		if journalInfo.Size() == 0 {
			t.Fatalf("expected non-empty %s while BEGIN EXCLUSIVE is held", journalPath)
		}
		ensureWindowsOwnerForTest(t, journalPath, userSID)
		if mustDACLProtectedForLockTest(t, journalPath) {
			t.Fatal("precondition: expected auto-created -journal to inherit parent DACL without SE_DACL_PROTECTED")
		}

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if !hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions rejected empty-DB lock with inherited Users:Read -journal")
		}
		if !installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = false while empty-DB BEGIN EXCLUSIVE and inherited Users:Read -journal are held, want true")
		}
		release()
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = true after empty-DB lock rollback/close, want false")
		}
	})
}
