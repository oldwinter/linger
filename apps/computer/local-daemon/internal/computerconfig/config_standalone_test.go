package computerconfig

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadStandaloneGatewayOnlyConfig(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(root, "state")
	configPath := filepath.Join(root, "standalone-config.json")

	// 1. Valid standalone_gateway_only: true with desktop: {} (matching Desktop's
	// standaloneDaemonConfig) without gateway URL or token loads with Desktop != nil
	// so main.go starts desktopBridgeServer (--desktop-socket).
	validWithDesktop := fmt.Sprintf(`{"runner_id":"standalone-gateway","display_name":"LingerX Gateway","standalone_gateway_only":true,"state_directory":%q,"desktop":{},"workspace_grants":[]}`, stateDir)
	if err := os.WriteFile(configPath, []byte(validWithDesktop), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Load valid standalone config with desktop: %v", err)
	}
	if !cfg.StandaloneGatewayOnly {
		t.Fatalf("expected StandaloneGatewayOnly=true")
	}
	if cfg.Desktop == nil {
		t.Fatalf("expected cfg.Desktop != nil when desktop: {} is present so --desktop-socket starts desktopBridgeServer")
	}
	if cfg.GatewayURL != "" || cfg.GatewayToken != "" || len(cfg.Owners) != 0 {
		t.Fatalf("expected empty gateway fields in standalone mode, got url=%q token=%q owners=%v", cfg.GatewayURL, cfg.GatewayToken, cfg.Owners)
	}
	if cfg.ComputerID != "standalone-gateway" || cfg.StateDirectory != stateDir {
		t.Fatalf("unexpected identity/state: %+v", cfg)
	}

	// Headless standalone config without desktop section still loads with Desktop == nil.
	validHeadless := fmt.Sprintf(`{"runner_id":"standalone-gateway","display_name":"LingerX Gateway","standalone_gateway_only":true,"state_directory":%q,"workspace_grants":[]}`, stateDir)
	if err := os.WriteFile(configPath, []byte(validHeadless), 0o600); err != nil {
		t.Fatal(err)
	}
	headlessCfg, err := Load(configPath, nil)
	if err != nil {
		t.Fatalf("Load valid headless standalone config: %v", err)
	}
	if !headlessCfg.StandaloneGatewayOnly || headlessCfg.Desktop != nil {
		t.Fatalf("expected headless standalone config with Desktop==nil, got standalone=%v desktop=%+v", headlessCfg.StandaloneGatewayOnly, headlessCfg.Desktop)
	}

	// 2. Default (standalone_gateway_only omitted / false) without gateway MUST still fail closed.
	missingGateway := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","state_directory":%q,"workspace_grants":[]}`, stateDir)
	if err := os.WriteFile(configPath, []byte(missingGateway), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(configPath, nil); err == nil {
		t.Fatal("expected Load to fail closed when standalone_gateway_only is false and gateway is missing")
	}

	explicitFalse := fmt.Sprintf(`{"runner_id":"computer-1","display_name":"Computer","standalone_gateway_only":false,"state_directory":%q,"workspace_grants":[]}`, stateDir)
	if err := os.WriteFile(configPath, []byte(explicitFalse), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(configPath, nil); err == nil {
		t.Fatal("expected Load to fail closed when standalone_gateway_only is explicitly false and gateway is missing")
	}

	// 3. Contradictory combinations (standalone_gateway_only: true WITH gateway settings) MUST be rejected.
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{
			name: "with_gateway_url",
			raw:  fmt.Sprintf(`{"runner_id":"standalone-gateway","display_name":"Gateway","standalone_gateway_only":true,"gateway":{"url":"wss://agent.example.test/v1/runner-gateway"},"state_directory":%q,"workspace_grants":[]}`, stateDir),
		},
		{
			name: "with_token_file",
			raw:  fmt.Sprintf(`{"runner_id":"standalone-gateway","display_name":"Gateway","standalone_gateway_only":true,"gateway":{"token_file":%q},"state_directory":%q,"workspace_grants":[]}`, filepath.Join(root, "tok"), stateDir),
		},
		{
			name: "with_token_env",
			raw:  fmt.Sprintf(`{"runner_id":"standalone-gateway","display_name":"Gateway","standalone_gateway_only":true,"gateway":{"token_env":"LINGER_COMPUTER_TOKEN"},"state_directory":%q,"workspace_grants":[]}`, stateDir),
		},
		{
			name: "relative_state_dir",
			raw:  `{"runner_id":"standalone-gateway","display_name":"Gateway","standalone_gateway_only":true,"state_directory":"relative/state","workspace_grants":[]}`,
		},
		{
			name: "empty_runner_id",
			raw:  fmt.Sprintf(`{"runner_id":"","display_name":"Gateway","standalone_gateway_only":true,"state_directory":%q,"workspace_grants":[]}`, stateDir),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(configPath, []byte(tc.raw), 0o600); err != nil {
				t.Fatal(err)
			}
			_, loadErr := Load(configPath, nil)
			if loadErr == nil {
				t.Fatalf("expected invalid standalone config %s to be rejected", tc.name)
			}
			if strings.HasPrefix(tc.name, "with_") && !strings.Contains(loadErr.Error(), "standalone_gateway_only") {
				t.Fatalf("unexpected error for %s: %v", tc.name, loadErr)
			}
		})
	}
}
