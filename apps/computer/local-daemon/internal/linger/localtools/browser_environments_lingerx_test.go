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
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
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

func TestBrowserEnvironmentsMissingStickyIDIgnoresDisplayNames(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	env, _, err := m.CreateBrowserEnvironment("First", "blue")
	if err != nil {
		t.Fatal(err)
	}
	// The remembered ID is gone, but a surviving environment has that label.
	const label = "TEAM-SPACE"
	if _, _, err := m.UpdateBrowserEnvironment(env.ID, label, "blue"); err != nil {
		t.Fatal(err)
	}
	op := &operation{manager: m}
	op.setBrowserEnvID("team-space")
	op.setUserChrome(&browserConnection{Profile: "Default"})
	err = op.ensureBrowserEnvForCallLocked(t.Context(), "")
	if err == nil || !strings.Contains(err.Error(), "BROWSER_ENV_NOT_FOUND") || op.hasExplicitBrowserEnvID() {
		t.Fatalf("missing ID selected %q, err=%v", op.getBrowserEnvID(), err)
	}
	if op.getUserChrome() != nil {
		t.Fatal("stale connection survived a missing environment")
	}
	if err := op.ensureBrowserEnvForCallLocked(t.Context(), label); err != nil || op.getBrowserEnvID() != env.ID {
		t.Fatalf("explicit label selected %q, err=%v", op.getBrowserEnvID(), err)
	}
	op.setUserChrome(&browserConnection{Profile: "Default"})
	if err := op.ensureBrowserEnvForCallLocked(t.Context(), ""); err != nil || op.getBrowserEnvID() != env.ID || op.getUserChrome() != nil {
		t.Fatalf("sticky selection should keep %q and clear the stale connection, err=%v", env.ID, err)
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

func TestOpenKitchenCrossEnvSwitchSessionIdentityFrameIsolationAndStop(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "purple")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	var (
		captureMu       sync.Mutex
		capturedTargets []string
	)
	m.openKitchen.captureFrameFn = func(_ context.Context, endpoint string) (*openKitchenCapturedFrame, error) {
		captureMu.Lock()
		capturedTargets = append(capturedTargets, endpoint)
		captureMu.Unlock()
		return &openKitchenCapturedFrame{
			DataURL: "data:image/jpeg;base64,AAAA",
			Width:   1280,
			Height:  800,
		}, nil
	}

	op := &operation{
		manager:  m,
		spec:     provider.OperationSpec{AgentID: "agent-1", ScopeID: "room-1"},
		identity: mcpproxy.OperationIdentity{OperationID: "op-cross-env"},
		ctx:      t.Context(),
	}
	nbDefault := &nativeBrowser{
		agentID:  "agent-1",
		envID:    DefaultBrowserEnvironmentID,
		endpoint: "http://127.0.0.1:41001",
		profile:  "/tmp/default-profile",
		done:     make(chan struct{}),
	}
	nbWork := &nativeBrowser{
		agentID:  "agent-1",
		envID:    work.ID,
		endpoint: "http://127.0.0.1:41002",
		profile:  "/tmp/work-profile",
		done:     make(chan struct{}),
	}
	op.setNativeBrowser(nbDefault)

	// Step 1: Default environment captures strictly from default endpoint.
	h1, mustWait := m.openKitchen.TryRecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://personal.example"}`))
	if mustWait || h1.rec == nil {
		t.Fatalf("expected step 1 handle, mustWait=%v", mustWait)
	}
	if h1.rec.browserEnvID != DefaultBrowserEnvironmentID || h1.rec.browserEnvColor != DefaultBrowserEnvironmentColor {
		t.Fatalf("expected default env metadata on step 1, got id=%q color=%q", h1.rec.browserEnvID, h1.rec.browserEnvColor)
	}
	m.openKitchen.RecordStepResultForHandle(t.Context(), h1, "browser_navigate", "https://personal.example", "Personal", true)

	// Step 2: Default -> Work switch happens BEFORE TryRecordStepStart so
	// session identity and Watch PiP color update immediately and stale default
	// endpoint/frame are wiped before Work launches.
	if err := op.prepareBrowserEnvBeforeStep(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://work.example","browser_env":"work"}`)); err != nil {
		t.Fatalf("prepareBrowserEnvBeforeStep(work): %v", err)
	}
	h2, mustWait := m.openKitchen.TryRecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://work.example","browser_env":"work"}`))
	if mustWait || h2.rec == nil {
		t.Fatalf("expected step 2 handle, mustWait=%v", mustWait)
	}
	snapStart := m.openKitchen.Snapshot(true, 0)
	if len(snapStart.Sessions) != 1 {
		t.Fatalf("expected 1 session, got %d", len(snapStart.Sessions))
	}
	if snapStart.Sessions[0].BrowserEnvID != work.ID || snapStart.Sessions[0].BrowserEnvName != "Work" || snapStart.Sessions[0].BrowserEnvColor != "purple" {
		t.Fatalf("step start did not reflect Work env immediately: %+v", snapStart.Sessions[0])
	}
	if snapStart.Sessions[0].FrameDataURL != "" {
		t.Fatalf("stale default frame leaked into Work step start: %q", snapStart.Sessions[0].FrameDataURL)
	}

	// Simulate Work browser becoming ready and completing step 2.
	op.setNativeBrowser(nbWork)
	m.openKitchen.RecordStepResultForHandle(t.Context(), h2, "browser_navigate", "https://work.example", "Work", true)

	// Stopping Default sessions must NOT stop the active Work session.
	if err := m.openKitchen.StopSessionsForEnv(t.Context(), DefaultBrowserEnvironmentID); err != nil {
		t.Fatalf("StopSessionsForEnv(default): %v", err)
	}
	if op.openKitchenStopped.Load() {
		t.Fatal("StopSessionsForEnv(default) wrongly stopped Work session")
	}

	// Step 3: Work -> Default with userChrome (nb == nil) MUST clear Work's
	// endpoint/profile/frame and NEVER capture another frame from Work's CDP.
	if err := op.prepareBrowserEnvBeforeStep(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://user.example","browser_env":"default"}`)); err != nil {
		t.Fatalf("prepareBrowserEnvBeforeStep(default): %v", err)
	}
	h3, mustWait := m.openKitchen.TryRecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://user.example","browser_env":"default"}`))
	if mustWait || h3.rec == nil {
		t.Fatalf("expected step 3 handle, mustWait=%v", mustWait)
	}
	// Owner everyday Chrome takes over Default; nativeBrowser stays nil.
	op.setUserChrome(&browserConnection{Profile: "Default"})
	m.openKitchen.RecordStepResultForHandle(t.Context(), h3, "browser_navigate", "https://user.example", "User Chrome", true)

	snapAfter := m.openKitchen.Snapshot(true, 0)
	if snapAfter.Sessions[0].Isolated {
		t.Fatalf("expected isolated=false after switching back to userChrome: %+v", snapAfter.Sessions[0])
	}
	if snapAfter.Sessions[0].BrowserEnvID != "" || snapAfter.Sessions[0].BrowserEnvColor != "" || snapAfter.Sessions[0].FrameDataURL != "" {
		t.Fatalf("expected cleared Work env identity and frame on userChrome session: %+v", snapAfter.Sessions[0])
	}
	captureMu.Lock()
	gotTargets := append([]string(nil), capturedTargets...)
	captureMu.Unlock()
	if len(gotTargets) != 2 || gotTargets[0] != nbDefault.endpoint || gotTargets[1] != nbWork.endpoint {
		t.Fatalf("unexpected frame capture targets (cross-env leak): %v", gotTargets)
	}

	// Verify StopSessionsForEnv checks op/nb live env even if rec.browserEnvID is stale.
	workDone := make(chan struct{})
	workStopped := false
	opStale := &operation{
		manager:  m,
		spec:     provider.OperationSpec{AgentID: "agent-2"},
		identity: mcpproxy.OperationIdentity{OperationID: "op-stale-rec"},
		ctx:      t.Context(),
	}
	opStale.setBrowserEnvID(work.ID)
	staleNB := &nativeBrowser{
		agentID: "agent-2",
		envID:   work.ID,
		done:    workDone,
		stop: func() {
			workStopped = true
			close(workDone)
		},
	}
	opStale.setNativeBrowser(staleNB)
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-2", work.ID)] = staleNB
	m.mu.Unlock()

	m.openKitchen.mu.Lock()
	m.openKitchen.sessions["op-stale-rec"] = &openKitchenSessionRecord{
		sessionID:    "op-stale-rec",
		op:           opStale,
		agentID:      "agent-2",
		state:        OpenKitchenStateBrowsing,
		isolated:     true,
		browserEnvID: DefaultBrowserEnvironmentID, // intentionally stale
		updatedAt:    time.Now(),
	}
	m.openKitchen.mu.Unlock()

	if err := m.openKitchen.StopSessionsForEnv(t.Context(), work.ID); err != nil {
		t.Fatalf("StopSessionsForEnv(work): %v", err)
	}
	if !opStale.openKitchenStopped.Load() || !workStopped {
		t.Fatalf("expected StopSessionsForEnv(work) to stop op with stale rec.browserEnvID, stopped=%v nbStopped=%v", opStale.openKitchenStopped.Load(), workStopped)
	}
}

func TestBrowserEnvironmentsDeletedStickyEnvHardFailsAndNoSilentRecreate(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "blue")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	op := &operation{
		manager:  m,
		spec:     provider.OperationSpec{AgentID: "agent-1"},
		identity: mcpproxy.OperationIdentity{OperationID: "op-deleted-sticky"},
		ctx:      t.Context(),
	}
	op.setBrowserEnvID(work.ID)

	if _, err := m.DeleteBrowserEnvironment(t.Context(), work.ID); err != nil {
		t.Fatalf("delete work: %v", err)
	}

	// 1. Parameterless follow-up call reusing sticky deleted env MUST hard-fail
	// with BROWSER_ENV_NOT_FOUND and clear the stale sticky pointer without
	// silently falling back to default or recreating <root>/envs/work.
	_, callErr := op.nativeBrowserCallUnchecked(t.Context(), "browser_snapshot", json.RawMessage(`{}`))
	if callErr == nil || !strings.Contains(callErr.Error(), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected BROWSER_ENV_NOT_FOUND on deleted sticky env, got %v", callErr)
	}
	if op.hasExplicitBrowserEnvID() {
		t.Fatalf("expected stale sticky browserEnvID cleared, still %q", op.getBrowserEnvID())
	}

	// 2. Direct nativeBrowserForEnv on deleted env MUST fail before EnsureDir.
	if _, nbErr := m.nativeBrowserForEnv(t.Context(), "agent-1", work.ID); nbErr == nil || !strings.Contains(nbErr.Error(), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected nativeBrowserForEnv to reject deleted env, got %v", nbErr)
	}
	envRoot := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles", "envs", work.ID)
	if _, statErr := os.Stat(envRoot); !os.IsNotExist(statErr) {
		t.Fatalf("deleted env directory was silently recreated: statErr=%v", statErr)
	}

	// 3. Open Kitchen session sync on an op with an unresolved custom env MUST
	// NOT silently fabricate Default metadata or retain an endpoint.
	opGhost := &operation{
		manager:  m,
		spec:     provider.OperationSpec{AgentID: "agent-2"},
		identity: mcpproxy.OperationIdentity{OperationID: "op-ghost-env"},
		ctx:      t.Context(),
	}
	opGhost.setBrowserEnvID(work.ID)
	opGhost.setNativeBrowser(&nativeBrowser{
		agentID:  "agent-2",
		envID:    work.ID,
		endpoint: "http://127.0.0.1:41999",
		done:     make(chan struct{}),
	})
	handle := m.openKitchen.RecordStepStart(opGhost, "browser_snapshot", json.RawMessage(`{}`))
	if handle.rec == nil {
		t.Fatal("expected session record")
	}
	if handle.rec.browserEnvID == DefaultBrowserEnvironmentID || handle.rec.browserEnvName == DefaultBrowserEnvironmentName {
		t.Fatalf("unresolved env silently fell back to Default metadata: id=%q name=%q color=%q", handle.rec.browserEnvID, handle.rec.browserEnvName, handle.rec.browserEnvColor)
	}
	if handle.rec.browserEndpoint != "" {
		t.Fatalf("expected endpoint cleared for unresolved env, got %q", handle.rec.browserEndpoint)
	}
}

func TestBrowserEnvironmentsConcurrentDeleteImportLaunchAndSitesRace(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	for iter := 0; iter < 6; iter++ {
		env, _, err := m.CreateBrowserEnvironment(fmt.Sprintf("Race Env %d", iter), "teal")
		if err != nil {
			t.Fatalf("create iter %d: %v", iter, err)
		}
		var wg sync.WaitGroup
		wg.Add(4)
		go func() {
			defer wg.Done()
			_, _ = m.DeleteBrowserEnvironment(t.Context(), env.ID)
		}()
		go func() {
			defer wg.Done()
			_, _ = m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "sid=race123")
		}()
		go func() {
			defer wg.Done()
			m.recordOpenKitchenVisitedSiteForEnv(env.ID, "https://github.com/team")
		}()
		go func() {
			defer wg.Done()
			_, _ = m.nativeBrowserForEnv(t.Context(), "agent-race", env.ID)
		}()
		wg.Wait()

		// Ensure env is deleted if a writer held the read lock before Delete started.
		if m.isBrowserEnvActive(env.ID) {
			if _, delErr := m.DeleteBrowserEnvironment(t.Context(), env.ID); delErr != nil {
				t.Fatalf("cleanup delete iter %d: %v", iter, delErr)
			}
		}

		// After Delete completes, NO stale jar, sites file, or env profile dir may remain.
		if _, err := os.Stat(m.browserEnvCookieJarPath(env.ID)); !os.IsNotExist(err) {
			t.Fatalf("iter %d: cookie jar survived delete: %v", iter, err)
		}
		if _, err := os.Stat(m.openKitchenSitesPathForEnv(env.ID)); !os.IsNotExist(err) {
			t.Fatalf("iter %d: sites file survived delete: %v", iter, err)
		}
		envDir := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles", "envs", env.ID)
		if _, err := os.Stat(envDir); !os.IsNotExist(err) {
			t.Fatalf("iter %d: env profile dir survived delete: %v", iter, err)
		}
	}
}

func TestBrowserEnvironmentsManagedLaunchArgsPerOS(t *testing.T) {
	profile := "/tmp/linger/envs/work/abc123"

	macArgs := strings.Join(nativeBrowserLaunchArgsForOS(profile, true, "darwin"), " ")
	for _, want := range []string{"--user-data-dir=" + profile, "--use-mock-keychain", "--host-resolver-rules=", "--proxy-server=http://127.0.0.1:0", "--disable-quic"} {
		if !strings.Contains(macArgs, want) {
			t.Fatalf("macOS launch args missing %q: %s", want, macArgs)
		}
	}
	if strings.Contains(macArgs, "--password-store=basic") {
		t.Fatalf("macOS launch args should not add Linux --password-store=basic: %s", macArgs)
	}

	linuxArgs := strings.Join(nativeBrowserLaunchArgsForOS(profile, true, "linux"), " ")
	for _, want := range []string{"--user-data-dir=" + profile, "--use-mock-keychain", "--password-store=basic", "--host-resolver-rules=", "--proxy-server=http://127.0.0.1:0", "--disable-quic"} {
		if !strings.Contains(linuxArgs, want) {
			t.Fatalf("Linux launch args missing %q: %s", want, linuxArgs)
		}
	}
}

func TestBrowserEnvironmentsDeleteAbortsWhenStopFails(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "orange")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	// Shorten close timeouts for deterministic fast failure injection.
	origClose := nativeBrowserCloseLimit
	origGraceful := nativeBrowserGracefulCloseLimit
	nativeBrowserCloseLimit = 40 * time.Millisecond
	nativeBrowserGracefulCloseLimit = 10 * time.Millisecond
	t.Cleanup(func() {
		nativeBrowserCloseLimit = origClose
		nativeBrowserGracefulCloseLimit = origGraceful
	})

	root := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
	workProfile := nativeBrowserProfileDir(root, "agent-1", work.ID)
	seedOfflineSQLiteCookies(t, workProfile, []string{".github.com"})
	if _, err := m.ImportBrowserEnvCookies(t.Context(), work.ID, "github.com", "sid=keepme"); err != nil {
		t.Fatalf("import cookies: %v", err)
	}

	// Inject a stuck browser process whose stop() fails to close done.
	stuckDone := make(chan struct{})
	t.Cleanup(func() { close(stuckDone) })
	stuckNB := &nativeBrowser{
		agentID: "agent-1",
		envID:   work.ID,
		profile: workProfile,
		done:    stuckDone,
		stop:    func() {}, // intentionally leaves process alive
	}
	op := &operation{
		manager:  m,
		spec:     provider.OperationSpec{AgentID: "agent-1"},
		identity: mcpproxy.OperationIdentity{OperationID: "op-stuck-work"},
		ctx:      t.Context(),
	}
	op.setBrowserEnvID(work.ID)
	op.setNativeBrowser(stuckNB)
	m.openKitchen.RecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))

	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", work.ID)] = stuckNB
	m.mu.Unlock()

	_, delErr := m.DeleteBrowserEnvironment(t.Context(), work.ID)
	if delErr == nil {
		t.Fatal("expected DeleteBrowserEnvironment to fail when process stop is unconfirmed")
	}
	if !strings.Contains(delErr.Error(), "ENV_STOP_FAILED") || !errors.Is(delErr, mcpproxy.ErrCleanupUnconfirmed) {
		t.Fatalf("expected ENV_STOP_FAILED wrapping ErrCleanupUnconfirmed, got %v", delErr)
	}

	// Every disk artifact and the registry entry MUST remain intact!
	if _, err := os.Stat(workProfile); err != nil {
		t.Fatalf("profile dir was deleted despite stop failure: %v", err)
	}
	if _, err := os.Stat(m.browserEnvCookieJarPath(work.ID)); err != nil {
		t.Fatalf("cookie jar was deleted despite stop failure: %v", err)
	}
	if _, err := os.Stat(m.openKitchenSitesPathForEnv(work.ID)); err != nil {
		t.Fatalf("sites file was deleted despite stop failure: %v", err)
	}
	if _, err := m.ResolveBrowserEnvironment(work.ID); err != nil {
		t.Fatalf("work env disappeared from registry despite stop failure: %v", err)
	}
}

func TestBrowserEnvironmentsUnifiedLaneAndJournalIsolation(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	j, err := openJournal(filepath.Join(m.options.StateDirectory, "computer-tools", "action-journal.json"))
	if err != nil {
		t.Fatalf("openJournal: %v", err)
	}
	m.journal = j
	if _, _, err := m.CreateBrowserEnvironment("Work", "blue"); err != nil {
		t.Fatalf("create work: %v", err)
	}

	// Hold the default lane for agent-1; operations in Work env MUST use
	// browserLaneForEnv("agent-1", "work") and never contend with default.
	_, releaseDefaultLane, err := m.holdLane(t.Context(), browserLane("agent-1"))
	if err != nil {
		t.Fatalf("hold default lane: %v", err)
	}
	defer releaseDefaultLane()

	// 1. evidence.browserScreenshot acquires work lane without deadlocking on default lane.
	opWork := &operation{
		manager: m,
		spec:    provider.OperationSpec{AgentID: "agent-1"},
	}
	opWork.setBrowserEnvID("work")
	shotCtx, shotCancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer shotCancel()
	// op.browser is nil, so browserScreenshot returns nil immediately AFTER
	// successfully acquiring browserLaneForEnv("agent-1", "work").
	if shot := opWork.browserScreenshot(shotCtx); shot != nil {
		t.Fatalf("expected nil screenshot with nil browser, got %+v", shot)
	}
	if shotCtx.Err() != nil {
		t.Fatalf("browserScreenshot blocked on default lane instead of work lane: %v", shotCtx.Err())
	}

	// 2. Holding work lane DOES block opWork.browserScreenshot until context expires.
	_, releaseWorkLane, err := m.holdLane(t.Context(), browserLaneForEnv("agent-1", "work"))
	if err != nil {
		t.Fatalf("hold work lane: %v", err)
	}
	blockedCtx, blockedCancel := context.WithTimeout(t.Context(), 60*time.Millisecond)
	_ = opWork.browserScreenshot(blockedCtx)
	blockedCancel()
	if !errors.Is(blockedCtx.Err(), context.DeadlineExceeded) {
		t.Fatalf("expected work browserScreenshot to wait on work lane, ctx err=%v", blockedCtx.Err())
	}

	// 3. credential_vault.vaultFillCall acquires work lane (blocks while work lane is held).
	vaultSvc, err := credentialvault.NewService(credentialvault.ServiceOptions{
		StateDirectory:         m.options.StateDirectory,
		AllowPrivateFSFallback: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	m.credentialVault = vaultSvc
	vaultBlockedCtx, vaultBlockedCancel := context.WithTimeout(t.Context(), 60*time.Millisecond)
	_, vaultErr := opWork.vaultFillCall(vaultBlockedCtx, json.RawMessage(`{"vault_ref":"v1","fields":[{"field":"password","ref":"e1"}]}`))
	vaultBlockedCancel()
	if vaultErr == nil || !errors.Is(vaultBlockedCtx.Err(), context.DeadlineExceeded) {
		t.Fatalf("expected vaultFillCall to block on work lane, err=%v ctxErr=%v", vaultErr, vaultBlockedCtx.Err())
	}
	releaseWorkLane()

	// 4. takeover_page checks work's namedJournal (not default's).
	workJournal, err := m.namedJournal(browserLaneForEnv("agent-1", "work"))
	if err != nil {
		t.Fatalf("work journal: %v", err)
	}
	defaultJournal, err := m.namedJournal(browserLane("agent-1"))
	if err != nil {
		t.Fatalf("default journal: %v", err)
	}
	rec, err := workJournal.begin(t.Context(), actionIdentity{AgentID: "agent-1", OperationID: "op-work", Session: "s1"})
	if err != nil {
		t.Fatalf("work journal begin: %v", err)
	}
	if err := rec.finish(false); err != nil {
		t.Fatalf("work journal finish(false): %v", err)
	}
	if !workJournal.blocked() {
		t.Fatal("expected work journal to be blocked")
	}
	if defaultJournal.blocked() {
		t.Fatal("default journal must remain isolated from work journal")
	}
}

func TestBrowserEnvironmentsToolSchemaAndUIPageRouting(t *testing.T) {
	catalog := []tool{
		{Name: "browser_navigate", Description: "Navigate.", InputSchema: json.RawMessage(`{"type":"object","properties":{"url":{"type":"string"}},"required":["url"]}`)},
		{Name: "browser_snapshot", Description: "Snapshot.", InputSchema: json.RawMessage(`{"type":"object","properties":{}}`)},
		{Name: "browser_tabs", Description: "Tabs.", InputSchema: json.RawMessage(`{"type":"object","properties":{"action":{"type":"string"}}}`)},
		{Name: "browser_click", Description: "Click.", InputSchema: json.RawMessage(`{"type":"object","properties":{"ref":{"type":"string"}}}`)},
	}
	described := describeBrowserMode(append([]tool(nil), catalog...), false, false, true)
	if described[3].Description != "Click." {
		t.Fatalf("expected browser_click description unchanged, got %q", described[3].Description)
	}
	for _, item := range described {
		var s struct {
			Properties map[string]struct {
				Type string `json:"type"`
			} `json:"properties"`
			Required []string `json:"required"`
		}
		if err := json.Unmarshal(item.InputSchema, &s); err != nil {
			t.Fatalf("unmarshal %s schema: %v", item.Name, err)
		}
		prop, ok := s.Properties["browser_env"]
		if !ok || prop.Type != "string" {
			t.Fatalf("%s schema missing optional browser_env string property: %s", item.Name, string(item.InputSchema))
		}
		for _, req := range s.Required {
			if req == "browser_env" {
				t.Fatalf("%s must keep browser_env optional", item.Name)
			}
		}
	}

	// End-to-end ui.page(url, {browserEnv}) forwarding through QuickJS runtime.mjs.
	m := newTestBrowserEnvManager(t)
	if _, _, err := m.CreateBrowserEnvironment("Work", "blue"); err != nil {
		t.Fatalf("create work: %v", err)
	}
	var (
		callsMu   sync.Mutex
		navEvents []string
	)
	fixture := newUIRuntimeDriverFixture(t, false, "browser", []string{"browser_navigate", "browser_snapshot"}, func(_ context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
		envRef, _, parseErr := extractBrowserEnvFromArgs(args)
		if parseErr != nil {
			return nil, parseErr
		}
		if envRef != "" {
			if _, resolveErr := m.ResolveBrowserEnvironment(envRef); resolveErr != nil {
				return nil, resolveErr
			}
		}
		if name == "browser_navigate" {
			callsMu.Lock()
			navEvents = append(navEvents, envRef)
			callsMu.Unlock()
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://github.com/\n- Page Title: GitHub\n### Snapshot\n- heading \"GitHub\" [ref=e1]"}]}`), nil
	})
	clearReviewer, err := fixture.set.RegisterToolReviewer(nil)
	if err != nil {
		t.Fatalf("RegisterToolReviewer: %v", err)
	}
	defer clearReviewer()

	out := fixture.execute(t, `
		await ui.page("https://github.com/", { browserEnv: "work" });
		await ui.page("https://github.com/", { browserEnv: "default" });
		return "routed-ok";
	`)
	if strings.Contains(string(out), `"isError":true`) || !strings.Contains(string(out), "routed-ok") {
		t.Fatalf("expected ui.page env routing to succeed, got: %s", string(out))
	}
	callsMu.Lock()
	gotNav := append([]string(nil), navEvents...)
	callsMu.Unlock()
	if len(gotNav) != 2 || gotNav[0] != "work" || gotNav[1] != "default" {
		t.Fatalf("expected two navigations routed to [work default], got %v", gotNav)
	}

	errOut := fixture.execute(t, `await ui.page("https://github.com/", { browserEnv: "no-such-env" }); return "should-fail";`)
	if !strings.Contains(string(errOut), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected unknown browserEnv to fail with BROWSER_ENV_NOT_FOUND, got: %s", string(errOut))
	}
}

func TestManualCookieRejectedDomainsSanitizedAndBounded(t *testing.T) {
	// 1. Oversized bogus domain text must never be echoed verbatim.
	hugeRaw := strings.Repeat("evil-payload-", 4000)
	payload, _ := json.Marshal([]map[string]any{
		{"name": "a", "value": "1", "domain": hugeRaw, "path": "/"},
	})
	preview, _, err := ParseManualCookiesForDomain("github.com", string(payload))
	if err == nil || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected COOKIE_DOMAIN_MISMATCH, preview=%+v err=%v", preview, err)
	}
	if len(preview.RejectedDomains) != 1 || preview.RejectedDomains[0] != "(invalid)" {
		t.Fatalf("expected sanitized [(invalid)], got %+v", preview.RejectedDomains)
	}
	if len(preview.ErrorMessage) > 512 {
		t.Fatalf("error message echoed oversized domain (%d bytes)", len(preview.ErrorMessage))
	}

	// 2. Many distinct foreign domains are bounded to <= 10 entries and <= 256 chars.
	entries := make([]map[string]any, 0, 25)
	for i := 0; i < 25; i++ {
		entries = append(entries, map[string]any{
			"name":   fmt.Sprintf("c%d", i),
			"value":  "1",
			"domain": fmt.Sprintf(".foreign-%02d.example.org", i),
			"path":   "/",
		})
	}
	manyPayload, _ := json.Marshal(entries)
	manyPreview, _, err := ParseManualCookiesForDomain("github.com", string(manyPayload))
	if err == nil || manyPreview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected COOKIE_DOMAIN_MISMATCH, got %+v err=%v", manyPreview, err)
	}
	if len(manyPreview.RejectedDomains) > maxRejectedDomainsCount {
		t.Fatalf("rejectedDomains exceeded max count %d: got %d", maxRejectedDomainsCount, len(manyPreview.RejectedDomains))
	}
	if joined := strings.Join(manyPreview.RejectedDomains, ", "); len(joined) > maxRejectedDomainsTotalChars {
		t.Fatalf("rejectedDomains exceeded max length %d: got %d (%q)", maxRejectedDomainsTotalChars, len(joined), joined)
	}

	// 3. Multi-leading-dot domain must be rejected as (invalid).
	dotPreview, _, dotErr := ParseManualCookiesForDomain("github.com", `[{"name":"a","value":"1","domain":"..github.com"}]`)
	if dotErr == nil || dotPreview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" || len(dotPreview.RejectedDomains) != 1 || dotPreview.RejectedDomains[0] != "(invalid)" {
		t.Fatalf("expected ..github.com rejected as (invalid), preview=%+v err=%v", dotPreview, dotErr)
	}
}

func TestBrowserEnvironmentsSwitchClearsLastBrowserURL(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	if _, _, err := m.CreateBrowserEnvironment("Work", "blue"); err != nil {
		t.Fatalf("create work: %v", err)
	}
	op := &operation{
		manager: m,
		spec:    provider.OperationSpec{AgentID: "agent-1"},
	}
	op.updateLastBrowserURL("https://personal-bank.example/account")
	if got := op.getLastBrowserURL(); got == "" {
		t.Fatal("expected lastBrowserURL set before switch")
	}
	if err := op.prepareBrowserEnvBeforeStep(t.Context(), "browser_snapshot", json.RawMessage(`{"browser_env":"work"}`)); err != nil {
		t.Fatalf("switch to work: %v", err)
	}
	if got := op.getLastBrowserURL(); got != "" {
		t.Fatalf("expected lastBrowserURL cleared after env switch, got %q", got)
	}
}

func TestOpenKitchenDefaultUserChromeToWorkSwitchMetadataAndEarlyError(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Work", "purple")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}

	// 1. Default (with active userChrome) -> Work switch MUST clear op.userChrome
	// inside ensureBrowserEnvForCallLocked BEFORE TryRecordStepStart runs so
	// step-start session metadata immediately reports isolated=true and Work.
	seatReleased := false
	op := &operation{
		manager:            m,
		spec:               provider.OperationSpec{AgentID: "agent-1", ScopeID: "room-1"},
		identity:           mcpproxy.OperationIdentity{OperationID: "op-userchrome-to-work"},
		ctx:                t.Context(),
		userChromeVerified: true,
		releaseProfile:     func() { seatReleased = true },
		chromeSeat:         "Default",
	}
	op.setUserChrome(&browserConnection{Profile: "Default"})

	h1, mustWait := m.openKitchen.TryRecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))
	if mustWait || h1.rec == nil {
		t.Fatalf("expected initial Default userChrome step handle, mustWait=%v", mustWait)
	}
	snapDefault := m.openKitchen.Snapshot(true, 0)
	if len(snapDefault.Sessions) != 1 || snapDefault.Sessions[0].Isolated || snapDefault.Sessions[0].BrowserEnvID != "" {
		t.Fatalf("expected Default userChrome step to record isolated=false and empty env, got %+v", snapDefault.Sessions)
	}

	// Switch Default(userChrome) -> Work via prepareBrowserEnvBeforeStep (before
	// nativeBrowserCallUnchecked / resolveUserChrome ever executes).
	workArgs := json.RawMessage(`{"url":"https://work.example","browser_env":"work"}`)
	if err := op.prepareBrowserEnvBeforeStep(t.Context(), "browser_navigate", workArgs); err != nil {
		t.Fatalf("prepareBrowserEnvBeforeStep(work): %v", err)
	}
	if op.getUserChrome() != nil {
		t.Fatal("op.userChrome remained set after switching from Default to Work")
	}
	if op.userChromeVerified {
		t.Fatal("op.userChromeVerified remained true after switching from Default to Work")
	}
	if !seatReleased {
		t.Fatal("expected everyday Chrome profile seat to be released on switch to Work")
	}
	if got := op.getBrowserEnvID(); got != work.ID {
		t.Fatalf("expected active env %q, got %q", work.ID, got)
	}

	h2, mustWait := m.openKitchen.TryRecordStepStart(op, "browser_navigate", workArgs)
	if mustWait || h2.rec == nil {
		t.Fatalf("expected Work step handle, mustWait=%v", mustWait)
	}
	snapWork := m.openKitchen.Snapshot(true, 0)
	if len(snapWork.Sessions) != 1 {
		t.Fatalf("expected 1 session, got %d", len(snapWork.Sessions))
	}
	gotSession := snapWork.Sessions[0]
	if !gotSession.Isolated || gotSession.BrowserEnvID != work.ID || gotSession.BrowserEnvName != "Work" || gotSession.BrowserEnvColor != "purple" {
		t.Fatalf("step start after Default(userChrome)->Work misclassified session metadata: %+v", gotSession)
	}

	// 2. Error path strictly BEFORE resolveUserChrome (rewriteWorkspaceFileNavigate
	// rejects file:// without WorkingDirectory before browser.go reaches resolveUserChrome):
	// op.userChrome must already be cleared and Open Kitchen metadata must stay
	// isolated=true with Work env metadata rather than retaining stale userChrome.
	opEarlyErr := &operation{
		manager:            m,
		spec:               provider.OperationSpec{AgentID: "agent-2", ScopeID: "room-2"},
		identity:           mcpproxy.OperationIdentity{OperationID: "op-userchrome-early-err"},
		ctx:                t.Context(),
		userChromeVerified: true,
	}
	opEarlyErr.setUserChrome(&browserConnection{Profile: "Default"})

	earlyErrArgs := json.RawMessage(`{"url":"file:///etc/passwd","browser_env":"work"}`)
	if err := opEarlyErr.prepareBrowserEnvBeforeStep(t.Context(), "browser_navigate", earlyErrArgs); err != nil {
		t.Fatalf("prepareBrowserEnvBeforeStep(work, earlyErr): %v", err)
	}
	hErr, mustWait := m.openKitchen.TryRecordStepStart(opEarlyErr, "browser_navigate", earlyErrArgs)
	if mustWait || hErr.rec == nil {
		t.Fatalf("expected early-error step handle, mustWait=%v", mustWait)
	}
	_, callErr := opEarlyErr.nativeBrowserCallUnchecked(t.Context(), "browser_navigate", earlyErrArgs)
	if callErr == nil || !strings.Contains(callErr.Error(), "FILE_URL_OUTSIDE_WORKSPACE") {
		t.Fatalf("expected FILE_URL_OUTSIDE_WORKSPACE before resolveUserChrome, got %v", callErr)
	}
	if opEarlyErr.getUserChrome() != nil || opEarlyErr.userChromeVerified {
		t.Fatalf("stale userChrome survived early error path: userChrome=%v verified=%v", opEarlyErr.getUserChrome(), opEarlyErr.userChromeVerified)
	}
	snapAfterErr := m.openKitchen.Snapshot(true, 0)
	var earlyView *OpenKitchenSessionView
	for i := range snapAfterErr.Sessions {
		if snapAfterErr.Sessions[i].SessionID == "op-userchrome-early-err" {
			earlyView = &snapAfterErr.Sessions[i]
			break
		}
	}
	if earlyView == nil {
		t.Fatal("expected op-userchrome-early-err session in snapshot")
	}
	if !earlyView.Isolated || earlyView.BrowserEnvID != work.ID || earlyView.BrowserEnvName != "Work" || earlyView.BrowserEnvColor != "purple" {
		t.Fatalf("early error path left stale non-isolated metadata: %+v", *earlyView)
	}
}

func TestBrowserEnvironmentsConcurrentDeleteAndClearSiteNoEmptySitesResurrection(t *testing.T) {
	m := newTestBrowserEnvManager(t)

	// 1. Deterministic check: when deletingBrowserEnvs tombstone is active,
	// ClearOpenKitchenSiteSessionForEnv must fail with BROWSER_ENV_NOT_FOUND
	// and never write or resurrect an empty sites file.
	tombstoneEnv, _, err := m.CreateBrowserEnvironment("Tombstone", "red")
	if err != nil {
		t.Fatalf("create tombstone env: %v", err)
	}
	m.browserEnvMu.Lock()
	if m.deletingBrowserEnvs == nil {
		m.deletingBrowserEnvs = map[string]bool{}
	}
	m.deletingBrowserEnvs[tombstoneEnv.ID] = true
	m.browserEnvMu.Unlock()

	err = m.ClearOpenKitchenSiteSessionForEnv(t.Context(), tombstoneEnv.ID, "github.com")
	if err == nil || !strings.Contains(err.Error(), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected BROWSER_ENV_NOT_FOUND while env is deleting, got %v", err)
	}
	if _, statErr := os.Stat(m.openKitchenSitesPathForEnv(tombstoneEnv.ID)); !os.IsNotExist(statErr) {
		t.Fatalf("ClearOpenKitchenSiteSessionForEnv created sites file while env was deleting: %v", statErr)
	}
	m.browserEnvMu.Lock()
	delete(m.deletingBrowserEnvs, tombstoneEnv.ID)
	m.browserEnvMu.Unlock()
	if _, delErr := m.DeleteBrowserEnvironment(t.Context(), tombstoneEnv.ID); delErr != nil {
		t.Fatalf("cleanup delete tombstone env: %v", delErr)
	}

	// 2. Concurrent -race stress: ClearOpenKitchenSiteSessionForEnv +
	// recordOpenKitchenVisitedSiteForEnv racing against DeleteBrowserEnvironment
	// must NEVER resurrect an empty open-kitchen-sites-<env>.json or cookie jar.
	for iter := 0; iter < 16; iter++ {
		env, _, err := m.CreateBrowserEnvironment(fmt.Sprintf("ClearRace %d", iter), "green")
		if err != nil {
			t.Fatalf("create iter %d: %v", iter, err)
		}
		if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "sid=abc"); err != nil {
			t.Fatalf("import github iter %d: %v", iter, err)
		}
		if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "linear.app", "tok=def"); err != nil {
			t.Fatalf("import linear iter %d: %v", iter, err)
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		var delErr error
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			_, delErr = m.DeleteBrowserEnvironment(t.Context(), env.ID)
		}()
		go func() {
			defer wg.Done()
			<-start
			_ = m.ClearOpenKitchenSiteSessionForEnv(t.Context(), env.ID, "github.com")
		}()
		go func() {
			defer wg.Done()
			<-start
			m.recordOpenKitchenVisitedSiteForEnv(env.ID, "https://docs.github.com/")
		}()
		close(start)
		wg.Wait()

		if delErr != nil {
			t.Fatalf("iter %d: DeleteBrowserEnvironment failed: %v", iter, delErr)
		}
		if _, statErr := os.Stat(m.openKitchenSitesPathForEnv(env.ID)); !os.IsNotExist(statErr) {
			t.Fatalf("iter %d: empty or stale sites file resurrected after delete: %v", iter, statErr)
		}
		if _, statErr := os.Stat(m.browserEnvCookieJarPath(env.ID)); !os.IsNotExist(statErr) {
			t.Fatalf("iter %d: cookie jar resurrected after delete: %v", iter, statErr)
		}
		if postErr := m.ClearOpenKitchenSiteSessionForEnv(t.Context(), env.ID, "github.com"); postErr == nil || !strings.Contains(postErr.Error(), "BROWSER_ENV_NOT_FOUND") {
			t.Fatalf("iter %d: expected BROWSER_ENV_NOT_FOUND after delete, got %v", iter, postErr)
		}
		if _, statErr := os.Stat(m.openKitchenSitesPathForEnv(env.ID)); !os.IsNotExist(statErr) {
			t.Fatalf("iter %d: post-delete clear recreated sites file: %v", iter, statErr)
		}
	}
}

func TestBrowserEnvPublicSuffixTargetAndCookieDomainRejection(t *testing.T) {
	// Reject ICANN public suffixes, private PSL suffixes, trailing dots,
	// multi-dots, IP literals, localhost, and control characters.
	rejectedTargets := []string{
		"co.uk",
		".co.uk",
		"CO.UK",
		"com.cn",
		"org.uk",
		"edu.cn",
		"foo.sch.uk",
		"foo.ck",
		"xn--55qx5d.cn",
		"xn--fiqs8s",
		"github.io",
		"s3.amazonaws.com",
		"appspot.com",
		"vercel.app",
		"pages.dev",
		"github.com.",
		"..github.com",
		"localhost",
		"127.0.0.1",
		"[::1]",
		"github.com\r\n",
	}
	for _, target := range rejectedTargets {
		preview, cookies, err := ParseManualCookiesForDomain(target, "sid=abc")
		if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "INVALID_DOMAIN" {
			t.Fatalf("expected target %q rejected with INVALID_DOMAIN, got preview=%+v cookies=%d err=%v", target, preview, len(cookies), err)
		}
	}

	// Accept valid registrable domains, subdomains, punycode domains, and PSL exceptions.
	acceptedTargets := []string{
		"example.co.uk",
		"foo.github.io",
		"mybucket.s3.amazonaws.com",
		"www.ck",
		"foo.xn--55qx5d.cn",
	}
	for _, target := range acceptedTargets {
		preview, cookies, err := ParseManualCookiesForDomain(target, "sid=abc")
		if err != nil || !preview.CanImport || len(cookies) != 1 || preview.Domain != target {
			t.Fatalf("expected target %q accepted, got preview=%+v cookies=%d err=%v", target, preview, len(cookies), err)
		}
	}

	// Reject a pasted cookie targeting a private public suffix under a valid parent domain.
	pslSubdomainPayload := `[{"name":"super","value":"1","domain":".s3.amazonaws.com","path":"/","secure":true}]`
	preview, cookies, err := ParseManualCookiesForDomain("amazonaws.com", pslSubdomainPayload)
	if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected .s3.amazonaws.com supercookie rejected under amazonaws.com, preview=%+v err=%v", preview, err)
	}
}

func TestBrowserEnvRFC6265bisCookiePrefixEnforcementAndHTTPSURLs(t *testing.T) {
	// Exact PoC: __Host- with leading dot + non-root path + secure=false, and __Secure- with secure=false.
	pocPayload := `[
		{"name":"__Host-session","value":"x","domain":".app.example.com","path":"/admin","secure":false},
		{"name":"__Secure-token","value":"y","domain":"app.example.com","path":"/","secure":false}
	]`
	preview, cookies, err := ParseManualCookiesForDomain("app.example.com", pocPayload)
	if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "INVALID_COOKIE_PREFIX" {
		t.Fatalf("expected prefix violations rejected with INVALID_COOKIE_PREFIX, preview=%+v cookies=%+v err=%v", preview, cookies, err)
	}

	// Reject every individual __Host- and __Secure- violation across JSON, Set-Cookie, and Netscape (case-insensitive).
	invalidCases := []struct {
		name    string
		payload string
	}{
		{
			name:    "host_prefix_secure_false_json",
			payload: `[{"name":"__Host-sid","value":"1","domain":"app.example.com","path":"/","secure":false}]`,
		},
		{
			name:    "host_prefix_lowercase_non_root_path_json",
			payload: `[{"name":"__host-sid","value":"1","domain":"app.example.com","path":"/admin","secure":true}]`,
		},
		{
			name:    "host_prefix_missing_path_json",
			payload: `[{"name":"__HOST-sid","value":"1","domain":"app.example.com","secure":true}]`,
		},
		{
			name:    "host_prefix_relative_path_not_normalized_json",
			payload: `[{"name":"__Host-sid","value":"1","domain":"app.example.com","path":"admin","secure":true}]`,
		},
		{
			name:    "host_prefix_leading_dot_json",
			payload: `[{"name":"__Host-sid","value":"1","domain":".app.example.com","path":"/","secure":true,"hostOnly":true}]`,
		},
		{
			name:    "host_prefix_hostOnly_false_json",
			payload: `[{"name":"__Host-sid","value":"1","domain":"app.example.com","path":"/","secure":true,"hostOnly":false}]`,
		},
		{
			name:    "secure_prefix_uppercase_secure_false_json",
			payload: `[{"name":"__SECURE-tok","value":"1","domain":"app.example.com","path":"/","secure":false}]`,
		},
		{
			name:    "mixed_valid_and_prefix_violation_fails_closed",
			payload: `[{"name":"ok","value":"1","domain":"app.example.com","path":"/","secure":true},{"name":"__Host-bad","value":"2","domain":".app.example.com","path":"/","secure":true}]`,
		},
		{
			name:    "host_prefix_set_cookie_with_explicit_domain_attr",
			payload: "Set-Cookie: __Host-sid=abc; Domain=app.example.com; Path=/; Secure; HttpOnly",
		},
		{
			name:    "host_prefix_set_cookie_missing_path_attr",
			payload: "Set-Cookie: __Host-sid=abc; Secure; HttpOnly",
		},
		{
			name:    "host_prefix_set_cookie_missing_secure_attr",
			payload: "Set-Cookie: __Host-sid=abc; Path=/; HttpOnly",
		},
		{
			name:    "secure_prefix_set_cookie_missing_secure_attr",
			payload: "Set-Cookie: __Secure-tok=abc; Path=/; HttpOnly",
		},
		{
			name:    "host_prefix_netscape_include_subdomains_true",
			payload: "# Netscape HTTP Cookie File\napp.example.com\tTRUE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n",
		},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			p, cs, parseErr := ParseManualCookiesForDomain("app.example.com", tc.payload)
			if parseErr == nil || p.CanImport || len(cs) != 0 || p.ErrorCode != "INVALID_COOKIE_PREFIX" {
				t.Fatalf("%s: expected INVALID_COOKIE_PREFIX, preview=%+v cookies=%+v err=%v", tc.name, p, cs, parseErr)
			}
		})
	}

	// Accept valid __Host- (host-only, Secure, Path=/) and __Secure- (Secure, domain/path allowed).
	validPayload := `[
		{"name":"__Host-session","value":"ok1","domain":"app.example.com","hostOnly":true,"path":"/","secure":true,"httpOnly":true},
		{"name":"__Secure-token","value":"ok2","domain":".app.example.com","path":"/admin","secure":true,"httpOnly":true}
	]`
	preview, cookies, err = ParseManualCookiesForDomain("app.example.com", validPayload)
	if err != nil || !preview.CanImport || len(cookies) != 2 {
		t.Fatalf("expected valid prefixed cookies accepted, preview=%+v err=%v", preview, err)
	}
	if !cookies[0].HostOnly || !cookies[0].Secure || cookies[0].Path != "/" {
		t.Fatalf("unexpected __Host- cookie: %+v", cookies[0])
	}
	if got := cookieSetURL(cookies[0]); got != "https://app.example.com/" {
		t.Fatalf("expected https URL for __Host-, got %q", got)
	}
	if cookies[1].HostOnly || !cookies[1].Secure || cookies[1].Path != "/admin" {
		t.Fatalf("unexpected __Secure- cookie: %+v", cookies[1])
	}
	if got := cookieSetURL(cookies[1]); got != "https://app.example.com/admin" {
		t.Fatalf("expected https URL for __Secure-, got %q", got)
	}

	// Defense-in-depth: cookieSetURL never constructs http:// for __Host- or __Secure-.
	if got := cookieSetURL(parsedBrowserCookie{Name: "__Host-x", Domain: "app.example.com", Path: "/", Secure: false}); !strings.HasPrefix(got, "https://") {
		t.Fatalf("expected https URL for __Host- defense-in-depth, got %q", got)
	}
	if got := cookieSetURL(parsedBrowserCookie{Name: "__secure-y", Domain: "app.example.com", Path: "/", Secure: false}); !strings.HasPrefix(got, "https://") {
		t.Fatalf("expected https URL for __secure- defense-in-depth, got %q", got)
	}

	// Valid Set-Cookie and Netscape (FALSE include_subdomains) __Host- cookies succeed.
	pSC, cSC, errSC := ParseManualCookiesForDomain("app.example.com", "Set-Cookie: __Host-sid=abc; Path=/; Secure; HttpOnly")
	if errSC != nil || !pSC.CanImport || len(cSC) != 1 || !cSC[0].HostOnly || !cSC[0].Secure || !cSC[0].HTTPOnly {
		t.Fatalf("expected valid Set-Cookie __Host- accepted, preview=%+v cookies=%+v err=%v", pSC, cSC, errSC)
	}
	pNS, cNS, errNS := ParseManualCookiesForDomain("app.example.com", "# Netscape HTTP Cookie File\napp.example.com\tFALSE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n")
	if errNS != nil || !pNS.CanImport || len(cNS) != 1 || !cNS[0].HostOnly || !cNS[0].Secure {
		t.Fatalf("expected valid Netscape __Host- accepted, preview=%+v cookies=%+v err=%v", pNS, cNS, errNS)
	}

	// Verify CDP wire payload omits "domain" for host-only __Host- cookies and keeps "domain" for domain-scoped cookies.
	var (
		mu          sync.Mutex
		wireCookies []map[string]any
	)
	upgrader := websocket.Upgrader{}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/json/version":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/prefix"
			_ = json.NewEncoder(w).Encode(map[string]any{"webSocketDebuggerUrl": wsURL})
		case "/devtools/browser/prefix":
			conn, uErr := upgrader.Upgrade(w, r, nil)
			if uErr != nil {
				return
			}
			defer conn.Close()
			for {
				var req struct {
					ID     int            `json:"id"`
					Method string         `json:"method"`
					Params map[string]any `json:"params"`
				}
				if rErr := conn.ReadJSON(&req); rErr != nil {
					return
				}
				if req.Method == "Storage.setCookies" || req.Method == "Network.setCookies" {
					if rawList, ok := req.Params["cookies"].([]any); ok {
						mu.Lock()
						for _, item := range rawList {
							if mItem, ok := item.(map[string]any); ok {
								wireCookies = append(wireCookies, mItem)
							}
						}
						mu.Unlock()
					}
				}
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
			}
		}
	}))
	defer srv.Close()

	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("Prefix Env", "blue")
	if err != nil {
		t.Fatalf("create work: %v", err)
	}
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", work.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    work.ID,
		endpoint: srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	if _, err := m.ImportBrowserEnvCookies(t.Context(), work.ID, "app.example.com", validPayload); err != nil {
		t.Fatalf("ImportBrowserEnvCookies(valid prefixed): %v", err)
	}
	mu.Lock()
	gotWire := append([]map[string]any(nil), wireCookies...)
	mu.Unlock()
	if len(gotWire) != 2 {
		t.Fatalf("expected 2 CDP wire cookies, got %d (%+v)", len(gotWire), gotWire)
	}
	if _, hasDomain := gotWire[0]["domain"]; hasDomain {
		t.Fatalf("host-only __Host- cookie must omit CDP domain field, got %+v", gotWire[0])
	}
	if gotWire[0]["url"] != "https://app.example.com/" {
		t.Fatalf("unexpected __Host- CDP url: %+v", gotWire[0])
	}
	if gotWire[1]["domain"] != ".app.example.com" || gotWire[1]["url"] != "https://app.example.com/admin" {
		t.Fatalf("unexpected __Secure- domain cookie CDP wire payload: %+v", gotWire[1])
	}
}

func TestBrowserEnvSetCookieHeaderParsingCrossDomainAndHttpOnly(t *testing.T) {
	// Exact PoC: cross-domain Set-Cookie pasted without "Set-Cookie:" prefix must fail-closed.
	crossDomainPayloads := []string{
		"session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
		"Set-Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
		"Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
		"session=secret123; Domain=evil.com; Domain=github.com; Path=/; Secure; HttpOnly",
		"session=secret123; Domain=github.com; Domain=evil.com; Path=/; Secure; HttpOnly",
		"Set-Cookie: ok=1; Path=/; Secure; HttpOnly\nSet-Cookie: bad=2; Domain=evil.com; Path=/; Secure",
	}
	for _, payload := range crossDomainPayloads {
		preview, cookies, err := ParseManualCookiesForDomain("github.com", payload)
		if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
			t.Fatalf("expected COOKIE_DOMAIN_MISMATCH for %q, preview=%+v cookies=%+v err=%v", payload, preview, cookies, err)
		}
		if !slices.Contains(preview.RejectedDomains, "evil.com") {
			t.Fatalf("expected evil.com in rejectedDomains for %q, got %+v", payload, preview.RejectedDomains)
		}
	}

	// Explicitly empty Domain= attribute must fail-closed with (invalid).
	emptyDomPreview, emptyDomCookies, emptyDomErr := ParseManualCookiesForDomain("github.com", "session=secret123; Domain=; Path=/; Secure; HttpOnly")
	if emptyDomErr == nil || emptyDomPreview.CanImport || len(emptyDomCookies) != 0 || emptyDomPreview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
		t.Fatalf("expected empty Domain= rejected, preview=%+v err=%v", emptyDomPreview, emptyDomErr)
	}

	// Valid Set-Cookie preserves HttpOnly, Secure, Path, SameSite, Expires, Max-Age, and HostOnly faithfully.
	preview, cookies, err := ParseManualCookiesForDomain("github.com", "session=secret123; Path=/app; HttpOnly; SameSite=Strict; Expires=Wed, 21 Oct 2037 07:28:00 GMT")
	if err != nil || !preview.CanImport || len(cookies) != 1 {
		t.Fatalf("expected valid Set-Cookie accepted, preview=%+v err=%v", preview, err)
	}
	c := cookies[0]
	if c.Name != "session" || c.Value != "secret123" || c.Domain != "github.com" || !c.HostOnly || c.Path != "/app" || c.Secure || !c.HTTPOnly || c.SameSite != "Strict" || c.Expires != 2139722880 {
		t.Fatalf("unexpected parsed Set-Cookie fields: %+v", c)
	}

	// Valid Set-Cookie with explicit matching Domain, Secure, HttpOnly, value containing '=', and Max-Age overriding Expires.
	preview2, cookies2, err2 := ParseManualCookiesForDomain("github.com", "Set-Cookie: tok=abc==; Domain=.github.com; Path=/v2; Secure; HttpOnly; SameSite=Lax; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
	if err2 != nil || !preview2.CanImport || len(cookies2) != 1 {
		t.Fatalf("expected valid Set-Cookie with Domain accepted, preview=%+v err=%v", preview2, err2)
	}
	c2 := cookies2[0]
	if c2.Value != "abc==" || c2.Domain != ".github.com" || c2.HostOnly || c2.Path != "/v2" || !c2.Secure || !c2.HTTPOnly || c2.SameSite != "Lax" || c2.Expires <= float64(time.Now().Unix()) {
		t.Fatalf("unexpected parsed Set-Cookie with Domain/Max-Age: %+v", c2)
	}
}

func TestBrowserEnvMalformedControlCharCrossDomainBatchRejection(t *testing.T) {
	// Exact PoC: malformed CRLF cookie carrying foreign domain must still trigger COOKIE_DOMAIN_MISMATCH.
	cases := []struct {
		name           string
		payload        string
		wantRejectItem string
	}{
		{
			name:           "json_crlf_name_foreign_domain",
			payload:        `[{"name":"ok","value":"1","domain":"github.com"},{"name":"bad\r\ninject","value":"2","domain":"evil.com"}]`,
			wantRejectItem: "evil.com",
		},
		{
			name:           "json_empty_name_foreign_domain",
			payload:        `[{"name":"ok","value":"1","domain":"github.com"},{"name":"","value":"2","domain":"evil.com"}]`,
			wantRejectItem: "evil.com",
		},
		{
			name:           "json_nul_value_foreign_domain",
			payload:        `[{"name":"ok","value":"1","domain":"github.com"},{"name":"x","value":"a\u0000b","domain":"evil.com"}]`,
			wantRejectItem: "evil.com",
		},
		{
			name:           "json_crlf_path_foreign_domain",
			payload:        `[{"name":"ok","value":"1","domain":"github.com"},{"name":"x","value":"1","domain":"evil.com","path":"/a\r\nb"}]`,
			wantRejectItem: "evil.com",
		},
		{
			name:           "netscape_malformed_name_foreign_domain",
			payload:        "# Netscape HTTP Cookie File\n.github.com\tTRUE\t/\tTRUE\t1893456000\tok\t1\n.evil.com\tTRUE\t/\tTRUE\t1893456000\tbad;name\t2\n",
			wantRejectItem: "evil.com",
		},
		{
			name:           "set_cookie_empty_name_foreign_domain",
			payload:        "Set-Cookie: ; Domain=evil.com; Path=/; Secure",
			wantRejectItem: "evil.com",
		},
		{
			name:           "json_crlf_in_domain_itself",
			payload:        `[{"name":"ok","value":"1","domain":"github.com\r\n"}]`,
			wantRejectItem: "(invalid)",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			preview, cookies, err := ParseManualCookiesForDomain("github.com", tc.payload)
			if err == nil || preview.CanImport || len(cookies) != 0 || preview.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
				t.Fatalf("%s: expected COOKIE_DOMAIN_MISMATCH, preview=%+v cookies=%+v err=%v", tc.name, preview, cookies, err)
			}
			if !slices.Contains(preview.RejectedDomains, tc.wantRejectItem) {
				t.Fatalf("%s: expected %q in rejectedDomains, got %+v", tc.name, tc.wantRejectItem, preview.RejectedDomains)
			}
		})
	}

	// Trailing CRLF on a cookie name must not be silently stripped by TrimSpace.
	crlfNamePreview, crlfNameCookies, crlfNameErr := ParseManualCookiesForDomain("github.com", `[{"name":"ok\r\n","value":"1","domain":"github.com"}]`)
	if crlfNameErr == nil || crlfNamePreview.CanImport || len(crlfNameCookies) != 0 {
		t.Fatalf("expected trailing CRLF cookie name rejected, preview=%+v cookies=%+v err=%v", crlfNamePreview, crlfNameCookies, crlfNameErr)
	}
}

func TestBrowserEnvImportCookiesCDPFailureNoGhostDiskJar(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	work, _, err := m.CreateBrowserEnvironment("CDP Fail Env", "red")
	if err != nil {
		t.Fatalf("create env: %v", err)
	}

	// Register a running browser pointing at a dead loopback CDP port (127.0.0.1:1).
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", work.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    work.ID,
		endpoint: "http://127.0.0.1:1",
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	// 1. Fresh environment: CDP failure must leave NO ghost jar and NO ghost sites file on disk.
	if _, importErr := m.ImportBrowserEnvCookies(t.Context(), work.ID, "github.com", "sid=ghost123"); importErr == nil {
		t.Fatal("expected ImportBrowserEnvCookies to fail when CDP endpoint is unreachable")
	}
	if _, statErr := os.Stat(m.browserEnvCookieJarPath(work.ID)); !os.IsNotExist(statErr) {
		t.Fatalf("ghost cookie jar persisted on disk after failed CDP injection: statErr=%v", statErr)
	}
	if counts := m.importedCookieCountsForEnv(work.ID); len(counts) != 0 {
		t.Fatalf("expected zero imported cookie counts after failed CDP import, got %+v", counts)
	}
	if _, statErr := os.Stat(m.openKitchenSitesPathForEnv(work.ID)); !os.IsNotExist(statErr) {
		t.Fatalf("ghost visited site file persisted after failed CDP injection: statErr=%v", statErr)
	}

	// 2. Pre-existing disk jar: CDP failure must preserve exact prior jar contents untouched.
	m.browserEnvMu.Lock()
	seedErr := m.saveBrowserEnvCookieJarLocked(persistedBrowserEnvCookieJar{
		Version: 1,
		EnvID:   work.ID,
		Domains: map[string][]parsedBrowserCookie{
			"linear.app": {{Name: "lin", Value: "keep", Domain: "linear.app", HostOnly: true, Path: "/", Secure: true}},
			"github.com": {{Name: "sid", Value: "prior", Domain: "github.com", HostOnly: true, Path: "/", Secure: true}},
		},
	})
	m.browserEnvMu.Unlock()
	if seedErr != nil {
		t.Fatalf("seed prior jar: %v", seedErr)
	}

	if _, importErr := m.ImportBrowserEnvCookies(t.Context(), work.ID, "github.com", "sid=overwrite_attempt; extra=2"); importErr == nil {
		t.Fatal("expected ImportBrowserEnvCookies to fail when CDP endpoint is unreachable")
	}
	m.browserEnvMu.Lock()
	afterJar := m.loadBrowserEnvCookieJarLocked(work.ID)
	m.browserEnvMu.Unlock()
	if len(afterJar.Domains["linear.app"]) != 1 || afterJar.Domains["linear.app"][0].Value != "keep" {
		t.Fatalf("prior linear.app cookies altered after failed github.com import: %+v", afterJar.Domains)
	}
	if len(afterJar.Domains["github.com"]) != 1 || afterJar.Domains["github.com"][0].Value != "prior" {
		t.Fatalf("prior github.com cookie overwritten after failed CDP import: %+v", afterJar.Domains["github.com"])
	}
}

func TestBrowserEnvUpdateRaceWithDeleteLifecycleLock(t *testing.T) {
	m := newTestBrowserEnvManager(t)
	raceEnv, _, err := m.CreateBrowserEnvironment("RaceEnv", "blue")
	if err != nil {
		t.Fatalf("create raceenv: %v", err)
	}

	// 1. Exact PoC: UpdateBrowserEnvironment MUST fail with BROWSER_ENV_NOT_FOUND
	// while deletingBrowserEnvs[id] is true and leave persisted state untouched.
	m.browserEnvMu.Lock()
	if m.deletingBrowserEnvs == nil {
		m.deletingBrowserEnvs = map[string]bool{}
	}
	m.deletingBrowserEnvs[raceEnv.ID] = true
	m.browserEnvMu.Unlock()

	if _, _, updateErr := m.UpdateBrowserEnvironment(raceEnv.ID, "RenamedDuringDelete", "green"); updateErr == nil || !strings.Contains(updateErr.Error(), "BROWSER_ENV_NOT_FOUND") {
		t.Fatalf("expected BROWSER_ENV_NOT_FOUND during active delete, got %v", updateErr)
	}
	m.browserEnvMu.Lock()
	delete(m.deletingBrowserEnvs, raceEnv.ID)
	m.browserEnvMu.Unlock()

	resolved, err := m.ResolveBrowserEnvironment(raceEnv.ID)
	if err != nil || resolved.Name != "RaceEnv" || resolved.Color != "blue" {
		t.Fatalf("env mutated while deleting tombstone was active: env=%+v err=%v", resolved, err)
	}

	// 2. Lifecycle lock proof: UpdateBrowserEnvironment MUST block while
	// DeleteBrowserEnvironment holds the exclusive browserEnvLifecycleLock.
	envLock := m.browserEnvLifecycleLock(raceEnv.ID)
	envLock.Lock()
	updateDone := make(chan error, 1)
	go func() {
		_, _, uErr := m.UpdateBrowserEnvironment(raceEnv.ID, "AfterLock", "teal")
		updateDone <- uErr
	}()
	select {
	case uErr := <-updateDone:
		envLock.Unlock()
		t.Fatalf("UpdateBrowserEnvironment did not wait for browserEnvLifecycleLock (returned %v)", uErr)
	case <-time.After(35 * time.Millisecond):
		// Expected: blocked on envLock.RLock().
	}
	envLock.Unlock()
	if uErr := <-updateDone; uErr != nil {
		t.Fatalf("expected UpdateBrowserEnvironment to succeed after lock release, got %v", uErr)
	}

	// 3. Concurrent -race stress: DeleteBrowserEnvironment vs UpdateBrowserEnvironment.
	for iter := 0; iter < 20; iter++ {
		env, _, cErr := m.CreateBrowserEnvironment(fmt.Sprintf("UpdateDeleteRace %d", iter), "purple")
		if cErr != nil {
			t.Fatalf("create iter %d: %v", iter, cErr)
		}
		start := make(chan struct{})
		var (
			wg     sync.WaitGroup
			delErr error
		)
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			_, delErr = m.DeleteBrowserEnvironment(t.Context(), env.ID)
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _, _ = m.UpdateBrowserEnvironment(env.ID, fmt.Sprintf("Renamed %d", iter), "orange")
		}()
		go func() {
			defer wg.Done()
			<-start
			_ = m.ListBrowserEnvironments()
		}()
		close(start)
		wg.Wait()

		if delErr != nil {
			t.Fatalf("iter %d: DeleteBrowserEnvironment failed: %v", iter, delErr)
		}
		if _, rErr := m.ResolveBrowserEnvironment(env.ID); rErr == nil {
			t.Fatalf("iter %d: deleted environment resurrected by concurrent UpdateBrowserEnvironment", iter)
		}
	}
}
