//go:build unix

package herdrcore

import (
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestIsSafeUnixSocketModePolicyMatrix(t *testing.T) {
	t.Parallel()

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	cases := []struct {
		name       string
		mode       fs.FileMode
		sockUID    uint32
		sockGID    uint32
		currentUID uint32
		currentGID uint32
		isUPG      func(uint32, uint32) bool
		want       bool
	}{
		{"linux_upg_bind_0775_allowed", os.ModeSocket | 0o775, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_0660_allowed", os.ModeSocket | 0o660, 1001, 1001, 1001, 1001, upgYes, true},
		{"umask022_0755_allowed_without_upg", os.ModeSocket | 0o755, 501, 20, 501, 20, upgNo, true},
		{"owner_only_0600_allowed", os.ModeSocket | 0o600, 501, 20, 501, 20, upgNo, true},
		{"macos_staff_0775_rejected", os.ModeSocket | 0o775, 501, 20, 501, 20, upgNo, false},
		{"macos_staff_0660_rejected", os.ModeSocket | 0o660, 501, 20, 501, 20, upgNo, false},
		{"shared_group_0775_rejected", os.ModeSocket | 0o775, 1001, 100, 1001, 100, upgNo, false},
		{"shared_group_0660_rejected", os.ModeSocket | 0o660, 1001, 100, 1001, 100, upgNo, false},
		{"supplementary_group_0775_rejected", os.ModeSocket | 0o775, 1001, 137, 1001, 1001, upgYes, false},
		{"supplementary_group_0660_rejected", os.ModeSocket | 0o660, 1001, 137, 1001, 1001, upgYes, false},
		{"foreign_owner_0775_rejected", os.ModeSocket | 0o775, 1002, 1001, 1001, 1001, upgYes, false},
		{"foreign_owner_0660_rejected", os.ModeSocket | 0o660, 1002, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0777_rejected_even_with_upg", os.ModeSocket | 0o777, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0666_rejected_even_with_upg", os.ModeSocket | 0o666, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0606_rejected_even_with_upg", os.ModeSocket | 0o606, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0602_rejected_even_with_upg", os.ModeSocket | 0o602, 1001, 1001, 1001, 1001, upgYes, false},
		{"setgid_2775_rejected_even_with_upg", os.ModeSocket | os.ModeSetgid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"setgid_2660_rejected_even_with_upg", os.ModeSocket | os.ModeSetgid | 0o660, 1001, 1001, 1001, 1001, upgYes, false},
		{"sticky_1775_rejected_even_with_upg", os.ModeSocket | os.ModeSticky | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"setuid_4775_rejected_even_with_upg", os.ModeSocket | os.ModeSetuid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := isSafeUnixSocketMode(tc.mode, tc.sockUID, tc.sockGID, tc.currentUID, tc.currentGID, tc.isUPG)
			if got != tc.want {
				t.Fatalf("isSafeUnixSocketMode(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestSocketUPGGroupAndPasswdMemberDetection(t *testing.T) {
	t.Parallel()

	groupData := strings.Join([]string{
		"# comment",
		"cdd:x:1001:",
		"selfonly:x:1002:bob",
		"shared:x:1003:alice,mallory",
	}, "\n")
	if socketGroupHasOtherMembers(strings.NewReader(groupData), 1001, "cdd") {
		t.Fatal("empty supplementary list should not report other members")
	}
	if socketGroupHasOtherMembers(strings.NewReader(groupData), 1002, "bob") {
		t.Fatal("self-only supplementary list should not report other members")
	}
	if !socketGroupHasOtherMembers(strings.NewReader(groupData), 1003, "alice") {
		t.Fatal("shared supplementary group member mallory must be detected")
	}

	passwdData := strings.Join([]string{
		"cdd:x:1001:1001::/home/cdd:/bin/bash",
		"alice:x:1002:1002::/home/alice:/bin/bash",
		"coworker:x:1003:1002::/home/coworker:/bin/bash",
	}, "\n")
	if socketPasswdHasOtherPrimaryGID(strings.NewReader(passwdData), 1001, "cdd") {
		t.Fatal("single-user primary GID should not report other users")
	}
	if !socketPasswdHasOtherPrimaryGID(strings.NewReader(passwdData), 1002, "alice") {
		t.Fatal("other user sharing primary GID 1002 must be detected")
	}
}

func TestValidateUnixSocketUnderUmask0002RealBind(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	dir := shortSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sockPath := filepath.Join(dir, "hc.sock")
	// Real bind(2) without manual os.Chmod(sockPath, 0o600).
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	info, err := os.Lstat(sockPath)
	if err != nil {
		t.Fatal(err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatal("expected *syscall.Stat_t")
	}
	wantOK := isSafeUnixSocketMode(info.Mode(), stat.Uid, stat.Gid, uint32(os.Geteuid()), uint32(os.Getegid()), isLinuxUserPrivateGroup)

	gotErr := validateUnixSocket(sockPath)
	if (gotErr == nil) != wantOK {
		t.Fatalf("validateUnixSocket(mode=%04o, uid=%d, gid=%d) err=%v, wantOK=%v",
			info.Mode().Perm(), stat.Uid, stat.Gid, gotErr, wantOK)
	}

	// World-writable socket must ALWAYS be rejected regardless of UPG.
	if err := os.Chmod(sockPath, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := validateUnixSocket(sockPath); err == nil {
		t.Fatal("validateUnixSocket accepted world-writable 0777 socket")
	}
}

func testSocketUsesVerifiedLinuxUPG(t *testing.T, socketPath string) bool {
	t.Helper()
	info, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatalf("Lstat(%q): %v", socketPath, err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return stat.Uid == uint32(os.Geteuid()) &&
		stat.Gid == uint32(os.Getegid()) &&
		isLinuxUserPrivateGroup(stat.Uid, stat.Gid)
}

func testValidateUnixSocketWithUPG(socketPath string, isUPG func(uid, gid uint32) bool) error {
	return validateUnixSocketWithUPG(socketPath, isUPG)
}

func TestValidateUnixSocketUPGAndNonUPGEnforcement(t *testing.T) {
	t.Parallel()

	dir := shortSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sockPath := filepath.Join(dir, "upg.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	// Align socket GID with current effective GID (on macOS /tmp inherits wheel=0).
	info, err := os.Lstat(sockPath)
	if err != nil {
		t.Fatal(err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatal("expected *syscall.Stat_t")
	}
	if stat.Gid != uint32(os.Getegid()) {
		if err := os.Chown(sockPath, -1, os.Getegid()); err != nil {
			t.Fatalf("Chown socket to egid %d: %v", os.Getegid(), err)
		}
	}

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	// Verified single-member UPG allows 0660 and 0775 ONLY under a 0700 parent dir;
	// non-UPG strictly rejects both even under a 0700 parent dir.
	for _, perm := range []os.FileMode{0o660, 0o775} {
		if err := os.Chmod(sockPath, perm); err != nil {
			t.Fatal(err)
		}
		if err := validateUnixSocketWithUPG(sockPath, upgNo); err == nil {
			t.Fatalf("expected non-UPG socket with perm %04o to be rejected", perm)
		}
		if err := validateUnixSocketWithUPG(sockPath, upgYes); err != nil {
			t.Fatalf("expected verified UPG socket with perm %04o under 0700 dir to pass, got %v", perm, err)
		}
		for _, dirPerm := range []os.FileMode{0o755, 0o750, 0o711} {
			if err := os.Chmod(dir, dirPerm); err != nil {
				t.Fatal(err)
			}
			if err := validateUnixSocketWithUPG(sockPath, upgYes); err == nil {
				t.Fatalf("expected UPG socket with perm %04o under %04o dir to be rejected", perm, dirPerm)
			}
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// World-writable sockets must ALWAYS be rejected even when UPG check returns true.
	for _, perm := range []os.FileMode{0o666, 0o777, 0o606, 0o602} {
		if err := os.Chmod(sockPath, perm); err != nil {
			t.Fatal(err)
		}
		if err := validateUnixSocketWithUPG(sockPath, upgYes); err == nil {
			t.Fatalf("expected world-writable socket with perm %04o to be rejected even with UPG", perm)
		}
	}

	// Real non-UPG supplementary group must fail closed under real validateUnixSocket
	// on both Linux and macOS.
	if groups, err := os.Getgroups(); err == nil {
		egid := os.Getegid()
		for _, g := range groups {
			if g == egid {
				continue
			}
			if chownErr := os.Chown(sockPath, -1, g); chownErr != nil {
				continue
			}
			for _, perm := range []os.FileMode{0o660, 0o775} {
				if err := os.Chmod(sockPath, perm); err != nil {
					t.Fatal(err)
				}
				if err := validateUnixSocket(sockPath); err == nil {
					t.Fatalf("validateUnixSocket accepted supplementary group %d socket with perm %04o", g, perm)
				}
				if (Installation{Socket: sockPath, Transport: TransportUnixSocket}).Running() {
					t.Fatalf("supplementary group %d socket with perm %04o must not report Running()", g, perm)
				}
			}
			break
		}
	}
}
