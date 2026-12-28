//go:build windows

package lingercontext

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"golang.org/x/sys/windows"
)

func applyTestSDDL(t *testing.T, target, sddl string, protected bool) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString(%s): %v", sddl, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("DACL(%s): %v", sddl, err)
	}
	secInfo := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)
	if protected {
		secInfo |= windows.PROTECTED_DACL_SECURITY_INFORMATION
	} else {
		secInfo |= windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	}
	if err := windows.SetNamedSecurityInfo(target, windows.SE_FILE_OBJECT, secInfo, nil, nil, dacl, nil); err != nil {
		t.Fatalf("SetNamedSecurityInfo(%s): %v", target, err)
	}
}

func registerCleanupRestoreACL(t *testing.T, paths ...string) {
	t.Helper()
	t.Cleanup(func() {
		sd, err := privatefs.SecurityDescriptor()
		if err != nil {
			return
		}
		dacl, _, err := sd.DACL()
		if err != nil {
			return
		}
		for _, p := range paths {
			_ = windows.SetNamedSecurityInfo(
				p,
				windows.SE_FILE_OBJECT,
				windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION,
				nil, nil, dacl, nil,
			)
		}
	})
}

func simulateLegacyNonInheritableSeal(t *testing.T, dir string) {
	t.Helper()
	sid, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	// Simulate the legacy non-inheritable seal+unlock sequence (missing OICI).
	for _, rights := range []string{"FRFX", "FA"} {
		sddl := fmt.Sprintf("O:%sD:P(A;;%s;;;%s)(A;;FA;;;SY)", sid.String(), rights, sid.String())
		applyTestSDDL(t, dir, sddl, true)
	}
}

func assertStrictOwnerAndSystemOnlyDACL(t *testing.T, target string, isDir bool) {
	t.Helper()
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatalf("WinLocalSystemSid: %v", err)
	}
	sd, err := windows.GetNamedSecurityInfo(target, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", target, err)
	}
	control, _, err := sd.Control()
	if err != nil {
		t.Fatalf("Control(%s): %v", target, err)
	}
	if isDir && control&windows.SE_DACL_PROTECTED == 0 {
		t.Fatalf("directory %s must have SE_DACL_PROTECTED set", target)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil || dacl.AceCount == 0 {
		t.Fatalf("expected non-empty DACL on %s, got dacl=%v err=%v", target, dacl, err)
	}
	hasUser := false
	hasSystem := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatalf("GetAce(%s, %d): %v", target, i, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			t.Fatalf("unexpected non-ALLOW ACE type %d on %s", ace.Header.AceType, target)
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if windows.EqualSid(sid, userSID) {
			hasUser = true
			if isDir && ace.Header.AceFlags&winACLDirInheritFlags != winACLDirInheritFlags {
				t.Fatalf("directory %s owner ACE missing OICI flags: 0x%x", target, ace.Header.AceFlags)
			}
		} else if windows.EqualSid(sid, systemSID) {
			hasSystem = true
			if isDir && ace.Header.AceFlags&winACLDirInheritFlags != winACLDirInheritFlags {
				t.Fatalf("directory %s SYSTEM ACE missing OICI flags: 0x%x", target, ace.Header.AceFlags)
			}
		} else {
			t.Fatalf("unexpected leaked SID %s in DACL of %s", sid.String(), target)
		}
	}
	if !hasUser || !hasSystem {
		t.Fatalf("expected both owner and SYSTEM ACEs on %s (user=%v system=%v)", target, hasUser, hasSystem)
	}
}

func assertZeroACEDACL(t *testing.T, target string) {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(target, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("GetNamedSecurityInfo(%s): %v", target, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatalf("DACL(%s): %v", target, err)
	}
	if dacl == nil || dacl.AceCount != 0 {
		t.Fatalf("expected 0-ACE empty DACL on %s, got AceCount=%d", target, dacl.AceCount)
	}
}

func TestWindowsLegacyACLEmptyRootsLeaveWorkingDirectoryUntouched(t *testing.T) {
	t.Chdir(t.TempDir())
	before := make(map[string]string)
	for _, dir := range []string{
		filepath.Join("context-views", "ctx", "workspace", ".teamhub", "cli"),
		filepath.Join("runtime-homes", "codex", "home", ".linger-config"),
		filepath.Join(".teamhub", "cli"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		simulateLegacyNonInheritableSeal(t, dir)
		before[dir] = testDACLString(t, dir)
	}
	for _, input := range []string{"", " \t\r\n "} {
		RepairLegacyManagedWindowsACLs(input)
		if repaired, err := repairLegacyCLIDirectory(input, true); repaired || err != nil {
			t.Errorf("empty workspace %q: repaired=%v err=%v", input, repaired, err)
		}
		for dir, want := range before {
			if after := testDACLString(t, dir); after != want {
				t.Errorf("empty root %q changed %s DACL from %s to %s", input, dir, want, after)
			}
		}
	}
}

func TestWindowsLegacyACLSelfHealOnStartupAndSandboxIsolation(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	stateDir := filepath.Join(t.TempDir(), "secret-state-root-xyz")
	workspace := filepath.Join(stateDir, "context-views", "ctx-damaged", "workspace")
	cliDir := filepath.Join(workspace, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	runPath := filepath.Join(cliDir, "run.json")
	tokPath := filepath.Join(cliDir, "token")
	for p, content := range map[string]string{
		cfgPath: `{"version":1,"default_profile":"runtime","profiles":{}}` + "\n",
		runPath: `{"run_id":"run-1"}` + "\n",
		tokPath: "th_run_placeholder.sig\n",
	} {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	codexCfgDir := filepath.Join(stateDir, "runtime-homes", "codex", "home-1", ".linger-config")
	if err := os.MkdirAll(codexCfgDir, 0o700); err != nil {
		t.Fatalf("mkdir codexCfgDir: %v", err)
	}
	const secretRuntimeFilename = "secret-filename-xyz"
	codexChild := filepath.Join(codexCfgDir, secretRuntimeFilename)
	if err := os.WriteFile(codexChild, []byte("ok\n"), 0o600); err != nil {
		t.Fatalf("write codexChild: %v", err)
	}

	registerCleanupRestoreACL(t, workspace, cliDir, cfgPath, runPath, tokPath, codexCfgDir, codexChild)

	// Grant an extra non-owner Modify ACE on workspace to simulate a sandbox SID
	// carrying (OI)(CI)(M) on the parent workspace directory.
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sandboxLikeSDDL := fmt.Sprintf("O:%sD:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)(A;OICI;0x001301bf;;;BU)", userSID.String(), userSID.String())
	applyTestSDDL(t, workspace, sandboxLikeSDDL, true)

	// Poison both .teamhub/cli and codex/.linger-config with legacy non-OICI DACLs.
	simulateLegacyNonInheritableSeal(t, cliDir)
	simulateLegacyNonInheritableSeal(t, codexCfgDir)

	assertZeroACEDACL(t, cfgPath)
	assertZeroACEDACL(t, runPath)
	assertZeroACEDACL(t, tokPath)
	assertZeroACEDACL(t, codexChild)

	// Startup hygiene must repair both managed directories and all child files.
	RepairLegacyManagedWindowsACLs(stateDir)

	assertStrictOwnerAndSystemOnlyDACL(t, cliDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)
	assertStrictOwnerAndSystemOnlyDACL(t, runPath, false)
	assertStrictOwnerAndSystemOnlyDACL(t, tokPath, false)
	assertStrictOwnerAndSystemOnlyDACL(t, codexCfgDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, codexChild, false)

	for _, p := range []string{cfgPath, runPath, tokPath, codexChild} {
		if _, err := os.ReadFile(p); err != nil {
			t.Fatalf("ReadFile(%s) failed after startup self-heal: %v", p, err)
		}
	}

	// Also exercise direct per-file child repair (protected read-only / empty
	// child DACLs that do not inherit from parent directory updates) so we
	// verify fixed file_kind logging and zero raw filename leakage.
	roProtectedSDDL := fmt.Sprintf("O:%sD:P(A;;FR;;;%s)", userSID.String(), userSID.String())
	for _, p := range []string{cfgPath, runPath, tokPath, codexChild} {
		applyTestSDDL(t, p, roProtectedSDDL, true)
	}
	RepairLegacyManagedWindowsACLs(stateDir)
	for _, p := range []string{cfgPath, runPath, tokPath, codexChild} {
		assertStrictOwnerAndSystemOnlyDACL(t, p, false)
	}

	logged := logBuf.String()
	if !strings.Contains(logged, "linger.context.windows_acl_repaired") {
		t.Fatalf("expected linger.context.windows_acl_repaired warning log, got: %s", logged)
	}
	for _, wantKind := range []string{`"file_kind":"cli_config"`, `"file_kind":"cli_run"`, `"file_kind":"cli_token"`, `"file_kind":"runtime_config_file"`} {
		if !strings.Contains(logged, wantKind) {
			t.Fatalf("expected fixed file_kind %s in linger.context.windows_acl_repaired log:\n%s", wantKind, logged)
		}
	}
	for _, forbidden := range []string{"secret-state-root-xyz", secretRuntimeFilename, `"entry":`, stateDir, workspace, codexCfgDir} {
		if strings.Contains(logged, forbidden) {
			t.Fatalf("sensitive path or raw filename %q leaked into linger.context.windows_acl_repaired log:\n%s", forbidden, logged)
		}
	}
}

func TestWindowsStartupBudgetIsolationBetweenContextViewsAndRuntimeHomes(t *testing.T) {
	prevCVBudget := winACLContextViewScanBudget
	prevRHBudget := winACLRuntimeHomeScanBudget
	winACLContextViewScanBudget = 4
	winACLRuntimeHomeScanBudget = 16
	t.Cleanup(func() {
		winACLContextViewScanBudget = prevCVBudget
		winACLRuntimeHomeScanBudget = prevRHBudget
	})

	stateDir := t.TempDir()
	for i := 0; i < 10; i++ {
		dir := filepath.Join(stateDir, "context-views", fmt.Sprintf("ctx-%02d", i), "workspace", ".teamhub", "cli")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir context view %d: %v", i, err)
		}
	}

	codexCfgDir := filepath.Join(stateDir, "runtime-homes", "codex", "home-starve", ".linger-config")
	if err := os.MkdirAll(codexCfgDir, 0o700); err != nil {
		t.Fatalf("mkdir codexCfgDir: %v", err)
	}
	codexChild := filepath.Join(codexCfgDir, "entry-1")
	if err := os.WriteFile(codexChild, []byte("ok\n"), 0o600); err != nil {
		t.Fatalf("write codexChild: %v", err)
	}
	registerCleanupRestoreACL(t, codexCfgDir, codexChild)
	simulateLegacyNonInheritableSeal(t, codexCfgDir)
	assertZeroACEDACL(t, codexChild)

	// Even when context-views exceeds its own scan budget, runtime-homes keeps
	// an independent budget and must still be repaired.
	RepairLegacyManagedWindowsACLs(stateDir)

	assertStrictOwnerAndSystemOnlyDACL(t, codexCfgDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, codexChild, false)
	if _, err := os.ReadFile(codexChild); err != nil {
		t.Fatalf("ReadFile(codexChild) failed after startup self-heal: %v", err)
	}
}

func TestWindowsLegacyACLSelfHealOnDemandResolveAndPrepareRunCLI(t *testing.T) {
	root := filepath.Join(t.TempDir(), "secret-workspace-dir-xyz")
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	runPath := filepath.Join(cliDir, "run.json")
	tokPath := filepath.Join(cliDir, "token")
	for p, content := range map[string]string{
		cfgPath: `{"version":1,"default_profile":"runtime","profiles":{}}` + "\n",
		runPath: `{"run_id":"run-old"}` + "\n",
		tokPath: "th_run_old.sig\n",
	} {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
	registerCleanupRestoreACL(t, root, cliDir, cfgPath, runPath, tokPath)

	// Add a non-owner Modify ACE to workspace to verify on-demand repair also
	// maintains strict protected owner+SYSTEM isolation.
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	applyTestSDDL(t, root, fmt.Sprintf("O:%sD:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)(A;OICI;0x001301bf;;;BU)", userSID.String(), userSID.String()), true)

	simulateLegacyNonInheritableSeal(t, cliDir)
	assertZeroACEDACL(t, cfgPath)

	credStore := cliTestCredentialStore(t, true)
	resolver := cliTestResolver(root, credStore)
	payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)

	// Read-only Resolve (without WithLegacyACLRepair) must NOT mutate ACLs,
	// must preserve os.ErrPermission via Unwrap, and must NOT leak local paths.
	_, roErr := resolver.Resolve(context.Background(), cliTestCommand("ctx-readonly"), payload)
	if roErr == nil {
		t.Fatal("expected read-only Resolve to fail on 0-ACE config.json without mutating ACLs")
	}
	if !errors.Is(roErr, os.ErrPermission) {
		t.Fatalf("expected read-only Resolve error to wrap os.ErrPermission, got: %v", roErr)
	}
	if roErr.Error() != "TeamHub CLI configuration path is invalid" || strings.Contains(roErr.Error(), "secret-workspace-dir-xyz") {
		t.Fatalf("read-only Resolve error leaked path or changed static message: %q", roErr.Error())
	}
	assertZeroACEDACL(t, cfgPath)

	// Writable admission Resolve (WithLegacyACLRepair) must heal and succeed.
	if _, err := resolver.Resolve(WithLegacyACLRepair(context.Background()), cliTestCommand("ctx-selfheal"), payload); err != nil {
		t.Fatalf("ExecutionResolver.Resolve(WithLegacyACLRepair) failed after legacy ACL damage: %v", err)
	}
	assertStrictOwnerAndSystemOnlyDACL(t, cliDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)

	// Also verify PrepareRunCLIWithContext heals stuck read-only child files
	// (owner:(R)) and replaces token/config.json/run.json without Access Denied.
	roSDDL := fmt.Sprintf("O:%sD:P(A;;FR;;;%s)", userSID.String(), userSID.String())
	for _, p := range []string{cfgPath, runPath, tokPath} {
		applyTestSDDL(t, p, roSDDL, true)
	}
	applyTestSDDL(t, cliDir, fmt.Sprintf("O:%sD:P(A;;FA;;;%s)(A;;FA;;;SY)", userSID.String(), userSID.String()), true)

	runStore, _ := cliTestStore(t)
	putCLICredential(t, runStore, cliTestTokenA, 1)
	scopedPayload := json.RawMessage(`{"cli_run_context":{"run_id":"run_healed","scope":{"kind":"room","id":"room-1"}}}`)
	if _, err := PrepareRunCLIWithContext(context.Background(), root, "tenant-one", "agent-one", runStore, scopedPayload); err != nil {
		t.Fatalf("PrepareRunCLIWithContext failed on stuck read-only CLI files: %v", err)
	}
	assertStrictOwnerAndSystemOnlyDACL(t, cliDir, true)
	assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)
	assertStrictOwnerAndSystemOnlyDACL(t, runPath, false)
	assertStrictOwnerAndSystemOnlyDACL(t, tokPath, false)
}

func TestWindowsLegacyACLRepairNeverTouchesReparsePoints(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	outsideCLI := filepath.Join(outside, "cli")
	if err := os.MkdirAll(outsideCLI, 0o700); err != nil {
		t.Fatalf("mkdir outsideCLI: %v", err)
	}
	outsideCfg := filepath.Join(outsideCLI, "config.json")
	if err := os.WriteFile(outsideCfg, []byte(`{}`), 0o600); err != nil {
		t.Fatalf("write outsideCfg: %v", err)
	}
	registerCleanupRestoreACL(t, outsideCLI, outsideCfg)
	simulateLegacyNonInheritableSeal(t, outsideCLI)
	assertZeroACEDACL(t, outsideCfg)

	if err := createTestDirectoryLink(outside, filepath.Join(root, ".teamhub")); err != nil {
		t.Fatalf("createTestDirectoryLink: %v", err)
	}

	repaired, err := repairLegacyCLIDirectory(root, false)
	if err == nil || repaired {
		t.Fatalf("repairLegacyCLIDirectory must reject junction ancestor, got repaired=%v err=%v", repaired, err)
	}
	// Outside target must remain completely untouched.
	assertZeroACEDACL(t, outsideCfg)

	store := cliTestCredentialStore(t, true)
	resolver := cliTestResolver(root, store)
	payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)
	if _, err := resolver.Resolve(WithLegacyACLRepair(context.Background()), cliTestCommand("ctx-junction"), payload); err == nil {
		t.Fatal("ExecutionResolver.Resolve must reject symlinked .teamhub")
	}
}

func TestWindowsResolvePreservesErrPermissionWithoutPathLeak(t *testing.T) {
	root := filepath.Join(t.TempDir(), "secret-tenant-folder-xyz")
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatalf("write cfgPath: %v", err)
	}
	registerCleanupRestoreACL(t, cliDir, cfgPath)

	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	// An explicit DENY ACE is never silently stripped by legacy self-heal, so
	// Resolve must fail, preserve os.ErrPermission, and emit a path-free message.
	denySDDL := fmt.Sprintf("O:%sD:P(D;;FR;;;%s)(A;;FA;;;SY)", userSID.String(), userSID.String())
	applyTestSDDL(t, cfgPath, denySDDL, true)

	store := cliTestCredentialStore(t, true)
	resolver := cliTestResolver(root, store)
	payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)
	_, resolveErr := resolver.Resolve(WithLegacyACLRepair(context.Background()), cliTestCommand("ctx-deny"), payload)
	if resolveErr == nil {
		t.Fatal("expected Resolve to fail when config.json has an explicit DENY ACE")
	}
	if resolveErr.Error() != "TeamHub CLI configuration path is invalid" {
		t.Fatalf("unexpected error string: %q", resolveErr.Error())
	}
	if strings.Contains(resolveErr.Error(), "secret-tenant-folder-xyz") || strings.Contains(resolveErr.Error(), `:\`) {
		t.Fatalf("Resolve error leaked local filesystem path: %q", resolveErr.Error())
	}
	if !errors.Is(resolveErr, os.ErrPermission) {
		t.Fatalf("expected errors.Is(err, os.ErrPermission) == true, got: %v", resolveErr)
	}
}

func TestWindowsActiveSandboxLeasePreservedAcrossResolvePrepareStartupAndRenew(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	stateDir := t.TempDir()
	root := filepath.Join(stateDir, "context-views", "ctx-sealed", "workspace")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatalf("mkdir workspace: %v", err)
	}
	runStore, _ := cliTestStore(t)
	putCLICredential(t, runStore, cliTestTokenA, 1)
	scopedPayload := json.RawMessage(`{"cli_run_context":{"run_id":"run_active_seal","scope":{"kind":"room","id":"room-1"}}}`)
	prepared, err := PrepareRunCLIWithContext(context.Background(), root, "tenant-one", "agent-one", runStore, scopedPayload)
	if err != nil {
		t.Fatalf("PrepareRunCLIWithContext: %v", err)
	}

	cliDir := filepath.Join(root, ".teamhub", "cli")
	cfgPath := filepath.Join(cliDir, "config.json")
	tokPath := filepath.Join(cliDir, "token")
	origToken, err := os.ReadFile(tokPath)
	if err != nil {
		t.Fatalf("ReadFile(token): %v", err)
	}

	// Acquire a real active Windows sandbox read-only lease on .teamhub/cli.
	if err := sandbox.SealReadOnlyPath(cliDir); err != nil {
		t.Fatalf("sandbox.SealReadOnlyPath: %v", err)
	}
	t.Cleanup(func() { _ = sandbox.UnlockPath(cliDir) })

	// 1. Resolve (even with WithLegacyACLRepair) must succeed and NEVER unlock
	// or mutate the active read-only seal.
	credStore := cliTestCredentialStore(t, true)
	resolver := cliTestResolver(root, credStore)
	resolvePayload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)
	if _, err := resolver.Resolve(WithLegacyACLRepair(context.Background()), cliTestCommand("ctx-sealed"), resolvePayload); err != nil {
		t.Fatalf("Resolve under active read-only sandbox seal failed: %v", err)
	}

	// 2. Full repair paths (startup hygiene, repairLegacyCLIDirectory(..., false),
	// and PrepareRunCLIWithContext) under an active sandbox lease must NOT
	// strip or unlock the active read-only seal.
	RepairLegacyManagedWindowsACLs(stateDir)
	repaired, repairErr := repairLegacyCLIDirectory(root, false)
	if repairErr != nil || repaired {
		t.Fatalf("repairLegacyCLIDirectory under active seal returned repaired=%v err=%v, want false, nil", repaired, repairErr)
	}
	if _, prepErr := PrepareRunCLIWithContext(context.Background(), root, "tenant-one", "agent-one", runStore, scopedPayload); prepErr == nil {
		t.Fatal("expected PrepareRunCLIWithContext to respect active read-only sandbox seal instead of unlocking it")
	}

	// 3. RenewRunCLIToken during an active seal must NOT strip or unlock the
	// active read-only sandbox DACL.
	_, renewErr := RenewRunCLIToken(context.Background(), prepared, runStore)
	if renewErr == nil {
		t.Fatal("expected RenewRunCLIToken to respect active read-only sandbox seal instead of unlocking it")
	}

	// Verify zero repair warnings were emitted and the seal is still enforced.
	if strings.Contains(logBuf.String(), "linger.context.windows_acl_repaired") {
		t.Fatalf("active read-only sandbox seal triggered unexpected ACL repair:\n%s", logBuf.String())
	}
	if _, writeErr := os.OpenFile(cfgPath, os.O_WRONLY|os.O_APPEND, 0); !errors.Is(writeErr, os.ErrPermission) {
		t.Fatalf("expected active seal to keep config.json non-writable, got err=%v", writeErr)
	}
	afterToken, err := os.ReadFile(tokPath)
	if err != nil || string(afterToken) != string(origToken) {
		t.Fatalf("token altered while sealed: err=%v", err)
	}

	// 4. Once the active lease releases via UnlockPath, renewal succeeds cleanly.
	if err := sandbox.UnlockPath(cliDir); err != nil {
		t.Fatalf("sandbox.UnlockPath: %v", err)
	}
	prepared.Request = clicredential.RunTokenRequest{
		TenantID:    "tenant-one",
		AgentID:     "agent-one",
		RunID:       "run_active_seal",
		ContextKind: "room",
		ContextID:   "room-1",
		PolicyMode:  "default",
	}
	prepared.ExpiresAt = time.Now().UTC().Add(10 * time.Minute)
	if _, err := RenewRunCLIToken(context.Background(), prepared, runStore); err != nil {
		t.Fatalf("RenewRunCLIToken after sandbox.UnlockPath failed: %v", err)
	}
}

func TestWindowsProtectedZeroACEChildUnderHealthyParentHealedOnStartupAndResolve(t *testing.T) {
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	healthyParentSDDL := fmt.Sprintf("O:%sD:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", userSID.String(), userSID.String())
	protectedZeroACESDDL := fmt.Sprintf("O:%sD:P", userSID.String())

	t.Run("startup_hygiene", func(t *testing.T) {
		stateDir := t.TempDir()
		cliDir := filepath.Join(stateDir, "context-views", "ctx-healthy-parent", "workspace", ".teamhub", "cli")
		if err := os.MkdirAll(cliDir, 0o700); err != nil {
			t.Fatalf("mkdir cliDir: %v", err)
		}
		cfgPath := filepath.Join(cliDir, "config.json")
		if err := os.WriteFile(cfgPath, []byte(`{"version":1,"default_profile":"runtime","profiles":{}}`+"\n"), 0o600); err != nil {
			t.Fatalf("write config.json: %v", err)
		}
		registerCleanupRestoreACL(t, cliDir, cfgPath)
		applyTestSDDL(t, cliDir, healthyParentSDDL, true)
		applyTestSDDL(t, cfgPath, protectedZeroACESDDL, true)
		assertZeroACEDACL(t, cfgPath)

		RepairLegacyManagedWindowsACLs(stateDir)

		assertStrictOwnerAndSystemOnlyDACL(t, cliDir, true)
		assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)
		if _, err := os.ReadFile(cfgPath); err != nil {
			t.Fatalf("ReadFile(config.json) failed after startup self-heal: %v", err)
		}
	})

	t.Run("writable_resolve", func(t *testing.T) {
		root := t.TempDir()
		cliDir := filepath.Join(root, ".teamhub", "cli")
		if err := os.MkdirAll(cliDir, 0o700); err != nil {
			t.Fatalf("mkdir cliDir: %v", err)
		}
		cfgPath := filepath.Join(cliDir, "config.json")
		if err := os.WriteFile(cfgPath, []byte(`{"version":1,"default_profile":"runtime","profiles":{}}`+"\n"), 0o600); err != nil {
			t.Fatalf("write config.json: %v", err)
		}
		registerCleanupRestoreACL(t, cliDir, cfgPath)
		applyTestSDDL(t, cliDir, healthyParentSDDL, true)
		applyTestSDDL(t, cfgPath, protectedZeroACESDDL, true)
		assertZeroACEDACL(t, cfgPath)

		credStore := cliTestCredentialStore(t, true)
		resolver := cliTestResolver(root, credStore)
		payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)
		if _, err := resolver.Resolve(WithLegacyACLRepair(context.Background()), cliTestCommand("ctx-healthy-parent-resolve"), payload); err != nil {
			t.Fatalf("ExecutionResolver.Resolve(WithLegacyACLRepair) failed on protected 0-ACE child under healthy parent: %v", err)
		}
		assertStrictOwnerAndSystemOnlyDACL(t, cfgPath, false)
	})
}

// Exercise both entry points against fresh damage. Resolve only attempts
// repair when opening config.json returns permission denied.
func testWindowsCLIRepairPaths(t *testing.T, wantResolveErr error, check func(t *testing.T, dir, config string, repair func())) {
	t.Helper()
	for _, mode := range []string{"startup", "writable_resolve"} {
		t.Run(mode, func(t *testing.T) {
			state := t.TempDir()
			root := filepath.Join(state, "context-views", "ctx", "workspace")
			dir := filepath.Join(root, ".teamhub", "cli")
			config := filepath.Join(dir, "config.json")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(config, []byte(`{"version":1}`), 0o600); err != nil {
				t.Fatal(err)
			}
			registerCleanupRestoreACL(t, dir, config)
			check(t, dir, config, func() {
				t.Helper()
				if mode == "startup" {
					RepairLegacyManagedWindowsACLs(state)
					return
				}
				resolver := cliTestResolver(root, cliTestCredentialStore(t, true))
				payload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"session":{"threadId":""},"input":{"type":"text","text":"hi"}}`)
				_, err := resolver.Resolve(WithLegacyACLRepair(t.Context()), cliTestCommand("ctx"), payload)
				if !errors.Is(err, wantResolveErr) {
					t.Fatalf("writable Resolve error = %v, want %v", err, wantResolveErr)
				}
			})
		})
	}
}

func testDACLString(t *testing.T, path string) string {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return sd.String()
}

func TestWindowsLegacyACLChildOwnership(t *testing.T) {
	user, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	users, err := windows.CreateWellKnownSid(windows.WinBuiltinUsersSid)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		owner *windows.SID
		admin bool
		want  bool
	}{
		{user, false, true},
		{admins, true, true},
		{admins, false, false},
		{users, true, false},
	} {
		if got := isManagedWindowsOwner(tc.owner, user, func() bool { return tc.admin }); got != tc.want {
			t.Errorf("owner=%s admin=%v accepted=%v, want %v", tc.owner, tc.admin, got, tc.want)
		}
	}
	// Only an enabled Administrators token can assign this group as owner.
	member, err := windows.Token(0).IsMember(admins)
	if err != nil {
		t.Fatal(err)
	}
	if !member {
		return
	}
	testWindowsCLIRepairPaths(t, nil, func(t *testing.T, dir, config string, repair func()) {
		if err := windows.SetNamedSecurityInfo(config, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION, admins, nil, nil, nil); err != nil {
			t.Fatal(err)
		}
		applyTestSDDL(t, config, "D:P", true)
		repair()
		assertStrictOwnerAndSystemOnlyDACL(t, config, false)
	})
}

func TestWindowsResolveProtectedZeroACEDirectoryAndConfig(t *testing.T) {
	testWindowsCLIRepairPaths(t, nil, func(t *testing.T, dir, config string, repair func()) {
		applyTestSDDL(t, config, "D:P", true)
		applyTestSDDL(t, dir, "D:P", true)
		assertZeroACEDACL(t, dir)
		repair()
		assertStrictOwnerAndSystemOnlyDACL(t, dir, true)
		assertStrictOwnerAndSystemOnlyDACL(t, config, false)
		if _, err := os.ReadFile(config); err != nil {
			t.Fatal(err)
		}
	})
}

func TestWindowsHardLinkedSiblingUntouchedByDirectoryAndChildRepair(t *testing.T) {
	testWindowsCLIRepairPaths(t, nil, func(t *testing.T, dir, config string, repair func()) {
		simulateLegacyNonInheritableSeal(t, dir)
		outside := filepath.Join(t.TempDir(), "outside")
		if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "sibling")
		if err := os.Link(outside, link); err != nil {
			t.Fatal(err)
		}
		applyTestSDDL(t, link, "D:(A;;FR;;;BU)(A;;FA;;;SY)", false)
		before := testDACLString(t, outside)
		if strings.HasPrefix(before, "D:P") || !strings.Contains(before, ";;;BU)") {
			t.Fatalf("expected distinct unprotected hardlink DACL, got %s", before)
		}

		// First repair the damaged directory and config, then config alone.
		for i := range 2 {
			applyTestSDDL(t, config, "D:P", true)
			assertZeroACEDACL(t, config)
			repair()
			if after := testDACLString(t, outside); after != before {
				t.Fatalf("repair %d changed hardlink DACL from %s to %s", i, before, after)
			}
			assertStrictOwnerAndSystemOnlyDACL(t, dir, true)
			assertStrictOwnerAndSystemOnlyDACL(t, config, false)
			if _, err := os.ReadFile(config); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(config, []byte(`{"version":1}`), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		newChild := filepath.Join(dir, "new-child")
		if err := os.WriteFile(newChild, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		assertStrictOwnerAndSystemOnlyDACL(t, newChild, false)
		if err := sandbox.SealReadOnlyPath(dir); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = sandbox.UnlockPath(dir) })
		if err := os.WriteFile(config, nil, 0o600); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("repaired config must be read-only under seal, got %v", err)
		}
		if err := sandbox.UnlockPath(dir); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(config, nil, 0o600); err != nil {
			t.Fatalf("write after unlock: %v", err)
		}
	})
}

func TestWindowsExplicitDenyForBuiltinUsersPreserved(t *testing.T) {
	for _, target := range []string{"directory", "child"} {
		t.Run(target, func(t *testing.T) {
			testWindowsCLIRepairPaths(t, os.ErrPermission, func(t *testing.T, dir, config string, repair func()) {
				user, err := privatefs.CurrentSID()
				if err != nil {
					t.Fatal(err)
				}
				simulateLegacyNonInheritableSeal(t, dir)
				if target == "directory" {
					applyTestSDDL(t, dir, fmt.Sprintf("D:P(D;;FW;;;BU)(A;;FA;;;%s)(A;;FA;;;SY)", user), true)
					applyTestSDDL(t, config, "D:P", true)
				} else {
					applyTestSDDL(t, config, fmt.Sprintf("D:P(D;;FW;;;BU)(A;;0x20080;;;%s)(A;;FA;;;SY)", user), true)
				}
				dirBefore, fileBefore := testDACLString(t, dir), testDACLString(t, config)
				repair()
				if target == "directory" && testDACLString(t, dir) != dirBefore {
					t.Fatalf("directory DENY changed: %s", testDACLString(t, dir))
				}
				if after := testDACLString(t, config); after != fileBefore {
					t.Fatalf("repair changed child DACL from %s to %s", fileBefore, after)
				}
			})
		})
	}
}

func TestWindowsNamedCLIFilesRepairedBeyondScanBudget(t *testing.T) {
	testWindowsCLIRepairPaths(t, nil, func(t *testing.T, dir, config string, repair func()) {
		for i := range winACLMaxDirChildren + 8 {
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%04d.tmp", i)), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		paths := []string{config, filepath.Join(dir, "run.json"), filepath.Join(dir, "token")}
		registerCleanupRestoreACL(t, paths...)
		for _, path := range paths {
			if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
				t.Fatal(err)
			}
			applyTestSDDL(t, path, "D:P", true)
		}
		repair()
		for _, path := range paths {
			assertStrictOwnerAndSystemOnlyDACL(t, path, false)
			if _, err := os.ReadFile(path); err != nil {
				t.Fatal(err)
			}
		}
	})
}

func TestWindowsHardLinkedProtectedZeroACEChildRejected(t *testing.T) {
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	healthyParentSDDL := fmt.Sprintf("O:%sD:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", userSID.String(), userSID.String())
	protectedZeroACESDDL := fmt.Sprintf("O:%sD:P", userSID.String())

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside-secret.json")
	if err := os.WriteFile(outsideFile, []byte(`{"secret":true}`), 0o600); err != nil {
		t.Fatalf("write outsideFile: %v", err)
	}

	root := t.TempDir()
	cliDir := filepath.Join(root, ".teamhub", "cli")
	if err := os.MkdirAll(cliDir, 0o700); err != nil {
		t.Fatalf("mkdir cliDir: %v", err)
	}
	cfgPath := filepath.Join(cliDir, "config.json")
	if err := os.Link(outsideFile, cfgPath); err != nil {
		t.Fatalf("os.Link: %v", err)
	}
	registerCleanupRestoreACL(t, cliDir, cfgPath, outsideFile)
	applyTestSDDL(t, cliDir, healthyParentSDDL, true)
	applyTestSDDL(t, cfgPath, protectedZeroACESDDL, true)
	assertZeroACEDACL(t, cfgPath)

	repaired, err := repairLegacyCLIDirectory(root, false)
	if err != nil {
		t.Fatalf("repairLegacyCLIDirectory returned unexpected error: %v", err)
	}
	if repaired {
		t.Fatal("hard-linked protected 0-ACE child must NEVER be repaired")
	}
	assertZeroACEDACL(t, cfgPath)
	assertZeroACEDACL(t, outsideFile)
}
