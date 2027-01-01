package permission

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func TestReadOnlySweep_R11WindowsParentWildcardAndSecurityInvariants(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	srcDir := filepath.Join(ws, "src")
	juncDir := filepath.Join(ws, "juncout")
	outsideDir := filepath.Join(outer, "outside")
	for _, dir := range []string{srcDir, juncDir, outsideDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	readmePath := filepath.Join(ws, "README.md")
	if err := os.WriteFile(readmePath, []byte("workspace readme\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	regularFile := filepath.Join(ws, "file.txt")
	if err := os.WriteFile(regularFile, []byte("regular file\n"), 0o644); err != nil {
		t.Fatalf("write file.txt: %v", err)
	}
	srcFile := filepath.Join(srcDir, "notes.txt")
	if err := os.WriteFile(srcFile, []byte("src notes\n"), 0o644); err != nil {
		t.Fatalf("write src/notes.txt: %v", err)
	}
	hlPath := filepath.Join(ws, "hl_outside.txt")
	if err := os.WriteFile(hlPath, []byte("hardlink target\n"), 0o600); err != nil {
		t.Fatalf("write hl_outside.txt: %v", err)
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("outside secret\n"), 0o600); err != nil {
		t.Fatalf("write outside/secret.txt: %v", err)
	}

	resolvedWS, err := filepath.EvalSymlinks(ws)
	if err != nil {
		t.Fatalf("EvalSymlinks(ws): %v", err)
	}
	resolvedWS = filepath.Clean(resolvedWS)
	resolvedJunc := filepath.Join(resolvedWS, "juncout")
	resolvedSymOut := filepath.Join(resolvedWS, "symout")
	resolvedSymFile := filepath.Join(resolvedWS, "symfile")
	resolvedOutside, err := filepath.EvalSymlinks(outsideDir)
	if err != nil {
		t.Fatalf("EvalSymlinks(outside): %v", err)
	}
	resolvedOutside = filepath.Clean(resolvedOutside)

	// Simulate exact real Windows 11 os.Lstat & filepath.EvalSymlinks semantics:
	// - os.Lstat on any path containing '*' or '?' (including parent-wildcard
	//   paths like <ws>\**\README.md or <ws>\src\*\README.md) or Win32-illegal
	//   characters returns os.PathError{Path: fullPath, Err: ERROR_INVALID_NAME}.
	// - filepath.EvalSymlinks fails with ERROR_INVALID_NAME at the first wildcard
	//   segment (or full path when an illegal char is present).
	// - juncout reports os.ModeIrregular (NTFS directory junction).
	// - symout reports os.ModeSymlink resolving outside workspace.
	// - symfile reports os.ModeSymlink resolving to workspace regular file.
	hasWinIllegalOrWildcard := func(p string) bool {
		rest, ok := stripWindowsPathForWildcardCheck(p)
		if !ok {
			return true
		}
		return hasWindowsIllegalSweepPathChars(rest) || strings.ContainsAny(rest, "*?")
	}

	simLstat := func(p string) (os.FileInfo, error) {
		clean := filepath.Clean(p)
		if clean == resolvedJunc || clean == filepath.Clean(juncDir) {
			return stubSweepFileInfo{name: "juncout", mode: os.ModeDir | os.ModeIrregular | 0o755}, nil
		}
		if clean == resolvedSymOut || clean == filepath.Join(ws, "symout") {
			return stubSweepFileInfo{name: "symout", mode: os.ModeSymlink | 0o777}, nil
		}
		if clean == resolvedSymFile || clean == filepath.Join(ws, "symfile") {
			return stubSweepFileInfo{name: "symfile", mode: os.ModeSymlink | 0o777}, nil
		}
		if hasWinIllegalOrWildcard(clean) {
			return nil, &os.PathError{Op: "CreateFile", Path: clean, Err: windowsErrorInvalidName}
		}
		return os.Lstat(p)
	}

	simEval := func(p string) (string, error) {
		clean := filepath.Clean(p)
		if clean == resolvedJunc || clean == filepath.Clean(juncDir) {
			return resolvedJunc, nil
		}
		if clean == resolvedSymOut || clean == filepath.Join(ws, "symout") {
			return resolvedOutside, nil
		}
		if clean == resolvedSymFile || clean == filepath.Join(ws, "symfile") {
			return filepath.Join(resolvedWS, "file.txt"), nil
		}
		if hasWinIllegalOrWildcard(clean) {
			// Match Go's Windows EvalSymlinks reporting the first wildcard segment
			// when no illegal non-wildcard char precedes it.
			if rel, relErr := filepath.Rel(resolvedWS, clean); relErr == nil && isSweepWithinRel(rel) {
				cur := resolvedWS
				for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
					cur = filepath.Join(cur, seg)
					if hasWinIllegalOrWildcard(cur) {
						return "", &os.PathError{Op: "CreateFile", Path: cur, Err: windowsErrorInvalidName}
					}
				}
			}
			return "", &os.PathError{Op: "CreateFile", Path: clean, Err: windowsErrorInvalidName}
		}
		resolved, evalErr := filepath.EvalSymlinks(p)
		if evalErr != nil && errors.Is(evalErr, syscall.ENOTDIR) {
			return "", os.ErrNotExist
		}
		return resolved, evalErr
	}

	simFS := sweepFS{
		evalSymlinks: simEval,
		lstat:        simLstat,
		stat:         os.Stat,
		linkCount: func(target string, info os.FileInfo) (int64, error) {
			if info != nil && info.IsDir() {
				return 3, nil
			}
			if filepath.Base(target) == "hl_outside.txt" {
				return 2, nil
			}
			return 1, nil
		},
	}

	allowedPatterns := []string{
		"**/README.md",
		"src/*/README.md",
		"src/?/README.md",
		"src/**/README.md",
		"*.md",
		"src/*.txt",
		"missing/*/README.md",
		filepath.Join(ws, "**", "README.md"),
		filepath.Join(ws, "src", "*", "README.md"),
		filepath.Join(resolvedWS, "src", "?", "README.md"),
		"README.md",
	}
	for _, cand := range allowedPatterns {
		t.Run("allow/"+cand, func(t *testing.T) {
			if reason := confineSweepPathWithSweepFS(cand, ws, "windows", simFS); reason != "" {
				t.Fatalf("confineSweepPathWithSweepFS(%q) denied unexpectedly: %s", cand, reason)
			}
		})
	}

	// Also verify when EvalSymlinks itself returns the full parent-wildcard path
	// in PathError (not only the first wildcard prefix segment).
	fullPathErrFS := simFS
	fullPathErrFS.evalSymlinks = func(p string) (string, error) {
		clean := filepath.Clean(p)
		if hasWinIllegalOrWildcard(clean) {
			return "", &os.PathError{Op: "CreateFile", Path: clean, Err: windowsErrorInvalidName}
		}
		return simEval(p)
	}
	for _, cand := range []string{"**/README.md", "src/*/README.md", "src/?/README.md"} {
		if reason := confineSweepPathWithSweepFS(cand, ws, "windows", fullPathErrFS); reason != "" {
			t.Fatalf("full-path evalSymlinks(%q) denied unexpectedly: %s", cand, reason)
		}
	}

	deniedCases := []struct {
		name      string
		candidate string
	}{
		{name: "regular_file_before_star_glob", candidate: "file.txt/*/README.md"},
		{name: "regular_file_before_leaf_glob", candidate: "file.txt/*.md"},
		{name: "regular_file_before_globstar", candidate: "file.txt/**/README.md"},
		{name: "nested_regular_file_before_wildcard", candidate: "src/notes.txt/*/README.md"},
		{name: "symlink_to_regular_file_before_wildcard", candidate: "symfile/*/README.md"},
		{name: "ads_with_parent_wildcard", candidate: "src/*/README.md:ads"},
		{name: "ads_with_globstar", candidate: "**/README.md::$DATA"},
		{name: "ads_on_wildcard_segment", candidate: "src/*:stream/README.md"},
		{name: "illegal_lt_with_parent_wildcard", candidate: "src/*/bad<name.md"},
		{name: "illegal_gt_with_parent_wildcard", candidate: "src/*/bad>name.md"},
		{name: "illegal_quote_with_parent_wildcard", candidate: `src/*/bad"name.md`},
		{name: "illegal_pipe_with_parent_wildcard", candidate: "src/*/bad|name.md"},
		{name: "illegal_lt_without_wildcard", candidate: "src/bad<name/README.md"},
		{name: "illegal_lt_under_missing_dir", candidate: "missing/bad<name.md"},
		{name: "junction_before_parent_wildcard", candidate: "juncout/*/README.md"},
		{name: "junction_before_globstar", candidate: "juncout/**/README.md"},
		{name: "escaping_symlink_before_parent_wildcard", candidate: "symout/*/README.md"},
		{name: "hardlink_still_rejected", candidate: "hl_outside.txt"},
		{name: "protected_wildcard_env_still_rejected", candidate: "src/*/.env*"},
		{name: "protected_git_under_parent_wildcard_rejected", candidate: "src/*/.git/config"},
	}
	for _, tc := range deniedCases {
		t.Run("deny/"+tc.name, func(t *testing.T) {
			if reason := confineSweepPathWithSweepFS(tc.candidate, ws, "windows", simFS); reason == "" {
				t.Fatalf("confineSweepPathWithSweepFS(%q) allowed unexpectedly; want deny", tc.candidate)
			}
			if reason := confineSweepPathWithSweepFS(tc.candidate, ws, "windows", fullPathErrFS); reason == "" {
				t.Fatalf("fullPathErrFS confineSweepPathWithSweepFS(%q) allowed unexpectedly; want deny", tc.candidate)
			}
		})
	}

	// Non-wildcard ERROR_INVALID_NAME on an ordinary path must still fail closed.
	t.Run("deny/non_wildcard_invalid_name_error_fails_closed", func(t *testing.T) {
		nonWildcardErrFS := simFS
		nonWildcardErrFS.lstat = func(p string) (os.FileInfo, error) {
			if filepath.Base(p) == "README.md" {
				return nil, &os.PathError{Op: "CreateFile", Path: p, Err: windowsErrorInvalidName}
			}
			return simLstat(p)
		}
		if reason := confineSweepPathWithSweepFS("README.md", ws, "windows", nonWildcardErrFS); reason == "" {
			t.Fatalf("non-wildcard ERROR_INVALID_NAME on README.md allowed unexpectedly; want fail-closed deny")
		}
	})

	// POSIX symlink-to-regular-file and symlink-outside-workspace before parent
	// wildcard must also fail closed on non-Windows hosts.
	if runtime.GOOS != "windows" {
		if err := os.Symlink(regularFile, filepath.Join(ws, "posix_symfile")); err != nil {
			t.Fatalf("symlink posix_symfile: %v", err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(ws, "posix_symout")); err != nil {
			t.Fatalf("symlink posix_symout: %v", err)
		}
		for _, pat := range []string{"posix_symfile/*/README.md", "posix_symout/*/README.md", "file.txt/*/README.md", "src/*/README.md:ads"} {
			verdict := EvaluateReadOnlySweep(Request{Action: Action{Tool: "Glob", Input: `{"pattern":` + jsonString(t, pat) + `}`}}, ws)
			if verdict.Decision != Deny {
				t.Fatalf("EvaluateReadOnlySweep(Glob %q) = %+v, want Deny", pat, verdict)
			}
		}
		for _, pat := range []string{"**/README.md", "src/*/README.md", "src/?/README.md"} {
			verdict := EvaluateReadOnlySweep(Request{Action: Action{Tool: "Glob", Input: `{"pattern":` + jsonString(t, pat) + `}`}}, ws)
			if verdict.Decision != Allow {
				t.Fatalf("EvaluateReadOnlySweep(Glob %q) = %+v, want Allow", pat, verdict)
			}
		}
	}
}

func TestIsWindowsSweepWildcardInvalidNameErrMatrix(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		goos string
		root string
		cur  string
		err  error
		want bool
	}{
		{
			name: "parent globstar full path",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\**\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\**\README.md`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "parent star full path",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\*\README.md`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "parent question full path",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\?\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\?\README.md`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "extended length prefix with parent wildcard",
			goos: "windows",
			root: `C:\ws`,
			cur:  `\\?\C:\ws\src\*\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `\\?\C:\ws\src\*\README.md`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "short 8.3 workspace alias still recognizes wildcard",
			goos: "windows",
			root: `C:\Users\runneradmin\Temp\ws`,
			cur:  `C:\Users\RUNNER~1\Temp\ws\**\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\Users\RUNNER~1\Temp\ws\**`, Err: windowsErrorInvalidName},
			want: true,
		},
		{
			name: "no wildcard in any segment rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\README.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "non-wildcard pathErr prefix before wildcard leaf rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\badseg\*.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\badseg`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "ads colon after wildcard rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\README.md:ads`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\*`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "illegal angle bracket with wildcard rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\bad<name.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\*\bad<name.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "illegal pipe with wildcard rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\bad|name.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\*\bad|name.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "illegal quote with wildcard rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\bad"name.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws\src\*\bad"name.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "device path without drive rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `\\?\GlobalRoot\*`,
			err:  &os.PathError{Op: "CreateFile", Path: `\\?\GlobalRoot\*`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "unc path with wildcard rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `\\server\share\*\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `\\server\share\*\README.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "wildcard only in root rejected",
			goos: "windows",
			root: `C:\ws*root`,
			cur:  `C:\ws*root\README.md`,
			err:  &os.PathError{Op: "CreateFile", Path: `C:\ws*root\README.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "non-windows goos rejected",
			goos: "darwin",
			root: `/ws`,
			cur:  `/ws/src/*/README.md`,
			err:  &os.PathError{Op: "lstat", Path: `/ws/src/*/README.md`, Err: windowsErrorInvalidName},
			want: false,
		},
		{
			name: "permission error rejected",
			goos: "windows",
			root: `C:\ws`,
			cur:  `C:\ws\src\*\README.md`,
			err:  os.ErrPermission,
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isWindowsSweepWildcardInvalidNameErr(tc.goos, tc.root, tc.cur, tc.err); got != tc.want {
				t.Fatalf("isWindowsSweepWildcardInvalidNameErr(%q, %q, %q, %v) = %v, want %v", tc.goos, tc.root, tc.cur, tc.err, got, tc.want)
			}
		})
	}
}
