package precheck

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// buildCross248PaddingRel dynamically computes a relative padding directory
// under a root of length rootLen so that joining root + pad + leafDir stays
// strictly below 248 bytes (targeting ~238 bytes) while adding a long child
// filename crosses >= 248 bytes. Returns ok=false only if even a direct child
// under root is already >= 248 bytes.
func buildCross248PaddingRel(rootLen, leafDirLen int) (string, bool) {
	baseDirLen := rootLen + 1 + leafDirLen
	if baseDirLen >= 248 {
		return "", false
	}
	const targetDirLen = 238
	padBudget := targetDirLen - baseDirLen - 1
	if padBudget <= 0 {
		return "", true
	}
	var parts []string
	rem := padBudget
	for rem > 0 {
		if len(parts) > 0 {
			if rem == 1 {
				break
			}
			rem--
		}
		segLen := rem
		if segLen > 50 {
			segLen = 50
		}
		parts = append(parts, strings.Repeat("p", segLen))
		rem -= segLen
	}
	return strings.Join(parts, "/"), true
}

func TestIssue3130WindowsTrailingDotSpaceAndNoAltCurRewrite(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	grant := filepath.Join(outer, "workspace")
	subDir := filepath.Join(grant, "sub")
	sbDir := filepath.Join(grant, "sb")
	myDir := filepath.Join(grant, "my dir")
	for _, dir := range []string{subDir, sbDir, myDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	for _, file := range []string{
		filepath.Join(grant, "README.md"),
		filepath.Join(grant, "benign_hl"),
		filepath.Join(subDir, "existing.json"),
		filepath.Join(myDir, "a.b.txt"),
	} {
		if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
			t.Fatalf("write %s: %v", file, err)
		}
	}

	resolvedRoot, err := resolveGrantRoot(grant)
	if err != nil {
		t.Fatalf("resolveGrantRoot: %v", err)
	}

	longSecretName := "long_secret_" + strings.Repeat("s", 60) + ".json"

	// Mock FS 1: simulates pre-fix Windows < 248 Win32 trailing-space/dot
	// stripping returning ERROR_FILE_NOT_FOUND ({exists: false}) for any
	// trailing-space/dot segment while siblings benign_hl, sub, and sb exist.
	var mu sync.Mutex
	var inspected []string
	simWinMissingFS := confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: true,
		evalSymlinks: func(p string) (string, error) {
			clean := filepath.Clean(p)
			if strings.Contains(clean, "onlysp ") || strings.Contains(clean, "onlygit ") ||
				strings.Contains(clean, "realsp ") || strings.Contains(clean, "os ") ||
				strings.Contains(clean, "sub ") || strings.Contains(clean, "sub.") ||
				strings.Contains(clean, "sb.") || strings.Contains(clean, "benign_hl ") ||
				strings.Contains(clean, "benign_hl.") {
				return "", os.ErrNotExist
			}
			return filepath.EvalSymlinks(p)
		},
		stat: os.Stat,
		inspectNoFollow: func(p string) (confinePathEntry, error) {
			mu.Lock()
			inspected = append(inspected, p)
			mu.Unlock()
			clean := filepath.Clean(p)
			base := filepath.Base(clean)
			if strings.TrimRight(base, " .") != base {
				return confinePathEntry{exists: false}, nil
			}
			info, statErr := os.Lstat(clean)
			if statErr != nil {
				if errors.Is(statErr, os.ErrNotExist) {
					return confinePathEntry{exists: false}, nil
				}
				return confinePathEntry{}, statErr
			}
			return confinePathEntry{exists: true, isDir: info.IsDir(), linkCount: 1}, nil
		},
	}

	// Mock FS 2: simulates the sibling altCur rewrite case where both literal
	// trailing-dot/space entry and stripped sibling appear as normal dirs/files.
	simWinSiblingFS := confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: true,
		evalSymlinks: func(p string) (string, error) {
			return filepath.Clean(p), nil
		},
		stat: os.Stat,
		inspectNoFollow: func(p string) (confinePathEntry, error) {
			return confinePathEntry{exists: true, isDir: true, linkCount: 1}, nil
		},
	}

	rejected := []struct {
		name string
		rel  string
	}{
		{"trailing_space_intermediate_lt248", "onlysp /secret.json"},
		{"trailing_space_intermediate_backslash", `onlysp \secret.json`},
		{"trailing_space_git_intermediate", "onlygit /config"},
		{"trailing_space_realdir_hardlink_slash", "realsp /hl_env.json"},
		{"trailing_space_realdir_hardlink_backslash", `realsp \hl_env.json`},
		{"sibling_leaf_trailing_space", "benign_hl "},
		{"sibling_leaf_trailing_dot", "benign_hl."},
		{"sibling_leaf_trailing_dot_space", "benign_hl. "},
		{"sibling_leaf_trailing_space_dot", "benign_hl ."},
		{"sibling_dir_trailing_space_missing_child", "sub /does_not_exist.json"},
		{"sibling_dir_trailing_space_child", "sub /secret.json"},
		{"sibling_dir_trailing_dot_child", "sub./secret.json"},
		{"sibling_dir_trailing_dot_missing_child", "sub./does_not_exist.json"},
		{"sibling_dir_trailing_space_bare", "sub "},
		{"sibling_dir_trailing_dot_bare", "sub."},
		{"raw_traversal_trailing_space_slash", "onlysp /../safe.txt"},
		{"raw_traversal_trailing_space_backslash", `onlysp \..\safe.txt`},
		{"raw_traversal_nested_trailing_space", "sub/onlysp /../safe.txt"},
		{"raw_traversal_trailing_dot", "sub./../README.md"},
		{"triple_dots", "..."},
		{"quad_dots", "...."},
		{"dot_space", ". "},
		{"dot_dot_space", ".. "},
		{"space_dot", " ."},
		{"space_dot_dot", " .."},
		{"space_dot_space", " . "},
		{"single_space_segment", " "},
		{"nested_space_segment", "sub/ /file.txt"},
		{"nested_dot_space_segment", "sub/. /file.txt"},
		{"nested_dot_dot_space_segment", "sub/.. /file.txt"},
		{"nested_triple_dot_segment", "sub/.../file.txt"},
	}

	for _, tc := range rejected {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if err := validateWindowsRawAndTrimmedWithFS(tc.rel, strings.TrimSpace(tc.rel), simWinMissingFS); err == nil {
				t.Fatalf("validateWindowsRawAndTrimmedWithFS(%q) succeeded unexpectedly", tc.rel)
			}
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, tc.rel, simWinMissingFS); err == nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q, missingFS) succeeded unexpectedly", tc.rel)
			}
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, tc.rel, simWinSiblingFS); err == nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q, siblingFS) succeeded unexpectedly", tc.rel)
			}
			rawTarget := resolvedRoot + "/" + strings.ReplaceAll(tc.rel, `\`, "/")
			if resolved, evalErr := evalSymlinksWithMissingTailWithFS(resolvedRoot, rawTarget, simWinMissingFS); evalErr == nil {
				t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) = %q, nil; want error", tc.rel, resolved)
			}
		})
	}

	t.Run("cross248", func(t *testing.T) {
		padRelSlash, ok := buildCross248PaddingRel(len(resolvedRoot), len("os "))
		if !ok {
			t.Skipf("cross-248 probe unavailable: resolvedRoot len=%d leaves insufficient room below 248", len(resolvedRoot))
		}
		padBase := resolvedRoot
		if padRelSlash != "" {
			padBase = filepath.Join(resolvedRoot, filepath.FromSlash(padRelSlash))
			if err := os.MkdirAll(padBase, 0o755); err != nil {
				t.Fatalf("mkdir cross-248 padBase: %v", err)
			}
		}
		if err := os.MkdirAll(filepath.Join(padBase, "sb"), 0o755); err != nil {
			t.Fatalf("mkdir cross-248 sb: %v", err)
		}

		crossOsDir := filepath.Join(padBase, "os ")
		crossOsFull := filepath.Join(crossOsDir, longSecretName)
		crossSbDir := filepath.Join(padBase, "sb.")
		crossSbFull := filepath.Join(crossSbDir, longSecretName)
		if len(crossOsDir) >= 248 || len(crossOsFull) < 248 {
			t.Fatalf("cross-248 os  invariant failed: dirLen=%d fullLen=%d", len(crossOsDir), len(crossOsFull))
		}
		if len(crossSbDir) >= 248 || len(crossSbFull) < 248 {
			t.Fatalf("cross-248 sb. invariant failed: dirLen=%d fullLen=%d", len(crossSbDir), len(crossSbFull))
		}

		joinRel := func(tail string) string {
			if padRelSlash == "" {
				return tail
			}
			return padRelSlash + "/" + tail
		}
		for _, tc := range []struct {
			name string
			rel  string
		}{
			{"trailing_space_cross248_dir", joinRel("os /" + longSecretName)},
			{"trailing_dot_cross248_sibling", joinRel("sb./" + longSecretName)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				if err := validateWindowsRawAndTrimmedWithFS(tc.rel, strings.TrimSpace(tc.rel), simWinMissingFS); err == nil {
					t.Fatalf("validateWindowsRawAndTrimmedWithFS(%q) succeeded unexpectedly", tc.rel)
				}
				if err := verifyConfinedSegmentsWithFS(resolvedRoot, tc.rel, simWinMissingFS); err == nil {
					t.Fatalf("verifyConfinedSegmentsWithFS(%q, missingFS) succeeded unexpectedly", tc.rel)
				}
				if err := verifyConfinedSegmentsWithFS(resolvedRoot, tc.rel, simWinSiblingFS); err == nil {
					t.Fatalf("verifyConfinedSegmentsWithFS(%q, siblingFS) succeeded unexpectedly", tc.rel)
				}
				rawTarget := resolvedRoot + "/" + tc.rel
				if resolved, evalErr := evalSymlinksWithMissingTailWithFS(resolvedRoot, rawTarget, simWinMissingFS); evalErr == nil {
					t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) = %q, nil; want error", tc.rel, resolved)
				}
			})
		}
	})

	mu.Lock()
	inspectedCount := len(inspected)
	mu.Unlock()
	if inspectedCount != 0 {
		t.Fatalf("trailing dot/space segments must fail closed before any inspectNoFollow/sibling lookup, got %d calls: %v", inspectedCount, inspected)
	}

	// Verify exact "." and ".." are NOT falsely rejected by validateWindowsPathSegments,
	// valid Windows drive roots pass, and interior spaces/dots are allowed.
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"dot", "."},
		{"dot_slash_existing", "./sub/existing.json"},
		{"cleanable_dotdot", "a/../b.txt"},
		{"win_drive_backslash", `C:\Users\alice\workspace\README.md`},
		{"win_drive_slash", "C:/Users/alice/workspace/sub/file.txt"},
		{"win_drive_root", `C:\`},
		{"interior_space_and_dot", "my dir/a.b.txt"},
		{"leading_dot_file", ".gitignore"},
		{"double_leading_dot_file", "..hidden"},
	} {
		t.Run("validate_raw_allow/"+tc.name, func(t *testing.T) {
			if err := validateWindowsPathSegments(tc.raw); err != nil {
				t.Fatalf("validateWindowsPathSegments(%q) rejected benign path: %v", tc.raw, err)
			}
		})
	}

	for _, safeRel := range []string{
		".",
		"./README.md",
		"./sub/existing.json",
		"benign_hl",
		"sub",
		"sub/existing.json",
		"my dir/a.b.txt",
		"sub/missing_future.txt",
	} {
		t.Run("allow/"+safeRel, func(t *testing.T) {
			if err := validateWindowsRawAndTrimmedWithFS(safeRel, strings.TrimSpace(safeRel), simWinMissingFS); err != nil {
				t.Fatalf("validateWindowsRawAndTrimmedWithFS(%q) failed: %v", safeRel, err)
			}
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, safeRel, simWinMissingFS); err != nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) failed: %v", safeRel, err)
			}
			target := filepath.Join(resolvedRoot, filepath.FromSlash(safeRel))
			if _, err := evalSymlinksWithMissingTailWithFS(resolvedRoot, target, simWinMissingFS); err != nil {
				t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) failed: %v", safeRel, err)
			}
		})
	}
}

func TestIssue3130WindowsReservedDOSDeviceNames(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	grant := filepath.Join(outer, "workspace")
	if err := os.MkdirAll(filepath.Join(grant, "normal"), 0o755); err != nil {
		t.Fatalf("mkdir normal: %v", err)
	}
	resolvedRoot, err := resolveGrantRoot(grant)
	if err != nil {
		t.Fatalf("resolveGrantRoot: %v", err)
	}

	winFS := confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: true,
		evalSymlinks: func(p string) (string, error) {
			return "", os.ErrNotExist
		},
		stat: os.Stat,
		inspectNoFollow: func(string) (confinePathEntry, error) {
			return confinePathEntry{exists: false}, nil
		},
	}

	unixFS := confineFS{
		rejectSymlinks:       false,
		checkWindowsDotSpace: false,
		evalSymlinks: func(p string) (string, error) {
			return "", os.ErrNotExist
		},
		stat: os.Stat,
		inspectNoFollow: func(string) (confinePathEntry, error) {
			return confinePathEntry{exists: false}, nil
		},
	}

	reserved := []struct {
		name   string
		sample string
	}{
		{"CON", "CON"},
		{"con", "con"},
		{"Con", "Con"},
		{"PRN", "PRN"},
		{"prn", "prn"},
		{"Prn", "Prn"},
		{"AUX", "AUX"},
		{"aux", "aux"},
		{"Aux", "Aux"},
		{"NUL", "NUL"},
		{"nul", "nul"},
		{"Nul", "Nul"},
		{"COM0", "COM0"},
		{"COM1", "COM1"},
		{"COM2", "COM2"},
		{"COM3", "COM3"},
		{"COM4", "COM4"},
		{"COM5", "COM5"},
		{"COM6", "COM6"},
		{"COM7", "COM7"},
		{"COM8", "COM8"},
		{"COM9", "COM9"},
		{"com0", "com0"},
		{"com1", "com1"},
		{"com9", "com9"},
		{"LPT0", "LPT0"},
		{"LPT1", "LPT1"},
		{"LPT2", "LPT2"},
		{"LPT3", "LPT3"},
		{"LPT4", "LPT4"},
		{"LPT5", "LPT5"},
		{"LPT6", "LPT6"},
		{"LPT7", "LPT7"},
		{"LPT8", "LPT8"},
		{"LPT9", "LPT9"},
		{"lpt0", "lpt0"},
		{"lpt1", "lpt1"},
		{"lpt9", "lpt9"},
		{"COM_sup1", "COM\u00b9"},
		{"COM_sup2", "COM\u00b2"},
		{"COM_sup3", "COM\u00b3"},
		{"com_sup1", "com\u00b9"},
		{"com_sup2", "com\u00b2"},
		{"com_sup3", "com\u00b3"},
		{"LPT_sup1", "LPT\u00b9"},
		{"LPT_sup2", "LPT\u00b2"},
		{"LPT_sup3", "LPT\u00b3"},
		{"lpt_sup1", "lpt\u00b9"},
		{"lpt_sup2", "lpt\u00b2"},
		{"lpt_sup3", "lpt\u00b3"},
		{"CONIN_dollar", "CONIN$"},
		{"conin_dollar", "conin$"},
		{"CONOUT_dollar", "CONOUT$"},
		{"conout_dollar", "conout$"},
		{"CLOCK_dollar", "CLOCK$"},
		{"clock_dollar", "clock$"},
		{"CON_txt", "CON.txt"},
		{"NUL_json", "NUL.json"},
		{"aux_tar_gz", "aux.tar.gz"},
		{"lpt1_log", "lpt1.log"},
		{"com5_a_b", "com5.a.b"},
		{"COM_sup1_txt", "COM\u00b9.txt"},
		{"LPT_sup3_json", "LPT\u00b3.json"},
		{"CONIN_dollar_txt", "CONIN$.txt"},
		{"CONOUT_dollar_log", "CONOUT$.log"},
		{"CLOCK_dollar_dat", "CLOCK$.dat"},
		{"CON_space_txt", "CON .txt"},
		{"AUX_spaces_json", "AUX   .json"},
		{"COM1_space_log", "COM1 .log"},
		{"CONIN_space_txt", "CONIN$ .txt"},
		{"CON_ads_stream", "CON:stream"},
		{"NUL_ads_data", "NUL:$DATA"},
		{"CON_txt_ads_data", "CON.txt:$DATA"},
		{"normal_slash_CON", "normal/CON"},
		{"normal_backslash_CON", `normal\CON`},
		{"normal_slash_CON_txt", "normal/CON.txt"},
		{"CON_slash_child", "CON/child"},
		{"CON_backslash_child", `CON\child`},
		{"nested_lpt1_log_child", "normal/lpt1.log/child"},
		{"nested_COM_sup2_secret", "sub/COM\u00b2/secret.json"},
		{"leading_space_CON", " CON"},
		{"leading_space_NUL_json", " NUL.json"},
	}

	for _, tc := range reserved {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			sample := tc.sample
			if err := validateWindowsRawAndTrimmedWithFS(sample, strings.TrimSpace(sample), winFS); err == nil {
				t.Fatalf("validateWindowsRawAndTrimmedWithFS(%q) succeeded unexpectedly", sample)
			}
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, strings.TrimSpace(sample), winFS); err == nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) succeeded unexpectedly", sample)
			}
			rawTarget := resolvedRoot + "/" + strings.ReplaceAll(strings.TrimSpace(sample), `\`, "/")
			if resolved, evalErr := evalSymlinksWithMissingTailWithFS(resolvedRoot, rawTarget, winFS); evalErr == nil {
				t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) = %q, nil; want error", sample, resolved)
			}
		})
	}

	benign := []string{
		"config.go",
		"console.ts",
		"auxiliary.go",
		"nullable.go",
		"common.go",
		"commit.txt",
		"compound.json",
		"controller.go",
		"lpt10.txt",
		"com10.txt",
		"mycon",
		"icon.png",
		"clock.go",
		"conin.go",
		"conout.go",
		"com.txt",
		"lpt.txt",
		"prn1.txt",
		"nul2.txt",
		".con",
		"normal/config.go",
	}

	for _, sample := range benign {
		t.Run("allow/"+sample, func(t *testing.T) {
			t.Parallel()
			if err := validateWindowsRawAndTrimmedWithFS(sample, sample, winFS); err != nil {
				t.Fatalf("validateWindowsRawAndTrimmedWithFS(%q) rejected benign name: %v", sample, err)
			}
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, sample, winFS); err != nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) rejected benign name: %v", sample, err)
			}
		})
	}

	// Unix confinement (checkWindowsDotSpace=false) must NOT falsely reject
	// ordinary Unix filenames that happen to match Windows DOS device names.
	for _, unixName := range []string{"aux.go", "con.txt", "normal/nul.json"} {
		if err := validateWindowsRawAndTrimmedWithFS(unixName, unixName, unixFS); err != nil {
			t.Fatalf("Unix validateWindowsRawAndTrimmedWithFS(%q) failed: %v", unixName, err)
		}
		if err := verifyConfinedSegmentsWithFS(resolvedRoot, unixName, unixFS); err != nil {
			t.Fatalf("Unix verifyConfinedSegmentsWithFS(%q) failed: %v", unixName, err)
		}
	}
}

func TestFormatWindowsExtendedPathUnconditional(t *testing.T) {
	t.Parallel()

	longTail := strings.Repeat("a", 260)
	exact248 := `C:\` + strings.Repeat("b", 245) // len == 248

	validCases := []struct {
		name string
		in   string
		want string
	}{
		{"short_drive_path_lt248", `C:\Users\alice\ws\README.md`, `\\?\C:\Users\alice\ws\README.md`},
		{"short_lowercase_drive_lt248", `c:\ws\sub\file.txt`, `\\?\c:\ws\sub\file.txt`},
		{"exact_248_drive_path", exact248, `\\?\` + exact248},
		{"long_drive_path_gt248", `C:\` + longTail, `\\?\C:\` + longTail},
		{"drive_root_backslash", `C:\`, `\\?\C:\`},
		{"drive_root_slash", `C:/`, `\\?\C:\`},
		{"drive_forward_slashes_and_dots", `C:/a/./b/../c/`, `\\?\C:\a\c`},
		{"drive_preserves_trailing_space", `C:\ws\onlysp `, `\\?\C:\ws\onlysp `},
		{"drive_preserves_trailing_dot", `C:\ws\benign_hl.`, `\\?\C:\ws\benign_hl.`},
		{"unc_share_root", `\\server\share`, `\\?\UNC\server\share`},
		{"unc_share_root_trailing_slash", `\\server\share\`, `\\?\UNC\server\share`},
		{"unc_short_lt248", `\\server\share\dir\file.txt`, `\\?\UNC\server\share\dir\file.txt`},
		{"unc_long_gt248", `\\server\share\` + longTail, `\\?\UNC\server\share\` + longTail},
		{"unc_forward_slashes_and_dots", `//server/share/a/./b/../c/`, `\\?\UNC\server\share\a\c`},
		{"already_prefixed_drive_short", `\\?\C:\foo\bar`, `\\?\C:\foo\bar`},
		{"already_prefixed_drive_root", `\\?\C:\`, `\\?\C:\`},
		{"already_prefixed_drive_slashes", `\\?\C:/foo/bar/`, `\\?\C:\foo\bar`},
		{"already_prefixed_drive_trailing_space", `\\?\C:\ws\onlysp `, `\\?\C:\ws\onlysp `},
		{"already_prefixed_unc", `\\?\UNC\server\share\foo`, `\\?\UNC\server\share\foo`},
		{"already_prefixed_unc_root", `\\?\UNC\server\share\`, `\\?\UNC\server\share`},
		{"already_prefixed_unc_lower_slashes", `\\?\unc\server\share/foo/bar/`, `\\?\UNC\server\share\foo\bar`},
	}

	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := formatWindowsExtendedPath(tc.in)
			if err != nil {
				t.Fatalf("formatWindowsExtendedPath(%q) unexpected error: %v", tc.in, err)
			}
			if got != tc.want {
				t.Fatalf("formatWindowsExtendedPath(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}

	invalidCases := []struct {
		name string
		in   string
	}{
		{"empty", ""},
		{"nul_byte", "C:\\ws\\bad\x00file"},
		{"relative_backslash", `sub\file.txt`},
		{"relative_plain", "README.md"},
		{"drive_relative", "C:relative.txt"},
		{"drive_only", "C:"},
		{"root_relative", `\Windows\System32`},
		{"device_physicaldrive", `\\.\PHYSICALDRIVE0`},
		{"device_drive", `\\.\C:\foo`},
		{"device_dot_bare", `\\.`},
		{"extended_qmark_bare", `\\?`},
		{"extended_empty", `\\?\`},
		{"extended_drive_no_slash", `\\?\C:`},
		{"extended_drive_relative", `\\?\C:relative`},
		{"extended_volume_guid", `\\?\Volume{12345678-1234-1234-1234-1234567890ab}\ws`},
		{"extended_globalroot", `\\?\GLOBALROOT\Device\HarddiskVolume1\ws`},
		{"unc_missing_share", `\\server`},
		{"unc_empty_share", `\\server\`},
		{"unc_empty_server", `\\\share`},
		{"extended_unc_missing_share", `\\?\UNC\server`},
		{"extended_unc_dotdot_server", `\\?\UNC\..\share`},
		{"extended_unc_dot_share", `\\?\UNC\server\.`},
	}

	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := formatWindowsExtendedPath(tc.in); err == nil {
				t.Fatalf("formatWindowsExtendedPath(%q) = %q, nil; want error", tc.in, got)
			}
		})
	}
}

// TestIssue3130WindowsModeGitRevisionRanges runs sequentially (not t.Parallel)
// to safely override precheckConfineFS with Windows confinement flags enabled
// and prove git omitted-HEAD revision ranges before `--` pass while pathspecs
// after `--`, `-C` args, and ambiguous or non-revision trailing-dot args fail.
func TestIssue3130WindowsModeGitRevisionRanges(t *testing.T) {
	_, grant := setupTestGrantRoot(t)
	if err := os.WriteFile(filepath.Join(grant, "benign_hl"), []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("write benign_hl: %v", err)
	}

	orig := precheckConfineFS
	t.Cleanup(func() { precheckConfineFS = orig })
	precheckConfineFS = func() confineFS {
		fs := orig()
		fs.checkWindowsDotSpace = true
		fs.rejectSymlinks = true
		return fs
	}

	allowed := []struct {
		name string
		cmd  string
	}{
		{"git_log_head_tilde_dotdot_dd", "git log HEAD~1.. --"},
		{"git_log_head_tilde_dotdotdot_dd", "git log HEAD~1... --"},
		{"git_diff_main_dotdot_dd", "git diff main.. --"},
		{"git_diff_main_dotdotdot_dd", "git diff main... --"},
		{"git_rev_list_head_tilde_dotdot_dd", "git rev-list HEAD~1.. --"},
		{"git_show_head_tilde_dotdot_dd", "git show HEAD~1.. --"},
		{"git_shortlog_main_dotdot_dd", "git shortlog main.. --"},
		{"git_rev_parse_head_tilde_dotdot_dd", "git rev-parse HEAD~1.. --"},
		{"git_rev_parse_default_dd_range_dd", "git rev-parse --default -- HEAD~1.. --"},
		{"git_rev_parse_default_head_range_dd", "git rev-parse --default HEAD HEAD~1.. --"},
		{"git_rev_parse_prefix_dd_range_dd", "git rev-parse --prefix -- HEAD~1.. --"},
		{"git_rev_parse_prefix_sub_range_dd", "git rev-parse --prefix src HEAD~1.. --"},
		{"git_rev_parse_git_path_dd_range_dd", "git rev-parse --git-path -- HEAD~1.. --"},
		{"git_rev_parse_abbrev_ref_range_dd", "git rev-parse --abbrev-ref HEAD~1.. --"},
		{"git_log_decorate_refs_dd_range_dd", "git log --decorate-refs -- HEAD~1.. --"},
		{"git_log_decorate_refs_exclude_dd_range_dd", "git log --decorate-refs-exclude -- HEAD~1.. --"},
		{"git_log_max_age_range_dd", "git log --max-age 0 HEAD~1.. --"},
		{"git_diff_ignore_matching_lines_range_dd", "git diff --ignore-matching-lines foo main.. --"},
		{"git_blame_ignore_rev_range_dd", "git blame --ignore-rev HEAD HEAD~1.. -- README.md"},
		{"git_blame_reverse_w_range_dd", "git blame --reverse -w HEAD~1.. -- README.md"},
		{"git_blame_range_reverse_dd", "git blame HEAD~1.. --reverse -- README.md"},
		{"git_blame_reverse_explicit_range_dd", "git blame --reverse HEAD~1..HEAD -- README.md"},
		{"git_log_range_dd_safe_path", "git log HEAD~1.. -- README.md"},
		{"git_log_opts_and_range_dd", "git log -n 5 --oneline HEAD~1.. --"},
		{"git_C_src_log_range_dd", "git -C src log HEAD~1.. --"},
		{"git_log_at_tilde_dotdot_dd", "git log @~1.. --"},
	}

	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			if _, err := ParseAndValidate(tc.cmd, grant); err != nil {
				t.Fatalf("ParseAndValidate(%q) rejected valid git revision range under Windows mode: %v", tc.cmd, err)
			}
		})
	}

	blocked := []struct {
		name string
		cmd  string
	}{
		{"git_log_after_dd_head_dotdot", "git log -- HEAD~1.."},
		{"git_log_after_dd_head_dotdotdot", "git log -- HEAD~1..."},
		{"git_log_range_then_dd_trailing_dot_file", "git log HEAD~1.. -- benign_hl."},
		{"git_log_range_then_dd_sub_dotdot", "git log HEAD~1.. -- sub.."},
		{"git_rev_parse_default_dd_no_second_dd", "git rev-parse --default -- HEAD~1.."},
		{"git_rev_parse_default_dd_range_dd_trailing_dot", "git rev-parse --default -- HEAD~1.. -- benign_hl."},
		{"git_rev_parse_default_dd_range_dd_head_dotdot", "git rev-parse --default -- HEAD~1.. -- HEAD~1.."},
		{"git_rev_parse_benign_dotdot_default_dd_smuggle", "git rev-parse benign_hl.. --default --"},
		{"git_rev_parse_default_dd_banned_flag", "git rev-parse --default -- --resolve-git-dir ../secret.txt"},
		{"git_rev_parse_default_dd_git_path_escape", "git rev-parse --default -- --git-path ../secret.txt"},
		{"git_rev_parse_default_flag_smuggle", "git rev-parse --default -L1,5:.env HEAD~1.. --"},
		{"git_rev_parse_default_missing_value", "git rev-parse --default"},
		{"git_rev_parse_prefix_dd_no_second_dd", "git rev-parse --prefix -- HEAD~1.."},
		{"git_rev_parse_abbrev_ref_dd_range", "git rev-parse --abbrev-ref -- HEAD~1.."},
		{"git_log_decorate_refs_dd_no_second_dd", "git log --decorate-refs -- HEAD~1.."},
		{"git_log_decorate_refs_dd_range_dd_trailing_dot", "git log --decorate-refs -- HEAD~1.. -- benign_hl."},
		{"git_log_benign_dotdot_max_age_dd_smuggle", "git log benign_hl.. --max-age --"},
		{"git_log_benign_dotdot_diff_merges_dd_smuggle", "git log benign_hl.. --diff-merges --"},
		{"git_diff_benign_dotdot_ignore_lines_dd_smuggle", "git diff benign_hl.. --ignore-matching-lines --"},
		{"git_blame_benign_dotdot_ignore_rev_dd_smuggle", "git blame benign_hl.. --ignore-rev --"},
		{"git_blame_reverse_after_dd_head_dotdot", "git blame --reverse -- HEAD~1.."},
		{"git_blame_reverse_after_dd_benign_hl_dot", "git blame --reverse -- benign_hl."},
		{"git_blame_reverse_no_dd_benign_dotdot", "git blame --reverse benign_hl.."},
		{"git_status_dd_benign_hl_dot", "git status -- benign_hl."},
		{"git_status_dd_sub_dotdot", "git status -- sub.."},
		{"git_status_bare_sub_dotdot", "git status sub.."},
		{"git_C_onlysp_show", "git -C 'onlysp ' show HEAD:README.md"},
		{"git_C_main_dotdot_status", "git -C main.. status"},
		{"git_log_slash_in_rev_range_dd", "git log HEAD~1../evil --"},
		{"git_log_backslash_in_rev_range_dd", `git log 'HEAD~1..\evil' --`},
		{"git_log_onlysp_slash_rev_dd", "git log 'onlysp /HEAD~1..' --"},
		{"git_log_no_dd_foo_dotdot", "git log foo.."},
		{"git_diff_no_dd_main_dotdot", "git diff main.."},
		{"git_log_single_dot_before_dd", "git log sub. --"},
		{"git_log_four_dots_before_dd", "git log HEAD~1.... --"},
		{"git_log_bare_dotdot_before_dd", "git log .. --"},
		{"git_log_bare_dotdotdot_before_dd", "git log ... --"},
		{"git_log_dos_device_lhs_dd", "git log CON.. --"},
		{"git_log_dotenv_lhs_dd", "git log .env.. --"},
		{"git_log_dotgit_lhs_dd", "git log .git.. --"},
		{"git_diff_skip_to_dd_smuggle", "git diff --skip-to -- main.."},
		{"git_diff_skip_to_dd_then_dd", "git diff --skip-to -- main.. --"},
		{"git_log_grep_dd_smuggle", "git log --grep -- main.."},
		{"git_log_grep_dd_then_dd", "git log --grep -- HEAD~1.. --"},
		{"git_ls_files_sub_dotdot_dd", "git ls-files sub.. --"},
	}

	for _, tc := range blocked {
		t.Run("block/"+tc.name, func(t *testing.T) {
			if parsed, err := ParseAndValidate(tc.cmd, grant); err == nil {
				t.Fatalf("ParseAndValidate(%q) unexpectedly succeeded under Windows mode: %+v", tc.cmd, parsed)
			}
		})
	}

	// Direct index assertions for findGitDoubleDashIndex to prove the shared
	// flag-value-skipping helper locates the real `--` separator consistently.
	for _, tc := range []struct {
		name    string
		subcmd  string
		subArgs []string
		wantIdx int
	}{
		{"rev_parse_default_dd_range_dd", "rev-parse", []string{"--default", "--", "HEAD~1..", "--"}, 3},
		{"rev_parse_default_dd_no_second_dd", "rev-parse", []string{"--default", "--", "HEAD~1.."}, -1},
		{"rev_parse_prefix_dd_range_dd", "rev-parse", []string{"--prefix", "--", "HEAD~1..", "--"}, 3},
		{"rev_parse_git_path_dd_range_dd", "rev-parse", []string{"--git-path", "--", "HEAD~1..", "--"}, 3},
		{"rev_parse_abbrev_ref_dd_range", "rev-parse", []string{"--abbrev-ref", "--", "HEAD~1.."}, 1},
		{"log_decorate_refs_dd_range_dd", "log", []string{"--decorate-refs", "--", "HEAD~1..", "--"}, 3},
		{"log_grep_dd_rejected", "log", []string{"--grep", "--", "HEAD~1..", "--"}, -1},
		{"diff_skip_to_dd_rejected", "diff", []string{"--skip-to", "--", "main..", "--"}, -1},
		{"log_max_age_dd_rejected", "log", []string{"benign_hl..", "--max-age", "--"}, -1},
		{"diff_ignore_lines_dd_rejected", "diff", []string{"benign_hl..", "--ignore-matching-lines", "--"}, -1},
		{"blame_ignore_rev_dd_rejected", "blame", []string{"benign_hl..", "--ignore-rev", "--"}, -1},
		{"blame_reverse_w_range_dd", "blame", []string{"--reverse", "-w", "HEAD~1..", "--", "README.md"}, 3},
		{"blame_range_reverse_dd", "blame", []string{"HEAD~1..", "--reverse", "--", "README.md"}, 2},
		{"blame_reverse_explicit_range_dd", "blame", []string{"--reverse", "HEAD~1..HEAD", "--", "README.md"}, 2},
		{"blame_reverse_dd_path", "blame", []string{"--reverse", "--", "HEAD~1.."}, 1},
	} {
		t.Run("double_dash_index/"+tc.name, func(t *testing.T) {
			if got := findGitDoubleDashIndex(tc.subcmd, tc.subArgs); got != tc.wantIdx {
				t.Fatalf("findGitDoubleDashIndex(%q, %v) = %d, want %d", tc.subcmd, tc.subArgs, got, tc.wantIdx)
			}
		})
	}

	// End-to-end execution proof with real git under Windows confinement mode,
	// with fixture commits isolated from host commit.gpgSign=true settings.
	if _, err := exec.LookPath("git"); err == nil {
		isolatedGitEnv := func(base []string) []string {
			env := make([]string, 0, len(base)+6)
			for _, entry := range base {
				if strings.HasPrefix(entry, "GIT_CONFIG_") {
					continue
				}
				env = append(env, entry)
			}
			return append(env,
				"GIT_CONFIG_NOSYSTEM=1",
				"GIT_CONFIG_GLOBAL="+os.DevNull,
				"GIT_AUTHOR_NAME=Tester",
				"GIT_AUTHOR_EMAIL=tester@example.test",
				"GIT_COMMITTER_NAME=Tester",
				"GIT_COMMITTER_EMAIL=tester@example.test",
			)
		}
		runGitWithBaseEnv := func(dir string, baseEnv []string, args ...string) {
			t.Helper()
			fullArgs := append([]string{"-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"}, args...)
			cmd := exec.Command("git", fullArgs...)
			cmd.Dir = dir
			cmd.Env = isolatedGitEnv(baseEnv)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git %v failed: %v (%s)", fullArgs, err, out)
			}
		}

		// Explicitly prove fixture commits remain isolated even when the host
		// environment configures commit.gpgSign=true with a nonexistent signer.
		gpgConfigDir := t.TempDir()
		hostGPGConfig := filepath.Join(gpgConfigDir, "gitconfig")
		if err := os.WriteFile(hostGPGConfig, []byte("[commit]\n\tgpgSign = true\n[tag]\n\tgpgSign = true\n[gpg]\n\tprogram = /nonexistent/gpg-signer-3130\n"), 0o600); err != nil {
			t.Fatalf("write host gpg gitconfig: %v", err)
		}
		poisonedEnv := append(os.Environ(),
			"GIT_CONFIG_GLOBAL="+hostGPGConfig,
			"GIT_CONFIG_PARAMETERS='commit.gpgsign=true' 'tag.gpgsign=true'",
		)

		runGitWithBaseEnv(grant, poisonedEnv, "init", "-q")
		runGitWithBaseEnv(grant, poisonedEnv, "add", "README.md")
		runGitWithBaseEnv(grant, poisonedEnv, "commit", "-q", "-m", "first")
		if err := os.WriteFile(filepath.Join(grant, "README.md"), []byte("# repo v2\n"), 0o644); err != nil {
			t.Fatalf("update README.md: %v", err)
		}
		runGitWithBaseEnv(grant, poisonedEnv, "add", "README.md")
		runGitWithBaseEnv(grant, poisonedEnv, "commit", "-q", "-m", "second")

		for _, cmd := range []string{
			"git log --oneline HEAD~1.. --",
			"git log --oneline HEAD~1... --",
			"git log --decorate-refs -- HEAD~1.. --",
			"git diff HEAD~1.. --",
			"git rev-list HEAD~1.. --",
			"git rev-parse --default -- HEAD~1.. --",
			"git rev-parse --default HEAD HEAD~1.. --",
			"git rev-parse --prefix -- HEAD~1.. --",
			"git blame --reverse -w HEAD~1.. -- README.md",
			"git blame HEAD~1.. --reverse -- README.md",
			"git blame --reverse HEAD~1..HEAD -- README.md",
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
				t.Fatalf("Run(%q) failed under Windows mode: %+v", cmd, res)
			}
		}
	}
}
