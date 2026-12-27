package localtools

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

	// Per-origin storage can be removed safely with the browser closed.
	for _, store := range []string{"Local Storage", "WebStorage"} {
		for _, host := range []string{"app.example.com", "github.com"} {
			name := filepath.Join(profileDir, "Default", store, "https_"+host+"_0.localstorage")
			if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(name, []byte(host), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	idbExample := filepath.Join(profileDir, "Default", "IndexedDB", "https_app.example.com_0.indexeddb.leveldb")
	idbGithub := filepath.Join(profileDir, "Default", "IndexedDB", "https_github.com_0.indexeddb.leveldb")
	for _, dir := range []string{idbExample, idbGithub} {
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

	// 2. Signing out of example.com clears example.com + app.example.com cookies and per-origin storage,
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
	for _, store := range []string{"Local Storage", "WebStorage"} {
		dir := filepath.Join(profileDir, "Default", store)
		if _, err := os.Stat(filepath.Join(dir, "https_app.example.com_0.localstorage")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("target entry in %s still present: %v", store, err)
		}
		if data, err := os.ReadFile(filepath.Join(dir, "https_github.com_0.localstorage")); err != nil || string(data) != "github.com" {
			t.Errorf("unrelated entry in %s changed: %v", store, err)
		}
	}
	if _, err := os.Stat(idbExample); !os.IsNotExist(err) {
		t.Fatalf("example.com IndexedDB still exists: %v", err)
	}
	if _, err := os.Stat(idbGithub); err != nil {
		t.Fatalf("github.com IndexedDB was unexpectedly removed: %v", err)
	}
}

func TestOpenKitchenOfflineSharedStorageRequiresLiveSignOut(t *testing.T) {
	t.Parallel()
	for _, store := range []string{
		"Local Storage/leveldb/000003.ldb", "Local Storage/leveldb/000004.sst", "Local Storage/leveldb/000005.log",
		"Session Storage/000003.log", "Service Worker/Database/000001.ldb",
		"Service Worker/CacheStorage/index", "Service Worker/ScriptCache/index", "WebStorage/1/data",
	} {
		t.Run(store, func(t *testing.T) {
			stateDir := t.TempDir()
			m, err := New(Options{StateDirectory: stateDir, Environment: map[string]string{"HOME": t.TempDir()}})
			if err != nil {
				t.Fatal(err)
			}
			defer m.Close()
			m.recordOpenKitchenVisitedSite("https://example.com")
			profile := filepath.Join(stateDir, "computer-tools", "browser-profiles", "agent-a", "Default")
			cookies := filepath.Join(profile, "Network", "Cookies")
			createTestCookiesDB(t, cookies, []string{"example.com", "github.com"})
			file := filepath.Join(profile, store)
			if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
				t.Fatal(err)
			}
			const mixed = "_https://app.example.com\x00\x01first\x00_https://github.com\x00second"
			if err := os.WriteFile(file, []byte(mixed), 0600); err != nil {
				t.Fatal(err)
			}
			if err := m.ClearOpenKitchenSiteSession(t.Context(), "example.com"); !errors.Is(err, errSharedSiteStorage) {
				t.Fatalf("expected live sign-out requirement, got %v", err)
			}
			if data, err := os.ReadFile(file); err != nil || string(data) != mixed {
				t.Errorf("shared store changed: %v", err)
			}
			if counts := inspectSQLiteCookieDomains(t.Context(), cookies); counts["example.com"] != 1 || counts["github.com"] != 1 {
				t.Errorf("unexpected partial cookie removal: %v", counts)
			}
			if _, ok := m.loadPersistedSitesLocked()["example.com"]; !ok {
				t.Error("failed sign-out removed saved site")
			}
		})
	}
}

func TestOpenKitchenSignOutWithOnlyNewTab(t *testing.T) {
	t.Parallel()
	profile := t.TempDir()
	for name, data := range map[string]string{
		"Local Storage/leveldb/0001.ldb":    "_https://app.example.com\x00key\x00https://notexample.com",
		"Local Storage/leveldb/0002.log":    "META:http://docs.example.com:8123\x00https://example.com.evil.test",
		"Local Storage/leveldb/0003.sst":    "META:https://table.example.com",
		"Session Storage/000003.log":        "https://session.example.com",
		"Service Worker/CacheStorage/index": "https://cache.example.com",
		"WebStorage/17/data":                "https://files.example.com:443/path\x00https://github.com",
	} {
		file := filepath.Join(profile, "Default", name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	extra := discoverProfileOriginsForDomain(profile, "example.com")
	if len(extra) != 6 {
		t.Fatalf("unexpected stored origins %v", extra)
	}
	for _, failure := range []string{"", "Storage.clearDataForOrigin", "Network.deleteCookies", "Storage.getCookies"} {
		t.Run("failure="+failure, func(t *testing.T) {
			var mu sync.Mutex
			var cleared, deleted []string
			var closed bool
			upgrader := websocket.Upgrader{}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/json/list":
					_ = json.NewEncoder(w).Encode([]cdpPageTarget{{ID: "newtab", Type: "page", URL: "chrome://newtab/", WebSocketDebuggerURL: "ws://" + r.Host + "/internal"}})
					return
				case "/json/version":
					_ = json.NewEncoder(w).Encode(cdpPageTarget{WebSocketDebuggerURL: "ws://" + r.Host + "/devtools/browser/test"})
					return
				case "/devtools/browser/test":
				default:
					t.Errorf("unexpected endpoint %s", r.URL.Path)
					http.NotFound(w, r)
					return
				}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer conn.Close()
				for {
					var req struct {
						ID                int
						SessionID, Method string
						Params            map[string]any
					}
					if conn.ReadJSON(&req) != nil {
						return
					}
					if req.Method == failure {
						_ = conn.WriteJSON(map[string]any{"id": req.ID, "error": map[string]string{"message": "fixture failure"}})
						continue
					}
					result := map[string]any{}
					mu.Lock()
					switch req.Method {
					case "Target.getTargets":
						result["targetInfos"] = []cdpPageTarget{}
					case "Storage.getCookies":
						result["cookies"] = []map[string]string{{"domain": ".example.com", "name": "one"}, {"domain": "github.com", "name": "two"}}
					case "Target.createTarget":
						if req.Params["url"] != "about:blank" {
							t.Error("unexpected temporary target URL")
						}
						result["targetId"] = "temporary"
					case "Target.attachToTarget":
						if req.Params["targetId"] != "temporary" || req.Params["flatten"] != true {
							t.Error("wrong target attachment")
						}
						result["sessionId"] = "scoped"
					case "Storage.clearDataForOrigin":
						if req.SessionID != "scoped" {
							t.Error("missing page session")
						}
						origin, _ := req.Params["origin"].(string)
						cleared = append(cleared, origin)
					case "Network.deleteCookies":
						if req.SessionID != "scoped" {
							t.Error("missing page session")
						}
						name, _ := req.Params["name"].(string)
						deleted = append(deleted, name)
					case "Target.closeTarget":
						closed = req.Params["targetId"] == "temporary"
					default:
						t.Errorf("unexpected CDP command %s", req.Method)
					}
					mu.Unlock()
					_ = conn.WriteJSON(map[string]any{"id": req.ID, "sessionId": req.SessionID, "result": result})
				}
			}))
			defer srv.Close()
			err := clearOpenKitchenSiteViaCDP(t.Context(), srv.URL, "example.com", extra...)
			mu.Lock()
			defer mu.Unlock()
			if failure != "Storage.getCookies" && !closed {
				t.Error("temporary target not closed")
			}
			if failure != "" {
				if err == nil || !strings.Contains(err.Error(), failure+": fixture failure") {
					t.Fatalf("missing CDP error for %s: %v", failure, err)
				}
				return
			}
			if err != nil || !slices.Equal(deleted, []string{"one"}) || len(cleared) != 10 {
				t.Fatalf("unexpected sign-out: %v, origins %v, cookies %v", err, cleared, deleted)
			}
			for _, origin := range []string{"https://app.example.com", "http://docs.example.com:8123", "https://files.example.com", "https://table.example.com", "https://session.example.com", "https://cache.example.com"} {
				if !slices.Contains(cleared, origin) {
					t.Errorf("missing stored origin %q", origin)
				}
			}
		})
	}
}

func TestOpenKitchenCDPClearsSubdomainStorageOrigins(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
