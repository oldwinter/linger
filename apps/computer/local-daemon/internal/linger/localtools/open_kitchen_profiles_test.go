package localtools

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	_ "modernc.org/sqlite"
)

func createTestCookiesDB(t *testing.T, dbPath string, hosts []string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		t.Fatalf("mkdir cookies dir: %v", err)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE cookies (host_key TEXT NOT NULL, name TEXT NOT NULL)`); err != nil {
		t.Fatalf("create table: %v", err)
	}
	for i, h := range hosts {
		if _, err := db.Exec(`INSERT INTO cookies (host_key, name) VALUES (?, ?)`, h, "c"+string(rune('a'+i%26))); err != nil {
			t.Fatalf("insert cookie: %v", err)
		}
	}
}

func TestOpenKitchenHTTPRejectsDoubleEscapedAndTraversalSessionIDs(t *testing.T) {
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer m.Close()
	handler := m.OpenKitchenHTTPHandler()

	for _, rawPath := range []string{
		"/open-kitchen/sessions/op%2500bad/stop",
		"/open-kitchen/sessions/op%00bad/stop",
		"/open-kitchen/sessions/..%2fetc/stop",
		"/open-kitchen/sessions/op..bad/stop",
		"/open-kitchen/sessions/-leading-dash/stop",
	} {
		req := httptest.NewRequest(http.MethodPost, rawPath, strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
			t.Fatalf("POST %s returned %d (%s), want 400 or 404", rawPath, rec.Code, rec.Body.String())
		}
	}
}

func TestOpenKitchenCDPSkipsInternalChromePagesAndEnforcesReadLimit(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		mu             sync.Mutex
		connectedPaths []string
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			wsBase := "ws" + strings.TrimPrefix(srv.URL, "http")
			_ = json.NewEncoder(w).Encode([]cdpPageTarget{
				{
					ID:                   "passwords",
					Type:                 "page",
					Title:                "Password Manager",
					URL:                  "chrome://settings/passwords",
					WebSocketDebuggerURL: wsBase + "/devtools/page/passwords",
				},
				{
					ID:                   "edge-settings",
					Type:                 "page",
					Title:                "Edge Settings",
					URL:                  "edge://settings",
					WebSocketDebuggerURL: wsBase + "/devtools/page/edge",
				},
				{
					ID:                   "blank",
					Type:                 "page",
					Title:                "about:blank",
					URL:                  "about:blank",
					WebSocketDebuggerURL: wsBase + "/devtools/page/blank",
				},
			})
		case "/devtools/page/blank":
			mu.Lock()
			connectedPaths = append(connectedPaths, r.URL.Path)
			mu.Unlock()
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var req struct {
				ID int `json:"id"`
			}
			_ = json.Unmarshal(raw, &req)
			// Send an oversized >4 MiB reply to verify SetReadLimit protects dispatchOpenKitchenInput.
			huge := map[string]any{
				"id":     req.ID,
				"result": map[string]any{"blob": strings.Repeat("X", 5*1024*1024)},
			}
			_ = conn.WriteJSON(huge)
		default:
			mu.Lock()
			connectedPaths = append(connectedPaths, r.URL.Path)
			mu.Unlock()
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	target, err := discoverOpenKitchenPageTarget(t.Context(), srv.URL)
	if err != nil {
		t.Fatalf("discoverOpenKitchenPageTarget: %v", err)
	}
	if target.URL != "about:blank" || target.ID != "blank" {
		t.Fatalf("selected target = %+v, want about:blank (must never select chrome://settings/passwords)", target)
	}

	err = dispatchOpenKitchenInput(t.Context(), srv.URL, OpenKitchenTakeoverInput{Type: "move", X: 10, Y: 20})
	if err == nil {
		t.Fatal("expected dispatchOpenKitchenInput to fail when CDP response exceeds read limit")
	}
	mu.Lock()
	defer mu.Unlock()
	if slices.Contains(connectedPaths, "/devtools/page/passwords") {
		t.Fatalf("CDP connected to chrome://settings/passwords: %v", connectedPaths)
	}
}

func TestOpenKitchenDetectorUTF8RuneSafeTruncation(t *testing.T) {
	longCJKTitle := strings.Repeat("\u4e2d\u6587\u6807\u9898", 40)
	_, title := extractPageURLAndTitle("- Page URL: https://example.com\n- Page Title: " + longCJKTitle)
	if !utf8.ValidString(title) {
		t.Fatalf("truncated title is not valid UTF-8: %q", title)
	}
	if len([]rune(title)) != 120 {
		t.Fatalf("truncated title rune count = %d, want 120", len([]rune(title)))
	}

	longCJKLabel := strings.Repeat("\u6309\u94ae\u6807\u7b7e", 20)
	label := cleanHumanElementLabel(longCJKLabel)
	if !utf8.ValidString(label) {
		t.Fatalf("truncated label is not valid UTF-8: %q", label)
	}
	if len([]rune(label)) != 48 {
		t.Fatalf("truncated label rune count = %d, want 48", len([]rune(label)))
	}

	longPath := "/" + strings.Repeat("a", 120)
	displayURL, _ := SanitizeOpenKitchenDisplayURL("https://example.com" + longPath)
	if !utf8.ValidString(displayURL) {
		t.Fatalf("truncated display URL is not valid UTF-8: %q", displayURL)
	}
}

func TestOpenKitchenSingleSiteSignOutBlocksWildcardsAndClearsOfflineSPAStorage(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m, err := New(Options{
		StateDirectory: stateDir,
		Environment:    map[string]string{"HOME": homeDir},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer m.Close()

	profileDir := filepath.Join(stateDir, "computer-tools", "browser-profiles", "agent-a")
	cookieDB := filepath.Join(profileDir, "Default", "Network", "Cookies")
	createTestCookiesDB(t, cookieDB, []string{
		"app.github.com",
		"mail.google.com",
		"python.org",
		"example.com",
		".example.com",
		"app.example.com",
		"notexample.com",
	})

	// Populate offline SPA storage (Local Storage, IndexedDB, Service Worker, Session Storage).
	idbExample := filepath.Join(profileDir, "Default", "IndexedDB", "https_app.example.com_0.indexeddb.leveldb")
	idbGithub := filepath.Join(profileDir, "Default", "IndexedDB", "https_github.com_0.indexeddb.leveldb")
	lsLevelDB := filepath.Join(profileDir, "Default", "Local Storage", "leveldb")
	swCache := filepath.Join(profileDir, "Default", "Service Worker", "CacheStorage")
	for _, dir := range []string{idbExample, idbGithub, lsLevelDB, swCache} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.WriteFile(filepath.Join(idbExample, "000001.ldb"), []byte("spa-idb"), 0o600); err != nil {
		t.Fatalf("write idb example: %v", err)
	}
	if err := os.WriteFile(filepath.Join(idbGithub, "000001.ldb"), []byte("github-idb"), 0o600); err != nil {
		t.Fatalf("write idb github: %v", err)
	}
	if err := os.WriteFile(filepath.Join(lsLevelDB, "000003.log"), []byte("_https://app.example.com\x00\x01auth_token=secret"), 0o600); err != nil {
		t.Fatalf("write local storage: %v", err)
	}
	if err := os.WriteFile(filepath.Join(swCache, "index.txt"), []byte("https://example.com/sw.js"), 0o600); err != nil {
		t.Fatalf("write sw cache: %v", err)
	}

	// 1. Underscore / percent / invalid wildcard domains MUST be rejected without deleting any cookies.
	for _, bad := range []string{"______.com", "%github.com", "a_b.com", "-bad.com", "localhost"} {
		if err := m.ClearOpenKitchenSiteSession(t.Context(), bad); err == nil {
			t.Fatalf("expected ClearOpenKitchenSiteSession(%q) to fail", bad)
		}
	}
	beforeCounts := inspectSQLiteCookieDomains(t.Context(), cookieDB)
	if beforeCounts["github.com"] != 1 || beforeCounts["google.com"] != 1 || beforeCounts["python.org"] != 1 {
		t.Fatalf("wildcard attempt unexpectedly altered cookies: %+v", beforeCounts)
	}

	// 2. Signing out of example.com clears example.com + app.example.com cookies and offline SPA storage,
	// while keeping github.com, google.com, python.org, and notexample.com untouched.
	if err := m.ClearOpenKitchenSiteSession(t.Context(), "example.com"); err != nil {
		t.Fatalf("ClearOpenKitchenSiteSession(example.com): %v", err)
	}
	afterCounts := inspectSQLiteCookieDomains(t.Context(), cookieDB)
	if afterCounts["example.com"] != 0 {
		t.Fatalf("example.com cookies still present: %+v", afterCounts)
	}
	if afterCounts["github.com"] != 1 || afterCounts["google.com"] != 1 || afterCounts["python.org"] != 1 || afterCounts["notexample.com"] != 1 {
		t.Fatalf("unrelated cookies were damaged: %+v", afterCounts)
	}
	if _, err := os.Stat(idbExample); !os.IsNotExist(err) {
		t.Fatalf("example.com IndexedDB still exists: %v", err)
	}
	if _, err := os.Stat(lsLevelDB); !os.IsNotExist(err) {
		t.Fatalf("example.com Local Storage leveldb still exists: %v", err)
	}
	if _, err := os.Stat(swCache); !os.IsNotExist(err) {
		t.Fatalf("example.com Service Worker cache still exists: %v", err)
	}
	if _, err := os.Stat(idbGithub); err != nil {
		t.Fatalf("github.com IndexedDB was unexpectedly removed: %v", err)
	}
}

func TestOpenKitchenCDPClearsSubdomainStorageOrigins(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var (
		mu             sync.Mutex
		clearedOrigins []string
	)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/page/p1"
			_ = json.NewEncoder(w).Encode([]cdpPageTarget{{
				ID:                   "p1",
				Type:                 "page",
				Title:                "App Subdomain",
				URL:                  "https://app.example.com/dashboard",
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
				var result any = map[string]any{}
				switch req.Method {
				case "Storage.clearDataForOrigin":
					if o, ok := req.Params["origin"].(string); ok {
						mu.Lock()
						clearedOrigins = append(clearedOrigins, o)
						mu.Unlock()
					}
				case "Network.getAllCookies":
					result = map[string]any{
						"cookies": []map[string]any{
							{"name": "sid", "domain": "auth.example.com", "path": "/"},
							{"name": "other", "domain": "other.org", "path": "/"},
						},
					}
				case "Target.getTargets":
					result = map[string]any{
						"targetInfos": []map[string]any{
							{"url": "https://cdn.example.com/sw.js"},
							{"url": "https://unrelated.org/app"},
						},
					}
				}
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": result})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	if err := clearOpenKitchenSiteViaCDP(context.Background(), srv.URL, "example.com"); err != nil {
		t.Fatalf("clearOpenKitchenSiteViaCDP: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, want := range []string{
		"https://example.com",
		"https://app.example.com",
		"https://auth.example.com",
		"https://cdn.example.com",
	} {
		if !slices.Contains(clearedOrigins, want) {
			t.Fatalf("clearedOrigins = %v, missing %q", clearedOrigins, want)
		}
	}
	if slices.Contains(clearedOrigins, "https://other.org") || slices.Contains(clearedOrigins, "https://unrelated.org") {
		t.Fatalf("clearedOrigins unexpectedly cleared unrelated domain: %v", clearedOrigins)
	}
}

func TestOpenKitchenSnapProfileRootIncludedInListAndClear(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	m, err := New(Options{
		StateDirectory: stateDir,
		Environment:    map[string]string{"HOME": homeDir},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer m.Close()

	snapRoot := filepath.Join(homeDir, "snap", "chromium", "common", "linger-browser-profiles")
	snapCookieDB := filepath.Join(snapRoot, "agent-snap", "Default", "Cookies")
	createTestCookiesDB(t, snapCookieDB, []string{"snap-site.example", "keep-site.example"})

	listed := m.ListOpenKitchenProfileSites(t.Context())
	var domains []string
	for _, s := range listed.Sites {
		domains = append(domains, s.Domain)
	}
	if !slices.Contains(domains, "snap-site.example") {
		t.Fatalf("ListOpenKitchenProfileSites missed Snap profile site: %v", domains)
	}

	if err := m.ClearOpenKitchenSiteSession(t.Context(), "snap-site.example"); err != nil {
		t.Fatalf("ClearOpenKitchenSiteSession on Snap profile: %v", err)
	}
	remaining := inspectSQLiteCookieDomains(t.Context(), snapCookieDB)
	if remaining["snap-site.example"] != 0 || remaining["keep-site.example"] != 1 {
		t.Fatalf("unexpected Snap cookies after single-site clear: %+v", remaining)
	}

	if err := m.ClearAllOpenKitchenBrowserSessions(t.Context()); err != nil {
		t.Fatalf("ClearAllOpenKitchenBrowserSessions: %v", err)
	}
	if _, err := os.Stat(snapRoot); !os.IsNotExist(err) {
		t.Fatalf("Snap profile root still exists after ClearAllOpenKitchenBrowserSessions: %v", err)
	}
}
