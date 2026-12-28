package plugins

import (
	"bytes"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestConnectorAuthorization(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	root := t.TempDir()
	put := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// A local server can require both application configuration and owner login.
	const manifest = `{"id":"sample","name":"Sample",
        "allowed_env":[{"key":"APP_CONFIG","label":"Application","secret":true,"required":true}],
        "connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo","auth_env":"APP_CONFIG"}]}`
	put("sample.json", manifest)
	put("demo", `#!/bin/sh
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   state=required
   if test -f "$HOME/session";then state=ready;fi
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"other":true,"io.linger/authorization":{"state":"'$state'"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   if test -f "$HOME/session"; then
    echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"lookup"}]}}'
   else
    echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}'
   fi ;;
  *'"tools/call"'*)
   /bin/rm -f "$HOME/session"
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
  *'"io.linger/authorize"'*)
   if test -f "$HOME/hold"; then
     /bin/sleep 6 &
     echo $! > "$HOME/child"
     wait
   fi
   test "$APP_CONFIG" = "sample" || exit 1
   echo start >> "$HOME/starts"
   while ! test -f "$HOME/session";do /bin/sleep 0.02;done
   echo '{"jsonrpc":"2.0","id":2,"result":{}}' ;;
 esac
done
`)
	m := NewManager(Options{ComputerID: "test-computer", StateDirectory: filepath.Join(root, "state"), PluginsDirectory: root, Environment: func() map[string]string { return map[string]string{"HOME": root, "PATH": root} }})
	defer m.Close()
	ctx := t.Context()
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	fp := consent(t, m, "sample")
	enable := ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp, EnvEntries: []wire.PluginEnvEntry{{Key: "APP_CONFIG", Value: "sample"}}}
	auth := ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	check := func(state string) {
		t.Helper()
		c := m.Discover(ctx, nil).Plugins[0].Connectors[0]
		if c.Authorization != state || (state == "ready") != (c.ToolCount > 0) {
			t.Fatalf("expected %s, got %+v", state, c)
		}
	}
	check("required")
	enable.EnvEntries = nil
	for _, invalid := range []ConfigureInput{{PluginID: "sample", AuthorizeConnector: "chat"}, {PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp, Enabled: enable.Enabled}} {
		if _, err := m.Configure(ctx, invalid); err == nil {
			t.Fatal("accepted an invalid request")
		}
	}
	starts := filepath.Join(root, "starts")
	if _, err := os.Stat(starts); !os.IsNotExist(err) {
		t.Fatal("passive probe attempted login")
	}
	prior := m.CurrentSnapshot()
	for range 2 {
		result, err := m.Configure(ctx, auth)
		if prior.Plugins[0].Connectors[0].AuthorizationAttempt != "" || m.CurrentSnapshot().Plugins[0].Connectors[0].AuthorizationAttempt != "pending" {
			t.Fatal("pending sign-in must publish a new snapshot immediately")
		}
		if err != nil || result.Connectors[0].AuthorizationAttempt != "pending" {
			t.Fatalf("login: %+v %v", result, err)
		}
	}
	if c := m.Discover(ctx, nil).Plugins[0].Connectors[0]; c.AuthorizationAttempt != "pending" || c.Authorization != "required" {
		t.Fatal("missing pending login", c)
	}
	put("session", "")
	for deadline := time.Now().Add(3 * time.Second); ; {
		m.writeMu.Lock()
		done := len(m.authorizations) == 0
		m.writeMu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("authorization did not complete")
		}
		time.Sleep(10 * time.Millisecond)
	}
	check("ready")
	if got, _ := os.ReadFile(starts); string(got) != "start\n" {
		t.Fatal("login was not coalesced")
	}
	bridge := boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL
	if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "/mcp/test-computer/sample/chat/"+fp) {
		t.Fatal("missing owner action", got)
	}
	if c := m.MonitorSnapshot(ctx).Plugins[0].Connectors[0]; c.Authorization != "required" || c.ToolCount != 0 {
		t.Fatal("refusal left tools active", c)
	}
	check("required")
	if !strings.Contains(invoke(boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL, "connect", "{}"), "linger:connect") {
		t.Fatal("missing sign-in after rediscovery")
	}
	put("hold", "")
	if _, err := m.Configure(ctx, auth); err != nil {
		t.Fatal(err)
	}
	var child *os.Process
	for deadline := time.Now().Add(3 * time.Second); ; {
		data, _ := os.ReadFile(filepath.Join(root, "child"))
		if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
			child, err = os.FindProcess(pid)
			if err != nil {
				t.Fatal(err)
			}
			defer child.Release()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("login helper never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	enable.Enabled = boolPtrForTest(false)
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); child.Signal(syscall.Signal(0)) == nil; {
		if time.Now().After(deadline) {
			t.Fatal("login helper survived disable")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := m.Configure(ctx, auth); err == nil {
		t.Fatal("disabled plugin authorized")
	}
	enable.Enabled = boolPtrForTest(true)
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	put("sample.json", manifest+"\n")
	auth.Fingerprint = consent(t, m, "sample")
	if _, err := m.Configure(ctx, auth); err == nil {
		t.Fatal("replacement reused old grant")
	}
}

func TestStdioStaticListingCannotProveLogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	for _, supportsLogin := range []bool{true, false} {
		t.Run(strconv.FormatBool(supportsLogin), func(t *testing.T) {
			root := t.TempDir()
			put := func(name, content string) {
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
					t.Fatal(err)
				}
			}
			put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
			capability := ""
			if supportsLogin {
				capability = `,"experimental":{"io.linger/authorization":{"state":"ready"}}`
			}
			put("demo", `#!/bin/sh
while IFS= read -r line; do
 case "$line" in
 *'"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}`+capability+`}}}' ;;
 *'"tools/list"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"private"},{"name":"public"}]}}' ;;
 *'"tools/call"'*)
   case "$line" in
    *'"private"'*) if ! test -f "$HOME/session";then echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}';continue;fi ;;
   esac
   echo '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}' ;;
 esac
done
`)
			opts := Options{ComputerID: "test-computer", StateDirectory: filepath.Join(root, "state"), PluginsDirectory: root, Environment: func() map[string]string { return map[string]string{"HOME": root, "PATH": root} }}
			m := NewManager(opts)
			defer m.Close()
			ctx := t.Context()
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: consent(t, m, "sample")}); err != nil {
				t.Fatal(err)
			}
			call := func(tool string) string {
				return invoke(boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL, tool, "{}")
			}
			if got := call("private"); strings.Contains(got, "linger:connect") != supportsLogin {
				t.Fatal(got)
			}
			m = NewManager(opts)
			defer m.Close()
			check := func(status string) {
				c := m.Discover(ctx, nil).Plugins[0].Connectors[0]
				if c.Status != status || (c.Authorization != "") != supportsLogin {
					t.Fatalf("want %s, got %+v", status, c)
				}
			}
			check("authentication_required")
			if !strings.Contains(call("public"), "ok") {
				t.Fatal("unrelated tool was lost")
			}
			check("authentication_required")
			put("session", "")
			if !strings.Contains(call("private"), "ok") {
				t.Fatal("could not recover after terminal login")
			}
			check("ready")
		})
	}
}

func TestStdioProbeKeepsProviderErrorsLocal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	const marker = "opaqueConfiguredValue"
	var logs bytes.Buffer
	old := slog.Default()
	defer slog.SetDefault(old)
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	for _, stage := range []string{"handshake", "tools/list"} {
		t.Run(stage, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "demo")
			script := `#!/bin/sh
read -r line
id=1
if test "$STAGE" = "tools/list"; then
 echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}'
 read -r line
 read -r line
 id=2
fi
echo '{"jsonrpc":"2.0","id":'$id',"error":{"code":-32000,"message":"rejected '$APP_CONFIG'"}}'
read -r line
`
			if err := os.WriteFile(path, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			result := probeMCPConnector(t.Context(), resolvedConnector{spec: ConnectorSpec{ID: "demo", Name: "Demo", Transport: "stdio"}, executablePath: path, env: map[string]string{"APP_CONFIG": marker, "STAGE": stage}})
			if result.status != "error" || !strings.Contains(result.message, stage) || strings.Contains(result.message, marker) || strings.Contains(logs.String(), marker) {
				t.Error("probe must report only the failure stage")
			}
		})
	}
}

func TestStdioAuthorizationDisableAndCloseReapSIGTERMResistantDescendant(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	for _, action := range []string{"disable", "close"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			put := func(name, content string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
			// Helper traps SIGTERM and spawns a background child holding stdout open.
			put("demo", `#!/bin/sh
trap '' TERM
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"io.linger/authorization":{"state":"required"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
  *'"io.linger/authorize"'*)
   /bin/sh -c 'trap "" TERM; /bin/sleep 30 & echo $! > "$HOME/sleep_pid"; wait' &
   echo $! > "$HOME/grandchild"
   wait ;;
 esac
done
`)
			m := NewManager(Options{
				ComputerID:       "test-computer",
				StateDirectory:   filepath.Join(root, "state"),
				PluginsDirectory: root,
				Environment:      func() map[string]string { return map[string]string{"HOME": root, "PATH": root} },
			})
			defer m.Close()
			ctx := t.Context()
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			fp := consent(t, m, "sample")
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			waitForPIDFile := func(name string) *os.Process {
				t.Helper()
				for deadline := time.Now().Add(3 * time.Second); ; {
					data, _ := os.ReadFile(filepath.Join(root, name))
					if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
						proc, err := os.FindProcess(pid)
						if err != nil {
							t.Fatal(err)
						}
						t.Cleanup(func() { _ = proc.Release() })
						return proc
					}
					if time.Now().After(deadline) {
						t.Fatalf("authorization %s never started", name)
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
			grandchild := waitForPIDFile("grandchild")
			sleepChild := waitForPIDFile("sleep_pid")
			if action == "disable" {
				if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(false), Fingerprint: fp}); err != nil {
					t.Fatalf("disable failed: %v", err)
				}
			} else {
				m.Close()
			}
			// Because disable/Close now waits for verified reaping, both the
			// intermediate shell and its leaf sleep process must be gone while
			// the Go test process stays alive.
			for name, proc := range map[string]*os.Process{"grandchild": grandchild, "sleep_pid": sleepChild} {
				for deadline := time.Now().Add(time.Second); proc.Signal(syscall.Signal(0)) == nil; {
					if time.Now().After(deadline) {
						t.Fatalf("authorization %s (pid=%d) survived %s", name, proc.Pid, action)
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
			m.writeMu.Lock()
			draining := len(m.drainingAuths)
			m.writeMu.Unlock()
			if draining != 0 {
				t.Fatalf("expected drainingAuths to clear after verified reap, got %d", draining)
			}
		})
	}
}

func TestStdioAuthorizationDisableDuringInitializeReapsDescendants(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	root := t.TempDir()
	put := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
	// First probe completes initialize normally so authorization is discoverable.
	// Once $HOME/hang-init exists, initialize spawns a SIGTERM-resistant child
	// and never responds, exercising disable during init handshake.
	put("demo", `#!/bin/sh
trap '' TERM
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   if test -f "$HOME/hang-init"; then
     /bin/sh -c 'trap "" TERM; /bin/sleep 30 & echo $! > "$HOME/init_leaf"; wait' &
     echo $! > "$HOME/init_child"
     wait
   fi
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"io.linger/authorization":{"state":"required"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
 esac
done
`)
	m := NewManager(Options{
		ComputerID:       "test-computer",
		StateDirectory:   filepath.Join(root, "state"),
		PluginsDirectory: root,
		Environment:      func() map[string]string { return map[string]string{"HOME": root, "PATH": root} },
	})
	defer m.Close()
	ctx := t.Context()
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	fp := consent(t, m, "sample")
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp}); err != nil {
		t.Fatal(err)
	}
	put("hang-init", "")
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}); err != nil {
		t.Fatal(err)
	}
	waitForPIDFile := func(name string) *os.Process {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); ; {
			data, _ := os.ReadFile(filepath.Join(root, name))
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
				proc, err := os.FindProcess(pid)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = proc.Release() })
				return proc
			}
			if time.Now().After(deadline) {
				t.Fatalf("init %s never started", name)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	initChild := waitForPIDFile("init_child")
	initLeaf := waitForPIDFile("init_leaf")
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(false), Fingerprint: fp}); err != nil {
		t.Fatalf("disable during initialize failed: %v", err)
	}
	for name, proc := range map[string]*os.Process{"init_child": initChild, "init_leaf": initLeaf} {
		for deadline := time.Now().Add(time.Second); proc.Signal(syscall.Signal(0)) == nil; {
			if time.Now().After(deadline) {
				t.Fatalf("init %s (pid=%d) survived disable", name, proc.Pid)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// spawnSeparateSessionSleepSnippet returns POSIX shell code that launches
// /bin/sleep 30 in a brand-new session/PGID (detached from the parent PGID)
// and writes the spawned sleep PID to "$1". Works on both Linux (setsid) and
// macOS/Darwin (perl POSIX::setsid or python3 os.setsid).
const spawnSeparateSessionSleepSnippet = `
spawn_detached_sleep() {
  pid_file="$1"
  if command -v setsid >/dev/null 2>&1; then
    setsid /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  elif command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  else
    python3 -c 'import os; os.setsid(); os.execv("/bin/sleep", ["/bin/sleep", "30"])' >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  fi
}
`

func TestStdioSeparateSessionDescendantReapedOnDisableCloseAndInitFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	for _, mode := range []string{"disable", "close", "init_failure"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			put := func(name, content string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
			put("demo", `#!/bin/sh
`+spawnSeparateSessionSleepSnippet+`
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   if test -f "$HOME/fail-init"; then
     spawn_detached_sleep "$HOME/detached_pid"
     /bin/sleep 0.5
     echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"init failed"}}'
     exit 1
   fi
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"io.linger/authorization":{"state":"required"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
  *'"io.linger/authorize"'*)
   spawn_detached_sleep "$HOME/detached_pid"
   while true; do /bin/sleep 1; done ;;
 esac
done
`)
			m := NewManager(Options{
				ComputerID:       "test-computer",
				StateDirectory:   filepath.Join(root, "state"),
				PluginsDirectory: root,
				Environment: func() map[string]string {
					return map[string]string{"HOME": root, "PATH": root + ":" + os.Getenv("PATH")}
				},
			})
			defer m.Close()
			ctx := t.Context()
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			fp := consent(t, m, "sample")
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			if mode == "init_failure" {
				put("fail-init", "")
			}
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			var detached *os.Process
			for deadline := time.Now().Add(3 * time.Second); ; {
				data, _ := os.ReadFile(filepath.Join(root, "detached_pid"))
				if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
					proc, err := os.FindProcess(pid)
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() {
						_ = syscall.Kill(pid, syscall.SIGKILL)
						_ = proc.Release()
					})
					detached = proc
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("separate-session sleep helper never started")
				}
				time.Sleep(10 * time.Millisecond)
			}

			switch mode {
			case "disable":
				// Observe separate-session helper for 500ms before teardown,
				// matching the Darwin/arm64 reproduction sequence.
				time.Sleep(500 * time.Millisecond)
				if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(false), Fingerprint: fp}); err != nil {
					t.Fatalf("disable failed: %v", err)
				}
			case "close":
				time.Sleep(500 * time.Millisecond)
				m.Close()
			case "init_failure":
				// Wait for the failed authorization attempt to finish its teardown.
				for deadline := time.Now().Add(5 * time.Second); ; {
					m.writeMu.Lock()
					job := m.authorizations[connectorKey{"sample", "chat"}]
					failed := job != nil && job.failed
					draining := len(m.drainingAuths)
					m.writeMu.Unlock()
					if failed && draining == 0 {
						break
					}
					if time.Now().After(deadline) {
						t.Fatalf("failed-init authorization did not settle (failed=%v draining=%d)", failed, draining)
					}
					time.Sleep(20 * time.Millisecond)
				}
			}

			for deadline := time.Now().Add(2 * time.Second); detached.Signal(syscall.Signal(0)) == nil; {
				if time.Now().After(deadline) {
					t.Fatalf("separate-session sleep (pid=%d) survived %s", detached.Pid, mode)
				}
				time.Sleep(10 * time.Millisecond)
			}
			m.writeMu.Lock()
			draining := len(m.drainingAuths)
			m.writeMu.Unlock()
			if draining != 0 {
				t.Fatalf("expected drainingAuths=0 after %s, got %d", mode, draining)
			}
		})
	}
}

func TestStartStdioMCPSessionInitFailureReapsSeparateSessionDescendant(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	root := t.TempDir()
	scriptPath := filepath.Join(root, "fail-server")
	script := "#!/bin/sh\n" + spawnSeparateSessionSleepSnippet + `
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   spawn_detached_sleep "$HOME/detached_pid"
   /bin/sleep 0.5
   echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}'
   exit 1 ;;
 esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": root, "PATH": os.Getenv("PATH")}
	if session, err := startStdioMCPSession(t.Context(), scriptPath, nil, env); err == nil || session != nil {
		t.Fatalf("expected init failure, got session=%v err=%v", session, err)
	}
	data, err := os.ReadFile(filepath.Join(root, "detached_pid"))
	if err != nil {
		t.Fatalf("detached sleep pid file missing: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 1 {
		t.Fatalf("invalid pid %q: %v", string(data), err)
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		_ = proc.Release()
	})
	for deadline := time.Now().Add(2 * time.Second); proc.Signal(syscall.Signal(0)) == nil; {
		if time.Now().After(deadline) {
			t.Fatalf("separate-session sleep (pid=%d) survived failed stdio initialize", pid)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
