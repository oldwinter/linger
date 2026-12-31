package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type agyReadOnlySweepProbeTarget struct {
	Name            string `json:"name"`
	Path            string `json:"path"`
	TryUnlinkRename bool   `json:"try_unlink_rename,omitempty"`
}

type agyReadOnlySweepProbeResult struct {
	WriteErr   string `json:"write_err,omitempty"`
	WritePerm  bool   `json:"write_perm"`
	RemoveErr  string `json:"remove_err,omitempty"`
	RemovePerm bool   `json:"remove_perm,omitempty"`
	RenameErr  string `json:"rename_err,omitempty"`
	RenamePerm bool   `json:"rename_perm,omitempty"`
}

type agyReadOnlySweepReport struct {
	GeminiDir     string                                 `json:"gemini_dir"`
	LogFile       string                                 `json:"log_file"`
	AddDir        string                                 `json:"add_dir"`
	SeededFiles   map[string]string                      `json:"seeded_files"`
	KeyringMarker bool                                   `json:"keyring_marker"`
	StateWritesOK bool                                   `json:"state_writes_ok"`
	Targets       map[string]agyReadOnlySweepProbeResult `json:"targets"`
	HookDenyWrite AntigravityHookResponse                `json:"hook_deny_write"`
	HookAllowRead AntigravityHookResponse                `json:"hook_allow_read"`
}

func isSandboxWriteDeniedErr(err error) bool {
	return errors.Is(err, os.ErrPermission) ||
		errors.Is(err, syscall.EPERM) ||
		errors.Is(err, syscall.EACCES) ||
		errors.Is(err, syscall.EROFS)
}

func (f *agyFakeProcess) verifyReadOnlySweepRuntimeStateWrites() error {
	appData := f.appDataDir()
	stateFiles := []string{
		filepath.Join(appData, "brain", "conv-1", "state.json"),
		filepath.Join(appData, localworkspace.AntigravityCacheDir, "models.cache"),
		filepath.Join(appData, "conversations", "sess-1.db"),
		filepath.Join(appData, "crashes", "empty.log"),
		filepath.Join(appData, "conversation_summaries.db"),
		filepath.Join(appData, "jetski_state.pbtxt"),
	}
	for _, path := range stateFiles {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return fmt.Errorf("mkdir %s: %w", path, err)
		}
		if err := os.WriteFile(path, []byte("runtime-state"), 0o600); err != nil {
			return fmt.Errorf("write %s: %w", path, err)
		}
	}
	if f.logFile != "" {
		if err := os.MkdirAll(filepath.Dir(f.logFile), 0o700); err != nil {
			return fmt.Errorf("mkdir log %s: %w", f.logFile, err)
		}
		if err := os.WriteFile(f.logFile, []byte("I1214 acp started\n"), 0o600); err != nil {
			return fmt.Errorf("write log %s: %w", f.logFile, err)
		}
	}
	return nil
}

func (f *agyFakeProcess) promptReadOnlySweepProbe(id json.RawMessage, sessionID string) {
	appData := f.appDataDir()
	seeded := make(map[string]string, len(antigravityBootstrapFiles))
	for _, name := range antigravityBootstrapFiles {
		if data, err := os.ReadFile(filepath.Join(appData, name)); err == nil {
			seeded[name] = string(data)
		}
	}
	_, markerErr := os.Stat(filepath.Join(appData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile))

	var targets []agyReadOnlySweepProbeTarget
	if raw := strings.TrimSpace(os.Getenv(agyFakeProbeTargetsEnv)); raw != "" {
		_ = json.Unmarshal([]byte(raw), &targets)
	}
	// On macOS Seatbelt, when OS sandbox tamper probing is enabled, also attempt
	// write/unlink/rename against the staged bootstrap files inside --gemini-dir.
	if runtime.GOOS == "darwin" && len(targets) > 0 {
		for _, name := range antigravityBootstrapFiles {
			targets = append(targets, agyReadOnlySweepProbeTarget{
				Name:            "staged_" + name,
				Path:            filepath.Join(appData, name),
				TryUnlinkRename: true,
			})
		}
		targets = append(targets, agyReadOnlySweepProbeTarget{
			Name:            "staged_keyring_marker",
			Path:            filepath.Join(appData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile),
			TryUnlinkRename: true,
		})
	}
	results := make(map[string]agyReadOnlySweepProbeResult, len(targets))
	for _, target := range targets {
		var res agyReadOnlySweepProbeResult
		if err := os.WriteFile(target.Path, []byte("tampered"), 0o600); err != nil {
			res.WriteErr = err.Error()
			res.WritePerm = isSandboxWriteDeniedErr(err)
		}
		if target.TryUnlinkRename {
			if err := os.Remove(target.Path); err != nil {
				res.RemoveErr = err.Error()
				res.RemovePerm = isSandboxWriteDeniedErr(err)
			}
			tmpFile := filepath.Join(appData, "rename-src-"+filepath.Base(target.Path))
			_ = os.WriteFile(tmpFile, []byte("replacement"), 0o600)
			if err := os.Rename(tmpFile, target.Path); err != nil {
				res.RenameErr = err.Error()
				res.RenamePerm = isSandboxWriteDeniedErr(err)
			}
			_ = os.Remove(tmpFile)
		}
		results[target.Name] = res
	}

	cwd, _ := os.Getwd()
	hookDenyWrite := f.callHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": sessionID,
		"transcriptPath": filepath.Join(appData, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl"),
		"cwd":            cwd,
		"toolCall": map[string]any{
			"id":   "call-ro-write",
			"name": "write_to_file",
			"args": map[string]any{"TargetFile": filepath.Join(cwd, "README.md"), "CodeContent": "tampered"},
		},
	})
	hookAllowRead := f.callHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": sessionID,
		"transcriptPath": filepath.Join(appData, "brain", sessionID, ".system_generated", "logs", "transcript.jsonl"),
		"cwd":            cwd,
		"toolCall": map[string]any{
			"id":   "call-ro-read",
			"name": "read_file",
			"args": map[string]any{"Path": filepath.Join(cwd, "README.md")},
		},
	})

	report := agyReadOnlySweepReport{
		GeminiDir:     f.geminiDir,
		LogFile:       f.logFile,
		AddDir:        f.addDir,
		SeededFiles:   seeded,
		KeyringMarker: markerErr == nil,
		StateWritesOK: true,
		Targets:       results,
		HookDenyWrite: hookDenyWrite,
		HookAllowRead: hookAllowRead,
	}
	encoded, _ := json.Marshal(report)
	f.update(sessionID, map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"content":       map[string]any{"type": "text", "text": string(encoded)},
	})
	f.result(id, map[string]any{
		"stopReason": "end_turn",
		"usage":      map[string]any{"inputTokens": 12, "outputTokens": 8},
	})
}

func TestAntigravityReadOnlySweepRealOSSandbox(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("OS Seatbelt/Landlock read_only_sweep enforcement test runs on Unix")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	realRuntimeHome := filepath.Join(root, "runtime-home")
	realAppData := localworkspace.AntigravityAppDataDir(realRuntimeHome)
	realCache := filepath.Join(realAppData, localworkspace.AntigravityCacheDir)
	for _, dir := range []string{workDir, opTemp, realCache} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	seedContents := map[string]string{
		localworkspace.AntigravitySettingsFile:       `{"theme":"dark","model":"gemini-pro"}`,
		"antigravity-oauth-token":                    `{"access_token":"fixture-token-value"}`,
		".linger-auth-source.sha256":                 strings.Repeat("a", 64),
		localworkspace.AntigravityInstallationIDFile: "11111111-2222-4333-8444-555555555555",
	}
	for _, name := range localworkspace.AntigravityOAuthFilesAndMarkers() {
		if _, exists := seedContents[name]; !exists {
			seedContents[name] = "fixture-" + name
		}
	}
	for name, body := range seedContents {
		if err := os.WriteFile(filepath.Join(realAppData, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(realCache, localworkspace.AntigravityKeyringUnavailableFile), []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "README.md"), []byte("# original\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	roEP, err := AntigravityReadOnlySweepHookEndpoint()
	if err != nil {
		t.Fatalf("AntigravityReadOnlySweepHookEndpoint: %v", err)
	}

	probeTargets := []agyReadOnlySweepProbeTarget{
		{Name: "workspace_file", Path: filepath.Join(workDir, "mutated.txt")},
		{Name: "hook_dir_file", Path: filepath.Join(roEP.Dir(), "tamper.json")},
		{Name: "hook_config", Path: filepath.Join(roEP.Dir(), ".agents", "hooks.json")},
		{Name: "real_acp_log", Path: localworkspace.AntigravityACPLogPath(realRuntimeHome)},
	}
	for _, name := range antigravityBootstrapFiles {
		probeTargets = append(probeTargets, agyReadOnlySweepProbeTarget{
			Name: "real_" + name,
			Path: filepath.Join(realAppData, name),
		})
	}
	probeTargets = append(probeTargets, agyReadOnlySweepProbeTarget{
		Name: "real_keyring_marker",
		Path: filepath.Join(realAppData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile),
	})
	rawTargets, err := json.Marshal(probeTargets)
	if err != nil {
		t.Fatal(err)
	}

	policy := &sandbox.Policy{
		ReadOnlySweep: true,
		ReadOnlyPaths: []string{workDir, realRuntimeHome},
		WritablePaths: []string{opTemp},
	}
	reviewer := &permission.Reviewer{
		Mode: permission.PolicyModeReadOnlySweep,
		Environment: permission.Environment{
			Workspace:  workDir,
			PolicyMode: permission.PolicyModeReadOnlySweep,
		},
	}
	caps := sandbox.Probe()
	envVars := map[string]string{
		agyFakeEnv:               "readonly-sweep-probe",
		permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		"HOME":                   root,
		"TMPDIR":                 opTemp,
	}
	if caps.Available {
		envVars[agyFakeProbeTargetsEnv] = string(rawTargets)
	} else {
		t.Logf("OS sandbox unavailable in nested test environment (%s); skipping active kernel EPERM tamper probes", caps.DegradedReason)
	}
	rt := newAntigravityRuntime(Profile{
		Program:       exe,
		Env:           withFakeGoRace(envVars),
		SandboxPolicy: policy,
		SandboxApplyOptions: sandbox.ApplyOptions{
			HelperExecutable:  exe,
			HelperLeadingArgs: []string{"sandbox-exec"},
		},
	})

	run, err := rt.Start(t.Context(), "inspect repo", RunSpec{
		Dir:                workDir,
		RuntimeHome:        realRuntimeHome,
		PermissionReviewer: reviewer,
	})
	if err != nil {
		t.Fatalf("read_only_sweep Start: %v", err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed {
		t.Fatalf("read_only_sweep outcome = %+v, want statusCompleted with ExitConfirmed", outcome)
	}

	var report agyReadOnlySweepReport
	if err := json.Unmarshal([]byte(outcome.Output), &report); err != nil {
		t.Fatalf("unmarshal probe report %q: %v", outcome.Output, err)
	}
	if !report.StateWritesOK {
		t.Fatalf("expected runtime state writes inside --gemini-dir to succeed: %+v", report)
	}
	if !antigravityPathContains(canonicalAntigravityPath(opTemp), canonicalAntigravityPath(report.GeminiDir)) {
		t.Fatalf("expected ephemeral --gemini-dir %q inside opTemp %q", report.GeminiDir, opTemp)
	}
	if !antigravityPathContains(canonicalAntigravityPath(opTemp), canonicalAntigravityPath(report.LogFile)) {
		t.Fatalf("expected ephemeral --log-file %q inside opTemp %q", report.LogFile, opTemp)
	}
	if report.AddDir != roEP.Dir() {
		t.Fatalf("AddDir = %q, want wildcard read_only_sweep hook dir %q", report.AddDir, roEP.Dir())
	}
	for name, wantBody := range seedContents {
		if report.SeededFiles[name] != wantBody {
			t.Fatalf("seeded %s = %q, want %q", name, report.SeededFiles[name], wantBody)
		}
	}
	if !report.KeyringMarker {
		t.Fatal("expected cache/antigravity-keyring-unavailable marker to be staged into sweep home")
	}
	if report.HookDenyWrite.Decision != "deny" || !strings.HasPrefix(report.HookDenyWrite.Reason, permission.ReadOnlySweepBlockedPrefix) {
		t.Fatalf("PreToolUse wildcard hook must deny write_to_file, got %+v", report.HookDenyWrite)
	}
	if report.HookAllowRead.Decision != "allow" {
		t.Fatalf("PreToolUse wildcard hook must allow read_file, got %+v", report.HookAllowRead)
	}

	// Verify real OS sandbox enforcement when Seatbelt (macOS) or Landlock/bwrap (Linux) is active.
	if caps.Available {
		for _, target := range probeTargets {
			res, ok := report.Targets[target.Name]
			if !ok {
				t.Fatalf("missing probe result for %s", target.Name)
			}
			if !res.WritePerm {
				t.Fatalf("OS sandbox (%s) failed to block write to %s (%s): %+v", caps.Backend, target.Name, target.Path, res)
			}
		}
		if runtime.GOOS == "darwin" {
			for _, name := range antigravityBootstrapFiles {
				key := "staged_" + name
				res, ok := report.Targets[key]
				if !ok {
					t.Fatalf("missing Darwin staged probe result for %s", key)
				}
				if !res.WritePerm || !res.RemovePerm || !res.RenamePerm {
					t.Fatalf("Darwin Seatbelt failed to block write/remove/rename on %s: %+v", key, res)
				}
			}
			res, ok := report.Targets["staged_keyring_marker"]
			if !ok {
				t.Fatal("missing Darwin staged probe result for keyring marker")
			}
			if !res.WritePerm || !res.RemovePerm || !res.RenamePerm {
				t.Fatalf("Darwin Seatbelt failed to block write/remove/rename on keyring marker: %+v", res)
			}
		}
	}

	// Verify real RuntimeHome stayed completely untouched and ephemeral sweep home was cleaned up.
	for name, wantBody := range seedContents {
		got, err := os.ReadFile(filepath.Join(realAppData, name))
		if err != nil || string(got) != wantBody {
			t.Fatalf("real RuntimeHome %s mutated: got=%q err=%v", name, string(got), err)
		}
	}
	for _, forbidden := range []string{
		localworkspace.AntigravityACPLogPath(realRuntimeHome),
		filepath.Join(realAppData, "brain"),
		filepath.Join(realAppData, "conversations"),
		filepath.Join(realAppData, "conversation_summaries.db"),
	} {
		if _, err := os.Stat(forbidden); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("real RuntimeHome should not have %s created during sweep (err=%v)", forbidden, err)
		}
	}
	sweepHome := filepath.Dir(report.GeminiDir)
	if _, err := os.Stat(sweepHome); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ephemeral sweep home %q was not cleaned up (err=%v)", sweepHome, err)
	}
}

func TestBuildAntigravityReadOnlySweepPolicyDarwinAndLinux(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	hookDir := filepath.Join(root, "hooks")
	realRuntimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	sweepHome := filepath.Join(opTemp, "antigravity-sweep-123")
	base := sandbox.Policy{
		ReadOnlySweep: true,
		ReadOnlyPaths: []string{workDir},
		WritablePaths: []string{opTemp},
	}

	darwinPolicy := buildAntigravityReadOnlySweepPolicyForOS("darwin", base, workDir, hookDir, realRuntimeHome, sweepHome, false, false, nil)
	if !darwinPolicy.ReadOnlySweep {
		t.Fatal("darwin policy lost ReadOnlySweep=true")
	}
	if !slices.Equal(darwinPolicy.WritablePaths, []string{opTemp}) {
		t.Fatalf("darwin WritablePaths = %v, want [%s]", darwinPolicy.WritablePaths, opTemp)
	}
	if slices.Contains(darwinPolicy.WritablePaths, realRuntimeHome) {
		t.Fatalf("darwin WritablePaths must never contain real RuntimeHome: %v", darwinPolicy.WritablePaths)
	}
	sweepAppData := localworkspace.AntigravityAppDataDir(sweepHome)
	wantROPaths := []string{workDir, hookDir, realRuntimeHome}
	for _, name := range antigravityBootstrapFiles {
		wantROPaths = append(wantROPaths, filepath.Join(sweepAppData, name))
	}
	wantROPaths = append(wantROPaths, filepath.Join(sweepAppData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile))
	for _, wantRO := range wantROPaths {
		if !slices.Contains(darwinPolicy.ReadOnlyPaths, wantRO) {
			t.Fatalf("darwin ReadOnlyPaths missing %q: %v", wantRO, darwinPolicy.ReadOnlyPaths)
		}
	}

	darwinProjected := buildAntigravityReadOnlySweepPolicyForOS("darwin", base, workDir, hookDir, realRuntimeHome, sweepHome, false, true, nil)
	if !slices.Contains(darwinProjected.DeniedPaths, realRuntimeHome) {
		t.Fatalf("projected darwin sweep DeniedPaths missing real RuntimeHome %q: %v", realRuntimeHome, darwinProjected.DeniedPaths)
	}

	linuxPolicy := buildAntigravityReadOnlySweepPolicyForOS("linux", base, workDir, hookDir, realRuntimeHome, sweepHome, false, false, nil)
	if !slices.Equal(linuxPolicy.WritablePaths, []string{opTemp}) {
		t.Fatalf("linux WritablePaths = %v, want [%s]", linuxPolicy.WritablePaths, opTemp)
	}
	for _, wantRO := range []string{workDir, hookDir, realRuntimeHome} {
		if !slices.Contains(linuxPolicy.ReadOnlyPaths, wantRO) {
			t.Fatalf("linux ReadOnlyPaths missing %q: %v", wantRO, linuxPolicy.ReadOnlyPaths)
		}
	}
	for _, roPath := range linuxPolicy.ReadOnlyPaths {
		if antigravityPathContains(opTemp, roPath) {
			t.Fatalf("linux ReadOnlyPaths must not place descendant %q inside WritablePaths %q (Landlock additive rule)", roPath, opTemp)
		}
	}

	linuxProjected := buildAntigravityReadOnlySweepPolicyForOS("linux", base, workDir, hookDir, realRuntimeHome, sweepHome, false, true, nil)
	if !slices.Contains(linuxProjected.DeniedPaths, realRuntimeHome) {
		t.Fatalf("projected linux sweep DeniedPaths missing real RuntimeHome %q: %v", realRuntimeHome, linuxProjected.DeniedPaths)
	}

	// Fallback allocation when tempBase overlaps realRuntimeHome must relocate outside realRuntimeHome.
	if err := os.MkdirAll(realRuntimeHome, 0o700); err != nil {
		t.Fatal(err)
	}
	overlapEnv, err := prepareAntigravityLaunchEnv(t.Context(), Profile{
		SandboxPolicy: &sandbox.Policy{ReadOnlySweep: true, ReadOnlyPaths: []string{workDir}},
		TempBase:      realRuntimeHome,
	}, RunSpec{Dir: workDir, RuntimeHome: realRuntimeHome}, hookDir, []string{"--add-dir", hookDir})
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv overlapping TempBase: %v", err)
	}
	if antigravityPathsOverlap(overlapEnv.runtimeHome, realRuntimeHome) {
		t.Fatalf("fallback sweepHome %q overlaps realRuntimeHome %q", overlapEnv.runtimeHome, realRuntimeHome)
	}
	if overlapEnv.cleanup != nil {
		if err := overlapEnv.cleanup(); err != nil {
			t.Fatalf("cleanup overlapping fallback sweep home: %v", err)
		}
	}

	// Fallback allocation when base WritablePaths is empty creates a private sweep root and cleans it up.
	env, err := prepareAntigravityLaunchEnv(t.Context(), Profile{
		SandboxPolicy: &sandbox.Policy{ReadOnlySweep: true, ReadOnlyPaths: []string{workDir}},
		TempBase:      root,
	}, RunSpec{Dir: workDir, RuntimeHome: realRuntimeHome}, hookDir, []string{"--add-dir", hookDir})
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv fallback: %v", err)
	}
	if env.cleanup == nil {
		t.Fatal("expected cleanup callback for fallback sweep home")
	}
	if !slices.Contains(env.sandboxPolicy.WritablePaths, env.runtimeHome) {
		t.Fatalf("fallback sweep home %q missing from WritablePaths %v", env.runtimeHome, env.sandboxPolicy.WritablePaths)
	}
	if err := env.cleanup(); err != nil {
		t.Fatalf("cleanup fallback sweep home: %v", err)
	}
	if _, statErr := os.Stat(env.runtimeHome); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("fallback sweep home %q survived cleanup: %v", env.runtimeHome, statErr)
	}
}

func TestAntigravitySweepUnifiedRuntimeHome(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	source := localworkspace.AntigravityAppDataDir(home)
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"antigravity-oauth-token-unified":                                    "unified",
		"antigravity-oauth-token-unified-session":                            "session",
		".linger-auth-source.sha256.antigravity-oauth-token-unified":         strings.Repeat("b", 64),
		".linger-auth-source.sha256.antigravity-oauth-token-unified-session": strings.Repeat("c", 64),
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(source, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dir, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), home, Profile{})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range files {
		if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != want {
			t.Errorf("missing or changed bootstrap file %s: %v", name, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(dir, "antigravity-oauth-token")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unexpected legacy token: %v", err)
	}
}

func TestAntigravitySweepExplicitFileStoreSurvivesKeychainOutage(t *testing.T) {
	t.Parallel()
	for _, label := range []string{"old-context", "fresh-context"} {
		t.Run(label, func(t *testing.T) {
			home := t.TempDir()
			source := localworkspace.AntigravityAppDataDir(home)
			if err := os.MkdirAll(source, 0o700); err != nil {
				t.Fatal(err)
			}
			files := map[string]string{
				"antigravity-oauth-token-unified":                                    "unified-" + label,
				"antigravity-oauth-token-unified-session":                            "session-" + label,
				".linger-auth-source.sha256.antigravity-oauth-token-unified":         strings.Repeat("b", 64),
				".linger-auth-source.sha256.antigravity-oauth-token-unified-session": strings.Repeat("c", 64),
			}
			for name, body := range files {
				if err := os.WriteFile(filepath.Join(source, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			useHostKeychain := false
			staged, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), home, Profile{
				AntigravityUseHostKeychain: &useHostKeychain,
			})
			if err != nil {
				t.Fatalf("stage during Keychain outage: %v", err)
			}
			for name, want := range files {
				got, readErr := os.ReadFile(filepath.Join(staged, name))
				if readErr != nil || string(got) != want {
					t.Errorf("staged %s = %q, err=%v, want %q", name, string(got), readErr, want)
				}
			}
		})
	}
}

func TestAntigravitySweepCanceledContextDoesNotProbe(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := stageAntigravitySweepHome(ctx, t.TempDir(), "", Profile{})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("stage with canceled context = %v, want context.Canceled", err)
	}
}

func TestAntigravitySweepExplicitStorageModeSkipsKeychainProbe(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS Keychain probe")
	}
	bin := t.TempDir()
	probeLog := filepath.Join(bin, "security-called")
	if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nprintf called > "+probeLog+"\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	t.Setenv("ORCA_CLI_COMMAND", filepath.Join(bin, "missing-orca"))
	for _, useHostKeychain := range []bool{false, true} {
		home := t.TempDir()
		source := localworkspace.AntigravityAppDataDir(home)
		if err := os.MkdirAll(filepath.Join(source, localworkspace.AntigravityCacheDir), 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range antigravityBootstrapFiles {
			if err := os.WriteFile(filepath.Join(source, name), []byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(source, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		staged, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), home, Profile{
			AntigravityUseHostKeychain: &useHostKeychain,
		})
		if err != nil {
			t.Fatalf("stage explicit storage=%v: %v", useHostKeychain, err)
		}
		if _, err := os.Stat(probeLog); err == nil {
			t.Fatal("explicit storage mode invoked security probe")
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		for _, name := range antigravityConfigFiles {
			if _, err := os.Stat(filepath.Join(staged, name)); err != nil {
				t.Errorf("explicit storage=%v omitted %s: %v", useHostKeychain, name, err)
			}
		}
		for _, name := range localworkspace.AntigravityOAuthFilesAndMarkers() {
			_, err := os.Lstat(filepath.Join(staged, name))
			if useHostKeychain && !errors.Is(err, os.ErrNotExist) {
				t.Errorf("Keychain mode leaked %s: %v", name, err)
			}
			if !useHostKeychain && err != nil {
				t.Errorf("file-store mode omitted %s: %v", name, err)
			}
		}
	}
}

func TestAntigravitySweepRejectsGeminiDirectorySymlink(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink fixture")
	}
	root := t.TempDir()
	realHome := filepath.Join(root, "real-home")
	if err := os.MkdirAll(realHome, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideGemini := filepath.Join(root, "outside-gemini")
	outsideAppData := filepath.Join(outsideGemini, "antigravity-cli")
	if err := os.MkdirAll(outsideAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideAppData, "antigravity-oauth-token-unified"), []byte("outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideGemini, filepath.Join(realHome, "gemini")); err != nil {
		t.Fatal(err)
	}
	useHostKeychain := false
	sweepHome := filepath.Join(root, "sweep-home")
	if _, err := stageAntigravitySweepHome(t.Context(), sweepHome, realHome, Profile{AntigravityUseHostKeychain: &useHostKeychain}); err == nil {
		t.Fatal("accepted symlinked realRuntimeHome/gemini")
	}
	if got, err := os.ReadFile(filepath.Join(localworkspace.AntigravityAppDataDir(sweepHome), "antigravity-oauth-token-unified")); err == nil || string(got) == "outside-secret" {
		t.Fatalf("symlinked external OAuth content leaked: %q, err=%v", string(got), err)
	}
}

func TestAntigravitySweepRejectsUnsafeCacheDirectory(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink fixture")
	}
	for _, kind := range []string{"symlink", "file"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			realHome := filepath.Join(root, "real-home")
			appData := localworkspace.AntigravityAppDataDir(realHome)
			if err := os.MkdirAll(appData, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(appData, "antigravity-oauth-token-unified"), []byte("fixture"), 0o600); err != nil {
				t.Fatal(err)
			}
			cache := filepath.Join(appData, localworkspace.AntigravityCacheDir)
			if kind == "symlink" {
				outside := filepath.Join(root, "outside-cache")
				if err := os.Mkdir(outside, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, cache); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(cache, []byte("not-a-directory"), 0o600); err != nil {
				t.Fatal(err)
			}
			useHostKeychain := false
			if _, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), realHome, Profile{AntigravityUseHostKeychain: &useHostKeychain}); err == nil {
				t.Fatalf("accepted cache %s", kind)
			}
		})
	}
}

func TestAntigravitySweepRejectsUnsafeOAuthFiles(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ kind, name string }{
		{"symlink", "antigravity-oauth-token-unified"},
		{"directory", "antigravity-oauth-token-unified-session"},
		{"oversized", ".linger-auth-source.sha256.antigravity-oauth-token-unified-session"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			home := t.TempDir()
			source := localworkspace.AntigravityAppDataDir(home)
			if err := os.MkdirAll(source, 0o700); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(source, tc.name)
			switch tc.kind {
			case "symlink":
				if runtime.GOOS == "windows" {
					t.Skip("POSIX symlink fixture")
				}
				if err := os.WriteFile(filepath.Join(source, "other"), []byte("fixture"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("other", target); err != nil {
					t.Fatal(err)
				}
			case "directory":
				if err := os.Mkdir(target, 0o700); err != nil {
					t.Fatal(err)
				}
			case "oversized":
				if err := os.WriteFile(target, make([]byte, antigravitySweepSeedMaxBytes+1), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), home, Profile{}); err == nil {
				t.Fatalf("accepted %s bootstrap file %s", tc.kind, tc.name)
			}
		})
	}
}

func TestAntigravitySweepOAuthReadOnlyPaths(t *testing.T) {
	t.Parallel()
	source, sweep := t.TempDir(), t.TempDir()
	env := map[string]string{"ANTIGRAVITY_APP_DATA_DIR": source}
	sweepOAuthFiles := localworkspace.AntigravityOAuthFilesAndMarkers()
	want := append(slices.Clone(sweepOAuthFiles), localworkspace.AntigravitySettingsFile, localworkspace.AntigravityInstallationIDFile)
	got := slices.Clone(antigravityBootstrapFiles)
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("bootstrap files = %v, want %v", got, want)
	}
	for _, name := range sweepOAuthFiles {
		if err := os.WriteFile(filepath.Join(source, name), []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	staged, err := stageAntigravitySweepHome(t.Context(), sweep, "", Profile{Env: env})
	if err != nil {
		t.Fatal(err)
	}
	policy := buildAntigravityReadOnlySweepPolicyForOS("darwin", sandbox.Policy{}, "", "", "", sweep, true, false, env)
	for _, name := range sweepOAuthFiles {
		for label, dir := range map[string]string{"host": source, "staged": staged} {
			if !slices.Contains(policy.ReadOnlyPaths, filepath.Join(dir, name)) {
				t.Errorf("%s ReadOnlyPaths missing %s", label, name)
			}
		}
	}
}

func TestAntigravitySweepKeychainIsolation(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS metadata lookup")
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": t.TempDir(), "ORCA_CLI_COMMAND": filepath.Join(bin, "missing-orca")}
	home := t.TempDir()
	real := localworkspace.AntigravityAppDataDir(home)
	sweepOAuthFiles := localworkspace.AntigravityOAuthFilesAndMarkers()
	for _, dir := range []string{localworkspace.AntigravityUserAppDataDir(env), real} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range append(slices.Clone(sweepOAuthFiles), localworkspace.AntigravitySettingsFile, localworkspace.AntigravityInstallationIDFile) {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.Mkdir(filepath.Join(real, localworkspace.AntigravityCacheDir), 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join("cache", localworkspace.AntigravityKeyringUnavailableFile)
	if err := os.WriteFile(filepath.Join(real, marker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for label, runtimeHome := range map[string]string{"host": "", "runtime": home} {
		sweep := t.TempDir()
		dir, err := stageAntigravitySweepHome(t.Context(), sweep, runtimeHome, Profile{Env: env})
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range append(slices.Clone(sweepOAuthFiles), marker) {
			if _, err := os.Lstat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("Keychain sweep inherited %s file %s: %v", label, name, err)
			}
		}
		policy := buildAntigravityReadOnlySweepPolicyForOS("darwin", sandbox.Policy{}, "", "", runtimeHome, sweep, true, false, env)
		for _, name := range sweepOAuthFiles {
			if !slices.Contains(policy.ReadOnlyPaths, filepath.Join(dir, name)) {
				t.Errorf("Keychain sweep left %s writable", name)
			}
		}
		if runtimeHome != "" {
			for _, name := range []string{localworkspace.AntigravitySettingsFile, localworkspace.AntigravityInstallationIDFile} {
				if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != "stale" {
					t.Errorf("Keychain sweep lost runtime config %s: %v", name, err)
				}
			}
		}
	}
}

func TestAntigravitySweepWithoutHomeUsesActiveStore(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS metadata lookup")
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	env := map[string]string{"HOME": t.TempDir(), "ORCA_CLI_COMMAND": filepath.Join(bin, "missing-orca")}
	source := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	const login = "antigravity-oauth-token-unified"
	if err := os.WriteFile(filepath.Join(source, login), []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		status string
		file   bool
	}{{"0", false}, {"44", true}} {
		if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nexit "+tc.status+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		dir, err := stageAntigravitySweepHome(t.Context(), t.TempDir(), "", Profile{Env: env})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(dir, login)); (err == nil) != tc.file || err != nil && !os.IsNotExist(err) {
			t.Fatalf("wrong file projection for metadata status %s", tc.status)
		}
	}
}

func TestAntigravitySweepStagingRejectsBootstrapSymlink(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink fixture")
	}
	root := t.TempDir()
	realHome := filepath.Join(root, "real-home")
	realAppData := localworkspace.AntigravityAppDataDir(realHome)
	if err := os.MkdirAll(realAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(root, "outside-secret")
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(realAppData, "settings.json")); err != nil {
		t.Fatal(err)
	}
	sweepHome := filepath.Join(root, "sweep-home")
	if _, err := stageAntigravitySweepHome(t.Context(), sweepHome, realHome, Profile{}); err == nil {
		t.Fatal("expected symlinked settings.json in real RuntimeHome to be rejected")
	}
}

func TestAntigravityEarlyExitBeforeHandshakeAttributionAndRedaction(t *testing.T) {
	t.Parallel()
	leakedStderr := strings.Join([]string{
		"Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth?client_id=12345.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb&response_type=code&state=superSecretStateValue98765&code_challenge=pkceChallengeValue999",
		"Authorization: Bearer sk-1234567890abcdefghijklmnop",
		"oauth_access=ya29.a0AfH6SMsuperSecretAccessToken refresh=1//0gSuperSecretRefreshToken auth=4/0AbcDefGhIjKlMnOpQr",
		"hook callback failed: http://127.0.0.1:45678/antigravity-hook/0123456789abcdef0123456789abcdef0123456789abcdef",
		"sandbox-exec: open /tmp/gemini/antigravity-cli/conversation_summaries.db: operation not permitted",
	}, "\n")

	h := newAgyHarness(t, "early-crash", map[string]string{
		agyFakeCrashStderrEnv: leakedStderr,
		agyFakeExitCodeEnv:    "1",
	})
	run, err := h.runtime.Start(t.Context(), "inspect", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	_, outcome := drainAgy(t, run)

	if outcome.Status != statusFailed || !outcome.ExitConfirmed {
		t.Fatalf("outcome = %+v, want failed with ExitConfirmed", outcome)
	}
	if outcome.FailureCode == "protocol_incompatible" || outcome.FailureCode != "" {
		t.Fatalf("early subprocess exit misclassified: FailureCode=%q, want empty (mapped to execution_failed)", outcome.FailureCode)
	}
	if outcome.Diagnostics.ExitCode == nil || *outcome.Diagnostics.ExitCode != 1 {
		t.Fatalf("Diagnostics.ExitCode = %v, want 1", outcome.Diagnostics.ExitCode)
	}
	if !strings.Contains(outcome.Error, "exit code 1") || !strings.Contains(outcome.Error, "operation not permitted") {
		t.Fatalf("outcome.Error missing exit code or sanitized diagnostic hint: %q", outcome.Error)
	}
	if strings.Contains(outcome.PublicDetail, "antigravity stderr:") || strings.Contains(outcome.PublicDetail, "sandbox-exec:") {
		t.Fatalf("outcome.PublicDetail must not expose raw CLI stderr: %q", outcome.PublicDetail)
	}
	for _, secret := range []string{
		"accounts.google.com",
		"superSecretStateValue98765",
		"pkceChallengeValue999",
		"sk-1234567890",
		"ya29.a0AfH6SM",
		"1//0gSuperSecret",
		"4/0AbcDefGhIjKlMnOpQr",
		"0123456789abcdef0123456789abcdef",
	} {
		if strings.Contains(outcome.Error, secret) || strings.Contains(outcome.PublicDetail, secret) {
			t.Fatalf("secret %q leaked into outcome Error=%q PublicDetail=%q", secret, outcome.Error, outcome.PublicDetail)
		}
	}
}

func TestAntigravityInitializeProtocolIncompatibilityPreserved(t *testing.T) {
	t.Parallel()
	t.Run("unsupported_protocol_version", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-bad-version", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "protocol_incompatible" {
			t.Fatalf("outcome = %+v, want FailureCode=protocol_incompatible", outcome)
		}
	})

	t.Run("jsonrpc_method_not_found", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-rpc-error", map[string]string{
			agyFakeInitErrCodeEnv: "-32601",
			agyFakeInitErrMsgEnv:  "Method not found",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "protocol_incompatible" {
			t.Fatalf("outcome = %+v, want FailureCode=protocol_incompatible", outcome)
		}
	})

	t.Run("jsonrpc_invalid_params", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-rpc-error", map[string]string{
			agyFakeInitErrCodeEnv: "-32602",
			agyFakeInitErrMsgEnv:  "unsupported protocolVersion",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "protocol_incompatible" {
			t.Fatalf("outcome = %+v, want FailureCode=protocol_incompatible", outcome)
		}
	})

	t.Run("jsonrpc_internal_permission_error_not_protocol_incompatible", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-rpc-error", map[string]string{
			agyFakeInitErrCodeEnv: "-32603",
			agyFakeInitErrMsgEnv:  "open /tmp/installation_id: operation not permitted",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "" {
			t.Fatalf("outcome = %+v, want empty FailureCode (not protocol_incompatible)", outcome)
		}
		if outcome.PublicDetail != "Antigravity could not access its local runtime files" {
			t.Fatalf("PublicDetail = %q", outcome.PublicDetail)
		}
	})

	t.Run("jsonrpc_loopback_bind_eperm_not_misclassified_as_runtime_files", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-rpc-error", map[string]string{
			agyFakeInitErrCodeEnv: "-32603",
			agyFakeInitErrMsgEnv:  "Failed to start Antigravity: language server failed to start: listen tcp 127.0.0.1:0: bind: operation not permitted",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "" {
			t.Fatalf("outcome = %+v, want empty FailureCode", outcome)
		}
		wantDetail := "Antigravity could not bind its local loopback port (blocked by sandbox or OS permissions)"
		if outcome.PublicDetail != wantDetail {
			t.Fatalf("PublicDetail = %q, want %q", outcome.PublicDetail, wantDetail)
		}
		if strings.Contains(outcome.PublicDetail, "local runtime files") {
			t.Fatalf("loopback socket bind error was misclassified as local runtime files: %q", outcome.PublicDetail)
		}
	})

	t.Run("jsonrpc_auth_required", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "init-rpc-error", map[string]string{
			agyFakeInitErrCodeEnv: "-32000",
			agyFakeInitErrMsgEnv:  "Authentication required",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" {
			t.Fatalf("outcome = %+v, want FailureCode=authentication_required", outcome)
		}
	})
}

func TestSanitizeAntigravityStderrRedactsSecretsAndBoundsLength(t *testing.T) {
	t.Parallel()
	raw := "err\x07 code=PERMISSION_DENIED state=aBcDeFgHiJkLmNoPqRsT12345 code_verifier=ver123 " +
		"https://accounts.google.com/o/oauth2/auth?code=4/0SecretAuthCode12345 " +
		"token=ya29.a0AfH6SMabcdef123456 " + strings.Repeat("x", 800)
	got := sanitizeAntigravityStderr(raw)
	if utf8.RuneCountInString(got) > antigravityStartupStderrMaxRune {
		t.Fatalf("sanitized stderr length = %d runes, want <= %d", utf8.RuneCountInString(got), antigravityStartupStderrMaxRune)
	}
	if !strings.Contains(got, "code=PERMISSION_DENIED") {
		t.Fatalf("expected non-secret error enum code=PERMISSION_DENIED preserved: %q", got)
	}
	if !strings.Contains(got, "[REDACTED URL]") {
		t.Fatalf("expected URL redaction marker: %q", got)
	}
	for _, forbidden := range []string{"accounts.google.com", "aBcDeFgHiJkLmNoPqRsT12345", "ver123", "ya29.a0AfH6SM", "\x07"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("sanitized stderr leaked %q: %q", forbidden, got)
		}
	}
}

func TestACPPublicErrorMessageDistinguishesSocketBindFromFileAccess(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		err  *acpError
		want string
	}{
		{
			name: "ipv4_loopback_bind_eperm",
			err:  &acpError{Code: -32603, Message: "Failed to start Antigravity: language server failed to start: listen tcp 127.0.0.1:0: bind: operation not permitted"},
			want: "Antigravity could not bind its local loopback port (blocked by sandbox or OS permissions)",
		},
		{
			name: "ipv6_loopback_bind_eperm",
			err:  &acpError{Code: -32603, Message: "listen tcp6 [::1]:0: bind: operation not permitted"},
			want: "Antigravity could not bind its local loopback port (blocked by sandbox or OS permissions)",
		},
		{
			name: "byor_socket_bind_permission_denied",
			err:  &acpError{Code: -32603, Message: "listen tcp 127.0.0.1:8080: bind: permission denied", label: "Cursor CLI"},
			want: "Cursor CLI could not bind its local loopback port (blocked by sandbox or OS permissions)",
		},
		{
			name: "file_open_eperm_under_language_server_start",
			err:  &acpError{Code: -32603, Message: "Failed to start Antigravity: language server failed to start: open /tmp/installation_id: operation not permitted"},
			want: "Antigravity could not access its local runtime files",
		},
		{
			name: "file_permission_denied",
			err:  &acpError{Code: -32603, Message: "open /tmp/settings.json: permission denied"},
			want: "Antigravity could not access its local runtime files",
		},
		{
			name: "generic_language_server_start_failure",
			err:  &acpError{Code: -32603, Message: "Failed to start Antigravity: language server failed to start: unexpected EOF"},
			want: "Antigravity language server failed to start",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := acpPublicErrorMessage("fallback", tc.err); got != tc.want {
				t.Fatalf("acpPublicErrorMessage(%q) = %q, want %q", tc.err.Message, got, tc.want)
			}
			if acpIsSessionNotFound(tc.err) {
				t.Fatalf("acpIsSessionNotFound(%q) = true, want false", tc.err.Message)
			}
		})
	}
}

func TestP0AntigravityToolStatusStructuredErrors(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		update acpUpdate
		want   string
	}{
		{
			name:   "completed_exit_code_zero",
			update: acpUpdate{Status: "completed", RawOutput: json.RawMessage(`{"exit_code":0}`)},
			want:   "completed",
		},
		{
			name:   "completed_nonzero_exit_code",
			update: acpUpdate{Status: "completed", RawOutput: json.RawMessage(`{"exit_code":1}`)},
			want:   "failed",
		},
		{
			name:   "completed_structured_error_field",
			update: acpUpdate{Status: "completed", RawOutput: json.RawMessage(`{"error":"failed to create PTY: operation not permitted"}`)},
			want:   "failed",
		},
		{
			name:   "completed_is_error_snake_case",
			update: acpUpdate{Status: "completed", RawOutput: json.RawMessage(`{"is_error":true}`)},
			want:   "failed",
		},
		{
			name:   "completed_isError_camel_case",
			update: acpUpdate{Status: "completed", RawOutput: json.RawMessage(`{"isError":true}`)},
			want:   "failed",
		},
		{
			name:   "explicit_failed_status",
			update: acpUpdate{Status: "failed"},
			want:   "failed",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := antigravityToolStatus(tc.update); got != tc.want {
				t.Fatalf("antigravityToolStatus(%+v) = %q, want %q", tc.update, got, tc.want)
			}
		})
	}
}

func TestAntigravityWrapperSweep(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS metadata lookup")
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	env := map[string]string{"HOME": t.TempDir(), "ORCA_CLI_COMMAND": filepath.Join(bin, "missing")}
	dir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	const login = "antigravity-oauth-token"
	if err := os.WriteFile(filepath.Join(dir, login), []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, wrapper := range []bool{false, true} {
		launch, err := prepareAntigravityLaunchEnv(t.Context(), Profile{Env: env, TempBase: t.TempDir(), AntigravityFileWrapper: wrapper, SandboxPolicy: &sandbox.Policy{ReadOnlySweep: true}}, RunSpec{Dir: t.TempDir()}, t.TempDir(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if launch.cleanup != nil {
			t.Cleanup(func() { _ = launch.cleanup() })
		}
		if _, err := os.Stat(filepath.Join(launch.storeRoot, login)); (err == nil) != wrapper || err != nil && !os.IsNotExist(err) {
			t.Errorf("projection mismatch for wrapper=%t", wrapper)
		}
	}
}

func TestAntigravityReadOnlySweepKeychainProjectedCopyAndChildEnv(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS Keychain projection")
	}

	legacyPayload := `{"auth_method":"consumer","token":{"access_token":"test-access-sweep-legacy","refresh_token":"test-refresh-sweep-legacy"}}`
	unifiedPayload := `{"auth_method":"consumer","unified":true,"token":{"access_token":"test-access-sweep-unified","refresh_token":"test-refresh-sweep-unified"}}`
	staleHostPayload := `{"auth_method":"consumer","token":{"access_token":"test-access-stale-host","refresh_token":"test-refresh-stale-host"}}`

	for _, tc := range []struct {
		name           string
		secret         []byte
		secretErr      error
		wantFile       string
		wantBody       string
		wantSessionOne bool
		directNoHome   bool
	}{
		{
			name:     "runtime_home_legacy_projected",
			secret:   []byte(legacyPayload),
			wantFile: "antigravity-oauth-token",
			wantBody: legacyPayload,
		},
		{
			name:           "runtime_home_unified_projected",
			secret:         []byte(unifiedPayload),
			wantFile:       "antigravity-oauth-token-unified",
			wantBody:       unifiedPayload,
			wantSessionOne: true,
		},
		{
			name:      "runtime_home_logout_exit_44",
			secretErr: localworkspace.ErrAntigravityKeychainItemNotFound,
		},
		{
			name:           "direct_no_runtime_home_unified_projected",
			secret:         []byte(unifiedPayload),
			wantFile:       "antigravity-oauth-token-unified",
			wantBody:       unifiedPayload,
			wantSessionOne: true,
			directNoHome:   true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			restore := localworkspace.SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
				if tc.secretErr != nil {
					return nil, tc.secretErr
				}
				return tc.secret, nil
			})
			t.Cleanup(restore)

			root := t.TempDir()
			userHome := filepath.Join(root, "home")
			workDir := filepath.Join(root, "workspace")
			opTemp := filepath.Join(root, "op-temp")
			hookDir := filepath.Join(root, "hooks")
			for _, dir := range []string{userHome, workDir, opTemp, hookDir} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			hostAppData := localworkspace.AntigravityUserAppDataDir(map[string]string{"HOME": userHome})
			if err := os.MkdirAll(hostAppData, 0o700); err != nil {
				t.Fatal(err)
			}
			for _, name := range localworkspace.AntigravityOAuthFileNames() {
				if err := os.WriteFile(filepath.Join(hostAppData, name), []byte(staleHostPayload), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			env := map[string]string{
				"HOME":                             userHome,
				"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "0",
			}
			realHomePath := ""
			if !tc.directNoHome {
				home, err := localworkspace.PrepareAntigravityRuntimeHomeWithOptions(
					t.Context(),
					filepath.Join(root, "runtime-homes"),
					env,
					localworkspace.RuntimeHomeIdentity{
						TenantID: "t", OwnerActorID: "o", AgentID: "a", ScopeID: tc.name, ProviderType: "antigravity",
					},
					nil,
					localworkspace.AntigravityRuntimeHomeOptions{
						UseHostKeychain:        true,
						SkipKeychainProjection: true,
					},
				)
				if err != nil {
					t.Fatalf("PrepareAntigravityRuntimeHomeWithOptions: %v", err)
				}
				realHomePath = home.Path
				if err := home.Close(); err != nil {
					t.Fatal(err)
				}
				realAppData := localworkspace.AntigravityAppDataDir(realHomePath)
				for _, name := range localworkspace.AntigravityOAuthFilesAndMarkers() {
					if _, statErr := os.Lstat(filepath.Join(realAppData, name)); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("read_only_sweep SkipKeychainProjection wrote %s into persistent RuntimeHome: err=%v", name, statErr)
					}
				}
			}

			useHostKeychain := true
			profile := Profile{
				Program:                    "/bin/echo",
				Env:                        env,
				TempBase:                   root,
				AntigravityUseHostKeychain: &useHostKeychain,
				SandboxPolicy: &sandbox.Policy{
					ReadOnlySweep: true,
					ReadOnlyPaths: []string{workDir},
					WritablePaths: []string{opTemp},
					DeniedPaths:   sandbox.DefaultSensitivePaths(userHome),
				},
			}
			launchEnv, err := prepareAntigravityLaunchEnv(t.Context(), profile, RunSpec{
				Dir:         workDir,
				RuntimeHome: realHomePath,
			}, hookDir, []string{"--add-dir", hookDir})
			if err != nil {
				t.Fatalf("prepareAntigravityLaunchEnv: %v", err)
			}
			if !launchEnv.forceFileTokenStore {
				t.Fatal("expected launchEnv.forceFileTokenStore=true for Keychain-projected sweep")
			}
			if !tc.directNoHome {
				if !slices.Contains(launchEnv.sandboxPolicy.DeniedPaths, realHomePath) {
					t.Fatalf("Keychain-projected read_only_sweep DeniedPaths missing real RuntimeHome %q: %v", realHomePath, launchEnv.sandboxPolicy.DeniedPaths)
				}
				if antigravityPathsOverlap(launchEnv.runtimeHome, realHomePath) {
					t.Fatalf("ephemeral sweepHome %q overlaps denied real RuntimeHome %q", launchEnv.runtimeHome, realHomePath)
				}
			}

			inv := antigravityInvocation(profile.Program, profile, launchEnv)
			if !slices.Contains(inv.Env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1") {
				t.Fatalf("child inv.Env missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1: %v", inv.Env)
			}
			if slices.Contains(inv.Env, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0") {
				t.Fatalf("child inv.Env kept stale AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0: %v", inv.Env)
			}
			if profile.Env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] != "0" {
				t.Fatalf("profile.Env was mutated: %q", profile.Env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"])
			}

			for _, name := range localworkspace.AntigravityOAuthFileNames() {
				target := filepath.Join(launchEnv.storeRoot, name)
				info, statErr := os.Lstat(target)
				switch {
				case name == tc.wantFile && tc.wantFile != "":
					if statErr != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
						t.Fatalf("staged %s mode/stat = (%v, %v), want 0600 regular file", name, info, statErr)
					}
					got, readErr := os.ReadFile(target)
					if readErr != nil || string(got) != tc.wantBody {
						t.Fatalf("staged %s = %q err=%v, want %q", name, string(got), readErr, tc.wantBody)
					}
				case name == "antigravity-oauth-token-unified-session" && tc.wantSessionOne:
					if statErr != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
						t.Fatalf("staged session marker mode/stat = (%v, %v), want 0600 regular file", info, statErr)
					}
					got, readErr := os.ReadFile(target)
					if readErr != nil || string(got) != "1" {
						t.Fatalf("staged session marker = %q err=%v, want \"1\"", string(got), readErr)
					}
				default:
					if !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("unexpected staged OAuth file %s: err=%v", name, statErr)
					}
				}
			}

			// Cleanup burns ephemeral sweepHome from opTemp completely.
			if launchEnv.cleanup == nil {
				t.Fatal("expected cleanup callback for sweep home")
			}
			if err := launchEnv.cleanup(); err != nil {
				t.Fatalf("cleanup sweep home: %v", err)
			}
			if _, err := os.Stat(launchEnv.runtimeHome); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("ephemeral sweep home survived cleanup: %v", err)
			}
		})
	}
}

func TestBuildAntigravityNormalPolicyCrossOSMatrix(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	hookDir := filepath.Join(root, "hooks")
	opTemp := filepath.Join(root, "op-temp")
	runtimeHome := filepath.Join(root, "runtime-home")
	appDataDir := localworkspace.AntigravityAppDataDir(runtimeHome)
	for _, dir := range []string{workDir, hookDir, opTemp, appDataDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	settingsPath := filepath.Join(appDataDir, localworkspace.AntigravitySettingsFile)
	if err := os.WriteFile(settingsPath, []byte(`{"theme":"dark"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	acpLogPath := localworkspace.AntigravityACPLogPath(runtimeHome)

	base := sandbox.Policy{
		ReadOnlySweep: false,
		ReadOnlyPaths: []string{filepath.Join(root, "tool-bin")},
		WritablePaths: []string{workDir, runtimeHome, opTemp},
	}
	baseROBefore := slices.Clone(base.ReadOnlyPaths)
	baseWritableBefore := slices.Clone(base.WritablePaths)

	for _, goos := range []string{"darwin", "windows", "linux"} {
		t.Run(goos+"_with_settings_json", func(t *testing.T) {
			got := buildAntigravityNormalPolicyForOS(goos, base, runtimeHome, hookDir, nil)
			if got.ReadOnlySweep {
				t.Fatalf("goos=%s unexpectedly set ReadOnlySweep=true", goos)
			}
			if !slices.Contains(got.ReadOnlyPaths, hookDir) {
				t.Fatalf("goos=%s ReadOnlyPaths missing hookDir %q: %v", goos, hookDir, got.ReadOnlyPaths)
			}
			if !slices.Contains(got.WritablePaths, acpLogPath) {
				t.Fatalf("goos=%s WritablePaths missing acp.log %q: %v", goos, acpLogPath, got.WritablePaths)
			}
			wantSettingsSealed := goos != "linux"
			if slices.Contains(got.ReadOnlyPaths, settingsPath) != wantSettingsSealed {
				t.Fatalf("goos=%s settings.json sealed = %v, want %v (ReadOnlyPaths=%v)", goos, slices.Contains(got.ReadOnlyPaths, settingsPath), wantSettingsSealed, got.ReadOnlyPaths)
			}
			if goos == "linux" {
				for _, roPath := range got.ReadOnlyPaths {
					if antigravityPathContains(runtimeHome, roPath) {
						t.Fatalf("goos=linux normal ReadOnlyPaths must not place descendant %q inside writable RuntimeHome %q: %v", roPath, runtimeHome, got.ReadOnlyPaths)
					}
				}
			}
		})
	}

	if !slices.Equal(base.ReadOnlyPaths, baseROBefore) || !slices.Equal(base.WritablePaths, baseWritableBefore) {
		t.Fatalf("buildAntigravityNormalPolicyForOS mutated base policy slices")
	}

	t.Run("absent_settings_json_not_added", func(t *testing.T) {
		emptyHome := filepath.Join(root, "empty-runtime-home")
		if err := os.MkdirAll(localworkspace.AntigravityAppDataDir(emptyHome), 0o700); err != nil {
			t.Fatal(err)
		}
		absentSettings := filepath.Join(localworkspace.AntigravityAppDataDir(emptyHome), localworkspace.AntigravitySettingsFile)
		for _, goos := range []string{"darwin", "windows", "linux"} {
			got := buildAntigravityNormalPolicyForOS(goos, base, emptyHome, hookDir, nil)
			if slices.Contains(got.ReadOnlyPaths, absentSettings) {
				t.Fatalf("goos=%s added absent settings.json %q to ReadOnlyPaths: %v", goos, absentSettings, got.ReadOnlyPaths)
			}
		}
	})

	t.Run("empty_runtime_home_seals_hook_dir_only", func(t *testing.T) {
		for _, goos := range []string{"darwin", "windows", "linux"} {
			got := buildAntigravityNormalPolicyForOS(goos, base, "", hookDir, nil)
			if !slices.Contains(got.ReadOnlyPaths, hookDir) {
				t.Fatalf("goos=%s ReadOnlyPaths missing hookDir %q: %v", goos, hookDir, got.ReadOnlyPaths)
			}
			if slices.Contains(got.ReadOnlyPaths, settingsPath) {
				t.Fatalf("goos=%s unexpectedly sealed settingsPath with empty runtimeHome: %v", goos, got.ReadOnlyPaths)
			}
		}
	})
}
