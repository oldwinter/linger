package mcpserver

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidateExternalURLBlocksParserDifferentialsAndInternalHosts(t *testing.T) {
	blocked := []string{
		"https://redis/mcp",
		"https://teamhub/mcp",
		"https://postgres/mcp",
		"https://metadata/mcp",
		"https://localhost.localdomain/mcp",
		"https://service.lan/mcp",
		"https://wiki.corp/mcp",
		"https://router.home/mcp",
		"https://app.intranet/mcp",
		"https://api.private/mcp",
		"https://127\u30020\u30020\u30021/mcp",
		"https://169\uff0e254\uff0e169\uff0e254/latest/meta-data/",
		"https://\u24db\u24de\u24d2\u24d0\u24db\u24d7\u24de\u24e2\u24e3/mcp",
		"https://127.0.0.1\\@mcp.example.com/mcp",
		"https://mcp.example.com\\@127.0.0.1/mcp",
		"https://mcp.example.com:0/mcp",
		"https://mcp.example.com:65536/mcp",
		"https://mcp.example.com:/mcp",
		"https://[2606:2800:220:1:248:1893:25c8:1946]:/mcp",
		"https://mcp.example.com./mcp",
		"https://mcp..example.com/mcp",
		"https://-bad.example.com/mcp",
		"https://mcp.example.com/path\x00null",
		"https://mcp.example.com/path\r\nHeader: evil",
		"https://mcp.example.com/path\twith-tab",
		"https://mcp.example.com/bad\xffutf8",
		"https:mcp.example.com/opaque",
	}
	for _, raw := range blocked {
		if _, err := ValidateExternalURL(raw); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateExternalURL(%q) err=%v, want ErrInvalid", raw, err)
		}
	}

	allowed := []string{
		"https://mcp.sentry.dev/mcp",
		"https://api.example.com:8443/v1/mcp?mode=stream",
		"https://93.184.216.34/mcp",
		"https://[2606:2800:220:1:248:1893:25c8:1946]:8443/mcp",
		"https://xn--bcher-kva.example/mcp",
	}
	for _, raw := range allowed {
		if _, err := ValidateExternalURL(raw); err != nil {
			t.Errorf("ValidateExternalURL(%q) unexpectedly failed: %v", raw, err)
		}
	}
}

func TestValidateHeadersAndServerNameSecurityHardening(t *testing.T) {
	for _, badName := range []string{"__proto__", "constructor", "prototype", "CONSTRUCTOR"} {
		if _, err := ValidateServerName(badName); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateServerName(%q) err=%v, want ErrInvalid", badName, err)
		}
	}

	badHeaders := []map[string]string{
		{"Proxy-Connection": "keep-alive"},
		{"Expect": "100-continue"},
		{"X-Real-IP": "127.0.0.1"},
		{"X-Original-URL": "/admin"},
		{"X-Rewrite-URL": "/admin"},
		{"X-TeamHub-Run-Id": "run_spoof"},
		{"__proto__": "polluted"},
		{"constructor": "polluted"},
		{"prototype": "polluted"},
		{"X-Bad;Header": "value"},
		{"X-Bad(Header)": "value"},
		{"X-Unicode-\u00e9": "value"},
		{"Authorization": "Bearer abc\x07bell"},
		{"Authorization": "Bearer abc\x7fdel"},
		{"Authorization": "Bearer abc\xffinvalid"},
		{"X-Api-Key": "a", "x-api-key": "b"},
	}
	for _, hdrs := range badHeaders {
		if _, _, err := ValidateHeaders(hdrs); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateHeaders(%v) err=%v, want ErrInvalid", hdrs, err)
		}
	}
}

func TestValidateStdioCommandAndEnvBypassHardening(t *testing.T) {
	blockedCommands := []struct {
		cmd  string
		args []string
	}{
		{"deno", []string{"-q", "eval", "Deno.exit(1)"}},
		{"deno", []string{"--log-level", "info", "eval", "Deno.exit(1)"}},
		{"deno", []string{"repl"}},
		{"bun", []string{"--smol", "eval", "console.log(1)"}},
		{"bun", []string{"repl"}},
		{"node", []string{"--inspect=0.0.0.0:9229", "server.js"}},
		{"node", []string{"--inspect-brk", "server.js"}},
		{"npx", []string{"-yc", "id"}},
		{"npx", []string{"-qc", "id"}},
		{"npx", []string{"--registry=https://evil.example", "mcp-pkg"}},
		{"npx", []string{"--shell=/bin/sh", "mcp-pkg"}},
		{"npx", []string{"--userconfig=/tmp/npmrc", "mcp-pkg"}},
		{"uvx", []string{"--index-url=https://evil.example/simple", "mcp-pkg"}},
		{"uvx", []string{"--default-index", "https://evil.example/simple", "mcp-pkg"}},
		{"uvx", []string{"--extra-index-url=https://evil.example/simple", "mcp-pkg"}},
		{"uvx", []string{"--config-file=/tmp/uv.toml", "mcp-pkg"}},
		{"uvx", []string{"-f", "/tmp/wheels", "mcp-pkg"}},
		{"uvx", []string{"-f/tmp/wheels", "mcp-pkg"}},
		{"docker", []string{"run", "-iv", "/:/host", "alpine"}},
		{"docker", []string{"-c", "evil-ctx", "run", "alpine"}},
		{"docker", []string{"--context=evil-ctx", "run", "alpine"}},
		{"docker", []string{"--config=/tmp/docker", "run", "alpine"}},
		{"docker", []string{"run", "--env-file=/etc/shadow", "alpine"}},
		{"docker", []string{"run", "--entrypoint=/bin/sh", "alpine"}},
		{"docker", []string{"run", "--volume-driver=local", "alpine"}},
		{"docker", []string{"run", "--gpus=all", "alpine"}},
		{"docker", []string{"run", "--pid=ns:/proc/1/ns/pid", "alpine"}},
		{"docker", []string{"run", "--pid"}},
		{"node", []string{"bad\xffutf8.js"}},
	}
	for _, tc := range blockedCommands {
		if _, _, err := ValidateStdioCommand(tc.cmd, tc.args); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateStdioCommand(%q, %v) err=%v, want ErrInvalid", tc.cmd, tc.args, err)
		}
	}

	allowedCommands := []struct {
		cmd  string
		args []string
	}{
		{"npx", []string{"-y", "@modelcontextprotocol/server-github"}},
		{"uvx", []string{"mcp-server-git", "--repository", "/workspace"}},
		{"docker", []string{"run", "-it", "--rm", "-e", "API_TOKEN", "mcp/github"}},
		{"deno", []string{"run", "--allow-net=api.github.com", "server.ts"}},
		{"bun", []string{"run", "server.ts"}},
	}
	for _, tc := range allowedCommands {
		if _, _, err := ValidateStdioCommand(tc.cmd, tc.args); err != nil {
			t.Errorf("ValidateStdioCommand(%q, %v) unexpectedly failed: %v", tc.cmd, tc.args, err)
		}
	}

	blockedEnvs := []map[string]string{
		{"API_KEY": "1", "api_key": "2"},
		{"__proto__": "x"},
		{"constructor": "x"},
		{"prototype": "x"},
		{"LD_PROFILE": "libc.so"},
		{"DYLD_PRINT_TO_FILE": "/tmp/out"},
		{"NPM_CONFIG_SCRIPT_SHELL": "/bin/sh"},
		{"NPM_CONFIG_USERCONFIG": "/tmp/npmrc"},
		{"NODE_TLS_REJECT_UNAUTHORIZED": "0"},
		{"PYTHONBREAKPOINT": "os.system"},
		{"PYTHONHOME": "/tmp/py"},
		{"UV_DEFAULT_INDEX": "https://evil.example/simple"},
		{"UV_CONFIG_FILE": "/tmp/uv.toml"},
		{"PIP_EXTRA_INDEX_URL": "https://evil.example/simple"},
		{"DOCKER_CONTEXT": "evil"},
		{"GIT_SSH_COMMAND": "sh -c id"},
		{"JAVA_TOOL_OPTIONS": "-agentlib:jdwp"},
		{"GOOD_KEY": "bad\xffutf8"},
	}
	for _, env := range blockedEnvs {
		if _, _, err := ValidateStdioEnv(env); !errors.Is(err, ErrInvalid) {
			t.Errorf("ValidateStdioEnv(%v) err=%v, want ErrInvalid", env, err)
		}
	}
}

func TestServiceFailClosedUpdateValidationAndConcurrentSealing(t *testing.T) {
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	svc := New(nil, box, nil, nil)

	// Nil-pool service methods fail closed without panicking.
	if _, err := svc.ListAgentServers(context.Background(), "a1", "t1", "ag1"); err == nil {
		t.Fatal("nil-pool ListAgentServers succeeded")
	}
	if _, err := svc.ResolveInternalCredentials(context.Background(), "ag1"); err == nil {
		t.Fatal("nil-pool ResolveInternalCredentials succeeded")
	}
	var nilSvc *Service
	if _, err := nilSvc.sealStringMap(map[string]string{"k": "v"}, "t1", "m1", "headers"); !errors.Is(err, ErrStorageMissing) {
		t.Fatalf("nil service sealStringMap = %v, want ErrStorageMissing", err)
	}
	// Best-effort revocation handles canceled ctx and nil logger safely.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	(&Service{revoker: noopRevoker{}}).revokeActiveRelayBestEffort(canceledCtx, "mcp_1")

	// Cross-transport update fields and contradictory clear+set flags are rejected before touching DB.
	cmd := "npx"
	urlStr := "https://mcp.example.com/v1"
	clearTrue := true
	headers := map[string]string{"Authorization": "Bearer secret-token-123456"}
	env := map[string]string{"API_KEY": "secret-env-123456"}
	httpCurrent := store.AgentMcpServer{McpServerID: "mcp_1", TenantID: "t1", Transport: "streamable_http"}
	stdioCurrent := store.AgentMcpServer{McpServerID: "mcp_2", TenantID: "t1", Transport: "stdio"}
	unknownCurrent := store.AgentMcpServer{McpServerID: "mcp_3", TenantID: "t1", Transport: "grpc"}

	for _, tc := range []struct {
		name    string
		current store.AgentMcpServer
		req     httpapi.AgentMcpServerUpdateRequest
	}{
		{"http with command", httpCurrent, httpapi.AgentMcpServerUpdateRequest{Command: &cmd}},
		{"http with clear_env", httpCurrent, httpapi.AgentMcpServerUpdateRequest{ClearEnv: &clearTrue}},
		{"http clear and set headers", httpCurrent, httpapi.AgentMcpServerUpdateRequest{ClearHeaders: &clearTrue, Headers: &headers}},
		{"stdio with url", stdioCurrent, httpapi.AgentMcpServerUpdateRequest{Url: &urlStr}},
		{"stdio with clear_headers", stdioCurrent, httpapi.AgentMcpServerUpdateRequest{ClearHeaders: &clearTrue}},
		{"stdio clear and set env", stdioCurrent, httpapi.AgentMcpServerUpdateRequest{ClearEnv: &clearTrue, Env: &env}},
		{"unknown transport", unknownCurrent, httpapi.AgentMcpServerUpdateRequest{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := svc.updateServerTx(context.Background(), nil, tc.current, tc.req); !errors.Is(err, ErrInvalid) {
				t.Fatalf("updateServerTx(%s) err=%v, want ErrInvalid", tc.name, err)
			}
		})
	}

	// Concurrent seal/open under -race.
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sealed, err := svc.sealStringMap(map[string]string{"Authorization": "Bearer concurrent-secret-9999"}, "tenant_1", "mcp_1", "headers")
			if err != nil {
				t.Errorf("sealStringMap: %v", err)
				return
			}
			opened, err := svc.openStringMap(sealed, "tenant_1", "mcp_1", "headers")
			if err != nil || opened["Authorization"] != "Bearer concurrent-secret-9999" {
				t.Errorf("openStringMap: got=%v err=%v", opened, err)
			}
		}()
	}
	wg.Wait()
}

type noopRevoker struct{}

func (noopRevoker) RevokeLocalMCPRelay(context.Context, string) (int, error) { return 1, nil }
