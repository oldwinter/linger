// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	_ "modernc.org/sqlite"
)

func newTestBrowserEnvManager(t *testing.T) *Manager {
	t.Helper()
	stateDir := t.TempDir()
	m := &Manager{
		options:              Options{StateDirectory: stateDir},
		browsers:             map[string]*nativeBrowser{},
		agentBrowserSessions: map[string]*agentBrowserSession{},
	}
	m.openKitchen = newOpenKitchenHub(m)
	t.Cleanup(func() { m.openKitchen.Close() })
	return m
}

func seedOfflineSQLiteCookies(t *testing.T, profileDir string, hostKeys []string) {
	t.Helper()
	dbDir := filepath.Join(profileDir, "Default", "Network")
	if err := os.MkdirAll(dbDir, 0o700); err != nil {
		t.Fatalf("mkdir dbDir: %v", err)
	}
	dbPath := filepath.Join(dbDir, "Cookies")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL)`); err != nil {
		t.Fatalf("create cookies table: %v", err)
	}
	for i, hk := range hostKeys {
		if _, err := db.Exec(`INSERT INTO cookies (host_key, name, value) VALUES (?, ?, ?)`, hk, "sess"+string(rune('a'+i)), "v"); err != nil {
			t.Fatalf("insert cookie: %v", err)
		}
	}
}

func TestBrowserEnvironmentsCRUDValidationAndDefaults(t *testing.T) {
	m := newTestBrowserEnvManager(t)

	initial := m.ListBrowserEnvironments()
	if initial.DefaultEnvID != DefaultBrowserEnvironmentID || len(initial.Environments) != 1 {
		t.Fatalf("unexpected initial snapshot: %+v", initial)
	}
	if !initial.Environments[0].IsDefault || initial.Environments[0].ID != "default" {
		t.Fatalf("expected default env first, got %+v", initial.Environments[0])
	}

	// Reject prototype keys, invalid colors, and reserved names.
	for _, badColor := range []string{"__proto__", "constructor", "prototype", "magenta", ""} {
		if _, _, err := m.CreateBrowserEnvironment("Work", badColor); err == nil {
			t.Fatalf("expected color %q to be rejected", badColor)
		}
	}
	for _, badName := range []string{"", "   ", "default", "DEFAULT", "\u9ed8\u8ba4", "\u9ed8\u8ba4\u73af\u5883", "__proto__", "constructor", "bad\x00name", strings.Repeat("a", 41)} {
		if _, _, err := m.CreateBrowserEnvironment(badName, "blue"); err == nil {
			t.Fatalf("expected name %q to be rejected", badName)
		}
	}

	// Create two color-tagged environments.
	work, snap, err := m.CreateBrowserEnvironment("Work Account", "blue")
	if err != nil {
		t.Fatalf("CreateBrowserEnvironment(Work): %v", err)
	}
	if work.ID != "work-account" || work.Color != "blue" || work.IsDefault || len(snap.Environments) != 2 {
		t.Fatalf("unexpected work env: %+v snap=%+v", work, snap)
	}

	// Case-insensitive duplicate name must fail.
	if _, _, err := m.CreateBrowserEnvironment("work account", "green"); err == nil {
		t.Fatal("expected duplicate case-insensitive name to fail")
	}

	personal, _, err := m.CreateBrowserEnvironment("Personal", "green")
	if err != nil {
		t.Fatalf("CreateBrowserEnvironment(Personal): %v", err)
	}

	// Update custom environment.
	updated, _, err := m.UpdateBrowserEnvironment(personal.ID, "Personal Life", "teal")
	if err != nil {
		t.Fatalf("UpdateBrowserEnvironment: %v", err)
	}
	if updated.Name != "Personal Life" || updated.Color != "teal" {
		t.Fatalf("unexpected updated env: %+v", updated)
	}

	// Default cannot be updated or deleted; prototype IDs cannot be updated or deleted.
	for _, protectedID := range []string{"default", "__proto__", "constructor"} {
		if _, _, err := m.UpdateBrowserEnvironment(protectedID, "Renamed", "orange"); err == nil {
			t.Fatalf("expected UpdateBrowserEnvironment(%q) to fail", protectedID)
		}
		if _, err := m.DeleteBrowserEnvironment(t.Context(), protectedID); err == nil {
			t.Fatalf("expected DeleteBrowserEnvironment(%q) to fail", protectedID)
		}
	}

	// Max 16 custom environments limit.
	for i := 2; i < MaxCustomBrowserEnvironments; i++ {
		if _, _, err := m.CreateBrowserEnvironment("Env "+string(rune('A'+i)), "purple"); err != nil {
			t.Fatalf("create env %d: %v", i, err)
		}
	}
	if _, _, err := m.CreateBrowserEnvironment("Overflow Env", "red"); err == nil {
		t.Fatal("expected 17th custom environment to be rejected")
	}
}

func TestBrowserEnvironmentsUnknownRefHardFailsAndZeroMigrationPath(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "blue")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	// Default path must match legacy <root>/<sha256(agentID)> with zero migration.
	root := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
	sum := sha256.Sum256([]byte("agent-1"))
	expectedLegacy := filepath.Join(root, hex.EncodeToString(sum[:]))
	if got := nativeBrowserProfileDir(root, "agent-1", DefaultBrowserEnvironmentID); got != expectedLegacy {
		t.Fatalf("default profile path changed: got %q want %q", got, expectedLegacy)
	}
	expectedWork := filepath.Join(root, "envs", work.ID, hex.EncodeToString(sum[:]))
	if got := nativeBrowserProfileDir(root, "agent-1", work.ID); got != expectedWork {
		t.Fatalf("custom profile path mismatch: got %q want %q", got, expectedWork)
	}

	// Resolving unknown environment must fail hard and list available environments.
	_, resolveErr := m.ResolveBrowserEnvironment("deleted-env")
	if resolveErr == nil {
		t.Fatal("expected unknown browser environment to fail")
	}
	if !strings.Contains(resolveErr.Error(), "BROWSER_ENV_NOT_FOUND") || !strings.Contains(resolveErr.Error(), "Work") {
		t.Fatalf("expected BROWSER_ENV_NOT_FOUND listing available envs, got: %v", resolveErr)
	}

	// Tool call with unknown browser_env must hard-fail before touching default.
	op := &operation{
		manager: m,
		spec:    provider.OperationSpec{AgentID: "agent-1"},
	}
	_, callErr := op.nativeBrowserCallUnchecked(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://example.com","browser_env":"missing-account"}`))
	if callErr == nil || !strings.Contains(callErr.Error(), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected BROWSER_ENV_NOT_FOUND from nativeBrowserCallUnchecked, got %v", callErr)
	}
}

func TestBrowserEnvironmentsDualIsolationAndDeleteWipe(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "blue")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}
	personal, _, err := m.CreateBrowserEnvironment("Personal", "green")
	if err != nil {
		t.Fatalf("create personal: %v", err)
	}

	root := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
	defaultProfile := nativeBrowserProfileDir(root, "agent-1", DefaultBrowserEnvironmentID)
	workProfile := nativeBrowserProfileDir(root, "agent-1", work.ID)
	personalProfile := nativeBrowserProfileDir(root, "agent-1", personal.ID)

	seedOfflineSQLiteCookies(t, defaultProfile, []string{".legacy-site.org"})
	seedOfflineSQLiteCookies(t, workProfile, []string{".github.com", ".work-app.io"})
	seedOfflineSQLiteCookies(t, personalProfile, []string{".github.com", ".personal-app.net"})

	// Verify strict per-environment site isolation.
	defaultSites, err := m.ListOpenKitchenProfileSitesForEnv(t.Context(), DefaultBrowserEnvironmentID)
	if err != nil {
		t.Fatalf("list default sites: %v", err)
	}
	if len(defaultSites.Sites) != 1 || defaultSites.Sites[0].Domain != "legacy-site.org" {
		t.Fatalf("default env leaked or missed sites: %+v", defaultSites.Sites)
	}

	workSites, err := m.ListOpenKitchenProfileSitesForEnv(t.Context(), work.ID)
	if err != nil {
		t.Fatalf("list work sites: %v", err)
	}
	if len(workSites.Sites) != 2 {
		t.Fatalf("expected 2 sites in work env, got %+v", workSites.Sites)
	}

	personalSites, err := m.ListOpenKitchenProfileSitesForEnv(t.Context(), personal.ID)
	if err != nil {
		t.Fatalf("list personal sites: %v", err)
	}
	if len(personalSites.Sites) != 2 {
		t.Fatalf("expected 2 sites in personal env, got %+v", personalSites.Sites)
	}

	// Clearing github.com in Work must NOT touch github.com in Personal.
	if err := m.ClearOpenKitchenSiteSessionForEnv(t.Context(), work.ID, "github.com"); err != nil {
		t.Fatalf("clear github.com in work: %v", err)
	}
	workAfter, _ := m.ListOpenKitchenProfileSitesForEnv(t.Context(), work.ID)
	personalAfter, _ := m.ListOpenKitchenProfileSitesForEnv(t.Context(), personal.ID)
	if len(workAfter.Sites) != 1 || workAfter.Sites[0].Domain != "work-app.io" {
		t.Fatalf("expected github.com removed from work only, got %+v", workAfter.Sites)
	}
	if len(personalAfter.Sites) != 2 {
		t.Fatalf("expected personal env untouched, got %+v", personalAfter.Sites)
	}

	// Deleting Work must stop its running browser and wipe <root>/envs/work without touching Default or Personal.
	stopped := false
	done := make(chan struct{})
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", work.ID)] = &nativeBrowser{
		agentID: "agent-1",
		envID:   work.ID,
		profile: workProfile,
		done:    done,
		stop: func() {
			stopped = true
			close(done)
		},
	}
	m.mu.Unlock()

	afterDel, err := m.DeleteBrowserEnvironment(t.Context(), work.ID)
	if err != nil {
		t.Fatalf("DeleteBrowserEnvironment(work): %v", err)
	}
	if !stopped {
		t.Fatal("expected deleting work env to stop its running managed browser")
	}
	if len(afterDel.Environments) != 2 {
		t.Fatalf("expected default + personal remaining, got %+v", afterDel.Environments)
	}
	if _, statErr := os.Stat(filepath.Join(root, "envs", work.ID)); !os.IsNotExist(statErr) {
		t.Fatalf("expected work env directory wiped, stat err=%v", statErr)
	}
	if _, statErr := os.Stat(defaultProfile); statErr != nil {
		t.Fatalf("default profile must stay intact: %v", statErr)
	}
	if _, statErr := os.Stat(personalProfile); statErr != nil {
		t.Fatalf("personal profile must stay intact: %v", statErr)
	}
}

func TestManualCookiePasteSingleDomainParsingAndRejection(t *testing.T) {
	// 1. Cookie-Editor JSON matching target domain + subdomain succeeds.
	jsonPayload := `[
		{"name":"_gh_sess","value":"tok1","domain":".github.com","path":"/","secure":true,"httpOnly":true,"sameSite":"lax"},
		{"name":"api_hint","value":"tok2","domain":"api.github.com","path":"/v1","secure":true}
	]`
	preview, cookies, err := ParseManualCookiesForDomain("github.com", jsonPayload)
	if err != nil || !preview.CanImport || preview.Format != "json" || len(cookies) != 2 {
		t.Fatalf("expected valid json parse, preview=%+v err=%v", preview, err)
	}

	// 2. Netscape cookies.txt with #HttpOnly_ prefix succeeds.
	netscapePayload := "# Netscape HTTP Cookie File\n#HttpOnly_.github.com\tTRUE\t/\tTRUE\t1893456000\tuser_session\tabc123\n"
	preview, cookies, err = ParseManualCookiesForDomain("github.com", netscapePayload)
	if err != nil || !preview.CanImport || preview.Format != "netscape" || len(cookies) != 1 || !cookies[0].HTTPOnly {
		t.Fatalf("expected valid netscape parse, preview=%+v cookies=%+v err=%v", preview, cookies, err)
	}

	// 3. Header name=value; format binds strictly to target domain.
	headerPayload := "Cookie: sid=xyz; theme=dark"
	preview, cookies, err = ParseManualCookiesForDomain("linear.app", headerPayload)
	if err != nil || !preview.CanImport || preview.Format != "header" || len(cookies) != 2 || cookies[0].Domain != "linear.app" {
		t.Fatalf("expected valid header parse, preview=%+v cookies=%+v err=%v", preview, cookies, err)
	}

	// 4. Cross-domain injection MUST be rejected!
	mixedJSON := `[
		{"name":"ok","value":"1","domain":".github.com","path":"/"},
		{"name":"evil","value":"2","domain":".google.com","path":"/"}
	]`
	preview, cookies, err = ParseManualCookiesForDomain("github.com", mixedJSON)
	if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected cross-domain rejection, preview=%+v err=%v", preview, err)
	}

	// 5. Wildcard or parent-domain injection MUST be rejected!
	wildcardJSON := `[{"name":"wild","value":"1","domain":"*.github.com","path":"/"}]`
	preview, _, err = ParseManualCookiesForDomain("github.com", wildcardJSON)
	if err == nil || preview.CanImport || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected wildcard rejection, preview=%+v err=%v", preview, err)
	}
	broaderJSON := `[{"name":"broad","value":"1","domain":".github.com","path":"/"}]`
	preview, _, err = ParseManualCookiesForDomain("gist.github.com", broaderJSON)
	if err == nil || preview.CanImport || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected broader parent domain rejection, preview=%+v err=%v", preview, err)
	}
}

func TestManualCookieImportCDPAndFlightModeInheritance(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "blue")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	// Start a mock CDP server to verify live Storage.setCookies injection.
	var (
		mu             sync.Mutex
		injectedMethod string
		injectedCount  int
	)
	upgrader := websocket.Upgrader{}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/json/version":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/test"
			_ = json.NewEncoder(w).Encode(map[string]any{"webSocketDebuggerUrl": wsURL})
		case "/devtools/browser/test":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				var req struct {
					ID     int            `json:"id"`
					Method string         `json:"method"`
					Params map[string]any `json:"params"`
				}
				if err := conn.ReadJSON(&req); err != nil {
					return
				}
				switch req.Method {
				case "Storage.setCookies", "Network.setCookies":
					mu.Lock()
					injectedMethod = req.Method
					if list, ok := req.Params["cookies"].([]any); ok {
						injectedCount = len(list)
					}
					mu.Unlock()
					_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				case "Storage.getCookies", "Network.getAllCookies":
					_ = conn.WriteJSON(map[string]any{
						"id": req.ID,
						"result": map[string]any{
							"cookies": []map[string]any{{"domain": ".github.com"}},
						},
					})
				default:
					_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				}
			}
		}
	}))
	defer srv.Close()

	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", work.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    work.ID,
		endpoint: srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	res, err := m.ImportBrowserEnvCookies(t.Context(), work.ID, "github.com", "session_id=secret_abc; logged_in=yes")
	if err != nil {
		t.Fatalf("ImportBrowserEnvCookies: %v", err)
	}
	if !res.AppliedLive || res.ImportedCount != 2 || res.EnvID != work.ID {
		t.Fatalf("unexpected import result: %+v", res)
	}
	mu.Lock()
	gotMethod, gotCount := injectedMethod, injectedCount
	mu.Unlock()
	if gotMethod != "Storage.setCookies" || gotCount != 2 {
		t.Fatalf("expected live Storage.setCookies with 2 cookies, got method=%q count=%d", gotMethod, gotCount)
	}

	// Verify Flight Mode launch args and --use-mock-keychain are inherited for custom env profiles.
	prevAirgap := airgap.Enabled()
	_, _ = airgap.SetEnabled(true, "test", false)
	defer func() { _, _ = airgap.SetEnabled(prevAirgap, "test", false) }()

	customProfile := nativeBrowserProfileDir(filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles"), "agent-1", work.ID)
	args := nativeBrowserLaunchArgs(customProfile, airgap.Enabled())
	joined := strings.Join(args, " ")
	for _, required := range []string{"--use-mock-keychain", "--host-resolver-rules=", "--proxy-server=http://127.0.0.1:0", "--disable-quic"} {
		if !strings.Contains(joined, required) {
			t.Fatalf("expected custom env launch args to include %q, got %q", required, joined)
		}
	}
}

func TestOpenKitchenEnvironmentsHTTPRoutes(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	handler := m.OpenKitchenHTTPHandler()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	// POST /open-kitchen/environments
	rec := doReq(http.MethodPost, "/open-kitchen/environments", map[string]any{"name": "Work", "color": "blue"})
	if rec.Code != http.StatusOK {
		t.Fatalf("create env status=%d body=%s", rec.Code, rec.Body.String())
	}

	// POST /open-kitchen/environments/work/cookies/preview (mismatch blocked)
	rec = doReq(http.MethodPost, "/open-kitchen/environments/work/cookies/preview", map[string]any{
		"domain":   "github.com",
		"raw_text": `[{"name":"a","value":"1","domain":".evil.com"}]`,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("preview status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "COOKIE_DOMAIN_MISMATCH") || strings.Contains(rec.Body.String(), `"value"`) {
		t.Fatalf("unexpected preview payload: %s", rec.Body.String())
	}

	// POST /open-kitchen/environments/work/cookies/import (valid)
	rec = doReq(http.MethodPost, "/open-kitchen/environments/work/cookies/import", map[string]any{
		"domain":   "github.com",
		"raw_text": "sid=abc123",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("import status=%d body=%s", rec.Code, rec.Body.String())
	}

	// GET /open-kitchen/profiles/sites?env_id=work shows github.com; default does not.
	recWork := doReq(http.MethodGet, "/open-kitchen/profiles/sites?env_id=work", nil)
	recDefault := doReq(http.MethodGet, "/open-kitchen/profiles/sites?env_id=default", nil)
	if !strings.Contains(recWork.Body.String(), "github.com") {
		t.Fatalf("expected github.com in work sites: %s", recWork.Body.String())
	}
	if strings.Contains(recDefault.Body.String(), "github.com") {
		t.Fatalf("github.com must not leak into default sites: %s", recDefault.Body.String())
	}

	// DELETE /open-kitchen/environments/default rejected.
	rec = doReq(http.MethodDelete, "/open-kitchen/environments/default", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting default, got %d body=%s", rec.Code, rec.Body.String())
	}

	// DELETE /open-kitchen/environments/work succeeds.
	rec = doReq(http.MethodDelete, "/open-kitchen/environments/work", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 deleting work, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestBrowserEnvironmentsPreferStableIDToDisplayName(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	first, _, err := m.CreateBrowserEnvironment("First", "blue")
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := m.CreateBrowserEnvironment("Team Space", "green")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.UpdateBrowserEnvironment(first.ID, strings.ToUpper(second.ID), "blue"); err != nil {
		t.Fatal(err)
	}
	for _, ref := range []string{second.ID, strings.ToUpper(second.ID), second.Name} {
		env, err := m.ResolveBrowserEnvironment(ref)
		if err != nil || env.ID != second.ID {
			t.Fatalf("reference %q resolved to %q, want %q, err=%v", ref, env.ID, second.ID, err)
		}
	}
}

func TestBrowserEnvironmentsCancelledSwitchKeepsRunningCall(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	if _, _, err := m.CreateBrowserEnvironment("Work", "blue"); err != nil {
		t.Fatal(err)
	}
	op := &operation{manager: m}
	release, err := op.holdBrowserCalls(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = op.nativeBrowserCallUnchecked(ctx, "browser_snapshot", json.RawMessage(`{"browser_env":"work"}`))
	if !errors.Is(err, errNotSent) {
		t.Fatalf("expected unsent call, got %v", err)
	}
	if id := op.getBrowserEnvID(); id != DefaultBrowserEnvironmentID {
		t.Fatalf("cancelled switch changed the active environment to %q", id)
	}
}

func TestBrowserEnvironmentsNamedContextDoesNotReuseDefaultConnection(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	op := &operation{manager: m}
	op.setUserChrome(&browserConnection{})
	op.setBrowserEnvID("work")
	conn, err := op.resolveUserChrome(t.Context())
	if err != nil || conn != nil || op.getUserChrome() != nil {
		t.Fatalf("named environment retained a default connection, err=%v", err)
	}
}

func TestBrowserEnvironmentsSwitchPreservesPendingReturn(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	if _, _, err := m.CreateBrowserEnvironment("Work", "blue"); err != nil {
		t.Fatal(err)
	}
	op := &operation{manager: m}
	op.pages.returnedID = "original"
	_, err := op.nativeBrowserCallUnchecked(t.Context(), "browser_snapshot", json.RawMessage(`{"browser_env":"work"}`))
	if !errors.Is(err, errNotSent) || op.getBrowserEnvID() != DefaultBrowserEnvironmentID || op.pages.returnedID != "original" {
		t.Fatalf("environment switch disturbed the pending return, err=%v", err)
	}
}
