//go:build windows

package provider

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"golang.org/x/sys/windows"
)

func copyProviderTestBinary(t *testing.T, dst string) {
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

func isDACLProtected(t *testing.T, path string) bool {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", path, err)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("sd.Control(%s): %v", path, err)
	}
	return control&windows.SE_DACL_PROTECTED != 0
}

// TestWindowsBuildOperationSandboxPolicyAllowsOwnedLaunchAcrossProviders proves
// that every runtime's real run.start SandboxPolicy seals managed tools/configs
// read-only on Windows without blocking process.Start on the runtime executable,
// bundled TeamHub CLI, or Node binary, and restores original ACLs on cleanup.
func TestWindowsBuildOperationSandboxPolicyAllowsOwnedLaunchAcrossProviders(t *testing.T) {
	providers := []string{
		"antigravity",
		"codex",
		"claude",
		"pi",
		"gemini",
		"cursor",
		"opencode",
		"hermes",
		"dsh",
	}
	for _, providerName := range providers {
		for _, readOnlySweep := range []bool{false, true} {
			mode := "standard"
			if readOnlySweep {
				mode = "read_only_sweep"
			}
			t.Run(providerName+"_"+mode, func(t *testing.T) {
				prevJournal := sandbox.ConfigureWindowsACLJournalDir(filepath.Join(t.TempDir(), "acl-journal"))
				t.Cleanup(func() { sandbox.ConfigureWindowsACLJournalDir(prevJournal) })
				root := filepath.Join(t.TempDir(), "Linger Provider Dir")
				hostHome := filepath.Join(root, "home")
				workDir := filepath.Join(root, "workspace")
				runtimeHome := filepath.Join(root, "runtime-home")
				opTemp := filepath.Join(root, "op-temp")
				stateDir := filepath.Join(root, "state")
				teamhubDir := filepath.Join(root, "teamhub-cli")
				cliNodePath := filepath.Join(root, "runtime", "bin", "node.exe")
				exePath := filepath.Join(root, "bin", providerName+".exe")
				teamhubExe := filepath.Join(teamhubDir, "teamhub.exe")

				for _, dir := range []string{hostHome, workDir, runtimeHome, opTemp, stateDir, teamhubDir} {
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
				}
				copyProviderTestBinary(t, exePath)
				copyProviderTestBinary(t, teamhubExe)
				copyProviderTestBinary(t, cliNodePath)

				configFile := filepath.Join(runtimeHome, "config.toml")
				if err := os.WriteFile(configFile, []byte("model = \"test\"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				settingsFile := filepath.Join(runtimeHome, "settings.json")
				if err := os.WriteFile(settingsFile, []byte("{}\n"), 0o600); err != nil {
					t.Fatal(err)
				}

				origExeProtected := isDACLProtected(t, exePath)

				spec := OperationSpec{
					OperationKind:    "run.start",
					Provider:         providerName,
					ExecutablePath:   exePath,
					TeamHubCLIBin:    teamhubDir,
					WorkingDirectory: workDir,
					Environment: map[string]string{
						"LINGER_CLI_NODE_PATH":   cliNodePath,
						"LINGER_TOOLS_NODE_PATH": cliNodePath,
					},
				}
				policy, opts, err := buildOperationSandboxPolicy(
					spec,
					readOnlySweep,
					hostHome,
					runtimeHome,
					opTemp,
					"",
					stateDir,
					"",
					nil,
				)
				if err != nil {
					t.Fatalf("buildOperationSandboxPolicy: %v", err)
				}
				if policy == nil {
					t.Fatal("expected non-nil SandboxPolicy")
				}

				cmd := exec.CommandContext(context.Background(), exePath, "-test.run=^$")
				process.Prepare(cmd)
				applied, err := sandbox.Apply(cmd, *policy, opts)
				if err != nil {
					t.Fatalf("sandbox.Apply: %v", err)
				}
				if !applied.Enforced || applied.Cleanup == nil {
					t.Fatalf("expected enforced Windows sandbox with cleanup, got %+v", applied)
				}
				defer applied.Cleanup()

				// Sealed executable must reject modification while active.
				if writeErr := os.WriteFile(exePath, []byte("tampered"), 0o600); writeErr == nil {
					t.Fatalf("expected sealed %s executable to reject writes", providerName)
				}

				// All three managed executables (runtime, teamhub CLI, Node) must start via process.Start.
				for _, target := range []struct {
					label string
					cmd   *exec.Cmd
				}{
					{"runtime", cmd},
					{"teamhub", exec.CommandContext(context.Background(), teamhubExe, "-test.run=^$")},
					{"node", exec.CommandContext(context.Background(), cliNodePath, "-test.run=^$")},
				} {
					if err := process.Start(target.cmd); err != nil {
						t.Fatalf("process.Start(%s %s) failed under Windows sandbox: %v", providerName, target.label, err)
					}
					waitErr := process.Wait(target.cmd)
					_ = process.Signal(target.cmd, syscall.SIGKILL)
					if !process.WaitEmpty(target.cmd, 5*time.Second) {
						process.Release(target.cmd)
						t.Fatalf("process.WaitEmpty(%s %s) unconfirmed", providerName, target.label)
					}
					process.Release(target.cmd)
					if waitErr != nil {
						t.Fatalf("process.Wait(%s %s): %v", providerName, target.label, waitErr)
					}
				}

				applied.Cleanup()
				if got := isDACLProtected(t, exePath); got != origExeProtected {
					t.Fatalf("%s exe protected=%v after cleanup, want %v", providerName, got, origExeProtected)
				}
			})
		}
	}

	t.Run("ClaudeSettingsParentPinEndToEnd", func(t *testing.T) {
		runClaudeSettingsSealWindowsParentPinEndToEnd(t)
	})
}
