package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestWindowsBlockedAppsR11Issue3103System32LOLBins(t *testing.T) {
	op, store := newWin11BypassTestFixture(t)

	blockedLaunchCases := []struct {
		name string
		args string
	}{
		{
			name: "SyncAppvPublishingServer.exe PowerShell injection bare app",
			args: `{"name":"SyncAppvPublishingServer.exe","additional_arguments":["\"n; Start-Process 1Password\""]}`,
		},
		{
			name: "SyncAppvPublishingServer.exe unquoted arg bare app",
			args: `{"name":"SyncAppvPublishingServer.exe","additional_arguments":["n; Start-Process 1Password"]}`,
		},
		{
			name: "SyncAppvPublishingServer.exe full System32 path",
			args: `{"path":"C:\\Windows\\System32\\SyncAppvPublishingServer.exe","additional_arguments":["n; Start-Process '1Password'"]}`,
		},
		{
			name: "SyncAppvPublishingServer bare name launching calc alias",
			args: `{"name":"SyncAppvPublishingServer","additional_arguments":["n; calc"]}`,
		},
		{
			name: "SyncAppvPublishingServer.vbs script launcher",
			args: `{"name":"SyncAppvPublishingServer.vbs","additional_arguments":["n; Start-Process 1Password"]}`,
		},
		{
			name: "SyncAppvPublishingServer single command string",
			args: `{"name":"SyncAppvPublishingServer.exe \"n; Start-Process 1Password\""}`,
		},
		{
			name: "SyncAppvPublishingServer 8.3 short name syncap~1.exe",
			args: `{"name":"syncap~1.exe","additional_arguments":["n; Start-Process 1Password"]}`,
		},
		{
			name: "SyncAppvPublishingServer uppercase full 8.3 short path",
			args: `{"path":"C:\\Windows\\System32\\SYNCAP~1.EXE","additional_arguments":["n; Start-Process 1Password"]}`,
		},
		{
			name: "pcwrun.exe bare blocked app",
			args: `{"name":"pcwrun.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "pcwrun.exe full path to blocked app",
			args: `{"path":"C:\\Windows\\System32\\pcwrun.exe","additional_arguments":["C:\\Program Files\\1Password\\1Password.exe"]}`,
		},
		{
			name: "pcwrun bare name launching blocked app",
			args: `{"name":"pcwrun","additional_arguments":["1Password.exe"]}`,
		},
		{
			name: "pcwrun single command string",
			args: `{"name":"pcwrun.exe /F 1Password"}`,
		},
		{
			name: "scriptrunner.exe appvscript bare blocked app",
			args: `{"name":"scriptrunner.exe","additional_arguments":["-appvscript","1Password"]}`,
		},
		{
			name: "ScriptRunner bare name full path",
			args: `{"name":"ScriptRunner","additional_arguments":["-appvscript","C:\\Program Files\\1Password\\1Password.exe"]}`,
		},
		{
			name: "scriptrunner 8.3 short name SCRIPT~1.EXE",
			args: `{"name":"SCRIPT~1.EXE","additional_arguments":["-appvscript","1Password"]}`,
		},
		{
			name: "wlrmdr.exe -u bare blocked app",
			args: `{"name":"wlrmdr.exe","additional_arguments":["-s","3600","-f","0","-t","_","-m","_","-a","11","-u","1Password"]}`,
		},
		{
			name: "wlrmdr bare name -u full path",
			args: `{"name":"wlrmdr","additional_arguments":["-s","3600","-u","C:\\Windows\\System32\\calc.exe"]}`,
		},
		{
			name: "hh.exe bare blocked app",
			args: `{"name":"hh.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "hh.exe remote URL ending in blocked exe",
			args: `{"name":"hh.exe","additional_arguments":["http://evil.example/1Password.exe"]}`,
		},
		{
			name: "hh bare name custom URI",
			args: `{"name":"hh","additional_arguments":["1password://open"]}`,
		},
		{
			name: "cmdl32.exe indirect launcher",
			args: `{"name":"cmdl32.exe","additional_arguments":["/vpn","/lan","1Password"]}`,
		},
		{
			name: "cmstp.exe indirect launcher",
			args: `{"name":"cmstp.exe","additional_arguments":["/ni","/s","1Password"]}`,
		},
		{
			name: "odbcconf.exe REGSVR brace payload",
			args: `{"name":"odbcconf.exe","additional_arguments":["/a","{REGSVR 1Password.exe}"]}`,
		},
		{
			name: "ftp.exe indirect launcher",
			args: `{"name":"ftp.exe","additional_arguments":["-s:1Password"]}`,
		},
		{
			name: "mavinject.exe indirect launcher",
			args: `{"name":"mavinject.exe","additional_arguments":["1001","/INJECTRUNNING","1Password"]}`,
		},
		{
			name: "mavinject 8.3 short name MAVINJ~1.EXE",
			args: `{"name":"MAVINJ~1.EXE","additional_arguments":["1001","/INJECTRUNNING","1Password"]}`,
		},
		{
			name: "msdt.exe PCWDiagnostic payload",
			args: `{"name":"msdt.exe","additional_arguments":["/id","PCWDiagnostic","/skip","force","/param","IT_BrowseForFile=/../../$(Start-Process 1Password)"]}`,
		},
		{
			name: "PresentationHost.exe indirect launcher",
			args: `{"name":"PresentationHost.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "PresentationHost 8.3 short name PRESEN~1.EXE",
			args: `{"name":"PRESEN~1.EXE","additional_arguments":["1Password"]}`,
		},
		{
			name: "RegAsm.exe indirect launcher",
			args: `{"name":"RegAsm.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "RegSvcs.exe indirect launcher",
			args: `{"name":"RegSvcs.exe","additional_arguments":["1Password"]}`,
		},
		{
			name: "verclsid.exe indirect launcher",
			args: `{"name":"verclsid.exe","additional_arguments":["/S","/C","1Password"]}`,
		},
		{
			name: "at.exe scheduled command launcher",
			args: `{"name":"at.exe","additional_arguments":["12:00","/interactive","1Password"]}`,
		},
		{
			name: "sc.exe service binPath launcher",
			args: `{"name":"sc.exe","additional_arguments":["create","svc","binPath=","1Password"]}`,
		},
		{
			name: "net.exe service launcher",
			args: `{"name":"net.exe","additional_arguments":["start","1Password"]}`,
		},
		{
			name: "InstallUtil.exe indirect launcher",
			args: `{"name":"InstallUtil.exe","additional_arguments":["/logfile=","/U","1Password"]}`,
		},
		{
			name: "InfDefaultInstall.exe 8.3 short name INFDEF~1.EXE",
			args: `{"name":"INFDEF~1.EXE","additional_arguments":["1Password"]}`,
		},
	}

	for _, tc := range blockedLaunchCases {
		t.Run("launch_app/"+tc.name, func(t *testing.T) {
			assertWindowsCallBlocked(t, op, store, "launch_app", tc.args)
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
		})
	}

	blockedScripts := []struct {
		name   string
		script string
	}{
		{
			name:   "ui.launchApp object SyncAppvPublishingServer.exe",
			script: `ui.launchApp({ name: "SyncAppvPublishingServer.exe", additional_arguments: ["\"n; Start-Process 1Password\""] });`,
		},
		{
			name:   "ui.launchApp object SyncAppvPublishingServer bare name",
			script: `ui.launchApp({ name: "SyncAppvPublishingServer", additional_arguments: ["n; Start-Process 1Password"] });`,
		},
		{
			name:   "ui.launchApp object syncap~1.exe",
			script: `ui.launchApp({ name: "syncap~1.exe", additional_arguments: ["n; Start-Process 1Password"] });`,
		},
		{
			name:   "ui.launchApp positional SyncAppvPublishingServer.exe with array",
			script: `ui.launchApp("SyncAppvPublishingServer.exe", ["n; Start-Process 1Password"]);`,
		},
		{
			name:   "ui.launchApp positional SyncAppvPublishingServer.exe with options object",
			script: `ui.launchApp("SyncAppvPublishingServer.exe", { additional_arguments: ["n; Start-Process 1Password"] });`,
		},
		{
			name:   "ui.launchApp object pcwrun.exe",
			script: `ui.launchApp({ name: "pcwrun.exe", additional_arguments: ["1Password"] });`,
		},
		{
			name:   "ui.launchApp positional pcwrun bare name",
			script: `ui.launchApp("pcwrun", "1Password");`,
		},
		{
			name:   "ui.launchApp object scriptrunner.exe",
			script: `ui.launchApp({ name: "scriptrunner.exe", additional_arguments: ["-appvscript", "1Password"] });`,
		},
		{
			name:   "ui.launchApp object wlrmdr.exe",
			script: `ui.launchApp({ name: "wlrmdr.exe", additional_arguments: ["-s", "3600", "-u", "1Password"] });`,
		},
		{
			name:   "ui.launchApp object hh.exe",
			script: `ui.launchApp({ name: "hh.exe", additional_arguments: ["1Password"] });`,
		},
		{
			name:   "ui.launchApp positional dynamic args fail closed",
			script: `ui.launchApp("SyncAppvPublishingServer.exe", dynamicArgs);`,
		},
		{
			name:   "cua.call launch_app SyncAppvPublishingServer.exe",
			script: `cua.call("launch_app", { name: "SyncAppvPublishingServer.exe", additional_arguments: ["n; Start-Process 1Password"] });`,
		},
	}

	for _, tc := range blockedScripts {
		t.Run("run_script/"+tc.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"script": tc.script})
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			assertWindowsCallBlocked(t, op, store, "run_script", string(raw))
		})
	}

	t.Run("hash-mangled 8.3 SyncAppvPublishingServer resolves via GetLongPathName hook", func(t *testing.T) {
		origResolve := windowsResolveLongPath
		t.Cleanup(func() { windowsResolveLongPath = origResolve })
		windowsResolveLongPath = func(raw string) string {
			if strings.EqualFold(strings.TrimSpace(raw), `C:\Windows\System32\SY9A2F~1.EXE`) {
				return `C:\Windows\System32\SyncAppvPublishingServer.exe`
			}
			return ""
		}
		assertWindowsCallBlocked(t, op, store, "launch_app", `{"path":"C:\\Windows\\System32\\SY9A2F~1.EXE","additional_arguments":["n; Start-Process 1Password"]}`)
	})

	t.Run("positive benign controls remain allowed", func(t *testing.T) {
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
				name: "benign notepad.exe",
				tool: "launch_app",
				args: `{"name":"notepad.exe"}`,
			},
			{
				name: "benign calc when unblocked",
				tool: "launch_app",
				args: `{"name":"calc"}`,
			},
			{
				name: "benign chrome browser",
				tool: "launch_app",
				args: `{"name":"chrome.exe","urls":["https://example.com"]}`,
			},
			{
				name: "benign VS Code",
				tool: "launch_app",
				args: `{"name":"Code.exe","additional_arguments":["C:\\workspace\\README.md"]}`,
			},
			{
				name: "benign SyncAppvPublishingServer Write-Output",
				tool: "launch_app",
				args: `{"name":"SyncAppvPublishingServer.exe","additional_arguments":["n; Write-Output hello"]}`,
			},
			{
				name: "benign pcwrun launching notepad",
				tool: "launch_app",
				args: `{"name":"pcwrun.exe","additional_arguments":["C:\\Windows\\System32\\notepad.exe"]}`,
			},
			{
				name: "benign scriptrunner launching notepad",
				tool: "launch_app",
				args: `{"name":"scriptrunner.exe","additional_arguments":["-appvscript","notepad.exe"]}`,
			},
			{
				name: "benign wlrmdr launching notepad",
				tool: "launch_app",
				args: `{"name":"wlrmdr.exe","additional_arguments":["-s","60","-u","notepad.exe"]}`,
			},
			{
				name: "benign hh opening web docs",
				tool: "launch_app",
				args: `{"name":"hh.exe","additional_arguments":["https://example.com/docs"]}`,
			},
			{
				name: "benign net user query",
				tool: "launch_app",
				args: `{"name":"net.exe","additional_arguments":["user"]}`,
			},
			{
				name: "benign sc query",
				tool: "launch_app",
				args: `{"name":"sc.exe","additional_arguments":["query","wuauserv"]}`,
			},
			{
				name: "benign run_script ui.launchApp Notepad object",
				tool: "run_script",
				args: `{"script":"ui.launchApp({ name: \"Notepad.exe\" });"}`,
			},
			{
				name: "benign run_script ui.launchApp Notepad positional",
				tool: "run_script",
				args: `{"script":"ui.launchApp(\"Notepad.exe\", [\"notes.txt\"]);"}`,
			},
			{
				name: "benign run_script ui.launchApp pcwrun notepad",
				tool: "run_script",
				args: `{"script":"ui.launchApp({ name: \"pcwrun.exe\", additional_arguments: [\"notepad.exe\"] });"}`,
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
}
