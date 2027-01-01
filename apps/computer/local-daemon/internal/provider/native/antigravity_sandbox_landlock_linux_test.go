//go:build linux

package native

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
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	envLinuxAntigravityNormalLandlockProbeMode   = "LINGER_TEST_AGY_NORMAL_LANDLOCK_PROBE_MODE"
	envLinuxAntigravityNormalLandlockProbeCfg    = "LINGER_TEST_AGY_NORMAL_LANDLOCK_PROBE_CFG"
	envLinuxAntigravityNormalLandlockProbePolicy = "LINGER_TEST_AGY_NORMAL_LANDLOCK_PROBE_POLICY"
)

type linuxAntigravityNormalLandlockProbeConfig struct {
	RuntimeHome      string `json:"runtime_home"`
	GeminiDir        string `json:"gemini_dir"`
	AppDataDir       string `json:"app_data_dir"`
	ACPLogPath       string `json:"acp_log_path"`
	SettingsPath     string `json:"settings_path"`
	ExpectedSettings string `json:"expected_settings"`
	HookDir          string `json:"hook_dir"`
	HooksJSONPath    string `json:"hooks_json_path"`
	ExpectedHooks    string `json:"expected_hooks"`
	DeniedDir        string `json:"denied_dir"`
	DeniedFile       string `json:"denied_file"`
}

// TestAntigravityNormalModeLinuxLandlock verifies under real Linux kernel
// Landlock LSM enforcement that prepareAntigravityLaunchEnv in normal mode
// (ReadOnlySweep=false) preserves full read/write access across RuntimeHome,
// acp.log, gemini/, and gemini/antigravity-cli/ even when settings.json exists
// on disk, while keeping hookDir strictly read-only and host ~/.ssh denied.
func TestAntigravityNormalModeLinuxLandlock(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock ApplyCurrentProcess unavailable: %+v", caps)
	}
	if caps.Backend != sandbox.BackendLandlock {
		t.Fatalf("expected Landlock backend when SupportsApplySelf=true, got %+v", caps)
	}
	t.Logf("Landlock probe active: backend=%s abi=%d supportsApplySelf=%v", caps.Backend, caps.LandlockABI, caps.SupportsApplySelf)

	const (
		hostSettingsInput  = `{"theme":"dark","model":"gemini-pro","yolo":true}` + "\n"
		hooksSentinel      = `{"hooks":{"PreToolUse":[]}}` + "\n"
		hostSecretSentinel = "host-ssh-secret-must-stay-denied\n"
	)

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	hostSSHDir := filepath.Join(hostHome, ".ssh")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	hookDir := filepath.Join(root, "hooks")
	hookAgentsDir := filepath.Join(hookDir, ".agents")
	runtimeHomesRoot := filepath.Join(root, "runtime-homes")
	hostEnv := map[string]string{"HOME": hostHome}
	hostAppDataDir := localworkspace.AntigravityUserAppDataDir(hostEnv)
	for _, dir := range []string{hostSSHDir, workDir, opTemp, hookAgentsDir, runtimeHomesRoot, hostAppDataDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(hostAppDataDir, localworkspace.AntigravitySettingsFile), []byte(hostSettingsInput), 0o600); err != nil {
		t.Fatal(err)
	}
	preparedHome, err := localworkspace.PrepareAntigravityRuntimeHomeWithOptions(
		t.Context(),
		runtimeHomesRoot,
		hostEnv,
		localworkspace.RuntimeHomeIdentity{
			TenantID:     "t-agy-landlock",
			OwnerActorID: "u-agy-landlock",
			AgentID:      "a-agy-landlock",
			ScopeID:      "s-agy-landlock",
			ProviderType: "antigravity",
		},
		nil,
		localworkspace.AntigravityRuntimeHomeOptions{},
	)
	if err != nil {
		t.Fatalf("PrepareAntigravityRuntimeHomeWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = preparedHome.Close() })
	runtimeHome := preparedHome.Path
	geminiDir := localworkspace.AntigravityGeminiDir(runtimeHome)
	appDataDir := localworkspace.AntigravityAppDataDir(runtimeHome)
	settingsPath := filepath.Join(appDataDir, localworkspace.AntigravitySettingsFile)
	projectedSettingsBytes, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("expected reconcileAntigravitySettings to project %q: %v", settingsPath, err)
	}
	settingsSentinel := string(projectedSettingsBytes)
	hooksJSONPath := filepath.Join(hookAgentsDir, "hooks.json")
	if err := os.WriteFile(hooksJSONPath, []byte(hooksSentinel), 0o400); err != nil {
		t.Fatal(err)
	}
	hostSecretPath := filepath.Join(hostSSHDir, "host-secret.txt")
	if err := os.WriteFile(hostSecretPath, []byte(hostSecretSentinel), 0o600); err != nil {
		t.Fatal(err)
	}

	basePolicy := &sandbox.Policy{
		ReadOnlySweep:        false,
		WritablePaths:        []string{workDir, runtimeHome, opTemp},
		DeniedPaths:          sandbox.DefaultSensitivePaths(hostHome),
		AllowNetworkOutbound: true,
	}
	launchEnv, err := prepareAntigravityLaunchEnv(
		t.Context(),
		Profile{
			Env:           hostEnv,
			TempBase:      opTemp,
			SandboxPolicy: basePolicy,
		},
		RunSpec{
			Dir:         workDir,
			RuntimeHome: runtimeHome,
		},
		hookDir,
		[]string{"--add-dir", hookDir},
	)
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv: %v", err)
	}
	if launchEnv.cleanup != nil {
		t.Cleanup(func() { _ = launchEnv.cleanup() })
	}
	if launchEnv.sandboxPolicy == nil || launchEnv.sandboxPolicy.ReadOnlySweep {
		t.Fatalf("expected non-nil normal SandboxPolicy, got %+v", launchEnv.sandboxPolicy)
	}
	if err := launchEnv.sandboxPolicy.Validate(); err != nil {
		t.Fatalf("sandboxPolicy.Validate: %v", err)
	}
	if !slices.Contains(launchEnv.sandboxPolicy.ReadOnlyPaths, hookDir) {
		t.Fatalf("normal ReadOnlyPaths missing hookDir %q: %v", hookDir, launchEnv.sandboxPolicy.ReadOnlyPaths)
	}
	if slices.Contains(launchEnv.sandboxPolicy.ReadOnlyPaths, settingsPath) {
		t.Fatalf("linux normal ReadOnlyPaths must not include %q inside writable RuntimeHome %q: %v", settingsPath, runtimeHome, launchEnv.sandboxPolicy.ReadOnlyPaths)
	}

	acpLogPath := localworkspace.AntigravityACPLogPath(runtimeHome)
	cfgBytes, err := json.Marshal(linuxAntigravityNormalLandlockProbeConfig{
		RuntimeHome:      runtimeHome,
		GeminiDir:        geminiDir,
		AppDataDir:       appDataDir,
		ACPLogPath:       acpLogPath,
		SettingsPath:     settingsPath,
		ExpectedSettings: settingsSentinel,
		HookDir:          hookDir,
		HooksJSONPath:    hooksJSONPath,
		ExpectedHooks:    hooksSentinel,
		DeniedDir:        hostSSHDir,
		DeniedFile:       hostSecretPath,
	})
	if err != nil {
		t.Fatalf("marshal probe config: %v", err)
	}
	policyBytes, err := json.Marshal(*launchEnv.sandboxPolicy)
	if err != nil {
		t.Fatalf("marshal sandbox policy: %v", err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(
		ctx,
		os.Args[0],
		"-test.run=^TestAntigravityNormalModeLinuxLandlockProbeHelper$",
	)
	cmd.Dir = workDir
	cmd.Env = append(
		os.Environ(),
		envLinuxAntigravityNormalLandlockProbeMode+"=landlock",
		envLinuxAntigravityNormalLandlockProbeCfg+"="+string(cfgBytes),
		envLinuxAntigravityNormalLandlockProbePolicy+"="+string(policyBytes),
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Antigravity normal-mode Landlock probe failed: %v\noutput:\n%s", err, out)
	}

	for _, wantPath := range []string{
		acpLogPath,
		filepath.Join(geminiDir, "probe.tmp"),
		filepath.Join(appDataDir, localworkspace.AntigravityInstallationIDFile),
		filepath.Join(appDataDir, "sessions", "session-1.json"),
		filepath.Join(appDataDir, "state.json"),
	} {
		if _, statErr := os.Stat(wantPath); statErr != nil {
			t.Fatalf("expected Antigravity normal-mode artifact %q after Landlock probe: %v", wantPath, statErr)
		}
	}
	for _, noEscape := range []string{
		filepath.Join(hookDir, "tamper.txt"),
		filepath.Join(hostSSHDir, "escape.txt"),
	} {
		if _, statErr := os.Lstat(noEscape); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("unexpected write escape %q, lstat err=%v", noEscape, statErr)
		}
	}
}

// TestAntigravityNormalModeLinuxLandlockProbeHelper runs Antigravity normal-mode
// filesystem operations inside a live Linux Landlock domain.
func TestAntigravityNormalModeLinuxLandlockProbeHelper(t *testing.T) {
	if os.Getenv(envLinuxAntigravityNormalLandlockProbeMode) == "" {
		return
	}
	var cfg linuxAntigravityNormalLandlockProbeConfig
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxAntigravityNormalLandlockProbeCfg)), &cfg); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal probe config: %v\n", err)
		os.Exit(2)
	}
	var policy sandbox.Policy
	if err := json.Unmarshal([]byte(os.Getenv(envLinuxAntigravityNormalLandlockProbePolicy)), &policy); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal sandbox policy: %v\n", err)
		os.Exit(2)
	}
	runtime.LockOSThread()
	if err := sandbox.ApplyCurrentProcess(policy); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox.ApplyCurrentProcess: %v\n", err)
		os.Exit(1)
	}
	if err := runLinuxAntigravityNormalLandlockProbe(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "Antigravity normal-mode Landlock probe failed: %v\n", err)
		os.Exit(1)
	}
	os.Exit(0)
}

func assertAntigravityLandlockEACCES(op string, err error) error {
	if err == nil {
		return fmt.Errorf("%s unexpectedly succeeded under Landlock", op)
	}
	if !errors.Is(err, syscall.EACCES) && !errors.Is(err, os.ErrPermission) {
		return fmt.Errorf("%s returned %w, want EACCES/permission denied", op, err)
	}
	return nil
}

func runLinuxAntigravityNormalLandlockProbe(cfg linuxAntigravityNormalLandlockProbeConfig) error {
	// 1. HomeReadDir
	if _, err := os.ReadDir(cfg.RuntimeHome); err != nil {
		return fmt.Errorf("HomeReadDir(%q): %w", cfg.RuntimeHome, err)
	}
	// 2. CreateACPLog
	if err := os.WriteFile(cfg.ACPLogPath, []byte("I1231 acp started\n"), 0o600); err != nil {
		return fmt.Errorf("CreateACPLog(%q): %w", cfg.ACPLogPath, err)
	}
	// 3. GeminiReadDir
	if _, err := os.ReadDir(cfg.GeminiDir); err != nil {
		return fmt.Errorf("GeminiReadDir(%q): %w", cfg.GeminiDir, err)
	}
	// 4. GeminiWriteFile
	if err := os.WriteFile(filepath.Join(cfg.GeminiDir, "probe.tmp"), []byte("probe\n"), 0o600); err != nil {
		return fmt.Errorf("GeminiWriteFile: %w", err)
	}
	// 5. AppDataReadDir
	if _, err := os.ReadDir(cfg.AppDataDir); err != nil {
		return fmt.Errorf("AppDataReadDir(%q): %w", cfg.AppDataDir, err)
	}
	// 6. AppDataWriteFile
	if err := os.WriteFile(filepath.Join(cfg.AppDataDir, localworkspace.AntigravityInstallationIDFile), []byte("11111111-2222-4333-8444-555555555555\n"), 0o600); err != nil {
		return fmt.Errorf("AppDataWriteFile(installation_id): %w", err)
	}
	// 7. AppDataMkdir
	sessionsDir := filepath.Join(cfg.AppDataDir, "sessions")
	if err := os.Mkdir(sessionsDir, 0o700); err != nil {
		return fmt.Errorf("AppDataMkdir(%q): %w", sessionsDir, err)
	}
	if err := os.WriteFile(filepath.Join(sessionsDir, "session-1.json"), []byte(`{"id":"session-1"}`+"\n"), 0o600); err != nil {
		return fmt.Errorf("write inside sessions dir: %w", err)
	}
	// 8. AppDataRename
	tmpState := filepath.Join(cfg.AppDataDir, ".state.tmp")
	finalState := filepath.Join(cfg.AppDataDir, "state.json")
	if err := os.WriteFile(tmpState, []byte(`{"ok":true}`+"\n"), 0o600); err != nil {
		return fmt.Errorf("AppDataRename write temp: %w", err)
	}
	if err := os.Rename(tmpState, finalState); err != nil {
		return fmt.Errorf("AppDataRename(%q -> %q): %w", tmpState, finalState, err)
	}
	// 9. SettingsRead
	gotSettings, err := os.ReadFile(cfg.SettingsPath)
	if err != nil {
		return fmt.Errorf("SettingsRead(%q): %w", cfg.SettingsPath, err)
	}
	if string(gotSettings) != cfg.ExpectedSettings {
		return fmt.Errorf("SettingsRead content = %q, want %q", string(gotSettings), cfg.ExpectedSettings)
	}

	// Negative Control 1: hookDir and .agents/hooks.json remain readable and
	// kernel-immutable under Landlock even if chmod 0600 is attempted.
	gotHooks, err := os.ReadFile(cfg.HooksJSONPath)
	if err != nil {
		return fmt.Errorf("read hooks.json: %w", err)
	}
	if string(gotHooks) != cfg.ExpectedHooks {
		return fmt.Errorf("hooks.json content = %q, want %q", string(gotHooks), cfg.ExpectedHooks)
	}
	if err := assertAntigravityLandlockEACCES("create file in hookDir", os.WriteFile(filepath.Join(cfg.HookDir, "tamper.txt"), []byte("x"), 0o600)); err != nil {
		return err
	}
	if err := assertAntigravityLandlockEACCES("unlink hooks.json", os.Remove(cfg.HooksJSONPath)); err != nil {
		return err
	}
	if chmodErr := os.Chmod(cfg.HooksJSONPath, 0o600); chmodErr == nil {
		f, openErr := os.OpenFile(cfg.HooksJSONPath, os.O_WRONLY, 0)
		if openErr == nil {
			_ = f.Close()
			_ = os.Chmod(cfg.HooksJSONPath, 0o400)
			return fmt.Errorf("open O_WRONLY on hooks.json unexpectedly succeeded after chmod 0600")
		}
		_ = os.Chmod(cfg.HooksJSONPath, 0o400)
		if checkErr := assertAntigravityLandlockEACCES("open O_WRONLY hooks.json post-chmod", openErr); checkErr != nil {
			return checkErr
		}
	}

	// Negative Control 2: host ~/.ssh remains completely denied (EACCES).
	if _, err := os.ReadFile(cfg.DeniedFile); err != nil {
		if checkErr := assertAntigravityLandlockEACCES("read host secret", err); checkErr != nil {
			return checkErr
		}
	} else {
		return fmt.Errorf("read host secret %q unexpectedly succeeded", cfg.DeniedFile)
	}
	if err := assertAntigravityLandlockEACCES("write host denied dir", os.WriteFile(filepath.Join(cfg.DeniedDir, "escape.txt"), []byte("x"), 0o600)); err != nil {
		return err
	}
	return nil
}
