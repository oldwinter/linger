package provider

import (
	"path/filepath"
	"runtime"
	"testing"
)

func TestCursorDiscoveryIgnoresAgentHostUsername(t *testing.T) {
	for _, path := range []string{
		"/Users/agent-host/.cursor/bin/agent",
		"/home/agent-host-ci/.cursor/bin/cursor-agent",
		`C:\Users\agent-host-dev\.cursor\bin\agent.exe`,
	} {
		if cursorExecutablePathLooksForeign(path) {
			t.Errorf("username incorrectly excluded Cursor at %q", path)
		}
	}
	for _, path := range []string{
		"/Users/agent-host/.grok/bin/agent",
		"/home/agent-host-ci/agent-host/bin/cursor-agent",
		`C:\Users\agent-host-dev\agent-host-1.0\bin\agent.exe`,
	} {
		if !cursorExecutablePathLooksForeign(path) {
			t.Errorf("missed foreign installation at %q", path)
		}
	}
	if runtime.GOOS == "windows" {
		return
	}
	home := filepath.Join(t.TempDir(), "Users", "agent-host-ci")
	bin := filepath.Join(home, ".cursor", "bin")
	exe := filepath.Join(bin, "agent")
	writeCursorDiscoveryFixture(t, exe, "2026.12.02-5c6ebdc", "", 0)
	env := map[string]string{"HOME": home, "PATH": bin}
	options := DiscoveryOptions{Environment: env, SkipModelCatalog: true}
	if d := discoverCursorFixture(t, env, options); d.Status != "ready" {
		t.Errorf("Cursor status = %s, want ready", d.Status)
	}
	if resolved, err := ResolveExecutable(t.Context(), "cursor", options); err != nil || resolved != exe {
		t.Errorf("resolved %q, want %q, err=%v", resolved, exe, err)
	}
}
