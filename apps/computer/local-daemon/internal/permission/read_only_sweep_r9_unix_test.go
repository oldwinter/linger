//go:build unix

package permission

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestEvaluateReadOnlySweep_R9UnixHardlinkRejectionAndDirectorySafety(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	subDir := filepath.Join(ws, "sub", "nested")
	outside := filepath.Join(outer, "outside")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir ws/sub/nested: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}

	readmePath := filepath.Join(ws, "readme.md")
	if err := os.WriteFile(readmePath, []byte("benign workspace doc\n"), 0o644); err != nil {
		t.Fatalf("write readme.md: %v", err)
	}
	envPath := filepath.Join(ws, ".env")
	if err := os.WriteFile(envPath, []byte("SECRET_KEY=topsecret\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	outsideSecret := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("OUTSIDE_SECRET_2984\n"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}

	hlEnv := filepath.Join(ws, "hl_env.txt")
	if err := os.Link(envPath, hlEnv); err != nil {
		t.Fatalf("os.Link(.env, hl_env.txt): %v", err)
	}
	hlOutside := filepath.Join(ws, "hl_outside.txt")
	if err := os.Link(outsideSecret, hlOutside); err != nil {
		t.Fatalf("os.Link(outside/secret.txt, hl_outside.txt): %v", err)
	}
	symToHL := filepath.Join(ws, "sym_hl_outside.txt")
	if err := os.Symlink(hlOutside, symToHL); err != nil {
		t.Fatalf("os.Symlink(hl_outside.txt, sym_hl_outside.txt): %v", err)
	}

	// Verify ws/sub is a real directory portably across Unix filesystems
	// (including filesystems that report Nlink == 1 for directories).
	dirInfo, err := os.Lstat(filepath.Join(ws, "sub"))
	if err != nil {
		t.Fatalf("lstat ws/sub: %v", err)
	}
	if !dirInfo.IsDir() {
		t.Fatalf("expected ws/sub to be a directory, got mode %v", dirInfo.Mode())
	}
	// Also verify with a mocked high-Nlink (>= 2) sweepFS that Unix directories
	// are never rejected for multi-link counts.
	mockHighNlinkFS := sweepFS{
		evalSymlinks: filepath.EvalSymlinks,
		lstat:        os.Lstat,
		stat:         os.Stat,
		linkCount: func(_ string, info os.FileInfo) (int64, error) {
			if info != nil && info.IsDir() {
				return 4, nil
			}
			return 1, nil
		},
	}
	if reason := confineSweepPathWithSweepFS("sub", ws, runtime.GOOS, mockHighNlinkFS); reason != "" {
		t.Fatalf("mocked high-Nlink Unix directory denied unexpectedly: %s", reason)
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
			name: "read_file_hl_env",
			req:  Request{Action: Action{Tool: "read_file", Input: `{"path":"hl_env.txt"}`}},
		},
		{
			name: "view_file_hl_env",
			req:  Request{Action: Action{Tool: "view_file", Input: `{"AbsolutePath":` + jsonString(t, hlEnv) + `}`}},
		},
		{
			name: "grep_hl_env",
			req:  Request{Action: Action{Tool: "Grep", Input: `{"pattern":"SECRET","path":"hl_env.txt"}`}},
		},
		{
			name: "git_diff_hl_env",
			req:  Request{Action: Action{Tool: "Bash", Command: "git diff hl_env.txt readme.md"}},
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
			name: "grep_hl_outside",
			req:  Request{Action: Action{Tool: "Grep", Input: `{"pattern":"OUTSIDE","path":"hl_outside.txt"}`}},
		},
		{
			name: "glob_hl_outside",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"hl_outside.txt"}`}},
		},
		{
			name: "git_diff_hl_outside",
			req:  Request{Action: Action{Tool: "Bash", Command: "git diff hl_outside.txt readme.md"}},
		},
		{
			name: "read_symlink_to_hardlink",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"sym_hl_outside.txt"}`}},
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
			name: "read_missing_file",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"nonexistent.txt"}`}},
		},
		{
			name: "ls_workspace_root",
			req:  Request{Action: Action{Tool: "LS", Input: `{"path":"."}`}},
		},
		{
			name: "ls_sub_dir_nlink_ge_2",
			req:  Request{Action: Action{Tool: "LS", Input: `{"path":"sub"}`}},
		},
		{
			name: "list_dir_abs_sub",
			req:  Request{Action: Action{Tool: "list_dir", Input: `{"DirectoryPath":` + jsonString(t, filepath.Join(ws, "sub")) + `}`}},
		},
		{
			name: "grep_sub_dir",
			req:  Request{Action: Action{Tool: "Grep", Input: `{"pattern":"hello","path":"sub"}`}},
		},
		{
			name: "glob_markdown",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"**/*.md"}`}},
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
}
