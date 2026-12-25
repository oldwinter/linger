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

	req := Request{
		Command: CommandSearch,
		Query:   "airgap rustxng check",
		Limit:   6,
	}
	// Prime the SWR cache while Air-Gapped Mode is off.
	primed, passed, err := svc.RunRustXNG(context.Background(), req)
	if err != nil || !passed || len(primed.Results) < 5 {
		t.Fatalf("primed RunRustXNG = (passed=%v, len=%d, err=%v), want passed with >=5 results", passed, len(primed.Results), err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("primed hits = %d, want 1", got)
	}

	// Enabling Air-Gapped Mode must block both live and cached RustXNG queries.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	out, passed, err := svc.RunRustXNG(context.Background(), req)
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("RunRustXNG under airgap err = %v, want airgap.ErrBlocked", err)
	}
	if passed || len(out.Results) != 0 {
		t.Fatalf("RunRustXNG under airgap = (passed=%v, len=%d), want false and 0 results", passed, len(out.Results))
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("RunRustXNG under airgap must not contact sidecar, got %d requests", got)
	}
}

func TestRunRustXNGLogsWarningWhenAllEnginesUnresponsive(t *testing.T) {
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
	if !strings.Contains(logged, "web_search.rustxng_all_engines_unresponsive") {
		t.Fatalf("expected structured warning log, got: %s", logged)
	}
	if !strings.Contains(logged, `"unresponsive_engines":8`) {
		t.Fatalf("expected unresponsive_engines=8 in log, got: %s", logged)
	}
}
