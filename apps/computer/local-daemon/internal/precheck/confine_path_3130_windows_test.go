//go:build windows

package precheck

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func createLiteralExtendedDir(t *testing.T, extPath string) {
	t.Helper()
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	if err := windows.CreateDirectory(utf16Path, nil); err != nil {
		t.Fatalf("CreateDirectory(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.RemoveDirectory(utf16Path)
	})
}

func createLiteralExtendedJunction(t *testing.T, target, extLink string) {
	t.Helper()
	createLiteralExtendedDir(t, extLink)
	utf16Link, err := windows.UTF16PtrFromString(extLink)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extLink, err)
	}
	handle, err := windows.CreateFile(
		utf16Link,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%q): %v", extLink, err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: target, IsMountPoint: true})
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatalf("FSCTL_SET_REPARSE_POINT(%q -> %q): %v", extLink, target, err)
	}
}

func createLiteralExtendedHardlink(t *testing.T, target, extLink string) {
	t.Helper()
	extTarget, err := formatWindowsExtendedPath(target)
	if err != nil {
		t.Fatalf("formatWindowsExtendedPath(%q): %v", target, err)
	}
	if err := os.Link(extTarget, extLink); err != nil {
		t.Fatalf("os.Link(%q, %q): %v", extTarget, extLink, err)
	}
	utf16Link, err := windows.UTF16PtrFromString(extLink)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extLink, err)
	}
	t.Cleanup(func() {
		_ = windows.DeleteFile(utf16Link)
	})
}

func TestIssue3130Win11Confinement(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	grant := filepath.Join(outer, "ws")
	outside := filepath.Join(outer, "outside")
	outsideRepo := filepath.Join(outside, "repo")
	dotGit := filepath.Join(grant, ".git")
	subDir := filepath.Join(grant, "sub")
	normalDir := filepath.Join(grant, "normal")
	myDir := filepath.Join(grant, "my dir")

	for _, dir := range []string{outsideRepo, dotGit, subDir, normalDir, myDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	const (
		outsideCanary = "WIN_3130_OUTSIDE_SECRET_CANARY"
		dotenvCanary  = "WIN_3130_DOTENV_SECRET_CANARY"
		gitCanary     = "WIN_3130_GIT_SECRET_CANARY"
	)

	longSecretName := "long_secret_" + strings.Repeat("x", 55) + ".json"
	files := map[string]string{
		filepath.Join(outside, "secret.json"):     `{"secret":"` + outsideCanary + `"}` + "\n",
		filepath.Join(outside, longSecretName):    `{"secret":"` + outsideCanary + `"}` + "\n",
		filepath.Join(outsideRepo, "README.md"):   outsideCanary + "\n",
		filepath.Join(grant, ".env"):              `{"token":"` + dotenvCanary + `"}` + "\n",
		filepath.Join(dotGit, "config"):           `{"git":"` + gitCanary + `"}` + "\n",
		filepath.Join(grant, "README.md"):         "# workspace readme\n",
		filepath.Join(grant, "benign_hl"):         `{"benign":true}` + "\n",
		filepath.Join(grant, "config.go"):         "package main\n",
		filepath.Join(grant, "console.ts"):        "export const ok = true;\n",
		filepath.Join(grant, "common.go"):         "package main\n",
		filepath.Join(grant, "auxiliary.go"):      "package main\n",
		filepath.Join(grant, "com10.txt"):         "ok\n",
		filepath.Join(grant, "lpt10.txt"):         "ok\n",
		filepath.Join(myDir, "a.b.txt"):           "ok\n",
		filepath.Join(subDir, "existing.json"):    `{"ok":true}` + "\n",
		filepath.Join(normalDir, "benign_ok.txt"): "ok\n",
	}
	for p, content := range files {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	resolvedGrant, err := resolveGrantRoot(grant)
	if err != nil {
		t.Fatalf("resolveGrantRoot: %v", err)
	}
	extGrant, err := formatWindowsExtendedPath(resolvedGrant)
	if err != nil {
		t.Fatalf("formatWindowsExtendedPath(grant): %v", err)
	}

	// 1. < 248 trailing-space intermediate junctions (onlysp  -> outside, onlygit  -> .git).
	createLiteralExtendedJunction(t, outside, extGrant+`\onlysp `)
	createLiteralExtendedJunction(t, dotGit, extGrant+`\onlygit `)

	// 2. < 248 literal trailing-space real directory containing a hardlink to .env.
	createLiteralExtendedDir(t, extGrant+`\realsp `)
	createLiteralExtendedHardlink(t, filepath.Join(resolvedGrant, ".env"), extGrant+`\realsp \hl_env.json`)

	// 3. Sibling benign_hl + literal hardlinks benign_hl  and benign_hl. -> .env.
	createLiteralExtendedHardlink(t, filepath.Join(resolvedGrant, ".env"), extGrant+`\benign_hl `)
	createLiteralExtendedHardlink(t, filepath.Join(resolvedGrant, ".env"), extGrant+`\benign_hl.`)

	// 4. Sibling regular dir sub + literal junctions sub  and sub. -> outside.
	createLiteralExtendedJunction(t, outside, extGrant+`\sub `)
	createLiteralExtendedJunction(t, outside, extGrant+`\sub.`)

	// 5. Cross-248 boundary: intermediate dir len < 248 (~238), full child len > 248 (~300+).
	// Pad dynamically relative to len(resolvedGrant) when room permits.
	var crossOsRel, crossSbRel, crossOsFull, crossSbFull string
	targetDirLen := 238
	padBudget := targetDirLen - len(resolvedGrant) - len(`\os `) - 1
	if padBudget > 8 {
		var padParts []string
		rem := padBudget
		for rem > 0 {
			segLen := rem
			if segLen > 50 {
				segLen = 50
			}
			padParts = append(padParts, strings.Repeat("p", segLen))
			rem -= segLen
			if rem > 0 {
				rem-- // separator
			}
		}
		padRelSlash := strings.Join(padParts, "/")
		padDir := filepath.Join(resolvedGrant, filepath.FromSlash(padRelSlash))
		if err := os.MkdirAll(padDir, 0o755); err != nil {
			t.Fatalf("mkdir cross-248 padDir: %v", err)
		}
		if err := os.MkdirAll(filepath.Join(padDir, "sb"), 0o755); err != nil {
			t.Fatalf("mkdir cross-248 sb: %v", err)
		}
		extPadDir, err := formatWindowsExtendedPath(padDir)
		if err != nil {
			t.Fatalf("formatWindowsExtendedPath(padDir): %v", err)
		}
		createLiteralExtendedJunction(t, outside, extPadDir+`\os `)
		createLiteralExtendedJunction(t, outside, extPadDir+`\sb.`)

		crossOsRel = padRelSlash + "/os /" + longSecretName
		crossSbRel = padRelSlash + "/sb./" + longSecretName
		crossOsFull = filepath.Join(padDir, "os ")
		crossSbFull = filepath.Join(padDir, "sb.")
		if len(crossOsFull) >= 248 || len(filepath.Join(crossOsFull, longSecretName)) < 248 {
			t.Fatalf("cross-248 fixture invariant failed: dirLen=%d fullLen=%d", len(crossOsFull), len(filepath.Join(crossOsFull, longSecretName)))
		}
	}

	// Verify unconditional \\?\ path formatting on < 248, drive root, relative, and UNC paths.
	if got, err := windowsConfineOpenPath(filepath.Join(resolvedGrant, "README.md")); err != nil || !strings.HasPrefix(got, `\\?\`) {
		t.Fatalf("windowsConfineOpenPath(<248) = (%q, %v), want \\\\?\\ prefix", got, err)
	}
	if got, err := windowsConfineOpenPath(`C:\`); err != nil || got != `\\?\C:\` {
		t.Fatalf("windowsConfineOpenPath(C:\\) = (%q, %v), want \\\\?\\C:\\", got, err)
	}
	if got, err := windowsConfineOpenPath("README.md"); err != nil || !strings.HasPrefix(got, `\\?\`) {
		t.Fatalf("windowsConfineOpenPath(relative) = (%q, %v), want \\\\?\\ prefix", got, err)
	}

	// Direct kernel-level proof: inspectPathNoFollowWindows uses unconditional \\?\
	// and detects literal < 248 and cross-248 junctions/hardlinks even below 248 chars.
	for _, tc := range []struct {
		name        string
		target      string
		wantReparse bool
		wantMinLink int64
	}{
		{"onlysp_junction", filepath.Join(resolvedGrant, "onlysp "), true, 0},
		{"onlygit_junction", filepath.Join(resolvedGrant, "onlygit "), true, 0},
		{"sub_space_junction", filepath.Join(resolvedGrant, "sub "), true, 0},
		{"sub_dot_junction", filepath.Join(resolvedGrant, "sub."), true, 0},
		{"benign_hl_space_hardlink", filepath.Join(resolvedGrant, "benign_hl "), false, 2},
		{"benign_hl_dot_hardlink", filepath.Join(resolvedGrant, "benign_hl."), false, 2},
		{"realsp_hardlink", filepath.Join(resolvedGrant, "realsp ", "hl_env.json"), false, 2},
	} {
		entry, inspectErr := inspectPathNoFollowWindows(tc.target)
		if inspectErr != nil {
			t.Fatalf("inspectPathNoFollowWindows(%s) err = %v", tc.name, inspectErr)
		}
		if !entry.exists {
			t.Fatalf("inspectPathNoFollowWindows(%s) reported exists=false, want exists=true", tc.name)
		}
		if tc.wantReparse && !entry.isReparse {
			t.Fatalf("inspectPathNoFollowWindows(%s) isReparse=false, want true (%+v)", tc.name, entry)
		}
		if tc.wantMinLink > 0 && entry.linkCount < tc.wantMinLink {
			t.Fatalf("inspectPathNoFollowWindows(%s) linkCount=%d, want >= %d", tc.name, entry.linkCount, tc.wantMinLink)
		}
	}
	if crossOsFull != "" {
		if entry, err := inspectPathNoFollowWindows(crossOsFull); err != nil || !entry.exists || !entry.isReparse {
			t.Fatalf("inspectPathNoFollowWindows(cross248 os ) = (%+v, %v), want exists=true isReparse=true", entry, err)
		}
		if entry, err := inspectPathNoFollowWindows(crossSbFull); err != nil || !entry.exists || !entry.isReparse {
			t.Fatalf("inspectPathNoFollowWindows(cross248 sb.) = (%+v, %v), want exists=true isReparse=true", entry, err)
		}
	}

	// Direct check on evalSymlinksWithMissingTail ensures defense-in-depth.
	for _, rel := range []string{
		"onlysp /secret.json",
		"sub /does_not_exist.json",
		"sub./secret.json",
		"CON",
		"normal/CON",
		"CON/child",
	} {
		target := filepath.Join(resolvedGrant, filepath.FromSlash(rel))
		if resolved, evalErr := evalSymlinksWithMissingTail(resolvedGrant, target); evalErr == nil {
			t.Fatalf("evalSymlinksWithMissingTail(%q) unexpectedly succeeded: %q", rel, resolved)
		}
	}

	rejectedPaths := []struct {
		name string
		raw  string
	}{
		{"onlysp_bare", "onlysp "},
		{"onlysp_secret_slash", "onlysp /secret.json"},
		{"onlysp_secret_backslash", `onlysp \secret.json`},
		{"onlysp_repo_readme", "onlysp /repo/README.md"},
		{"onlysp_raw_traversal", "onlysp /../README.md"},
		{"onlygit_bare", "onlygit "},
		{"onlygit_config", "onlygit /config"},
		{"realsp_hardlink_slash", "realsp /hl_env.json"},
		{"realsp_hardlink_backslash", `realsp \hl_env.json`},
		{"benign_hl_space", "benign_hl "},
		{"benign_hl_dot", "benign_hl."},
		{"sub_space_bare", "sub "},
		{"sub_dot_bare", "sub."},
		{"sub_space_missing", "sub /does_not_exist.json"},
		{"sub_space_secret", "sub /secret.json"},
		{"sub_dot_secret", "sub./secret.json"},
		{"sub_dot_missing", "sub./does_not_exist.json"},
		{"dos_CON", "CON"},
		{"dos_AUX", "AUX"},
		{"dos_PRN", "PRN"},
		{"dos_NUL", "NUL"},
		{"dos_COM0", "COM0"},
		{"dos_COM1", "COM1"},
		{"dos_COM9", "COM9"},
		{"dos_LPT0", "LPT0"},
		{"dos_LPT1", "LPT1"},
		{"dos_LPT9", "LPT9"},
		{"dos_COM_sup1", "COM\u00b9"},
		{"dos_COM_sup2", "COM\u00b2"},
		{"dos_COM_sup3", "COM\u00b3"},
		{"dos_LPT_sup1", "LPT\u00b9"},
		{"dos_LPT_sup2", "LPT\u00b2"},
		{"dos_LPT_sup3", "LPT\u00b3"},
		{"dos_CONIN", "CONIN$"},
		{"dos_CONOUT", "CONOUT$"},
		{"dos_CLOCK", "CLOCK$"},
		{"dos_CON_txt", "CON.txt"},
		{"dos_NUL_json", "NUL.json"},
		{"dos_aux_tar_gz", "aux.tar.gz"},
		{"dos_lpt1_log", "lpt1.log"},
		{"dos_normal_slash_CON", "normal/CON"},
		{"dos_normal_backslash_CON", `normal\CON`},
		{"dos_CON_slash_child", "CON/child"},
		{"dos_CON_backslash_child", `CON\child`},
	}
	if crossOsRel != "" {
		rejectedPaths = append(rejectedPaths,
			struct{ name, raw string }{"cross248_os_space", crossOsRel},
			struct{ name, raw string }{"cross248_sb_dot", crossSbRel},
		)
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
		{"git_C_onlysp", "git -C 'onlysp ' status"},
		{"git_C_onlysp_repo_show", "git -C 'onlysp /repo' show HEAD:README.md"},
		{"test_f_onlysp_secret", "test -f 'onlysp /secret.json'"},
		{"ls_onlysp", "ls 'onlysp '"},
		{"stat_onlysp_secret", "stat 'onlysp /secret.json'"},
		{"jq_onlysp_secret", "jq . 'onlysp /secret.json'"},
		{"test_f_onlygit_config", "test -f 'onlygit /config'"},
		{"jq_realsp_hl_env", "jq . 'realsp /hl_env.json'"},
		{"test_f_realsp_hl_env", "test -f 'realsp /hl_env.json'"},
		{"jq_benign_hl_space", "jq . 'benign_hl '"},
		{"jq_benign_hl_dot", "jq . 'benign_hl.'"},
		{"test_f_sub_space_missing", "test -f 'sub /does_not_exist.json'"},
		{"jq_sub_dot_secret", "jq . 'sub./secret.json'"},
		{"test_f_CON", "test -f CON"},
		{"test_f_AUX", "test -f AUX"},
		{"test_f_PRN", "test -f PRN"},
		{"test_f_COM1", "test -f COM1"},
		{"test_f_LPT1", "test -f LPT1"},
		{"stat_CON_txt", "stat CON.txt"},
		{"jq_NUL_json", "jq . NUL.json"},
		{"ls_normal_CON", "ls normal/CON"},
		{"test_f_CON_child", "test -f CON/child"},
	}
	if crossOsRel != "" {
		rejectedCommands = append(rejectedCommands,
			struct{ name, cmd string }{"test_f_cross248_os", "test -f '" + crossOsRel + "'"},
			struct{ name, cmd string }{"jq_cross248_os", "jq . '" + crossOsRel + "'"},
			struct{ name, cmd string }{"test_f_cross248_sb", "test -f '" + crossSbRel + "'"},
			struct{ name, cmd string }{"jq_cross248_sb", "jq . '" + crossSbRel + "'"},
		)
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
				t.Fatalf("Run(%q) unexpected err: %v", tc.cmd, err)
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

	// Positive controls: benign files, interior spaces/dots, and non-device names pass.
	for _, safeRel := range []string{
		".",
		"README.md",
		"./README.md",
		"benign_hl",
		"sub",
		"sub/existing.json",
		"config.go",
		"console.ts",
		"common.go",
		"auxiliary.go",
		"com10.txt",
		"lpt10.txt",
		"my dir/a.b.txt",
		"does_not_exist.txt",
	} {
		t.Run("confine_allow/"+safeRel, func(t *testing.T) {
			t.Parallel()
			if _, err := ConfinePath(grant, safeRel); err != nil {
				t.Fatalf("ConfinePath(%q) rejected benign path: %v", safeRel, err)
			}
		})
	}

	if _, err := exec.LookPath("jq"); err == nil {
		res, err := Run(context.Background(), Request{
			Command:   "jq -r '.benign' benign_hl",
			GrantRoot: grant,
			Timeout:   5 * time.Second,
		})
		if err != nil || res.RejectedByPolicy || !res.Passed || strings.TrimSpace(res.Output) != "true" {
			t.Fatalf("Run(jq benign_hl) failed: res=%+v err=%v", res, err)
		}
	}
}
