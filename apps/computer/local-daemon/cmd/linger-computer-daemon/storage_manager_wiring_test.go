package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

func TestNewDaemonStorageManagerAllowsSandboxHomeWithoutWeakeningProtection(t *testing.T) {
	// Mirrors p0-agent-runtime-e2e.test.ts on macOS/Linux where HOME is a
	// temporary sandbox directory under /var/folders/... or /tmp/... and
	// computer.json sits directly inside HOME alongside a sibling state dir.
	sandboxHome := t.TempDir()
	stateDir := filepath.Join(sandboxHome, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(sandboxHome, "computer.json")
	rawStateDir, _ := json.Marshal(stateDir)
	rawCfg := `{"runner_id":"r-sandbox","display_name":"Sandbox","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + string(rawStateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if shouldProtectConfigDir(filepath.Dir(configPath), sandboxHome) {
		t.Fatalf("expected configDir == HOME (%q) not to block entire HOME tree", sandboxHome)
	}

	svc := newDaemonStorageManager(
		computerconfig.Config{StateDirectory: stateDir},
		configPath,
		sandboxHome,
		nil,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)

	// Default visible workspace under $HOME/LingerX/Assistants/<agent> must succeed.
	created, err := svc.ResolveOrCreateAssistantWorkspaceForNewContext("agent-p0-sandbox")
	if err != nil {
		t.Fatalf("ResolveOrCreateAssistantWorkspaceForNewContext in sandbox HOME failed: %v", err)
	}
	if _, statErr := os.Stat(created); statErr != nil {
		t.Fatalf("expected visible dir %q to exist: %v", created, statErr)
	}

	// Production protections must remain intact: HOME itself, stateDir,
	// computer.json, ~/.ssh, and OS directories must still be rejected.
	for _, blocked := range []string{
		sandboxHome,
		stateDir,
		filepath.Join(stateDir, "nested"),
		configPath,
		filepath.Join(sandboxHome, ".ssh"),
	} {
		if err := svc.EnsureSafeExistingVisibleWorkspace(blocked); err == nil {
			t.Fatalf("expected protected path %q to be rejected", blocked)
		}
	}

	// Normal production layout: configPath inside a dedicated app directory
	// (e.g. $HOME/Library/Application Support/LingerX/computer/config.json)
	// must still protect the entire configDir!
	prodConfigDir := filepath.Join(sandboxHome, "app-config", "computer")
	prodConfigPath := filepath.Join(prodConfigDir, "config.json")
	if !shouldProtectConfigDir(prodConfigDir, sandboxHome) {
		t.Fatalf("expected dedicated configDir %q to remain protected", prodConfigDir)
	}
	prodSvc := newDaemonStorageManager(
		computerconfig.Config{StateDirectory: filepath.Join(prodConfigDir, "state")},
		prodConfigPath,
		sandboxHome,
		nil,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	if err := prodSvc.EnsureSafeExistingVisibleWorkspace(filepath.Join(prodConfigDir, "escape")); err == nil {
		t.Fatalf("expected subdir inside dedicated configDir %q to remain blocked", prodConfigDir)
	}
}
