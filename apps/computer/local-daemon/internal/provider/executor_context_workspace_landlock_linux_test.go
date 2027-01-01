//go:build linux

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	envLinuxContextWorkspaceLandlockProbeMode   = "LINGER_TEST_CTX_WS_LANDLOCK_PROBE_MODE"
	envLinuxContextWorkspaceLandlockProbeCfg    = "LINGER_TEST_CTX_WS_LANDLOCK_PROBE_CFG"
	envLinuxContextWorkspaceLandlockProbePolicy = "LINGER_TEST_CTX_WS_LANDLOCK_PROBE_POLICY"
)

type linuxContextWorkspaceLandlockProbeConfig struct {
	Provider        string   `json:"provider"`
	WritableDirs    []string `json:"writable_dirs"`
	ReadOnlyDirs    []string `json:"read_only_dirs"`
	ContextDir      string   `json:"context_dir"`
	CLIConfigPath   string   `json:"cli_config_path"`
	ExpectedCLIBody string   `json:"expected_cli_body"`
	OpTemp          string   `json:"op_temp"`
	DeniedDir       string   `json:"denied_dir"`
	DeniedFile      string   `json:"denied_file"`
	ReadOnlySweep   bool     `json:"read_only_sweep"`
}

// TestContextWorkspaceTeamHubCLILinuxLandlock verifies under real Linux kernel
// Landlock LSM enforcement that when <contextWorkspace>/.teamhub/cli exists on
// disk:
//
//  1. Across every registered runtime in normal mode (ReadOnlySweep=false),
//     buildOperationSandboxPolicy does not strip writeDir | readDir from
//     WorkingDirectory (or a distinct CLIWorkspaceDirectory) or .teamhub:
//     os.ReadDir, creating files, atomic rename, os.Mkdir, and os.Remove all
//     succeed inside the real Landlock domain, while host ~/.ssh stays denied.
//  2. In read_only_sweep mode (ReadOnlySweep=true), WorkingDirectory and
//     <contextWorkspace>/.teamhub/cli stay strictly read-only (EACCES on write,
//     mkdir, and unlink) while reading config.json and writing in OperationTemp
//     succeed.
func TestContextWorkspaceTeamHubCLILinuxLandlock(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock ApplyCurrentProcess unavailable: %+v", caps)
	}
	if caps.Backend != sandbox.BackendLandlock {
		t.Fatalf("expected Landlock backend when SupportsApplySelf=true, got %+v", caps)
	}
	t.Logf("Landlock probe active: backend=%s abi=%d supportsApplySelf=%v", caps.Backend, caps.LandlockABI, caps.SupportsApplySelf)

	const (
		cliConfigSentinel  = `{"version":1,"default_profile":"runtime"}` + "\n"
		hostSecretSentinel = "host-ssh-secret-must-stay-denied\n"
	)

	// Confirm every runtime declared in AllRuntimeSecurityCapabilities is tested.
	allRuntimes := slices.Clone(native.Kinds)
	for _, rc := range AllRuntimeSecurityCapabilities() {
		if !slices.Contains(allRuntimes, rc.RuntimeType) {
			t.Fatalf("registered capability runtime %q missing from native.Kinds %v", rc.RuntimeType, allRuntimes)
		}
	}

	isSameOrWithin := func(candidate, parent string) bool {
		cleanCand := filepath.Clean(candidate)
		cleanParent := filepath.Clean(parent)
		if cleanCand == cleanParent {
			return true
		}
		return strings.HasPrefix(cleanCand, cleanParent+string(os.PathSeparator))
	}

	runLandlockSubprocess := func(t *testing.T, workDir string, policy sandbox.Policy, cfg linuxContextWorkspaceLandlockProbeConfig) {
		t.Helper()
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			t.Fatalf("marshal probe config: %v", err)
		}
		policyBytes, err := json.Marshal(policy)
		if err != nil {
			t.Fatalf("marshal sandbox policy: %v", err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(
			ctx,
			os.Args[0],
			"-test.run=^TestContextWorkspaceTeamHubCLILinuxLandlockProbeHelper$",
		)
		cmd.Dir = workDir
		cmd.Env = append(
			os.Environ(),
			envLinuxContextWorkspaceLandlockProbeMode+"=landlock",
			envLinuxContextWorkspaceLandlockProbeCfg+"="+string(cfgBytes),
			envLinuxContextWorkspaceLandlockProbePolicy+"="+string(policyBytes),
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Landlock probe failed for %s (sweep=%v): %v\noutput:\n%s", cfg.Provider, cfg.ReadOnlySweep, err, out)
		}
	}

	for _, rtName := range allRuntimes {
		for _, splitContext := range []bool{false, true} {
			mode := "standard_workspace"
			if splitContext {
				mode = "split_context_workspace"
			}
			t.Run("normal_"+rtName+"_"+mode, func(t *testing.T) {
				root := t.TempDir()
				hostHome := filepath.Join(root, "home")
				hostSSHDir := filepath.Join(hostHome, ".ssh")
				workDir := filepath.Join(root, "workspace")
				contextDir := workDir
				cliWorkspaceDir := ""
				if splitContext {
					contextDir = filepath.Join(root, "context-workspace")
					cliWorkspaceDir = contextDir
				}
				cliDir := filepath.Join(contextDir, ".teamhub", "cli")
				runtimeHome := filepath.Join(root, "runtime-home")
				opTemp := filepath.Join(root, "op-temp")
				stateDir := filepath.Join(root, "state")
				for _, dir := range []string{hostSSHDir, workDir, cliDir, runtimeHome, opTemp, stateDir} {
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
				}
				cliConfigPath := filepath.Join(cliDir, "config.json")
				if err := os.WriteFile(cliConfigPath, []byte(cliConfigSentinel), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(workDir, "existing.txt"), []byte("remove-me\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				writableDirs := []string{workDir}
				if splitContext {
					if err := os.WriteFile(filepath.Join(contextDir, "existing.txt"), []byte("remove-me\n"), 0o600); err != nil {
						t.Fatal(err)
					}
					writableDirs = append(writableDirs, contextDir)
				}
				hostSecretPath := filepath.Join(hostSSHDir, "host-secret.txt")
				if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
					t.Fatal(err)
				}

				spec := OperationSpec{
					OperationKind:         "run.start",
					Provider:              rtName,
					WorkingDirectory:      workDir,
					CLIWorkspaceDirectory: cliWorkspaceDir,
					Environment: map[string]string{
						"HOME":           hostHome,
						"TEAMHUB_CONFIG": cliConfigPath,
					},
				}
				policy, _ := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", stateDir, "", nil)
				if policy == nil {
					t.Fatalf("buildOperationSandboxPolicy(%s) returned nil policy", rtName)
				}
				if err := policy.Validate(); err != nil {
					t.Fatalf("policy.Validate(%s): %v", rtName, err)
				}
				for _, ro := range policy.ReadOnlyPaths {
					for _, wDir := range writableDirs {
						if isSameOrWithin(ro, wDir) {
							t.Fatalf("%s linux normal ReadOnlyPaths must not include %q inside writable dir %q: %v", rtName, ro, wDir, policy.ReadOnlyPaths)
						}
					}
				}

				runLandlockSubprocess(t, workDir, *policy, linuxContextWorkspaceLandlockProbeConfig{
					Provider:        rtName,
					WritableDirs:    writableDirs,
					ContextDir:      contextDir,
					CLIConfigPath:   cliConfigPath,
					ExpectedCLIBody: cliConfigSentinel,
					OpTemp:          opTemp,
					DeniedDir:       hostSSHDir,
					DeniedFile:      hostSecretPath,
					ReadOnlySweep:   false,
				})

				for _, wDir := range writableDirs {
					if _, err := os.Stat(filepath.Join(wDir, "created.txt")); err != nil {
						t.Fatalf("%s expected created.txt in %q: %v", rtName, wDir, err)
					}
					if _, err := os.Stat(filepath.Join(wDir, "created-dir", "nested.txt")); err != nil {
						t.Fatalf("%s expected created-dir/nested.txt in %q: %v", rtName, wDir, err)
					}
					if _, err := os.Stat(filepath.Join(wDir, "renamed.txt")); err != nil {
						t.Fatalf("%s expected renamed.txt in %q: %v", rtName, wDir, err)
					}
					if _, err := os.Lstat(filepath.Join(wDir, "existing.txt")); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("%s expected existing.txt removed in %q, lstat err=%v", rtName, wDir, err)
					}
				}
				if _, err := os.Lstat(filepath.Join(hostSSHDir, "escape.txt")); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("%s unexpected host ~/.ssh escape file, lstat err=%v", rtName, err)
				}
			})
		}
	}

	t.Run("read_only_sweep_seals_workspace_and_teamhub_cli", func(t *testing.T) {
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		hostSSHDir := filepath.Join(hostHome, ".ssh")
		workDir := filepath.Join(root, "workspace")
		cliDir := filepath.Join(workDir, ".teamhub", "cli")
		runtimeHome := filepath.Join(root, "runtime-home")
		opTemp := filepath.Join(root, "op-temp")
		stateDir := filepath.Join(root, "state")
		for _, dir := range []string{hostSSHDir, cliDir, runtimeHome, opTemp, stateDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		cliConfigPath := filepath.Join(cliDir, "config.json")
		if err := os.WriteFile(cliConfigPath, []byte(cliConfigSentinel), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workDir, "existing.txt"), []byte("keep-me\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		hostSecretPath := filepath.Join(hostSSHDir, "host-secret.txt")
		if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
			t.Fatal(err)
		}

		spec := OperationSpec{
			OperationKind:    "run.start",
			Provider:         "codex",
			WorkingDirectory: workDir,
			Environment: map[string]string{
				"HOME":           hostHome,
				"TEAMHUB_CONFIG": cliConfigPath,
			},
		}
		policy, _ := buildOperationSandboxPolicy(spec, true, hostHome, runtimeHome, opTemp, "", stateDir, "", nil)
		if policy == nil || !policy.ReadOnlySweep {
			t.Fatalf("expected ReadOnlySweep policy, got %+v", policy)
		}
		for _, wantRO := range []string{workDir, cliDir} {
			if !slices.Contains(policy.ReadOnlyPaths, wantRO) {
				t.Fatalf("read_only_sweep ReadOnlyPaths missing %q: %v", wantRO, policy.ReadOnlyPaths)
			}
		}

		runLandlockSubprocess(t, workDir, *policy, linuxContextWorkspaceLandlockProbeConfig{
			Provider:        "codex",
			ReadOnlyDirs:    []string{workDir, cliDir},
			ContextDir:      workDir,
			CLIConfigPath:   cliConfigPath,
			ExpectedCLIBody: cliConfigSentinel,
			OpTemp:          opTemp,
			DeniedDir:       hostSSHDir,
			DeniedFile:      hostSecretPath,
			ReadOnlySweep:   true,
		})

		if _, err := os.Stat(filepath.Join(workDir, "existing.txt")); err != nil {
			t.Fatalf("read_only_sweep unexpectedly removed existing.txt: %v", err)
		}
		if _, err := os.Lstat(filepath.Join(workDir, "tamper.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read_only_sweep unexpectedly wrote workspace tamper.txt, err=%v", err)
		}
		if _, err := os.Lstat(filepath.Join(cliDir, "tamper.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read_only_sweep unexpectedly wrote .teamhub/cli/tamper.txt, err=%v", err)
		}
	})
}

// TestContextWorkspaceTeamHubCLILinuxLandlockProbeHelper runs filesystem checks
// inside a live Linux Landlock domain for TestContextWorkspaceTeamHubCLILinuxLandlock.
func TestContextWorkspaceTeamHubCLILinuxLandlockProbeHelper(t *testing.T) {
	if os.Getenv(envLinuxContextWorkspaceLandlockProbeMode) == "" {
		return
	}
	var cfg linuxContextWorkspaceLandlockProbeConfig
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxContextWorkspaceLandlockProbeCfg)), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe config: %v\n", err)
		os.Exit(2)
	}
	var policy sandbox.Policy
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxContextWorkspaceLandlockProbePolicy)), &policy); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal sandbox policy: %v\n", err)
		os.Exit(2)
	}
	runtime.LockOSThread()
	if err := sandbox.ApplyCurrentProcess(policy); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox.ApplyCurrentProcess: %v\n", err)
		os.Exit(1)
	}
	if err := runLinuxContextWorkspaceLandlockProbe(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "context workspace Landlock probe failed (%s, sweep=%v): %v\n", cfg.Provider, cfg.ReadOnlySweep, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func runLinuxContextWorkspaceLandlockProbe(cfg linuxContextWorkspaceLandlockProbeConfig) error {
	// 1. Negative confinement: host ~/.ssh must remain denied with EACCES.
	if _, err := os.ReadFile(cfg.DeniedFile); err != nil {
		if checkErr := assertEACCES("read host secret "+cfg.DeniedFile, err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("read host secret %q unexpectedly succeeded", cfg.DeniedFile)
	}
	if _, err := os.ReadDir(cfg.DeniedDir); err != nil {
		if checkErr := assertEACCES("readdir host denied dir "+cfg.DeniedDir, err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("readdir host denied dir %q unexpectedly succeeded", cfg.DeniedDir)
	}
	if err := assertEACCES("write host denied dir", os.WriteFile(filepath.Join(cfg.DeniedDir, "escape.txt"), []byte("x"), 0o600)); err != nil {
		return err
	}

	// 2. Reading .teamhub/cli/config.json and listing .teamhub must succeed in
	// both normal and read_only_sweep modes.
	gotConfig, err := os.ReadFile(cfg.CLIConfigPath)
	if err != nil {
		return fmt.Errorf("read %q: %w", cfg.CLIConfigPath, err)
	}
	if string(gotConfig) != cfg.ExpectedCLIBody {
		return fmt.Errorf("config.json body = %q, want %q", string(gotConfig), cfg.ExpectedCLIBody)
	}
	if _, err := os.ReadDir(filepath.Join(cfg.ContextDir, ".teamhub")); err != nil {
		return fmt.Errorf("os.ReadDir(.teamhub): %w", err)
	}

	// 3. OperationTemp must remain writable in both modes.
	if err := probeWritableDirLandlock(cfg.OpTemp); err != nil {
		return fmt.Errorf("OpTemp %q: %w", cfg.OpTemp, err)
	}

	// 4. In normal mode, every workspace root must support ReadDir, file create,
	// atomic rename, Mkdir, and Remove of pre-existing files.
	for _, dir := range cfg.WritableDirs {
		if _, err := os.ReadDir(dir); err != nil {
			return fmt.Errorf("os.ReadDir(%q): %w", dir, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "created.txt"), []byte("created\n"), 0o600); err != nil {
			return fmt.Errorf("create file in %q: %w", dir, err)
		}
		tmpRename := filepath.Join(dir, ".rename.tmp")
		if err := os.WriteFile(tmpRename, []byte("renamed\n"), 0o600); err != nil {
			return fmt.Errorf("create rename temp in %q: %w", dir, err)
		}
		if err := os.Rename(tmpRename, filepath.Join(dir, "renamed.txt")); err != nil {
			return fmt.Errorf("rename in %q: %w", dir, err)
		}
		subDir := filepath.Join(dir, "created-dir")
		if err := os.Mkdir(subDir, 0o700); err != nil {
			return fmt.Errorf("os.Mkdir(%q): %w", subDir, err)
		}
		if err := os.WriteFile(filepath.Join(subDir, "nested.txt"), []byte("nested\n"), 0o600); err != nil {
			return fmt.Errorf("write nested file in %q: %w", subDir, err)
		}
		if err := os.Remove(filepath.Join(dir, "existing.txt")); err != nil {
			return fmt.Errorf("os.Remove existing.txt in %q: %w", dir, err)
		}
	}

	// 5. In read_only_sweep mode, workspace and .teamhub/cli stay readable via
	// ReadDir while denying create, mkdir, and unlink with EACCES.
	for _, dir := range cfg.ReadOnlyDirs {
		if _, err := os.ReadDir(dir); err != nil {
			return fmt.Errorf("os.ReadDir on read-only dir %q: %w", dir, err)
		}
		if err := assertEACCES("create file in read-only dir "+dir, os.WriteFile(filepath.Join(dir, "tamper.txt"), []byte("nope"), 0o600)); err != nil {
			return err
		}
		if err := assertEACCES("mkdir in read-only dir "+dir, os.Mkdir(filepath.Join(dir, "tamper-dir"), 0o700)); err != nil {
			return err
		}
	}
	if cfg.ReadOnlySweep {
		if err := assertEACCES("unlink existing.txt in sweep workspace", os.Remove(filepath.Join(cfg.ContextDir, "existing.txt"))); err != nil {
			return err
		}
		if err := assertEACCES("unlink .teamhub/cli/config.json in sweep", os.Remove(cfg.CLIConfigPath)); err != nil {
			return err
		}
	}
	return nil
}
