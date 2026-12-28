//go:build windows

package localmodels

import (
	"context"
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

	t.Run("companion_journal_everyone_full_control", func(t *testing.T) {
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
		setWindowsLockSDDL(t, journalPath, "D:P(A;;FA;;;WD)", true)

		parentInfo := mustLstatForLockTest(t, lockDir)
		lockInfo := mustLstatForLockTest(t, lockPath)
		if hasTrustedLockFilePermissions(lockDir, parentInfo, lockPath, lockInfo) {
			t.Fatal("hasTrustedLockFilePermissions accepted world-writable -journal companion")
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy accepted world-writable -journal companion")
		}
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
		if ownedByCurrentUser(junctionInfo) {
			t.Fatal("ownedByCurrentUser accepted directory junction")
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

func TestWindowsInstallerLockOwnerAndInheritOnlyDescriptorRules(t *testing.T) {
	t.Parallel()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	user := userSID.String()

	ownerCases := []struct {
		name    string
		sddl    string
		isAdmin bool
		want    bool
	}{
		{"current_user_standard", "O:" + user + "D:P(A;;FA;;;" + user + ")", false, true},
		{"administrators_for_admin", "O:BAD:P(A;;FA;;;" + user + ")", true, true},
		{"administrators_for_standard_user", "O:BAD:P(A;;FA;;;" + user + ")", false, false},
		{"system_for_admin", "O:SYD:P(A;;FA;;;" + user + ")", true, false},
		{"everyone_for_admin", "O:WDD:P(A;;FA;;;" + user + ")", true, false},
		{"foreign_sid_for_admin", "O:S-1-5-21-1-2-3-4D:P(A;;FA;;;" + user + ")", true, false},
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
			if got := isTrustedWindowsOwnerWith(owner, userSID, func() bool { return tc.isAdmin }); got != tc.want {
				t.Fatalf("isTrustedWindowsOwnerWith(%s, isAdmin=%v) = %v, want %v", owner.String(), tc.isAdmin, got, tc.want)
			}
		})
	}

	daclCases := []struct {
		name string
		sddl string
		want bool
	}{
		{"private_user_sy_ba", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true},
		{"inherit_only_creator_owner", "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)(A;OICIIO;GA;;;CO)", true},
		{"inherit_only_everyone_read", "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FR;;;WD)", true},
		{"inherit_only_everyone_full_control", "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FA;;;WD)", false},
		{"inherit_only_users_write", "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;FW;;;BU)", false},
		{"inherit_only_authenticated_users_modify", "D:P(A;OICI;FA;;;" + user + ")(A;OICIIO;0x1301bf;;;AU)", false},
		{"inherit_only_callback_ace", "D:P(A;OICI;FA;;;" + user + ")(XA;OICIIO;FA;;;" + user + ";(Exists LingerCheck))", false},
		{"null_dacl", "O:" + user, false},
	}
	for _, tc := range daclCases {
		t.Run("inherit_only_"+tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("parse SDDL %q: %v", tc.sddl, sdErr)
			}
			if got := hasNoUntrustedInheritOnlyWriteACE(sd, userSID); got != tc.want {
				t.Fatalf("hasNoUntrustedInheritOnlyWriteACE(%s) = %v, want %v", tc.sddl, got, tc.want)
			}
		})
	}
	if hasNoUntrustedInheritOnlyWriteACE(nil, userSID) {
		t.Fatal("hasNoUntrustedInheritOnlyWriteACE accepted nil descriptor")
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

	t.Run("inherited_sy_ba_user_like_windows_tempdir", func(t *testing.T) {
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
			t.Fatal("hasTrustedLockFilePermissions rejected inherited SY/BA/user lock file")
		}
		if !installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = false on legitimate inherited SY/BA/user lock, want true")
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
		setWindowsLockSDDL(t, lockPath, "D:P(A;;FA;;;"+user+")(A;;FA;;;SY)", true)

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
}
