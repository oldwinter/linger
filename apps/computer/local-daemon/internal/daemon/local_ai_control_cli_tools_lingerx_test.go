package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestCLIToolsNegotiationAndDispatch(t *testing.T) {
	d := &Daemon{}
	if hb, _ := d.buildHeartbeatPayload(); hb.CLIToolsSupported != nil {
		t.Fatal("unsolicited CLI capability")
	}
	d.cliTools.Store(true)
	if hb, _ := d.buildHeartbeatPayload(); hb.CLIToolsSupported == nil || !*hb.CLIToolsSupported {
		t.Fatal("missing CLI capability")
	}
	c := NewLocalAiController("cli-tools")
	for action, want := range map[string]string{"cli_tools_start_job": "INVALID_REQUEST", "cli_tools_get_job": "CLI_TOOL_JOB_NOT_FOUND", "cli_tools_cancel_job": "CLI_TOOL_JOB_NOT_FOUND"} {
		_, err := c.ExecuteContext(t.Context(), action, json.RawMessage(`{"tool_id":"arbitrary","action":"install","job_id":"missing"}`))
		if code, _, _ := classifyLocalAiControlErrorWithEnterprise(err); code != want {
			t.Fatal(action, code, err)
		}
	}
}

func TestCLIToolsPublishFreshTerminalPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fixture")
	}
	dir := t.TempDir()
	shell := filepath.Join(dir, "shell")
	bin := filepath.Join(dir, "custom", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	for file, script := range map[string]string{
		shell:                     "echo capture >> '" + dir + "/captures'\nprintf '\\000linger-runtime-env\\000PATH=" + dir + "\\000linger-runtime-env-end\\000\\n'",
		filepath.Join(dir, "npm"): "if [ \"$1\" = prefix ]; then echo '" + dir + "/custom'; else echo installed; fi",
	} {
		if err := os.WriteFile(file, []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	env := func() map[string]string { return map[string]string{"HOME": dir, "PATH": dir, "SHELL": shell} }
	cache := provider.NewTerminalEnvironmentCache()
	cache.Resolve(t.Context(), env(), false)
	if !strings.HasPrefix(cache.CachedPath(), dir+":") {
		t.Fatal("fixture path was not captured first")
	}
	var refreshed atomic.Bool
	c := NewLocalAiController("cli-tools")
	defer c.ConfigureCLITools(t.Context(), cache, env, func(context.Context) {
		refreshed.Store(strings.Contains(cache.CachedPath(), bin))
	})()
	started, err := c.ExecuteContext(t.Context(), "cli_tools_start_job", json.RawMessage(`{"tool_id":"vercel","action":"install","installer":"npm"}`))
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(map[string]any{"job_id": started["job_id"]})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		job, err := c.ExecuteContext(t.Context(), "cli_tools_get_job", payload)
		if err != nil {
			t.Fatal(err)
		}
		if job["status"] == "succeeded" {
			break
		}
		if job["status"] != "running" || time.Now().After(deadline) {
			t.Fatal(job["status"])
		}
		time.Sleep(10 * time.Millisecond)
	}
	data, err := os.ReadFile(filepath.Join(dir, "captures"))
	if err != nil || strings.Count(string(data), "capture") != 2 || !refreshed.Load() {
		t.Fatalf("force capture count=%d, diagnostics refreshed=%t, err=%v", strings.Count(string(data), "capture"), refreshed.Load(), err)
	}
}
