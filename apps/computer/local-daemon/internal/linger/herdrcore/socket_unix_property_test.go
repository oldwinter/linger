//go:build unix

package herdrcore

import (
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"pgregory.net/rapid"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// Commits 9eac26c7e, bb37a450b, 2a2764530:
// herdrcore-unix-socket-non-writable-inside-0700-dir,
// herdrcore-unix-socket-dir-and-mode-validation,
// herdrcore-unix-socket-ownership-mode-and-symlink-validation.
func TestPropertyValidateUnixSocket9eac26c7e_bb37a450b_2a2764530(t *testing.T) {
	dirPresets := []os.FileMode{
		0o700, 0o500, 0o100, 0o600, 0o750, 0o755, 0o770, 0o775, 0o777,
		0o701, 0o702, 0o704, 0o710, 0o720, 0o740, 0o000,
	}
	sockPresets := []os.FileMode{
		0o600, 0o700, 0o755, 0o644, 0o555, 0o400, 0o660, 0o666, 0o777,
		0o620, 0o602, 0o775, 0o000,
	}

	rapid.Check(t, func(t *rapid.T) {
		// Use short /tmp prefix to stay well below macOS's 104-byte sun_path limit.
		base, err := os.MkdirTemp("/tmp", "hc-*")
		if err != nil {
			t.Fatalf("MkdirTemp: %v", err)
		}
		var cleanupDirs []string
		var listeners []net.Listener
		defer func() {
			for _, d := range cleanupDirs {
				_ = os.Chmod(d, 0o700)
			}
			for _, ln := range listeners {
				_ = ln.Close()
			}
			_ = os.RemoveAll(base)
		}()

		var dirPerm os.FileMode
		if rapid.Bool().Draw(t, "dir_preset") {
			dirPerm = rapid.SampledFrom(dirPresets).Draw(t, "dir_mode_p")
		} else {
			dirPerm = os.FileMode(rapid.IntRange(0, 0o777).Draw(t, "dir_mode_r"))
		}

		var sockPerm os.FileMode
		if rapid.Bool().Draw(t, "sock_preset") {
			sockPerm = rapid.SampledFrom(sockPresets).Draw(t, "sock_mode_p")
		} else {
			sockPerm = os.FileMode(rapid.IntRange(0, 0o777).Draw(t, "sock_mode_r"))
		}

		parentKind := rapid.SampledFrom([]string{"dir", "dir", "dir", "symlink_to_dir", "regular_file", "missing"}).Draw(t, "parent_kind")
		targetKind := rapid.SampledFrom([]string{"socket", "socket", "socket", "symlink_to_socket", "regular_file", "dir", "missing"}).Draw(t, "target_kind")

		realDir := filepath.Join(base, "r")
		if err := os.Mkdir(realDir, 0o700); err != nil {
			t.Fatalf("Mkdir realDir: %v", err)
		}
		cleanupDirs = append(cleanupDirs, realDir)

		var parentPath string
		switch parentKind {
		case "dir":
			parentPath = realDir
		case "symlink_to_dir":
			parentPath = filepath.Join(base, "p")
			if err := os.Symlink(realDir, parentPath); err != nil {
				t.Fatalf("Symlink parent: %v", err)
			}
		case "regular_file":
			parentPath = filepath.Join(base, "f")
			if err := os.WriteFile(parentPath, []byte("x"), 0o600); err != nil {
				t.Fatalf("WriteFile parent: %v", err)
			}
		case "missing":
			parentPath = filepath.Join(base, "m")
		}

		sockPath := filepath.Join(parentPath, "s")
		realSockInRealDir := filepath.Join(realDir, "s")

		sockModeOK := sockPerm&0o022 == 0
		if parentKind == "dir" || parentKind == "symlink_to_dir" {
			switch targetKind {
			case "socket":
				ln, err := net.Listen("unix", realSockInRealDir)
				if err != nil {
					t.Fatalf("Listen unix %q: %v", realSockInRealDir, err)
				}
				listeners = append(listeners, ln)
				if err := os.Chmod(realSockInRealDir, sockPerm); err != nil {
					t.Fatalf("Chmod socket: %v", err)
				}
				if info, statErr := os.Lstat(realSockInRealDir); statErr == nil {
					if st, ok := info.Sys().(*syscall.Stat_t); ok {
						sockModeOK = privatefs.IsPrivateWriteMode(info.Mode(), st.Uid, st.Gid, uint32(os.Geteuid()), uint32(os.Getegid()), privatefs.IsLinuxUserPrivateGroup)
					}
				}
			case "symlink_to_socket":
				auxSock := filepath.Join(base, "a")
				ln, err := net.Listen("unix", auxSock)
				if err != nil {
					t.Fatalf("Listen aux unix %q: %v", auxSock, err)
				}
				listeners = append(listeners, ln)
				if err := os.Chmod(auxSock, sockPerm); err != nil {
					t.Fatalf("Chmod aux socket: %v", err)
				}
				if err := os.Symlink(auxSock, realSockInRealDir); err != nil {
					t.Fatalf("Symlink socket: %v", err)
				}
			case "regular_file":
				if err := os.WriteFile(realSockInRealDir, []byte("x"), sockPerm); err != nil {
					t.Fatalf("WriteFile target: %v", err)
				}
				if err := os.Chmod(realSockInRealDir, sockPerm); err != nil {
					t.Fatalf("Chmod target file: %v", err)
				}
			case "dir":
				if err := os.Mkdir(realSockInRealDir, 0o700); err != nil {
					t.Fatalf("Mkdir target dir: %v", err)
				}
				cleanupDirs = append(cleanupDirs, realSockInRealDir)
				if err := os.Chmod(realSockInRealDir, sockPerm); err != nil {
					t.Fatalf("Chmod target dir: %v", err)
				}
			case "missing":
				// Leave socket absent.
			}

			// Apply parent directory permissions last so setup operations succeed.
			if err := os.Chmod(realDir, dirPerm); err != nil {
				t.Fatalf("Chmod dir: %v", err)
			}
		}

		err = validateUnixSocket(sockPath)
		// Non-root users require owner search bit (0o100) on parent directory to Lstat the socket inside it.
		canTraverse := os.Geteuid() == 0 || dirPerm&0o100 != 0
		wantOK := parentKind == "dir" &&
			dirPerm&0o077 == 0 &&
			canTraverse &&
			targetKind == "socket" &&
			sockModeOK

		if (err == nil) != wantOK {
			t.Fatalf("validateUnixSocket(parent=%s %04o, target=%s %04o) err=%v, wantOK=%v",
				parentKind, dirPerm, targetKind, sockPerm, err, wantOK)
		}
	})

	// Explicit regression guard for 9eac26c7e: 0755 and 0600 sockets inside 0700 dir accepted;
	// 0660, 0666, 0777 rejected.
	t.Run("explicit_umask022_and_writable_modes", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			sockMode := rapid.SampledFrom([]os.FileMode{0o600, 0o755, 0o644, 0o660, 0o666, 0o777}).Draw(t, "mode")
			base, err := os.MkdirTemp("/tmp", "hc-*")
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = os.Chmod(base, 0o700)
				_ = os.RemoveAll(base)
			}()
			if err := os.Chmod(base, 0o700); err != nil {
				t.Fatal(err)
			}
			sockPath := filepath.Join(base, "s")
			ln, err := net.Listen("unix", sockPath)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = ln.Close() }()
			if err := os.Chmod(sockPath, sockMode); err != nil {
				t.Fatal(err)
			}
			gotErr := validateUnixSocket(sockPath)
			wantOK := sockMode&0o022 == 0
			if info, statErr := os.Lstat(sockPath); statErr == nil {
				if st, ok := info.Sys().(*syscall.Stat_t); ok {
					wantOK = privatefs.IsPrivateWriteMode(info.Mode(), st.Uid, st.Gid, uint32(os.Geteuid()), uint32(os.Getegid()), privatefs.IsLinuxUserPrivateGroup)
				}
			}
			if (gotErr == nil) != wantOK {
				t.Fatalf("0700 dir + %04o socket: err=%v, wantOK=%v", sockMode, gotErr, wantOK)
			}
		})
	})
}
