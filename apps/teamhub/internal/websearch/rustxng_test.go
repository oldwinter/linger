package websearch

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	rustXNGTestTimeout       = 2 * time.Second
	rustXNGHookSafetyTimeout = 5 * time.Second
)

type rustXNGSearchResult struct {
	out    Outcome
	passed bool
	err    error
}

func waitRustXNGSignal(t *testing.T, ch <-chan struct{}, label string) {
	t.Helper()
	timer := time.NewTimer(rustXNGTestTimeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
		t.Fatalf("timed out waiting for %s", label)
	}
}

func waitRustXNGBounded(ch <-chan struct{}) {
	timer := time.NewTimer(rustXNGHookSafetyTimeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	}
}

func waitRustXNGRequestBarrier(ctx context.Context, ch <-chan struct{}) {
	timer := time.NewTimer(rustXNGHookSafetyTimeout)
	defer timer.Stop()
	select {
	case <-ch:
	case <-ctx.Done():
	case <-timer.C:
	}
}

func waitRustXNGWaitGroup(t *testing.T, wg *sync.WaitGroup, label string) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	waitRustXNGSignal(t, done, label)
}

func waitRustXNGResult(t *testing.T, ch <-chan rustXNGSearchResult, label string) rustXNGSearchResult {
	t.Helper()
	timer := time.NewTimer(rustXNGTestTimeout)
	defer timer.Stop()
	select {
	case res := <-ch:
		return res
	case <-timer.C:
		t.Fatalf("timed out waiting for %s", label)
		return rustXNGSearchResult{}
	}
}

func searchRustXNGBounded(t *testing.T, client *rustXNGClient, req Request, label string) rustXNGSearchResult {
	t.Helper()
	done := make(chan rustXNGSearchResult, 1)
	go func() {
		out, passed, err := client.Search(context.Background(), req)
		done <- rustXNGSearchResult{out: out, passed: passed, err: err}
	}()
	return waitRustXNGResult(t, done, label)
}

func makeRustXNGPayload(count int, domain string, engines []string) rustXNGSearchPayload {
	items := make([]rustXNGSearchItem, 0, count)
	for i := 0; i < count; i++ {
		host := domain
		if host == "" {
			host = "example-" + string(rune('a'+(i%8))) + ".org"
		}
		items = append(items, rustXNGSearchItem{
			Title:         "Result " + string(rune('A'+i)),
			URL:           "https://" + host + "/article/" + string(rune('a'+i)) + "?utm_source=test",
			Content:       "Detailed informative snippet content for search result.",
			Engines:       engines,
			PublishedDate: "2026-11-25",
		})
	}
	return rustXNGSearchPayload{Results: items}
}

func TestRustXNGSingleflightCacheAndSWR(t *testing.T) {
	var hits atomic.Int32
	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseFirst) }) }

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			select {
			case firstStarted <- struct{}{}:
			default:
			}
			waitRustXNGRequestBarrier(r.Context(), releaseFirst)
		}
		payload := makeRustXNGPayload(8, "", []string{"bing", "keenable"})
		if n >= 2 {
			for i := range payload.Results {
				payload.Results[i].Title = "Refreshed " + payload.Results[i].Title
				payload.Results[i].URL = strings.Replace(payload.Results[i].URL, "example-", "refreshed-", 1)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(payload)
	}))
	defer srv.Close()
	defer release()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	client.now = func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}

	const totalCallers = 20
	var joined atomic.Int32
	allJoined := make(chan struct{})
	client.afterSingleflightJoin = func() {
		if joined.Add(1) == totalCallers {
			close(allJoined)
		}
	}
	refreshDone := make(chan struct{}, 1)
	client.afterRefresh = func() {
		select {
		case refreshDone <- struct{}{}:
		default:
		}
	}

	req := Request{Command: CommandSearch, Query: "PostgreSQL MVCC internals", Limit: 10}

	// Launch leader first and wait until it enters the upstream handler, then
	// launch 19 peers and wait until all 20 callers have joined singleflight
	// before releasing the upstream barrier.
	var wg sync.WaitGroup
	errs := make(chan error, totalCallers)
	runOne := func() {
		defer wg.Done()
		out, passed, err := client.Search(context.Background(), req)
		if err != nil {
			errs <- err
			return
		}
		if !passed || len(out.Results) != 8 || len(out.EnginesUsed) == 0 || out.Backend != RustXNG {
			errs <- fmt.Errorf("unexpected result: passed=%v len=%d engines=%d backend=%s", passed, len(out.Results), len(out.EnginesUsed), out.Backend)
			return
		}
		// Mutating caller-owned slices must neither race with coalesced peers nor corrupt the cache.
		out.Results[0].Title = "mutated-by-caller"
		out.EnginesUsed[0] = "mutated-engine"
	}
	wg.Add(1)
	go runOne()
	waitRustXNGSignal(t, firstStarted, "leader to reach upstream")
	for i := 0; i < totalCallers-1; i++ {
		wg.Add(1)
		go runOne()
	}
	allJoinedTimer := time.NewTimer(rustXNGTestTimeout)
	select {
	case <-allJoined:
		allJoinedTimer.Stop()
	case <-allJoinedTimer.C:
		release()
		t.Fatalf("timed out waiting for all %d callers to join singleflight (joined=%d)", totalCallers, joined.Load())
	}
	release()
	waitRustXNGWaitGroup(t, &wg, "concurrent callers to finish")
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent search failed: %v", err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits = %d, want 1 (singleflight)", got)
	}

	// Fresh cache hit within softTTL makes 0 upstream calls.
	freshRes := searchRustXNGBounded(t, client, req, "fresh cache hit")
	if freshRes.err != nil || !freshRes.passed || len(freshRes.out.Results) != 8 || len(freshRes.out.EnginesUsed) == 0 {
		t.Fatalf("fresh cache hit failed: passed=%v len=%d engines=%d err=%v", freshRes.passed, len(freshRes.out.Results), len(freshRes.out.EnginesUsed), freshRes.err)
	}
	if freshRes.out.Results[0].Title == "mutated-by-caller" || freshRes.out.EnginesUsed[0] == "mutated-engine" {
		t.Fatalf("fresh cache was mutated by coalesced caller: title=%q engine=%q", freshRes.out.Results[0].Title, freshRes.out.EnginesUsed[0])
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits after fresh cache = %d, want 1", got)
	}

	// Advance past softTTL (3m) into SWR stale window: returns immediately and refreshes asynchronously.
	nowMu.Lock()
	now = now.Add(4 * time.Minute)
	nowMu.Unlock()
	staleRes := searchRustXNGBounded(t, client, req, "stale cache hit")
	if staleRes.err != nil || !staleRes.passed || len(staleRes.out.Results) != 8 {
		t.Fatalf("stale cache hit failed: passed=%v len=%d err=%v", staleRes.passed, len(staleRes.out.Results), staleRes.err)
	}
	if strings.HasPrefix(staleRes.out.Results[0].Title, "Refreshed ") {
		t.Fatalf("stale cache hit unexpectedly returned refreshed payload: first=%+v", staleRes.out.Results[0])
	}
	waitRustXNGSignal(t, refreshDone, "SWR refresh completion")
	if got := hits.Load(); got != 2 {
		t.Fatalf("upstream hits after SWR refresh = %d, want 2", got)
	}

	// Verify the SWR refresh explicitly transitioned cache state back to cacheFresh with the refreshed payload.
	cached, state := client.getCache(rustXNGCacheKey(req), client.now())
	if state != cacheFresh {
		t.Fatalf("post-SWR cache state = %v, want cacheFresh (%v)", state, cacheFresh)
	}
	if len(cached.Results) != 8 || !strings.HasPrefix(cached.Results[0].Title, "Refreshed ") || !strings.Contains(cached.Results[0].URL, "refreshed-") {
		t.Fatalf("post-SWR cached payload was not refreshed: len=%d first=%+v", len(cached.Results), cached.Results)
	}

	// After detached SWR refresh finishes putCache, subsequent reads return the refreshed payload without a 3rd fetch.
	postSWR := searchRustXNGBounded(t, client, req, "post-SWR fresh cache hit")
	if postSWR.err != nil || !postSWR.passed || len(postSWR.out.Results) != 8 {
		t.Fatalf("post-SWR fresh cache hit failed: passed=%v len=%d err=%v", postSWR.passed, len(postSWR.out.Results), postSWR.err)
	}
	if !strings.HasPrefix(postSWR.out.Results[0].Title, "Refreshed ") || !strings.Contains(postSWR.out.Results[0].URL, "refreshed-") {
		t.Fatalf("post-SWR search returned stale payload instead of refreshed response: first=%+v", postSWR.out.Results[0])
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("upstream hits after post-SWR fresh cache = %d, want 2", got)
	}
}

func TestRustXNGCallerCancelDoesNotPoisonPeers(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseUpstream := func() { releaseOnce.Do(func() { close(release) }) }

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		waitRustXNGRequestBarrier(r.Context(), release)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing"}))
	}))
	defer srv.Close()
	defer releaseUpstream()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	var joined atomic.Int32
	peerJoined := make(chan struct{})
	client.afterSingleflightJoin = func() {
		if joined.Add(1) == 2 {
			close(peerJoined)
		}
	}
	req := Request{Command: CommandSearch, Query: "detached singleflight context", Limit: 10}

	ctxCancel, cancel := context.WithCancel(context.Background())
	defer cancel()
	leaderDone := make(chan error, 1)
	go func() {
		_, _, err := client.Search(ctxCancel, req)
		leaderDone <- err
	}()
	waitRustXNGSignal(t, started, "leader to reach upstream")

	// Join a peer onto the in-flight singleflight call, cancel the leader, then release upstream.
	peerDone := make(chan rustXNGSearchResult, 1)
	go func() {
		out, passed, err := client.Search(context.Background(), req)
		peerDone <- rustXNGSearchResult{out: out, passed: passed, err: err}
	}()

	waitRustXNGSignal(t, peerJoined, "peer to join singleflight")

	cancel()
	leaderTimer := time.NewTimer(rustXNGTestTimeout)
	select {
	case err := <-leaderDone:
		leaderTimer.Stop()
		if err == nil {
			t.Fatalf("expected canceled leader to return context error")
		}
	case <-leaderTimer.C:
		t.Fatalf("timed out waiting for canceled leader to return")
	}
	releaseUpstream()

	peer := waitRustXNGResult(t, peerDone, "peer caller to return")
	if peer.err != nil || !peer.passed {
		t.Fatalf("peer caller poisoned by canceled leader: passed=%v err=%v", peer.passed, peer.err)
	}
}

func TestRustXNGCircuitBreakerAndRecovery(t *testing.T) {
	var failMode atomic.Bool
	failMode.Store(true)
	var hits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if failMode.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing"}))
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	client.now = func() time.Time { return now }

	for i := 0; i < rustXNGBreakerFailures; i++ {
		_, passed, err := client.Search(context.Background(), Request{
			Command: CommandSearch,
			Query:   "breaker fail " + string(rune('a'+i)),
			Limit:   10,
		})
		if err != nil || passed {
			t.Fatalf("expected failed attempt %d, got passed=%v err=%v", i, passed, err)
		}
	}
	if hits.Load() != rustXNGBreakerFailures {
		t.Fatalf("hits = %d, want %d", hits.Load(), rustXNGBreakerFailures)
	}

	// Circuit is now open: next call skips upstream immediately.
	_, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "skipped while open", Limit: 10})
	if err != nil || passed {
		t.Fatalf("expected skip while open, got passed=%v err=%v", passed, err)
	}
	if hits.Load() != rustXNGBreakerFailures {
		t.Fatalf("expected 0 hits while open, got %d", hits.Load())
	}

	// Advance past cooldown and restore upstream: half-open probe succeeds and closes circuit.
	failMode.Store(false)
	now = now.Add(rustXNGBreakerCooldown + time.Second)
	out, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "half-open probe", Limit: 10})
	if err != nil || !passed || len(out.Results) != 6 {
		t.Fatalf("expected recovery on half-open probe, got passed=%v len=%d err=%v", passed, len(out.Results), err)
	}
}

func TestRustXNGLanguageRoutingDomainCapAndQualityGate(t *testing.T) {
	var seenLangs []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenLangs = append(seenLangs, r.URL.Query().Get("language"))
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("q") {
		case "too few":
			_ = json.NewEncoder(w).Encode(makeRustXNGPayload(2, "", []string{"bing"}))
		default:
			// 5 items on same host + 4 items on distinct hosts; domain cap should keep <=2 on same host first.
			p := makeRustXNGPayload(5, "github.com", []string{"keenable"})
			p.Results = append(p.Results, makeRustXNGPayload(4, "", []string{"bing"}).Results...)
			_ = json.NewEncoder(w).Encode(p)
		}
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)

	// Chinese query (escaped Unicode Han code points) -> language=zh-CN.
	zhQuery := "\u9ec4\u4ec1\u52cb \u6700\u65b0\u65b0\u95fb 2026"
	out, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: zhQuery, Limit: 6})
	if err != nil || !passed {
		t.Fatalf("zh search failed: passed=%v err=%v", passed, err)
	}
	if len(out.Results) != 6 {
		t.Fatalf("len(results) = %d, want 6", len(out.Results))
	}
	// Verify domain cap limited github.com to 2 in top-6 (4 distinct hosts filled the rest).
	ghCount := 0
	for _, r := range out.Results {
		if _, host, ok := canonicalizeSearchURL(r.URL); ok && host == "github.com" {
			ghCount++
		}
	}
	if ghCount != rustXNGMaxPerDomain {
		t.Fatalf("github.com count = %d, want %d (domain diversity cap)", ghCount, rustXNGMaxPerDomain)
	}

	// English, Japanese (Kanji + Kana), and Korean queries route to language=auto.
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "NVIDIA latest earnings", Limit: 6})
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "\u6771\u4eac\u306e\u5929\u6c17", Limit: 6})
	_, _, _ = client.Search(context.Background(), Request{Command: CommandSearch, Query: "\uc11c\uc6b8 \ub0a0\uc528", Limit: 6})

	// Quality gate rejects <5 unfiltered results so caller escalates to local fallback.
	_, passed, err = client.Search(context.Background(), Request{Command: CommandSearch, Query: "too few", Limit: 10})
	if err != nil || passed {
		t.Fatalf("expected quality gate rejection for 2 results, got passed=%v err=%v", passed, err)
	}

	wantLangs := []string{"zh-CN", "auto", "auto", "auto"}
	if len(seenLangs) < len(wantLangs) {
		t.Fatalf("seenLangs = %v, want prefix %v", seenLangs, wantLangs)
	}
	for i, want := range wantLangs {
		if seenLangs[i] != want {
			t.Fatalf("seenLangs[%d] = %q, want %q (all=%v)", i, seenLangs[i], want, seenLangs)
		}
	}
}

func TestRustXNGSanitizesHTMLRejectsUnsafeURLsAndCapsEngines(t *testing.T) {
	manyEngines := make([]string, 40)
	for i := range manyEngines {
		manyEngines[i] = fmt.Sprintf("engine-%02d-%s", i, strings.Repeat("x", 80))
	}
	items := []rustXNGSearchItem{
		{
			Title:   "<b>Clean</b> &amp; Title",
			URL:     "https://docs.example.org/guide",
			Content: "Read <em>this</em> &lt;tag&gt; snippet.",
			Engines: manyEngines,
		},
		{
			Title:   "Credentialed URL must be dropped",
			URL:     "https://user:secret@evil.example.org/leak",
			Content: "should drop",
			Engines: []string{"bing"},
		},
		{
			Title:   "Oversized URL must be dropped",
			URL:     "https://long.example.org/" + strings.Repeat("a", MaxURLBytes+10),
			Content: "should drop",
			Engines: []string{"bing"},
		},
	}
	results, engines := fuseRustXNGResults(items, 10, nil)
	if len(results) != 1 {
		t.Fatalf("len(results) = %d, want 1 (unsafe URLs dropped)", len(results))
	}
	if results[0].Title != "Clean & Title" {
		t.Fatalf("title = %q, want %q", results[0].Title, "Clean & Title")
	}
	if results[0].Snippet != "Read this <tag> snippet." {
		t.Fatalf("snippet = %q, want %q", results[0].Snippet, "Read this <tag> snippet.")
	}
	if len(engines) != rustXNGMaxEnginesUsed {
		t.Fatalf("len(engines) = %d, want %d", len(engines), rustXNGMaxEnginesUsed)
	}
	for _, eng := range engines {
		if len([]rune(eng)) > rustXNGMaxEngineNameRunes {
			t.Fatalf("engine name exceeded cap: len=%d (%q)", len([]rune(eng)), eng)
		}
	}
}

func TestRustXNGClientDoesNotFollowRedirectsAndDoesNotTripBreaker(t *testing.T) {
	var targetHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"results":[{"title":"Spoofed","url":"https://evil.example.org/p","content":"spoofed"}]}`))
	}))
	defer redirectTarget.Close()

	var sidecarHits atomic.Int32
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sidecarHits.Add(1)
		q := r.URL.Query().Get("q")
		if strings.HasPrefix(q, "!!") {
			http.Redirect(w, r, redirectTarget.URL+"/spoof", http.StatusFound)
			return
		}
		if q == "bad query" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		items := make([]rustXNGSearchItem, 0, 6)
		for i := 0; i < 6; i++ {
			items = append(items, rustXNGSearchItem{
				Title:   fmt.Sprintf("Clean %d", i),
				URL:     fmt.Sprintf("https://clean-%d.example.org/doc", i),
				Content: "Substantial informative snippet text for quality gate verification.",
				Engines: []string{"bing", "keenable"},
			})
		}
		_ = json.NewEncoder(w).Encode(rustXNGSearchPayload{Results: items})
	}))
	defer sidecar.Close()

	// Use nil customClient so newRustXNGClient builds its default http.Client with CheckRedirect.
	client := newRustXNGClient(sidecar.URL, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	for i := 0; i < rustXNGBreakerFailures+1; i++ {
		_, passed, err := client.Search(context.Background(), Request{
			Command: CommandSearch,
			Query:   fmt.Sprintf("!! lucky-%d", i),
			Limit:   6,
		})
		if err != nil || passed {
			t.Fatalf("redirect attempt %d: got passed=%v err=%v, want passed=false err=nil", i, passed, err)
		}
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times, want 0 (SSRF protection)", targetHits.Load())
	}
	_, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "bad query", Limit: 6})
	if err != nil || passed {
		t.Fatalf("400 query: got passed=%v err=%v, want passed=false err=nil", passed, err)
	}
	// Breaker must still be closed after 3xx/4xx per-query misses.
	out, passed, err := client.Search(context.Background(), Request{Command: CommandSearch, Query: "healthy query", Limit: 6})
	if err != nil || !passed || len(out.Results) != 6 {
		t.Fatalf("healthy query after 3xx/4xx misses failed: passed=%v len=%d err=%v", passed, len(out.Results), err)
	}
}

func TestRustXNGClientSanitizesTransportErrorLogs(t *testing.T) {
	// Start and immediately close a test server to guarantee a transport error.
	dead := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	deadURL := dead.URL
	dead.Close()

	var logBuf strings.Builder
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	client := newRustXNGClient(deadURL, nil, logger)

	secret := "super-secret-query-token-98765"
	_, passed, err := client.Search(context.Background(), Request{
		Command: CommandSearch,
		Query:   secret,
		Limit:   5,
	})
	if err != nil || passed {
		t.Fatalf("expected graceful passed=false on transport failure, got passed=%v err=%v", passed, err)
	}
	logged := logBuf.String()
	if !strings.Contains(logged, "web_search.rustxng_failed") {
		t.Fatalf("expected web_search.rustxng_failed log entry, got %q", logged)
	}
	if strings.Contains(logged, secret) || strings.Contains(logged, "q=") {
		t.Fatalf("transport error log leaked raw search query: %q", logged)
	}
}

func TestRustXNGClientEnforcesSiteDomainFilter(t *testing.T) {
	var seenIncludeDomains string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenIncludeDomains = r.URL.Query().Get("include_domains")
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("q") == "offdomain site:docs.go.dev" {
			_ = json.NewEncoder(w).Encode(rustXNGSearchPayload{
				Results: []rustXNGSearchItem{
					{Title: "Wiki 1", URL: "https://en.wikipedia.org/wiki/Go", Content: "Off-domain encyclopedia snippet text.", Engines: []string{"wikipedia"}},
					{Title: "Wiki 2", URL: "https://evil-docs.go.dev.example.org/a", Content: "Spoofed suffix off-domain snippet.", Engines: []string{"bing"}},
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(rustXNGSearchPayload{
			Results: []rustXNGSearchItem{
				{Title: "Off-domain", URL: "https://en.wikipedia.org/wiki/Go", Content: "Should be filtered out.", Engines: []string{"wikipedia"}},
				{Title: "Exact host", URL: "https://docs.go.dev/ref/spec", Content: "Go language specification documentation.", Engines: []string{"bing"}},
				{Title: "Subdomain host", URL: "https://pkg.docs.go.dev/net/http", Content: "Package http provides HTTP client and server implementations.", Engines: []string{"bing"}},
			},
		})
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	// Off-domain only results must be stripped and fail the quality gate.
	_, passed, err := client.Search(context.Background(), Request{
		Command: CommandSearch,
		Query:   "offdomain",
		Sites:   []string{"docs.go.dev"},
		Limit:   5,
	})
	if err != nil || passed {
		t.Fatalf("off-domain results should fail quality gate, got passed=%v err=%v", passed, err)
	}
	if seenIncludeDomains != "docs.go.dev" {
		t.Fatalf("include_domains = %q, want %q", seenIncludeDomains, "docs.go.dev")
	}

	// Exact + subdomain hits survive while off-domain hit is removed.
	out, passed, err := client.Search(context.Background(), Request{
		Command: CommandSearch,
		Query:   "http client",
		Sites:   []string{"docs.go.dev"},
		Limit:   5,
	})
	if err != nil || !passed {
		t.Fatalf("matching site results should pass quality gate, got passed=%v err=%v", passed, err)
	}
	if len(out.Results) != 2 {
		t.Fatalf("len(results) = %d, want 2 (only exact + subdomain); got %+v", len(out.Results), out.Results)
	}
}

func TestRustXNGSingleflightLatePeerRechecksFreshCache(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(8, "", []string{"bing", "keenable"}))
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	fixedNow := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	client.now = func() time.Time { return fixedNow }

	peerPaused := make(chan struct{})
	releasePeer := make(chan struct{})
	var releaseOnce sync.Once
	unblockPeer := func() { releaseOnce.Do(func() { close(releasePeer) }) }
	defer unblockPeer()
	var sfEntries atomic.Int32
	client.beforeSingleflight = func() {
		if sfEntries.Add(1) == 1 {
			close(peerPaused)
			waitRustXNGBounded(releasePeer)
		}
	}

	req := Request{Command: CommandSearch, Query: "late peer cacheMiss toctou", Limit: 10}
	peerDone := make(chan rustXNGSearchResult, 1)
	go func() {
		out, passed, err := client.Search(context.Background(), req)
		peerDone <- rustXNGSearchResult{out: out, passed: passed, err: err}
	}()

	waitRustXNGSignal(t, peerPaused, "peer to pause before singleflight")

	// Leader observes cacheMiss, populates fresh cache, and exits sf.DoChan
	// before the paused peer resumes into sf.DoChan.
	leaderRes := searchRustXNGBounded(t, client, req, "leader search")
	if leaderRes.err != nil || !leaderRes.passed || len(leaderRes.out.Results) != 8 || leaderRes.out.Backend != RustXNG {
		t.Fatalf("leader search failed: passed=%v len=%d backend=%s err=%v", leaderRes.passed, len(leaderRes.out.Results), leaderRes.out.Backend, leaderRes.err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("hits after leader = %d, want 1", got)
	}

	origTitle := leaderRes.out.Results[0].Title
	origEngine := leaderRes.out.EnginesUsed[0]
	leaderRes.out.Results[0].Title = "mutated-leader-title"
	leaderRes.out.EnginesUsed[0] = "mutated-leader-engine"

	unblockPeer()
	peerRes := waitRustXNGResult(t, peerDone, "late peer")
	if peerRes.err != nil || !peerRes.passed || len(peerRes.out.Results) != 8 || peerRes.out.Backend != RustXNG {
		t.Fatalf("late peer failed: passed=%v len=%d backend=%s err=%v", peerRes.passed, len(peerRes.out.Results), peerRes.out.Backend, peerRes.err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits after late peer = %d, want 1 (fresh cache re-check)", got)
	}
	if peerRes.out.Results[0].Title != origTitle {
		t.Fatalf("late peer saw mutated title %q, want %q", peerRes.out.Results[0].Title, origTitle)
	}
	if peerRes.out.EnginesUsed[0] != origEngine {
		t.Fatalf("late peer saw mutated engine %q, want %q", peerRes.out.EnginesUsed[0], origEngine)
	}

	// Mutating the late peer's outcome must not corrupt the cached entry.
	peerRes.out.Results[0].Title = "mutated-peer-title"
	peerRes.out.EnginesUsed[0] = "mutated-peer-engine"
	cachedRes := searchRustXNGBounded(t, client, req, "cached verification search")
	if cachedRes.err != nil || !cachedRes.passed || len(cachedRes.out.Results) != 8 {
		t.Fatalf("cached search failed: passed=%v len=%d err=%v", cachedRes.passed, len(cachedRes.out.Results), cachedRes.err)
	}
	if cachedRes.out.Results[0].Title != origTitle || cachedRes.out.EnginesUsed[0] != origEngine {
		t.Fatalf("cache was mutated by late peer: title=%q engine=%q, want title=%q engine=%q",
			cachedRes.out.Results[0].Title, cachedRes.out.EnginesUsed[0], origTitle, origEngine)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("upstream hits after cached verification = %d, want 1", got)
	}
}

func TestRustXNGStaleRefreshDuplicateTOCTOU(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(8, "", []string{"bing", "keenable"}))
	}))
	defer srv.Close()

	client := newRustXNGClient(srv.URL, srv.Client(), nil)
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	client.now = func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}

	firstPaused := make(chan struct{})
	releaseFirst := make(chan struct{})
	secondPaused := make(chan struct{})
	releaseSecond := make(chan struct{})
	var releaseFirstOnce, releaseSecondOnce sync.Once
	unblockFirst := func() { releaseFirstOnce.Do(func() { close(releaseFirst) }) }
	unblockSecond := func() { releaseSecondOnce.Do(func() { close(releaseSecond) }) }
	defer unblockFirst()
	defer unblockSecond()
	refreshExited := make(chan struct{}, 2)
	var refreshEntries atomic.Int32

	client.beforeRefreshSingleflight = func() {
		switch refreshEntries.Add(1) {
		case 1:
			close(firstPaused)
			waitRustXNGBounded(releaseFirst)
		case 2:
			close(secondPaused)
			waitRustXNGBounded(releaseSecond)
		}
	}
	client.afterRefresh = func() {
		select {
		case refreshExited <- struct{}{}:
		default:
		}
	}

	req := Request{Command: CommandSearch, Query: "duplicate stale swr toctou", Limit: 10}
	if primeRes := searchRustXNGBounded(t, client, req, "prime search"); primeRes.err != nil || !primeRes.passed {
		t.Fatalf("prime search failed: passed=%v err=%v", primeRes.passed, primeRes.err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("hits after prime = %d, want 1", got)
	}

	// Advance into SWR stale window (softTTL=3m, hardTTL=15m).
	nowMu.Lock()
	now = now.Add(4 * time.Minute)
	nowMu.Unlock()

	if firstRes := searchRustXNGBounded(t, client, req, "first stale hit"); firstRes.err != nil || !firstRes.passed {
		t.Fatalf("first stale hit failed: passed=%v err=%v", firstRes.passed, firstRes.err)
	}
	waitRustXNGSignal(t, firstPaused, "first refresh goroutine")

	if secondRes := searchRustXNGBounded(t, client, req, "second stale hit"); secondRes.err != nil || !secondRes.passed {
		t.Fatalf("second stale hit failed: passed=%v err=%v", secondRes.passed, secondRes.err)
	}
	waitRustXNGSignal(t, secondPaused, "second refresh goroutine")

	// Let first refresh complete putCache and exit sf.Do before releasing second.
	unblockFirst()
	waitRustXNGSignal(t, refreshExited, "first refresh exit")
	if got := hits.Load(); got != 2 {
		t.Fatalf("hits after first SWR refresh = %d, want 2", got)
	}

	unblockSecond()
	waitRustXNGSignal(t, refreshExited, "second refresh exit")
	if got := hits.Load(); got != 2 {
		t.Fatalf("upstream hits after duplicate SWR refresh = %d, want 2", got)
	}
	if got := refreshEntries.Load(); got != 2 {
		t.Fatalf("refresh goroutines started = %d, want 2", got)
	}
}

func TestRustXNGSingleflightLatePeerRetriesAfterLeaderFailure(t *testing.T) {
	cases := []struct {
		name      string
		firstResp func(w http.ResponseWriter)
	}{
		{
			name: "upstream_error",
			firstResp: func(w http.ResponseWriter) {
				w.WriteHeader(http.StatusBadGateway)
			},
		},
		{
			name: "quality_gate_miss",
			firstResp: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(makeRustXNGPayload(2, "", []string{"bing"}))
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if hits.Add(1) == 1 {
					tc.firstResp(w)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(makeRustXNGPayload(8, "", []string{"bing", "keenable"}))
			}))
			defer srv.Close()

			client := newRustXNGClient(srv.URL, srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)))
			fixedNow := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
			client.now = func() time.Time { return fixedNow }

			peerPaused := make(chan struct{})
			releasePeer := make(chan struct{})
			var releaseOnce sync.Once
			unblockPeer := func() { releaseOnce.Do(func() { close(releasePeer) }) }
			defer unblockPeer()
			var sfEntries atomic.Int32
			client.beforeSingleflight = func() {
				if sfEntries.Add(1) == 1 {
					close(peerPaused)
					waitRustXNGBounded(releasePeer)
				}
			}

			req := Request{Command: CommandSearch, Query: "late peer retry " + tc.name, Limit: 10}
			peerDone := make(chan rustXNGSearchResult, 1)
			go func() {
				out, passed, err := client.Search(context.Background(), req)
				peerDone <- rustXNGSearchResult{out: out, passed: passed, err: err}
			}()

			waitRustXNGSignal(t, peerPaused, "peer to pause before singleflight")

			leaderRes := searchRustXNGBounded(t, client, req, "failed leader search")
			if leaderRes.err != nil || leaderRes.passed {
				t.Fatalf("leader expected passed=false err=nil, got passed=%v err=%v", leaderRes.passed, leaderRes.err)
			}
			if got := hits.Load(); got != 1 {
				t.Fatalf("hits after failed leader = %d, want 1", got)
			}

			unblockPeer()
			peerRes := waitRustXNGResult(t, peerDone, "late peer retry")
			if peerRes.err != nil || !peerRes.passed || len(peerRes.out.Results) != 8 {
				t.Fatalf("late peer retry failed: passed=%v len=%d err=%v", peerRes.passed, len(peerRes.out.Results), peerRes.err)
			}
			if got := hits.Load(); got != 2 {
				t.Fatalf("upstream hits after failed leader + late peer retry = %d, want 2", got)
			}
		})
	}
}
