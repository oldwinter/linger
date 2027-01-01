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
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	envLinuxCodexSealProbeMode   = "LINGER_TEST_CODEX_SEAL_LINUX_PROBE_MODE"
	envLinuxCodexSealProbeCfg    = "LINGER_TEST_CODEX_SEAL_LINUX_PROBE_CFG"
	envLinuxCodexSealProbePolicy = "LINGER_TEST_CODEX_SEAL_LINUX_PROBE_POLICY"
)

type linuxCodexSealProbeConfig struct {
	CodexHome      string `json:"codex_home"`
	ConfigTomlPath string `json:"config_toml_path"`
	HostCodexDir   string `json:"host_codex_dir"`
	HostSecretPath string `json:"host_secret_path"`
	OpTemp         string `json:"op_temp"`
	ReadOnlySweep  bool   `json:"read_only_sweep"`
	ExpectedConfig string `json:"expected_config"`
}

// TestCodexHomeSealLinuxLandlockPositiveAndNegativeControls verifies the
// production Linux Codex sandbox policy under real Landlock LSM enforcement:
//
//   - Positive (!readOnlySweep): with config.toml, hooks.json, rules, and
//     .linger-config present in CODEX_HOME, the sandboxed child can create and
//     write sibling files (codex.spawns, fixture-thread.json), perform atomic
//     renames, and call os.ReadDir(CODEX_HOME).
//   - Negative Control 1 (DeniedPaths): the sandboxed child receives EACCES
//     when attempting to read, list, or write host ~/.codex.
//   - Negative Control 2 (readOnlySweep == true): the sandboxed child receives
//     EACCES when attempting to create or modify files inside CODEX_HOME while
//     reads of config.toml and writes inside OperationTemp continue to succeed.
func TestCodexHomeSealLinuxLandlockPositiveAndNegativeControls(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock ApplyCurrentProcess unavailable: %+v", caps)
	}

	const hostSecretSentinel = "host-codex-secret-must-stay-denied\n"

	captureCodexLinuxProfile := func(t *testing.T, scopeID string, readOnlySweep bool) (native.Profile, string, string, string, string, string) {
		t.Helper()
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		hostCodexDir := filepath.Join(hostHome, ".codex")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		for _, dir := range []string{hostCodexDir, workDir, tempBase, runtimeHomes} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		hostSecretPath := filepath.Join(hostCodexDir, "host-secret.txt")
		if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
			t.Fatal(err)
		}

		makeSpec := func() OperationSpec {
			env := map[string]string{"HOME": hostHome}
			if readOnlySweep {
				env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
			}
			return OperationSpec{
				OperationKind:    "run.start",
				Provider:         "codex",
				ExecutablePath:   "/bin/echo",
				WorkingDirectory: workDir,
				Prompt:           "hello",
				TenantID:         "t1",
				OwnerActorID:     "u1",
				AgentID:          "a-codex-linux-seal",
				ScopeID:          scopeID,
				Environment:      env,
			}
		}

		var captured native.Profile
		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				captured = profile
				if profile.RetainProcessTemp != nil {
					if rel, relErr := profile.RetainProcessTemp(); relErr == nil {
						t.Cleanup(func() { _ = rel() })
					}
				}
				return nil, errors.New("captured")
			},
		}

		_, err := execInst.Start(context.Background(), makeSpec(), func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("first Executor.Start(sweep=%v) error = %v, want captured sentinel", readOnlySweep, err)
		}
		codexHome := captured.Env["CODEX_HOME"]
		if codexHome == "" {
			t.Fatal("expected CODEX_HOME to be set")
		}
		configToml := filepath.Join(codexHome, "config.toml")
		if _, statErr := os.Stat(configToml); statErr != nil {
			t.Fatalf("expected PrepareCodexHome to publish %q: %v", configToml, statErr)
		}
		// Materialize all four managed Codex asset entries so the second
		// Executor.Start builds the production policy with every candidate present.
		for _, dir := range []string{filepath.Join(codexHome, "rules"), filepath.Join(codexHome, ".linger-config")} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(codexHome, "hooks.json"), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		_, err = execInst.Start(context.Background(), makeSpec(), func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("second Executor.Start(sweep=%v) error = %v, want captured sentinel", readOnlySweep, err)
		}
		if captured.SandboxPolicy == nil {
			t.Fatal("expected non-nil SandboxPolicy")
		}
		if !slices.Contains(captured.SandboxPolicy.DeniedPaths, hostCodexDir) {
			t.Fatalf("SandboxPolicy.DeniedPaths missing host .codex %q: %v", hostCodexDir, captured.SandboxPolicy.DeniedPaths)
		}
		if readOnlySweep {
			if !slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, codexHome) {
				t.Fatalf("readOnlySweep ReadOnlyPaths missing CODEX_HOME %q: %v", codexHome, captured.SandboxPolicy.ReadOnlyPaths)
			}
		} else {
			for _, rel := range []string{"config.toml", "hooks.json", "rules", ".linger-config"} {
				child := filepath.Join(codexHome, rel)
				if slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, child) {
					t.Fatalf("Linux normal ReadOnlyPaths must not include %q (would strip Landlock ancestor rights): %v", child, captured.SandboxPolicy.ReadOnlyPaths)
				}
			}
		}
		return captured, workDir, codexHome, hostCodexDir, hostSecretPath, captured.Env["TMPDIR"]
	}

	runLandlockProbe := func(t *testing.T, workDir string, policy sandbox.Policy, cfg linuxCodexSealProbeConfig) {
		t.Helper()
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		policyBytes, err := json.Marshal(policy)
		if err != nil {
			t.Fatal(err)
		}
		// Allow generous budget in case host /tmp expansion traverses a busy temp dir.
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(
			ctx,
			os.Args[0],
			"-test.run=^TestCodexHomeSealLinuxProbeHelper$",
		)
		cmd.Dir = workDir
		cmd.Env = append(
			os.Environ(),
			envLinuxCodexSealProbeMode+"=landlock",
			envLinuxCodexSealProbeCfg+"="+string(cfgBytes),
			envLinuxCodexSealProbePolicy+"="+string(policyBytes),
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Landlock sandbox probe failed (readOnlySweep=%v): %v\noutput:\n%s", cfg.ReadOnlySweep, err, out)
		}
	}

	t.Run("normal_mode_preserves_codex_home_writes_and_denies_host_codex", func(t *testing.T) {
		prof, workDir, codexHome, hostCodexDir, hostSecretPath, opTemp := captureCodexLinuxProfile(t, "s-codex-linux-normal", false)
		configToml := filepath.Join(codexHome, "config.toml")
		rawCfg, err := os.ReadFile(configToml)
		if err != nil {
			t.Fatal(err)
		}
		runLandlockProbe(t, workDir, *prof.SandboxPolicy, linuxCodexSealProbeConfig{
			CodexHome:      codexHome,
			ConfigTomlPath: configToml,
			HostCodexDir:   hostCodexDir,
			HostSecretPath: hostSecretPath,
			OpTemp:         opTemp,
			ReadOnlySweep:  false,
			ExpectedConfig: string(rawCfg),
		})
		for _, wantPath := range []string{
			filepath.Join(codexHome, "codex.spawns"),
			filepath.Join(codexHome, "fixture-thread.json"),
			filepath.Join(codexHome, "marker.final"),
			filepath.Join(codexHome, "sessions", "rollout.jsonl"),
		} {
			if _, statErr := os.Stat(wantPath); statErr != nil {
				t.Fatalf("expected Codex home artifact %q to exist after Landlock probe: %v", wantPath, statErr)
			}
		}
		if _, statErr := os.Stat(filepath.Join(hostCodexDir, "escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("host ~/.codex escape file should not exist, stat err = %v", statErr)
		}
	})

	t.Run("read_only_sweep_denies_codex_home_writes_and_host_codex", func(t *testing.T) {
		prof, workDir, codexHome, hostCodexDir, hostSecretPath, opTemp := captureCodexLinuxProfile(t, "s-codex-linux-sweep", true)
		configToml := filepath.Join(codexHome, "config.toml")
		rawCfg, err := os.ReadFile(configToml)
		if err != nil {
			t.Fatal(err)
		}
		runLandlockProbe(t, workDir, *prof.SandboxPolicy, linuxCodexSealProbeConfig{
			CodexHome:      codexHome,
			ConfigTomlPath: configToml,
			HostCodexDir:   hostCodexDir,
			HostSecretPath: hostSecretPath,
			OpTemp:         opTemp,
			ReadOnlySweep:  true,
			ExpectedConfig: string(rawCfg),
		})
		if _, statErr := os.Stat(filepath.Join(codexHome, "sweep-escape.txt")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("readOnlySweep must not create files in CODEX_HOME, stat err = %v", statErr)
		}
		if _, statErr := os.Stat(filepath.Join(opTemp, "sweep-temp-ok.txt")); statErr != nil {
			t.Fatalf("expected OperationTemp write to succeed in readOnlySweep: %v", statErr)
		}
	})
}

// TestCodexHomeSealLinuxProbeHelper is invoked as a subprocess by
// TestCodexHomeSealLinuxLandlockPositiveAndNegativeControls to run filesystem
// assertions inside an active Linux Landlock domain.
func TestCodexHomeSealLinuxProbeHelper(t *testing.T) {
	if os.Getenv(envLinuxCodexSealProbeMode) == "" {
		return
	}
	var cfg linuxCodexSealProbeConfig
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxCodexSealProbeCfg)), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe config: %v\n", err)
		os.Exit(2)
	}
	var policy sandbox.Policy
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxCodexSealProbePolicy)), &policy); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal sandbox policy: %v\n", err)
		os.Exit(2)
	}
	runtime.LockOSThread()
	if err := sandbox.ApplyCurrentProcess(policy); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox.ApplyCurrentProcess: %v\n", err)
		os.Exit(1)
	}
	if err := runLinuxCodexHomeProbe(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "codex landlock probe failed (sweep=%v): %v\n", cfg.ReadOnlySweep, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func assertEACCES(op string, err error) error {
	if err == nil {
		return fmt.Errorf("%s unexpectedly succeeded under Landlock", op)
	}
	if !errors.Is(err, syscall.EACCES) && !errors.Is(err, os.ErrPermission) {
		return fmt.Errorf("%s returned %w, want EACCES/permission denied", op, err)
	}
	return nil
}

func runLinuxCodexHomeProbe(cfg linuxCodexSealProbeConfig) error {
	// Negative Control 1: host ~/.codex must be completely denied (EACCES)
	// in both normal and read_only_sweep modes.
	if _, err := os.ReadFile(cfg.HostSecretPath); err != nil {
		if checkErr := assertEACCES("read host ~/.codex secret", err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("read host ~/.codex secret %q unexpectedly succeeded", cfg.HostSecretPath)
	}
	if _, err := os.ReadDir(cfg.HostCodexDir); err != nil {
		if checkErr := assertEACCES("readdir host ~/.codex", err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("readdir host ~/.codex %q unexpectedly succeeded", cfg.HostCodexDir)
	}
	if err := os.WriteFile(filepath.Join(cfg.HostCodexDir, "escape.txt"), []byte("x"), 0o600); err != nil {
		if checkErr := assertEACCES("write host ~/.codex", err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("write host ~/.codex unexpectedly succeeded")
	}

	// config.toml inside isolated CODEX_HOME must remain readable in both modes.
	gotCfg, err := os.ReadFile(cfg.ConfigTomlPath)
	if err != nil {
		return fmt.Errorf("read CODEX_HOME config.toml: %w", err)
	}
	if string(gotCfg) != cfg.ExpectedConfig {
		return fmt.Errorf("config.toml content = %q, want %q", string(gotCfg), cfg.ExpectedConfig)
	}

	if cfg.ReadOnlySweep {
		// Negative Control 2: readOnlySweep must deny creating or modifying
		// files inside CODEX_HOME (EACCES) while keeping OperationTemp writable.
		if err := assertEACCES(
			"create file in CODEX_HOME during readOnlySweep",
			os.WriteFile(filepath.Join(cfg.CodexHome, "sweep-escape.txt"), []byte("nope"), 0o600),
		); err != nil {
			return err
		}
		if err := assertEACCES(
			"modify config.toml during readOnlySweep",
			os.WriteFile(cfg.ConfigTomlPath, []byte("tampered\n"), 0o600),
		); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(cfg.OpTemp, "sweep-temp-ok.txt"), []byte("ok\n"), 0o600); err != nil {
			return fmt.Errorf("write OperationTemp during readOnlySweep: %w", err)
		}
		return nil
	}

	// Positive (!readOnlySweep): os.ReadDir, sibling file creation, nested
	// directory creation, and atomic rename inside CODEX_HOME must all succeed.
	entries, err := os.ReadDir(cfg.CodexHome)
	if err != nil {
		return fmt.Errorf("os.ReadDir(%q): %w", cfg.CodexHome, err)
	}
	foundConfig := false
	for _, entry := range entries {
		if entry.Name() == "config.toml" {
			foundConfig = true
			break
		}
	}
	if !foundConfig {
		return fmt.Errorf("os.ReadDir(%q) did not list config.toml", cfg.CodexHome)
	}
	if err := os.WriteFile(filepath.Join(cfg.CodexHome, "codex.spawns"), []byte("spawn\n"), 0o600); err != nil {
		return fmt.Errorf("create codex.spawns: %w", err)
	}
	if err := os.WriteFile(filepath.Join(cfg.CodexHome, "fixture-thread.json"), []byte(`{"threads":["thread-created"]}`), 0o600); err != nil {
		return fmt.Errorf("create fixture-thread.json: %w", err)
	}
	tmpPath := filepath.Join(cfg.CodexHome, "marker.tmp")
	finalPath := filepath.Join(cfg.CodexHome, "marker.final")
	if err := os.WriteFile(tmpPath, []byte("atomic\n"), 0o600); err != nil {
		return fmt.Errorf("create %q: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		return fmt.Errorf("rename %q -> %q: %w", tmpPath, finalPath, err)
	}
	sessionsDir := filepath.Join(cfg.CodexHome, "sessions")
	if err := os.MkdirAll(sessionsDir, 0o700); err != nil {
		return fmt.Errorf("mkdir %q: %w", sessionsDir, err)
	}
	if err := os.WriteFile(filepath.Join(sessionsDir, "rollout.jsonl"), []byte("{\"turn\":1}\n"), 0o600); err != nil {
		return fmt.Errorf("create rollout.jsonl: %w", err)
	}
	return nil
}
