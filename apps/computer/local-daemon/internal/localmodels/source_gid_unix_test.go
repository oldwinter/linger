//go:build !windows

package localmodels

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func isUnwritableSystemTmpErr(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, os.ErrPermission) ||
		errors.Is(err, syscall.EROFS) ||
		errors.Is(err, syscall.EPERM) ||
		errors.Is(err, syscall.EACCES)
}

// makeGroupWritablePrimaryGIDDirs normalizes each directory's group ownership
// to the current process's primary GID before loosening permissions to 0775.
// On macOS, directories created under /tmp inherit group wheel (gid=0) instead
// of the user's primary group (staff, gid=20), which causes privatefs.EnsureDir
// to legitimately reject tightening a group-writable directory whose GID does
// not match os.Getgid().
func makeGroupWritablePrimaryGIDDirs(t *testing.T, dirs ...string) {
	t.Helper()
	primaryGID := os.Getgid()
	if primaryGID < 0 {
		t.Fatalf("unexpected negative primary gid %d", primaryGID)
	}
	wantGID := uint32(primaryGID)
	for _, dir := range dirs {
		info, err := os.Lstat(dir)
		if err != nil {
			t.Fatalf("Lstat(%s): %v", dir, err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			t.Fatalf("Lstat(%s): unexpected Sys type %T", dir, info.Sys())
		}
		if stat.Gid != wantGID {
			if err := os.Chown(dir, -1, primaryGID); err != nil {
				t.Fatalf("Chown(%s, primary gid %d): %v", dir, primaryGID, err)
			}
			info, err = os.Lstat(dir)
			if err != nil {
				t.Fatalf("Lstat(%s) after Chown: %v", dir, err)
			}
			stat, ok = info.Sys().(*syscall.Stat_t)
			if !ok {
				t.Fatalf("Lstat(%s) after Chown: unexpected Sys type %T", dir, info.Sys())
			}
			if stat.Gid != wantGID {
				t.Fatalf("dir %s gid = %d, want primary gid %d", dir, stat.Gid, wantGID)
			}
		}
		if err := os.Chmod(dir, 0o775); err != nil {
			t.Fatalf("Chmod(%s, 0775): %v", dir, err)
		}
	}
}

func TestMakeGroupWritablePrimaryGIDDirsUnderSystemTmp(t *testing.T) {
	t.Parallel()
	outer, err := os.MkdirTemp("/tmp", "linger-localmodels-gid-*")
	if err != nil {
		if isUnwritableSystemTmpErr(err) {
			t.Skipf("skipping /tmp GID test: /tmp is not writable: %v", err)
		}
		t.Fatalf("MkdirTemp(/tmp): %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(outer) })

	stateDir := filepath.Join(outer, "state")
	piDir := ManagedPiDir(stateDir)
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}

	creds := ByokCredentials{
		Protocol:      "openai-chat",
		BaseURL:       "https://api.example.com",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-tmp-gid",
		ModelID:       "alpha",
		ContextWindow: 65536,
	}

	// On macOS BSD /tmp semantics (wheel gid=0 != staff gid=20), verify that
	// privatefs still fails closed without mutating non-primary-GID 0775 dirs.
	wantGID := uint32(os.Getgid())
	stateInfo, err := os.Lstat(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if stat, ok := stateInfo.Sys().(*syscall.Stat_t); ok && stat.Gid != wantGID {
		if err := os.Chmod(stateDir, 0o775); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(piDir, 0o775); err != nil {
			t.Fatal(err)
		}
		if _, _, err := WriteByokPiProfile(stateDir, creds, "https://api.example.com/v1", "openai-completions"); err == nil {
			t.Fatal("WriteByokPiProfile unexpectedly succeeded on non-primary-GID 0775 piDir")
		}
		if info, statErr := os.Stat(piDir); statErr != nil {
			t.Fatalf("Stat(%s) after fail-closed rejection: %v", piDir, statErr)
		} else if perm := info.Mode().Perm(); perm != 0o775 {
			t.Fatalf("piDir perm mutated on fail-closed rejection: got %04o, want 0775", perm)
		}
		if err := SaveByokCredentials(stateDir, creds); err == nil {
			t.Fatal("SaveByokCredentials unexpectedly succeeded on non-primary-GID 0775 stateDir")
		}
		if info, statErr := os.Stat(stateDir); statErr != nil {
			t.Fatalf("Stat(%s) after fail-closed rejection: %v", stateDir, statErr)
		} else if perm := info.Mode().Perm(); perm != 0o775 {
			t.Fatalf("stateDir perm mutated on fail-closed rejection: got %04o, want 0775", perm)
		}
	}

	makeGroupWritablePrimaryGIDDirs(t, stateDir, piDir)

	for _, dir := range []string{stateDir, piDir} {
		info, err := os.Lstat(dir)
		if err != nil {
			t.Fatalf("Lstat(%s): %v", dir, err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Gid != wantGID {
			t.Fatalf("dir %s gid after normalize = %v (ok=%v), want %d", dir, stat, ok, wantGID)
		}
		if perm := info.Mode().Perm(); perm != 0o775 {
			t.Fatalf("dir %s perm after normalize = %04o, want 0775", dir, perm)
		}
	}

	if _, _, err := WriteByokPiProfile(stateDir, creds, "https://api.example.com/v1", "openai-completions"); err != nil {
		t.Fatalf("WriteByokPiProfile after primary GID normalize: %v", err)
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatalf("SaveByokCredentials after primary GID normalize: %v", err)
	}

	for _, dir := range []string{stateDir, piDir} {
		info, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("Stat(%s): %v", dir, err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Fatalf("dir %s perm after tightening = %04o, want 0700", dir, perm)
		}
	}
}

func TestIsUnwritableSystemTmpErr(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"not_exist", os.ErrNotExist, true},
		{"permission", os.ErrPermission, true},
		{"eperm", syscall.EPERM, true},
		{"eacces", syscall.EACCES, true},
		{"erofs", syscall.EROFS, true},
		{"wrapped_not_exist", fmt.Errorf("stat /tmp: %w", os.ErrNotExist), true},
		{"wrapped_permission", fmt.Errorf("mkdir /tmp: %w", os.ErrPermission), true},
		{"wrapped_eperm_path_error", &os.PathError{Op: "mkdir", Path: "/tmp/x", Err: syscall.EPERM}, true},
		{"wrapped_eacces_path_error", &os.PathError{Op: "mkdir", Path: "/tmp/x", Err: syscall.EACCES}, true},
		{"wrapped_erofs", fmt.Errorf("mkdir /tmp: %w", syscall.EROFS), true},
		{"enospc", syscall.ENOSPC, false},
		{"wrapped_enospc_path_error", &os.PathError{Op: "mkdir", Path: "/tmp/x", Err: syscall.ENOSPC}, false},
		{"eio", syscall.EIO, false},
		{"unexpected_other", errors.New("unexpected tmp failure"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isUnwritableSystemTmpErr(tc.err); got != tc.want {
				t.Fatalf("isUnwritableSystemTmpErr(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}
