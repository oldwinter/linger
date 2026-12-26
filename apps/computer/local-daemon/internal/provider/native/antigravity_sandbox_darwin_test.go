//go:build darwin

package native

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityReadOnlySweepSeatbeltProfileOrdering(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	hookDir := filepath.Join(root, "hooks")
	opTemp := filepath.Join(root, "op-temp")
	realRuntimeHome := filepath.Join(root, "runtime-home")
	realAppData := localworkspace.AntigravityAppDataDir(realRuntimeHome)
	for _, dir := range []string{workDir, hookDir, opTemp, realAppData} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range antigravityBootstrapFiles {
		if err := os.WriteFile(filepath.Join(realAppData, name), []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	env, err := prepareAntigravityLaunchEnv(t.Context(), Profile{
		SandboxPolicy: &sandbox.Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{workDir, realRuntimeHome},
			WritablePaths: []string{opTemp},
		},
	}, RunSpec{
		Dir:         workDir,
		RuntimeHome: realRuntimeHome,
	}, hookDir, []string{"--add-dir", hookDir})
	if err != nil {
		t.Fatalf("prepareAntigravityLaunchEnv: %v", err)
	}
	t.Cleanup(func() {
		if env.cleanup != nil {
			_ = env.cleanup()
		}
	})

	profile, err := sandbox.BuildSeatbeltProfile(*env.sandboxPolicy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}
	if !strings.Contains(profile, "(deny file-write*)") {
		t.Fatalf("Seatbelt profile missing global (deny file-write*):\n%s", profile)
	}
	resolvedOpTemp := canonicalAntigravityPath(opTemp)
	allowClause := fmt.Sprintf("(subpath %q)", resolvedOpTemp)
	allowIdx := strings.Index(profile, allowClause)
	if allowIdx < 0 {
		t.Fatalf("Seatbelt profile missing writable opTemp clause %s:\n%s", allowClause, profile)
	}

	sweepAppData := localworkspace.AntigravityAppDataDir(env.runtimeHome)
	mustDenyAfterAllow := []string{workDir, hookDir, realRuntimeHome}
	for _, name := range antigravityBootstrapFiles {
		mustDenyAfterAllow = append(mustDenyAfterAllow, filepath.Join(sweepAppData, name))
	}
	mustDenyAfterAllow = append(mustDenyAfterAllow, filepath.Join(sweepAppData, localworkspace.AntigravityCacheDir, localworkspace.AntigravityKeyringUnavailableFile))
	for _, rawPath := range mustDenyAfterAllow {
		resolved := canonicalAntigravityPath(rawPath)
		denyClause := fmt.Sprintf("(deny file-write* (subpath %q) (literal %q))", resolved, resolved)
		denyIdx := strings.Index(profile, denyClause)
		if denyIdx < 0 {
			t.Fatalf("Seatbelt profile missing deny clause %s:\n%s", denyClause, profile)
		}
		if denyIdx <= allowIdx {
			t.Fatalf("Seatbelt last-match-wins violated: deny clause %s (idx %d) appeared before allow opTemp (idx %d)", denyClause, denyIdx, allowIdx)
		}
	}

	if _, statErr := os.Stat("/usr/bin/sandbox-exec"); statErr == nil {
		out, runErr := exec.Command("/usr/bin/sandbox-exec", "-p", profile, "/usr/bin/true").CombinedOutput()
		if runErr != nil && !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Fatalf("sandbox-exec rejected generated SBPL profile: %v\noutput:\n%s\nprofile:\n%s", runErr, out, profile)
		}
	}
}
