package precheck

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestConfinePathRejectsCrossOSRootRelativeDriveAndADSBypasses(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	if err := os.MkdirAll(filepath.Join(grant, "dir"), 0o755); err != nil {
		t.Fatalf("mkdir dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "dir", "file.json"), []byte(`{"ok":true}`), 0o644); err != nil {
		t.Fatalf("write dir/file.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "src", "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatalf("write src/main.go: %v", err)
	}

	blocked := []struct {
		name string
		raw  string
	}{
		{"posix_root_etc", "/etc"},
		{"posix_root_etc_passwd", "/etc/passwd"},
		{"root_relative_users", "/Users/victim/secret.json"},
		{"msys_drive_root", "/c/Users/victim/secret.json"},
		{"windows_backslash_root", `\Windows\System32`},
		{"windows_unc_share", `\\server\share\file`},
		{"posix_double_slash_unc", "//server/share/file"},
		{"windows_extended_prefix", `\\?\C:\Windows`},
		{"windows_device_prefix", `\\.\PHYSICALDRIVE0`},
		{"drive_only", "C:"},
		{"drive_relative_dotenv", "C:.env"},
		{"drive_relative_dotenv_local_lower", "c:.env.local"},
		{"drive_relative_secret_json", "D:secret.json"},
		{"drive_relative_subdir_slash_dotenv", "C:sub/.env"},
		{"drive_relative_subdir_backslash_dotenv", `C:sub\.env`},
		{"drive_absolute_backslash", `C:\ws\file.txt`},
		{"drive_absolute_slash", "C:/ws/file.txt"},
		{"drive_relative_readme_lower", "z:README.md"},
		{"ads_stream_colon", "foo.txt:stream"},
		{"ads_nested_stream", "dir/file.json:Zone.Identifier"},
		{"ads_dotenv_data", ".env::$DATA"},
		{"ads_readme_data", "README.md::$DATA"},
		{"ads_drive_dotenv_data", "C:.env::$DATA"},
		{"leading_colon_stream", ":stream"},
		{"backslash_parent_traversal", `..\secret.txt`},
		{"backslash_nested_parent_traversal", `foo\..\bar`},
		{"backslash_traversal_to_dotenv", `sub\..\.env`},
		{"backslash_subdir_dotenv", `sub\.env`},
		{"backslash_subdir_git", `sub\.git\config`},
		{"backslash_subdir_teamhub", `sub\.teamhub\token`},
		{"backslash_subdir_claude", `sub\.claude\settings.json`},
		{"dotenv_trailing_dot", ".env."},
		{"dotenv_trailing_space", ".env "},
		{"dotenv_trailing_dots_and_space", ".env.. "},
		{"dotenv_upper_local", ".ENV.LOCAL"},
		{"dotenv_upper_local_trailing_dot", ".ENV.LOCAL."},
		{"dotenv_subdir_trailing_dot", "sub/.env."},
		{"dotenv_subdir_trailing_space", "sub/.env "},
		{"dotenv_leading_space_segment", "sub/ .env"},
		{"git_trailing_dot", ".git."},
		{"git_trailing_space", ".git "},
		{"teamhub_trailing_dot", ".teamhub."},
		{"teamhub_trailing_space", ".teamhub "},
		{"claude_trailing_dot", ".claude."},
		{"claude_trailing_space", ".claude "},
		{"leading_space_root_path", " /etc"},
		{"leading_space_drive_path", " C:.env"},
		{"grant_root_absolute_path", grant},
	}

	for _, tc := range blocked {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if resolved, err := ConfinePath(grant, tc.raw); err == nil {
				t.Fatalf("ConfinePath(%q) unexpectedly succeeded: %q", tc.raw, resolved)
			}
		})
	}

	allowed := []struct {
		name string
		raw  string
	}{
		{"dot", "."},
		{"readme", "README.md"},
		{"dot_slash_src_main", "./src/main.go"},
		{"subdir_file_json", "dir/file.json"},
		{"missing_nested_relative", "src/nested/future.txt"},
		{"ordinary_env_example", "env.example"},
	}

	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ConfinePath(grant, tc.raw); err != nil {
				t.Fatalf("ConfinePath(%q) rejected legitimate relative path: %v", tc.raw, err)
			}
		})
	}
}

func TestConfinePathRejectsTrailingSpaceSymlinkEscape(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Windows strips trailing spaces from filenames")
	}
	outer, grant := setupTestGrantRoot(t)
	spaceLink := filepath.Join(grant, "README.md ")
	if err := os.Symlink(filepath.Join(outer, "secret.txt"), spaceLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if resolved, err := ConfinePath(grant, "README.md "); err == nil {
		t.Fatalf("ConfinePath(%q) unexpectedly allowed trailing-space symlink escape: %q", "README.md ", resolved)
	}
}

func TestProtectedDotEnvAndColonSegmentGuards(t *testing.T) {
	t.Parallel()

	dotEnvMatches := []string{
		".env",
		".env.",
		".env ",
		".env.. ",
		".ENV.LOCAL",
		".ENV.LOCAL.",
		".env-prod",
		".env_staging",
		".env::$DATA",
		"C:.env",
		"c:.env.local",
		"C:.env.",
		"C:.env ",
		"C:.env::$DATA",
		"C:sub/.env",
		`C:sub\.env`,
		"foo:.env",
		`sub\..\.env`,
		`sub\.env.local`,
		"sub/ .env",
	}
	for _, sample := range dotEnvMatches {
		if !hasProtectedDotEnvSegment(sample) {
			t.Errorf("hasProtectedDotEnvSegment(%q) = false, want true", sample)
		}
	}

	dotEnvNonMatches := []string{
		"",
		".",
		"README.md",
		"./src/main.go",
		"dir/file.json",
		"env.example",
		"src/my.env.go",
		"C:README.md",
	}
	for _, sample := range dotEnvNonMatches {
		if hasProtectedDotEnvSegment(sample) {
			t.Errorf("hasProtectedDotEnvSegment(%q) = true, want false", sample)
		}
	}

	colonProtectedMatches := []string{
		"C:.git",
		"C:.git.",
		"C:.teamhub",
		"C:.teamhub.",
		"C:.claude",
		"C:.claude ",
		"C:.ssh/id_rsa",
		"C:agent/secret",
		"foo:.git",
		"foo:.teamhub.",
		`sub/foo:.claude `,
	}
	for _, sample := range colonProtectedMatches {
		if !hasProtectedColonSegment(sample) {
			t.Errorf("hasProtectedColonSegment(%q) = false, want true", sample)
		}
	}

	colonProtectedNonMatches := []string{
		"README.md",
		"src/main.go",
		"dir/file.json",
		"C:README.md",
	}
	for _, sample := range colonProtectedNonMatches {
		if hasProtectedColonSegment(sample) {
			t.Errorf("hasProtectedColonSegment(%q) = true, want false", sample)
		}
	}
}

func TestParseAndValidateAndRunBlockCrossOSPathEscapesZeroLeak(t *testing.T) {
	t.Parallel()
	outer, grant := setupTestGrantRoot(t)

	const (
		outsideCanary = "OUTSIDE_WIN_BYPASS_CANARY_3025"
		dotenvCanary  = "DOTENV_WIN_BYPASS_CANARY_3025"
	)
	if err := os.WriteFile(filepath.Join(outer, "secret.json"), []byte(`{"secret":"`+outsideCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write outer secret.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, ".env"), []byte("API_KEY="+dotenvCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(grant, "src", "nested"), 0o755); err != nil {
		t.Fatalf("mkdir src/nested: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(grant, "dir"), 0o755); err != nil {
		t.Fatalf("mkdir dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "dir", "file.json"), []byte(`{"version":"2.0.0"}`+"\n"), 0o644); err != nil {
		t.Fatalf("write dir/file.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "src", "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatalf("write src/main.go: %v", err)
	}

	blockedCommands := []struct {
		name string
		cmd  string
	}{
		{"ls_etc", "ls /etc"},
		{"ls_msys_drive", "ls /c/Users/victim/secret.json"},
		{"ls_root_users", "ls /Users/victim/secret.json"},
		{"ls_backslash_root", `ls '\Windows\System32'`},
		{"ls_unc_share", `ls '\\server\share\file'`},
		{"ls_extended_path", `ls '\\?\C:\Windows'`},
		{"ls_drive_relative_dotenv", "ls C:.env"},
		{"ls_drive_relative_dotenv_lower", "ls c:.env.local"},
		{"ls_drive_relative_secret", "ls D:secret.json"},
		{"ls_drive_subdir_slash_dotenv", "ls C:sub/.env"},
		{"ls_drive_subdir_backslash_dotenv", `ls 'C:sub\.env'`},
		{"ls_drive_abs_backslash", `ls 'C:\ws\file.txt'`},
		{"ls_drive_abs_slash", "ls C:/ws/file.txt"},
		{"ls_ads_stream", "ls foo.txt:stream"},
		{"ls_ads_dotenv", `ls '.env::$DATA'`},
		{"ls_dotenv_trailing_dot", "ls .env."},
		{"ls_dotenv_trailing_space", `ls '.env '`},
		{"ls_backslash_traversal_dotenv", `ls 'sub\..\.env'`},
		{"ls_backslash_traversal_rel", `ls 'foo\..\bar'`},
		{"stat_root_users", "stat /Users/victim/secret.json"},
		{"stat_msys_drive", "stat /c/Users/victim/secret.json"},
		{"stat_drive_relative_dotenv", "stat C:.env"},
		{"stat_drive_relative_secret", "stat D:secret.json"},
		{"stat_ads_dotenv", `stat '.env::$DATA'`},
		{"stat_dotenv_trailing_dot", "stat .env."},
		{"stat_dotenv_trailing_space", `stat '.env '`},
		{"jq_etc_passwd", "jq '.' /etc/passwd"},
		{"jq_root_users", "jq '.' /Users/victim/secret.json"},
		{"jq_drive_relative_dotenv", "jq '.' C:.env"},
		{"jq_drive_relative_secret", "jq '.' D:secret.json"},
		{"jq_drive_subdir_backslash_dotenv", `jq '.' 'C:sub\.env'`},
		{"jq_ads_stream", "jq '.' foo.txt:stream"},
		{"jq_dotenv_trailing_dot", "jq '.' .env."},
		{"jq_dotenv_trailing_space", `jq '.' '.env '`},
		{"test_drive_relative_dotenv", "test -f C:.env"},
		{"test_etc_passwd", "test -f /etc/passwd"},
		{"test_drive_relative_secret", "test -f D:secret.json"},
		{"bracket_drive_subdir_dotenv", "[ -f C:sub/.env ]"},
		{"bracket_dotenv_trailing_space", `[ -f '.env ' ]`},
		{"git_C_drive_dotenv", "git -C C:.env status"},
		{"git_C_root_etc", "git -C /etc status"},
		{"git_C_drive_abs", `git -C 'C:\ws' status`},
		{"git_C_nested_root_escape", "git -C src -C /etc status"},
		{"git_C_src_diff_drive_dotenv", "git -C src diff C:.env"},
		{"git_diff_drive_dotenv", "git diff C:.env README.md"},
		{"git_log_L_drive_secret", "git log -L 1,5:D:secret.json"},
		{"git_log_L_drive_dotenv", "git log -L 1,5:C:.env"},
		{"git_log_L_func_drive_secret", "git log -L :SearchFunc:D:secret.json"},
		{"git_ls_files_exclude_parent", "git ls-files -x '../secret'"},
		{"git_ls_files_exclude_backslash_parent", `git ls-files -x '..\secret'`},
		{"git_ls_files_exclude_root", "git ls-files -x '/etc'"},
		{"git_ls_files_exclude_drive_dotenv", "git ls-files -x 'C:.env'"},
		{"git_ls_files_exclude_dotenv", "git ls-files -x '.env'"},
		{"git_ls_files_exclude_glob_dotenv", "git ls-files -x '*.env'"},
		{"git_ls_files_exclude_negated_parent", "git ls-files -x '!../secret'"},
		{"git_ls_files_exclude_negated_dotenv", "git ls-files -x '!.env'"},
		{"git_ls_files_long_exclude_eq_parent", "git ls-files --exclude=../secret"},
		{"git_ls_files_long_exclude_space_drive", "git ls-files --exclude 'C:.env'"},
		{"git_ls_files_exclude_then_drive_pos", "git ls-files -x '*.XML' C:.env"},
		{"git_ls_files_exclude_missing_arg", "git ls-files -x"},
	}

	for _, tc := range blockedCommands {
		t.Run("block/"+tc.name, func(t *testing.T) {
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
			if strings.Contains(combined, outsideCanary) || strings.Contains(combined, dotenvCanary) {
				t.Fatalf("Run(%q) leaked canary in output/detail: %q", tc.cmd, combined)
			}
		})
	}

	safeCommands := []struct {
		name string
		cmd  string
	}{
		{"ls_readme", "ls README.md"},
		{"stat_dot_slash_src_main", "stat ./src/main.go"},
		{"jq_dir_file_json", "jq -r '.version' dir/file.json"},
		{"test_readme", "test -f README.md"},
		{"bracket_src_main", "[ -f ./src/main.go ]"},
		{"git_C_src", "git -C src status --short"},
		{"git_C_chained_nested", "git -C src -C nested status --short"},
		{"git_ls_files_x_glob", "git ls-files -x '*.XML'"},
		{"git_ls_files_x_sticky_glob", "git ls-files -x'*.XML'"},
		{"git_ls_files_bundled_mx_glob", "git ls-files -mx '*.XML'"},
		{"git_ls_files_long_exclude_space", "git ls-files --exclude '*.XML'"},
		{"git_ls_files_long_exclude_eq", "git ls-files --exclude='*.XML'"},
		{"git_ls_files_exclude_standard", "git ls-files --exclude-standard"},
		{"git_log_line_range_safe", "git log -L 1,5:README.md"},
		{"git_log_range_double_dot", "git log main..HEAD"},
	}

	for _, tc := range safeCommands {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseAndValidate(tc.cmd, grant); err != nil {
				t.Fatalf("ParseAndValidate(%q) rejected safe command: %v", tc.cmd, err)
			}
		})
	}
}

func TestParseAndValidateR2CompatibilityAndSecurityRegressions(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	if err := os.WriteFile(filepath.Join(grant, "src", "my.env.go"), []byte("package src\n"), 0o644); err != nil {
		t.Fatalf("write src/my.env.go: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "config.environment.json"), []byte(`{"env":"prod"}`+"\n"), 0o644); err != nil {
		t.Fatalf("write config.environment.json: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(grant, "docs"), 0o755); err != nil {
		t.Fatalf("mkdir docs: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "docs", "guide.md"), []byte("# guide\n"), 0o644); err != nil {
		t.Fatalf("write docs/guide.md: %v", err)
	}

	allowed := []struct {
		name string
		cmd  string
	}{
		// [P2-1] Subcommand-aware non-path option value consumption.
		{"git_log_grep_colon", "git log -1 --oneline --grep fix:"},
		{"git_log_pickaxe_S_colon", "git log -1 --oneline -S TODO:"},
		{"git_log_pickaxe_G_colon", "git log -1 --oneline -G TODO:"},
		{"git_log_pickaxe_I_colon", "git log -1 --oneline -I TODO:"},
		{"git_log_format_drive_like_prefix", "git log --format=X:%s"},
		{"git_log_pretty_bare", "git log --pretty"},
		{"git_show_pretty_bare", "git show --pretty HEAD"},
		{"git_log_pretty_format_colons", "git log --pretty=format:%h:%s"},
		{"git_log_pretty_t_colon", "git log --pretty=t:%s"},
		{"git_log_since_eq_iso", "git log --since=2026-12-28T00:00:00Z"},
		{"git_log_since_space_iso", "git log --since 2026-12-28T00:00:00Z"},
		{"git_log_date_bounds_and_authors", "git log --until 2026-12-28T00:00:00Z --after 2026-01-01T00:00:00Z --before 2026-12-31T23:59:59Z --author alice:bot --committer bob:bot -n 5 --max-count 10"},
		{"git_log_date_format_space", "git log -1 --date format:%Y:%m:%d"},
		{"git_log_grep_then_safe_path", "git log -1 --grep fix: -- README.md"},
		{"git_diff_S_colon", "git diff -S TODO:"},
		{"git_diff_G_colon", "git diff -G TODO:"},
		{"git_blame_L_regex_colon", "git blame -L /https:/,+1 README.md"},
		{"git_blame_L_func_anchor", "git blame -L :^func README.md"},
		{"git_branch_format_space", "git branch --format '%(refname:short)'"},
		{"git_branch_format_eq", "git branch --format='%(refname:short)'"},
		{"git_tag_format_space", "git tag -l --format '%(refname:short)'"},
		{"git_ls_tree_format_space", "git ls-tree --format '%(path)' HEAD"},
		// [P2-2] Proper git -L range and funcname syntax parsing.
		{"git_log_L_regex_colon", "git log -L /https:/,+1:README.md"},
		{"git_log_L_regex_escaped_slashes", `git log -L '/https:\/\//,+1:README.md'`},
		{"git_log_L_end_regex_colon", "git log -L 1,/https:/:README.md"},
		{"git_log_L_both_regex_colons", "git log -L /http:/,/https:/:README.md"},
		{"git_log_L_single_regex_colon", "git log -L /https:/:README.md"},
		{"git_log_L_caret_regex_colon", "git log -L ^/https:/,+1:README.md"},
		{"git_log_L_func_anchor_readme", "git log -L :^func:README.md"},
		{"git_log_L_func_anchor_subpath", "git log -L :^func:src/main.go"},
		{"git_log_L_caret_prefix_func", "git log -L ^:func:README.md"},
		{"git_log_L_func_escaped_colon", `git log -L ':a\:b:README.md'`},
		{"git_log_L_sticky_regex", "git log -L/https:/,+1:README.md"},
		{"git_show_L_regex_colon", "git show -L /https:/,+1:README.md"},
		// [P2-3] Explicit git show object spec splitting.
		{"git_show_head_readme", "git show HEAD:README.md"},
		{"git_show_stage0_readme", "git show :0:README.md"},
		{"git_show_stage1_readme", "git show :1:README.md"},
		{"git_show_stage2_guide", "git show :2:docs/guide.md"},
		{"git_show_stage3_main", "git show :3:src/main.go"},
		{"git_show_head_tilde_guide", "git show HEAD~1:docs/guide.md"},
		{"git_show_head_caret_readme", "git show HEAD^:README.md"},
		{"git_show_origin_main_readme", "git show origin/main:README.md"},
		{"git_show_at_readme", "git show @:README.md"},
		{"git_show_format_and_object", "git show -s --format=X:%s HEAD:README.md"},
		{"git_show_C_src_object", "git -C src show HEAD:my.env.go"},
		// [P3-1] Narrow .env segment matching for ordinary filenames and excludes.
		{"ls_my_env_go", "ls src/my.env.go"},
		{"jq_config_environment_json", "jq . config.environment.json"},
		{"git_ls_files_x_xml", "git ls-files -x '*.XML'"},
		{"git_ls_files_x_my_env_go", "git ls-files -x 'src/my.env.go'"},
		{"git_ls_files_x_config_environment_json", "git ls-files -x 'config.environment.json'"},
		{"git_ls_files_x_glob_environment_json", "git ls-files -x '*.environment.json'"},
	}

	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseAndValidate(tc.cmd, grant); err != nil {
				t.Fatalf("ParseAndValidate(%q) rejected legitimate command: %v", tc.cmd, err)
			}
		})
	}

	blocked := []struct {
		name string
		cmd  string
	}{
		// [P2-1] Fail closed on missing values, option smuggling, and trailing unsafe paths.
		{"git_log_grep_missing_value", "git log --grep"},
		{"git_log_S_missing_value", "git log -S"},
		{"git_log_G_missing_value", "git log -G"},
		{"git_log_since_missing_value", "git log --since"},
		{"git_log_n_missing_value", "git log -n"},
		{"git_log_max_count_missing_value", "git log --max-count"},
		{"git_log_L_missing_value", "git log -L"},
		{"git_blame_L_missing_value", "git blame -L"},
		{"git_log_grep_flag_smuggle_double_dash", "git log --grep -- C:.env"},
		{"git_log_grep_flag_smuggle_L_escape", "git log --grep -L1,10:../secret.txt foo"},
		{"git_log_S_flag_smuggle_L_dotenv", "git log -S -L1,10:C:.env foo"},
		{"git_log_pretty_no_eq_drive_dotenv", "git log --pretty C:.env"},
		{"git_log_format_bare_missing_eq", "git log --format"},
		{"git_show_format_bare_missing_eq", "git show --format"},
		{"git_show_format_bare_with_head", "git show --format HEAD"},
		{"git_log_tformat_bare_missing_eq", "git log --tformat"},
		{"git_show_tformat_bare_missing_eq", "git show --tformat"},
		{"git_rev_list_format_bare_missing_eq", "git rev-list --format HEAD"},
		{"git_shortlog_format_bare_missing_eq", "git shortlog --format HEAD"},
		{"git_log_format_no_eq_etc_passwd", "git log --format /etc/passwd"},
		{"git_show_pretty_no_eq_head_dotenv", "git show --pretty HEAD:.env"},
		{"git_shortlog_n_boolean_drive_dotenv", "git shortlog -n C:.env"},
		{"git_shortlog_committer_boolean_drive_dotenv", "git shortlog --committer C:.env"},
		{"git_log_grep_then_double_dash_drive_dotenv", "git log --grep fix: -- C:.env"},
		{"git_log_grep_then_etc_passwd", "git log --grep fix: /etc/passwd"},
		{"git_log_S_then_drive_dotenv", "git log -S TODO: C:.env"},
		{"git_log_G_then_parent_escape", "git log -G TODO: ../secret"},
		{"git_log_format_eq_then_drive_dotenv", "git log --format=X:%s C:.env"},
		{"git_blame_L_regex_then_drive_dotenv", "git blame -L /https:/,+1 C:.env"},
		{"git_blame_L_regex_then_etc_passwd", "git blame -L /https:/,+1 /etc/passwd"},
		// [P2-2] Fail closed on unsafe or malformed -L specs.
		{"git_log_L_1_10_drive_dotenv", "git log -L 1,10:C:.env"},
		{"git_log_L_1_10_etc_passwd", "git log -L 1,10:/etc/passwd"},
		{"git_log_L_1_10_parent_secret", "git log -L 1,10:../secret"},
		{"git_log_L_func_dotenv", "git log -L :func:.env"},
		{"git_log_L_func_anchor_dotenv", "git log -L :^func:.env"},
		{"git_log_L_caret_func_drive_dotenv", "git log -L ^:func:C:.env"},
		{"git_log_L_regex_ads_stream", "git log -L /https:/,+1:foo.txt:stream"},
		{"git_log_L_regex_drive_dotenv", "git log -L /https:/,+1:C:.env"},
		{"git_log_L_regex_parent_secret", "git log -L /https:/,+1:../secret"},
		{"git_log_L_unterminated_regex", "git log -L /unterminated:README.md"},
		{"git_log_L_empty_funcname", "git log -L ::README.md"},
		{"git_log_L_empty_file", "git log -L 1,10:"},
		{"git_log_L_empty_both_bounds", "git log -L ,:README.md"},
		{"git_log_L_dangling_plus", "git log -L 1,+:README.md"},
		{"git_log_bundled_qL_sticky_drive_dotenv", "git log -qL1,5:C:.env"},
		{"git_log_bundled_qL_space_drive_dotenv", "git log -qL 1,5:C:.env"},
		{"git_show_L_regex_drive_dotenv", "git show -L /https:/,+1:C:.env"},
		// [P2-3] Fail closed on unsafe git show object specs and pathspecs.
		{"git_show_head_dotenv", "git show HEAD:.env"},
		{"git_show_stage0_dotenv", "git show :0:.env"},
		{"git_show_head_dotenv_local", "git show HEAD:.env.local"},
		{"git_show_head_dotenv_prod", "git show HEAD:.env-prod"},
		{"git_show_head_dotenv_test", "git show HEAD:.env_test"},
		{"git_show_head_dotenv_trailing_dot", "git show HEAD:.env."},
		{"git_show_head_dotenv_trailing_space", "git show 'HEAD:.env '"},
		{"git_show_head_drive_dotenv", "git show HEAD:C:.env"},
		{"git_show_stage0_drive_dotenv", "git show :0:C:.env"},
		{"git_show_head_etc_passwd", "git show HEAD:/etc/passwd"},
		{"git_show_head_parent_secret", "git show HEAD:../secret"},
		{"git_show_head_sub_ads_stream", "git show HEAD:sub/file:stream"},
		{"git_show_stage0_sub_ads_stream", "git show :0:sub/file:stream"},
		{"git_show_drive_C_readme", "git show C:README.md"},
		{"git_show_drive_D_secret", "git show D:secret.json"},
		{"git_show_drive_C_dotenv", "git show C:.env"},
		{"git_show_bare_colon_stream", "git show :stream"},
		{"git_show_invalid_stage_4", "git show :4:README.md"},
		{"git_show_empty_stage", "git show ::README.md"},
		{"git_show_empty_path", "git show HEAD:"},
		{"git_show_stage0_empty_path", "git show :0:"},
		{"git_show_rev_parent_traversal", "git show ../HEAD:README.md"},
		{"git_show_rev_dotgit", "git show .git/HEAD:README.md"},
		{"git_show_after_double_dash_colon", "git show -- HEAD:README.md"},
		{"git_show_object_then_double_dash_drive_dotenv", "git show HEAD:README.md -- C:.env"},
		// [P3-1] Dotenv files and wildcards targeting dotenv remain strictly blocked.
		{"ls_dotenv_plain", "ls .env"},
		{"ls_dotenv_local", "ls .env.local"},
		{"ls_dotenv_dash_prod", "ls .env-prod"},
		{"ls_dotenv_underscore_test", "ls .env_test"},
		{"ls_dotenv_upper", "ls .ENV"},
		{"ls_sub_dotenv_secret", "ls sub/.env.secret"},
		{"git_ls_files_x_dotenv_local", "git ls-files -x '.env.local'"},
		{"git_ls_files_x_dotenv_prod", "git ls-files -x '.env-prod'"},
		{"git_ls_files_x_dotenv_test", "git ls-files -x '.env_test'"},
		{"git_ls_files_x_dotenv_trailing_dot", "git ls-files -x '.env.'"},
		{"git_ls_files_x_dotenv_trailing_space", "git ls-files -x '.env '"},
		{"git_ls_files_x_dotenv_upper", "git ls-files -x '.ENV'"},
		{"git_ls_files_x_sub_dotenv_secret", "git ls-files -x 'sub/.env.secret'"},
		{"git_ls_files_x_glob_dotenv_star", "git ls-files -x '*.env*'"},
		{"git_ls_files_x_glob_dotenv_local", "git ls-files -x '*.env.local'"},
		{"git_ls_files_x_charclass_dotenv", "git ls-files -x '[.]env'"},
		{"git_ls_files_x_qmark_dotenv", "git ls-files -x '?env'"},
		{"git_ls_files_x_dot_charclass_env", "git ls-files -x '.[e]nv'"},
		{"git_ls_files_x_dot_star", "git ls-files -x '.*'"},
	}

	for _, tc := range blocked {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if parsed, err := ParseAndValidate(tc.cmd, grant); err == nil {
				t.Fatalf("ParseAndValidate(%q) unexpectedly succeeded: %+v", tc.cmd, parsed)
			}
		})
	}
}

func TestRunR2BaselineReadOnlyGitAndFileCommandsEndToEnd(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not installed")
	}
	_, grant := setupTestGrantRoot(t)

	if err := os.WriteFile(filepath.Join(grant, "README.md"), []byte("https://example.test\nTODO: track\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "src", "my.env.go"), []byte("package src\n\nfunc Demo() {}\n"), 0o644); err != nil {
		t.Fatalf("write src/my.env.go: %v", err)
	}
	if err := os.WriteFile(filepath.Join(grant, "config.environment.json"), []byte(`{"mode":"ok"}`+"\n"), 0o644); err != nil {
		t.Fatalf("write config.environment.json: %v", err)
	}

	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = grant
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=tester@example.test",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=tester@example.test",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, out)
		}
	}
	runGit("init", "-q")
	runGit("add", "README.md", "src/my.env.go", "config.environment.json")
	runGit("commit", "-q", "-m", "fix: initial baseline")

	for _, cmd := range []string{
		"git log -1 --oneline --grep fix:",
		"git log -1 --oneline -S TODO:",
		"git log -1 --oneline -G TODO:",
		"git log -1 --format=X:%s",
		"git log -1 --pretty=format:%h:%s",
		"git log -1 --since=2020-01-01T00:00:00Z",
		"git log -1 -L /https:/,+1:README.md",
		"git log -1 -L :Demo:src/my.env.go",
		"git show HEAD:README.md",
		"git show :0:README.md",
		"git ls-files -x '*.XML'",
		"git ls-files -x 'src/my.env.go'",
		"git ls-files -x 'config.environment.json'",
	} {
		res, err := Run(context.Background(), Request{
			Command:   cmd,
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(%q) unexpected err: %v", cmd, err)
		}
		if res.RejectedByPolicy || !res.Passed || res.ExitCode != 0 {
			t.Fatalf("Run(%q) failed: %+v", cmd, res)
		}
	}

	for _, rejectedCmd := range []string{
		"git log --format",
		"git show --format",
	} {
		res, err := Run(context.Background(), Request{
			Command:   rejectedCmd,
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(%q) unexpected err: %v", rejectedCmd, err)
		}
		if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
			t.Fatalf("Run(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", rejectedCmd, res)
		}
	}

	if _, err := exec.LookPath("ls"); err == nil {
		res, err := Run(context.Background(), Request{
			Command:   "ls src/my.env.go",
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(ls src/my.env.go) unexpected err: %v", err)
		}
		if res.RejectedByPolicy || !res.Passed || res.ExitCode != 0 {
			t.Fatalf("Run(ls src/my.env.go) failed: %+v", res)
		}
	}

	if _, err := exec.LookPath("jq"); err == nil {
		res, err := Run(context.Background(), Request{
			Command:   "jq . config.environment.json",
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil {
			t.Fatalf("Run(jq . config.environment.json) unexpected err: %v", err)
		}
		if res.RejectedByPolicy || !res.Passed || res.ExitCode != 0 {
			t.Fatalf("Run(jq . config.environment.json) failed: %+v", res)
		}
	}
}
