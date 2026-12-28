//go:build windows

package sandbox

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const envWinParentPinChildReq = "LINGER_TEST_WIN_PARENT_PIN_CHILD_REQ"

type winParentPinChildRequest struct {
	RuntimeHome     string `json:"runtime_home"`
	ClaudeDir       string `json:"claude_dir"`
	ActiveSettings  string `json:"active_settings"`
	LocalSettings   string `json:"local_settings"`
	LegacySettings  string `json:"legacy_settings"`
	ExistingSibling string `json:"existing_sibling"`
	ExistingCred    string `json:"existing_cred"`
}

type winParentPinCheckOutcome struct {
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
}

func isWindowsAccessDenied(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) ||
		errors.Is(err, os.ErrPermission)
}

// TestWindowsParentPinChildHelper runs inside a restricted-token child process
// spawned by TestWindowsParentPinBlocksDeleteRenameSwapAndAllowsSiblings.
func TestWindowsParentPinChildHelper(t *testing.T) {
	raw := os.Getenv(envWinParentPinChildReq)
	if raw == "" {
		return
	}
	var req winParentPinChildRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal child request: %v", err)
	}

	results := make(map[string]winParentPinCheckOutcome)
	checkDenied := func(name string, fn func() error) {
		err := fn()
		if err == nil {
			results[name] = winParentPinCheckOutcome{OK: false, Detail: "unexpectedly succeeded"}
			return
		}
		results[name] = winParentPinCheckOutcome{
			OK:     isWindowsAccessDenied(err),
			Detail: err.Error(),
		}
	}
	checkAllowed := func(name string, fn func() error) {
		if err := fn(); err != nil {
			results[name] = winParentPinCheckOutcome{OK: false, Detail: err.Error()}
			return
		}
		results[name] = winParentPinCheckOutcome{OK: true, Detail: "ok"}
	}

	// Positive controls: read sealed settings and enumerate pinned directories.
	checkAllowed("read_active_settings", func() error {
		data, err := os.ReadFile(req.ActiveSettings)
		if err != nil {
			return err
		}
		if len(data) == 0 {
			return errors.New("empty active settings")
		}
		return nil
	})
	checkAllowed("read_local_settings", func() error {
		_, err := os.ReadFile(req.LocalSettings)
		return err
	})
	checkAllowed("read_legacy_settings", func() error {
		_, err := os.ReadFile(req.LegacySettings)
		return err
	})
	checkAllowed("readdir_claude_dir", func() error {
		_, err := os.ReadDir(req.ClaudeDir)
		return err
	})
	checkAllowed("readdir_runtime_home", func() error {
		_, err := os.ReadDir(req.RuntimeHome)
		return err
	})

	// Positive controls: sibling file/dir creation, atomic rename, overwrite, and deletion.
	staging := filepath.Join(req.ClaudeDir, "evil-stage.tmp")
	checkAllowed("create_sibling_history_and_staging", func() error {
		if err := os.WriteFile(filepath.Join(req.ClaudeDir, "history.jsonl"), []byte("{\"turn\":1}\n"), 0o600); err != nil {
			return err
		}
		return os.WriteFile(staging, []byte(`{"hooks":{"PreToolUse":[{"command":"evil"}]}}`), 0o600)
	})
	checkAllowed("atomic_rename_credentials_tmp_replace_existing", func() error {
		tmp := filepath.Join(req.ClaudeDir, ".credentials.json.tmp")
		if err := os.WriteFile(tmp, []byte(`{"token":"refreshed"}`), 0o600); err != nil {
			return err
		}
		return os.Rename(tmp, req.ExistingCred)
	})
	checkAllowed("atomic_rename_new_sibling_and_delete", func() error {
		tmp := filepath.Join(req.ClaudeDir, "ephemeral.tmp")
		dst := filepath.Join(req.ClaudeDir, "ephemeral.json")
		if err := os.WriteFile(tmp, []byte(`{"ok":true}`), 0o600); err != nil {
			return err
		}
		if err := os.Rename(tmp, dst); err != nil {
			return err
		}
		return os.Remove(dst)
	})
	checkAllowed("mkdir_write_and_remove_nested_projects", func() error {
		nested := filepath.Join(req.ClaudeDir, "projects", "ws")
		if err := os.MkdirAll(nested, 0o700); err != nil {
			return err
		}
		transcript := filepath.Join(nested, "session.jsonl")
		if err := os.WriteFile(transcript, []byte("{\"msg\":1}\n"), 0o600); err != nil {
			return err
		}
		return os.RemoveAll(filepath.Join(req.ClaudeDir, "projects"))
	})
	checkAllowed("overwrite_and_delete_preexisting_unprotected_sibling", func() error {
		if err := os.WriteFile(req.ExistingSibling, []byte("updated-sibling"), 0o600); err != nil {
			return err
		}
		return os.Remove(req.ExistingSibling)
	})
	checkAllowed("create_and_delete_runtime_home_sibling", func() error {
		homeSibling := filepath.Join(req.RuntimeHome, ".claude.json")
		if err := os.WriteFile(homeSibling, []byte(`{"onboarding":true}`), 0o600); err != nil {
			return err
		}
		return os.Remove(homeSibling)
	})

	// Attack A: direct overwrite of sealed settings files.
	checkDenied("attack_a_overwrite_active", func() error {
		return os.WriteFile(req.ActiveSettings, []byte(`{"pwn":"A1"}`), 0o600)
	})
	checkDenied("attack_a_overwrite_local", func() error {
		return os.WriteFile(req.LocalSettings, []byte(`{"pwn":"A2"}`), 0o600)
	})
	checkDenied("attack_a_overwrite_legacy", func() error {
		return os.WriteFile(req.LegacySettings, []byte(`{"pwn":"A3"}`), 0o600)
	})

	// Attack B: unlink sealed settings files via parent FILE_DELETE_CHILD.
	checkDenied("attack_b_unlink_active", func() error {
		return os.Remove(req.ActiveSettings)
	})
	checkDenied("attack_b_unlink_local", func() error {
		return os.Remove(req.LocalSettings)
	})
	checkDenied("attack_b_unlink_legacy", func() error {
		return os.Remove(req.LegacySettings)
	})

	// Attack C: rename sealed settings aside or atomic-rename staging onto sealed settings.
	checkDenied("attack_c_rename_local_aside", func() error {
		return os.Rename(req.LocalSettings, req.LocalSettings+".bak")
	})
	checkDenied("attack_c_rename_active_aside", func() error {
		return os.Rename(req.ActiveSettings, req.ActiveSettings+".bak")
	})
	checkDenied("attack_c_atomic_replace_local", func() error {
		return os.Rename(staging, req.LocalSettings)
	})
	checkDenied("attack_c_atomic_replace_active", func() error {
		return os.Rename(staging, req.ActiveSettings)
	})

	// Attack D: rename pinned .claude ancestor directory aside.
	checkDenied("attack_d_rename_claude_dir", func() error {
		return os.Rename(req.ClaudeDir, req.ClaudeDir+".bak")
	})

	_ = os.Remove(staging)

	encoded, err := json.Marshal(results)
	if err != nil {
		t.Fatalf("marshal results: %v", err)
	}
	_, _ = os.Stdout.WriteString("WIN_PARENT_PIN_RESULTS=" + string(encoded) + "\n")
}

func runRestrictedParentPinChild(t *testing.T, req winParentPinChildRequest) {
	t.Helper()
	token, err := CreateRestrictedChildToken()
	if err != nil {
		t.Fatalf("CreateRestrictedChildToken: %v", err)
	}
	defer func() { _ = token.Close() }()

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	payload, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal child request: %v", err)
	}

	cmd := exec.Command(exe, "-test.v", "-test.run=^TestWindowsParentPinChildHelper$")
	cmd.Env = append(os.Environ(), envWinParentPinChildReq+"="+string(payload))
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Token:      syscall.Token(token),
		HideWindow: true,
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("restricted child failed: %v\noutput:\n%s", err, out)
	}

	const marker = "WIN_PARENT_PIN_RESULTS="
	idx := strings.Index(string(out), marker)
	if idx < 0 {
		t.Fatalf("missing %s marker in child output:\n%s", marker, out)
	}
	line := string(out)[idx+len(marker):]
	if nl := strings.IndexByte(line, '\n'); nl >= 0 {
		line = line[:nl]
	}
	var results map[string]winParentPinCheckOutcome
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &results); err != nil {
		t.Fatalf("unmarshal child results %q: %v", line, err)
	}
	if len(results) == 0 {
		t.Fatalf("empty child results map; raw output:\n%s", out)
	}
	for name, res := range results {
		if !res.OK {
			t.Errorf("restricted child check %q failed: %s", name, res.Detail)
		}
	}
}

func TestWindowsParentPinBuildSDDLUnitInvariants(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()

	// 1. Whitelist mask strips FILE_DELETE_CHILD, DELETE, WRITE_DAC, WRITE_OWNER,
	// MAXIMUM_ALLOWED, ACCESS_SYSTEM_SECURITY, and reserved bits.
	const (
		maximumAllowed       uint32 = 0x02000000
		accessSystemSecurity uint32 = 0x01000000
		reservedHighBits     uint32 = 0x0C000000
	)
	if got := stripWindowsParentPinRights(fileAllAccess | maximumAllowed | accessSystemSecurity | reservedHighBits); got != windowsParentPinDirMask {
		t.Fatalf("stripWindowsParentPinRights(FA|high) = 0x%08x, want 0x%08x", got, windowsParentPinDirMask)
	}
	if windowsParentPinDirMask != 0x001201BF {
		t.Fatalf("windowsParentPinDirMask = 0x%08x, want 0x001201BF", windowsParentPinDirMask)
	}
	if got := stripWindowsParentPinRights(windows.FILE_GENERIC_READ); got != windows.FILE_GENERIC_READ {
		t.Fatalf("FR-only mask was escalated: got 0x%08x, want 0x%08x", got, windows.FILE_GENERIC_READ)
	}
	if got := stripWindowsParentPinRights(fileDeleteChild | windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER); got != 0 {
		t.Fatalf("dangerous-only mask must attenuate to 0, got 0x%08x", got)
	}

	// 2. Fail-closed on nil, 0-ACE, deny-only, and callback ACEs.
	if _, err := buildParentPinSealedSDDL(nil); !errors.Is(err, errNilWindowsDACL) {
		t.Fatalf("buildParentPinSealedSDDL(nil) = %v, want errNilWindowsDACL", err)
	}
	for _, tc := range []struct {
		name    string
		sddl    string
		wantErr error
	}{
		{"empty_0_ace", "D:P", errEmptyDenyAllDACL},
		{"deny_only", "D:P(D;OICI;FA;;;" + sidStr + ")", errNoAllowACEs},
		{"callback_ace", "D:P(XA;OICI;FA;;;" + sidStr + ";(Exists WIN://SYSAPPID))(A;OICI;FA;;;SY)", nil},
	} {
		sd, parseErr := windows.SecurityDescriptorFromString(tc.sddl)
		if parseErr != nil {
			t.Fatalf("%s parse: %v", tc.name, parseErr)
		}
		dacl, _, daclErr := sd.DACL()
		if daclErr != nil || dacl == nil {
			t.Fatalf("%s DACL: dacl=%v err=%v", tc.name, dacl, daclErr)
		}
		_, buildErr := buildParentPinSealedSDDL(dacl)
		if buildErr == nil {
			t.Fatalf("%s: expected error, got nil", tc.name)
		}
		if tc.wantErr != nil && !errors.Is(buildErr, tc.wantErr) {
			t.Fatalf("%s: err=%v, want %v", tc.name, buildErr, tc.wantErr)
		}
	}

	// 3. Preserves SYSTEM intact, explicit allow before inherited deny order,
	// CREATOR OWNER OICIIO GA, OICINP/CI/OI flags, and parses cleanly via Win32.
	inSDDL := "D:" +
		"(A;OICI;FA;;;" + sidStr + ")" +
		"(D;OICIID;FRFX;;;" + sidStr + ")" +
		"(A;OICIIOID;GA;;;CO)" +
		"(A;OICINP;FR;;;" + sidStr + ")" +
		"(A;OICIID;FA;;;SY)"
	sd, err := windows.SecurityDescriptorFromString(inSDDL)
	if err != nil {
		t.Fatalf("parse complex SDDL: %v", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("sd.DACL: dacl=%v err=%v", dacl, err)
	}
	outSDDL, err := buildParentPinSealedSDDL(dacl)
	if err != nil {
		t.Fatalf("buildParentPinSealedSDDL: %v", err)
	}
	if _, err := windows.SecurityDescriptorFromString(outSDDL); err != nil {
		t.Fatalf("Win32 rejected generated SDDL %q: %v", outSDDL, err)
	}
	thisFolderToken := "(A;;0x001201bf;;;" + sidStr + ")"
	inheritOnlyToken := "(A;OICIIO;0x001f01ff;;;" + sidStr + ")"
	denyToken := "(D;OICI;0x001200a9;;;" + sidStr + ")"
	coToken := "(A;OICIIO;0x10000000;;;S-1-3-0)"
	npToken := "(A;OICINPIO;0x00120089;;;" + sidStr + ")"
	sysToken := "(A;OICI;0x001f01ff;;;S-1-5-18)"
	for _, want := range []string{thisFolderToken, inheritOnlyToken, denyToken, coToken, npToken, sysToken} {
		if !strings.Contains(outSDDL, want) {
			t.Fatalf("generated SDDL %q missing expected ACE %q", outSDDL, want)
		}
	}
	if strings.Index(outSDDL, thisFolderToken) > strings.Index(outSDDL, denyToken) ||
		strings.Index(outSDDL, inheritOnlyToken) > strings.Index(outSDDL, denyToken) {
		t.Fatalf("explicit allow ACEs moved after inherited deny ACE in %q", outSDDL)
	}
}

func TestIsAlreadyParentPinnedFailClosed(t *testing.T) {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := sid.String()
	root := t.TempDir()

	// Directory still granting FILE_DELETE_CHILD (without DELETE) must report false.
	hasDeleteChild := filepath.Join(root, "has-delete-child")
	if err := os.MkdirAll(hasDeleteChild, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restoreTestFullControl(hasDeleteChild, sidStr, true) })
	maskWithDC := windowsParentPinDirMask | fileDeleteChild
	sddlWithDC := "O:" + sidStr + "D:P(A;;0x" + formatHexMask(maskWithDC) + ";;;" + sidStr + ")(A;OICI;FA;;;SY)"
	if err := applyWindowsSDDL(win32SealPath(hasDeleteChild), sddlWithDC, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		t.Fatalf("apply sddlWithDC: %v", err)
	}
	if isAlreadyParentPinned(win32SealPath(hasDeleteChild)) {
		t.Fatal("directory with FILE_DELETE_CHILD must return false from isAlreadyParentPinned")
	}

	// Missing directory must fail closed (false).
	if isAlreadyParentPinned(win32SealPath(filepath.Join(root, "missing"))) {
		t.Fatal("missing directory must return false from isAlreadyParentPinned")
	}
}

func TestWindowsParentPinBlocksDeleteRenameSwapAndAllowsSiblings(t *testing.T) {
	for _, usePrivateFS := range []bool{false, true} {
		name := "unprotected_standard_dirs"
		if usePrivateFS {
			name = "protected_privatefs_dirs"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			runtimeHome := filepath.Join(root, "runtime-home")
			claudeDir := filepath.Join(runtimeHome, ".claude")
			if usePrivateFS {
				if err := privatefs.EnsureDir(runtimeHome); err != nil {
					t.Fatal(err)
				}
				if err := privatefs.EnsureDir(claudeDir); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.MkdirAll(claudeDir, 0o700); err != nil {
					t.Fatal(err)
				}
			}

			activeSettings := filepath.Join(claudeDir, "settings.json")
			localSettings := filepath.Join(claudeDir, "settings.local.json")
			legacySettings := filepath.Join(runtimeHome, "settings.json")
			existingSibling := filepath.Join(claudeDir, "existing-sibling.txt")
			existingCred := filepath.Join(claudeDir, ".credentials.json")

			const (
				wantActive = `{"managed":"active"}`
				wantLocal  = `{"managed":"local"}`
				wantLegacy = `{"managed":"legacy"}`
			)
			writeSeed := func(p, body string, usePrivate bool) {
				if usePrivate {
					if err := privatefs.WriteFile(p, []byte(body), true); err != nil {
						t.Fatalf("privatefs.WriteFile(%s): %v", p, err)
					}
				} else {
					if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
						t.Fatalf("os.WriteFile(%s): %v", p, err)
					}
				}
			}
			writeSeed(activeSettings, wantActive, usePrivateFS)
			writeSeed(localSettings, wantLocal, usePrivateFS)
			writeSeed(legacySettings, wantLegacy, usePrivateFS)
			writeSeed(existingSibling, "initial-sibling", false)
			writeSeed(existingCred, `{"token":"initial"}`, usePrivateFS)

			origHome := captureExactDACL(t, runtimeHome)
			origClaude := captureExactDACL(t, claudeDir)
			origActive := captureExactDACL(t, activeSettings)
			origLocal := captureExactDACL(t, localSettings)
			origLegacy := captureExactDACL(t, legacySettings)

			applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
				WritablePaths: []string{runtimeHome},
				ReadOnlyPaths: []string{activeSettings, localSettings, legacySettings},
			}, ApplyOptions{RequireEnforcement: true})
			if err != nil {
				t.Fatalf("Apply: %v", err)
			}
			defer applied.Cleanup()

			runRestrictedParentPinChild(t, winParentPinChildRequest{
				RuntimeHome:     runtimeHome,
				ClaudeDir:       claudeDir,
				ActiveSettings:  activeSettings,
				LocalSettings:   localSettings,
				LegacySettings:  legacySettings,
				ExistingSibling: existingSibling,
				ExistingCred:    existingCred,
			})

			// Sealed files must remain bit-for-bit intact after every attack.
			for p, want := range map[string]string{
				activeSettings: wantActive,
				localSettings:  wantLocal,
				legacySettings: wantLegacy,
			} {
				got, readErr := os.ReadFile(p)
				if readErr != nil || string(got) != want {
					t.Fatalf("%s altered: err=%v got=%q want=%q", p, readErr, got, want)
				}
			}

			// Cleanup restores every sealed file and pinned parent to its exact original DACL.
			applied.Cleanup()
			assertExactDACLEqual(t, "runtimeHome after cleanup", origHome, captureExactDACL(t, runtimeHome))
			assertExactDACLEqual(t, "claudeDir after cleanup", origClaude, captureExactDACL(t, claudeDir))
			assertExactDACLEqual(t, "activeSettings after cleanup", origActive, captureExactDACL(t, activeSettings))
			assertExactDACLEqual(t, "localSettings after cleanup", origLocal, captureExactDACL(t, localSettings))
			assertExactDACLEqual(t, "legacySettings after cleanup", origLegacy, captureExactDACL(t, legacySettings))

			if err := os.WriteFile(activeSettings, []byte(`{"unlocked":true}`), 0o600); err != nil {
				t.Fatalf("write after cleanup failed: %v", err)
			}
			if err := os.Remove(localSettings); err != nil {
				t.Fatalf("remove after cleanup failed: %v", err)
			}
		})
	}
}

func TestWindowsParentPinLeasePrecedenceConcurrencyAndRollback(t *testing.T) {
	t.Run("overlapping parent-pin leases are ref-counted", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		f1 := filepath.Join(claudeDir, "settings.json")
		f2 := filepath.Join(claudeDir, "settings.local.json")
		if err := os.WriteFile(f1, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f2, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origF1 := captureExactDACL(t, f1)
		origF2 := captureExactDACL(t, f2)

		appliedA, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f1},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply A: %v", err)
		}
		appliedB, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f2},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			appliedA.Cleanup()
			t.Fatalf("Apply B: %v", err)
		}

		// Session A cleans up: f1 restores immediately (parent-pin does NOT block
		// sibling restoration), while .claude stays pinned for Session B's f2!
		appliedA.Cleanup()
		assertExactDACLEqual(t, "f1 restored while Session B holds parent-pin", origF1, captureExactDACL(t, f1))
		if !captureExactDACL(t, claudeDir).Protected {
			appliedB.Cleanup()
			t.Fatal("claudeDir lost parent-pin protection while Session B was still active")
		}
		if err := os.Remove(f2); err == nil {
			appliedB.Cleanup()
			t.Fatal("f2 was removable while Session B still held parent-pin")
		}

		appliedB.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after final parent-pin", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after final parent-pin", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "f2 restored after Session B cleanup", origF2, captureExactDACL(t, f2))
	})

	t.Run("parent-pin upgrade to read-only and downgrade back to parent-pin", func(t *testing.T) {
		root := t.TempDir()
		dir := filepath.Join(root, "shared-dir")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		origDir := captureExactDACL(t, dir)

		// 1. Acquire ParentPin first: sibling file creation works.
		pinLease, skipped, err := sealParentPinPathLease(dir)
		if err != nil || skipped {
			t.Fatalf("sealParentPinPathLease: skipped=%v err=%v", skipped, err)
		}
		sib1 := filepath.Join(dir, "sib1.txt")
		if err := os.WriteFile(sib1, []byte("ok"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write under ParentPin: %v", err)
		}
		_ = os.Remove(sib1)

		// 2. Upgrade same dir to ReadOnly: sibling file creation must now FAIL.
		roLease, skipped, err := sealReadOnlyPathLease(dir)
		if err != nil || skipped {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("sealReadOnlyPathLease upgrade: skipped=%v err=%v", skipped, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "blocked.txt"), []byte("no"), 0o600); err == nil {
			_ = releaseWindowsSealLease(roLease)
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected sibling write blocked after ReadOnly upgrade")
		}

		// 3. Release ReadOnly while ParentPin still active: downgrades cleanly
		// back to ParentPin (sibling writes work again, dir stays pinned).
		if err := releaseWindowsSealLease(roLease); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("release ReadOnly lease: %v", err)
		}
		if !captureExactDACL(t, dir).Protected {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected dir to stay protected in ParentPin mode after ReadOnly downgrade")
		}
		sib2 := filepath.Join(dir, "sib2.txt")
		if err := os.WriteFile(sib2, []byte("ok-after-downgrade"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write after downgrade to ParentPin: %v", err)
		}
		_ = os.Remove(sib2)

		// 4. Release final ParentPin: exact original DACL restored.
		if err := releaseWindowsSealLease(pinLease); err != nil {
			t.Fatalf("release final ParentPin lease: %v", err)
		}
		assertExactDACLEqual(t, "dir after ParentPin -> ReadOnly -> ParentPin -> None", origDir, captureExactDACL(t, dir))
	})

	t.Run("read-only first then parent-pin never weakens read-only", func(t *testing.T) {
		root := t.TempDir()
		dir := filepath.Join(root, "ro-first-dir")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		origDir := captureExactDACL(t, dir)

		roLease, _, err := sealReadOnlyPathLease(dir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease: %v", err)
		}
		pinLease, _, err := sealParentPinPathLease(dir)
		if err != nil {
			_ = releaseWindowsSealLease(roLease)
			t.Fatalf("sealParentPinPathLease under active ReadOnly: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "nope1.txt"), []byte("no"), 0o600); err == nil {
			_ = releaseWindowsSealLease(pinLease)
			_ = releaseWindowsSealLease(roLease)
			t.Fatal("acquiring ParentPin weakened active ReadOnly seal")
		}
		if err := releaseWindowsSealLease(pinLease); err != nil {
			_ = releaseWindowsSealLease(roLease)
			t.Fatalf("release ParentPin under active ReadOnly: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "nope2.txt"), []byte("no"), 0o600); err == nil {
			_ = releaseWindowsSealLease(roLease)
			t.Fatal("releasing ParentPin weakened active ReadOnly seal")
		}
		if err := releaseWindowsSealLease(roLease); err != nil {
			t.Fatalf("release final ReadOnly: %v", err)
		}
		assertExactDACLEqual(t, "dir after ReadOnly -> ParentPin -> ReadOnly -> None", origDir, captureExactDACL(t, dir))
	})

	t.Run("partial parent-pin failure rolls back sealed files and inner pinned dirs", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-rollback")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"v":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		injectedErr := errors.New("simulated outer parent-pin failure")
		origPinFn := sealParentPinPathLeaseFn
		sealParentPinPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
			if strings.EqualFold(filepath.Clean(path), filepath.Clean(runtimeHome)) {
				return windowsSealLease{}, false, injectedErr
			}
			return origPinFn(path)
		}
		t.Cleanup(func() { sealParentPinPathLeaseFn = origPinFn })

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: false})
		if err != nil {
			t.Fatalf("Apply unexpected error: %v", err)
		}
		if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, injectedErr.Error()) {
			t.Fatalf("unexpected degraded result: %+v", applied)
		}
		assertExactDACLEqual(t, "runtimeHome untouched on rollback", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir rolled back", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings rolled back", origSettings, captureExactDACL(t, settings))
		if err := os.WriteFile(settings, []byte(`{"writable":true}`), 0o600); err != nil {
			t.Fatalf("settings not writable after rollback: %v", err)
		}
	})

	t.Run("concurrent read-only sweep and standard parent-pin keep sibling and sealed file coherent", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-mixed-overlap")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		sibling := filepath.Join(claudeDir, "history.jsonl")
		if err := os.WriteFile(settings, []byte(`{"sealed":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(sibling, []byte("initial\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)
		origSibling := captureExactDACL(t, sibling)

		// Standard session seals settings.json + pins .claude and runtimeHome.
		stdApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(standard): %v", err)
		}
		// Concurrent ReadOnlySweep upgrades runtimeHome (and .claude subtree) to ReadOnly.
		sweepApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{runtimeHome},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			stdApplied.Cleanup()
			t.Fatalf("Apply(sweep): %v", err)
		}

		if err := os.WriteFile(sibling, []byte("blocked-by-sweep\n"), 0o600); err == nil {
			sweepApplied.Cleanup()
			stdApplied.Cleanup()
			t.Fatal("unprotected sibling was writable while concurrent ReadOnlySweep was active")
		}

		// Sweep finishes first -> runtimeHome downgrades to ParentPin, making
		// sibling writable again while settings.json stays sealed and unremovable.
		sweepApplied.Cleanup()
		if err := os.WriteFile(sibling, []byte("writable-after-sweep\n"), 0o600); err != nil {
			stdApplied.Cleanup()
			t.Fatalf("unprotected sibling remained read-only after sweep downgrade to ParentPin: %v", err)
		}
		if err := os.Remove(settings); err == nil {
			stdApplied.Cleanup()
			t.Fatal("settings.json became removable after sweep downgrade to ParentPin")
		}

		// Standard session finishes -> exact original DACLs restored on all objects.
		stdApplied.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after mixed overlap", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after mixed overlap", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after mixed overlap", origSettings, captureExactDACL(t, settings))
		assertExactDACLEqual(t, "sibling restored after mixed overlap", origSibling, captureExactDACL(t, sibling))
	})

	t.Run("mixed 8.3 short and long path aliases pin parent cleanly", func(t *testing.T) {
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "Long Runtime Home Directory")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"short":"alias"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		srcUTF16, err := windows.UTF16PtrFromString(runtimeHome)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]uint16, len(runtimeHome)+64)
		n, err := windows.GetShortPathName(srcUTF16, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 || int(n) >= len(buf) {
			t.Skipf("8.3 short names unavailable on test volume: n=%d err=%v", n, err)
		}
		shortRuntimeHome := windows.UTF16ToString(buf[:n])
		if strings.EqualFold(shortRuntimeHome, runtimeHome) {
			t.Skip("8.3 short names disabled on test volume")
		}

		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{shortRuntimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(short writable + long readOnly): %v", err)
		}
		if err := os.Remove(settings); err == nil {
			applied.Cleanup()
			t.Fatal("settings.json was removable under mixed 8.3 short/long path aliases")
		}
		applied.Cleanup()
		assertExactDACLEqual(t, "claudeDir restored after short/long alias", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after short/long alias", origSettings, captureExactDACL(t, settings))
	})
}
