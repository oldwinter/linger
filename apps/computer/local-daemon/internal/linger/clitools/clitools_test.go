package clitools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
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
		if cmd.args[0] != "update" || !slices.Contains(cmd.args, "--no-fund") || !slices.Contains(cmd.args, "--no-audit") {
			t.Fatal(r.id)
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
