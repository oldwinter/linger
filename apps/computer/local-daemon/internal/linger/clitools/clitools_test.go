package clitools

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func executable(t *testing.T, dir, name, script string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
}
func testManager(t *testing.T, dir string) *Manager {
	t.Helper()
	m := New(t.Context(), Options{Path: func() string { return dir }})
	t.Cleanup(m.Close)
	return m
}
func TestCatalogAndRecipes(t *testing.T) {
	m := testManager(t, t.TempDir())
	var ids, featured, scripts []string
	for _, r := range catalog {
		ids = append(ids, r.id)
		if r.featured {
			featured = append(featured, r.id)
		}
		if r.brew != "" {
			cmd := r.mutation("install", "brew")
			if !slices.Equal(cmd.env, []string{"HOMEBREW_NO_AUTO_UPDATE=1", "HOMEBREW_NO_ENV_HINTS=1", "NONINTERACTIVE=1", "CI=1"}) || r.cask != slices.Contains(cmd.args, "--cask") {
				t.Fatal(r.id)
			}
		}
		if r.npm == "" {
			continue
		}
		cmd := r.mutation("upgrade", "npm")
		want := []string{"install", "-g", "--no-audit", "--no-fund"}
		if !r.allowLifecycleScripts {
			want = append(want, "--ignore-scripts")
		}
		if !slices.Equal(cmd.args, append(want, r.npm+"@latest")) || !slices.Equal(cmd.env, []string{"CI=1"}) {
			t.Fatalf("%s upgrade: %v %v", r.id, cmd.args, cmd.env)
		}
		if !slices.Contains(cmd.args, "--ignore-scripts") {
			scripts = append(scripts, r.npm)
		}
	}
	if strings.Join(ids, " ") != "gh linear glab obsidian opencli rg fd yq uv just rclone all-cli vercel wrangler railway netlify aws docker kubectl" ||
		strings.Join(featured, " ") != "gh linear obsidian opencli rg uv vercel" ||
		strings.Join(scripts, " ") != "@schpet/linear-cli @jackwener/opencli netlify-cli" {
		t.Fatal(ids, featured, scripts)
	}
	for _, id := range strings.Fields("claude codex antigravity gemini cursor opencode hermes dsh pi arbitrary --help gh;other") {
		if _, err := m.Start(Request{ToolID: id, Action: "install"}); !errors.Is(err, invalid) {
			t.Fatal(id, err)
		}
	}
	for _, req := range []Request{{ToolID: "gh", Action: "other"}, {ToolID: "gh", Action: "install", Installer: "npm"}} {
		if _, err := m.Start(req); !errors.Is(err, invalid) {
			t.Fatal(req, err)
		}
	}
}

func TestCredentialPresenceAndReachability(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", "")
	for _, tc := range []struct{ id, path, plain string }{
		{"gh", ".config/gh/hosts.yml", "github.com:\n  oauth_token: placeholder"},
		{"gh", ".config/gh/hosts.yml", "github.com:\n    oauth_token: placeholder"},
		{"linear", ".config/linear/credentials.toml", "access_token = \"placeholder\""},
		{"glab", ".config/glab-cli/config.yml", "  token: placeholder"},
	} {
		e := Entry{ID: tc.id, AuthState: "logged_in"}
		if reachability(&e, false, "darwin") != "not_installed" {
			t.Fatal(tc.id)
		}
		e.Installed = true
		file := filepath.Join(home, tc.path)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		for _, tc2 := range []struct{ content, want string }{
			{"github.com:\n  users:\n    other:\n      oauth_token: placeholder", "host_only_keychain"},
			{"user: example\noauth_token: ''\n# token: ignored\n", "host_only_keychain"},
			{tc.plain, "ready_for_agents"},
		} {
			if err := os.WriteFile(file, []byte(tc2.content), 0600); err != nil {
				t.Fatal(err)
			}
			if got := reachability(&e, fileLogin(home, e.ID), "darwin"); got != tc2.want {
				t.Fatalf("%s: %s", tc.id, got)
			}
		}
	}
	for _, id := range []string{"aws", "docker", "kubectl"} {
		if reachability(&Entry{Installed: true, ID: id}, false, "darwin") != "host_only_sandbox_denied" {
			t.Fatal(id)
		}
	}
}

func TestFileLoginXDGConfigHome(t *testing.T) {
	home, config := t.TempDir(), t.TempDir()
	t.Chdir(filepath.Dir(config))
	for _, tc := range []struct{ id, file, content string }{
		{"gh", "gh/hosts.yml", "  oauth_token: placeholder"},
		{"linear", "linear/credentials.toml", `access_token = "placeholder"`},
		{"glab", "glab-cli/config.yml", "  token: placeholder"},
		{"vercel", "com.vercel.cli/auth.json", `{"token":"placeholder"}`},
		{"wrangler", ".wrangler/config/default.toml", `oauth_token = "placeholder"`},
		{"netlify", "netlify/config.json", `{"accessToken":"placeholder"}`},
	} {
		file := filepath.Join(config, tc.file)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(tc.content), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("XDG_CONFIG_HOME", filepath.Base(config))
		if fileLogin(home, tc.id) {
			t.Errorf("%s accepted a relative config directory", tc.id)
		}
		t.Setenv("XDG_CONFIG_HOME", config)
		if !fileLogin(home, tc.id) {
			t.Errorf("%s missed the absolute config directory", tc.id)
		}
	}
}

func TestLinearBlankKey(t *testing.T) {
	home := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", "")
	m := testManager(t, home)
	r, _ := lookup("linear")
	for _, key := range []string{"", "   "} {
		t.Setenv("LINEAR_API_KEY", key)
		calls := 0
		m.probe = func(_ context.Context, c command) (string, error) {
			calls++
			if !slices.Equal(c.args, r.auth) {
				t.Fatal(c.args)
			}
			return "", &exec.ExitError{}
		}
		e := Entry{ID: r.id, Installed: true}
		m.authenticate(t.Context(), home, home, r, &e, false)
		if calls != 1 || e.AuthState != "logged_out" {
			t.Errorf("blank key: calls=%d state=%s", calls, e.AuthState)
		}
	}
}

func TestOnlineAuthFallback(t *testing.T) {
	for _, tc := range []struct {
		id, output, state string
		exit, retry       bool
	}{
		{"wrangler", `{"loggedIn":false}`, "logged_out", false, false},
		{"railway", "Unauthorized. Please login with railway login", "logged_out", true, false},
		{"gh", "invalid JSON", "unknown", false, false},
		{"gh", "unknown flag: --json", "logged_in", true, true},
		{"railway", "unexpected argument '--json' found", "logged_in", true, true},
		{"vercel", "Error: unknown option '--format'", "logged_in", true, true},
		{"vercel", "unknown option '--other'", "logged_out", true, false},
	} {
		networkactivity.Device.Clear("")
		r, _ := lookup(tc.id)
		m := testManager(t, t.TempDir())
		e := Entry{ID: r.id, Installed: true, AuthState: "unknown"}
		var calls [][]string
		m.probe = func(_ context.Context, c command) (string, error) {
			calls = append(calls, c.args)
			if slices.Equal(c.args, r.fallback) {
				return "example", nil
			}
			if tc.exit {
				return tc.output, &exec.ExitError{}
			}
			return tc.output, nil
		}
		m.online(t.Context(), "", r, &e)
		want := [][]string{r.auth}
		if tc.retry {
			want = append(want, r.fallback)
		}
		if !slices.EqualFunc(calls, want, slices.Equal[[]string]) || e.AuthState != tc.state {
			t.Errorf("%s %q: calls=%v state=%s", r.id, tc.output, calls, e.AuthState)
		}
		if events := networkactivity.Device.Snapshot(""); !tc.retry && (len(events) != 1 || events[0].Kind != "auth_probe" || events[0].Target != r.host) {
			t.Errorf("%s: unexpected events: %v", r.id, events)
		}
	}
}

func TestOnlineAuthFlagOnStderr(t *testing.T) {
	dir := t.TempDir()
	m := testManager(t, dir)
	r, _ := lookup("railway")
	for _, tc := range []struct{ fallback, state string }{
		{"echo example", "logged_in"},
		{"exit 1", "logged_out"},
	} {
		executable(t, dir, "railway", `if [ "$2" = "--json" ]; then
  echo "error: unexpected argument '--json' found" >&2
  exit 1
fi
`+tc.fallback)
		e := Entry{ID: r.id, BinaryPath: filepath.Join(dir, r.id)}
		m.online(t.Context(), dir, r, &e)
		if e.AuthState != tc.state {
			t.Errorf("fallback %q: got %s, want %s", tc.fallback, e.AuthState, tc.state)
		}
	}
}

func TestAllCLIMixedContext(t *testing.T) {
	bridge := allCLIBridge{probe: func(context.Context, command) (string, error) {
		return `{"schema_version":"v0.1","tools":[
			{"id":"gh","current":{"hostname":"github.com","user":"octocat"}},
			{"id":"docker","current":{"context":"prod","profile":{},"team":false,"cluster":[],"project":42,"token":"omit","user":"https://example.com"}},
			{"id":"glab","current":{"host":"gitlab.com","hostname":"ignored"}},
			{"id":"railway","current":false},
			{"id":"vercel","current":{"hostname":"https://example.com","workspace":"` + strings.Repeat("a", 97) + `"}}
		]}`, nil
	}}
	contexts := bridge.Enrich(t.Context(), "", "", []string{"gh", "docker", "glab", "railway", "vercel"}, false)
	if !maps.Equal(contexts["gh"], map[string]string{"host": "github.com", "user": "octocat"}) ||
		!maps.Equal(contexts["docker"], map[string]string{"context": "prod"}) ||
		!maps.Equal(contexts["glab"], map[string]string{"host": "gitlab.com"}) || len(contexts["vercel"]) != 0 {
		t.Fatalf("unexpected contexts: %v", contexts)
	}
}

func TestUnsupportedOSBeforeAirgap(t *testing.T) {
	e := Entry{SupportedInstallers: []string{}}
	if got := e.installBlockedReason(true); got != "unsupported_os" {
		t.Fatal(got)
	}
}

func TestNativeAndOptionalContext(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	for _, id := range []string{"gh", "docker", "all-cli", "npm", "opencli"} {
		executable(t, dir, id, "exit 1")
	}
	m := testManager(t, dir)
	var mode string
	m.probe = func(ctx context.Context, c command) (string, error) {
		switch c.args[0] {
		case "auth":
			return `{"hosts":{"github.com":[{"active":true,"state":"success","login":"example","token":"never-return"}]}}`, nil
		case "doctor":
			return "[OK] Extension installed in browser\n[OK] Extension token (Chrome LevelDB): present", nil
		case "context":
			return "local", nil
		case "status":
			switch mode {
			case "timeout":
				return "", context.DeadlineExceeded
			case "failure":
				return "", errors.New("failure")
			case "schema":
				return `{"schema_version":"v1","tools":[]}`, nil
			}
			return `{"schema_version":"v0.1","tools":[{"id":"docker","current":{"context":"remote","token":"never-return","user":"https://user:never-return@example.com"}}]}`, nil
		default:
			return "version 1.2.3", nil
		}
	}
	for _, state := range []string{"success", "timeout", "failure", "schema", "missing"} {
		mode = state
		if state == "missing" {
			if err := os.Remove(filepath.Join(dir, "all-cli")); err != nil {
				t.Fatal(err)
			}
		}
		s, err := m.Status(t.Context(), true)
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(s)
		if strings.Contains(string(encoded), "never-return") || len(s.Tools) != 19 || s.Tools[0].CurrentContext["account"] != "example" || s.Tools[4].AuthState != "logged_in" {
			t.Fatalf("%s: invalid native results", state)
		}
		docker := s.Tools[17]
		if state == "success" {
			if docker.ContextSource != "all_cli" || docker.CurrentContext["context"] != "remote" || s.Prerequisites.AllCLI.SchemaVersion != "v0.1" {
				t.Fatal(docker)
			}
		} else if docker.ContextSource != "native" || docker.CurrentContext["context"] != "local" {
			t.Fatal(docker)
		}
	}
}

func TestAirgapAndNetworkLedger(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_CONFIG_HOME", "")
	before := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = airgap.SetEnabled(before, "test", false) })
	for _, id := range []string{"brew", "gh", "all-cli"} {
		executable(t, dir, id, "exit 1")
	}
	m := testManager(t, dir)
	m.probe = func(_ context.Context, c command) (string, error) {
		if c.args[0] == "auth" || c.args[0] == "status" {
			t.Error("online probe executed")
		}
		return "1.2.3", nil
	}
	networkactivity.Device.Clear("")
	s, err := m.Status(t.Context(), true)
	if err != nil || !s.AirgapEnabled || s.Tools[0].AuthState != "airgap_skipped" || s.Tools[1].CanInstall || s.Tools[1].InstallBlockedReason != "airgap" || *s.Prerequisites.AllCLI.Active {
		t.Fatal(err, s.Tools[0])
	}
	for _, action := range []string{"install", "upgrade", "uninstall"} {
		if _, err := m.Start(Request{ToolID: "gh", Action: action}); !errors.Is(err, denied) {
			t.Fatal(action, err)
		}
	}
	events := networkactivity.Device.Snapshot("")
	if len(events) != 5 {
		t.Fatalf("%d events", len(events))
	}
	for _, e := range events {
		if e.Source != "cli_tools" || e.State != "blocked" || e.Sent+e.Received != 0 || e.Reason != networkactivity.ReasonBlockedByAirgap || (e.Target != "formulae.brew.sh" && e.Target != "api.github.com") {
			t.Fatal(e)
		}
	}
	record("package_install", "registry.npmjs.org", nil)
	e := networkactivity.Device.Snapshot("")[5]
	if !e.Estimated || e.Target != "registry.npmjs.org" {
		t.Fatal(e)
	}
}

func TestJobLogTail(t *testing.T) {
	j := &runningJob{}
	w := &lineWriter{emit: j.appendLog}
	for range 205 {
		j.appendLog("abc")
	}
	if len(j.LogLines) != maxLines || j.NextCursor != 205 {
		t.Fatal(j.NextCursor)
	}
	_, _ = w.Write([]byte("token=ne"))
	_, _ = w.Write([]byte("ver-return\n"))
	if strings.Contains(j.LogLines[maxLines-1], "never-return") {
		t.Fatal("secret retained")
	}
	for range 100 {
		j.appendLog(strings.Repeat("x", 1000))
	}
	if j.bytes > maxBytes || len(j.LogLines) != 65 {
		t.Fatal(j.bytes)
	}
	_, _ = w.Write([]byte(strings.Repeat("a", maxBytes+1) + "\n"))
	if j.LogLines[len(j.LogLines)-1] != "[line omitted]" {
		t.Fatal("oversize")
	}
}

func waitJob(t *testing.T, m *Manager, id string, ready func(Job) bool) Job {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		job, err := m.Get(id, 0)
		if err != nil || time.Now().After(deadline) {
			t.Fatal(err, job)
		}
		if ready(job) {
			return job
		}
		time.Sleep(10 * time.Millisecond)
	}
}
func TestSerializedMutationsAndCancel(t *testing.T) {
	dir := t.TempDir()
	executable(t, dir, "brew", `test "$CI$NONINTERACTIVE$HOMEBREW_NO_AUTO_UPDATE$HOMEBREW_NO_ENV_HINTS" = 1111 || exit 2
if [ "$2" = gh ]; then
  /bin/sleep 40 &
  echo "$!"
  wait
else
  echo token=never-return
  echo done
fi`)
	m := testManager(t, dir)
	refreshed := make(chan bool, 1)
	m.opts.Refresh = func(context.Context, string) { refreshed <- true }
	first, err := m.Start(Request{ToolID: "gh", Action: "install"})
	if err != nil || first.Status != "running" {
		t.Fatal(first, err)
	}
	running := waitJob(t, m, first.JobID, func(j Job) bool { return len(j.LogLines) > 0 })
	var conflict *Error
	if _, err = m.Start(Request{ToolID: "gh", Action: "upgrade"}); !errors.As(err, &conflict) || conflict.Code != "CLI_TOOL_JOB_CONFLICT" {
		t.Fatal(err)
	}
	second, err := m.Start(Request{ToolID: "rg", Action: "install"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-refreshed:
		t.Fatal("concurrent brew")
	case <-time.After(75 * time.Millisecond):
	}
	cancelled, err := m.Cancel(t.Context(), first.JobID)
	if err != nil || cancelled.Status != "cancelled" {
		t.Fatal(cancelled, err)
	}
	assertChildGone(t, running.LogLines[0])
	job := waitJob(t, m, second.JobID, func(j Job) bool { return j.Status != "running" })
	if job.Status != "succeeded" || len(refreshed) != 1 || strings.Contains(strings.Join(job.LogLines, ""), "never-return") {
		t.Fatal("refresh or log sanitization failed")
	}
	tail, err := m.Get(job.JobID, 1)
	if err != nil || tail.NextCursor != 2 || !slices.Equal(tail.LogLines, []string{"done"}) {
		t.Fatal(tail, err)
	}
}
