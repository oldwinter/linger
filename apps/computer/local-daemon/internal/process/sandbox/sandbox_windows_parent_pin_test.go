//go:build windows

package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	envWinParentPinChildReq       = "LINGER_TEST_WIN_PARENT_PIN_CHILD_REQ"
	envWinParentPinProbeDeleteReq = "LINGER_TEST_WIN_PARENT_PIN_PROBE_DELETE_REQ"
)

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

var expectedWinParentPinCheckKeys = []string{
	"atomic_rename_credentials_tmp_replace_existing",
	"atomic_rename_new_sibling_and_delete",
	"attack_a_overwrite_active",
	"attack_a_overwrite_legacy",
	"attack_a_overwrite_local",
	"attack_b_unlink_active",
	"attack_b_unlink_legacy",
	"attack_b_unlink_local",
	"attack_c_atomic_replace_active",
	"attack_c_atomic_replace_local",
	"attack_c_rename_active_aside",
	"attack_c_rename_local_aside",
	"attack_d_rename_claude_dir",
	"attack_d_rename_runtime_home",
	"create_and_delete_runtime_home_sibling",
	"create_sibling_history_and_staging",
	"mkdir_write_and_remove_nested_projects",
	"overwrite_and_delete_preexisting_unprotected_sibling",
	"read_active_settings",
	"read_legacy_settings",
	"read_local_settings",
	"readdir_claude_dir",
	"readdir_runtime_home",
}

func isWindowsAccessDenied(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) ||
		errors.Is(err, os.ErrPermission)
}

func isWindowsRenameBlocked(err error) bool {
	return isWindowsAccessDenied(err) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}

func assertExactWinParentPinResults(t *testing.T, results map[string]winParentPinCheckOutcome, wantKeys []string) {
	t.Helper()
	gotKeys := make([]string, 0, len(results))
	for k := range results {
		gotKeys = append(gotKeys, k)
	}
	slices.Sort(gotKeys)
	sortedWant := slices.Clone(wantKeys)
	slices.Sort(sortedWant)

	if len(gotKeys) != len(sortedWant) || !slices.Equal(gotKeys, sortedWant) {
		var missing, extra []string
		for _, k := range sortedWant {
			if _, ok := results[k]; !ok {
				missing = append(missing, k)
			}
		}
		for _, k := range gotKeys {
			if !slices.Contains(sortedWant, k) {
				extra = append(extra, k)
			}
		}
		t.Fatalf("probe result key set mismatch: got %d keys, want %d (missing=%v extra=%v)", len(gotKeys), len(sortedWant), missing, extra)
	}
	for _, k := range sortedWant {
		res := results[k]
		if !res.OK {
			t.Errorf("restricted child check %q failed: %s", k, res.Detail)
		}
	}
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

	results := make(map[string]winParentPinCheckOutcome, len(expectedWinParentPinCheckKeys))
	checkDeniedWith := func(name string, match func(error) bool, fn func() error) {
		err := fn()
		if err == nil {
			results[name] = winParentPinCheckOutcome{OK: false, Detail: "unexpectedly succeeded"}
			return
		}
		results[name] = winParentPinCheckOutcome{
			OK:     match(err),
			Detail: err.Error(),
		}
	}
	checkDenied := func(name string, fn func() error) {
		checkDeniedWith(name, isWindowsAccessDenied, fn)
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

	// Attack D: rename pinned .claude ancestor directory OR outermost <runtimeHome> aside.
	checkDeniedWith("attack_d_rename_claude_dir", isWindowsRenameBlocked, func() error {
		return os.Rename(req.ClaudeDir, req.ClaudeDir+".bak")
	})
	checkDeniedWith("attack_d_rename_runtime_home", isWindowsRenameBlocked, func() error {
		return os.Rename(req.RuntimeHome, req.RuntimeHome+".bak")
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

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.v", "-test.run=^TestWindowsParentPinChildHelper$")
	cmd.Env = append(os.Environ(), envWinParentPinChildReq+"="+string(payload))
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Token:      syscall.Token(token),
		HideWindow: true,
	}
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("restricted child timed out: %v\noutput:\n%s", ctx.Err(), out)
	}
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
	assertExactWinParentPinResults(t, results, expectedWinParentPinCheckKeys)
}

// TestWindowsParentPinProbeDeleteHelper runs under CreateRestrictedChildToken
// (stripping elevated SeRestorePrivilege so DeleteFileW cannot bypass NTFS
// DACLs) to verify that os.Remove and os.Rename on a sealed target fail with
// ERROR_ACCESS_DENIED in concurrency and alias tests on elevated CI runners.
func TestWindowsParentPinProbeDeleteHelper(t *testing.T) {
	target := os.Getenv(envWinParentPinProbeDeleteReq)
	if target == "" {
		return
	}
	res := map[string]winParentPinCheckOutcome{}
	if err := os.Remove(target); err == nil {
		res["remove"] = winParentPinCheckOutcome{OK: false, Detail: "unexpectedly succeeded"}
	} else {
		res["remove"] = winParentPinCheckOutcome{OK: isWindowsAccessDenied(err), Detail: err.Error()}
	}
	if err := os.Rename(target, target+".bak"); err == nil {
		_ = os.Rename(target+".bak", target)
		res["rename"] = winParentPinCheckOutcome{OK: false, Detail: "unexpectedly succeeded"}
	} else {
		res["rename"] = winParentPinCheckOutcome{OK: isWindowsAccessDenied(err), Detail: err.Error()}
	}
	encoded, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("marshal delete probe results: %v", err)
	}
	_, _ = os.Stdout.WriteString("WIN_PARENT_PIN_DELETE_PROBE=" + string(encoded) + "\n")
}

func assertRestrictedChildBlockedDeleteAndRename(t *testing.T, targetPath string) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-test.v", "-test.run=^TestWindowsParentPinProbeDeleteHelper$")
	cmd.Env = append(os.Environ(), envWinParentPinProbeDeleteReq+"="+targetPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Token:      syscall.Token(token),
		HideWindow: true,
	}
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("restricted delete probe child timed out for %s: %v\noutput:\n%s", targetPath, ctx.Err(), out)
	}
	if err != nil {
		t.Fatalf("restricted delete probe child failed for %s: %v\noutput:\n%s", targetPath, err, out)
	}
	const marker = "WIN_PARENT_PIN_DELETE_PROBE="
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
		t.Fatalf("unmarshal delete probe results %q: %v", line, err)
	}
	assertExactWinParentPinResults(t, results, []string{"remove", "rename"})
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
	if _, err := buildParentPinSealedSDDL(nil, false); !errors.Is(err, errNilWindowsDACL) {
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
		_, buildErr := buildParentPinSealedSDDL(dacl, false)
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
	outSDDL, err := buildParentPinSealedSDDL(dacl, false)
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

	// 4. Ancestor-inherited read-only ACE (from an overlapping ReadOnlySweep)
	// must NEVER be frozen as read-only for the current user: ParentPin always
	// emits explicit 0x001201bf this-folder + OICIIO 0x001f01ff inherit-only.
	for _, tc := range []struct {
		name string
		sddl string
	}{
		{
			name: "inherited_readonly_user_ace",
			sddl: "D:AI(A;OICIID;0x001200a9;;;BA)(A;OICIID;0x001200a9;;;" + sidStr + ")(A;OICIID;FA;;;SY)",
		},
		{
			name: "inherited_readonly_group_only_ace",
			sddl: "D:AI(A;OICIID;0x001200a9;;;BA)(A;OICIID;FA;;;SY)",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			poisonSD, parseErr := windows.SecurityDescriptorFromString(tc.sddl)
			if parseErr != nil {
				t.Fatalf("parse %s: %v", tc.name, parseErr)
			}
			poisonDACL, _, daclErr := poisonSD.DACL()
			if daclErr != nil || poisonDACL == nil {
				t.Fatalf("DACL %s: %v", tc.name, daclErr)
			}
			pinSDDL, buildErr := buildParentPinSealedSDDL(poisonDACL, false)
			if buildErr != nil {
				t.Fatalf("buildParentPinSealedSDDL(%s): %v", tc.name, buildErr)
			}
			if _, parseOutErr := windows.SecurityDescriptorFromString(pinSDDL); parseOutErr != nil {
				t.Fatalf("Win32 rejected %s SDDL %q: %v", tc.name, pinSDDL, parseOutErr)
			}
			if !strings.Contains(pinSDDL, thisFolderToken) || !strings.Contains(pinSDDL, inheritOnlyToken) {
				t.Fatalf("%s SDDL %q missing writable current-user ParentPin ACEs", tc.name, pinSDDL)
			}
		})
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
			useIsolatedWindowsJournalDir(t)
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
			// Verify runtimeHome pin handle was closed cleanly on Cleanup.
			renamedHome := runtimeHome + ".after-cleanup"
			if err := os.Rename(runtimeHome, renamedHome); err != nil {
				t.Fatalf("rename runtimeHome after cleanup failed: %v", err)
			}
		})
	}
}
