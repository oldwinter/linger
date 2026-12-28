//go:build darwin

package provider

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
)

func TestGitGatewayLeaseGitConfigWorksInsideSeatbelt(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable")
	}
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workspace := filepath.Join(root, "workspace")
	operationTemp := filepath.Join(root, "operation-temp")
	leaseDir := filepath.Join(root, "lease")
	gitConfigDir := filepath.Join(leaseDir, "gitconfig")
	for _, dir := range []string{hostHome, workspace, operationTemp, gitConfigDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(hostHome, ".gitconfig"), []byte("[user]\n\tname = Host Secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	globalConfig := filepath.Join(gitConfigDir, "config")
	if err := os.WriteFile(globalConfig, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	authHeader := filepath.Join(leaseDir, "auth-header")
	if err := os.WriteFile(authHeader, []byte("Authorization: Bearer lx_gitcap_test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workspace,
		Environment:      map[string]string{"XDG_CONFIG_HOME": filepath.Join(root, "xdg")},
		GitGateway:       &GitGatewayBinding{GlobalConfigPath: globalConfig, AuthHeaderPath: authHeader},
	}
	policy, _, err := buildOperationSandboxPolicy(spec, false, hostHome, filepath.Join(root, "runtime-home"), operationTemp, "", "", "", nil)
	if err != nil {
		t.Fatalf("buildOperationSandboxPolicy: %v", err)
	}
	if policy == nil {
		t.Fatal("gateway sandbox policy is nil")
	}
	if !slices.Contains(policy.DeniedPaths, filepath.Join(hostHome, ".gitconfig")) {
		t.Fatalf("host git config is not denied: %v", policy.DeniedPaths)
	}
	for _, systemConfig := range []string{
		"/etc/gitconfig",
		"/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
		"/usr/local/etc/gitconfig",
		"/opt/homebrew/etc/gitconfig",
	} {
		if !slices.Contains(policy.DeniedPaths, systemConfig) {
			t.Fatalf("system git config %q is not denied: %v", systemConfig, policy.DeniedPaths)
		}
	}
	if !slices.Contains(policy.WritablePaths, gitConfigDir) {
		t.Fatalf("lease config directory is not writable: %v", policy.WritablePaths)
	}
	if !slices.Contains(policy.ReadOnlyPaths, authHeader) {
		t.Fatalf("auth header is not read-only: %v", policy.ReadOnlyPaths)
	}
	env := map[string]string{
		"HOME":                                hostHome,
		"PATH":                                os.Getenv("PATH"),
		"GIT_CONFIG_GLOBAL":                   globalConfig,
		"GIT_CONFIG_NOSYSTEM":                 "1",
		"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE": authHeader,
	}
	script := `set -eu
git config --global user.name "Sandbox Test"
git config --global user.email "sandbox@example.com"
git init -q
printf 'ok\n' > file.txt
git add file.txt
git commit -qm initial
if cat "$HOME/.gitconfig" >/dev/null 2>&1; then exit 10; fi
if cat /etc/gitconfig >/dev/null 2>&1; then exit 12; fi
if cat /Library/Developer/CommandLineTools/usr/share/git-core/gitconfig >/dev/null 2>&1; then exit 13; fi
if printf bad > "$LINGER_GIT_GATEWAY_AUTH_HEADER_FILE" 2>/dev/null; then exit 11; fi
test "$(git config --global user.name)" = "Sandbox Test"
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd, err := sandbox.WrapCommand(ctx, *policy, "/bin/sh", "-c", script)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Dir = workspace
	cmd.Env = make([]string, 0, len(env))
	for key, value := range env {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Seatbelt Git gateway probe failed: %v\n%s", err, output)
	}
}
