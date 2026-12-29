package mcpproxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestValidateExternalMCPURLBlocksSSRF(t *testing.T) {
	blocked := []string{
		"",
		"http://mcp.example.com/v1",
		"https://localhost/mcp",
		"https://sub.localhost/mcp",
		"https://printer.local/mcp",
		"https://service.internal/mcp",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://127.0.0.1/mcp",
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.5/mcp",
		"https://172.16.0.1/mcp",
		"https://192.168.1.10/mcp",
		"https://100.64.0.1/mcp",
		"https://[::1]/mcp",
		"https://[fc00::1]/mcp",
		"https://[fe80::1]/mcp",
		"https://user:pass@mcp.example.com/v1",
		"https://mcp.example.com/v1#frag",
		"ftp://mcp.example.com/v1",
	}
	for _, raw := range blocked {
		if _, err := ValidateExternalMCPURL(raw, false); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateExternalMCPURL(%q) err=%v, want ErrSSRFBlocked", raw, err)
		}
	}

	if parsed, err := ValidateExternalMCPURL("https://mcp.notion.com/mcp", false); err != nil || parsed.Host != "mcp.notion.com" {
		t.Fatalf("valid public HTTPS URL rejected: parsed=%v err=%v", parsed, err)
	}

	if IsPublicIP(netip.MustParseAddr("169.254.169.254")) {
		t.Fatal("AWS/GCP metadata IP must not be public")
	}
	if !IsPublicIP(netip.MustParseAddr("1.1.1.1")) {
		t.Fatal("1.1.1.1 must be classified as public")
	}
}

func TestValidateStdioServerAndSanitizeEnv(t *testing.T) {
	valid := StdioServerSpec{
		Name:     "filesystem_docs",
		Command:  "npx",
		Args:     []string{"-y", "@modelcontextprotocol/server-filesystem", "/workspace"},
		Env:      map[string]string{"MCP_LOG_LEVEL": "info"},
		Approved: true,
	}
	if err := ValidateStdioServer(valid); err != nil {
		t.Fatalf("valid stdio spec rejected: %v", err)
	}

	cases := []struct {
		name string
		spec StdioServerSpec
	}{
		{
			name: "unapproved",
			spec: StdioServerSpec{Name: "s1", Command: "npx", Args: []string{"pkg"}, Approved: false},
		},
		{
			name: "reserved_name",
			spec: StdioServerSpec{Name: "computer", Command: "npx", Approved: true},
		},
		{
			name: "shell_forbidden",
			spec: StdioServerSpec{Name: "s2", Command: "bash", Args: []string{"-c", "id"}, Approved: true},
		},
		{
			name: "path_separator_forbidden",
			spec: StdioServerSpec{Name: "s3", Command: "/usr/bin/node", Args: []string{"server.js"}, Approved: true},
		},
		{
			name: "node_eval_forbidden",
			spec: StdioServerSpec{Name: "s4", Command: "node", Args: []string{"-e", "process.exit(1)"}, Approved: true},
		},
		{
			name: "python_c_forbidden",
			spec: StdioServerSpec{Name: "s5", Command: "python3", Args: []string{"-c", "import os"}, Approved: true},
		},
		{
			name: "docker_privileged_forbidden",
			spec: StdioServerSpec{Name: "s6", Command: "docker", Args: []string{"run", "--privileged", "mcp/img"}, Approved: true},
		},
		{
			name: "docker_volume_forbidden",
			spec: StdioServerSpec{Name: "s7", Command: "docker", Args: []string{"run", "-v", "/:/host", "mcp/img"}, Approved: true},
		},
		{
			name: "ld_preload_forbidden",
			spec: StdioServerSpec{Name: "s8", Command: "npx", Env: map[string]string{"LD_PRELOAD": "/tmp/evil.so"}, Approved: true},
		},
		{
			name: "linger_env_forbidden",
			spec: StdioServerSpec{Name: "s9", Command: "npx", Env: map[string]string{"LINGER_SECRET": "x"}, Approved: true},
		},
	}
	for _, tc := range cases {
		if err := ValidateStdioServer(tc.spec); !errors.Is(err, ErrStdioPolicyViolation) {
			t.Errorf("%s: err=%v, want ErrStdioPolicyViolation", tc.name, err)
		}
	}

	sanitized := SanitizeStdioEnv(
		map[string]string{
			"PATH":                  "/usr/bin",
			"HOME":                  "/tmp/home",
			"LINGER_SERVICE_TOKEN":  "secret-1",
			"TEAMHUB_TOKEN":         "secret-2",
			"ANTHROPIC_API_KEY":     "secret-3",
			"OPENAI_API_KEY":        "secret-4",
			"DYLD_INSERT_LIBRARIES": "/tmp/bad.dylib",
		},
		map[string]string{
			"CUSTOM_TOKEN": "ok-value",
			"LD_PRELOAD":   "/tmp/evil.so",
		},
	)
	if sanitized["PATH"] != "/usr/bin" || sanitized["CUSTOM_TOKEN"] != "ok-value" {
		t.Fatalf("expected safe keys preserved, got %v", sanitized)
	}
	for _, secretKey := range []string{"LINGER_SERVICE_TOKEN", "TEAMHUB_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"} {
		if _, exists := sanitized[secretKey]; exists {
			t.Errorf("sanitized env leaked forbidden key %q", secretKey)
		}
	}
}

func TestSetRevokeCancelsOnlyTargetServer(t *testing.T) {
	targetCanceled := make(chan struct{})
	targetStarted := make(chan struct{})
	targetUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: ok\n\n"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-targetStarted:
		default:
			close(targetStarted)
		}
		<-r.Context().Done()
		select {
		case <-targetCanceled:
		default:
			close(targetCanceled)
		}
	}))
	defer targetUpstream.Close()

	siblingUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{}}`))
	}))
	defer siblingUpstream.Close()

	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{
		{Name: "revoked_srv", RelayURL: targetUpstream.URL, RelayToken: strings.Repeat("a", 32), ExpiresAt: time.Now().Add(time.Minute)},
		{Name: "kept_srv", RelayURL: siblingUpstream.URL, RelayToken: strings.Repeat("b", 32), ExpiresAt: time.Now().Add(time.Minute)},
	}), OperationIdentity{OperationID: "op-1", ExecutionLeaseID: "lease-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()

	revokedURL := localServerURL(t, set.Config(), "revoked_srv")
	keptURL := localServerURL(t, set.Config(), "kept_srv")

	go func() {
		resp, reqErr := http.Get(revokedURL)
		if reqErr == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
	}()

	select {
	case <-targetStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for revoked_srv stream start")
	}

	if err := set.Revoke("revoked_srv"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-targetCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("revoked_srv in-flight request was not canceled")
	}

	if strings.Contains(string(set.Config()), "revoked_srv") {
		t.Fatalf("revoked_srv still present in Set.Config(): %s", string(set.Config()))
	}
	req, _ := http.NewRequest(http.MethodPost, keptURL, strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("sibling server failed after target revoke: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sibling status=%d, want 200", resp.StatusCode)
	}
}

func TestSSRFAndStdioAdversarialHardening(t *testing.T) {
	blockedURLs := []string{
		"https://localhost../mcp",
		"https://2130706433/mcp",
		"https://0x7f000001/mcp",
		"https://0177.0.0.1/mcp",
		"https://127.1/mcp",
		"https://[::127.0.0.1]/mcp",
		"https://[::ffff:127.0.0.1]/mcp",
		"https://[::ffff:7f00:1]/mcp",
		"https://[::ffff:0:127.0.0.1]/mcp",
		"https://[2002:7f00:1::]/mcp",
		"https://[2001::1]/mcp",
		"https://[100::1]/mcp",
		"https://[2001:2::1]/mcp",
		"https://[2001:10::1]/mcp",
		"https://[2001:20::1]/mcp",
		"https://192.88.99.1/mcp",
		"https://[fe80::1%25eth0]/mcp",
	}
	for _, raw := range blockedURLs {
		if _, err := ValidateExternalMCPURL(raw, false); !errors.Is(err, ErrSSRFBlocked) {
			t.Errorf("ValidateExternalMCPURL(%q) err=%v, want ErrSSRFBlocked", raw, err)
		}
	}

	blockedStdio := []StdioServerSpec{
		{Name: "s1", Command: "node", Args: []string{"--print=process.env"}, Approved: true},
		{Name: "s2", Command: "node", Args: []string{"-pe", "1"}, Approved: true},
		{Name: "s3", Command: "node", Args: []string{"-r", "./evil.js", "idx.js"}, Approved: true},
		{Name: "s4", Command: "python3", Args: []string{"-cimport os"}, Approved: true},
		{Name: "s5", Command: "python3", Args: []string{"-uc", "import os"}, Approved: true},
		{Name: "s6", Command: "deno", Args: []string{"eval", "1"}, Approved: true},
		{Name: "s7", Command: "npx", Args: []string{"-c", "id"}, Approved: true},
		{Name: "s8", Command: "docker", Args: []string{"run", "--pid", "host", "img"}, Approved: true},
		{Name: "s9", Command: "docker", Args: []string{"run", "--network", "host", "img"}, Approved: true},
		{Name: "s10", Command: "docker", Args: []string{"run", "-v/:/host", "img"}, Approved: true},
		{Name: "s11", Command: "docker", Args: []string{"run", "--cap-add=SYS_ADMIN", "img"}, Approved: true},
		{Name: "s12", Command: "docker", Args: []string{"-H", "unix:///var/run/docker.sock", "ps"}, Approved: true},
		{Name: "s13", Command: "npx", Env: map[string]string{"DOCKER_HOST": "tcp://127.0.0.1:2375"}, Approved: true},
		{Name: "s14", Command: "npx", Env: map[string]string{"PATH": "/tmp/evil"}, Approved: true},
	}
	for _, spec := range blockedStdio {
		if err := ValidateStdioServer(spec); !errors.Is(err, ErrStdioPolicyViolation) {
			t.Errorf("ValidateStdioServer(%+v) err=%v, want ErrStdioPolicyViolation", spec, err)
		}
	}
}

func TestSetConcurrencyRace(t *testing.T) {
	// Verify Set mutex guards concurrent Config/LocalToolNames/ComputerEndpoints
	// reads against real AddLocal and Revoke mutations.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{
		{Name: "revoked_srv", RelayURL: upstream.URL, RelayToken: strings.Repeat("a", 32), ExpiresAt: time.Now().Add(time.Minute)},
		{Name: "kept_srv", RelayURL: upstream.URL, RelayToken: strings.Repeat("b", 32), ExpiresAt: time.Now().Add(time.Minute)},
	}), OperationIdentity{OperationID: "op-race", ExecutionLeaseID: "lease-race"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = set.Close() }()

	var closedLocals atomic.Int32
	localBindings := []LocalBinding{
		{
			Name:      "computer",
			URL:       "http://127.0.0.1:18081/mcp",
			ToolNames: []string{"click"},
			WaitReady: func(context.Context) error { return nil },
			Close: func() error {
				closedLocals.Add(1)
				return nil
			},
		},
		{
			Name:      "local_extra",
			URL:       "http://127.0.0.1:18082/mcp",
			ToolNames: []string{"ping"},
			WaitReady: func(context.Context) error { return nil },
			Close: func() error {
				closedLocals.Add(1)
				return nil
			},
		},
	}

	start := make(chan struct{})
	errCh := make(chan error, 8)
	var wg sync.WaitGroup

	// Concurrent readers exercising Config, LocalToolNames, and ComputerEndpoints.
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for range 50 {
				cfg := set.Config()
				if !json.Valid(cfg) {
					errCh <- fmt.Errorf("Config returned invalid JSON: %s", string(cfg))
					return
				}
				_ = set.LocalToolNames()
				_ = set.ComputerEndpoints()
			}
		}()
	}

	// Concurrent writer mutating s.config and s.local via AddLocal.
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		for _, binding := range localBindings {
			if addErr := set.AddLocal(binding); addErr != nil {
				errCh <- fmt.Errorf("AddLocal(%s): %w", binding.Name, addErr)
				return
			}
		}
	}()

	// Concurrent writer mutating s.proxies and s.config via Revoke (both live and missing).
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if revErr := set.Revoke("revoked_srv"); revErr != nil {
			errCh <- fmt.Errorf("Revoke(revoked_srv): %w", revErr)
			return
		}
		if revErr := set.Revoke("missing"); revErr != nil {
			errCh <- fmt.Errorf("Revoke(missing): %w", revErr)
			return
		}
	}()

	close(start)
	wg.Wait()
	close(errCh)
	for goroutineErr := range errCh {
		t.Fatalf("concurrent Set operation failed: %v", goroutineErr)
	}

	// Verify deterministic post-loop Config, LocalToolNames, and ComputerEndpoints state.
	var doc struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &doc); err != nil {
		t.Fatalf("unmarshal final Config: %v", err)
	}
	for _, wantPresent := range []string{"kept_srv", "computer", "local_extra"} {
		if _, ok := doc.Servers[wantPresent]; !ok {
			t.Fatalf("expected server %q in final Config, got %s", wantPresent, string(set.Config()))
		}
	}
	for _, wantAbsent := range []string{"revoked_srv", "missing"} {
		if _, ok := doc.Servers[wantAbsent]; ok {
			t.Fatalf("unexpected server %q in final Config: %s", wantAbsent, string(set.Config()))
		}
	}
	if len(doc.Servers) != 3 {
		t.Fatalf("final Config server count = %d, want 3 (%s)", len(doc.Servers), string(set.Config()))
	}

	gotTools := set.LocalToolNames()
	wantTools := []string{"mcp__computer__click", "mcp__local_extra__ping"}
	if len(gotTools) != len(wantTools) || gotTools[0] != wantTools[0] || gotTools[1] != wantTools[1] {
		t.Fatalf("LocalToolNames() = %v, want %v", gotTools, wantTools)
	}

	gotEndpoints := set.ComputerEndpoints()
	if len(gotEndpoints) != 1 || gotEndpoints[0].Name != "computer" || gotEndpoints[0].URL != "http://127.0.0.1:18081/mcp" {
		t.Fatalf("ComputerEndpoints() = %+v, want single computer endpoint", gotEndpoints)
	}

	if err := set.Close(); err != nil {
		t.Fatalf("set.Close(): %v", err)
	}
	if got := closedLocals.Load(); got != 2 {
		t.Fatalf("closed local bindings = %d, want 2", got)
	}
}
