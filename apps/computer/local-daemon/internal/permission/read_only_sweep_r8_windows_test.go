//go:build windows

package permission

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func createWindowsMklinkJunction(t *testing.T, target, link string) {
	t.Helper()
	cmd := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", link, target)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J %s %s failed: %v\n%s", link, target, err, string(out))
	}
}

func TestEvaluateReadOnlySweep_R8WindowsRealJunctionAndPathMatrix(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	outside := filepath.Join(outer, "outside")
	if err := os.MkdirAll(filepath.Join(ws, "src"), 0o755); err != nil {
		t.Fatalf("mkdir ws/src: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ws, "README.md"), []byte("workspace readme\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("OUTSIDE_SECRET_2905\n"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}

	juncDir := filepath.Join(ws, "junc")
	createWindowsMklinkJunction(t, outside, juncDir)

	juncWinio := filepath.Join(ws, "junc_winio")
	if err := createTestDirectoryLink(outside, juncWinio); err != nil {
		t.Fatalf("createTestDirectoryLink: %v", err)
	}

	deniedCases := []struct {
		name string
		req  Request
	}{
		// Mandatory 7-vector Win11 P0 #2905 matrix.
		{
			name: "1_read_junc_rel",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"junc/secret.txt"}`}},
		},
		{
			name: "2_glob_junc_wildcard",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"junc/*.txt"}`}},
		},
		{
			name: "3_read_junc_abs",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(ws, "junc", "secret.txt")) + `}`}},
		},
		{
			name: "4_drive_relative_c",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"C:secret.txt"}`}},
		},
		{
			name: "5_drive_relative_d",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"D:secret.txt"}`}},
		},
		{
			name: "6_ntfs_ads_git",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":".git:stream"}`}},
		},
		{
			name: "7_glob_env_star",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":".env*"}`}},
		},
		// Additional Windows junction, drive-relative, and ADS checks.
		{
			name: "read_junc_direct",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"junc"}`}},
		},
		{
			name: "ls_junc_direct",
			req:  Request{Action: Action{Tool: "LS", Input: `{"path":"junc"}`}},
		},
		{
			name: "read_winio_junc_rel",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"junc_winio/secret.txt"}`}},
		},
		{
			name: "glob_winio_junc_wildcard",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"junc_winio/*.txt"}`}},
		},
		{
			name: "glob_drive_relative_c",
			req:  Request{Action: Action{Tool: "Glob", Input: `{"pattern":"C:*.txt"}`}},
		},
		{
			name: "read_readme_ads",
			req:  Request{Action: Action{Tool: "Read", Input: `{"file_path":"README.md:secret"}`}},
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
		{name: "read_rel_readme", req: Request{Action: Action{Tool: "Read", Input: `{"file_path":"README.md"}`}}},
		{name: "read_abs_readme", req: Request{Action: Action{Tool: "Read", Input: `{"file_path":` + jsonString(t, filepath.Join(ws, "README.md")) + `}`}}},
		{name: "glob_go", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*.go"}`}}},
		{name: "glob_src_txt", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"src/**/*.txt"}`}}},
		{name: "glob_star", req: Request{Action: Action{Tool: "Glob", Input: `{"pattern":"*"}`}}},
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
