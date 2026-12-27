package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXActivityDecodePrefillEntriesAndSanitization(t *testing.T) {
	raw := `{
		"active_models": {
			"models": [
				{
					"id": "mlx-community/Qwen3.5-9B-oQ4e",
					"active_requests": 6,
					"prefilling": [
						{"request_id": "req-good-1", "processed": 1200, "total": 4000, "speed": 980.5, "phase": "prefill", "elapsed_seconds": 1.2},
						{"request_id": "req-clamp-2", "processed": 5500, "total": 4000, "speed": -15.0, "phase": "PREFILL"},
						{"request_id": "", "processed": 100, "total": 1000, "speed": 500},
						{"request_id": "../evil", "processed": 100, "total": 1000, "speed": 500},
						{"request_id": "req-zero-total", "processed": 100, "total": 0, "speed": 500},
						{"request_id": "req-neg-total", "processed": 100, "total": -50, "speed": 500},
						{"request_id": "req-neg-proc", "processed": -10, "total": 1000, "speed": 500},
						{"elapsed_seconds": 0.9, "last_activity_age_seconds": 0.2}
					]
				}
			],
			"total_active_requests": 8
		}
	}`

	now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
	act, err := decodeOMLXActivity([]byte(raw), now)
	if err != nil {
		t.Fatalf("decodeOMLXActivity: %v", err)
	}
	if len(act.PrefillEntries) != 2 {
		t.Fatalf("PrefillEntries len = %d, want 2: %+v", len(act.PrefillEntries), act.PrefillEntries)
	}

	e1, ok := act.FindPrefill("req-good-1")
	if !ok {
		t.Fatal("expected FindPrefill(req-good-1) == true")
	}
	if e1.ModelID != "mlx-community/Qwen3.5-9B-oQ4e" || e1.Processed != 1200 || e1.Total != 4000 || e1.Speed != 980.5 || e1.Phase != "prefill" {
		t.Fatalf("unexpected entry 1: %+v", e1)
	}

	e2, ok := act.FindPrefill("req-clamp-2")
	if !ok {
		t.Fatal("expected FindPrefill(req-clamp-2) == true")
	}
	if e2.Processed != 4000 || e2.Total != 4000 || e2.Speed != 0 || e2.Phase != "prefill" {
		t.Fatalf("unexpected clamped entry 2: %+v", e2)
	}

	for _, rejected := range []string{"", "../evil", "req-zero-total", "req-neg-total", "req-neg-proc"} {
		if _, found := act.FindPrefill(rejected); found {
			t.Fatalf("expected invalid prefill entry %q to be rejected", rejected)
		}
	}

	// Sanitizer directly rejects NaN / Inf / oversized values as well.
	nan := mustFloatNaN()
	inf := mustFloatInf()
	neg := -1.0
	huge := float64(maxOMLXActivityTokenCount) * 4
	validTotal := 1000.0
	validProc := 200.0
	for name, item := range map[string]omlxActivityInFlightItem{
		"nan_total":  {RequestID: "r1", Processed: &validProc, Total: &nan},
		"inf_total":  {RequestID: "r2", Processed: &validProc, Total: &inf},
		"nan_proc":   {RequestID: "r3", Processed: &nan, Total: &validTotal},
		"inf_proc":   {RequestID: "r4", Processed: &inf, Total: &validTotal},
		"neg_proc":   {RequestID: "r5", Processed: &neg, Total: &validTotal},
		"huge_total": {RequestID: "r6", Processed: &validProc, Total: &huge},
	} {
		if _, ok := sanitizeOMLXPrefillEntry("m1", item); ok {
			t.Fatalf("case %s should have been rejected", name)
		}
	}
	// NaN/Inf speed is sanitized to 0 while keeping valid tokens.
	if entry, ok := sanitizeOMLXPrefillEntry("m1", omlxActivityInFlightItem{
		RequestID: "r-ok-speed",
		Processed: &validProc,
		Total:     &validTotal,
		Speed:     &nan,
	}); !ok || entry.Speed != 0 {
		t.Fatalf("expected NaN speed sanitized to 0, got ok=%v entry=%+v", ok, entry)
	}
}

func mustFloatNaN() float64 {
	var z float64
	return z / z
}

func mustFloatInf() float64 {
	var z float64
	return 1.0 / z
}

func TestOMLXAbortRequestSuccessAuthEscapingAndDetachedCtx(t *testing.T) {
	const secretKey = "omlx-abort-secret-key"
	var (
		mu          sync.Mutex
		gotMethod   string
		gotRawURI   string
		gotAuth     string
		gotCacheHdr string
		unloadHits  atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/unload") {
			unloadHits.Add(1)
		}
		mu.Lock()
		gotMethod = r.Method
		gotRawURI = r.RequestURI
		gotAuth = r.Header.Get("Authorization")
		gotCacheHdr = r.Header.Get(OMLXCacheStoreHeader)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"aborted":true}`))
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL: srv.URL,
		APIKey:  secretKey,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	// Simulate an already-cancelled caller context (Stop button clicked).
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := backend.AbortRequest(cancelledCtx, "Qwen3.5-9B-oQ4e[4bit]", "chatcmpl-req_123:45"); err != nil {
		t.Fatalf("AbortRequest on cancelled parent ctx: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotMethod != http.MethodPost {
		t.Fatalf("method = %q, want POST", gotMethod)
	}
	wantURI := "/admin/api/models/Qwen3.5-9B-oQ4e%5B4bit%5D/requests/chatcmpl-req_123:45/abort"
	if gotRawURI != wantURI {
		t.Fatalf("RequestURI = %q, want %q", gotRawURI, wantURI)
	}
	if gotAuth != "Bearer "+secretKey {
		t.Fatalf("Authorization = %q, want Bearer %s", gotAuth, secretKey)
	}
	if gotCacheHdr != OMLXCacheStoreOff {
		t.Fatalf("%s = %q, want %q", OMLXCacheStoreHeader, gotCacheHdr, OMLXCacheStoreOff)
	}
	if unloadHits.Load() != 0 {
		t.Fatalf("AbortRequest must never unload models, got %d unload calls", unloadHits.Load())
	}
}

func TestOMLXAbortRequestSecurityAndGracefulDegradation(t *testing.T) {
	// 1. Non-loopback URLs must be rejected before any HTTP call or token leak.
	for _, badURL := range []string{
		"http://192.168.1.10:8000",
		"https://127.0.0.1:8000",
		"http://example.com:8000",
		"http://user:pass@127.0.0.1:8000",
	} {
		if err := AbortOMLXRequest(context.Background(), nil, badURL, "secret", "qwen", "req-1"); err == nil {
			t.Fatalf("expected non-loopback abort rejection for %q", badURL)
		}
	}

	// 2. Path traversal and malformed segments must be rejected without sending HTTP.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	for _, bad := range []struct {
		served string
		reqID  string
	}{
		{"", "req-1"},
		{".", "req-1"},
		{"..", "req-1"},
		{"../", "req-1"},
		{"../other", "req-1"},
		{"a/b", "req-1"},
		{"mlx-community/Qwen3.5-9B", "req-1"},
		{"/", "req-1"},
		{"%", "req-1"},
		{"a%2Fb", "req-1"},
		{"a%2fb", "req-1"},
		{"model..v2", "req-1"},
		{"model?x=1", "req-1"},
		{"model#frag", "req-1"},
		{"model\\bad", "req-1"},
		{"model with space", "req-1"},
		{" leading", "req-1"},
		{"trailing ", "req-1"},
		{"model\tname", "req-1"},
		{"model\nline", "req-1"},
		{"model\x00null", "req-1"},
		{"model\x7fdel", "req-1"},
		{"qwen", ""},
		{"qwen", "../unload"},
		{"qwen", "req/1"},
		{"qwen", "req%2f1"},
		{"qwen", "req?a=1"},
		{"qwen", "req with space"},
		{"qwen", " req-lead"},
		{"qwen", strings.Repeat("a", 257)},
	} {
		if err := AbortOMLXRequest(context.Background(), srv.Client(), srv.URL, "secret", bad.served, bad.reqID); err == nil {
			t.Fatalf("expected validation error for served=%q reqID=%q", bad.served, bad.reqID)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("malformed abort inputs must send 0 HTTP requests, sent %d", hits.Load())
	}

	// 3. Older oMLX returning 400/401/403/404/405/501 degrades silently (nil error).
	for _, status := range []int{
		http.StatusBadRequest,
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusMethodNotAllowed,
		http.StatusNotImplemented,
	} {
		code := status
		olderSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "unsupported", code)
		}))
		err := AbortOMLXRequest(context.Background(), olderSrv.Client(), olderSrv.URL, "k", "qwen", "req-old")
		olderSrv.Close()
		if err != nil {
			t.Fatalf("status %d should degrade silently, got err=%v", code, err)
		}
	}

	// 4. Connection error degrades silently (nil error).
	closedSrv := httptest.NewServer(http.NewServeMux())
	closedURL := closedSrv.URL
	closedSrv.Close()
	if err := AbortOMLXRequest(context.Background(), nil, closedURL, "k", "qwen", "req-down"); err != nil {
		t.Fatalf("connection error should degrade silently, got err=%v", err)
	}
}

func TestEnsureQwen35A8PrefillHardwareANEMutualExclusionAndSixFamilies(t *testing.T) {
	t.Run("apple_silicon_generation_parser", func(t *testing.T) {
		for _, tc := range []struct {
			brand   string
			wantGen int
			wantM5  bool
		}{
			{"Apple M1", 1, false},
			{"Apple M1 Pro", 1, false},
			{"Apple M2 Max", 2, false},
			{"Apple M3 Ultra", 3, false},
			{"Apple M4", 4, false},
			{"Apple M4 Pro", 4, false},
			{"Apple M4 Max", 4, false},
			{"Apple M5", 5, true},
			{"Apple M5 Pro", 5, true},
			{"Apple M5 Max", 5, true},
			{"Apple M5 Ultra", 5, true},
			{"Apple M6", 6, true},
			{"Apple M10", 10, true},
			{"Intel(R) Core(TM) i9-9980HK", 0, false},
			{"Apple A18 Pro", 0, false},
			{"Qualcomm M5", 0, false},
			{"", 0, false},
		} {
			gen, ok := ParseAppleSiliconGeneration(tc.brand)
			if tc.wantGen == 0 && ok {
				t.Fatalf("ParseAppleSiliconGeneration(%q) = (%d, true), want (0, false)", tc.brand, gen)
			}
			if tc.wantGen > 0 && (!ok || gen != tc.wantGen) {
				t.Fatalf("ParseAppleSiliconGeneration(%q) = (%d, %v), want (%d, true)", tc.brand, gen, ok, tc.wantGen)
			}
			if got := IsAppleSiliconM5OrNewer(tc.brand); got != tc.wantM5 {
				t.Fatalf("IsAppleSiliconM5OrNewer(%q) = %v, want %v", tc.brand, got, tc.wantM5)
			}
		}
	})

	type serverState struct {
		statusPayload   map[string]any
		settingsPayload map[string]any
		putHits         atomic.Int32
	}
	newMockBackend := func(t *testing.T, st *serverState) (*OMLXBackend, func()) {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/api/status":
				if st.statusPayload == nil {
					http.NotFound(w, r)
					return
				}
				_ = json.NewEncoder(w).Encode(st.statusPayload)
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
				if st.settingsPayload == nil {
					http.NotFound(w, r)
					return
				}
				_ = json.NewEncoder(w).Encode(st.settingsPayload)
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				var patch map[string]any
				_ = json.NewDecoder(r.Body).Decode(&patch)
				if patch["a8_prefill_enabled"] == true {
					st.putHits.Add(1)
				}
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "k"})
		if err != nil {
			srv.Close()
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		return backend, srv.Close
	}

	// M1, M2, M3, M4 MUST NOT enable a8_prefill_enabled even with generic custom_kernels.
	for _, brand := range []string{"Apple M1", "Apple M2 Pro", "Apple M3 Max", "Apple M4", "Apple M4 Max"} {
		t.Run("blocks_"+strings.ReplaceAll(brand, " ", "_"), func(t *testing.T) {
			st := &serverState{
				statusPayload: map[string]any{
					"version": "0.8.8",
					"custom_kernels": map[string]any{
						"k1": map[string]any{"available": true},
						"k2": map[string]any{"available": true},
					},
					"ane_prefill": map[string]any{"patch_available": true},
				},
			}
			backend, cleanup := newMockBackend(t, st)
			defer cleanup()
			if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", brand); err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if st.putHits.Load() != 0 {
				t.Fatalf("%s must NOT enable a8_prefill_enabled, got %d PUTs", brand, st.putHits.Load())
			}
		})
	}

	// M5 and M6 enable when ANE prefill is off.
	for _, brand := range []string{"Apple M5", "Apple M5 Max", "Apple M6 Pro"} {
		t.Run("enables_"+strings.ReplaceAll(brand, " ", "_"), func(t *testing.T) {
			st := &serverState{
				statusPayload:   map[string]any{"version": "0.8.9"},
				settingsPayload: map[string]any{"qwen35_ane_prefill_enabled": false},
			}
			backend, cleanup := newMockBackend(t, st)
			defer cleanup()
			if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", brand); err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if st.putHits.Load() != 1 {
				t.Fatalf("%s expected 1 a8_prefill_enabled PUT, got %d", brand, st.putHits.Load())
			}
		})
	}

	// M5 with qwen35_ane_prefill_enabled: true (via GET settings, /api/status, or local ConfigureModelSettings) MUST NOT enable.
	t.Run("m5_blocks_when_model_settings_ane_enabled", func(t *testing.T) {
		st := &serverState{
			statusPayload:   map[string]any{"version": "0.8.9"},
			settingsPayload: map[string]any{"qwen35_ane_prefill_enabled": true},
		}
		backend, cleanup := newMockBackend(t, st)
		defer cleanup()
		if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M5"); err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if st.putHits.Load() != 0 {
			t.Fatalf("M5 with qwen35_ane_prefill_enabled=true must NOT enable A8, got %d PUTs", st.putHits.Load())
		}
	})

	t.Run("m5_blocks_when_status_ane_enabled", func(t *testing.T) {
		st := &serverState{
			statusPayload: map[string]any{
				"version":     "0.8.9",
				"ane_prefill": map[string]any{"patch_available": true, "enabled": true},
			},
		}
		backend, cleanup := newMockBackend(t, st)
		defer cleanup()
		if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M5"); err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if st.putHits.Load() != 0 {
			t.Fatalf("M5 with status ane_prefill.enabled=true must NOT enable A8, got %d PUTs", st.putHits.Load())
		}
	})

	t.Run("m5_blocks_when_local_ane_configured", func(t *testing.T) {
		st := &serverState{
			statusPayload:   map[string]any{"version": "0.8.9"},
			settingsPayload: map[string]any{"qwen35_ane_prefill_enabled": false},
		}
		backend, cleanup := newMockBackend(t, st)
		defer cleanup()
		if err := backend.ConfigureModelSettings(context.Background(), "Qwen3.5-9B-MLX-4bit", map[string]any{"qwen35_ane_prefill_enabled": true}); err != nil {
			t.Fatalf("ConfigureModelSettings: %v", err)
		}
		if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M5"); err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if st.putHits.Load() != 0 {
			t.Fatalf("M5 with locally configured ANE must NOT enable A8, got %d PUTs", st.putHits.Load())
		}
	})

	// P1-2: Fail CLOSED when FetchModelSettings fails (500, 404, invalid JSON, timeout).
	t.Run("m5_fails_closed_when_fetch_settings_fails", func(t *testing.T) {
		for _, mode := range []string{"http_500", "http_404", "invalid_json", "timeout"} {
			t.Run(mode, func(t *testing.T) {
				var putHits atomic.Int32
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/api/status":
						_, _ = w.Write([]byte(`{"version":"0.8.9"}`))
					case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
						switch mode {
						case "http_500":
							http.Error(w, `{"detail":"internal error"}`, http.StatusInternalServerError)
						case "http_404":
							http.NotFound(w, r)
						case "invalid_json":
							_, _ = w.Write([]byte(`not-valid-json`))
						case "timeout":
							select {
							case <-r.Context().Done():
							case <-time.After(300 * time.Millisecond):
							}
						}
					case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
						putHits.Add(1)
						_, _ = w.Write([]byte(`{"status":"ok"}`))
					default:
						http.NotFound(w, r)
					}
				}))
				defer srv.Close()

				backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "k"})
				if err != nil {
					t.Fatalf("NewOMLXBackend: %v", err)
				}
				ctx := context.Background()
				var cancel context.CancelFunc
				if mode == "timeout" {
					ctx, cancel = context.WithTimeout(ctx, 40*time.Millisecond)
					defer cancel()
				}
				err = backend.ensureA8PrefillForHost(ctx, "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M5 Max")
				if mode == "http_404" && err != nil {
					t.Fatalf("404 settings should degrade without error while failing closed, got %v", err)
				}
				if mode != "http_404" && err == nil {
					t.Fatalf("mode %s expected non-nil FetchModelSettings error", mode)
				}
				if putHits.Load() != 0 {
					t.Fatalf("mode %s MUST fail closed and never invoke ConfigureModelSettings, got %d PUTs", mode, putHits.Load())
				}
			})
		}
	})

	// Explicit /api/status INT8/NAX capability flag enables A8 even if brand string is unknown/M4.
	for name, payload := range map[string]map[string]any{
		"top_level_nax_supported": {"nax_supported": true},
		"nested_hardware_int8":    {"hardware": map[string]any{"int8_nax_supported": true}},
		"custom_kernel_a8":        {"custom_kernels": map[string]any{"a8_prefill": map[string]any{"available": true}}},
	} {
		t.Run("api_status_flag_"+name, func(t *testing.T) {
			st := &serverState{
				statusPayload:   payload,
				settingsPayload: map[string]any{"qwen35_ane_prefill_enabled": false},
			}
			backend, cleanup := newMockBackend(t, st)
			defer cleanup()
			if err := backend.ensureA8PrefillForHost(context.Background(), "Qwen3.5-9B-MLX-4bit", "qwen3_5", "darwin", "arm64", "Apple M4"); err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if st.putHits.Load() != 1 {
				t.Fatalf("expected 1 A8 PUT when /api/status advertises %s, got %d", name, st.putHits.Load())
			}
		})
	}

	// All 6 eligible families enable on M5 (tested via modelID and configModelType),
	// while unrelated families stay untouched.
	eligibleCases := []struct {
		name      string
		modelID   string
		modelType string
	}{
		{"qwen3_5_id", "Qwen3.5-9B-MLX-4bit", ""},
		{"qwen3_5_type", "custom-model", "qwen3_5"},
		{"qwen3_6_id", "Qwen3.6-35B-A3B-oQ3e", ""},
		{"qwen3_6_type", "custom-model", "qwen3_6"},
		{"qwen3_8_id", "Qwen3.8-14B-MLX-4bit", ""},
		{"qwen3_8_type", "custom-model", "qwen3_8"},
		{"deepseek_v41_id", "DeepSeek-V4.1-MLX-4bit", ""},
		{"deepseek_v41_type", "custom-model", "deepseek_v41"},
		{"minimax_m3_id", "MiniMax-M3-4bit", ""},
		{"minimax_m3_type", "custom-model", "minimax_m3"},
		{"muse_glimmer_id", "Muse-Glimmer-8B-MLX", ""},
		{"muse_glimmer_type", "custom-model", "muse_glimmer"},
	}
	for _, tc := range eligibleCases {
		t.Run("eligible_"+tc.name, func(t *testing.T) {
			if !IsOMLXA8PrefillEligibleModel(tc.modelID, tc.modelType) {
				t.Fatalf("IsOMLXA8PrefillEligibleModel(%q, %q) = false, want true", tc.modelID, tc.modelType)
			}
			st := &serverState{
				statusPayload:   map[string]any{"version": "0.8.9"},
				settingsPayload: map[string]any{"qwen35_ane_prefill_enabled": false},
			}
			backend, cleanup := newMockBackend(t, st)
			defer cleanup()
			if err := backend.ensureA8PrefillForHost(context.Background(), tc.modelID, tc.modelType, "darwin", "arm64", "Apple M5"); err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if st.putHits.Load() != 1 {
				t.Fatalf("family %s expected 1 A8 PUT on M5, got %d", tc.name, st.putHits.Load())
			}
		})
	}

	for _, tc := range []struct {
		modelID   string
		modelType string
	}{
		{"Gemma-4-26B-A4B-it-4bit", "gemma4"},
		{"Llama-3.3-70B-Instruct", "llama"},
		{"Qwen2.5-7B-Instruct", "qwen2"},
		{"DeepSeek-V3-4bit", "deepseek_v3"},
		{"MiniMax-M2-4bit", "minimax_m2"},
	} {
		if IsOMLXA8PrefillEligibleModel(tc.modelID, tc.modelType) {
			t.Fatalf("IsOMLXA8PrefillEligibleModel(%q, %q) = true, want false", tc.modelID, tc.modelType)
		}
	}
}

func TestOMLXCacheOffHeadersAndProbes(t *testing.T) {
	if OMLXCacheHeader != "X-oMLX-Cache" || OMLXCacheOff != "off" {
		t.Fatalf("unexpected cache constants: %q=%q", OMLXCacheHeader, OMLXCacheOff)
	}
	h := make(http.Header)
	ApplyOMLXCacheOffHeader(h)
	if got := h.Get(OMLXCacheHeader); got != OMLXCacheOff {
		t.Fatalf("header %s = %q, want %q", OMLXCacheHeader, got, OMLXCacheOff)
	}
	if got := h.Get(OMLXCacheStoreHeader); got != "" {
		t.Fatalf("ApplyOMLXCacheOffHeader must not implicitly set %s, got %q", OMLXCacheStoreHeader, got)
	}
	orig := map[string]string{"X-Other": "1"}
	copied := WithOMLXCacheOff(orig)
	if copied[OMLXCacheHeader] != OMLXCacheOff || copied["X-Other"] != "1" {
		t.Fatalf("WithOMLXCacheOff = %+v", copied)
	}
	if _, mutated := orig[OMLXCacheHeader]; mutated {
		t.Fatalf("orig map was mutated: %+v", orig)
	}

	// MicroProbe sends X-oMLX-Cache: off (and X-oMLX-Cache-Store: off);
	// WarmupPrefix sends NEITHER.
	var (
		mu      sync.Mutex
		headers []http.Header
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		headers = append(headers, r.Header.Clone())
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"."}}]}`))
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "k"})
	if err != nil {
		t.Fatal(err)
	}
	if err := backend.MicroProbe(context.Background(), "Qwen3.5-9B"); err != nil {
		t.Fatalf("MicroProbe: %v", err)
	}
	if err := backend.WarmupPrefix(context.Background(), "Qwen3.5-9B", "You are helpful."); err != nil {
		t.Fatalf("WarmupPrefix: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(headers) != 2 {
		t.Fatalf("expected 2 requests, got %d", len(headers))
	}
	if headers[0].Get(OMLXCacheHeader) != OMLXCacheOff || headers[0].Get(OMLXCacheStoreHeader) != OMLXCacheStoreOff {
		t.Fatalf("MicroProbe headers = (%q, %q), want (off, off)", headers[0].Get(OMLXCacheHeader), headers[0].Get(OMLXCacheStoreHeader))
	}
	if headers[1].Get(OMLXCacheHeader) != "" || headers[1].Get(OMLXCacheStoreHeader) != "" {
		t.Fatalf("WarmupPrefix must not disable cache, got (%q, %q)", headers[1].Get(OMLXCacheHeader), headers[1].Get(OMLXCacheStoreHeader))
	}
}
