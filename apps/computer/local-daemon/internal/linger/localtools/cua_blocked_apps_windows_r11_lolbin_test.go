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

func TestWindowsBlockedAppsR11R2ReviewRegressions(t *testing.T) {
	backupStore := permission.NewCuaBlockedAppsStore("")
	if _, err := backupStore.Save([]permission.CuaBlockedAppEntry{
		{
			ID:        "win-backup",
			Label:     "Backup",
			MatchKind: permission.CuaMatchKindProcessName,
			Pattern:   "Backup.exe",
			Source:    permission.CuaBlockedSourceCustom,
		},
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
	origFg := windowsForegroundWindow
	t.Cleanup(func() { windowsForegroundWindow = origFg })
	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 0, 0, nil }

	op := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: backupStore}}

	t.Run("P2-1/positional_ui_launchApp_query_parity", func(t *testing.T) {
		allowedScripts := []struct {
			name   string
			script string
		}{
			{
				name:   "positional string schtasks /query /tn Backup",
				script: `ui.launchApp("schtasks.exe", "/query /tn Backup");`,
			},
			{
				name:   "positional multi-string schtasks /query /tn Backup",
				script: `ui.launchApp("schtasks.exe", "/query", "/tn", "Backup");`,
			},
			{
				name:   "positional array schtasks /query /tn Backup",
				script: `ui.launchApp("schtasks.exe", ["/query", "/tn", "Backup"]);`,
			},
			{
				name:   "positional options object schtasks /query /tn Backup",
				script: `ui.launchApp("schtasks.exe", { additional_arguments: ["/query", "/tn", "Backup"] });`,
			},
			{
				name:   "object form schtasks /query /tn Backup",
				script: `ui.launchApp({ name: "schtasks.exe", additional_arguments: ["/query", "/tn", "Backup"] });`,
			},
			{
				name:   "positional string sc query Backup",
				script: `ui.launchApp("sc.exe", "query Backup");`,
			},
			{
				name:   "positional multi-string sc query Backup",
				script: `ui.launchApp("sc.exe", "query", "Backup");`,
			},
			{
				name:   "positional string net user Backup",
				script: `ui.launchApp("net.exe", "user Backup");`,
			},
			{
				name:   "positional string net1 user Backup",
				script: `ui.launchApp("net1.exe", "user Backup");`,
			},
		}
		for _, tc := range allowedScripts {
			t.Run("allow/"+tc.name, func(t *testing.T) {
				raw, err := json.Marshal(map[string]any{"script": tc.script})
				if err != nil {
					t.Fatalf("marshal: %v", err)
				}
				if err := op.checkBlockedComputerCall(context.Background(), "run_script", raw); err != nil {
					t.Fatalf("allowed script %q falsely blocked: %v", tc.script, err)
				}
			})
		}

		blockedScripts := []struct {
			name   string
			script string
		}{
			{
				name:   "positional string schtasks /run /tn Backup",
				script: `ui.launchApp("schtasks.exe", "/run /tn Backup");`,
			},
			{
				name:   "positional string schtasks /create /tr Backup.exe",
				script: `ui.launchApp("schtasks.exe", "/create /tn t /tr Backup.exe /sc once /st 00:00");`,
			},
			{
				name:   "positional string schtasks /query chained with &&",
				script: `ui.launchApp("schtasks.exe", "/query /tn Backup && Backup.exe");`,
			},
			{
				name:   "positional string sc start Backup",
				script: `ui.launchApp("sc.exe", "start Backup");`,
			},
			{
				name:   "positional string sc create binPath= Backup.exe",
				script: `ui.launchApp("sc.exe", "create svc binPath= Backup.exe");`,
			},
			{
				name:   "positional string net start Backup",
				script: `ui.launchApp("net.exe", "start Backup");`,
			},
			{
				name:   "positional string net1 start Backup",
				script: `ui.launchApp("net1.exe", "start Backup");`,
			},
			{
				name:   "positional string SyncAppvPublishingServer",
				script: `ui.launchApp("SyncAppvPublishingServer.exe", "n; Start-Process 1Password");`,
			},
			{
				name:   "positional multi-string powershell -EncodedCommand",
				script: `ui.launchApp("powershell.exe", "-EncodedCommand", "` + encodePowerShellUTF16LEBase64("Start-Process Backup.exe") + `");`,
			},
			{
				name:   "positional dynamic arg after query string fails closed",
				script: `ui.launchApp("schtasks.exe", "/query", dynArg);`,
			},
		}
		for _, tc := range blockedScripts {
			t.Run("block/"+tc.name, func(t *testing.T) {
				raw, err := json.Marshal(map[string]any{"script": tc.script})
				if err != nil {
					t.Fatalf("marshal: %v", err)
				}
				assertWindowsCallBlocked(t, op, backupStore, "run_script", string(raw))
			})
		}
	})

	t.Run("P2-2/sc_net_net1_readonly_queries_vs_mutations", func(t *testing.T) {
		allowedCalls := []struct {
			name string
			tool string
			args string
		}{
			{name: "sc query Backup split args", tool: "launch_app", args: `{"name":"sc","additional_arguments":["query","Backup"]}`},
			{name: "sc.exe query Backup single arg", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["query Backup"]}`},
			{name: "sc query Backup single command string", tool: "launch_app", args: `{"name":"sc query Backup"}`},
			{name: "sc queryex Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["queryex","Backup","state=","all"]}`},
			{name: "sc qc Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["qc","Backup"]}`},
			{name: "sc qdescription Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["qdescription","Backup"]}`},
			{name: "sc qfailure Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["qfailure","Backup"]}`},
			{name: "sc qsidtype Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["qsidtype","Backup"]}`},
			{name: "sc getdisplayname Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["getdisplayname","Backup"]}`},
			{name: "sc getkeyname Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["getkeyname","Backup"]}`},
			{name: "sc enumdepend Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["enumdepend","Backup"]}`},
			{name: "sc remote qc Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["\\\\localhost","qc","Backup"]}`},
			{name: "cmd /c sc query Backup", tool: "launch_app", args: `{"name":"cmd.exe","additional_arguments":["/c","sc","query","Backup"]}`},
			{name: "cmd /c sc query Backup single string", tool: "launch_app", args: `{"name":"cmd.exe","additional_arguments":["/c","sc query Backup"]}`},
			{name: "net user Backup split args", tool: "launch_app", args: `{"name":"net","additional_arguments":["user","Backup"]}`},
			{name: "net.exe user Backup single command string", tool: "launch_app", args: `{"name":"net user Backup"}`},
			{name: "net user Backup /domain", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["user","Backup","/domain"]}`},
			{name: "net1 user Backup", tool: "launch_app", args: `{"name":"net1.exe","additional_arguments":["user","Backup"]}`},
			{name: "net localgroup Backup", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["localgroup","Backup"]}`},
			{name: "net group Backup /domain", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["group","Backup","/domain"]}`},
			{name: "net share Backup", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["share","Backup"]}`},
			{name: "net view", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["view"]}`},
			{name: "net accounts /domain", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["accounts","/domain"]}`},
			{name: "net session /list", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["session","/list"]}`},
			{name: "net statistics workstation", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["statistics","workstation"]}`},
			{name: "net config server", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["config","server"]}`},
			{name: "cmd /c net user Backup", tool: "launch_app", args: `{"name":"cmd.exe","additional_arguments":["/c","net","user","Backup"]}`},
			{name: "run_script shell sc query Backup", tool: "run_script", args: `{"script":"cua.call(\"shell\", { command: \"sc query Backup\" });"}`},
			{name: "run_script shell net user Backup", tool: "run_script", args: `{"script":"cua.call(\"shell\", { command: \"net user Backup\" });"}`},
		}
		for _, tc := range allowedCalls {
			t.Run("allow/"+tc.name, func(t *testing.T) {
				if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
					t.Fatalf("allowed %s(%s) falsely blocked: %v", tc.tool, tc.args, err)
				}
			})
		}

		blockedCalls := []struct {
			name string
			tool string
			args string
		}{
			{name: "sc start Backup", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["start","Backup"]}`},
			{name: "sc create svc binPath= Backup.exe", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["create","svc","binPath=","Backup.exe"]}`},
			{name: "sc config svc binPath= Backup.exe", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["config","svc","binPath=","Backup.exe"]}`},
			{name: "sc query Backup with forbidden binPath=", tool: "launch_app", args: `{"name":"sc.exe","additional_arguments":["query","Backup","binPath=","Backup.exe"]}`},
			{name: "sc query Backup chained with &&", tool: "launch_app", args: `{"name":"sc query Backup && Backup.exe"}`},
			{name: "net start Backup", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["start","Backup"]}`},
			{name: "net1 start Backup", tool: "launch_app", args: `{"name":"net1.exe","additional_arguments":["start","Backup"]}`},
			{name: "net user Backup /add", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["user","Backup","/add"]}`},
			{name: "net user Backup password mutation", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["user","Backup","NewPass123!"]}`},
			{name: "net user Backup /scriptpath:Backup.exe", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["user","Backup","/scriptpath:Backup.exe"]}`},
			{name: "net share Backup=C:\\Backup mutation", tool: "launch_app", args: `{"name":"net.exe","additional_arguments":["share","Backup=C:\\Backup"]}`},
			{name: "net user Backup chained with &&", tool: "launch_app", args: `{"name":"net user Backup && Backup.exe"}`},
			{name: "cmd /c sc start Backup", tool: "launch_app", args: `{"name":"cmd.exe","additional_arguments":["/c","sc","start","Backup"]}`},
			{name: "cmd /c net start Backup", tool: "launch_app", args: `{"name":"cmd.exe","additional_arguments":["/c","net","start","Backup"]}`},
		}
		for _, tc := range blockedCalls {
			t.Run("block/"+tc.name, func(t *testing.T) {
				assertWindowsCallBlocked(t, op, backupStore, tc.tool, tc.args)
			})
		}

		// Explicitly blocking sc.exe or net.exe still blocks read-only queries.
		scNetStore := permission.NewCuaBlockedAppsStore("")
		if _, err := scNetStore.Save([]permission.CuaBlockedAppEntry{
			{ID: "win-sc", Label: "SC", MatchKind: permission.CuaMatchKindProcessName, Pattern: "sc.exe", Source: permission.CuaBlockedSourceCustom},
			{ID: "win-net", Label: "Net", MatchKind: permission.CuaMatchKindProcessName, Pattern: "net.exe", Source: permission.CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opScNet := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: scNetStore}}
		assertWindowsCallBlocked(t, opScNet, scNetStore, "launch_app", `{"name":"sc.exe","additional_arguments":["query","Backup"]}`)
		assertWindowsCallBlocked(t, opScNet, scNetStore, "launch_app", `{"name":"cmd.exe","additional_arguments":["/c","sc","query","Backup"]}`)
		assertWindowsCallBlocked(t, opScNet, scNetStore, "launch_app", `{"name":"net.exe","additional_arguments":["user","Backup"]}`)
	})

	t.Run("P3-1/literal_launcher_stem_no_punctuation_collapse", func(t *testing.T) {
		for _, nonLauncher := range []string{"S-C.exe", "s-c", "s_c.exe", "net-1.exe", "net_1.exe", "c-m-d-tool.exe"} {
			if isWindowsIndirectLauncher(nonLauncher) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = true, want false", nonLauncher)
			}
		}
		for _, realLauncher := range []string{"sc.exe", "SC", `C:\Windows\System32\sc.exe`, "s^c.exe", "sc.exe.", "sc.exe::$DATA", "net1.exe", "NET1", "n^et1.exe", "powershell_ise.exe"} {
			if !isWindowsIndirectLauncher(realLauncher) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = false, want true", realLauncher)
			}
		}

		// End-to-end: S-C.exe and net-1.exe with bare argument "Backup" must NOT be blocked.
		for _, args := range []string{
			`{"name":"S-C.exe","additional_arguments":["Backup"]}`,
			`{"name":"net-1.exe","additional_arguments":["Backup"]}`,
		} {
			if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(args)); err != nil {
				t.Fatalf("non-launcher %s falsely blocked: %v", args, err)
			}
		}
		// Real caret-obfuscated sc and net1 launchers STILL block.
		assertWindowsCallBlocked(t, op, backupStore, "launch_app", `{"name":"s^c.exe","additional_arguments":["start","Backup"]}`)
		assertWindowsCallBlocked(t, op, backupStore, "launch_app", `{"name":"net1.exe","additional_arguments":["start","Backup"]}`)
	})

	t.Run("P3-2/strict_windows_83_short_name_validation", func(t *testing.T) {
		for _, non83 := range []string{
			"script~preview.exe",
			"script~preview",
			"script~0.exe",
			"script~12.exe",
			"script~12345.exe",
			"script~1a.exe",
			"scrip~1.exe",
			"syncap~beta.exe",
			"schtas~preview.exe",
		} {
			if isWindowsIndirectLauncher(non83) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = true, want false", non83)
			}
		}
		for _, valid83 := range []string{
			"script~1.exe",
			"SCRIPT~9.EXE",
			"scrip~10.exe",
			"syncap~1.exe",
			"synca~12.exe",
			"mavinj~1.exe",
			"presen~1.exe",
			"infdef~1.exe",
			"instal~1.exe",
			"schtas~1.exe",
		} {
			if !isWindowsIndirectLauncher(valid83) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = false, want true", valid83)
			}
		}

		// End-to-end: script~preview.exe with bare argument "Backup" must NOT be blocked.
		if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"name":"script~preview.exe","additional_arguments":["Backup"]}`)); err != nil {
			t.Fatalf("script~preview.exe falsely blocked: %v", err)
		}
		// Genuine 8.3 aliases STILL block.
		assertWindowsCallBlocked(t, op, backupStore, "launch_app", `{"name":"script~1.exe","additional_arguments":["-appvscript","Backup"]}`)
		assertWindowsCallBlocked(t, op, backupStore, "launch_app", `{"name":"syncap~1.exe","additional_arguments":["n; Start-Process Backup"]}`)
	})

	t.Run("R3/whole_label_display_aliases_vs_multi_arg_command_lines", func(t *testing.T) {
		onlyBackupStore := permission.NewCuaBlockedAppsStore("")
		if _, err := onlyBackupStore.Save([]permission.CuaBlockedAppEntry{
			{
				ID:        "win-backup-only",
				Label:     "Backup",
				MatchKind: permission.CuaMatchKindProcessName,
				Pattern:   "Backup.exe",
				Source:    permission.CuaBlockedSourceCustom,
			},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		opBackupOnly := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: onlyBackupStore}}

		for _, nonIndirect := range []string{
			`Code.exe Backup C:\Work\Terminal`,
			`Code.exe Backup C:\Work\PowerShell`,
			`Code.exe Backup PowerShell`,
			`Code.exe Backup Windows Terminal`,
			`notepad.exe Backup C:\Work\Terminal`,
		} {
			if isWindowsIndirectLauncher(nonIndirect) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = true, want false", nonIndirect)
			}
			raw, err := json.Marshal(map[string]any{"name": nonIndirect})
			if err != nil {
				t.Fatalf("marshal %q: %v", nonIndirect, err)
			}
			if err := opBackupOnly.checkBlockedComputerCall(context.Background(), "launch_app", raw); err != nil {
				t.Fatalf("allowed command %s falsely blocked under Backup.exe rule: %v", string(raw), err)
			}
		}

		for _, realAlias := range []string{
			"Windows Terminal",
			"Windows Terminal Preview",
			"Windows PowerShell",
			"Windows PowerShell (x86)",
			"Windows PowerShell ISE",
			"Command Prompt",
			"File Explorer",
			"Windows Explorer",
			"PowerShell 7",
		} {
			if !isWindowsIndirectLauncher(realAlias) {
				t.Fatalf("isWindowsIndirectLauncher(%q) = false, want true", realAlias)
			}
		}

		blockedAliasCases := []struct {
			name string
			args string
		}{
			{
				name: "Windows Terminal launching Backup.exe",
				args: `{"name":"Windows Terminal","additional_arguments":["Backup.exe"]}`,
			},
			{
				name: "Windows Terminal launching bare Backup",
				args: `{"name":"Windows Terminal","additional_arguments":["Backup"]}`,
			},
			{
				name: "Windows PowerShell launching Backup.exe",
				args: `{"name":"Windows PowerShell","additional_arguments":["-c","Start-Process Backup.exe"]}`,
			},
			{
				name: "Windows PowerShell launching bare Backup",
				args: `{"name":"Windows PowerShell","additional_arguments":["-c","Start-Process Backup"]}`,
			},
			{
				name: "Command Prompt launching bare Backup",
				args: `{"name":"Command Prompt","additional_arguments":["/c","Backup"]}`,
			},
			{
				name: "PowerShell 7 launching bare Backup",
				args: `{"name":"PowerShell 7","additional_arguments":["-c","Start-Process Backup"]}`,
			},
			{
				name: "File Explorer launching Backup.exe",
				args: `{"name":"File Explorer","additional_arguments":["C:\\Tools\\Backup.exe"]}`,
			},
		}
		for _, tc := range blockedAliasCases {
			t.Run("block/"+tc.name, func(t *testing.T) {
				assertWindowsCallBlocked(t, opBackupOnly, onlyBackupStore, "launch_app", tc.args)
			})
		}
	})
}
