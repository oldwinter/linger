package webaccess

import (
	"context"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func setFlightMode(t *testing.T, enabled bool) {
	t.Helper()
	prev := airgap.Enabled()
	if _, err := airgap.SetEnabled(enabled, "test", false); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = airgap.SetEnabled(prev, "test", false) })
}

func TestBridgeAirgapBeforeDNSAndNetworkAudit(t *testing.T) {
	b, err := StartBridge(BridgeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = b.Close() }()
	withMockLookup(t, func(context.Context, string) ([]netip.Addr, error) {
		t.Error("unexpected DNS lookup")
		return nil, errors.New("unexpected lookup")
	})
	networkactivity.Device.Clear("")
	setFlightMode(t, true)
	before := airgap.BlockedCount()
	for _, operation := range []string{"search", "open", "login-open"} {
		req, _ := http.NewRequest(http.MethodPost, b.URL()+"/v1/web/"+operation, strings.NewReader(`{"query":"private-search-marker","url":"https://example.org/","channel":"anonymous_window"}`))
		req.Header.Set("Authorization", "Bearer "+b.token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s: %d", operation, resp.StatusCode)
		}
	}
	if _, err := publicOnlyDialContext(time.Second)(context.Background(), "tcp", "www.example.org:443"); !errors.Is(err, airgap.ErrBlocked) {
		t.Errorf("dial: %v", err)
	}
	if airgap.BlockedCount()-before != 4 {
		t.Error("missing air-gap audit records")
	}
	seen := map[string]bool{}
	for _, event := range networkactivity.Device.Snapshot("") {
		if event.Reason == networkactivity.ReasonBlockedByAirgap {
			seen[event.Source] = true
		}
		if strings.Contains(event.Target, "private-search-marker") {
			t.Error("audit leaked query")
		}
	}
	if !seen[networkactivity.SourceBrowser] || !seen[networkactivity.SourceSearch] {
		t.Fatalf("sources: %v", seen)
	}
}

func TestFreeSourcesNeverFollowRedirects(t *testing.T) {
	var followed atomic.Bool
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/html/":
			http.Redirect(w, r, "/internal", http.StatusFound)
		case "/rpc":
			http.Redirect(w, r, "/internal", http.StatusTemporaryRedirect)
		default:
			followed.Store(true)
		}
	}))
	defer redirect.Close()
	runner := NewFreeSearchRunner(FreeSearchOptions{Client: redirect.Client(), DuckDuckGoEndpoint: redirect.URL, YouMCPEndpoint: redirect.URL + "/rpc"})
	for _, source := range []string{"duckduckgo", "you"} {
		outcome := runner.Search(context.Background(), source, SearchRequest{Query: "test"})
		if outcome.Signal != SignalError || followed.Load() {
			t.Errorf("unsafe redirect for %s", source)
		}
	}
}

func TestBridgeCloseIdleSockets(t *testing.T) {
	b, err := StartBridge(BridgeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = b.Close() }()
	for _, endpoint := range []string{b.URL(), b.proxy.URL()} {
		conn, err := net.DialTimeout("tcp", strings.TrimPrefix(endpoint, "http://"), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = conn.Close() }()
	}
	start := time.Now()
	if err := b.Close(); err != nil || time.Since(start) > time.Second {
		t.Fatalf("slow bridge close: %v (%v)", time.Since(start), err)
	}
}

func TestProxyRejectsWrongPeerPortsAndDrainsConnections(t *testing.T) {
	p, err := startPublicProxy()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = p.Close() }()
	for _, method := range []string{"GET", "CONNECT"} {
		req := httptest.NewRequest(method, "http://example.org/", nil)
		req.Host = "example.org:443"
		w := httptest.NewRecorder()
		p.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("unowned %s returned %d", method, w.Code)
		}
	}
	managed, err := startProxyWithPeerCheck(func(*http.Request) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = managed.Close() }()
	for _, method := range []string{"GET", "CONNECT"} {
		req := httptest.NewRequest(method, "http://example.org:22/", nil)
		req.Host = "example.org:22"
		w := httptest.NewRecorder()
		managed.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Errorf("restricted port %s returned %d", method, w.Code)
		}
	}
	checkClosed := func(c net.Conn) {
		t.Helper()
		defer func() { _ = c.Close() }()
		_ = c.SetReadDeadline(time.Now().Add(time.Second))
		if _, err := c.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
			t.Errorf("proxy connection still open: %v", err)
		}
	}
	tracked, other := net.Pipe()
	defer p.trackConn(tracked)()
	setFlightMode(t, true)
	checkClosed(other)
	setFlightMode(t, false)
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	late, other := net.Pipe()
	defer p.trackConn(late)()
	checkClosed(other)
}

// Exercise OS socket ownership with a child that has the same launch
// shape as Chromium. The only destination is this test's loopback server.
func TestManagedProxyPeer(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" && runtime.GOOS != "windows" {
		t.Skip("unsupported platform")
	}
	if len(os.Args) > 2 && strings.HasPrefix(os.Args[len(os.Args)-1], "--proxy-server=") {
		endpoint := strings.TrimPrefix(os.Args[len(os.Args)-1], "--proxy-server=")
		resp, err := (&http.Client{Transport: &http.Transport{}, Timeout: 6 * time.Second}).Get(endpoint)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatal("browser child not recognized")
		}
		return
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !managedProxyPeer(r) {
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer srv.Close()
	profile := t.TempDir()
	defer registerBrowserProfile(profile, srv.URL)()
	cmd := exec.Command(os.Args[0], "-test.run=^TestManagedProxyPeer$", "--", "--user-data-dir="+profile, "--proxy-server="+srv.URL)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("peer check: %s %v", out, err)
	}
}

func TestSignedInRunCredentialAndBudgetIdentity(t *testing.T) {
	store, err := clicredential.Open(filepath.Join(t.TempDir(), "credentials"))
	if err != nil {
		t.Fatal(err)
	}
	token := "th_run_" + base64.RawURLEncoding.EncodeToString([]byte(`{"tenant_id":"t","agent_id":"a","run_id":"real","context_kind":"task","context_id":"verified"}`)) + ".signature"
	var mismatch atomic.Bool
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-TeamHub-Expected-Tenant-Id") != "t" || r.Header.Get("X-TeamHub-Expected-Agent-Id") != "a" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if mismatch.Load() {
			writeBridgeJSON(w, 200, map[string]any{"authorized": true, "site_domain": "example.org", "tenant_id": "t", "agent_id": "other"})
			return
		}
		writeBridgeJSON(w, 200, map[string]any{"authorized": true, "site_domain": "example.org", "tenant_id": "t", "agent_id": "a"})
	}))
	defer hub.Close()
	if _, err := store.Put("t", "a", clicredential.Profile{URL: hub.URL, TenantID: "t", AgentID: "a"}, "th_agent_"+strings.Repeat("a", 43), 1); err != nil {
		t.Fatal(err)
	}
	auth := NewTeamHubSiteAuthorizer(store, hub.Client())
	withMockBrowserExec(t, "fake")
	withMockLookup(t, func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	})
	launches := 0
	runner := NewLoginWindowRunner(LoginWindowOptions{Authorizer: auth, Budgets: NewSiteBudgetTracker("", SiteBudgetConfig{MaxPagesPerTask: 1}, nil), DesktopCheck: func([]string) error { return nil }, Preflight: func(_ context.Context, raw string, _ int) (*url.URL, error) { return url.Parse(raw) }, ReadWindow: func(_ context.Context, _, target string, _ []string) (windowSnapshot, error) {
		launches++
		return windowSnapshot{URL: target, Text: "short"}, nil
	}})
	req := LoginOpenRequest{AgentID: "a", TenantID: "t", AgentToken: token, URL: "https://example.org/docs", TaskID: "bogus", RunID: "bogus"}
	resp, err := runner.Open(context.Background(), req)
	if err != nil || resp.Signal != SignalShortBody || resp.TaskPagesUsed != 1 {
		t.Fatalf("authorized read: %+v %v", resp, err)
	}
	req.TaskID, req.RunID = "different", "different"
	if _, err := runner.Open(context.Background(), req); !errors.Is(err, ErrSiteBudgetExceeded) || launches != 1 {
		t.Fatalf("task not bound: launches=%d, err=%v", launches, err)
	}
	mismatch.Store(true)
	if _, _, err := auth.Verify(context.Background(), "t", "a", token, req.URL); !errors.Is(err, ErrSiteNotAuthorized) {
		t.Errorf("identity mismatch: %v", err)
	}
}

func TestVerifiedTaskKeyRejectsRestrictedRuns(t *testing.T) {
	for _, policy := range []string{`"external_non_owner":true`, `"policy_mode":"read_only_sweep"`, `"agent_id":"other"`} {
		payload := `{"tenant_id":"t","agent_id":"a","run_id":"r",` + policy + `}`
		req := LoginOpenRequest{TenantID: "t", AgentID: "a", AgentToken: "th_run_" + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"}
		if _, err := verifiedTaskKey(&req); !errors.Is(err, ErrSiteNotAuthorized) {
			t.Fatalf("expected restricted run to be rejected: %v", err)
		}
	}
}

func TestInvalidDocumentAndCancelledExtraction(t *testing.T) {
	for _, raw := range []string{"file:///invalid", "chrome://settings", "https://user:pass@example.org"} {
		guard := newCDPPageGuard()
		if err := guard.checkURL(context.Background(), raw, true); err == nil || !errors.Is(guard.documentBlockError(), err) {
			t.Errorf("missing block for %s", raw)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := evaluateDOMExtraction(ctx, nil, "", ""); !errors.Is(err, context.Canceled) {
		t.Errorf("canceled extraction: %v", err)
	}
}
