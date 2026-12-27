//go:build windows

package native

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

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

func TestOwnedCommandWithSandboxStartsExecutableInReadOnlyPaths(t *testing.T) {
	root := filepath.Join(t.TempDir(), "Linger Runtime Dir")
	runtimeExe := filepath.Join(root, "bin", "fake-runtime.exe")
	copyTestExecutable(t, runtimeExe)

	// Case 1: Default inherited Windows ACL on a native .exe listed in ReadOnlyPaths
	// (mirrors buildOperationSandboxPolicy + appendManagedRuntimeToolReadOnlyPaths).
	t.Run("inherited_acl_exe", func(t *testing.T) {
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
		defer func() {
			for i := len(cleanups) - 1; i >= 0; i-- {
				cleanups[i]()
			}
		}()
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed with sealed executable in ReadOnlyPaths: %v", err)
		}
		defer process.Release(cmd)
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}
	})

	// Case 2: Owner-only protected DACL (matching agy.exe / codex.exe state on Windows 11).
	t.Run("owner_only_acl_exe", func(t *testing.T) {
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
		defer func() {
			for i := len(cleanups) - 1; i >= 0; i-- {
				cleanups[i]()
			}
		}()
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed on owner-only ACL executable: %v", err)
		}
		defer process.Release(cmd)
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}
	})

	// Case 3: Executable inside a ReadOnlyPaths directory (mirrors spec.TeamHubCLIBin).
	t.Run("exe_inside_read_only_dir", func(t *testing.T) {
		cliDir := filepath.Join(root, "teamhub-cli")
		cliExe := filepath.Join(cliDir, "teamhub.exe")
		copyTestExecutable(t, cliExe)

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
		defer func() {
			for i := len(cleanups) - 1; i >= 0; i-- {
				cleanups[i]()
			}
		}()
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed for executable inside sealed ReadOnlyPaths dir: %v", err)
		}
		defer process.Release(cmd)
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}
	})

	// Case 4: Batch (.cmd) wrapper with spaces in path sealed in ReadOnlyPaths.
	t.Run("cmd_wrapper_with_spaces", func(t *testing.T) {
		wrapperPath := filepath.Join(root, "wrapper dir", "fake cli.cmd")
		if err := os.MkdirAll(filepath.Dir(wrapperPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(wrapperPath, []byte("@echo off\r\nexit /b 0\r\n"), 0o600); err != nil {
			t.Fatal(err)
		}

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
		defer func() {
			for i := len(cleanups) - 1; i >= 0; i-- {
				cleanups[i]()
			}
		}()
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start failed for sealed .cmd wrapper: %v", err)
		}
		defer process.Release(cmd)
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}
	})
}
