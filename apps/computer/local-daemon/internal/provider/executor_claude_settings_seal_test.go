package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func claudeSettingsSealedOnHostOS() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows"
}

func TestAppendClaudeSettingsReadOnlyPathsCrossOSMatrix(t *testing.T) {
	root := t.TempDir()
	runtimeHome := filepath.Join(root, "runtime-home")
	claudeDir := filepath.Join(runtimeHome, ".claude")
	overrideDir := filepath.Join(root, "override-claude")
	for _, dir := range []string{claudeDir, overrideDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	env := map[string]string{"CLAUDE_CONFIG_DIR": overrideDir}
	expected := []string{
		filepath.Join(claudeDir, "settings.json"),
		resolveSandboxPathPreserveMissing(filepath.Join(claudeDir, "settings.json")),
		filepath.Join(claudeDir, "settings.local.json"),
		resolveSandboxPathPreserveMissing(filepath.Join(claudeDir, "settings.local.json")),
		filepath.Join(runtimeHome, "settings.json"),
		resolveSandboxPathPreserveMissing(filepath.Join(runtimeHome, "settings.json")),
		filepath.Join(overrideDir, "settings.json"),
		resolveSandboxPathPreserveMissing(filepath.Join(overrideDir, "settings.json")),
		filepath.Join(overrideDir, "settings.local.json"),
		resolveSandboxPathPreserveMissing(filepath.Join(overrideDir, "settings.local.json")),
	}

	for _, goos := range []string{"darwin", "windows"} {
		t.Run(goos+"_seals_all_settings_paths", func(t *testing.T) {
			got := appendClaudeSettingsReadOnlyPaths(nil, goos, runtimeHome, env)
			for _, want := range expected {
				if !slices.Contains(got, want) {
					t.Fatalf("goos=%s missing expected sealed path %q in %v", goos, want, got)
				}
			}
			if slices.Contains(got, claudeDir) || slices.Contains(got, runtimeHome) || slices.Contains(got, overrideDir) {
				t.Fatalf("goos=%s must not seal parent directories in %v", goos, got)
			}
		})
	}

	t.Run("linux_preserves_writable_ancestors_for_landlock", func(t *testing.T) {
		base := []string{filepath.Join(root, "existing-ro")}
		got := appendClaudeSettingsReadOnlyPaths(base, "linux", runtimeHome, env)
		if !slices.Equal(got, base) {
			t.Fatalf("goos=linux modified ReadOnlyPaths: got %v, want %v", got, base)
		}
		for _, unexpected := range expected {
			if slices.Contains(got, unexpected) {
				t.Fatalf("goos=linux must not add child path %q to ReadOnlyPaths: %v", unexpected, got)
			}
		}
	})
}

func TestCollectEnvValuesCaseInsensitiveDeterministicAndNoEmptyShadowing(t *testing.T) {
	root := t.TempDir()
	dirUpper := filepath.Join(root, "upper-dir")
	dirMixed := filepath.Join(root, "mixed-dir")
	dirLower := filepath.Join(root, "lower-dir")
	for _, dir := range []string{dirUpper, dirMixed, dirLower} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("duplicate_case_variants_sorted_and_all_sealed", func(t *testing.T) {
		env := map[string]string{
			"claude_config_dir": "  " + dirLower + "  ",
			"Claude_Config_Dir": dirMixed,
			"CLAUDE_CONFIG_DIR": dirUpper,
			"UNRELATED_KEY":     "/ignored/path",
		}
		// Sorted key order: CLAUDE_CONFIG_DIR < Claude_Config_Dir < claude_config_dir.
		wantOrder := []string{dirUpper, dirMixed, dirLower}
		for range 20 {
			gotVals := collectEnvValuesCaseInsensitive(env, "CLAUDE_CONFIG_DIR")
			if !slices.Equal(gotVals, wantOrder) {
				t.Fatalf("collectEnvValuesCaseInsensitive = %v, want deterministic %v", gotVals, wantOrder)
			}
		}

		for _, goos := range []string{"darwin", "windows"} {
			got := appendClaudeSettingsReadOnlyPaths(nil, goos, "", env)
			for _, dir := range wantOrder {
				for _, name := range []string{"settings.json", "settings.local.json"} {
					want := filepath.Join(dir, name)
					if !slices.Contains(got, want) {
						t.Fatalf("goos=%s ReadOnlyPaths missing %q: %v", goos, want, got)
					}
				}
			}
		}
	})

	t.Run("empty_whitespace_exact_key_does_not_shadow_variant", func(t *testing.T) {
		env := map[string]string{
			"CLAUDE_CONFIG_DIR": "   \t  ",
			"claude_config_dir": dirLower,
		}
		gotVals := collectEnvValuesCaseInsensitive(env, "CLAUDE_CONFIG_DIR")
		if !slices.Equal(gotVals, []string{dirLower}) {
			t.Fatalf("collectEnvValuesCaseInsensitive = %v, want [%s]", gotVals, dirLower)
		}

		for _, goos := range []string{"darwin", "windows"} {
			got := appendClaudeSettingsReadOnlyPaths(nil, goos, "", env)
			for _, name := range []string{"settings.json", "settings.local.json"} {
				want := filepath.Join(dirLower, name)
				if !slices.Contains(got, want) {
					t.Fatalf("goos=%s ReadOnlyPaths missing unshadowed variant %q: %v", goos, want, got)
				}
			}
		}
	})
}

func TestBuildOperationSandboxPolicyClaudeSettingsSealWhenAbsentAndExisting(t *testing.T) {
	for _, tc := range []struct {
		name        string
		createFiles bool
	}{
		{name: "absent", createFiles: false},
		{name: "existing", createFiles: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			hostHome := filepath.Join(root, "home")
			workDir := filepath.Join(root, "workspace")
			runtimeHome := filepath.Join(root, "runtime-home")
			claudeDir := filepath.Join(runtimeHome, ".claude")
			opTemp := filepath.Join(root, "op-temp")
			for _, dir := range []string{hostHome, workDir, claudeDir, opTemp} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}

			activeSettings := filepath.Join(claudeDir, "settings.json")
			localSettings := filepath.Join(claudeDir, "settings.local.json")
			legacySettings := filepath.Join(runtimeHome, "settings.json")
			if tc.createFiles {
				for _, path := range []string{activeSettings, localSettings, legacySettings} {
					if err := os.WriteFile(path, []byte(`{"managed":true}`), 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}

			for _, opKind := range []string{"run.start", operationProviderPrepareKind, operationMCPPrepareKind} {
				spec := OperationSpec{
					OperationKind:    opKind,
					Provider:         "claude",
					WorkingDirectory: workDir,
				}
				policy, _ := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
				if policy == nil {
					t.Fatalf("%s returned nil policy", opKind)
				}
				if err := policy.Validate(); err != nil {
					t.Fatalf("%s policy.Validate: %v", opKind, err)
				}
				targets := []string{
					activeSettings,
					resolveSandboxPathPreserveMissing(activeSettings),
					localSettings,
					resolveSandboxPathPreserveMissing(localSettings),
					legacySettings,
					resolveSandboxPathPreserveMissing(legacySettings),
				}
				if claudeSettingsSealedOnHostOS() {
					for _, want := range targets {
						if !slices.Contains(policy.ReadOnlyPaths, want) {
							t.Fatalf("%s ReadOnlyPaths missing %q: %v", opKind, want, policy.ReadOnlyPaths)
						}
					}
				} else {
					for _, unexpected := range targets {
						if slices.Contains(policy.ReadOnlyPaths, unexpected) {
							t.Fatalf("%s on %s must not add child settings path %q to ReadOnlyPaths: %v", opKind, runtime.GOOS, unexpected, policy.ReadOnlyPaths)
						}
					}
				}
				// Ensure the isolated runtime home itself stays writable so
				// Claude Code can write transcripts and state files.
				if !slices.Contains(policy.WritablePaths, runtimeHome) {
					t.Fatalf("%s WritablePaths missing runtimeHome %q: %v", opKind, runtimeHome, policy.WritablePaths)
				}
				if slices.Contains(policy.ReadOnlyPaths, claudeDir) {
					t.Fatalf("%s must not seal entire .claude directory %q in ReadOnlyPaths: %v", opKind, claudeDir, policy.ReadOnlyPaths)
				}
			}
		})
	}
}

func TestBuildOperationSandboxPolicyClaudeSettingsSealCanonicalSymlinkAlias(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	root := t.TempDir()
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	hostHome := filepath.Join(realRoot, "home")
	workDir := filepath.Join(realRoot, "workspace")
	realRuntimeHome := filepath.Join(realRoot, "real-runtime-home")
	aliasRuntimeHome := filepath.Join(realRoot, "alias-runtime-home")
	opTemp := filepath.Join(realRoot, "op-temp")
	for _, dir := range []string{hostHome, workDir, filepath.Join(realRuntimeHome, ".claude"), opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(realRuntimeHome, aliasRuntimeHome); err != nil {
		t.Fatal(err)
	}

	aliasTargets := []string{
		filepath.Join(aliasRuntimeHome, ".claude", "settings.json"),
		filepath.Join(realRuntimeHome, ".claude", "settings.json"),
		filepath.Join(aliasRuntimeHome, ".claude", "settings.local.json"),
		filepath.Join(realRuntimeHome, ".claude", "settings.local.json"),
		filepath.Join(aliasRuntimeHome, "settings.json"),
		filepath.Join(realRuntimeHome, "settings.json"),
	}

	// Verify helper canonical alias expansion explicitly for darwin and windows
	// on every host OS.
	for _, goos := range []string{"darwin", "windows"} {
		got := appendClaudeSettingsReadOnlyPaths(nil, goos, aliasRuntimeHome, nil)
		for _, want := range aliasTargets {
			if !slices.Contains(got, want) {
				t.Fatalf("goos=%s ReadOnlyPaths missing canonical/alias %q: %v", goos, want, got)
			}
		}
	}

	policy, _ := buildOperationSandboxPolicy(OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		WorkingDirectory: workDir,
	}, false, hostHome, aliasRuntimeHome, opTemp, "", "", "", nil)
	if policy == nil {
		t.Fatal("expected non-nil policy")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	if claudeSettingsSealedOnHostOS() {
		for _, want := range aliasTargets {
			if !slices.Contains(policy.ReadOnlyPaths, want) {
				t.Fatalf("ReadOnlyPaths missing %q: %v", want, policy.ReadOnlyPaths)
			}
		}
	} else {
		for _, unexpected := range aliasTargets {
			if slices.Contains(policy.ReadOnlyPaths, unexpected) {
				t.Fatalf("host %s must not add child path %q to ReadOnlyPaths: %v", runtime.GOOS, unexpected, policy.ReadOnlyPaths)
			}
		}
	}
}

func TestBuildOperationSandboxPolicyClaudeConfigDirOverrideSealed(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	customConfigDir := filepath.Join(root, "custom-claude-config")
	opTemp := filepath.Join(root, "op-temp")
	for _, dir := range []string{hostHome, workDir, customConfigDir, opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name          string
		envKey        string
		runtimeHome   string
		readOnlySweep bool
	}{
		{name: "uppercase without runtimeHome", envKey: "CLAUDE_CONFIG_DIR", runtimeHome: "", readOnlySweep: false},
		{name: "lowercase without runtimeHome", envKey: "claude_config_dir", runtimeHome: "", readOnlySweep: false},
		{name: "readOnlySweep with override", envKey: "CLAUDE_CONFIG_DIR", runtimeHome: filepath.Join(root, "rh"), readOnlySweep: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec := OperationSpec{
				OperationKind:    "run.start",
				Provider:         "claude",
				WorkingDirectory: workDir,
				Environment:      map[string]string{tc.envKey: customConfigDir},
			}
			policy, _ := buildOperationSandboxPolicy(spec, tc.readOnlySweep, hostHome, tc.runtimeHome, opTemp, "", "", "", nil)
			if policy == nil {
				t.Fatal("expected non-nil policy")
			}
			if err := policy.Validate(); err != nil {
				t.Fatalf("policy.Validate: %v", err)
			}
			overrideTargets := []string{
				filepath.Join(customConfigDir, "settings.json"),
				filepath.Join(customConfigDir, "settings.local.json"),
			}
			if claudeSettingsSealedOnHostOS() {
				for _, want := range overrideTargets {
					if !slices.Contains(policy.ReadOnlyPaths, want) {
						t.Fatalf("ReadOnlyPaths missing override %q: %v", want, policy.ReadOnlyPaths)
					}
				}
			} else {
				for _, unexpected := range overrideTargets {
					if slices.Contains(policy.ReadOnlyPaths, unexpected) {
						t.Fatalf("host %s must not add child override %q to ReadOnlyPaths: %v", runtime.GOOS, unexpected, policy.ReadOnlyPaths)
					}
				}
			}
		})
	}

	// Relative or control-character CLAUDE_CONFIG_DIR values are ignored safely.
	for _, invalid := range []string{"relative/.claude", "/bad\npath", string(os.PathSeparator)} {
		policy, _ := buildOperationSandboxPolicy(OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			WorkingDirectory: workDir,
			Environment:      map[string]string{"CLAUDE_CONFIG_DIR": invalid},
		}, false, hostHome, "", opTemp, "", "", "", nil)
		if policy == nil {
			t.Fatal("expected non-nil policy")
		}
		if err := policy.Validate(); err != nil {
			t.Fatalf("policy.Validate failed for invalid CLAUDE_CONFIG_DIR %q: %v", invalid, err)
		}
	}
}

func TestExecutorStartClaudeSealsActiveClaudeConfigDirSettings(t *testing.T) {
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
		AgentID:          "a-claude-seal",
		ScopeID:          "s-claude-seal",
		Environment:      map[string]string{"HOME": hostHome},
	}, func(context.Context, protocol.Event) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "captured") {
		t.Fatalf("Executor.Start error = %v, want captured sentinel", err)
	}
	if captured.SandboxPolicy == nil {
		t.Fatal("expected non-nil SandboxPolicy")
	}
	claudeConfigDir := captured.Env["CLAUDE_CONFIG_DIR"]
	if claudeConfigDir == "" {
		t.Fatal("expected CLAUDE_CONFIG_DIR to be set")
	}
	runtimeHome := filepath.Dir(claudeConfigDir)
	targets := []string{
		filepath.Join(claudeConfigDir, "settings.json"),
		filepath.Join(claudeConfigDir, "settings.local.json"),
		filepath.Join(runtimeHome, "settings.json"),
	}
	if claudeSettingsSealedOnHostOS() {
		for _, want := range targets {
			if !slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, want) {
				t.Fatalf("SandboxPolicy.ReadOnlyPaths missing %q: %v", want, captured.SandboxPolicy.ReadOnlyPaths)
			}
		}
	} else {
		for _, unexpected := range targets {
			if slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, unexpected) {
				t.Fatalf("host %s must not add child settings path %q to ReadOnlyPaths: %v", runtime.GOOS, unexpected, captured.SandboxPolicy.ReadOnlyPaths)
			}
		}
	}
}
