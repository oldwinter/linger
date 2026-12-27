//go:build !windows

package localmodels

import (
	"context"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func hostPrimaryGroupNamedForCurrentUser() bool {
	uid := os.Getuid()
	gid := os.Getgid()
	u, uErr := user.LookupId(strconv.Itoa(uid))
	g, gErr := user.LookupGroupId(strconv.Itoa(gid))
	if uErr == nil && gErr == nil {
		return u.Username != "" && g.Name == u.Username
	}
	return gid == uid
}

func firstSupplementaryGroup(t *testing.T, probePath string) (int, bool) {
	t.Helper()
	groups, err := os.Getgroups()
	if err != nil {
		return 0, false
	}
	primaryGID := os.Getgid()
	for _, g := range groups {
		if g == primaryGID {
			continue
		}
		if err := os.Chown(probePath, -1, g); err == nil {
			return g, true
		}
	}
	return 0, false
}

func TestUPGInstallerLockUnderUmask0002(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	base := t.TempDir()
	parentDir := filepath.Join(base, "localmodels")
	if err := os.MkdirAll(parentDir, 0o777); err != nil {
		t.Fatal(err)
	}
	parentInfo, err := os.Lstat(parentDir)
	if err != nil {
		t.Fatal(err)
	}
	if parentInfo.Mode().Perm() != 0o775 {
		t.Fatalf("precondition parentDir perm = %04o, want 0775", parentInfo.Mode().Perm())
	}

	lockPath := filepath.Join(parentDir, "operation.sqlite")
	release := holdInstallerLock(t, lockPath)

	wantBusy := runtime.GOOS == "linux" && hostPrimaryGroupNamedForCurrentUser()
	if got := installerLockFileBusy(context.Background(), lockPath); got != wantBusy {
		t.Fatalf("installerLockFileBusy(0775 parent under umask 0002) = %v, want %v", got, wantBusy)
	}

	if wantBusy {
		stateDir := filepath.Join(parentDir, "state")
		if err := os.MkdirAll(stateDir, 0o777); err != nil {
			t.Fatal(err)
		}
		const waiters = 3
		errs := make(chan error, waiters)
		var wg sync.WaitGroup
		for range waiters {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errs <- waitForExistingInstallerLock(context.Background(), stateDir, 5*time.Second, 15*time.Millisecond)
			}()
		}
		time.Sleep(60 * time.Millisecond)
		select {
		case err := <-errs:
			t.Fatalf("waiter returned while BEGIN EXCLUSIVE was held in 0775 UPG dir: %v", err)
		default:
		}
		release()
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatalf("waiter failed after lock release: %v", err)
			}
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatal("installerLockFileBusy = true after lock release, want false")
		}
	}
}

func TestUPGInstallerLockNegativeSecurity(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	base := t.TempDir()

	// 1. World-writable parent directories (0777, 0757, 0722) must always be rejected.
	for _, perm := range []os.FileMode{0o777, 0o757, 0o722} {
		dir := filepath.Join(base, "ww-parent-"+strconv.FormatUint(uint64(perm), 8))
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(dir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		if err := os.Chmod(dir, perm); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatalf("installerLockFileBusy accepted world-writable parent %04o", perm)
		}
	}

	// 2. World-writable operation.sqlite must be rejected even inside a 0700 or 0775 parent.
	for _, dirPerm := range []os.FileMode{0o700, 0o775} {
		for _, filePerm := range []os.FileMode{0o666, 0o602} {
			dir := filepath.Join(base, "ww-file-"+strconv.FormatUint(uint64(dirPerm), 8)+"-"+strconv.FormatUint(uint64(filePerm), 8))
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			lockPath := filepath.Join(dir, "operation.sqlite")
			holdInstallerLock(t, lockPath)
			if err := os.Chmod(lockPath, filePerm); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, dirPerm); err != nil {
				t.Fatal(err)
			}
			if installerLockFileBusy(context.Background(), lockPath) {
				t.Fatalf("installerLockFileBusy accepted world-writable lock file %04o in %04o parent", filePerm, dirPerm)
			}
		}
	}

	// 3. Special-bit group-writable parent directories (setgid 2775, sticky 1775, setuid 4775) must be rejected.
	for _, tc := range []struct {
		name string
		mode os.FileMode
	}{
		{"setgid_2775", os.ModeSetgid | 0o775},
		{"sticky_1775", os.ModeSticky | 0o775},
		{"setuid_4775", os.ModeSetuid | 0o775},
	} {
		dir := filepath.Join(base, tc.name)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(dir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		if err := os.Chmod(dir, tc.mode); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatalf("installerLockFileBusy accepted %s parent directory", tc.name)
		}
	}

	// 4. Symlinked parent directory must be rejected even if its target is 0700.
	realParent := filepath.Join(base, "real-parent")
	if err := os.Mkdir(realParent, 0o700); err != nil {
		t.Fatal(err)
	}
	holdInstallerLock(t, filepath.Join(realParent, "operation.sqlite"))
	symParent := filepath.Join(base, "sym-parent")
	if err := os.Symlink(realParent, symParent); err != nil {
		t.Fatal(err)
	}
	if installerLockFileBusy(context.Background(), filepath.Join(symParent, "operation.sqlite")) {
		t.Fatal("installerLockFileBusy accepted symlink parent directory")
	}

	// 5. Supplementary (non-UPG) group-writable 0775 parent must be rejected.
	suppDir := filepath.Join(base, "supp-group-parent")
	if err := os.Mkdir(suppDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if g, ok := firstSupplementaryGroup(t, suppDir); ok {
		lockPath := filepath.Join(suppDir, "operation.sqlite")
		holdInstallerLock(t, lockPath)
		if err := os.Chmod(suppDir, 0o775); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusy(context.Background(), lockPath) {
			t.Fatalf("installerLockFileBusy accepted 0775 parent owned by supplementary group %d", g)
		}
	}

	// 6. Exposed multi-member primary-group directory directly under /tmp (no 0700 ancestor)
	// must be rejected both for 0775 parent and for 0755 parent + 0664 lock file.
	uid, gid := uint32(os.Getuid()), uint32(os.Getgid())
	if runtime.GOOS == "linux" && hostPrimaryGroupNamedForCurrentUser() && !privatefs.IsUserPrivateGroup(uid, gid) {
		exposedParent, mkErr := os.MkdirTemp("/tmp", "lm-lock-shared-upg-*")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		defer func() { _ = os.RemoveAll(exposedParent) }()
		exposedLock := filepath.Join(exposedParent, "operation.sqlite")
		holdInstallerLock(t, exposedLock)
		if err := os.Chmod(exposedParent, 0o775); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusy(context.Background(), exposedLock) {
			t.Fatal("installerLockFileBusy accepted exposed multi-member primary-group 0775 parent")
		}
		if err := os.Chmod(exposedParent, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(exposedLock, 0o664); err != nil {
			t.Fatal(err)
		}
		if installerLockFileBusy(context.Background(), exposedLock) {
			t.Fatal("installerLockFileBusy accepted group-writable 0664 lock file inside exposed multi-member 0755 parent")
		}
	}
}

func TestUPGKitEntryPermissionsUnderUmask0002(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	toolsRoot := filepath.Join(t.TempDir(), "tools", "localmodels")
	if err := os.MkdirAll(toolsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	signer := newTestKitSigner(t, "upg-test-key", 0x42)
	shaHex := strings.Repeat("b", 64)
	commit := "0123456789abcdef0123456789abcdef01234567"
	kitDir, pythonPath, moduleDir, manifestHash := createFakeKitDir(t, toolsRoot, shaHex, "0.2.10", commit)

	// Recreate kit directory entries with Linux UPG umask 0002 permissions (0775 dirs/exec, 0664 files).
	pyParent := filepath.Dir(pythonPath)
	pyRoot := filepath.Dir(pyParent)
	if err := os.Chmod(pyRoot, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(pyParent, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(pythonPath, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(moduleDir, 0o775); err != nil {
		t.Fatal(err)
	}
	dataFile := filepath.Join(moduleDir, "entry.py")
	if err := os.WriteFile(dataFile, []byte("ok\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	dataInfo, err := os.Lstat(dataFile)
	if err != nil {
		t.Fatal(err)
	}
	if dataInfo.Mode().Perm() != 0o664 {
		t.Fatalf("precondition dataFile perm = %04o, want 0664", dataInfo.Mode().Perm())
	}

	resolvedKit, err := filepath.EvalSymlinks(kitDir)
	if err != nil {
		t.Fatal(err)
	}

	wantEnclosedOK := runtime.GOOS == "linux" && hostPrimaryGroupNamedForCurrentUser()
	_, pyErr := verifyRelativeKitEntry(kitDir, resolvedKit, "python/bin/python3", false)
	_, modErr := verifyRelativeKitEntry(kitDir, resolvedKit, "modules", true)
	_, dataErr := verifyRelativeKitEntry(kitDir, resolvedKit, "modules/entry.py", false)
	if wantEnclosedOK {
		if pyErr != nil {
			t.Fatalf("verifyRelativeKitEntry(0775 executable) failed under Linux UPG: %v", pyErr)
		}
		if modErr != nil {
			t.Fatalf("verifyRelativeKitEntry(0775 dir) failed under Linux UPG: %v", modErr)
		}
		if dataErr != nil {
			t.Fatalf("verifyRelativeKitEntry(0664 file) failed under Linux UPG: %v", dataErr)
		}

		// End-to-end ReadVerifiedActiveKit must succeed with 0775 subdirs and executable.
		manifestRaw, sig := buildSignedTestManifest(t, signer, "stable", "0.2.10", shaHex, commit, manifestHash, "0.2.10")
		rec := ActiveKitRecord{
			Schema:      ActiveKitRecordSchema,
			ManifestRaw: string(manifestRaw),
			Signature:   sig,
			Target:      CurrentKitTarget(),
			KitDir:      kitDir,
			UpdatedAt:   "2026-12-27T00:00:00Z",
		}
		if err := WriteActiveKitRecord(toolsRoot, rec); err != nil {
			t.Fatal(err)
		}
		if _, err := ReadVerifiedActiveKit(toolsRoot, VerifyKitManifestOptions{PublicKeys: signer.publicKeys()}); err != nil {
			t.Fatalf("ReadVerifiedActiveKit failed with 0775 Linux UPG kit entries: %v", err)
		}
	} else {
		if pyErr == nil || modErr == nil || dataErr == nil {
			t.Fatalf("non-Linux/non-UPG host accepted group-writable kit entries: py=%v mod=%v data=%v", pyErr, modErr, dataErr)
		}
	}

	// Direct checkKitEntryPermissions (without path) must match strict single-user Linux UPG.
	uid, gid := uint32(os.Getuid()), uint32(os.Getgid())
	wantStrictUPG := runtime.GOOS == "linux" && privatefs.IsUserPrivateGroup(uid, gid)
	modInfo, err := os.Lstat(moduleDir)
	if err != nil {
		t.Fatal(err)
	}
	pyInfo, err := os.Lstat(pythonPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name      string
		info      os.FileInfo
		expectDir bool
	}{
		{"dir_0775", modInfo, true},
		{"exec_0775", pyInfo, false},
		{"file_0664", dataInfo, false},
	} {
		err := checkKitEntryPermissions(tc.info, tc.expectDir)
		if wantStrictUPG && err != nil {
			t.Fatalf("checkKitEntryPermissions(%s) failed on strict Linux UPG host: %v", tc.name, err)
		}
		if !wantStrictUPG && err == nil {
			t.Fatalf("checkKitEntryPermissions(%s) unexpectedly succeeded on non-strict-UPG host", tc.name)
		}
	}
}

func TestUPGKitEntryNegativeSecurity(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	kitDir := t.TempDir()
	resolvedKit, err := filepath.EvalSymlinks(kitDir)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Nil metadata and mismatched directory/file kinds must be rejected.
	if err := checkKitEntryPermissions(nil, false); err == nil {
		t.Fatal("checkKitEntryPermissions(nil) succeeded, want error")
	}
	subDir := filepath.Join(kitDir, "sub")
	if err := os.Mkdir(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	subFile := filepath.Join(subDir, "bin")
	if err := os.WriteFile(subFile, []byte("x"), 0o700); err != nil {
		t.Fatal(err)
	}
	subDirInfo, _ := os.Lstat(subDir)
	subFileInfo, _ := os.Lstat(subFile)
	if err := checkKitEntryPermissions(subDirInfo, false); err == nil {
		t.Fatal("checkKitEntryPermissions(dir, expectDir=false) succeeded, want error")
	}
	if err := checkKitEntryPermissions(subFileInfo, true); err == nil {
		t.Fatal("checkKitEntryPermissions(file, expectDir=true) succeeded, want error")
	}

	// 2. World-writable directories and files (0777, 0666, 0757, 0602) must always be rejected.
	for _, perm := range []os.FileMode{0o777, 0o757, 0o702} {
		if err := os.Chmod(subDir, perm); err != nil {
			t.Fatal(err)
		}
		if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "sub", true); err == nil {
			t.Fatalf("verifyRelativeKitEntry accepted world-writable dir %04o", perm)
		}
		info, _ := os.Lstat(subDir)
		if err := checkKitEntryPermissions(info, true); err == nil {
			t.Fatalf("checkKitEntryPermissions accepted world-writable dir %04o", perm)
		}
	}
	if err := os.Chmod(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, perm := range []os.FileMode{0o777, 0o666, 0o602} {
		if err := os.Chmod(subFile, perm); err != nil {
			t.Fatal(err)
		}
		if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "sub/bin", false); err == nil {
			t.Fatalf("verifyRelativeKitEntry accepted world-writable file %04o", perm)
		}
		info, _ := os.Lstat(subFile)
		if err := checkKitEntryPermissions(info, false); err == nil {
			t.Fatalf("checkKitEntryPermissions accepted world-writable file %04o", perm)
		}
	}

	// 3. Special-bit group-writable entries (2775, 1775, 4775) must be rejected.
	for _, tc := range []struct {
		name      string
		path      string
		rel       string
		mode      os.FileMode
		expectDir bool
	}{
		{"dir_setgid_2775", subDir, "sub", os.ModeSetgid | 0o775, true},
		{"dir_sticky_1775", subDir, "sub", os.ModeSticky | 0o775, true},
		{"file_setuid_4775", subFile, "sub/bin", os.ModeSetuid | 0o775, false},
		{"file_setgid_2664", subFile, "sub/bin", os.ModeSetgid | 0o664, false},
	} {
		if err := os.Chmod(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(subFile, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(tc.path, tc.mode); err != nil {
			t.Fatal(err)
		}
		if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, tc.rel, tc.expectDir); err == nil {
			t.Fatalf("verifyRelativeKitEntry accepted %s", tc.name)
		}
		info, _ := os.Lstat(tc.path)
		if err := checkKitEntryPermissions(info, tc.expectDir); err == nil {
			t.Fatalf("checkKitEntryPermissions accepted %s", tc.name)
		}
	}
	if err := os.Chmod(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(subFile, 0o700); err != nil {
		t.Fatal(err)
	}

	// 4. Symlink entries must be rejected even by direct checkKitEntryPermissions.
	symFile := filepath.Join(subDir, "sym")
	if err := os.Symlink(subFile, symFile); err != nil {
		t.Fatal(err)
	}
	symInfo, _ := os.Lstat(symFile)
	if err := checkKitEntryPermissions(symInfo, false); err == nil {
		t.Fatal("checkKitEntryPermissions accepted symlink file")
	}
	if err := checkKitEntryPermissions(symInfo, true); err == nil {
		t.Fatal("checkKitEntryPermissions accepted symlink as dir")
	}

	// 5. Supplementary (non-UPG) group-writable entries must be rejected.
	suppFile := filepath.Join(subDir, "supp")
	if err := os.WriteFile(suppFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if g, ok := firstSupplementaryGroup(t, suppFile); ok {
		if err := os.Chmod(suppFile, 0o664); err != nil {
			t.Fatal(err)
		}
		if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "sub/supp", false); err == nil {
			t.Fatalf("verifyRelativeKitEntry accepted 0664 file owned by supplementary group %d", g)
		}
		info, _ := os.Lstat(suppFile)
		if err := checkKitEntryPermissions(info, false); err == nil {
			t.Fatalf("checkKitEntryPermissions accepted 0664 file owned by supplementary group %d", g)
		}
	}

	// 6. Exposed multi-member primary-group kit directory and file directly under /tmp
	// (no 0700 ancestor) must be rejected fail-closed.
	uid, gid := uint32(os.Getuid()), uint32(os.Getgid())
	if runtime.GOOS == "linux" && hostPrimaryGroupNamedForCurrentUser() && !privatefs.IsUserPrivateGroup(uid, gid) {
		exposedRoot, mkErr := os.MkdirTemp("/tmp", "lm-kit-shared-upg-*")
		if mkErr != nil {
			t.Fatal(mkErr)
		}
		defer func() { _ = os.RemoveAll(exposedRoot) }()
		if err := os.Chmod(exposedRoot, 0o775); err != nil {
			t.Fatal(err)
		}
		exposedSub := filepath.Join(exposedRoot, "modules")
		if err := os.Mkdir(exposedSub, 0o777); err != nil {
			t.Fatal(err)
		}
		exposedFile := filepath.Join(exposedSub, "entry.py")
		if err := os.WriteFile(exposedFile, []byte("x"), 0o666); err != nil {
			t.Fatal(err)
		}
		resolvedExposed, err := filepath.EvalSymlinks(exposedRoot)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := verifyRelativeKitEntry(exposedRoot, resolvedExposed, "modules", true); err == nil {
			t.Fatal("verifyRelativeKitEntry accepted exposed multi-member primary-group 0775 dir")
		}
		if _, err := verifyRelativeKitEntry(exposedRoot, resolvedExposed, "modules/entry.py", false); err == nil {
			t.Fatal("verifyRelativeKitEntry accepted exposed multi-member primary-group 0664 file")
		}
	}
}
