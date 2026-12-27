package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func newWin11BypassTestFixture(t *testing.T, extraEntries ...permission.CuaBlockedAppEntry) (*operation, *permission.CuaBlockedAppsStore) {
	t.Helper()
	entries := []permission.CuaBlockedAppEntry{
		{
			ID:        "win-1pw",
			Label:     "1Password",
			MatchKind: permission.CuaMatchKindProcessName,
			Pattern:   "1Password.exe",
			Source:    permission.CuaBlockedSourcePreset,
		},
		{
			ID:        "win-calc",
			Label:     "Calculator",
			MatchKind: permission.CuaMatchKindAUMID,
			Pattern:   "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
			Source:    permission.CuaBlockedSourceCustom,
		},
		{
			ID:        "win-settings",
			Label:     "Settings",
			MatchKind: permission.CuaMatchKindAUMID,
			Pattern:   "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
			Source:    permission.CuaBlockedSourceCustom,
		},
	}
	entries = append(entries, extraEntries...)

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save(entries); err != nil {
		t.Fatalf("store.Save: %v", err)
	}

	origInspect := windowsInspectWindow
	origExe := windowsProcessExeBase
	origAUMID := windowsProcessAUMID
	origFg := windowsForegroundWindow
	origEnum := windowsEnumerateVisibleWindows
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 5 * time.Millisecond
	windowsLaunchPollMax = 25 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsProcessExeBase = origExe
		windowsProcessAUMID = origAUMID
		windowsForegroundWindow = origFg
		windowsEnumerateVisibleWindows = origEnum
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	windowsForegroundWindow = func(context.Context) (int, int64, error) {
		return 1001, 2001, nil
	}
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		switch wid {
		case 2001:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 1001, ExeBase: "notepad.exe"}
		case 2002:
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 1002, ExeBase: "1Password.exe"}
		case 2003:
			return windowsWindowIdentity{
				Exists:        true,
				Visible:       true,
				PID:           1003,
				ExeBase:       "ApplicationFrameHost.exe",
				HostedPID:     1004,
				HostedExeBase: "CalculatorApp.exe",
				HostedAUMID:   "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
			}
		default:
			if pid == 1002 {
				return windowsWindowIdentity{Exists: true, Visible: true, PID: 1002, ExeBase: "1Password.exe"}
			}
			return windowsWindowIdentity{}
		}
	}
	windowsProcessExeBase = func(pid int64) string {
		switch pid {
		case 1001:
			return "notepad.exe"
		case 1002:
			return "1Password.exe"
		case 1004:
			return "CalculatorApp.exe"
		default:
			return ""
		}
	}
	windowsProcessAUMID = func(pid int64) string {
		if pid == 1005 {
			return "Bank.Secure_abc!App"
		}
		return ""
	}
	windowsEnumerateVisibleWindows = func() ([]windowsWindowIdentity, error) {
		return []windowsWindowIdentity{
			{Exists: true, Visible: true, PID: 1001, ExeBase: "notepad.exe"},
		}, nil
	}

	op := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}
	op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=2002 pid=1002\n- [1] Button \"Unlock\""}],"structuredContent":{"snapshot_id":"snap-vault"}}`))
	op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=2001 pid=1001\n- [1] Edit \"Document\""}],"structuredContent":{"snapshot_id":"snap-notepad"}}`))
	return op, store
}

func assertWindowsCallBlocked(t *testing.T, op *operation, store *permission.CuaBlockedAppsStore, tool, rawArgs string) {
	t.Helper()
	err := op.checkBlockedComputerCall(context.Background(), tool, json.RawMessage(rawArgs))
	if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("checkBlockedComputerCall(%s, %s) = %v, want %s", tool, rawArgs, err, permission.CodeCuaAppBlockedByUser)
	}
	reviewer := &permission.Reviewer{
		BlockedComputerApps: store,
		ResolveComputerTarget: func(ctx context.Context, fullTool, input string) *permission.Desktop {
			short := strings.TrimPrefix(fullTool, "mcp__computer__")
			return op.resolveCrossOSAppTarget(ctx, short, json.RawMessage(input))
		},
	}
	verdict := reviewer.Review(context.Background(), permission.Request{
		Action: permission.Action{
			Tool:  "mcp__computer__" + tool,
			Input: rawArgs,
		},
	})
	if verdict.Decision != permission.Deny || verdict.Code != permission.CodeCuaAppBlockedByUser {
		t.Fatalf("Reviewer.Review(%s, %s) = %+v, want Deny/%s", tool, rawArgs, verdict, permission.CodeCuaAppBlockedByUser)
	}
}

func TestWindowsBlockedAppsEightReproducedBypasses(t *testing.T) {
	op, store := newWin11BypassTestFixture(t)

	cases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "decoy pid masks blocked name",
			tool: "launch_app",
			args: `{"pid":1001,"name":"1Password.exe"}`,
		},
		{
			name: "decoy window_id masks blocked pid",
			tool: "click",
			args: `{"window_id":2001,"pid":1002}`,
		},
		{
			name: "decoy pid and window_id mask blocked element_token",
			tool: "click",
			args: `{"pid":1001,"window_id":2001,"element_token":"snap-vault:1"}`,
		},
		{
			name: "decoy app masks blocked name and exe",
			tool: "launch_app",
			args: `{"app":"notepad.exe","name":"1Password.exe","exe":"1Password.exe"}`,
		},
		{
			name: "decoy aumid masks blocked bundle_id",
			tool: "launch_app",
			args: `{"aumid":"Allowed!App","bundle_id":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}`,
		},
		{
			name: "full Windows path in name",
			tool: "launch_app",
			args: `{"name":"C:\\Program Files\\1Password\\1Password.exe"}`,
		},
		{
			name: "full Windows path in app",
			tool: "launch_app",
			args: `{"app":"C:\\Program Files\\1Password\\1Password.exe"}`,
		},
		{
			name: "full Windows path in exe",
			tool: "launch_app",
			args: `{"exe":"C:\\Program Files\\1Password\\1Password.exe"}`,
		},
		{
			name: "Win32 trailing dot on path",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\1Password\\1Password.exe."}`,
		},
		{
			name: "Win32 trailing dots and spaces on path",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\1Password\\1Password.exe. . "}`,
		},
		{
			name: "Win32 trailing spaces on name",
			tool: "launch_app",
			args: `{"name":"1Password.exe   "}`,
		},
		{
			name: "Win32 trailing dot on app",
			tool: "launch_app",
			args: `{"app":"1Password.exe."}`,
		},
		{
			name: "Win32 trailing dot on exe",
			tool: "launch_app",
			args: `{"exe":"1Password.exe."}`,
		},
		{
			name: "Win32 trailing dot on process_name",
			tool: "launch_app",
			args: `{"process_name":"1Password.exe."}`,
		},
		{
			name: "canonical alias rewrite calc to blocked Calculator AUMID",
			tool: "launch_app",
			args: `{"name":"calc"}`,
		},
		{
			name: "canonical alias rewrite settings to blocked Settings AUMID",
			tool: "launch_app",
			args: `{"name":"settings"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}

	t.Run("callWindowsLaunchApp defense-in-depth blocks expanded aliases with zero driver calls", func(t *testing.T) {
		for _, payload := range []map[string]any{
			{"name": "calc"},
			{"name": "settings"},
			{"name": "ms-settings:about"},
			{"path": `C:\Windows\System32\calc.exe`},
			{"pid": 1001, "name": "1Password.exe"},
			{"aumid": "Allowed!App", "bundle_id": "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"},
		} {
			driverCalls := 0
			session := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
				driverCalls++
				return map[string]any{"structuredContent": map[string]any{"pid": 9999}}
			})
			session.op = op

			res, err := session.callWindowsLaunchApp(context.Background(), payload)
			if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("callWindowsLaunchApp(%v) = (%s, %v), want %s", payload, string(res), err, permission.CodeCuaAppBlockedByUser)
			}
			if driverCalls != 0 {
				t.Fatalf("callWindowsLaunchApp(%v) invoked driver %d times, want 0", payload, driverCalls)
			}
		}
	})
}

func TestWindowsBlockedAppsExtendedEdgeCases(t *testing.T) {
	op, store := newWin11BypassTestFixture(t,
		permission.CuaBlockedAppEntry{
			ID:        "win-bank",
			Label:     "BankApp",
			MatchKind: permission.CuaMatchKindAUMID,
			Pattern:   "Bank.Secure_abc!App",
			Source:    permission.CuaBlockedSourceCustom,
		},
		permission.CuaBlockedAppEntry{
			ID:        "win-edge",
			Label:     "Edge",
			MatchKind: permission.CuaMatchKindProcessName,
			Pattern:   "msedge.exe",
			Source:    permission.CuaBlockedSourceCustom,
		},
	)

	edgeCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "forward-slash full path in name",
			tool: "launch_app",
			args: `{"name":"C:/Program Files/1Password/1Password.exe"}`,
		},
		{
			name: "UNC path in name",
			tool: "launch_app",
			args: `{"name":"\\\\fileserver\\apps\\1Password.exe"}`,
		},
		{
			name: "extended-length Win32 path",
			tool: "launch_app",
			args: `{"path":"\\\\?\\C:\\Program Files\\1Password\\1Password.exe"}`,
		},
		{
			name: "drive-relative path",
			tool: "launch_app",
			args: `{"path":"C:1Password.exe"}`,
		},
		{
			name: "quoted path with trailing dot",
			tool: "launch_app",
			args: `{"path":"\"C:\\Program Files\\1Password\\1Password.exe.\""}`,
		},
		{
			name: "NTFS ADS default data stream in path",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\1Password\\1Password.exe::$DATA"}`,
		},
		{
			name: "NTFS ADS named stream in name",
			tool: "launch_app",
			args: `{"name":"1Password.exe:stream"}`,
		},
		{
			name: "NTFS ADS combined with trailing dots and spaces",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\1Password\\1Password.exe. . ::$DATA"}`,
		},
		{
			name: "shell AppsFolder backslash AUMID in path",
			tool: "launch_app",
			args: `{"path":"shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}`,
		},
		{
			name: "shell AppsFolder forward-slash quoted AUMID in name",
			tool: "launch_app",
			args: `{"name":"\"SHELL:APPSFOLDER/Microsoft.WindowsCalculator_8wekyb3d8bbwe!App\""}`,
		},
		{
			name: "shell AppsFolder CLSID GUID with non-canonical AUMID",
			tool: "launch_app",
			args: `{"path":"shell:::{4234d49b-0245-4df3-b780-3893943456e1}\\Bank.Secure_abc!App"}`,
		},
		{
			name: "decoy window_id masks canonical UWP pid blocked by AUMID",
			tool: "click",
			args: `{"window_id":2001,"pid":1004}`,
		},
		{
			name: "decoy window_id masks non-canonical UWP pid resolved by AUMID",
			tool: "click",
			args: `{"window_id":2001,"pid":1005}`,
		},
		{
			name: "agent_browser edge selector blocked when msedge.exe is blocked",
			tool: "launch_app",
			args: `{"agent_browser":true,"name":"edge","urls":["https://example.com"]}`,
		},
		{
			name: "explorer launch_app with shell AppsFolder in additional_arguments",
			tool: "launch_app",
			args: `{"name":"explorer.exe","additional_arguments":["shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"]}`,
		},
		{
			name: "explorer launch_app with ms-settings URI in urls",
			tool: "launch_app",
			args: `{"name":"explorer.exe","urls":["ms-settings:privacy"]}`,
		},
		{
			name: "ms-settings URI in name",
			tool: "launch_app",
			args: `{"name":"ms-settings:about"}`,
		},
		{
			name: "system calc.exe with trailing dot",
			tool: "launch_app",
			args: `{"path":"C:\\Windows\\System32\\calc.exe."}`,
		},
		{
			name: "system calc.exe with NTFS ADS",
			tool: "launch_app",
			args: `{"path":"C:\\Windows\\System32\\calc.exe::$DATA"}`,
		},
		{
			name: "decoy app with blocked executable field",
			tool: "launch_app",
			args: `{"app":"notepad.exe","executable":"1Password.exe"}`,
		},
		{
			name: "decoy app with blocked process field",
			tool: "launch_app",
			args: `{"app":"notepad.exe","process":"1Password.exe"}`,
		},
		{
			name: "decoy bundle_id with blocked bundleId camelCase",
			tool: "launch_app",
			args: `{"bundle_id":"Allowed!App","bundleId":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}`,
		},
		{
			name: "decoy aumid with blocked app_id",
			tool: "launch_app",
			args: `{"aumid":"Allowed!App","app_id":"Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"}`,
		},
		{
			name: "decoy window_id with blocked windowId camelCase",
			tool: "click",
			args: `{"window_id":2001,"windowId":2002}`,
		},
		{
			name: "decoy pid and window_id with blocked nested target map",
			tool: "hotkey",
			args: `{"pid":1001,"window_id":2001,"keys":["ctrl","c"],"target":{"pid":1002,"window_id":2002}}`,
		},
		{
			name: "decoy allowed step before blocked decoy step in run_actions",
			tool: "run_actions",
			args: `{"actions":[{"tool":"click","pid":1001,"window_id":2001},{"tool":"launch_app","pid":1001,"name":"calc"}]}`,
		},
		{
			name: "run_script literal canonical alias",
			tool: "run_script",
			args: `{"args":{"pid":1001},"script":"const app = cua.getApp('calc');"}`,
		},
		{
			name: "run_script literal full Windows path",
			tool: "run_script",
			args: `{"args":{"pid":1001},"script":"const app = cua.getApp('C:\\\\Program Files\\\\1Password\\\\1Password.exe.');"}`,
		},
	}

	for _, tc := range edgeCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
		})
	}
}

func TestWindowsAllCanonicalAliasesBlockedWhenTargetRuleMatches(t *testing.T) {
	origFg := windowsForegroundWindow
	t.Cleanup(func() { windowsForegroundWindow = origFg })
	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 0, 0, nil }

	cases := []struct {
		name      string
		matchKind string
		pattern   string
		aliases   []string
	}{
		{
			name:      "Calculator by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
			aliases:   []string{"calc", "calculator", "win32calc", "mscalculator", "calculator:"},
		},
		{
			name:      "Calculator by process_name",
			matchKind: permission.CuaMatchKindProcessName,
			pattern:   "CalculatorApp.exe",
			aliases:   []string{"calc", "calculator"},
		},
		{
			name:      "Notepad by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
			aliases:   []string{"notepad", "windowsnotepad"},
		},
		{
			name:      "File Explorer by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.Windows.Explorer",
			aliases:   []string{"explorer", "file explorer", "windowsexplorer"},
		},
		{
			name:      "Settings by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
			aliases:   []string{"settings", "windowssettings", "systemsettings", "ms-settings:display"},
		},
		{
			name:      "Settings by process_name",
			matchKind: permission.CuaMatchKindProcessName,
			pattern:   "SystemSettings.exe",
			aliases:   []string{"settings", "ms-settings:about"},
		},
		{
			name:      "Paint by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.Paint_8wekyb3d8bbwe!App",
			aliases:   []string{"paint", "mspaint"},
		},
		{
			name:      "Photos by primary AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.Windows.Photos_8wekyb3d8bbwe!App",
			aliases:   []string{"photos", "ms-photos:"},
		},
		{
			name:      "Photos by fallback AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.OneDrive.Photos_8wekyb3d8bbwe!OneDrive.App",
			aliases:   []string{"photos", "microsoftphotos"},
		},
		{
			name:      "Windows Terminal by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App",
			aliases:   []string{"wt", "terminal", "windowsterminal"},
		},
		{
			name:      "PowerShell by process_name",
			matchKind: permission.CuaMatchKindProcessName,
			pattern:   "powershell.exe",
			aliases:   []string{"powershell", "windowspowershell"},
		},
		{
			name:      "pwsh by AUMID",
			matchKind: permission.CuaMatchKindAUMID,
			pattern:   "Microsoft.PowerShell_8wekyb3d8bbwe!App",
			aliases:   []string{"pwsh"},
		},
		{
			name:      "Command Prompt by process_name",
			matchKind: permission.CuaMatchKindProcessName,
			pattern:   "cmd.exe",
			aliases:   []string{"cmd", "command prompt"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := permission.NewCuaBlockedAppsStore("")
			if _, err := store.Save([]permission.CuaBlockedAppEntry{
				{Label: tc.name, MatchKind: tc.matchKind, Pattern: tc.pattern, Source: permission.CuaBlockedSourceCustom},
			}); err != nil {
				t.Fatalf("Save: %v", err)
			}
			op := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}
			for _, alias := range tc.aliases {
				raw, _ := json.Marshal(map[string]any{"name": alias})
				assertWindowsCallBlocked(t, op, store, "launch_app", string(raw))

				driverCalls := 0
				session := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
					driverCalls++
					return map[string]any{"structuredContent": map[string]any{"pid": 5000}}
				})
				session.op = op
				if _, err := session.callWindowsLaunchApp(context.Background(), map[string]any{"name": alias}); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("callWindowsLaunchApp(name=%q) expected %s, got %v", alias, permission.CodeCuaAppBlockedByUser, err)
				}
				if driverCalls != 0 {
					t.Fatalf("callWindowsLaunchApp(name=%q) invoked driver %d times, want 0", alias, driverCalls)
				}
			}
		})
	}
}

func TestWindowsBlockedAppsPositiveControlsNoFalsePositives(t *testing.T) {
	op, _ := newWin11BypassTestFixture(t)

	allowedCalls := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "allowed notepad launch by name",
			tool: "launch_app",
			args: `{"name":"notepad.exe"}`,
		},
		{
			name: "allowed notepad launch by full path",
			tool: "launch_app",
			args: `{"path":"C:\\Windows\\System32\\notepad.exe"}`,
		},
		{
			name: "allowed click with matching pid window_id and element_token",
			tool: "click",
			args: `{"pid":1001,"window_id":2001,"element_token":"snap-notepad:1"}`,
		},
		{
			name: "allowed click on UI button labeled Settings inside Notepad",
			tool: "click",
			args: `{"pid":1001,"window_id":2001,"role":"Button","name":"Settings"}`,
		},
		{
			name: "allowed click on UI button labeled 1Password inside Notepad",
			tool: "click",
			args: `{"pid":1001,"window_id":2001,"role":"Button","name":"1Password"}`,
		},
		{
			name: "allowed type_text targeting field labeled Calculator inside Notepad",
			tool: "type_text",
			args: `{"pid":1001,"window_id":2001,"name":"Calculator","text":"hello"}`,
		},
		{
			name: "allowed run_actions clicking Settings button inside Notepad",
			tool: "run_actions",
			args: `{"actions":[{"tool":"click","pid":1001,"window_id":2001,"role":"Button","name":"Settings"}]}`,
		},
	}

	for _, tc := range allowedCalls {
		t.Run(tc.name, func(t *testing.T) {
			if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
				t.Fatalf("allowed call %s(%s) falsely blocked: %v", tc.tool, tc.args, err)
			}
		})
	}

	t.Run("calc succeeds when Calculator is not blocked", func(t *testing.T) {
		only1PW := permission.NewCuaBlockedAppsStore("")
		if _, err := only1PW.Save([]permission.CuaBlockedAppEntry{
			{ID: "win-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindProcessName, Pattern: "1Password.exe", Source: permission.CuaBlockedSourcePreset},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opOnly1PW := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: only1PW}}
		if err := opOnly1PW.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"name":"calc"}`)); err != nil {
			t.Fatalf("calc should be allowed when only 1Password is blocked, got %v", err)
		}

		var gotAUMID string
		session := newMockWindowsCuaSession(t, func(name string, args map[string]any) map[string]any {
			if name == "list_windows" {
				return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
			}
			gotAUMID, _ = args["aumid"].(string)
			return map[string]any{
				"structuredContent": map[string]any{
					"pid":     1004,
					"running": true,
					"windows": []any{
						map[string]any{"window_id": 2003, "pid": 1003, "title": "Calculator", "app_name": "CalculatorApp.exe", "is_on_screen": true},
					},
				},
			}
		})
		session.op = opOnly1PW
		if _, err := session.callWindowsLaunchApp(context.Background(), map[string]any{"name": "calc"}); err != nil {
			t.Fatalf("callWindowsLaunchApp(calc) should succeed when Calculator is unblocked, got %v", err)
		}
		if gotAUMID != "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" {
			t.Fatalf("expected Calculator AUMID attempt, got %q", gotAUMID)
		}
	})
}

func TestMacOSAndLinuxDecoyFieldParity(t *testing.T) {
	t.Run("macOS decoy fields cannot mask user-blocked app", func(t *testing.T) {
		origStart := lookupPIDStart
		origInfo := lookupPIDAppInfo
		origWinOwner := lookupWindowOwnerPID
		origByName := lookupAppBundleByName
		t.Cleanup(func() {
			lookupPIDStart = origStart
			lookupPIDAppInfo = origInfo
			lookupWindowOwnerPID = origWinOwner
			lookupAppBundleByName = origByName
			pidAppCacheMu.Lock()
			clear(pidAppCache)
			pidAppCacheMu.Unlock()
			windowOwnerCacheMu.Lock()
			clear(windowOwnerCache)
			windowOwnerCacheMu.Unlock()
		})

		lookupPIDStart = func(context.Context, int) (string, error) { return "t-mac-decoy", nil }
		lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
			switch pid {
			case 101:
				return "com.1password.1password", "1Password", true
			case 102:
				return "com.apple.Safari", "Safari", true
			default:
				return "", "", false
			}
		}
		lookupWindowOwnerPID = func(_ context.Context, wid int) (int, bool, error) {
			switch wid {
			case 201:
				return 101, true, nil
			case 202:
				return 102, true, nil
			default:
				return 0, false, nil
			}
		}
		lookupAppBundleByName = func(_ context.Context, name string) (string, string, bool) {
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "1password", "1password.app":
				return "com.1password.1password", "1Password", true
			case "safari", "safari.app":
				return "com.apple.Safari", "Safari", true
			default:
				return "", "", false
			}
		}

		store := permission.NewCuaBlockedAppsStore("")
		if _, err := store.Save([]permission.CuaBlockedAppEntry{
			{ID: "mac-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}

		op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}
		op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=201 pid=101\n- [1] AXButton \"Unlock\""}],"structuredContent":{"snapshot_id":"mac-vault"}}`))

		blockedCases := []struct {
			name string
			tool string
			args string
		}{
			{name: "decoy bundle_id masks blocked name", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari","name":"1Password"}`},
			{name: "decoy bundle_id masks blocked bundleId", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari","bundleId":"com.1password.1password"}`},
			{name: "decoy pid masks blocked name", tool: "launch_app", args: `{"pid":102,"name":"1Password"}`},
			{name: "decoy name masks blocked app", tool: "launch_app", args: `{"name":"Safari","app":"1Password"}`},
			{name: "decoy name masks blocked path", tool: "launch_app", args: `{"name":"Safari","path":"/Applications/1Password.app"}`},
			{name: "decoy Safari pid masks blocked 1Password window_id", tool: "click", args: `{"pid":102,"window_id":201}`},
			{name: "decoy Safari pid and window_id mask blocked element_token", tool: "click", args: `{"pid":102,"window_id":202,"element_token":"mac-vault:1"}`},
			{name: "decoy Safari pid masks blocked bundle_id on click", tool: "click", args: `{"pid":102,"bundle_id":"com.1password.1password"}`},
		}
		for _, tc := range blockedCases {
			t.Run(tc.name, func(t *testing.T) {
				err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
				if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("macOS checkBlockedComputerCall(%s, %s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
				}
			})
		}

		// Positive control: clicking a button labeled "1Password" inside allowed Safari succeeds.
		if err := op.checkBlockedComputerCall(context.Background(), "click", json.RawMessage(`{"pid":102,"window_id":202,"role":"AXButton","name":"1Password"}`)); err != nil {
			t.Fatalf("allowed Safari click on 1Password button falsely blocked: %v", err)
		}
	})

	t.Run("Linux decoy fields cannot mask user-blocked app", func(t *testing.T) {
		origLookup := lookupLinuxWindowsForBlockCheck
		t.Cleanup(func() { lookupLinuxWindowsForBlockCheck = origLookup })
		windows := []linuxWindowInfo{
			{WindowID: 901, PID: 91, AppName: "KeePassXC", Class: "org.keepassxc.KeePassXC", WMClass: "org.keepassxc.KeePassXC", Title: "Personal.kdbx", Active: false, IsOnScreen: true},
			{WindowID: 902, PID: 92, AppName: "Firefox", Class: "firefox", WMClass: "Navigator.firefox", Title: "Docs", Active: true, IsOnScreen: true},
		}
		lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo { return windows }

		store := permission.NewCuaBlockedAppsStore("")
		if _, err := store.Save([]permission.CuaBlockedAppEntry{
			{ID: "linux-kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "keepassxc", Source: permission.CuaBlockedSourcePicker},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}

		op := &operation{manager: &Manager{goos: "linux", cuaBlockedApps: store}}
		op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=901 pid=91\n- [1] Button \"Unlock\""}],"structuredContent":{"snapshot_id":"lin-vault"}}`))

		blockedCases := []struct {
			name string
			tool string
			args string
		}{
			{name: "decoy window_id masks blocked pid", tool: "click", args: `{"window_id":902,"pid":91}`},
			{name: "decoy pid and window_id mask blocked element_token", tool: "click", args: `{"pid":92,"window_id":902,"element_token":"lin-vault:1"}`},
			{name: "decoy application masks blocked app", tool: "open_application", args: `{"application":"firefox","app":"keepassxc"}`},
			{name: "decoy window_id masks blocked title on focus_window", tool: "focus_window", args: `{"window_id":902,"title":"Personal.kdbx"}`},
		}
		for _, tc := range blockedCases {
			t.Run(tc.name, func(t *testing.T) {
				err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
				if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("Linux checkBlockedComputerCall(%s, %s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
				}
			})
		}

		// Positive control: allowed Firefox click passes.
		if err := op.checkBlockedComputerCall(context.Background(), "click", json.RawMessage(`{"pid":92,"window_id":902}`)); err != nil {
			t.Fatalf("allowed Linux Firefox click falsely blocked: %v", err)
		}
	})
}

func TestMacOSBlockedAppsNameLookupDeduplication(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origWinOwner := lookupWindowOwnerPID
	origByName := lookupAppBundleByName
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		lookupWindowOwnerPID = origWinOwner
		lookupAppBundleByName = origByName
		pidAppCacheMu.Lock()
		clear(pidAppCache)
		pidAppCacheMu.Unlock()
		windowOwnerCacheMu.Lock()
		clear(windowOwnerCache)
		windowOwnerCacheMu.Unlock()
	})

	lookupPIDStart = func(context.Context, int) (string, error) { return "t-mac-dedup", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 101:
			return "com.1password.1password", "1Password", true
		case 102:
			return "com.apple.Safari", "Safari", true
		default:
			return "", "", false
		}
	}
	lookupWindowOwnerPID = func(_ context.Context, wid int) (int, bool, error) {
		switch wid {
		case 201:
			return 101, true, nil
		case 202:
			return 102, true, nil
		default:
			return 0, false, nil
		}
	}

	var lookupCalls []string
	lookupAppBundleByName = func(_ context.Context, name string) (string, string, bool) {
		lookupCalls = append(lookupCalls, name)
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "safari":
			return "com.apple.Safari", "Safari", true
		case "1password":
			return "com.1password.1password", "1Password", true
		default:
			return "", "", false
		}
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "mac-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

	// 1. Allowed Safari launch_app: at most 1 lookup on hit, .app suffix hit, duplicate fields, and miss.
	allowedLaunchCases := []struct {
		name       string
		args       string
		wantBundle string
		maxLookups int
	}{
		{name: "Safari hit", args: `{"name":"Safari"}`, wantBundle: "com.apple.Safari", maxLookups: 1},
		{name: "Safari bundle_id only zero lookups", args: `{"bundle_id":"com.apple.Safari"}`, wantBundle: "com.apple.Safari", maxLookups: 0},
		{name: "Safari bundle_id and name hit", args: `{"bundle_id":"com.apple.Safari","name":"Safari"}`, wantBundle: "com.apple.Safari", maxLookups: 1},
		{name: "Safari.app suffix hit", args: `{"name":"Safari.app"}`, wantBundle: "com.apple.Safari", maxLookups: 1},
		{name: "duplicate case-variant app and name hit", args: `{"app":"safari","name":"Safari"}`, wantBundle: "com.apple.Safari", maxLookups: 1},
		{name: "unknown app miss", args: `{"name":"NonExistentApp"}`, wantBundle: "", maxLookups: 1},
		{name: "duplicate case-variant unknown app miss", args: `{"app":"nonexistentapp","name":"NonExistentApp"}`, wantBundle: "", maxLookups: 1},
	}
	for _, tc := range allowedLaunchCases {
		t.Run("launch_app/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", json.RawMessage(tc.args))
			if tc.wantBundle != "" {
				if target == nil || target.BundleID != tc.wantBundle {
					t.Fatalf("resolveCrossOSAppTarget(%s) = %+v, want bundle %q", tc.args, target, tc.wantBundle)
				}
			} else if target != nil {
				t.Fatalf("resolveCrossOSAppTarget(%s) = %+v, want nil", tc.args, target)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("launch_app(%s) performed %d bundle lookups (%v), want <= %d", tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}

			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(launch_app, %s) unexpected err: %v", tc.args, err)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("checkBlockedComputerCall(launch_app, %s) performed %d lookups (%v), want <= %d", tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}
		})
	}

	// 2. Allowed click (including miss on element name without pid/window_id/role) performs 0 name lookups.
	allowedClickCases := []struct {
		name string
		tool string
		args string
	}{
		{name: "click with pid window_id and button name", tool: "click", args: `{"pid":102,"window_id":202,"name":"UnknownButton"}`},
		{name: "click with bare button name miss", tool: "click", args: `{"name":"UnknownButton"}`},
		{name: "click with unseen element_token and button name miss", tool: "click", args: `{"element_token":"unseen:1","name":"UnknownButton"}`},
		{name: "click with coords and button name miss", tool: "click", args: `{"x":100,"y":200,"name":"UnknownButton"}`},
		{name: "run_actions click with bare button name miss", tool: "run_actions", args: `{"actions":[{"tool":"click","name":"UnknownButton"}]}`},
	}
	for _, tc := range allowedClickCases {
		t.Run("click/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(%s, %s) unexpected err: %v", tc.tool, tc.args, err)
			}
			if len(lookupCalls) != 0 {
				t.Fatalf("%s(%s) performed %d redundant bundle lookups (%v), want 0", tc.tool, tc.args, len(lookupCalls), lookupCalls)
			}
		})
	}

	// 3. Blocked decoy-field launch_app/click remain hard-denied with deduped lookups.
	blockedDecoyCases := []struct {
		name       string
		tool       string
		args       string
		maxLookups int
	}{
		{name: "decoy bundle_id with blocked name", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari","name":"1Password"}`, maxLookups: 1},
		{name: "decoy name with blocked path", tool: "launch_app", args: `{"name":"Safari","path":"/Applications/1Password.app"}`, maxLookups: 1},
		{name: "decoy pid with blocked window_id", tool: "click", args: `{"pid":102,"window_id":201}`, maxLookups: 0},
		{name: "decoy pid with blocked bundle_id", tool: "click", args: `{"pid":102,"bundle_id":"com.1password.1password"}`, maxLookups: 0},
		{name: "decoy pid with blocked app", tool: "click", args: `{"pid":102,"app":"1Password"}`, maxLookups: 1},
	}
	for _, tc := range blockedDecoyCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("%s(%s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("%s(%s) performed %d lookups (%v), want <= %d", tc.tool, tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}
		})
	}

	// 4. run_script deduplicates repeated app references across args and script body on both hit and miss.
	for _, tc := range []struct {
		name string
		args string
	}{
		{name: "hit", args: `{"args":{"app":"Safari"},"script":"const a = cua.getApp('Safari'); const b = cua.getApp('safari');"}`},
		{name: "miss", args: `{"args":{"app":"UnknownApp"},"script":"const a = cua.getApp('UnknownApp'); const b = cua.getApp('unknownapp');"}`},
	} {
		t.Run("run_script/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), "run_script", json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(run_script, %s) unexpected err: %v", tc.args, err)
			}
			if len(lookupCalls) > 1 {
				t.Fatalf("run_script(%s) performed %d lookups (%v), want <= 1", tc.args, len(lookupCalls), lookupCalls)
			}
		})
	}
}
