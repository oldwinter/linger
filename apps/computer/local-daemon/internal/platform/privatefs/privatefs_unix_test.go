//go:build !windows

package privatefs

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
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
	if !isUserPrivateGroup(uint32(os.Getuid()), uint32(os.Getgid())) {
		t.Skip("host primary group is not a User Private Group")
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

	// 2. WriteFileContext and ReplaceFileContext tighten 0775 UPG dir to 0700 and enforce 0600 files.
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

	// 4. HOME at 0775 strips only group-write (0775 -> 0755) instead of locking HOME to 0700.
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
}
