package localtools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func encodePowerShellUTF16LEBase64(script string) string {
	units := utf16.Encode([]rune(script))
	raw := make([]byte, len(units)*2)
	for i, u := range units {
		raw[i*2] = byte(u)
		raw[i*2+1] = byte(u >> 8)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func newLinuxR8Harness(t *testing.T, keepassActive bool) (*operation, *fakeLinuxDriver, *permission.CuaBlockedAppsStore, []linuxWindowInfo) {
	t.Helper()
	const (
		terminalWID = 1001
		terminalPID = 501
		keepassWID  = 2002
		keepassPID  = 502
	)
	initialWID := "1001"
	initialTitle := "bash - Terminal"
	if keepassActive {
		initialWID = "2002"
		initialTitle = "Work Vault - KeePassXC"
	}
	op, driver, mgr := newFakeLinuxHarness(t, initialWID, initialTitle)

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{
			ID:        "linux-kp",
			Label:     "KeePassXC",
			MatchKind: permission.CuaMatchKindWMClass,
			Pattern:   "org.keepassxc.KeePassXC",
			Source:    permission.CuaBlockedSourcePicker,
		},
	}); err != nil {
		t.Fatalf("store.Save: %v", err)
	}
	mgr.SetCuaBlockedApps(store)

	windows := []linuxWindowInfo{
		{
			WindowID:   terminalWID,
			PID:        terminalPID,
			Title:      "bash - Terminal",
			AppName:    "Terminal",
			Class:      "gnome-terminal",
			WMClass:    "org.gnome.Terminal",
			IsOnScreen: true,
			Active:     !keepassActive,
			ZIndex:     1,
			Bounds:     &linuxWindowBounds{X: 500, Y: 0, Width: 500, Height: 500},
		},
		{
			WindowID:   keepassWID,
			PID:        keepassPID,
			Title:      "Work Vault - KeePassXC",
			AppName:    "KeePassXC",
			Class:      "KeePassXC",
			WMClass:    "org.keepassxc.KeePassXC",
			IsOnScreen: true,
			Active:     keepassActive,
			ZIndex:     2,
			Bounds:     &linuxWindowBounds{X: 0, Y: 0, Width: 400, Height: 400},
		},
	}

	origLookup := lookupLinuxWindowsForBlockCheck
	t.Cleanup(func() { lookupLinuxWindowsForBlockCheck = origLookup })
	lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo {
		cp := make([]linuxWindowInfo, len(windows))
		copy(cp, windows)
		return cp
	}

	keepassStateJSON, _ := json.Marshal(map[string]any{
		"window": "Work Vault - KeePassXC",
		"app":    "KeePassXC",
		"pid":    keepassPID,
		"elements": []map[string]any{
			{
				"ref":   map[string]any{"path": "/1"},
				"role":  "password text",
				"name":  "Master Password",
				"value": "SECRET_MASTER_VAULT_PASSWORD_12345",
			},
		},
	})
	terminalStateJSON, _ := json.Marshal(map[string]any{
		"window": "bash - Terminal",
		"app":    "gnome-terminal",
		"pid":    terminalPID,
		"elements": []map[string]any{
			{
				"ref":  map[string]any{"path": "/1"},
				"role": "terminal",
				"name": "Terminal",
			},
		},
	})

	driver.onAction = func(command string, args []string) ([]byte, string) {
		switch command {
		case "list-windows":
			raw, _ := json.Marshal(windows)
			return raw, ""
		case "window-pid":
			if len(args) > 0 && args[0] == "2002" {
				return []byte("502"), ""
			}
			if len(args) > 0 && args[0] == "1001" {
				return []byte("501"), ""
			}
			return []byte("0"), ""
		case "focus-window":
			if len(args) > 0 && args[0] == "1001" {
				windows[0].Active = true
				windows[1].Active = false
				driver.setActive("1001", "bash - Terminal")
				return []byte("1001"), ""
			}
			return nil, "no matching window"
		case "semantic-ui":
			if len(args) > 0 && strings.Contains(args[0], `"window_id":"1001"`) {
				return terminalStateJSON, ""
			}
			if len(args) > 0 && strings.Contains(args[0], `"target":"atspi:501"`) {
				return terminalStateJSON, ""
			}
			if driver.activeWindow == "2002" {
				return keepassStateJSON, ""
			}
			return terminalStateJSON, ""
		default:
			return nil, ""
		}
	}

	return op, driver, store, windows
}

func assertNoBlockedLinuxSecretLeak(t *testing.T, label string, res json.RawMessage, err error) {
	t.Helper()
	resText := string(res)
	for _, secret := range []string{"Work Vault", "KeePassXC", "SECRET_MASTER_VAULT_PASSWORD_12345"} {
		if strings.Contains(resText, secret) {
			t.Fatalf("%s leaked %q in response:\nres=%s\nerr=%v", label, secret, resText, err)
		}
	}
	if err != nil {
		errText := err.Error()
		for _, secret := range []string{"Work Vault", "SECRET_MASTER_VAULT_PASSWORD_12345"} {
			if strings.Contains(errText, secret) {
				t.Fatalf("%s leaked %q in error:\nres=%s\nerr=%v", label, secret, resText, err)
			}
		}
	}
}

func TestLinuxBlockedAppsR8Issue2906Regressions(t *testing.T) {
	t.Run("focus_window nonexistent decoy app while KeePassXC active fails closed with zero leak", func(t *testing.T) {
		op, driver, _, _ := newLinuxR8Harness(t, true)
		res, err := op.linuxComputerCall(context.Background(), "focus_window", json.RawMessage(`{"app":"NonExistentDecoyApp"}`))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("focus_window(NonExistentDecoyApp) = (%s, %v), want %s", string(res), err, permission.CodeCuaAppBlockedByUser)
		}
		if len(res) != 0 {
			t.Fatalf("blocked focus_window must return nil payload, got %s", string(res))
		}
		assertNoBlockedLinuxSecretLeak(t, "focus_window(NonExistentDecoyApp)", res, err)
		if strings.Contains(err.Error(), "KeePassXC") {
			t.Fatalf("focus_window(NonExistentDecoyApp) must not leak blocked app name in error, got %v", err)
		}
		driver.mu.Lock()
		calls := append([]fakeDriverCall(nil), driver.calls...)
		driver.mu.Unlock()
		for _, c := range calls {
			if c.Command == "semantic-ui" {
				t.Fatalf("must not call semantic-ui on blocked active window, got %+v", c)
			}
		}
	})

	t.Run("type_text with decoy pid while KeePassXC active fails closed with zero leak", func(t *testing.T) {
		op, driver, _, _ := newLinuxR8Harness(t, true)
		res, err := op.linuxComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"probe","pid":501}`))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("type_text(decoy pid) = (%s, %v), want %s", string(res), err, permission.CodeCuaAppBlockedByUser)
		}
		if len(res) != 0 {
			t.Fatalf("blocked type_text must return nil payload, got %s", string(res))
		}
		assertNoBlockedLinuxSecretLeak(t, "type_text(decoy pid)", res, err)
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("blocked type_text must not send input to driver, got %+v", driver.inputCalls())
		}
	})

	t.Run("run_actions type_text with decoy pid while KeePassXC active fails closed at both pre-flight and lease layers", func(t *testing.T) {
		op, driver, _, _ := newLinuxR8Harness(t, true)
		rawArgs := json.RawMessage(`{"actions":[{"tool":"type_text","text":"probe","pid":501}]}`)
		res, err := op.linuxComputerCall(context.Background(), "run_actions", rawArgs)
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("run_actions(decoy pid) = (%s, %v), want %s", string(res), err, permission.CodeCuaAppBlockedByUser)
		}
		if len(res) != 0 {
			t.Fatalf("blocked run_actions must return nil payload, got %s", string(res))
		}
		assertNoBlockedLinuxSecretLeak(t, "run_actions(decoy pid)", res, err)
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("blocked run_actions must not send input to driver, got %+v", driver.inputCalls())
		}

		// Simulate pre-flight window lookup returning empty so lease-layer
		// guard in runActions is independently verified.
		lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo { return nil }
		driver.resetCalls()
		res2, err2 := op.linuxComputerCall(context.Background(), "run_actions", rawArgs)
		if err2 == nil || !strings.Contains(err2.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("run_actions(decoy pid, lease-only) = (%s, %v), want %s", string(res2), err2, permission.CodeCuaAppBlockedByUser)
		}
		if len(res2) != 0 {
			t.Fatalf("lease-blocked run_actions must return nil payload, got %s", string(res2))
		}
		assertNoBlockedLinuxSecretLeak(t, "run_actions(lease-only)", res2, err2)
		if len(driver.inputCalls()) != 0 {
			t.Fatalf("lease-blocked run_actions must not send input to driver, got %+v", driver.inputCalls())
		}
	})

	t.Run("resolveLinuxAppTarget catches decoy app on type_text and zero coordinates on click and drag", func(t *testing.T) {
		opActiveKP, _, _, _ := newLinuxR8Harness(t, true)
		target := opActiveKP.resolveLinuxAppTarget(context.Background(), "type_text", json.RawMessage(`{"text":"probe","app":"Terminal"}`))
		if !opActiveKP.isBlockedDesktopTarget(target) {
			t.Fatalf("resolveLinuxAppTarget(type_text, decoy app) = %+v, expected blocked KeePassXC", target)
		}
		if err := opActiveKP.checkBlockedComputerCall(context.Background(), "type_text", json.RawMessage(`{"text":"probe","app":"Terminal"}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("checkBlockedComputerCall(type_text, decoy app) = %v, want %s", err, permission.CodeCuaAppBlockedByUser)
		}

		opActiveTerm, _, _, _ := newLinuxR8Harness(t, false)
		for _, tc := range []struct {
			name string
			tool string
			args string
		}{
			{name: "click x=0 y=100", tool: "click", args: `{"x":0,"y":100}`},
			{name: "click x=100 y=0", tool: "click", args: `{"x":100,"y":0}`},
			{name: "click x=0 y=0", tool: "click", args: `{"x":0,"y":0}`},
			{name: "drag to_x=0 to_y=0", tool: "drag", args: `{"x":600,"y":100,"to_x":0,"to_y":0}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				got := opActiveTerm.resolveLinuxAppTarget(context.Background(), tc.tool, json.RawMessage(tc.args))
				if !opActiveTerm.isBlockedDesktopTarget(got) {
					t.Fatalf("resolveLinuxAppTarget(%s, %s) = %+v, expected blocked KeePassXC", tc.tool, tc.args, got)
				}
				if err := opActiveTerm.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("checkBlockedComputerCall(%s, %s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
				}
			})
		}
	})

	t.Run("decoy app on get_window_state fails closed while explicit unblocked window_id and focus_window switch succeed", func(t *testing.T) {
		op, _, _, _ := newLinuxR8Harness(t, true)

		// get_window_state ignores app and reads the active window, so decoy app must block.
		res, err := op.linuxComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"app":"Terminal"}`))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("get_window_state(decoy app) = (%s, %v), want %s", string(res), err, permission.CodeCuaAppBlockedByUser)
		}
		assertNoBlockedLinuxSecretLeak(t, "get_window_state(decoy app)", res, err)

		// Explicit background read of unblocked Terminal window_id still succeeds.
		if _, err := op.linuxComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"window_id":1001}`)); err != nil {
			t.Fatalf("get_window_state(explicit Terminal window_id=1001) failed: %v", err)
		}

		// focus_window intentionally switching away from blocked KeePassXC to existing Terminal succeeds.
		focusRes, focusErr := op.linuxComputerCall(context.Background(), "focus_window", json.RawMessage(`{"app":"Terminal"}`))
		if focusErr != nil {
			t.Fatalf("focus_window(Terminal) switching away from KeePassXC failed: %v", focusErr)
		}
		assertNoBlockedLinuxSecretLeak(t, "focus_window(Terminal)", focusRes, focusErr)
	})

	t.Run("post-action observe fails closed if blocked app takes focus mid-call", func(t *testing.T) {
		op, driver, _, windows := newLinuxR8Harness(t, false)
		origHook := driver.onAction
		driver.onAction = func(command string, args []string) ([]byte, string) {
			if command == "click" {
				// Simulate KeePassXC popping to foreground immediately after click.
				windows[0].Active = false
				windows[1].Active = true
				driver.setActive("2002", "Work Vault - KeePassXC")
				return nil, ""
			}
			return origHook(command, args)
		}
		res, err := op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":600,"y":100}`))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("post-action observe over newly-active KeePassXC = (%s, %v), want %s", string(res), err, permission.CodeCuaAppBlockedByUser)
		}
		if len(res) != 0 {
			t.Fatalf("post-action blocked observe must return nil payload, got %s", string(res))
		}
		assertNoBlockedLinuxSecretLeak(t, "post-action observe", res, err)
		if strings.Contains(err.Error(), "KeePassXC") {
			t.Fatalf("post-action blocked observe must not leak blocked app name in error, got %v", err)
		}
	})
}

func TestWindowsBlockedAppsR8Issue2910Regressions(t *testing.T) {
	op, store := newWin11BypassTestFixture(t)

	psEncoded := encodePowerShellUTF16LEBase64("Start-Process 1Password.exe")

	blockedCases := []struct {
		name string
		tool string
		args string
	}{
		{
			name: "cmd /c 1Password.exe",
			tool: "launch_app",
			args: `{"name":"cmd","additional_arguments":["/c","1Password.exe"]}`,
		},
		{
			name: "cmd.exe /c start full path",
			tool: "launch_app",
			args: `{"path":"cmd.exe","additional_arguments":["/c","start","C:\\Program Files\\1Password\\1Password.exe"]}`,
		},
		{
			name: "powershell -c Start-Process 1Password.exe",
			tool: "launch_app",
			args: `{"name":"powershell","additional_arguments":["-c","Start-Process 1Password.exe"]}`,
		},
		{
			name: "explorer.exe additional_arguments full path",
			tool: "launch_app",
			args: `{"name":"explorer.exe","additional_arguments":["C:\\Program Files\\1Password\\1Password.exe"]}`,
		},
		{
			name: "explorer.exe urls custom URI",
			tool: "launch_app",
			args: `{"name":"explorer.exe","urls":["1password://open"]}`,
		},
		{
			name: "shortcut .lnk path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\Desktop\\1Password.lnk"}`,
		},
		{
			name: "double extension .exe.lnk path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\Desktop\\1Password.exe.lnk"}`,
		},
		{
			name: "batch .bat wrapper path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\1Password.bat"}`,
		},
		{
			name: "cmd .cmd wrapper path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\1Password.cmd"}`,
		},
		{
			name: "screensaver .scr path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\1Password.scr"}`,
		},
		{
			name: "pif .pif path",
			tool: "launch_app",
			args: `{"path":"C:\\Users\\Public\\1Password.pif"}`,
		},
		{
			name: "com .com path",
			tool: "launch_app",
			args: `{"path":"C:\\Program Files\\1Password\\1Password.com"}`,
		},
		{
			name: "Windows 8.3 short path",
			tool: "launch_app",
			args: `{"path":"C:\\PROGRA~1\\1PASSW~1\\1PASSW~1.EXE"}`,
		},
		{
			name: "custom URI in name",
			tool: "launch_app",
			args: `{"name":"1password://open"}`,
		},
		{
			name: "file URI to blocked exe",
			tool: "launch_app",
			args: `{"name":"explorer.exe","urls":["file:///C:/Program%20Files/1Password/1Password.exe"]}`,
		},
		{
			name: "powershell -EncodedCommand base64 UTF-16LE",
			tool: "launch_app",
			args: `{"name":"powershell.exe","additional_arguments":["-EncodedCommand","` + psEncoded + `"]}`,
		},
		{
			name: "pwsh call operator with quoted path",
			tool: "launch_app",
			args: `{"name":"pwsh.exe","additional_arguments":["-Command","& 'C:\\Program Files\\1Password\\1Password.exe'"]}`,
		},
		{
			name: "rundll32 FileProtocolHandler custom URI",
			tool: "launch_app",
			args: `{"name":"rundll32.exe","additional_arguments":["url.dll,FileProtocolHandler","1password://open"]}`,
		},
		{
			name: "wt.exe launching 8.3 short path",
			tool: "launch_app",
			args: `{"name":"wt.exe","arguments":["--","C:\\PROGRA~1\\1PASSW~1\\1PASSW~1.EXE"]}`,
		},
		{
			name: "cmd caret-escaped blocked exe",
			tool: "launch_app",
			args: `{"name":"cmd","args":["/c","1P^a^s^s^w^o^r^d.exe"]}`,
		},
		{
			name: "run_script cua.call launch_app with escaped Windows path",
			tool: "run_script",
			args: `{"script":"cua.call(\"launch_app\", {path: \"C:\\\\Program Files\\\\1Password\\\\1Password.exe\"})"}`,
		},
		{
			name: "run_script template literal cua.getApp",
			tool: "run_script",
			args: "{\"script\":\"cua.getApp(`1Password.exe`)\"}",
		},
		{
			name: "run_script cua.call launch_app indirect cmd launcher",
			tool: "run_script",
			args: `{"script":"cua.call('launch_app', {name: 'cmd', additional_arguments: ['/c', '1Password.exe']})"}`,
		},
		{
			name: "run_script bracket call notation with template literals and custom URI",
			tool: "run_script",
			args: "{\"script\":\"cua[`call`](`launch_app`, {name: `explorer.exe`, urls: [`1password://open`]})\"}",
		},
		{
			name: "run_script unicode escape in getApp",
			tool: "run_script",
			args: `{"script":"cua.getApp(\"1Pass\\u0077ord.exe\")"}`,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, tc.tool, tc.args)
			if tc.tool == "launch_app" {
				var payload map[string]any
				if err := json.Unmarshal([]byte(tc.args), &payload); err != nil {
					t.Fatalf("unmarshal %s: %v", tc.args, err)
				}
				driverCalls := 0
				session := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
					driverCalls++
					return map[string]any{"structuredContent": map[string]any{"pid": 9999}}
				})
				session.op = op
				if _, err := session.callWindowsLaunchApp(context.Background(), payload); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
					t.Fatalf("callWindowsLaunchApp(%s) expected %s, got %v", tc.args, permission.CodeCuaAppBlockedByUser, err)
				}
				if driverCalls != 0 {
					t.Fatalf("callWindowsLaunchApp(%s) invoked driver %d times, want 0", tc.args, driverCalls)
				}
			}
		})
	}

	t.Run("positive non-blocked Windows controls have zero false positives", func(t *testing.T) {
		only1PW := permission.NewCuaBlockedAppsStore("")
		if _, err := only1PW.Save([]permission.CuaBlockedAppEntry{
			{
				ID:        "win-1pw",
				Label:     "1Password",
				MatchKind: permission.CuaMatchKindProcessName,
				Pattern:   "1Password.exe",
				Source:    permission.CuaBlockedSourcePreset,
			},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opOnly1PW := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: only1PW}}

		allowedCases := []struct {
			name string
			tool string
			args string
		}{
			{
				name: "notepad.exe",
				tool: "launch_app",
				args: `{"name":"notepad.exe"}`,
			},
			{
				name: "cmd /c echo hello split args",
				tool: "launch_app",
				args: `{"name":"cmd","additional_arguments":["/c","echo","hello"]}`,
			},
			{
				name: "cmd /c echo hello single string",
				tool: "launch_app",
				args: `{"name":"cmd","additional_arguments":["/c","echo hello"]}`,
			},
			{
				name: "explorer.exe https://example.com in urls",
				tool: "launch_app",
				args: `{"name":"explorer.exe","urls":["https://example.com"]}`,
			},
			{
				name: "explorer.exe https://example.com in additional_arguments",
				tool: "launch_app",
				args: `{"name":"explorer.exe","additional_arguments":["https://example.com"]}`,
			},
			{
				name: "Windows 8.3 short path for unrelated Notepad",
				tool: "launch_app",
				args: `{"path":"C:\\PROGRA~1\\NOTEPA~1\\NOTEPA~1.EXE"}`,
			},
			{
				name: "powershell Get-Date",
				tool: "launch_app",
				args: `{"name":"powershell","additional_arguments":["-c","Get-Date"]}`,
			},
			{
				name: "run_script getApp Notepad.exe",
				tool: "run_script",
				args: `{"script":"cua.getApp(\"Notepad.exe\")"}`,
			},
			{
				name: "run_script template literal Notepad.exe",
				tool: "run_script",
				args: "{\"script\":\"cua.getApp(`Notepad.exe`)\"}",
			},
			{
				name: "run_script cua.call cmd echo hello",
				tool: "run_script",
				args: `{"script":"cua.call('launch_app', {name: 'cmd', additional_arguments: ['/c', 'echo', 'hello']})"}`,
			},
		}
		for _, tc := range allowedCases {
			t.Run(tc.name, func(t *testing.T) {
				if err := opOnly1PW.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
					t.Fatalf("allowed call %s(%s) falsely blocked: %v", tc.tool, tc.args, err)
				}
			})
		}
	})

	t.Run("Windows GetLongPathName hook resolves hash-mangled 8.3 short paths", func(t *testing.T) {
		origResolve := windowsResolveLongPath
		t.Cleanup(func() { windowsResolveLongPath = origResolve })
		windowsResolveLongPath = func(raw string) string {
			if strings.EqualFold(strings.TrimSpace(raw), `C:\PROGRA~1\1P8A3F~1\1P8A3F~1.EXE`) {
				return `C:\Program Files\1Password\1Password.exe`
			}
			return ""
		}
		assertWindowsCallBlocked(t, op, store, "launch_app", `{"path":"C:\\PROGRA~1\\1P8A3F~1\\1P8A3F~1.EXE"}`)
	})

	t.Run("malformed run_script inputs never panic", func(t *testing.T) {
		for _, script := range []string{
			"cua.getApp(`${\"unterminated",
			"cua.call('launch_app', {path: 'unterminated",
			"cua[`call`](`launch_app`, {",
			strings.Repeat("`${", 32) + "1Password.exe" + strings.Repeat("}`", 32),
		} {
			raw, _ := json.Marshal(map[string]any{"script": script})
			_ = op.checkBlockedComputerCall(context.Background(), "run_script", raw)
		}
	})
}
