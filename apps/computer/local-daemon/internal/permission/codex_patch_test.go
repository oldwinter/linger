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

		kind := rapid.IntRange(0, 8).Draw(rt, "escapeKind")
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
		case 8:
			dev := rapid.SampledFrom([]string{
				"con", "PRN", "Aux", "nul", "CONIN$", "conout$",
				"com0", "COM1", "com9", "com\u00b9", "COM\u00b2", "com\u00b3",
				"lpt0", "LPT1", "lpt9", "lpt\u00b9", "LPT\u00b2", "lpt\u00b3",
			}).Draw(rt, "dosDevice")
			suffix := rapid.SampledFrom([]string{"", ".txt", ".tar.gz", ".", " .", " .log"}).Draw(rt, "devSuffix")
			if rapid.Bool().Draw(rt, "devAsDir") {
				badPath = seg + "/" + dev + suffix + "/" + leaf
			} else {
				badPath = seg + "/" + dev + suffix
			}
		}

		badPatch := "*** Begin Patch\n" + header + badPath + "\n+x\n*** End Patch\n"
		if CodexPatchAllowed(badPatch, workspace, workspace) {
			rt.Fatalf("CodexPatchAllowed allowed Windows escape path %q under %q", badPath, header)
		}

		goodRel := propGenOrdinaryRelPath(rt) + ".go"
		if hasWindowsReservedDeviceSegment(goodRel) {
			goodRel = "src/ordinary.go"
		}
		if rapid.Bool().Draw(rt, "useBackslash") {
			goodRel = strings.ReplaceAll(goodRel, "/", `\`)
		}
		goodPatch := "*** Begin Patch\n" + header + goodRel + "\n+x\n*** End Patch\n"
		if !CodexPatchAllowed(goodPatch, workspace, workspace) {
			rt.Fatalf("CodexPatchAllowed rejected clean relative path %q under %q", goodRel, header)
		}
	})
}

func TestCodexPatchAllowed_RejectsWindowsReservedDOSDeviceNames(t *testing.T) {
	t.Parallel()

	workspace := t.TempDir()
	subDir := filepath.Join(workspace, "src")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}

	makePatch := func(header, target string) string {
		return "*** Begin Patch\n" + header + target + "\n+x\n*** End Patch\n"
	}

	rejectedDevices := []struct {
		name   string
		target string
	}{
		{name: "nul_bare", target: "nul"},
		{name: "nul_txt", target: "nul.txt"},
		{name: "nul_multi_ext_upper", target: "NUL.tar.gz"},
		{name: "nested_nul_txt", target: "sub/nul.txt"},
		{name: "con_bare", target: "con"},
		{name: "con_go_upper", target: "CON.go"},
		{name: "nested_con_trailing_dot_dir", target: "sub/con./file.txt"},
		{name: "prn_trailing_space", target: "prn "},
		{name: "nested_prn_space_dir", target: "sub/prn /file.txt"},
		{name: "aux_md", target: "aux.md"},
		{name: "com0_txt", target: "com0.txt"},
		{name: "com1_bare", target: "com1"},
		{name: "com1_log_upper", target: "COM1.log"},
		{name: "lpt0_bin", target: "lpt0.bin"},
		{name: "lpt1_bare", target: "lpt1"},
		{name: "lpt9_bin_upper", target: "LPT9.bin"},
		{name: "nested_com_sup1_txt", target: "sub/com\u00b9.txt"},
		{name: "com_sup2_upper", target: "COM\u00b2.log"},
		{name: "com_sup3_trailing_dot", target: "com\u00b3."},
		{name: "lpt_sup1_txt", target: "lpt\u00b9.txt"},
		{name: "lpt_sup2_upper", target: "LPT\u00b2.bin"},
		{name: "lpt_sup3_dir", target: "sub/lpt\u00b3/out.txt"},
		{name: "conin_dollar", target: "conin$"},
		{name: "conin_dollar_txt", target: "CONIN$.txt"},
		{name: "conout_dollar_txt", target: "conout$.txt"},
		{name: "space_before_dot_con", target: "con .txt"},
		{name: "dots_only_segment", target: "sub/.../file.txt"},
		{name: "spaces_only_segment", target: "sub/   /file.txt"},
		{name: "dot_space_segment", target: "sub/. /file.txt"},
		{name: "device_traversal_before_clean", target: "nul/../safe.txt"},
		{name: "abs_in_workspace_nul_txt", target: filepath.Join(workspace, "nul.txt")},
		{name: "abs_in_workspace_con_dir", target: filepath.Join(workspace, "sub", "con.", "file.txt")},
	}

	for _, tc := range rejectedDevices {
		for _, header := range patchHeaders {
			t.Run("reject/"+tc.name+"/"+strings.TrimSpace(header), func(t *testing.T) {
				if CodexPatchAllowed(makePatch(header, tc.target), workspace, workspace) {
					t.Fatalf("CodexPatchAllowed allowed Windows reserved device path %q under header %q", tc.target, header)
				}
				if CodexPatchAllowed(makePatch(header, tc.target), subDir, workspace) {
					t.Fatalf("CodexPatchAllowed (nested cwd) allowed Windows reserved device path %q under header %q", tc.target, header)
				}
			})
		}
	}

	if ordinaryWorkspacePath("prn ", workspace, workspace, nil) {
		t.Fatalf("ordinaryWorkspacePath directly allowed trailing-space reserved device %q", "prn ")
	}

	allowedNames := []struct {
		name   string
		target string
	}{
		{name: "null_txt", target: "null.txt"},
		{name: "console_go", target: "console.go"},
		{name: "auxiliary_md", target: "auxiliary.md"},
		{name: "printer_go", target: "printer.go"},
		{name: "com10_txt", target: "com10.txt"},
		{name: "lpt10_txt", target: "lpt10.txt"},
		{name: "my_nul_txt", target: "my_nul.txt"},
		{name: "sub_normal_txt", target: "sub/normal.txt"},
		{name: "ordinary_dotfile_gitignore", target: ".gitignore"},
	}

	for _, tc := range allowedNames {
		for _, header := range patchHeaders {
			t.Run("allow/"+tc.name+"/"+strings.TrimSpace(header), func(t *testing.T) {
				if !CodexPatchAllowed(makePatch(header, tc.target), workspace, workspace) {
					t.Fatalf("CodexPatchAllowed falsely rejected ordinary path %q under header %q", tc.target, header)
				}
			})
		}
	}
}
