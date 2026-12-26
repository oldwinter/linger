//go:build unix

package herdrcore

import (
	"context"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func hostAllowsUPGSocketGroupWrite(socketPath string) bool {
	if runtime.GOOS != "linux" {
		return false
	}
	euid := os.Geteuid()
	egid := os.Getegid()
	if euid < 0 || egid < 0 {
		return false
	}
	info, err := os.Lstat(socketPath)
	if err != nil {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return stat.Uid == uint32(euid) &&
		stat.Gid == uint32(egid) &&
		privatefs.IsUserPrivateGroup(stat.Uid, stat.Gid)
}

func TestIsAllowedUnixSocketModePolicyMatrix(t *testing.T) {
	t.Parallel()

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	cases := []struct {
		name       string
		goos       string
		mode       fs.FileMode
		sockUID    uint32
		sockGID    uint32
		currentUID uint32
		currentGID uint32
		isUPG      func(uint32, uint32) bool
		want       bool
	}{
		{"linux_owner_0600", "linux", os.ModeSocket | 0o600, 1000, 1000, 1000, 1000, upgNo, true},
		{"linux_owner_0700", "linux", os.ModeSocket | 0o700, 1000, 1000, 1000, 1000, upgNo, true},
		{"linux_umask0022_0755", "linux", os.ModeSocket | 0o755, 1000, 1000, 1000, 1000, upgNo, true},
		{"darwin_owner_0600", "darwin", os.ModeSocket | 0o600, 501, 20, 501, 20, upgNo, true},
		{"darwin_umask0022_0755", "darwin", os.ModeSocket | 0o755, 501, 20, 501, 20, upgNo, true},
		{"linux_upg_umask0002_0775", "linux", os.ModeSocket | 0o775, 1000, 1000, 1000, 1000, upgYes, true},
		{"linux_upg_0770", "linux", os.ModeSocket | 0o770, 1000, 1000, 1000, 1000, upgYes, true},
		{"linux_upg_0664", "linux", os.ModeSocket | 0o664, 1000, 1000, 1000, 1000, upgYes, true},
		{"linux_upg_0660", "linux", os.ModeSocket | 0o660, 1000, 1000, 1000, 1000, upgYes, true},
		{"linux_ldap_upg_0775", "linux", os.ModeSocket | 0o775, 1001, 1002, 1001, 1002, upgYes, true},
		{"linux_shared_group_0775_rejected", "linux", os.ModeSocket | 0o775, 1000, 100, 1000, 100, upgNo, false},
		{"linux_multi_member_upg_0775_rejected", "linux", os.ModeSocket | 0o775, 1000, 1000, 1000, 1000, upgNo, false},
		{"linux_nil_upg_callback_0775_rejected", "linux", os.ModeSocket | 0o775, 1000, 1000, 1000, 1000, nil, false},
		{"linux_supplementary_gid_0775_rejected", "linux", os.ModeSocket | 0o775, 1000, 137, 1000, 1000, upgYes, false},
		{"linux_foreign_uid_0775_rejected", "linux", os.ModeSocket | 0o775, 1002, 1000, 1000, 1000, upgYes, false},
		{"linux_foreign_uid_0600_rejected", "linux", os.ModeSocket | 0o600, 1002, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_world_writable_0777_rejected", "linux", os.ModeSocket | 0o777, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_world_writable_0666_rejected", "linux", os.ModeSocket | 0o666, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_world_writable_0757_rejected", "linux", os.ModeSocket | 0o757, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_world_writable_0602_rejected", "linux", os.ModeSocket | 0o602, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_setuid_4775_rejected", "linux", os.ModeSocket | os.ModeSetuid | 0o775, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_setgid_2775_rejected", "linux", os.ModeSocket | os.ModeSetgid | 0o775, 1000, 1000, 1000, 1000, upgYes, false},
		{"linux_upg_sticky_1775_rejected", "linux", os.ModeSocket | os.ModeSticky | 0o775, 1000, 1000, 1000, 1000, upgYes, false},
		{"darwin_0775_rejected_even_if_upg_true", "darwin", os.ModeSocket | 0o775, 501, 20, 501, 20, upgYes, false},
		{"darwin_0660_rejected_even_if_upg_true", "darwin", os.ModeSocket | 0o660, 501, 20, 501, 20, upgYes, false},
		{"freebsd_0775_rejected_even_if_upg_true", "freebsd", os.ModeSocket | 0o775, 1000, 1000, 1000, 1000, upgYes, false},
		{"non_socket_regular_0600_rejected", "linux", 0o600, 1000, 1000, 1000, 1000, upgYes, false},
		{"non_socket_dir_0700_rejected", "linux", fs.ModeDir | 0o700, 1000, 1000, 1000, 1000, upgYes, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := isAllowedUnixSocketMode(
				tc.goos,
				tc.mode,
				tc.sockUID,
				tc.sockGID,
				tc.currentUID,
				tc.currentGID,
				tc.isUPG,
			)
			if got != tc.want {
				t.Fatalf("isAllowedUnixSocketMode(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestValidateUnixSocketRealBindUnderUmask0002(t *testing.T) {
	dir := shortSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// On BSD/macOS, directories under /tmp inherit wheel (gid 0); align the
	// directory group to the caller's effective primary GID so the bound socket
	// mirrors a Linux UPG directory owned by uid:gid.
	_ = os.Chown(dir, -1, os.Getegid())

	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	sockPath := filepath.Join(dir, "hc.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("Listen unix %q: %v", sockPath, err)
	}
	defer func() { _ = ln.Close() }()

	// Deliberately do NOT chmod sockPath to 0600: verify real bind(2) output
	// under umask 0002 (typically 0775).
	info, err := os.Lstat(sockPath)
	if err != nil {
		t.Fatalf("Lstat(%q): %v", sockPath, err)
	}
	perm := info.Mode().Perm()
	if perm&0o020 == 0 || perm&0o002 != 0 {
		t.Fatalf("real bind(2) under umask 0002 produced mode %04o, want group-writable and not world-writable", perm)
	}

	euid := uint32(os.Geteuid())
	egid := uint32(os.Getegid())
	samePrimaryUPG := func(uid, gid uint32) bool { return uid == euid && gid == egid }
	sharedGroup := func(uint32, uint32) bool { return false }

	if err := validateUnixSocketWith(sockPath, "linux", samePrimaryUPG); err != nil {
		t.Fatalf("Linux UPG rejected real bind(2) %04o socket inside 0700 dir: %v", perm, err)
	}
	if err := validateUnixSocketWith(sockPath, "linux", sharedGroup); err == nil {
		t.Fatalf("Linux non-UPG / shared group accepted group-writable %04o socket", perm)
	}
	if err := validateUnixSocketWith(sockPath, "darwin", samePrimaryUPG); err == nil {
		t.Fatalf("macOS accepted group-writable %04o socket", perm)
	}

	// Verify real validateUnixSocket behavior on the current host OS.
	wantHostOK := hostAllowsUPGSocketGroupWrite(sockPath)
	if gotOK := validateUnixSocket(sockPath) == nil; gotOK != wantHostOK {
		t.Fatalf("validateUnixSocket(real bind %04o) ok=%v, want %v", perm, gotOK, wantHostOK)
	}
	if gotRunning := (Installation{Socket: sockPath, Transport: TransportUnixSocket}).Running(); gotRunning != wantHostOK {
		t.Fatalf("Installation.Running(real bind %04o) = %v, want %v", perm, gotRunning, wantHostOK)
	}

	// Normal strict socket permissions (0700 and 0600) must always pass regardless of UPG.
	for _, strictMode := range []os.FileMode{0o700, 0o600} {
		if err := os.Chmod(sockPath, strictMode); err != nil {
			t.Fatal(err)
		}
		if err := validateUnixSocketWith(sockPath, "linux", sharedGroup); err != nil {
			t.Fatalf("validateUnixSocketWith(%04o) failed: %v", strictMode, err)
		}
		if err := validateUnixSocket(sockPath); err != nil {
			t.Fatalf("validateUnixSocket(%04o) failed: %v", strictMode, err)
		}
	}

	// Negative security checks: world-writable sockets are always rejected even under Linux UPG.
	for _, badMode := range []os.FileMode{0o777, 0o666, 0o757, 0o602} {
		if err := os.Chmod(sockPath, badMode); err != nil {
			t.Fatal(err)
		}
		if err := validateUnixSocketWith(sockPath, "linux", samePrimaryUPG); err == nil {
			t.Fatalf("Linux UPG accepted world-writable %04o socket", badMode)
		}
	}

	// Restore 0775 and verify parent directory permissions stay strictly 0700 even on Linux UPG.
	if err := os.Chmod(sockPath, 0o775); err != nil {
		t.Fatal(err)
	}
	for _, badDir := range []os.FileMode{0o775, 0o755, 0o750, 0o711} {
		if err := os.Chmod(dir, badDir); err != nil {
			t.Fatal(err)
		}
		if err := validateUnixSocketWith(sockPath, "linux", samePrimaryUPG); err == nil {
			t.Fatalf("Linux UPG accepted 0775 socket inside %04o parent directory", badDir)
		}
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Symlink to a 0775 UPG socket must be rejected.
	linkPath := filepath.Join(dir, "link.sock")
	if err := os.Symlink(sockPath, linkPath); err != nil {
		t.Fatal(err)
	}
	if err := validateUnixSocketWith(linkPath, "linux", samePrimaryUPG); err == nil {
		t.Fatal("Linux UPG accepted symlink to socket")
	}

	// Non-socket regular file (even 0600 or 0775) must be rejected.
	regPath := filepath.Join(dir, "regular.sock")
	if err := os.WriteFile(regPath, []byte("not-a-socket"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := validateUnixSocketWith(regPath, "linux", samePrimaryUPG); err == nil {
		t.Fatal("Linux UPG accepted regular file as socket")
	}

	// Supplementary group-owned 0775 socket must be rejected even on Linux UPG.
	if groups, grpErr := os.Getgroups(); grpErr == nil {
		for _, g := range groups {
			if g == os.Getegid() {
				continue
			}
			if chownErr := os.Chown(sockPath, -1, g); chownErr != nil {
				continue
			}
			if err := os.Chmod(sockPath, 0o775); err != nil {
				t.Fatal(err)
			}
			if err := validateUnixSocketWith(sockPath, "linux", func(uint32, uint32) bool { return true }); err == nil {
				t.Fatalf("Linux UPG accepted 0775 socket owned by supplementary group %d", g)
			}
			break
		}
	}
}

func TestFakeCoreServerDialWithoutChmodUnderUmask0002(t *testing.T) {
	dir := shortSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.Chown(dir, -1, os.Getegid())

	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	srv := &fakeCoreServer{
		t:                  t,
		socket:             filepath.Join(dir, "u.sock"),
		terminals:          map[string]Terminal{},
		reads:              map[string]ReadResult{},
		machines:           map[string]MachineView{},
		docs:               map[string]DocGetResult{},
		attachChannels:     map[uint32]*fakeAttachPeer{},
		attachAutomatic:    true,
		attachResizeNotify: true,
	}
	ln, err := net.Listen("unix", srv.socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			go srv.serve(conn)
		}
	}()

	if hostAllowsUPGSocketGroupWrite(srv.socket) {
		if !(Installation{Socket: srv.socket, Transport: TransportUnixSocket}).Running() {
			t.Fatal("Linux UPG host must report Running()=true for real bind(2) umask 0002 socket")
		}
		if _, err := (&Client{Socket: srv.socket}).ServerStatus(context.Background()); err != nil {
			t.Fatalf("Linux UPG host failed ServerStatus over real bind(2) umask 0002 socket: %v", err)
		}
		return
	}

	// Non-Linux or non-UPG hosts must refuse the un-chmodded 0775 socket fail-closed.
	if (Installation{Socket: srv.socket, Transport: TransportUnixSocket}).Running() {
		t.Fatal("non-Linux/non-UPG host must reject real bind(2) umask 0002 socket")
	}
	if _, err := (&Client{Socket: srv.socket}).ServerStatus(context.Background()); err == nil {
		t.Fatal("non-Linux/non-UPG host dialed un-chmodded umask 0002 socket")
	}
}
