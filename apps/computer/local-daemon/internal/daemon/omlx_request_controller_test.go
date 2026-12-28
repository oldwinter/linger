package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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
		{name: "ipv6_expanded_with_port_and_v1", raw: "http://[0:0:0:0:0:0:0:1]:8000/v1", want: "http://[::1]:8000"},
		{name: "ipv6_expanded_padded_with_double_slash_V1", raw: "http://[0000:0000:0000:0000:0000:0000:0000:0001]:8000//V1/", want: "http://[::1]:8000"},
		{name: "ipv6_expanded_default_http_port", raw: "http://[0:0:0:0:0:0:0:1]:80/V1/", want: "http://[::1]"},
		{name: "ipv6_expanded_without_port", raw: "http://[0:0:0:0:0:0:0:1]/v1", want: "http://[::1]"},
		{name: "ipv6_expanded_mounted_v1_strips_once", raw: "http://[0:0:0:0:0:0:0:1]:8000/custom/v1/v1", want: "http://[::1]:8000/custom/v1"},
		{name: "ipv4_mapped_ipv6_not_unmapped_to_ipv4", raw: "http://[::ffff:127.0.0.1]:8000/v1", want: "http://[::ffff:127.0.0.1]:8000"},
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

	rootTests := []struct {
		raw  string
		want string
	}{
		{raw: "http://[0:0:0:0:0:0:0:1]:8000", want: "http://[::1]:8000"},
		{raw: "http://[0:0:0:0:0:0:0:1]:8000/custom/v1", want: "http://[::1]:8000/custom/v1"},
		{raw: "http://[0:0:0:0:0:0:0:1]:8000/custom/V1/", want: "http://[::1]:8000/custom/V1"},
		{raw: "http://[::ffff:127.0.0.1]:8000/v1", want: "http://[::ffff:127.0.0.1]:8000/v1"},
	}
	for _, tc := range rootTests {
		if got := normalizeOMLXRoot(tc.raw); got != tc.want {
			t.Fatalf("normalizeOMLXRoot(%q) = %q, want %q", tc.raw, got, tc.want)
		}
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

func TestOMLXRequestControllerSiblingMountPrecedence(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name               string
		parentMount        string
		childMount         string
		parentPublished    []string
		childPublished     []string
		parentRawRoot      string
		childConfigBaseURL string
	}{
		{
			name:        "custom_and_custom_v1",
			parentMount: "/custom",
			childMount:  "/custom/v1",
			parentPublished: []string{
				"/custom/v1",
				"/custom/V1",
				"/custom//v1",
				"/custom///V1/",
			},
			childPublished: []string{
				"/custom/v1/v1",
				"/custom/v1/V1",
				"/custom/v1//v1",
				"/custom/v1///V1/",
			},
			parentRawRoot:      "/custom",
			childConfigBaseURL: "/custom/v1/v1",
		},
		{
			name:        "root_and_v1",
			parentMount: "",
			childMount:  "/v1",
			parentPublished: []string{
				"/v1",
				"/V1",
				"//v1",
				"///V1/",
			},
			childPublished: []string{
				"/v1/v1",
				"/v1/V1",
				"/v1//v1",
				"/v1///V1/",
			},
			parentRawRoot:      "",
			childConfigBaseURL: "/v1/v1",
		},
	} {
		for _, order := range []struct {
			name        string
			parentFirst bool
		}{
			{name: "parent_then_child", parentFirst: true},
			{name: "child_then_parent", parentFirst: false},
		} {
			t.Run(tc.name+"/"+order.name, func(t *testing.T) {
				t.Parallel()

				var parentPrefill, parentAbort atomic.Int32
				var childPrefill, childAbort atomic.Int32
				var unexpectedMu sync.Mutex
				var unexpectedPaths []string

				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch {
					case r.Method == http.MethodGet && r.URL.Path == tc.parentMount+"/admin/api/activity":
						parentPrefill.Add(1)
						w.Header().Set("Content-Type", "application/json")
						_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-parent","processed":111,"total":1000,"speed":800.0,"phase":"prefill"}]}]}}`))
					case r.Method == http.MethodPost && r.URL.Path == tc.parentMount+"/admin/api/models/Qwen3.5-9B/requests/req-parent/abort":
						parentAbort.Add(1)
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte(`{"aborted":true}`))
					case r.Method == http.MethodGet && r.URL.Path == tc.childMount+"/admin/api/activity":
						childPrefill.Add(1)
						w.Header().Set("Content-Type", "application/json")
						_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-child","processed":222,"total":1000,"speed":900.0,"phase":"prefill"}]}]}}`))
					case r.Method == http.MethodPost && r.URL.Path == tc.childMount+"/admin/api/models/Qwen3.5-9B/requests/req-child/abort":
						childAbort.Add(1)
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

				parentBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
					BaseURL: srv.URL + tc.parentMount,
					APIKey:  "admin-secret",
				})
				if err != nil {
					t.Fatalf("NewOMLXBackend(parent): %v", err)
				}
				t.Cleanup(func() { _ = parentBackend.Close(context.Background()) })

				childBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
					BaseURL: srv.URL + tc.childConfigBaseURL,
					APIKey:  "admin-secret",
				})
				if err != nil {
					t.Fatalf("NewOMLXBackend(child): %v", err)
				}
				t.Cleanup(func() { _ = childBackend.Close(context.Background()) })

				backends := []*localmodels.OMLXBackend{parentBackend, childBackend}
				if !order.parentFirst {
					backends = []*localmodels.OMLXBackend{childBackend, parentBackend}
				}
				ctrl := &daemonOMLXRequestController{
					provider: fakeOMLXBackendsLibrary{backends: backends},
				}

				for _, suffix := range tc.parentPublished {
					parentPrefill.Store(0)
					parentAbort.Store(0)
					childPrefill.Store(0)
					childAbort.Store(0)

					variant := srv.URL + suffix
					sample, found, err := ctrl.PollPrefill(context.Background(), variant, "req-parent")
					if err != nil || !found || sample.Processed != 111 {
						t.Fatalf("PollPrefill(%q) = (%+v, %v, %v), want processed=111 on parent", variant, sample, found, err)
					}
					if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-parent"); err != nil {
						t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
					}
					if parentPrefill.Load() != 1 || parentAbort.Load() != 1 || childPrefill.Load() != 0 || childAbort.Load() != 0 {
						t.Fatalf("%q hits: parent=%d/%d child=%d/%d, want 1/1 and 0/0",
							variant, parentPrefill.Load(), parentAbort.Load(), childPrefill.Load(), childAbort.Load())
					}
				}

				for _, suffix := range tc.childPublished {
					parentPrefill.Store(0)
					parentAbort.Store(0)
					childPrefill.Store(0)
					childAbort.Store(0)

					variant := srv.URL + suffix
					sample, found, err := ctrl.PollPrefill(context.Background(), variant, "req-child")
					if err != nil || !found || sample.Processed != 222 {
						t.Fatalf("PollPrefill(%q) = (%+v, %v, %v), want processed=222 on child", variant, sample, found, err)
					}
					if err := ctrl.AbortRequest(context.Background(), variant, "Qwen3.5-9B", "req-child"); err != nil {
						t.Fatalf("AbortRequest(%q) = %v, want nil", variant, err)
					}
					if childPrefill.Load() != 1 || childAbort.Load() != 1 || parentPrefill.Load() != 0 || parentAbort.Load() != 0 {
						t.Fatalf("%q hits: child=%d/%d parent=%d/%d, want 1/1 and 0/0",
							variant, childPrefill.Load(), childAbort.Load(), parentPrefill.Load(), parentAbort.Load())
					}
				}

				// Raw root fallback (Pass 2) routes parent's bare root cleanly to parent.
				parentPrefill.Store(0)
				parentAbort.Store(0)
				childPrefill.Store(0)
				childAbort.Store(0)
				rawParent := srv.URL + tc.parentRawRoot
				sample, found, err := ctrl.PollPrefill(context.Background(), rawParent, "req-parent")
				if err != nil || !found || sample.Processed != 111 {
					t.Fatalf("PollPrefill(%q raw root) = (%+v, %v, %v), want processed=111 on parent", rawParent, sample, found, err)
				}
				if err := ctrl.AbortRequest(context.Background(), rawParent, "Qwen3.5-9B", "req-parent"); err != nil {
					t.Fatalf("AbortRequest(%q raw root) = %v, want nil", rawParent, err)
				}
				if parentPrefill.Load() != 1 || parentAbort.Load() != 1 || childPrefill.Load() != 0 || childAbort.Load() != 0 {
					t.Fatalf("raw root %q hits: parent=%d/%d child=%d/%d, want 1/1 and 0/0",
						rawParent, parentPrefill.Load(), parentAbort.Load(), childPrefill.Load(), childAbort.Load())
				}

				unexpectedMu.Lock()
				gotUnexpected := append([]string(nil), unexpectedPaths...)
				unexpectedMu.Unlock()
				if len(gotUnexpected) > 0 {
					t.Fatalf("unexpected paths hit: %v", gotUnexpected)
				}
			})
		}
	}
}

type jsTrackerStartedEvent struct {
	State     string `json:"state"`
	RequestID string `json:"requestId"`
	Model     string `json:"model"`
	BaseURL   string `json:"baseUrl"`
}

type jsTrackerReplayResult struct {
	Tracker string                  `json:"tracker"`
	Mount   string                  `json:"mount"`
	Started []jsTrackerStartedEvent `json:"started"`
}

// runOMLXJSTrackerReplay executes the real pi-mcp.mjs, pi_omlx_cache_off.mjs,
// and pi_structured_output.mjs trackers against serverURL in Node and returns
// the started status events they emit. When apps/computer/node_modules has not
// been installed (such as Go-only CI runners), an ESM resolve hook stubs only
// the missing @earendil-works/pi-coding-agent bundle while keeping pi-mcp.mjs
// unmodified; when node_modules is present, the real bundle loads normally.
func runOMLXJSTrackerReplay(t *testing.T, nodeBin, scratch, driverName, piMCPPath, cacheOffExt, structuredExt, serverURL string) []jsTrackerReplayResult {
	t.Helper()

	driver := filepath.Join(scratch, driverName)
	script := `
import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const piCodingAgentSuffix =
  "/node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js";
const piCodingAgentStubDataUrl =
  "data:text/javascript," +
  encodeURIComponent([
    "export const DEFAULT_COMPACTION_SETTINGS = {};",
    "export const SettingsManager = { inMemory: () => ({}) };",
    "export const buildSessionProjection = () => ({});",
    "export const calculateContextTokens = () => 0;",
    "export const compact = async () => ({});",
    "export const convertToLlm = (messages) => messages;",
    "export const createBashToolDefinition = () => ({});",
    "export const createMcpExtension = () => () => {};",
    "export const createPowerShellToolDefinition = () => ({});",
    "export const createToolSearchExtension = () => () => {};",
    "export const estimateTokens = () => 0;",
    "export const getPowerShellConfig = () => ({});",
    "export const serializeConversation = () => '';",
  ].join("\n"));

function isMissingPiCodingAgentBundle(specifier) {
  if (typeof specifier !== "string" || !specifier.startsWith("file://")) {
    return false;
  }
  try {
    const parsed = new URL(specifier);
    return (
      parsed.protocol === "file:" &&
      parsed.pathname.endsWith(piCodingAgentSuffix) &&
      !existsSync(fileURLToPath(parsed))
    );
  } catch {
    return false;
  }
}

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isMissingPiCodingAgentBundle(specifier)) {
        return {
          url: piCodingAgentStubDataUrl,
          format: "module",
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
} else if (typeof nodeModule.register === "function") {
  const asyncHookSource = [
    'import { existsSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    "const suffix = " + JSON.stringify(piCodingAgentSuffix) + ";",
    "const stubUrl = " + JSON.stringify(piCodingAgentStubDataUrl) + ";",
    "export async function resolve(specifier, context, nextResolve) {",
    '  if (typeof specifier === "string" && specifier.startsWith("file://")) {',
    "    try {",
    "      const parsed = new URL(specifier);",
    '      if (parsed.protocol === "file:" && parsed.pathname.endsWith(suffix) && !existsSync(fileURLToPath(parsed))) {',
    '        return { url: stubUrl, format: "module", shortCircuit: true };',
    "      }",
    "    } catch {}",
    "  }",
    "  return nextResolve(specifier, context);",
    "}",
  ].join("\n");
  nodeModule.register("data:text/javascript," + encodeURIComponent(asyncHookSource));
}

const [piMcpPath, cacheOffPath, structuredPath, serverUrl] = process.argv.slice(2);
const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(pathToFileURL(piMcpPath).href);
const { default: registerCacheOff } = await import(pathToFileURL(cacheOffPath).href);
const { default: registerStructured } = await import(pathToFileURL(structuredPath).href);

const trackers = [
  { name: "pi-mcp", register: registerOMLXRequestTracking },
  { name: "pi_omlx_cache_off", register: registerCacheOff },
  { name: "pi_structured_output", register: registerStructured },
];
const mounts = [
  { name: "root", baseUrl: serverUrl + "/v1" },
  { name: "custom_v1", baseUrl: serverUrl + "/custom/v1/v1" },
  { name: "custom_V1", baseUrl: serverUrl + "/custom/V1/v1" },
];

const results = [];
for (const tracker of trackers) {
  const hooks = new Map();
  const pi = {
    on(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
    },
  };
  const emit = (name, event, ctx) => {
    for (const fn of hooks.get(name) ?? []) {
      fn(event, ctx);
    }
  };
  tracker.register(pi);
  for (const mount of mounts) {
    const started = [];
    const ctx = {
      model: {
        provider: "localmodels-lib-omlx-qwen35",
        id: "Qwen3.5-9B",
        api: "openai-completions",
        baseUrl: mount.baseUrl,
      },
      ui: {
        setStatus(key, text) {
          if (key === OMLX_REQUEST_STATUS_KEY) {
            const parsed = JSON.parse(text);
            if (parsed.state === "started") {
              started.push(parsed);
            }
          }
        },
      },
    };
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    const resp = await fetch(mount.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await resp.text();
    results.push({ tracker: tracker.name, mount: mount.name, started });
  }
  emit("session_shutdown", {}, {});
}
process.stdout.write(JSON.stringify(results));
`
	if err := os.WriteFile(driver, []byte(script), 0o600); err != nil {
		t.Fatalf("write replay driver (%s): %v", driverName, err)
	}

	cmd := exec.CommandContext(t.Context(), nodeBin, driver, piMCPPath, cacheOffExt, structuredExt, serverURL)
	cmd.Env = append(os.Environ(),
		native.PiOMLXCacheStoreOffEnvKey+"=1",
		native.PiOMLXCacheOffEnvKey+"=1",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if runErr := cmd.Run(); runErr != nil {
		t.Fatalf("node replay driver (%s) failed: %v\nstdout:\n%s\nstderr:\n%s", driverName, runErr, stdout.String(), stderr.String())
	}

	var results []jsTrackerReplayResult
	if err := json.Unmarshal(stdout.Bytes(), &results); err != nil {
		t.Fatalf("decode node replay output (%s): %v\nstdout: %s\nstderr: %s", driverName, err, stdout.String(), stderr.String())
	}
	return results
}

func TestOMLXRequestControllerReplaysJSTrackerStartedEvents(t *testing.T) {
	t.Parallel()

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node required for JS request tracker replay test: %v", err)
	}

	piMCPPath, err := filepath.Abs(filepath.Join("..", "..", "..", "tools", "pi-mcp.mjs"))
	if err != nil {
		t.Fatalf("resolve pi-mcp.mjs path: %v", err)
	}
	if _, statErr := os.Stat(piMCPPath); statErr != nil {
		t.Fatalf("stat pi-mcp.mjs: %v", statErr)
	}

	scratch := t.TempDir()
	cacheOffExt, err := native.WritePiOMLXCacheStoreOffExtension(scratch)
	if err != nil {
		t.Fatalf("WritePiOMLXCacheStoreOffExtension: %v", err)
	}
	structuredExt, err := native.WritePiStructuredOutputExtension(scratch, json.RawMessage(`{"type":"object"}`), 0)
	if err != nil {
		t.Fatalf("WritePiStructuredOutputExtension: %v", err)
	}

	type mountCase struct {
		name           string
		mountPrefix    string
		configBaseURL  string
		publishedPath  string
		requestID      string
		processedValue int64
		prefillHits    atomic.Int32
		abortHits      atomic.Int32
	}
	mounts := []*mountCase{
		{
			name:           "root",
			mountPrefix:    "",
			configBaseURL:  "",
			publishedPath:  "/v1",
			requestID:      "req-replay-root",
			processedValue: 301,
		},
		{
			name:           "custom_v1",
			mountPrefix:    "/custom/v1",
			configBaseURL:  "/custom/v1/v1",
			publishedPath:  "/custom/v1/v1",
			requestID:      "req-replay-lower",
			processedValue: 302,
		},
		{
			name:           "custom_V1",
			mountPrefix:    "/custom/V1",
			configBaseURL:  "/custom/V1",
			publishedPath:  "/custom/V1/v1",
			requestID:      "req-replay-upper",
			processedValue: 303,
		},
	}

	var unexpectedMu sync.Mutex
	var unexpectedPaths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, m := range mounts {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == m.publishedPath+"/chat/completions":
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("X-oMLX-Request-ID", m.requestID)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("data: [DONE]\n\n"))
				return
			case r.Method == http.MethodGet && r.URL.Path == m.mountPrefix+"/admin/api/activity":
				m.prefillHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				payload, _ := json.Marshal(map[string]any{
					"active_models": map[string]any{
						"models": []map[string]any{
							{
								"id": "Qwen3.5-9B",
								"prefilling": []map[string]any{
									{
										"request_id": m.requestID,
										"processed":  m.processedValue,
										"total":      1000,
										"speed":      900.0,
										"phase":      "prefill",
									},
								},
							},
						},
					},
				})
				_, _ = w.Write(payload)
				return
			case r.Method == http.MethodPost && r.URL.Path == m.mountPrefix+"/admin/api/models/Qwen3.5-9B/requests/"+m.requestID+"/abort":
				m.abortHits.Add(1)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"aborted":true}`))
				return
			}
		}
		unexpectedMu.Lock()
		unexpectedPaths = append(unexpectedPaths, r.Method+" "+r.URL.Path)
		unexpectedMu.Unlock()
		http.NotFound(w, r)
	}))
	defer srv.Close()

	backends := make([]*localmodels.OMLXBackend, 0, len(mounts))
	for _, m := range mounts {
		b, bErr := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL: srv.URL + m.configBaseURL,
			APIKey:  "admin-secret",
		})
		if bErr != nil {
			t.Fatalf("NewOMLXBackend(%s): %v", m.name, bErr)
		}
		t.Cleanup(func() { _ = b.Close(context.Background()) })
		backends = append(backends, b)
	}
	ctrl := &daemonOMLXRequestController{
		provider: fakeOMLXBackendsLibrary{backends: backends},
	}

	results := runOMLXJSTrackerReplay(t, nodeBin, scratch, "replay_trackers.mjs", piMCPPath, cacheOffExt, structuredExt, srv.URL)
	if len(results) != 9 {
		t.Fatalf("got %d tracker*mount results, want 9", len(results))
	}

	mountByName := make(map[string]*mountCase, len(mounts))
	for _, m := range mounts {
		mountByName[m.name] = m
	}

	for _, res := range results {
		m := mountByName[res.Mount]
		if m == nil {
			t.Fatalf("unknown mount %q", res.Mount)
		}
		if len(res.Started) != 1 {
			t.Fatalf("%s/%s emitted %d started events, want 1", res.Tracker, res.Mount, len(res.Started))
		}
		ev := res.Started[0]
		wantBaseURL := srv.URL + m.publishedPath
		if ev.BaseURL != wantBaseURL {
			t.Fatalf("%s/%s emitted baseUrl=%q, want %q", res.Tracker, res.Mount, ev.BaseURL, wantBaseURL)
		}
		if ev.RequestID != m.requestID {
			t.Fatalf("%s/%s emitted requestId=%q, want %q", res.Tracker, res.Mount, ev.RequestID, m.requestID)
		}

		for _, other := range mounts {
			other.prefillHits.Store(0)
			other.abortHits.Store(0)
		}

		sample, found, err := ctrl.PollPrefill(context.Background(), ev.BaseURL, ev.RequestID)
		if err != nil || !found || sample.Processed != m.processedValue {
			t.Fatalf("%s/%s replay PollPrefill(%q, %q) = (%+v, %v, %v), want processed=%d",
				res.Tracker, res.Mount, ev.BaseURL, ev.RequestID, sample, found, err, m.processedValue)
		}
		if err := ctrl.AbortRequest(context.Background(), ev.BaseURL, ev.Model, ev.RequestID); err != nil {
			t.Fatalf("%s/%s replay AbortRequest(%q, %q) = %v, want nil",
				res.Tracker, res.Mount, ev.BaseURL, ev.RequestID, err)
		}

		for _, other := range mounts {
			want := int32(0)
			if other.name == m.name {
				want = 1
			}
			if other.prefillHits.Load() != want || other.abortHits.Load() != want {
				t.Fatalf("%s/%s replay hits on %s = %d/%d, want %d/%d",
					res.Tracker, res.Mount, other.name, other.prefillHits.Load(), other.abortHits.Load(), want, want)
			}
		}
	}

	unexpectedMu.Lock()
	gotUnexpected := append([]string(nil), unexpectedPaths...)
	unexpectedMu.Unlock()
	if len(gotUnexpected) > 0 {
		t.Fatalf("unexpected paths hit during JS tracker replay: %v", gotUnexpected)
	}
}

func TestOMLXRequestControllerExpandedIPv6BackendMatchesJSCompactReplay(t *testing.T) {
	t.Parallel()

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node required for expanded IPv6 JS request tracker replay test: %v", err)
	}

	piMCPPath, err := filepath.Abs(filepath.Join("..", "..", "..", "tools", "pi-mcp.mjs"))
	if err != nil {
		t.Fatalf("resolve pi-mcp.mjs path: %v", err)
	}

	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Fatalf("listen tcp6 [::1]:0: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	expandedOrigin := fmt.Sprintf("http://[0:0:0:0:0:0:0:1]:%d", port)
	compactOrigin := fmt.Sprintf("http://[::1]:%d", port)

	scratch := t.TempDir()
	cacheOffExt, err := native.WritePiOMLXCacheStoreOffExtension(scratch)
	if err != nil {
		_ = ln.Close()
		t.Fatalf("WritePiOMLXCacheStoreOffExtension: %v", err)
	}
	structuredExt, err := native.WritePiStructuredOutputExtension(scratch, json.RawMessage(`{"type":"object"}`), 0)
	if err != nil {
		_ = ln.Close()
		t.Fatalf("WritePiStructuredOutputExtension: %v", err)
	}

	type mountCase struct {
		name           string
		mountPrefix    string
		configBaseURL  string
		publishedPath  string
		requestID      string
		processedValue int64
		prefillHits    atomic.Int32
		abortHits      atomic.Int32
	}
	mounts := []*mountCase{
		{
			name:           "root",
			mountPrefix:    "",
			configBaseURL:  "",
			publishedPath:  "/v1",
			requestID:      "req-ipv6-root",
			processedValue: 401,
		},
		{
			name:           "custom_v1",
			mountPrefix:    "/custom/v1",
			configBaseURL:  "/custom/v1/v1",
			publishedPath:  "/custom/v1/v1",
			requestID:      "req-ipv6-lower",
			processedValue: 402,
		},
		{
			name:           "custom_V1",
			mountPrefix:    "/custom/V1",
			configBaseURL:  "/custom/V1",
			publishedPath:  "/custom/V1/v1",
			requestID:      "req-ipv6-upper",
			processedValue: 403,
		},
	}

	var unexpectedMu sync.Mutex
	var unexpectedPaths []string
	srv := &httptest.Server{
		Listener: ln,
		Config: &http.Server{
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for _, m := range mounts {
					switch {
					case r.Method == http.MethodPost && r.URL.Path == m.publishedPath+"/chat/completions":
						w.Header().Set("Content-Type", "text/event-stream")
						w.Header().Set("X-oMLX-Request-ID", m.requestID)
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte("data: [DONE]\n\n"))
						return
					case r.Method == http.MethodGet && r.URL.Path == m.mountPrefix+"/admin/api/activity":
						m.prefillHits.Add(1)
						w.Header().Set("Content-Type", "application/json")
						payload, _ := json.Marshal(map[string]any{
							"active_models": map[string]any{
								"models": []map[string]any{
									{
										"id": "Qwen3.5-9B",
										"prefilling": []map[string]any{
											{
												"request_id": m.requestID,
												"processed":  m.processedValue,
												"total":      1000,
												"speed":      900.0,
												"phase":      "prefill",
											},
										},
									},
								},
							},
						})
						_, _ = w.Write(payload)
						return
					case r.Method == http.MethodPost && r.URL.Path == m.mountPrefix+"/admin/api/models/Qwen3.5-9B/requests/"+m.requestID+"/abort":
						m.abortHits.Add(1)
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte(`{"aborted":true}`))
						return
					}
				}
				unexpectedMu.Lock()
				unexpectedPaths = append(unexpectedPaths, r.Method+" "+r.URL.Path)
				unexpectedMu.Unlock()
				http.NotFound(w, r)
			}),
		},
	}
	srv.Start()
	defer srv.Close()

	backends := make([]*localmodels.OMLXBackend, 0, len(mounts))
	for _, m := range mounts {
		b, bErr := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL: expandedOrigin + m.configBaseURL,
			APIKey:  "admin-secret",
		})
		if bErr != nil {
			t.Fatalf("NewOMLXBackend(%s): %v", m.name, bErr)
		}
		t.Cleanup(func() { _ = b.Close(context.Background()) })
		backends = append(backends, b)
	}
	ctrl := &daemonOMLXRequestController{
		provider: fakeOMLXBackendsLibrary{backends: backends},
	}

	results := runOMLXJSTrackerReplay(t, nodeBin, scratch, "replay_trackers_ipv6.mjs", piMCPPath, cacheOffExt, structuredExt, expandedOrigin)
	if len(results) != 9 {
		t.Fatalf("got %d tracker*mount results, want 9", len(results))
	}

	mountByName := make(map[string]*mountCase, len(mounts))
	for _, m := range mounts {
		mountByName[m.name] = m
	}

	for _, res := range results {
		m := mountByName[res.Mount]
		if m == nil {
			t.Fatalf("unknown mount %q", res.Mount)
		}
		if len(res.Started) != 1 {
			t.Fatalf("%s/%s emitted %d started events, want 1", res.Tracker, res.Mount, len(res.Started))
		}
		ev := res.Started[0]
		wantBaseURL := compactOrigin + m.publishedPath
		if ev.BaseURL != wantBaseURL {
			t.Fatalf("%s/%s emitted baseUrl=%q, want compact IPv6 %q", res.Tracker, res.Mount, ev.BaseURL, wantBaseURL)
		}
		if ev.RequestID != m.requestID {
			t.Fatalf("%s/%s emitted requestId=%q, want %q", res.Tracker, res.Mount, ev.RequestID, m.requestID)
		}

		for _, other := range mounts {
			other.prefillHits.Store(0)
			other.abortHits.Store(0)
		}

		sample, found, err := ctrl.PollPrefill(context.Background(), ev.BaseURL, ev.RequestID)
		if err != nil || !found || sample.Processed != m.processedValue {
			t.Fatalf("%s/%s expanded IPv6 PollPrefill(%q, %q) = (%+v, %v, %v), want processed=%d",
				res.Tracker, res.Mount, ev.BaseURL, ev.RequestID, sample, found, err, m.processedValue)
		}
		if err := ctrl.AbortRequest(context.Background(), ev.BaseURL, ev.Model, ev.RequestID); err != nil {
			t.Fatalf("%s/%s expanded IPv6 AbortRequest(%q, %q) = %v, want nil",
				res.Tracker, res.Mount, ev.BaseURL, ev.RequestID, err)
		}

		for _, other := range mounts {
			want := int32(0)
			if other.name == m.name {
				want = 1
			}
			if other.prefillHits.Load() != want || other.abortHits.Load() != want {
				t.Fatalf("%s/%s expanded IPv6 replay hits on %s = %d/%d, want %d/%d",
					res.Tracker, res.Mount, other.name, other.prefillHits.Load(), other.abortHits.Load(), want, want)
			}
		}
	}

	unexpectedMu.Lock()
	gotUnexpected := append([]string(nil), unexpectedPaths...)
	unexpectedMu.Unlock()
	if len(gotUnexpected) > 0 {
		t.Fatalf("unexpected paths hit during expanded IPv6 JS tracker replay: %v", gotUnexpected)
	}
}
