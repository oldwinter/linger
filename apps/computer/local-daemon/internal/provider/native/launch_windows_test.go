//go:build windows

package native

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"golang.org/x/sys/windows"
)

func TestOwnedCommandResolvesNpmShimToNode(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "Exécution dossier with spaces")
	npm := filepath.Join(root, "npm")
	script := filepath.Join(npm, "node_modules", "@openai", "codex", "bin", "codex.js")
	nodeDir := filepath.Join(root, "node")
	for _, dir := range []string{filepath.Dir(script), nodeDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	shim := filepath.Join(npm, "codex.cmd")
	node := filepath.Join(nodeDir, "node.exe")
	for path, body := range map[string]string{
		shim:   "@ECHO off\r\n\"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n",
		script: "",
		node:   "",
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	invocation := NewInvocation(shim, nil).WithEnvironment(map[string]string{"PATH": nodeDir})
	cmd := ownedCommand(context.Background(), invocation, "app-server")
	if !strings.EqualFold(cmd.Path, node) {
		t.Fatalf("program = %s, want %s", cmd.Path, node)
	}
	if len(cmd.Args) != 3 || !strings.EqualFold(cmd.Args[1], script) || cmd.Args[2] != "app-server" {
		t.Fatalf("argv = %q", cmd.Args)
	}
	if !reflect.DeepEqual(cmd.Env, invocation.Env) {
		t.Fatalf("env = %q, want %q", cmd.Env, invocation.Env)
	}
}

func copyTestExecutable(t *testing.T, dst string) {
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

type windowsTestACE struct {
	AceType  uint8
	AceFlags uint8
	Mask     uint32
	SID      string
}

type windowsTestDACL struct {
	IsDir     bool
	Protected bool
	SDDL      string
	ACEs      []windowsTestACE
}

func captureWindowsDACL(t *testing.T, path string) windowsTestDACL {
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
	var aces []windowsTestACE
	if dacl != nil {
		aces = make([]windowsTestACE, 0, dacl.AceCount)
		for i := uint32(0); i < uint32(dacl.AceCount); i++ {
			var ace *windows.ACCESS_ALLOWED_ACE
			if err := windows.GetAce(dacl, i, &ace); err != nil {
				t.Fatalf("GetAce(%s, %d): %v", path, i, err)
			}
			aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
			aces = append(aces, windowsTestACE{
				AceType:  ace.Header.AceType,
				AceFlags: ace.Header.AceFlags,
				Mask:     uint32(ace.Mask),
				SID:      aceSID.String(),
			})
		}
	}
	return windowsTestDACL{
		IsDir:     info.IsDir(),
		Protected: control&windows.SE_DACL_PROTECTED != 0,
		SDDL:      sd.String(),
		ACEs:      aces,
	}
}

func extractWindowsDACLSection(sddl string) string {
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

func canonicalWindowsSDDL(sddl string, isDir bool) string {
	sddl = extractWindowsDACLSection(sddl)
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

func normalizeWindowsTestACEs(aces []windowsTestACE, isDir bool) []windowsTestACE {
	out := make([]windowsTestACE, len(aces))
	copy(out, aces)
	if !isDir {
		for i := range out {
			out[i].AceFlags &^= windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
		}
	}
	return out
}

func assertWindowsDACLEqual(t *testing.T, label string, want, got windowsTestDACL) {
	t.Helper()
	wantACEs := normalizeWindowsTestACEs(want.ACEs, want.IsDir)
	gotACEs := normalizeWindowsTestACEs(got.ACEs, got.IsDir)
	if got.Protected != want.Protected ||
		canonicalWindowsSDDL(got.SDDL, got.IsDir) != canonicalWindowsSDDL(want.SDDL, want.IsDir) ||
		!slices.Equal(gotACEs, wantACEs) {
		t.Fatalf("%s DACL mismatch:\n  want: protected=%v sddl=%s aces=%+v\n  got:  protected=%v sddl=%s aces=%+v",
			label, want.Protected, want.SDDL, want.ACEs, got.Protected, got.SDDL, got.ACEs)
	}
}

func runSandboxCleanups(cleanups *[]func()) {
	list := *cleanups
	*cleanups = nil
	for i := len(list) - 1; i >= 0; i-- {
		list[i]()
	}
}

func isolateNativeWindowsACLJournalDir(t *testing.T) {
	t.Helper()
	prevJournal := sandbox.ConfigureWindowsACLJournalDir(filepath.Join(t.TempDir(), "acl-journal"))
	t.Cleanup(func() { sandbox.ConfigureWindowsACLJournalDir(prevJournal) })
}

func TestOwnedCommandWithSandboxStartsExecutableInReadOnlyPaths(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Linger Runtime Dir")

	// Case 1: Default inherited Windows ACL on a native .exe listed in ReadOnlyPaths
	// (mirrors buildOperationSandboxPolicy + appendManagedRuntimeToolReadOnlyPaths).
	t.Run("inherited_acl_exe", func(t *testing.T) {
		isolateNativeWindowsACLJournalDir(t)
		runtimeExe := filepath.Join(root, "bin", "fake-runtime.exe")
		copyTestExecutable(t, runtimeExe)
		origDACL := captureWindowsDACL(t, runtimeExe)

		var cleanups []func()
		policy := &sandbox.Policy{
			ReadOnlyPaths:        []string{runtimeExe},
			AllowNetworkOutbound: true,
		}
		inv := NewInvocation(runtimeExe, nil).WithSandbox(
			policy,
			sandbox.ApplyOptions{},
			func(fn func()) { cleanups = append(cleanups, fn) },
		)
		cmd := ownedCommand(context.Background(), inv, "-test.run=^$")
		defer runSandboxCleanups(&cleanups)

		if len(cleanups) == 0 {
			t.Fatal("ownedCommand did not register sandbox cleanup hook")
		}
		if err := os.WriteFile(runtimeExe, []byte("tampered"), 0o600); err == nil {
			t.Fatalf("expected sealed executable %q to reject writes before cleanup", runtimeExe)
		}
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed with sealed executable in ReadOnlyPaths: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			process.Release(cmd)
			t.Fatalf("process.Wait: %v", err)
		}
		process.Release(cmd)

		runSandboxCleanups(&cleanups)
		assertWindowsDACLEqual(t, "runtimeExe after cleanup", origDACL, captureWindowsDACL(t, runtimeExe))
		if err := os.WriteFile(runtimeExe, []byte("unlocked"), 0o600); err != nil {
			t.Fatalf("expected executable %q to be writable after cleanup: %v", runtimeExe, err)
		}
	})

	// Case 2: Owner-only protected DACL (matching agy.exe / codex.exe state on Windows 11).
	t.Run("owner_only_acl_exe", func(t *testing.T) {
		isolateNativeWindowsACLJournalDir(t)
		ownerOnlyExe := filepath.Join(root, "owner-only", "codex.exe")
		copyTestExecutable(t, ownerOnlyExe)
		sid, err := privatefs.CurrentSID()
		if err != nil {
			t.Fatalf("CurrentSID: %v", err)
		}
		sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;FA;;;SY)")
		if err != nil {
			t.Fatalf("SecurityDescriptorFromString: %v", err)
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			t.Fatalf("DACL: %v", err)
		}
		if err := windows.SetNamedSecurityInfo(
			ownerOnlyExe,
			windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
			nil, nil, dacl, nil,
		); err != nil {
			t.Fatalf("SetNamedSecurityInfo: %v", err)
		}
		origDACL := captureWindowsDACL(t, ownerOnlyExe)

		var cleanups []func()
		policy := &sandbox.Policy{
			ReadOnlyPaths:        []string{ownerOnlyExe},
			AllowNetworkOutbound: true,
		}
		inv := NewInvocation(ownerOnlyExe, nil).WithSandbox(
			policy,
			sandbox.ApplyOptions{},
			func(fn func()) { cleanups = append(cleanups, fn) },
		)
		cmd := ownedCommand(context.Background(), inv, "-test.run=^$")
		defer runSandboxCleanups(&cleanups)

		if len(cleanups) == 0 {
			t.Fatal("ownedCommand did not register sandbox cleanup hook")
		}
		if err := os.WriteFile(ownerOnlyExe, []byte("tampered"), 0o600); err == nil {
			t.Fatalf("expected sealed owner-only executable %q to reject writes before cleanup", ownerOnlyExe)
		}
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed on owner-only ACL executable: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			process.Release(cmd)
			t.Fatalf("process.Wait: %v", err)
		}
		process.Release(cmd)

		runSandboxCleanups(&cleanups)
		assertWindowsDACLEqual(t, "ownerOnlyExe after cleanup", origDACL, captureWindowsDACL(t, ownerOnlyExe))
		if err := os.WriteFile(ownerOnlyExe, []byte("unlocked"), 0o600); err != nil {
			t.Fatalf("expected owner-only executable %q to be writable after cleanup: %v", ownerOnlyExe, err)
		}
	})

	// Case 3: Executable inside a ReadOnlyPaths directory (mirrors spec.TeamHubCLIBin).
	t.Run("exe_inside_read_only_dir", func(t *testing.T) {
		isolateNativeWindowsACLJournalDir(t)
		cliDir := filepath.Join(root, "teamhub-cli")
		cliExe := filepath.Join(cliDir, "teamhub.exe")
		copyTestExecutable(t, cliExe)
		origDirDACL := captureWindowsDACL(t, cliDir)
		origExeDACL := captureWindowsDACL(t, cliExe)

		var cleanups []func()
		policy := &sandbox.Policy{
			ReadOnlyPaths:        []string{cliDir},
			AllowNetworkOutbound: true,
		}
		inv := NewInvocation(cliExe, nil).WithSandbox(
			policy,
			sandbox.ApplyOptions{},
			func(fn func()) { cleanups = append(cleanups, fn) },
		)
		cmd := ownedCommand(context.Background(), inv, "-test.run=^$")
		defer runSandboxCleanups(&cleanups)

		if len(cleanups) == 0 {
			t.Fatal("ownedCommand did not register sandbox cleanup hook")
		}
		if err := os.WriteFile(filepath.Join(cliDir, "tamper.txt"), []byte("nope"), 0o600); err == nil {
			t.Fatalf("expected sealed directory %q to reject file creation before cleanup", cliDir)
		}
		if err := os.WriteFile(cliExe, []byte("tampered"), 0o600); err == nil {
			t.Fatalf("expected executable %q inside sealed dir to reject writes before cleanup", cliExe)
		}
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed for executable inside sealed ReadOnlyPaths dir: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			process.Release(cmd)
			t.Fatalf("process.Wait: %v", err)
		}
		process.Release(cmd)

		runSandboxCleanups(&cleanups)
		assertWindowsDACLEqual(t, "cliDir after cleanup", origDirDACL, captureWindowsDACL(t, cliDir))
		assertWindowsDACLEqual(t, "cliExe after cleanup", origExeDACL, captureWindowsDACL(t, cliExe))
		if err := os.WriteFile(filepath.Join(cliDir, "ok.txt"), []byte("ok"), 0o600); err != nil {
			t.Fatalf("expected directory %q to be writable after cleanup: %v", cliDir, err)
		}
	})

	// Case 4: Batch (.cmd) wrapper with spaces in path sealed in ReadOnlyPaths.
	t.Run("cmd_wrapper_with_spaces", func(t *testing.T) {
		isolateNativeWindowsACLJournalDir(t)
		wrapperPath := filepath.Join(root, "wrapper dir", "fake cli.cmd")
		if err := os.MkdirAll(filepath.Dir(wrapperPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(wrapperPath, []byte("@echo off\r\nexit /b 0\r\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		origDACL := captureWindowsDACL(t, wrapperPath)

		var cleanups []func()
		policy := &sandbox.Policy{
			ReadOnlyPaths:        []string{wrapperPath},
			AllowNetworkOutbound: true,
		}
		inv := NewInvocation(wrapperPath, nil).WithSandbox(
			policy,
			sandbox.ApplyOptions{},
			func(fn func()) { cleanups = append(cleanups, fn) },
		)
		cmd := ownedCommand(context.Background(), inv, "--version")
		defer runSandboxCleanups(&cleanups)

		if len(cleanups) == 0 {
			t.Fatal("ownedCommand did not register sandbox cleanup hook")
		}
		if err := os.WriteFile(wrapperPath, []byte("tampered"), 0o600); err == nil {
			t.Fatalf("expected sealed wrapper %q to reject writes before cleanup", wrapperPath)
		}
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed for sealed .cmd wrapper: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			process.Release(cmd)
			t.Fatalf("process.Wait: %v", err)
		}
		process.Release(cmd)

		runSandboxCleanups(&cleanups)
		assertWindowsDACLEqual(t, "wrapperPath after cleanup", origDACL, captureWindowsDACL(t, wrapperPath))
		if err := os.WriteFile(wrapperPath, []byte("@echo off\r\nexit /b 0\r\n"), 0o600); err != nil {
			t.Fatalf("expected wrapper %q to be writable after cleanup: %v", wrapperPath, err)
		}
	})
}
