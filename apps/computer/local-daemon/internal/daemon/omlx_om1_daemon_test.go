package daemon

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type fakeOMLXBackendsLibrary struct {
	backends []*localmodels.OMLXBackend
}

func (f fakeOMLXBackendsLibrary) OMLXBackends() []*localmodels.OMLXBackend {
	return f.backends
}

func TestDaemonOMLXRequestControllerRoutingAndReadOnlyDegradation(t *testing.T) {
	var abortHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/activity":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-42","processed":900,"total":1800,"speed":1100.5,"phase":"prefill"}]}]}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/requests/req-42/abort"):
			abortHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"aborted":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Attached unauthenticated read-only oMLX must NOT receive admin abort calls.
	readOnlyBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	roCtrl := &daemonOMLXRequestController{provider: fakeOMLXBackendsLibrary{backends: []*localmodels.OMLXBackend{readOnlyBackend}}}
	if err := roCtrl.AbortRequest(context.Background(), srv.URL, "Qwen3.5-9B", "req-42"); err != nil {
		t.Fatalf("read-only AbortRequest: %v", err)
	}
	if abortHits.Load() != 0 {
		t.Fatalf("read-only external oMLX must skip admin abort, got %d hits", abortHits.Load())
	}

	// Authenticated/managed backend routes PollPrefill and AbortRequest cleanly.
	managedBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{BaseURL: srv.URL, APIKey: "admin-key"})
	if err != nil {
		t.Fatal(err)
	}
	ctrl := &daemonOMLXRequestController{provider: fakeOMLXBackendsLibrary{backends: []*localmodels.OMLXBackend{managedBackend}}}
	sample, found, err := ctrl.PollPrefill(context.Background(), srv.URL+"/v1", "req-42")
	if err != nil || !found || sample.Processed != 900 || sample.Total != 1800 {
		t.Fatalf("PollPrefill = (%+v, %v, %v), want processed=900 total=1800", sample, found, err)
	}
	if err := ctrl.AbortRequest(context.Background(), srv.URL+"/v1", "Qwen3.5-9B", "req-42"); err != nil {
		t.Fatalf("AbortRequest: %v", err)
	}
	if abortHits.Load() != 1 {
		t.Fatalf("abortHits = %d, want 1", abortHits.Load())
	}

	// Unmatched/non-loopback URL is silently ignored.
	if _, found, err := ctrl.PollPrefill(context.Background(), "http://192.168.1.99:8000", "req-42"); err != nil || found {
		t.Fatalf("unmatched URL PollPrefill = (%v, %v), want (false, nil)", found, err)
	}

	// Older oMLX returning 404 on /admin/api/activity maps to ErrOMLXAdminUnsupported.
	oldSrv := httptest.NewServer(http.NotFoundHandler())
	defer oldSrv.Close()
	oldBackend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{BaseURL: oldSrv.URL, APIKey: "k"})
	if err != nil {
		t.Fatal(err)
	}
	oldCtrl := &daemonOMLXRequestController{provider: fakeOMLXBackendsLibrary{backends: []*localmodels.OMLXBackend{oldBackend}}}
	if _, _, err := oldCtrl.PollPrefill(context.Background(), oldSrv.URL, "req-42"); !errors.Is(err, native.ErrOMLXAdminUnsupported) {
		t.Fatalf("404 activity err = %v, want ErrOMLXAdminUnsupported", err)
	}
}

func TestModelInvokeRequestIsEphemeralChatClassification(t *testing.T) {
	tests := []struct {
		name string
		req  modelInvokeRequest
		want bool
	}{
		{
			name: "ordinary_streaming_text_without_explicit_marker_preserves_cache",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				StreamDeltas: true,
			},
			want: false,
		},
		{
			name: "explicit_ephemeral_flag",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				Instructions: "custom",
				Ephemeral:    true,
			},
			want: true,
		},
		{
			name: "explicit_incognito_flag",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				StreamDeltas: true,
				Incognito:    true,
			},
			want: true,
		},
		{
			name: "explicit_pure_probe_flag",
			req: modelInvokeRequest{
				Mode:      provider.ModelInvokeText,
				PureProbe: true,
			},
			want: true,
		},
		{
			name: "explicit_omlx_cache_off_flag",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				OMLXCacheOff: true,
			},
			want: true,
		},
		{
			name: "auxiliary_structured_call_uses_store_off_only",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeStructured,
				StreamDeltas: false,
				Instructions: "summarize",
			},
			want: false,
		},
		{
			name: "auxiliary_non_streaming_text_uses_store_off_only",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				StreamDeltas: false,
				Instructions: "title",
			},
			want: false,
		},
		{
			name: "voice_live_stateful_streaming_session_keeps_cache",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				StreamDeltas: true,
				SessionKey:   "voice-live-1",
				Instructions: "voice persona",
			},
			want: false,
		},
		{
			name: "warmup_call_keeps_cache_even_if_flags_set",
			req: modelInvokeRequest{
				Mode:         provider.ModelInvokeText,
				StreamDeltas: true,
				Warmup:       true,
				Ephemeral:    true,
			},
			want: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.req.isEphemeralChat(); got != tc.want {
				t.Fatalf("isEphemeralChat() = %v, want %v", got, tc.want)
			}
		})
	}
}
