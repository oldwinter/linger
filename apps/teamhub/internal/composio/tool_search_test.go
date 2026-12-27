package composio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestToolSearchUsesRouterForNaturalLanguageAndResolvesExecutableMetadata(t *testing.T) {
	const query = "Notion API search pages get page retrieve blocks content read page update page"
	var (
		callsMu sync.Mutex
		calls   []string
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callsMu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		callsMu.Unlock()
		switch r.URL.Path {
		case "/api/v3/tool_router/session":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if body["user_id"] != "linger:test:account:owner" || !reflect.DeepEqual(body["connected_accounts"], map[string]any{"notion": "ca_authorized"}) || !reflect.DeepEqual(body["toolkits"], map[string]any{"enable": []any{"notion"}}) ||
				!reflect.DeepEqual(body["manage_connections"], map[string]any{"enable": false}) ||
				!reflect.DeepEqual(body["workbench"], map[string]any{"enable": false}) {
				t.Errorf("search session must be restricted: %#v", body)
			}
			_, _ = w.Write([]byte(`{"session_id":"router_1"}`))
		case "/api/v3/tool_router/session/router_1/execute_meta":
			var body struct {
				Slug      string `json:"slug"`
				Arguments struct {
					Queries []struct {
						UseCase string `json:"use_case"`
					} `json:"queries"`
				} `json:"arguments"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if body.Slug != "COMPOSIO_SEARCH_TOOLS" || len(body.Arguments.Queries) != 1 || body.Arguments.Queries[0].UseCase != query {
				t.Errorf("unexpected discovery request: %+v", body)
			}
			_, _ = w.Write([]byte(`{"data":{"results":[{"primary_tool_slugs":["NOTION_GET_PAGE_MARKDOWN","NOTION_GET_PAGE_MARKDOWN"],"related_tool_slugs":["GMAIL_SEND_EMAIL","NOTION_OLD","NOTION_INVALID_VERSION","NOTION_MISMATCH","NOTION_NO_SCHEMA","NOTION_MISSING"]}],"tool_schemas":{"NOTION_GET_PAGE_MARKDOWN":{"input_schema":{"untrusted":true}}},"success":true},"error":null}`))
		case "/api/v3/tools/NOTION_GET_PAGE_MARKDOWN":
			if r.URL.Query().Get("version") != "latest" {
				t.Error("must resolve current concrete version")
			}
			_, _ = w.Write([]byte(`{"slug":"NOTION_GET_PAGE_MARKDOWN","name":"Read page","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object","required":["page_id"]},"output_parameters":{"type":"object"}}`))
		case "/api/v3/tools/GMAIL_SEND_EMAIL":
			_, _ = w.Write([]byte(`{"slug":"GMAIL_SEND_EMAIL","version":"20260911_00","toolkit":{"slug":"gmail"}}`))
		case "/api/v3/tools/NOTION_INVALID_VERSION":
			_, _ = w.Write([]byte(`{"slug":"NOTION_INVALID_VERSION","version":"latest","toolkit":{"slug":"notion"},"input_parameters":{}}`))
		case "/api/v3/tools/NOTION_MISMATCH":
			_, _ = w.Write([]byte(`{"slug":"NOTION_OTHER","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{}}`))
		case "/api/v3/tools/NOTION_NO_SCHEMA":
			_, _ = w.Write([]byte(`{"slug":"NOTION_NO_SCHEMA","version":"20260911_00","toolkit":{"slug":"notion"}}`))
		case "/api/v3/tools/NOTION_MISSING":
			w.WriteHeader(http.StatusNotFound)
		case "/api/v3/tools/NOTION_OLD":
			_, _ = w.Write([]byte(`{"slug":"NOTION_OLD","version":"20260911_00","toolkit":{"slug":"notion"},"is_deprecated":true}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "test-key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	tools, err := client.SearchTools(t.Context(), ToolSearchRequest{UserID: "linger:test:account:owner", ConnectedAccountID: "ca_authorized", ToolkitSlug: "notion", Query: query, Limit: 5})
	if err != nil {
		t.Fatal(err)
	}
	if len(tools) != 1 || tools[0].Slug != "NOTION_GET_PAGE_MARKDOWN" || tools[0].Version != "20260911_00" || tools[0].InputParameters["type"] != "object" {
		t.Fatalf("search must return only executable, verified Notion metadata: %+v", tools)
	}
	if len(calls) != 9 {
		t.Fatalf("duplicate candidates must not be fetched twice: %v", calls)
	}
}

func TestToolSearchRetriesEmptyPlansOnceAndDoesNotHideProviderFailures(t *testing.T) {
	tests := []struct {
		name, response string
		wantError      bool
		wantSearches   int
	}{
		{"empty", `{"data":{"success":true,"results":[],"tool_schemas":{}}}`, false, 2},
		{"provider failure", `{"data":{"success":false,"error":"private upstream details"}}`, true, 1},
		{"envelope failure", `{"error":"private upstream details"}`, true, 1},
		{"malformed success", `{}`, true, 1},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var strategies []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v3/tool_router/session" {
					_, _ = w.Write([]byte(`{"session_id":"s1"}`))
					return
				}
				if r.URL.Path != "/api/v3/tool_router/session/s1/execute_meta" {
					t.Errorf("unexpected %s", r.URL.Path)
				}
				var body struct {
					Arguments struct {
						Strategy string `json:"search_strategy"`
					} `json:"arguments"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				strategies = append(strategies, body.Arguments.Strategy)
				_, _ = w.Write([]byte(test.response))
			}))
			t.Cleanup(server.Close)
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			tools, err := client.SearchTools(t.Context(), ToolSearchRequest{UserID: "owner", ConnectedAccountID: "ca_1", ToolkitSlug: "notion", Query: "read a Notion page", Limit: 5})
			if (err != nil) != test.wantError || len(tools) != 0 {
				t.Fatalf("tools=%+v err=%v", tools, err)
			}
			if err != nil && strings.Contains(err.Error(), "private") {
				t.Fatalf("provider failure leaked: %v", err)
			}
			if len(strategies) != test.wantSearches || strategies[0] != "auto" || len(strategies) == 2 && strategies[1] != "tool_search" {
				t.Fatalf("strategies=%v", strategies)
			}
		})
	}
}

func TestToolSearchFreshSessionUsesCurrentConnectionAndSchemaOnlyCandidates(t *testing.T) {
	var connectedAccounts []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v3/tool_router/session":
			var body struct {
				ConnectedAccounts map[string]string `json:"connected_accounts"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			connectedAccounts = append(connectedAccounts, body.ConnectedAccounts["notion"])
			_, _ = w.Write([]byte(`{"session_id":"s1"}`))
		case "/api/v3/tool_router/session/s1/execute_meta":
			_, _ = w.Write([]byte(`{"data":{"success":true,"tool_schemas":{"NOTION_READ":{"schemaRef":"opaque-ref"},"../escape":{}}}}`))
		case "/api/v3/tools/NOTION_READ":
			_, _ = w.Write([]byte(`{"slug":"NOTION_READ","name":"Read","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
	if err != nil {
		t.Fatal(err)
	}
	for _, connection := range []string{"ca_before", "ca_after"} {
		tools, err := client.SearchTools(t.Context(), ToolSearchRequest{UserID: "owner", ConnectedAccountID: connection, ToolkitSlug: "notion", Query: "read a Notion page", Limit: 1})
		if err != nil || len(tools) != 1 {
			t.Fatalf("tools=%+v err=%v", tools, err)
		}
	}
	if !reflect.DeepEqual(connectedAccounts, []string{"ca_before", "ca_after"}) {
		t.Fatalf("stale session routing: %v", connectedAccounts)
	}
}

func TestToolSearchResolvesConcurrentlyPreservingOrderAndLimit(t *testing.T) {
	const (
		totalCandidates = 24
		limit           = 12
		fetchDelay      = 15 * time.Millisecond
		concurrency     = 6
	)

	primary := make([]string, 0, 8)
	related := make([]string, 0, 8)
	toolSchemas := make(map[string]json.RawMessage, 8)
	validSlugs := make([]string, 0, 18)
	notFoundSlugs := map[string]bool{}
	tailErrorSlug := "NOTION_Z_TAIL_ERROR"

	for i := 0; i < totalCandidates; i++ {
		slug := fmt.Sprintf("NOTION_TOOL_%02d", i)
		switch {
		case i < 8:
			primary = append(primary, slug)
		case i < 16:
			related = append(related, slug)
		default:
			toolSchemas[slug] = json.RawMessage(`{"schemaRef":"ref"}`)
		}
		if i%4 == 3 {
			notFoundSlugs[slug] = true
		} else {
			validSlugs = append(validSlugs, slug)
		}
	}
	// A failing candidate well past the Limit valid tools must not fail the search.
	toolSchemas[tailErrorSlug] = json.RawMessage(`{"schemaRef":"ref"}`)

	var (
		inFlight        atomic.Int32
		maxInFlight     atomic.Int32
		barrierOnce     sync.Once
		concurrencyGate = make(chan struct{})
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v3/tool_router/session":
			_, _ = w.Write([]byte(`{"session_id":"router_conc"}`))
		case r.URL.Path == "/api/v3/tool_router/session/router_conc/execute_meta":
			payload := map[string]any{
				"data": map[string]any{
					"success": true,
					"results": []map[string]any{{
						"primary_tool_slugs": primary,
						"related_tool_slugs": related,
					}},
					"tool_schemas": toolSchemas,
				},
			}
			_ = json.NewEncoder(w).Encode(payload)
		case strings.HasPrefix(r.URL.Path, "/api/v3/tools/"):
			cur := inFlight.Add(1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			if cur >= 2 {
				barrierOnce.Do(func() { close(concurrencyGate) })
			}

			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			if slug == tailErrorSlug {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			// Wait deterministically until at least 2 requests overlap, with a
			// generous fallback so a serialized regression fails fast cleanly.
			select {
			case <-concurrencyGate:
			case <-r.Context().Done():
				return
			case <-time.After(2 * time.Second):
			}
			time.Sleep(fetchDelay)
			if notFoundSlugs[slug] {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"slug":             slug,
				"name":             slug,
				"version":          "20260911_00",
				"toolkit":          map[string]string{"slug": "notion"},
				"input_parameters": map[string]any{"type": "object"},
			})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)

	client, err := newTestClient(Config{
		BaseURL:          server.URL,
		APIKey:           "key",
		HTTPClient:       server.Client(),
		RetryLimit:       -1,
		FetchConcurrency: concurrency,
	})
	if err != nil {
		t.Fatal(err)
	}

	started := time.Now()
	tools, err := client.SearchTools(t.Context(), ToolSearchRequest{
		UserID:             "owner",
		ConnectedAccountID: "ca_1",
		ToolkitSlug:        "notion",
		Query:              "find notion tools",
		Limit:              limit,
	})
	elapsed := time.Since(started)
	if err != nil {
		t.Fatalf("SearchTools failed: %v", err)
	}
	if len(tools) != limit {
		t.Fatalf("got %d tools, want %d", len(tools), limit)
	}
	wantSlugs := validSlugs[:limit]
	gotSlugs := make([]string, len(tools))
	for i, item := range tools {
		gotSlugs[i] = item.Slug
	}
	if !reflect.DeepEqual(gotSlugs, wantSlugs) {
		t.Fatalf("order mismatch:\ngot:  %v\nwant: %v", gotSlugs, wantSlugs)
	}
	if peak := maxInFlight.Load(); peak < 2 || peak > concurrency {
		t.Fatalf("max in-flight GetTool requests = %d, want in [2, %d]", peak, concurrency)
	}
	if elapsed >= 5*time.Second {
		t.Fatalf("concurrent resolution exceeded hang guard: elapsed=%v (peak=%d)", elapsed, maxInFlight.Load())
	}
}

func TestGetToolLatestCachesMutateSafeAndDeduplicatesSingleflight(t *testing.T) {
	t.Run("second search hits cache and returned tools are isolated from mutation", func(t *testing.T) {
		var getToolCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/v3/tool_router/session":
				_, _ = w.Write([]byte(`{"session_id":"s_cache"}`))
			case "/api/v3/tool_router/session/s_cache/execute_meta":
				_, _ = w.Write([]byte(`{"data":{"success":true,"results":[{"primary_tool_slugs":["NOTION_GET_PAGE","NOTION_SEARCH"]}]}}`))
			case "/api/v3/tools/NOTION_GET_PAGE", "/api/v3/tools/NOTION_SEARCH":
				getToolCalls.Add(1)
				slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug":             slug,
					"name":             "Tool " + slug,
					"version":          "20260911_00",
					"toolkit":          map[string]string{"slug": "notion"},
					"tags":             []string{"readOnlyHint"},
					"annotations":      map[string]any{"readOnlyHint": true},
					"input_parameters": map[string]any{"type": "object", "nested": map[string]any{"flag": "orig"}},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}
		req := ToolSearchRequest{UserID: "owner", ConnectedAccountID: "ca_1", ToolkitSlug: "notion", Query: "search pages", Limit: 5}
		first, err := client.SearchTools(t.Context(), req)
		if err != nil || len(first) != 2 {
			t.Fatalf("first search: tools=%+v err=%v", first, err)
		}
		if got := getToolCalls.Load(); got != 2 {
			t.Fatalf("first search GetTool calls = %d, want 2", got)
		}

		// Mutate returned fields to verify cached copies remain pristine.
		first[0].InputParameters["type"] = "mutated"
		first[0].InputParameters["nested"].(map[string]any)["flag"] = "mutated"
		first[0].Tags[0] = "mutated"
		*first[0].Annotations.ReadOnlyHint = false

		second, err := client.SearchTools(t.Context(), req)
		if err != nil || len(second) != 2 {
			t.Fatalf("second search: tools=%+v err=%v", second, err)
		}
		if got := getToolCalls.Load(); got != 2 {
			t.Fatalf("second search must hit cache without upstream GetTool calls; got total %d", got)
		}
		if second[0].InputParameters["type"] != "object" ||
			second[0].InputParameters["nested"].(map[string]any)["flag"] != "orig" ||
			second[0].Tags[0] != "readOnlyHint" ||
			!second[0].IsReadOnlyHint() {
			t.Fatalf("cached entry was mutated by caller: %+v", second[0])
		}
	})

	t.Run("concurrent identical GetTool latest calls coalesce via singleflight", func(t *testing.T) {
		var getToolCalls atomic.Int32
		entered := make(chan struct{})
		release := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v3/tools/NOTION_COALESCE" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if getToolCalls.Add(1) == 1 {
				close(entered)
			}
			<-release
			_, _ = w.Write([]byte(`{"slug":"NOTION_COALESCE","name":"Coalesce","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(func() {
			select {
			case <-release:
			default:
				close(release)
			}
			server.Close()
		})

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}

		const callers = 8
		results := make([]Tool, callers)
		errs := make([]error, callers)
		var wg sync.WaitGroup
		wg.Add(callers)

		// Start first caller so the singleflight entry is in-flight, then launch remaining waiters.
		go func() {
			defer wg.Done()
			results[0], errs[0] = client.GetTool(t.Context(), "NOTION_COALESCE", "latest")
		}()
		<-entered

		cancelCtx, cancelWaiter := context.WithCancel(t.Context())
		cancelDone := make(chan error, 1)
		go func() {
			_, err := client.GetTool(cancelCtx, "NOTION_COALESCE", "latest")
			cancelDone <- err
		}()

		for i := 1; i < callers; i++ {
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = client.GetTool(t.Context(), "NOTION_COALESCE", "latest")
			}(i)
		}
		time.Sleep(30 * time.Millisecond)
		cancelWaiter()
		select {
		case err := <-cancelDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("cancelled waiter got %v, want context.Canceled", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("cancelled waiter did not unblock promptly")
		}

		close(release)
		wg.Wait()

		if got := getToolCalls.Load(); got != 1 {
			t.Fatalf("singleflight must coalesce concurrent fetches into 1 upstream call, got %d", got)
		}
		for i := range callers {
			if errs[i] != nil || results[i].Slug != "NOTION_COALESCE" || results[i].Version != "20260911_00" {
				t.Fatalf("caller %d: tool=%+v err=%v", i, results[i], errs[i])
			}
		}
	})

	t.Run("upstream errors are never cached", func(t *testing.T) {
		var calls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempt := calls.Add(1)
			if attempt == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			if attempt == 2 {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"NOTION_RETRY","name":"Retry","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := client.GetTool(t.Context(), "NOTION_RETRY", "latest"); err == nil {
			t.Fatal("expected first 503 error")
		}
		if _, err := client.GetTool(t.Context(), "NOTION_RETRY", "latest"); err == nil {
			t.Fatal("expected second 404 error")
		}
		got, err := client.GetTool(t.Context(), "NOTION_RETRY", "latest")
		if err != nil || got.Slug != "NOTION_RETRY" {
			t.Fatalf("third fetch after errors: tool=%+v err=%v", got, err)
		}
		if calls.Load() != 3 {
			t.Fatalf("expected 3 upstream calls, got %d", calls.Load())
		}
	})

	t.Run("expired TTL entry re-fetches cleanly and LRU cap bounds capacity", func(t *testing.T) {
		var (
			mu       sync.Mutex
			now      = time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
			versions = map[string]string{
				"TOOL_A": "20260911_00",
				"TOOL_B": "20260911_00",
				"TOOL_C": "20260911_00",
				"TOOL_D": "20260911_00",
			}
			hits = map[string]int{}
		)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			mu.Lock()
			hits[slug]++
			ver := versions[slug]
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"slug":             slug,
				"name":             slug,
				"version":          ver,
				"toolkit":          map[string]string{"slug": "notion"},
				"input_parameters": map[string]any{"type": "object"},
			})
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}
		client.latestTools.ttl = 5 * time.Minute
		client.latestTools.maxEntries = 3
		client.latestTools.now = func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		}

		// Fill capacity (3): A, B, C.
		for _, slug := range []string{"TOOL_A", "TOOL_B", "TOOL_C"} {
			if _, err := client.GetTool(t.Context(), slug, "latest"); err != nil {
				t.Fatalf("GetTool(%s): %v", slug, err)
			}
		}
		// Touch A so B becomes the least recently used entry.
		if _, err := client.GetTool(t.Context(), "TOOL_A", "latest"); err != nil {
			t.Fatal(err)
		}
		// Insert D -> evicts B while keeping A, C, D.
		if _, err := client.GetTool(t.Context(), "TOOL_D", "latest"); err != nil {
			t.Fatal(err)
		}
		// A, C, D remain cached; B must re-fetch.
		for _, slug := range []string{"TOOL_A", "TOOL_C", "TOOL_D", "TOOL_B"} {
			if _, err := client.GetTool(t.Context(), slug, "latest"); err != nil {
				t.Fatalf("GetTool(%s): %v", slug, err)
			}
		}
		mu.Lock()
		if hits["TOOL_A"] != 1 || hits["TOOL_C"] != 1 || hits["TOOL_D"] != 1 || hits["TOOL_B"] != 2 {
			t.Fatalf("unexpected LRU hits: %+v", hits)
		}
		// Advance clock past TTL and bump upstream version for TOOL_B.
		now = now.Add(6 * time.Minute)
		versions["TOOL_B"] = "20261201_00"
		mu.Unlock()

		refreshed, err := client.GetTool(t.Context(), "TOOL_B", "latest")
		if err != nil {
			t.Fatalf("refreshed GetTool(TOOL_B): %v", err)
		}
		if refreshed.Version != "20261201_00" {
			t.Fatalf("expected refreshed version 20261201_00, got %q", refreshed.Version)
		}
		mu.Lock()
		gotHitsB := hits["TOOL_B"]
		mu.Unlock()
		if gotHitsB != 3 {
			t.Fatalf("expected 3 hits for TOOL_B after TTL expiration, got %d", gotHitsB)
		}
	})
}

func TestGetToolLatestSetAPIKeyRotationAndEpochIsolation(t *testing.T) {
	t.Run("SetAPIKey clears cached latest tools and empty key returns ErrNotConfigured", func(t *testing.T) {
		var oldCalls, newCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			switch r.Header.Get("x-api-key") {
			case "old-key":
				oldCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "OLD_KEY_TOOL", "version": "20260911_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			case "new-key":
				newCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "NEW_KEY_TOOL", "version": "20261201_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "old-key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}
		first, err := client.GetTool(t.Context(), "ROTATE_TOOL", "latest")
		if err != nil || first.Name != "OLD_KEY_TOOL" {
			t.Fatalf("initial fetch: tool=%+v err=%v", first, err)
		}
		cached, err := client.GetTool(t.Context(), "ROTATE_TOOL", "latest")
		if err != nil || cached.Name != "OLD_KEY_TOOL" || oldCalls.Load() != 1 {
			t.Fatalf("warm cache hit: tool=%+v err=%v oldCalls=%d", cached, err, oldCalls.Load())
		}

		client.SetAPIKey("new-key")
		rotated, err := client.GetTool(t.Context(), "ROTATE_TOOL", "latest")
		if err != nil || rotated.Name != "NEW_KEY_TOOL" || rotated.Version != "20261201_00" || newCalls.Load() != 1 {
			t.Fatalf("after SetAPIKey(new-key): tool=%+v err=%v newCalls=%d", rotated, err, newCalls.Load())
		}

		client.SetAPIKey("")
		if _, err := client.GetTool(t.Context(), "ROTATE_TOOL", "latest"); !errors.Is(err, ErrNotConfigured) {
			t.Fatalf("after SetAPIKey(empty): got err=%v, want ErrNotConfigured", err)
		}
	})

	t.Run("in-flight old-key GetTool does not coalesce with or overwrite new-key cache", func(t *testing.T) {
		oldEntered := make(chan struct{})
		releaseOld := make(chan struct{})
		var oldCalls, newCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			switch r.Header.Get("x-api-key") {
			case "old-key":
				if oldCalls.Add(1) == 1 {
					close(oldEntered)
				}
				<-releaseOld
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "OLD_KEY_TOOL", "version": "20260911_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			case "new-key":
				newCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "NEW_KEY_TOOL", "version": "20261201_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		}))
		t.Cleanup(func() {
			select {
			case <-releaseOld:
			default:
				close(releaseOld)
			}
			server.Close()
		})

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "old-key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}

		oldDone := make(chan Tool, 1)
		oldErr := make(chan error, 1)
		go func() {
			tool, callErr := client.GetTool(t.Context(), "SHARED_ROTATE", "latest")
			oldDone <- tool
			oldErr <- callErr
		}()

		select {
		case <-oldEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("old-key GetTool did not reach server")
		}

		// Rotate key while the old-key GetTool is still in flight.
		client.SetAPIKey("new-key")

		// A new-key GetTool must use a separate epoch singleflight and succeed immediately.
		newTool, err := client.GetTool(t.Context(), "SHARED_ROTATE", "latest")
		if err != nil || newTool.Name != "NEW_KEY_TOOL" || newTool.Version != "20261201_00" {
			t.Fatalf("new-key GetTool while old-key in-flight: tool=%+v err=%v", newTool, err)
		}

		// Let the slow old-key flight finish after the new-key entry is cached.
		close(releaseOld)
		if err := <-oldErr; err != nil {
			t.Fatalf("old-key GetTool failed: %v", err)
		}
		if got := <-oldDone; got.Name != "OLD_KEY_TOOL" {
			t.Fatalf("old-key GetTool got %+v, want OLD_KEY_TOOL", got)
		}

		// Subsequent new-key lookup must still observe NEW_KEY_TOOL from cache (never poisoned).
		afterTool, err := client.GetTool(t.Context(), "SHARED_ROTATE", "latest")
		if err != nil || afterTool.Name != "NEW_KEY_TOOL" || afterTool.Version != "20261201_00" {
			t.Fatalf("post-completion new-key GetTool was poisoned: tool=%+v err=%v", afterTool, err)
		}
		if oldCalls.Load() != 1 || newCalls.Load() != 1 {
			t.Fatalf("unexpected upstream call counts: old=%d new=%d", oldCalls.Load(), newCalls.Load())
		}
	})

	t.Run("in-flight old-key GetTool finishing before new-key call does not repopulate cache", func(t *testing.T) {
		oldEntered := make(chan struct{})
		releaseOld := make(chan struct{})
		var oldCalls, newCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
			switch r.Header.Get("x-api-key") {
			case "old-key":
				if oldCalls.Add(1) == 1 {
					close(oldEntered)
				}
				<-releaseOld
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "OLD_KEY_TOOL", "version": "20260911_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			case "new-key":
				newCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"slug": slug, "name": "NEW_KEY_TOOL", "version": "20261201_00",
					"toolkit": map[string]string{"slug": "notion"}, "input_parameters": map[string]any{"type": "object"},
				})
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		}))
		t.Cleanup(func() {
			select {
			case <-releaseOld:
			default:
				close(releaseOld)
			}
			server.Close()
		})

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "old-key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}

		oldDone := make(chan error, 1)
		go func() {
			_, callErr := client.GetTool(t.Context(), "LATE_ROTATE", "latest")
			oldDone <- callErr
		}()
		select {
		case <-oldEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("old-key GetTool did not reach server")
		}

		client.SetAPIKey("new-key")
		close(releaseOld)
		if err := <-oldDone; err != nil {
			t.Fatalf("old-key GetTool failed: %v", err)
		}

		// Cache must remain empty for the new epoch so this call fetches NEW_KEY_TOOL.
		got, err := client.GetTool(t.Context(), "LATE_ROTATE", "latest")
		if err != nil || got.Name != "NEW_KEY_TOOL" || got.Version != "20261201_00" {
			t.Fatalf("new-key GetTool got stale cached metadata: tool=%+v err=%v", got, err)
		}
		if oldCalls.Load() != 1 || newCalls.Load() != 1 {
			t.Fatalf("expected 1 old call and 1 new call, got old=%d new=%d", oldCalls.Load(), newCalls.Load())
		}
	})
}

func TestGetToolLatestEnforcesRequestAuthorizationFailClosed(t *testing.T) {
	t.Run("warm cache hit denies unauthorized caller and allows authorized caller", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls.Add(1)
			_, _ = w.Write([]byte(`{"slug":"AUTH_WARM","name":"Warm Tool","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}

		// Warm the cache.
		got, err := client.GetTool(t.Context(), "AUTH_WARM", "latest")
		if err != nil || got.Slug != "AUTH_WARM" || upstreamCalls.Load() != 1 {
			t.Fatalf("warm fetch: tool=%+v err=%v calls=%d", got, err, upstreamCalls.Load())
		}

		// Denied caller must fail closed on warm cache hit.
		deniedErr := errors.New("request authorization denied")
		var deniedChecks atomic.Int32
		deniedCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			deniedChecks.Add(1)
			return deniedErr
		})
		deniedTool, err := client.GetTool(deniedCtx, "AUTH_WARM", "latest")
		if !errors.Is(err, deniedErr) {
			t.Fatalf("warm cache hit for denied caller: err=%v, want %v", err, deniedErr)
		}
		if deniedTool.Slug != "" || deniedTool.Name != "" {
			t.Fatalf("warm cache hit leaked metadata to denied caller: %+v", deniedTool)
		}
		if deniedChecks.Load() != 1 || upstreamCalls.Load() != 1 {
			t.Fatalf("expected 1 auth check and 1 upstream call, got checks=%d calls=%d", deniedChecks.Load(), upstreamCalls.Load())
		}

		// Authorized caller still receives cached metadata without another upstream fetch.
		var allowedChecks atomic.Int32
		allowedCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			allowedChecks.Add(1)
			return nil
		})
		allowedTool, err := client.GetTool(allowedCtx, "AUTH_WARM", "latest")
		if err != nil || allowedTool.Slug != "AUTH_WARM" || allowedChecks.Load() != 1 || upstreamCalls.Load() != 1 {
			t.Fatalf("authorized warm hit: tool=%+v err=%v checks=%d calls=%d", allowedTool, err, allowedChecks.Load(), upstreamCalls.Load())
		}
	})

	t.Run("coalesced singleflight flight denies unauthorized caller without leaking metadata", func(t *testing.T) {
		entered := make(chan struct{})
		release := make(chan struct{})
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upstreamCalls.Add(1) == 1 {
				close(entered)
			}
			<-release
			_, _ = w.Write([]byte(`{"slug":"AUTH_COALESCE","name":"Coalesced Tool","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(func() {
			select {
			case <-release:
			default:
				close(release)
			}
			server.Close()
		})

		client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
		if err != nil {
			t.Fatal(err)
		}

		leaderCtx := WithRequestAuthorization(t.Context(), func(context.Context) error { return nil })
		leaderDone := make(chan Tool, 1)
		leaderErr := make(chan error, 1)
		go func() {
			tool, callErr := client.GetTool(leaderCtx, "AUTH_COALESCE", "latest")
			leaderDone <- tool
			leaderErr <- callErr
		}()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("leader GetTool did not reach upstream server")
		}

		// While the leader is in-flight, a denied caller must fail closed immediately.
		deniedErr := errors.New("coalesced authorization denied")
		var deniedChecks atomic.Int32
		deniedCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			deniedChecks.Add(1)
			return deniedErr
		})
		deniedTool, err := client.GetTool(deniedCtx, "AUTH_COALESCE", "latest")
		if !errors.Is(err, deniedErr) {
			t.Fatalf("coalesced denied caller: err=%v, want %v", err, deniedErr)
		}
		if deniedTool.Slug != "" || deniedTool.Name != "" {
			t.Fatalf("coalesced flight leaked metadata to denied caller: %+v", deniedTool)
		}
		if deniedChecks.Load() != 1 {
			t.Fatalf("expected 1 authorization check for denied coalesced caller, got %d", deniedChecks.Load())
		}

		// An authorized concurrent waiter coalesces onto the in-flight request.
		var waiterChecks atomic.Int32
		waiterCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			waiterChecks.Add(1)
			return nil
		})
		waiterDone := make(chan Tool, 1)
		waiterErr := make(chan error, 1)
		go func() {
			tool, callErr := client.GetTool(waiterCtx, "AUTH_COALESCE", "latest")
			waiterDone <- tool
			waiterErr <- callErr
		}()

		close(release)
		if err := <-leaderErr; err != nil {
			t.Fatalf("leader GetTool failed: %v", err)
		}
		if got := <-leaderDone; got.Slug != "AUTH_COALESCE" {
			t.Fatalf("leader got %+v", got)
		}
		if err := <-waiterErr; err != nil {
			t.Fatalf("authorized coalesced waiter failed: %v", err)
		}
		if got := <-waiterDone; got.Slug != "AUTH_COALESCE" {
			t.Fatalf("authorized coalesced waiter got %+v", got)
		}
		if waiterChecks.Load() < 1 || upstreamCalls.Load() != 1 {
			t.Fatalf("expected >=1 waiter auth check and 1 upstream call, got checks=%d calls=%d", waiterChecks.Load(), upstreamCalls.Load())
		}
	})

	t.Run("detached 429 retry inside singleflight enforces request authorization", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upstreamCalls.Add(1) == 1 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"AUTH_RETRY","name":"Retry Tool","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{
			BaseURL:       server.URL,
			APIKey:        "key",
			HTTPClient:    server.Client(),
			RetryLimit:    1,
			MaxRetryAfter: time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}
		revokedErr := errors.New("revoked before retry")
		ctx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			if upstreamCalls.Load() > 0 {
				return revokedErr
			}
			return nil
		})
		tool, err := client.GetTool(ctx, "AUTH_RETRY", "latest")
		if !errors.Is(err, revokedErr) {
			t.Fatalf("revoked retry got err=%v, want %v", err, revokedErr)
		}
		if tool.Slug != "" || upstreamCalls.Load() != 1 {
			t.Fatalf("revoked retry leaked tool=%+v or retried calls=%d", tool, upstreamCalls.Load())
		}
	})
}
