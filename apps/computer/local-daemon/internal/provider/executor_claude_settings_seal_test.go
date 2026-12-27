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
				for _, want := range []string{
					activeSettings,
					resolveSandboxPathPreserveMissing(activeSettings),
					localSettings,
					resolveSandboxPathPreserveMissing(localSettings),
					legacySettings,
					resolveSandboxPathPreserveMissing(legacySettings),
				} {
					if !slices.Contains(policy.ReadOnlyPaths, want) {
						t.Fatalf("%s ReadOnlyPaths missing %q: %v", opKind, want, policy.ReadOnlyPaths)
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
	for _, want := range []string{
		filepath.Join(aliasRuntimeHome, ".claude", "settings.json"),
		filepath.Join(realRuntimeHome, ".claude", "settings.json"),
		filepath.Join(aliasRuntimeHome, ".claude", "settings.local.json"),
		filepath.Join(realRuntimeHome, ".claude", "settings.local.json"),
		filepath.Join(aliasRuntimeHome, "settings.json"),
		filepath.Join(realRuntimeHome, "settings.json"),
	} {
		if !slices.Contains(policy.ReadOnlyPaths, want) {
			t.Fatalf("ReadOnlyPaths missing %q: %v", want, policy.ReadOnlyPaths)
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
			for _, want := range []string{
				filepath.Join(customConfigDir, "settings.json"),
				filepath.Join(customConfigDir, "settings.local.json"),
			} {
				if !slices.Contains(policy.ReadOnlyPaths, want) {
					t.Fatalf("ReadOnlyPaths missing override %q: %v", want, policy.ReadOnlyPaths)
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
	for _, want := range []string{
		filepath.Join(claudeConfigDir, "settings.json"),
		filepath.Join(claudeConfigDir, "settings.local.json"),
		filepath.Join(runtimeHome, "settings.json"),
	} {
		if !slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, want) {
			t.Fatalf("SandboxPolicy.ReadOnlyPaths missing %q: %v", want, captured.SandboxPolicy.ReadOnlyPaths)
		}
	}
}
