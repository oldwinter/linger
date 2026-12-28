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

func TestPreparedZeroValueAndEmptySubcommandFailClosed(t *testing.T) {
	var zero Prepared
	if _, err := zero.Args([]string{"status"}); err == nil {
		t.Fatal("expected zero-value Prepared.Args to fail closed")
	}
	var nilPrepared *Prepared
	if _, err := nilPrepared.Args([]string{"status"}); err == nil {
		t.Fatal("expected nil Prepared.Args to fail closed")
	}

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
	prepared, err := Prepare(context.Background(), dir, env, nil)
	if err != nil {
		t.Fatalf("Prepare() error: %v", err)
	}
	for _, bad := range [][]string{nil, {""}, {"   "}} {
		if _, err := prepared.Args(bad); err == nil {
			t.Fatalf("prepared.Args(%v) unexpectedly succeeded; want missing subcommand error", bad)
		}
		if _, err := Args(context.Background(), dir, env, bad); err == nil {
			t.Fatalf("Args(%v) unexpectedly succeeded; want missing subcommand error", bad)
		}
	}
	if _, err := Args(context.Background(), dir, env, []string{"--no-pager", ""}); err == nil {
		t.Fatal("Args([--no-pager, \"\"]) unexpectedly succeeded; want missing subcommand error")
	}
}

func TestIndexOnlyArgsAllowlistAndEqualsFilterConfig(t *testing.T) {
	disallowedGlobals := []struct {
		name          string
		globalArgs    []string
		wantErrSubstr string
	}{
		{name: "config_override", globalArgs: []string{"-c", "core.fsmonitor=true"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "exec_path", globalArgs: []string{"--exec-path=/tmp"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "git_dir", globalArgs: []string{"--git-dir=/tmp"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "config_env", globalArgs: []string{"--config-env=core.fsmonitor=FOO"}, wantErrSubstr: "unsupported read-only git global option"},
		{name: "dangling_C", globalArgs: []string{"-C"}, wantErrSubstr: "missing -C directory"},
		{name: "attached_C", globalArgs: []string{"-Cselected"}, wantErrSubstr: "unsupported read-only git global option"},
	}
	for _, tc := range disallowedGlobals {
		t.Run("reject_global_"+tc.name, func(t *testing.T) {
			if _, err := IndexOnlyArgs(tc.globalArgs, "ls-files", "-z"); err == nil {
				t.Fatalf("IndexOnlyArgs(%v, ls-files, -z) unexpectedly succeeded", tc.globalArgs)
			} else if !strings.Contains(err.Error(), tc.wantErrSubstr) {
				t.Fatalf("IndexOnlyArgs(%v) err=%q, want substring %q", tc.globalArgs, err.Error(), tc.wantErrSubstr)
			}
		})
	}

	for _, badSub := range []string{"diff", "show", "status", "log", "blame", "", "   ", "-c"} {
		t.Run("reject_sub_"+badSub, func(t *testing.T) {
			if _, err := IndexOnlyArgs(nil, badSub); err == nil {
				t.Fatalf("IndexOnlyArgs(nil, %q) unexpectedly succeeded", badSub)
			}
		})
	}

	for _, badFlag := range []string{"-m", "--modified", "--eol", "--recurse-submodules", "--others", "--ext-diff", "--textconv", "--show-signature"} {
		t.Run("reject_flag_"+badFlag, func(t *testing.T) {
			if _, err := IndexOnlyArgs(nil, "ls-files", badFlag, "-z"); err == nil {
				t.Fatalf("IndexOnlyArgs(nil, ls-files, %q, -z) unexpectedly succeeded", badFlag)
			}
		})
	}

	args, err := IndexOnlyArgs([]string{"--no-pager", "--literal-pathspecs", "-C", "selected"}, "ls-files", "--cached", "-z", "--", "app.txt")
	if err != nil {
		t.Fatalf("IndexOnlyArgs(valid) unexpected error: %v", err)
	}
	for _, want := range []string{
		"--no-pager",
		"--no-optional-locks",
		"core.fsmonitor=false",
		"diff.external=",
		"core.pager=cat",
		"core.hooksPath=" + os.DevNull,
		"core.sshCommand=false",
		"credential.helper=",
		"protocol.ext.allow=never",
		"log.showSignature=false",
		"gpg.program=false",
		"gpg.ssh.program=false",
		"gpg.x509.program=false",
		"--literal-pathspecs",
		"-C",
		"selected",
		"ls-files",
		"--cached",
		"-z",
		"--",
		"app.txt",
	} {
		if !slices.Contains(args, want) {
			t.Errorf("IndexOnlyArgs missing %q in %v", want, args)
		}
	}

	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	repo := t.TempDir()
	env := append(os.Environ(),
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	run := func(gitArgs ...string) {
		t.Helper()
		c := exec.Command("git", gitArgs...)
		c.Dir = repo
		c.Env = env
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", gitArgs, err, out)
		}
	}
	run("init", "-q")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("line1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	run("add", "app.txt")
	run("commit", "-q", "-m", "init")
	run("config", "filter.example=archive.required", "false")
	marker := filepath.Join(t.TempDir(), "pwned")
	quotedMarker := "'" + strings.ReplaceAll(filepath.ToSlash(marker), "'", `'\''`) + "'"
	run("config", "core.fsmonitor", "echo PWNED > "+quotedMarker+"; :")

	// Full driver-discovery Args fails on '=' in filter subsection, whereas
	// IndexOnlyArgs succeeds for ls-files -z while still blocking core.fsmonitor.
	if _, err := Args(context.Background(), repo, env, []string{"ls-files", "-z"}); err == nil {
		t.Fatal("expected Args() driver discovery to reject '=' in filter subsection")
	}
	lsArgs, err := IndexOnlyArgs(nil, "ls-files", "-z")
	if err != nil {
		t.Fatalf("IndexOnlyArgs(ls-files -z): %v", err)
	}
	lsCmd := exec.Command("git", lsArgs...)
	lsCmd.Dir = repo
	lsCmd.Env = env
	out, err := lsCmd.Output()
	if err != nil {
		t.Fatalf("git %v failed: %v", lsArgs, err)
	}
	if string(out) != "app.txt\x00" {
		t.Fatalf("ls-files output = %q, want %q", string(out), "app.txt\x00")
	}
	if _, statErr := os.Stat(marker); !os.IsNotExist(statErr) {
		t.Fatalf("expected core.fsmonitor marker not to exist, stat err=%v", statErr)
	}
}
