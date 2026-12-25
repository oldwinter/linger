package websearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func TestRunRustXNGBlockedByAirgap(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing", "keenable"}))
	}))
	defer srv.Close()

	svc := New(nil, nil, Endpoints{RustXNG: srv.URL, Client: srv.Client()}, nil)

	prev := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "test_prime", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test_cleanup", false)
	})

	warmReq := Request{
		Command: CommandSearch,
		Query:   "airgap rustxng warm check",
		Limit:   6,
	}
	// Prime the SWR cache while Air-Gapped Mode is off.
	primed, passed, err := svc.RunRustXNG(context.Background(), warmReq)
	if err != nil || !passed || len(primed.Results) < 5 {
		t.Fatalf("primed RunRustXNG = (passed=%v, len=%d, err=%v), want passed with >=5 results", passed, len(primed.Results), err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("primed hits = %d, want 1", got)
	}

	// Enabling Air-Gapped Mode must block the warm cached query.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	out, passed, err := svc.RunRustXNG(context.Background(), warmReq)
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("warm RunRustXNG under airgap err = %v, want airgap.ErrBlocked", err)
	}
	if passed || len(out.Results) != 0 {
		t.Fatalf("warm RunRustXNG under airgap = (passed=%v, len=%d), want false and 0 results", passed, len(out.Results))
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("warm RunRustXNG under airgap must not contact sidecar, got %d requests", got)
	}

	// A distinct cold (unprimed) query must also be blocked with zero upstream calls.
	coldReq := Request{
		Command: CommandSearch,
		Query:   "airgap rustxng cold unprimed query",
		Limit:   6,
	}
	coldOut, coldPassed, coldErr := svc.RunRustXNG(context.Background(), coldReq)
	if !errors.Is(coldErr, airgap.ErrBlocked) {
		t.Fatalf("cold RunRustXNG under airgap err = %v, want airgap.ErrBlocked", coldErr)
	}
	if coldPassed || len(coldOut.Results) != 0 {
		t.Fatalf("cold RunRustXNG under airgap = (passed=%v, len=%d), want false and 0 results", coldPassed, len(coldOut.Results))
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("cold RunRustXNG under airgap must not contact sidecar, got %d requests", got)
	}

	// Fresh service with empty cache must also block cold queries with 0 total hits.
	var coldSvcHits atomic.Int32
	coldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		coldSvcHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(makeRustXNGPayload(6, "", []string{"bing"}))
	}))
	defer coldSrv.Close()

	coldSvc := New(nil, nil, Endpoints{RustXNG: coldSrv.URL, Client: coldSrv.Client()}, nil)
	freshOut, freshPassed, freshErr := coldSvc.RunRustXNG(context.Background(), coldReq)
	if !errors.Is(freshErr, airgap.ErrBlocked) {
		t.Fatalf("fresh cold RunRustXNG under airgap err = %v, want airgap.ErrBlocked", freshErr)
	}
	if freshPassed || len(freshOut.Results) != 0 {
		t.Fatalf("fresh cold RunRustXNG under airgap = (passed=%v, len=%d), want false and 0 results", freshPassed, len(freshOut.Results))
	}
	if got := coldSvcHits.Load(); got != 0 {
		t.Fatalf("fresh cold RunRustXNG under airgap must make 0 upstream calls, got %d", got)
	}
}

func TestRunRustXNGLogsWarningWhenUpstreamEmptyWithUnresponsiveEngines(t *testing.T) {
	prev := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "test_unresponsive", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test_cleanup", false)
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []any{},
			"unresponsive_engines": [][]string{
				{"bing", "DNS answer for www.bing.com contains no public address (1 address(es))"},
				{"wikipedia", "DNS answer for en.wikipedia.org contains no public address (1 address(es))"},
				{"yahoo", "DNS answer for search.yahoo.com contains no public address (1 address(es))"},
				{"quark", "DNS answer for quark.sm.cn contains no public address (1 address(es))"},
				{"sogou", "DNS answer for www.sogou.com contains no public address (1 address(es))"},
				{"naver", "DNS answer for search.naver.com contains no public address (1 address(es))"},
				{"keenable", "DNS answer for api.keenable.ai contains no public address (1 address(es))"},
				{"mwmbl", "DNS answer for api.mwmbl.org contains no public address (1 address(es))"},
			},
		})
	}))
	defer srv.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	svc := New(nil, nil, Endpoints{RustXNG: srv.URL, Client: srv.Client()}, logger)

	out, passed, err := svc.RunRustXNG(context.Background(), Request{
		Command: CommandSearch,
		Query:   "tun fakeip kept zero",
		Limit:   8,
	})
	if err != nil {
		t.Fatalf("RunRustXNG err = %v, want nil (graceful fallback)", err)
	}
	if passed || len(out.Results) != 0 {
		t.Fatalf("RunRustXNG = (passed=%v, len=%d), want passed=false with 0 results", passed, len(out.Results))
	}
	logged := logBuf.String()
	if !strings.Contains(logged, "web_search.rustxng_no_upstream_results") {
		t.Fatalf("expected structured warning log, got: %s", logged)
	}
	if !strings.Contains(logged, `"unresponsive_engines":8`) {
		t.Fatalf("expected unresponsive_engines=8 in log, got: %s", logged)
	}
}

func TestRunRustXNGDoesNotWarnWhenSiteFilterDropsValidUpstreamResults(t *testing.T) {
	prev := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "test_partial_filtered", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test_cleanup", false)
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{
					"title":   "Valid Upstream Result",
					"url":     "https://example.org/article/one",
					"content": "Informative snippet from a healthy engine.",
					"engines": []string{"keenable"},
				},
			},
			"unresponsive_engines": [][]string{
				{"bing", "upstream engine timed out"},
			},
		})
	}))
	defer srv.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	svc := New(nil, nil, Endpoints{RustXNG: srv.URL, Client: srv.Client()}, logger)

	out, passed, err := svc.RunRustXNG(context.Background(), Request{
		Command: CommandSearch,
		Query:   "partial success filtered out",
		Limit:   8,
		Sites:   []string{"example.net"},
	})
	if err != nil {
		t.Fatalf("RunRustXNG err = %v, want nil (graceful fallback)", err)
	}
	if passed || len(out.Results) != 0 {
		t.Fatalf("RunRustXNG = (passed=%v, len=%d), want passed=false with 0 filtered results", passed, len(out.Results))
	}
	if logged := strings.TrimSpace(logBuf.String()); logged != "" {
		t.Fatalf("expected no outage warning when raw upstream returned results before site filtering, got: %s", logged)
	}
}
