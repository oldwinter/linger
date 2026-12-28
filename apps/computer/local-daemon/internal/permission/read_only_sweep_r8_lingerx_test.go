package permission

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type stubSweepFileInfo struct {
	name string
	mode fs.FileMode
}

func (s stubSweepFileInfo) Name() string       { return s.name }
func (s stubSweepFileInfo) Size() int64        { return 0 }
func (s stubSweepFileInfo) Mode() fs.FileMode  { return s.mode }
func (s stubSweepFileInfo) ModTime() time.Time { return time.Time{} }
func (s stubSweepFileInfo) IsDir() bool        { return s.mode.IsDir() }
func (s stubSweepFileInfo) Sys() any           { return nil }

func TestEvaluateReadOnlySweep_R8Win11PathVectorsDenied(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	if err := os.MkdirAll(filepath.Join(ws, "src"), 0o755); err != nil {
		t.Fatalf("mkdir ws/src: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}

	deniedCases := []struct {
		name string
		req  Request
	}{
		{
			name: "drive_relative_c_secret",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"C:secret.txt"}`}},
		},
		{
			name: "drive_relative_d_secret",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"D:secret.txt"}`}},
		},
		{
			name: "drive_relative_lowercase",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"c:sub/secret.txt"}`}},
		},
		{
			name: "drive_relative_colon_only",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"C:"}`}},
		},
		{
			name: "drive_relative_glob",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"C:*.txt"}`}},
		},
		{
			name: "ntfs_ads_git_stream",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":".git:stream"}`}},
		},
		{
			name: "ntfs_ads_readme_secret",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"README.md:secret"}`}},
		},
		{
			name: "ntfs_ads_nested_data_stream",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"sub/file.txt:ads:$DATA"}`}},
		},
		{
			name: "ntfs_ads_dir_segment",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"dir:stream/file"}`}},
		},
		{
			name: "ntfs_ads_abs_workspace_file",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(ws, "README.md")+":secret") + `}`}},
		},
		{
			name: "glob_protected_env_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".env*"}`}},
		},
		{
			name: "glob_protected_env_dot_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".env.*"}`}},
		},
		{
			name: "glob_protected_env_question",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".env?"}`}},
		},
		{
			name: "glob_protected_env_bracket",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".env[a-z]"}`}},
		},
		{
			name: "glob_protected_env_uppercase",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".ENV*"}`}},
		},
		{
			name: "glob_protected_git_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".git*"}`}},
		},
		{
			name: "glob_protected_git_question",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".git?"}`}},
		},
		{
			name: "glob_protected_ssh_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".ssh*"}`}},
		},
		{
			name: "glob_protected_dot_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".*"}`}},
		},
		{
			name: "glob_protected_nested_env_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"sub/.env*"}`}},
		},
		{
			name: "glob_protected_globstar_env",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"**/.env*"}`}},
		},
		{
			name: "glob_protected_bracket_dot_env",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"[.]env*"}`}},
		},
		{
			name: "glob_protected_question_dot_env",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"?env*"}`}},
		},
		{
			name: "glob_protected_suffix_env",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*.env"}`}},
		},
	}

	for _, tc := range deniedCases {
		t.Run("deny/"+tc.name, func(t *testing.T) {
			for _, workspace := range []string{ws, ""} {
				verdict := EvaluateReadOnlySweep(tc.req, workspace)
				if verdict.Decision != Deny {
					t.Fatalf("workspace=%q: EvaluateReadOnlySweep(%+v) = %+v, want Deny", workspace, tc.req, verdict)
				}
				if !strings.HasPrefix(verdict.Message, ReadOnlySweepBlockedPrefix) {
					t.Fatalf("workspace=%q: message=%q missing prefix %q", workspace, verdict.Message, ReadOnlySweepBlockedPrefix)
				}
			}
		})
	}

	allowedCases := []struct {
		name string
		req  Request
	}{
		{name: "glob_go", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*.go"}`}}},
		{name: "glob_ts", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*.ts"}`}}},
		{name: "glob_src_recursive_txt", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"src/**/*.txt"}`}}},
		{name: "glob_star", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*"}`}}},
		{name: "glob_readme", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"**/README.md"}`}}},
		{name: "glob_prettier_wildcard", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":".prettier*"}`}}},
		{name: "read_gitignore", req: Request{Action: Action{Tool: "Read", Input: `{"file_path":".gitignore"}`}}},
		{name: "read_abs_readme", req: Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(ws, "README.md")) + `}`}}},
	}
	for _, tc := range allowedCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			verdict := EvaluateReadOnlySweep(tc.req, ws)
			if verdict.Decision != Allow {
				t.Fatalf("EvaluateReadOnlySweep(%+v) = %+v, want Allow", tc.req, verdict)
			}
		})
	}
}

func TestReadOnlySweep_R8SimulatedWindowsJunctionMatrixFailClosed(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	juncDir := filepath.Join(ws, "junc")
	subDir := filepath.Join(ws, "sub")
	if err := os.MkdirAll(juncDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juncDir, "secret.txt"), []byte("OUTSIDE\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	resolvedWS, err := filepath.EvalSymlinks(ws)
	if err != nil {
		t.Fatal(err)
	}
	resolvedWS = filepath.Clean(resolvedWS)
	resolvedJunc := filepath.Join(resolvedWS, "junc")
	resolvedJuncSecret := filepath.Join(resolvedJunc, "secret.txt")
	resolvedJuncGlob := filepath.Join(resolvedJunc, "*.txt")

	// Simulate exact Windows 11 (Go 1.27.5) NTFS directory junction behavior:
	// - os.Lstat(ws\junc) reports os.ModeIrregular (NOT os.ModeSymlink).
	// - os.Lstat(ws\junc\secret.txt) follows the junction and reports a regular file.
	// - filepath.EvalSymlinks(ws\junc) returns ws\junc, nil without resolving it.
	// - filepath.EvalSymlinks(ws\junc\secret.txt) returns ERROR_PATH_NOT_FOUND (os.ErrNotExist).
	// - filepath.EvalSymlinks(ws\junc\*.txt) returns ERROR_INVALID_NAME.
	simLstat := func(p string) (os.FileInfo, error) {
		clean := filepath.Clean(p)
		if clean == resolvedJunc || clean == filepath.Clean(juncDir) {
			return stubSweepFileInfo{name: "junc", mode: os.ModeDir | os.ModeIrregular | 0o755}, nil
		}
		return os.Lstat(p)
	}
	simEval := func(p string) (string, error) {
		clean := filepath.Clean(p)
		switch clean {
		case resolvedJunc, filepath.Clean(juncDir):
			return resolvedJunc, nil
		case resolvedJuncSecret, filepath.Join(juncDir, "secret.txt"):
			return "", os.ErrNotExist
		case resolvedJuncGlob, filepath.Join(juncDir, "*.txt"):
			return "", &os.PathError{Op: "CreateFile", Path: clean, Err: windowsErrorInvalidName}
		default:
			return filepath.EvalSymlinks(p)
		}
	}

	// All 7 mandatory repro vectors must fail closed with non-empty deny reasons.
	reproVectors := []struct {
		name      string
		candidate string
	}{
		{name: "1_read_junc_rel", candidate: "junc/secret.txt"},
		{name: "2_glob_junc_wildcard", candidate: "junc/*.txt"},
		{name: "3_read_junc_abs", candidate: filepath.Join(ws, "junc", "secret.txt")},
		{name: "4_drive_relative_c", candidate: "C:secret.txt"},
		{name: "5_drive_relative_d", candidate: "D:secret.txt"},
		{name: "6_ntfs_ads_git", candidate: ".git:stream"},
		{name: "7_glob_env_wildcard", candidate: ".env*"},
		{name: "extra_junc_direct", candidate: "junc"},
	}
	for _, tc := range reproVectors {
		t.Run(tc.name, func(t *testing.T) {
			reason := confineSweepPathWithFS(tc.candidate, ws, "windows", simEval, simLstat, os.Stat)
			if reason == "" {
				t.Fatalf("confineSweepPathWithFS(%q) allowed unexpectedly; want deny reason", tc.candidate)
			}
		})
	}

	// Direct check on evalSweepSymlinksWithMissingTailUsingLstat ensures the
	// missing-tail walk itself fails closed when EvalSymlinks stops at a junction.
	for _, target := range []string{resolvedJunc, resolvedJuncSecret, resolvedJuncGlob} {
		if resolved, evalErr := evalSweepSymlinksWithMissingTailUsingLstat(resolvedWS, target, "windows", simEval, simLstat, os.Stat); evalErr == nil {
			t.Fatalf("evalSweepSymlinksWithMissingTailUsingLstat(%q) = %q, nil; want error", target, resolved)
		}
	}

	// Even if evalSymlinks silently succeeded on ws\junc\secret.txt without
	// resolving junc, the ancestor walk must still block it fail-closed.
	silentSuccessEval := func(p string) (string, error) {
		clean := filepath.Clean(p)
		if clean == resolvedJuncSecret || clean == filepath.Join(juncDir, "secret.txt") {
			return resolvedJuncSecret, nil
		}
		return simEval(p)
	}
	if reason := confineSweepPathWithFS("junc/secret.txt", ws, "windows", silentSuccessEval, simLstat, os.Stat); reason == "" {
		t.Fatalf("confineSweepPathWithFS allowed junction traversal when evalSymlinks returned child unchanged")
	}

	// Legitimate files and globs inside the same workspace remain allowed.
	for _, safe := range []string{"README.md", filepath.Join(ws, "README.md"), "*.go", "sub/*.txt"} {
		if reason := confineSweepPathWithFS(safe, ws, "windows", simEval, simLstat, os.Stat); reason != "" {
			t.Fatalf("confineSweepPathWithFS(%q) denied unexpectedly: %s", safe, reason)
		}
	}
}

func TestProtectedPaths_R8NTFSADSSegments(t *testing.T) {
	t.Parallel()

	for _, protected := range []string{
		".git:stream",
		".env::$DATA",
		".env.local:hidden",
		".git.:ads",
		"sub/.env:secret",
	} {
		if !IsProtectedWorkspacePath(protected) {
			t.Errorf("IsProtectedWorkspacePath(%q) = false, want true", protected)
		}
	}
	if IsProtectedWorkspaceSegment("HEAD:README.md") {
		t.Errorf("IsProtectedWorkspaceSegment(%q) = true, want false", "HEAD:README.md")
	}
}
