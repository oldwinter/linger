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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestP0ClaudeSetsClaudeCodeTmpDirAndModelInvokeTemp(t *testing.T) {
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
		ExecutablePath:   "/bin/claude",
		WorkingDirectory: workDir,
		Prompt:           "hello",
		TenantID:         "t1",
		OwnerActorID:     "u1",
		AgentID:          "a1",
		ScopeID:          "s1",
		Environment: map[string]string{
			"HOME":               hostHome,
			"claude_code_tmpdir": "/tmp/stale-lowercase-override",
		},
	}, func(context.Context, protocol.Event) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "captured") {
		t.Fatalf("Executor.Start error = %v, want captured sentinel", err)
	}
	if captured.Env["TMPDIR"] == "" {
		t.Fatal("expected OperationTemp TMPDIR to be set")
	}
	if captured.Env["CLAUDE_CODE_TMPDIR"] != captured.Env["TMPDIR"] {
		t.Fatalf("CLAUDE_CODE_TMPDIR = %q, want %q", captured.Env["CLAUDE_CODE_TMPDIR"], captured.Env["TMPDIR"])
	}
	if _, leaked := captured.Env["claude_code_tmpdir"]; leaked {
		t.Fatalf("stale lowercase claude_code_tmpdir was not replaced: %+v", captured.Env)
	}
	if captured.SandboxPolicy == nil || !slices.Contains(captured.SandboxPolicy.WritablePaths, captured.Env["CLAUDE_CODE_TMPDIR"]) {
		t.Fatalf("SandboxPolicy.WritablePaths missing CLAUDE_CODE_TMPDIR %q: %+v", captured.Env["CLAUDE_CODE_TMPDIR"], captured.SandboxPolicy)
	}

	invokeEnv := modelInvokeEnvironment(map[string]string{"HOME": hostHome}, filepath.Join(root, "invoke-tmp"))
	if invokeEnv["CLAUDE_CODE_TMPDIR"] != filepath.Join(root, "invoke-tmp") {
		t.Fatalf("modelInvokeEnvironment CLAUDE_CODE_TMPDIR = %q, want %q", invokeEnv["CLAUDE_CODE_TMPDIR"], filepath.Join(root, "invoke-tmp"))
	}
}

func TestP0PiSandboxPolicyAllowsAgentDirLocksAndReadOnlySweepIsolation(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	tempBase := filepath.Join(root, "temp-base")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	managedPiDir := filepath.Join(root, "pi-home", ".pi", "agent")
	for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes, managedPiDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range map[string]string{
		"models.json":   `{"providers":{}}`,
		"settings.json": `{"defaultProvider":"localmodels"}`,
		"auth.json":     `{}`,
	} {
		if err := os.WriteFile(filepath.Join(managedPiDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	capture := func(t *testing.T, readOnlySweep bool) native.Profile {
		t.Helper()
		var captured native.Profile
		env := map[string]string{
			"HOME":                hostHome,
			"PI_CODING_AGENT_DIR": managedPiDir,
		}
		if readOnlySweep {
			env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
		}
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
			Provider:         "pi",
			ExecutablePath:   "/bin/pi",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a1",
			ScopeID:          "s-pi-p0",
			Environment:      env,
		}, func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "captured") {
			t.Fatalf("Executor.Start(pi, sweep=%v) error = %v", readOnlySweep, err)
		}
		if captured.SandboxPolicy == nil {
			t.Fatalf("expected non-nil SandboxPolicy for pi (sweep=%v)", readOnlySweep)
		}
		return captured
	}

	t.Run("default mode keeps PI_CODING_AGENT_DIR writable for lockfiles", func(t *testing.T) {
		prof := capture(t, false)
		effectiveDir := prof.Env["PI_CODING_AGENT_DIR"]
		if !slices.Contains(prof.SandboxPolicy.WritablePaths, effectiveDir) {
			t.Fatalf("WritablePaths missing PI_CODING_AGENT_DIR %q: %v", effectiveDir, prof.SandboxPolicy.WritablePaths)
		}
		if runtime.GOOS == "darwin" {
			for _, sealed := range []string{"models.json", "settings.json"} {
				want := filepath.Join(effectiveDir, sealed)
				if !slices.Contains(prof.SandboxPolicy.ReadOnlyPaths, want) {
					t.Fatalf("darwin ReadOnlyPaths missing %q: %v", want, prof.SandboxPolicy.ReadOnlyPaths)
				}
			}
		}
	})

	t.Run("read_only_sweep stages ephemeral agent dir inside opTemp and keeps real pi-home read-only", func(t *testing.T) {
		prof := capture(t, true)
		opTemp := prof.Env["TMPDIR"]
		sweepDir := prof.Env["PI_CODING_AGENT_DIR"]
		sweepSessions := prof.Env["LINGER_PI_SESSION_ROOT"]
		if !strings.HasPrefix(sweepDir, opTemp+string(os.PathSeparator)) {
			t.Fatalf("read_only_sweep PI_CODING_AGENT_DIR = %q, want under opTemp %q", sweepDir, opTemp)
		}
		if !strings.HasPrefix(sweepSessions, opTemp+string(os.PathSeparator)) {
			t.Fatalf("read_only_sweep LINGER_PI_SESSION_ROOT = %q, want under opTemp %q", sweepSessions, opTemp)
		}
		if !slices.Equal(prof.SandboxPolicy.WritablePaths, []string{opTemp}) {
			t.Fatalf("read_only_sweep WritablePaths = %v, want [%s]", prof.SandboxPolicy.WritablePaths, opTemp)
		}
		if !slices.Contains(prof.SandboxPolicy.ReadOnlyPaths, managedPiDir) {
			t.Fatalf("read_only_sweep ReadOnlyPaths missing real managedPiDir %q: %v", managedPiDir, prof.SandboxPolicy.ReadOnlyPaths)
		}
	})
}
