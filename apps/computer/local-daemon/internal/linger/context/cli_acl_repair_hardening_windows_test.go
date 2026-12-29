//go:build windows

package lingercontext

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"golang.org/x/sys/windows"
)

func isolateRepairTestJournalDir(t *testing.T) string {
	t.Helper()
	journalDir := filepath.Join(t.TempDir(), "sandbox-acl-journal")
	prev := sandbox.ConfigureWindowsACLJournalDir(journalDir)
	t.Cleanup(func() {
		sandbox.ConfigureWindowsACLJournalDir(prev)
	})
	return journalDir
}

func testWindowsPathFileIdentity(t *testing.T, target string) sandbox.WindowsFileIdentity {
	t.Helper()
	name, err := windows.UTF16PtrFromString(win32ExtendedRepairPath(target))
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%s): %v", target, err)
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%s): %v", target, err)
	}
	defer windows.CloseHandle(handle)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		t.Fatalf("GetFileInformationByHandle(%s): %v", target, err)
	}
	id := windowsFileIdentityFromInfo(info)
	if !id.Valid() {
		t.Fatalf("invalid NTFS file identity for %s: %+v", target, id)
	}
	return id
}

func testCurrentProcessCreateTime(t *testing.T) uint64 {
	t.Helper()
	var created, exited, kernel, userTime windows.Filetime
	if err := windows.GetProcessTimes(windows.CurrentProcess(), &created, &exited, &kernel, &userTime); err != nil {
		t.Fatalf("GetProcessTimes: %v", err)
	}
	return uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime)
}

func TestWindowsLegacyACLRepairRejectsAncestorReparseTOCTOU(t *testing.T) {
	isolateRepairTestJournalDir(t)
	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	registerCleanupRestoreACL(t, cliDir, cfgPath)
	applyTestSDDL(t, cliDir, "D:P", true)
	applyTestSDDL(t, cfgPath, "D:P", true)
	assertZeroACEDACL(t, cliDir)
	assertZeroACEDACL(t, cfgPath)

	teamhubID := testWindowsPathFileIdentity(t, filepath.Join(root, ".teamhub"))

	// Simulate an in-place FSCTL_SET_REPARSE_POINT race on .teamhub AFTER
	// pinWindowsAncestors passes its initial check and BEFORE post-open
	// ancestors.verify() completes.
	var seenTeamhub atomic.Int32
	prevGetInfo := getRepairFileInfoByHandleFn
	getRepairFileInfoByHandleFn = func(handle windows.Handle, info *windows.ByHandleFileInformation) error {
		if err := prevGetInfo(handle, info); err != nil {
			return err
		}
		if windowsFileIdentityFromInfo(*info) == teamhubID {
			if seenTeamhub.Add(1) >= 2 {
				info.FileAttributes |= windows.FILE_ATTRIBUTE_REPARSE_POINT
			}
		}
		return nil
	}
	t.Cleanup(func() { getRepairFileInfoByHandleFn = prevGetInfo })

	repaired, err := repairLegacyCLIDirectory(root, false)
	if err == nil || repaired {
		t.Fatalf("expected post-open ancestor reparse TOCTOU to fail closed, got repaired=%v err=%v", repaired, err)
	}
	if seenTeamhub.Load() < 2 {
		t.Fatalf("expected ancestor .teamhub to be re-verified after opening target, saw %d checks", seenTeamhub.Load())
	}
	assertZeroACEDACL(t, cliDir)
	assertZeroACEDACL(t, cfgPath)
}

func TestWindowsLegacyACLRepairPreservesPersistentJournalSeals(t *testing.T) {
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sealSDDL := fmt.Sprintf("O:%sD:P(A;OICI;FRFX;;;%s)(A;OICI;FA;;;SY)", userSID.String(), userSID.String())

	setupSealedWorkspace := func(t *testing.T) (stateDir, workspace, cliDir, cfgPath string, cliID sandbox.WindowsFileIdentity) {
		t.Helper()
		stateDir = t.TempDir()
		workspace = filepath.Join(stateDir, "context-views", "ctx-journal", "workspace")
		cliDir = filepath.Join(workspace, ".teamhub", "cli")
		if err := os.MkdirAll(cliDir, 0o700); err != nil {
			t.Fatalf("mkdir cliDir: %v", err)
		}
		cfgPath = filepath.Join(cliDir, "config.json")
		if err := os.WriteFile(cfgPath, []byte(`{"version":1}`), 0o600); err != nil {
			t.Fatalf("write config.json: %v", err)
		}
		registerCleanupRestoreACL(t, cliDir, cfgPath)
		applyTestSDDL(t, cliDir, sealSDDL, true)
		cliID = testWindowsPathFileIdentity(t, cliDir)
		return stateDir, workspace, cliDir, cfgPath, cliID
	}

	assertSealPreserved := func(t *testing.T, stateDir, workspace, cliDir, cfgPath string) {
		t.Helper()
		before := testDACLString(t, cliDir)
		RepairLegacyManagedWindowsACLs(stateDir)
		repaired, repairErr := repairLegacyCLIDirectory(workspace, false)
		if repairErr != nil || repaired {
			t.Fatalf("repairLegacyCLIDirectory under persistent journal returned repaired=%v err=%v, want false, nil", repaired, repairErr)
		}
		if after := testDACLString(t, cliDir); after != before {
			t.Fatalf("persistent journal seal was overwritten: before=%s after=%s", before, after)
		}
		f, writeErr := os.OpenFile(cfgPath, os.O_WRONLY|os.O_APPEND, 0)
		if f != nil {
			_ = f.Close()
		}
		if !errors.Is(writeErr, os.ErrPermission) {
			t.Fatalf("expected preserved FRFX seal to keep config.json non-writable, got err=%v", writeErr)
		}
	}

	t.Run("live_peer_owner_journal_entry", func(t *testing.T) {
		journalDir := isolateRepairTestJournalDir(t)
		stateDir, workspace, cliDir, cfgPath, cliID := setupSealedWorkspace(t)
		if err := privatefs.EnsureDir(journalDir); err != nil {
			t.Fatal(err)
		}
		payload, err := json.Marshal(map[string]any{
			"version":              2,
			"canonical_path":       cliDir,
			"normalized_path":      strings.ToLower(cliDir),
			"is_dir":               true,
			"volume_serial_number": cliID.VolumeSerialNumber,
			"file_index_high":      cliID.FileIndexHigh,
			"file_index_low":       cliID.FileIndexLow,
			"original_sddl":        fmt.Sprintf("D:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", userSID.String()),
			"original_protected":   true,
			"owners": []map[string]any{{
				"pid":           os.Getpid(),
				"creation_time": testCurrentProcessCreateTime(t),
				"instance_id":   "live-peer-instance",
				"mode":          "read-only",
			}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := privatefs.WriteFile(filepath.Join(journalDir, cliID.JournalEntryID()+".json"), payload, false); err != nil {
			t.Fatal(err)
		}
		assertSealPreserved(t, stateDir, workspace, cliDir, cfgPath)
	})

	for _, tc := range []struct {
		name    string
		content []byte
	}{
		{"corrupt_journal_entry", []byte("{broken")},
		{"oversize_journal_entry", []byte(`{"pad":"` + strings.Repeat("z", 65*1024) + `"}`)},
		{"legacy_v1_missing_file_id", []byte(`{"version":1,"canonical_path":"C:\\legacy\\cli","normalized_path":"c:\\legacy\\cli","is_dir":true,"orig_sddl":"D:","was_protected":false,"owner_pid":999,"owner_create_time":1234}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			journalDir := isolateRepairTestJournalDir(t)
			stateDir, workspace, cliDir, cfgPath, _ := setupSealedWorkspace(t)
			if err := privatefs.EnsureDir(journalDir); err != nil {
				t.Fatal(err)
			}
			if err := privatefs.WriteFile(filepath.Join(journalDir, tc.name+".json"), tc.content, false); err != nil {
				t.Fatal(err)
			}
			assertSealPreserved(t, stateDir, workspace, cliDir, cfgPath)
		})
	}
}

func TestWindowsLegacyACLRepairBlocksInheritedGroupDenyAndNonAllowACEs(t *testing.T) {
	isolateRepairTestJournalDir(t)
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatalf("WinLocalSystemSid: %v", err)
	}
	user := userSID.String()

	// 1. Direct ACE-type classification: only ACCESS_ALLOWED_ACE_TYPE (0x00) is
	// non-blocking; DENY (0x01), object DENY (0x06), callback ALLOW/DENY
	// (0x09/0x0A), and callback-object DENY (0x0C) must all fail closed.
	if blocksDACLRepair(windows.ACCESS_ALLOWED_ACE_TYPE) {
		t.Fatal("blocksDACLRepair must allow ACCESS_ALLOWED_ACE_TYPE")
	}
	for _, aceType := range []uint8{
		windows.ACCESS_DENIED_ACE_TYPE, // 0x01
		0x05,                           // ACCESS_ALLOWED_OBJECT_ACE_TYPE
		0x06,                           // ACCESS_DENIED_OBJECT_ACE_TYPE
		0x09,                           // ACCESS_ALLOWED_CALLBACK_ACE_TYPE
		0x0A,                           // ACCESS_DENIED_CALLBACK_ACE_TYPE
		0x0B,                           // ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
		0x0C,                           // ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE
	} {
		if !blocksDACLRepair(aceType) {
			t.Fatalf("blocksDACLRepair(0x%02x) = false, want true", aceType)
		}
	}

	// 2. Inherited group DENY ACEs (Everyone, Authenticated Users, BUILTIN\Users,
	// BUILTIN\Administrators) and callback/object DENY ACEs must set
	// hasBlockingDeny=true in both inspectDirDACL and inspectChildFileDACL.
	blockingSDDLs := []struct {
		name string
		sddl string
	}{
		{"inherited_deny_everyone", fmt.Sprintf("O:%sD:(D;ID;0x0010;;;WD)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"inherited_deny_authenticated_users", fmt.Sprintf("O:%sD:(D;ID;0x0010;;;AU)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"inherited_deny_builtin_users", fmt.Sprintf("O:%sD:(D;ID;0x0010;;;BU)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"inherited_deny_builtin_admins", fmt.Sprintf("O:%sD:(D;ID;0x0010;;;BA)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"inherited_inherit_only_deny_everyone", fmt.Sprintf("O:%sD:(D;OICIIOID;0x0010;;;WD)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"callback_deny_0x0A", fmt.Sprintf("O:%sD:P(XD;;FR;;;WD;(Exists WIN://SYSAPPID))(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"callback_allow_0x09", fmt.Sprintf("O:%sD:P(XA;;FA;;;%s;(Exists WIN://SYSAPPID))(A;;FA;;;SY)", user, user)},
		{"object_deny_0x06", fmt.Sprintf("O:%sD:P(OD;;FR;00000000-0000-0000-0000-000000000001;;WD)(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
		{"callback_object_allow_0x0B", fmt.Sprintf("O:%sD:P(ZA;;FR;00000000-0000-0000-0000-000000000001;;WD;(Exists WIN://SYSAPPID))(A;;FA;;;%s)(A;;FA;;;SY)", user, user)},
	}
	for _, tc := range blockingSDDLs {
		t.Run(tc.name, func(t *testing.T) {
			sd, sdErr := windows.SecurityDescriptorFromString(tc.sddl)
			if sdErr != nil {
				t.Fatalf("SecurityDescriptorFromString(%s): %v", tc.sddl, sdErr)
			}
			dirState, dirErr := inspectDirDACL(sd, userSID, systemSID)
			if dirErr != nil || !dirState.hasBlockingDeny {
				t.Fatalf("inspectDirDACL(%s) = (%+v, %v), want hasBlockingDeny=true", tc.name, dirState, dirErr)
			}
			childState, childErr := inspectChildFileDACL(sd, userSID)
			if childErr != nil || !childState.hasBlockingDeny {
				t.Fatalf("inspectChildFileDACL(%s) = (%+v, %v), want hasBlockingDeny=true", tc.name, childState, childErr)
			}
		})
	}
	t.Run("callback_object_deny_0x0C", func(t *testing.T) {
		sd, sdErr := windows.SecurityDescriptorFromString(
			fmt.Sprintf("O:%sD:P(ZA;;FR;00000000-0000-0000-0000-000000000001;;WD;(Exists WIN://SYSAPPID))(A;;FA;;;%s)(A;;FA;;;SY)", user, user),
		)
		if sdErr != nil {
			t.Fatalf("SecurityDescriptorFromString(ZA): %v", sdErr)
		}
		dacl, _, daclErr := sd.DACL()
		if daclErr != nil || dacl == nil || dacl.AceCount == 0 {
			t.Fatalf("DACL(ZA): dacl=%v err=%v", dacl, daclErr)
		}
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, 0, &ace); err != nil {
			t.Fatalf("GetAce(0): %v", err)
		}
		// Binary layout of 0x0B (ACCESS_ALLOWED_CALLBACK_OBJECT_ACE) and 0x0C
		// (ACCESS_DENIED_CALLBACK_OBJECT_ACE) is identical apart from AceType.
		ace.Header.AceType = 0x0C
		dirState, dirErr := inspectDirDACL(sd, userSID, systemSID)
		if dirErr != nil || !dirState.hasBlockingDeny {
			t.Fatalf("inspectDirDACL(0x0C) = (%+v, %v), want hasBlockingDeny=true", dirState, dirErr)
		}
		childState, childErr := inspectChildFileDACL(sd, userSID)
		if childErr != nil || !childState.hasBlockingDeny {
			t.Fatalf("inspectChildFileDACL(0x0C) = (%+v, %v), want hasBlockingDeny=true", childState, childErr)
		}
	})

	// 3. End-to-end filesystem check: an NTFS-inherited group DENY ACE on
	// workspace/.teamhub/cli (from .teamhub) must refuse repair rather than
	// stripping the DENY with D:P.
	root := t.TempDir()
	teamhubDir := filepath.Join(root, ".teamhub")
	cliDir := filepath.Join(teamhubDir, "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	registerCleanupRestoreACL(t, teamhubDir, cliDir, cfgPath)
	// Grant full control to owner+SYSTEM while denying FILE_WRITE_EA (0x0010)
	// to BUILTIN\Users with OICI inheritance so NTFS propagates an inherited
	// group DENY ACE onto cliDir and config.json.
	applyTestSDDL(t, teamhubDir, fmt.Sprintf("O:%sD:P(D;OICI;0x0010;;;BU)(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", user, user), true)
	applyTestSDDL(t, cliDir, fmt.Sprintf("O:%sD:(A;;FR;;;%s)(A;;FA;;;SY)", user, user), false)
	beforeDir := testDACLString(t, cliDir)
	beforeCfg := testDACLString(t, cfgPath)

	repaired, repairErr := repairLegacyCLIDirectory(root, false)
	if repairErr != nil || repaired {
		t.Fatalf("expected inherited group DENY to refuse repair, got repaired=%v err=%v", repaired, repairErr)
	}
	if afterDir := testDACLString(t, cliDir); afterDir != beforeDir {
		t.Fatalf("inherited group DENY stripped on cliDir: before=%s after=%s", beforeDir, afterDir)
	}
	if afterCfg := testDACLString(t, cfgPath); afterCfg != beforeCfg {
		t.Fatalf("inherited group DENY altered config.json: before=%s after=%s", beforeCfg, afterCfg)
	}
}

func TestWindowsLegacyACLRepairReadDirFileIDAndObjCaseInsensitiveAndNullDACL(t *testing.T) {
	isolateRepairTestJournalDir(t)
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatalf("WinLocalSystemSid: %v", err)
	}

	// P3-2: buildRepairObjectAttributes must set OBJ_CASE_INSENSITIVE.
	ntName, err := windows.NewNTUnicodeString("cli")
	if err != nil {
		t.Fatal(err)
	}
	oa := buildRepairObjectAttributes(0, ntName)
	if oa.Attributes&windows.OBJ_CASE_INSENSITIVE == 0 {
		t.Fatalf("expected OBJ_CASE_INSENSITIVE in OBJECT_ATTRIBUTES.Attributes, got 0x%x", oa.Attributes)
	}

	// P3-1: readDirBoundedPinned must fail when File-ID does not match and
	// readDirBounded must reject a junction/reparse directory.
	dirA := t.TempDir()
	dirB := t.TempDir()
	if err := os.WriteFile(filepath.Join(dirA, "a.txt"), []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	idA := testWindowsPathFileIdentity(t, dirA)
	idB := testWindowsPathFileIdentity(t, dirB)
	entries, err := readDirBoundedPinned(dirA, idA, 16)
	if err != nil || len(entries) != 1 || entries[0].Name() != "a.txt" {
		t.Fatalf("readDirBoundedPinned(matching ID) = (%v, %v), want [a.txt], nil", entries, err)
	}
	if _, err := readDirBoundedPinned(dirA, idB, 16); err == nil {
		t.Fatal("readDirBoundedPinned must fail when directory NTFS File-ID mismatches dirHandle")
	}
	linkDir := filepath.Join(t.TempDir(), "junction-dir")
	if err := createTestDirectoryLink(dirA, linkDir); err != nil {
		t.Fatalf("createTestDirectoryLink: %v", err)
	}
	if _, err := readDirBounded(linkDir, 16); err == nil {
		t.Fatal("readDirBounded must reject directory reparse point")
	}

	// P3-3: NULL / absent DACL must be distinguished from 0-ACE empty DACL and
	// emit reason="null_dacl" when tightened.
	for _, sddl := range []string{"O:" + userSID.String() + "D:NO_ACCESS_CONTROL", "O:" + userSID.String()} {
		sd, sdErr := windows.SecurityDescriptorFromString(sddl)
		if sdErr != nil {
			t.Fatalf("SecurityDescriptorFromString(%s): %v", sddl, sdErr)
		}
		dirState, dirErr := inspectDirDACL(sd, userSID, systemSID)
		if dirErr != nil || !dirState.nullDACL || dirState.emptyDACL {
			t.Fatalf("inspectDirDACL(%s) = (%+v, %v), want nullDACL=true emptyDACL=false", sddl, dirState, dirErr)
		}
		childState, childErr := inspectChildFileDACL(sd, userSID)
		if childErr != nil || !childState.nullDACL || childState.emptyDACL {
			t.Fatalf("inspectChildFileDACL(%s) = (%+v, %v), want nullDACL=true emptyDACL=false", sddl, childState, childErr)
		}
	}

	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	registerCleanupRestoreACL(t, cliDir, cfgPath)
	// Apply a world-accessible NULL DACL directly onto cliDir and config.json.
	if err := windows.SetNamedSecurityInfo(cliDir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, nil, nil); err != nil {
		t.Fatalf("SetNamedSecurityInfo(cliDir, nil DACL): %v", err)
	}
	if err := windows.SetNamedSecurityInfo(cfgPath, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, nil, nil); err != nil {
		t.Fatalf("SetNamedSecurityInfo(cfgPath, nil DACL): %v", err)
	}

	repaired, err := repairLegacyCLIDirectory(root, false)
	if err != nil || !repaired {
		t.Fatalf("repairLegacyCLIDirectory(null DACL) = (repaired=%v, err=%v), want (true, nil)", repaired, err)
	}
	assertStrictOwnerAndSystemOnlyDACL(t, cliDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)
	logged := logBuf.String()
	if !strings.Contains(logged, `"kind":"directory","reason":"null_dacl"`) {
		t.Fatalf("expected directory reason=\"null_dacl\" in repair log, got:\n%s", logged)
	}
	if !strings.Contains(logged, `"kind":"file","file_kind":"cli_config","reason":"null_dacl"`) {
		t.Fatalf("expected file reason=\"null_dacl\" in repair log, got:\n%s", logged)
	}
	if strings.Contains(logged, `"reason":"empty_dacl"`) {
		t.Fatalf("expected NULL DACL repair NOT to emit reason=\"empty_dacl\", got:\n%s", logged)
	}
}
