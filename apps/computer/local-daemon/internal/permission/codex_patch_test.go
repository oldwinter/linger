package permission

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func TestCodexPatchAllowed_RejectsWindowsRootDriveUNCAndTraversalEscapes(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()
	subDir := filepath.Join(workspace, "src")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}

	makePatch := func(header, target string) string {
		return "*** Begin Patch\n" + header + target + "\n+x\n*** End Patch\n"
	}

	rejectedCases := []struct {
		name           string
		target         string
		nestedRejected bool
	}{
		{name: "posix_root_outside", target: "/tmp/outside-escape/evil.txt", nestedRejected: true},
		{name: "windows_root_relative", target: `\Windows\Temp\evil.txt`, nestedRejected: true},
		{name: "windows_single_backslash_root", target: `\`, nestedRejected: true},
		{name: "windows_drive_relative_other_drive", target: "D:evil.txt", nestedRejected: true},
		{name: "windows_drive_relative_c_drive", target: "C:evil.txt", nestedRejected: true},
		{name: "windows_drive_relative_lowercase", target: "d:sub/evil.txt", nestedRejected: true},
		{name: "windows_drive_colon_only", target: "D:", nestedRejected: true},
		{name: "windows_drive_abs_outside_ssh", target: `C:\Users\victim\.ssh\id_rsa`, nestedRejected: true},
		{name: "windows_drive_abs_forward_slash", target: "C:/Windows/Temp/evil.txt", nestedRejected: true},
		{name: "windows_unc_share", target: `\\server\share\secret.txt`, nestedRejected: true},
		{name: "posix_double_slash_unc", target: "//server/share/secret.txt", nestedRejected: true},
		{name: "windows_extended_length_device", target: `\\?\C:\evil.txt`, nestedRejected: true},
		{name: "windows_device_namespace", target: `\\.\C:\evil.txt`, nestedRejected: true},
		{name: "windows_named_pipe", target: `\\.\pipe\linger`, nestedRejected: true},
		{name: "backslash_parent_escape", target: `..\outside.txt`, nestedRejected: false},
		{name: "backslash_double_parent_escape", target: `..\..\outside.txt`, nestedRejected: true},
		{name: "mixed_separator_parent_escape", target: `sub\..\..\outside.txt`, nestedRejected: false},
		{name: "mixed_separator_double_parent_escape", target: `sub\..\..\..\outside.txt`, nestedRejected: true},
		{name: "nul_byte_in_relative_path", target: "src/main.go\x00.txt", nestedRejected: true},
		{name: "ntfs_ads_stream", target: "src/main.go:hidden", nestedRejected: true},
		{name: "ntfs_ads_default_data", target: "src/main.go::$DATA", nestedRejected: true},
		{name: "protected_dir_traversal_before_clean", target: ".git/../escape.txt", nestedRejected: true},
		{name: "protected_dir_backslash_traversal", target: `.git\..\escape.txt`, nestedRejected: true},
	}

	for _, tc := range rejectedCases {
		for _, header := range patchHeaders {
			t.Run("reject/"+tc.name+"/"+strings.TrimSpace(header), func(t *testing.T) {
				if CodexPatchAllowed(makePatch(header, tc.target), workspace, workspace) {
					t.Fatalf("CodexPatchAllowed allowed forbidden path %q under header %q", tc.target, header)
				}
				if tc.nestedRejected && CodexPatchAllowed(makePatch(header, tc.target), subDir, workspace) {
					t.Fatalf("CodexPatchAllowed (nested cwd) allowed forbidden path %q under header %q", tc.target, header)
				}
			})
		}
	}

	allowedCases := []struct {
		name   string
		cwd    string
		target string
	}{
		{name: "relative_forward_slash", cwd: workspace, target: "src/main.go"},
		{name: "relative_backslash_inside_workspace", cwd: workspace, target: `sub\file.txt`},
		{name: "nested_cwd_relative", cwd: subDir, target: "main.go"},
		{name: "nested_cwd_sibling_parent", cwd: subDir, target: "../docs/readme.md"},
		{name: "nested_cwd_ordinary_agent_subdir", cwd: subDir, target: "agent/runner.go"},
		{name: "native_absolute_inside_workspace", cwd: workspace, target: filepath.Join(workspace, "src", "main.go")},
	}

	for _, tc := range allowedCases {
		for _, header := range patchHeaders {
			t.Run("allow/"+tc.name+"/"+strings.TrimSpace(header), func(t *testing.T) {
				if !CodexPatchAllowed(makePatch(header, tc.target), tc.cwd, workspace) {
					t.Fatalf("CodexPatchAllowed rejected legitimate path %q (cwd=%q) under header %q", tc.target, tc.cwd, header)
				}
			})
		}
	}

	t.Run("reject_non_absolute_cwd", func(t *testing.T) {
		if CodexPatchAllowed(makePatch("*** Update File: ", "src/main.go"), "D:relative", workspace) {
			t.Fatalf("CodexPatchAllowed allowed drive-relative cwd")
		}
		if CodexPatchAllowed(makePatch("*** Update File: ", "src/main.go"), `\Windows\Temp`, workspace) {
			t.Fatalf("CodexPatchAllowed allowed root-relative cwd")
		}
	})
}

func TestPropertyCodexPatchWindowsEscapePaths(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		header := rapid.SampledFrom(patchHeaders).Draw(rt, "header")
		drive := rapid.SampledFrom([]string{"C", "D", "E", "c", "d", "z"}).Draw(rt, "drive")
		seg := propGenSafeSegment(rt)
		leaf := seg + ".txt"

		kind := rapid.IntRange(0, 7).Draw(rt, "escapeKind")
		var badPath string
		switch kind {
		case 0:
			badPath = "/tmp/outside-" + seg + "/" + leaf
		case 1:
			badPath = `\Windows\Temp\` + leaf
		case 2:
			badPath = drive + ":" + leaf
		case 3:
			badPath = drive + `:\Users\victim\` + leaf
		case 4:
			badPath = `\\server\share\` + leaf
		case 5:
			badPath = `\\?\` + drive + `:\` + leaf
		case 6:
			badPath = `..\` + leaf
		case 7:
			badPath = seg + "/" + leaf + ":stream"
		}

		badPatch := "*** Begin Patch\n" + header + badPath + "\n+x\n*** End Patch\n"
		if CodexPatchAllowed(badPatch, workspace, workspace) {
			rt.Fatalf("CodexPatchAllowed allowed Windows escape path %q under %q", badPath, header)
		}

		goodRel := propGenOrdinaryRelPath(rt) + ".go"
		if rapid.Bool().Draw(rt, "useBackslash") {
			goodRel = strings.ReplaceAll(goodRel, "/", `\`)
		}
		goodPatch := "*** Begin Patch\n" + header + goodRel + "\n+x\n*** End Patch\n"
		if !CodexPatchAllowed(goodPatch, workspace, workspace) {
			rt.Fatalf("CodexPatchAllowed rejected clean relative path %q under %q", goodRel, header)
		}
	})
}
