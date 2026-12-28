package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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

	t.Run("linux_routes_to_sealed_files_and_preserves_landlock_ancestors", func(t *testing.T) {
		base := []string{filepath.Join(root, "existing-ro")}
		gotRO, gotSealed := appendClaudeSettingsSealPaths(base, nil, "linux", runtimeHome, env)
		if !slices.Equal(gotRO, base) {
			t.Fatalf("goos=linux modified ReadOnlyPaths: got %v, want %v", gotRO, base)
		}
		for _, want := range expected {
			if slices.Contains(gotRO, want) {
				t.Fatalf("goos=linux must not add child path %q to ReadOnlyPaths: %v", want, gotRO)
			}
			if !slices.Contains(gotSealed, want) {
				t.Fatalf("goos=linux missing expected path %q in SealedFilesInWritableDirs: %v", want, gotSealed)
			}
		}
		if slices.Contains(gotSealed, claudeDir) || slices.Contains(gotSealed, runtimeHome) || slices.Contains(gotSealed, overrideDir) {
			t.Fatalf("goos=linux must not seal parent directories in SealedFilesInWritableDirs: %v", gotSealed)
		}
		// Legacy wrapper still leaves ReadOnlyPaths untouched on linux.
		if gotLegacy := appendClaudeSettingsReadOnlyPaths(base, "linux", runtimeHome, env); !slices.Equal(gotLegacy, base) {
			t.Fatalf("appendClaudeSettingsReadOnlyPaths(linux) = %v, want %v", gotLegacy, base)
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
				policy, _, policyErr := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
				if policyErr != nil {
					t.Fatalf("%s buildOperationSandboxPolicy: %v", opKind, policyErr)
				}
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
					if runtime.GOOS == "linux" {
						for _, want := range targets {
							if !slices.Contains(policy.SealedFilesInWritableDirs, want) {
								t.Fatalf("%s on linux missing %q in SealedFilesInWritableDirs: %v", opKind, want, policy.SealedFilesInWritableDirs)
							}
						}
					}
				}
				// On Linux and Windows, absent managed settings files are
				// pre-materialized as "{}\n" while existing files stay untouched.
				if runtime.GOOS == "linux" || runtime.GOOS == "windows" {
					wantBody := managedClaudeEmptySettingsJSON
					if tc.createFiles {
						wantBody = `{"managed":true}`
					}
					for _, p := range []string{activeSettings, localSettings, legacySettings} {
						raw, readErr := os.ReadFile(p)
						if readErr != nil {
							t.Fatalf("%s expected managed settings file %q to exist on %s: %v", opKind, p, runtime.GOOS, readErr)
						}
						if string(raw) != wantBody {
							t.Fatalf("%s managed settings file %q = %q, want %q", opKind, p, string(raw), wantBody)
						}
					}
				} else if runtime.GOOS == "darwin" && !tc.createFiles {
					for _, p := range []string{activeSettings, localSettings, legacySettings} {
						if _, statErr := os.Lstat(p); !errors.Is(statErr, os.ErrNotExist) {
							t.Fatalf("%s on darwin must not pre-materialize absent %q (err=%v)", opKind, p, statErr)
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

	policy, _, policyErr := buildOperationSandboxPolicy(OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		WorkingDirectory: workDir,
	}, false, hostHome, aliasRuntimeHome, opTemp, "", "", "", nil)
	if runtime.GOOS == "linux" {
		if policyErr == nil || policy != nil {
			t.Fatalf("linux must fail closed on symlinked runtimeHome %q: policy=%+v err=%v", aliasRuntimeHome, policy, policyErr)
		}
		// Verify symlinked ancestor expansion (like /var -> /private/var) where
		// runtimeHome itself is a real directory still seals both paths on Linux.
		realBase := filepath.Join(realRoot, "real-base")
		aliasBase := filepath.Join(realRoot, "alias-base")
		realChildHome := filepath.Join(realBase, "runtime-home")
		if err := os.MkdirAll(filepath.Join(realChildHome, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(realBase, aliasBase); err != nil {
			t.Fatal(err)
		}
		aliasChildHome := filepath.Join(aliasBase, "runtime-home")
		childPolicy, _, childErr := buildOperationSandboxPolicy(OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			WorkingDirectory: workDir,
		}, false, hostHome, aliasChildHome, opTemp, "", "", "", nil)
		if childErr != nil || childPolicy == nil {
			t.Fatalf("linux ancestor-symlink runtimeHome buildOperationSandboxPolicy: policy=%+v err=%v", childPolicy, childErr)
		}
		if err := childPolicy.Validate(); err != nil {
			t.Fatalf("childPolicy.Validate: %v", err)
		}
		for _, want := range []string{
			filepath.Join(aliasChildHome, ".claude", "settings.json"),
			filepath.Join(realChildHome, ".claude", "settings.json"),
			filepath.Join(aliasChildHome, ".claude", "settings.local.json"),
			filepath.Join(realChildHome, ".claude", "settings.local.json"),
			filepath.Join(aliasChildHome, "settings.json"),
			filepath.Join(realChildHome, "settings.json"),
		} {
			if slices.Contains(childPolicy.ReadOnlyPaths, want) {
				t.Fatalf("linux must not add child path %q to ReadOnlyPaths: %v", want, childPolicy.ReadOnlyPaths)
			}
			if !slices.Contains(childPolicy.SealedFilesInWritableDirs, want) {
				t.Fatalf("linux SealedFilesInWritableDirs missing %q: %v", want, childPolicy.SealedFilesInWritableDirs)
			}
		}
		return
	}
	if policyErr != nil {
		t.Fatalf("buildOperationSandboxPolicy: %v", policyErr)
	}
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
			policy, _, policyErr := buildOperationSandboxPolicy(spec, tc.readOnlySweep, hostHome, tc.runtimeHome, opTemp, "", "", "", nil)
			if policyErr != nil {
				t.Fatalf("buildOperationSandboxPolicy: %v", policyErr)
			}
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
				if runtime.GOOS == "linux" {
					for _, want := range overrideTargets {
						if !slices.Contains(policy.SealedFilesInWritableDirs, want) {
							t.Fatalf("linux SealedFilesInWritableDirs missing override %q: %v", want, policy.SealedFilesInWritableDirs)
						}
					}
				}
			}
			// Absent files inside an external user-provided CLAUDE_CONFIG_DIR must
			// NEVER be pre-materialized on any OS.
			for _, extTarget := range overrideTargets {
				if _, statErr := os.Lstat(extTarget); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("external CLAUDE_CONFIG_DIR file %q must never be created (err=%v)", extTarget, statErr)
				}
			}
		})
	}

	// Relative or control-character CLAUDE_CONFIG_DIR values are ignored safely.
	for _, invalid := range []string{"relative/.claude", "/bad\npath", string(os.PathSeparator)} {
		policy, _, policyErr := buildOperationSandboxPolicy(OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			WorkingDirectory: workDir,
			Environment:      map[string]string{"CLAUDE_CONFIG_DIR": invalid},
		}, false, hostHome, "", opTemp, "", "", "", nil)
		if policyErr != nil {
			t.Fatalf("buildOperationSandboxPolicy(%q): %v", invalid, policyErr)
		}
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
		if runtime.GOOS == "linux" {
			for _, want := range targets {
				if !slices.Contains(captured.SandboxPolicy.SealedFilesInWritableDirs, want) {
					t.Fatalf("linux SandboxPolicy.SealedFilesInWritableDirs missing %q: %v", want, captured.SandboxPolicy.SealedFilesInWritableDirs)
				}
			}
		}
	}
}

func TestEnsureManagedClaudeSettingsFilesPreMaterialization(t *testing.T) {
	t.Run("linux_and_windows_materialize_empty_json_object_and_preserve_existing", func(t *testing.T) {
		for _, goos := range []string{"linux", "windows"} {
			t.Run(goos, func(t *testing.T) {
				root := t.TempDir()
				runtimeHome := filepath.Join(root, "runtime-home")
				claudeDir := filepath.Join(runtimeHome, ".claude")
				if err := os.MkdirAll(claudeDir, 0o700); err != nil {
					t.Fatal(err)
				}
				existingSettings := filepath.Join(claudeDir, "settings.json")
				const existingBody = `{"env":{"ANTHROPIC_MODEL":"claude-opus-4"}}`
				if err := os.WriteFile(existingSettings, []byte(existingBody), 0o600); err != nil {
					t.Fatal(err)
				}

				if err := ensureManagedClaudeSettingsFilesForOS(goos, runtimeHome); err != nil {
					t.Fatalf("ensureManagedClaudeSettingsFilesForOS(%s): %v", goos, err)
				}

				// Existing regular file stays untouched.
				if got, err := os.ReadFile(existingSettings); err != nil || string(got) != existingBody {
					t.Fatalf("existing settings.json = (%q, %v), want %q", string(got), err, existingBody)
				}
				// Absent files become valid "{}\n" with 0600 permissions.
				for _, target := range []string{
					filepath.Join(claudeDir, "settings.local.json"),
					filepath.Join(runtimeHome, "settings.json"),
				} {
					info, err := os.Lstat(target)
					if err != nil {
						t.Fatalf("Lstat(%q): %v", target, err)
					}
					if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
						t.Fatalf("%q mode = %v, want regular non-symlink file", target, info.Mode())
					}
					if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
						t.Fatalf("%q perm = %#o, want 0600", target, info.Mode().Perm())
					}
					raw, err := os.ReadFile(target)
					if err != nil {
						t.Fatalf("ReadFile(%q): %v", target, err)
					}
					if string(raw) != "{}\n" {
						t.Fatalf("%q content = %q, want \"{}\\n\"", target, string(raw))
					}
				}

				// Verify "{}\n" parses cleanly in workspace.ClaudeSourceEnvironment.
				emptyDir := t.TempDir()
				if err := os.WriteFile(filepath.Join(emptyDir, "settings.json"), []byte(managedClaudeEmptySettingsJSON), 0o600); err != nil {
					t.Fatal(err)
				}
				envOut, err := localworkspace.ClaudeSourceEnvironment(map[string]string{"CLAUDE_CONFIG_DIR": emptyDir})
				if err != nil {
					t.Fatalf("ClaudeSourceEnvironment on \"{}\\n\": %v", err)
				}
				if envOut["CLAUDE_CONFIG_DIR"] != emptyDir {
					t.Fatalf("ClaudeSourceEnvironment mutated CLAUDE_CONFIG_DIR: %v", envOut)
				}
			})
		}
	})

	t.Run("darwin_never_prematerializes_absent_files", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "runtime-home")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := ensureManagedClaudeSettingsFilesForOS("darwin", runtimeHome); err != nil {
			t.Fatalf("ensureManagedClaudeSettingsFilesForOS(darwin): %v", err)
		}
		for _, target := range []string{
			filepath.Join(claudeDir, "settings.json"),
			filepath.Join(claudeDir, "settings.local.json"),
			filepath.Join(runtimeHome, "settings.json"),
		} {
			if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("darwin unexpectedly created %q (err=%v)", target, err)
			}
		}
	})

	t.Run("fails_closed_on_symlinks_and_directories_without_overwriting", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlink creation requires elevated privileges on Windows")
		}
		root := t.TempDir()
		outside := filepath.Join(root, "outside.txt")
		const outsideSentinel = "do-not-touch"
		if err := os.WriteFile(outside, []byte(outsideSentinel), 0o600); err != nil {
			t.Fatal(err)
		}

		// 1. Symlink at target settings.json.
		rh1 := filepath.Join(root, "rh-target-link")
		if err := os.MkdirAll(filepath.Join(rh1, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(rh1, ".claude", "settings.json")); err != nil {
			t.Fatal(err)
		}
		if err := ensureManagedClaudeSettingsFilesForOS("linux", rh1); err == nil {
			t.Fatal("expected fail-closed error for symlinked settings.json")
		}
		if got, err := os.ReadFile(outside); err != nil || string(got) != outsideSentinel {
			t.Fatalf("symlink target was modified: (%q, %v)", string(got), err)
		}

		// 2. Symlink at .claude directory.
		rh2 := filepath.Join(root, "rh-claude-link")
		outsideDir := filepath.Join(root, "outside-dir")
		for _, dir := range []string{rh2, outsideDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(outsideDir, filepath.Join(rh2, ".claude")); err != nil {
			t.Fatal(err)
		}
		if err := ensureManagedClaudeSettingsFilesForOS("linux", rh2); err == nil {
			t.Fatal("expected fail-closed error for symlinked .claude dir")
		}
		if _, err := os.Lstat(filepath.Join(outsideDir, "settings.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("symlinked .claude caused write inside outsideDir (err=%v)", err)
		}

		// 3. Symlink at runtimeHome itself.
		realHome := filepath.Join(root, "real-home")
		if err := os.MkdirAll(filepath.Join(realHome, ".claude"), 0o700); err != nil {
			t.Fatal(err)
		}
		linkHome := filepath.Join(root, "link-home")
		if err := os.Symlink(realHome, linkHome); err != nil {
			t.Fatal(err)
		}
		if err := ensureManagedClaudeSettingsFilesForOS("linux", linkHome); err == nil {
			t.Fatal("expected fail-closed error for symlinked runtimeHome")
		}

		// 4. Directory planted at settings.local.json.
		rh3 := filepath.Join(root, "rh-dir-target")
		if err := os.MkdirAll(filepath.Join(rh3, ".claude", "settings.local.json"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := ensureManagedClaudeSettingsFilesForOS("linux", rh3); err == nil {
			t.Fatal("expected fail-closed error for directory planted at settings.local.json")
		}
	})

	t.Run("concurrent_callers_converge_without_clobbering", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "runtime-home")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		const workers = 8
		start := make(chan struct{})
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				errs[idx] = ensureManagedClaudeSettingsFilesForOS("linux", runtimeHome)
			}(i)
		}
		close(start)
		wg.Wait()
		for idx, err := range errs {
			if err != nil {
				t.Fatalf("concurrent worker %d failed: %v", idx, err)
			}
		}
		for _, target := range []string{
			filepath.Join(claudeDir, "settings.json"),
			filepath.Join(claudeDir, "settings.local.json"),
			filepath.Join(runtimeHome, "settings.json"),
		} {
			raw, err := os.ReadFile(target)
			if err != nil || string(raw) != "{}\n" {
				t.Fatalf("concurrent target %q = (%q, %v), want \"{}\\n\"", target, string(raw), err)
			}
		}
	})
}

func TestExecutorStartFailsClosedWhenManagedClaudeSettingsPrepFails(t *testing.T) {
	origGOOS := claudeSettingsPrepareGOOS
	t.Cleanup(func() { claudeSettingsPrepareGOOS = origGOOS })

	for _, targetGOOS := range []string{"linux", "windows"} {
		t.Run(targetGOOS, func(t *testing.T) {
			claudeSettingsPrepareGOOS = func() string { return targetGOOS }

			cases := []struct {
				name  string
				plant func(t *testing.T, claudeDir, outsideFile string)
			}{
				{
					name: "directory_at_settings_local_json",
					plant: func(t *testing.T, claudeDir, _ string) {
						t.Helper()
						target := filepath.Join(claudeDir, "settings.local.json")
						_ = os.RemoveAll(target)
						if err := os.MkdirAll(target, 0o700); err != nil {
							t.Fatal(err)
						}
					},
				},
			}
			if runtime.GOOS != "windows" {
				cases = append(cases, struct {
					name  string
					plant func(t *testing.T, claudeDir, outsideFile string)
				}{
					name: "symlink_at_settings_local_json",
					plant: func(t *testing.T, claudeDir, outsideFile string) {
						t.Helper()
						target := filepath.Join(claudeDir, "settings.local.json")
						_ = os.RemoveAll(target)
						if err := os.Symlink(outsideFile, target); err != nil {
							t.Fatal(err)
						}
					},
				})
			}

			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					root := t.TempDir()
					hostHome := filepath.Join(root, "home")
					workDir := filepath.Join(root, "workspace")
					tempBase := filepath.Join(root, "temp-base")
					runtimeHomes := filepath.Join(root, "runtime-homes")
					outsideFile := filepath.Join(root, "outside-sentinel.json")
					const outsideSentinel = `{"untouched":true}`
					for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes} {
						if err := os.MkdirAll(dir, 0o700); err != nil {
							t.Fatal(err)
						}
					}
					if err := os.WriteFile(outsideFile, []byte(outsideSentinel), 0o600); err != nil {
						t.Fatal(err)
					}

					var capturedClaudeDir string
					var backendCalls int
					execInst := Executor{
						TempBase:        tempBase,
						RuntimeHomeRoot: runtimeHomes,
						NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
							backendCalls++
							capturedClaudeDir = profile.Env["CLAUDE_CONFIG_DIR"]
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
						AgentID:          "a-claude-failclosed",
						ScopeID:          "s-" + targetGOOS + "-" + tc.name,
						Environment:      map[string]string{"HOME": hostHome},
					}

					// First start initializes the managed runtime home and .claude/.
					_, firstErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
					if firstErr == nil || !strings.Contains(firstErr.Error(), "captured") {
						t.Fatalf("seed Executor.Start error = %v, want captured sentinel", firstErr)
					}
					if capturedClaudeDir == "" {
						t.Fatal("seed Executor.Start did not capture CLAUDE_CONFIG_DIR")
					}

					// Poison settings.local.json and verify Executor.Start fails closed
					// BEFORE constructing the backend and cleans up operation temp & leases.
					tc.plant(t, capturedClaudeDir, outsideFile)
					backendCalls = 0
					_, failErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
					if failErr == nil {
						t.Fatalf("expected Executor.Start to fail closed when %s is planted", tc.name)
					}
					if !strings.Contains(failErr.Error(), "prepare managed Claude settings") {
						t.Fatalf("unexpected error = %v, want prepare managed Claude settings context", failErr)
					}
					if backendCalls != 0 {
						t.Fatalf("NewBackend called %d times on managed settings prep failure, want 0", backendCalls)
					}
					if got, err := os.ReadFile(outsideFile); err != nil || string(got) != outsideSentinel {
						t.Fatalf("outside symlink target altered: (%q, %v)", string(got), err)
					}
					entries, err := os.ReadDir(tempBase)
					if err != nil {
						t.Fatalf("ReadDir(tempBase): %v", err)
					}
					for _, entry := range entries {
						if strings.HasPrefix(entry.Name(), localworkspace.TaskTempDirPrefix) {
							t.Fatalf("leaked operation temp directory %q after fail-closed start", entry.Name())
						}
					}

					// Removing the poisoned entry allows a subsequent start to succeed
					// cleanly, proving the runtime-home lease was closed on failure.
					if err := os.RemoveAll(filepath.Join(capturedClaudeDir, "settings.local.json")); err != nil {
						t.Fatal(err)
					}
					_, recoverErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
					if recoverErr == nil || !strings.Contains(recoverErr.Error(), "captured") {
						t.Fatalf("recovery Executor.Start error = %v, want captured sentinel", recoverErr)
					}
					if backendCalls != 1 {
						t.Fatalf("recovery NewBackend calls = %d, want 1", backendCalls)
					}
				})
			}
		})
	}
}
