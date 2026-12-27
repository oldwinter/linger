//go:build !windows

package privatefs

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestPrivateWritePreservesExistingParentPermissions(t *testing.T) {
	parent := t.TempDir()
	if err := os.Chmod(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(parent, "credential")
	if err := WriteFile(path, []byte("private"), true); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(parent)
	if err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("parent permissions changed: %v %v", info, err)
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatal(err)
	}
}

func TestCheckFileReturnsNotExistForUnlinkedRegularFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lock")
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := CheckFile(file, "file", false); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("CheckFile(unlinked) = %v, want fs.ErrNotExist", err)
	}
}

func TestIsTightenableUPGDirPolicyMatrix(t *testing.T) {
	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	cases := []struct {
		name       string
		mode       fs.FileMode
		dirUID     uint32
		dirGID     uint32
		currentUID uint32
		currentGID uint32
		isUPG      func(uint32, uint32) bool
		want       bool
	}{
		{"linux_upg_0775", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_0770", fs.ModeDir | 0o770, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_ldap_upg_0775", fs.ModeDir | 0o775, 1001, 1002, 1001, 1002, upgYes, true},
		{"macos_staff_0775_rejected", fs.ModeDir | 0o775, 501, 20, 501, 20, upgNo, false},
		{"linux_shared_users_0775_rejected", fs.ModeDir | 0o775, 1000, 100, 1000, 100, upgNo, false},
		{"supplementary_group_0775_rejected", fs.ModeDir | 0o775, 1001, 137, 1001, 1001, upgYes, false},
		{"foreign_owner_0775_rejected", fs.ModeDir | 0o775, 1002, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0777_rejected", fs.ModeDir | 0o777, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0757_rejected", fs.ModeDir | 0o757, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0702_rejected", fs.ModeDir | 0o702, 1001, 1001, 1001, 1001, upgYes, false},
		{"setgid_team_dir_2775_rejected", fs.ModeDir | os.ModeSetgid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"sticky_dir_1775_rejected", fs.ModeDir | os.ModeSticky | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"setuid_dir_4775_rejected", fs.ModeDir | os.ModeSetuid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"regular_file_0664_rejected", 0o664, 1001, 1001, 1001, 1001, upgYes, false},
		{"already_safe_0755_not_repaired", fs.ModeDir | 0o755, 1001, 1001, 1001, 1001, upgYes, false},
		{"already_safe_0700_not_repaired", fs.ModeDir | 0o700, 1001, 1001, 1001, 1001, upgYes, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := isTightenableUPGDir(tc.mode, tc.dirUID, tc.dirGID, tc.currentUID, tc.currentGID, tc.isUPG)
			if got != tc.want {
				t.Fatalf("isTightenableUPGDir(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestUmask0002UPGParentTightenedAndSafeOperationsSucceed(t *testing.T) {
	if _, ok := isPrimaryGroupNamedForUser(uint32(os.Getuid()), uint32(os.Getgid())); !ok {
		t.Skip("host primary group is not named for the current user")
	}
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	base := t.TempDir()

	// 1. EnsureDir tightens a 0775 UPG directory to 0700.
	ensuredDir := filepath.Join(base, "ensured")
	if err := os.MkdirAll(ensuredDir, 0o777); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(ensuredDir); err != nil || info.Mode().Perm() != 0o775 {
		t.Fatalf("precondition ensuredDir perm = %v (err=%v), want 0775", info, err)
	}
	if err := EnsureDir(ensuredDir); err != nil {
		t.Fatalf("EnsureDir(0775 UPG): %v", err)
	}
	if err := CheckPath(ensuredDir, "directory", true); err != nil {
		t.Fatalf("CheckPath after EnsureDir: %v", err)
	}

	// 2. WriteFileContext tightens a 0775 UPG parent to 0700 and enforces 0600
	// files; ReplaceFileContext then atomically replaces the target in place.
	stateDir := filepath.Join(base, "state-0775")
	if err := os.MkdirAll(stateDir, 0o777); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0o775 {
		t.Fatalf("precondition stateDir perm = %v (err=%v), want 0775", info, err)
	}
	// Direct CheckPath must stay strictly read-only and reject 0775 without modifying mode.
	if err := CheckPath(stateDir, "directory", false); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("CheckPath(0775) = %v, want errUnsafePathPermissions", err)
	}
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0o775 {
		t.Fatalf("CheckPath modified directory permissions: %v %v", info, err)
	}

	dest := filepath.Join(stateDir, "privacy-airlock.json")
	if err := WriteFileContext(context.Background(), dest, []byte(`{"v":1}`), true); err != nil {
		t.Fatalf("WriteFileContext(exclusive) in 0775 UPG dir: %v", err)
	}
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("stateDir perm after WriteFileContext = %04o (err=%v), want 0700", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(dest); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("dest perm = %04o (err=%v), want 0600", info.Mode().Perm(), err)
	}

	staged := filepath.Join(stateDir, "staged.tmp")
	if err := WriteFileContext(context.Background(), staged, []byte(`{"v":2}`), false); err != nil {
		t.Fatalf("WriteFileContext(staged): %v", err)
	}
	if err := ReplaceFileContext(context.Background(), staged, dest); err != nil {
		t.Fatalf("ReplaceFileContext: %v", err)
	}
	if data, err := ReadFile(dest, 64); err != nil || string(data) != `{"v":2}` {
		t.Fatalf("ReadFile after replace = (%q, %v), want {\"v\":2}", data, err)
	}
	if info, err := os.Stat(dest); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("replaced dest perm = %04o (err=%v), want 0600", info.Mode().Perm(), err)
	}

	// 3. Self-owned UPG 0770 directory also tightens to 0700.
	dir0770 := filepath.Join(base, "state-0770")
	if err := os.Mkdir(dir0770, 0o770); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir0770, 0o770); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(filepath.Join(dir0770, "secret.json"), []byte("ok"), false); err != nil {
		t.Fatalf("WriteFile in 0770 UPG dir: %v", err)
	}
	if info, err := os.Stat(dir0770); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("dir0770 perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
	}

	// 4. Absolute non-symlink HOME at 0775 strips only group-write (0775 -> 0755).
	sandboxHome := filepath.Join(base, "sandbox-home")
	if err := os.Mkdir(sandboxHome, 0o777); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", sandboxHome)
	homeFile := filepath.Join(sandboxHome, "computer.json")
	if err := WriteFile(homeFile, []byte("{}"), false); err != nil {
		t.Fatalf("WriteFile in 0775 HOME: %v", err)
	}
	if info, err := os.Stat(sandboxHome); err != nil || info.Mode().Perm() != 0o755 {
		t.Fatalf("sandboxHome perm = %04o (err=%v), want 0755", info.Mode().Perm(), err)
	}
	if err := CheckPath(homeFile, "file", true); err != nil {
		t.Fatalf("CheckPath(homeFile): %v", err)
	}

	// 5. Symlinked HOME or relative HOME must NOT classify a private subdir as HOME;
	// the real 0775 subdir must still be tightened all the way to 0700.
	subForSym := filepath.Join(base, "sub-sym-home")
	if err := os.Mkdir(subForSym, 0o777); err != nil {
		t.Fatal(err)
	}
	symHome := filepath.Join(base, "home-symlink")
	if err := os.Symlink(subForSym, symHome); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", symHome)
	if err := WriteFile(filepath.Join(subForSym, "secret.json"), []byte("ok"), false); err != nil {
		t.Fatalf("WriteFile under symlinked HOME: %v", err)
	}
	if info, err := os.Stat(subForSym); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("symlinked HOME target perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
	}

	subForRel := filepath.Join(base, "sub-rel-home")
	if err := os.Mkdir(subForRel, 0o777); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", ".")
	if err := WriteFile(filepath.Join(subForRel, "secret.json"), []byte("ok"), false); err != nil {
		t.Fatalf("WriteFile under relative HOME: %v", err)
	}
	if info, err := os.Stat(subForRel); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("relative HOME target perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
	}
}

func TestGroupAndPasswdOtherMemberDetection(t *testing.T) {
	groupData := strings.Join([]string{
		"# comment",
		"root:x:0:",
		"alice:x:1000:",
		"bob:x:1001:bob",
		"shared:x:1002:carol,dave",
		"malformed_line",
	}, "\n")
	if groupHasOtherMembers(strings.NewReader(groupData), 1000, "alice") {
		t.Fatal("empty member list should not report other members")
	}
	if groupHasOtherMembers(strings.NewReader(groupData), 1001, "bob") {
		t.Fatal("self-only member list should not report other members")
	}
	if !groupHasOtherMembers(strings.NewReader(groupData), 1002, "carol") {
		t.Fatal("other supplementary member dave must be detected")
	}

	passwdData := strings.Join([]string{
		"alice:x:1000:1000::/home/alice:/bin/bash",
		"bob:x:1001:1001::/home/bob:/bin/bash",
		"shared_user:x:1002:1001::/home/shared:/bin/bash",
	}, "\n")
	if passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1000, "alice") {
		t.Fatal("sole primary GID owner alice should not report other users")
	}
	if !passwdHasOtherPrimaryGID(strings.NewReader(passwdData), 1001, "bob") {
		t.Fatal("other user sharing primary GID 1001 must be detected")
	}
}

func TestRemoveFileContextAndStageFileContextFailClosed(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "private")
	if err := EnsureDir(dir); err != nil {
		t.Fatal(err)
	}

	// Missing parent and missing file return nil.
	if err := RemoveFile(filepath.Join(base, "nonexistent-dir", "org-policy.json")); err != nil {
		t.Fatalf("RemoveFile(missing parent) = %v, want nil", err)
	}
	if err := RemoveFile(filepath.Join(dir, "missing.json")); err != nil {
		t.Fatalf("RemoveFile(missing file) = %v, want nil", err)
	}

	// Valid 0600 file inside 0700 dir is removed cleanly.
	target := filepath.Join(dir, "org-policy.json")
	if err := WriteFile(target, []byte(`{"ok":true}`), false); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(target); err != nil {
		t.Fatalf("RemoveFile(valid 0600): %v", err)
	}
	if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("target still exists after RemoveFile: err=%v", err)
	}

	// Symlink target must be rejected fail-closed without unlinking either link or real file.
	realFile := filepath.Join(dir, "real.json")
	if err := WriteFile(realFile, []byte("keep"), false); err != nil {
		t.Fatal(err)
	}
	symFile := filepath.Join(dir, "link.json")
	if err := os.Symlink(realFile, symFile); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(symFile); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("RemoveFile(symlink target) = %v, want errUnsafePathPermissions", err)
	}
	if _, err := os.Lstat(symFile); err != nil {
		t.Fatalf("symlink target was unlinked: %v", err)
	}
	if _, err := os.Stat(realFile); err != nil {
		t.Fatalf("real target was unlinked: %v", err)
	}

	// Hardlink target (Nlink > 1) must be rejected fail-closed.
	hardlink := filepath.Join(dir, "hardlink.json")
	if err := os.Link(realFile, hardlink); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(hardlink); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("RemoveFile(hardlink) = %v, want errUnsafePathPermissions", err)
	}
	_ = os.Remove(hardlink)

	// Directory target must be rejected fail-closed.
	subDir := filepath.Join(dir, "subdir")
	if err := os.Mkdir(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(subDir); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("RemoveFile(directory) = %v, want errUnsafePathPermissions", err)
	}

	// Broad-permission target (0644) must be rejected fail-closed.
	broadFile := filepath.Join(dir, "broad.json")
	if err := os.WriteFile(broadFile, []byte("broad"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(broadFile, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(broadFile); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("RemoveFile(0644 file) = %v, want errUnsafePathPermissions", err)
	}

	// Symlink parent and world-writable 0777 parent must fail closed without unlinking.
	symParent := filepath.Join(base, "sym-parent-rm")
	if err := os.Symlink(dir, symParent); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(filepath.Join(symParent, "real.json")); err == nil {
		t.Fatal("RemoveFile accepted symlink parent")
	}
	if _, err := os.Stat(realFile); err != nil {
		t.Fatalf("realFile was unlinked via symlink parent: %v", err)
	}

	wwDir := filepath.Join(base, "ww-rm")
	if err := os.Mkdir(wwDir, 0o700); err != nil {
		t.Fatal(err)
	}
	wwTarget := filepath.Join(wwDir, "org-policy.json")
	if err := os.WriteFile(wwTarget, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wwDir, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := RemoveFile(wwTarget); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("RemoveFile in 0777 parent = %v, want errUnsafePathPermissions", err)
	}
	if _, err := os.Stat(wwTarget); err != nil {
		t.Fatalf("wwTarget was unlinked inside 0777 dir: %v", err)
	}

	// StageFileContext + Abort leaves zero stray files and preserves original content.
	stagedPath := filepath.Join(dir, "staged-target.json")
	if err := WriteFile(stagedPath, []byte("before"), false); err != nil {
		t.Fatal(err)
	}
	staged, err := StageFileContext(context.Background(), stagedPath, []byte("after"), false)
	if err != nil {
		t.Fatalf("StageFileContext: %v", err)
	}
	staged.Abort()
	if got, err := ReadFile(stagedPath, 64); err != nil || string(got) != "before" {
		t.Fatalf("aborted stage modified target: got=%q err=%v", got, err)
	}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("aborted stage left temp file behind: %s", entry.Name())
			}
		}
	}
}

func TestWriteFileFailClosedRejectsWorldWritableSpecialBitNonUPGAndSymlinkParents(t *testing.T) {
	base := t.TempDir()

	// 1. World-writable directories (0777, 0757, 0702) must be rejected without chmod.
	for _, perm := range []os.FileMode{0o777, 0o757, 0o702} {
		dir := filepath.Join(base, "ww-"+perm.String())
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, perm); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "secret.json")
		if err := WriteFile(target, []byte("secret"), false); !errors.Is(err, errUnsafePathPermissions) {
			t.Fatalf("WriteFile in %04o dir = %v, want errUnsafePathPermissions", perm, err)
		}
		if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != perm {
			t.Fatalf("world-writable dir mode mutated: got %04o want %04o (err=%v)", info.Mode().Perm(), perm, err)
		}
		if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("target file created inside unsafe %04o dir: err=%v", perm, err)
		}
	}

	// 2. Setgid (2775) and sticky (1775) directories must be rejected without chmod.
	for _, tc := range []struct {
		name string
		mode os.FileMode
	}{
		{"setgid_2775", os.ModeSetgid | 0o775},
		{"sticky_1775", os.ModeSticky | 0o775},
	} {
		dir := filepath.Join(base, tc.name)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, tc.mode); err != nil {
			t.Fatal(err)
		}
		if err := WriteFile(filepath.Join(dir, "secret.json"), []byte("secret"), false); !errors.Is(err, errUnsafePathPermissions) {
			t.Fatalf("WriteFile in %s dir = %v, want errUnsafePathPermissions", tc.name, err)
		}
		if info, err := os.Stat(dir); err != nil || info.Mode()&(os.ModeSetgid|os.ModeSticky|0o777) != tc.mode {
			t.Fatalf("%s dir mode mutated: got %v want %v (err=%v)", tc.name, info.Mode(), tc.mode, err)
		}
	}

	// 3. Symlink parent directory must be rejected via O_NOFOLLOW without modifying target.
	realDir := filepath.Join(base, "real-0775")
	if err := os.Mkdir(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(realDir, 0o775); err != nil {
		t.Fatal(err)
	}
	symParent := filepath.Join(base, "sym-parent")
	if err := os.Symlink(realDir, symParent); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(filepath.Join(symParent, "secret.json"), []byte("secret"), false); err == nil {
		t.Fatal("WriteFile accepted symlink parent directory")
	}
	if info, err := os.Stat(realDir); err != nil || info.Mode().Perm() != 0o775 {
		t.Fatalf("symlink parent target was modified: got %04o want 0775 (err=%v)", info.Mode().Perm(), err)
	}

	// 4. Non-UPG supplementary group-writable directory must be rejected without chmod.
	groups, err := os.Getgroups()
	if err == nil {
		primaryGID := os.Getgid()
		for _, g := range groups {
			if g == primaryGID {
				continue
			}
			nonUPGDir := filepath.Join(base, "non-upg-group")
			if err := os.Mkdir(nonUPGDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(nonUPGDir, -1, g); err != nil {
				continue
			}
			if err := os.Chmod(nonUPGDir, 0o775); err != nil {
				t.Fatal(err)
			}
			if err := WriteFile(filepath.Join(nonUPGDir, "secret.json"), []byte("secret"), false); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("WriteFile in non-UPG group %d dir = %v, want errUnsafePathPermissions", g, err)
			}
			if info, err := os.Stat(nonUPGDir); err != nil || info.Mode().Perm() != 0o775 {
				t.Fatalf("non-UPG group dir mode mutated: got %04o want 0775 (err=%v)", info.Mode().Perm(), err)
			}
			break
		}
	}

	// 5. If this host's primary group includes another user in /etc/group or
	// /etc/passwd, a 0775 directory with no enclosing 0700 owner-only ancestor
	// (e.g. directly under /tmp) must fail closed without modification.
	uid, gid := uint32(os.Getuid()), uint32(os.Getgid())
	if _, named := isPrimaryGroupNamedForUser(uid, gid); named && !isUserPrivateGroup(uid, gid) {
		exposedDir, mkErr := os.MkdirTemp("/tmp", "pfs-shared-upg-*")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		defer func() { _ = os.RemoveAll(exposedDir) }()
		if err := os.Chmod(exposedDir, 0o775); err != nil {
			t.Fatal(err)
		}
		if err := WriteFile(filepath.Join(exposedDir, "secret.json"), []byte("secret"), false); !errors.Is(err, errUnsafePathPermissions) {
			t.Fatalf("WriteFile in exposed multi-member primary-group 0775 dir = %v, want errUnsafePathPermissions", err)
		}
		if info, err := os.Stat(exposedDir); err != nil || info.Mode().Perm() != 0o775 {
			t.Fatalf("exposed multi-member dir mode mutated: got %04o want 0775 (err=%v)", info.Mode().Perm(), err)
		}
	}
}

func TestResolvePrimaryGroupFailsClosed(t *testing.T) {
	root := t.TempDir()
	missing := filepath.Join(root, "absent")
	present := filepath.Join(root, "present")
	if err := os.WriteFile(present, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, passwd, group string
		userErr, groupErr   error
		want                bool
	}{
		{"matched", present, present, nil, nil, true},
		{"minimal", missing, missing, nil, nil, true},
		{"missing_passwd", missing, present, nil, nil, false},
		{"missing_group", present, missing, nil, nil, false},
		{"nss_user", present, present, syscall.EAGAIN, nil, false},
		{"nss_group", present, present, nil, syscall.EAGAIN, false},
		{"nss_both", present, present, syscall.EIO, syscall.EIO, false},
		{"unreadable", filepath.Join(present, "bad"), missing, nil, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, ok := resolvePrimaryGroup(1000, 1000, tc.passwd, tc.group,
				func(string) (*user.User, error) { return &user.User{Username: "alice", Gid: "1000"}, tc.userErr },
				func(string) (*user.Group, error) { return &user.Group{Name: "alice"}, tc.groupErr })
			if ok != tc.want {
				t.Fatalf("matched=%v, want %v", ok, tc.want)
			}
		})
	}
}
