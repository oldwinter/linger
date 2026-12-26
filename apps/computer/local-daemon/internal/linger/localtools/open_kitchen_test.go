package localtools

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	_ "modernc.org/sqlite"
)

func TestSanitizeOpenKitchenDisplayURLStripsSecretsAndQueryParams(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw        string
		wantURL    string
		wantDomain string
	}{
		{
			raw:        "https://user:pass@app.github.com:443/login?oauth_token=secret&next=/repo#frag",
			wantURL:    "https://app.github.com/login",
			wantDomain: "github.com",
		},
		{
			raw:        "http://127.0.0.1:8080/dashboard?key=123",
			wantURL:    "http://127.0.0.1:8080/dashboard",
			wantDomain: "127.0.0.1",
		},
		{
			raw:        "https://example.org/",
			wantURL:    "https://example.org",
			wantDomain: "example.org",
		},
		{
			raw:        "about:blank",
			wantURL:    "about:blank",
			wantDomain: "",
		},
		{
			raw:        "file:///etc/passwd",
			wantURL:    "",
			wantDomain: "",
		},
	}
	for _, tc := range cases {
		gotURL, gotDomain := SanitizeOpenKitchenDisplayURL(tc.raw)
		if gotURL != tc.wantURL || gotDomain != tc.wantDomain {
			t.Errorf("SanitizeOpenKitchenDisplayURL(%q) = (%q, %q), want (%q, %q)", tc.raw, gotURL, gotDomain, tc.wantURL, tc.wantDomain)
		}
	}
}

func TestDetectOpenKitchenBlockerCoversAllFiveCheckpointKinds(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		url       string
		snapshot  string
		frames    []string
		wantKind  OpenKitchenBlockerKind
		wantFound bool
	}{
		{
			name:      "captcha via cloudflare turnstile iframe",
			url:       "https://shop.example.com/checkout?token=xyz",
			snapshot:  "- iframe [ref=e1]:\n  - /url: https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile",
			wantKind:  OpenKitchenBlockerCaptcha,
			wantFound: true,
		},
		{
			name:      "captcha via recaptcha frameURLs",
			url:       "https://portal.example.com/submit",
			frames:    []string{"https://www.google.com/recaptcha/api2/anchor?k=123"},
			wantKind:  OpenKitchenBlockerCaptcha,
			wantFound: true,
		},
		{
			name:      "two factor via url path",
			url:       "https://github.com/sessions/two-factor/app",
			snapshot:  "- textbox \"Authentication code\"",
			wantKind:  OpenKitchenBlockerTwoFactor,
			wantFound: true,
		},
		{
			name:      "passkey / sso via google oauth redirect",
			url:       "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
			snapshot:  "- heading \"Sign in\"",
			wantKind:  OpenKitchenBlockerPasskeySSO,
			wantFound: true,
		},
		{
			name:      "passkey via webauthn path",
			url:       "https://example.com/auth/webauthn/verify",
			snapshot:  "- button \"Use Passkey\"",
			wantKind:  OpenKitchenBlockerPasskeySSO,
			wantFound: true,
		},
		{
			name:      "qr login via wechat qrconnect",
			url:       "https://open.weixin.qq.com/connect/qrconnect?appid=wx123",
			snapshot:  "- img \"QR Code\"",
			wantKind:  OpenKitchenBlockerQRCode,
			wantFound: true,
		},
		{
			name:      "login form via password input",
			url:       "https://app.example.com/login",
			snapshot:  "- textbox \"Email\"\n- textbox \"Password\"",
			wantKind:  OpenKitchenBlockerLoginForm,
			wantFound: true,
		},
		{
			name:      "normal docs page has no blocker",
			url:       "https://docs.example.com/guide/getting-started",
			snapshot:  "- heading \"Getting Started\"\n- link \"Next\"",
			wantFound: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := DetectOpenKitchenBlocker(tc.url, tc.snapshot, tc.frames)
			if !tc.wantFound {
				if got != nil {
					t.Fatalf("DetectOpenKitchenBlocker = %+v, want nil", got)
				}
				return
			}
			if got == nil {
				t.Fatalf("DetectOpenKitchenBlocker = nil, want kind %q", tc.wantKind)
			}
			if got.Kind != tc.wantKind {
				t.Fatalf("Kind = %q, want %q (reason=%q)", got.Kind, tc.wantKind, got.ReasonCode)
			}
			if strings.Contains(got.DisplayURL, "?") {
				t.Fatalf("DisplayURL leaked query params: %q", got.DisplayURL)
			}
		})
	}
}

func TestOpenKitchenMockCDPFrameInputAndCookieManagement(t *testing.T) {
	t.Parallel()
	var (
		mu             sync.Mutex
		methodsCalled  []string
		deletedCookies []string
		clearedOrigins []string
	)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/page/p1"
			_ = json.NewEncoder(w).Encode([]cdpPageTarget{{
				ID:                   "p1",
				Type:                 "page",
				Title:                "Example Sign In",
				URL:                  "https://app.example.com/login?secret=1",
				WebSocketDebuggerURL: wsURL,
			}})
		case "/devtools/page/p1":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				_, raw, err := conn.ReadMessage()
				if err != nil {
					return
				}
				var req struct {
					ID     int            `json:"id"`
					Method string         `json:"method"`
					Params map[string]any `json:"params"`
				}
				if json.Unmarshal(raw, &req) != nil {
					return
				}
				mu.Lock()
				methodsCalled = append(methodsCalled, req.Method)
				if req.Method == "Storage.clearDataForOrigin" {
					if o, ok := req.Params["origin"].(string); ok {
						clearedOrigins = append(clearedOrigins, o)
					}
				}
				if req.Method == "Network.deleteCookies" {
					if n, ok := req.Params["name"].(string); ok {
						deletedCookies = append(deletedCookies, n)
					}
				}
				mu.Unlock()

				var result any = map[string]any{}
				switch req.Method {
				case "Page.getLayoutMetrics":
					result = map[string]any{
						"cssVisualViewport": map[string]any{"clientWidth": 1024, "clientHeight": 640},
					}
				case "Page.captureScreenshot":
					result = map[string]any{
						"data": base64.StdEncoding.EncodeToString([]byte{0xff, 0xd8, 0xff, 0xd9}),
					}
				case "Network.getAllCookies":
					result = map[string]any{
						"cookies": []map[string]any{
							{"name": "sid", "domain": ".example.com", "path": "/"},
							{"name": "other", "domain": "other.org", "path": "/"},
						},
					}
				}
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": result})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	frame, err := captureOpenKitchenFrame(t.Context(), srv.URL)
	if err != nil {
		t.Fatalf("captureOpenKitchenFrame: %v", err)
	}
	if !strings.HasPrefix(frame.DataURL, "data:image/jpeg;base64,") || frame.Width != 1024 || frame.Height != 640 {
		t.Fatalf("unexpected frame: %+v", frame)
	}

	if err := bringOpenKitchenTargetToFront(t.Context(), srv.URL, ""); err != nil {
		t.Fatalf("bringOpenKitchenTargetToFront: %v", err)
	}
	if err := dispatchOpenKitchenInput(t.Context(), srv.URL, OpenKitchenTakeoverInput{Type: "click", X: 120, Y: 240}); err != nil {
		t.Fatalf("dispatch click: %v", err)
	}
	if err := dispatchOpenKitchenInput(t.Context(), srv.URL, OpenKitchenTakeoverInput{Type: "type", Text: "hello"}); err != nil {
		t.Fatalf("dispatch type: %v", err)
	}

	counts, err := inspectOpenKitchenCookieDomains(t.Context(), srv.URL)
	if err != nil {
		t.Fatalf("inspectOpenKitchenCookieDomains: %v", err)
	}
	if counts["example.com"] != 1 || counts["other.org"] != 1 {
		t.Fatalf("cookie counts = %+v, want example.com=1 and other.org=1", counts)
	}

	if err := clearOpenKitchenSiteViaCDP(t.Context(), srv.URL, "example.com"); err != nil {
		t.Fatalf("clearOpenKitchenSiteViaCDP: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(clearedOrigins) == 0 || len(deletedCookies) != 1 || deletedCookies[0] != "sid" {
		t.Fatalf("unexpected clear calls: origins=%v deletedCookies=%v methods=%v", clearedOrigins, deletedCookies, methodsCalled)
	}
}

func TestOpenKitchenTakeoverLifecyclePauseResumeAndEmergencyStop(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakePW := filepath.Join(t.TempDir(), "cli.js")
	if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fakePW,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	var broughtFront bool
	var dispatched []OpenKitchenTakeoverInput
	m.openKitchen.captureFrameFn = func(context.Context, string) (*openKitchenCapturedFrame, error) {
		return &openKitchenCapturedFrame{
			DataURL:        "data:image/jpeg;base64,/9j/2Q==",
			Width:          1280,
			Height:         800,
			ViewportWidth:  1280,
			ViewportHeight: 800,
			URL:            "https://github.com/login?next=/dashboard",
			Title:          "Sign in to GitHub",
		}, nil
	}
	m.openKitchen.bringFrontFn = func(context.Context, string, string) error {
		broughtFront = true
		return nil
	}
	m.openKitchen.dispatchInputFn = func(_ context.Context, _ string, input OpenKitchenTakeoverInput) error {
		dispatched = append(dispatched, input)
		return nil
	}

	opCtx, cancel := context.WithCancel(t.Context())
	doneCh := make(chan struct{})
	nb := &nativeBrowser{
		endpoint: "http://127.0.0.1:19999",
		stop: func() {
			select {
			case <-doneCh:
			default:
				close(doneCh)
			}
		},
		done: doneCh,
	}
	m.mu.Lock()
	m.browsers["agent-1"] = nb
	m.mu.Unlock()

	op := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-1", ScopeID: "room-1", ExecutionRunRef: "run-1"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-takeover-1"},
		ctx:             opCtx,
		cancel:          cancel,
		nativeBrowser:   nb,
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}

	// 1. Enter needs_takeover and pause the gate.
	blocker := DetectOpenKitchenBlocker("https://github.com/login?next=/dashboard", "- textbox \"Password\"", nil)
	if blocker == nil || blocker.Kind != OpenKitchenBlockerLoginForm {
		t.Fatalf("expected login_form blocker, got %+v", blocker)
	}
	m.openKitchen.EnterNeedsTakeover(t.Context(), op, blocker)
	op.openKitchenGate.SetPaused(true)

	waitDone := make(chan error, 1)
	go func() {
		_, resumed, waitErr := op.openKitchenGate.Wait(opCtx)
		if waitErr != nil {
			waitDone <- waitErr
			return
		}
		if !resumed {
			waitDone <- errors.New("expected resumed=true")
			return
		}
		waitDone <- nil
	}()

	// Wait until the waiter goroutine has entered pauseGate.Wait and captured
	// the pause channel so ResumeTakeover cannot race ahead of it on loaded hosts.
	deadline := time.Now().Add(2 * time.Second)
	for op.openKitchenGate.waiters.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for goroutine to enter pauseGate.Wait")
		}
		runtime.Gosched()
	}

	// Verify HTTP GET /open-kitchen/state exposes needs_takeover + sanitized URL.
	handler := m.OpenKitchenHTTPHandler()
	req := httptest.NewRequest(http.MethodGet, "/open-kitchen/state", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /open-kitchen/state status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var env struct {
		OK   bool                `json:"ok"`
		Data OpenKitchenSnapshot `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("decode state response: err=%v body=%s", err, rec.Body.String())
	}
	if len(env.Data.Sessions) != 1 || env.Data.Sessions[0].State != OpenKitchenStateNeedsTakeover {
		t.Fatalf("unexpected state snapshot: %+v", env.Data)
	}
	if strings.Contains(env.Data.Sessions[0].DisplayURL, "next=") {
		t.Fatalf("query param leaked in display_url: %q", env.Data.Sessions[0].DisplayURL)
	}

	// 2. Click "Take over" -> transitions to user_taking_over and brings window forward.
	startReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/sessions/op-takeover-1/takeover/start", strings.NewReader("{}"))
	startRec := httptest.NewRecorder()
	handler.ServeHTTP(startRec, startReq)
	if startRec.Code != http.StatusOK || !broughtFront {
		t.Fatalf("takeover/start status=%d broughtFront=%v body=%s", startRec.Code, broughtFront, startRec.Body.String())
	}

	// 3. Forward interactive click input during user_taking_over.
	inputBody := `{"type":"click","x":300,"y":220}`
	inputReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/sessions/op-takeover-1/takeover/input", strings.NewReader(inputBody))
	inputRec := httptest.NewRecorder()
	handler.ServeHTTP(inputRec, inputReq)
	if inputRec.Code != http.StatusOK || len(dispatched) != 1 {
		t.Fatalf("takeover/input status=%d dispatched=%+v body=%s", inputRec.Code, dispatched, inputRec.Body.String())
	}

	// 4. Click "Done, hand back" -> resumes paused wait goroutine seamlessly.
	resumeReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/sessions/op-takeover-1/takeover/resume", strings.NewReader("{}"))
	resumeRec := httptest.NewRecorder()
	handler.ServeHTTP(resumeRec, resumeReq)
	if resumeRec.Code != http.StatusOK {
		t.Fatalf("takeover/resume status=%d body=%s", resumeRec.Code, resumeRec.Body.String())
	}
	select {
	case waitErr := <-waitDone:
		if waitErr != nil {
			t.Fatalf("wait goroutine returned error: %v", waitErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for openKitchenGate to resume")
	}

	// 5. Click red Emergency Stop -> cancels op, closes browser cleanly, clears frame.
	stopReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/sessions/op-takeover-1/stop", strings.NewReader("{}"))
	stopRec := httptest.NewRecorder()
	handler.ServeHTTP(stopRec, stopReq)
	if stopRec.Code != http.StatusOK {
		t.Fatalf("stop status=%d body=%s", stopRec.Code, stopRec.Body.String())
	}
	if opCtx.Err() == nil {
		t.Fatal("expected operation context to be cancelled on emergency stop")
	}
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected nativeBrowser to be closed cleanly on emergency stop")
	}
	snap := m.openKitchen.Snapshot(true, 0)
	if snap.Sessions[0].State != OpenKitchenStateStopped || snap.Sessions[0].FrameDataURL != "" {
		t.Fatalf("expected stopped session with cleared frame, got %+v", snap.Sessions[0])
	}
}

func TestOpenKitchenFlightModeBlocksExternalBrowsingAndRecordsNetworkActivity(t *testing.T) {
	prev := airgap.Enabled()
	_, _ = airgap.SetEnabled(true, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test", false)
		networkactivity.Device.Clear("")
	})
	networkactivity.Device.Clear("")

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakePW := filepath.Join(t.TempDir(), "cli.js")
	if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fakePW,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	opCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	op := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-airgap", ScopeID: "room-airgap", ExecutionRunRef: "run-airgap"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-airgap-1"},
		ctx:             opCtx,
		cancel:          cancel,
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}

	_, callErr := op.browserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://news.example.com/world?secret=1"}`))
	if !errors.Is(callErr, ErrBrowserAirgapBlocked) {
		t.Fatalf("browserCall under Flight Mode err = %v, want ErrBrowserAirgapBlocked", callErr)
	}
	if got := BrowserCallNotRun(callErr); got != "browser_airgap_blocked" {
		t.Fatalf("BrowserCallNotRun = %q, want browser_airgap_blocked", got)
	}

	events := networkactivity.Device.Snapshot("")
	foundBlocked := false
	for _, ev := range events {
		if ev.Source == networkactivity.SourceBrowser &&
			ev.State == "blocked" &&
			ev.Reason == networkactivity.ReasonBlockedByAirgap &&
			ev.Target == "news.example.com" &&
			ev.Sent == 0 && ev.Received == 0 {
			foundBlocked = true
			break
		}
	}
	if !foundBlocked {
		t.Fatalf("expected 0-byte blocked_by_airgap browser event in networkactivity.Device, got %+v", events)
	}

	// Loopback URLs remain allowed by the airgap check itself.
	if err := op.checkBrowserAirgap("browser_navigate", json.RawMessage(`{"url":"http://127.0.0.1:4173/local"}`)); err != nil {
		t.Fatalf("loopback navigation should not be blocked by Flight Mode, got %v", err)
	}
}

func TestOpenKitchenProfileSiteSignOutAndClearAll(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory: stateDir,
		NodePath:       executable,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	// Seed an offline Chromium Cookies SQLite DB inside the isolated profile tree.
	cookieDir := filepath.Join(stateDir, "computer-tools", "browser-profiles", "agent-hash", "Default", "Network")
	if err := os.MkdirAll(cookieDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(cookieDir, "Cookies")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO cookies (host_key, name) VALUES ('.github.com', 'user_session'), ('docs.python.org', 'pref')`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	m.recordOpenKitchenVisitedSite("https://github.com/settings?tab=security")
	m.recordOpenKitchenVisitedSite("https://docs.python.org/3/")

	list := m.ListOpenKitchenProfileSites(t.Context())
	if !list.ProfileIsolated || len(list.Sites) != 2 {
		t.Fatalf("ListOpenKitchenProfileSites = %+v, want 2 isolated sites", list)
	}

	// Sign out of github.com only.
	handler := m.OpenKitchenHTTPHandler()
	clearOne := httptest.NewRequest(http.MethodPost, "/open-kitchen/profiles/sites/clear", bytes.NewBufferString(`{"domain":"github.com"}`))
	clearOneRec := httptest.NewRecorder()
	handler.ServeHTTP(clearOneRec, clearOne)
	if clearOneRec.Code != http.StatusOK {
		t.Fatalf("clear single site status=%d body=%s", clearOneRec.Code, clearOneRec.Body.String())
	}
	afterOne := m.ListOpenKitchenProfileSites(t.Context())
	if len(afterOne.Sites) != 1 || afterOne.Sites[0].Domain != "python.org" {
		t.Fatalf("after clearing github.com, sites = %+v, want only python.org", afterOne.Sites)
	}

	// Clear all sessions removes isolated profile directory and site index.
	clearAll := httptest.NewRequest(http.MethodPost, "/open-kitchen/profiles/sites/clear", bytes.NewBufferString(`{"clear_all":true}`))
	clearAllRec := httptest.NewRecorder()
	handler.ServeHTTP(clearAllRec, clearAll)
	if clearAllRec.Code != http.StatusOK {
		t.Fatalf("clear all status=%d body=%s", clearAllRec.Code, clearAllRec.Body.String())
	}
	afterAll := m.ListOpenKitchenProfileSites(t.Context())
	if len(afterAll.Sites) != 0 {
		t.Fatalf("after clear_all, sites = %+v, want empty", afterAll.Sites)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "computer-tools", "browser-profiles")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected browser-profiles directory removed, stat err = %v", err)
	}
}

func TestOpenKitchenSlimModeReportsPackNotInstalledAndSSEStreamsUpdates(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	srv := httptest.NewServer(m.OpenKitchenHTTPHandler())
	t.Cleanup(srv.Close)

	sseCtx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(sseCtx, http.MethodGet, srv.URL+"/open-kitchen/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	reader := bufio.NewReader(resp.Body)
	var dataLine string
	for range 5 {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			t.Fatalf("read SSE: %v", readErr)
		}
		if strings.HasPrefix(line, "data: ") {
			dataLine = strings.TrimSpace(strings.TrimPrefix(line, "data: "))
			break
		}
	}
	var snap OpenKitchenSnapshot
	if err := json.Unmarshal([]byte(dataLine), &snap); err != nil {
		t.Fatalf("unmarshal SSE snapshot %q: %v", dataLine, err)
	}
	if !snap.Available || snap.PackInstalled {
		t.Fatalf("Slim SSE snapshot = %+v, want Available=true PackInstalled=false", snap)
	}
}

func TestOpenKitchenFlightModeBlocksDataBlobNonNavToolsAndStopsManagedBrowsers(t *testing.T) {
	prev := airgap.Enabled()
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test", false)
		networkactivity.Device.Clear("")
	})
	networkactivity.Device.Clear("")

	// Verify Chromium launch flags carry a hard network fence under Flight Mode.
	fencedArgs := nativeBrowserLaunchArgs("/tmp/profile", true)
	joinedFenced := strings.Join(fencedArgs, " ")
	for _, flag := range []string{"--host-resolver-rules=", "--proxy-server=", "--proxy-bypass-list=", "--disable-quic"} {
		if !strings.Contains(joinedFenced, flag) {
			t.Fatalf("nativeBrowserLaunchArgs(airgap=true) missing %q: %v", flag, fencedArgs)
		}
	}
	normalArgs := nativeBrowserLaunchArgs("/tmp/profile", false)
	if strings.Contains(strings.Join(normalArgs, " "), "--host-resolver-rules=") {
		t.Fatalf("nativeBrowserLaunchArgs(airgap=false) unexpectedly set host-resolver-rules: %v", normalArgs)
	}

	// Verify data:, blob:, and empty URLs are NEVER treated as loopback/local.
	for _, blocked := range []string{
		"",
		"data:text/html,<script>fetch('https://evil.example')</script>",
		"blob:https://evil.example/1234",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"https://evil.example/",
	} {
		if isLoopbackOrLocalBrowserURL(blocked) {
			t.Fatalf("isLoopbackOrLocalBrowserURL(%q) = true, want false", blocked)
		}
	}
	for _, allowed := range []string{"about:blank", "http://127.0.0.1:4173/local", "http://localhost:8080", "http://[::1]:3000"} {
		if !isLoopbackOrLocalBrowserURL(allowed) {
			t.Fatalf("isLoopbackOrLocalBrowserURL(%q) = false, want true", allowed)
		}
	}

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakePW := filepath.Join(t.TempDir(), "cli.js")
	if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fakePW,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	// Create two active sessions before Flight Mode: one on an external URL and one with blank displayURL.
	extCtx, extCancel := context.WithCancel(t.Context())
	defer extCancel()
	blankCtx, blankCancel := context.WithCancel(t.Context())
	defer blankCancel()

	doneCh := make(chan struct{})
	nb := &nativeBrowser{
		endpoint: "http://127.0.0.1:19991",
		stop: func() {
			select {
			case <-doneCh:
			default:
				close(doneCh)
			}
		},
		done: doneCh,
	}
	m.mu.Lock()
	m.browsers["agent-live"] = nb
	m.mu.Unlock()

	extOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-live", ScopeID: "room-1"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-ext"},
		ctx:             extCtx,
		cancel:          extCancel,
		nativeBrowser:   nb,
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	blankOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-blank", ScopeID: "room-1"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-blank"},
		ctx:             blankCtx,
		cancel:          blankCancel,
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}

	m.openKitchen.RecordStepStart(extOp, "browser_navigate", json.RawMessage(`{"url":"https://evil.example/page"}`))
	m.openKitchen.RecordStepStart(blankOp, "browser_snapshot", json.RawMessage(`{}`))

	// Toggle Flight Mode ON -> must block BOTH external and blank-URL sessions, cancel both ops, and stop managed Chromium.
	_, _ = airgap.SetEnabled(true, "test", false)

	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected handleAirgapChanged(true) to stop managed Chromium")
	}
	if extCtx.Err() == nil || blankCtx.Err() == nil {
		t.Fatalf("expected both external and blank sessions cancelled: extErr=%v blankErr=%v", extCtx.Err(), blankCtx.Err())
	}
	snap := m.openKitchen.Snapshot(true, 0)
	states := map[string]OpenKitchenState{}
	for _, s := range snap.Sessions {
		states[s.SessionID] = s.State
	}
	if states["op-ext"] != OpenKitchenStateAirgapBlocked || states["op-blank"] != OpenKitchenStateAirgapBlocked {
		t.Fatalf("expected both sessions airgap_blocked, got %+v", states)
	}

	// Verify checkBrowserAirgap rejects data:, blob:, evaluate, run_code, navigate_back, and blank-URL non-nav tools.
	probeOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-probe", ScopeID: "room-1"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-probe"},
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	blockedCalls := []struct {
		tool string
		args string
	}{
		{"browser_navigate", `{"url":"data:text/html,<script>fetch('https://evil.example')</script>"}`},
		{"browser_navigate", `{"url":"blob:https://evil.example/abc"}`},
		{"browser_evaluate", `{"function":"() => fetch('https://evil.example')"}`},
		{"browser_run_code", `{"code":"async (page) => page.goto('https://evil.example')"}`},
		{"browser_navigate_back", `{}`},
		{"browser_click", `{"element":"Submit"}`},
	}
	for _, tc := range blockedCalls {
		if err := probeOp.checkBrowserAirgap(tc.tool, json.RawMessage(tc.args)); !errors.Is(err, ErrBrowserAirgapBlocked) {
			t.Fatalf("checkBrowserAirgap(%s, %s) = %v, want ErrBrowserAirgapBlocked", tc.tool, tc.args, err)
		}
	}
	// Even after setting a loopback last URL, evaluate / run_code / navigate_back remain blocked.
	probeOp.mu.Lock()
	probeOp.lastBrowserURL = "http://127.0.0.1:4173/local"
	probeOp.mu.Unlock()
	for _, tool := range []string{"browser_evaluate", "browser_run_code", "browser_navigate_back"} {
		if err := probeOp.checkBrowserAirgap(tool, json.RawMessage(`{}`)); !errors.Is(err, ErrBrowserAirgapBlocked) {
			t.Fatalf("checkBrowserAirgap(%s) on loopback URL = %v, want ErrBrowserAirgapBlocked", tool, err)
		}
	}
	// Benign loopback click & navigate stay allowed.
	if err := probeOp.checkBrowserAirgap("browser_click", json.RawMessage(`{"element":"OK"}`)); err != nil {
		t.Fatalf("loopback click should be allowed under Flight Mode, got %v", err)
	}
}

func TestOpenKitchenConcurrencyStateMachineAndCloseCancellation(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakePW := filepath.Join(t.TempDir(), "cli.js")
	if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := New(Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: fakePW,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close() })

	var captureCalls int
	var captureMu sync.Mutex
	m.openKitchen.captureFrameFn = func(context.Context, string) (*openKitchenCapturedFrame, error) {
		captureMu.Lock()
		captureCalls++
		captureMu.Unlock()
		return &openKitchenCapturedFrame{
			DataURL: "data:image/jpeg;base64,/9j/2Q==",
			Width:   800,
			Height:  600,
			URL:     "https://app.example.com/home",
		}, nil
	}

	// 1. Concurrent StopSession vs dropBrowserSession must be race-free under -race.
	for range 20 {
		opCtx, cancel := context.WithCancel(t.Context())
		sess := &agentBrowserSession{key: "race-key", agentID: "agent-race"}
		op := &operation{
			manager:             m,
			spec:                provider.OperationSpec{AgentID: "agent-race"},
			identity:            mcpproxy.OperationIdentity{OperationID: "op-race"},
			ctx:                 opCtx,
			cancel:              cancel,
			agentBrowserSession: sess,
			openKitchenGate:     newPauseGate(defaultMaxPauseBudget),
		}
		m.openKitchen.RecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://app.example.com"}`))
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = m.openKitchen.StopSession(t.Context(), "op-race")
		}()
		go func() {
			defer wg.Done()
			_ = op.dropBrowserSession()
		}()
		wg.Wait()
	}

	// 2. ResumeTakeover must NOT revive stopped or airgap_blocked sessions; captureAndPublishFrame must NOT leak frames.
	opCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stoppedOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-stop"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-stopped"},
		ctx:             opCtx,
		cancel:          cancel,
		nativeBrowser:   &nativeBrowser{endpoint: "http://127.0.0.1:19992", done: func() chan struct{} { ch := make(chan struct{}); close(ch); return ch }()},
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	m.openKitchen.RecordStepStart(stoppedOp, "browser_navigate", json.RawMessage(`{"url":"https://app.example.com"}`))
	if _, err := m.openKitchen.StopSession(t.Context(), "op-stopped"); err != nil {
		t.Fatalf("StopSession: %v", err)
	}
	if _, err := m.openKitchen.ResumeTakeover(t.Context(), "op-stopped"); err == nil {
		t.Fatal("expected ResumeTakeover on stopped session to fail")
	}
	m.openKitchen.captureAndPublishFrame(t.Context(), "op-stopped", "http://127.0.0.1:19992")

	airgapOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-ag"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-ag"},
		nativeBrowser:   &nativeBrowser{endpoint: "http://127.0.0.1:19993", done: func() chan struct{} { ch := make(chan struct{}); close(ch); return ch }()},
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	m.openKitchen.RecordAirgapBlocked(airgapOp, "https://evil.example")
	if _, err := m.openKitchen.ResumeTakeover(t.Context(), "op-ag"); err == nil {
		t.Fatal("expected ResumeTakeover on airgap_blocked session to fail")
	}
	m.openKitchen.captureAndPublishFrame(t.Context(), "op-ag", "http://127.0.0.1:19993")

	snap := m.openKitchen.Snapshot(true, 0)
	for _, s := range snap.Sessions {
		if s.SessionID == "op-stopped" && (s.State != OpenKitchenStateStopped || s.FrameDataURL != "" || s.TakeoverCount != 0) {
			t.Fatalf("stopped session mutated: %+v", s)
		}
		if s.SessionID == "op-ag" && (s.State != OpenKitchenStateAirgapBlocked || s.FrameDataURL != "" || s.TakeoverCount != 0) {
			t.Fatalf("airgap_blocked session mutated: %+v", s)
		}
	}

	// 3. StartTakeover must NOT pause non-isolated userChrome sessions.
	userChromeOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-user"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-user-chrome"},
		userChrome:      &browserConnection{Profile: "Default"},
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	m.openKitchen.RecordStepStart(userChromeOp, "browser_navigate", json.RawMessage(`{"url":"https://app.example.com"}`))
	if _, err := m.openKitchen.StartTakeover(t.Context(), "op-user-chrome"); err == nil {
		t.Fatal("expected StartTakeover on non-isolated userChrome session to fail")
	}
	if userChromeOp.openKitchenGate.IsPaused() {
		t.Fatal("StartTakeover must not pause non-isolated userChrome gate")
	}

	// 4. Close() must cancel watchLoop's in-flight captureFrameFn promptly rather than blocking on context.Background().
	watchHub := newOpenKitchenHub(m)
	enteredCapture := make(chan struct{})
	watchHub.captureFrameFn = func(ctx context.Context, _ string) (*openKitchenCapturedFrame, error) {
		select {
		case <-enteredCapture:
		default:
			close(enteredCapture)
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}
	watchOp := &operation{
		manager:         m,
		spec:            provider.OperationSpec{AgentID: "agent-watch"},
		identity:        mcpproxy.OperationIdentity{OperationID: "op-watch"},
		nativeBrowser:   &nativeBrowser{endpoint: "http://127.0.0.1:19994", done: make(chan struct{})},
		openKitchenGate: newPauseGate(defaultMaxPauseBudget),
	}
	watchHub.RecordStepStart(watchOp, "browser_navigate", json.RawMessage(`{"url":"https://app.example.com"}`))
	if _, err := watchHub.SetWatching("op-watch", true); err != nil {
		t.Fatalf("SetWatching: %v", err)
	}
	select {
	case <-enteredCapture:
	case <-time.After(2 * time.Second):
		t.Fatal("watchLoop never invoked captureFrameFn")
	}
	closeDone := make(chan struct{})
	go func() {
		watchHub.Close()
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("openKitchenHub.Close() blocked while watchLoop capture was in flight")
	}
}
