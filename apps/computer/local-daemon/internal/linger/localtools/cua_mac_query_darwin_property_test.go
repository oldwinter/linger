//go:build darwin

package localtools

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"pgregory.net/rapid"
)

// Commit 6ea5049d3: mac-query-bundled-and-toolchain-path-trust.
func TestPropertyOpenValidatedBundledExecutable6ea5049d3(t *testing.T) {
	t.Run("syntactic_rejections", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var bad string
			switch rapid.IntRange(0, 4).Draw(t, "bad_case") {
			case 0:
				bad = rapid.SampledFrom([]string{"", " ", "\t\n"}).Draw(t, "blank")
			case 1:
				bad = "/tmp/bin\x00evil"
			case 2:
				bad = rapid.StringMatching(`[a-z0-9_-]{1,12}`).Draw(t, "rel") + "/helper"
			case 3:
				bad = "/tmp/a/../b/helper"
			default:
				bad = ".."
			}
			f, info, err := openValidatedBundledExecutable(bad)
			if err == nil || f != nil || info != nil {
				if f != nil {
					_ = f.Close()
				}
				t.Fatalf("openValidatedBundledExecutable(%q) accepted invalid path", bad)
			}
		})
	})

	t.Run("filesystem_fixtures", func(t *testing.T) {
		parentModes := []os.FileMode{0o700, 0o755, 0o750, 0o500, 0o775, 0o777, 0o720, 0o702}
		fileModes := []os.FileMode{0o700, 0o755, 0o555, 0o500, 0o644, 0o600, 0o775, 0o777, 0o720, 0o702, 0o100, 0o000}

		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			root, err := os.MkdirTemp(baseRoot, "iter-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
			parentDir := filepath.Join(root, "bin")
			if err := os.Mkdir(parentDir, 0o700); err != nil {
				t.Fatalf("Mkdir: %v", err)
			}
			defer func() {
				_ = os.Chmod(parentDir, 0o700)
				_ = os.RemoveAll(root)
			}()

			parentPerm := rapid.SampledFrom(parentModes).Draw(t, "parent_perm")
			filePerm := rapid.SampledFrom(fileModes).Draw(t, "file_perm")
			kind := rapid.SampledFrom([]string{"regular", "regular", "symlink", "hardlink", "dir", "fifo"}).Draw(t, "kind")

			targetPath := filepath.Join(parentDir, "helper")
			switch kind {
			case "regular":
				if err := os.WriteFile(targetPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(targetPath, filePerm); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				realTarget := filepath.Join(root, "real-helper")
				if err := os.WriteFile(realTarget, []byte("#!/bin/sh\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(realTarget, targetPath); err != nil {
					t.Fatal(err)
				}
			case "hardlink":
				if err := os.WriteFile(targetPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Link(targetPath, filepath.Join(parentDir, "helper-link")); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(targetPath, filePerm); err != nil {
					t.Fatal(err)
				}
			case "dir":
				if err := os.Mkdir(targetPath, 0o755); err != nil {
					t.Fatal(err)
				}
			case "fifo":
				if err := syscall.Mkfifo(targetPath, 0o755); err != nil {
					t.Fatal(err)
				}
			}

			if err := os.Chmod(parentDir, parentPerm); err != nil {
				t.Fatal(err)
			}

			f, info, err := openValidatedBundledExecutable(targetPath)
			if f != nil {
				_ = f.Close()
			}

			canOpen := os.Geteuid() == 0 || filePerm&0o400 != 0
			wantOK := parentPerm&0o022 == 0 &&
				kind == "regular" &&
				canOpen &&
				filePerm&0o111 != 0 &&
				filePerm&0o022 == 0

			if (err == nil) != wantOK {
				t.Fatalf("openValidatedBundledExecutable(kind=%s parent=%04o file=%04o) err=%v info=%v, wantOK=%v",
					kind, parentPerm, filePerm, err, info, wantOK)
			}
		})
	})
}

// Commit 6ea5049d3: mac-query-bundled-and-toolchain-path-trust.
func TestPropertyIsTrustedMacToolchainPathAndResolveDevDir6ea5049d3(t *testing.T) {
	t.Run("is_trusted_toolchain_path", func(t *testing.T) {
		parentModes := []os.FileMode{0o700, 0o755, 0o750, 0o775, 0o777, 0o720, 0o702}
		targetModes := []os.FileMode{0o755, 0o700, 0o555, 0o644, 0o775, 0o777, 0o720, 0o702}

		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			// Syntactic invalids are always rejected.
			if rapid.IntRange(0, 4).Draw(t, "bad_syntax") == 0 {
				bad := rapid.SampledFrom([]string{"", "  ", "rel/swiftc", "/usr/bin/../bin/swiftc", "/usr/bin/sw\x00iftc"}).Draw(t, "bad_str")
				if isTrustedMacToolchainPath(bad, rapid.Bool().Draw(t, "exp_dir_bad")) {
					t.Fatalf("isTrustedMacToolchainPath(%q) = true, want false", bad)
				}
				return
			}

			root, err := os.MkdirTemp(baseRoot, "tc-*")
			if err != nil {
				t.Fatal(err)
			}
			targetParent := filepath.Join(root, "target-parent")
			linkParent := filepath.Join(root, "link-parent")
			if err := os.Mkdir(targetParent, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(linkParent, 0o700); err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = os.Chmod(targetParent, 0o700)
				_ = os.Chmod(linkParent, 0o700)
				_ = os.RemoveAll(root)
			}()

			expectDir := rapid.Bool().Draw(t, "expect_dir")
			actualDir := rapid.Bool().Draw(t, "actual_dir")
			viaSymlink := rapid.Bool().Draw(t, "via_symlink")
			dangling := viaSymlink && rapid.IntRange(0, 4).Draw(t, "dangling") == 0
			targetParentPerm := rapid.SampledFrom(parentModes).Draw(t, "tp_perm")
			targetPerm := rapid.SampledFrom(targetModes).Draw(t, "t_perm")

			targetPath := filepath.Join(targetParent, "item")
			if !dangling {
				if actualDir {
					if err := os.Mkdir(targetPath, 0o700); err != nil {
						t.Fatal(err)
					}
					defer func() { _ = os.Chmod(targetPath, 0o700) }()
				} else {
					if err := os.WriteFile(targetPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
						t.Fatal(err)
					}
				}
				if err := os.Chmod(targetPath, targetPerm); err != nil {
					t.Fatal(err)
				}
			}

			checkPath := targetPath
			if viaSymlink {
				checkPath = filepath.Join(linkParent, "link")
				if err := os.Symlink(targetPath, checkPath); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Chmod(targetParent, targetParentPerm); err != nil {
				t.Fatal(err)
			}

			got := isTrustedMacToolchainPath(checkPath, expectDir)
			wantTypeOK := (expectDir && actualDir) || (!expectDir && !actualDir && targetPerm&0o111 != 0)
			wantOK := !dangling && wantTypeOK && targetPerm&0o022 == 0 && targetParentPerm&0o022 == 0

			if got != wantOK {
				t.Fatalf("isTrustedMacToolchainPath(expectDir=%v actualDir=%v symlink=%v dangling=%v tp=%04o t=%04o) = %v, want %v",
					expectDir, actualDir, viaSymlink, dangling, targetParentPerm, targetPerm, got, wantOK)
			}
		})
	})

	t.Run("resolve_toolchain_paths_in_dev_dir", func(t *testing.T) {
		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			// Invalid devDir strings must always be rejected.
			if rapid.IntRange(0, 2).Draw(t, "invalid_devdir") == 0 {
				bad := rapid.SampledFrom([]string{
					"", "  ", "\t", "relative/Developer",
					"/Applications/Xcode.app/../Developer",
					"/Library/Developer/CommandLineTools/..",
					"/Library/Dev\x00eloper",
				}).Draw(t, "bad_dev")
				if _, ok := resolveToolchainPathsInDevDir(bad); ok {
					t.Fatalf("resolveToolchainPathsInDevDir(%q) = true, want false", bad)
				}
				return
			}

			devDir, err := os.MkdirTemp(baseRoot, "dev-*")
			if err != nil {
				t.Fatal(err)
			}
			useXcodeLayout := rapid.Bool().Draw(t, "xcode_layout")
			swiftcWritable := rapid.Bool().Draw(t, "swiftc_writable")
			sdkWritable := rapid.Bool().Draw(t, "sdk_writable")
			symlinkSwiftc := rapid.Bool().Draw(t, "symlink_swiftc")

			var binDir, sdkDir string
			if useXcodeLayout {
				binDir = filepath.Join(devDir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin")
				sdkDir = filepath.Join(devDir, "Platforms", "MacOSX.platform", "Developer", "SDKs", "MacOSX.sdk")
			} else {
				binDir = filepath.Join(devDir, "usr", "bin")
				sdkDir = filepath.Join(devDir, "SDKs", "MacOSX.sdk")
			}

			if err := os.MkdirAll(binDir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(sdkDir, 0o755); err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = os.Chmod(sdkDir, 0o755)
				_ = os.Chmod(binDir, 0o755)
				_ = os.RemoveAll(devDir)
			}()

			swiftcMode := os.FileMode(0o755)
			if swiftcWritable {
				swiftcMode = 0o777
			}
			sdkMode := os.FileMode(0o755)
			if sdkWritable {
				sdkMode = 0o777
			}

			swiftcPath := filepath.Join(binDir, "swiftc")
			if symlinkSwiftc {
				frontend := filepath.Join(binDir, "swift-frontend")
				if err := os.WriteFile(frontend, []byte("#!/bin/sh\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(frontend, swiftcMode); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("swift-frontend", swiftcPath); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.WriteFile(swiftcPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(swiftcPath, swiftcMode); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Chmod(sdkDir, sdkMode); err != nil {
				t.Fatal(err)
			}

			// Optional surrounding spaces should be trimmed cleanly.
			arg := devDir
			if rapid.Bool().Draw(t, "pad_devdir") {
				arg = "  " + devDir + " \n"
			}
			tc, ok := resolveToolchainPathsInDevDir(arg)
			wantOK := !swiftcWritable && !sdkWritable
			if ok != wantOK {
				t.Fatalf("resolveToolchainPathsInDevDir(xcode=%v symlink=%v swW=%v sdkW=%v) ok=%v, want %v",
					useXcodeLayout, symlinkSwiftc, swiftcWritable, sdkWritable, ok, wantOK)
			}
			if ok {
				if tc.swiftcPath != swiftcPath || tc.sdkPath != sdkDir {
					t.Fatalf("resolved=%+v, want swiftc=%q sdk=%q", tc, swiftcPath, sdkDir)
				}
				if strings.Contains(tc.swiftcPath, "..") || strings.Contains(tc.sdkPath, "..") {
					t.Fatalf("resolved paths contain traversal: %+v", tc)
				}
			}
		})
	})
}
