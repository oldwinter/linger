//go:build windows

package sandbox

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func copyCurrentBinary(t *testing.T, dst string) {
	t.Helper()
	src, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	in, err := os.Open(src)
	if err != nil {
		t.Fatalf("open %s: %v", src, err)
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(dst), err)
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		t.Fatalf("create %s: %v", dst, err)
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		t.Fatalf("copy %s -> %s: %v", src, dst, err)
	}
	if err := out.Close(); err != nil {
		t.Fatalf("close %s: %v", dst, err)
	}
}

func readDACLState(t *testing.T, path string) (protected bool, sddl string, hasSID func(sid string) bool) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", path, err)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("sd.Control(%s): %v", path, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("sd.DACL(%s): %v", path, err)
	}
	sids := map[string]bool{}
	if dacl != nil {
		for i := uint32(0); i < uint32(dacl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if err := windows.GetAce(dacl, i, &ace); err != nil {
				t.Fatalf("GetAce(%s, %d): %v", path, i, err)
			}
			aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			sids[aceSID.String()] = true
		}
	}
	return control&windows.SE_DACL_PROTECTED != 0, sd.String(), func(sid string) bool { return sids[sid] }
}

func TestWindowsSandboxProbeAndReadOnlyDACLSeal(t *testing.T) {
	capability := Probe()
	if !capability.Available || capability.Backend != BackendWindowsACLJob {
		t.Fatalf("Probe() = %+v, want available %q", capability, BackendWindowsACLJob)
	}

	root := t.TempDir()
	hookDir := filepath.Join(root, "hooks")
	if err := os.MkdirAll(hookDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hookFile := filepath.Join(hookDir, "hooks.json")
	if err := os.WriteFile(hookFile, []byte(`{"sealed":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	origProtected, _, _ := readDACLState(t, hookFile)

	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	applied, err := Apply(cmd, Policy{
		ReadOnlyPaths: []string{hookDir, hookFile},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !applied.Enforced || applied.Backend != BackendWindowsACLJob || applied.Cleanup == nil {
		t.Fatalf("unexpected applied result: %+v", applied)
	}

	// Sealed file must reject writes while child is active.
	if writeErr := os.WriteFile(hookFile, []byte(`{"tampered":true}`), 0o600); writeErr == nil {
		applied.Cleanup()
		t.Fatalf("expected sealed hook file %q to reject writes on Windows", hookFile)
	}

	// Reading must continue to succeed.
	if data, readErr := os.ReadFile(hookFile); readErr != nil || string(data) != `{"sealed":true}` {
		applied.Cleanup()
		t.Fatalf("read sealed hook file: err=%v data=%q", readErr, data)
	}

	// Cleanup must restore original DACL and protection state so writes and removal succeed.
	applied.Cleanup()
	afterProtected, afterSDDL, _ := readDACLState(t, hookFile)
	if afterProtected != origProtected {
		t.Fatalf("hookFile protected=%v after cleanup, want %v (sddl=%s)", afterProtected, origProtected, afterSDDL)
	}
	if err := os.WriteFile(hookFile, []byte(`{"unlocked":true}`), 0o600); err != nil {
		t.Fatalf("expected unlocked hook file to accept writes after Cleanup: %v", err)
	}
}

func TestWindowsSandboxSealsExecutableWithExecuteRightsAndRestoresOriginalACL(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Program Space")
	binPath := filepath.Join(root, "runtime.exe")
	copyCurrentBinary(t, binPath)

	// Add an explicit Authenticated Users RX ACE alongside inherited ACEs to verify
	// non-write ACE preservation during sealing and full restoration after cleanup.
	origProtected, origSDDL, _ := readDACLState(t, binPath)
	authUsersSID, err := windows.CreateWellKnownSid(windows.WinAuthenticatedUserSid)
	if err != nil {
		t.Fatalf("CreateWellKnownSid: %v", err)
	}
	if err := applyWindowsSDDL(
		win32SealPath(binPath),
		"D:(A;;0x001200a9;;;"+authUsersSID.String()+")",
		windows.UNPROTECTED_DACL_SECURITY_INFORMATION,
	); err != nil {
		t.Fatalf("seed explicit AU ACE: %v", err)
	}
	beforeProtected, beforeSDDL, beforeHasSID := readDACLState(t, binPath)
	if beforeProtected {
		t.Fatalf("expected unprotected DACL before seal, got %s (initial=%v %s)", beforeSDDL, origProtected, origSDDL)
	}
	if !beforeHasSID(authUsersSID.String()) {
		t.Fatalf("expected AU ACE before seal, got %s", beforeSDDL)
	}

	cmd := exec.Command(binPath, "-test.run=^$")
	applied, err := Apply(cmd, Policy{
		ReadOnlyPaths: []string{binPath},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	defer applied.Cleanup()

	// Sealed executable must retain non-write ACEs and reject writes, yet execute cleanly.
	sealedProtected, sealedSDDL, sealedHasSID := readDACLState(t, binPath)
	if !sealedProtected {
		t.Fatalf("expected protected DACL while sealed, got %s", sealedSDDL)
	}
	if !sealedHasSID(authUsersSID.String()) {
		t.Fatalf("expected AU read/exec ACE preserved while sealed, got %s", sealedSDDL)
	}
	if writeErr := os.WriteFile(binPath, []byte("tampered"), 0o600); writeErr == nil {
		t.Fatalf("expected sealed executable %q to reject writes", binPath)
	}
	if out, runErr := cmd.CombinedOutput(); runErr != nil {
		t.Fatalf("sealed executable failed to run: %v (output=%q)", runErr, out)
	}

	// Cleanup must restore unprotected inheritance and the explicit AU ACE.
	applied.Cleanup()
	afterProtected, afterSDDL, afterHasSID := readDACLState(t, binPath)
	if afterProtected {
		t.Fatalf("expected unprotected inheritance restored after cleanup, got %s", afterSDDL)
	}
	if !afterHasSID(authUsersSID.String()) {
		t.Fatalf("expected explicit AU ACE restored after cleanup, got %s", afterSDDL)
	}
	if err := os.WriteFile(binPath, []byte("restored"), 0o600); err != nil {
		t.Fatalf("expected executable to be writable after cleanup: %v", err)
	}
}

func TestWindowsSandboxOwnerOnlyBinaryAndDirectoryChildExecutable(t *testing.T) {
	root := t.TempDir()
	ownerExe := filepath.Join(root, "owner-only", "agy.exe")
	copyCurrentBinary(t, ownerExe)

	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	ownerSDDL := "O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(ownerExe), ownerSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("apply owner-only ACL: %v", err)
	}

	cliDir := filepath.Join(root, "cli-dir")
	cliExe := filepath.Join(cliDir, "teamhub.exe")
	copyCurrentBinary(t, cliExe)

	cmd1 := exec.Command(ownerExe, "-test.run=^$")
	applied, err := Apply(cmd1, Policy{
		ReadOnlyPaths: []string{ownerExe, cliDir},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	defer applied.Cleanup()

	if out, err := cmd1.CombinedOutput(); err != nil {
		t.Fatalf("owner-only sealed executable failed to run: %v (output=%q)", err, out)
	}
	cmd2 := exec.Command(cliExe, "-test.run=^$")
	if out, err := cmd2.CombinedOutput(); err != nil {
		t.Fatalf("executable inside sealed directory failed to run: %v (output=%q)", err, out)
	}
	if err := os.WriteFile(filepath.Join(cliDir, "new.txt"), []byte("nope"), 0o600); err == nil {
		t.Fatalf("expected sealed directory %q to reject new file creation", cliDir)
	}

	applied.Cleanup()
	afterProtected, afterSDDL, _ := readDACLState(t, ownerExe)
	if !afterProtected {
		t.Fatalf("owner-only binary lost protected DACL flag after cleanup: %s", afterSDDL)
	}
	if err := os.WriteFile(filepath.Join(cliDir, "ok.txt"), []byte("ok"), 0o600); err != nil {
		t.Fatalf("expected unlocked directory %q to accept writes after cleanup: %v", cliDir, err)
	}
}

func TestWindowsSandboxConcurrentSealsAreRefCountedAndCleanupIsIdempotent(t *testing.T) {
	root := t.TempDir()
	sharedExe := filepath.Join(root, "shared.exe")
	copyCurrentBinary(t, sharedExe)

	cmdA := exec.Command(sharedExe, "-test.run=^$")
	appliedA, err := Apply(cmdA, Policy{ReadOnlyPaths: []string{sharedExe}}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply A: %v", err)
	}
	cmdB := exec.Command(sharedExe, "-test.run=^$")
	appliedB, err := Apply(cmdB, Policy{ReadOnlyPaths: []string{sharedExe}}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		appliedA.Cleanup()
		t.Fatalf("Apply B: %v", err)
	}

	// Cleaning up A twice must not unlock while B is still active.
	appliedA.Cleanup()
	appliedA.Cleanup()

	if writeErr := os.WriteFile(sharedExe, []byte("race"), 0o600); writeErr == nil {
		appliedB.Cleanup()
		t.Fatalf("shared executable became writable while concurrent seal B was still active")
	}
	if out, err := cmdB.CombinedOutput(); err != nil {
		appliedB.Cleanup()
		t.Fatalf("shared executable failed under remaining concurrent seal B: %v (output=%q)", err, out)
	}

	appliedB.Cleanup()
	if err := os.WriteFile(sharedExe, []byte("unlocked"), 0o600); err != nil {
		t.Fatalf("expected shared executable to be writable after final seal cleanup: %v", err)
	}
}

func TestIsAlreadyNonWritableProbesEachRightFailClosed(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	// File granting FILE_WRITE_DATA without DELETE must NOT be treated as non-writable.
	partialFile := filepath.Join(root, "write-no-delete.bin")
	if err := os.WriteFile(partialFile, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(partialFile, sidStr, false)
	})
	partialFileMask := windowsReadExecuteMask | windows.FILE_WRITE_DATA
	partialFileSDDL := "O:" + sidStr + "D:P(D;;0x00010000;;;" + sidStr + ")(A;;0x" +
		formatHexMask(partialFileMask) + ";;;" + sidStr + ")(A;;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(partialFile), partialFileSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("apply partial file ACL: %v", err)
	}
	if isAlreadyNonWritable(win32SealPath(partialFile), false) {
		t.Fatalf("expected file with FILE_WRITE_DATA (without DELETE) to report writable (false)")
	}

	// Directory granting fileAddFile without DELETE must NOT be treated as non-writable.
	partialDir := filepath.Join(root, "add-no-delete")
	if err := os.MkdirAll(partialDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(partialDir, sidStr, true)
	})
	partialDirMask := windowsReadExecuteMask | fileAddFile
	partialDirSDDL := "O:" + sidStr + "D:P(D;OICI;0x00010000;;;" + sidStr + ")(A;OICI;0x" +
		formatHexMask(partialDirMask) + ";;;" + sidStr + ")(A;OICI;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(partialDir), partialDirSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("apply partial dir ACL: %v", err)
	}
	if isAlreadyNonWritable(win32SealPath(partialDir), true) {
		t.Fatalf("expected dir with FILE_ADD_FILE (without DELETE) to report writable (false)")
	}

	// Non-existent path returns ERROR_FILE_NOT_FOUND (not access denied) -> must fail closed (false).
	if isAlreadyNonWritable(win32SealPath(filepath.Join(root, "missing.bin")), false) {
		t.Fatal("expected missing path to return false (fail-closed)")
	}

	// TrustedInstaller-owned system binary (e.g., System32\cmd.exe) denies all write/delete/ACL bits.
	systemRoot := os.Getenv("SystemRoot")
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	cmdExe := filepath.Join(systemRoot, "System32", "cmd.exe")
	if _, statErr := os.Stat(cmdExe); statErr == nil {
		if !isAlreadyNonWritable(win32SealPath(cmdExe), false) {
			t.Fatalf("expected TrustedInstaller-owned %q to report already non-writable (true)", cmdExe)
		}
	}
}

func formatHexMask(mask uint32) string {
	const hexDigits = "0123456789abcdef"
	var out [8]byte
	for i := 7; i >= 0; i-- {
		out[i] = hexDigits[mask&0xf]
		mask >>= 4
	}
	return string(out[:])
}

func restoreTestFullControl(path, sidStr string, isDir bool) error {
	flags := ""
	if isDir {
		flags = "OICI"
	}
	sddl := "O:" + sidStr + "D:P(A;" + flags + ";FA;;;" + sidStr + ")(A;" + flags + ";FA;;;SY)"
	return applyWindowsSDDL(win32SealPath(path), sddl, windows.PROTECTED_DACL_SECURITY_INFORMATION)
}

func TestWindowsSandboxPartialSealFailureRollsBackAndReportsNotEnforced(t *testing.T) {
	root := t.TempDir()
	// Make first path deeper than second path so applyPlatform seals firstFile
	// first and then fails on secondFile.
	firstFile := filepath.Join(root, "a", "b", "first.txt")
	secondFile := filepath.Join(root, "second.txt")
	if err := os.MkdirAll(filepath.Dir(firstFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(firstFile, []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secondFile, []byte("two"), 0o600); err != nil {
		t.Fatal(err)
	}
	origFirstProtected, origFirstSDDL, _ := readDACLState(t, firstFile)

	injectedErr := errors.New("simulated seal failure")
	origSealFn := sealReadOnlyPathFn
	sealReadOnlyPathFn = func(path string) error {
		if strings.EqualFold(filepath.Clean(path), filepath.Clean(secondFile)) {
			return injectedErr
		}
		return origSealFn(path)
	}
	t.Cleanup(func() { sealReadOnlyPathFn = origSealFn })

	// RequireEnforcement=false must roll back firstFile and report Enforced=false.
	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	applied, err := Apply(cmd, Policy{
		ReadOnlyPaths: []string{firstFile, secondFile},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(RequireEnforcement=false) unexpected error: %v", err)
	}
	if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, injectedErr.Error()) {
		t.Fatalf("unexpected degraded applied result: %+v", applied)
	}
	gotProtected, gotSDDL, _ := readDACLState(t, firstFile)
	if gotProtected != origFirstProtected {
		t.Fatalf("firstFile protected=%v after rollback, want %v (orig=%s got=%s)", gotProtected, origFirstProtected, origFirstSDDL, gotSDDL)
	}
	if writeErr := os.WriteFile(firstFile, []byte("writable-after-rollback"), 0o600); writeErr != nil {
		t.Fatalf("expected rolled-back firstFile to be writable: %v", writeErr)
	}

	// RequireEnforcement=true must roll back firstFile and return ErrSandboxUnavailable.
	cmd2 := exec.Command("cmd.exe", "/c", "exit", "0")
	applied2, err2 := Apply(cmd2, Policy{
		ReadOnlyPaths: []string{firstFile, secondFile},
	}, ApplyOptions{RequireEnforcement: true})
	if !errors.Is(err2, ErrSandboxUnavailable) || !strings.Contains(err2.Error(), injectedErr.Error()) {
		t.Fatalf("Apply(RequireEnforcement=true) err=%v applied=%+v, want ErrSandboxUnavailable wrapping %q", err2, applied2, injectedErr)
	}
	if writeErr := os.WriteFile(firstFile, []byte("writable-after-required-rollback"), 0o600); writeErr != nil {
		t.Fatalf("expected rolled-back firstFile to remain writable: %v", writeErr)
	}
}

func TestWindowsSandboxFailsClosedOnNilOrUnsupportedDACL(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()

	if _, err := buildUnprotectedRestoreSDDL(nil, false); err == nil {
		t.Fatal("buildUnprotectedRestoreSDDL(nil) succeeded, want error")
	}
	if _, err := buildReadOnlySealedSDDL(nil, sid, false); err == nil {
		t.Fatal("buildReadOnlySealedSDDL(nil) succeeded, want error")
	}

	// Build a valid Windows DACL containing an ACCESS_ALLOWED_CALLBACK_ACE (XA),
	// which cannot be losslessly re-serialized as a plain A/D ACE.
	callbackSDDL := "O:" + sidStr + "D:P(XA;;FA;;;" + sidStr + ";(Exists WIN://SYSAPPID))(A;;FA;;;" + sidStr + ")(A;;FA;;;SY)"
	callbackSD, err := windows.SecurityDescriptorFromString(callbackSDDL)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString(callback ACE): %v", err)
	}
	callbackDACL, _, err := callbackSD.DACL()
	if err != nil || callbackDACL == nil {
		t.Fatalf("callbackSD.DACL: dacl=%v err=%v", callbackDACL, err)
	}
	if _, err := buildReadOnlySealedSDDL(callbackDACL, sid, false); err == nil {
		t.Fatal("buildReadOnlySealedSDDL succeeded on unsupported callback ACE, want error")
	}
	if _, err := buildUnprotectedRestoreSDDL(callbackDACL, false); err == nil {
		t.Fatal("buildUnprotectedRestoreSDDL succeeded on unsupported callback ACE, want error")
	}

	// Verify SealReadOnlyPath fails closed without mutating the file's original DACL.
	target := filepath.Join(t.TempDir(), "callback-ace.txt")
	if err := os.WriteFile(target, []byte("keep-acl"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(target, sidStr, false)
	})
	if err := applyWindowsSDDL(win32SealPath(target), callbackSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed callback ACE on target: %v", err)
	}
	beforeProtected, beforeSDDL, _ := readDACLState(t, target)

	if err := SealReadOnlyPath(target); err == nil {
		_ = UnlockPath(target)
		t.Fatal("SealReadOnlyPath succeeded on file with unsupported callback ACE, want error")
	}
	afterProtected, afterSDDL, _ := readDACLState(t, target)
	if afterProtected != beforeProtected || afterSDDL != beforeSDDL {
		t.Fatalf("SealReadOnlyPath mutated ACL on fail-closed error: before=(%v,%s) after=(%v,%s)", beforeProtected, beforeSDDL, afterProtected, afterSDDL)
	}
}

func TestWindowsSandboxUnlockNoOpAndRetainsSnapshotOnRestoreFailure(t *testing.T) {
	root := t.TempDir()

	// 1. UnlockPath on an unsealed path must be a strict no-op and preserve its exact DACL.
	unsealed := filepath.Join(root, "unsealed.txt")
	if err := os.WriteFile(unsealed, []byte("plain"), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeProtected, beforeSDDL, _ := readDACLState(t, unsealed)
	if err := UnlockPath(unsealed); err != nil {
		t.Fatalf("UnlockPath(unsealed): %v", err)
	}
	afterProtected, afterSDDL, _ := readDACLState(t, unsealed)
	if afterProtected != beforeProtected || afterSDDL != beforeSDDL {
		t.Fatalf("UnlockPath mutated unsealed file DACL: before=(%v,%s) after=(%v,%s)", beforeProtected, beforeSDDL, afterProtected, afterSDDL)
	}

	// 2. When restoreWindowsDACL fails, UnlockPath returns the error and retains
	// the snapshot so a subsequent retry succeeds and restores the original ACL.
	target := filepath.Join(root, "retry-unlock.txt")
	if err := os.WriteFile(target, []byte("sealed"), 0o600); err != nil {
		t.Fatal(err)
	}
	origProtected, origSDDL, _ := readDACLState(t, target)

	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	applied, err := Apply(cmd, Policy{ReadOnlyPaths: []string{target}}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}

	restoreErr := errors.New("transient restore error")
	failRestore := true
	origRestoreFn := restoreWindowsDACLFn
	restoreWindowsDACLFn = func(apiPath, origSDDL string, wasProtected bool) error {
		if failRestore {
			return restoreErr
		}
		return origRestoreFn(apiPath, origSDDL, wasProtected)
	}
	t.Cleanup(func() { restoreWindowsDACLFn = origRestoreFn })

	// Direct UnlockPath failure retains snapshot in windowsSealState.
	if err := UnlockPath(target); !errors.Is(err, restoreErr) {
		t.Fatalf("UnlockPath during fault = %v, want %v", err, restoreErr)
	}
	key := resolveWindowsSealKey(filepath.Clean(target), win32SealPath(filepath.Clean(target)))
	windowsSealMu.Lock()
	state, stillTracked := windowsSealState[key]
	refCount := 0
	if stillTracked {
		refCount = state.refCount
	}
	windowsSealMu.Unlock()
	if !stillTracked || refCount != 1 {
		t.Fatalf("expected snapshot retained with refCount=1 after restore failure, got tracked=%v refCount=%d", stillTracked, refCount)
	}

	// Cleanup() during fault also retains pending entry; once fault clears, a
	// second Cleanup() call unlocks target and removes the snapshot.
	applied.Cleanup()
	if writeErr := os.WriteFile(target, []byte("still-sealed"), 0o600); writeErr == nil {
		t.Fatal("expected target to remain sealed while restore fault is active")
	}

	failRestore = false
	applied.Cleanup()
	// Calling Cleanup() again after success must remain a strict no-op.
	applied.Cleanup()

	windowsSealMu.Lock()
	_, leftover := windowsSealState[key]
	windowsSealMu.Unlock()
	if leftover {
		t.Fatal("expected snapshot removed after successful retry")
	}
	gotProtected, gotSDDL, _ := readDACLState(t, target)
	if gotProtected != origProtected {
		t.Fatalf("target protected=%v after retry unlock, want %v (orig=%s got=%s)", gotProtected, origProtected, origSDDL, gotSDDL)
	}
	if err := os.WriteFile(target, []byte("restored"), 0o600); err != nil {
		t.Fatalf("expected target to be writable after retry unlock: %v", err)
	}

	// UnlockPath on an already-unlocked path must remain a strict no-op.
	if err := UnlockPath(target); err != nil {
		t.Fatalf("UnlockPath(already unlocked): %v", err)
	}
}

func TestWindowsSandboxPathAliasesShareRefCountAndSnapshot(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "RealDir")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(realDir, "AliasTarget.txt")
	if err := os.WriteFile(target, []byte("alias"), 0o600); err != nil {
		t.Fatal(err)
	}
	origProtected, _, _ := readDACLState(t, target)

	// Create a directory junction aliasing realDir to exercise cross-junction file identity.
	junctionDir := filepath.Join(root, "JunctionDir")
	mklinkCmd := exec.Command("cmd.exe", "/c", "mklink", "/J", junctionDir, realDir)
	if out, err := mklinkCmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (output=%q)", err, out)
	}

	aliasSlashCase := strings.ToLower(strings.ReplaceAll(target, `\`, `/`))
	aliasExtended := `\\?\` + target
	aliasJunction := filepath.Join(junctionDir, "aliastarget.txt")

	for _, alias := range []string{target, aliasSlashCase, aliasExtended, aliasJunction} {
		if err := SealReadOnlyPath(alias); err != nil {
			t.Fatalf("SealReadOnlyPath(%q): %v", alias, err)
		}
	}

	key := resolveWindowsSealKey(filepath.Clean(target), win32SealPath(filepath.Clean(target)))
	windowsSealMu.Lock()
	state := windowsSealState[key]
	gotRefs := 0
	if state != nil {
		gotRefs = state.refCount
	}
	windowsSealMu.Unlock()
	if gotRefs != 4 {
		t.Fatalf("expected all 4 path aliases to share one refCount=4, got %d", gotRefs)
	}

	// Unlocking 3 of the 4 aliases must leave the file sealed.
	for _, alias := range []string{aliasJunction, aliasExtended, aliasSlashCase} {
		if err := UnlockPath(alias); err != nil {
			t.Fatalf("UnlockPath(%q): %v", alias, err)
		}
		if writeErr := os.WriteFile(target, []byte("too-early"), 0o600); writeErr == nil {
			t.Fatalf("target became writable while seal alias references remained after unlocking %q", alias)
		}
	}

	// Final unlock restores the original unprotected DACL and clears the snapshot.
	if err := UnlockPath(target); err != nil {
		t.Fatalf("final UnlockPath(%q): %v", target, err)
	}
	gotProtected, _, _ := readDACLState(t, target)
	if gotProtected != origProtected {
		t.Fatalf("target protected=%v after final alias unlock, want %v", gotProtected, origProtected)
	}
	if err := os.WriteFile(target, []byte("restored"), 0o600); err != nil {
		t.Fatalf("expected target to be writable after final alias unlock: %v", err)
	}
}
