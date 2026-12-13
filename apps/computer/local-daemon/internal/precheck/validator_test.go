package precheck

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func setupTestGrantRoot(t *testing.T) (string, string) {
	t.Helper()
	outer := t.TempDir()
	grant := filepath.Join(outer, "workspace")
	sub := filepath.Join(grant, "src")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatalf("mkdir grant: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "README.md"), []byte("# repo\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "package.json"), []byte(`{"name":"demo","version":"1.2.3"}`), 0o644); err != nil {
		t.Fatalf("write package.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outer, "secret.txt"), []byte("top-secret\n"), 0o644); err != nil {
		t.Fatalf("write outer secret: %v", err)
	}
	return outer, grant
}

func TestParseAndValidateAcceptsSafeReadOnlyCommands(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	cases := []struct {
		name      string
		cmd       string
		wantCount int
	}{
		{"git_status", "git status --porcelain", 1},
		{"git_log_single_quoted_format", "git log -n 5 --format='%h %s'", 1},
		{"git_diff_stat", "git diff --stat", 1},
		{"git_rev_parse", "git rev-parse HEAD", 1},
		{"git_branch_all", "git branch -a", 1},
		{"git_ls_files", "git ls-files", 1},
		{"git_blame_safe", "git blame -L 1,10 README.md", 1},
		{"git_C_inside_grant", "git -C src status --short", 1},
		{"gh_pr_list", "gh pr list --state open --json number,title", 1},
		{"gh_issue_view", "gh issue view 42", 1},
		{"gh_run_list", "gh run list --status failure", 1},
		{"gh_pr_checks", "gh pr checks 12", 1},
		{"gh_api_get", "gh api repos/oldwinter/linger/pulls", 1},
		{"teamhub_read_only", "teamhub docs list", 1},
		{"ls_basic", "ls -la src", 1},
		{"stat_file", "stat README.md", 1},
		{"test_file_exists", "test -f README.md", 1},
		{"bracket_dir_exists", "[ -d src ]", 1},
		{"bracket_negated", "[ ! -f missing.txt ]", 1},
		{"jq_read_file", "jq -r '.version' package.json", 1},
		{"true_builtin", "true", 1},
		{"false_builtin", "false", 1},
		{"chain_and", "test -f README.md && git status --porcelain", 2},
		{"chain_or_stderr", "git diff --quiet 2>/dev/null || git status --short 2>&1", 2},
		{"chain_semicolon", "ls -1 src; true", 2},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			parsed, err := ParseAndValidate(tc.cmd, grant)
			if err != nil {
				t.Fatalf("ParseAndValidate(%q) rejected unexpectedly: %v", tc.cmd, err)
			}
			if len(parsed) != tc.wantCount {
				t.Fatalf("ParseAndValidate(%q) clauses=%d, want %d", tc.cmd, len(parsed), tc.wantCount)
			}
		})
	}
}

func TestParseAndValidateRejectsUnsafeShellConstructsAndMutations(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	cases := []struct {
		name string
		cmd  string
	}{
		{"empty", "   "},
		{"pipe", "git status | grep modified"},
		{"redirect_stdout", "git status > out.txt"},
		{"redirect_append", "ls >> out.txt"},
		{"redirect_stdin", "jq '.' < package.json"},
		{"redirect_stderr_file", "git status 2>err.txt"},
		{"redirect_stderr_mid_clause", "git 2>&1 status"},
		{"background_ampersand", "git status &"},
		{"background_between_commands", "ls & true"},
		{"command_substitution_dollar", "git log $(whoami)"},
		{"command_substitution_backtick", "git log `whoami`"},
		{"double_quotes", `git log --grep "fix"`},
		{"double_quotes_jq", `jq ".version" package.json`},
		{"subshell_parens", "(git status)"},
		{"brace_group", "{ git status; }"},
		{"env_var_expansion", "ls $HOME"},
		{"glob_star", "ls *.md"},
		{"glob_question", "ls README.?d"},
		{"tilde_home", "ls ~"},
		{"newline", "git status\nrm -rf /"},
		{"carriage_return", "git status\rtrue"},
		{"nul_byte", "git status\x00"},
		{"smart_quote", "ls \u201csrc\u201d"},
		{"unterminated_single_quote", "jq '.version package.json"},
		{"inline_env_assignment", "FOO=bar git status"},
		{"path_qualified_binary", "/usr/bin/git status"},
		{"relative_executable", "./run.sh"},
		{"non_allowlisted_rm", "rm -rf ."},
		{"non_allowlisted_cat", "cat README.md"},
		{"non_allowlisted_sh", "sh -c true"},
		{"non_allowlisted_curl", "curl https://example.test"},
		{"git_config_injection", "git -c core.sshCommand=evil status"},
		{"git_push_mutating", "git push origin main"},
		{"git_checkout_mutating", "git checkout -b evil"},
		{"git_branch_delete", "git branch -D main"},
		{"git_branch_create", "git branch new-branch"},
		{"git_dir_escape", "git --git-dir=/etc status"},
		{"git_C_escape", "git -C .. status"},
		{"gh_pr_create", "gh pr create --title x --body y"},
		{"gh_api_post", "gh api -X POST repos/oldwinter/linger/issues"},
		{"gh_api_field_write", "gh api -f title=evil repos/oldwinter/linger/issues"},
		{"gh_api_raw_field_file", "gh api -F body=@/etc/passwd repos/oldwinter/linger/issues"},
		{"jq_from_file", "jq -f filter.jq package.json"},
		{"jq_env_var", "jq '$ENV' package.json"},
		{"jq_env_func", "jq 'env' package.json"},
		{"jq_missing_file_stdin", "jq '.version'"},
		{"teamhub_mutating_send", "teamhub send --room r1 --body hi"},
		{"teamhub_mutating_suggest", "teamhub agent suggest --title hi"},
		{"trailing_operator_and", "true &&"},
		{"trailing_operator_or", "true ||"},
		{"leading_operator", "&& true"},
		{"empty_semicolon_clause", "true;; true"},
		{"unclosed_bracket", "[ -f README.md"},
		{"true_with_args", "true extra"},
		{"path_traversal_ls", "ls ../secret.txt"},
		{"path_traversal_stat", "stat ../secret.txt"},
		{"path_traversal_test", "test -f ../secret.txt"},
		{"path_traversal_jq", "jq '.version' ../secret.txt"},
		{"absolute_path_escape", "ls /etc"},
		{"protected_env_file", "stat .env"},
		{"protected_env_local", "test -f .env.local"},
		{"protected_ssh_dir", "ls .ssh"},
		{"protected_teamhub_dir", "ls .teamhub"},
		// #1149: git blame --contents workspace/dotenv escape and gh api dot-path GraphQL bypasses.
		{"git_blame_contents_eq_outside", "git blame --contents=../secret.txt README.md"},
		{"git_blame_contents_space_outside", "git blame --contents ../secret.txt README.md"},
		{"git_blame_contents_eq_abs", "git blame --contents=/etc/passwd README.md"},
		{"git_blame_contents_eq_dotenv", "git blame --contents=.env README.md"},
		{"git_blame_contents_space_dotenv", "git blame --contents .env README.md"},
		{"git_blame_contents_abbrev_con", "git blame --con=../secret.txt README.md"},
		{"git_blame_ignore_revs_file_outside", "git blame --ignore-revs-file=../secret.txt README.md"},
		{"git_blame_ignore_revs_abbrev", "git blame --ignore-revs=.env README.md"},
		{"git_blame_mailmap", "git blame --mailmap README.md"},
		{"git_ls_files_pathspec_from_file", "git ls-files --pathspec-from-file=../secret.txt"},
		{"git_ls_files_short_X", "git ls-files -X ../secret.txt"},
		{"git_show_head_dotenv", "git show HEAD:.env"},
		{"git_show_head_parent_escape", "git show HEAD:../secret.txt"},
		{"gh_api_dot_graphql", "gh api ./graphql"},
		{"gh_api_parent_graphql", "gh api /repos/../graphql"},
		{"gh_api_url_parent_graphql", "gh api https://api.github.com/repos/../graphql"},
		{"gh_api_url_dot_graphql", "gh api https://api.github.com/./graphql"},
		{"gh_api_url_encoded_parent_graphql", "gh api https://api.github.com/repos/%2e%2e/graphql"},
		{"gh_api_double_dash_dot_graphql", "gh api -- ./graphql"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if parsed, err := ParseAndValidate(tc.cmd, grant); err == nil {
				t.Fatalf("ParseAndValidate(%q) unexpectedly succeeded: %+v", tc.cmd, parsed)
			}
		})
	}
}

func TestConfinePathRejectsSymlinkEscape(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	outer, grant := setupTestGrantRoot(t)
	escapeLink := filepath.Join(grant, "escape.txt")
	if err := os.Symlink(filepath.Join(outer, "secret.txt"), escapeLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	if _, err := ParseAndValidate("stat escape.txt", grant); err == nil {
		t.Fatal("expected symlink pointing outside WorkspaceGrant to be rejected")
	} else if !strings.Contains(strings.ToLower(err.Error()), "escapes workspace grant") {
		t.Fatalf("unexpected error for symlink escape: %v", err)
	}
}
