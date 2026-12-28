package readonlygit

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func TestDriverOverridesUseSelectedWorktree(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "selected")
	env := append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	cmd := exec.Command("git", "init", "-q", dir)
	cmd.Env = env
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	conf := filepath.Join(dir, ".git", "config")
	if err := os.WriteFile(conf, []byte("[filter \"MixedCase\"]\nclean=unused\nprocess=unused\n[diff \"MixedCase\"]\ncommand=unused\ntextconv=unused\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	command := []string{"-C", "selected", "blame", "file"}
	args, err := Args(context.Background(), root, env, command)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"filter.MixedCase.clean=", "filter.MixedCase.process=", "diff.MixedCase.command=", "diff.MixedCase.textconv=", "log.showSignature=false", "gpg.program=false", "gpg.ssh.program=false", "gpg.x509.program=false", "--no-textconv"} {
		if !slices.Contains(args, want) {
			t.Errorf("missing %q", want)
		}
	}
	if err := os.WriteFile(conf, []byte("[broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Args(context.Background(), root, env, command); err == nil {
		t.Fatal("configuration error did not stop command")
	}
}

func TestPrepareReusesDriverOverridesAcrossSubcommands(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	env := append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	cmd := exec.Command("git", "init", "-q", dir)
	cmd.Env = env
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	conf := filepath.Join(dir, ".git", "config")
	if err := os.WriteFile(conf, []byte("[filter \"Custom\"]\nclean=false\n[diff \"Custom\"]\ntextconv=false\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	prepared, err := Prepare(context.Background(), dir, env, nil)
	if err != nil {
		t.Fatalf("Prepare() error: %v", err)
	}
	statusArgs, err := prepared.Args([]string{"status", "--porcelain"})
	if err != nil {
		t.Fatalf("prepared.Args(status) error: %v", err)
	}
	for _, want := range []string{"filter.Custom.clean=", "diff.Custom.textconv=", "status", "--porcelain"} {
		if !slices.Contains(statusArgs, want) {
			t.Errorf("status args missing %q: %v", want, statusArgs)
		}
	}
	if _, err := prepared.Args([]string{"status", "-v"}); err == nil {
		t.Fatal("expected prepared.Args to reject forbidden status -v")
	}
	if _, err := prepared.Args([]string{"-c", "core.fsmonitor=true", "status"}); err == nil {
		t.Fatal("expected prepared.Args to reject leading git options")
	}
}
