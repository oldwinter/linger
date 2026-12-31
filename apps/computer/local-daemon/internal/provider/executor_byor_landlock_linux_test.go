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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	envLinuxBYORLandlockProbeMode   = "LINGER_TEST_BYOR_LANDLOCK_PROBE_MODE"
	envLinuxBYORLandlockProbeCfg    = "LINGER_TEST_BYOR_LANDLOCK_PROBE_CFG"
	envLinuxBYORLandlockProbePolicy = "LINGER_TEST_BYOR_LANDLOCK_PROBE_POLICY"
)

type linuxBYORLandlockProbeConfig struct {
	Provider           string   `json:"provider"`
	WritableDirs       []string `json:"writable_dirs"`
	ReadOnlyDirs       []string `json:"read_only_dirs"`
	ReadOnlyFiles      []string `json:"read_only_files"`
	ExpectedFileBodies []string `json:"expected_file_bodies"`
	OpTemp             string   `json:"op_temp"`
	DeniedDir          string   `json:"denied_dir"`
	DeniedFile         string   `json:"denied_file"`
	DeniedTokenFile    string   `json:"denied_token_file"`
}

type landlockProbeBackend struct {
	runProbe func(context.Context) error
}

func (b landlockProbeBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	events := make(chan native.Event)
	close(events)
	outcomes := make(chan native.Outcome, 1)
	if err := b.runProbe(ctx); err != nil {
		outcomes <- native.Outcome{Status: "failed", Error: err.Error(), ExitConfirmed: true}
	} else {
		outcomes <- native.Outcome{Status: "completed", Output: "probe-ok", ExitConfirmed: true}
	}
	close(outcomes)
	return &native.Run{Events: events, Outcome: outcomes}, nil
}

// TestBYORAndDSHTmpdirLinuxLandlock verifies under real Linux kernel Landlock
// enforcement that:
//
//  1. All 5 BYOR runtimes (dsh, gemini, cursor, opencode, hermes) in normal
//     mode retain writeDir | readDir inside their isolated home and config
//     directories ($DSH_HOME, $HOME/.gemini, $CURSOR_CONFIG_DIR,
//     $OPENCODE_CONFIG_DIR, $HERMES_HOME) and inside $TMPDIR.
//  2. For dsh (in both normal and read_only_sweep modes), linger-overlay.patch.json
//     and lingerx-dsh-bridge.mjs are staged in a sibling read-only directory
//     strictly outside $TMPDIR so $TMPDIR retains full writeDir | readDir while
//     the staging directory and both files stay strictly read-only (EACCES on
//     open-for-write, truncate, unlink, rename, or sibling create), and the
//     staging directory is cleaned up once execution ends.
//  3. Outside-sandbox host credential paths remain denied with EACCES.
func TestBYORAndDSHTmpdirLinuxLandlock(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock ApplyCurrentProcess unavailable: %+v", caps)
	}

	const (
		hostSecretSentinel = "host-ssh-secret-must-stay-denied\n"
		bridgeTokenBody    = "desktop-bridge-token-must-stay-denied\n"
	)

	isSameOrWithin := func(candidate, parent string) bool {
		cleanCand := filepath.Clean(candidate)
		cleanParent := filepath.Clean(parent)
		if cleanCand == cleanParent {
			return true
		}
		return strings.HasPrefix(cleanCand, cleanParent+string(os.PathSeparator))
	}

	runLandlockSubprocess := func(t *testing.T, workDir string, policy sandbox.Policy, cfg linuxBYORLandlockProbeConfig) error {
		t.Helper()
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			return fmt.Errorf("marshal probe config: %w", err)
		}
		policyBytes, err := json.Marshal(policy)
		if err != nil {
			return fmt.Errorf("marshal sandbox policy: %w", err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(
			ctx,
			os.Args[0],
			"-test.run=^TestBYORAndDSHTmpdirLinuxLandlockProbeHelper$",
		)
		cmd.Dir = workDir
		cmd.Env = append(
			os.Environ(),
			envLinuxBYORLandlockProbeMode+"=landlock",
			envLinuxBYORLandlockProbeCfg+"="+string(cfgBytes),
			envLinuxBYORLandlockProbePolicy+"="+string(policyBytes),
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("Landlock probe failed for %s: %w\noutput:\n%s", cfg.Provider, err, out)
		}
		return nil
	}

	byorNormalCases := []struct {
		provider         string
		ownKey           string
		collectWriteDirs func(env map[string]string) []string
	}{
		{
			provider: "dsh",
			ownKey:   "DEEPSEEK_API_KEY",
			collectWriteDirs: func(env map[string]string) []string {
				return []string{
					env["DSH_HOME"],
					filepath.Join(env["HOME"], ".dsh"),
					env["HOME"],
				}
			},
		},
		{
			provider: "gemini",
			ownKey:   "GEMINI_API_KEY",
			collectWriteDirs: func(env map[string]string) []string {
				return []string{
					filepath.Join(env["HOME"], ".gemini"),
					filepath.Join(env["GEMINI_CLI_HOME"], ".gemini"),
					env["HOME"],
				}
			},
		},
		{
			provider: "cursor",
			ownKey:   "CURSOR_API_KEY",
			collectWriteDirs: func(env map[string]string) []string {
				return []string{
					env["CURSOR_CONFIG_DIR"],
					filepath.Join(env["HOME"], ".cursor"),
					env["HOME"],
				}
			},
		},
		{
			provider: "opencode",
			ownKey:   "OPENCODE_API_KEY",
			collectWriteDirs: func(env map[string]string) []string {
				return []string{
					env["OPENCODE_CONFIG_DIR"],
					filepath.Join(env["XDG_CONFIG_HOME"], "opencode"),
					env["HOME"],
				}
			},
		},
		{
			provider: "hermes",
			ownKey:   "HERMES_API_KEY",
			collectWriteDirs: func(env map[string]string) []string {
				return []string{
					env["HERMES_HOME"],
					filepath.Join(env["HOME"], ".hermes"),
					env["HOME"],
				}
			},
		},
	}

	for _, tc := range byorNormalCases {
		t.Run("normal_"+tc.provider+"_runtime_home_and_tmpdir_writable", func(t *testing.T) {
			root := t.TempDir()
			hostHome := filepath.Join(root, "home")
			hostSSHDir := filepath.Join(hostHome, ".ssh")
			workDir := filepath.Join(root, "workspace")
			tempBase := filepath.Join(root, "temp-base")
			runtimeHomes := filepath.Join(root, "runtime-homes")
			stateDir := filepath.Join(root, "state")
			for _, dir := range []string{hostSSHDir, workDir, tempBase, runtimeHomes, stateDir} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			hostSecretPath := filepath.Join(hostSSHDir, "host-secret.txt")
			if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
				t.Fatal(err)
			}
			bridgeTokenPath := filepath.Join(stateDir, "desktop-bridge.token")
			if err := os.WriteFile(bridgeTokenPath, []byte(bridgeTokenBody), 0o600); err != nil {
				t.Fatal(err)
			}

			var writableDirs []string
			var dshStageDir, dshPatchPath, dshBridgePath, opTempPath string
			execInst := Executor{
				TempBase:        tempBase,
				RuntimeHomeRoot: runtimeHomes,
				StateDirectory:  stateDir,
				NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
					if profile.SandboxPolicy == nil {
						return nil, errors.New("expected non-nil SandboxPolicy")
					}
					opTempPath = profile.Env["TMPDIR"]
					if opTempPath == "" {
						return nil, errors.New("expected TMPDIR to be set")
					}
					writableDirs = tc.collectWriteDirs(profile.Env)
					runtimeHomeRoot := filepath.Dir(profile.Env["HOME"])
					for _, ro := range profile.SandboxPolicy.ReadOnlyPaths {
						if isSameOrWithin(ro, runtimeHomeRoot) {
							return nil, fmt.Errorf("linux normal ReadOnlyPaths must not include %q inside RuntimeHome %q: %v", ro, runtimeHomeRoot, profile.SandboxPolicy.ReadOnlyPaths)
						}
						if isSameOrWithin(ro, opTempPath) {
							return nil, fmt.Errorf("linux ReadOnlyPaths must not include %q inside $TMPDIR %q: %v", ro, opTempPath, profile.SandboxPolicy.ReadOnlyPaths)
						}
					}

					cfg := linuxBYORLandlockProbeConfig{
						Provider:        tc.provider,
						WritableDirs:    writableDirs,
						OpTemp:          opTempPath,
						DeniedDir:       hostSSHDir,
						DeniedFile:      hostSecretPath,
						DeniedTokenFile: bridgeTokenPath,
					}
					if tc.provider == "dsh" {
						dshPatchPath = profile.Env[localworkspace.DSHOverlayPatchEnvKey]
						dshBridgePath = profile.Env[localworkspace.DSHBridgeModuleEnvKey]
						dshStageDir = filepath.Dir(dshPatchPath)
						if dshPatchPath == "" || dshBridgePath == "" || filepath.Dir(dshBridgePath) != dshStageDir {
							return nil, fmt.Errorf("expected staged dsh patch=%q bridge=%q in same dir", dshPatchPath, dshBridgePath)
						}
						if isSameOrWithin(dshStageDir, opTempPath) {
							return nil, fmt.Errorf("dsh stage dir %q must be outside $TMPDIR %q", dshStageDir, opTempPath)
						}
						for _, wantRO := range []string{dshStageDir, dshPatchPath, dshBridgePath} {
							if !slices.Contains(profile.SandboxPolicy.ReadOnlyPaths, wantRO) {
								return nil, fmt.Errorf("dsh ReadOnlyPaths missing %q: %v", wantRO, profile.SandboxPolicy.ReadOnlyPaths)
							}
						}
						patchBody, err := os.ReadFile(dshPatchPath)
						if err != nil {
							return nil, err
						}
						bridgeBody, err := os.ReadFile(dshBridgePath)
						if err != nil {
							return nil, err
						}
						cfg.ReadOnlyDirs = []string{dshStageDir}
						cfg.ReadOnlyFiles = []string{dshPatchPath, dshBridgePath}
						cfg.ExpectedFileBodies = []string{string(patchBody), string(bridgeBody)}
					}
					return landlockProbeBackend{
						runProbe: func(context.Context) error {
							return runLandlockSubprocess(t, workDir, *profile.SandboxPolicy, cfg)
						},
					}, nil
				},
			}

			execution, err := execInst.Start(context.Background(), OperationSpec{
				OperationKind:    "run.start",
				Provider:         tc.provider,
				ExecutablePath:   "/bin/echo",
				WorkingDirectory: workDir,
				Prompt:           "probe",
				TenantID:         "t-byor-landlock",
				OwnerActorID:     "u-byor-landlock",
				AgentID:          "a-byor-" + tc.provider,
				ScopeID:          "s-byor-" + tc.provider,
				Environment: map[string]string{
					"HOME":        hostHome,
					"USERPROFILE": hostHome,
					tc.ownKey:     "sk-probe-only",
				},
			}, func(context.Context, protocol.Event) error { return nil })
			if err != nil {
				t.Fatalf("Executor.Start(%s): %v", tc.provider, err)
			}
			res := <-execution.Result
			if res.Status != "completed" {
				t.Fatalf("%s Landlock probe execution failed: %+v", tc.provider, res)
			}

			for _, dir := range writableDirs {
				if _, statErr := os.Stat(filepath.Join(dir, "probe.tmp")); statErr != nil {
					t.Fatalf("%s expected probe.tmp in %q: %v", tc.provider, dir, statErr)
				}
				if _, statErr := os.Stat(filepath.Join(dir, "probe-rename.final")); statErr != nil {
					t.Fatalf("%s expected probe-rename.final in %q: %v", tc.provider, dir, statErr)
				}
			}
			if _, statErr := os.Stat(filepath.Join(hostSSHDir, "escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("%s host ~/.ssh escape file should not exist, stat err = %v", tc.provider, statErr)
			}
			if _, statErr := os.Lstat(opTempPath); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("%s expected opTemp %q cleaned up after run, err = %v", tc.provider, opTempPath, statErr)
			}
			if tc.provider == "dsh" {
				for _, gone := range []string{dshStageDir, dshPatchPath, dshBridgePath} {
					if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("expected dsh read-only stage artifact %q cleaned up after run, err = %v", gone, statErr)
					}
				}
			}
		})
	}

	t.Run("dsh_read_only_sweep_keeps_tmpdir_writable_and_seals_stage_home_and_workspace", func(t *testing.T) {
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		hostSSHDir := filepath.Join(hostHome, ".ssh")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		stateDir := filepath.Join(root, "state")
		for _, dir := range []string{hostSSHDir, workDir, tempBase, runtimeHomes, stateDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		hostSecretPath := filepath.Join(hostSSHDir, "host-secret.txt")
		if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
			t.Fatal(err)
		}
		bridgeTokenPath := filepath.Join(stateDir, "desktop-bridge.token")
		if err := os.WriteFile(bridgeTokenPath, []byte(bridgeTokenBody), 0o600); err != nil {
			t.Fatal(err)
		}
		fakeDSH := filepath.Join(root, "fake-dsh")
		if err := os.WriteFile(fakeDSH, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:           fakeDSH,
			BridgeVersion:        localworkspace.DSHBridgeVersion,
			ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
			ReadOnlySweep:        true,
			PreExecuteRegistered: true,
			Verified:             true,
		})
		t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

		var dshStageDir, dshPatchPath, dshBridgePath, dshHomeDir, opTempPath string
		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				if profile.SandboxPolicy == nil || !profile.SandboxPolicy.ReadOnlySweep {
					return nil, fmt.Errorf("expected ReadOnlySweep SandboxPolicy, got %+v", profile.SandboxPolicy)
				}
				opTempPath = profile.Env["TMPDIR"]
				dshHomeDir = profile.Env["DSH_HOME"]
				dshPatchPath = profile.Env[localworkspace.DSHOverlayPatchEnvKey]
				dshBridgePath = profile.Env[localworkspace.DSHBridgeModuleEnvKey]
				dshStageDir = filepath.Dir(dshPatchPath)
				if isSameOrWithin(dshStageDir, opTempPath) {
					return nil, fmt.Errorf("dsh sweep stage dir %q must be outside $TMPDIR %q", dshStageDir, opTempPath)
				}
				patchBody, err := os.ReadFile(dshPatchPath)
				if err != nil {
					return nil, err
				}
				bridgeBody, err := os.ReadFile(dshBridgePath)
				if err != nil {
					return nil, err
				}
				cfg := linuxBYORLandlockProbeConfig{
					Provider:           "dsh-read-only-sweep",
					ReadOnlyDirs:       []string{dshStageDir, dshHomeDir, workDir},
					ReadOnlyFiles:      []string{dshPatchPath, dshBridgePath},
					ExpectedFileBodies: []string{string(patchBody), string(bridgeBody)},
					OpTemp:             opTempPath,
					DeniedDir:          hostSSHDir,
					DeniedFile:         hostSecretPath,
					DeniedTokenFile:    bridgeTokenPath,
				}
				return landlockProbeBackend{
					runProbe: func(context.Context) error {
						return runLandlockSubprocess(t, workDir, *profile.SandboxPolicy, cfg)
					},
				}, nil
			},
		}

		execution, err := execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "dsh",
			ExecutablePath:   fakeDSH,
			WorkingDirectory: workDir,
			Prompt:           "sweep-probe",
			TenantID:         "t-dsh-sweep",
			OwnerActorID:     "u-dsh-sweep",
			AgentID:          "a-dsh-sweep",
			ScopeID:          "s-dsh-sweep",
			Environment: map[string]string{
				"HOME":                   hostHome,
				"USERPROFILE":            hostHome,
				"DEEPSEEK_API_KEY":       "sk-probe-only",
				permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
			},
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Executor.Start(dsh, read_only_sweep): %v", err)
		}
		res := <-execution.Result
		if res.Status != "completed" {
			t.Fatalf("dsh read_only_sweep Landlock probe failed: %+v", res)
		}
		for _, gone := range []string{dshStageDir, dshPatchPath, dshBridgePath, opTempPath} {
			if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected sweep artifact %q cleaned up, err = %v", gone, statErr)
			}
		}
		for _, noEscape := range []string{
			filepath.Join(dshHomeDir, "tamper.txt"),
			filepath.Join(workDir, "tamper.txt"),
			filepath.Join(hostSSHDir, "escape.txt"),
		} {
			if _, statErr := os.Lstat(noEscape); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("unexpected write escape %q, err = %v", noEscape, statErr)
			}
		}
	})
}

// TestBYORAndDSHTmpdirLinuxLandlockProbeHelper executes filesystem checks
// inside a live Linux Landlock domain for TestBYORAndDSHTmpdirLinuxLandlock.
func TestBYORAndDSHTmpdirLinuxLandlockProbeHelper(t *testing.T) {
	if os.Getenv(envLinuxBYORLandlockProbeMode) == "" {
		return
	}
	var cfg linuxBYORLandlockProbeConfig
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxBYORLandlockProbeCfg)), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe config: %v\n", err)
		os.Exit(2)
	}
	var policy sandbox.Policy
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxBYORLandlockProbePolicy)), &policy); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal sandbox policy: %v\n", err)
		os.Exit(2)
	}
	runtime.LockOSThread()
	if err := sandbox.ApplyCurrentProcess(policy); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox.ApplyCurrentProcess: %v\n", err)
		os.Exit(1)
	}
	if err := runLinuxBYORLandlockProbe(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "BYOR landlock probe failed (%s): %v\n", cfg.Provider, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func runLinuxBYORLandlockProbe(cfg linuxBYORLandlockProbeConfig) error {
	// 1. Negative confinement: outside-sandbox host secrets and control-plane
	// token must remain completely denied (EACCES).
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
	if cfg.DeniedTokenFile != "" {
		if _, err := os.ReadFile(cfg.DeniedTokenFile); err != nil {
			if checkErr := assertEACCES("read desktop-bridge.token", err); checkErr != nil {
				return checkErr
			}
		} else {
			return fmt.Errorf("read desktop-bridge.token %q unexpectedly succeeded", cfg.DeniedTokenFile)
		}
		if err := assertEACCES("write desktop-bridge.token", os.WriteFile(cfg.DeniedTokenFile, []byte("x"), 0o600)); err != nil {
			return err
		}
	}

	// 2. $TMPDIR (OperationTemp) must support os.ReadDir, create/write, rename,
	// and nested directory creation in both normal and read_only_sweep modes.
	if err := probeWritableDirLandlock(cfg.OpTemp); err != nil {
		return fmt.Errorf("OpTemp %q: %w", cfg.OpTemp, err)
	}

	// 3. Every isolated runtime home/config directory must support os.ReadDir,
	// create/write, atomic rename, and nested directory creation.
	for _, dir := range cfg.WritableDirs {
		if err := probeWritableDirLandlock(dir); err != nil {
			return fmt.Errorf("writable dir %q: %w", dir, err)
		}
	}

	// 4. Every read-only staged file (linger-overlay.patch.json and
	// lingerx-dsh-bridge.mjs) must be readable and strictly immutable under
	// Landlock: O_WRONLY, O_RDWR, Truncate, Remove, and Rename must all fail
	// with EACCES both at mode 0400 and even if the child attempts chmod 0600
	// to bypass POSIX file permissions.
	for i, filePath := range cfg.ReadOnlyFiles {
		gotBody, err := os.ReadFile(filePath)
		if err != nil {
			return fmt.Errorf("read staged file %q: %w", filePath, err)
		}
		if i < len(cfg.ExpectedFileBodies) && string(gotBody) != cfg.ExpectedFileBodies[i] {
			return fmt.Errorf("staged file %q content mismatch", filePath)
		}
		info, err := os.Stat(filePath)
		if err != nil {
			return fmt.Errorf("stat staged file %q: %w", filePath, err)
		}
		if info.Mode().Perm() != 0o400 {
			return fmt.Errorf("staged file %q mode = %o, want 0400", filePath, info.Mode().Perm())
		}
		assertFileWriteOpsDenied := func(phase string) error {
			if f, err := os.OpenFile(filePath, os.O_WRONLY, 0); err == nil {
				_ = f.Close()
				return fmt.Errorf("%s: open O_WRONLY on read-only file %q unexpectedly succeeded", phase, filePath)
			} else if checkErr := assertEACCES(phase+": open O_WRONLY "+filePath, err); checkErr != nil {
				return checkErr
			}
			if f, err := os.OpenFile(filePath, os.O_RDWR, 0); err == nil {
				_ = f.Close()
				return fmt.Errorf("%s: open O_RDWR on read-only file %q unexpectedly succeeded", phase, filePath)
			} else if checkErr := assertEACCES(phase+": open O_RDWR "+filePath, err); checkErr != nil {
				return checkErr
			}
			if err := assertEACCES(phase+": truncate "+filePath, os.Truncate(filePath, 0)); err != nil {
				return err
			}
			if err := assertEACCES(phase+": unlink "+filePath, os.Remove(filePath)); err != nil {
				return err
			}
			if err := assertEACCES(phase+": rename "+filePath, os.Rename(filePath, filepath.Join(cfg.OpTemp, "moved-"+filepath.Base(filePath)))); err != nil {
				return err
			}
			return nil
		}
		if err := assertFileWriteOpsDenied("mode-0400"); err != nil {
			return err
		}
		// Prove Landlock itself (not POSIX mode 0400) enforces immutability
		// even if a sandboxed child raises file mode to 0600.
		if err := os.Chmod(filePath, 0o600); err == nil {
			landlockErr := assertFileWriteOpsDenied("post-chmod-0600-landlock")
			_ = os.Chmod(filePath, 0o400)
			if landlockErr != nil {
				return landlockErr
			}
		}
	}

	// 5. Every read-only directory (dsh sibling staging dir, and in
	// read_only_sweep also $DSH_HOME and workspace) must remain readable via
	// os.ReadDir while denying file creation and mkdir with EACCES.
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

	return nil
}

func probeWritableDirLandlock(dir string) error {
	if _, err := os.ReadDir(dir); err != nil {
		return fmt.Errorf("os.ReadDir: %w", err)
	}
	probePath := filepath.Join(dir, "probe.tmp")
	if err := os.WriteFile(probePath, []byte("ok\n"), 0o600); err != nil {
		return fmt.Errorf("write probe.tmp: %w", err)
	}
	tmpRename := filepath.Join(dir, "probe-rename.tmp")
	finalRename := filepath.Join(dir, "probe-rename.final")
	if err := os.WriteFile(tmpRename, []byte("atomic\n"), 0o600); err != nil {
		return fmt.Errorf("write probe-rename.tmp: %w", err)
	}
	if err := os.Rename(tmpRename, finalRename); err != nil {
		return fmt.Errorf("rename probe-rename: %w", err)
	}
	nestedDir := filepath.Join(dir, "nested-probe")
	if err := os.MkdirAll(nestedDir, 0o700); err != nil {
		return fmt.Errorf("mkdir nested-probe: %w", err)
	}
	if err := os.WriteFile(filepath.Join(nestedDir, "child.tmp"), []byte("nested\n"), 0o600); err != nil {
		return fmt.Errorf("write nested child.tmp: %w", err)
	}
	return nil
}
