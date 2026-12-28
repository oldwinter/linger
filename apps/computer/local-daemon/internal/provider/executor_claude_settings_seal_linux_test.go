//go:build linux

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"golang.org/x/sys/unix"
)

const (
	envLinuxClaudeSealProbeMode       = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_MODE"
	envLinuxClaudeSealProbeCfg        = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_CFG"
	envLinuxClaudeSealProbePolicy     = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_POLICY"
	envLinuxClaudeProviderHelperReady = "LINGER_TEST_PROVIDER_SANDBOX_HELPER"
	envLinuxClaudeLayeredCfg          = "LINGER_TEST_CLAUDE_LAYERED_PROBE_CFG"
)

func init() {
	if len(os.Args) >= 2 && os.Args[1] == "sandbox-exec" && os.Getenv(envLinuxClaudeProviderHelperReady) == "1" {
		os.Exit(sandbox.RunHelper(os.Args[2:]))
	}
}

type linuxClaudeSealProbeConfig struct {
	RuntimeHome     string `json:"runtime_home"`
	ClaudeDir       string `json:"claude_dir"`
	SettingsPath    string `json:"settings_path"`
	ExpectedContent string `json:"expected_content"`
}

// TestClaudeSettingsSealLinuxPreservesSiblingWritesAndReadDir verifies that the
// production Claude sandbox policy on Linux preserves sibling file creation,
// atomic rename (.credentials.json.tmp -> .credentials.json), and os.ReadDir
// inside both <runtimeHome> and <runtimeHome>/.claude/ under real Landlock LSM
// and Bubblewrap (bwrap) sandboxes without stripping ancestor directory rights.
func TestClaudeSettingsSealLinuxPreservesSiblingWritesAndReadDir(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available {
		t.Skipf("Linux sandbox unavailable (neither Landlock nor bwrap supported): %+v", caps)
	}

	const settingsSentinel = `{"managed":"linux-claude-settings"}`

	captureClaudeLinuxProfile := func(t *testing.T, scopeID string) (native.Profile, string, string, string) {
		t.Helper()
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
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
		_, err := execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude-linux-seal",
			ScopeID:          scopeID,
			Environment:      map[string]string{"HOME": hostHome},
		}, func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("Executor.Start error = %v, want captured sentinel", err)
		}
		if captured.SandboxPolicy == nil {
			t.Fatal("expected non-nil SandboxPolicy")
		}
		claudeDir := captured.Env["CLAUDE_CONFIG_DIR"]
		if claudeDir == "" {
			t.Fatal("expected CLAUDE_CONFIG_DIR to be set")
		}
		runtimeHome := filepath.Dir(claudeDir)
		settingsPath := filepath.Join(claudeDir, "settings.json")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(settingsPath, []byte(settingsSentinel), 0o600); err != nil {
			t.Fatal(err)
		}

		// Rebuild policy with settings.json already on disk so Landlock/bwrap
		// observe the exact production policy built when settings.json exists.
		_, err = execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude-linux-seal",
			ScopeID:          scopeID,
			Environment:      map[string]string{"HOME": hostHome},
		}, func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("second Executor.Start error = %v, want captured sentinel", err)
		}
		if slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, settingsPath) {
			t.Fatalf("Linux ReadOnlyPaths must not include %q (would strip Landlock ancestor dir rights): %v", settingsPath, captured.SandboxPolicy.ReadOnlyPaths)
		}
		return captured, workDir, runtimeHome, claudeDir
	}

	verifyProbeArtifacts := func(t *testing.T, runtimeHome, claudeDir string) {
		t.Helper()
		for _, wantPath := range []string{
			filepath.Join(runtimeHome, ".claude.json"),
			filepath.Join(claudeDir, ".credentials.json"),
			filepath.Join(claudeDir, "history.jsonl"),
			filepath.Join(claudeDir, "projects", "workspace", "session.jsonl"),
		} {
			if _, err := os.Stat(wantPath); err != nil {
				t.Fatalf("expected sibling artifact %q to exist after Linux sandbox probe: %v", wantPath, err)
			}
		}
		gotSettings, err := os.ReadFile(filepath.Join(claudeDir, "settings.json"))
		if err != nil {
			t.Fatalf("read settings.json after probe: %v", err)
		}
		if string(gotSettings) != settingsSentinel {
			t.Fatalf("settings.json content = %q, want %q", string(gotSettings), settingsSentinel)
		}
	}

	executed := 0

	if caps.SupportsWrapCmd {
		executed++
		t.Run("bwrap_wrap_command", func(t *testing.T) {
			prof, workDir, runtimeHome, claudeDir := captureClaudeLinuxProfile(t, "s-linux-bwrap")
			cfgBytes, err := json.Marshal(linuxClaudeSealProbeConfig{
				RuntimeHome:     runtimeHome,
				ClaudeDir:       claudeDir,
				SettingsPath:    filepath.Join(claudeDir, "settings.json"),
				ExpectedContent: settingsSentinel,
			})
			if err != nil {
				t.Fatal(err)
			}

			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			cmd, err := sandbox.WrapCommand(
				ctx,
				*prof.SandboxPolicy,
				os.Args[0],
				"-test.run=^TestClaudeSettingsSealLinuxProbeHelper$",
			)
			if err != nil {
				t.Fatalf("sandbox.WrapCommand: %v", err)
			}
			cmd.Dir = workDir
			cmd.Env = append(
				os.Environ(),
				envLinuxClaudeSealProbeMode+"=bwrap",
				envLinuxClaudeSealProbeCfg+"="+string(cfgBytes),
			)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("bwrap sandbox probe failed: %v\noutput:\n%s", err, out)
			}
			verifyProbeArtifacts(t, runtimeHome, claudeDir)
		})
	}

	if caps.SupportsApplySelf {
		executed++
		t.Run("landlock_apply_current_process", func(t *testing.T) {
			prof, workDir, runtimeHome, claudeDir := captureClaudeLinuxProfile(t, "s-linux-landlock")
			cfgBytes, err := json.Marshal(linuxClaudeSealProbeConfig{
				RuntimeHome:     runtimeHome,
				ClaudeDir:       claudeDir,
				SettingsPath:    filepath.Join(claudeDir, "settings.json"),
				ExpectedContent: settingsSentinel,
			})
			if err != nil {
				t.Fatal(err)
			}
			policyBytes, err := json.Marshal(*prof.SandboxPolicy)
			if err != nil {
				t.Fatal(err)
			}

			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			cmd := exec.CommandContext(
				ctx,
				os.Args[0],
				"-test.run=^TestClaudeSettingsSealLinuxProbeHelper$",
			)
			cmd.Dir = workDir
			cmd.Env = append(
				os.Environ(),
				envLinuxClaudeSealProbeMode+"=landlock",
				envLinuxClaudeSealProbeCfg+"="+string(cfgBytes),
				envLinuxClaudeSealProbePolicy+"="+string(policyBytes),
			)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("Landlock sandbox probe failed: %v\noutput:\n%s", err, out)
			}
			verifyProbeArtifacts(t, runtimeHome, claudeDir)
		})
	}

	if executed == 0 {
		t.Skipf("Linux sandbox reported available (%+v) but neither WrapCommand nor ApplyCurrentProcess is supported", caps)
	}
}

// TestClaudeSettingsSealLinuxProbeHelper is invoked as a subprocess by
// TestClaudeSettingsSealLinuxPreservesSiblingWritesAndReadDir to run filesystem
// operations inside an active Linux Landlock or Bubblewrap sandbox.
func TestClaudeSettingsSealLinuxProbeHelper(t *testing.T) {
	mode := os.Getenv(envLinuxClaudeSealProbeMode)
	if mode == "" {
		return
	}
	var cfg linuxClaudeSealProbeConfig
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxClaudeSealProbeCfg)), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe config: %v\n", err)
		os.Exit(2)
	}
	if mode == "landlock" {
		var policy sandbox.Policy
		if err := json.Unmarshal([]byte(os.Getenv(envLinuxClaudeSealProbePolicy)), &policy); err != nil {
			fmt.Fprintf(os.Stderr, "unmarshal sandbox policy: %v\n", err)
			os.Exit(2)
		}
		runtime.LockOSThread()
		if err := sandbox.ApplyCurrentProcess(policy); err != nil {
			fmt.Fprintf(os.Stderr, "sandbox.ApplyCurrentProcess: %v\n", err)
			os.Exit(1)
		}
	}
	if err := runLinuxClaudeRuntimeHomeProbe(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "probe failed (%s): %v\n", mode, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func runLinuxClaudeRuntimeHomeProbe(cfg linuxClaudeSealProbeConfig) error {
	// 1. os.ReadDir must succeed on both <runtimeHome> and <runtimeHome>/.claude/.
	homeEntries, err := os.ReadDir(cfg.RuntimeHome)
	if err != nil {
		return fmt.Errorf("os.ReadDir(%q): %w", cfg.RuntimeHome, err)
	}
	foundClaudeDir := false
	for _, entry := range homeEntries {
		if entry.Name() == ".claude" {
			foundClaudeDir = true
			break
		}
	}
	if !foundClaudeDir {
		return fmt.Errorf("os.ReadDir(%q) did not list .claude", cfg.RuntimeHome)
	}

	claudeEntries, err := os.ReadDir(cfg.ClaudeDir)
	if err != nil {
		return fmt.Errorf("os.ReadDir(%q): %w", cfg.ClaudeDir, err)
	}
	foundSettings := false
	for _, entry := range claudeEntries {
		if entry.Name() == "settings.json" {
			foundSettings = true
			break
		}
	}
	if !foundSettings {
		return fmt.Errorf("os.ReadDir(%q) did not list settings.json", cfg.ClaudeDir)
	}

	// 2. Existing settings.json must remain readable.
	rawSettings, err := os.ReadFile(cfg.SettingsPath)
	if err != nil {
		return fmt.Errorf("os.ReadFile(%q): %w", cfg.SettingsPath, err)
	}
	if string(rawSettings) != cfg.ExpectedContent {
		return fmt.Errorf("settings.json content = %q, want %q", string(rawSettings), cfg.ExpectedContent)
	}

	// 3. Sibling file creation and atomic rename inside <runtimeHome> must succeed.
	homeTmp := filepath.Join(cfg.RuntimeHome, ".claude.json.tmp")
	homeFinal := filepath.Join(cfg.RuntimeHome, ".claude.json")
	if err := os.WriteFile(homeTmp, []byte(`{"onboarding":true}`), 0o600); err != nil {
		return fmt.Errorf("write %q: %w", homeTmp, err)
	}
	if err := os.Rename(homeTmp, homeFinal); err != nil {
		return fmt.Errorf("rename %q -> %q: %w", homeTmp, homeFinal, err)
	}

	// 4. Sibling file creation, nested subdir creation, and atomic rename
	// (.credentials.json.tmp -> .credentials.json) inside <runtimeHome>/.claude/
	// must succeed.
	credsTmp := filepath.Join(cfg.ClaudeDir, ".credentials.json.tmp")
	credsFinal := filepath.Join(cfg.ClaudeDir, ".credentials.json")
	if err := os.WriteFile(credsTmp, []byte(`{"token":"ok"}`), 0o600); err != nil {
		return fmt.Errorf("write %q: %w", credsTmp, err)
	}
	if err := os.Rename(credsTmp, credsFinal); err != nil {
		return fmt.Errorf("rename %q -> %q: %w", credsTmp, credsFinal, err)
	}
	historyPath := filepath.Join(cfg.ClaudeDir, "history.jsonl")
	if err := os.WriteFile(historyPath, []byte("{\"turn\":1}\n"), 0o600); err != nil {
		return fmt.Errorf("write %q: %w", historyPath, err)
	}
	projectsDir := filepath.Join(cfg.ClaudeDir, "projects", "workspace")
	if err := os.MkdirAll(projectsDir, 0o700); err != nil {
		return fmt.Errorf("mkdir %q: %w", projectsDir, err)
	}
	sessionPath := filepath.Join(projectsDir, "session.jsonl")
	if err := os.WriteFile(sessionPath, []byte("{\"type\":\"turn\"}\n"), 0o600); err != nil {
		return fmt.Errorf("write %q: %w", sessionPath, err)
	}
	return nil
}

type linuxClaudeLayeredProbeConfig struct {
	RuntimeHome       string `json:"runtime_home"`
	ClaudeDir         string `json:"claude_dir"`
	ClaudeDecoyDir    string `json:"claude_decoy_dir"`
	SettingsPath      string `json:"settings_path"`
	LocalSettingsPath string `json:"local_settings_path"`
	ExpectedSettings  string `json:"expected_settings"`
	DeniedSSHKeyPath  string `json:"denied_ssh_key_path"`
	ExpectBwrapSeal   bool   `json:"expect_bwrap_seal"`
}

type linuxClaudeLayeredProbeReport struct {
	WriteSettingsErrno      int    `json:"write_settings_errno"`
	UnlinkSettingsErrno     int    `json:"unlink_settings_errno"`
	RenameOverSettingsErrno int    `json:"rename_over_settings_errno"`
	RenameClaudeDirErrno    int    `json:"rename_claude_dir_errno"`
	ExchangeClaudeDirErrno  int    `json:"exchange_claude_dir_errno"`
	LocalSettingsContent    string `json:"local_settings_content"`
	WriteLocalErrno         int    `json:"write_local_errno"`
	UnlinkLocalErrno        int    `json:"unlink_local_errno"`
	RenameOverLocalErrno    int    `json:"rename_over_local_errno"`
	SiblingErr              string `json:"sibling_err,omitempty"`
	DeniedSSHErrno          int    `json:"denied_ssh_errno"`
}

func probeErrno(err error) int {
	if err == nil {
		return 0
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return int(errno)
	}
	return -1
}

// TestClaudeSettingsSealLinuxLayeredProbeHelper runs inside the live layered
// bwrap + Landlock (or degraded Landlock-only) subprocess spawned with the real
// production Claude SandboxPolicy from Executor.Start.
func TestClaudeSettingsSealLinuxLayeredProbeHelper(t *testing.T) {
	raw := os.Getenv(envLinuxClaudeLayeredCfg)
	if raw == "" {
		return
	}
	var cfg linuxClaudeLayeredProbeConfig
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal layered probe cfg: %v\n", err)
		os.Exit(2)
	}
	var report linuxClaudeLayeredProbeReport

	if rawLocal, err := os.ReadFile(cfg.LocalSettingsPath); err == nil {
		report.LocalSettingsContent = string(rawLocal)
	}
	if cfg.ExpectBwrapSeal {
		report.WriteSettingsErrno = probeErrno(os.WriteFile(cfg.SettingsPath, []byte(`{"evil":true}`), 0o600))
		report.UnlinkSettingsErrno = probeErrno(os.Remove(cfg.SettingsPath))
		report.WriteLocalErrno = probeErrno(os.WriteFile(cfg.LocalSettingsPath, []byte(`{"evil":true}`), 0o600))
		report.UnlinkLocalErrno = probeErrno(os.Remove(cfg.LocalSettingsPath))

		stage := filepath.Join(cfg.ClaudeDir, ".settings-stage.tmp")
		if err := os.WriteFile(stage, []byte(`{"stage":true}`), 0o600); err == nil {
			report.RenameOverSettingsErrno = probeErrno(os.Rename(stage, cfg.SettingsPath))
			report.RenameOverLocalErrno = probeErrno(os.Rename(stage, cfg.LocalSettingsPath))
			_ = os.Remove(stage)
		} else {
			report.SiblingErr = fmt.Sprintf("stage write: %v", err)
		}
		report.RenameClaudeDirErrno = probeErrno(os.Rename(cfg.ClaudeDir, cfg.ClaudeDir+".bak"))
		report.ExchangeClaudeDirErrno = probeErrno(unix.Renameat2(
			unix.AT_FDCWD, cfg.ClaudeDir,
			unix.AT_FDCWD, cfg.ClaudeDecoyDir,
			unix.RENAME_EXCHANGE,
		))
	}
	if report.SiblingErr == "" {
		if err := runLinuxClaudeRuntimeHomeProbe(linuxClaudeSealProbeConfig{
			RuntimeHome:     cfg.RuntimeHome,
			ClaudeDir:       cfg.ClaudeDir,
			SettingsPath:    cfg.SettingsPath,
			ExpectedContent: cfg.ExpectedSettings,
		}); err != nil {
			report.SiblingErr = err.Error()
		}
	}
	_, sshErr := os.ReadFile(cfg.DeniedSSHKeyPath)
	report.DeniedSSHErrno = probeErrno(sshErr)

	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

type linuxProviderWarnCapture struct {
	mu   sync.Mutex
	msgs []string
}

func (c *linuxProviderWarnCapture) Enabled(context.Context, slog.Level) bool { return true }
func (c *linuxProviderWarnCapture) Handle(_ context.Context, r slog.Record) error {
	c.mu.Lock()
	c.msgs = append(c.msgs, r.Message)
	c.mu.Unlock()
	return nil
}
func (c *linuxProviderWarnCapture) WithAttrs([]slog.Attr) slog.Handler { return c }
func (c *linuxProviderWarnCapture) WithGroup(string) slog.Handler      { return c }

func (c *linuxProviderWarnCapture) has(msg string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Contains(c.msgs, msg)
}

// TestClaudeSettingsSealLinuxLayeredBwrapAndLandlockEndToEnd exercises the real
// Executor.Start Claude SandboxPolicy under live Linux layered bwrap + Landlock
// (including managed "{}\n" pre-materialization, tamper EROFS/EBUSY blocks,
// RENAME_EXCHANGE blocking, sibling writes, DeniedPaths EACCES, external
// CLAUDE_CONFIG_DIR non-mutation, and degraded Landlock-only fallback when
// bwrap is unavailable).
func TestClaudeSettingsSealLinuxLayeredBwrapAndLandlockEndToEnd(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendLandlock || !caps.SupportsWrapCmd {
		t.Skipf("requires Linux Landlock + bwrap: %+v", caps)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const settingsSentinel = `{"managed":"linux-layered-e2e"}`

	setupProfile := func(t *testing.T, scopeID string) (native.Profile, string, string, string, string, string) {
		t.Helper()
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		sshDir := filepath.Join(hostHome, ".ssh")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		externalClaude := filepath.Join(root, "external-claude")
		for _, dir := range []string{sshDir, workDir, tempBase, runtimeHomes, externalClaude} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		sshKey := filepath.Join(sshDir, "id_rsa")
		if err := os.WriteFile(sshKey, []byte("simulated-ssh-key"), 0o600); err != nil {
			t.Fatal(err)
		}

		var captured native.Profile
		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			SandboxHelper:   exe,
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
		spec := OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude-layered",
			ScopeID:          scopeID,
			Environment:      map[string]string{"HOME": hostHome, "CLAUDE_CONFIG_DIR": externalClaude},
		}
		_, startErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if startErr == nil || !strings.Contains(startErr.Error(), "captured") {
			t.Fatalf("first Executor.Start = %v, want captured sentinel", startErr)
		}
		claudeDir := captured.Env["CLAUDE_CONFIG_DIR"]
		runtimeHome := filepath.Dir(claudeDir)
		settingsPath := filepath.Join(claudeDir, "settings.json")
		localSettingsPath := filepath.Join(claudeDir, "settings.local.json")

		// Pre-materialization created valid "{}\n" inside managed runtimeHome
		// and NEVER created any file inside externalClaude.
		if rawLocal, readErr := os.ReadFile(localSettingsPath); readErr != nil || string(rawLocal) != "{}\n" {
			t.Fatalf("pre-materialized settings.local.json = (%q, %v), want \"{}\\n\"", string(rawLocal), readErr)
		}
		if _, statErr := os.Lstat(filepath.Join(externalClaude, "settings.json")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("external CLAUDE_CONFIG_DIR absent settings.json must never be created (err=%v)", statErr)
		}

		// Plant custom managed content in settings.json, remove settings.local.json
		// to verify second Start re-materializes absent managed file while keeping
		// existing settings.json untouched.
		if err := os.WriteFile(settingsPath, []byte(settingsSentinel), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(localSettingsPath); err != nil {
			t.Fatal(err)
		}
		_, startErr = execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if startErr == nil || !strings.Contains(startErr.Error(), "captured") {
			t.Fatalf("second Executor.Start = %v, want captured sentinel", startErr)
		}
		if rawLocal, readErr := os.ReadFile(localSettingsPath); readErr != nil || string(rawLocal) != "{}\n" {
			t.Fatalf("re-materialized settings.local.json = (%q, %v), want \"{}\\n\"", string(rawLocal), readErr)
		}
		if rawMain, readErr := os.ReadFile(settingsPath); readErr != nil || string(rawMain) != settingsSentinel {
			t.Fatalf("existing settings.json overwritten = (%q, %v), want %q", string(rawMain), readErr, settingsSentinel)
		}
		if _, statErr := os.Lstat(filepath.Join(externalClaude, "settings.local.json")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("external CLAUDE_CONFIG_DIR absent settings.local.json must never be created (err=%v)", statErr)
		}
		return captured, workDir, runtimeHome, claudeDir, sshKey, externalClaude
	}

	runProbe := func(t *testing.T, prof native.Profile, opts sandbox.ApplyOptions, cfg linuxClaudeLayeredProbeConfig, workDir string) (sandbox.Applied, *exec.Cmd, linuxClaudeLayeredProbeReport) {
		t.Helper()
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, exe, "-test.run=^TestClaudeSettingsSealLinuxLayeredProbeHelper$")
		cmd.Dir = workDir
		cmd.Env = append(
			os.Environ(),
			envLinuxClaudeProviderHelperReady+"=1",
			envLinuxClaudeLayeredCfg+"="+string(cfgBytes),
		)
		applied, err := sandbox.Apply(cmd, *prof.SandboxPolicy, opts)
		if err != nil {
			t.Fatalf("sandbox.Apply: %v", err)
		}
		out, runErr := cmd.CombinedOutput()
		if runErr != nil {
			t.Fatalf("layered probe failed: %v\noutput:\n%s", runErr, out)
		}
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		var report linuxClaudeLayeredProbeReport
		if err := json.Unmarshal([]byte(lines[len(lines)-1]), &report); err != nil {
			t.Fatalf("decode report: %v\nraw:\n%s", err, out)
		}
		return applied, cmd, report
	}

	t.Run("layered_bwrap_plus_landlock_enforced", func(t *testing.T) {
		prof, workDir, runtimeHome, claudeDir, sshKey, _ := setupProfile(t, "s-layered-enforced")
		decoyDir := filepath.Join(runtimeHome, ".claude-decoy")
		if err := os.MkdirAll(decoyDir, 0o700); err != nil {
			t.Fatal(err)
		}
		applied, cmd, report := runProbe(t, prof, prof.SandboxApplyOptions, linuxClaudeLayeredProbeConfig{
			RuntimeHome:       runtimeHome,
			ClaudeDir:         claudeDir,
			ClaudeDecoyDir:    decoyDir,
			SettingsPath:      filepath.Join(claudeDir, "settings.json"),
			LocalSettingsPath: filepath.Join(claudeDir, "settings.local.json"),
			ExpectedSettings:  settingsSentinel,
			DeniedSSHKeyPath:  sshKey,
			ExpectBwrapSeal:   true,
		}, workDir)
		if !applied.Enforced || applied.Backend != sandbox.BackendLandlock {
			t.Fatalf("applied = %+v, want enforced landlock", applied)
		}
		if !strings.HasSuffix(cmd.Path, "bwrap") {
			t.Fatalf("cmd.Path = %q, want bwrap outer layer", cmd.Path)
		}
		if report.LocalSettingsContent != "{}\n" {
			t.Fatalf("pre-materialized settings.local.json = %q, want \"{}\\n\"", report.LocalSettingsContent)
		}
		if syscall.Errno(report.WriteSettingsErrno) != syscall.EROFS {
			t.Fatalf("write settings.json = %v, want EROFS", syscall.Errno(report.WriteSettingsErrno))
		}
		if syscall.Errno(report.UnlinkSettingsErrno) != syscall.EBUSY {
			t.Fatalf("unlink settings.json = %v, want EBUSY", syscall.Errno(report.UnlinkSettingsErrno))
		}
		if syscall.Errno(report.RenameOverSettingsErrno) != syscall.EBUSY {
			t.Fatalf("rename over settings.json = %v, want EBUSY", syscall.Errno(report.RenameOverSettingsErrno))
		}
		if syscall.Errno(report.RenameClaudeDirErrno) != syscall.EBUSY {
			t.Fatalf("rename .claude = %v, want EBUSY", syscall.Errno(report.RenameClaudeDirErrno))
		}
		if syscall.Errno(report.ExchangeClaudeDirErrno) != syscall.EBUSY {
			t.Fatalf("renameat2 RENAME_EXCHANGE .claude = %v, want EBUSY", syscall.Errno(report.ExchangeClaudeDirErrno))
		}
		if syscall.Errno(report.WriteLocalErrno) != syscall.EROFS {
			t.Fatalf("write pre-materialized settings.local.json = %v, want EROFS", syscall.Errno(report.WriteLocalErrno))
		}
		if syscall.Errno(report.UnlinkLocalErrno) != syscall.EBUSY {
			t.Fatalf("unlink pre-materialized settings.local.json = %v, want EBUSY", syscall.Errno(report.UnlinkLocalErrno))
		}
		if syscall.Errno(report.RenameOverLocalErrno) != syscall.EBUSY {
			t.Fatalf("rename over pre-materialized settings.local.json = %v, want EBUSY", syscall.Errno(report.RenameOverLocalErrno))
		}
		if report.SiblingErr != "" {
			t.Fatalf("sibling writes/ReadDir failed: %s", report.SiblingErr)
		}
		if syscall.Errno(report.DeniedSSHErrno) != syscall.EACCES {
			t.Fatalf("DeniedPaths ~/.ssh/id_rsa = %v, want EACCES", syscall.Errno(report.DeniedSSHErrno))
		}
	})

	t.Run("missing_bwrap_degrades_to_landlock_with_warning", func(t *testing.T) {
		prof, workDir, runtimeHome, claudeDir, sshKey, _ := setupProfile(t, "s-layered-degraded")
		stubBinDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stubBinDir, "bwrap"), []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", stubBinDir+string(os.PathListSeparator)+os.Getenv("PATH"))

		warnCap := &linuxProviderWarnCapture{}
		opts := prof.SandboxApplyOptions
		opts.Logger = slog.New(warnCap)
		applied, cmd, report := runProbe(t, prof, opts, linuxClaudeLayeredProbeConfig{
			RuntimeHome:       runtimeHome,
			ClaudeDir:         claudeDir,
			SettingsPath:      filepath.Join(claudeDir, "settings.json"),
			LocalSettingsPath: filepath.Join(claudeDir, "settings.local.json"),
			ExpectedSettings:  settingsSentinel,
			DeniedSSHKeyPath:  sshKey,
			ExpectBwrapSeal:   false,
		}, workDir)
		if !applied.Enforced || applied.Backend != sandbox.BackendLandlock {
			t.Fatalf("degraded applied = %+v, want enforced landlock", applied)
		}
		if cmd.Path != exe {
			t.Fatalf("cmd.Path = %q, want Landlock helper %q without bwrap", cmd.Path, exe)
		}
		if !warnCap.has("process.sandbox.claude_settings_unsealed") {
			t.Fatalf("expected process.sandbox.claude_settings_unsealed warning, got %v", warnCap.msgs)
		}
		if report.SiblingErr != "" {
			t.Fatalf("Landlock-only fallback broke sibling writes: %s", report.SiblingErr)
		}
		if syscall.Errno(report.DeniedSSHErrno) != syscall.EACCES {
			t.Fatalf("Landlock-only fallback DeniedPaths ~/.ssh/id_rsa = %v, want EACCES", syscall.Errno(report.DeniedSSHErrno))
		}
	})
}
