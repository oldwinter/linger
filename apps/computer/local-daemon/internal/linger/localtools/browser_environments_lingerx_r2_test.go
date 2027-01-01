package localtools

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type statefulMockCDPServer struct {
	srv         *httptest.Server
	mu          sync.Mutex
	cookies     map[string]map[string]any
	setCalls    int
	failGet     atomic.Bool
	failSet     atomic.Bool
	failSetOnce atomic.Bool
	failSetFrom atomic.Int32 // if > 0, fail when setCalls >= failSetFrom
	onFirstSet  func()
}

func newStatefulMockCDPServer(t *testing.T, initial []map[string]any) *statefulMockCDPServer {
	t.Helper()
	mock := &statefulMockCDPServer{
		cookies: map[string]map[string]any{},
	}
	for _, c := range initial {
		mock.upsertLocked(c)
	}
	upgrader := websocket.Upgrader{}
	mock.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/json/version":
			wsURL := "ws" + strings.TrimPrefix(mock.srv.URL, "http") + "/devtools/browser/r2"
			_ = json.NewEncoder(w).Encode(map[string]any{"webSocketDebuggerUrl": wsURL})
		case "/devtools/browser/r2":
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
				case "Storage.getCookies", "Network.getAllCookies":
					if mock.failGet.Load() {
						_ = conn.WriteJSON(map[string]any{
							"id":    req.ID,
							"error": map[string]any{"code": -32000, "message": "snapshot getCookies failed"},
						})
						continue
					}
					mock.mu.Lock()
					list := make([]map[string]any, 0, len(mock.cookies))
					for _, c := range mock.cookies {
						cp := make(map[string]any, len(c))
						for k, v := range c {
							cp[k] = v
						}
						list = append(list, cp)
					}
					mock.mu.Unlock()
					_ = conn.WriteJSON(map[string]any{
						"id":     req.ID,
						"result": map[string]any{"cookies": list},
					})
				case "Storage.setCookies", "Network.setCookies":
					mock.mu.Lock()
					mock.setCalls++
					callNo := mock.setCalls
					cb := mock.onFirstSet
					mock.mu.Unlock()

					if mock.failSet.Load() || mock.failSetOnce.Swap(false) || (mock.failSetFrom.Load() > 0 && int32(callNo) >= mock.failSetFrom.Load()) {
						_ = conn.WriteJSON(map[string]any{
							"id":    req.ID,
							"error": map[string]any{"code": -32000, "message": "cdp setCookies failure"},
						})
						continue
					}
					if rawList, ok := req.Params["cookies"].([]any); ok {
						mock.mu.Lock()
						for _, raw := range rawList {
							if entry, ok := raw.(map[string]any); ok {
								mock.upsertLocked(entry)
							}
						}
						mock.mu.Unlock()
					}
					if callNo == 1 && cb != nil {
						cb()
					}
					_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				default:
					_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
				}
			}
		}
	}))
	t.Cleanup(mock.srv.Close)
	return mock
}

func (s *statefulMockCDPServer) upsertLocked(entry map[string]any) {
	name, _ := entry["name"].(string)
	domain, _ := entry["domain"].(string)
	if domain == "" {
		if rawURL, _ := entry["url"].(string); rawURL != "" {
			trimmed := strings.TrimPrefix(strings.TrimPrefix(rawURL, "https://"), "http://")
			if slash := strings.IndexByte(trimmed, '/'); slash >= 0 {
				domain = trimmed[:slash]
			} else {
				domain = trimmed
			}
		}
	}
	pathVal, _ := entry["path"].(string)
	if pathVal == "" {
		pathVal = "/"
	}
	key := name + "\x00" + strings.TrimPrefix(strings.ToLower(domain), ".") + "\x00" + pathVal
	if exp, ok := entry["expires"].(float64); ok && exp > 0 && exp <= float64(time.Now().Unix()) {
		delete(s.cookies, key)
		return
	}
	stored := map[string]any{
		"name":     name,
		"value":    entry["value"],
		"domain":   domain,
		"path":     pathVal,
		"secure":   entry["secure"],
		"httpOnly": entry["httpOnly"],
	}
	if exp, ok := entry["expires"].(float64); ok && exp > 0 {
		stored["expires"] = exp
		stored["session"] = false
	} else {
		stored["expires"] = float64(-1)
		stored["session"] = true
	}
	s.cookies[key] = stored
}

func (s *statefulMockCDPServer) cookieValue(name, domain, pathVal string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := name + "\x00" + strings.TrimPrefix(strings.ToLower(domain), ".") + "\x00" + pathVal
	c, ok := s.cookies[key]
	if !ok {
		return "", false
	}
	v, _ := c["value"].(string)
	return v, true
}

func (s *statefulMockCDPServer) totalSetCalls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.setCalls
}

func TestBrowserEnvSetCookieMaxAgeZeroAndDuplicateDomainR2(t *testing.T) {
	// [P2-3] Max-Age=0, negative Max-Age, Max-Age=0 overriding future Expires, and epoch Expires
	// must produce an explicit past expiration (> 0 and < now) and transmit expires over CDP.
	nowSec := float64(time.Now().Unix())
	for _, payload := range []string{
		"Set-Cookie: sid=gone; Max-Age=0; Path=/",
		"Set-Cookie: sid=gone; Max-Age=-10; Path=/",
		"Set-Cookie: sid=gone; Max-Age=0; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
		"Set-Cookie: sid=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
	} {
		preview, cookies, err := ParseManualCookiesForDomain("github.com", payload)
		if err != nil || !preview.CanImport || len(cookies) != 1 {
			t.Fatalf("payload %q: expected valid immediate-expiry parse, preview=%+v err=%v", payload, preview, err)
		}
		if cookies[0].Expires != expiredCookieUnixTimestamp || cookies[0].Expires <= 0 || cookies[0].Expires >= nowSec {
			t.Fatalf("payload %q: expected explicit past expires=%v, got %v", payload, expiredCookieUnixTimestamp, cookies[0].Expires)
		}
	}

	// Omitted Max-Age and Expires stays a session cookie (Expires == 0).
	sessPreview, sessCookies, sessErr := ParseManualCookiesForDomain("github.com", "Set-Cookie: sid=sess; Path=/")
	if sessErr != nil || !sessPreview.CanImport || len(sessCookies) != 1 || sessCookies[0].Expires != 0 {
		t.Fatalf("expected session cookie with Expires=0, preview=%+v cookies=%+v err=%v", sessPreview, sessCookies, sessErr)
	}

	// Verify CDP wire payload sends explicit expires=1 for Max-Age=0 and omits expires for session cookies.
	var (
		wireMu      sync.Mutex
		wireBatches [][]map[string]any
	)
	upgrader := websocket.Upgrader{}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/json/version":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/maxage"
			_ = json.NewEncoder(w).Encode(map[string]any{"webSocketDebuggerUrl": wsURL})
		case "/devtools/browser/maxage":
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
				if req.Method == "Storage.setCookies" {
					if rawList, ok := req.Params["cookies"].([]any); ok {
						batch := make([]map[string]any, 0, len(rawList))
						for _, item := range rawList {
							if mItem, ok := item.(map[string]any); ok {
								batch = append(batch, mItem)
							}
						}
						wireMu.Lock()
						wireBatches = append(wireBatches, batch)
						wireMu.Unlock()
					}
				}
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
			}
		}
	}))
	defer srv.Close()

	m := newTestBrowserEnvManager(t)
	env, _, err := m.CreateBrowserEnvironment("MaxAge Env", "blue")
	if err != nil {
		t.Fatalf("create env: %v", err)
	}
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", env.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    env.ID,
		endpoint: srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "Set-Cookie: sid=gone; Max-Age=0; Path=/\nSet-Cookie: live=ok; Path=/"); err != nil {
		t.Fatalf("ImportBrowserEnvCookies(max-age=0 + session): %v", err)
	}
	wireMu.Lock()
	defer wireMu.Unlock()
	if len(wireBatches) != 1 || len(wireBatches[0]) != 2 {
		t.Fatalf("expected 1 CDP batch of 2 cookies, got %+v", wireBatches)
	}
	if wireBatches[0][0]["expires"] != expiredCookieUnixTimestamp {
		t.Fatalf("expected Max-Age=0 cookie to transmit expires=%v, got %+v", expiredCookieUnixTimestamp, wireBatches[0][0])
	}
	if _, hasExp := wireBatches[0][1]["expires"]; hasExp {
		t.Fatalf("expected session cookie to omit expires, got %+v", wireBatches[0][1])
	}

	// [P2-4] Duplicate Domain= attributes are unconditionally rejected even when identical and matching.
	for _, dupPayload := range []string{
		"Set-Cookie: sid=abc; Domain=github.com; Domain=github.com; Path=/",
		"Set-Cookie: sid=abc; Domain=github.com; domain=github.com; Path=/; Secure",
		"sid=abc; Domain=github.com; Domain=api.github.com; Path=/; Secure",
		"Set-Cookie: ok=1; Path=/; Secure\nSet-Cookie: sid=abc; Domain=github.com; Domain=github.com; Path=/",
	} {
		p, cs, parseErr := ParseManualCookiesForDomain("github.com", dupPayload)
		if parseErr == nil || p.CanImport || len(cs) != 0 || p.ErrorCode != "COOKIE_DOMAIN_MISMATCH" {
			t.Fatalf("duplicate Domain= %q must fail closed with COOKIE_DOMAIN_MISMATCH, preview=%+v cookies=%+v err=%v", dupPayload, p, cs, parseErr)
		}
	}
}

func TestBrowserEnvMultiCDPPartialFailureCompensationAndErrorAggregationR2(t *testing.T) {
	// Seed disk jar with theme=light and register 2 CDP targets both holding theme=light.
	m := newTestBrowserEnvManager(t)
	env, _, err := m.CreateBrowserEnvironment("MultiCDP", "teal")
	if err != nil {
		t.Fatalf("create env: %v", err)
	}
	m.browserEnvMu.Lock()
	seedErr := m.saveBrowserEnvCookieJarLocked(persistedBrowserEnvCookieJar{
		Version: 1,
		EnvID:   env.ID,
		Domains: map[string][]parsedBrowserCookie{
			"github.com": {{Name: "theme", Value: "light", Domain: "github.com", HostOnly: true, Path: "/", Secure: true}},
		},
	})
	m.browserEnvMu.Unlock()
	if seedErr != nil {
		t.Fatalf("seed jar: %v", seedErr)
	}

	target1 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})
	target2 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})

	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", env.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    env.ID,
		endpoint: target1.srv.URL,
		done:     make(chan struct{}),
	}
	m.browsers[browserInstanceMapKey("agent-2", env.ID)] = &nativeBrowser{
		agentID:  "agent-2",
		envID:    env.ID,
		endpoint: target2.srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	// 1. Pre-import snapshot failure on target 2 fails closed BEFORE mutating target 1.
	target2.failGet.Store(true)
	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark; added=ghost"); err == nil {
		t.Fatal("expected snapshot failure on target 2 to abort import")
	}
	if target1.totalSetCalls() != 0 {
		t.Fatalf("expected 0 setCookies calls on target 1 when target 2 snapshot failed, got %d", target1.totalSetCalls())
	}
	target2.failGet.Store(false)

	// 2. [P2-1] Target 1 succeeds, target 2 fails setCookies -> target 1 is compensated back to light,
	// newly inserted cookie is expired/deleted on target 1, and disk jar stays light.
	target2.failSet.Store(true)
	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark; added=ghost"); err == nil {
		t.Fatal("expected setCookies failure on target 2 to fail import")
	}
	if gotCalls := target1.totalSetCalls(); gotCalls != 2 {
		t.Fatalf("expected exactly 2 setCookies calls on target 1 (apply + compensating rollback), got %d", gotCalls)
	}
	if val, ok := target1.cookieValue("theme", "github.com", "/"); !ok || val != "light" {
		t.Fatalf("expected target 1 theme compensated back to light, got ok=%v val=%q", ok, val)
	}
	if val, ok := target1.cookieValue("added", "github.com", "/"); ok {
		t.Fatalf("expected newly inserted ghost cookie deleted on target 1 rollback, still present=%q", val)
	}
	m.browserEnvMu.Lock()
	jarAfter := m.loadBrowserEnvCookieJarLocked(env.ID)
	m.browserEnvMu.Unlock()
	if len(jarAfter.Domains["github.com"]) != 1 || jarAfter.Domains["github.com"][0].Value != "light" {
		t.Fatalf("expected disk jar untouched at light, got %+v", jarAfter.Domains["github.com"])
	}

	// 3. [P2-2] When target 1 compensating rollback ALSO fails, return an aggregated error naming both failures.
	// Note: Go map iteration order over m.browsers is random, so configure both targets: whichever
	// succeeds first fails on its 2nd setCookies (rollback), while target 2 fails on every setCookies.
	// To make target 1 deterministically first, keep only target 1 in m.browsers and register target 2
	// as a late browser inside target 1's first setCookies callback.
	target3 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})
	target4 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})
	target4.failSet.Store(true)
	target3.failSetFrom.Store(2) // 1st setCookies succeeds; 2nd (rollback) fails!

	env2, _, err := m.CreateBrowserEnvironment("MultiCDP RollbackErr", "orange")
	if err != nil {
		t.Fatalf("create env2: %v", err)
	}
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", env2.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    env2.ID,
		endpoint: target3.srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()
	m.afterBrowserEnvJarSavedHook = func(hookEnvID, _ string) {
		if hookEnvID != env2.ID {
			return
		}
		m.mu.Lock()
		m.browsers[browserInstanceMapKey("agent-2", env2.ID)] = &nativeBrowser{
			agentID:  "agent-2",
			envID:    env2.ID,
			endpoint: target4.srv.URL,
			done:     make(chan struct{}),
		}
		m.mu.Unlock()
	}
	t.Cleanup(func() { m.afterBrowserEnvJarSavedHook = nil })

	_, aggErr := m.ImportBrowserEnvCookies(t.Context(), env2.ID, "github.com", "theme=dark")
	if aggErr == nil {
		t.Fatal("expected aggregated error when target 4 and target 3 rollback both fail")
	}
	errMsg := aggErr.Error()
	if !strings.Contains(errMsg, "cdp setCookies failure") || !strings.Contains(errMsg, "cdp rollback") {
		t.Fatalf("expected aggregated error containing both primary and cdp rollback failures, got: %v", aggErr)
	}
}

func TestBrowserEnvJarRollbackABAClobberAndRollbackErrorAggregationR2(t *testing.T) {
	// [P1-3] Generation-token ABA immunity: if a newer generation commits the exact same
	// cookie value ("dark") while an older transaction's late-browser step fails, the older
	// transaction MUST NOT revert disk state back to stale "light".
	m := newTestBrowserEnvManager(t)
	env, _, err := m.CreateBrowserEnvironment("ABA Env", "purple")
	if err != nil {
		t.Fatalf("create env: %v", err)
	}
	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=light"); err != nil {
		t.Fatalf("seed light: %v", err)
	}

	m.afterBrowserEnvJarSavedHook = func(hookEnvID, domain string) {
		if hookEnvID != env.ID {
			return
		}
		// Simulate a newer generation committing identical "dark" bytes on disk,
		// plus a late dead browser that forces the older transaction into rollbackJar().
		m.browserEnvMu.Lock()
		m.bumpBrowserEnvJarGenLocked(hookEnvID, domain)
		m.browserEnvMu.Unlock()

		m.mu.Lock()
		m.browsers[browserInstanceMapKey("agent-late", hookEnvID)] = &nativeBrowser{
			agentID:  "agent-late",
			envID:    hookEnvID,
			endpoint: "http://127.0.0.1:1",
			done:     make(chan struct{}),
		}
		m.mu.Unlock()
	}

	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark"); err == nil {
		t.Fatal("expected ImportBrowserEnvCookies to fail on dead late browser")
	}
	m.afterBrowserEnvJarSavedHook = nil

	// Disk jar MUST retain the newer generation's "dark", never ABA-reverted to "light".
	m.browserEnvMu.Lock()
	jar := m.loadBrowserEnvCookieJarLocked(env.ID)
	m.browserEnvMu.Unlock()
	if len(jar.Domains["github.com"]) != 1 || jar.Domains["github.com"][0].Value != "dark" {
		t.Fatalf("ABA clobber detected: expected newer generation dark preserved, got %+v", jar.Domains["github.com"])
	}

	// [P1-3] End-to-end concurrent serialization: Import A fails after mutating target 1 while
	// concurrent Import B commits "dark" on the same env; B's commit must survive cleanly.
	envSerial, _, err := m.CreateBrowserEnvironment("SerialImport", "blue")
	if err != nil {
		t.Fatalf("create envSerial: %v", err)
	}
	if _, err := m.ImportBrowserEnvCookies(t.Context(), envSerial.ID, "github.com", "theme=light"); err != nil {
		t.Fatalf("seed serial light: %v", err)
	}
	slowT1 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})
	failOnceT2 := newStatefulMockCDPServer(t, []map[string]any{
		{"name": "theme", "value": "light", "domain": "github.com", "path": "/", "secure": true, "httpOnly": false},
	})
	failOnceT2.failSetOnce.Store(true)
	importAEntered := make(chan struct{})
	releaseImportA := make(chan struct{})
	slowT1.onFirstSet = func() {
		close(importAEntered)
		<-releaseImportA
	}
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", envSerial.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    envSerial.ID,
		endpoint: slowT1.srv.URL,
		done:     make(chan struct{}),
	}
	m.browsers[browserInstanceMapKey("agent-2", envSerial.ID)] = &nativeBrowser{
		agentID:  "agent-2",
		envID:    envSerial.ID,
		endpoint: failOnceT2.srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	var (
		importAErr error
		importBErr error
		wgSerial   sync.WaitGroup
	)
	wgSerial.Add(2)
	go func() {
		defer wgSerial.Done()
		_, importAErr = m.ImportBrowserEnvCookies(t.Context(), envSerial.ID, "github.com", "theme=dark")
	}()
	<-importAEntered
	// Launch concurrent Import B while Import A holds the per-env import mutex.
	go func() {
		defer wgSerial.Done()
		_, importBErr = m.ImportBrowserEnvCookies(t.Context(), envSerial.ID, "github.com", "theme=dark")
	}()
	time.Sleep(25 * time.Millisecond)
	close(releaseImportA)
	wgSerial.Wait()
	if importAErr == nil {
		t.Fatal("expected Import A to fail on target 2")
	}
	if importBErr != nil {
		t.Fatalf("expected queued concurrent Import B to succeed after Import A rolled back: %v", importBErr)
	}
	m.browserEnvMu.Lock()
	serialJar := m.loadBrowserEnvCookieJarLocked(envSerial.ID)
	m.browserEnvMu.Unlock()
	if len(serialJar.Domains["github.com"]) != 1 || serialJar.Domains["github.com"][0].Value != "dark" {
		t.Fatalf("expected committed dark on disk after concurrent Import A failure + Import B commit, got %+v", serialJar.Domains["github.com"])
	}
	if val, ok := slowT1.cookieValue("theme", "github.com", "/"); !ok || val != "dark" {
		t.Fatalf("expected target 1 theme=dark after Import B commit, got ok=%v val=%q", ok, val)
	}
	if val, ok := failOnceT2.cookieValue("theme", "github.com", "/"); !ok || val != "dark" {
		t.Fatalf("expected target 2 theme=dark after Import B commit, got ok=%v val=%q", ok, val)
	}

	// [P2-2] Disk jar rollback failure must be aggregated with the primary CDP error (never swallowed).
	envDiskErr, _, err := m.CreateBrowserEnvironment("DiskRollbackErr", "red")
	if err != nil {
		t.Fatalf("create envDiskErr: %v", err)
	}
	if _, err := m.ImportBrowserEnvCookies(t.Context(), envDiskErr.ID, "github.com", "theme=light"); err != nil {
		t.Fatalf("seed light: %v", err)
	}
	jarPath := m.browserEnvCookieJarPath(envDiskErr.ID)
	jarDir := filepath.Dir(jarPath)
	m.afterBrowserEnvJarSavedHook = func(hookEnvID, _ string) {
		if hookEnvID != envDiskErr.ID {
			return
		}
		// Replace the jar file with a non-empty directory so rollback's atomic rename fails.
		_ = os.Remove(jarPath)
		_ = os.MkdirAll(filepath.Join(jarPath, "blocker"), 0o700)
		_ = os.WriteFile(filepath.Join(jarPath, "blocker", "keep"), []byte("x"), 0o600)
		m.mu.Lock()
		m.browsers[browserInstanceMapKey("agent-late-err", hookEnvID)] = &nativeBrowser{
			agentID:  "agent-late-err",
			envID:    hookEnvID,
			endpoint: "http://127.0.0.1:1",
			done:     make(chan struct{}),
		}
		m.mu.Unlock()
	}
	t.Cleanup(func() {
		m.afterBrowserEnvJarSavedHook = nil
		_ = os.Chmod(jarDir, 0o700)
		_ = os.RemoveAll(jarPath)
	})

	_, diskAggErr := m.ImportBrowserEnvCookies(t.Context(), envDiskErr.ID, "github.com", "theme=dark")
	if diskAggErr == nil {
		t.Fatal("expected error when late CDP and disk jar rollback both fail")
	}
	if !strings.Contains(diskAggErr.Error(), "127.0.0.1:1") || !strings.Contains(diskAggErr.Error(), "cookie jar rollback") {
		t.Fatalf("expected aggregated primary + cookie jar rollback error, got: %v", diskAggErr)
	}
}

func TestBrowserEnvConcurrentImportUpdateDeleteLockOrderRaceR2(t *testing.T) {
	// [P1-3] Concurrent Import + Import + Update + Delete stress under -race:
	// verifies strict per-env import serialization and zero deadlocks across lock hierarchy.
	m := newTestBrowserEnvManager(t)
	for iter := 0; iter < 15; iter++ {
		env, _, err := m.CreateBrowserEnvironment("LockOrder "+string(rune('A'+iter%26)), "green")
		if err != nil {
			t.Fatalf("create iter %d: %v", iter, err)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(4)
		go func() {
			defer wg.Done()
			<-start
			_, _ = m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark")
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _ = m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=blue")
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _, _ = m.UpdateBrowserEnvironment(env.ID, "Renamed "+string(rune('A'+iter%26)), "teal")
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _ = m.DeleteBrowserEnvironment(t.Context(), env.ID)
		}()
		close(start)
		wg.Wait()

		if m.isBrowserEnvActive(env.ID) {
			if _, delErr := m.DeleteBrowserEnvironment(t.Context(), env.ID); delErr != nil {
				t.Fatalf("cleanup delete iter %d: %v", iter, delErr)
			}
		}
		if _, statErr := os.Stat(m.browserEnvCookieJarPath(env.ID)); !os.IsNotExist(statErr) {
			t.Fatalf("iter %d: cookie jar survived delete: %v", iter, statErr)
		}
	}
}

func TestBrowserEnvGlobalCookieJarClearPreventsRollbackResurrectionR3(t *testing.T) {
	// [P1-1] Global cookie-jar removal must advance jar generations atomically
	// under browserEnvMu so a late-failing import rollback never resurrects
	// previously cleared "light" cookies (both for tracked and fresh/untracked
	// manager instances).
	runCase := func(t *testing.T, freshManager bool) {
		t.Helper()
		newMgr := func(dir string) *Manager {
			mgr := &Manager{
				options:              Options{StateDirectory: dir},
				browsers:             map[string]*nativeBrowser{},
				agentBrowserSessions: map[string]*agentBrowserSession{},
			}
			mgr.openKitchen = newOpenKitchenHub(mgr)
			t.Cleanup(func() { mgr.openKitchen.Close() })
			return mgr
		}
		stateDir := t.TempDir()
		seedMgr := newMgr(stateDir)
		env, _, err := seedMgr.CreateBrowserEnvironment("GlobalClear Env", "orange")
		if err != nil {
			t.Fatalf("create env: %v", err)
		}
		if _, err := seedMgr.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=light"); err != nil {
			t.Fatalf("seed light cookie: %v", err)
		}
		jarPath := seedMgr.browserEnvCookieJarPath(env.ID)
		if _, statErr := os.Stat(jarPath); statErr != nil {
			t.Fatalf("expected seeded jar file to exist: %v", statErr)
		}

		m := seedMgr
		if freshManager {
			// Fresh Manager starts with browserEnvJarGen == nil and browserEnvGlobalJarGen == 0,
			// exercising pre-existing disk jars with generation 0 prior to global clear.
			m = newMgr(stateDir)
		}

		clearConfirmed := false
		m.afterBrowserEnvJarSavedHook = func(hookEnvID, _ string) {
			if hookEnvID != env.ID {
				return
			}
			if clearErr := m.ClearAllOpenKitchenBrowserSessions(t.Context()); clearErr != nil {
				t.Errorf("ClearAllOpenKitchenBrowserSessions failed: %v", clearErr)
				return
			}
			if _, statErr := os.Stat(jarPath); !os.IsNotExist(statErr) {
				t.Errorf("expected jar file removed by global clear, statErr=%v", statErr)
				return
			}
			clearConfirmed = true

			// Publish a late unreachable browser to force Phase 4 failure and rollbackJar().
			m.mu.Lock()
			m.browsers[browserInstanceMapKey("agent-late-global-clear", hookEnvID)] = &nativeBrowser{
				agentID:  "agent-late-global-clear",
				envID:    hookEnvID,
				endpoint: "http://127.0.0.1:1",
				done:     make(chan struct{}),
			}
			m.mu.Unlock()
		}
		t.Cleanup(func() { m.afterBrowserEnvJarSavedHook = nil })

		if _, impErr := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark"); impErr == nil {
			t.Fatal("expected late-failing import to return error")
		}
		if !clearConfirmed {
			t.Fatal("expected global clear confirmation inside hook")
		}
		if _, statErr := os.Stat(jarPath); !os.IsNotExist(statErr) {
			t.Fatalf("global clear rollback resurrection detected: jar file %s exists after rollback (statErr=%v)", jarPath, statErr)
		}
		m.browserEnvMu.Lock()
		jarAfter := m.loadBrowserEnvCookieJarLocked(env.ID)
		globalGen := m.browserEnvGlobalJarGen
		m.browserEnvMu.Unlock()
		if len(jarAfter.Domains) != 0 {
			t.Fatalf("expected empty jar after global clear + failed rollback, got %+v", jarAfter.Domains)
		}
		if globalGen == 0 {
			t.Fatal("expected browserEnvGlobalJarGen to advance after global clear")
		}
	}

	t.Run("tracked_env_generation", func(t *testing.T) {
		runCase(t, false)
	})
	t.Run("untracked_zero_generation_fresh_manager", func(t *testing.T) {
		runCase(t, true)
	})

	t.Run("concurrent_import_and_global_clear_race", func(t *testing.T) {
		m := newTestBrowserEnvManager(t)
		env, _, err := m.CreateBrowserEnvironment("GlobalClear Race", "blue")
		if err != nil {
			t.Fatalf("create env: %v", err)
		}
		for iter := 0; iter < 15; iter++ {
			start := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(3)
			go func() {
				defer wg.Done()
				<-start
				_, _ = m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=dark")
			}()
			go func() {
				defer wg.Done()
				<-start
				_ = m.ClearAllOpenKitchenBrowserSessions(t.Context())
			}()
			go func() {
				defer wg.Done()
				<-start
				_, _ = m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", "theme=light")
			}()
			close(start)
			wg.Wait()
		}
	})
}

func TestBrowserEnvSetCookiePastExpiresNormalizationR3(t *testing.T) {
	// [P2-1 / R5 P3-1] Explicit historical past Expires (<= now) normalizes to
	// deletion sentinel 1 both in parsed records and on the CDP wire, while
	// future Expires, Max-Age precedence, and session cookies remain intact
	// under a fixed reference clock (wall-clock independent).
	const fixedNowUnix int64 = 1798329600 // 2026-12-27T00:00:00Z

	for _, payload := range []string{
		"Set-Cookie: sid=old; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
		"Set-Cookie: sid=old_dash; Expires=Wed, 21-Oct-2015 07:28:00 GMT; Path=/",
		"Set-Cookie: sid=bad_maxage; Max-Age=notanumber; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
	} {
		preview, cookies, err := parseManualCookiesForDomainAt("github.com", payload, fixedNowUnix)
		if err != nil || !preview.CanImport || len(cookies) != 1 {
			t.Fatalf("payload %q failed: preview=%+v err=%v", payload, preview, err)
		}
		if cookies[0].Expires != expiredCookieUnixTimestamp {
			t.Fatalf("payload %q: expected normalized deletion sentinel %v, got %v", payload, expiredCookieUnixTimestamp, cookies[0].Expires)
		}
	}

	// Future Expires stays verbatim.
	futurePreview, futureCookies, err := parseManualCookiesForDomainAt(
		"github.com",
		"Set-Cookie: sid=future; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
		fixedNowUnix,
	)
	if err != nil || !futurePreview.CanImport || len(futureCookies) != 1 {
		t.Fatalf("future Expires failed: preview=%+v err=%v", futurePreview, err)
	}
	if futureCookies[0].Expires != 4096250880 {
		t.Fatalf("expected future Expires 4096250880 verbatim, got %v", futureCookies[0].Expires)
	}

	// Max-Age takes precedence over historical past Expires per RFC 6265.
	maxAgePreview, maxAgeCookies, err := parseManualCookiesForDomainAt(
		"github.com",
		"Set-Cookie: sid=maxage_wins; Max-Age=3600; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
		fixedNowUnix,
	)
	if err != nil || !maxAgePreview.CanImport || len(maxAgeCookies) != 1 {
		t.Fatalf("Max-Age precedence failed: preview=%+v err=%v", maxAgePreview, err)
	}
	if maxAgeCookies[0].Expires != float64(fixedNowUnix+3600) {
		t.Fatalf("expected Max-Age=3600 to take precedence over past Expires (%d), got %v", fixedNowUnix+3600, maxAgeCookies[0].Expires)
	}

	// [R4 P2-1] Non-existent calendar dates fail date parsing and import as session cookies (Expires == 0),
	// matching Desktop TS parseSetCookieDate parity, while real leap days parse accurately.
	for _, invalidDatePayload := range []string{
		"Set-Cookie: sid=leapfail; Expires=Sat, 29 Feb 2025 00:00:00 GMT; Path=/",
		"Set-Cookie: sid=feb31; Expires=Mon, 31 Feb 2031 00:00:00 GMT; Path=/",
		"Set-Cookie: sid=apr31; Expires=Thu, 31 Apr 2030 00:00:00 GMT; Path=/",
		"Set-Cookie: sid=badhour; Expires=Wed, 21 Oct 2030 25:00:00 GMT; Path=/",
	} {
		invPreview, invCookies, invErr := parseManualCookiesForDomainAt("github.com", invalidDatePayload, fixedNowUnix)
		if invErr != nil || !invPreview.CanImport || len(invCookies) != 1 {
			t.Fatalf("invalid-date payload %q failed: preview=%+v err=%v", invalidDatePayload, invPreview, invErr)
		}
		if invCookies[0].Expires != 0 {
			t.Fatalf("invalid-date payload %q: expected session cookie Expires=0, got %v", invalidDatePayload, invCookies[0].Expires)
		}
	}

	pastLeapPreview, pastLeapCookies, err := parseManualCookiesForDomainAt(
		"github.com",
		"Set-Cookie: sid=leap2024; Expires=Thu, 29 Feb 2024 00:00:00 GMT; Path=/",
		fixedNowUnix,
	)
	if err != nil || !pastLeapPreview.CanImport || len(pastLeapCookies) != 1 {
		t.Fatalf("valid past leap day failed: preview=%+v err=%v", pastLeapPreview, err)
	}
	if pastLeapCookies[0].Expires != expiredCookieUnixTimestamp {
		t.Fatalf("expected valid past leap day normalized to %v, got %v", expiredCookieUnixTimestamp, pastLeapCookies[0].Expires)
	}

	futureLeapPreview, futureLeapCookies, err := parseManualCookiesForDomainAt(
		"github.com",
		"Set-Cookie: sid=leap2028; Expires=Tue, 29 Feb 2028 00:00:00 GMT; Path=/",
		fixedNowUnix,
	)
	if err != nil || !futureLeapPreview.CanImport || len(futureLeapCookies) != 1 {
		t.Fatalf("valid future leap day failed: preview=%+v err=%v", futureLeapPreview, err)
	}
	if futureLeapCookies[0].Expires != 1835395200 {
		t.Fatalf("expected valid future leap day 1835395200 verbatim, got %v", futureLeapCookies[0].Expires)
	}

	// Verify CDP wire payload transmits expires: 1 for historical past Expires and omits expires for session cookies.
	var wireMu sync.Mutex
	var wireBatch []map[string]any
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/json/list":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case "/json/version":
			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/devtools/browser/pastexp"
			_ = json.NewEncoder(w).Encode(map[string]any{"webSocketDebuggerUrl": wsURL})
		case "/devtools/browser/pastexp":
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
				if req.Method == "Storage.setCookies" {
					if rawList, ok := req.Params["cookies"].([]any); ok {
						batch := make([]map[string]any, 0, len(rawList))
						for _, item := range rawList {
							if mItem, ok := item.(map[string]any); ok {
								batch = append(batch, mItem)
							}
						}
						wireMu.Lock()
						wireBatch = batch
						wireMu.Unlock()
					}
				}
				_ = conn.WriteJSON(map[string]any{"id": req.ID, "result": map[string]any{}})
			}
		}
	}))
	defer srv.Close()

	m := newTestBrowserEnvManager(t)
	env, _, err := m.CreateBrowserEnvironment("PastExpires Env", "teal")
	if err != nil {
		t.Fatalf("create env: %v", err)
	}
	m.mu.Lock()
	m.browsers[browserInstanceMapKey("agent-1", env.ID)] = &nativeBrowser{
		agentID:  "agent-1",
		envID:    env.ID,
		endpoint: srv.URL,
		done:     make(chan struct{}),
	}
	m.mu.Unlock()

	payload := "Set-Cookie: sid=old; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/\nSet-Cookie: live=sess; Path=/"
	if _, err := m.ImportBrowserEnvCookies(t.Context(), env.ID, "github.com", payload); err != nil {
		t.Fatalf("ImportBrowserEnvCookies(past expires): %v", err)
	}
	wireMu.Lock()
	defer wireMu.Unlock()
	if len(wireBatch) != 2 {
		t.Fatalf("expected 2 wire cookies, got %+v", wireBatch)
	}
	if wireBatch[0]["expires"] != expiredCookieUnixTimestamp {
		t.Fatalf("expected historical past Expires to transmit expires=%v, got %+v", expiredCookieUnixTimestamp, wireBatch[0])
	}
	if _, hasExp := wireBatch[1]["expires"]; hasExp {
		t.Fatalf("expected session cookie to omit expires, got %+v", wireBatch[1])
	}
}
