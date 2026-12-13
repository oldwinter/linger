package mcpproxy

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCredentialProxyInjectsSecretsWithoutLeakingToAgent(t *testing.T) {
	const realSecret = "sk-live-super-secret-upstream-token-987654"
	const realAPIKey = "api-key-hidden-value-12345"

	receivedHeaders := make(chan http.Header, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedHeaders <- r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"search"}]}}`))
	}))
	defer upstream.Close()

	cp, err := NewCredentialProxy(WithAllowUnsafeTargetsForTest())
	if err != nil {
		t.Fatal(err)
	}
	defer cp.Close()

	endpoint, err := cp.Register(CredentialServerSpec{
		ID:          "mcp_sentry",
		Name:        "sentry",
		Transport:   "streamable_http",
		UpstreamURL: upstream.URL + "/mcp",
		AuthHeaders: map[string]string{
			"Authorization": "Bearer " + realSecret,
			"X-API-Key":     realAPIKey,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify zero secret leakage in the returned endpoint and generated MCP config.
	encodedConfig, err := json.Marshal(endpoint.MCPConfigEntry())
	if err != nil {
		t.Fatal(err)
	}
	configStr := string(encodedConfig)
	if strings.Contains(configStr, realSecret) || strings.Contains(configStr, realAPIKey) {
		t.Fatalf("MCP config leaked upstream secret: %s", configStr)
	}
	if !strings.Contains(endpoint.LocalURL, "127.0.0.1") {
		t.Fatalf("expected loopback URL, got %q", endpoint.LocalURL)
	}
	if endpoint.SessionToken == "" || endpoint.SessionToken == realSecret {
		t.Fatalf("unexpected session token: %q", endpoint.SessionToken)
	}

	// Missing or invalid session token must be rejected without touching upstream.
	unauthReq, _ := http.NewRequest(http.MethodPost, endpoint.LocalURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing token status=%d, want 401", unauthResp.StatusCode)
	}

	wrongReq, _ := http.NewRequest(http.MethodPost, endpoint.LocalURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	wrongReq.Header.Set("Content-Type", "application/json")
	wrongReq.Header.Set("Authorization", "Bearer wrong-token")
	wrongResp, err := http.DefaultClient.Do(wrongReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = wrongResp.Body.Close()
	if wrongResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong token status=%d, want 401", wrongResp.StatusCode)
	}

	// Valid session token forwards and dynamically injects real upstream secrets.
	req, _ := http.NewRequest(http.MethodPost, endpoint.LocalURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+endpoint.SessionToken)
	req.Header.Set("Cookie", "spoof=1")
	req.Header.Set("X-Forwarded-For", "1.2.3.4")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("proxy status=%d body=%s", resp.StatusCode, string(bodyBytes))
	}
	if strings.Contains(string(bodyBytes), realSecret) {
		t.Fatalf("response unexpectedly contained real secret")
	}

	hdrs := <-receivedHeaders
	if hdrs.Get("Authorization") != "Bearer "+realSecret {
		t.Fatalf("upstream Authorization=%q, want injected bearer token", hdrs.Get("Authorization"))
	}
	if hdrs.Get("X-API-Key") != realAPIKey {
		t.Fatalf("upstream X-API-Key=%q, want %q", hdrs.Get("X-API-Key"), realAPIKey)
	}
	if strings.Contains(hdrs.Get("Authorization"), endpoint.SessionToken) {
		t.Fatalf("upstream leaked loopback session token")
	}
	if hdrs.Get("Cookie") != "" || hdrs.Get("X-Forwarded-For") != "" {
		t.Fatalf("upstream received stripped headers: %v", hdrs)
	}
}

func TestCredentialProxyRevokeCancelsInFlightStreamAndBlocksSubsequentCalls(t *testing.T) {
	started := make(chan struct{})
	upstreamCanceled := make(chan struct{})
	var upstreamHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: {\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n\n"))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case <-started:
		default:
			close(started)
		}
		<-r.Context().Done()
		select {
		case <-upstreamCanceled:
		default:
			close(upstreamCanceled)
		}
	}))
	defer upstream.Close()

	cp, err := NewCredentialProxy(WithAllowUnsafeTargetsForTest())
	if err != nil {
		t.Fatal(err)
	}
	defer cp.Close()

	endpoint, err := cp.Register(CredentialServerSpec{
		ID:          "mcp_live_stream",
		Name:        "stream_srv",
		Transport:   "sse",
		UpstreamURL: upstream.URL + "/sse",
		AuthHeaders: map[string]string{"Authorization": "Bearer secret-stream-key"},
	})
	if err != nil {
		t.Fatal(err)
	}

	clientDone := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodGet, endpoint.LocalURL, nil)
		req.Header.Set("Authorization", "Bearer "+endpoint.SessionToken)
		resp, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			clientDone <- reqErr
			return
		}
		defer resp.Body.Close()
		_, copyErr := io.Copy(io.Discard, resp.Body)
		clientDone <- copyErr
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for SSE stream to reach upstream")
	}

	if revoked := cp.Revoke("mcp_live_stream"); !revoked {
		t.Fatal("expected Revoke to report active route removed")
	}

	select {
	case <-upstreamCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight upstream request was not canceled after Revoke")
	}
	select {
	case <-clientDone:
	case <-time.After(3 * time.Second):
		t.Fatal("client SSE stream did not terminate after Revoke")
	}

	// Subsequent request must immediately return 404 and never hit upstream.
	afterReq, _ := http.NewRequest(http.MethodGet, endpoint.LocalURL, nil)
	afterReq.Header.Set("Authorization", "Bearer "+endpoint.SessionToken)
	afterResp, err := http.DefaultClient.Do(afterReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = afterResp.Body.Close()
	if afterResp.StatusCode != http.StatusNotFound {
		t.Fatalf("post-revoke status=%d, want 404", afterResp.StatusCode)
	}
	if hits := upstreamHits.Load(); hits != 1 {
		t.Fatalf("upstream hits=%d, want 1", hits)
	}
}

func TestCredentialProxyExpiredSessionRejected(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	current := now
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	cp, err := NewCredentialProxy(
		WithAllowUnsafeTargetsForTest(),
		WithCredentialProxyClock(func() time.Time { return current }),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer cp.Close()

	ep, err := cp.Register(CredentialServerSpec{
		ID:          "mcp_short",
		Name:        "short_lived",
		UpstreamURL: upstream.URL,
		ExpiresAt:   now.Add(5 * time.Minute),
	})
	if err != nil {
		t.Fatal(err)
	}

	// Advance past expiry.
	current = now.Add(6 * time.Minute)
	req, _ := http.NewRequest(http.MethodGet, ep.LocalURL, nil)
	req.Header.Set("Authorization", "Bearer "+ep.SessionToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired token status=%d, want 401", resp.StatusCode)
	}
}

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

func TestCredentialProxyStripsNominatedHeadersAndSetConcurrencyRace(t *testing.T) {
	var seenConnectionNominated, seenLinger string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenConnectionNominated = r.Header.Get("X-Hop-Secret")
		seenLinger = r.Header.Get("X-Linger-Smuggled")
		w.Header().Set("Connection", "X-Resp-Hop")
		w.Header().Set("X-Resp-Hop", "drop-me")
		w.Header().Set("X-Linger-Internal", "drop-me")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{}}`))
	}))
	defer upstream.Close()

	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	proxy, err := NewCredentialProxy(
		WithAllowUnsafeTargetsForTest(),
		WithCredentialProxyClock(func() time.Time { return now }),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	if _, err := proxy.Register(CredentialServerSpec{
		ID:          "../bad",
		Name:        "srv",
		UpstreamURL: upstream.URL,
	}); err == nil {
		t.Fatal("expected invalid server ID to be rejected")
	}

	ep, err := proxy.Register(CredentialServerSpec{
		ID:          "srv_1",
		Name:        "srv_one",
		UpstreamURL: upstream.URL,
		AuthHeaders: map[string]string{"X-API-Key": "secret-val"},
		ExpiresAt:   now.Add(time.Minute),
	})
	if err != nil {
		t.Fatal(err)
	}

	req, _ := http.NewRequest(http.MethodPost, ep.LocalURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	req.Header.Set("Authorization", "Bearer "+ep.SessionToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connection", "X-Hop-Secret")
	req.Header.Set("X-Hop-Secret", "should-be-stripped")
	req.Header.Set("X-Linger-Smuggled", "should-be-stripped")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	if seenConnectionNominated != "" || seenLinger != "" {
		t.Fatalf("smuggled request headers reached upstream: hop=%q linger=%q", seenConnectionNominated, seenLinger)
	}
	if resp.Header.Get("X-Resp-Hop") != "" || resp.Header.Get("X-Linger-Internal") != "" {
		t.Fatalf("internal or hop-by-hop response headers leaked: %+v", resp.Header)
	}

	// Verify Set mutex guards concurrent Config/AddCredentialEndpoint/LocalToolNames/Revoke.
	set, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-race", ExecutionLeaseID: "lease-race"})
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()

	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 20 {
			_ = set.Config()
			_ = set.LocalToolNames()
			_ = set.ComputerEndpoints()
		}
	}()
	if err := set.AddCredentialEndpoint(ep); err != nil {
		t.Fatalf("AddCredentialEndpoint: %v", err)
	}
	_ = set.Revoke("nonexistent")
	<-done
}

func TestCredentialProxyRevokeDuringBodyReadReturnsServiceUnavailable(t *testing.T) {
	cp, err := NewCredentialProxy(WithAllowUnsafeTargetsForTest())
	if err != nil {
		t.Fatal(err)
	}
	defer cp.Close()

	ep, err := cp.Register(CredentialServerSpec{
		ID:          "srv_body_cancel",
		Name:        "body_cancel",
		UpstreamURL: "http://127.0.0.1:1/mcp",
	})
	if err != nil {
		t.Fatal(err)
	}

	body := &cancelInterruptBody{
		readStarted: make(chan struct{}),
		closed:      make(chan struct{}),
	}
	req := httptest.NewRequest(http.MethodPost, credentialRoutePrefix+"srv_body_cancel", body)
	req.Header.Set("Authorization", "Bearer "+ep.SessionToken)
	req.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		cp.serveHTTP(recorder, req)
	}()

	select {
	case <-body.readStarted:
	case <-time.After(time.Second):
		t.Fatal("credential proxy handler did not start reading request body")
	}
	if !cp.Revoke("srv_body_cancel") {
		t.Fatal("expected Revoke to cancel active route")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("credential proxy handler did not return after route revocation")
	}
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("credential proxy cancelled during body read returned status=%d, want 503", recorder.Code)
	}
}
