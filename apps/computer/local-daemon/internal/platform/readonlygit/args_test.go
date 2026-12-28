package readonlygit

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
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

func TestPrepareValidatesGlobalArgsAllowlist(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	selected := filepath.Join(root, "selected")
	env := append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1", "FOO=true")
	cmd := exec.Command("git", "init", "-q", selected)
	cmd.Env = env
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}

	rejected := []struct {
		name          string
		globalArgs    []string
		wantErrSubstr string
	}{
		{name: "config_override_fsmonitor", globalArgs: []string{"-c", "core.fsmonitor=true"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "config_override_after_allowlisted", globalArgs: []string{"--no-pager", "-c", "core.fsmonitor=true"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "exec_path", globalArgs: []string{"--exec-path=/tmp"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "git_dir", globalArgs: []string{"--git-dir=/tmp"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "config_env", globalArgs: []string{"--config-env=core.fsmonitor=FOO"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "dangling_C", globalArgs: []string{"-C"}, wantErrSubstr: "missing -C directory"},
		{name: "dangling_C_after_valid_C", globalArgs: []string{"-C", "selected", "-C"}, wantErrSubstr: "missing -C directory"},
		{name: "attached_C", globalArgs: []string{"-Cselected"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "subcommand_as_global", globalArgs: []string{"status"}, wantErrSubstr: "unsupported read-only git global option"},
	}
	for _, tc := range rejected {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if _, err := Prepare(context.Background(), root, env, tc.globalArgs); err == nil {
				t.Fatalf("Prepare(%v) unexpectedly succeeded; want fail-closed error", tc.globalArgs)
			} else if !strings.Contains(err.Error(), tc.wantErrSubstr) {
				t.Fatalf("Prepare(%v) error = %q, want substring %q", tc.globalArgs, err.Error(), tc.wantErrSubstr)
			}
		})
	}

	validCases := []struct {
		name       string
		globalArgs []string
	}{
		{name: "nil", globalArgs: nil},
		{name: "no_pager", globalArgs: []string{"--no-pager"}},
		{name: "literal_pathspecs", globalArgs: []string{"--literal-pathspecs"}},
		{name: "dash_C", globalArgs: []string{"-C", "selected"}},
		{name: "combined_allowlisted", globalArgs: []string{"--no-pager", "--literal-pathspecs", "-C", "selected"}},
	}
	for _, tc := range validCases {
		t.Run("accept_"+tc.name, func(t *testing.T) {
			prepared, err := Prepare(context.Background(), root, env, tc.globalArgs)
			if err != nil {
				t.Fatalf("Prepare(%v) unexpected error: %v", tc.globalArgs, err)
			}
			args, err := prepared.Args([]string{"status", "--porcelain"})
			if err != nil {
				t.Fatalf("prepared.Args(status) error: %v", err)
			}
			for _, want := range []string{"--no-pager", "--no-optional-locks", "core.fsmonitor=false", "core.hooksPath=" + os.DevNull, "protocol.ext.allow=never"} {
				if !slices.Contains(args, want) {
					t.Errorf("prepared args missing hardened flag %q: %v", want, args)
				}
			}
		})
	}
}
