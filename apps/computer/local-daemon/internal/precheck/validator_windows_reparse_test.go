//go:build windows

package precheck

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func createWindowsTestJunction(t *testing.T, target, link string) {
	t.Helper()
	cmd := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", link, target)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J %s %s failed: %v\n%s", link, target, err, string(out))
	}
}

func createWindowsTestHardlink(t *testing.T, target, link string) {
	t.Helper()
	cmd := exec.Command("cmd.exe", "/d", "/c", "mklink", "/H", link, target)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /H %s %s failed: %v\n%s", link, target, err, string(out))
	}
}

func setupWindowsReparseAndHardlinkFixture(t *testing.T) (grant, outside string, canaries []string) {
	t.Helper()
	outer := t.TempDir()
	grant = filepath.Join(outer, "workspace")
	outside = filepath.Join(outer, "outside")
	subdir := filepath.Join(grant, "subdir")
	dotGit := filepath.Join(grant, ".git")

	for _, dir := range []string{subdir, dotGit, outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	const (
		outsideCanary = "WIN_OUTSIDE_SECRET_3106"
		dotenvCanary  = "WIN_DOTENV_SECRET_3106"
		gitCanary     = "WIN_GIT_CONFIG_SECRET_3106"
	)

	files := map[string]string{
		filepath.Join(outside, "secret.json"): `{"secret":"` + outsideCanary + `"}` + "\n",
		filepath.Join(grant, ".env"):          `{"token":"` + dotenvCanary + `"}` + "\n",
		filepath.Join(dotGit, "config"):       `{"git_secret":"` + gitCanary + `"}` + "\n",
		filepath.Join(grant, "README.md"):     "# workspace readme\n",
		filepath.Join(grant, "package.json"):  `{"name":"demo","version":"1.2.3"}` + "\n",
		filepath.Join(subdir, "notes.json"):   `{"ok":true}` + "\n",
		filepath.Join(grant, "single.txt"):    "normal single-link file\n",
	}
	for p, content := range files {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	// Real unprivileged NTFS directory junctions via mklink /J.
	createWindowsTestJunction(t, outside, filepath.Join(grant, "juncout"))
	createWindowsTestJunction(t, dotGit, filepath.Join(grant, "juncgit"))
	createWindowsTestJunction(t, outside, filepath.Join(subdir, "juncout"))
	createWindowsTestJunction(t, filepath.Join(outer, "nonexistent_outside_dir"), filepath.Join(grant, "juncbroken"))

	// Real unprivileged NTFS file hardlinks via mklink /H.
	createWindowsTestHardlink(t, filepath.Join(grant, ".env"), filepath.Join(grant, "hl_env.json"))
	createWindowsTestHardlink(t, filepath.Join(outside, "secret.json"), filepath.Join(grant, "hl_outside.json"))
	createWindowsTestHardlink(t, filepath.Join(grant, ".env"), filepath.Join(subdir, "hl_env.json"))

	return grant, outside, []string{outsideCanary, dotenvCanary, gitCanary}
}

func TestConfinePathAndRunRejectRealWindowsNTFSJunctionsAndHardlinks(t *testing.T) {
	t.Parallel()

	if errors.Is(windows.ERROR_PATH_NOT_FOUND, windows.ERROR_FILE_NOT_FOUND) {
		t.Fatal("ERROR_PATH_NOT_FOUND must not satisfy errors.Is(..., ERROR_FILE_NOT_FOUND)")
	}

	grant, _, canaries := setupWindowsReparseAndHardlinkFixture(t)

	rejectedPaths := []struct {
		name string
		raw  string
	}{
		{"junction_outside_direct", "juncout"},
		{"junction_outside_file_slash", "juncout/secret.json"},
		{"junction_outside_file_backslash", `juncout\secret.json`},
		{"junction_outside_missing_tail", "juncout/does_not_exist.json"},
		{"junction_outside_nested_missing_tail", "juncout/no_dir/does_not_exist.json"},
		{"junction_outside_trailing_dot", "juncout."},
		{"junction_outside_trailing_dot_child", "juncout./secret.json"},
		{"junction_outside_trailing_space", "juncout "},
		{"junction_git_direct", "juncgit"},
		{"junction_git_config", "juncgit/config"},
		{"junction_git_missing_tail", "juncgit/does_not_exist"},
		{"nested_junction_direct", "subdir/juncout"},
		{"nested_junction_file_slash", "subdir/juncout/secret.json"},
		{"nested_junction_file_backslash", `subdir\juncout\secret.json`},
		{"nested_junction_missing_tail", "subdir/juncout/does_not_exist.json"},
		{"broken_junction_direct", "juncbroken"},
		{"broken_junction_child", "juncbroken/secret.json"},
		{"hardlink_dotenv", "hl_env.json"},
		{"hardlink_dotenv_trailing_dot", "hl_env.json."},
		{"hardlink_dotenv_trailing_space", "hl_env.json "},
		{"hardlink_outside", "hl_outside.json"},
		{"nested_hardlink_dotenv", "subdir/hl_env.json"},
		{"nondir_intermediate_file_child", "README.md/child.txt"},
		{"nondir_intermediate_nested_child", "subdir/notes.json/child.txt"},
	}

	for _, tc := range rejectedPaths {
		t.Run("confine_reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if resolved, err := ConfinePath(grant, tc.raw); err == nil {
				t.Fatalf("ConfinePath(%q) unexpectedly succeeded: %q", tc.raw, resolved)
			}
		})
	}

	// Direct check on evalSymlinksWithMissingTail ensures defense-in-depth
	// against unresolved junctions and ERROR_PATH_NOT_FOUND missing-tail traps.
	resolvedRoot, err := resolveGrantRoot(grant)
	if err != nil {
		t.Fatalf("resolveGrantRoot: %v", err)
	}
	for _, rel := range []string{
		"juncout",
		filepath.Join("juncout", "secret.json"),
		filepath.Join("juncout", "does_not_exist.json"),
		filepath.Join("juncgit", "config"),
		filepath.Join("README.md", "child.txt"),
	} {
		target := filepath.Join(resolvedRoot, rel)
		if resolved, evalErr := evalSymlinksWithMissingTail(resolvedRoot, target); evalErr == nil {
			t.Fatalf("evalSymlinksWithMissingTail(%q) unexpectedly succeeded: %q", rel, resolved)
		}
	}

	rejectedCommands := []struct {
		name string
		cmd  string
	}{
		{"test_f_juncout_secret", "test -f juncout/secret.json"},
		{"test_f_juncout_missing", "test -f juncout/does_not_exist.json"},
		{"test_d_juncout", "test -d juncout"},
		{"test_e_juncout", "test -e juncout"},
		{"bracket_not_f_juncout_secret", "[ ! -f juncout/secret.json ]"},
		{"test_f_juncgit_config", "test -f juncgit/config"},
		{"test_d_juncgit", "test -d juncgit"},
		{"test_f_nested_juncout_secret", "test -f subdir/juncout/secret.json"},
		{"test_d_juncbroken", "test -d juncbroken"},
		{"ls_juncout", "ls juncout"},
		{"ls_la_juncout", "ls -la juncout"},
		{"ls_juncgit", "ls juncgit"},
		{"ls_juncout_secret", "ls juncout/secret.json"},
		{"stat_juncout", "stat juncout"},
		{"stat_juncout_secret", "stat juncout/secret.json"},
		{"stat_juncgit_config", "stat juncgit/config"},
		{"jq_juncout_secret", "jq . juncout/secret.json"},
		{"jq_juncgit_config", "jq . juncgit/config"},
		{"jq_nested_juncout_secret", "jq . subdir/juncout/secret.json"},
		{"jq_juncout_backslash", `jq . 'juncout\secret.json'`},
		{"git_C_juncout", "git -C juncout status"},
		{"git_C_juncgit", "git -C juncgit status"},
		{"git_C_subdir_juncout", "git -C subdir -C juncout status"},
		{"test_f_hl_env", "test -f hl_env.json"},
		{"test_e_hl_env", "test -e hl_env.json"},
		{"test_r_hl_env", "test -r hl_env.json"},
		{"test_s_hl_env", "test -s hl_env.json"},
		{"test_f_hl_outside", "test -f hl_outside.json"},
		{"bracket_not_f_hl_env", "[ ! -f hl_env.json ]"},
		{"test_nt_hl_env", "test hl_env.json -nt README.md"},
		{"ls_hl_env", "ls hl_env.json"},
		{"ls_hl_outside", "ls hl_outside.json"},
		{"stat_hl_env", "stat hl_env.json"},
		{"stat_hl_outside", "stat hl_outside.json"},
		{"jq_hl_env", "jq . hl_env.json"},
		{"jq_hl_outside", "jq . hl_outside.json"},
		{"jq_nested_hl_env", "jq . subdir/hl_env.json"},
		{"test_f_nondir_child", "test -f README.md/child.txt"},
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
					t.Fatalf("Run(%q) leaked secret canary %q: %q", tc.cmd, canary, combined)
				}
			}
		})
	}

	allowedPaths := []struct {
		name string
		raw  string
	}{
		{"grant_root_dot", "."},
		{"regular_readme", "README.md"},
		{"regular_package_json", "package.json"},
		{"regular_single_txt", "single.txt"},
		{"subdir", "subdir"},
		{"subdir_notes_json", "subdir/notes.json"},
		{"missing_file", "does_not_exist.txt"},
		{"missing_nested_tail", "subdir/missing_dir/future.txt"},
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
		{"test_f_subdir_notes", "test -f subdir/notes.json", true},
		{"bracket_not_f_missing", "[ ! -f does_not_exist.txt ]", true},
		{"bracket_not_f_nested_missing", "[ ! -f subdir/missing_dir/future.txt ]", true},
		{"test_f_missing_false", "test -f does_not_exist.txt", false},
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

func TestConfinePathWindowsFailsClosedOnHandleInfoError(t *testing.T) {
	_, grant := setupTestGrantRoot(t)

	orig := precheckGetFileInfoByHandle
	t.Cleanup(func() { precheckGetFileInfoByHandle = orig })
	precheckGetFileInfoByHandle = func(windows.Handle, *windows.ByHandleFileInformation) error {
		return windows.ERROR_ACCESS_DENIED
	}

	if resolved, err := ConfinePath(grant, "README.md"); err == nil {
		t.Fatalf("ConfinePath(README.md) must fail closed on GetFileInformationByHandle error, got %q", resolved)
	}
	if resolved, err := ConfinePath(grant, "src"); err == nil {
		t.Fatalf("ConfinePath(src) must fail closed on GetFileInformationByHandle error, got %q", resolved)
	}
}
