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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	envLinuxClaudeSealProbeMode   = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_MODE"
	envLinuxClaudeSealProbeCfg    = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_CFG"
	envLinuxClaudeSealProbePolicy = "LINGER_TEST_CLAUDE_SEAL_LINUX_PROBE_POLICY"
)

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
