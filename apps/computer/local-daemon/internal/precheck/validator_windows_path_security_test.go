package precheck

import (
	"context"
	"os"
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
