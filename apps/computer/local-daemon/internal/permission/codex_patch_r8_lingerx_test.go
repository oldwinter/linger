package permission

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCodexPatchAllowed_R8HardlinkAndAbsolutePathConsistency(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	subDir := filepath.Join(ws, "src")
	outsideDir := filepath.Join(outer, "outside")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}

	outsideFile := filepath.Join(outsideDir, "pwn.txt")
	if err := os.WriteFile(outsideFile, []byte("outside secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardLinkFile := filepath.Join(ws, "hardlink.txt")
	if err := os.Link(outsideFile, hardLinkFile); err != nil {
		t.Fatalf("os.Link outside -> ws: %v", err)
	}

	envFile := filepath.Join(ws, ".env")
	if err := os.WriteFile(envFile, []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardLinkEnv := filepath.Join(ws, "hardlink_env.txt")
	if err := os.Link(envFile, hardLinkEnv); err != nil {
		t.Fatalf("os.Link .env -> ws: %v", err)
	}

	ordinaryFile := filepath.Join(subDir, "app.go")
	if err := os.WriteFile(ordinaryFile, []byte("package main\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	makePatch := func(header, target string) string {
		return "*** Begin Patch\n" + header + target + "\n+x\n*** End Patch\n"
	}

	t.Run("reject_hard_link_targets", func(t *testing.T) {
		targets := []string{
			"hardlink.txt",
			hardLinkFile,
			"hardlink_env.txt",
			hardLinkEnv,
		}
		for _, target := range targets {
			for _, header := range patchHeaders {
				if CodexPatchAllowed(makePatch(header, target), ws, ws) {
					t.Fatalf("CodexPatchAllowed allowed hard-link target %q under header %q", target, header)
				}
			}
		}
	})

	t.Run("reject_absolute_pre_clean_protected_and_device_paths", func(t *testing.T) {
		sep := string(filepath.Separator)
		badTargets := []struct {
			name   string
			target string
		}{
			{name: "abs_git_dotdot_native", target: ws + sep + ".git" + sep + ".." + sep + "safe.txt"},
			{name: "abs_git_dotdot_slash", target: ws + "/.git/../safe.txt"},
			{name: "abs_git_dotdot_backslash", target: ws + `\.git\..\safe.txt`},
			{name: "abs_nul_dotdot_native", target: ws + sep + "nul" + sep + ".." + sep + "safe.txt"},
			{name: "abs_nul_dotdot_slash", target: ws + "/nul/../safe.txt"},
			{name: "abs_nul_dotdot_backslash", target: ws + `\nul\..\safe.txt`},
			{name: "abs_plain_dotdot_inside", target: ws + sep + "src" + sep + ".." + sep + "safe.txt"},
			{name: "abs_ads_stream", target: ordinaryFile + ":hidden"},
			{name: "rel_ws_nul_dotdot", target: "ws/nul/../safe.txt"},
			{name: "rel_ws_git_dotdot", target: "ws/.git/../safe.txt"},
			{name: "win_abs_git_dotdot", target: `C:\ws\.git\..\safe.txt`},
			{name: "win_abs_nul_dotdot", target: `C:\ws\nul\..\safe.txt`},
		}
		for _, tc := range badTargets {
			for _, header := range patchHeaders {
				if CodexPatchAllowed(makePatch(header, tc.target), ws, ws) {
					t.Fatalf("%s: CodexPatchAllowed allowed %q under %q", tc.name, tc.target, strings.TrimSpace(header))
				}
			}
		}
	})

	t.Run("allow_ordinary_single_link_and_new_files", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			header string
			target string
		}{
			{name: "update_existing_relative", header: "*** Update File: ", target: "src/app.go"},
			{name: "update_existing_absolute", header: "*** Update File: ", target: ordinaryFile},
			{name: "add_new_relative", header: "*** Add File: ", target: "src/new_file.go"},
			{name: "add_new_absolute", header: "*** Add File: ", target: filepath.Join(ws, "src", "new_abs.go")},
		} {
			if !CodexPatchAllowed(makePatch(tc.header, tc.target), ws, ws) {
				t.Fatalf("%s: CodexPatchAllowed rejected ordinary target %q", tc.name, tc.target)
			}
		}
	})

	t.Run("allow_workspace_under_dot_prefixed_parent_dir", func(t *testing.T) {
		dotParentWS := filepath.Join(t.TempDir(), ".lingerx", "ctx-ws")
		if err := os.MkdirAll(filepath.Join(dotParentWS, "src"), 0o700); err != nil {
			t.Fatal(err)
		}
		absTarget := filepath.Join(dotParentWS, "src", "app.go")
		if err := os.WriteFile(absTarget, []byte("package main\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if !CodexPatchAllowed(makePatch("*** Update File: ", absTarget), dotParentWS, dotParentWS) {
			t.Fatalf("CodexPatchAllowed falsely rejected ordinary absolute file under dot-prefixed workspace parent: %q", absTarget)
		}
	})
}
