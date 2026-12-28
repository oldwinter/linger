package daemon

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestNormalizeOMLXOrigin(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		raw  string
		want string
	}{
		{name: "plain_ipv4_with_port", raw: "http://127.0.0.1:8000", want: "http://127.0.0.1:8000"},
		{name: "lowercase_v1", raw: "http://127.0.0.1:8000/v1", want: "http://127.0.0.1:8000"},
		{name: "uppercase_V1", raw: "http://127.0.0.1:8000/V1", want: "http://127.0.0.1:8000"},
		{name: "double_slash_v1", raw: "http://127.0.0.1:8000//v1", want: "http://127.0.0.1:8000"},
		{name: "uppercase_scheme_multi_slash_V1", raw: "HTTP://127.0.0.1:8000///V1/", want: "http://127.0.0.1:8000"},
		{name: "surrounding_whitespace", raw: "  http://LOCALHOST:8000/V1///  ", want: "http://localhost:8000"},
		{name: "ipv6_with_port_and_double_slash_V1", raw: "http://[::1]:8000//V1", want: "http://[::1]:8000"},
		{name: "ipv6_default_http_port", raw: "http://[::1]:80/V1/", want: "http://[::1]"},
		{name: "ipv6_without_port", raw: "http://[::1]/v1", want: "http://[::1]"},
		{name: "ipv4_default_http_port", raw: "http://127.0.0.1:80//v1", want: "http://127.0.0.1"},
		{name: "ipv4_default_https_port", raw: "HTTPS://127.0.0.1:443///V1///", want: "https://127.0.0.1"},
		{name: "https_non_default_port", raw: "https://127.0.0.1:8443/V1", want: "https://127.0.0.1:8443"},
		{name: "trailing_slashes_only", raw: "http://127.0.0.1:8000///", want: "http://127.0.0.1:8000"},
		{name: "unrelated_path_preserved", raw: "http://127.0.0.1:8000/v2/foo", want: "http://127.0.0.1:8000/v2/foo"},
		{name: "v10_path_not_stripped", raw: "http://127.0.0.1:8000/v10", want: "http://127.0.0.1:8000/v10"},
		{name: "nested_v1_strips_once", raw: "http://127.0.0.1:8000/v1/v1", want: "http://127.0.0.1:8000/v1"},
		{name: "empty_string", raw: "", want: ""},
		{name: "whitespace_only", raw: "   ", want: ""},
		{name: "non_http_scheme", raw: "ftp://127.0.0.1:8000/v1", want: ""},
		{name: "missing_scheme", raw: "127.0.0.1:8000/v1", want: ""},
		{name: "empty_hostname", raw: "http://:8000/v1", want: ""},
		{name: "userinfo_rejected", raw: "http://user:pass@127.0.0.1:8000/v1", want: ""},
		{name: "query_rejected", raw: "http://127.0.0.1:8000/v1?x=1", want: ""},
		{name: "empty_query_rejected", raw: "http://127.0.0.1:8000/v1?", want: ""},
		{name: "fragment_rejected", raw: "http://127.0.0.1:8000/v1#frag", want: ""},
		{name: "empty_fragment_rejected", raw: "http://127.0.0.1:8000/v1#", want: ""},
		{name: "port_zero_rejected", raw: "http://127.0.0.1:0/v1", want: ""},
		{name: "port_overflow_rejected", raw: "http://127.0.0.1:65536/v1", want: ""},
		{name: "port_non_numeric_rejected", raw: "http://127.0.0.1:abc/v1", want: ""},
		{name: "port_empty_colon_rejected", raw: "http://127.0.0.1:/v1", want: ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizeOMLXOrigin(tc.raw); got != tc.want {
				t.Fatalf("normalizeOMLXOrigin(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestOMLXRequestControllerOriginNormalizationMatching(t *testing.T) {
	t.Parallel()

	var prefillHits atomic.Int32
	var abortHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/activity":
			prefillHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-99","processed":450,"total":1000,"speed":950.0,"phase":"prefill"}]}]}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/requests/req-99/abort"):
			abortHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"aborted":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL: srv.URL,
		APIKey:  "admin-secret",
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	ctrl := &daemonOMLXRequestController{
		provider: fakeOMLXBackendsLibrary{backends: []*localmodels.OMLXBackend{backend}},
	}

	matchingVariants := []string{
		srv.URL + "/v1",
		srv.URL + "/V1",
		srv.URL + "//v1",
		strings.Replace(srv.URL, "http://", "HTTP://", 1) + "///V1/",
	}
	for i, variant := range matchingVariants {
		sample, found, err := ctrl.PollPrefill(context.Background(), variant, "req-99")
		if err != nil || !found || sample.Processed != 450 || sample.Total != 1000 {
			t.Fatalf("PollPrefill(%q) = (%+v, %v, %v), want processed=450 total=1000", variant, sample, found, err)
		}
		if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-99"); err != nil {
			t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
		}
		wantHits := int32(i + 1)
		if prefillHits.Load() != wantHits {
			t.Fatalf("after %q: prefillHits = %d, want %d", variant, prefillHits.Load(), wantHits)
		}
		if abortHits.Load() != wantHits {
			t.Fatalf("after %q: abortHits = %d, want %d", variant, abortHits.Load(), wantHits)
		}
	}

	nonMatchingVariants := []string{
		"http://127.0.0.1:1/v1",
		"http://localhost:8000/v1",
		"http://192.168.1.10:8000/v1",
		srv.URL + "/v2/foo",
		srv.URL + "/v10",
		srv.URL + "/v1/v1",
		srv.URL + "/v1?extra=1",
		"http://user:pass@127.0.0.1:8000/v1",
	}
	wantTotal := int32(len(matchingVariants))
	for _, variant := range nonMatchingVariants {
		if _, found, err := ctrl.PollPrefill(context.Background(), variant, "req-99"); err != nil || found {
			t.Fatalf("PollPrefill(%q) = (%v, %v), want (false, nil)", variant, found, err)
		}
		if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-99"); err != nil {
			t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
		}
	}
	if prefillHits.Load() != wantTotal || abortHits.Load() != wantTotal {
		t.Fatalf("non-matching URLs triggered backend: prefillHits=%d abortHits=%d, want %d", prefillHits.Load(), abortHits.Load(), wantTotal)
	}
}

func TestOMLXRequestControllerMountedV1SuffixMatching(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name           string
		mountPrefix    string
		configBaseURL  string
		wantSnapshotV1 string
		matching       []string
		nonMatching    []string
	}{
		{
			name:           "lowercase_v1_mount_prefix",
			mountPrefix:    "/custom/v1",
			configBaseURL:  "/custom/v1/v1",
			wantSnapshotV1: "/custom/v1/v1",
			matching: []string{
				"/custom/v1/v1",
				"/custom/v1/V1",
				"/custom/v1//v1",
				"/custom/v1///V1/",
				"/custom/v1",
			},
			nonMatching: []string{
				"/custom",
				"/custom/v2",
				"/custom/v2/v1",
				"/custom/v1/v1/v1",
				"",
			},
		},
		{
			name:           "uppercase_V1_mount_prefix",
			mountPrefix:    "/custom/V1",
			configBaseURL:  "/custom/V1",
			wantSnapshotV1: "/custom/V1/v1",
			matching: []string{
				"/custom/V1/v1",
				"/custom/V1/V1",
				"/custom/V1//v1",
				"/custom/V1///V1/",
				"/custom/V1",
			},
			nonMatching: []string{
				"/custom",
				"/custom/v2",
				"/custom/V2/v1",
				"/custom/V1/v1/v1",
				"",
			},
		},
		{
			name:           "root_mount_prefix",
			mountPrefix:    "",
			configBaseURL:  "",
			wantSnapshotV1: "/v1",
			matching: []string{
				"/v1",
				"/V1",
				"//v1",
				"///V1/",
				"",
			},
			nonMatching: []string{
				"/v1/v1",
				"/v2/v1",
				"/v10",
			},
		},
		{
			name:           "configured_with_trailing_v1",
			mountPrefix:    "",
			configBaseURL:  "/v1",
			wantSnapshotV1: "/v1",
			matching: []string{
				"/v1",
				"/V1",
				"//v1",
				"///V1/",
				"",
			},
			nonMatching: []string{
				"/v1/v1",
				"/v2/v1",
				"/v10",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var healthHits atomic.Int32
			var modelsStatusHits atomic.Int32
			var statsHits atomic.Int32
			var prefillHits atomic.Int32
			var abortHits atomic.Int32
			var unexpectedMu sync.Mutex
			var unexpectedPaths []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/health":
					healthHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/v1/models/status":
					modelsStatusHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"models":[{"id":"Qwen3.5-9B","loaded":true}]}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/admin/api/stats":
					statsHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"loaded_models":1,"native_kernel_status":{"enabled":true},"ane_prefill":{"patch_available":false,"enabled":false},"custom_kernels":{"paged_attn":{"available":true}}}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/admin/api/activity":
					prefillHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-99","processed":450,"total":1000,"speed":950.0,"phase":"prefill"}]}]}}`))
				case r.Method == http.MethodPost && r.URL.Path == tc.mountPrefix+"/admin/api/models/Qwen3.5-9B/requests/req-99/abort":
					abortHits.Add(1)
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"aborted":true}`))
				default:
					unexpectedMu.Lock()
					unexpectedPaths = append(unexpectedPaths, r.Method+" "+r.URL.Path)
					unexpectedMu.Unlock()
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			assertNoUnexpectedPaths := func(phase string) {
				t.Helper()
				unexpectedMu.Lock()
				got := append([]string(nil), unexpectedPaths...)
				unexpectedMu.Unlock()
				if len(got) > 0 {
					t.Fatalf("%s sent requests to unexpected paths (mount %q): %v", phase, tc.mountPrefix, got)
				}
			}

			backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
				BaseURL: srv.URL + tc.configBaseURL,
				APIKey:  "admin-secret",
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			t.Cleanup(func() { _ = backend.Close(context.Background()) })

			wantRoot := srv.URL + tc.mountPrefix
			if got := backend.BaseURL(); got != wantRoot {
				t.Fatalf("backend.BaseURL() = %q, want %q", got, wantRoot)
			}
			if got := backend.Telemetry().BaseURL(); got != wantRoot {
				t.Fatalf("backend.Telemetry().BaseURL() = %q, want %q", got, wantRoot)
			}

			snap, specs, err := backend.Snapshot(context.Background(), time.Now())
			if err != nil {
				t.Fatalf("Snapshot: %v", err)
			}
			wantPublished := srv.URL + tc.wantSnapshotV1
			if len(snap.Models) != 1 || snap.Models[0].Endpoint == nil || snap.Models[0].Endpoint.BaseURL != wantPublished {
				t.Fatalf("Snapshot endpoint = %+v, want %q", snap.Models, wantPublished)
			}
			if len(specs) != 1 || specs[0].BaseURL != wantPublished {
				t.Fatalf("Snapshot DirectPiModelSpec BaseURL = %+v, want %q", specs, wantPublished)
			}
			if healthHits.Load() != 1 || modelsStatusHits.Load() != 1 || statsHits.Load() != 1 || prefillHits.Load() != 1 {
				t.Fatalf("Snapshot hits = health:%d modelsStatus:%d stats:%d activity:%d, want 1/1/1/1",
					healthHits.Load(), modelsStatusHits.Load(), statsHits.Load(), prefillHits.Load())
			}
			assertNoUnexpectedPaths("Snapshot")

			// Verify AssessHealth directly hits mounted /health and /admin/api/activity.
			healthHits.Store(0)
			prefillHits.Store(0)
			abortHits.Store(0)
			health := backend.AssessHealth(context.Background())
			if !health.Healthy || !health.HealthEndpointOK || !health.ActivityChecked {
				t.Fatalf("AssessHealth = %+v, want healthy with health+activity checked", health)
			}
			if healthHits.Load() != 1 || prefillHits.Load() != 1 {
				t.Fatalf("AssessHealth hits = health:%d activity:%d, want 1/1", healthHits.Load(), prefillHits.Load())
			}
			assertNoUnexpectedPaths("AssessHealth")

			// Reset counters so assertions count only PollPrefill and AbortRequest hits below.
			prefillHits.Store(0)
			abortHits.Store(0)

			ctrl := &daemonOMLXRequestController{
				provider: fakeOMLXBackendsLibrary{backends: []*localmodels.OMLXBackend{backend}},
			}

			for i, suffix := range tc.matching {
				variant := srv.URL + suffix
				sample, found, err := ctrl.PollPrefill(context.Background(), variant, "req-99")
				if err != nil || !found || sample.Processed != 450 || sample.Total != 1000 {
					t.Fatalf("PollPrefill(%q) = (%+v, %v, %v), want processed=450 total=1000", variant, sample, found, err)
				}
				if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-99"); err != nil {
					t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
				}
				wantHits := int32(i + 1)
				if prefillHits.Load() != wantHits {
					t.Fatalf("after %q: prefillHits = %d, want %d", variant, prefillHits.Load(), wantHits)
				}
				if abortHits.Load() != wantHits {
					t.Fatalf("after %q: abortHits = %d, want %d", variant, abortHits.Load(), wantHits)
				}
				assertNoUnexpectedPaths("matching variant " + variant)
			}

			wantTotal := int32(len(tc.matching))
			for _, suffix := range tc.nonMatching {
				variant := srv.URL + suffix
				if _, found, err := ctrl.PollPrefill(context.Background(), variant, "req-99"); err != nil || found {
					t.Fatalf("PollPrefill(%q) = (%v, %v), want (false, nil)", variant, found, err)
				}
				if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-99"); err != nil {
					t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
				}
			}
			if prefillHits.Load() != wantTotal || abortHits.Load() != wantTotal {
				t.Fatalf("non-matching URLs triggered mounted backend: prefillHits=%d abortHits=%d, want %d", prefillHits.Load(), abortHits.Load(), wantTotal)
			}
			assertNoUnexpectedPaths("non-matching variants")
		})
	}
}
