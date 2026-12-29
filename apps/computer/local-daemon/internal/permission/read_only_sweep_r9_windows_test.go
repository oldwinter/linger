//go:build windows

package permission

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestEvaluateReadOnlySweep_R9WindowsRealNTFSHardlinkRejection(t *testing.T) {
	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	subDir := filepath.Join(ws, "sub")
	outside := filepath.Join(outer, "outside")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir ws/sub: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}

	readmePath := filepath.Join(ws, "readme.md")
	if err := os.WriteFile(readmePath, []byte("workspace readme\n"), 0o644); err != nil {
		t.Fatalf("write readme.md: %v", err)
	}
	envPath := filepath.Join(ws, ".env")
	if err := os.WriteFile(envPath, []byte("SECRET_KEY=win_env_secret\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	outsideSecret := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("WIN_OUTSIDE_SECRET_2984\n"), 0o600); err != nil {
		t.Fatalf("write outside/secret.txt: %v", err)
	}

	hlEnv := filepath.Join(ws, "hl_env.txt")
	if err := os.Link(envPath, hlEnv); err != nil {
		t.Fatalf("os.Link(.env, hl_env.txt): %v", err)
	}
	hlOutside := filepath.Join(ws, "hl_outside.txt")
	if err := os.Link(outsideSecret, hlOutside); err != nil {
		t.Fatalf("os.Link(outside/secret.txt, hl_outside.txt): %v", err)
	}

	deniedCases := []struct {
		name string
		req  Request
	}{
		{
			name: "read_rel_hl_env",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"hl_env.txt"}`}},
		},
		{
			name: "read_abs_hl_env",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, hlEnv) + `}`}},
		},
		{
			name: "grep_hl_env",
			req:  Request{Action: Action{Tool: "Grep", Input: `{"pattern":"SECRET","path":"hl_env.txt"}`}},
		},
		{
			name: "read_rel_hl_outside",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"hl_outside.txt"}`}},
		},
		{
			name: "read_abs_hl_outside",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, hlOutside) + `}`}},
		},
		{
			name: "read_file_hl_outside",
			req:  Request{Action: Action{Tool: "ReadFile", Input: `{"path":"hl_outside.txt"}`}},
		},
		{
			name: "glob_hl_outside",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"hl_outside.txt"}`}},
		},
		{
			name: "git_diff_hl_outside",
			req:  Request{Action: Action{Tool: "Bash", Command: "git diff hl_outside.txt readme.md"}},
		},
	}

	for _, tc := range deniedCases {
		t.Run("deny/"+tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Deny {
				t.Fatalf("%s: EvaluateReadOnlySweep = %+v, want Deny", tc.name, verdict)
			}
			if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
				t.Fatalf("%s: message = %q, want prefix %q", tc.name, verdict.Message, ReadOnlySweepBlockedPrefix)
			}
		})
	}

	allowedCases := []struct {
		name string
		req  Request
	}{
		{
			name: "read_rel_readme",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"readme.md"}`}},
		},
		{
			name: "read_abs_readme",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, readmePath) + `}`}},
		},
		{
			name: "ls_workspace_root",
			req:  Request{Action: Action{Tool: "LS", Input: `{"path":"."}`}},
		},
		{
			name: "ls_sub_dir",
			req:  Request{Action: Action{Tool: "LS", Input: `{"path":"sub"}`}},
		},
		{
			name: "read_missing_file",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"missing.txt"}`}},
		},
	}
	for _, tc := range allowedCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Allow {
				t.Fatalf("%s: EvaluateReadOnlySweep = %+v, want Allow", tc.name, verdict)
			}
		})
	}

	// Verify GetFileInformationByHandle errors fail closed on existing regular
	// files while benign directory inspection remains allowed.
	orig := codexPatchGetFileInfoByHandle
	t.Cleanup(func() { codexPatchGetFileInfoByHandle = orig })
	codexPatchGetFileInfoByHandle = func(windows.Handle, *windows.ByHandleFileInformation) error {
		return windows.ERROR_ACCESS_DENIED
	}
	if verdict := EvaluateReadOnlySweep(Request{Action: Action{Tool: "Read", Input: `{"file_path":"readme.md"}`}}, ws); verdict.Decision != Deny {
		t.Fatalf("GetFileInformationByHandle failure must fail closed on regular file, got %+v", verdict)
	}
	if verdict := EvaluateReadOnlySweep(Request{Action: Action{Tool: "LS", Input: `{"path":"sub"}`}}, ws); verdict.Decision != Allow {
		t.Fatalf("directory LS should stay allowed during file link-count error, got %+v", verdict)
	}
}

func TestEvaluateReadOnlySweep_R11WindowsRealParentWildcardsAndInvariants(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	srcDir := filepath.Join(ws, "src")
	outside := filepath.Join(outer, "outside")
	for _, dir := range []string{srcDir, outside} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("root readme\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "file.txt"), []byte("regular file\n"), 0o644); err != nil {
		t.Fatalf("write file.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "README.md"), []byte("src readme\n"), 0o644); err != nil {
		t.Fatalf("write src/README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "README.md"), []byte("outside readme\n"), 0o600); err != nil {
		t.Fatalf("write outside/README.md: %v", err)
	}

	juncOut := filepath.Join(ws, "juncout")
	createWindowsMklinkJunction(t, outside, juncOut)

	allowedPatterns := []string{
		"**/README.md",
		"src/*/README.md",
		"src/?/README.md",
		"src/**/README.md",
		"*.md",
		filepath.Join(ws, "**", "README.md"),
		filepath.Join(ws, "src", "*", "README.md"),
	}
	for _, pat := range allowedPatterns {
		t.Run("allow/"+pat, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(Request{
				Action: Action{Tool: "Glob", Input: `{"pattern":` + jsonString(t, pat) + `}`},
			}, ws)
			if verdict.Decision != Allow {
				t.Fatalf("Glob(%q) = %+v, want Allow", pat, verdict)
			}
		})
	}

	deniedPatterns := []struct {
		name    string
		pattern string
	}{
		{name: "regular_file_before_parent_wildcard", pattern: "file.txt/*/README.md"},
		{name: "regular_file_before_leaf_wildcard", pattern: "file.txt/*.md"},
		{name: "ads_with_parent_wildcard", pattern: "src/*/README.md:ads"},
		{name: "junction_before_parent_wildcard", pattern: "juncout/*/README.md"},
		{name: "junction_before_globstar", pattern: "juncout/**/README.md"},
		{name: "illegal_lt_with_parent_wildcard", pattern: "src/*/bad<name.md"},
		{name: "illegal_pipe_with_parent_wildcard", pattern: "src/*/bad|name.md"},
	}
	for _, tc := range deniedPatterns {
		t.Run("deny/"+tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(Request{
				Action: Action{Tool: "Glob", Input: `{"pattern":` + jsonString(t, tc.pattern) + `}`},
			}, ws)
			if verdict.Decision != Deny {
				t.Fatalf("Glob(%q) = %+v, want Deny", tc.pattern, verdict)
			}
			if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
				t.Fatalf("Glob(%q) message = %q, want prefix %q", tc.pattern, verdict.Message, ReadOnlySweepBlockedPrefix)
			}
		})
	}
}
