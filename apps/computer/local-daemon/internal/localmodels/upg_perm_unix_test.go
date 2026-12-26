//go:build !windows

package localmodels

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

type fakeUnixPermFileInfo struct {
	name  string
	mode  fs.FileMode
	uid   uint32
	gid   uint32
	nlink uint64
}

func (f fakeUnixPermFileInfo) Name() string       { return f.name }
func (f fakeUnixPermFileInfo) Size() int64        { return 16 }
func (f fakeUnixPermFileInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeUnixPermFileInfo) ModTime() time.Time { return time.Unix(0, 0) }
func (f fakeUnixPermFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeUnixPermFileInfo) Sys() any {
	st := &syscall.Stat_t{Uid: f.uid, Gid: f.gid}
	nlink := f.nlink
	if nlink == 0 {
		nlink = 1
	}
	reflect.ValueOf(&st.Nlink).Elem().SetUint(nlink)
	return st
}

func TestHasSafeWriteModePolicyMatrix(t *testing.T) {
	t.Parallel()

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	cases := []struct {
		name       string
		goos       string
		mode       fs.FileMode
		entryUID   uint32
		entryGID   uint32
		currentUID uint32
		currentGID uint32
		isUPG      func(uint32, uint32) bool
		want       bool
	}{
		// Linux UPG single-user 0775/0770/0664/0660 allowed.
		{"linux_upg_dir_0775", "linux", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_dir_0770", "linux", fs.ModeDir | 0o770, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_file_0664", "linux", 0o664, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_file_0660", "linux", 0o660, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_exec_0775", "linux", 0o775, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_ldap_upg_dir_0775", "linux", fs.ModeDir | 0o775, 1001, 1002, 1001, 1002, upgYes, true},
		{"linux_ldap_upg_file_0664", "linux", 0o664, 1001, 1002, 1001, 1002, upgYes, true},

		// Already-safe permissions allowed on every Unix platform.
		{"linux_dir_0755", "linux", fs.ModeDir | 0o755, 1001, 100, 1001, 100, upgNo, true},
		{"linux_dir_0700", "linux", fs.ModeDir | 0o700, 1001, 100, 1001, 100, upgNo, true},
		{"linux_file_0644", "linux", 0o644, 1001, 100, 1001, 100, upgNo, true},
		{"darwin_dir_0755", "darwin", fs.ModeDir | 0o755, 501, 20, 501, 20, upgNo, true},
		{"darwin_file_0644", "darwin", 0o644, 501, 20, 501, 20, upgNo, true},

		// Non-Linux group-writable must be rejected even if isUPG returns true.
		{"darwin_dir_0775_rejected", "darwin", fs.ModeDir | 0o775, 501, 501, 501, 501, upgYes, false},
		{"darwin_file_0664_rejected", "darwin", 0o664, 501, 501, 501, 501, upgYes, false},
		{"freebsd_dir_0775_rejected", "freebsd", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgYes, false},

		// Shared / multi-member or supplementary groups must be rejected on Linux.
		{"linux_multi_member_dir_0775_rejected", "linux", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgNo, false},
		{"linux_multi_member_file_0664_rejected", "linux", 0o664, 1001, 1001, 1001, 1001, upgNo, false},
		{"linux_shared_users_dir_0775_rejected", "linux", fs.ModeDir | 0o775, 1000, 100, 1000, 100, upgNo, false},
		{"linux_supplementary_group_dir_0775_rejected", "linux", fs.ModeDir | 0o775, 1001, 137, 1001, 1001, upgYes, false},
		{"linux_supplementary_group_file_0664_rejected", "linux", 0o664, 1001, 137, 1001, 1001, upgYes, false},
		{"linux_nil_isupg_callback_rejected", "linux", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, nil, false},

		// World-writable unconditionally rejected.
		{"linux_upg_world_writable_dir_0777_rejected", "linux", fs.ModeDir | 0o777, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_world_writable_dir_0757_rejected", "linux", fs.ModeDir | 0o757, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_world_writable_dir_0702_rejected", "linux", fs.ModeDir | 0o702, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_world_writable_file_0666_rejected", "linux", 0o666, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_world_writable_file_0646_rejected", "linux", 0o646, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_world_writable_file_0602_rejected", "linux", 0o602, 1001, 1001, 1001, 1001, upgYes, false},

		// Special bits with group-write rejected on Linux UPG.
		{"linux_upg_setgid_dir_2775_rejected", "linux", fs.ModeDir | os.ModeSetgid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_sticky_dir_1775_rejected", "linux", fs.ModeDir | os.ModeSticky | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_setuid_dir_4775_rejected", "linux", fs.ModeDir | os.ModeSetuid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_setgid_file_2664_rejected", "linux", os.ModeSetgid | 0o664, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_setuid_file_4664_rejected", "linux", os.ModeSetuid | 0o664, 1001, 1001, 1001, 1001, upgYes, false},
		{"linux_upg_sticky_file_1664_rejected", "linux", os.ModeSticky | 0o664, 1001, 1001, 1001, 1001, upgYes, false},

		// Foreign owner and symlinks rejected unconditionally.
		{"foreign_owner_0755_rejected", "linux", fs.ModeDir | 0o755, 1002, 1001, 1001, 1001, upgYes, false},
		{"foreign_owner_0775_rejected", "linux", fs.ModeDir | 0o775, 1002, 1001, 1001, 1001, upgYes, false},
		{"symlink_0775_rejected", "linux", os.ModeSymlink | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"symlink_0755_rejected", "linux", os.ModeSymlink | 0o755, 1001, 1001, 1001, 1001, upgYes, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := hasSafeWriteMode(
				tc.goos,
				tc.mode,
				tc.entryUID,
				tc.entryGID,
				tc.currentUID,
				tc.currentGID,
				tc.isUPG,
			)
			if got != tc.want {
				t.Fatalf("hasSafeWriteMode(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestLinuxUPGGroupAndPasswdMemberDetection(t *testing.T) {
	t.Parallel()

	groupData := strings.Join([]string{
		"# comment",
		"root:x:0:",
		"alice:x:1000:",
		"bob:x:1001:bob",
		"carol:x:1002:carol,dave",
		"solo_num:x:1003:",
		"named_num:x:1004:someone",
		"malformed_line",
	}, "\n")
	if groupHasOtherMembers(strings.NewReader(groupData), 1000, "alice") {
		t.Fatal("empty member list should not report other members")
	}
	if groupHasOtherMembers(strings.NewReader(groupData), 1001, "bob") {
		t.Fatal("self-only member list should not report other members")
	}
	if !groupHasOtherMembers(strings.NewReader(groupData), 1002, "carol") {
		t.Fatal("supplementary member dave must be detected")
	}
	if groupHasOtherMembers(strings.NewReader(groupData), 1003, "") {
		t.Fatal("empty member list with empty username should not report other members")
	}
	if !groupHasOtherMembers(strings.NewReader(groupData), 1004, "") {
		t.Fatal("non-empty member list with empty username must fail closed")
	}

	passwdData := strings.Join([]string{
		"# comment",
		"alice:x:1000:1000::/home/alice:/bin/bash",
		"bob:x:1001:1001::/home/bob:/bin/bash",
		"shared_user:x:1002:1001::/home/shared:/bin/bash",
		"solo_uid:x:1005:1005::/home/solo:/bin/sh",
	}, "\n")
	if passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1000, 1000, "alice") {
		t.Fatal("sole primary GID owner alice should not report other users")
	}
	if !passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1001, 1001, "bob") {
		t.Fatal("other user sharing primary GID 1001 must be detected")
	}
	if passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1005, 1005, "") {
		t.Fatal("sole primary GID owner matched by UID should not report other users")
	}
	if !passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1001, 1001, "") {
		t.Fatal("other UID sharing primary GID 1001 must be detected even with empty username")
	}
}

func TestInstallerLockFileBusyUPGPermissions(t *testing.T) {
	t.Parallel()

	uid := uint32(os.Getuid())
	gid := uint32(os.Getgid())

	linuxUPG := writePermPolicy{
		goos:       "linux",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(u, g uint32) bool { return u == uid && g == gid },
	}
	linuxMultiMember := writePermPolicy{
		goos:       "linux",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(uint32, uint32) bool { return false },
	}
	darwinPolicy := writePermPolicy{
		goos:       "darwin",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(uint32, uint32) bool { return true },
	}

	t.Run("linux_upg_0775_parent_and_0664_lock_detects_exclusive_lock", func(t *testing.T) {
		t.Parallel()
		parent := filepath.Join(t.TempDir(), "localmodels")
		if err := os.MkdirAll(parent, 0o700); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(parent, "operation.sqlite")
		release := holdInstallerLock(t, lockPath)
		if err := os.Chmod(parent, 0o775); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(lockPath, 0o664); err != nil {
			t.Fatal(err)
		}

		// Ensure the test file actually has the primary group matching currentGID
		// so simulated Linux UPG reflects real Linux UPG ownership.
		parentInfo, err := os.Lstat(parent)
		if err != nil {
			t.Fatal(err)
		}
		fileInfo, err := os.Lstat(lockPath)
		if err != nil {
			t.Fatal(err)
		}
		pStat := parentInfo.Sys().(*syscall.Stat_t)
		fStat := fileInfo.Sys().(*syscall.Stat_t)
		localLinuxUPG := writePermPolicy{
			goos:       "linux",
			currentUID: pStat.Uid,
			currentGID: pStat.Gid,
			isUPG:      func(u, g uint32) bool { return u == pStat.Uid && g == pStat.Gid && fStat.Gid == pStat.Gid },
		}

		if !installerLockFileBusyWithPolicy(context.Background(), lockPath, localLinuxUPG) {
			t.Fatal("installerLockFileBusyWithPolicy(Linux UPG 0775/0664 while BEGIN EXCLUSIVE held) = false, want true")
		}
		if installerLockFileBusyWithPolicy(context.Background(), lockPath, linuxMultiMember) {
			t.Fatal("installerLockFileBusyWithPolicy(Linux multi-member 0775) = true, want false")
		}
		if installerLockFileBusyWithPolicy(context.Background(), lockPath, darwinPolicy) {
			t.Fatal("installerLockFileBusyWithPolicy(darwin 0775) = true, want false")
		}

		release()
		if installerLockFileBusyWithPolicy(context.Background(), lockPath, localLinuxUPG) {
			t.Fatal("installerLockFileBusyWithPolicy(Linux UPG 0775/0664 after release) = true, want false")
		}
	})

	t.Run("linux_upg_rejects_world_writable_and_special_bit_parent_or_file", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name       string
			parentMode os.FileMode
			fileMode   os.FileMode
		}{
			{"world_writable_parent_0777", 0o777, 0o644},
			{"world_writable_file_0666", 0o755, 0o666},
			{"setgid_parent_2775", os.ModeSetgid | 0o775, 0o644},
			{"sticky_parent_1775", os.ModeSticky | 0o775, 0o644},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				parent := filepath.Join(t.TempDir(), "localmodels")
				if err := os.MkdirAll(parent, 0o700); err != nil {
					t.Fatal(err)
				}
				lockPath := filepath.Join(parent, "operation.sqlite")
				holdInstallerLock(t, lockPath)
				if err := os.Chown(parent, -1, os.Getgid()); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(lockPath, tc.fileMode); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(parent, tc.parentMode); err != nil {
					t.Fatal(err)
				}
				defer func() { _ = os.Chmod(parent, 0o700) }()

				parentInfo, err := os.Lstat(parent)
				if err != nil {
					t.Fatal(err)
				}
				if parentInfo.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky|0o777) != tc.parentMode {
					t.Skipf("filesystem stripped special mode bits: got %v, want %v", parentInfo.Mode(), tc.parentMode)
				}
				pStat := parentInfo.Sys().(*syscall.Stat_t)
				policy := writePermPolicy{
					goos:       "linux",
					currentUID: pStat.Uid,
					currentGID: pStat.Gid,
					isUPG:      func(uint32, uint32) bool { return true },
				}
				if installerLockFileBusyWithPolicy(context.Background(), lockPath, policy) {
					t.Fatalf("installerLockFileBusyWithPolicy(%s) = true, want false", tc.name)
				}
			})
		}
	})

	t.Run("linux_multi_member_rejects_0664_lock_file_in_0755_parent", func(t *testing.T) {
		t.Parallel()
		parent := filepath.Join(t.TempDir(), "localmodels")
		if err := os.MkdirAll(parent, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(parent, 0o755); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(parent, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		if err := os.Chmod(lockPath, 0o664); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusyWithPolicy(context.Background(), lockPath, linuxMultiMember) {
			t.Fatal("0664 operation.sqlite under multi-member group must be rejected")
		}
		if !installerLockFileBusyWithPolicy(context.Background(), lockPath, linuxUPG) {
			// Verify gid mismatch on macOS TempDir (/var/folders can inherit wheel/staff gid != getgid).
			info, err := os.Lstat(lockPath)
			if err != nil {
				t.Fatal(err)
			}
			fStat := info.Sys().(*syscall.Stat_t)
			matchedPolicy := writePermPolicy{
				goos:       "linux",
				currentUID: fStat.Uid,
				currentGID: fStat.Gid,
				isUPG:      func(uint32, uint32) bool { return true },
			}
			if !installerLockFileBusyWithPolicy(context.Background(), lockPath, matchedPolicy) {
				t.Fatal("0664 operation.sqlite under verified Linux UPG must detect exclusive lock")
			}
		}
	})
}

func TestCheckKitEntryPermissionsUPG(t *testing.T) {
	t.Parallel()

	const (
		uid = uint32(1001)
		gid = uint32(1001)
	)
	linuxUPG := writePermPolicy{
		goos:       "linux",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(u, g uint32) bool { return u == uid && g == gid },
	}
	linuxMultiMember := writePermPolicy{
		goos:       "linux",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(uint32, uint32) bool { return false },
	}
	darwinPolicy := writePermPolicy{
		goos:       "darwin",
		currentUID: uid,
		currentGID: gid,
		isUPG:      func(uint32, uint32) bool { return true },
	}

	cases := []struct {
		name      string
		info      os.FileInfo
		expectDir bool
		policy    writePermPolicy
		wantOK    bool
	}{
		{"linux_upg_dir_0775_allowed", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o775, uid: uid, gid: gid}, true, linuxUPG, true},
		{"linux_upg_dir_0770_allowed", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o770, uid: uid, gid: gid}, true, linuxUPG, true},
		{"linux_upg_file_0664_allowed", fakeUnixPermFileInfo{mode: 0o664, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, true},
		{"linux_upg_exec_0775_allowed", fakeUnixPermFileInfo{mode: 0o775, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, true},
		{"linux_multi_member_dir_0775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o775, uid: uid, gid: gid}, true, linuxMultiMember, false},
		{"linux_multi_member_file_0664_rejected", fakeUnixPermFileInfo{mode: 0o664, uid: uid, gid: gid, nlink: 1}, false, linuxMultiMember, false},
		{"darwin_dir_0775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o775, uid: uid, gid: gid}, true, darwinPolicy, false},
		{"darwin_file_0664_rejected", fakeUnixPermFileInfo{mode: 0o664, uid: uid, gid: gid, nlink: 1}, false, darwinPolicy, false},
		{"linux_upg_world_writable_dir_0777_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o777, uid: uid, gid: gid}, true, linuxUPG, false},
		{"linux_upg_world_writable_file_0666_rejected", fakeUnixPermFileInfo{mode: 0o666, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, false},
		{"linux_upg_setgid_dir_2775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | os.ModeSetgid | 0o775, uid: uid, gid: gid}, true, linuxUPG, false},
		{"linux_upg_sticky_dir_1775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | os.ModeSticky | 0o775, uid: uid, gid: gid}, true, linuxUPG, false},
		{"linux_upg_setuid_file_4755_rejected", fakeUnixPermFileInfo{mode: os.ModeSetuid | 0o755, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, false},
		{"linux_upg_setgid_file_2755_rejected", fakeUnixPermFileInfo{mode: os.ModeSetgid | 0o755, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, false},
		{"linux_upg_supplementary_group_0775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o775, uid: uid, gid: gid + 5}, true, linuxUPG, false},
		{"linux_upg_hardlink_file_0664_rejected", fakeUnixPermFileInfo{mode: 0o664, uid: uid, gid: gid, nlink: 2}, false, linuxUPG, false},
		{"linux_upg_symlink_0775_rejected", fakeUnixPermFileInfo{mode: os.ModeSymlink | 0o775, uid: uid, gid: gid, nlink: 1}, false, linuxUPG, false},
		{"linux_upg_foreign_owner_0775_rejected", fakeUnixPermFileInfo{mode: fs.ModeDir | 0o775, uid: uid + 1, gid: gid}, true, linuxUPG, false},
		{"nil_info_rejected", nil, false, linuxUPG, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := checkKitEntryPermissionsWithPolicy(tc.info, tc.expectDir, tc.policy)
			if tc.wantOK && err != nil {
				t.Fatalf("checkKitEntryPermissionsWithPolicy(%s) = %v, want nil", tc.name, err)
			}
			if !tc.wantOK && err == nil {
				t.Fatalf("checkKitEntryPermissionsWithPolicy(%s) = nil, want error", tc.name)
			}
		})
	}
}

func TestLinuxUPGUmask0002RealRuntime(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("real Linux UPG umask 0002 integration check runs on Linux")
	}
	if !isLinuxUserPrivateGroup(uint32(os.Getuid()), uint32(os.Getgid())) {
		t.Skip("host primary group is not a single-user User Private Group")
	}

	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	base := t.TempDir()
	lockDir := filepath.Join(base, "localmodels")
	if err := os.MkdirAll(lockDir, 0o777); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(lockDir, "operation.sqlite")
	release := holdInstallerLock(t, lockPath)
	if !installerLockFileBusy(context.Background(), lockPath) {
		t.Fatal("installerLockFileBusy under Linux UPG umask 0002 returned false while BEGIN EXCLUSIVE held")
	}
	release()
	if installerLockFileBusy(context.Background(), lockPath) {
		t.Fatal("installerLockFileBusy under Linux UPG umask 0002 returned true after release")
	}

	kitDir := filepath.Join(base, "kit")
	if err := os.MkdirAll(kitDir, 0o777); err != nil {
		t.Fatal(err)
	}
	resolvedKit, err := filepath.EvalSymlinks(kitDir)
	if err != nil {
		t.Fatal(err)
	}
	kitFile := filepath.Join(kitDir, "python")
	if err := os.WriteFile(kitFile, []byte("#!/bin/sh\n"), 0o777); err != nil {
		t.Fatal(err)
	}
	dirInfo, err := os.Lstat(kitDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := checkKitEntryPermissions(dirInfo, true); err != nil {
		t.Fatalf("checkKitEntryPermissions(dir %04o): %v", dirInfo.Mode().Perm(), err)
	}
	fileInfo, err := os.Lstat(kitFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := checkKitEntryPermissions(fileInfo, false); err != nil {
		t.Fatalf("checkKitEntryPermissions(file %04o): %v", fileInfo.Mode().Perm(), err)
	}
	if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "python", false); err != nil {
		t.Fatalf("verifyRelativeKitEntry(python %04o): %v", fileInfo.Mode().Perm(), err)
	}
}
