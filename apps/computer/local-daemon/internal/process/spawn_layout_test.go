package process

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

const processPackageImport = "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"

// approvedProcessSpawnFuncs are the internal/process helpers that prepare
// platform process attributes and Windows script launchers before execution.
var approvedProcessSpawnFuncs = map[string]bool{
	"Prepare":           true,
	"PrepareForeground": true,
	"Start":             true,
	"StartDirectChild":  true,
	"Run":               true,
	"RunWindowed":       true,
	"RunDirectChild":    true,
	"CombinedOutput":    true,
}

type spawnAllowEntry struct {
	count  int
	reason string
}

// frozenSpawnAllowlist records every reviewed exec.Command / exec.CommandContext
// call site under cmd/ and internal/ that intentionally does not call a
// process.Prepare* / process.Start* / process.Run* helper in the same function.
// Keys are "<relative-file>#<enclosing-func-or-var>". Counts are exact so new
// raw spawns fail immediately and retired entries cannot go stale.
var frozenSpawnAllowlist = map[string]spawnAllowEntry{
	// internal/process implementation internals.
	"internal/process/exec_isolated_windows.go#BuildIsolatedExecCommand":  {count: 1, reason: "Windows sandboxed exec helper constructs isolated command directly"},
	"internal/process/managed_service_unix.go#startManagedProcess":        {count: 1, reason: "Unix managed service sets Setpgid directly"},
	"internal/process/managed_service_unix.go#inspectManagedProcess":      {count: 1, reason: "macOS /bin/ps process identity probe"},
	"internal/process/managed_service_windows.go#startManagedProcess":     {count: 1, reason: "Windows detached service supervisor configures HideWindow and DETACHED_PROCESS directly"},
	"internal/process/managed_service_windows.go#SuperviseManagedService": {count: 1, reason: "Windows service supervisor calls prepareScriptLauncher and owns a persistent named Job Object"},
	"internal/process/sandbox/sandbox_darwin.go#probeDarwinSeatbelt":      {count: 1, reason: "macOS sandbox-exec capability probe"},
	"internal/process/sandbox/sandbox_darwin.go#WrapCommand":              {count: 1, reason: "macOS sandbox-exec command wrapper"},
	"internal/process/sandbox/sandbox_linux.go#probeBwrapBinary":          {count: 1, reason: "Linux bwrap capability probe"},
	"internal/process/sandbox/sandbox_linux.go#WrapCommand":               {count: 1, reason: "Linux bwrap command wrapper"},

	// Shared command builders whose callers apply process.Prepare* / process.Start* / process.Run*.
	"internal/localmodels/tool.go#commandArgs":             {count: 1, reason: "Command factory; all callers apply process.Prepare or process.StartDirectChild after env customization"},
	"internal/linger/localtools/client.go#startClientWith": {count: 1, reason: "Executes command via caller-supplied process.Run or process.RunDirectChild"},

	// Standalone thin launchers, service installers, telemetry, worktree git, and detached starters.
	"cmd/linger-computer-launcher/main.go#runWithIO":              {count: 1, reason: "Foreground CLI proxy launcher inheriting caller stdio"},
	"cmd/linger-pi-launcher/main.go#run":                          {count: 1, reason: "Windows launcher runs bundled Node via winprocess.RunInKillOnCloseJob"},
	"cmd/linger-teamhub-launcher/main.go#run":                     {count: 1, reason: "Windows launcher runs TeamHub CLI via winprocess.RunInKillOnCloseJob"},
	"internal/computercli/launcher.go#startDetachedDaemon":        {count: 1, reason: "Command builder passed to startDetached (Setsid / DETACHED_PROCESS + HideWindow)"},
	"internal/computercli/setup.go#openBrowser":                   {count: 3, reason: "Opens visible user web browser via open / xdg-open / rundll32.exe"},
	"internal/linger/herdr/client.go#Version":                     {count: 1, reason: "Bounded herdr CLI version probe"},
	"internal/linger/herdrcore/client.go#startConnectStdio":       {count: 1, reason: "Herdr-Core stdio transport child process (calls hideSubprocessWindow)"},
	"internal/linger/herdrcore/locate.go#Version":                 {count: 1, reason: "Bounded herdr-core CLI version probe (calls hideSubprocessWindow)"},
	"internal/linger/herdrcore/locate.go#ProbeStatus":             {count: 1, reason: "Bounded herdr-core status probe (calls hideSubprocessWindow)"},
	"internal/platform/winupdate/apply_windows.go#launchDetached": {count: 1, reason: "Relaunches visible GUI Linger.exe detached after Windows update"},
	"internal/selfupdate/stager.go#runInstaller":                  {count: 1, reason: "Unix bash installer uses custom SIGINT group handling (interruptInstallerGroup) for rollback trap"},
	"internal/selfupdate/windows_stager.go#command":               {count: 1, reason: "Command builder passed to startInstaller (HideWindow + CREATE_NO_WINDOW + breakaway)"},
	"internal/serviceinstall/service.go#Run":                      {count: 1, reason: "OS service registration command runner"},
	"internal/telemetry/host_common.go#runCommandBounded":         {count: 1, reason: "Bounded host telemetry probe runner"},
	"internal/worktree/git.go#runGit":                             {count: 1, reason: "Bounded worktree git command runner (calls hideSubprocessWindow)"},
	"internal/worktree/git.go#runGitDiffBounded":                  {count: 1, reason: "Bounded worktree git diff runner (calls hideSubprocessWindow)"},
	"internal/worktree/git.go#defaultDetectPRCtx":                 {count: 1, reason: "Bounded gh PR detection probe (calls hideSubprocessWindow)"},

	// Visible GUI browser launchers that must not hide windows or bind to a kill-on-close Job.
	"internal/linger/localtools/agent_browser_win.go#windowsAgentBrowserLaunch": {count: 1, reason: "Launches visible Windows GUI browser detached"},
	"internal/linger/localtools/agent_browser_x11.go#linuxAgentBrowserLaunch":   {count: 1, reason: "Launches visible Linux X11 GUI browser detached"},
	"internal/linger/localtools/browser_pairing.go#launchChromeURL":             {count: 1, reason: "Opens pairing URL in visible Chrome"},

	// POSIX-only / macOS-only OS utility probes and native helpers.
	"internal/googleoauth/keychain_darwin.go#readKeychain":                           {count: 1, reason: "macOS-only security keychain lookup"},
	"internal/googleoauth/keychain_darwin.go#writeKeychain":                          {count: 1, reason: "macOS-only security keychain write"},
	"internal/googleoauth/keychain_darwin.go#DeleteKey":                              {count: 1, reason: "macOS-only security keychain delete"},
	"internal/localmodels/unified_memory_darwin.go#runLocalHostProbe":                {count: 1, reason: "macOS-only sysctl unified memory probe"},
	"internal/workspace/claude_keychain_darwin.go#runClaudeKeychain":                 {count: 1, reason: "macOS-only security keychain lookup"},
	"internal/linger/control/process_table_unix.go#readProcessTable":                 {count: 1, reason: "POSIX-only /bin/ps process table scan"},
	"internal/linger/localtools/desktop_session_darwin.go#screenLocked":              {count: 1, reason: "macOS-only /usr/sbin/ioreg console lock check"},
	"internal/linger/localtools/window_share_darwin.go#startLocked":                  {count: 1, reason: "macOS-only LingerWindowShare helper daemon"},
	"internal/linger/localtools/cua_mac_query_darwin.go#startMacCGQueryProcess":      {count: 1, reason: "macOS-only CoreGraphics query helper daemon"},
	"internal/linger/localtools/agent_browser.go#launchAgentSafari":                  {count: 3, reason: "macOS-only /usr/bin/open for Safari"},
	"internal/linger/localtools/agent_browser.go#everydayChromePID":                  {count: 2, reason: "macOS-only /bin/ps Chrome discovery"},
	"internal/linger/localtools/agent_browser_x11.go#inspectLinuxEverydayBrowserPID": {count: 1, reason: "Linux-only ps browser discovery"},
	"internal/linger/localtools/agent_browser_x11.go#inspectLinuxBrowserWindows":     {count: 2, reason: "Linux-only wmctrl / xdotool window probe"},
	"internal/linger/localtools/agent_chrome.go#agentChromeOpen":                     {count: 1, reason: "macOS-only /usr/bin/open for Chrome"},
	"internal/linger/localtools/agent_chrome.go#agentChromePID":                      {count: 1, reason: "macOS-only /bin/ps Chrome profile lookup"},
	"internal/linger/localtools/computer_permission.go#openURL":                      {count: 1, reason: "macOS-only /usr/bin/open for System Settings"},
	"internal/linger/localtools/cua.go#frontmostPID":                                 {count: 1, reason: "macOS-only /usr/bin/lsappinfo probe"},
	"internal/linger/localtools/cua.go#lsappPID":                                     {count: 3, reason: "macOS-only /usr/bin/lsappinfo lookup"},
	"internal/linger/localtools/cua.go#setClipboard":                                 {count: 2, reason: "macOS-only /usr/bin/osascript pasteboard helper"},
	"internal/linger/localtools/cua.go#runMacOpen":                                   {count: 1, reason: "macOS-only /usr/bin/open launcher"},
	"internal/linger/localtools/cua_app_target.go#lookupPIDStart":                    {count: 1, reason: "macOS-only /bin/ps start time lookup"},
	"internal/linger/localtools/cua_app_target.go#lookupPIDAppInfo":                  {count: 1, reason: "macOS-only /usr/bin/lsappinfo bundle lookup"},
	"internal/linger/localtools/cua_app_target.go#lookupBundleInstances":             {count: 2, reason: "macOS-only /usr/bin/lsappinfo bundle instance lookup"},
	"internal/linger/localtools/cua_app_target.go#lookupPIDCommandArgs":              {count: 1, reason: "macOS-only /bin/ps argv lookup"},
	"internal/linger/localtools/cua_mac_apps.go#runBoundedCommandOutput":             {count: 1, reason: "macOS-only bounded osascript/mdls helper"},
	"internal/linger/localtools/cua_mac_apps.go#activateAppPIDOSAScript":             {count: 1, reason: "macOS-only /usr/bin/osascript app activation"},
	"internal/linger/localtools/cua_mac_apps.go#reopenMacApp":                        {count: 1, reason: "macOS-only /usr/bin/open app reopen"},
	"internal/linger/localtools/cua_service.go#ensureCuaService":                     {count: 1, reason: "macOS-only /usr/bin/open for CuaDriver.app"},
	"internal/linger/localtools/cua_service.go#RequestCuaPermissions":                {count: 1, reason: "macOS-only cua-driver permissions grant"},
	"internal/linger/localtools/focus.go#processCommand":                             {count: 1, reason: "macOS-only /bin/ps executable lookup"},
	"internal/runtimesetup/oauth_flows.go#startAntigravityPTYOAuth":                  {count: 1, reason: "Unix-only interactive PTY OAuth flow uses Setsid/Setctty via startPTYCommand"},
}

type spawnLayoutSummary struct {
	filesScanned     int
	preparedCalls    int
	allowlistedCalls int
}

type rawSpawnSite struct {
	file   string
	line   int
	symbol string
	callee string
}

func checkSpawnLayout(root fs.FS, allowlist map[string]spawnAllowEntry) (spawnLayoutSummary, []string, error) {
	var summary spawnLayoutSummary
	var rawSites []rawSpawnSite

	err := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if name == "." || name == "cmd" || name == "internal" ||
				strings.HasPrefix(name, "cmd/") || strings.HasPrefix(name, "internal/") {
				return nil
			}
			return fs.SkipDir
		}
		if !strings.HasPrefix(name, "cmd/") && !strings.HasPrefix(name, "internal/") {
			return nil
		}
		if path.Ext(name) != ".go" || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			return err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return fmt.Errorf("parse %s: %w", name, err)
		}
		summary.filesScanned++

		execAliases := importAliases(file, "os/exec")
		if len(execAliases) == 0 {
			return nil
		}
		processAliases := importAliases(file, processPackageImport)
		inProcessPkg := file.Name != nil && file.Name.Name == "process"

		for _, decl := range file.Decls {
			switch d := decl.(type) {
			case *ast.FuncDecl:
				if d.Body == nil {
					continue
				}
				prepared, raw := inspectSpawnScope(fset, name, d.Name.Name, d.Body, execAliases, processAliases, inProcessPkg)
				summary.preparedCalls += prepared
				rawSites = append(rawSites, raw...)
			case *ast.GenDecl:
				if d.Tok != token.VAR {
					continue
				}
				for _, spec := range d.Specs {
					vs, ok := spec.(*ast.ValueSpec)
					if !ok {
						continue
					}
					for i, val := range vs.Values {
						sym := "<var>"
						if i < len(vs.Names) {
							sym = vs.Names[i].Name
						}
						prepared, raw := inspectSpawnScope(fset, name, sym, val, execAliases, processAliases, inProcessPkg)
						summary.preparedCalls += prepared
						rawSites = append(rawSites, raw...)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return summary, nil, err
	}

	var violations []string
	observed := make(map[string]int)
	for _, site := range rawSites {
		key := site.file + "#" + site.symbol
		entry, ok := allowlist[key]
		if !ok {
			violations = append(violations, fmt.Sprintf(
				"%s:%d: %s calls %s without process.Prepare, process.PrepareForeground, or process.Start/Run",
				site.file, site.line, site.symbol, site.callee,
			))
			continue
		}
		observed[key]++
		if observed[key] > entry.count {
			violations = append(violations, fmt.Sprintf(
				"%s:%d: %s exceeds frozen allowlist count %d for %s (%s)",
				site.file, site.line, site.symbol, entry.count, site.callee, entry.reason,
			))
			continue
		}
		summary.allowlistedCalls++
	}

	allowKeys := make([]string, 0, len(allowlist))
	for k := range allowlist {
		allowKeys = append(allowKeys, k)
	}
	sort.Strings(allowKeys)
	for _, key := range allowKeys {
		entry := allowlist[key]
		if observed[key] < entry.count {
			violations = append(violations, fmt.Sprintf(
				"stale spawn allowlist entry %s: expected %d raw exec.Command call(s), found %d",
				key, entry.count, observed[key],
			))
		}
	}

	return summary, violations, nil
}

func importAliases(file *ast.File, targetPath string) map[string]bool {
	aliases := map[string]bool{}
	for _, imp := range file.Imports {
		importPath, err := strconv.Unquote(imp.Path.Value)
		if err != nil || importPath != targetPath {
			continue
		}
		if imp.Name != nil {
			if imp.Name.Name != "_" && imp.Name.Name != "." {
				aliases[imp.Name.Name] = true
			}
			continue
		}
		aliases[path.Base(importPath)] = true
	}
	return aliases
}

func isExecCommandCall(call *ast.CallExpr, execAliases map[string]bool) (string, bool) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return "", false
	}
	pkg, ok := sel.X.(*ast.Ident)
	if !ok || !execAliases[pkg.Name] {
		return "", false
	}
	if sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext" {
		return pkg.Name + "." + sel.Sel.Name, true
	}
	return "", false
}

func isApprovedProcessCall(call *ast.CallExpr, processAliases map[string]bool, inProcessPkg bool) bool {
	switch fn := call.Fun.(type) {
	case *ast.SelectorExpr:
		pkg, ok := fn.X.(*ast.Ident)
		return ok && processAliases[pkg.Name] && approvedProcessSpawnFuncs[fn.Sel.Name]
	case *ast.Ident:
		return inProcessPkg && approvedProcessSpawnFuncs[fn.Name]
	}
	return false
}

// inspectSpawnScope finds every exec.Command / exec.CommandContext call in node
// and checks whether it is passed directly to an approved process helper or
// assigned to a variable that is passed to one in the same scope.
func inspectSpawnScope(
	fset *token.FileSet,
	fileName, symbol string,
	scope ast.Node,
	execAliases, processAliases map[string]bool,
	inProcessPkg bool,
) (int, []rawSpawnSite) {
	directPrepared := map[*ast.CallExpr]bool{}
	preparedVars := map[string]bool{}
	assignedVar := map[*ast.CallExpr]string{}

	ast.Inspect(scope, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.CallExpr:
			if isApprovedProcessCall(node, processAliases, inProcessPkg) {
				for _, arg := range node.Args {
					switch a := arg.(type) {
					case *ast.CallExpr:
						directPrepared[a] = true
					case *ast.Ident:
						preparedVars[a.Name] = true
					}
				}
			}
		case *ast.AssignStmt:
			for i, rhs := range node.Rhs {
				call, ok := rhs.(*ast.CallExpr)
				if !ok || i >= len(node.Lhs) {
					continue
				}
				if lhs, ok := node.Lhs[i].(*ast.Ident); ok && lhs.Name != "_" {
					assignedVar[call] = lhs.Name
				}
			}
		case *ast.ValueSpec:
			for i, rhs := range node.Values {
				call, ok := rhs.(*ast.CallExpr)
				if !ok || i >= len(node.Names) {
					continue
				}
				if node.Names[i].Name != "_" {
					assignedVar[call] = node.Names[i].Name
				}
			}
		}
		return true
	})

	var prepared int
	var raw []rawSpawnSite
	ast.Inspect(scope, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		callee, ok := isExecCommandCall(call, execAliases)
		if !ok {
			return true
		}
		if directPrepared[call] {
			prepared++
			return true
		}
		if varName, ok := assignedVar[call]; ok && preparedVars[varName] {
			prepared++
			return true
		}
		raw = append(raw, rawSpawnSite{
			file:   fileName,
			line:   fset.Position(call.Pos()).Line,
			symbol: symbol,
			callee: callee,
		})
		return true
	})
	return prepared, raw
}

func TestSpawnLayoutRealTree(t *testing.T) {
	summary, violations, err := checkSpawnLayout(os.DirFS("../.."), frozenSpawnAllowlist)
	if err != nil {
		t.Fatal(err)
	}
	if summary.filesScanned == 0 || summary.preparedCalls == 0 {
		t.Fatalf("spawn layout scan found insufficient coverage: %+v", summary)
	}
	if len(violations) > 0 {
		t.Fatalf("spawn layout violations:\n%s", strings.Join(violations, "\n"))
	}
}

func TestSpawnLayoutRules(t *testing.T) {
	cases := []struct {
		name      string
		files     fstest.MapFS
		allowlist map[string]spawnAllowEntry
		want      string
	}{
		{
			name: "process.Prepare passes",
			files: fstest.MapFS{
				"internal/sample/ok.go": {Data: []byte(`package sample

import (
	"os/exec"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func run() error {
	cmd := exec.Command("tool", "--flag")
	process.Prepare(cmd)
	return cmd.Run()
}
`)},
			},
		},
		{
			name: "process.PrepareForeground and process.Start and process.CombinedOutput pass",
			files: fstest.MapFS{
				"internal/sample/ok.go": {Data: []byte(`package sample

import (
	"context"
	"os/exec"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func runAll(ctx context.Context) error {
	fg := exec.Command("tool")
	process.PrepareForeground(fg)
	bg := exec.CommandContext(ctx, "worker")
	_ = process.Start(bg)
	_, err := process.CombinedOutput(ctx, exec.Command("helper"), time.Second)
	return err
}
`)},
			},
		},
		{
			name: "raw exec.Command without process.Prepare fails",
			files: fstest.MapFS{
				"internal/sample/bad.go": {Data: []byte(`package sample

import "os/exec"

func run() error {
	cmd := exec.Command("tool", "--flag")
	return cmd.Run()
}
`)},
			},
			want: "internal/sample/bad.go:6: run calls exec.Command without process.Prepare",
		},
		{
			name: "chained raw exec.CommandContext without process.Prepare fails",
			files: fstest.MapFS{
				"cmd/sample/bad.go": {Data: []byte(`package main

import (
	"context"
	"os/exec"
)

func probe(ctx context.Context) ([]byte, error) {
	return exec.CommandContext(ctx, "node", "--version").Output()
}
`)},
			},
			want: "cmd/sample/bad.go:9: probe calls exec.CommandContext without process.Prepare",
		},
		{
			name: "unprepared second command in function with another prepared command fails",
			files: fstest.MapFS{
				"internal/sample/mixed.go": {Data: []byte(`package sample

import (
	"os/exec"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func run() error {
	good := exec.Command("good")
	process.Prepare(good)
	_ = good.Run()

	bad := exec.Command("bad")
	return bad.Run()
}
`)},
			},
			want: "internal/sample/mixed.go:14: run calls exec.Command without process.Prepare",
		},
		{
			name: "aliased os/exec import without process.Prepare fails",
			files: fstest.MapFS{
				"internal/sample/alias.go": {Data: []byte(`package sample

import osexec "os/exec"

func run() error {
	return osexec.Command("tool").Run()
}
`)},
			},
			want: "internal/sample/alias.go:6: run calls osexec.Command without process.Prepare",
		},
		{
			name: "test files are ignored",
			files: fstest.MapFS{
				"internal/sample/sample_test.go": {Data: []byte(`package sample

import "os/exec"

func helper() error {
	return exec.Command("tool").Run()
}
`)},
			},
		},
		{
			name: "allowlisted call exceeds frozen count fails",
			files: fstest.MapFS{
				"internal/sample/allowed.go": {Data: []byte(`package sample

import "os/exec"

func run() {
	_ = exec.Command("first").Run()
	_ = exec.Command("second").Run()
}
`)},
			},
			allowlist: map[string]spawnAllowEntry{
				"internal/sample/allowed.go#run": {count: 1, reason: "test"},
			},
			want: "internal/sample/allowed.go:7: run exceeds frozen allowlist count 1",
		},
		{
			name: "stale allowlist entry fails",
			files: fstest.MapFS{
				"internal/sample/clean.go": {Data: []byte("package sample\n")},
			},
			allowlist: map[string]spawnAllowEntry{
				"internal/sample/clean.go#gone": {count: 1, reason: "retired"},
			},
			want: "stale spawn allowlist entry internal/sample/clean.go#gone",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			allow := tc.allowlist
			if allow == nil {
				allow = map[string]spawnAllowEntry{}
			}
			_, violations, err := checkSpawnLayout(tc.files, allow)
			if err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				if len(violations) > 0 {
					t.Fatalf("expected no violations, got:\n%s", strings.Join(violations, "\n"))
				}
				return
			}
			for _, v := range violations {
				if strings.Contains(v, tc.want) {
					return
				}
			}
			t.Fatalf("no violation contains %q; got:\n%s", tc.want, strings.Join(violations, "\n"))
		})
	}
}
