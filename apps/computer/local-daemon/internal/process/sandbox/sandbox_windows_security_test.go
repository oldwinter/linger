//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func TestWindowsSandboxRejectsAncestorJunctionFailClosed(t *testing.T) {
	root := t.TempDir()
	outsideDir := filepath.Join(root, "outside")
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "host-secret.txt")
	if err := os.WriteFile(outsideFile, []byte("do-not-touch"), 0o600); err != nil {
		t.Fatal(err)
	}
	origOutsideDACL := captureExactDACL(t, outsideFile)

	junctionDir := filepath.Join(root, "junction-parent")
	if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", junctionDir, outsideDir).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (output=%q)", err, out)
	}
	targetViaJunction := filepath.Join(junctionDir, "host-secret.txt")

	if err := SealReadOnlyPath(targetViaJunction); !errors.Is(err, errUnsafeAncestorReparsePoint) {
		_ = UnlockPath(targetViaJunction)
		t.Fatalf("SealReadOnlyPath via ancestor junction = %v, want errUnsafeAncestorReparsePoint", err)
	}
	assertExactDACLEqual(t, "outsideFile untouched after SealReadOnlyPath", origOutsideDACL, captureExactDACL(t, outsideFile))

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{targetViaJunction},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(RequireEnforcement=false) unexpected err: %v", err)
	}
	if applied.Enforced || applied.Backend != BackendNone {
		t.Fatalf("expected fail-closed non-Enforced result via ancestor junction, got %+v", applied)
	}
	if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{targetViaJunction},
	}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
		t.Fatalf("Apply(RequireEnforcement=true) via ancestor junction = %v, want ErrSandboxUnavailable", reqErr)
	}
	assertExactDACLEqual(t, "outsideFile untouched after Apply", origOutsideDACL, captureExactDACL(t, outsideFile))
}

func TestWindowsSandboxReparseTagClassification(t *testing.T) {
	// Name-surrogate tags and MSIX AppExecLink MUST be skipped.
	for _, tc := range []struct {
		name string
		tag  uint32
		skip bool
	}{
		{"symlink", 0xA000000C, true},
		{"mount_point_junction", 0xA0000003, true},
		{"msix_appexeclink", 0x8000001B, true},
		{"onedrive_cloud_file", 0x9000001A, false},
		{"onedrive_cloud_partial", 0x9000101A, false},
		{"wof_compressed_file", 0x80000017, false},
		{"dedup_file", 0x80000013, false},
	} {
		if got := isSkipWindowsReparseTag(tc.tag); got != tc.skip {
			t.Fatalf("isSkipWindowsReparseTag(%s 0x%08x) = %v, want %v", tc.name, tc.tag, got, tc.skip)
		}
	}

	// Verify NO_PROPAGATE_INHERIT_ACE is excluded from isInheritableOICI.
	if !isInheritableOICI(windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE) {
		t.Fatal("expected OI|CI without NP to satisfy isInheritableOICI")
	}
	if isInheritableOICI(windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE | windows.NO_PROPAGATE_INHERIT_ACE) {
		t.Fatal("expected OI|CI|NP to fail isInheritableOICI")
	}
}

func TestWindowsSandboxSealsProtectedChildAndDefersChildUnlockUntilAncestorUnlocks(t *testing.T) {
	root := t.TempDir()

	// 1. Directory containing a privatefs-written SE_DACL_PROTECTED settings.json
	// (mirrors read_only_sweep sealing runtimeHomePath): sealing only the parent
	// directory must also seal the protected descendant and restore its exact DACL.
	runtimeHome := filepath.Join(root, "runtime-home")
	if err := privatefs.EnsureDir(runtimeHome); err != nil {
		t.Fatalf("privatefs.EnsureDir: %v", err)
	}
	settingsPath := filepath.Join(runtimeHome, "settings.json")
	if err := privatefs.WriteFile(settingsPath, []byte(`{"locked":true}`), true); err != nil {
		t.Fatalf("privatefs.WriteFile: %v", err)
	}
	origHomeDACL := captureExactDACL(t, runtimeHome)
	origSettingsDACL := captureExactDACL(t, settingsPath)
	if !origSettingsDACL.Protected {
		t.Fatalf("expected privatefs settings.json to start SE_DACL_PROTECTED, got %s", origSettingsDACL.SDDL)
	}

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlySweep: true,
		ReadOnlyPaths: []string{runtimeHome},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply(runtimeHome): %v", err)
	}
	if writeErr := os.WriteFile(settingsPath, []byte(`{"tampered":true}`), 0o600); writeErr == nil {
		applied.Cleanup()
		t.Fatalf("expected SE_DACL_PROTECTED child %q to reject writes while parent dir is sealed", settingsPath)
	}
	applied.Cleanup()
	assertExactDACLEqual(t, "runtimeHome after sweep cleanup", origHomeDACL, captureExactDACL(t, runtimeHome))
	assertExactDACLEqual(t, "protected settings.json after sweep cleanup", origSettingsDACL, captureExactDACL(t, settingsPath))
	if err := os.WriteFile(settingsPath, []byte(`{"restored":true}`), 0o600); err != nil {
		t.Fatalf("expected settings.json writable after sweep cleanup: %v", err)
	}

	// 2. Concurrent parent dir seal + separate child file seal: releasing child
	// first must defer restoring child's DACL until the parent dir unlocks.
	parentDir := filepath.Join(root, "concurrent-parent")
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	childFile := filepath.Join(parentDir, "config.toml")
	if err := privatefs.WriteFile(childFile, []byte("model = \"gpt-5\"\n"), true); err != nil {
		t.Fatalf("privatefs.WriteFile(child): %v", err)
	}
	origParentDACL := captureExactDACL(t, parentDir)
	origChildDACL := captureExactDACL(t, childFile)

	// Seal child first, then seal parent dir directly (without Apply scanning child).
	if err := SealReadOnlyPath(childFile); err != nil {
		t.Fatalf("SealReadOnlyPath(childFile): %v", err)
	}
	if err := SealReadOnlyPath(parentDir); err != nil {
		_ = UnlockPath(childFile)
		t.Fatalf("SealReadOnlyPath(parentDir): %v", err)
	}

	// Unlock child while parentDir is still actively sealed -> child must remain sealed!
	if err := UnlockPath(childFile); err != nil {
		_ = UnlockPath(parentDir)
		t.Fatalf("UnlockPath(childFile while parent sealed): %v", err)
	}
	if writeErr := os.WriteFile(childFile, []byte("bypassed"), 0o600); writeErr == nil {
		_ = UnlockPath(parentDir)
		t.Fatalf("child file %q became writable while ancestor directory %q was still sealed", childFile, parentDir)
	}

	// Now unlock parentDir -> deferred child must automatically restore its exact DACL!
	if err := UnlockPath(parentDir); err != nil {
		t.Fatalf("UnlockPath(parentDir): %v", err)
	}
	assertExactDACLEqual(t, "parentDir after deferred unlock", origParentDACL, captureExactDACL(t, parentDir))
	assertExactDACLEqual(t, "childFile auto-restored after parent unlock", origChildDACL, captureExactDACL(t, childFile))
	if err := os.WriteFile(childFile, []byte("writable-again\n"), 0o600); err != nil {
		t.Fatalf("expected childFile writable after parent unlock: %v", err)
	}
}

func TestWindowsSandboxWhitelistAttenuationAndZeroACEDenyAllFailClosed(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	// 1. Strict whitelist must strip MAXIMUM_ALLOWED (0x02000000),
	// ACCESS_SYSTEM_SECURITY (0x01000000), write/delete bits, and reserved bits.
	const (
		maximumAllowed       uint32 = 0x02000000
		accessSystemSecurity uint32 = 0x01000000
		reservedHighBits     uint32 = 0x0C000000
	)
	noisyMask := windowsReadExecuteMask | windows.FILE_WRITE_DATA | windows.DELETE | maximumAllowed | accessSystemSecurity | reservedHighBits
	if got := stripWindowsWriteRights(noisyMask); got != windowsReadExecuteMask {
		t.Fatalf("stripWindowsWriteRights(0x%08x) = 0x%08x, want exact whitelist 0x%08x", noisyMask, got, windowsReadExecuteMask)
	}
	if got := stripWindowsWriteRights(maximumAllowed | accessSystemSecurity | reservedHighBits); got != 0 {
		t.Fatalf("stripWindowsWriteRights(only high/system bits) = 0x%08x, want 0", got)
	}

	// 2. nil DACL fails closed.
	if _, err := buildUnprotectedRestoreSDDL(nil, false); !errors.Is(err, errNilWindowsDACL) {
		t.Fatalf("buildUnprotectedRestoreSDDL(nil) = %v, want errNilWindowsDACL", err)
	}
	if _, err := buildReadOnlySealedSDDL(nil, false); !errors.Is(err, errNilWindowsDACL) {
		t.Fatalf("buildReadOnlySealedSDDL(nil) = %v, want errNilWindowsDACL", err)
	}

	// 3. Protected 0-ACE deny-all DACL (D:P) fails closed and stays 0-ACE.
	denyAllFile := filepath.Join(root, "deny-all.bin")
	if err := os.WriteFile(denyAllFile, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restoreTestFullControl(denyAllFile, sidStr, false) })
	if err := applyWindowsSDDL(win32SealPath(denyAllFile), "D:P", windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed 0-ACE D:P: %v", err)
	}
	beforeDenyAll := captureExactDACL(t, denyAllFile)
	if len(beforeDenyAll.ACEs) != 0 {
		t.Fatalf("expected 0 ACEs on deny-all file, got %+v", beforeDenyAll.ACEs)
	}
	if err := SealReadOnlyPath(denyAllFile); err == nil || (!errors.Is(err, errEmptyDenyAllDACL) && !errors.Is(err, windows.ERROR_ACCESS_DENIED)) {
		_ = UnlockPath(denyAllFile)
		t.Fatalf("SealReadOnlyPath(0-ACE D:P) = %v, want errEmptyDenyAllDACL or ERROR_ACCESS_DENIED", err)
	}
	assertExactDACLEqual(t, "0-ACE deny-all file untouched", beforeDenyAll, captureExactDACL(t, denyAllFile))

	// 4. Unprotected 0-ACE DACL (D:) and deny-only DACL both fail closed.
	emptySD, err := windows.SecurityDescriptorFromString("D:")
	if err != nil {
		t.Fatal(err)
	}
	emptyDACL, _, err := emptySD.DACL()
	if err != nil || emptyDACL == nil {
		t.Fatalf("emptySD.DACL: dacl=%v err=%v", emptyDACL, err)
	}
	if _, err := buildReadOnlySealedSDDL(emptyDACL, false); !errors.Is(err, errEmptyDenyAllDACL) {
		t.Fatalf("buildReadOnlySealedSDDL(0-ACE) = %v, want errEmptyDenyAllDACL", err)
	}
	if _, err := buildUnprotectedRestoreSDDL(emptyDACL, false); !errors.Is(err, errEmptyDenyAllDACL) {
		t.Fatalf("buildUnprotectedRestoreSDDL(0-ACE) = %v, want errEmptyDenyAllDACL", err)
	}

	denyOnlySD, err := windows.SecurityDescriptorFromString("D:P(D;;FA;;;" + sidStr + ")")
	if err != nil {
		t.Fatal(err)
	}
	denyOnlyDACL, _, err := denyOnlySD.DACL()
	if err != nil || denyOnlyDACL == nil {
		t.Fatalf("denyOnlySD.DACL: dacl=%v err=%v", denyOnlyDACL, err)
	}
	if _, err := buildReadOnlySealedSDDL(denyOnlyDACL, false); !errors.Is(err, errNoAllowACEs) {
		t.Fatalf("buildReadOnlySealedSDDL(deny-only) = %v, want errNoAllowACEs", err)
	}

	// 5. Unsupported callback ACE (XA) fails closed without mutating original ACL.
	callbackSDDL := "O:" + sidStr + "D:P(XA;;FA;;;" + sidStr + ";(Exists WIN://SYSAPPID))(A;;FA;;;" + sidStr + ")(A;;FA;;;SY)"
	callbackTarget := filepath.Join(root, "callback-ace.txt")
	if err := os.WriteFile(callbackTarget, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restoreTestFullControl(callbackTarget, sidStr, false) })
	if err := applyWindowsSDDL(win32SealPath(callbackTarget), callbackSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed callback ACE: %v", err)
	}
	beforeCallback := captureExactDACL(t, callbackTarget)
	if err := SealReadOnlyPath(callbackTarget); err == nil {
		_ = UnlockPath(callbackTarget)
		t.Fatal("SealReadOnlyPath succeeded on unsupported callback ACE, want error")
	}
	assertExactDACLEqual(t, "callback ACE file untouched", beforeCallback, captureExactDACL(t, callbackTarget))

	// 6. FR-only file (no FX) must NOT be escalated to FRFX when sealed.
	frOnlyFile := filepath.Join(root, "data-fr-only.txt")
	if err := os.WriteFile(frOnlyFile, []byte("read-only"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restoreTestFullControl(frOnlyFile, sidStr, false) })
	frOnlySDDL := "O:" + sidStr + "D:P(A;;FR;;;" + sidStr + ")(A;;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(frOnlyFile), frOnlySDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed FR-only DACL: %v", err)
	}
	origFRDACL := captureExactDACL(t, frOnlyFile)
	if err := SealReadOnlyPath(frOnlyFile); err != nil {
		t.Fatalf("SealReadOnlyPath(FR-only): %v", err)
	}
	sealedFRDACL := captureExactDACL(t, frOnlyFile)
	for _, ace := range sealedFRDACL.ACEs {
		if ace.SID == sidStr && ace.Mask&windows.FILE_EXECUTE != 0 {
			_ = UnlockPath(frOnlyFile)
			t.Fatalf("FR-only file was escalated with FILE_EXECUTE: %+v", sealedFRDACL.ACEs)
		}
	}
	if err := UnlockPath(frOnlyFile); err != nil {
		t.Fatalf("UnlockPath(FR-only): %v", err)
	}
	assertExactDACLEqual(t, "FR-only file restored", origFRDACL, captureExactDACL(t, frOnlyFile))
}

func TestWindowsSandboxNonErrNotExistLstatFailsClosedAndRollsBack(t *testing.T) {
	root := t.TempDir()
	goodFile := filepath.Join(root, "a", "b", "good.txt")
	badFile := filepath.Join(root, "blocked.txt")
	if err := os.MkdirAll(filepath.Dir(goodFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(goodFile, []byte("good"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(badFile, []byte("bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	origGoodDACL := captureExactDACL(t, goodFile)
	origBadDACL := captureExactDACL(t, badFile)

	lstatErr := &os.PathError{Op: "lstat", Path: badFile, Err: windows.ERROR_ACCESS_DENIED}
	origLstat := lstatWindowsSealFn
	lstatWindowsSealFn = func(name string) (os.FileInfo, error) {
		if strings.EqualFold(filepath.Clean(name), filepath.Clean(badFile)) {
			return nil, lstatErr
		}
		return origLstat(name)
	}
	t.Cleanup(func() { lstatWindowsSealFn = origLstat })

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{goodFile, badFile},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(RequireEnforcement=false) unexpected err: %v", err)
	}
	if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, "inspect") {
		t.Fatalf("expected fail-closed non-Enforced result on Lstat error, got %+v", applied)
	}
	assertExactDACLEqual(t, "goodFile untouched on pre-scan Lstat error", origGoodDACL, captureExactDACL(t, goodFile))
	assertExactDACLEqual(t, "badFile untouched on pre-scan Lstat error", origBadDACL, captureExactDACL(t, badFile))

	if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{goodFile, badFile},
	}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
		t.Fatalf("Apply(RequireEnforcement=true) err=%v, want ErrSandboxUnavailable", reqErr)
	}

	// Mid-seal Lstat failure on badFile after goodFile was sealed -> goodFile rolled back.
	badCalls := 0
	lstatWindowsSealFn = func(name string) (os.FileInfo, error) {
		if strings.EqualFold(filepath.Clean(name), filepath.Clean(badFile)) {
			badCalls++
			if badCalls >= 2 {
				return nil, lstatErr
			}
		}
		return origLstat(name)
	}
	applied2, err2 := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{goodFile, badFile},
	}, ApplyOptions{RequireEnforcement: false})
	if err2 != nil {
		t.Fatalf("Apply(mid-seal Lstat error) unexpected err: %v", err2)
	}
	if applied2.Enforced || applied2.Backend != BackendNone {
		t.Fatalf("expected non-Enforced result on mid-seal Lstat error, got %+v", applied2)
	}
	assertExactDACLEqual(t, "goodFile rolled back after mid-seal Lstat error", origGoodDACL, captureExactDACL(t, goodFile))
}

func TestWindowsSandboxUnlockNoOpAndMultiTargetRestoreFailureRetry(t *testing.T) {
	origBackoffs := restoreRetryBackoffs
	origSchedule := windowsPendingRetrySchedule
	restoreRetryBackoffs = []time.Duration{0}
	windowsPendingRetrySchedule = nil
	t.Cleanup(func() {
		restoreRetryBackoffs = origBackoffs
		windowsPendingRetrySchedule = origSchedule
	})

	root := t.TempDir()

	// 1. UnlockPath on unsealed file is strict no-op.
	unsealed := filepath.Join(root, "unsealed.txt")
	if err := os.WriteFile(unsealed, []byte("plain"), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeUnsealed := captureExactDACL(t, unsealed)
	if err := UnlockPath(unsealed); err != nil {
		t.Fatalf("UnlockPath(unsealed): %v", err)
	}
	assertExactDACLEqual(t, "unsealed file untouched", beforeUnsealed, captureExactDACL(t, unsealed))

	// 2. Multi-target Cleanup with fileB failing still restores fileA & fileC,
	// preserves pendingRestore=true (refCount=0) on fileB, re-sealing fileB
	// reuses its true original snapshot, and RetryPendingUnlocks restores fileB.
	fileA := filepath.Join(root, "a", "b", "fileA.txt")
	fileB := filepath.Join(root, "a", "fileB.txt")
	fileC := filepath.Join(root, "fileC.txt")
	for _, f := range []string{fileA, fileB, fileC} {
		if err := os.MkdirAll(filepath.Dir(f), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	origA := captureExactDACL(t, fileA)
	origB := captureExactDACL(t, fileB)
	origC := captureExactDACL(t, fileC)

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{fileA, fileB, fileC},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}

	failFileB := true
	restoreErrB := errors.New("restore B failed")
	origRestoreFn := restoreWindowsDACLHandleFn
	restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
		if failFileB && strings.EqualFold(cleanPath, filepath.Clean(fileB)) {
			return restoreErrB
		}
		return origRestoreFn(handle, cleanPath, origSDDL, wasProtected)
	}
	t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestoreFn })

	applied.Cleanup()
	assertExactDACLEqual(t, "fileA restored despite fileB failure", origA, captureExactDACL(t, fileA))
	assertExactDACLEqual(t, "fileC restored despite fileB failure", origC, captureExactDACL(t, fileC))

	keyB := resolveWindowsSealKey(filepath.Clean(fileB), win32SealPath(fileB))
	windowsSealMu.Lock()
	stateB := windowsSealState[keyB]
	if stateB == nil || stateB.refCount != 0 || !stateB.pendingRestore {
		windowsSealMu.Unlock()
		t.Fatalf("expected fileB refCount=0 pendingRestore=true, got %+v", stateB)
	}
	windowsSealMu.Unlock()

	// Re-seal fileB while pendingRestore=true; must preserve true original snapshot.
	if err := SealReadOnlyPath(fileB); err != nil {
		t.Fatalf("re-seal fileB: %v", err)
	}
	if err := UnlockPath(fileB); !errors.Is(err, restoreErrB) {
		t.Fatalf("UnlockPath(fileB) during fault = %v, want %v", err, restoreErrB)
	}

	failFileB = false
	if err := RetryPendingUnlocks(); err != nil {
		t.Fatalf("RetryPendingUnlocks(fileB): %v", err)
	}
	assertExactDACLEqual(t, "fileB restored after RetryPendingUnlocks", origB, captureExactDACL(t, fileB))

	// 3. Apply partial seal failure on fileC while fileB rollback fails must still
	// roll back fileA and aggregate both errors in FallbackReason.
	failFileB = true
	sealErrC := errors.New("seal C failed")
	origSealFn := sealReadOnlyPathLeaseFn
	sealReadOnlyPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
		if strings.EqualFold(filepath.Clean(path), filepath.Clean(fileC)) {
			return windowsSealLease{}, false, sealErrC
		}
		return origSealFn(path)
	}
	t.Cleanup(func() { sealReadOnlyPathLeaseFn = origSealFn })

	degraded, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{fileA, fileB, fileC},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(partial rollback failure): %v", err)
	}
	if degraded.Enforced || degraded.Backend != BackendNone {
		t.Fatalf("expected non-Enforced result, got %+v", degraded)
	}
	if !strings.Contains(degraded.FallbackReason, sealErrC.Error()) || !strings.Contains(degraded.FallbackReason, restoreErrB.Error()) {
		t.Fatalf("FallbackReason missing aggregated errors: %q", degraded.FallbackReason)
	}
	assertExactDACLEqual(t, "fileA rolled back despite fileB rollback error", origA, captureExactDACL(t, fileA))

	failFileB = false
	if err := RetryPendingUnlocks(); err != nil {
		t.Fatalf("final RetryPendingUnlocks: %v", err)
	}
	assertExactDACLEqual(t, "fileB restored after final retry", origB, captureExactDACL(t, fileB))
}

func TestWindowsSandboxIdentityMismatchDeletedAliasAndNonReparseAliases(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	// 1. All-zero File-ID (0,0,0) must be rejected as invalid so distinct files never collide.
	if isValidWindowsFileIdentity(windowsFileIdentity{}) {
		t.Fatal("expected zero File-ID (0,0,0) to be rejected as invalid")
	}
	zeroKeyA := makeWindowsSealKey(filepath.Join(root, "a.txt"), windowsFileIdentity{}, true)
	zeroKeyB := makeWindowsSealKey(filepath.Join(root, "b.txt"), windowsFileIdentity{}, true)
	if zeroKeyA == zeroKeyB || zeroKeyA.hasFileID || zeroKeyB.hasFileID {
		t.Fatalf("zero File-ID must fall back to distinct path keys: a=%+v b=%+v", zeroKeyA, zeroKeyB)
	}

	// 2. Non-reparse aliases (case/slash, \\?\ prefix, and same-dir hard link)
	// share one File-ID refCount; deleting one hard-link alias and calling
	// UnlockPath on it repeatedly must NOT drain active aliases' refCount.
	realDir := filepath.Join(root, "AliasDir")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(realDir, "Target.txt")
	if err := os.WriteFile(target, []byte("alias"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardLink := filepath.Join(realDir, "TargetHardLink.txt")
	if err := os.Link(target, hardLink); err != nil {
		t.Fatalf("os.Link: %v", err)
	}
	origDACL := captureExactDACL(t, target)

	aliasSlashCase := strings.ToLower(strings.ReplaceAll(target, `\`, `/`))
	aliasExtended := `\\?\` + target
	for _, alias := range []string{target, aliasSlashCase, aliasExtended, hardLink} {
		if err := SealReadOnlyPath(alias); err != nil {
			t.Fatalf("SealReadOnlyPath(%q): %v", alias, err)
		}
	}
	key := resolveWindowsSealKey(filepath.Clean(target), win32SealPath(target))
	windowsSealMu.Lock()
	gotRefs := windowsSealState[key].refCount
	windowsSealMu.Unlock()
	if gotRefs != 4 {
		t.Fatalf("expected all 4 non-reparse aliases to share refCount=4, got %d", gotRefs)
	}

	// Remove the hard-link alias and call UnlockPath on it 3 times: only the first
	// call may decrement refCount (4 -> 3); subsequent calls must be no-ops.
	if err := os.Remove(hardLink); err != nil {
		t.Fatalf("remove hardLink: %v", err)
	}
	for range 3 {
		if err := UnlockPath(hardLink); err != nil {
			t.Fatalf("UnlockPath(deleted hardLink): %v", err)
		}
	}
	windowsSealMu.Lock()
	afterDeletedAliasRefs := windowsSealState[key].refCount
	windowsSealMu.Unlock()
	if afterDeletedAliasRefs != 3 {
		t.Fatalf("repeated UnlockPath on deleted alias drained refCount to %d, want 3", afterDeletedAliasRefs)
	}
	if writeErr := os.WriteFile(target, []byte("still-sealed"), 0o600); writeErr == nil {
		t.Fatal("target became writable after unlocking deleted alias")
	}

	for _, alias := range []string{aliasExtended, aliasSlashCase} {
		if err := UnlockPath(alias); err != nil {
			t.Fatalf("UnlockPath(%q): %v", alias, err)
		}
	}
	if writeErr := os.WriteFile(target, []byte("still-sealed-1"), 0o600); writeErr == nil {
		t.Fatal("target became writable with 1 ref remaining")
	}
	if err := UnlockPath(target); err != nil {
		t.Fatalf("final UnlockPath(target): %v", err)
	}
	assertExactDACLEqual(t, "target restored after alias unlocks", origDACL, captureExactDACL(t, target))

	// 3. Replacing a sealed file with a new file (different NTFS File-ID) must
	// refuse to overwrite the replacement file's DACL and clean the stale key.
	replaceable := filepath.Join(root, "replaceable.txt")
	if err := os.WriteFile(replaceable, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	lease, skipped, err := sealReadOnlyPathLease(replaceable)
	if err != nil || skipped {
		t.Fatalf("sealReadOnlyPathLease: skipped=%v err=%v", skipped, err)
	}
	if err := restoreTestFullControl(replaceable, sidStr, false); err != nil {
		t.Fatalf("unlock original for rename: %v", err)
	}
	if err := os.Rename(replaceable, filepath.Join(root, "original-moved.txt")); err != nil {
		t.Fatalf("rename original aside: %v", err)
	}
	if err := os.WriteFile(replaceable, []byte("replacement"), 0o600); err != nil {
		t.Fatalf("create replacement: %v", err)
	}
	t.Cleanup(func() { _ = restoreTestFullControl(replaceable, sidStr, false) })
	replacementSDDL := "O:" + sidStr + "D:P(A;;FA;;;" + sidStr + ")(A;;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(replaceable), replacementSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed replacement DACL: %v", err)
	}
	replacementDACL := captureExactDACL(t, replaceable)

	if err := releaseWindowsSealLease(lease); !errors.Is(err, errSealIdentityMismatch) {
		t.Fatalf("releaseWindowsSealLease(replaced) = %v, want errSealIdentityMismatch", err)
	}
	assertExactDACLEqual(t, "replacement DACL untouched after lease release", replacementDACL, captureExactDACL(t, replaceable))

	windowsSealMu.Lock()
	_, stale := windowsSealState[lease.key]
	windowsSealMu.Unlock()
	if stale {
		t.Fatal("expected stale seal key removed after identity mismatch")
	}
}
