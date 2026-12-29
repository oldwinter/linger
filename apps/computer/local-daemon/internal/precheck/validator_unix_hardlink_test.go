//go:build unix

package precheck

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestConfinePathAndRunRejectUnixHardlinksAndSymlinkBypasses(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	grant := filepath.Join(outer, "workspace")
	outside := filepath.Join(outer, "outside")
	subdir := filepath.Join(grant, "subdir")
	nestedDir := filepath.Join(subdir, "nested")
	dotGit := filepath.Join(grant, ".git")

	for _, dir := range []string{nestedDir, dotGit, outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	const (
		outsideCanary = "UNIX_OUTSIDE_SECRET_3106"
		dotenvCanary  = "UNIX_DOTENV_SECRET_3106"
		gitCanary     = "UNIX_GIT_SECRET_3106"
	)

	files := map[string]string{
		filepath.Join(outside, "secret.json"): `{"secret":"` + outsideCanary + `"}` + "\n",
		filepath.Join(grant, ".env"):          `{"token":"` + dotenvCanary + `"}` + "\n",
		filepath.Join(dotGit, "config"):       `{"git_secret":"` + gitCanary + `"}` + "\n",
		filepath.Join(grant, "README.md"):     "# workspace readme\n",
		filepath.Join(grant, "package.json"):  `{"name":"demo","version":"1.2.3"}` + "\n",
		filepath.Join(subdir, "notes.json"):   `{"ok":true}` + "\n",
	}
	for p, content := range files {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	// Hardlinks targeting protected .env and outside secrets.
	if err := os.Link(filepath.Join(grant, ".env"), filepath.Join(grant, "hl_env.json")); err != nil {
		t.Fatalf("os.Link(.env, hl_env.json): %v", err)
	}
	if err := os.Link(filepath.Join(outside, "secret.json"), filepath.Join(grant, "hl_outside.json")); err != nil {
		t.Fatalf("os.Link(outside/secret.json, hl_outside.json): %v", err)
	}
	if err := os.Link(filepath.Join(grant, ".env"), filepath.Join(subdir, "hl_env.json")); err != nil {
		t.Fatalf("os.Link(.env, subdir/hl_env.json): %v", err)
	}
	if err := os.Link(filepath.Join(grant, ".env"), filepath.Join(grant, "README.md ")); err != nil {
		t.Fatalf("os.Link(.env, 'README.md '): %v", err)
	}

	// Symlinks covering outside dir, .git, hardlink indirection, dangling, loop,
	// in-grant regular file, and in-grant directory.
	symlinks := map[string]string{
		filepath.Join(grant, "sym_out"):      outside,
		filepath.Join(grant, "sym_git"):      dotGit,
		filepath.Join(grant, "sym_dangling"): filepath.Join(outside, "does_not_exist_dir"),
		filepath.Join(grant, "sym_hl.json"):  filepath.Join(grant, "hl_outside.json"),
		filepath.Join(grant, "sym_file"):     filepath.Join(grant, "README.md"),
		filepath.Join(grant, "sym_subdir"):   subdir,
		filepath.Join(grant, "sym_loop_a"):   filepath.Join(grant, "sym_loop_b"),
		filepath.Join(grant, "sym_loop_b"):   filepath.Join(grant, "sym_loop_a"),
	}
	for link, target := range symlinks {
		if err := os.Symlink(target, link); err != nil {
			t.Fatalf("os.Symlink(%s -> %s): %v", link, target, err)
		}
	}

	rejectedPaths := []struct {
		name string
		raw  string
	}{
		{"hardlink_dotenv", "hl_env.json"},
		{"hardlink_outside", "hl_outside.json"},
		{"nested_hardlink_dotenv", "subdir/hl_env.json"},
		{"trailing_space_hardlink_dotenv", "README.md "},
		{"symlink_to_hardlink", "sym_hl.json"},
		{"symlink_dir_containing_hardlink", "sym_subdir/hl_env.json"},
		{"symlink_outside_direct", "sym_out"},
		{"symlink_outside_file", "sym_out/secret.json"},
		{"symlink_outside_missing_tail", "sym_out/does_not_exist.json"},
		{"symlink_git_direct", "sym_git"},
		{"symlink_git_config", "sym_git/config"},
		{"symlink_git_missing_tail", "sym_git/does_not_exist"},
		{"dangling_symlink_direct", "sym_dangling"},
		{"dangling_symlink_child", "sym_dangling/child.json"},
		{"symlink_loop_direct", "sym_loop_a"},
		{"symlink_loop_child", "sym_loop_a/child.json"},
		{"nondir_intermediate_regular", "README.md/child.txt"},
		{"nondir_intermediate_symlink_file", "sym_file/child.txt"},
	}

	for _, tc := range rejectedPaths {
		t.Run("confine_reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if resolved, err := ConfinePath(grant, tc.raw); err == nil {
				t.Fatalf("ConfinePath(%q) unexpectedly succeeded: %q", tc.raw, resolved)
			}
		})
	}

	canaries := []string{outsideCanary, dotenvCanary, gitCanary}
	rejectedCommands := []struct {
		name string
		cmd  string
	}{
		{"test_f_hl_env", "test -f hl_env.json"},
		{"test_f_hl_outside", "test -f hl_outside.json"},
		{"test_r_hl_env", "test -r hl_env.json"},
		{"test_s_hl_env", "test -s hl_env.json"},
		{"bracket_not_f_hl_env", "[ ! -f hl_env.json ]"},
		{"ls_hl_env", "ls hl_env.json"},
		{"stat_hl_env", "stat hl_env.json"},
		{"stat_trailing_space_hl", "stat 'README.md '"},
		{"jq_hl_env", "jq . hl_env.json"},
		{"jq_hl_outside", "jq . hl_outside.json"},
		{"jq_sym_hl", "jq . sym_hl.json"},
		{"jq_sym_subdir_hl_env", "jq . sym_subdir/hl_env.json"},
		{"test_f_sym_out_secret", "test -f sym_out/secret.json"},
		{"test_f_sym_out_missing", "test -f sym_out/does_not_exist.json"},
		{"test_d_sym_out", "test -d sym_out"},
		{"test_f_sym_git_config", "test -f sym_git/config"},
		{"ls_sym_out", "ls sym_out"},
		{"stat_sym_git", "stat sym_git"},
		{"jq_sym_out_secret", "jq . sym_out/secret.json"},
		{"git_C_sym_out", "git -C sym_out status"},
		{"git_C_subdir_hl", "git -C subdir diff hl_env.json notes.json"},
		{"test_f_nondir_child", "test -f README.md/child.txt"},
		{"test_f_sym_file_child", "test -f sym_file/child.txt"},
	}

	for _, tc := range rejectedCommands {
		t.Run("run_reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if parsed, err := ParseAndValidate(tc.cmd, grant); err == nil {
				t.Fatalf("ParseAndValidate(%q) unexpectedly succeeded: %+v", tc.cmd, parsed)
			}
			res, err := Run(context.Background(), Request{
				Command:   tc.cmd,
				GrantRoot: grant,
				Timeout:   5 * time.Second,
			})
			if err != nil {
				t.Fatalf("Run(%q) returned unexpected err: %v", tc.cmd, err)
			}
			if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("Run(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", tc.cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			for _, canary := range canaries {
				if strings.Contains(combined, canary) {
					t.Fatalf("Run(%q) leaked canary %q: %q", tc.cmd, canary, combined)
				}
			}
		})
	}

	// Positive controls: single-link files, multi-link Unix directories, missing
	// files/tails, and safe in-grant symlinks must continue to work.
	allowedPaths := []struct {
		name string
		raw  string
	}{
		{"grant_root_dot", "."},
		{"regular_readme", "README.md"},
		{"regular_package_json", "package.json"},
		{"subdir_with_child_nlink_ge_2", "subdir"},
		{"subdir_nested", "subdir/nested"},
		{"subdir_notes_json", "subdir/notes.json"},
		{"missing_file", "missing.txt"},
		{"missing_nested_tail", "subdir/no_such_dir/future.txt"},
		{"in_grant_symlink_to_regular", "sym_file"},
		{"in_grant_symlink_to_dir", "sym_subdir"},
		{"in_grant_symlink_dir_child", "sym_subdir/notes.json"},
		{"in_grant_symlink_dir_missing_tail", "sym_subdir/future.json"},
	}

	for _, tc := range allowedPaths {
		t.Run("confine_allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ConfinePath(grant, tc.raw); err != nil {
				t.Fatalf("ConfinePath(%q) rejected benign in-grant path: %v", tc.raw, err)
			}
		})
	}

	allowedRunCases := []struct {
		name       string
		cmd        string
		wantPassed bool
	}{
		{"test_f_readme", "test -f README.md", true},
		{"test_d_subdir", "test -d subdir", true},
		{"test_f_sym_subdir_notes", "test -f sym_subdir/notes.json", true},
		{"bracket_not_f_missing", "[ ! -f missing.txt ]", true},
		{"test_f_missing_false", "test -f missing.txt", false},
	}

	for _, tc := range allowedRunCases {
		t.Run("run_allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			res, err := Run(context.Background(), Request{
				Command:   tc.cmd,
				GrantRoot: grant,
				Timeout:   5 * time.Second,
			})
			if err != nil {
				t.Fatalf("Run(%q) unexpected err: %v", tc.cmd, err)
			}
			if res.RejectedByPolicy {
				t.Fatalf("Run(%q) unexpectedly rejected by policy: %+v", tc.cmd, res)
			}
			if res.Passed != tc.wantPassed {
				t.Fatalf("Run(%q) Passed=%v, want %v (%+v)", tc.cmd, res.Passed, tc.wantPassed, res)
			}
		})
	}

	if _, err := exec.LookPath("jq"); err == nil {
		res, err := Run(context.Background(), Request{
			Command:   "jq -r '.version' package.json",
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil || res.RejectedByPolicy || !res.Passed || strings.TrimSpace(res.Output) != "1.2.3" {
			t.Fatalf("Run(jq package.json) failed: res=%+v err=%v", res, err)
		}
	}
}
