package daemon

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestGatewayHTTPOriginAndLoopbackRewrite(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		gatewayURL string
		wantOrigin string
	}{
		{name: "tailscale ipv4", gatewayURL: "ws://100.69.249.28:48220/v1/runner-gateway", wantOrigin: "http://100.69.249.28:48220"},
		{name: "tailscale ipv6", gatewayURL: "ws://[fd7a:115c:a1e0::1]:48220/v1/runner-gateway", wantOrigin: "http://[fd7a:115c:a1e0::1]:48220"},
		{name: "tailscale magicdns http", gatewayURL: "ws://mac-mini.tail1234.ts.net:48220/v1/runner-gateway", wantOrigin: "http://mac-mini.tail1234.ts.net:48220"},
		{name: "tailscale serve https", gatewayURL: "wss://mac-mini.tail1234.ts.net/v1/runner-gateway", wantOrigin: "https://mac-mini.tail1234.ts.net"},
		{name: "lan ipv4", gatewayURL: "ws://192.168.1.10:48220/v1/runner-gateway", wantOrigin: "http://192.168.1.10:48220"},
		{name: "loopback ipv4 ignored", gatewayURL: "ws://127.0.0.1:58802/v1/runner-gateway", wantOrigin: ""},
		{name: "loopback localhost ignored", gatewayURL: "ws://localhost:58802/v1/runner-gateway", wantOrigin: ""},
		{name: "loopback ipv6 ignored", gatewayURL: "ws://[::1]:58802/v1/runner-gateway", wantOrigin: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := gatewayHTTPOrigin(transport.GatewayControlPlane{URL: tc.gatewayURL})
			if got != tc.wantOrigin {
				t.Fatalf("gatewayHTTPOrigin(%q) = %q, want %q", tc.gatewayURL, got, tc.wantOrigin)
			}
		})
	}

	// Rewrites loopback URLs while preserving path and query; leaves non-loopback URLs untouched.
	if got := rewriteLoopbackURLToOrigin("http://127.0.0.1:58802/v1/context-content/abc.sig?k=1", "http://100.69.249.28:48220"); got != "http://100.69.249.28:48220/v1/context-content/abc.sig?k=1" {
		t.Fatalf("unexpected Tailscale IPv4 rewrite: %q", got)
	}
	if got := rewriteLoopbackURLToOrigin("http://localhost:58799", "https://mac-mini.tail1234.ts.net"); got != "https://mac-mini.tail1234.ts.net" {
		t.Fatalf("unexpected tailscale serve rewrite: %q", got)
	}
	if got := rewriteLoopbackURLToOrigin("http://[::1]:58802/v1/local-mcp-relay/r1", "http://[fd7a:115c:a1e0::1]:48220"); got != "http://[fd7a:115c:a1e0::1]:48220/v1/local-mcp-relay/r1" {
		t.Fatalf("unexpected Tailscale IPv6 rewrite: %q", got)
	}
	if got := rewriteLoopbackURLToOrigin("https://cdn.example.com/v1/context-content/abc.sig", "http://100.69.249.28:48220"); got != "https://cdn.example.com/v1/context-content/abc.sig" {
		t.Fatalf("non-loopback URL must not be rewritten: %q", got)
	}
	if got := rewriteLoopbackURLToOrigin("http://127.0.0.1:58802/v1/context-content/abc.sig", ""); got != "http://127.0.0.1:58802/v1/context-content/abc.sig" {
		t.Fatalf("empty gatewayOrigin must not rewrite: %q", got)
	}
}

func TestDaemonRewritesLoopbackWelcomeRelaysAndCLICredentialsOverTailscaleGateway(t *testing.T) {
	t.Parallel()

	cliStore, err := clicredential.Open(t.TempDir())
	if err != nil {
		t.Fatalf("clicredential.Open: %v", err)
	}
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatalf("transport.GenerateIdentity: %v", err)
	}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-remote",
		ControlPlane: transport.GatewayControlPlane{
			URL:         "wss://mac-mini.tail1234.ts.net/v1/runner-gateway",
			BearerToken: "test-token",
		},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		CLICredentials:    cliStore,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}

	// 1. Welcome loopback context_content_url is rescued to the Tailscale Serve origin.
	stream := &fakeStream{}
	if err := d.acceptRunnerWelcome(context.Background(), context.Background(), stream, protocol.Command{
		Type:                protocol.CommandRunnerWelcome,
		ConnectionEpoch:     1,
		HeartbeatIntervalMs: 30000,
		ContextContentURL:   "http://127.0.0.1:58802/v1/context-content/payload.sig",
	}, 1); err != nil {
		t.Fatalf("acceptRunnerWelcome: %v", err)
	}
	if got := d.ContentURL(); got != "https://mac-mini.tail1234.ts.net/v1/context-content/payload.sig" {
		t.Fatalf("ContentURL() = %q, want Tailscale Serve URL", got)
	}

	// 2. Loopback MCP relay_url is rescued while non-loopback relay_url and fields are preserved.
	rawRelays := json.RawMessage(`[
		{"name":"hub","relay_url":"http://127.0.0.1:58802/v1/local-mcp-relay/relay-1","relay_token":"tok1","tool_names":["a"],"expires_at":"2100-01-01T00:00:00Z"},
		{"name":"ext","relay_url":"https://relay.example.com/v1/local-mcp-relay/relay-2","relay_token":"tok2","tool_names":["b"],"expires_at":"2100-01-01T00:00:00Z"}
	]`)
	rewrittenRelays := d.rewriteLoopbackMCPRelays(rawRelays)
	var decoded []struct {
		Name       string   `json:"name"`
		RelayURL   string   `json:"relay_url"`
		RelayToken string   `json:"relay_token"`
		ToolNames  []string `json:"tool_names"`
	}
	if err := json.Unmarshal(rewrittenRelays, &decoded); err != nil {
		t.Fatalf("unmarshal rewritten relays: %v", err)
	}
	if len(decoded) != 2 ||
		decoded[0].RelayURL != "https://mac-mini.tail1234.ts.net/v1/local-mcp-relay/relay-1" ||
		decoded[0].RelayToken != "tok1" ||
		decoded[1].RelayURL != "https://relay.example.com/v1/local-mcp-relay/relay-2" {
		t.Fatalf("unexpected rewritten relays: %+v", decoded)
	}

	// 3. CLI credential Lookup returns the reachable Tailscale Serve URL while Current keeps the stored Hub profile.
	token := "th_agent_" + strings.Repeat("a", 43)
	if _, err := cliStore.Put("tenant-1", "agent-1", clicredential.Profile{
		URL: "http://127.0.0.1:58799", TenantID: "tenant-1", AgentID: "agent-1",
	}, token, 1); err != nil {
		t.Fatalf("cliStore.Put: %v", err)
	}
	installation, err := cliStore.Lookup("tenant-1", "agent-1")
	if err != nil {
		t.Fatalf("cliStore.Lookup: %v", err)
	}
	if installation.Profile.URL != "https://mac-mini.tail1234.ts.net" {
		t.Fatalf("Lookup().Profile.URL = %q, want https://mac-mini.tail1234.ts.net", installation.Profile.URL)
	}
	stored, ok, err := cliStore.Current("tenant-1", "agent-1")
	if err != nil || !ok {
		t.Fatalf("cliStore.Current: ok=%v err=%v", ok, err)
	}
	if stored.Profile.URL != "http://127.0.0.1:58799" {
		t.Fatalf("Current().Profile.URL = %q, want raw stored loopback profile", stored.Profile.URL)
	}
}
