//go:build windows

package sandbox

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

type testACEEntry struct {
	AceType  uint8
	AceFlags uint8
	Mask     uint32
	SID      string
}

type testDACLSnapshot struct {
	IsDir     bool
	Protected bool
	SDDL      string
	ACEs      []testACEEntry
}

func captureExactDACL(t *testing.T, path string) testDACLSnapshot {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("Lstat(%s): %v", path, err)
	}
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
	var aces []testACEEntry
	if dacl != nil {
		aces = make([]testACEEntry, 0, dacl.AceCount)
		for i := uint32(0); i < uint32(dacl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if err := windows.GetAce(dacl, i, &ace); err != nil {
				t.Fatalf("GetAce(%s, %d): %v", path, i, err)
			}
			aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			aces = append(aces, testACEEntry{
				AceType:  ace.Header.AceType,
				AceFlags: ace.Header.AceFlags,
				Mask:     uint32(ace.Mask),
				SID:      aceSID.String(),
			})
		}
	}
	return testDACLSnapshot{
		IsDir:     info.IsDir(),
		Protected: control&windows.SE_DACL_PROTECTED != 0,
		SDDL:      sd.String(),
		ACEs:      aces,
	}
}

func extractDACLSection(sddl string) string {
	depth := 0
	start := -1
	for i := 0; i < len(sddl); i++ {
		switch sddl[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		default:
			if depth != 0 || i+1 >= len(sddl) || sddl[i+1] != ':' {
				continue
			}
			if start < 0 && sddl[i] == 'D' {
				start = i
			} else if start >= 0 && sddl[i] == 'S' {
				return sddl[start:i]
			}
		}
	}
	if start >= 0 {
		return sddl[start:]
	}
	return sddl
}

func canonicalSDDLForCompare(sddl string, isDir bool) string {
	// Strip optional O:/G:/S: sections because GetNamedSecurityInfo(...,
	// DACL_SECURITY_INFORMATION) on Windows Server 2025 may include O:/G:
	// prefixes before the first SetSecurityInfo write. Also strip the
	// SE_DACL_AUTO_INHERITED ("AI") header flag while strictly preserving "P"
	// (SE_DACL_PROTECTED) and every ACE entry.
	sddl = extractDACLSection(sddl)
	if strings.HasPrefix(sddl, "D:") {
		rest := sddl[2:]
		flagsEnd := strings.IndexByte(rest, '(')
		if flagsEnd < 0 {
			flagsEnd = len(rest)
		}
		flags := strings.ReplaceAll(rest[:flagsEnd], "AI", "")
		sddl = "D:" + flags + rest[flagsEnd:]
	}
	if !isDir {
		sddl = strings.ReplaceAll(sddl, ";OICI;", ";;")
	}
	return sddl
}

func normalizeACEsForCompare(aces []testACEEntry, isDir bool) []testACEEntry {
	out := make([]testACEEntry, len(aces))
	copy(out, aces)
	if !isDir {
		for i := range out {
			out[i].AceFlags &^= windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
		}
	}
	return out
}

func assertExactDACLEqual(t *testing.T, label string, want, got testDACLSnapshot) {
	t.Helper()
	wantACEs := normalizeACEsForCompare(want.ACEs, want.IsDir)
	gotACEs := normalizeACEsForCompare(got.ACEs, got.IsDir)
	if got.Protected != want.Protected ||
		canonicalSDDLForCompare(got.SDDL, got.IsDir) != canonicalSDDLForCompare(want.SDDL, want.IsDir) ||
		!slices.Equal(gotACEs, wantACEs) {
		t.Fatalf("%s DACL mismatch:\n  want: protected=%v sddl=%s aces=%+v\n  got:  protected=%v sddl=%s aces=%+v",
			label, want.Protected, want.SDDL, want.ACEs, got.Protected, got.SDDL, got.ACEs)
	}
}

func hasSIDInSnapshot(snap testDACLSnapshot, sid string) bool {
	for _, ace := range snap.ACEs {
		if ace.SID == sid {
			return true
		}
	}
	return false
}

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

func formatHexMask(mask uint32) string {
	const hexDigits = "0123456789abcdef"
	var out [8]byte
	for i := 7; i >= 0; i-- {
		out[i] = hexDigits[mask&0xf]
		mask >>= 4
	}
	return string(out[:])
}

func applyWindowsSDDL(apiPath, sddl string, protectFlag windows.SECURITY_INFORMATION) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if dacl == nil {
		return errors.New("security descriptor has no DACL")
	}
	return windows.SetNamedSecurityInfo(
		apiPath,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|protectFlag,
		nil,
		nil,
		dacl,
		nil,
	)
}

func lookupWindowsFileIdentity(rawPath string) (windowsFileIdentity, bool) {
	apiPath := win32SealPath(rawPath)
	name, err := windows.UTF16PtrFromString(apiPath)
	if err != nil {
		return windowsFileIdentity{}, false
	}
	handle, err := windows.CreateFile(
		name,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return windowsFileIdentity{}, false
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	id, valid, _, err := fileIdentityFromHandle(handle)
	if err != nil || !valid {
		return windowsFileIdentity{}, false
	}
	return id, true
}

func resolveWindowsSealKey(clean, apiPath string) windowsSealKey {
	fileID, hasFileID := lookupWindowsFileIdentity(apiPath)
	return makeWindowsSealKey(clean, fileID, hasFileID)
}

func restoreTestFullControl(path, sidStr string, isDir bool) error {
	flags := ""
	if isDir {
		flags = "OICI"
	}
	sddl := "O:" + sidStr + "D:P(A;" + flags + ";FA;;;" + sidStr + ")(A;" + flags + ";FA;;;SY)"
	return applyWindowsSDDL(win32SealPath(path), sddl, windows.PROTECTED_DACL_SECURITY_INFORMATION)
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

	origDirDACL := captureExactDACL(t, hookDir)
	origFileDACL := captureExactDACL(t, hookFile)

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

	if writeErr := os.WriteFile(hookFile, []byte(`{"tampered":true}`), 0o600); writeErr == nil {
		applied.Cleanup()
		t.Fatalf("expected sealed hook file %q to reject writes on Windows", hookFile)
	}
	if data, readErr := os.ReadFile(hookFile); readErr != nil || string(data) != `{"sealed":true}` {
		applied.Cleanup()
		t.Fatalf("read sealed hook file: err=%v data=%q", readErr, data)
	}

	applied.Cleanup()
	assertExactDACLEqual(t, "hookDir after cleanup", origDirDACL, captureExactDACL(t, hookDir))
	assertExactDACLEqual(t, "hookFile after cleanup", origFileDACL, captureExactDACL(t, hookFile))
	if err := os.WriteFile(hookFile, []byte(`{"unlocked":true}`), 0o600); err != nil {
		t.Fatalf("expected unlocked hook file to accept writes after Cleanup: %v", err)
	}
}

func TestWindowsSandboxSealsExecutableWithExecuteRightsAndRestoresOriginalACL(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Program Space")
	binPath := filepath.Join(root, "runtime.exe")
	copyCurrentBinary(t, binPath)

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
	beforeDACL := captureExactDACL(t, binPath)
	if beforeDACL.Protected {
		t.Fatalf("expected unprotected DACL before seal, got %s", beforeDACL.SDDL)
	}
	if !hasSIDInSnapshot(beforeDACL, authUsersSID.String()) {
		t.Fatalf("expected AU ACE before seal, got %s", beforeDACL.SDDL)
	}

	cmd := exec.Command(binPath, "-test.run=^$")
	applied, err := Apply(cmd, Policy{
		ReadOnlyPaths: []string{binPath},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	defer applied.Cleanup()

	sealedDACL := captureExactDACL(t, binPath)
	if !sealedDACL.Protected {
		t.Fatalf("expected protected DACL while sealed, got %s", sealedDACL.SDDL)
	}
	if !hasSIDInSnapshot(sealedDACL, authUsersSID.String()) {
		t.Fatalf("expected AU read/exec ACE preserved while sealed, got %s", sealedDACL.SDDL)
	}
	if writeErr := os.WriteFile(binPath, []byte("tampered"), 0o600); writeErr == nil {
		t.Fatalf("expected sealed executable %q to reject writes", binPath)
	}
	if out, runErr := cmd.CombinedOutput(); runErr != nil {
		t.Fatalf("sealed executable failed to run: %v (output=%q)", runErr, out)
	}

	applied.Cleanup()
	assertExactDACLEqual(t, "binPath after cleanup", beforeDACL, captureExactDACL(t, binPath))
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
	origOwnerDACL := captureExactDACL(t, ownerExe)

	cliDir := filepath.Join(root, "cli-dir")
	cliExe := filepath.Join(cliDir, "teamhub.exe")
	copyCurrentBinary(t, cliExe)
	origCliDirDACL := captureExactDACL(t, cliDir)
	origCliExeDACL := captureExactDACL(t, cliExe)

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
	assertExactDACLEqual(t, "ownerExe after cleanup", origOwnerDACL, captureExactDACL(t, ownerExe))
	assertExactDACLEqual(t, "cliDir after cleanup", origCliDirDACL, captureExactDACL(t, cliDir))
	assertExactDACLEqual(t, "cliExe after cleanup", origCliExeDACL, captureExactDACL(t, cliExe))
	if err := os.WriteFile(filepath.Join(cliDir, "ok.txt"), []byte("ok"), 0o600); err != nil {
		t.Fatalf("expected unlocked directory %q to accept writes after cleanup: %v", cliDir, err)
	}
}

func TestWindowsSandboxConcurrentSealsAreRefCountedAndCleanupIsIdempotent(t *testing.T) {
	root := t.TempDir()
	sharedExe := filepath.Join(root, "shared.exe")
	copyCurrentBinary(t, sharedExe)
	origDACL := captureExactDACL(t, sharedExe)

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
	assertExactDACLEqual(t, "sharedExe after final cleanup", origDACL, captureExactDACL(t, sharedExe))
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

	if isAlreadyNonWritable(win32SealPath(filepath.Join(root, "missing.bin")), false) {
		t.Fatal("expected missing path to return false (fail-closed)")
	}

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

func TestWindowsSandboxPartialSealFailureRollsBackAndReportsNotEnforced(t *testing.T) {
	root := t.TempDir()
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
	origFirstDACL := captureExactDACL(t, firstFile)

	injectedErr := errors.New("simulated seal failure")
	origSealFn := sealReadOnlyPathLeaseFn
	sealReadOnlyPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
		if strings.EqualFold(filepath.Clean(path), filepath.Clean(secondFile)) {
			return windowsSealLease{}, false, injectedErr
		}
		return origSealFn(path)
	}
	t.Cleanup(func() { sealReadOnlyPathLeaseFn = origSealFn })

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{firstFile, secondFile},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(RequireEnforcement=false) unexpected error: %v", err)
	}
	if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, injectedErr.Error()) {
		t.Fatalf("unexpected degraded applied result: %+v", applied)
	}
	assertExactDACLEqual(t, "firstFile after rollback", origFirstDACL, captureExactDACL(t, firstFile))
	if writeErr := os.WriteFile(firstFile, []byte("writable-after-rollback"), 0o600); writeErr != nil {
		t.Fatalf("expected rolled-back firstFile to be writable: %v", writeErr)
	}

	applied2, err2 := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{firstFile, secondFile},
	}, ApplyOptions{RequireEnforcement: true})
	if !errors.Is(err2, ErrSandboxUnavailable) || !strings.Contains(err2.Error(), injectedErr.Error()) {
		t.Fatalf("Apply(RequireEnforcement=true) err=%v applied=%+v, want ErrSandboxUnavailable wrapping %q", err2, applied2, injectedErr)
	}
	assertExactDACLEqual(t, "firstFile after required rollback", origFirstDACL, captureExactDACL(t, firstFile))
}

func TestWindowsSandboxPathNormalizationUNCAndDepthOrdering(t *testing.T) {
	if got := normalizeWindowsSealPath(`\\?\UNC\Server01\ShareA\Dir\File.txt`); got != `\\server01\sharea\dir\file.txt` {
		t.Fatalf("normalizeWindowsSealPath(UNC) = %q, want %q", got, `\\server01\sharea\dir\file.txt`)
	}
	if got := normalizeWindowsSealPath(`//?/UNC/Server01/ShareA/Dir/File.txt`); got != `\\server01\sharea\dir\file.txt` {
		t.Fatalf("normalizeWindowsSealPath(slash UNC) = %q, want %q", got, `\\server01\sharea\dir\file.txt`)
	}
	if got := normalizeWindowsSealPath(`\\?\C:\A\B`); got != `c:\a\b` {
		t.Fatalf("normalizeWindowsSealPath(drive extended) = %q, want %q", got, `c:\a\b`)
	}
	if got := normalizeWindowsSealPath(`//?/C:/A/B`); got != `c:\a\b` {
		t.Fatalf("normalizeWindowsSealPath(slash drive extended) = %q, want %q", got, `c:\a\b`)
	}
	longUNC := `\\server01\share\` + strings.Repeat("segment\\", 35) + "leaf.txt"
	if got := win32SealPath(longUNC); !strings.HasPrefix(got, `\\?\UNC\server01\share\`) {
		t.Fatalf("win32SealPath(long UNC) = %q, want \\\\?\\UNC\\ prefix", got)
	}

	// Extended \\?\ prefix on a shallow parent must NOT sort deeper than a child without \\?\.
	parentDepth := windowsPathDepth(normalizeWindowsSealPath(`\\?\C:\a\b`))
	childDepth := windowsPathDepth(normalizeWindowsSealPath(`C:\a\b\c\d`))
	if childDepth <= parentDepth {
		t.Fatalf("childDepth=%d must exceed parentDepth=%d even when parent has \\\\?\\ prefix", childDepth, parentDepth)
	}

	// Live Apply ordering proof: pass parent with \\?\ prefix and child without it.
	root := t.TempDir()
	parentDir := filepath.Join(root, "parent")
	childFile := filepath.Join(parentDir, "child.txt")
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(childFile, []byte("child"), 0o600); err != nil {
		t.Fatal(err)
	}
	origParent := captureExactDACL(t, parentDir)
	origChild := captureExactDACL(t, childFile)

	var order []string
	origSealFn := sealReadOnlyPathLeaseFn
	sealReadOnlyPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
		order = append(order, normalizeWindowsSealPath(path))
		return origSealFn(path)
	}
	t.Cleanup(func() { sealReadOnlyPathLeaseFn = origSealFn })

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{`\\?\` + parentDir, childFile},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	defer applied.Cleanup()
	if len(order) < 2 || order[0] != normalizeWindowsSealPath(childFile) || order[1] != normalizeWindowsSealPath(parentDir) {
		t.Fatalf("expected child sealed before \\\\?\\ parent, got order=%v", order)
	}
	applied.Cleanup()
	assertExactDACLEqual(t, "parentDir after extended-prefix Apply", origParent, captureExactDACL(t, parentDir))
	assertExactDACLEqual(t, "childFile after extended-prefix Apply", origChild, captureExactDACL(t, childFile))
}

func TestWindowsCanonicalSDDLComparisonServer2025Normalization(t *testing.T) {
	before := "O:LAG:S-1-5-21-1-2-3-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)"
	after := "D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)"
	if canonicalSDDLForCompare(before, true) != canonicalSDDLForCompare(after, true) {
		t.Fatalf("expected Server 2025 O:/G: + D:AI normalization to match:\n  before=%s\n  after=%s",
			canonicalSDDLForCompare(before, true), canonicalSDDLForCompare(after, true))
	}
	protected := "D:P(A;OICI;FA;;;SY)"
	unprotected := "D:AI(A;OICI;FA;;;SY)"
	if canonicalSDDLForCompare(protected, true) == canonicalSDDLForCompare(unprotected, true) {
		t.Fatal("canonicalSDDLForCompare must never equate protected D:P with unprotected D:AI")
	}
	if canonicalSDDLForCompare("O:LAD:P(A;;FA;;;SY)S:(AU;SAFA;FA;;;WD)", false) != "D:P(A;;FA;;;SY)" {
		t.Fatalf("unexpected DACL extraction with SACL: %s", canonicalSDDLForCompare("O:LAD:P(A;;FA;;;SY)S:(AU;SAFA;FA;;;WD)", false))
	}
}

func TestWindowsBuildReadOnlySealedSDDLPreservesExplicitAllowBeforeInheritedDenyOrder(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	// Windows canonical order places explicit ALLOW ACEs before inherited DENY
	// ACEs. buildReadOnlySealedSDDL must preserve that exact relative order so
	// an inherited deny is never promoted ahead of an explicit allow.
	inSDDL := "D:(A;;FA;;;" + sidStr + ")(D;ID;FRFX;;;" + sidStr + ")(A;ID;FA;;;SY)"
	sd, err := windows.SecurityDescriptorFromString(inSDDL)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString: %v", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("sd.DACL: dacl=%v err=%v", dacl, err)
	}
	sealedSDDL, err := buildReadOnlySealedSDDL(dacl, false)
	if err != nil {
		t.Fatalf("buildReadOnlySealedSDDL: %v", err)
	}
	allowIdx := strings.Index(sealedSDDL, "(A;;0x"+formatHexMask(windowsReadExecuteMask)+";;;"+sidStr+")")
	denyIdx := strings.Index(sealedSDDL, "(D;;0x")
	if allowIdx < 0 || denyIdx < 0 || allowIdx > denyIdx {
		t.Fatalf("expected explicit allow before inherited deny in sealed SDDL, got %s", sealedSDDL)
	}
}

func TestWindowsSandboxSecondCleanupDoesNotUnlockConcurrentSeal(t *testing.T) {
	origBackoffs := restoreRetryBackoffs
	origSchedule := windowsPendingRetrySchedule
	restoreRetryBackoffs = nil
	windowsPendingRetrySchedule = nil
	t.Cleanup(func() {
		restoreRetryBackoffs = origBackoffs
		windowsPendingRetrySchedule = origSchedule
	})

	root := t.TempDir()
	target := filepath.Join(root, "shared.txt")
	if err := os.WriteFile(target, []byte("initial"), 0o600); err != nil {
		t.Fatal(err)
	}
	origDACL := captureExactDACL(t, target)

	appliedA, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{target},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply A: %v", err)
	}

	failRestore := true
	origRestoreFn := restoreWindowsDACLHandleFn
	restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
		if failRestore && strings.EqualFold(cleanPath, filepath.Clean(target)) {
			return errors.New("transient restore failure")
		}
		return origRestoreFn(handle, cleanPath, origSDDL, wasProtected)
	}
	t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestoreFn })

	// Operation A fails to restore transiently -> refCount=0, pendingRestore=true.
	appliedA.Cleanup()

	// Concurrent Operation B seals the same target -> refCount=1, pendingRestore=false.
	failRestore = false
	appliedB, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{target},
	}, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Apply B: %v", err)
	}

	// Second Cleanup call on Operation A must NOT consume Operation B's live lease!
	appliedA.Cleanup()
	if writeErr := os.WriteFile(target, []byte("tampered"), 0o600); writeErr == nil {
		appliedB.Cleanup()
		t.Fatal("second Cleanup on Operation A unlocked Operation B's active seal")
	}

	// Operation B's Cleanup restores the exact original DACL.
	appliedB.Cleanup()
	assertExactDACLEqual(t, "target restored after Operation B cleanup", origDACL, captureExactDACL(t, target))
	if err := os.WriteFile(target, []byte("writable"), 0o600); err != nil {
		t.Fatalf("expected target writable after Operation B cleanup: %v", err)
	}
}

func TestWindowsSandboxConcurrentIdentityMismatchUnlockDoesNotDrainLiveAlias(t *testing.T) {
	root := t.TempDir()
	f1 := filepath.Join(root, "alias-f1.txt")
	if err := os.WriteFile(f1, []byte("live-original"), 0o600); err != nil {
		t.Fatal(err)
	}
	f2 := filepath.Join(root, "alias-f2.txt")
	if err := os.Link(f1, f2); err != nil {
		t.Fatalf("os.Link: %v", err)
	}
	origDACL := captureExactDACL(t, f1)

	if err := SealReadOnlyPath(f1); err != nil {
		t.Fatalf("SealReadOnlyPath(f1): %v", err)
	}
	if err := SealReadOnlyPath(f2); err != nil {
		_ = UnlockPath(f1)
		t.Fatalf("SealReadOnlyPath(f2): %v", err)
	}
	key := resolveWindowsSealKey(filepath.Clean(f1), win32SealPath(f1))

	// Replace f2 with a distinct new file (different NTFS File-ID); root still
	// grants FILE_DELETE_CHILD so removing hard link f2 leaves f1 sealed.
	if err := os.Remove(f2); err != nil {
		_ = UnlockPath(f1)
		t.Fatalf("os.Remove(f2): %v", err)
	}
	if err := os.WriteFile(f2, []byte("replacement"), 0o600); err != nil {
		_ = UnlockPath(f1)
		t.Fatalf("os.WriteFile(replacement f2): %v", err)
	}
	replacementDACL := captureExactDACL(t, f2)

	// Concurrently fire two UnlockPath(f2) calls while f1 holds the live ref.
	// Only one call may consume f2's alias ref (2 -> 1); the second must see
	// the removed mapping under the per-key slot and become a no-op.
	start := make(chan struct{})
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			errs[idx] = UnlockPath(f2)
		}(i)
	}
	close(start)
	wg.Wait()

	mismatchCount := 0
	for _, err := range errs {
		if errors.Is(err, errSealIdentityMismatch) {
			mismatchCount++
		} else if err != nil {
			t.Fatalf("unexpected concurrent UnlockPath(f2) error: %v", err)
		}
	}
	if mismatchCount != 1 {
		t.Fatalf("expected exactly 1 errSealIdentityMismatch from concurrent UnlockPath(f2), got %d (errs=%v)", mismatchCount, errs)
	}

	windowsSealMu.Lock()
	state := windowsSealState[key]
	gotRefs := 0
	if state != nil {
		gotRefs = state.refCount
	}
	windowsSealMu.Unlock()
	if gotRefs != 1 {
		t.Fatalf("concurrent UnlockPath(f2) corrupted live alias refCount to %d, want 1", gotRefs)
	}
	if writeErr := os.WriteFile(f1, []byte("tampered"), 0o600); writeErr == nil {
		t.Fatal("f1 became writable after concurrent identity-mismatch UnlockPath(f2)")
	}
	assertExactDACLEqual(t, "replacement f2 untouched", replacementDACL, captureExactDACL(t, f2))

	if err := UnlockPath(f1); err != nil {
		t.Fatalf("UnlockPath(f1): %v", err)
	}
	assertExactDACLEqual(t, "f1 restored to exact original DACL", origDACL, captureExactDACL(t, f1))
	if err := os.WriteFile(f1, []byte("writable-again"), 0o600); err != nil {
		t.Fatalf("expected f1 writable after final UnlockPath(f1): %v", err)
	}
}

func TestWindowsSandboxUnreadableDirectoryWithWritableChildFailsClosed(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	// 1. Top-level ReadOnlyPaths directory that denies current user
	// FILE_READ_ATTRIBUTES and writes while containing a writable child file
	// reachable via SeChangeNotifyPrivilege. Apply must fail closed instead of
	// skipping inspection and reporting Enforced: true.
	unreadableDir := filepath.Join(root, "unreadable-top")
	if err := os.MkdirAll(unreadableDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writableChild := filepath.Join(unreadableDir, "writable.txt")
	if err := os.WriteFile(writableChild, []byte("initial"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(unreadableDir, sidStr, true)
		_ = restoreTestFullControl(writableChild, sidStr, false)
	})
	// Protect writableChild first so sealing unreadableDir does not strip its access.
	childSDDL := "O:" + sidStr + "D:P(A;;FA;;;" + sidStr + ")(A;;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(writableChild), childSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed writableChild DACL: %v", err)
	}
	// Strip all current-user rights from unreadableDir (keeping owner so
	// t.Cleanup can restore DACL cleanly).
	denyUserSDDL := "O:" + sidStr + "D:P(A;OICI;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(unreadableDir), denyUserSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed unreadableDir DACL: %v", err)
	}

	// Confirm the child file is still writable through the unreadable directory.
	if err := os.WriteFile(writableChild, []byte("still-writable"), 0o600); err != nil {
		t.Fatalf("expected writableChild to remain writable via traverse: %v", err)
	}

	applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{unreadableDir},
	}, ApplyOptions{RequireEnforcement: false})
	if err != nil {
		t.Fatalf("Apply(RequireEnforcement=false) unexpected error: %v", err)
	}
	if applied.Enforced || applied.Backend != BackendNone {
		if applied.Cleanup != nil {
			applied.Cleanup()
		}
		t.Fatalf("expected fail-closed non-Enforced result for unreadable directory, got %+v", applied)
	}
	if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{unreadableDir},
	}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
		t.Fatalf("Apply(RequireEnforcement=true) on unreadable directory = %v, want ErrSandboxUnavailable", reqErr)
	}

	// 2. Unreadable subdirectory nested inside a readable ReadOnlyPaths parent
	// must also fail closed during collectProtectedDescendants rather than
	// skipping the subtree and reporting Enforced: true.
	parentDir := filepath.Join(root, "readable-parent")
	nestedUnreadable := filepath.Join(parentDir, "unreadable-sub")
	if err := os.MkdirAll(nestedUnreadable, 0o700); err != nil {
		t.Fatal(err)
	}
	nestedWritable := filepath.Join(nestedUnreadable, "writable.txt")
	if err := os.WriteFile(nestedWritable, []byte("nested"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = restoreTestFullControl(nestedUnreadable, sidStr, true)
		_ = restoreTestFullControl(nestedWritable, sidStr, false)
	})
	if err := applyWindowsSDDL(win32SealPath(nestedWritable), childSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed nestedWritable DACL: %v", err)
	}
	if err := applyWindowsSDDL(win32SealPath(nestedUnreadable), denyUserSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("seed nestedUnreadable DACL: %v", err)
	}

	appliedNested, errNested := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{parentDir},
	}, ApplyOptions{RequireEnforcement: false})
	if errNested != nil {
		t.Fatalf("Apply(nested unreadable, RequireEnforcement=false) unexpected error: %v", errNested)
	}
	if appliedNested.Enforced || appliedNested.Backend != BackendNone {
		if appliedNested.Cleanup != nil {
			appliedNested.Cleanup()
		}
		t.Fatalf("expected fail-closed non-Enforced result for nested unreadable subdir, got %+v", appliedNested)
	}
	if _, reqErr := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
		ReadOnlyPaths: []string{parentDir},
	}, ApplyOptions{RequireEnforcement: true}); !errors.Is(reqErr, ErrSandboxUnavailable) {
		t.Fatalf("Apply(nested unreadable, RequireEnforcement=true) = %v, want ErrSandboxUnavailable", reqErr)
	}
}
