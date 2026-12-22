package computerconfig

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestLoadReadsOwnerScopedExistingComputerConfig(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	token := testToken("computer-1", "tenant-1", "owner-1")
	tokenPath := filepath.Join(root, "token")
	authPath := filepath.Join(root, "auth.json")
	configPath := filepath.Join(root, "computer.json")
	if err := os.WriteFile(tokenPath, []byte(token), 0o600); err != nil {
		t.Fatal(err)
	}
	encoded := fmt.Sprintf(`{"max_concurrent_operations":1,"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"codex":{"auth_file":%q},"runtime_paths":{"codex":%q},"workspace_grants":[{"grant_id":"grant-1","tenant_id":"tenant-1","root_path":%q,"mode":"workspace-write","scope":"owner"}]}`, tokenPath, filepath.Join(root, "state"), authPath, filepath.Join(root, "codex"), filepath.Join(root, "workspace"))
	if err := os.WriteFile(configPath, []byte(encoded), 0o600); err != nil {
		t.Fatal(err)
	}
	config, err := Load(configPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(updated, &fields); err != nil || fields["max_concurrent_operations"] != nil {
		t.Fatalf("failed to migrate Computer config: %v", err)
	}
	if config.ComputerID != "computer-1" || config.CodexAuthFile != authPath || len(config.Owners) != 1 || config.Owners[0].OwnerActorID != "owner-1" {
		t.Fatalf("config=%+v", config)
	}
	// Account replacement loads the old configuration while setup holds this lock.
	lock, acquired, err := privatefs.AcquireLock(filepath.Join(config.StateDirectory, SetupLockName))
	if err != nil || !acquired {
		t.Fatalf("acquire setup lock: %v", err)
	}
	defer privatefs.ReleaseLock(lock)
	if err := os.WriteFile(configPath, []byte(encoded), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := MigrateSetupConfig(configPath, config.StateDirectory); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(configPath, nil); err != nil {
		t.Fatal(err)
	}
}

func TestLoadRejectsCredentialForAnotherComputer(t *testing.T) {
	root := t.TempDir()
	tokenPath := filepath.Join(root, "token")
	configPath := filepath.Join(root, "computer.json")
	_ = os.WriteFile(tokenPath, []byte(testToken("computer-other", "tenant-1", "owner-1")), 0o600)
	encoded := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"workspace_grants":[]}`, tokenPath, root)
	_ = os.WriteFile(configPath, []byte(encoded), 0o600)
	if _, err := Load(configPath, nil); err == nil {
		t.Fatal("cross-Computer credential was accepted")
	}
}

func TestLoadValidatesEnvPassthrough(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(root, "token")
	if err := os.WriteFile(tokenPath, []byte(testToken("computer-1", "tenant-1", "owner-1")), 0o600); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "computer.json")

	valid := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"env_passthrough":["CUSTOM_TOOL_ENDPOINT"],"workspace_grants":[]}`, tokenPath, root)
	if err := os.WriteFile(configPath, []byte(valid), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Load valid env_passthrough: %v", err)
	}
	if len(cfg.EnvPassthrough) != 1 || cfg.EnvPassthrough[0] != "CUSTOM_TOOL_ENDPOINT" {
		t.Fatalf("EnvPassthrough = %v, want [CUSTOM_TOOL_ENDPOINT]", cfg.EnvPassthrough)
	}

	invalid := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"env_passthrough":["LINGER_GATEWAY_TOKEN"],"workspace_grants":[]}`, tokenPath, root)
	if err := os.WriteFile(configPath, []byte(invalid), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(configPath, nil); err == nil {
		t.Fatal("control-plane key in env_passthrough was accepted")
	}
}

func TestLoadAndUpdateAssistantWorkspacesConfig(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(root, "token")
	if err := os.WriteFile(tokenPath, []byte(testToken("computer-1", "tenant-1", "owner-1")), 0o600); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "computer.json")
	stateDir := filepath.Join(root, "state")
	defaultRoot := filepath.Join(root, "Assistants")
	customAgent := filepath.Join(root, "CustomResearch")

	valid := fmt.Sprintf(
		`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"workspace_grants":[],"default_assistant_workspace_root":%q,"assistant_workspace_overrides":{"agent-1":{"custom_path":%q,"folder_name":"Research"}}}`,
		tokenPath, stateDir, defaultRoot, customAgent,
	)
	if err := os.WriteFile(configPath, []byte(valid), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Load valid assistant workspaces config: %v", err)
	}
	if cfg.DefaultAssistantWorkspaceRoot != defaultRoot {
		t.Fatalf("DefaultAssistantWorkspaceRoot=%q want %q", cfg.DefaultAssistantWorkspaceRoot, defaultRoot)
	}
	if cfg.AssistantWorkspaceOverrides["agent-1"].CustomPath != customAgent {
		t.Fatalf("override=%+v", cfg.AssistantWorkspaceOverrides["agent-1"])
	}

	// Reject invalid opaque assistant IDs.
	for _, badID := range []string{"../evil", "a/b", `a\b`, "bad\x00id", string(make([]byte, 129))} {
		encodedBad := fmt.Sprintf(
			`{"runner_id":"computer-1","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"workspace_grants":[],"assistant_workspace_overrides":{%q:{"folder_name":"X"}}}`,
			tokenPath, stateDir, badID,
		)
		if err := os.WriteFile(configPath, []byte(encodedBad), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(configPath, nil); err == nil {
			t.Fatalf("expected invalid agent id %q to be rejected", badID)
		}
	}

	// Verify UpdateAssistantWorkspaces writes atomically and round-trips through Load.
	if err := os.WriteFile(configPath, []byte(valid), 0o600); err != nil {
		t.Fatal(err)
	}
	newRoot := filepath.Join(root, "NewAssistantsRoot")
	if err := UpdateAssistantWorkspaces(configPath, newRoot, map[string]AssistantWorkspaceOverride{
		"agent-2": {FolderName: "Writer"},
	}); err != nil {
		t.Fatalf("UpdateAssistantWorkspaces: %v", err)
	}
	reloaded, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Reload after update: %v", err)
	}
	if reloaded.DefaultAssistantWorkspaceRoot != newRoot || reloaded.AssistantWorkspaceOverrides["agent-2"].FolderName != "Writer" {
		t.Fatalf("reloaded=%+v", reloaded)
	}
}

func TestUpdateAssistantWorkspacesRejectsOversizedConfigWithoutCorruptingOriginal(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(root, "token")
	if err := os.WriteFile(tokenPath, []byte(testToken("computer-big", "tenant-1", "owner-1")), 0o600); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "computer.json")
	stateDir := filepath.Join(root, "state")
	origRoot := filepath.Join(root, "OrigRoot")
	initial := fmt.Sprintf(
		`{"runner_id":"computer-big","display_name":"Computer","gateway":{"url":"wss://agent.example.test/v1/runner-gateway","token_file":%q},"state_directory":%q,"workspace_grants":[],"default_assistant_workspace_root":%q}`,
		tokenPath, stateDir, origRoot,
	)
	if err := os.WriteFile(configPath, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	// Build overrides that push the encoded Computer config over MaxConfigBytes (1 MiB).
	hugeOverrides := make(map[string]AssistantWorkspaceOverride, 7500)
	for i := 0; i < 7500; i++ {
		id := fmt.Sprintf("agent-oversize-%06d", i)
		hugeOverrides[id] = AssistantWorkspaceOverride{
			FolderName: fmt.Sprintf("Folder_%06d", i),
			CustomPath: filepath.Join(root, fmt.Sprintf("very-long-assistant-custom-workspace-directory-name-%06d", i)),
		}
	}
	if err := UpdateAssistantWorkspaces(configPath, origRoot, hugeOverrides); err == nil {
		t.Fatal("expected UpdateAssistantWorkspaces to reject >MaxConfigBytes encoded config")
	}

	// Original config file must remain intact and cleanly loadable via Load().
	reloaded, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Load failed after rejected oversized write: %v", err)
	}
	if reloaded.DefaultAssistantWorkspaceRoot != origRoot || len(reloaded.AssistantWorkspaceOverrides) != 0 {
		t.Fatalf("original config mutated after rejected oversized write: %+v", reloaded)
	}
}

func testToken(computerID, tenantID, ownerID string) string {
	payload := fmt.Sprintf(`{"v":1,"runner_id":%q,"tenant_owners":[{"tenant_id":%q,"owner_actor_id":%q}]}`, computerID, tenantID, ownerID)
	return "sr1." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"
}
