package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXTelemetryRejectsNonLoopback(t *testing.T) {
	t.Parallel()
	if _, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: "http://192.168.1.50:8000"}); err == nil {
		t.Fatal("expected error for non-loopback telemetry URL")
	}
	if _, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: "https://127.0.0.1:8000"}); err == nil {
		t.Fatal("expected error for non-http scheme")
	}
}

func TestOMLXTelemetryStatsAndRedaction(t *testing.T) {
	t.Parallel()
	const secretKey = "sk-super-secret-omlx-key-999"
	const rawLeakMarker = "RAW_ADMIN_SECRET_DO_NOT_LEAK"

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(OMLXCacheStoreHeader) != OMLXCacheStoreOff {
			t.Errorf("missing %s: off on %s", OMLXCacheStoreHeader, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer "+secretKey {
			http.Error(w, "unauthorized "+rawLeakMarker, http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/admin/api/stats":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"cache_efficiency": 88.5,
				"avg_prefill_tps": 942.4,
				"avg_generation_tps": 54.2,
				"preflight_rejections": 2,
				"loaded_models": 3,
				"native_kernel_status": {"enabled": true},
				"api_key": "` + secretKey + `",
				"internal_debug_dump": "` + rawLeakMarker + `"
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL: server.URL,
		APIKey:  secretKey,
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}

	stats, err := client.FetchStats(context.Background())
	if err != nil {
		t.Fatalf("FetchStats: %v", err)
	}
	if stats.CacheEfficiency < 0.88 || stats.CacheEfficiency > 0.89 {
		t.Fatalf("CacheEfficiency = %v, want ~0.885", stats.CacheEfficiency)
	}
	if stats.AvgPrefillTPS != 942.4 || stats.AvgGenerationTPS != 54.2 {
		t.Fatalf("unexpected TPS: %+v", stats)
	}
	if stats.PreflightRejections != 2 || stats.LoadedModelCount != 3 {
		t.Fatalf("unexpected counters: %+v", stats)
	}
	if stats.NativeKernelActive == nil || !*stats.NativeKernelActive {
		t.Fatalf("NativeKernelActive = %v, want true", stats.NativeKernelActive)
	}

	encoded, err := json.Marshal(stats)
	if err != nil {
		t.Fatalf("marshal stats: %v", err)
	}
	if strings.Contains(string(encoded), secretKey) || strings.Contains(string(encoded), rawLeakMarker) {
		t.Fatalf("sanitized stats leaked raw admin data or secret: %s", encoded)
	}

	// Verify HTTP errors never echo raw admin response body or secret tokens.
	badClient, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL: server.URL,
		APIKey:  "wrong-key",
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient badClient: %v", err)
	}
	_, err = badClient.FetchStats(context.Background())
	if err == nil {
		t.Fatal("expected HTTP 401 error")
	}
	if strings.Contains(err.Error(), rawLeakMarker) || strings.Contains(err.Error(), secretKey) || strings.Contains(err.Error(), "wrong-key") {
		t.Fatalf("error leaked raw admin body or credentials: %v", err)
	}
}

func TestOMLXSecondaryActivityStallDetection(t *testing.T) {
	t.Parallel()
	var generatedTokens atomic.Uint64
	var activeCount atomic.Int32
	activeCount.Store(1)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			// Simulate the /health false-green blind spot: always 200 OK.
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			w.Header().Set("Content-Type", "application/json")
			active := activeCount.Load()
			tokens := generatedTokens.Load()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"waiting":                0,
				"prefilling":             0,
				"generating":             active,
				"active_requests":        active,
				"completed_requests":     10,
				"total_generated_tokens": tokens,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL:      server.URL,
		StallTimeout: 30 * time.Second,
		Now:          func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}

	// Poll 1: active request starts, not stalled yet.
	a1 := client.AssessHealth(context.Background())
	if !a1.Healthy || !a1.HealthEndpointOK || !a1.ActivityChecked || a1.Stalled {
		t.Fatalf("poll 1 unexpected assessment: %+v", a1)
	}

	// Poll 2 (+15s): tokens advance -> progress watermark resets, still healthy.
	now = now.Add(15 * time.Second)
	generatedTokens.Store(42)
	a2 := client.AssessHealth(context.Background())
	if !a2.Healthy || a2.Stalled {
		t.Fatalf("poll 2 with token progress should stay healthy: %+v", a2)
	}

	// Poll 3 (+31s without token progress): /health is still 200, but secondary
	// stall detector catches the wedged decode loop!
	now = now.Add(31 * time.Second)
	a3 := client.AssessHealth(context.Background())
	if a3.Healthy || !a3.HealthEndpointOK || !a3.Stalled || a3.Reason != OMLXHealthReasonActivityStalled {
		t.Fatalf("poll 3 should detect stall despite /health 200: %+v", a3)
	}

	// Poll 4: queue drains -> recovers cleanly.
	activeCount.Store(0)
	now = now.Add(5 * time.Second)
	a4 := client.AssessHealth(context.Background())
	if !a4.Healthy || a4.Stalled || a4.Reason != OMLXHealthReasonOK {
		t.Fatalf("poll 4 should recover once idle: %+v", a4)
	}
}

func TestOMLXHealthGracefullyAllowsMissingAdminActivityEndpoint(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: server.URL})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}
	assessment := client.AssessHealth(context.Background())
	if !assessment.Healthy || !assessment.HealthEndpointOK || assessment.ActivityChecked {
		t.Fatalf("unexpected assessment when admin activity returns 404: %+v", assessment)
	}
}

func TestOMLXTelemetryRejectsNullAndOversizedResponses(t *testing.T) {
	t.Parallel()
	if _, err := decodeOMLXStats([]byte("null"), time.Now().UTC()); err == nil {
		t.Fatal("expected decodeOMLXStats to reject null JSON")
	}
	if _, err := decodeOMLXActivity([]byte("null"), time.Now().UTC()); err == nil {
		t.Fatal("expected decodeOMLXActivity to reject null JSON")
	}
	if _, err := decodeOMLXActivity([]byte("[]"), time.Now().UTC()); err == nil {
		t.Fatal("expected decodeOMLXActivity to reject JSON array")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(make([]byte, maxOMLXAdminResponseBytes+32))
	}))
	defer srv.Close()

	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL:    srv.URL,
		HTTPClient: &http.Client{}, // unbounded caller timeout must be clamped
		Timeout:    500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}
	if client.client.Timeout != 500*time.Millisecond {
		t.Fatalf("wrapped client Timeout = %v, want 500ms", client.client.Timeout)
	}
	if _, err := client.FetchStats(context.Background()); err == nil {
		t.Fatal("expected oversized admin stats response to fail")
	}
}

func TestOMLXTelemetryNestedV085ActivityAndAPIStatusEnrichment(t *testing.T) {
	t.Parallel()
	nestedHealthy := `{
		"active_models": {
			"models": [
				{
					"id": "Qwen3.5-9B-MLX-4bit",
					"active_requests": 2,
					"waiting_requests": 1,
					"prefilling": [{"elapsed_seconds": 1.2, "last_activity_age_seconds": 0.1}],
					"generating": [{"elapsed_seconds": 120.0, "generated_tokens": 640, "last_activity_age_seconds": 0.4}],
					"waiting": [{"elapsed_seconds": 0.8, "last_activity_age_seconds": 0.8}]
				}
			],
			"total_active_requests": 3,
			"total_waiting_requests": 1,
			"memory_pressure": {
				"current_bytes": 7100000000,
				"soft_bytes": 14495514624,
				"hard_bytes": 15569256448,
				"pressure_level": "normal"
			}
		}
	}`
	now := time.Date(2026, 12, 7, 16, 0, 0, 0, time.UTC)
	act, err := decodeOMLXActivity([]byte(nestedHealthy), now)
	if err != nil {
		t.Fatalf("decodeOMLXActivity nested healthy: %v", err)
	}
	if act.ActiveRequests != 3 || act.WaitingRequests != 1 || act.PrefillingRequests != 1 || act.GeneratingRequests != 1 {
		t.Fatalf("unexpected nested activity counts: %+v", act)
	}
	if act.TotalGeneratedTokens != 640 {
		t.Fatalf("TotalGeneratedTokens = %d, want 640", act.TotalGeneratedTokens)
	}
	if act.OldestActiveSeconds != 0.8 {
		t.Fatalf("OldestActiveSeconds = %v, want 0.8 (from last_activity_age_seconds, not elapsed_seconds 120)", act.OldestActiveSeconds)
	}
	if act.LastActivityAgeSeconds == nil || *act.LastActivityAgeSeconds != 0.4 {
		t.Fatalf("LastActivityAgeSeconds = %v, want 0.4 (executing max only, excluding waiting 0.8)", act.LastActivityAgeSeconds)
	}
	if act.ModelMemoryUsed != 7100000000 || act.MemorySoftBytes != 14495514624 || act.MemoryHardBytes != 15569256448 || act.ModelMemoryMax != 15569256448 || act.MemoryPressureLevel != "normal" {
		t.Fatalf("unexpected memory pressure fields: %+v", act)
	}

	detector := NewOMLXStallDetector(30 * time.Second)
	if stalled, _ := detector.Observe(act, now); stalled {
		t.Fatal("healthy long streaming decode with last_activity_age_seconds=0.8 must not trigger stall")
	}

	nestedWedged := strings.Replace(nestedHealthy, `"last_activity_age_seconds": 0.4`, `"last_activity_age_seconds": 45.0`, 1)
	wedgedAct, err := decodeOMLXActivity([]byte(nestedWedged), now.Add(time.Second))
	if err != nil {
		t.Fatalf("decodeOMLXActivity nested wedged: %v", err)
	}
	if stalled, _ := detector.Observe(wedgedAct, now.Add(time.Second)); !stalled {
		t.Fatalf("wedged request with last_activity_age_seconds=45 must trigger stall: %+v", wedgedAct)
	}

	// FetchStats sends Bearer auth on /api/status, enriches custom_kernels +
	// ane_prefill, falls back to /api/status when unauthenticated /admin/api/stats
	// returns 401, and cleanly returns HTTP 401 when /api/status also requires auth.
	var requireStatusAuth atomic.Bool
	var lastStatusAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/stats":
			if r.Header.Get("Authorization") != "Bearer valid-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{
				"cache_efficiency": 0.94,
				"avg_prefill_tps": 1346.2,
				"avg_generation_tps": 62.1,
				"active_models": {"models": [{"id":"m1"}, {"id":"m2"}]}
			}`))
		case "/api/status":
			lastStatusAuth.Store(r.Header.Get("Authorization"))
			if requireStatusAuth.Load() && r.Header.Get("Authorization") != "Bearer valid-key" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{
				"version": "0.8.5",
				"models_loaded": 2,
				"custom_kernels": {
					"k1": {"available": true},
					"k2": {"available": true},
					"k3": {"available": true},
					"k4": {"available": true},
					"k5": {"available": true}
				},
				"ane_prefill": {"patch_available": true}
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	requireStatusAuth.Store(true)
	authClient, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: srv.URL, APIKey: "valid-key"})
	if err != nil {
		t.Fatal(err)
	}
	enriched, err := authClient.FetchStats(context.Background())
	if err != nil {
		t.Fatalf("FetchStats enriched: %v", err)
	}
	if gotAuth, _ := lastStatusAuth.Load().(string); gotAuth != "Bearer valid-key" {
		t.Fatalf("/api/status Authorization = %q, want Bearer valid-key", gotAuth)
	}
	if enriched.LoadedModelCount != 2 || enriched.CustomKernelsAvailable != 5 || enriched.CustomKernelsTotal != 5 || enriched.ANEPrefillAvailable == nil || !*enriched.ANEPrefillAvailable || enriched.Version != "0.8.5" {
		t.Fatalf("unexpected enriched stats: %+v", enriched)
	}

	unauthClient, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	// When oMLX v0.8.5 is launched with --api-key, /api/status also returns 401 without Bearer auth.
	if _, err := unauthClient.FetchStats(context.Background()); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected HTTP 401 when both /admin/api/stats and /api/status require auth, got %v", err)
	}

	// When /api/status is accessible unauthenticated, FetchStats falls back cleanly.
	requireStatusAuth.Store(false)
	fallback, err := unauthClient.FetchStats(context.Background())
	if err != nil {
		t.Fatalf("FetchStats fallback on 401: %v", err)
	}
	if fallback.LoadedModelCount != 2 || fallback.CustomKernelsAvailable != 5 || fallback.Version != "0.8.5" {
		t.Fatalf("unexpected fallback /api/status stats: %+v", fallback)
	}
}

func floatPtr(v float64) *float64 {
	return &v
}

func TestDecodeOMLXActivityDistinguishesWallClockAndIdleAge(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 0, 0, 0, time.UTC)

	t.Run("nested_wall_clock_only_leaves_idle_age_nil", func(t *testing.T) {
		payload := `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-MLX-4bit",
					"active_requests": 2,
					"prefilling": [{"elapsed_seconds": 90.0}],
					"generating": [{"duration_s": 95.5, "generated_tokens": 320}]
				}],
				"total_active_requests": 2
			}
		}`
		act, err := decodeOMLXActivity([]byte(payload), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity: %v", err)
		}
		if act.OldestActiveSeconds != 95.5 {
			t.Fatalf("OldestActiveSeconds = %v, want 95.5", act.OldestActiveSeconds)
		}
		if act.LastActivityAgeSeconds != nil {
			t.Fatalf("LastActivityAgeSeconds = %v, want nil when only elapsed_seconds/duration_s present", *act.LastActivityAgeSeconds)
		}
		if act.TotalGeneratedTokens != 320 {
			t.Fatalf("TotalGeneratedTokens = %d, want 320", act.TotalGeneratedTokens)
		}
	})

	t.Run("flat_requests_and_top_level_oldest_active_leave_idle_age_nil", func(t *testing.T) {
		flatPayload := `{
			"oldest_active_seconds": 80.0,
			"requests": [{"state": "generating", "elapsed_seconds": 120.0, "generated_tokens": 50}]
		}`
		act, err := decodeOMLXActivity([]byte(flatPayload), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity flat: %v", err)
		}
		if act.OldestActiveSeconds != 120.0 {
			t.Fatalf("OldestActiveSeconds = %v, want 120.0", act.OldestActiveSeconds)
		}
		if act.LastActivityAgeSeconds != nil {
			t.Fatalf("LastActivityAgeSeconds = %v, want nil", *act.LastActivityAgeSeconds)
		}
	})

	t.Run("top_level_explicit_zero_idle_age_preserved_in_struct_and_json", func(t *testing.T) {
		payload := `{"active_requests": 1, "generating": 1, "oldest_active_seconds": 120.0, "last_activity_age_seconds": 0.0}`
		act, err := decodeOMLXActivity([]byte(payload), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity: %v", err)
		}
		if act.OldestActiveSeconds != 120.0 {
			t.Fatalf("OldestActiveSeconds = %v, want 120.0", act.OldestActiveSeconds)
		}
		if act.LastActivityAgeSeconds == nil || *act.LastActivityAgeSeconds != 0.0 {
			t.Fatalf("LastActivityAgeSeconds = %v, want pointer to 0.0", act.LastActivityAgeSeconds)
		}
		encoded, err := json.Marshal(act)
		if err != nil {
			t.Fatalf("json.Marshal: %v", err)
		}
		if !strings.Contains(string(encoded), `"last_activity_age_seconds":0`) {
			t.Fatalf("marshaled snapshot missing explicit zero last_activity_age_seconds: %s", encoded)
		}
	})

	t.Run("negative_idle_age_ignored", func(t *testing.T) {
		payload := `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-MLX-4bit",
					"generating": [{"elapsed_seconds": 90.0, "last_activity_age_seconds": -5.0, "generated_tokens": 100}]
				}]
			}
		}`
		act, err := decodeOMLXActivity([]byte(payload), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity: %v", err)
		}
		if act.LastActivityAgeSeconds != nil {
			t.Fatalf("LastActivityAgeSeconds = %v, want nil for negative idle age", *act.LastActivityAgeSeconds)
		}
		if act.OldestActiveSeconds != 90.0 {
			t.Fatalf("OldestActiveSeconds = %v, want 90.0 fallback when idle age is negative", act.OldestActiveSeconds)
		}
	})

	t.Run("waiting_queue_idle_age_excluded_from_executing_activity", func(t *testing.T) {
		nested := `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-MLX-4bit",
					"active_requests": 2,
					"waiting_requests": 1,
					"generating": [{"elapsed_seconds": 120.0, "generated_tokens": 512, "last_activity_age_seconds": 0.5}],
					"waiting": [{"elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0}]
				}]
			}
		}`
		act, err := decodeOMLXActivity([]byte(nested), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity nested: %v", err)
		}
		if act.LastActivityAgeSeconds == nil || *act.LastActivityAgeSeconds != 0.5 {
			t.Fatalf("LastActivityAgeSeconds = %v, want 0.5 (must not inherit waiting 95)", act.LastActivityAgeSeconds)
		}
		detector := NewOMLXStallDetector(60 * time.Second)
		if stalled, dur := detector.Observe(act, now); stalled {
			t.Fatalf("healthy generating request with waiting idle age 95 false-stalled (dur=%v)", dur)
		}

		// When executing item omits last_activity_age_seconds, waiting's 95 must NOT leak into LastActivityAgeSeconds.
		nestedNoExecIdle := `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-MLX-4bit",
					"active_requests": 2,
					"waiting_requests": 1,
					"generating": [{"elapsed_seconds": 120.0, "generated_tokens": 512}],
					"waiting": [{"elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0}]
				}]
			}
		}`
		actNoExecIdle, err := decodeOMLXActivity([]byte(nestedNoExecIdle), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity nestedNoExecIdle: %v", err)
		}
		if actNoExecIdle.LastActivityAgeSeconds != nil {
			t.Fatalf("LastActivityAgeSeconds = %v, want nil when only waiting carries idle age", *actNoExecIdle.LastActivityAgeSeconds)
		}
		d2 := NewOMLXStallDetector(60 * time.Second)
		if stalled, dur := d2.Observe(actNoExecIdle, now); stalled || dur != 0 {
			t.Fatalf("first poll with waiting-only idle age = (%v, %v), want (false, 0)", stalled, dur)
		}

		// Nested running bucket counts as executing.
		nestedRunning := `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-MLX-4bit",
					"running": [{"elapsed_seconds": 80.0, "last_activity_age_seconds": 0.2}],
					"waiting": [{"elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0}]
				}]
			}
		}`
		actRunning, err := decodeOMLXActivity([]byte(nestedRunning), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity nestedRunning: %v", err)
		}
		if actRunning.GeneratingRequests != 1 || actRunning.WaitingRequests != 1 {
			t.Fatalf("unexpected counts for running bucket: %+v", actRunning)
		}
		if actRunning.LastActivityAgeSeconds == nil || *actRunning.LastActivityAgeSeconds != 0.2 {
			t.Fatalf("LastActivityAgeSeconds = %v, want 0.2 from running bucket", actRunning.LastActivityAgeSeconds)
		}
	})

	t.Run("flat_requests_status_state_phase_and_default_executing", func(t *testing.T) {
		// Flat requests mixing waiting and running/prefilling/generating.
		flatMixed := `{
			"requests": [
				{"status": "waiting", "elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0},
				{"phase": "prefilling", "elapsed_seconds": 4.0, "last_activity_age_seconds": 1.2},
				{"state": "running", "elapsed_seconds": 80.0, "last_activity_age_seconds": 0.4}
			]
		}`
		act, err := decodeOMLXActivity([]byte(flatMixed), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity flatMixed: %v", err)
		}
		if act.WaitingRequests != 1 || act.PrefillingRequests != 1 || act.GeneratingRequests != 1 {
			t.Fatalf("unexpected flat mixed counts: %+v", act)
		}
		if act.LastActivityAgeSeconds == nil || *act.LastActivityAgeSeconds != 1.2 {
			t.Fatalf("LastActivityAgeSeconds = %v, want 1.2 (max executing, excluding waiting 95)", act.LastActivityAgeSeconds)
		}

		// Flat request without state/status/phase defaults to executing.
		flatDefaultExec := `{"requests": [{"elapsed_seconds": 80.0, "last_activity_age_seconds": 75.0}]}`
		actDefault, err := decodeOMLXActivity([]byte(flatDefaultExec), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity flatDefaultExec: %v", err)
		}
		if actDefault.LastActivityAgeSeconds == nil || *actDefault.LastActivityAgeSeconds != 75.0 {
			t.Fatalf("LastActivityAgeSeconds = %v, want 75.0 for status-less request", actDefault.LastActivityAgeSeconds)
		}

		// Conflicting flat request fields where state says "running" while phase
		// or status indicates waiting/queued/pending must classify as waiting and
		// never leak last_activity_age_seconds or elapsed_seconds into executing age.
		flatConflictingMixed := `{
			"requests": [
				{"state": "running", "phase": "waiting", "elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0},
				{"state": "running", "status": "queued", "elapsed_seconds": 80.0, "last_activity_age_seconds": 80.0},
				{"state": "running", "status": "pending", "elapsed_seconds": 70.0, "last_activity_age_seconds": 70.0},
				{"state": "running", "phase": "generating", "elapsed_seconds": 12.0, "last_activity_age_seconds": 0.4}
			]
		}`
		actConflictMixed, err := decodeOMLXActivity([]byte(flatConflictingMixed), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity flatConflictingMixed: %v", err)
		}
		if actConflictMixed.WaitingRequests != 3 || actConflictMixed.GeneratingRequests != 1 || actConflictMixed.PrefillingRequests != 0 {
			t.Fatalf("conflicting mixed counts = %+v, want waiting=3 generating=1 prefilling=0", actConflictMixed)
		}
		if actConflictMixed.LastActivityAgeSeconds == nil || *actConflictMixed.LastActivityAgeSeconds != 0.4 {
			t.Fatalf("conflicting mixed LastActivityAgeSeconds = %v, want 0.4", actConflictMixed.LastActivityAgeSeconds)
		}
		if actConflictMixed.ExecutingOldestActiveSeconds == nil || *actConflictMixed.ExecutingOldestActiveSeconds != 0.4 {
			t.Fatalf("conflicting mixed ExecutingOldestActiveSeconds = %v, want 0.4", actConflictMixed.ExecutingOldestActiveSeconds)
		}

		flatConflictingWaitingOnly := `{
			"requests": [
				{"state": "running", "phase": "waiting", "elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0},
				{"state": "running", "status": "queued", "elapsed_seconds": 80.0, "last_activity_age_seconds": 80.0}
			]
		}`
		actConflictWait, err := decodeOMLXActivity([]byte(flatConflictingWaitingOnly), now)
		if err != nil {
			t.Fatalf("decodeOMLXActivity flatConflictingWaitingOnly: %v", err)
		}
		if actConflictWait.WaitingRequests != 2 || actConflictWait.GeneratingRequests != 0 || actConflictWait.PrefillingRequests != 0 {
			t.Fatalf("conflicting waiting-only counts = %+v, want waiting=2 generating=0 prefilling=0", actConflictWait)
		}
		if actConflictWait.LastActivityAgeSeconds != nil {
			t.Fatalf("conflicting waiting-only LastActivityAgeSeconds = %v, want nil", *actConflictWait.LastActivityAgeSeconds)
		}
		if actConflictWait.ExecutingOldestActiveSeconds == nil || *actConflictWait.ExecutingOldestActiveSeconds != 0 {
			t.Fatalf("conflicting waiting-only ExecutingOldestActiveSeconds = %v, want 0", actConflictWait.ExecutingOldestActiveSeconds)
		}

		// Waiting-only payloads (nested, flat, top-level) leave LastActivityAgeSeconds nil
		// so a fresh poll never false-kills, while Observe still catches a genuinely wedged queue.
		for name, body := range map[string]string{
			"nested_waiting_only":    `{"active_models":{"models":[{"id":"m","waiting":[{"elapsed_seconds":95,"last_activity_age_seconds":95}]}]}}`,
			"flat_waiting_only":      `{"requests":[{"status":"waiting","elapsed_seconds":95,"last_activity_age_seconds":95}]}`,
			"top_level_waiting_only": `{"active_requests":1,"waiting":1,"last_activity_age_seconds":95}`,
		} {
			t.Run(name, func(t *testing.T) {
				wa, err := decodeOMLXActivity([]byte(body), now)
				if err != nil {
					t.Fatalf("decodeOMLXActivity(%s): %v", name, err)
				}
				if wa.LastActivityAgeSeconds != nil {
					t.Fatalf("%s: LastActivityAgeSeconds = %v, want nil", name, *wa.LastActivityAgeSeconds)
				}
				det := NewOMLXStallDetector(30 * time.Second)
				if stalled, dur := det.Observe(wa, now); stalled || dur != 0 {
					t.Fatalf("%s poll 1 = (%v, %v), want (false, 0)", name, stalled, dur)
				}
				if stalled, dur := det.Observe(wa, now.Add(31*time.Second)); !stalled || dur != 31*time.Second {
					t.Fatalf("%s wedged +31s = (%v, %v), want (true, 31s)", name, stalled, dur)
				}
			})
		}
	})
}

func TestOMLXStallDetectorHealthyLongGenerationWallClockOnly(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 10, 0, 0, time.UTC)
	detector := NewOMLXStallDetector(60 * time.Second)

	// Poll 1: request already running for 90s wall-clock without last_activity_age_seconds.
	// First poll must establish a watermark and never false-kill.
	stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  90.0,
		TotalGeneratedTokens: 400,
	}, now)
	if stalled || dur != 0 {
		t.Fatalf("poll 1 = (%v, %v), want (false, 0)", stalled, dur)
	}

	// Poll 2 (+5s): temporary 1-poll pause with wall-clock ElapsedSeconds=95.
	// Elapsed stall duration must stay at 5s and never snap to 95s.
	now = now.Add(5 * time.Second)
	stalled, dur = detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  95.0,
		TotalGeneratedTokens: 400,
	}, now)
	if stalled || dur != 5*time.Second {
		t.Fatalf("poll 2 (1-poll pause) = (%v, %v), want (false, 5s)", stalled, dur)
	}

	// Poll 3 (+5s): tokens advance -> watermark resets cleanly.
	now = now.Add(5 * time.Second)
	stalled, dur = detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  100.0,
		TotalGeneratedTokens: 440,
	}, now)
	if stalled || dur != 0 {
		t.Fatalf("poll 3 (token progress) = (%v, %v), want (false, 0)", stalled, dur)
	}

	// Continue streaming past 180s wall-clock with periodic 1-poll pauses.
	tokens := uint64(440)
	wallClock := 100.0
	for i := range 8 {
		now = now.Add(10 * time.Second)
		wallClock += 10.0
		if i%2 == 1 {
			tokens += 35
		}
		stalled, dur = detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			OldestActiveSeconds:  wallClock,
			TotalGeneratedTokens: tokens,
		}, now)
		if stalled {
			t.Fatalf("step %d (wallClock=%.0fs, tokens=%d) false-stalled with dur=%v", i, wallClock, tokens, dur)
		}
	}

	// End-to-end verification through OMLXTelemetryClient.AssessHealth with
	// nested oMLX v0.8.5 payload carrying only elapsed_seconds.
	var srvElapsed atomic.Int64
	var srvTokens atomic.Uint64
	srvElapsed.Store(90)
	srvTokens.Store(500)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"active_models": map[string]any{
					"models": []map[string]any{{
						"id":              "Qwen3.5-9B-MLX-4bit",
						"active_requests": 1,
						"generating": []map[string]any{{
							"elapsed_seconds":  float64(srvElapsed.Load()),
							"generated_tokens": srvTokens.Load(),
						}},
					}},
					"total_active_requests": 1,
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	clientNow := time.Date(2026, 12, 27, 6, 20, 0, 0, time.UTC)
	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL:      srv.URL,
		StallTimeout: 60 * time.Second,
		Now:          func() time.Time { return clientNow },
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}
	if a := client.AssessHealth(context.Background()); !a.Healthy || a.Stalled {
		t.Fatalf("AssessHealth poll 1 false-stalled healthy >60s generation: %+v", a)
	}
	clientNow = clientNow.Add(5 * time.Second)
	srvElapsed.Store(95)
	if a := client.AssessHealth(context.Background()); !a.Healthy || a.Stalled {
		t.Fatalf("AssessHealth poll 2 (1-poll pause, elapsed=95s) false-stalled: %+v", a)
	}
	clientNow = clientNow.Add(5 * time.Second)
	srvElapsed.Store(100)
	srvTokens.Store(540)
	if a := client.AssessHealth(context.Background()); !a.Healthy || a.Stalled {
		t.Fatalf("AssessHealth poll 3 (tokens advanced) false-stalled: %+v", a)
	}
}

func TestOMLXStallDetectorBackToBackTurnRolloverNoIdlePoll(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 30, 0, 0, time.UTC)
	detector := NewOMLXStallDetector(60 * time.Second)

	// Turn 1 generating at 500 tokens.
	stalled, _ := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  40.0,
		TotalGeneratedTokens: 500,
	}, now)
	if stalled {
		t.Fatal("turn 1 initial poll must not stall")
	}

	// Turn 1 completes and Turn 2 starts without an intervening idle poll:
	// TotalGeneratedTokens drops 500 -> 12 while wall-clock elapsed is 70s.
	now = now.Add(50 * time.Second)
	stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  70.0,
		TotalGeneratedTokens: 12,
	}, now)
	if stalled || dur != 0 {
		t.Fatalf("turn 2 rollover (500 -> 12) = (%v, %v), want (false, 0)", stalled, dur)
	}

	// +30s after rollover (80s after turn 1 start): still under 60s since rollover.
	now = now.Add(30 * time.Second)
	stalled, dur = detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  100.0,
		TotalGeneratedTokens: 12,
	}, now)
	if stalled || dur != 30*time.Second {
		t.Fatalf("30s after rollover = (%v, %v), want (false, 30s)", stalled, dur)
	}

	// Turn 2 advances 12 -> 48 tokens (still below turn 1's old 500 watermark).
	now = now.Add(10 * time.Second)
	stalled, dur = detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  110.0,
		TotalGeneratedTokens: 48,
	}, now)
	if stalled || dur != 0 {
		t.Fatalf("turn 2 token progress (12 -> 48) = (%v, %v), want (false, 0)", stalled, dur)
	}

	// Turn 2 now genuinely wedges at 48 tokens for 65s -> must detect stall.
	now = now.Add(65 * time.Second)
	stalled, dur = detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  175.0,
		TotalGeneratedTokens: 48,
	}, now)
	if !stalled || dur != 65*time.Second {
		t.Fatalf("wedged turn 2 = (%v, %v), want (true, 65s)", stalled, dur)
	}
}

func TestOMLXStallDetectorPhaseProgressionAndQueueBuildup(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 40, 0, 0, time.UTC)
	detector := NewOMLXStallDetector(30 * time.Second)

	// waiting -> prefilling -> generating advances watermark across long phases.
	if stalled, _ := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:  1,
		WaitingRequests: 1,
	}, now); stalled {
		t.Fatal("initial waiting poll must not stall")
	}

	now = now.Add(25 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:     1,
		PrefillingRequests: 1,
	}, now); stalled || dur != 0 {
		t.Fatalf("waiting -> prefilling = (%v, %v), want (false, 0)", stalled, dur)
	}

	now = now.Add(25 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:     1,
		GeneratingRequests: 1,
	}, now); stalled || dur != 0 {
		t.Fatalf("prefilling -> generating = (%v, %v), want (false, 0)", stalled, dur)
	}

	// Now the generating request wedges while additional callers pile into WaitingRequests
	// and later cancel; queue churn alone must NOT mask the stalled loop.
	now = now.Add(15 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:     2,
		WaitingRequests:    1,
		GeneratingRequests: 1,
	}, now); stalled || dur != 15*time.Second {
		t.Fatalf("queue buildup at +15s = (%v, %v), want (false, 15s)", stalled, dur)
	}

	now = now.Add(10 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:     1,
		WaitingRequests:    0,
		GeneratingRequests: 1,
	}, now); stalled || dur != 25*time.Second {
		t.Fatalf("queue cancel at +25s = (%v, %v), want (false, 25s)", stalled, dur)
	}

	now = now.Add(10 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:     3,
		WaitingRequests:    2,
		GeneratingRequests: 1,
	}, now); !stalled || dur != 35*time.Second {
		t.Fatalf("wedged generating at +35s despite queue churn = (%v, %v), want (true, 35s)", stalled, dur)
	}
}

func TestOMLXStallDetectorPhaseFlappingAndConcurrentChurnCannotMaskWedge(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 45, 0, 0, time.UTC)

	t.Run("prefilling_generating_flapping_without_tokens_stalls", func(t *testing.T) {
		detector := NewOMLXStallDetector(60 * time.Second)
		// t=0s: prefilling (stage 1)
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			PrefillingRequests: 1,
		}, now); stalled {
			t.Fatal("initial prefilling poll must not stall")
		}
		// t=20s: advances once to generating (stage 2) -> resets timer at t=20s
		now = now.Add(20 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, now); stalled || dur != 0 {
			t.Fatalf("first prefilling->generating = (%v, %v), want (false, 0)", stalled, dur)
		}
		// t=40s: flaps back to prefilling (0 tokens, 0 completions) -> must NOT reset
		now = now.Add(20 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			PrefillingRequests: 1,
		}, now); stalled || dur != 20*time.Second {
			t.Fatalf("flap back to prefilling = (%v, %v), want (false, 20s)", stalled, dur)
		}
		// t=60s: flaps back to generating -> must NOT reset again (ratchet already at stage 2)
		now = now.Add(20 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, now); stalled || dur != 40*time.Second {
			t.Fatalf("second prefilling->generating flap = (%v, %v), want (false, 40s)", stalled, dur)
		}
		// t=80s: 60s since the single legitimate advance at t=20s -> must stall!
		now = now.Add(20 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			PrefillingRequests: 1,
		}, now); !stalled || dur != 60*time.Second {
			t.Fatalf("flapping loop at +60s = (%v, %v), want (true, 60s)", stalled, dur)
		}
	})

	t.Run("concurrent_prefilling_and_generating_count_oscillation_without_tokens_stalls", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		t0 := now
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 100,
		}, t0); stalled {
			t.Fatal("initial poll must not stall")
		}
		// Peer arrivals/departures oscillate prefilling 0->1->0 and generating 1->2->1
		// while emitting zero new tokens and completing zero requests.
		samples := []OMLXActivitySnapshot{
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100},
			{ActiveRequests: 2, PrefillingRequests: 0, GeneratingRequests: 2, TotalGeneratedTokens: 100},
			{ActiveRequests: 1, PrefillingRequests: 0, GeneratingRequests: 1, TotalGeneratedTokens: 100},
			{ActiveRequests: 3, WaitingRequests: 1, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100},
		}
		for i, s := range samples {
			ts := t0.Add(time.Duration(i+1) * 10 * time.Second)
			stalled, dur := detector.Observe(s, ts)
			wantElapsed := time.Duration(i+1) * 10 * time.Second
			wantStalled := wantElapsed >= 30*time.Second
			if stalled != wantStalled || dur != wantElapsed {
				t.Fatalf("step %d (+%v) = (%v, %v), want (%v, %v)", i, wantElapsed, stalled, dur, wantStalled, wantElapsed)
			}
		}
	})

	t.Run("explicit_wedged_idle_age_not_masked_by_concurrent_tokens_completions_or_phase", func(t *testing.T) {
		detector := NewOMLXStallDetector(60 * time.Second)
		t0 := now
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         2,
			GeneratingRequests:     2,
			CompletedRequests:      5,
			TotalGeneratedTokens:   100,
			LastActivityAgeSeconds: floatPtr(0.5),
		}, t0); stalled {
			t.Fatal("initial healthy poll must not stall")
		}
		// Sibling request emits tokens, completes another request, and another enters prefill,
		// while the wedged executing request reports explicit last_activity_age_seconds=75.
		stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         3,
			PrefillingRequests:     1,
			GeneratingRequests:     2,
			CompletedRequests:      6,
			TotalGeneratedTokens:   240,
			LastActivityAgeSeconds: floatPtr(75.0),
		}, t0.Add(5*time.Second))
		if !stalled || dur != 75*time.Second {
			t.Fatalf("wedged executing request with idle age 75s = (%v, %v), want (true, 75s)", stalled, dur)
		}
	})

	t.Run("healthy_waiting_to_prefilling_to_generating_with_tokens_and_waiting_churn", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		t0 := now
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:  1,
			WaitingRequests: 1,
		}, t0); stalled {
			t.Fatal("initial waiting must not stall")
		}
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     2,
			WaitingRequests:    1,
			PrefillingRequests: 1,
		}, t0.Add(20*time.Second)); stalled {
			t.Fatal("waiting->prefilling must not stall")
		}
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       3,
			WaitingRequests:      2,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 16,
		}, t0.Add(40*time.Second)); stalled {
			t.Fatal("prefilling->generating must not stall")
		}
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       2,
			WaitingRequests:      1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 64,
		}, t0.Add(60*time.Second)); stalled {
			t.Fatal("advancing tokens with waiting churn must stay healthy")
		}
	})

	t.Run("token_drop_to_zero_resets_once_then_stalls_if_frozen_at_zero", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		t0 := now
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 500,
		}, t0); stalled {
			t.Fatal("turn 1 initial poll must not stall")
		}
		// Turn 2 starts in prefilling at 0 tokens (500 -> 0 resets watermark once).
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			PrefillingRequests:   1,
			TotalGeneratedTokens: 0,
		}, t0.Add(20*time.Second)); stalled || dur != 0 {
			t.Fatalf("turn 2 rollover to 0 tokens = (%v, %v), want (false, 0)", stalled, dur)
		}
		// Stays frozen at 0 tokens for 31s -> must stall.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			PrefillingRequests:   1,
			TotalGeneratedTokens: 0,
		}, t0.Add(51*time.Second)); !stalled || dur != 31*time.Second {
			t.Fatalf("frozen turn 2 at 0 tokens (+31s) = (%v, %v), want (true, 31s)", stalled, dur)
		}
	})
}

func TestOMLXStallDetectorEqualTokenEqualPhaseRolloverByOldestActiveDrop(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 48, 0, 0, time.UTC)
	detector := NewOMLXStallDetector(60 * time.Second)

	// Turn 1 generating at 120 tokens, wall-clock 10s -> 55s.
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  10.0,
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 0 {
		t.Fatalf("turn 1 poll 1 = (%v, %v), want (false, 0)", stalled, dur)
	}
	now = now.Add(45 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  55.0,
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 45*time.Second {
		t.Fatalf("turn 1 poll 2 (+45s) = (%v, %v), want (false, 45s)", stalled, dur)
	}

	// Turn 1 finishes and Turn 2 immediately starts without an idle poll or
	// CompletedRequests change, and happens to also be at 120 tokens in generating,
	// but OldestActiveSeconds drops sharply 55s -> 3s.
	now = now.Add(20 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  3.0,
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 0 {
		t.Fatalf("equal-token equal-phase rollover (55s -> 3s) = (%v, %v), want (false, 0)", stalled, dur)
	}

	// Small jitter (<=1s), constant OldestActiveSeconds, omitted 0s, or increasing
	// OldestActiveSeconds on Turn 2 must NOT reset the watermark; a real 60s freeze stalls.
	now = now.Add(20 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  23.0,
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 20*time.Second {
		t.Fatalf("turn 2 +20s = (%v, %v), want (false, 20s)", stalled, dur)
	}
	now = now.Add(20 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  22.5, // 0.5s jitter below 23.0 must not reset
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 40*time.Second {
		t.Fatalf("turn 2 +40s jitter = (%v, %v), want (false, 40s)", stalled, dur)
	}
	now = now.Add(10 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  0, // omitted must not trigger rollover
		TotalGeneratedTokens: 120,
	}, now); stalled || dur != 50*time.Second {
		t.Fatalf("turn 2 +50s omitted oldest_active = (%v, %v), want (false, 50s)", stalled, dur)
	}
	now = now.Add(10 * time.Second)
	if stalled, dur := detector.Observe(OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  63.0,
		TotalGeneratedTokens: 120,
	}, now); !stalled || dur != 60*time.Second {
		t.Fatalf("turn 2 genuine freeze (+60s) = (%v, %v), want (true, 60s)", stalled, dur)
	}
}

func TestOMLXStallDetectorWedgedWithoutIdleAge(t *testing.T) {
	now := time.Date(2026, 12, 27, 6, 50, 0, 0, time.UTC)
	detector := NewOMLXStallDetector(60 * time.Second)

	snap := OMLXActivitySnapshot{
		ActiveRequests:       1,
		GeneratingRequests:   1,
		OldestActiveSeconds:  95.0,
		CompletedRequests:    7,
		TotalGeneratedTokens: 256,
	}

	if stalled, dur := detector.Observe(snap, now); stalled || dur != 0 {
		t.Fatalf("poll 1 = (%v, %v), want (false, 0)", stalled, dur)
	}

	now = now.Add(59 * time.Second)
	snap.OldestActiveSeconds = 154.0
	if stalled, dur := detector.Observe(snap, now); stalled || dur != 59*time.Second {
		t.Fatalf("poll 2 (+59s) = (%v, %v), want (false, 59s)", stalled, dur)
	}

	now = now.Add(1 * time.Second)
	snap.OldestActiveSeconds = 155.0
	if stalled, dur := detector.Observe(snap, now); !stalled || dur != 60*time.Second {
		t.Fatalf("poll 3 (+60s) = (%v, %v), want (true, 60s)", stalled, dur)
	}
}

func TestOMLXStallDetectorExplicitIdleAgeAndSanitization(t *testing.T) {
	now := time.Date(2026, 12, 27, 7, 0, 0, 0, time.UTC)

	t.Run("explicit_idle_age_detects_stall_promptly_on_first_poll", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         1,
			GeneratingRequests:     1,
			OldestActiveSeconds:    45.0,
			LastActivityAgeSeconds: floatPtr(45.0),
		}, now)
		if !stalled || dur != 45*time.Second {
			t.Fatalf("explicit idle age 45s = (%v, %v), want (true, 45s)", stalled, dur)
		}
	})

	t.Run("explicit_idle_age_catches_wedged_peer_even_when_other_request_advances", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         2,
			GeneratingRequests:     2,
			TotalGeneratedTokens:   100,
			LastActivityAgeSeconds: floatPtr(0.5),
		}, now); stalled {
			t.Fatal("initial healthy poll must not stall")
		}
		stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         2,
			GeneratingRequests:     2,
			TotalGeneratedTokens:   150,
			LastActivityAgeSeconds: floatPtr(35.0),
		}, now.Add(time.Second))
		if !stalled || dur != 35*time.Second {
			t.Fatalf("wedged peer with idle age 35s = (%v, %v), want (true, 35s)", stalled, dur)
		}
	})

	t.Run("explicit_low_idle_age_keeps_long_prefill_healthy", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		t0 := now
		for i := range 4 {
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:         1,
				PrefillingRequests:     1,
				OldestActiveSeconds:    float64(i * 25),
				LastActivityAgeSeconds: floatPtr(0.3),
			}, t0.Add(time.Duration(i*25)*time.Second))
			if stalled {
				t.Fatalf("poll %d with explicit idle age 0.3s false-stalled (dur=%v)", i, dur)
			}
		}
	})

	t.Run("invalid_idle_ages_safely_ignored_and_fall_back_to_monotonic", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			val  float64
		}{
			{name: "nan", val: math.NaN()},
			{name: "pos_inf", val: math.Inf(1)},
			{name: "neg_inf", val: math.Inf(-1)},
			{name: "negative", val: -10.0},
		} {
			t.Run(tc.name, func(t *testing.T) {
				detector := NewOMLXStallDetector(30 * time.Second)
				t0 := now
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:         1,
					GeneratingRequests:     1,
					OldestActiveSeconds:    120.0,
					LastActivityAgeSeconds: floatPtr(tc.val),
				}, t0)
				if stalled || dur != 0 {
					t.Fatalf("invalid idle age %v on poll 1 = (%v, %v), want (false, 0)", tc.val, stalled, dur)
				}
				// Monotonic tracking still catches a genuine wedge after stallTimeout.
				stalled, dur = detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:         1,
					GeneratingRequests:     1,
					OldestActiveSeconds:    155.0,
					LastActivityAgeSeconds: floatPtr(tc.val),
				}, t0.Add(35*time.Second))
				if !stalled || dur != 35*time.Second {
					t.Fatalf("invalid idle age %v after 35s wedge = (%v, %v), want (true, 35s)", tc.val, stalled, dur)
				}
			})
		}
	})

	t.Run("huge_finite_idle_age_clamps_without_overflow", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         1,
			GeneratingRequests:     1,
			LastActivityAgeSeconds: floatPtr(1e30),
		}, now)
		if !stalled || dur <= 0 {
			t.Fatalf("huge finite idle age = (%v, %v), want (true, >0)", stalled, dur)
		}
	})

	t.Run("backward_clock_step_clamps_cleanly", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, now); stalled {
			t.Fatal("poll 1 must not stall")
		}
		earlier := now.Add(-10 * time.Minute)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, earlier); stalled || dur != 0 {
			t.Fatalf("backward clock step = (%v, %v), want (false, 0)", stalled, dur)
		}
		// Forward movement while still below the prior high-water timestamp must
		// never fabricate stall time.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, earlier.Add(31*time.Second)); stalled || dur != 0 {
			t.Fatalf("sub-high-water step after backward jump = (%v, %v), want (false, 0)", stalled, dur)
		}
		// Once the clock advances past the high-water mark, real stall time accrues.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			GeneratingRequests: 1,
		}, now.Add(31*time.Second)); !stalled || dur != 31*time.Second {
			t.Fatalf("stall past high-water mark = (%v, %v), want (true, 31s)", stalled, dur)
		}
	})
	t.Run("zero_value_detector_uses_default_timeout", func(t *testing.T) {
		var detector OMLXStallDetector
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:      1,
			GeneratingRequests:  1,
			OldestActiveSeconds: 120.0,
		}, now); stalled || dur != 0 {
			t.Fatalf("zero-value detector poll 1 = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:      1,
			GeneratingRequests:  1,
			OldestActiveSeconds: 150.0,
		}, now.Add(30*time.Second)); stalled || dur != 30*time.Second {
			t.Fatalf("zero-value detector poll 2 (+30s) = (%v, %v), want (false, 30s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:      1,
			GeneratingRequests:  1,
			OldestActiveSeconds: 181.0,
		}, now.Add(61*time.Second)); !stalled || dur != 61*time.Second {
			t.Fatalf("zero-value detector poll 3 (+61s) = (%v, %v), want (true, 61s)", stalled, dur)
		}
	})
}

func TestOMLXStallDetectorWaitingQueueChurnAndExecutingAgeIsolation(t *testing.T) {
	now := time.Date(2026, 12, 27, 7, 15, 0, 0, time.UTC)

	t.Run("waiting_only_oscillating_oldest_active_stalls_promptly", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		stalledAt := time.Duration(-1)
		// Poll every 15s over 120s with waiting-only queue churn oscillating 35 -> 30 -> 35 -> 30.
		for step := 0; step <= 8; step++ {
			oldest := 35.0
			if step%2 == 1 {
				oldest = 30.0
			}
			elapsed := time.Duration(step*15) * time.Second
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:      2,
				WaitingRequests:     2,
				OldestActiveSeconds: oldest,
			}, now.Add(elapsed))
			if stalled && stalledAt < 0 {
				stalledAt = elapsed
			}
			if elapsed < 30*time.Second && stalled {
				t.Fatalf("step %d (+%v) false-stalled early (dur=%v)", step, elapsed, dur)
			}
			if elapsed >= 30*time.Second && (!stalled || dur != elapsed) {
				t.Fatalf("step %d (+%v, oldest=%.0f) = (%v, %v), want (true, %v)", step, elapsed, oldest, stalled, dur, elapsed)
			}
		}
		if stalledAt != 30*time.Second {
			t.Fatalf("waiting-only churn first stalled at %v, want 30s", stalledAt)
		}
	})

	t.Run("decoded_waiting_churn_behind_wedged_executing_request_never_triggers_rollover", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		// Waiting item oscillates 95s -> 20s -> 95s while executing item stays wedged
		// at constant generated_tokens=100 with steadily climbing elapsed_seconds.
		payloads := []string{
			`{"active_models":{"models":[{"id":"m","generating":[{"elapsed_seconds":10,"generated_tokens":100}],"waiting":[{"elapsed_seconds":95}]}]}}`,
			`{"active_models":{"models":[{"id":"m","generating":[{"elapsed_seconds":25,"generated_tokens":100}],"waiting":[{"elapsed_seconds":20}]}]}}`,
			`{"active_models":{"models":[{"id":"m","generating":[{"elapsed_seconds":40,"generated_tokens":100}],"waiting":[{"elapsed_seconds":95}]}]}}`,
		}
		for i, body := range payloads {
			ts := now.Add(time.Duration(i*15) * time.Second)
			act, err := decodeOMLXActivity([]byte(body), ts)
			if err != nil {
				t.Fatalf("decode step %d: %v", i, err)
			}
			stalled, dur := detector.Observe(act, ts)
			wantElapsed := time.Duration(i*15) * time.Second
			wantStalled := wantElapsed >= 30*time.Second
			if stalled != wantStalled || dur != wantElapsed {
				t.Fatalf("step %d (+%v) = (%v, %v), want (%v, %v)", i, wantElapsed, stalled, dur, wantStalled, wantElapsed)
			}
		}
	})

	t.Run("executing_oscillating_oldest_active_stalls_within_bounded_time", func(t *testing.T) {
		for _, interval := range []time.Duration{10 * time.Second, 15 * time.Second} {
			detector := NewOMLXStallDetector(30 * time.Second)
			stalledAt := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				oldest := 35.0
				if step%2 == 1 {
					oldest = 30.0
				}
				elapsed := time.Duration(step) * interval
				stalled, _ := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:       1,
					GeneratingRequests:   1,
					OldestActiveSeconds:  oldest,
					TotalGeneratedTokens: 100,
				}, now.Add(elapsed))
				if stalled && stalledAt < 0 {
					stalledAt = elapsed
				}
				if stalledAt >= 0 && !stalled {
					t.Fatalf("interval=%v step %d (+%v): oscillating oldest_active cleared stall after stalling at %v", interval, step, elapsed, stalledAt)
				}
			}
			if stalledAt < 0 || stalledAt > 60*time.Second {
				t.Fatalf("interval=%v: executing oscillating oldest_active first stalled at %v, want <= 60s (2x StallTimeout)", interval, stalledAt)
			}
		}
	})
}

func TestOMLXStallDetectorBoundedRolloverPreventsOscillationMasking(t *testing.T) {
	now := time.Date(2026, 12, 27, 7, 20, 0, 0, time.UTC)

	t.Run("alternating_tokens_500_and_100_or_0_stalls", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			low  uint64
		}{
			{name: "500_to_100", low: 100},
			{name: "500_to_0", low: 0},
		} {
			t.Run(tc.name, func(t *testing.T) {
				detector := NewOMLXStallDetector(30 * time.Second)
				stalledAt := time.Duration(-1)
				for step := 0; step <= 10; step++ {
					tokens := uint64(500)
					if step%2 == 1 {
						tokens = tc.low
					}
					elapsed := time.Duration(step*10) * time.Second
					stalled, _ := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if stalled && stalledAt < 0 {
						stalledAt = elapsed
					}
					if stalledAt >= 0 && !stalled {
						t.Fatalf("step %d (+%v, tokens=%d) cleared stall after stalling at %v", step, elapsed, tokens, stalledAt)
					}
				}
				if stalledAt < 0 || stalledAt > 50*time.Second {
					t.Fatalf("alternating %s first stalled at %v, want <= 50s", tc.name, stalledAt)
				}
			})
		}
	})

	t.Run("healthy_multi_turn_back_to_back_streaming_never_false_stalls", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		seq := []uint64{500, 550, 80, 140, 210, 40, 90, 150}
		for i, tokens := range seq {
			elapsed := time.Duration(i*20) * time.Second
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				OldestActiveSeconds:  float64(20 + i*10),
				TotalGeneratedTokens: tokens,
			}, now.Add(elapsed))
			if stalled || dur != 0 {
				t.Fatalf("step %d (+%v, tokens=%d) = (%v, %v), want (false, 0)", i, elapsed, tokens, stalled, dur)
			}
		}
	})

	t.Run("rollover_rearms_on_exceeding_pre_rollover_tokens_or_completion", func(t *testing.T) {
		// Re-arm via exceeding preRolloverTokens (50 -> 20 -> 60 -> 10).
		d1 := NewOMLXStallDetector(30 * time.Second)
		for i, tokens := range []uint64{50, 20, 60, 10} {
			stalled, dur := d1.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: tokens,
			}, now.Add(time.Duration(i*20)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("exceeding preRolloverTokens step %d (tokens=%d) = (%v, %v), want (false, 0)", i, tokens, stalled, dur)
			}
		}

		// Re-arm via CompletedRequests increase (500 -> 100 -> [completed++] 100 -> 20).
		d2 := NewOMLXStallDetector(30 * time.Second)
		samples := []OMLXActivitySnapshot{
			{ActiveRequests: 1, GeneratingRequests: 1, CompletedRequests: 1, TotalGeneratedTokens: 500},
			{ActiveRequests: 1, GeneratingRequests: 1, CompletedRequests: 1, TotalGeneratedTokens: 100},
			{ActiveRequests: 1, GeneratingRequests: 1, CompletedRequests: 2, TotalGeneratedTokens: 100},
			{ActiveRequests: 1, GeneratingRequests: 1, CompletedRequests: 2, TotalGeneratedTokens: 20},
		}
		for i, s := range samples {
			stalled, dur := d2.Observe(s, now.Add(time.Duration(i*20)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("completion re-arm step %d = (%v, %v), want (false, 0)", i, stalled, dur)
			}
		}
	})
}

func TestOMLXStallDetectorPhaselessActiveRolloverAndWaitingIsolation(t *testing.T) {
	now := time.Date(2026, 12, 27, 7, 22, 0, 0, time.UTC)

	t.Run("waiting_only_helper_classification", func(t *testing.T) {
		cases := []struct {
			name string
			act  OMLXActivitySnapshot
			want bool
		}{
			{
				name: "phaseless_active",
				act:  OMLXActivitySnapshot{ActiveRequests: 1, WaitingRequests: 0},
				want: false,
			},
			{
				name: "waiting_only_queue",
				act:  OMLXActivitySnapshot{ActiveRequests: 2, WaitingRequests: 2},
				want: true,
			},
			{
				name: "partial_waiting_plus_phaseless_active",
				act:  OMLXActivitySnapshot{ActiveRequests: 2, WaitingRequests: 1},
				want: false,
			},
			{
				name: "waiting_plus_generating",
				act:  OMLXActivitySnapshot{ActiveRequests: 2, WaitingRequests: 1, GeneratingRequests: 1},
				want: false,
			},
		}
		for _, tc := range cases {
			if got := isWaitingOnlyOMLXActivity(tc.act); got != tc.want {
				t.Fatalf("%s: isWaitingOnlyOMLXActivity(%+v) = %v, want %v", tc.name, tc.act, got, tc.want)
			}
		}
	})

	t.Run("phaseless_healthy_turn_rollover_never_false_stalls", func(t *testing.T) {
		tokenSeq := []uint64{2000, 0, 100, 200, 300, 400, 500}
		payloadBuilders := []struct {
			name  string
			build func(tokens uint64) string
		}{
			{
				name: "top_level_phaseless",
				build: func(tokens uint64) string {
					return fmt.Sprintf(`{"active_requests":1,"total_generated_tokens":%d}`, tokens)
				},
			},
			{
				name: "stateless_flat_requests",
				build: func(tokens uint64) string {
					return fmt.Sprintf(`{"requests":[{"elapsed_seconds":10.0,"generated_tokens":%d}]}`, tokens)
				},
			},
		}
		for _, timeout := range []time.Duration{30 * time.Second, 60 * time.Second} {
			for _, pb := range payloadBuilders {
				t.Run(fmt.Sprintf("%s_%s", pb.name, timeout), func(t *testing.T) {
					detector := NewOMLXStallDetector(timeout)
					for i, tokens := range tokenSeq {
						ts := now.Add(time.Duration(i*10) * time.Second)
						act, err := decodeOMLXActivity([]byte(pb.build(tokens)), ts)
						if err != nil {
							t.Fatalf("decode step %d: %v", i, err)
						}
						if stage := omlxActivityPhaseStage(act); stage != 0 {
							t.Fatalf("step %d: stage = %d, want 0 (phase-less)", i, stage)
						}
						stalled, dur := detector.Observe(act, ts)
						if stalled || dur != 0 {
							t.Fatalf("step %d (+%ds, tokens=%d) = (%v, %v), want (false, 0)", i, i*10, tokens, stalled, dur)
						}
					}

					// Turn 3 rollover after Turn 2 re-armed rollover must also succeed,
					// and a subsequent freeze past timeout must still stall cleanly.
					turn3Start := now.Add(time.Duration(len(tokenSeq)*10) * time.Second)
					act3, err := decodeOMLXActivity([]byte(pb.build(0)), turn3Start)
					if err != nil {
						t.Fatalf("decode turn 3 start: %v", err)
					}
					if stalled, dur := detector.Observe(act3, turn3Start); stalled || dur != 0 {
						t.Fatalf("turn 3 rollover (500 -> 0) = (%v, %v), want (false, 0)", stalled, dur)
					}
					if stalled, dur := detector.Observe(act3, turn3Start.Add(timeout)); !stalled || dur != timeout {
						t.Fatalf("turn 3 frozen past %v = (%v, %v), want (true, %v)", timeout, stalled, dur, timeout)
					}
				})
			}
		}
	})

	t.Run("phaseless_alternating_token_oscillation_stalls", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			low  uint64
		}{
			{name: "500_to_100", low: 100},
			{name: "500_to_0", low: 0},
		} {
			t.Run(tc.name, func(t *testing.T) {
				detector := NewOMLXStallDetector(30 * time.Second)
				stalledAt := time.Duration(-1)
				for step := 0; step <= 10; step++ {
					tokens := uint64(500)
					if step%2 == 1 {
						tokens = tc.low
					}
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity([]byte(fmt.Sprintf(`{"active_requests":1,"total_generated_tokens":%d}`, tokens)), ts)
					if err != nil {
						t.Fatalf("decode step %d: %v", step, err)
					}
					stalled, _ := detector.Observe(act, ts)
					if stalled && stalledAt < 0 {
						stalledAt = elapsed
					}
					if stalledAt >= 0 && !stalled {
						t.Fatalf("step %d (+%v, tokens=%d) cleared stall after stalling at %v", step, elapsed, tokens, stalledAt)
					}
				}
				if stalledAt < 0 || stalledAt > 50*time.Second {
					t.Fatalf("phaseless alternating %s first stalled at %v, want <= 50s", tc.name, stalledAt)
				}
			})
		}
	})

	t.Run("partial_waiting_plus_phaseless_active_allows_bounded_rollover", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		for i, tokens := range []uint64{2000, 0, 100, 200} {
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       2,
				WaitingRequests:      1,
				TotalGeneratedTokens: tokens,
			}, now.Add(time.Duration(i*15)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("step %d (tokens=%d) = (%v, %v), want (false, 0)", i, tokens, stalled, dur)
			}
		}
	})

	t.Run("waiting_only_token_drop_never_resets_stall_timer", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		samples := []uint64{500, 100, 0, 0}
		for i, tokens := range samples {
			elapsed := time.Duration(i*10) * time.Second
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       2,
				WaitingRequests:      2,
				TotalGeneratedTokens: tokens,
			}, now.Add(elapsed))
			wantStalled := elapsed >= 30*time.Second
			if stalled != wantStalled || dur != elapsed {
				t.Fatalf("step %d (+%v, tokens=%d) = (%v, %v), want (%v, %v)", i, elapsed, tokens, stalled, dur, wantStalled, elapsed)
			}
		}
	})
}

func TestOMLXStallDetectorBackwardAndForwardClockSteps(t *testing.T) {
	t0 := time.Date(2026, 12, 27, 7, 25, 0, 0, time.UTC)
	snap := OMLXActivitySnapshot{
		ActiveRequests:     1,
		GeneratingRequests: 1,
	}

	t.Run("backward_then_forward_jitter_below_high_water_does_not_fabricate_stall", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-10*time.Minute)); stalled || dur != 0 {
			t.Fatalf("poll 2 (t=-10m) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-1*time.Second)); stalled || dur != 0 {
			t.Fatalf("poll 3 (t=-1s) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(1*time.Second)); stalled || dur != 1*time.Second {
			t.Fatalf("poll 4 (t=+1s) = (%v, %v), want (false, 1s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(30*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 5 (t=+30s) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("backward_then_forward_jitter_does_not_false_stall", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-10*time.Minute)); stalled || dur != 0 {
			t.Fatalf("poll 2 (t=-10m) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(1*time.Second)); stalled || dur != 1*time.Second {
			t.Fatalf("poll 3 (t=+1s) = (%v, %v), want (false, 1s)", stalled, dur)
		}
	})

	t.Run("backward_then_exact_return_to_high_water_adds_zero", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-10*time.Minute)); stalled || dur != 0 {
			t.Fatalf("poll 2 (t=-10m) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 3 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
	})

	t.Run("prior_elapsed_preserved_across_backward_and_sub_high_water_recovery", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(10*time.Second)); stalled || dur != 10*time.Second {
			t.Fatalf("poll 2 (t=+10s) = (%v, %v), want (false, 10s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-10*time.Minute)); stalled || dur != 10*time.Second {
			t.Fatalf("poll 3 (t=-10m) = (%v, %v), want (false, 10s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(5*time.Second)); stalled || dur != 10*time.Second {
			t.Fatalf("poll 4 (t=+5s, below +10s high-water) = (%v, %v), want (false, 10s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(11*time.Second)); stalled || dur != 11*time.Second {
			t.Fatalf("poll 5 (t=+11s) = (%v, %v), want (false, 11s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(30*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 6 (t=+30s) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("backward_step_with_explicit_idle_age_preserves_high_water", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(snap, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0) = (%v, %v), want (false, 0)", stalled, dur)
		}
		withIdle := snap
		withIdle.LastActivityAgeSeconds = floatPtr(5.0)
		if stalled, dur := detector.Observe(withIdle, t0.Add(-10*time.Minute)); stalled || dur != 5*time.Second {
			t.Fatalf("poll 2 (t=-10m, idle=5s) = (%v, %v), want (false, 5s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(-1*time.Second)); stalled || dur != 5*time.Second {
			t.Fatalf("poll 3 (t=-1s, no idle) = (%v, %v), want (false, 5s)", stalled, dur)
		}
		if stalled, dur := detector.Observe(snap, t0.Add(25*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 4 (t=+25s, no idle) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("progress_at_backward_jitter_preserves_high_water", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 10,
		}, t0); stalled || dur != 0 {
			t.Fatalf("poll 1 (t=0, tok=10) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 20,
		}, t0.Add(-10*time.Minute)); stalled || dur != 0 {
			t.Fatalf("poll 2 (t=-10m, tok=20) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 20,
		}, t0.Add(-1*time.Second)); stalled || dur != 0 {
			t.Fatalf("poll 3 (t=-1s, tok=20) = (%v, %v), want (false, 0)", stalled, dur)
		}
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 20,
		}, t0.Add(30*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 4 (t=+30s, tok=20) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("go_monotonic_clock_and_assess_health_forward_stall", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		monoStart := time.Now()
		if stalled, dur := detector.Observe(snap, monoStart); stalled || dur != 0 {
			t.Fatalf("monotonic poll 1 = (%v, %v), want (false, 0)", stalled, dur)
		}
		if !strings.Contains(detector.lastObserved.String(), "m=") {
			t.Fatalf("expected lastObserved to retain Go monotonic clock reading, got %q", detector.lastObserved.String())
		}
		if stalled, dur := detector.Observe(snap, monoStart.Add(30*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("monotonic poll 2 (+30s) = (%v, %v), want (true, 30s)", stalled, dur)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"active_requests":1,"generating":1,"total_generated_tokens":42}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
			BaseURL:      srv.URL,
			StallTimeout: 30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXTelemetryClient: %v", err)
		}
		a1 := client.AssessHealth(context.Background())
		if !a1.Healthy || a1.Stalled || a1.ObservedAt.Location() != time.UTC {
			t.Fatalf("AssessHealth poll 1 unexpected: %+v", a1)
		}
		if !strings.Contains(client.detector.lastObserved.String(), "m=") {
			t.Fatalf("AssessHealth stripped monotonic clock reading: %q", client.detector.lastObserved.String())
		}
	})
}

func TestOMLXStallDetectorConcurrentRace(t *testing.T) {
	detector := NewOMLXStallDetector(30 * time.Second)
	base := time.Date(2026, 12, 27, 7, 30, 0, 0, time.UTC)

	var wg sync.WaitGroup
	for g := range 8 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 200 {
				ts := base.Add(time.Duration(i*5) * time.Second)
				switch (worker + i) % 5 {
				case 0:
					detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						OldestActiveSeconds:  95.0,
						TotalGeneratedTokens: uint64(i * 10),
					}, ts)
				case 1:
					detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:         1,
						GeneratingRequests:     1,
						OldestActiveSeconds:    95.0,
						LastActivityAgeSeconds: floatPtr(float64(i % 40)),
					}, ts)
				case 2:
					detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:         1,
						PrefillingRequests:     1,
						LastActivityAgeSeconds: floatPtr(math.NaN()),
						PrefillEntries: []OMLXPrefillEntry{{
							RequestID: fmt.Sprintf("req-%d", worker),
							Processed: int64(i * 64),
							Total:     16384,
							Phase:     "prefill",
						}},
					}, ts)
				case 3:
					detector.Observe(OMLXActivitySnapshot{ActiveRequests: 0}, ts)
				case 4:
					detector.Reset()
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestOMLXStallDetectorPrefillProgressHarmonization(t *testing.T) {
	now := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)

	t.Run("healthy_long_prefill_with_waiting_idle_isolation_never_false_stalls", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		steps := []struct {
			offset    time.Duration
			elapsed   float64
			processed int64
		}{
			{0 * time.Second, 5.0, 4096},
			{20 * time.Second, 25.0, 12288},
			{40 * time.Second, 45.0, 20480},
			{60 * time.Second, 65.0, 28672},
			{80 * time.Second, 85.0, 32768},
		}
		for i, step := range steps {
			ts := now.Add(step.offset)
			payload := fmt.Sprintf(`{
				"active_models": {
					"models": [{
						"id": "mlx-community/Qwen3.5-9B-oQ4e",
						"active_requests": 2,
						"waiting_requests": 1,
						"prefilling": [{
							"request_id": "req-long-prefill",
							"processed": %d,
							"total": 32768,
							"speed": 410.5,
							"phase": "prefill",
							"elapsed_seconds": %.1f
						}],
						"waiting": [{
							"elapsed_seconds": 95.0,
							"last_activity_age_seconds": 95.0
						}]
					}],
					"total_active_requests": 2,
					"total_waiting_requests": 1
				}
			}`, step.processed, step.elapsed)
			act, err := decodeOMLXActivity([]byte(payload), ts)
			if err != nil {
				t.Fatalf("step %d decodeOMLXActivity: %v", i, err)
			}
			if act.LastActivityAgeSeconds != nil {
				t.Fatalf("step %d LastActivityAgeSeconds = %v, want nil (waiting idle age must not leak)", i, *act.LastActivityAgeSeconds)
			}
			entry, ok := act.FindPrefill("req-long-prefill")
			if !ok || entry.Processed != step.processed || entry.Total != 32768 {
				t.Fatalf("step %d FindPrefill = (%+v, %v), want processed=%d total=32768", i, entry, ok, step.processed)
			}
			stalled, dur := detector.Observe(act, ts)
			if stalled || dur != 0 {
				t.Fatalf("step %d (+%v, processed=%d) = (%v, %v), want (false, 0)", i, step.offset, step.processed, stalled, dur)
			}
		}

		// Transition from prefilling to generating resets timer once, then tokens advance.
		genTS := now.Add(100 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:      1,
			GeneratingRequests:  1,
			OldestActiveSeconds: 105.0,
		}, genTS); stalled || dur != 0 {
			t.Fatalf("prefill -> generating transition = (%v, %v), want (false, 0)", stalled, dur)
		}
		tokTS := genTS.Add(15 * time.Second)
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			GeneratingRequests:   1,
			OldestActiveSeconds:  120.0,
			TotalGeneratedTokens: 32,
		}, tokTS); stalled || dur != 0 {
			t.Fatalf("first generated tokens = (%v, %v), want (false, 0)", stalled, dur)
		}
	})

	t.Run("wedged_prefill_stalls_promptly", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		snap := OMLXActivitySnapshot{
			ActiveRequests:      1,
			PrefillingRequests:  1,
			OldestActiveSeconds: 10.0,
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-wedged",
				Processed: 4096,
				Total:     32768,
				Phase:     "prefill",
			}},
		}
		if stalled, dur := detector.Observe(snap, now); stalled || dur != 0 {
			t.Fatalf("poll 1 = (%v, %v), want (false, 0)", stalled, dur)
		}
		snap.OldestActiveSeconds = 25.0
		if stalled, dur := detector.Observe(snap, now.Add(15*time.Second)); stalled || dur != 15*time.Second {
			t.Fatalf("poll 2 (+15s) = (%v, %v), want (false, 15s)", stalled, dur)
		}
		snap.OldestActiveSeconds = 40.0
		if stalled, dur := detector.Observe(snap, now.Add(30*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 3 (+30s) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("oscillating_flickering_and_unseen_prefill_entries_cannot_mask_stall", func(t *testing.T) {
		t.Run("same_request_oscillating_processed", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			for i, proc := range []int64{4096, 1000, 4096, 1000} {
				elapsed := time.Duration(i*10) * time.Second
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     1,
					PrefillingRequests: 1,
					PrefillEntries: []OMLXPrefillEntry{{
						RequestID: "req-osc",
						Processed: proc,
						Total:     8192,
					}},
				}, now.Add(elapsed))
				wantStalled := elapsed >= 30*time.Second
				if stalled != wantStalled || dur != elapsed {
					t.Fatalf("step %d (+%v, proc=%d) = (%v, %v), want (%v, %v)", i, elapsed, proc, stalled, dur, wantStalled, elapsed)
				}
			}
		})

		t.Run("flicker_absent_then_reappear_lower_then_prior_high", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			samples := [][]OMLXPrefillEntry{
				{{RequestID: "req-flicker", Processed: 4096, Total: 8192}},
				nil,
				{{RequestID: "req-flicker", Processed: 100, Total: 8192}},
				{{RequestID: "req-flicker", Processed: 4096, Total: 8192}},
			}
			for i, entries := range samples {
				elapsed := time.Duration(i*10) * time.Second
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     1,
					PrefillingRequests: 1,
					PrefillEntries:     entries,
				}, now.Add(elapsed))
				wantStalled := elapsed >= 30*time.Second
				if stalled != wantStalled || dur != elapsed {
					t.Fatalf("step %d (+%v) = (%v, %v), want (%v, %v)", i, elapsed, stalled, dur, wantStalled, elapsed)
				}
			}
		})

		t.Run("two_id_alternating_flicker_after_single_real_advance_stalls", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			samples := [][]OMLXPrefillEntry{
				{{RequestID: "req-a", Processed: 1000, Total: 4096}, {RequestID: "req-b", Processed: 100, Total: 4096}},
				{{RequestID: "req-b", Processed: 200, Total: 4096}}, // genuine advance on req-b resets timer at +10s
				{{RequestID: "req-a", Processed: 50, Total: 4096}, {RequestID: "req-b", Processed: 200, Total: 4096}},
				{{RequestID: "req-a", Processed: 1000, Total: 4096}},
				{{RequestID: "req-a", Processed: 1000, Total: 4096}, {RequestID: "req-b", Processed: 50, Total: 4096}},
				{{RequestID: "req-b", Processed: 200, Total: 4096}},
			}
			stalledAt := time.Duration(-1)
			for i, entries := range samples {
				elapsed := time.Duration(i*10) * time.Second
				stalled, _ := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     2,
					PrefillingRequests: 2,
					PrefillEntries:     entries,
				}, now.Add(elapsed))
				if stalled && stalledAt < 0 {
					stalledAt = elapsed
				}
				if stalledAt >= 0 && !stalled {
					t.Fatalf("step %d (+%v) cleared stall after stalling at %v", i, elapsed, stalledAt)
				}
			}
			if stalledAt != 40*time.Second {
				t.Fatalf("two-id alternating flicker first stalled at %v, want 40s (30s after single real advance at 10s)", stalledAt)
			}
		})

		t.Run("rotating_unseen_request_ids_without_progress_stalls", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			for i := range 4 {
				elapsed := time.Duration(i*10) * time.Second
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     1,
					PrefillingRequests: 1,
					PrefillEntries: []OMLXPrefillEntry{{
						RequestID: fmt.Sprintf("req-new-%d", i),
						Processed: 512,
						Total:     4096,
					}},
				}, now.Add(elapsed))
				wantStalled := elapsed >= 30*time.Second
				if stalled != wantStalled || dur != elapsed {
					t.Fatalf("step %d (+%v) = (%v, %v), want (%v, %v)", i, elapsed, stalled, dur, wantStalled, elapsed)
				}
			}
		})

		t.Run("duplicate_request_id_in_same_poll_never_fakes_advance", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			if stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     1,
				PrefillingRequests: 1,
			}, now); stalled || dur != 0 {
				t.Fatalf("poll 1 = (%v, %v), want (false, 0)", stalled, dur)
			}
			if stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     1,
				PrefillingRequests: 1,
				PrefillEntries: []OMLXPrefillEntry{
					{RequestID: "req-dup", Processed: 100, Total: 4096},
					{RequestID: "req-dup", Processed: 500, Total: 4096},
				},
			}, now.Add(30*time.Second)); !stalled || dur != 30*time.Second {
				t.Fatalf("duplicate first-sighting poll (+30s) = (%v, %v), want (true, 30s)", stalled, dur)
			}
		})

		t.Run("waiting_only_snapshot_ignores_stray_prefill_entries", func(t *testing.T) {
			detector := NewOMLXStallDetector(30 * time.Second)
			for i, proc := range []int64{100, 500, 1000, 2000} {
				elapsed := time.Duration(i*10) * time.Second
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:  1,
					WaitingRequests: 1,
					PrefillEntries: []OMLXPrefillEntry{{
						RequestID: "req-stray",
						Processed: proc,
						Total:     4096,
					}},
				}, now.Add(elapsed))
				wantStalled := elapsed >= 30*time.Second
				if stalled != wantStalled || dur != elapsed {
					t.Fatalf("step %d (+%v, proc=%d) = (%v, %v), want (%v, %v)", i, elapsed, proc, stalled, dur, wantStalled, elapsed)
				}
			}
		})
	})

	t.Run("explicit_wedged_idle_age_overrides_prefill_progress", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         2,
			PrefillingRequests:     1,
			GeneratingRequests:     1,
			LastActivityAgeSeconds: floatPtr(0.5),
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-prefill",
				Processed: 1000,
				Total:     8192,
			}},
		}, now); stalled {
			t.Fatal("initial healthy poll must not stall")
		}
		stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:         2,
			PrefillingRequests:     1,
			GeneratingRequests:     1,
			LastActivityAgeSeconds: floatPtr(45.0),
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-prefill",
				Processed: 4096,
				Total:     8192,
			}},
		}, now.Add(5*time.Second))
		if !stalled || dur != 45*time.Second {
			t.Fatalf("explicit wedged idle age 45s with advancing prefill = (%v, %v), want (true, 45s)", stalled, dur)
		}
	})

	t.Run("concurrent_token_drop_on_prefill_advance_does_not_leave_stale_free_rollover", func(t *testing.T) {
		detector := NewOMLXStallDetector(30 * time.Second)
		if stalled, _ := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       2,
			PrefillingRequests:   1,
			GeneratingRequests:   1,
			TotalGeneratedTokens: 500,
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-p2",
				Processed: 512,
				Total:     8192,
			}},
		}, now); stalled {
			t.Fatal("poll 1 must not stall")
		}
		// Sibling generating request finishes (tokens 500 -> 0) while req-p2 advances 512 -> 4096.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			PrefillingRequests:   1,
			TotalGeneratedTokens: 0,
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-p2",
				Processed: 4096,
				Total:     8192,
			}},
		}, now.Add(10*time.Second)); stalled || dur != 0 {
			t.Fatalf("poll 2 concurrent prefill advance + token drop = (%v, %v), want (false, 0)", stalled, dur)
		}
		// Now req-p2 wedges at 4096 / 0 tokens; must stall 30s later without a delayed free rollover.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:       1,
			PrefillingRequests:   1,
			TotalGeneratedTokens: 0,
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-p2",
				Processed: 4096,
				Total:     8192,
			}},
		}, now.Add(40*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("poll 3 wedged after concurrent drop (+30s) = (%v, %v), want (true, 30s)", stalled, dur)
		}
	})

	t.Run("clone_activity_snapshot_deep_copies_prefill_entries", func(t *testing.T) {
		src := &OMLXActivitySnapshot{
			ActiveRequests:         1,
			PrefillingRequests:     1,
			LastActivityAgeSeconds: floatPtr(0.5),
			PrefillEntries: []OMLXPrefillEntry{{
				RequestID: "req-1",
				ModelID:   "m1",
				Processed: 1200,
				Total:     4000,
			}},
		}
		cloned := cloneOMLXActivitySnapshot(src)
		if cloned == nil || len(cloned.PrefillEntries) != 1 {
			t.Fatalf("unexpected clone: %+v", cloned)
		}
		cloned.PrefillEntries[0].Processed = 9999
		if src.PrefillEntries[0].Processed != 1200 {
			t.Fatalf("mutating cloned PrefillEntries mutated source: %+v", src.PrefillEntries)
		}
	})
}

func TestOMLXStallDetectorBoundedFlappingPrefillDoesNotPreventStall(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

	t.Run("flapping_generated_and_prefill_cycle_stalls_promptly_and_never_recovers", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		cycle := []OMLXActivitySnapshot{
			{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: 500,
			},
			{
				ActiveRequests:       1,
				PrefillingRequests:   1,
				TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{{
					RequestID: "p",
					Processed: 1000,
					Total:     8192,
				}},
			},
			{
				ActiveRequests:       2,
				PrefillingRequests:   1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: 100,
				PrefillEntries: []OMLXPrefillEntry{{
					RequestID: "p",
					Processed: 1000,
					Total:     8192,
				}},
			},
			{
				ActiveRequests:       1,
				PrefillingRequests:   1,
				TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{{
					RequestID: "p",
					Processed: 2000,
					Total:     8192,
				}},
			},
		}

		firstStall := time.Duration(-1)
		for step := 0; step <= 400; step++ {
			elapsed := time.Duration(step*10) * time.Second
			stalled, _ := detector.Observe(cycle[step%len(cycle)], now.Add(elapsed))

			switch step {
			case 3:
				if detector.postRolloverMonotoneIncreases != 0 {
					t.Fatalf("step 3 (+30s): postRolloverMonotoneIncreases = %d, want 0 after token drop", detector.postRolloverMonotoneIncreases)
				}
				if detector.rolloverArmed {
					t.Fatal("step 3 (+30s): rolloverArmed = true, want false")
				}
				if detector.lastGeneratedTokens != 0 {
					t.Fatalf("step 3 (+30s): lastGeneratedTokens = %d, want 0", detector.lastGeneratedTokens)
				}
				if got := detector.lastPrefillProcessed["p"].maxProcessed; got != 2000 {
					t.Fatalf("step 3 (+30s): tracked prefill peak = %d, want 2000", got)
				}
			case 4:
				if detector.rolloverArmed {
					t.Fatal("step 4 (+40s): rolloverArmed = true, want false (streak must not carry across drop)")
				}
				if detector.postRolloverMonotoneIncreases != 1 {
					t.Fatalf("step 4 (+40s): postRolloverMonotoneIncreases = %d, want 1", detector.postRolloverMonotoneIncreases)
				}
				if got := detector.lastPrefillProcessed["p"].maxProcessed; got != 2000 {
					t.Fatalf("step 4 (+40s): absent prefill peak forgotten, got %d, want 2000", got)
				}
			}

			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): flapping cycle cleared stall after stalling at %v", step, elapsed, firstStall)
			}
		}
		if firstStall != 70*time.Second {
			t.Fatalf("flapping generated/prefill cycle first stalled at %v, want 70s", firstStall)
		}
	})

	t.Run("bounded_bounce_400_100_200_400_in_prefill_and_disarmed_generated_stalls", func(t *testing.T) {
		t.Parallel()
		// Prefill bouncing 400 -> 100 -> 200 -> 400 without exceeding peak 400 stalls at 30s.
		prefillDet := NewOMLXStallDetector(30 * time.Second)
		prefillSeq := []int64{400, 100, 200, 400, 100, 200, 400}
		prefillFirstStall := time.Duration(-1)
		for i, proc := range prefillSeq {
			elapsed := time.Duration(i*10) * time.Second
			stalled, _ := prefillDet.Observe(OMLXActivitySnapshot{
				ActiveRequests:     1,
				PrefillingRequests: 1,
				PrefillEntries: []OMLXPrefillEntry{{
					RequestID: "req-bounce",
					Processed: proc,
					Total:     4096,
				}},
			}, now.Add(elapsed))
			if stalled && prefillFirstStall < 0 {
				prefillFirstStall = elapsed
			}
			if prefillFirstStall >= 0 && !stalled {
				t.Fatalf("prefill bounce step %d (+%v, proc=%d) cleared stall after %v", i, elapsed, proc, prefillFirstStall)
			}
		}
		if prefillFirstStall != 30*time.Second {
			t.Fatalf("prefill bounce first stalled at %v, want 30s", prefillFirstStall)
		}

		// Once rollover is disarmed at peak 400 (400 -> 100 -> 400), subsequent
		// 100 -> 200 -> 400 bounces never exceed peak 400 and stall cleanly.
		genDet := NewOMLXStallDetector(30 * time.Second)
		genSeq := []uint64{400, 100, 400, 100, 200, 400, 100, 200, 400}
		genFirstStall := time.Duration(-1)
		for i, tokens := range genSeq {
			elapsed := time.Duration(i*10) * time.Second
			stalled, _ := genDet.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: tokens,
			}, now.Add(elapsed))
			if stalled && genFirstStall < 0 {
				genFirstStall = elapsed
			}
			if genFirstStall >= 0 && !stalled {
				t.Fatalf("generated bounce step %d (+%v, tokens=%d) cleared stall after %v", i, elapsed, tokens, genFirstStall)
			}
		}
		if genFirstStall != 50*time.Second {
			t.Fatalf("disarmed generated bounce first stalled at %v, want 50s", genFirstStall)
		}
	})
}

func TestOMLXStallDetectorConsecutiveSiblingFinishesDuringPrefillThenGenerates(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 9, 15, 0, 0, time.UTC)

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("timeout_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			steps := []struct {
				offset time.Duration
				act    OMLXActivitySnapshot
			}{
				// t=0: Siblings A and B generating (1000 total tokens), C prefilling at 1000.
				{0 * time.Second, OMLXActivitySnapshot{
					ActiveRequests:       3,
					PrefillingRequests:   1,
					GeneratingRequests:   2,
					TotalGeneratedTokens: 1000,
					PrefillEntries:       []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
				}},
				// t=10: Sibling A finishes (1000 -> 100), consuming the single rollover arm.
				{10 * time.Second, OMLXActivitySnapshot{
					ActiveRequests:       2,
					PrefillingRequests:   1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: 100,
					PrefillEntries:       []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
				}},
				// t=20: Sibling B generates (100 -> 110), streak=1 while rollover remains disarmed.
				{20 * time.Second, OMLXActivitySnapshot{
					ActiveRequests:       2,
					PrefillingRequests:   1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: 110,
					PrefillEntries:       []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
				}},
				// t=30: Sibling B finishes (110 -> 0) while C makes confirmed prefill progress.
				{30 * time.Second, OMLXActivitySnapshot{
					ActiveRequests:       1,
					PrefillingRequests:   1,
					GeneratingRequests:   0,
					TotalGeneratedTokens: 0,
					PrefillEntries:       []OMLXPrefillEntry{{RequestID: "req-c", Processed: 2000, Total: 16384}},
				}},
				// t=40: C continues prefilling.
				{40 * time.Second, OMLXActivitySnapshot{
					ActiveRequests:       1,
					PrefillingRequests:   1,
					GeneratingRequests:   0,
					TotalGeneratedTokens: 0,
					PrefillEntries:       []OMLXPrefillEntry{{RequestID: "req-c", Processed: 4000, Total: 16384}},
				}},
			}

			for i, step := range steps {
				stalled, dur := detector.Observe(step.act, now.Add(step.offset))
				if stalled || dur != 0 {
					t.Fatalf("setup step %d (+%v) = (%v, %v), want (false, 0)", i, step.offset, stalled, dur)
				}
				if i == 3 {
					if detector.lastGeneratedTokens != 0 {
						t.Fatalf("after sibling B exit during C prefill: lastGeneratedTokens = %d, want 0", detector.lastGeneratedTokens)
					}
					if detector.rolloverArmed {
						t.Fatal("after sibling B exit during C prefill: rolloverArmed = true, want false")
					}
					if detector.postRolloverMonotoneIncreases != 0 {
						t.Fatalf("after sibling B exit during C prefill: postRolloverMonotoneIncreases = %d, want 0", detector.postRolloverMonotoneIncreases)
					}
				}
			}

			// t=50..170: C transitions from prefill into live generation (1 -> 11 -> 21 -> ... -> 121).
			for i := range 13 {
				offset := time.Duration(50+i*10) * time.Second
				tokens := uint64(1 + i*10)
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:       1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: tokens,
				}, now.Add(offset))
				if stalled || dur != 0 {
					t.Fatalf("C generation step %d (+%v, tokens=%d) false-stalled: (%v, %v)", i, offset, tokens, stalled, dur)
				}
			}
		})
	}

	t.Run("rebase_does_not_rearm_rollover_for_subsequent_non_advancing_drop", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		setup := []OMLXActivitySnapshot{
			{
				ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
			},
			{
				ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
			},
			{
				ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
			},
			{
				ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 2000, Total: 16384}},
			},
			// t=40: C emits a single increase (0 -> 50); rollover must still be disarmed.
			{
				ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 50,
			},
		}
		for i, snap := range setup {
			stalled, dur := detector.Observe(snap, now.Add(time.Duration(i*10)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("setup step %d = (%v, %v), want (false, 0)", i, stalled, dur)
			}
		}
		if detector.rolloverArmed {
			t.Fatal("after single token increase following prefill rebase: rolloverArmed = true, want false")
		}

		// Subsequent non-advancing drop/oscillation 10 -> 50 -> 10 -> 50 must be rejected and stall at +70s.
		osc := []uint64{10, 50, 10, 50}
		for i, tokens := range osc {
			offset := time.Duration(50+i*10) * time.Second
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: tokens,
			}, now.Add(offset))
			wantElapsed := time.Duration((i+1)*10) * time.Second
			wantStalled := wantElapsed >= 30*time.Second
			if stalled != wantStalled || dur != wantElapsed {
				t.Fatalf("osc step %d (+%v, tokens=%d) = (%v, %v), want (%v, %v)", i, offset, tokens, stalled, dur, wantStalled, wantElapsed)
			}
		}
	})

	t.Run("delayed_prefill_advance_after_rejected_sibling_drop_recovers_cleanly", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		// t=0..20: A finishes (1000->100), B generates (100->110).
		for i, tok := range []uint64{1000, 100, 110} {
			if stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: tok,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
			}, now.Add(time.Duration(i*10)*time.Second)); stalled || dur != 0 {
				t.Fatalf("step %d = (%v, %v), want (false, 0)", i, stalled, dur)
			}
		}
		// t=30: B finishes (110 -> 0) before C's prefill reports a new chunk -> rejected drop (+10s).
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests: 1, PrefillingRequests: 1, TotalGeneratedTokens: 0,
			PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
		}, now.Add(30*time.Second)); stalled || dur != 10*time.Second {
			t.Fatalf("t=30 rejected drop = (%v, %v), want (false, 10s)", stalled, dur)
		}
		// t=40: C reports prefill progress (1000 -> 2000) -> rebases lastGeneratedTokens to 0.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests: 1, PrefillingRequests: 1, TotalGeneratedTokens: 0,
			PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 2000, Total: 16384}},
		}, now.Add(40*time.Second)); stalled || dur != 0 {
			t.Fatalf("t=40 delayed prefill advance = (%v, %v), want (false, 0)", stalled, dur)
		}
		// t=50..110: C enters generation and emits tokens cleanly.
		for i := range 7 {
			offset := time.Duration(50+i*10) * time.Second
			if stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: uint64(1 + i*10),
			}, now.Add(offset)); stalled || dur != 0 {
				t.Fatalf("t=%v C generation = (%v, %v), want (false, 0)", offset, stalled, dur)
			}
		}
	})
}

func TestOMLXStallDetectorPrefillChurnBeyond256StillTracksActiveRequest(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 9, 30, 0, 0, time.UTC)

	t.Run("257th_active_prefill_evicts_oldest_absent_and_stays_healthy_end_to_end", func(t *testing.T) {
		t.Parallel()
		var (
			mu         sync.Mutex
			activeReq  = 2
			genTokens  uint64
			prefillReq string
			prefillPos int64
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/activity":
				mu.Lock()
				act := activeReq
				tok := genTokens
				pid := prefillReq
				pos := prefillPos
				mu.Unlock()
				model := map[string]any{
					"id":              "Qwen3.5-9B-MLX-4bit",
					"active_requests": act,
					"prefilling": []map[string]any{{
						"request_id": pid,
						"processed":  pos,
						"total":      8192,
						"phase":      "prefill",
					}},
				}
				if tok > 0 {
					model["generating"] = []map[string]any{{
						"generated_tokens": tok,
					}}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"active_models": map[string]any{
						"models":                []map[string]any{model},
						"total_active_requests": act,
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		curNow := now
		client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
			BaseURL:      srv.URL,
			StallTimeout: 30 * time.Second,
			Now:          func() time.Time { return curNow },
		})
		if err != nil {
			t.Fatalf("NewOMLXTelemetryClient: %v", err)
		}

		// 256 distinct prefill request IDs (p0..p255) enter and leave over time without
		// a full server idle gap while concurrent generation advances.
		for i := range maxOMLXTrackedPrefillEntries {
			mu.Lock()
			activeReq = 2
			genTokens = uint64((i + 1) * 10)
			prefillReq = fmt.Sprintf("p%d", i)
			prefillPos = 512
			mu.Unlock()
			curNow = curNow.Add(5 * time.Second)
			a := client.AssessHealth(context.Background())
			if !a.Healthy || a.Stalled {
				t.Fatalf("churn step %d (p%d) unexpected stall: %+v", i, i, a)
			}
		}

		client.detector.mu.Lock()
		mapLenBefore := len(client.detector.lastPrefillProcessed)
		client.detector.mu.Unlock()
		if mapLenBefore != maxOMLXTrackedPrefillEntries {
			t.Fatalf("tracked prefill map len after 256 churn IDs = %d, want %d", mapLenBefore, maxOMLXTrackedPrefillEntries)
		}

		// Now the 257th active prefill request (p256) arrives alone (gen=0) and
		// legitimately advances every 5s (0 -> 256 -> ... -> 1792) past the 30s timeout.
		for step := 0; step <= 7; step++ {
			mu.Lock()
			activeReq = 1
			genTokens = 0
			prefillReq = "p256"
			prefillPos = int64(step * 256)
			mu.Unlock()
			curNow = curNow.Add(5 * time.Second)
			a := client.AssessHealth(context.Background())
			if !a.Healthy || a.Stalled || a.Reason != OMLXHealthReasonOK {
				t.Fatalf("p256 step %d (processed=%d) falsely killed: %+v", step, step*256, a)
			}
			client.detector.mu.Lock()
			_, tracked := client.detector.lastPrefillProcessed["p256"]
			_, oldestEvicted := client.detector.lastPrefillProcessed["p0"]
			mapLen := len(client.detector.lastPrefillProcessed)
			client.detector.mu.Unlock()
			if !tracked {
				t.Fatalf("p256 step %d: p256 not tracked in lastPrefillProcessed", step)
			}
			if oldestEvicted {
				t.Fatalf("p256 step %d: oldest absent ID p0 should have been evicted", step)
			}
			if mapLen > maxOMLXTrackedPrefillEntries {
				t.Fatalf("p256 step %d: map len %d exceeded cap %d", step, mapLen, maxOMLXTrackedPrefillEntries)
			}
		}
	})

	t.Run("long_running_active_prefill_protected_from_eviction_during_churn", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		for i := range maxOMLXTrackedPrefillEntries + 64 {
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       3,
				PrefillingRequests:   2,
				GeneratingRequests:   1,
				TotalGeneratedTokens: uint64(i + 1),
				PrefillEntries: []OMLXPrefillEntry{
					{RequestID: "p-long", Processed: 1024, Total: 32768},
					{RequestID: fmt.Sprintf("p-churn-%d", i), Processed: 256, Total: 4096},
				},
			}, now.Add(time.Duration(i*5)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("churn poll %d = (%v, %v), want (false, 0)", i, stalled, dur)
			}
		}
		if _, ok := detector.lastPrefillProcessed["p-long"]; !ok {
			t.Fatal("continuously active p-long was evicted during sibling churn")
		}
		if len(detector.lastPrefillProcessed) > maxOMLXTrackedPrefillEntries {
			t.Fatalf("map len %d exceeded cap %d", len(detector.lastPrefillProcessed), maxOMLXTrackedPrefillEntries)
		}

		// Once generation stops, p-long's monotonic prefill advances keep it healthy.
		baseOffset := time.Duration((maxOMLXTrackedPrefillEntries+64)*5) * time.Second
		for step := 1; step <= 8; step++ {
			offset := baseOffset + time.Duration(step*5)*time.Second
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				PrefillingRequests:   1,
				TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{
					{RequestID: "p-long", Processed: int64(1024 + step*512), Total: 32768},
				},
			}, now.Add(offset))
			if stalled || dur != 0 {
				t.Fatalf("p-long advance step %d = (%v, %v), want (false, 0)", step, stalled, dur)
			}
		}
	})

	t.Run("ten_thousand_unique_prefill_ids_cap_memory_at_256_and_clear_on_idle_or_reset", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		peakLen := 0
		firstStall := time.Duration(-1)

		for i := range 10000 {
			elapsed := time.Duration(i) * time.Second
			stalled, _ := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     1,
				PrefillingRequests: 1,
				PrefillEntries: []OMLXPrefillEntry{{
					RequestID: fmt.Sprintf("uniq-%d", i),
					Processed: 512,
					Total:     4096,
				}},
			}, now.Add(elapsed))
			if n := len(detector.lastPrefillProcessed); n > peakLen {
				peakLen = n
			}
			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): unseen unique ID cleared stall after %v", i, elapsed, firstStall)
			}
		}
		if peakLen != maxOMLXTrackedPrefillEntries {
			t.Fatalf("peak tracked prefill map len across 10,000 IDs = %d, want %d", peakLen, maxOMLXTrackedPrefillEntries)
		}
		if firstStall != 30*time.Second {
			t.Fatalf("10,000 non-advancing unique IDs first stalled at %v, want 30s", firstStall)
		}

		// Full idle clears the entire tracked prefill map.
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{ActiveRequests: 0}, now.Add(10001*time.Second)); stalled || dur != 0 {
			t.Fatalf("idle poll = (%v, %v), want (false, 0)", stalled, dur)
		}
		if len(detector.lastPrefillProcessed) != 0 {
			t.Fatalf("tracked prefill map len after idle = %d, want 0", len(detector.lastPrefillProcessed))
		}

		// Explicit Reset also clears the entire tracked prefill map.
		detector.Observe(OMLXActivitySnapshot{
			ActiveRequests:     1,
			PrefillingRequests: 1,
			PrefillEntries:     []OMLXPrefillEntry{{RequestID: "after-idle", Processed: 100, Total: 1000}},
		}, now.Add(10002*time.Second))
		if len(detector.lastPrefillProcessed) != 1 {
			t.Fatalf("tracked prefill map len before Reset = %d, want 1", len(detector.lastPrefillProcessed))
		}
		detector.Reset()
		if len(detector.lastPrefillProcessed) != 0 {
			t.Fatalf("tracked prefill map len after Reset = %d, want 0", len(detector.lastPrefillProcessed))
		}
	})
}

func TestOMLXStallDetectorWaitQueueGeneratedTokensIgnored(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	cases := []struct {
		name      string
		buildJSON func(step int) string
		wantTok   uint64
		wantWait  int
	}{
		{
			name: "flat_top_level_waiting_array_only",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"waiting": [{"request_id": "w1", "generated_tokens": %d, "processed": %d, "total": 4096}]
				}`, (step+1)*100, (step+1)*256)
			},
			wantTok:  0,
			wantWait: 1,
		},
		{
			name: "flat_top_level_queued_array_with_wedged_generating",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"queued": [{"request_id": "q1", "generated_tokens": %d}],
					"generating": [{"request_id": "g1", "generated_tokens": 50}]
				}`, (step+1)*100)
			},
			wantTok:  50,
			wantWait: 1,
		},
		{
			name: "flat_requests_waiting_and_conflicting_status_with_wedged_generating",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"requests": [
						{"request_id": "w1", "state": "running", "phase": "waiting", "generated_tokens": %d, "processed": %d, "total": 4096},
						{"request_id": "q2", "status": "queued", "generated_tokens": %d},
						{"request_id": "g1", "state": "generating", "generated_tokens": 75}
					]
				}`, (step+1)*100, (step+1)*256, (step+1)*50)
			},
			wantTok:  75,
			wantWait: 2,
		},
		{
			name: "nested_active_models_waiting_and_queued_only",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"active_models": {
						"models": [{
							"id": "Qwen3.5-9B-MLX-4bit",
							"waiting": [{"request_id": "w1", "generated_tokens": %d, "processed": %d, "total": 4096}],
							"queued": [{"request_id": "q1", "generated_tokens": %d}]
						}]
					}
				}`, (step+1)*100, (step+1)*256, (step+1)*200)
			},
			wantTok:  0,
			wantWait: 2,
		},
		{
			name: "nested_active_models_waiting_advancing_behind_wedged_generating",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"active_models": {
						"models": [{
							"id": "Qwen3.5-9B-MLX-4bit",
							"generating": [{"request_id": "g1", "generated_tokens": 120}],
							"waiting": [{"request_id": "w1", "generated_tokens": %d}],
							"queued": [{"request_id": "q1", "generated_tokens": %d}]
						}]
					}
				}`, (step+1)*100, (step+1)*300)
			},
			wantTok:  120,
			wantWait: 2,
		},
		{
			name: "mixed_top_level_flat_and_nested_waiting_queues_with_wedged_generating",
			buildJSON: func(step int) string {
				return fmt.Sprintf(`{
					"waiting": [{"request_id": "w-top", "generated_tokens": %d}],
					"requests": [{"request_id": "w-flat", "status": "pending", "generated_tokens": %d}],
					"active_models": {
						"models": [{
							"id": "Qwen3.5-9B-MLX-4bit",
							"waiting": [{"request_id": "w-nested", "generated_tokens": %d}],
							"generating": [{"request_id": "g1", "generated_tokens": 90}]
						}]
					}
				}`, (step+1)*100, (step+1)*200, (step+1)*300)
			},
			wantTok:  90,
			wantWait: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(30 * time.Second)
			firstStall := time.Duration(-1)

			// Poll every 10s through 400s; queued generated_tokens must never mask stall.
			for step := 0; step <= 40; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				act, err := decodeOMLXActivity([]byte(tc.buildJSON(step)), ts)
				if err != nil {
					t.Fatalf("step %d decodeOMLXActivity: %v", step, err)
				}
				if act.TotalGeneratedTokens != tc.wantTok {
					t.Fatalf("step %d TotalGeneratedTokens = %d, want %d", step, act.TotalGeneratedTokens, tc.wantTok)
				}
				if act.WaitingRequests < tc.wantWait {
					t.Fatalf("step %d WaitingRequests = %d, want >= %d", step, act.WaitingRequests, tc.wantWait)
				}
				if len(act.PrefillEntries) != 0 {
					t.Fatalf("step %d waiting/queued items leaked into PrefillEntries: %+v", step, act.PrefillEntries)
				}
				for _, ge := range act.generatingEntries {
					if strings.HasPrefix(ge.requestID, "w") || strings.HasPrefix(ge.requestID, "q") {
						t.Fatalf("step %d waiting/queued item %q leaked into generatingEntries", step, ge.requestID)
					}
				}
				stalled, _ := detector.Observe(act, ts)
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("step %d (+%v): waiting-queue tokens cleared stall after %v", step, elapsed, firstStall)
				}
			}
			if firstStall != 30*time.Second {
				t.Fatalf("first stall = %v, want 30s", firstStall)
			}
		})
	}

	t.Run("direct_go_waiting_only_increasing_tokens_ignored", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		firstStall := time.Duration(-1)
		for step := 0; step <= 40; step++ {
			elapsed := time.Duration(step*10) * time.Second
			stalled, _ := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:       2,
				WaitingRequests:      2,
				TotalGeneratedTokens: uint64((step + 1) * 100),
			}, now.Add(elapsed))
			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): waiting-only tokens cleared stall after %v", step, elapsed, firstStall)
			}
		}
		if firstStall != 30*time.Second {
			t.Fatalf("waiting-only direct Go snapshot first stalled at %v, want 30s", firstStall)
		}
	})
}

func TestOMLXStallDetectorSiblingHandoffPlateauAndUnsampledExit(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 10, 15, 0, 0, time.UTC)

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, mode := range []string{"plateauAtExit", "unsampledExit"} {
			t.Run(fmt.Sprintf("direct_%s_%s", mode, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				setup := []OMLXActivitySnapshot{
					// t=0: Siblings A & B generating (1000), C prefilling at 1000.
					{
						ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000,
						PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
					},
					// t=10: Sibling A exits (1000 -> 100), disarming rollover.
					{
						ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100,
						PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
					},
					// t=20: Sibling B advances (100 -> 110); rollover remains disarmed.
					{
						ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110,
						PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
					},
				}
				if mode == "plateauAtExit" {
					// t=30: Sibling B exits (110 -> 0) while C's prefill plateaus at 1000.
					setup = append(setup, OMLXActivitySnapshot{
						ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0,
						PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
					})
				}

				for i, snap := range setup {
					elapsed := time.Duration(i*10) * time.Second
					if stalled, dur := detector.Observe(snap, now.Add(elapsed)); stalled {
						t.Fatalf("setup step %d (+%v) false-stalled (dur=%v)", i, elapsed, dur)
					}
				}

				// C exits prefill and generates 1 -> 11 -> 21 -> ... -> 121.
				startStep := len(setup)
				for i := range 13 {
					elapsed := time.Duration((startStep+i)*10) * time.Second
					tokens := uint64(1 + i*10)
					stalled, dur := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if stalled {
						t.Fatalf("%s step %d (+%v, tokens=%d) false-stalled with dur=%v", mode, i, elapsed, tokens, dur)
					}
					if i == 0 && detector.rolloverArmed {
						t.Fatalf("%s handoff poll (+%v): rolloverArmed = true, want false", mode, elapsed)
					}
					if i >= 1 && dur != 0 {
						t.Fatalf("%s step %d (+%v, tokens=%d): dur = %v, want 0", mode, i, elapsed, tokens, dur)
					}
				}
			})

			t.Run(fmt.Sprintf("json_ids_%s_%s", mode, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				payloads := []string{
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-a","generated_tokens":900},{"request_id":"req-b","generated_tokens":100}],"prefilling":[{"request_id":"req-c","processed":1000,"total":16384}]}]}}`,
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-b","generated_tokens":100}],"prefilling":[{"request_id":"req-c","processed":1000,"total":16384}]}]}}`,
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-b","generated_tokens":110}],"prefilling":[{"request_id":"req-c","processed":1000,"total":16384}]}]}}`,
				}
				if mode == "plateauAtExit" {
					payloads = append(payloads, `{"active_models":{"models":[{"id":"m","generating":[],"prefilling":[{"request_id":"req-c","processed":1000,"total":16384}]}]}}`)
				}
				for i := range 13 {
					payloads = append(payloads, fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-c","generated_tokens":%d}]}]}}`, 1+i*10))
				}

				handoffIdx := 3
				if mode == "plateauAtExit" {
					handoffIdx = 4
				}
				for i, body := range payloads {
					elapsed := time.Duration(i*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity([]byte(body), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", i, err)
					}
					stalled, dur := detector.Observe(act, ts)
					if stalled {
						t.Fatalf("json %s step %d (+%v) false-stalled (dur=%v)", mode, i, elapsed, dur)
					}
					if i == handoffIdx && detector.rolloverArmed {
						t.Fatalf("json %s handoff step %d: rolloverArmed = true, want false", mode, i)
					}
				}
			})
		}
	}

	t.Run("handoff_without_new_tokens_and_flapping_same_id_still_stall", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		// Setup: A exits (1000->100), B advances (100->110), B exits with C plateau (0).
		seq := []OMLXActivitySnapshot{
			{ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			{ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
		}
		for i, snap := range seq {
			if stalled, _ := detector.Observe(snap, now.Add(time.Duration(i*10)*time.Second)); stalled {
				t.Fatalf("setup step %d unexpected stall", i)
			}
		}
		// t=40: C hands off to generating at 1 token (rebases watermark to 1, does NOT reset timer).
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 1,
		}, now.Add(40*time.Second)); stalled || dur != 20*time.Second {
			t.Fatalf("handoff at t=40s = (%v, %v), want (false, 20s)", stalled, dur)
		}
		if !detector.lastPrefillProcessed["req-c"].handedOff {
			t.Fatal("expected req-c.handedOff = true after handoff")
		}
		// t=50: stuck at 1 token -> must stall at 50s (30s after t=20s).
		if stalled, dur := detector.Observe(OMLXActivitySnapshot{
			ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 1,
		}, now.Add(50*time.Second)); !stalled || dur != 30*time.Second {
			t.Fatalf("wedged after handoff at t=50s = (%v, %v), want (true, 30s)", stalled, dur)
		}
		// Flapping req-c back into prefill and out again must NOT grant a second handoff or clear stall.
		for step := 6; step <= 12; step++ {
			var snap OMLXActivitySnapshot
			if step%2 == 0 {
				snap = OMLXActivitySnapshot{
					ActiveRequests: 1, PrefillingRequests: 1, TotalGeneratedTokens: 0,
					PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
				}
			} else {
				snap = OMLXActivitySnapshot{
					ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 1,
				}
			}
			if stalled, _ := detector.Observe(snap, now.Add(time.Duration(step*10)*time.Second)); !stalled {
				t.Fatalf("step %d: flapping req-c cleared stall after one-shot handoff", step)
			}
		}
	})
}

func TestOMLXStallDetectorSameIDBounceDoesNotRearm(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 10, 30, 0, 0, time.UTC)

	t.Run("json_same_generating_id_400_100_200_400_stalls_without_rearm", func(t *testing.T) {
		t.Parallel()
		for _, withPrefillDrops := range []bool{false, true} {
			name := "gen_only"
			if withPrefillDrops {
				name = "gen_and_prefill_drops"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(30 * time.Second)
				genCycle := []uint64{400, 100, 200}
				prefillCycle := []int64{2000, 1000, 1500}
				firstStall := time.Duration(-1)

				// Run through 4000s (400 polls): must stall at 30s with 0 rearms.
				for step := 0; step <= 400; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					idx := step % len(genCycle)
					var body string
					if withPrefillDrops {
						body = fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-g1","generated_tokens":%d}],"prefilling":[{"request_id":"p","processed":%d,"total":4096}]}]}}`,
							genCycle[idx], prefillCycle[idx])
					} else {
						body = fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"req-g1","generated_tokens":%d}]}]}}`,
							genCycle[idx])
					}
					act, err := decodeOMLXActivity([]byte(body), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					stalled, _ := detector.Observe(act, ts)
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("step %d (+%v): same-ID bounce cleared stall after %v", step, elapsed, firstStall)
					}
				}
				if firstStall != 30*time.Second {
					t.Fatalf("same-ID JSON bounce first stalled at %v, want 30s", firstStall)
				}
			})
		}
	})

	t.Run("direct_go_regressing_prefill_400_100_200_bounce_stalls_through_4000s", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		cycle := []OMLXActivitySnapshot{
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 400, PrefillEntries: []OMLXPrefillEntry{{RequestID: "p", Processed: 2000, Total: 4096}}},
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "p", Processed: 1000, Total: 4096}}},
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 200, PrefillEntries: []OMLXPrefillEntry{{RequestID: "p", Processed: 1500, Total: 4096}}},
		}
		firstStall := time.Duration(-1)
		for step := 0; step <= 400; step++ {
			elapsed := time.Duration(step*10) * time.Second
			stalled, _ := detector.Observe(cycle[step%len(cycle)], now.Add(elapsed))
			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): regressing prefill bounce cleared stall after %v", step, elapsed, firstStall)
			}
		}
		if firstStall != 30*time.Second {
			t.Fatalf("direct Go regressing prefill bounce first stalled at %v, want 30s", firstStall)
		}
	})

	t.Run("direct_go_constant_prefill_and_pure_aggregate_400_100_200_bounce_stalls_through_4000s", func(t *testing.T) {
		t.Parallel()
		for _, withPrefill := range []bool{false, true} {
			name := "pure_aggregate"
			if withPrefill {
				name = "constant_prefill"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(30 * time.Second)
				tokCycle := []uint64{400, 100, 200}
				firstStall := time.Duration(-1)
				for step := 0; step <= 400; step++ {
					elapsed := time.Duration(step*10) * time.Second
					snap := OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokCycle[step%len(tokCycle)],
					}
					if withPrefill {
						snap.ActiveRequests = 2
						snap.PrefillingRequests = 1
						snap.PrefillEntries = []OMLXPrefillEntry{{RequestID: "p", Processed: 2000, Total: 4096}}
					}
					stalled, _ := detector.Observe(snap, now.Add(elapsed))
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("step %d (+%v): 400->100->200 bounce cleared stall after %v", step, elapsed, firstStall)
					}
				}
				if firstStall < 0 || firstStall > 60*time.Second {
					t.Fatalf("400->100->200 bounce first stalled at %v, want <= 60s", firstStall)
				}
			})
		}
	})

	t.Run("genuine_multi_turn_aggregate_and_distinct_json_ids_stay_healthy", func(t *testing.T) {
		t.Parallel()
		// Aggregate-only back-to-back turns: 500 -> 10 -> 20 -> 30 -> 5 -> 15 -> 25.
		aggDet := NewOMLXStallDetector(30 * time.Second)
		for i, tok := range []uint64{500, 10, 20, 30, 5, 15, 25} {
			stalled, dur := aggDet.Observe(OMLXActivitySnapshot{
				ActiveRequests:       1,
				GeneratingRequests:   1,
				TotalGeneratedTokens: tok,
			}, now.Add(time.Duration(i*15)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("aggregate turn step %d (tokens=%d) = (%v, %v), want (false, 0)", i, tok, stalled, dur)
			}
		}

		// Distinct JSON generating request_ids back-to-back.
		jsonDet := NewOMLXStallDetector(30 * time.Second)
		turns := []struct {
			id  string
			tok uint64
		}{
			{"g1", 400},
			{"g2", 10},
			{"g2", 20},
			{"g2", 30},
			{"g3", 5},
			{"g3", 15},
			{"g3", 25},
		}
		for i, turn := range turns {
			ts := now.Add(time.Duration(i*15) * time.Second)
			body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":%q,"generated_tokens":%d}]}]}}`, turn.id, turn.tok)
			act, err := decodeOMLXActivity([]byte(body), ts)
			if err != nil {
				t.Fatalf("step %d decode: %v", i, err)
			}
			if stalled, dur := jsonDet.Observe(act, ts); stalled || dur != 0 {
				t.Fatalf("distinct JSON ID step %d (%s=%d) = (%v, %v), want (false, 0)", i, turn.id, turn.tok, stalled, dur)
			}
		}
	})
}

func TestOMLXStallDetectorRotatingSingleSightingPrefillCannotEvictAdvancingID(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 10, 45, 0, 0, time.UTC)

	t.Run("four_rotating_groups_of_64_single_sighting_ids_cannot_evict_flapping_p", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)

		// Build 4 groups of 64 single-sighting dummy prefill IDs (256 total).
		groups := make([][]OMLXPrefillEntry, 4)
		for g := range 4 {
			groups[g] = make([]OMLXPrefillEntry, maxOMLXPrefillEntries)
			for i := range maxOMLXPrefillEntries {
				groups[g][i] = OMLXPrefillEntry{
					RequestID: fmt.Sprintf("dummy-g%d-%02d", g, i),
					Processed: 512,
					Total:     4096,
				}
			}
		}

		// Every 6 polls (30s): p advances/replays 1000->2000, followed by 4 groups of 64 dummies.
		// Only the very first 1000->2000 at t=5s is genuine progress; after that p must stay
		// protected in trackedPrefill (peak=2000) and stall cleanly at 35s through 4000s.
		firstStall := time.Duration(-1)
		for step := 0; step <= 800; step++ {
			elapsed := time.Duration(step*5) * time.Second
			var entries []OMLXPrefillEntry
			switch step % 6 {
			case 0:
				entries = []OMLXPrefillEntry{{RequestID: "p", Processed: 1000, Total: 8192}}
			case 1:
				entries = []OMLXPrefillEntry{{RequestID: "p", Processed: 2000, Total: 8192}}
			default:
				entries = groups[(step%6)-2]
			}
			stalled, _ := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     len(entries),
				PrefillingRequests: len(entries),
				PrefillEntries:     entries,
			}, now.Add(elapsed))

			if step >= 1 {
				entry, ok := detector.lastPrefillProcessed["p"]
				if !ok || entry.maxProcessed != 2000 || !entry.advanced {
					t.Fatalf("step %d (+%v): protected flapping ID p evicted or corrupted: ok=%v entry=%+v", step, elapsed, ok, entry)
				}
				if len(detector.lastPrefillProcessed) > maxOMLXTrackedPrefillEntries {
					t.Fatalf("step %d: tracked prefill map len %d exceeded cap %d", step, len(detector.lastPrefillProcessed), maxOMLXTrackedPrefillEntries)
				}
			}
			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): dummy-ID rotation cleared stall after %v", step, elapsed, firstStall)
			}
		}
		if firstStall != 35*time.Second {
			t.Fatalf("flapping p under 4x64 dummy rotation first stalled at %v, want 35s", firstStall)
		}
	})

	t.Run("256_genuinely_advancing_absent_ids_still_evict_p0_and_track_p256", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		cur := now

		// 256 sequential requests (p0..p255), each genuinely advancing 100 -> 200.
		for i := range maxOMLXTrackedPrefillEntries {
			id := fmt.Sprintf("p%d", i)
			for _, proc := range []int64{100, 200} {
				stalled, _ := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     1,
					PrefillingRequests: 1,
					PrefillEntries:     []OMLXPrefillEntry{{RequestID: id, Processed: proc, Total: 4096}},
				}, cur)
				if stalled {
					t.Fatalf("advancing %s (proc=%d) unexpectedly stalled", id, proc)
				}
				cur = cur.Add(5 * time.Second)
			}
		}
		if len(detector.lastPrefillProcessed) != maxOMLXTrackedPrefillEntries {
			t.Fatalf("map len after 256 advancing IDs = %d, want %d", len(detector.lastPrefillProcessed), maxOMLXTrackedPrefillEntries)
		}

		// 257th request (p256) arrives and advances past the 30s timeout: must evict
		// oldest absent p0, stay tracked at peak map len 256, and remain healthy.
		for step := 0; step <= 8; step++ {
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     1,
				PrefillingRequests: 1,
				PrefillEntries:     []OMLXPrefillEntry{{RequestID: "p256", Processed: int64(step * 256), Total: 8192}},
			}, cur)
			if stalled {
				t.Fatalf("p256 step %d false-stalled (dur=%v)", step, dur)
			}
			if _, ok := detector.lastPrefillProcessed["p256"]; !ok {
				t.Fatalf("p256 step %d: p256 not tracked", step)
			}
			if _, stillPresent := detector.lastPrefillProcessed["p0"]; stillPresent {
				t.Fatalf("p256 step %d: oldest absent p0 should have been evicted", step)
			}
			if len(detector.lastPrefillProcessed) != maxOMLXTrackedPrefillEntries {
				t.Fatalf("p256 step %d: map len = %d, want %d", step, len(detector.lastPrefillProcessed), maxOMLXTrackedPrefillEntries)
			}
			cur = cur.Add(5 * time.Second)
		}
	})

	t.Run("four_rotating_groups_of_64_single_sighting_generating_ids_cannot_evict_flapping_g", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		buildGroupJSON := func(group int) string {
			items := make([]map[string]any, maxOMLXPrefillEntries)
			for i := range maxOMLXPrefillEntries {
				items[i] = map[string]any{
					"request_id":       fmt.Sprintf("gdummy-%d-%02d", group, i),
					"generated_tokens": 50,
				}
			}
			raw, err := json.Marshal(map[string]any{
				"active_models": map[string]any{
					"models": []map[string]any{{
						"id":         "m",
						"generating": items,
					}},
				},
			})
			if err != nil {
				t.Fatalf("marshal dummy group: %v", err)
			}
			return string(raw)
		}
		groupJSON := [4]string{buildGroupJSON(0), buildGroupJSON(1), buildGroupJSON(2), buildGroupJSON(3)}
		firstStall := time.Duration(-1)

		for step := 0; step <= 120; step++ {
			elapsed := time.Duration(step*5) * time.Second
			ts := now.Add(elapsed)
			var body string
			switch step % 6 {
			case 0:
				body = `{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-flap","generated_tokens":100}]}]}}`
			case 1:
				body = `{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-flap","generated_tokens":200}]}]}}`
			default:
				body = groupJSON[(step%6)-2]
			}
			act, err := decodeOMLXActivity([]byte(body), ts)
			if err != nil {
				t.Fatalf("step %d decode: %v", step, err)
			}
			stalled, _ := detector.Observe(act, ts)
			if step >= 1 {
				entry, ok := detector.trackedGenerating["g-flap"]
				if !ok || entry.maxGenerated != 200 || !entry.advanced {
					t.Fatalf("step %d: protected generating ID g-flap evicted: ok=%v entry=%+v", step, ok, entry)
				}
				if len(detector.trackedGenerating) > maxOMLXTrackedGeneratingIDs {
					t.Fatalf("step %d: trackedGenerating len %d > cap %d", step, len(detector.trackedGenerating), maxOMLXTrackedGeneratingIDs)
				}
			}
			if stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !stalled {
				t.Fatalf("step %d (+%v): dummy generating rotation cleared stall after %v", step, elapsed, firstStall)
			}
		}
		// Step 2 (t=10s) is a legitimate one-time generating turnover from g-flap (200)
		// to 64 brand-new positive IDs (3200 > 200), after which all subsequent dummy
		// rotations stay at 3200 and g-flap stays protected and regressed, stalling at 40s.
		if firstStall != 40*time.Second {
			t.Fatalf("flapping g-flap under 4x64 dummy rotation first stalled at %v, want 40s", firstStall)
		}
	})
}

func TestOMLXStallDetectorOffPagePrefillProgressAt65And257(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 11, 0, 0, 0, time.UTC)

	buildPrefillJSON := func(total int, tailProcessed int64, reverseOrder bool) []byte {
		items := make([]map[string]any, total)
		for i := range total {
			idx := i
			if reverseOrder {
				idx = total - 1 - i
			}
			proc := int64(100)
			if idx == total-1 {
				proc = tailProcessed
			}
			items[i] = map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", idx),
				"processed":  proc,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal prefill JSON (n=%d): %v", total, err)
		}
		return raw
	}

	buildPrefillDirect := func(total int, tailProcessed int64) OMLXActivitySnapshot {
		entries := make([]OMLXPrefillEntry, total)
		for i := range total {
			proc := int64(100)
			if i == total-1 {
				proc = tailProcessed
			}
			entries[i] = OMLXPrefillEntry{
				RequestID: fmt.Sprintf("pf-%03d", i),
				Processed: proc,
				Total:     8192,
				Phase:     "prefill",
			}
		}
		return OMLXActivitySnapshot{
			ActiveRequests:     total,
			PrefillingRequests: total,
			PrefillEntries:     entries,
		}
	}

	for _, count := range []int{65, 257} {
		t.Run(fmt.Sprintf("json_advancing_tail_%d_stays_healthy", count), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(30 * time.Second)
			for step := 0; step <= 8; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				// Alternate array order across polls to verify order-independent set digest.
				body := buildPrefillJSON(count, int64(100+step*256), step%2 == 1)
				act, err := decodeOMLXActivity(body, ts)
				if err != nil {
					t.Fatalf("step %d decode: %v", step, err)
				}
				if len(act.PrefillEntries) != maxOMLXPrefillEntries {
					t.Fatalf("step %d exported PrefillEntries len = %d, want bounded %d", step, len(act.PrefillEntries), maxOMLXPrefillEntries)
				}
				if got := len(act.PrefillEntries) + len(act.prefillExtraItems); got != count {
					t.Fatalf("step %d total decoded prefill items = %d, want %d", step, got, count)
				}
				// Verify cloneOMLXActivitySnapshot preserves all unexported fields needed by Observe.
				cloned := cloneOMLXActivitySnapshot(&act)
				stalled, dur := detector.Observe(*cloned, ts)
				if stalled || dur != 0 {
					t.Fatalf("step %d (+%v, n=%d) false-stalled: (%v, %v)", step, elapsed, count, stalled, dur)
				}
			}
		})

		t.Run(fmt.Sprintf("direct_go_advancing_tail_%d_stays_healthy", count), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(30 * time.Second)
			for step := 0; step <= 8; step++ {
				elapsed := time.Duration(step*10) * time.Second
				snap := buildPrefillDirect(count, int64(100+step*256))
				stalled, dur := detector.Observe(snap, now.Add(elapsed))
				if stalled || dur != 0 {
					t.Fatalf("direct step %d (+%v, n=%d) false-stalled: (%v, %v)", step, elapsed, count, stalled, dur)
				}
			}
		})

		t.Run(fmt.Sprintf("json_oscillating_tail_%d_stalls_cleanly", count), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(30 * time.Second)
			osc := []int64{1000, 500, 1000, 500, 1000, 500}
			firstStall := time.Duration(-1)
			for step, proc := range osc {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				act, err := decodeOMLXActivity(buildPrefillJSON(count, proc, step%2 == 1), ts)
				if err != nil {
					t.Fatalf("step %d decode: %v", step, err)
				}
				stalled, _ := detector.Observe(act, ts)
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("step %d (+%v, n=%d, proc=%d): oscillating tail cleared stall after %v", step, elapsed, count, proc, firstStall)
				}
			}
			if firstStall != 30*time.Second {
				t.Fatalf("oscillating tail n=%d first stalled at %v, want 30s", count, firstStall)
			}
		})

		t.Run(fmt.Sprintf("direct_go_oscillating_tail_%d_stalls_cleanly", count), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(30 * time.Second)
			osc := []int64{1000, 500, 1000, 500, 1000, 500}
			firstStall := time.Duration(-1)
			for step, proc := range osc {
				elapsed := time.Duration(step*10) * time.Second
				stalled, _ := detector.Observe(buildPrefillDirect(count, proc), now.Add(elapsed))
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("direct step %d (+%v, n=%d, proc=%d): oscillating tail cleared stall after %v", step, elapsed, count, proc, firstStall)
				}
			}
			if firstStall != 30*time.Second {
				t.Fatalf("direct oscillating tail n=%d first stalled at %v, want 30s", count, firstStall)
			}
		})
	}

	t.Run("clone_activity_snapshot_deep_copies_internal_tracking_fields", func(t *testing.T) {
		t.Parallel()
		src := &OMLXActivitySnapshot{
			ActiveRequests:        66,
			PrefillingRequests:    65,
			GeneratingRequests:    1,
			TotalGeneratedTokens:  42,
			PrefillEntries:        []OMLXPrefillEntry{{RequestID: "p0", Processed: 100, Total: 1000}},
			generatingEntries:     []omlxGeneratingEntry{{requestID: "g1", generated: 42}},
			generatingIDsComplete: true,
			prefillExtraItems:     []omlxPrefillItem{{requestID: "p64", processed: 200}, {requestID: "p256", processed: 4321}},
		}
		cloned := cloneOMLXActivitySnapshot(src)
		if cloned == nil {
			t.Fatal("clone returned nil")
		}
		if !cloned.generatingIDsComplete {
			t.Fatalf("clone did not copy internal scalar fields: %+v", cloned)
		}
		if len(cloned.generatingEntries) != 1 || len(cloned.prefillExtraItems) != 2 {
			t.Fatalf("clone did not copy internal slices: gen=%+v extra=%+v", cloned.generatingEntries, cloned.prefillExtraItems)
		}
		cloned.generatingEntries[0].generated = 999
		cloned.prefillExtraItems[0].processed = 888
		cloned.prefillExtraItems[1].processed = 777
		if src.generatingEntries[0].generated != 42 || src.prefillExtraItems[0].processed != 200 || src.prefillExtraItems[1].processed != 4321 {
			t.Fatalf("mutating cloned internal slices mutated source: gen=%+v extra=%+v", src.generatingEntries, src.prefillExtraItems)
		}
	})
}

func TestOMLXStallDetectorGeneratingTurnoverFreshPositiveIDAndRisingTotal(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 11, 15, 0, 0, time.UTC)

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("rapid_turnover_rising_total_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			for _, ageMode := range []string{"elapsed_3", "no_age", "idle_age_3"} {
				t.Run(ageMode, func(t *testing.T) {
					t.Parallel()
					detector := NewOMLXStallDetector(timeout)
					for step := 0; step <= 12; step++ {
						elapsed := time.Duration(step*10) * time.Second
						ts := now.Add(elapsed)
						tokens := (step + 1) * 5
						var item string
						switch ageMode {
						case "elapsed_3":
							item = fmt.Sprintf(`{"request_id":"req-%d","generated_tokens":%d,"elapsed_seconds":3}`, step, tokens)
						case "idle_age_3":
							item = fmt.Sprintf(`{"request_id":"req-%d","generated_tokens":%d,"last_activity_age_seconds":3}`, step, tokens)
						default:
							item = fmt.Sprintf(`{"request_id":"req-%d","generated_tokens":%d}`, step, tokens)
						}
						body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[%s]}]}}`, item)
						act, err := decodeOMLXActivity([]byte(body), ts)
						if err != nil {
							t.Fatalf("step %d decode: %v", step, err)
						}
						if !act.generatingIDsComplete {
							t.Fatalf("step %d expected generatingIDsComplete=true", step)
						}
						stalled, dur := detector.Observe(act, ts)
						if stalled {
							t.Fatalf("step %d (+%v, mode=%s, tokens=%d) false-stalled (dur=%v)", step, elapsed, ageMode, tokens, dur)
						}
						if ageMode != "idle_age_3" && dur != 0 {
							t.Fatalf("step %d (+%v, mode=%s, tokens=%d) dur = %v, want 0", step, elapsed, ageMode, tokens, dur)
						}
					}
				})
			}
		})

		t.Run(fmt.Sprintf("rapid_turnover_beyond_256_ids_stays_bounded_and_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			for step := range maxOMLXTrackedGeneratingIDs + 16 {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"turn-%d","generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					step, (step+1)*5)
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("step %d decode: %v", step, err)
				}
				if stalled, dur := detector.Observe(act, ts); stalled || dur != 0 {
					t.Fatalf("step %d (+%v) false-stalled: (%v, %v)", step, elapsed, stalled, dur)
				}
				if len(detector.trackedGenerating) > maxOMLXTrackedGeneratingIDs {
					t.Fatalf("step %d trackedGenerating len = %d, want <= %d", step, len(detector.trackedGenerating), maxOMLXTrackedGeneratingIDs)
				}
				if len(detector.prevGeneratingIDs) != 1 {
					t.Fatalf("step %d prevGeneratingIDs len = %d, want 1", step, len(detector.prevGeneratingIDs))
				}
			}
		})

		t.Run(fmt.Sprintf("negative_control_fresh_ids_non_rising_total_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			firstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"flat-%d","generated_tokens":5,"elapsed_seconds":3}]}]}}`, step)
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("step %d decode: %v", step, err)
				}
				stalled, _ := detector.Observe(act, ts)
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("step %d (+%v): non-rising fresh IDs cleared stall after %v", step, elapsed, firstStall)
				}
			}
			if firstStall != timeout {
				t.Fatalf("fresh IDs with constant total first stalled at %v, want %v", firstStall, timeout)
			}
		})

		t.Run(fmt.Sprintf("negative_control_same_id_bounce_and_replay_seen_ids_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()
			// Same ID bouncing 400 -> 100 -> 200 -> 400 stalls at timeout.
			sameDet := NewOMLXStallDetector(timeout)
			bounce := []uint64{400, 100, 200}
			sameFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"same-g","generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					bounce[step%len(bounce)])
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("same-ID step %d decode: %v", step, err)
				}
				stalled, _ := sameDet.Observe(act, ts)
				if stalled && sameFirstStall < 0 {
					sameFirstStall = elapsed
				}
				if sameFirstStall >= 0 && !stalled {
					t.Fatalf("same-ID step %d (+%v) cleared stall after %v", step, elapsed, sameFirstStall)
				}
			}
			if sameFirstStall != timeout {
				t.Fatalf("same-ID bounce first stalled at %v, want %v", sameFirstStall, timeout)
			}

			// Replaying previously-seen IDs at <= peak (id1:5 -> id2:10 -> id3:15 -> id1:5 -> id2:10 -> id3:15...)
			// only accepts the single bounded rollover at step 3 (15->5), then blocks replays and stalls cleanly.
			replayDet := NewOMLXStallDetector(timeout)
			cycle := []struct {
				id  string
				tok uint64
			}{
				{"id1", 5},
				{"id2", 10},
				{"id3", 15},
			}
			replayFirstStall := time.Duration(-1)
			for step := 0; step <= 18; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				c := cycle[step%len(cycle)]
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}]}]}}`, c.id, c.tok)
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("replay step %d decode: %v", step, err)
				}
				stalled, _ := replayDet.Observe(act, ts)
				if stalled && replayFirstStall < 0 {
					replayFirstStall = elapsed
				}
				if replayFirstStall >= 0 && !stalled {
					t.Fatalf("replay step %d (+%v) cleared stall after %v", step, elapsed, replayFirstStall)
				}
			}
			wantReplayStall := 30*time.Second + timeout
			if replayFirstStall != wantReplayStall {
				t.Fatalf("replaying seen IDs first stalled at %v, want %v", replayFirstStall, wantReplayStall)
			}

			// Without any prior generating ID exiting (stuck ID remains while a fresh ID joins),
			// total rise alone does not count as turnover.
			noExitDet := NewOMLXStallDetector(timeout)
			noExitFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				var body string
				if step == 0 {
					body = `{"active_models":{"models":[{"id":"m","generating":[{"request_id":"stuck","generated_tokens":5,"elapsed_seconds":3}]}]}}`
				} else {
					body = `{"active_models":{"models":[{"id":"m","generating":[{"request_id":"stuck","generated_tokens":5,"elapsed_seconds":3},{"request_id":"joined","generated_tokens":5,"elapsed_seconds":3}]}]}}`
				}
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("no-exit step %d decode: %v", step, err)
				}
				stalled, _ := noExitDet.Observe(act, ts)
				if stalled && noExitFirstStall < 0 {
					noExitFirstStall = elapsed
				}
				if noExitFirstStall >= 0 && !stalled {
					t.Fatalf("no-exit step %d (+%v) cleared stall after %v", step, elapsed, noExitFirstStall)
				}
			}
			if noExitFirstStall != timeout {
				t.Fatalf("no-exit join first stalled at %v, want %v", noExitFirstStall, timeout)
			}
		})
	}
}

func TestOMLXStallDetectorHandoffDoesNotRearmOnIDLessReplay(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 11, 30, 0, 0, time.UTC)

	setupHandoff := func(t *testing.T, detector *OMLXStallDetector, mode string) (nextStep int, peakToBeat uint64) {
		t.Helper()
		var seq []OMLXActivitySnapshot
		switch mode {
		case "plateauAtExit":
			peakToBeat = 1000
			seq = []OMLXActivitySnapshot{
				{ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			}
		case "unsampledExit":
			peakToBeat = 1000
			seq = []OMLXActivitySnapshot{
				{ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			}
		case "prefillAdvanceRebase":
			peakToBeat = 1000
			seq = []OMLXActivitySnapshot{
				{ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 2000, Total: 16384}}},
			}
		case "oldestDropPeak110":
			peakToBeat = 110
			seq = []OMLXActivitySnapshot{
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, OldestActiveSeconds: 50, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
				{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, OldestActiveSeconds: 10, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			}
		default:
			t.Fatalf("unknown mode %q", mode)
		}
		for i, snap := range seq {
			if stalled, dur := detector.Observe(snap, now.Add(time.Duration(i*10)*time.Second)); stalled {
				t.Fatalf("mode %s setup step %d false-stalled (dur=%v)", mode, i, dur)
			}
		}
		return len(seq), peakToBeat
	}

	modes := []string{"plateauAtExit", "unsampledExit", "prefillAdvanceRebase", "oldestDropPeak110"}
	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, mode := range modes {
			t.Run(fmt.Sprintf("healthy_c_stays_disarmed_until_peak_or_idle_%s_%s", mode, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				startStep, peakToBeat := setupHandoff(t, detector, mode)

				// Healthy C generates 1 -> 11 -> 21 -> 31 -> ... -> 101: must never false-stall
				// and must keep rolloverArmed == false at 21 and 31 (and all values <= peakToBeat).
				for i := range 11 {
					elapsed := time.Duration((startStep+i)*10) * time.Second
					tokens := uint64(1 + i*10)
					stalled, dur := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if stalled {
						t.Fatalf("mode %s step %d (+%v, tokens=%d) false-stalled (dur=%v)", mode, i, elapsed, tokens, dur)
					}
					if i >= 1 && dur != 0 {
						t.Fatalf("mode %s step %d (+%v, tokens=%d) dur = %v, want 0", mode, i, elapsed, tokens, dur)
					}
					if tokens <= peakToBeat && detector.rolloverArmed {
						t.Fatalf("mode %s tokens=%d <= peak %d: rolloverArmed = true, want false", mode, tokens, peakToBeat)
					}
					if tokens <= peakToBeat && !detector.handoffRearmBlocked {
						t.Fatalf("mode %s tokens=%d <= peak %d: handoffRearmBlocked = false, want true", mode, tokens, peakToBeat)
					}
				}

				// Exceeding preRolloverTokens strictly clears handoffRearmBlocked and re-arms rollover.
				exceedElapsed := time.Duration((startStep+11)*10) * time.Second
				if stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:       1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: peakToBeat + 1,
				}, now.Add(exceedElapsed)); stalled || dur != 0 {
					t.Fatalf("mode %s exceeding peak (%d) = (%v, %v), want (false, 0)", mode, peakToBeat+1, stalled, dur)
				}
				if !detector.rolloverArmed || detector.handoffRearmBlocked {
					t.Fatalf("mode %s after exceeding peak %d: rolloverArmed=%v handoffRearmBlocked=%v, want (true, false)",
						mode, peakToBeat, detector.rolloverArmed, detector.handoffRearmBlocked)
				}

				// Full idle also clears handoffRearmBlocked cleanly.
				idleDet := NewOMLXStallDetector(timeout)
				idleStart, _ := setupHandoff(t, idleDet, mode)
				for i, tok := range []uint64{1, 11, 21, 31} {
					_, _ = idleDet.Observe(OMLXActivitySnapshot{
						ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: tok,
					}, now.Add(time.Duration((idleStart+i)*10)*time.Second))
				}
				if idleDet.rolloverArmed || !idleDet.handoffRearmBlocked {
					t.Fatalf("mode %s before idle: rolloverArmed=%v handoffRearmBlocked=%v, want (false, true)",
						mode, idleDet.rolloverArmed, idleDet.handoffRearmBlocked)
				}
				_, _ = idleDet.Observe(OMLXActivitySnapshot{ActiveRequests: 0}, now.Add(time.Duration((idleStart+4)*10)*time.Second))
				if !idleDet.rolloverArmed || idleDet.handoffRearmBlocked {
					t.Fatalf("mode %s after idle: rolloverArmed=%v handoffRearmBlocked=%v, want (true, false)",
						mode, idleDet.rolloverArmed, idleDet.handoffRearmBlocked)
				}
			})

			t.Run(fmt.Sprintf("id_less_1_11_21_31_replay_stalls_zero_rearms_4000s_%s_%s", mode, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				startStep, _ := setupHandoff(t, detector, mode)

				replayCycle := []uint64{1, 11, 21, 31}
				rearms := 0
				firstStall := time.Duration(-1)
				for step := 0; step <= 400; step++ {
					elapsed := time.Duration((startStep+step)*10) * time.Second
					tokens := replayCycle[step%len(replayCycle)]
					stalled, _ := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if detector.rolloverArmed {
						rearms++
					}
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("mode %s replay step %d (+%v, tokens=%d) cleared stall after %v", mode, step, elapsed, tokens, firstStall)
					}
				}
				if rearms != 0 {
					t.Fatalf("mode %s ID-less 1,11,21,31 replay had %d rearms through 4000s, want 0", mode, rearms)
				}
				// Last genuine advance is at step 3 (tokens=31); stall must trigger exactly timeout later.
				wantFirstStall := time.Duration((startStep+3)*10)*time.Second + timeout
				if firstStall != wantFirstStall {
					t.Fatalf("mode %s ID-less replay first stalled at %v, want %v", mode, firstStall, wantFirstStall)
				}
			})
		}
	}
}

func TestOMLXStallDetectorRotatingHeadIDDoesNotHideOffPageTailProgress(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 11, 45, 0, 0, time.UTC)

	buildRotatingHeadJSON := func(total, step int, headProcessed, tailProcessed int64) []byte {
		items := make([]map[string]any, total)
		items[0] = map[string]any{
			"request_id": fmt.Sprintf("rot-%d", step),
			"processed":  headProcessed,
			"total":      8192,
			"phase":      "prefill",
		}
		for i := 1; i < total; i++ {
			proc := int64(100)
			if i == total-1 {
				proc = tailProcessed
			}
			items[i] = map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", i),
				"processed":  proc,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal rotating-head JSON (n=%d): %v", total, err)
		}
		return raw
	}

	buildRotatingHeadDirect := func(total, step int, headProcessed, tailProcessed int64) OMLXActivitySnapshot {
		entries := make([]OMLXPrefillEntry, total)
		entries[0] = OMLXPrefillEntry{
			RequestID: fmt.Sprintf("rot-%d", step),
			Processed: headProcessed,
			Total:     8192,
			Phase:     "prefill",
		}
		for i := 1; i < total; i++ {
			proc := int64(100)
			if i == total-1 {
				proc = tailProcessed
			}
			entries[i] = OMLXPrefillEntry{
				RequestID: fmt.Sprintf("pf-%03d", i),
				Processed: proc,
				Total:     8192,
				Phase:     "prefill",
			}
		}
		return OMLXActivitySnapshot{
			ActiveRequests:     total,
			PrefillingRequests: total,
			PrefillEntries:     entries,
		}
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, count := range []int{65, 257} {
			t.Run(fmt.Sprintf("json_rotating_head_advancing_tail_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity(buildRotatingHeadJSON(count, step, 100, int64(100+step*256)), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					if got := len(act.PrefillEntries) + len(act.prefillExtraItems); got != count {
						t.Fatalf("step %d total decoded prefill items = %d, want %d", step, got, count)
					}
					cloned := cloneOMLXActivitySnapshot(&act)
					stalled, dur := detector.Observe(*cloned, ts)
					if stalled || dur != 0 {
						t.Fatalf("step %d (+%v, n=%d) false-stalled: (%v, %v)", step, elapsed, count, stalled, dur)
					}
				}
			})

			t.Run(fmt.Sprintf("direct_rotating_head_advancing_tail_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					snap := buildRotatingHeadDirect(count, step, 100, int64(100+step*256))
					stalled, dur := detector.Observe(snap, now.Add(elapsed))
					if stalled || dur != 0 {
						t.Fatalf("direct step %d (+%v, n=%d) false-stalled: (%v, %v)", step, elapsed, count, stalled, dur)
					}
				}
			})

			t.Run(fmt.Sprintf("json_rotating_head_oscillating_tail_stalls_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				osc := []int64{1000, 500}
				firstStall := time.Duration(-1)
				for step := 0; step <= 40; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity(buildRotatingHeadJSON(count, step, 100, osc[step%len(osc)]), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					stalled, _ := detector.Observe(act, ts)
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("step %d (+%v, n=%d): oscillating tail with rotating head cleared stall after %v", step, elapsed, count, firstStall)
					}
				}
				if firstStall != timeout {
					t.Fatalf("oscillating tail n=%d with rotating head first stalled at %v, want %v", count, firstStall, timeout)
				}
			})

			t.Run(fmt.Sprintf("direct_rotating_head_oscillating_tail_stalls_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				osc := []int64{1000, 500}
				firstStall := time.Duration(-1)
				for step := 0; step <= 40; step++ {
					elapsed := time.Duration(step*10) * time.Second
					snap := buildRotatingHeadDirect(count, step, 100, osc[step%len(osc)])
					stalled, _ := detector.Observe(snap, now.Add(elapsed))
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("direct step %d (+%v, n=%d): oscillating tail cleared stall after %v", step, elapsed, count, firstStall)
					}
				}
				if firstStall != timeout {
					t.Fatalf("direct oscillating tail n=%d first stalled at %v, want %v", count, firstStall, timeout)
				}
			})

			t.Run(fmt.Sprintf("rotating_head_rising_fake_count_stuck_tail_stalls_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				firstStall := time.Duration(-1)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity(buildRotatingHeadJSON(count, step, int64((step+1)*500), 100), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					stalled, _ := detector.Observe(act, ts)
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("step %d (+%v, n=%d): rotating fake head count cleared stall after %v", step, elapsed, count, firstStall)
					}
				}
				if firstStall != timeout {
					t.Fatalf("rotating fake head n=%d first stalled at %v, want %v", count, firstStall, timeout)
				}
			})
		}
	}
}

func TestOMLXStallDetectorTurnoverWithUnrelatedRegressedSibling(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, siblingMode := range []string{"prefill_sibling", "generating_sibling", "both_siblings"} {
			t.Run(fmt.Sprintf("%s_stays_healthy_%s", siblingMode, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					sibVal := 101
					if step >= 1 {
						sibVal = 100
					}
					turnTokens := (step + 1) * 5
					turnItem := fmt.Sprintf(`{"request_id":"id-%d","generated_tokens":%d,"elapsed_seconds":3}`, step+1, turnTokens)

					var body string
					switch siblingMode {
					case "prefill_sibling":
						body = fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[%s],"prefilling":[{"request_id":"sib-p","processed":%d,"total":8192,"elapsed_seconds":3}]}]}}`,
							turnItem, sibVal)
					case "generating_sibling":
						body = fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},%s]}]}}`,
							sibVal, turnItem)
					case "both_siblings":
						body = fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},%s],"prefilling":[{"request_id":"sib-p","processed":%d,"total":8192,"elapsed_seconds":3}]}]}}`,
							sibVal, turnItem, sibVal)
					}

					act, err := decodeOMLXActivity([]byte(body), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					if !act.generatingIDsComplete {
						t.Fatalf("step %d expected generatingIDsComplete=true", step)
					}
					stalled, dur := detector.Observe(act, ts)
					if stalled || dur != 0 {
						t.Fatalf("%s step %d (+%v) false-stalled: (%v, %v)", siblingMode, step, elapsed, stalled, dur)
					}
				}
			})
		}

		t.Run(fmt.Sprintf("negative_controls_still_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()
			// Non-rising fresh turnover alongside a regressed generating sibling stalls at timeout.
			flatDet := NewOMLXStallDetector(timeout)
			flatFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				sibVal := 101
				if step >= 1 {
					sibVal = 100
				}
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":"flat-%d","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
					sibVal, step+1)
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("flat step %d decode: %v", step, err)
				}
				stalled, _ := flatDet.Observe(act, ts)
				if stalled && flatFirstStall < 0 {
					flatFirstStall = elapsed
				}
				if flatFirstStall >= 0 && !stalled {
					t.Fatalf("flat step %d (+%v) cleared stall after %v", step, elapsed, flatFirstStall)
				}
			}
			if flatFirstStall != timeout {
				t.Fatalf("non-rising turnover with regressed sibling first stalled at %v, want %v", flatFirstStall, timeout)
			}

			// Same-ID 400 -> 100 -> 200 -> 400 bounce still stalls cleanly at timeout.
			sameDet := NewOMLXStallDetector(timeout)
			sameCycle := []uint64{400, 100, 200}
			sameFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				body := fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"same-g","generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					sameCycle[step%len(sameCycle)])
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("same-ID step %d decode: %v", step, err)
				}
				stalled, _ := sameDet.Observe(act, ts)
				if stalled && sameFirstStall < 0 {
					sameFirstStall = elapsed
				}
				if sameFirstStall >= 0 && !stalled {
					t.Fatalf("same-ID step %d (+%v) cleared stall after %v", step, elapsed, sameFirstStall)
				}
			}
			if sameFirstStall != timeout {
				t.Fatalf("same-ID bounce first stalled at %v, want %v", sameFirstStall, timeout)
			}

			// Regressed sibling climbing back up (400 -> absent -> 100 -> 150 -> 200 -> 400)
			// alongside oscillating fresh IDs (5 -> 6 -> 5 -> 6) must NOT mask a stall.
			climbDet := NewOMLXStallDetector(timeout)
			climbSeq := []string{
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":400,"elapsed_seconds":3},{"request_id":"f-0","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"f-1","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":100,"elapsed_seconds":3},{"request_id":"f-2","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":100,"elapsed_seconds":3},{"request_id":"f-3","generated_tokens":6,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":150,"elapsed_seconds":3},{"request_id":"f-4","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":150,"elapsed_seconds":3},{"request_id":"f-5","generated_tokens":6,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":200,"elapsed_seconds":3},{"request_id":"f-6","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":200,"elapsed_seconds":3},{"request_id":"f-7","generated_tokens":6,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":300,"elapsed_seconds":3},{"request_id":"f-8","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":300,"elapsed_seconds":3},{"request_id":"f-9","generated_tokens":6,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":400,"elapsed_seconds":3},{"request_id":"f-10","generated_tokens":5,"elapsed_seconds":3}]}]}}`,
				`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"g-bad","generated_tokens":400,"elapsed_seconds":3},{"request_id":"f-11","generated_tokens":6,"elapsed_seconds":3}]}]}}`,
			}
			climbFirstStall := time.Duration(-1)
			for step, body := range climbSeq {
				elapsed := time.Duration(step*10) * time.Second
				ts := now.Add(elapsed)
				act, err := decodeOMLXActivity([]byte(body), ts)
				if err != nil {
					t.Fatalf("climb step %d decode: %v", step, err)
				}
				stalled, _ := climbDet.Observe(act, ts)
				if stalled && climbFirstStall < 0 {
					climbFirstStall = elapsed
				}
				if climbFirstStall >= 0 && !stalled {
					t.Fatalf("climb step %d (+%v) cleared stall after %v", step, elapsed, climbFirstStall)
				}
			}
			wantClimbStall := 30*time.Second + timeout
			if climbFirstStall != wantClimbStall {
				t.Fatalf("regressed climb-back + oscillating fresh IDs first stalled at %v, want %v", climbFirstStall, wantClimbStall)
			}
		})
	}
}

func TestOMLXStallDetectorAcceptedRolloverPrefillHandoffBlocksIDLessReplay(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 15, 0, 0, time.UTC)

	setupRearmedBeforeHandoff := func(t *testing.T, detector *OMLXStallDetector, variant string) (nextStep int) {
		t.Helper()
		seq := []OMLXActivitySnapshot{
			// t=0: siblings generating 1000 while req-c prefills.
			{ActiveRequests: 3, PrefillingRequests: 1, GeneratingRequests: 2, TotalGeneratedTokens: 1000, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			// t=10: sibling A exits (1000 -> 100), disarming rollover.
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 100, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			// t=20: sibling B advances (100 -> 105), monotone streak = 1.
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 105, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
			// t=30: sibling B advances (105 -> 110), monotone streak = 2 -> re-arms rolloverArmed = true!
			{ActiveRequests: 2, PrefillingRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: 110, PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}}},
		}
		switch variant {
		case "directDropHandoff":
			// Next poll drops 110 -> 1 as req-c leaves prefill while rolloverArmed == true.
		case "plateauDropThenExit":
			// t=40: sibling B exits (110 -> 0) while req-c plateaus in prefill, consuming accepted rollover.
			seq = append(seq, OMLXActivitySnapshot{
				ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
			})
		case "prefillAdvanceDropThenExit":
			// t=40: sibling B exits (110 -> 0) while req-c advances prefill 1000 -> 2000.
			seq = append(seq, OMLXActivitySnapshot{
				ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0,
				PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 2000, Total: 16384}},
			})
		case "plateauDropZeroGenHandoff":
			// t=40: sibling B exits (110 -> 0) while req-c plateaus in prefill.
			// t=50: req-c exits prefill into generating at 0 tokens before emitting 1/11/21/31.
			seq = append(seq,
				OMLXActivitySnapshot{
					ActiveRequests: 1, PrefillingRequests: 1, GeneratingRequests: 0, TotalGeneratedTokens: 0,
					PrefillEntries: []OMLXPrefillEntry{{RequestID: "req-c", Processed: 1000, Total: 16384}},
				},
				OMLXActivitySnapshot{
					ActiveRequests: 1, PrefillingRequests: 0, GeneratingRequests: 1, TotalGeneratedTokens: 0,
				},
			)
		default:
			t.Fatalf("unknown variant %q", variant)
		}
		for i, snap := range seq {
			if stalled, dur := detector.Observe(snap, now.Add(time.Duration(i*10)*time.Second)); stalled {
				t.Fatalf("variant %s setup step %d false-stalled (dur=%v)", variant, i, dur)
			}
			if i == 3 && !detector.rolloverArmed {
				t.Fatalf("variant %s after 100->105->110: expected rolloverArmed = true before handoff", variant)
			}
		}
		return len(seq)
	}

	variants := []string{
		"directDropHandoff",
		"plateauDropThenExit",
		"prefillAdvanceDropThenExit",
		"plateauDropZeroGenHandoff",
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, variant := range variants {
			t.Run(fmt.Sprintf("id_less_1_11_21_31_replay_stalls_zero_rearms_%s_%s", variant, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				startStep := setupRearmedBeforeHandoff(t, detector, variant)

				replayCycle := []uint64{1, 11, 21, 31}
				rearms := 0
				firstStall := time.Duration(-1)
				for step := 0; step <= 400; step++ {
					elapsed := time.Duration((startStep+step)*10) * time.Second
					tokens := replayCycle[step%len(replayCycle)]
					stalled, _ := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if step == 2 || step == 3 {
						if detector.rolloverArmed {
							t.Fatalf("variant %s step %d (tokens=%d): rolloverArmed = true, want false", variant, step, tokens)
						}
						if !detector.handoffRearmBlocked {
							t.Fatalf("variant %s step %d (tokens=%d): handoffRearmBlocked = false, want true", variant, step, tokens)
						}
						if detector.preRolloverTokens != 110 {
							t.Fatalf("variant %s step %d (tokens=%d): preRolloverTokens = %d, want 110", variant, step, tokens, detector.preRolloverTokens)
						}
					}
					if detector.rolloverArmed {
						rearms++
					}
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("variant %s replay step %d (+%v, tokens=%d) cleared stall after %v", variant, step, elapsed, tokens, firstStall)
					}
				}
				if rearms != 0 {
					t.Fatalf("variant %s ID-less 1/11/21/31 replay had %d rearms over 4000s, want 0", variant, rearms)
				}
				wantFirstStall := time.Duration((startStep+3)*10)*time.Second + timeout
				if firstStall != wantFirstStall {
					t.Fatalf("variant %s ID-less replay first stalled at %v, want %v", variant, firstStall, wantFirstStall)
				}
			})

			t.Run(fmt.Sprintf("healthy_c_generation_stays_healthy_and_clears_above_peak_or_idle_%s_%s", variant, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				startStep := setupRearmedBeforeHandoff(t, detector, variant)

				// Healthy C: 1 -> 11 -> 21 -> ... -> 101 (<= 110) must never stall and must
				// keep rolloverArmed == false until strictly exceeding preRolloverTokens (110).
				for i := range 11 {
					elapsed := time.Duration((startStep+i)*10) * time.Second
					tokens := uint64(1 + i*10)
					stalled, dur := detector.Observe(OMLXActivitySnapshot{
						ActiveRequests:       1,
						GeneratingRequests:   1,
						TotalGeneratedTokens: tokens,
					}, now.Add(elapsed))
					if stalled || dur != 0 {
						t.Fatalf("variant %s healthy step %d (+%v, tokens=%d) = (%v, %v), want (false, 0)", variant, i, elapsed, tokens, stalled, dur)
					}
					if detector.rolloverArmed || !detector.handoffRearmBlocked {
						t.Fatalf("variant %s healthy tokens=%d <= 110: rolloverArmed=%v handoffRearmBlocked=%v, want (false, true)",
							variant, tokens, detector.rolloverArmed, detector.handoffRearmBlocked)
					}
				}

				// Strictly beating preRolloverTokens (111 > 110) clears handoffRearmBlocked and re-arms rollover.
				if stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:       1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: 111,
				}, now.Add(time.Duration((startStep+11)*10)*time.Second)); stalled || dur != 0 {
					t.Fatalf("variant %s exceeding 110 = (%v, %v), want (false, 0)", variant, stalled, dur)
				}
				if !detector.rolloverArmed || detector.handoffRearmBlocked {
					t.Fatalf("variant %s after 111 > 110: rolloverArmed=%v handoffRearmBlocked=%v, want (true, false)",
						variant, detector.rolloverArmed, detector.handoffRearmBlocked)
				}

				// Full idle also clears handoffRearmBlocked cleanly.
				idleDet := NewOMLXStallDetector(timeout)
				idleStart := setupRearmedBeforeHandoff(t, idleDet, variant)
				for i, tok := range []uint64{1, 11, 21, 31} {
					_, _ = idleDet.Observe(OMLXActivitySnapshot{
						ActiveRequests: 1, GeneratingRequests: 1, TotalGeneratedTokens: tok,
					}, now.Add(time.Duration((idleStart+i)*10)*time.Second))
				}
				if idleDet.rolloverArmed || !idleDet.handoffRearmBlocked {
					t.Fatalf("variant %s before idle: rolloverArmed=%v handoffRearmBlocked=%v, want (false, true)",
						variant, idleDet.rolloverArmed, idleDet.handoffRearmBlocked)
				}
				_, _ = idleDet.Observe(OMLXActivitySnapshot{ActiveRequests: 0}, now.Add(time.Duration((idleStart+4)*10)*time.Second))
				if !idleDet.rolloverArmed || idleDet.handoffRearmBlocked {
					t.Fatalf("variant %s after idle: rolloverArmed=%v handoffRearmBlocked=%v, want (true, false)",
						variant, idleDet.rolloverArmed, idleDet.handoffRearmBlocked)
				}
			})
		}

		t.Run(fmt.Sprintf("pure_aggregate_without_prefill_handoff_keeps_short_turns_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			seq := []uint64{1000, 100, 105, 110, 1, 11, 21, 31, 5, 15, 25}
			for i, tok := range seq {
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:       1,
					GeneratingRequests:   1,
					TotalGeneratedTokens: tok,
				}, now.Add(time.Duration(i*15)*time.Second))
				if stalled || dur != 0 {
					t.Fatalf("pure aggregate step %d (tokens=%d) = (%v, %v), want (false, 0)", i, tok, stalled, dur)
				}
			}
		})
	}
}

func TestOMLXStallDetectorHeadOnlyRegressionDoesNotSuppressAdvancing257Tail(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 30, 0, 0, time.UTC)

	buildHeadRegressJSON := func(total, step int, tailProcessed int64) []byte {
		headID := fmt.Sprintf("r%d", (step%3)+1)
		headProc := int64(1000)
		if step >= 3 {
			headProc = 10
		}
		items := make([]map[string]any, total)
		items[0] = map[string]any{
			"request_id": headID,
			"processed":  headProc,
			"total":      8192,
			"phase":      "prefill",
		}
		for i := 1; i < total; i++ {
			proc := int64(100)
			if i == total-1 {
				proc = tailProcessed
			}
			items[i] = map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", i),
				"processed":  proc,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal head-regress JSON (n=%d): %v", total, err)
		}
		return raw
	}

	buildHeadRegressDirect := func(total, step int, tailProcessed int64) OMLXActivitySnapshot {
		headID := fmt.Sprintf("r%d", (step%3)+1)
		headProc := int64(1000)
		if step >= 3 {
			headProc = 10
		}
		entries := make([]OMLXPrefillEntry, total)
		entries[0] = OMLXPrefillEntry{
			RequestID: headID,
			Processed: headProc,
			Total:     8192,
			Phase:     "prefill",
		}
		for i := 1; i < total; i++ {
			proc := int64(100)
			if i == total-1 {
				proc = tailProcessed
			}
			entries[i] = OMLXPrefillEntry{
				RequestID: fmt.Sprintf("pf-%03d", i),
				Processed: proc,
				Total:     8192,
				Phase:     "prefill",
			}
		}
		return OMLXActivitySnapshot{
			ActiveRequests:     total,
			PrefillingRequests: total,
			PrefillEntries:     entries,
		}
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, count := range []int{65, 257} {
			t.Run(fmt.Sprintf("json_rotating_head_1000_to_10_advancing_tail_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity(buildHeadRegressJSON(count, step, int64(100+step)), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					stalled, dur := detector.Observe(act, ts)
					if stalled || dur != 0 {
						t.Fatalf("json n=%d step %d (+%v) false-stalled: (%v, %v)", count, step, elapsed, stalled, dur)
					}
				}
			})

			t.Run(fmt.Sprintf("direct_rotating_head_1000_to_10_advancing_tail_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					snap := buildHeadRegressDirect(count, step, int64(100+step))
					stalled, dur := detector.Observe(snap, now.Add(elapsed))
					if stalled || dur != 0 {
						t.Fatalf("direct n=%d step %d (+%v) false-stalled: (%v, %v)", count, step, elapsed, stalled, dur)
					}
				}
			})

			t.Run(fmt.Sprintf("json_rotating_head_1000_to_10_oscillating_tail_stalls_%d_%s", count, timeout), func(t *testing.T) {
				t.Parallel()
				detector := NewOMLXStallDetector(timeout)
				osc := []int64{1000, 500}
				firstStall := time.Duration(-1)
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					ts := now.Add(elapsed)
					act, err := decodeOMLXActivity(buildHeadRegressJSON(count, step, osc[step%len(osc)]), ts)
					if err != nil {
						t.Fatalf("step %d decode: %v", step, err)
					}
					stalled, _ := detector.Observe(act, ts)
					if stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !stalled {
						t.Fatalf("oscillating n=%d step %d (+%v) cleared stall after %v", count, step, elapsed, firstStall)
					}
				}
				if firstStall != timeout {
					t.Fatalf("oscillating tail n=%d with head regression first stalled at %v, want %v", count, firstStall, timeout)
				}
			})
		}

		t.Run(fmt.Sprintf("fixed_head_1000_to_10_advancing_257_tail_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				entries := make([]OMLXPrefillEntry, 257)
				headProc := int64(1000)
				if step >= 1 {
					headProc = 10
				}
				entries[0] = OMLXPrefillEntry{RequestID: "pf-000", Processed: headProc, Total: 8192, Phase: "prefill"}
				for i := 1; i < 257; i++ {
					proc := int64(100)
					if i == 256 {
						proc = int64(100 + step)
					}
					entries[i] = OMLXPrefillEntry{
						RequestID: fmt.Sprintf("pf-%03d", i),
						Processed: proc,
						Total:     8192,
						Phase:     "prefill",
					}
				}
				stalled, dur := detector.Observe(OMLXActivitySnapshot{
					ActiveRequests:     257,
					PrefillingRequests: 257,
					PrefillEntries:     entries,
				}, now.Add(elapsed))
				if stalled || dur != 0 {
					t.Fatalf("fixed head n=257 step %d (+%v) false-stalled: (%v, %v)", step, elapsed, stalled, dur)
				}
			}
		})

		t.Run(fmt.Sprintf("boundary_crossing_head_peak_to_tail_crawl_still_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			// pf-256 starts in tail at 100, moves into head at 1000 (step 1), then drops back
			// into tail crawling 200 -> 300 -> ... -> 1000 (still <= its head peak 1000).
			// Must stall cleanly at 10s + timeout without letting stale tail peak reset timer.
			detector := NewOMLXStallDetector(timeout)
			buildOrder := func(reverse bool, p256Proc int64, headZeroID string) OMLXActivitySnapshot {
				entries := make([]OMLXPrefillEntry, 257)
				for i := range 257 {
					idx := i
					if reverse {
						idx = 256 - i
					}
					id := fmt.Sprintf("pf-%03d", idx)
					if idx == 0 && headZeroID != "" {
						id = headZeroID
					}
					proc := int64(100)
					if idx == 256 {
						proc = p256Proc
					}
					entries[i] = OMLXPrefillEntry{RequestID: id, Processed: proc, Total: 8192, Phase: "prefill"}
				}
				return OMLXActivitySnapshot{
					ActiveRequests:     257,
					PrefillingRequests: 257,
					PrefillEntries:     entries,
				}
			}

			firstStall := time.Duration(-1)
			for step := 0; step <= 10; step++ {
				elapsed := time.Duration(step*10) * time.Second
				var snap OMLXActivitySnapshot
				switch step {
				case 0:
					snap = buildOrder(false, 100, "")
				case 1:
					snap = buildOrder(true, 1000, "")
				case 2:
					snap = buildOrder(false, 200, "")
				default:
					// Even swapping head index 0 on later polls must not unlock the tainted tail crawl.
					headID := ""
					if step >= 4 {
						headID = fmt.Sprintf("swap-%d", step)
					}
					snap = buildOrder(false, int64(200+(step-2)*100), headID)
				}
				stalled, _ := detector.Observe(snap, now.Add(elapsed))
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("boundary-crossing step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			wantStall := 10*time.Second + timeout
			if firstStall != wantStall {
				t.Fatalf("boundary-crossing head-peak-to-tail crawl first stalled at %v, want %v", firstStall, wantStall)
			}
		})
	}
}

func newLoopbackOMLXTestClient(t *testing.T, timeout time.Duration, start time.Time) (*OMLXTelemetryClient, *time.Time, func([]byte)) {
	t.Helper()
	var (
		mu      sync.Mutex
		payload = []byte(`{"active_requests":0}`)
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			mu.Lock()
			body := append([]byte(nil), payload...)
			mu.Unlock()
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	curNow := start
	client, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{
		BaseURL:      srv.URL,
		StallTimeout: timeout,
		Now:          func() time.Time { return curNow },
	})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}
	setPayload := func(next []byte) {
		mu.Lock()
		payload = append([]byte(nil), next...)
		mu.Unlock()
	}
	return client, &curNow, setPayload
}

func inspectOMLXDetectorPrefillLocked(d *OMLXStallDetector, reqID string) (primaryLen, maxBucketLen int, peak int64, found bool) {
	if d == nil {
		return 0, 0, 0, false
	}
	primaryLen = len(d.lastPrefillProcessed)
	if d.overflowPrefillBuckets != nil {
		for row := range omlxPrefillOverflowRows {
			for bIdx := range omlxPrefillOverflowBuckets {
				if n := len(d.overflowPrefillBuckets.buckets[row][bIdx]); n > maxBucketLen {
					maxBucketLen = n
				}
			}
		}
	}
	if reqID == "" {
		return primaryLen, maxBucketLen, 0, false
	}
	if entry, ok := d.lastPrefillProcessed[reqID]; ok {
		return primaryLen, maxBucketLen, entry.maxProcessed, true
	}
	if d.overflowPrefillBuckets != nil {
		p, ok := d.overflowPrefillBuckets.peekSingleton(reqID)
		return primaryLen, maxBucketLen, p, ok
	}
	return primaryLen, maxBucketLen, 0, false
}

func TestOMLXStallDetectorTurnoverWithSiblingDropAndRecovery(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)

	buildBody := func(sibTok uint64, freshID string, freshTok uint64) []byte {
		return []byte(fmt.Sprintf(
			`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
			sibTok, freshID, freshTok,
		))
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("fresh_turnover_with_sibling_135_100_135_flat_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			// Fresh generating IDs turn over (5 -> 45 -> 50 -> 55 -> ...) alongside
			// a sibling that drops 135 -> 100, recovers 100 -> 135, then stays flat.
			for step := 0; step <= 12; step++ {
				*curNow = now.Add(time.Duration(step*10) * time.Second)
				sibTok := uint64(135)
				if step == 1 {
					sibTok = 100
				}
				freshTok := uint64(5)
				if step >= 1 {
					freshTok = uint64(45 + (step-1)*5)
				}
				setPayload(buildBody(sibTok, fmt.Sprintf("fresh-%d", step), freshTok))
				assessment := client.AssessHealth(context.Background())
				if !assessment.Healthy || assessment.Stalled || assessment.StallDuration != 0 {
					t.Fatalf("step %d (+%v, sib=%d, fresh=%d) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
						step, time.Duration(step*10)*time.Second, sibTok, freshTok,
						assessment.Healthy, assessment.Stalled, assessment.StallDuration, assessment.Reason)
				}
			}
		})

		t.Run(fmt.Sprintf("fresh_turnover_with_gradual_sibling_recovery_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			sibSeq := []uint64{135, 100, 115, 125, 135}
			for step := 0; step <= 12; step++ {
				*curNow = now.Add(time.Duration(step*10) * time.Second)
				sibTok := sibSeq[len(sibSeq)-1]
				if step < len(sibSeq) {
					sibTok = sibSeq[step]
				}
				freshTok := uint64(5)
				if step >= 1 {
					freshTok = uint64(45 + (step-1)*5)
				}
				setPayload(buildBody(sibTok, fmt.Sprintf("grad-%d", step), freshTok))
				assessment := client.AssessHealth(context.Background())
				if !assessment.Healthy || assessment.Stalled || assessment.StallDuration != 0 {
					t.Fatalf("gradual step %d (+%v, sib=%d, fresh=%d) false-stalled: %+v",
						step, time.Duration(step*10)*time.Second, sibTok, freshTok, assessment)
				}
			}
		})

		t.Run(fmt.Sprintf("negative_controls_still_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()

			// Pure sibling recovery (135 -> 100 -> 115 -> 125 -> 135 -> flat) paired
			// with oscillating fresh IDs (5 -> 45 -> 44 -> 45 -> 44 -> ...) must stall.
			recClient, recNow, setRecPayload := newLoopbackOMLXTestClient(t, timeout, now)
			sibSeq := []uint64{135, 100, 115, 125, 135}
			recFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*recNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step < len(sibSeq) {
					sibTok = sibSeq[step]
				}
				freshTok := uint64(5)
				if step == 1 {
					freshTok = 45
				} else if step >= 2 {
					if step%2 == 0 {
						freshTok = 44
					} else {
						freshTok = 45
					}
				}
				setRecPayload(buildBody(sibTok, fmt.Sprintf("osc-%d", step), freshTok))
				a := recClient.AssessHealth(context.Background())
				if a.Stalled && recFirstStall < 0 {
					recFirstStall = elapsed
				}
				if recFirstStall >= 0 && !a.Stalled {
					t.Fatalf("pure sibling recovery step %d (+%v) cleared stall after %v", step, elapsed, recFirstStall)
				}
			}
			wantRecStall := 10*time.Second + timeout
			if recFirstStall != wantRecStall {
				t.Fatalf("pure sibling recovery first stalled at %v, want %v", recFirstStall, wantRecStall)
			}

			// Same-ID 400 -> 100 -> 200 -> 400 bounce still stalls cleanly at timeout.
			sameClient, sameNow, setSamePayload := newLoopbackOMLXTestClient(t, timeout, now)
			sameCycle := []uint64{400, 100, 200}
			sameFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*sameNow = now.Add(elapsed)
				setSamePayload([]byte(fmt.Sprintf(
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"same-g","generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					sameCycle[step%len(sameCycle)],
				)))
				a := sameClient.AssessHealth(context.Background())
				if a.Stalled && sameFirstStall < 0 {
					sameFirstStall = elapsed
				}
				if sameFirstStall >= 0 && !a.Stalled {
					t.Fatalf("same-ID bounce step %d (+%v) cleared stall after %v", step, elapsed, sameFirstStall)
				}
			}
			if sameFirstStall != timeout {
				t.Fatalf("same-ID bounce first stalled at %v, want %v", sameFirstStall, timeout)
			}

			// Non-rising fresh IDs alongside sibling 135 -> 100 -> 135 -> flat still stall at timeout.
			flatClient, flatNow, setFlatPayload := newLoopbackOMLXTestClient(t, timeout, now)
			flatFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*flatNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step == 1 {
					sibTok = 100
				}
				setFlatPayload(buildBody(sibTok, fmt.Sprintf("flat-%d", step), 5))
				a := flatClient.AssessHealth(context.Background())
				if a.Stalled && flatFirstStall < 0 {
					flatFirstStall = elapsed
				}
				if flatFirstStall >= 0 && !a.Stalled {
					t.Fatalf("non-rising fresh IDs step %d (+%v) cleared stall after %v", step, elapsed, flatFirstStall)
				}
			}
			if flatFirstStall != timeout {
				t.Fatalf("non-rising fresh IDs first stalled at %v, want %v", flatFirstStall, timeout)
			}
		})
	}
}

func TestOMLXStallDetectorZeroTokenHandoffNotMaskedBySiblingPrefillAdvance(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 1, 15, 0, 0, time.UTC)

	buildActivityJSON := func(genCount int, genTokens uint64, prefill []OMLXPrefillEntry) []byte {
		model := map[string]any{
			"id": "Qwen3.5-9B-MLX-4bit",
		}
		if genCount > 0 {
			genItems := make([]map[string]any, genCount)
			for i := range genCount {
				tok := uint64(0)
				if i == 0 {
					tok = genTokens
				}
				genItems[i] = map[string]any{"generated_tokens": tok}
			}
			model["generating"] = genItems
		}
		if len(prefill) > 0 {
			pfItems := make([]map[string]any, len(prefill))
			for i, entry := range prefill {
				pfItems[i] = map[string]any{
					"request_id": entry.RequestID,
					"processed":  entry.Processed,
					"total":      entry.Total,
					"phase":      "prefill",
				}
			}
			model["prefilling"] = pfItems
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models":                []map[string]any{model},
				"total_active_requests": genCount + len(prefill),
			},
		})
		if err != nil {
			t.Fatalf("marshal activity JSON: %v", err)
		}
		return raw
	}

	setupLoopbackHandoff := func(t *testing.T, client *OMLXTelemetryClient, curNow *time.Time, setPayload func([]byte), variant string) int {
		t.Helper()
		pfC := OMLXPrefillEntry{RequestID: "req-c", Processed: 1000, Total: 16384}
		pfD := OMLXPrefillEntry{RequestID: "req-d", Processed: 500, Total: 16384}
		pfDAdv := OMLXPrefillEntry{RequestID: "req-d", Processed: 501, Total: 16384}

		seq := [][]byte{
			buildActivityJSON(2, 1000, []OMLXPrefillEntry{pfC, pfD}),
			buildActivityJSON(1, 100, []OMLXPrefillEntry{pfC, pfD}),
			buildActivityJSON(1, 105, []OMLXPrefillEntry{pfC, pfD}),
			buildActivityJSON(1, 110, []OMLXPrefillEntry{pfC, pfD}),
		}
		switch variant {
		case "cExitOnSecondZeroGenPollWithDAdvanceAndGen1":
			seq = append(seq,
				buildActivityJSON(0, 0, []OMLXPrefillEntry{pfC, pfD}),
				buildActivityJSON(1, 0, []OMLXPrefillEntry{pfDAdv}),
			)
		case "cExitOnSecondZeroGenPollWithDAdvanceAndGen0":
			seq = append(seq,
				buildActivityJSON(0, 0, []OMLXPrefillEntry{pfC, pfD}),
				buildActivityJSON(0, 0, []OMLXPrefillEntry{pfDAdv}),
			)
		case "cExitOnDropPollWithDAdvance":
			seq = append(seq,
				buildActivityJSON(1, 0, []OMLXPrefillEntry{pfDAdv}),
			)
		case "cAdvanceOnDropThenCExitWithDAdvance":
			pfCAdv := OMLXPrefillEntry{RequestID: "req-c", Processed: 2000, Total: 16384}
			seq = append(seq,
				buildActivityJSON(0, 0, []OMLXPrefillEntry{pfCAdv, pfD}),
				buildActivityJSON(1, 0, []OMLXPrefillEntry{pfDAdv}),
			)
		default:
			t.Fatalf("unknown variant %q", variant)
		}

		for step, body := range seq {
			*curNow = now.Add(time.Duration(step*10) * time.Second)
			setPayload(body)
			a := client.AssessHealth(context.Background())
			if !a.Healthy || a.Stalled {
				t.Fatalf("variant %s setup step %d false-stalled: %+v", variant, step, a)
			}
		}

		client.detector.mu.Lock()
		armed := client.detector.rolloverArmed
		blocked := client.detector.handoffRearmBlocked
		preRollover := client.detector.preRolloverTokens
		cEntry := client.detector.lastPrefillProcessed["req-c"]
		client.detector.mu.Unlock()
		if armed || !blocked || preRollover != 110 || !cEntry.handedOff {
			t.Fatalf("variant %s post-handoff state = (armed=%v blocked=%v preRollover=%d cHandedOff=%v), want (false, true, 110, true)",
				variant, armed, blocked, preRollover, cEntry.handedOff)
		}
		return len(seq)
	}

	variants := []string{
		"cExitOnSecondZeroGenPollWithDAdvanceAndGen1",
		"cExitOnSecondZeroGenPollWithDAdvanceAndGen0",
		"cExitOnDropPollWithDAdvance",
		"cAdvanceOnDropThenCExitWithDAdvance",
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, variant := range variants {
			t.Run(fmt.Sprintf("id_less_1_11_21_31_replay_zero_rearms_4000s_%s_%s", variant, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
				startStep := setupLoopbackHandoff(t, client, curNow, setPayload, variant)

				replayCycle := []uint64{1, 11, 21, 31}
				rearms := 0
				firstStall := time.Duration(-1)
				for step := 0; step <= 400; step++ {
					elapsed := time.Duration((startStep+step)*10) * time.Second
					*curNow = now.Add(elapsed)
					tokens := replayCycle[step%len(replayCycle)]
					setPayload(buildActivityJSON(1, tokens, nil))
					a := client.AssessHealth(context.Background())
					client.detector.mu.Lock()
					if client.detector.rolloverArmed {
						rearms++
					}
					client.detector.mu.Unlock()
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("variant %s replay step %d (+%v, tokens=%d) cleared stall after %v", variant, step, elapsed, tokens, firstStall)
					}
				}
				if rearms != 0 {
					t.Fatalf("variant %s ID-less 1/11/21/31 replay had %d re-arms over 4000s, want 0", variant, rearms)
				}
				wantFirstStall := time.Duration((startStep+3)*10)*time.Second + timeout
				if firstStall != wantFirstStall {
					t.Fatalf("variant %s ID-less replay first stalled at %v, want %v", variant, firstStall, wantFirstStall)
				}
			})

			t.Run(fmt.Sprintf("healthy_c_stays_healthy_and_clears_above_peak_%s_%s", variant, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
				startStep := setupLoopbackHandoff(t, client, curNow, setPayload, variant)

				for i := range 12 {
					elapsed := time.Duration((startStep+i)*10) * time.Second
					*curNow = now.Add(elapsed)
					tokens := uint64(1 + i*10)
					setPayload(buildActivityJSON(1, tokens, nil))
					a := client.AssessHealth(context.Background())
					if !a.Healthy || a.Stalled || a.StallDuration != 0 {
						t.Fatalf("variant %s healthy step %d (+%v, tokens=%d) false-stalled: %+v", variant, i, elapsed, tokens, a)
					}
				}
				client.detector.mu.Lock()
				armed := client.detector.rolloverArmed
				blocked := client.detector.handoffRearmBlocked
				client.detector.mu.Unlock()
				if !armed || blocked {
					t.Fatalf("variant %s after 111 > 110: (armed=%v blocked=%v), want (true, false)", variant, armed, blocked)
				}
			})
		}
	}
}

func TestOMLXStallDetectorHeadToTailMovePreservesPerIDPeak(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 1, 30, 0, 0, time.UTC)

	build257JSON := func(headFirstID string, headFirstProc int64, p257InHead bool, p257Proc int64, tailZeroProc int64) []byte {
		items := make([]map[string]any, 257)
		if p257InHead {
			items[0] = map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			}
			for i := 1; i < 256; i++ {
				items[i] = map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  int64(100),
					"total":      8192,
					"phase":      "prefill",
				}
			}
			items[256] = map[string]any{
				"request_id": headFirstID,
				"processed":  tailZeroProc,
				"total":      8192,
				"phase":      "prefill",
			}
		} else {
			items[0] = map[string]any{
				"request_id": headFirstID,
				"processed":  headFirstProc,
				"total":      8192,
				"phase":      "prefill",
			}
			for i := 1; i < 256; i++ {
				items[i] = map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  int64(100),
					"total":      8192,
					"phase":      "prefill",
				}
			}
			items[256] = map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal 257 prefill JSON: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, tc := range []struct {
			name            string
			tailDip         int64
			headReentryProc int64
		}{
			{name: "standard_reentry", tailDip: 100, headReentryProc: 100},
			{name: "tail_dip_99_reentry", tailDip: 99, headReentryProc: 100},
			{name: "high_head_2000_reentry", tailDip: 100, headReentryProc: 2000},
		} {
			t.Run(fmt.Sprintf("loopback_head_1000_to_tail_crawl_stalls_%s_%s", tc.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

				// Step 0: #257 starts in tail at 100.
				// Step 1: #257 moves into head at 1000 (recording peak 1000).
				// Step 2: #257 returns to tail at 100 with #1 replaced ONLY on re-entry.
				// Steps 3..18 (through 180s): #257 creeps 101 -> 102 -> ... -> 116 (< 1000).
				firstStall := time.Duration(-1)
				for step := 0; step <= 18; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(build257JSON("pf-001", 100, false, 100, 100))
					case 1:
						setPayload(build257JSON("pf-001", 100, true, 1000, tc.tailDip))
					default:
						setPayload(build257JSON("pf-new", tc.headReentryProc, false, int64(100+step-2), 100))
					}
					a := client.AssessHealth(context.Background())
					if a.Activity == nil || len(a.Activity.PrefillEntries) != maxOMLXPrefillEntries {
						t.Fatalf("step %d exported PrefillEntries len mismatch: act=%v", step, a.Activity)
					}
					client.detector.mu.Lock()
					trackedLen, maxBucketLen, p257Peak, hasP257 := inspectOMLXDetectorPrefillLocked(client.detector, "pf-257")
					client.detector.mu.Unlock()
					if trackedLen > maxOMLXTrackedPrefillEntries || maxBucketLen > omlxPrefillBucketCap {
						t.Fatalf("step %d state exceeded caps: tracked=%d maxBucket=%d", step, trackedLen, maxBucketLen)
					}
					if step >= 1 && (!hasP257 || p257Peak != 1000) {
						t.Fatalf("step %d pf-257 peak lost: has=%v peak=%d", step, hasP257, p257Peak)
					}
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("step %d (+%v) below-peak tail crawl cleared stall after %v", step, elapsed, firstStall)
					}
				}
				wantStall := 10*time.Second + timeout
				if firstStall != wantStall {
					t.Fatalf("head-to-tail below-peak crawl (%s) first stalled at %v, want %v", tc.name, firstStall, wantStall)
				}
			})
		}

		t.Run(fmt.Sprintf("direct_go_head_1000_to_tail_crawl_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			detector := NewOMLXStallDetector(timeout)
			buildDirect := func(headFirstID string, p257InHead bool, p257Proc int64) OMLXActivitySnapshot {
				entries := make([]OMLXPrefillEntry, 257)
				if p257InHead {
					entries[0] = OMLXPrefillEntry{RequestID: "pf-257", Processed: p257Proc, Total: 8192, Phase: "prefill"}
					for i := 1; i < 256; i++ {
						entries[i] = OMLXPrefillEntry{RequestID: fmt.Sprintf("pf-%03d", i+1), Processed: 100, Total: 8192, Phase: "prefill"}
					}
					entries[256] = OMLXPrefillEntry{RequestID: headFirstID, Processed: 100, Total: 8192, Phase: "prefill"}
				} else {
					entries[0] = OMLXPrefillEntry{RequestID: headFirstID, Processed: 100, Total: 8192, Phase: "prefill"}
					for i := 1; i < 256; i++ {
						entries[i] = OMLXPrefillEntry{RequestID: fmt.Sprintf("pf-%03d", i+1), Processed: 100, Total: 8192, Phase: "prefill"}
					}
					entries[256] = OMLXPrefillEntry{RequestID: "pf-257", Processed: p257Proc, Total: 8192, Phase: "prefill"}
				}
				return OMLXActivitySnapshot{
					ActiveRequests:     257,
					PrefillingRequests: 257,
					PrefillEntries:     entries,
				}
			}

			firstStall := time.Duration(-1)
			for step := 0; step <= 18; step++ {
				elapsed := time.Duration(step*10) * time.Second
				var snap OMLXActivitySnapshot
				switch step {
				case 0:
					snap = buildDirect("pf-001", false, 100)
				case 1:
					snap = buildDirect("pf-001", true, 1000)
				default:
					snap = buildDirect("pf-new", false, int64(100+step-2))
				}
				stalled, _ := detector.Observe(snap, now.Add(elapsed))
				if stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !stalled {
					t.Fatalf("direct step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			wantStall := 10*time.Second + timeout
			if firstStall != wantStall {
				t.Fatalf("direct head-to-tail crawl first stalled at %v, want %v", firstStall, wantStall)
			}
		})

		t.Run(fmt.Sprintf("genuinely_exceeding_1000_in_tail_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				switch step {
				case 0:
					setPayload(build257JSON("pf-001", 100, false, 100, 100))
				case 1:
					setPayload(build257JSON("pf-001", 100, true, 1000, 100))
				case 2:
					setPayload(build257JSON("pf-new", 100, false, 1000, 100))
				default:
					setPayload(build257JSON("pf-new", 100, false, int64(1000+step-2), 100))
				}
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled {
					t.Fatalf("exceeding-1000 step %d (+%v) false-stalled: %+v", step, elapsed, a)
				}
			}
		})

		t.Run(fmt.Sprintf("normal_rotating_head_1000_to_10_advancing_257_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				headID := fmt.Sprintf("r%d", (step%3)+1)
				headProc := int64(1000)
				if step >= 3 {
					headProc = 10
				}
				setPayload(build257JSON(headID, headProc, false, int64(100+step), 100))
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled || a.StallDuration != 0 {
					t.Fatalf("rotating-head step %d (+%v) false-stalled: %+v", step, elapsed, a)
				}
			}
		})
	}

	t.Run("bounded_detector_state_for_10000_ids", func(t *testing.T) {
		t.Parallel()
		detector := NewOMLXStallDetector(30 * time.Second)
		entries := make([]OMLXPrefillEntry, 10000)
		for i := range entries {
			entries[i] = OMLXPrefillEntry{
				RequestID: fmt.Sprintf("bulk-%05d", i),
				Processed: 100,
				Total:     8192,
				Phase:     "prefill",
			}
		}
		for step := 0; step <= 4; step++ {
			entries[9999].Processed = int64(100 + step*10)
			stalled, dur := detector.Observe(OMLXActivitySnapshot{
				ActiveRequests:     len(entries),
				PrefillingRequests: len(entries),
				PrefillEntries:     entries,
			}, now.Add(time.Duration(step*10)*time.Second))
			if stalled || dur != 0 {
				t.Fatalf("10k step %d false-stalled: (%v, %v)", step, stalled, dur)
			}
			trackedLen, maxBucketLen, _, _ := inspectOMLXDetectorPrefillLocked(detector, "")
			if trackedLen > maxOMLXTrackedPrefillEntries {
				t.Fatalf("10k step %d trackedPrefill = %d, want <= %d", step, trackedLen, maxOMLXTrackedPrefillEntries)
			}
			if maxBucketLen > omlxPrefillBucketCap {
				t.Fatalf("10k step %d max overflow bucket len = %d, want <= %d", step, maxBucketLen, omlxPrefillBucketCap)
			}
		}
	})
}

func TestOMLXStallDetectorTurnoverSmallStepWithSiblingDropAndRecovery(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 2, 0, 0, 0, time.UTC)

	buildBody := func(sibTok uint64, freshID string, freshTok uint64) []byte {
		return []byte(fmt.Sprintf(
			`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
			sibTok, freshID, freshTok,
		))
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("small_step_5_10_15_with_sibling_135_100_135_flat_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			// Poll 0: fresh=5, sib=135 (total=140).
			// Poll 1: fresh=10, sib=100 (total=110, rejected drop; sibling drops by 35).
			// Poll 2+: fresh=15,20,25,... with sib=135 -> must see net fresh rise on Poll 2
			// and stay healthy at both 30s and 60s timeouts without stalling until 80s.
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step == 1 {
					sibTok = 100
				}
				freshTok := uint64(5 + step*5)
				setPayload(buildBody(sibTok, fmt.Sprintf("small-%d", step), freshTok))
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled || a.StallDuration != 0 {
					t.Fatalf("step %d (+%v, sib=%d, fresh=%d) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
						step, elapsed, sibTok, freshTok, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
				}
				if step >= 2 {
					client.detector.mu.Lock()
					stalledElapsed := client.detector.stalledElapsed
					client.detector.mu.Unlock()
					if stalledElapsed != 0 {
						t.Fatalf("step %d (+%v, sib=%d, fresh=%d) stalledElapsed = %v, want 0",
							step, elapsed, sibTok, freshTok, stalledElapsed)
					}
				}
			}
		})

		t.Run(fmt.Sprintf("small_step_with_gradual_and_two_stage_sibling_recovery_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			cases := []struct {
				name   string
				sibSeq []uint64
			}{
				{name: "gradual_135_100_115_125_135", sibSeq: []uint64{135, 100, 115, 125, 135}},
				{name: "two_stage_135_100_80_135", sibSeq: []uint64{135, 100, 80, 135}},
			}
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
					for step := 0; step <= 12; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						sibTok := tc.sibSeq[len(tc.sibSeq)-1]
						if step < len(tc.sibSeq) {
							sibTok = tc.sibSeq[step]
						}
						freshTok := uint64(5 + step*5)
						setPayload(buildBody(sibTok, fmt.Sprintf("%s-%d", tc.name, step), freshTok))
						a := client.AssessHealth(context.Background())
						if !a.Healthy || a.Stalled || a.StallDuration != 0 {
							t.Fatalf("%s step %d (+%v, sib=%d, fresh=%d) false-stalled: %+v",
								tc.name, step, elapsed, sibTok, freshTok, a)
						}
					}
				})
			}
		})

		t.Run(fmt.Sprintf("negative_controls_still_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()

			// Repeating cycle (sib=135, fresh=5) -> (sib=100, fresh=10) -> (sib=135, fresh=15)
			// -> (sib=100, fresh=10) -> (sib=135, fresh=15) -> ... advances once at step 2
			// (total 150) and then must stall cleanly at 20s + timeout.
			cycClient, cycNow, setCycPayload := newLoopbackOMLXTestClient(t, timeout, now)
			cycFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*cycNow = now.Add(elapsed)
				var sibTok, freshTok uint64
				switch {
				case step == 0:
					sibTok, freshTok = 135, 5
				case step%2 == 1:
					sibTok, freshTok = 100, 10
				default:
					sibTok, freshTok = 135, 15
				}
				setCycPayload(buildBody(sibTok, fmt.Sprintf("cyc-%d", step), freshTok))
				a := cycClient.AssessHealth(context.Background())
				if a.Stalled && cycFirstStall < 0 {
					cycFirstStall = elapsed
				}
				if cycFirstStall >= 0 && !a.Stalled {
					t.Fatalf("cycle step %d (+%v) cleared stall after %v", step, elapsed, cycFirstStall)
				}
			}
			wantCycStall := 20*time.Second + timeout
			if cycFirstStall != wantCycStall {
				t.Fatalf("repeating cycle first stalled at %v, want %v", cycFirstStall, wantCycStall)
			}

			// Dipping fresh IDs (5 -> 1 -> 5 -> 1 -> ...) with sibling 135 -> 100 -> 135 -> 100
			// must never gain spurious progress from sibling recovery and must stall at timeout.
			dipClient, dipNow, setDipPayload := newLoopbackOMLXTestClient(t, timeout, now)
			dipFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*dipNow = now.Add(elapsed)
				sibTok, freshTok := uint64(135), uint64(5)
				if step%2 == 1 {
					sibTok, freshTok = 100, 1
				}
				setDipPayload(buildBody(sibTok, fmt.Sprintf("dip-%d", step), freshTok))
				a := dipClient.AssessHealth(context.Background())
				if a.Stalled && dipFirstStall < 0 {
					dipFirstStall = elapsed
				}
				if dipFirstStall >= 0 && !a.Stalled {
					t.Fatalf("dipping fresh step %d (+%v) cleared stall after %v", step, elapsed, dipFirstStall)
				}
			}
			if dipFirstStall != timeout {
				t.Fatalf("dipping fresh first stalled at %v, want %v", dipFirstStall, timeout)
			}

			// Regressed sibling absent from the watermark (S=135 -> exits while id1=145
			// sets watermark -> S re-enters regressed at 100..135 with fresh 10,50,55)
			// must not count S's replayed tokens toward beating id1=145.
			reenterClient, reenterNow, setReenterPayload := newLoopbackOMLXTestClient(t, timeout, now)
			reenterFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*reenterNow = now.Add(elapsed)
				var body []byte
				switch step {
				case 0:
					body = buildBody(135, "re-0", 5)
				case 1:
					body = []byte(`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"re-1","generated_tokens":145,"elapsed_seconds":3}]}]}}`)
				case 2:
					body = buildBody(100, "re-2", 10)
				default:
					sibTok := uint64(100)
					if step >= 4 {
						sibTok = 135
					}
					body = buildBody(sibTok, fmt.Sprintf("re-%d", step), uint64(50+(step-3)*5))
				}
				setReenterPayload(body)
				a := reenterClient.AssessHealth(context.Background())
				if a.Stalled && reenterFirstStall < 0 {
					reenterFirstStall = elapsed
				}
				if reenterFirstStall >= 0 && !a.Stalled {
					t.Fatalf("regressed re-entry step %d (+%v) cleared stall after %v", step, elapsed, reenterFirstStall)
				}
			}
			wantReenterStall := 10*time.Second + timeout
			if reenterFirstStall != wantReenterStall {
				t.Fatalf("regressed sibling re-entry first stalled at %v, want %v", reenterFirstStall, wantReenterStall)
			}
		})
	}
}

func TestOMLXStallDetectorFull256ActivePeersRetainsPromotedCrossingPeak(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 2, 15, 0, 0, time.UTC)

	build257At1001JSON := func(headFirstID string, headFirstProc int64, p257InHead bool, p257Proc int64, tailZeroProc int64) []byte {
		items := make([]map[string]any, 257)
		if p257InHead {
			items[0] = map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			}
			for i := 1; i < 256; i++ {
				items[i] = map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  int64(1001),
					"total":      8192,
					"phase":      "prefill",
				}
			}
			items[256] = map[string]any{
				"request_id": headFirstID,
				"processed":  tailZeroProc,
				"total":      8192,
				"phase":      "prefill",
			}
		} else {
			items[0] = map[string]any{
				"request_id": headFirstID,
				"processed":  headFirstProc,
				"total":      8192,
				"phase":      "prefill",
			}
			for i := 1; i < 256; i++ {
				items[i] = map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  int64(1001),
					"total":      8192,
					"phase":      "prefill",
				}
			}
			items[256] = map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal 257 prefill JSON: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, tc := range []struct {
			name            string
			rotateHeadPeer  bool
			headReentryID   string
			headReentryProc int64
		}{
			{name: "same_256_peers_reentry", headReentryID: "pf-001", headReentryProc: 1001},
			{name: "swapped_head_peer_1001_reentry", headReentryID: "pf-new", headReentryProc: 1001},
			{name: "rotating_head_peer_1001_reentry", rotateHeadPeer: true, headReentryProc: 1001},
			{name: "swapped_head_peer_2000_reentry", headReentryID: "pf-new", headReentryProc: 2000},
		} {
			t.Run(fmt.Sprintf("%s_%s", tc.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

				// Step 0: all 256 active head peers sit flat at 1001; #257 is in tail at 100.
				// Step 1: #257 moves into head at 1000 while all 256 peers remain active at 1001.
				// Steps 2..18 (through 180s): #257 returns to tail crawling 100 -> 101 -> ... -> 116.
				// Spillover peak map must preserve #257's peak 1000 and stall cleanly at 10s + timeout.
				firstStall := time.Duration(-1)
				for step := 0; step <= 18; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(build257At1001JSON("pf-001", 1001, false, 100, 1001))
					case 1:
						setPayload(build257At1001JSON("pf-001", 1001, true, 1000, 1001))
					default:
						headID := tc.headReentryID
						if tc.rotateHeadPeer {
							headID = fmt.Sprintf("pf-rot-%d", step)
						}
						setPayload(build257At1001JSON(headID, tc.headReentryProc, false, int64(100+step-2), 1001))
					}
					a := client.AssessHealth(context.Background())

					client.detector.mu.Lock()
					primaryLen, maxBucketLen, p257Peak, hasP257 := inspectOMLXDetectorPrefillLocked(client.detector, "pf-257")
					client.detector.mu.Unlock()
					if primaryLen > maxOMLXTrackedPrefillEntries || maxBucketLen > omlxPrefillBucketCap {
						t.Fatalf("step %d maps exceeded caps: primary=%d maxBucket=%d", step, primaryLen, maxBucketLen)
					}
					if step >= 1 && (!hasP257 || p257Peak != 1000) {
						t.Fatalf("step %d pf-257 peak lost: present=%v peak=%d", step, hasP257, p257Peak)
					}
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
					}
				}
				wantStall := 10*time.Second + timeout
				if firstStall != wantStall {
					t.Fatalf("%s first stalled at %v, want %v", tc.name, firstStall, wantStall)
				}
			})
		}
	}

	t.Run("spillover_map_bounded_and_cleared_on_idle_and_reset", func(t *testing.T) {
		t.Parallel()
		client, curNow, setPayload := newLoopbackOMLXTestClient(t, 30*time.Second, now)

		// Establish 256 active head peers flat at 1001.
		*curNow = now
		setPayload(build257At1001JSON("pf-001", 1001, false, 100, 1001))
		_ = client.AssessHealth(context.Background())

		// Promote 400 distinct spillover IDs at 1000 while all 256 peers remain active at 1001.
		for step := 1; step <= 400; step++ {
			*curNow = now.Add(time.Duration(step) * time.Second)
			items := make([]map[string]any, 257)
			items[0] = map[string]any{
				"request_id": fmt.Sprintf("spill-%04d", step),
				"processed":  int64(1000),
				"total":      8192,
				"phase":      "prefill",
			}
			for i := 1; i < 256; i++ {
				items[i] = map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  int64(1001),
					"total":      8192,
					"phase":      "prefill",
				}
			}
			items[256] = map[string]any{
				"request_id": "pf-001",
				"processed":  int64(1001),
				"total":      8192,
				"phase":      "prefill",
			}
			raw, err := json.Marshal(map[string]any{
				"active_models": map[string]any{
					"models": []map[string]any{{
						"id":         "Qwen3.5-9B-MLX-4bit",
						"prefilling": items,
					}},
				},
			})
			if err != nil {
				t.Fatalf("marshal churn payload: %v", err)
			}
			setPayload(raw)
			_ = client.AssessHealth(context.Background())

			client.detector.mu.Lock()
			primaryLen, maxBucketLen, _, _ := inspectOMLXDetectorPrefillLocked(client.detector, "")
			client.detector.mu.Unlock()
			if primaryLen > maxOMLXTrackedPrefillEntries || maxBucketLen > omlxPrefillBucketCap {
				t.Fatalf("churn step %d exceeded caps: primary=%d maxBucket=%d", step, primaryLen, maxBucketLen)
			}
		}

		// Idle clears both primary tracking and overflow bucket state.
		*curNow = now.Add(500 * time.Second)
		setPayload([]byte(`{"active_requests":0}`))
		_ = client.AssessHealth(context.Background())
		client.detector.mu.Lock()
		idlePrimary := len(client.detector.lastPrefillProcessed)
		idleOverflowNil := client.detector.overflowPrefillBuckets == nil
		idleWatermark := len(client.detector.watermarkGeneratingTokens)
		idleAnon := client.detector.watermarkAnonTokens
		client.detector.mu.Unlock()
		if idlePrimary != 0 || !idleOverflowNil || idleWatermark != 0 || idleAnon != 0 {
			t.Fatalf("after idle: primary=%d overflowNil=%v watermark=%d anon=%d, want (0, true, 0, 0)",
				idlePrimary, idleOverflowNil, idleWatermark, idleAnon)
		}

		// Populate overflow again and verify ResetStallDetector clears it.
		*curNow = now.Add(510 * time.Second)
		setPayload(build257At1001JSON("pf-001", 1001, false, 100, 1001))
		_ = client.AssessHealth(context.Background())
		*curNow = now.Add(520 * time.Second)
		setPayload(build257At1001JSON("pf-001", 1001, true, 1000, 1001))
		_ = client.AssessHealth(context.Background())
		client.ResetStallDetector()
		client.detector.mu.Lock()
		resetPrimary := len(client.detector.lastPrefillProcessed)
		resetOverflowNil := client.detector.overflowPrefillBuckets == nil
		resetWatermark := len(client.detector.watermarkGeneratingTokens)
		resetAnon := client.detector.watermarkAnonTokens
		client.detector.mu.Unlock()
		if resetPrimary != 0 || !resetOverflowNil || resetWatermark != 0 || resetAnon != 0 {
			t.Fatalf("after Reset: primary=%d overflowNil=%v watermark=%d anon=%d, want (0, true, 0, 0)",
				resetPrimary, resetOverflowNil, resetWatermark, resetAnon)
		}
	})
}

func TestOMLXStallDetectorTrackedTailAdvancePastPeakWithFreshTailPeer(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 2, 30, 0, 0, time.UTC)

	buildPrefillJSON := func(peerProc int64, p257InHead bool, p257Proc int64, extraTailID string, extraTailProc int64) []byte {
		count := 257
		if extraTailID != "" {
			count = 258
		}
		items := make([]map[string]any, 0, count)
		if p257InHead {
			items = append(items, map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			})
			for i := 1; i < 256; i++ {
				items = append(items, map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  peerProc,
					"total":      8192,
					"phase":      "prefill",
				})
			}
			items = append(items, map[string]any{
				"request_id": "pf-001",
				"processed":  peerProc,
				"total":      8192,
				"phase":      "prefill",
			})
		} else {
			for i := range 256 {
				items = append(items, map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  peerProc,
					"total":      8192,
					"phase":      "prefill",
				})
			}
			items = append(items, map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		if extraTailID != "" {
			items = append(items, map[string]any{
				"request_id": extraTailID,
				"processed":  extraTailProc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal prefill JSON: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, peerMode := range []struct {
			name     string
			peerProc int64
		}{
			{name: "primary_tracked_peers_100", peerProc: 100},
			{name: "spillover_tracked_peers_1001", peerProc: 1001},
		} {
			t.Run(fmt.Sprintf("advancing_past_1000_with_rotating_fresh_258_stays_healthy_%s_%s", peerMode.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

				// Step 0: #257 starts in tail at 100.
				// Step 1: #257 promotes to head at 1000 (tracked in primary or spillover).
				// Steps 2..12: #257 moves back to tail advancing 1001 -> 1002 -> ... -> 1011
				// alongside a rotating fresh #258 at 100 each poll (changing tail digest every poll).
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(buildPrefillJSON(peerMode.peerProc, false, 100, "", 0))
					case 1:
						setPayload(buildPrefillJSON(peerMode.peerProc, true, 1000, "", 0))
					default:
						setPayload(buildPrefillJSON(peerMode.peerProc, false, int64(1000+step-1), fmt.Sprintf("pf-258-%d", step), 100))
					}
					a := client.AssessHealth(context.Background())
					if !a.Healthy || a.Stalled || a.StallDuration != 0 {
						t.Fatalf("%s step %d (+%v) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
							peerMode.name, step, elapsed, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
					}
				}
			})

			t.Run(fmt.Sprintf("negative_control_below_peak_crawl_with_rotating_fresh_258_stalls_%s_%s", peerMode.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

				// Negative control: #257 (peak 1000) stays <= 1000 (100 -> 101 -> ... -> 116)
				// alongside rotating fresh #258 at 100 each poll -> must stall cleanly at 10s + timeout.
				firstStall := time.Duration(-1)
				for step := 0; step <= 18; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(buildPrefillJSON(peerMode.peerProc, false, 100, "", 0))
					case 1:
						setPayload(buildPrefillJSON(peerMode.peerProc, true, 1000, "", 0))
					default:
						setPayload(buildPrefillJSON(peerMode.peerProc, false, int64(100+step-2), fmt.Sprintf("pf-258-%d", step), 100))
					}
					a := client.AssessHealth(context.Background())
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("%s negative step %d (+%v) cleared stall after %v", peerMode.name, step, elapsed, firstStall)
					}
				}
				wantStall := 10*time.Second + timeout
				if firstStall != wantStall {
					t.Fatalf("%s negative below-peak crawl with fresh #258 first stalled at %v, want %v",
						peerMode.name, firstStall, wantStall)
				}
			})
		}

		t.Run(fmt.Sprintf("negative_control_258_untracked_tail_drop_and_recovery_while_sibling_promotes_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			// Step 0: head pf-001..pf-256 at 100, tail pf-257=100 and pf-258=1000.
			// Step 1: pf-257 promotes to head at 100 (unchanged) while pf-258 drops 1000 -> 100 in tail.
			// Step 2+: pf-258 bounces 100 -> 1000 -> 100 -> 1000 in tail while pf-257 stays flat at 100.
			// Must never misattribute pf-258's deficit to pf-257 or manufacture progress on recovery.
			firstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				switch {
				case step == 0:
					setPayload(buildPrefillJSON(100, false, 100, "pf-258", 1000))
				case step%2 == 1:
					setPayload(buildPrefillJSON(100, true, 100, "pf-258", 100))
				default:
					setPayload(buildPrefillJSON(100, true, 100, "pf-258", 1000))
				}
				a := client.AssessHealth(context.Background())
				if a.Stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !a.Stalled {
					t.Fatalf("258 tail bounce step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			if firstStall != timeout {
				t.Fatalf("258 untracked tail drop/recovery first stalled at %v, want %v", firstStall, timeout)
			}
		})
	}
}

func TestOMLXStallDetectorTurnoverWithGradualSiblingRecovery(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)

	buildBody := func(sibTok uint64, freshID string, freshTok uint64) []byte {
		return []byte(fmt.Sprintf(
			`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
			sibTok, freshID, freshTok,
		))
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("fresh_rising_5_10_15_with_gradual_sibling_135_100_101_102_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			// Poll 0: id1=5 + sibling=135 (raw=140).
			// Poll 1: id2=10 + sibling=100 (raw=110, rejected drop).
			// Poll 2+: id3=15,20,25,... + sibling=101,102,103,... (raw=116,122,128,...).
			// Raw rises over the previous full sample and normalized total rises,
			// so the detector must reset stalledElapsed at poll 2 and never false-stall.
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step >= 1 {
					sibTok = uint64(100 + step - 1)
					if sibTok > 135 {
						sibTok = 135
					}
				}
				freshTok := uint64(5 + step*5)
				setPayload(buildBody(sibTok, fmt.Sprintf("grad-%d", step), freshTok))
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled || a.StallDuration != 0 {
					t.Fatalf("step %d (+%v, sib=%d, fresh=%d) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
						step, elapsed, sibTok, freshTok, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
				}
				if step >= 2 {
					client.detector.mu.Lock()
					stalledElapsed := client.detector.stalledElapsed
					client.detector.mu.Unlock()
					if stalledElapsed != 0 {
						t.Fatalf("step %d (+%v, sib=%d, fresh=%d) stalledElapsed = %v, want 0",
							step, elapsed, sibTok, freshTok, stalledElapsed)
					}
				}
			}
		})

		t.Run(fmt.Sprintf("fresh_rising_with_sibling_135_100_flat_and_135_100_135_flat_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			for _, tc := range []struct {
				name       string
				recoverAt2 bool
			}{
				{name: "sibling_stays_100", recoverAt2: false},
				{name: "sibling_returns_135_flat", recoverAt2: true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
					for step := 0; step <= 12; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						sibTok := uint64(135)
						if step == 1 || (!tc.recoverAt2 && step >= 1) {
							sibTok = 100
						}
						freshTok := uint64(5 + step*5)
						setPayload(buildBody(sibTok, fmt.Sprintf("%s-%d", tc.name, step), freshTok))
						a := client.AssessHealth(context.Background())
						if !a.Healthy || a.Stalled || a.StallDuration != 0 {
							t.Fatalf("%s step %d (+%v, sib=%d, fresh=%d) false-stalled: %+v",
								tc.name, step, elapsed, sibTok, freshTok, a)
						}
					}
				})
			}
		})

		t.Run(fmt.Sprintf("negative_controls_still_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()

			// Pure sibling recovery with flat fresh IDs (5 -> 5 -> 5) and sibling
			// 135 -> 100 -> 101 -> 102 -> ... must stall cleanly at timeout.
			pureSibClient, pureSibNow, setPureSib := newLoopbackOMLXTestClient(t, timeout, now)
			pureSibFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*pureSibNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step >= 1 {
					sibTok = min(uint64(100+step-1), uint64(135))
				}
				setPureSib(buildBody(sibTok, fmt.Sprintf("flat-fresh-%d", step), 5))
				a := pureSibClient.AssessHealth(context.Background())
				if a.Stalled && pureSibFirstStall < 0 {
					pureSibFirstStall = elapsed
				}
				if pureSibFirstStall >= 0 && !a.Stalled {
					t.Fatalf("pure sibling recovery step %d (+%v) cleared stall after %v", step, elapsed, pureSibFirstStall)
				}
			}
			if pureSibFirstStall != timeout {
				t.Fatalf("pure sibling recovery first stalled at %v, want %v", pureSibFirstStall, timeout)
			}

			// Same-ID drop and gradual recovery (400 -> 100 -> 200 -> 400 -> ...)
			// must stall cleanly at timeout.
			sameIDClient, sameIDNow, setSameID := newLoopbackOMLXTestClient(t, timeout, now)
			sameIDFirstStall := time.Duration(-1)
			sameSeq := []uint64{400, 100, 200, 300, 400}
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*sameIDNow = now.Add(elapsed)
				tok := sameSeq[step%len(sameSeq)]
				setSameID([]byte(fmt.Sprintf(
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"same-1","generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					tok,
				)))
				a := sameIDClient.AssessHealth(context.Background())
				if a.Stalled && sameIDFirstStall < 0 {
					sameIDFirstStall = elapsed
				}
				if sameIDFirstStall >= 0 && !a.Stalled {
					t.Fatalf("same-ID drop/recovery step %d (+%v) cleared stall after %v", step, elapsed, sameIDFirstStall)
				}
			}
			if sameIDFirstStall != timeout {
				t.Fatalf("same-ID drop/recovery first stalled at %v, want %v", sameIDFirstStall, timeout)
			}

			// Low fresh climb (10 -> 15 -> 20 -> ...) after an earlier id1=100 watermark
			// with sibling 135 -> 100 -> 101 -> 102 -> ... stays below the normalized
			// watermark (200) and must stall cleanly at timeout.
			lowClimbClient, lowClimbNow, setLowClimb := newLoopbackOMLXTestClient(t, timeout, now)
			lowClimbFirstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*lowClimbNow = now.Add(elapsed)
				if step == 0 {
					setLowClimb(buildBody(135, "hi-0", 100))
				} else {
					sibTok := min(uint64(100+step-1), uint64(135))
					setLowClimb(buildBody(sibTok, fmt.Sprintf("lo-%d", step), uint64(10+(step-1)*5)))
				}
				a := lowClimbClient.AssessHealth(context.Background())
				if a.Stalled && lowClimbFirstStall < 0 {
					lowClimbFirstStall = elapsed
				}
				if lowClimbFirstStall >= 0 && !a.Stalled {
					t.Fatalf("low-climb step %d (+%v) cleared stall after %v", step, elapsed, lowClimbFirstStall)
				}
			}
			if lowClimbFirstStall != timeout {
				t.Fatalf("low-climb below watermark first stalled at %v, want %v", lowClimbFirstStall, timeout)
			}
		})
	}

	t.Run("prev_raw_generated_tokens_clears_on_idle_and_reset", func(t *testing.T) {
		t.Parallel()
		client, curNow, setPayload := newLoopbackOMLXTestClient(t, 30*time.Second, now)
		*curNow = now
		setPayload(buildBody(135, "r-0", 5))
		_ = client.AssessHealth(context.Background())
		client.detector.mu.Lock()
		gotBefore := client.detector.prevRawGeneratedTokens
		client.detector.mu.Unlock()
		if gotBefore != 140 {
			t.Fatalf("prevRawGeneratedTokens before idle = %d, want 140", gotBefore)
		}

		*curNow = now.Add(10 * time.Second)
		setPayload([]byte(`{"active_requests":0}`))
		_ = client.AssessHealth(context.Background())
		client.detector.mu.Lock()
		gotIdle := client.detector.prevRawGeneratedTokens
		client.detector.mu.Unlock()
		if gotIdle != 0 {
			t.Fatalf("prevRawGeneratedTokens after idle = %d, want 0", gotIdle)
		}

		*curNow = now.Add(20 * time.Second)
		setPayload(buildBody(135, "r-1", 5))
		_ = client.AssessHealth(context.Background())
		client.ResetStallDetector()
		client.detector.mu.Lock()
		gotReset := client.detector.prevRawGeneratedTokens
		client.detector.mu.Unlock()
		if gotReset != 0 {
			t.Fatalf("prevRawGeneratedTokens after Reset = %d, want 0", gotReset)
		}
	})
}

func TestOMLXStallDetectorMultiItemTailPeakPreservedAcrossHeadBounce(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 3, 15, 0, 0, time.UTC)

	buildMultiTailJSON := func(peerProc int64, p257InHead bool, p257Proc int64, tail258ID string, tail258Proc int64) []byte {
		items := make([]map[string]any, 0, 258)
		if p257InHead {
			items = append(items, map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			})
			for i := 1; i < 256; i++ {
				items = append(items, map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  peerProc,
					"total":      8192,
					"phase":      "prefill",
				})
			}
			items = append(items, map[string]any{
				"request_id": "pf-001",
				"processed":  peerProc,
				"total":      8192,
				"phase":      "prefill",
			})
		} else {
			for i := range 256 {
				items = append(items, map[string]any{
					"request_id": fmt.Sprintf("pf-%03d", i+1),
					"processed":  peerProc,
					"total":      8192,
					"phase":      "prefill",
				})
			}
			items = append(items, map[string]any{
				"request_id": "pf-257",
				"processed":  p257Proc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		items = append(items, map[string]any{
			"request_id": tail258ID,
			"processed":  tail258Proc,
			"total":      8192,
			"phase":      "prefill",
		})
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal multi-tail prefill JSON: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, peerProc := range []int64{100, 1001} {
			for _, rotating258 := range []bool{false, true} {
				tailMode := "fixed_258"
				if rotating258 {
					tailMode = "rotating_258"
				}
				t.Run(fmt.Sprintf("peers_%d_%s_tail1000_head100_tail_crawl_stalls_%s", peerProc, tailMode, timeout), func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

					// Step 0: #257 starts in a multi-item tail (#257=1000, #258=100).
					// Step 1: #257 bounces into head at 100 (regressed below 1000).
					// Steps 2..18 (through 180s): #257 returns to tail crawling 101..117.
					// #257's peak 1000 must be saved on step 0 and preserved across all moves
					// so the detector stalls cleanly at timeout (never missing through 180s).
					firstStall := time.Duration(-1)
					for step := 0; step <= 18; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						tail258ID := "pf-258"
						if rotating258 {
							tail258ID = fmt.Sprintf("pf-258-%d", step)
						}
						switch step {
						case 0:
							setPayload(buildMultiTailJSON(peerProc, false, 1000, tail258ID, 100))
						case 1:
							setPayload(buildMultiTailJSON(peerProc, true, 100, tail258ID, 100))
						default:
							setPayload(buildMultiTailJSON(peerProc, false, int64(101+step-2), tail258ID, 100))
						}
						a := client.AssessHealth(context.Background())

						client.detector.mu.Lock()
						primaryLen, maxBucketLen, p257Peak, ok := inspectOMLXDetectorPrefillLocked(client.detector, "pf-257")
						client.detector.mu.Unlock()
						if primaryLen > maxOMLXTrackedPrefillEntries || maxBucketLen > omlxPrefillBucketCap {
							t.Fatalf("step %d maps exceeded caps: primary=%d maxBucket=%d", step, primaryLen, maxBucketLen)
						}
						if !ok || p257Peak != 1000 {
							t.Fatalf("step %d pf-257 peak lost: present=%v peak=%d", step, ok, p257Peak)
						}
						if a.Stalled && firstStall < 0 {
							firstStall = elapsed
						}
						if firstStall >= 0 && !a.Stalled {
							t.Fatalf("step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
						}
					}
					if firstStall != timeout {
						t.Fatalf("peers=%d %s first stalled at %v, want %v", peerProc, tailMode, firstStall, timeout)
					}
				})

				t.Run(fmt.Sprintf("peers_%d_%s_exceeding_1000_after_bounce_stays_healthy_%s", peerProc, tailMode, timeout), func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

					for step := 0; step <= 12; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						tail258ID := "pf-258"
						if rotating258 {
							tail258ID = fmt.Sprintf("pf-258-%d", step)
						}
						switch step {
						case 0:
							setPayload(buildMultiTailJSON(peerProc, false, 1000, tail258ID, 100))
						case 1:
							setPayload(buildMultiTailJSON(peerProc, true, 100, tail258ID, 100))
						default:
							setPayload(buildMultiTailJSON(peerProc, false, int64(1001+step-2), tail258ID, 100))
						}
						a := client.AssessHealth(context.Background())
						if !a.Healthy || a.Stalled || a.StallDuration != 0 {
							t.Fatalf("peers=%d %s step %d (+%v) false-stalled: %+v", peerProc, tailMode, step, elapsed, a)
						}
					}
				})
			}
		}

		t.Run(fmt.Sprintf("non_continuous_all_set_reentry_with_deficit_does_not_reset_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			buildSet := func(peer1ID string, p257InHead bool, p257Proc int64) []byte {
				items := make([]map[string]any, 0, 257)
				if p257InHead {
					items = append(items, map[string]any{
						"request_id": "pf-257",
						"processed":  p257Proc,
						"total":      8192,
						"phase":      "prefill",
					})
					for i := 1; i < 256; i++ {
						items = append(items, map[string]any{
							"request_id": fmt.Sprintf("pf-%03d", i+1),
							"processed":  int64(100),
							"total":      8192,
							"phase":      "prefill",
						})
					}
					items = append(items, map[string]any{
						"request_id": peer1ID,
						"processed":  int64(100),
						"total":      8192,
						"phase":      "prefill",
					})
				} else {
					items = append(items, map[string]any{
						"request_id": peer1ID,
						"processed":  int64(100),
						"total":      8192,
						"phase":      "prefill",
					})
					for i := 1; i < 256; i++ {
						items = append(items, map[string]any{
							"request_id": fmt.Sprintf("pf-%03d", i+1),
							"processed":  int64(100),
							"total":      8192,
							"phase":      "prefill",
						})
					}
					items = append(items, map[string]any{
						"request_id": "pf-257",
						"processed":  p257Proc,
						"total":      8192,
						"phase":      "prefill",
					})
				}
				raw, err := json.Marshal(map[string]any{
					"active_models": map[string]any{
						"models": []map[string]any{{
							"id":         "Qwen3.5-9B-MLX-4bit",
							"prefilling": items,
						}},
					},
				})
				if err != nil {
					t.Fatalf("marshal set JSON: %v", err)
				}
				return raw
			}

			// Step 0: set S0 = {pf-001..pf-256(100), pf-257(100)}.
			// Step 1: set S1 = {pf-257(1000), pf-002..pf-256(100), pf-tmp(100)} (genuine advance).
			// Step 2: back to S0 with pf-257 regressed to 100 (deficit=900 must NOT advance S0).
			// Steps 3..18: pf-257 crawls 101..116 in S0 -> must stall at 10s + timeout.
			firstStall := time.Duration(-1)
			for step := 0; step <= 18; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				switch step {
				case 0:
					setPayload(buildSet("pf-001", false, 100))
				case 1:
					setPayload(buildSet("pf-tmp", true, 1000))
				default:
					setPayload(buildSet("pf-001", false, int64(100+step-2)))
				}
				a := client.AssessHealth(context.Background())
				if a.Stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !a.Stalled {
					t.Fatalf("S0->S1->S0 step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			wantStall := 10*time.Second + timeout
			if firstStall != wantStall {
				t.Fatalf("S0->S1->S0 re-entry first stalled at %v, want %v", firstStall, wantStall)
			}
		})
	}

	t.Run("high_peak_tail_id_survives_flat_100_tail_churn_within_256_cap", func(t *testing.T) {
		t.Parallel()
		client, curNow, setPayload := newLoopbackOMLXTestClient(t, 30*time.Second, now)

		buildChurnTail := func(step int, p257InHead bool, p257Proc int64) []byte {
			items := make([]map[string]any, 0, 260)
			if p257InHead {
				items = append(items, map[string]any{
					"request_id": "pf-257",
					"processed":  p257Proc,
					"total":      8192,
					"phase":      "prefill",
				})
				for i := 1; i < 256; i++ {
					items = append(items, map[string]any{
						"request_id": fmt.Sprintf("pf-%03d", i+1),
						"processed":  int64(1001),
						"total":      8192,
						"phase":      "prefill",
					})
				}
				items = append(items, map[string]any{
					"request_id": "pf-001",
					"processed":  int64(1001),
					"total":      8192,
					"phase":      "prefill",
				})
			} else {
				for i := range 256 {
					items = append(items, map[string]any{
						"request_id": fmt.Sprintf("pf-%03d", i+1),
						"processed":  int64(1001),
						"total":      8192,
						"phase":      "prefill",
					})
				}
				items = append(items, map[string]any{
					"request_id": "pf-257",
					"processed":  p257Proc,
					"total":      8192,
					"phase":      "prefill",
				})
			}
			for j := range 3 {
				items = append(items, map[string]any{
					"request_id": fmt.Sprintf("flat-churn-%04d-%d", step, j),
					"processed":  int64(100),
					"total":      8192,
					"phase":      "prefill",
				})
			}
			raw, err := json.Marshal(map[string]any{
				"active_models": map[string]any{
					"models": []map[string]any{{
						"id":         "Qwen3.5-9B-MLX-4bit",
						"prefilling": items,
					}},
				},
			})
			if err != nil {
				t.Fatalf("marshal churn tail JSON: %v", err)
			}
			return raw
		}

		// Step 0: #257 starts at tail(1000).
		// Steps 1..120: 360 unique flat-100 tail peers churn (> 256 cap) while
		// #257 bounces to head(100) and then crawls in tail(101..219 < 1000).
		firstStall := time.Duration(-1)
		for step := 0; step <= 120; step++ {
			elapsed := time.Duration(step*10) * time.Second
			*curNow = now.Add(elapsed)
			switch step {
			case 0:
				setPayload(buildChurnTail(step, false, 1000))
			case 1:
				setPayload(buildChurnTail(step, true, 100))
			default:
				setPayload(buildChurnTail(step, false, int64(101+step-2)))
			}
			a := client.AssessHealth(context.Background())
			client.detector.mu.Lock()
			primaryLen, maxBucketLen, p257Peak, ok := inspectOMLXDetectorPrefillLocked(client.detector, "pf-257")
			client.detector.mu.Unlock()
			if primaryLen > maxOMLXTrackedPrefillEntries || maxBucketLen > omlxPrefillBucketCap {
				t.Fatalf("churn step %d exceeded caps: primary=%d maxBucket=%d", step, primaryLen, maxBucketLen)
			}
			if !ok || p257Peak != 1000 {
				t.Fatalf("churn step %d lost pf-257 peak 1000: ok=%v peak=%d", step, ok, p257Peak)
			}
			if a.Stalled && firstStall < 0 {
				firstStall = elapsed
			}
			if firstStall >= 0 && !a.Stalled {
				t.Fatalf("churn step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
			}
		}
		if firstStall != 30*time.Second {
			t.Fatalf("flat-100 churn with high-peak #257 first stalled at %v, want 30s", firstStall)
		}

		// Idle clears all bounded prefill state cleanly.
		*curNow = now.Add(2000 * time.Second)
		setPayload([]byte(`{"active_requests":0}`))
		_ = client.AssessHealth(context.Background())
		client.detector.mu.Lock()
		if len(client.detector.lastPrefillProcessed) != 0 || client.detector.overflowPrefillBuckets != nil {
			t.Fatalf("prefill state not cleared on idle: primary=%d overflowNil=%v",
				len(client.detector.lastPrefillProcessed), client.detector.overflowPrefillBuckets == nil)
		}
		client.detector.mu.Unlock()
	})
}

func TestOMLXStallDetectorSoleTailPromotionWithNewTailOrPeerSwap(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 3, 30, 0, 0, time.UTC)

	buildSoleTailJSON := func(peerProc int64, p257Proc int64) []byte {
		items := make([]map[string]any, 0, 257)
		for i := range 256 {
			items = append(items, map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", i+1),
				"processed":  peerProc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		items = append(items, map[string]any{
			"request_id": "pf-257",
			"processed":  p257Proc,
			"total":      8192,
			"phase":      "prefill",
		})
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal sole-tail JSON: %v", err)
		}
		return raw
	}

	buildPromotedJSON := func(peerProc int64, p257Proc int64, tailItems []OMLXPrefillEntry) []byte {
		items := make([]map[string]any, 0, 256+len(tailItems))
		items = append(items, map[string]any{
			"request_id": "pf-257",
			"processed":  p257Proc,
			"total":      8192,
			"phase":      "prefill",
		})
		for i := 1; i < 256; i++ {
			items = append(items, map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", i+1),
				"processed":  peerProc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		for _, tail := range tailItems {
			items = append(items, map[string]any{
				"request_id": tail.RequestID,
				"processed":  tail.Processed,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal promoted JSON: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		timeoutStep := int(timeout / (10 * time.Second))
		for _, peerProc := range []int64{100, 1001} {
			for _, tc := range []struct {
				name      string
				tailItems []OMLXPrefillEntry
			}{
				{
					name: "new_tail_258_enters",
					tailItems: []OMLXPrefillEntry{
						{RequestID: "pf-001", Processed: peerProc},
						{RequestID: "pf-258", Processed: 100},
					},
				},
				{
					name: "head_peer_swaps",
					tailItems: []OMLXPrefillEntry{
						{RequestID: "pf-new", Processed: peerProc},
					},
				},
			} {
				t.Run(fmt.Sprintf("promote_100_to_1000_at_timeout_peers_%d_%s_%s", peerProc, tc.name, timeout), func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

					// Steps 0..timeoutStep-1: sole tail #257 sits flat at 100.
					// Step timeoutStep (exact timeout poll): #257 promotes to head(1000)
					// while #258 enters tail or a head peer swaps -> must NOT false-stall.
					for step := 0; step <= timeoutStep+2; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						if step < timeoutStep {
							setPayload(buildSoleTailJSON(peerProc, 100))
						} else {
							setPayload(buildPromotedJSON(peerProc, int64(1000+(step-timeoutStep)*100), tc.tailItems))
						}
						a := client.AssessHealth(context.Background())
						if !a.Healthy || a.Stalled || a.StallDuration != 0 {
							t.Fatalf("peers=%d %s step %d (+%v) false-stalled on promotion: healthy=%v stalled=%v dur=%v reason=%s",
								peerProc, tc.name, step, elapsed, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
						}
						if step >= timeoutStep {
							client.detector.mu.Lock()
							stalledElapsed := client.detector.stalledElapsed
							client.detector.mu.Unlock()
							if stalledElapsed != 0 {
								t.Fatalf("peers=%d %s step %d (+%v) stalledElapsed = %v, want 0",
									peerProc, tc.name, step, elapsed, stalledElapsed)
							}
						}
					}
				})

				t.Run(fmt.Sprintf("promote_100_to_200_below_peer_height_at_timeout_peers_%d_%s_%s", peerProc, tc.name, timeout), func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

					for step := 0; step <= timeoutStep+1; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						if step < timeoutStep {
							setPayload(buildSoleTailJSON(peerProc, 100))
						} else {
							setPayload(buildPromotedJSON(peerProc, int64(200+(step-timeoutStep)*50), tc.tailItems))
						}
						a := client.AssessHealth(context.Background())
						if !a.Healthy || a.Stalled || a.StallDuration != 0 {
							t.Fatalf("peers=%d %s step %d (+%v) false-stalled on 100->200 promotion: %+v",
								peerProc, tc.name, step, elapsed, a)
						}
					}
				})

				t.Run(fmt.Sprintf("negative_flat_or_regressed_promotion_at_timeout_stalls_peers_%d_%s_%s", peerProc, tc.name, timeout), func(t *testing.T) {
					t.Parallel()
					for _, neg := range []struct {
						label       string
						initialProc int64
						promoteProc int64
					}{
						{label: "flat_100_to_100", initialProc: 100, promoteProc: 100},
						{label: "regressed_1000_to_100", initialProc: 1000, promoteProc: 100},
					} {
						t.Run(neg.label, func(t *testing.T) {
							t.Parallel()
							client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
							for step := 0; step <= timeoutStep; step++ {
								elapsed := time.Duration(step*10) * time.Second
								*curNow = now.Add(elapsed)
								if step < timeoutStep {
									setPayload(buildSoleTailJSON(peerProc, neg.initialProc))
								} else {
									setPayload(buildPromotedJSON(peerProc, neg.promoteProc, tc.tailItems))
								}
								a := client.AssessHealth(context.Background())
								if step < timeoutStep && a.Stalled {
									t.Fatalf("%s step %d (+%v) stalled early: %+v", neg.label, step, elapsed, a)
								}
								if step == timeoutStep && (!a.Stalled || a.Healthy) {
									t.Fatalf("%s timeout step %d (+%v) failed to stall: %+v", neg.label, step, elapsed, a)
								}
							}
						})
					}
				})
			}
		}
	}
}

func TestOMLXStallDetectorTurnoverWithOscillatingRegressedSibling(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 0, 0, 0, time.UTC)

	buildBody := func(sibTok uint64, freshID string, freshTok uint64) []byte {
		return []byte(fmt.Sprintf(
			`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
			sibTok, freshID, freshTok,
		))
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		t.Run(fmt.Sprintf("stepped_fresh_turnover_with_oscillating_sibling_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

			// Fresh IDs advance in pairs (5, 45, 45, 50, 50, 55, 55, ...) while
			// sibling S oscillates 135, 100, 105, 100, 105, ... below its peak.
			// Raw sums repeat on odd steps (140, 145, 150, 150, 155, 155, 160),
			// yet fresh turnover genuinely advances every 20s and must stay healthy.
			for step := 0; step <= 18; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				sibTok := uint64(135)
				if step >= 1 {
					if step%2 == 1 {
						sibTok = 100
					} else {
						sibTok = 105
					}
				}
				freshTok := uint64(5)
				if step >= 1 {
					freshTok = uint64(45 + ((step-1)/2)*5)
				}
				setPayload(buildBody(sibTok, fmt.Sprintf("step-fresh-%d", step), freshTok))
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled {
					t.Fatalf("step %d (+%v, sib=%d, fresh=%d) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
						step, elapsed, sibTok, freshTok, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
				}
			}
		})

		t.Run(fmt.Sprintf("negative_flat_fresh_with_oscillating_sibling_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			for _, tc := range []struct {
				name      string
				step1Jump bool
				wantStall time.Duration
			}{
				{name: "flat_5", step1Jump: false, wantStall: timeout},
				{name: "frozen_at_45", step1Jump: true, wantStall: 10*time.Second + timeout},
			} {
				t.Run(tc.name, func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
					firstStall := time.Duration(-1)
					for step := 0; step <= 18; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						sibTok := uint64(135)
						if step >= 1 {
							if step%2 == 1 {
								sibTok = 100
							} else {
								sibTok = 105
							}
						}
						freshTok := uint64(5)
						if tc.step1Jump && step >= 1 {
							freshTok = 45
						}
						setPayload(buildBody(sibTok, fmt.Sprintf("%s-%d", tc.name, step), freshTok))
						a := client.AssessHealth(context.Background())
						if a.Stalled && firstStall < 0 {
							firstStall = elapsed
						}
						if firstStall >= 0 && !a.Stalled {
							t.Fatalf("%s step %d (+%v) cleared stall after %v", tc.name, step, elapsed, firstStall)
						}
					}
					if firstStall != tc.wantStall {
						t.Fatalf("%s first stalled at %v, want %v", tc.name, firstStall, tc.wantStall)
					}
				})
			}
		})
	}
}

func TestOMLXStallDetectorAnonymousZeroTokenRowDoesNotMaskSiblingRecovery(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 5, 0, 0, time.UTC)

	buildBody := func(sibTok uint64, freshID string, freshTok uint64, extraRow string) []byte {
		items := fmt.Sprintf(
			`{"request_id":"sib-g","generated_tokens":%d,"elapsed_seconds":3},{"request_id":%q,"generated_tokens":%d,"elapsed_seconds":3}`,
			sibTok, freshID, freshTok,
		)
		if extraRow != "" {
			items += "," + extraRow
		}
		return []byte(fmt.Sprintf(`{"active_models":{"models":[{"id":"m","generating":[%s]}]}}`, items))
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, tc := range []struct {
			name     string
			extraRow string
		}{
			{name: "anonymous_zero_token_row", extraRow: `{"generated_tokens":0,"elapsed_seconds":3}`},
			{name: "named_zero_token_row_control", extraRow: `{"request_id":"zero-row","generated_tokens":0,"elapsed_seconds":3}`},
		} {
			t.Run(fmt.Sprintf("%s_stalls_%s", tc.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)

				// 135+5 -> 100+10 -> 101+15, then freeze fresh ID at 15 while sibling
				// recovers 102..117 alongside an anonymous (or named) zero-token row.
				firstStall := time.Duration(-1)
				for step := 0; step <= 18; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					var body []byte
					switch step {
					case 0:
						body = buildBody(135, "f-0", 5, "")
					case 1:
						body = buildBody(100, "f-1", 10, "")
					case 2:
						body = buildBody(101, "f-2", 15, "")
					default:
						sibTok := uint64(102 + step - 3)
						body = buildBody(sibTok, "f-2", 15, tc.extraRow)
					}
					setPayload(body)
					a := client.AssessHealth(context.Background())
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("%s step %d (+%v) cleared stall after %v", tc.name, step, elapsed, firstStall)
					}
				}
				wantStall := 20*time.Second + timeout
				if firstStall != wantStall {
					t.Fatalf("%s first stalled at %v, want %v", tc.name, firstStall, wantStall)
				}
			})
		}

		t.Run(fmt.Sprintf("growing_anonymous_row_control_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			for step := 0; step <= 18; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				var body []byte
				switch step {
				case 0:
					body = buildBody(135, "f-0", 5, "")
				case 1:
					body = buildBody(100, "f-1", 10, "")
				case 2:
					body = buildBody(101, "f-2", 15, "")
				default:
					sibTok := uint64(102 + step - 3)
					anonTok := uint64((step - 2) * 5)
					body = buildBody(sibTok, "f-2", 15, fmt.Sprintf(`{"generated_tokens":%d,"elapsed_seconds":3}`, anonTok))
				}
				setPayload(body)
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled {
					t.Fatalf("growing anonymous row step %d (+%v) false-stalled: %+v", step, elapsed, a)
				}
			}
		})

		t.Run(fmt.Sprintf("negative_zero_sum_named_to_anonymous_shift_stalls_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			firstStall := time.Duration(-1)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				namedTok := uint64(100 - step)
				anonTok := uint64(step)
				setPayload([]byte(fmt.Sprintf(
					`{"active_models":{"models":[{"id":"m","generating":[{"request_id":"named-a","generated_tokens":%d,"elapsed_seconds":3},{"generated_tokens":%d,"elapsed_seconds":3}]}]}}`,
					namedTok, anonTok,
				)))
				a := client.AssessHealth(context.Background())
				if a.Stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !a.Stalled {
					t.Fatalf("zero-sum shift step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			if firstStall != timeout {
				t.Fatalf("zero-sum named-to-anonymous shift first stalled at %v, want %v", firstStall, timeout)
			}
		})
	}
}

func TestOMLXStallDetectorOverflowTailPeakSurvivesFull256PeerReplacement(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 10, 0, 0, time.UTC)

	buildPayload := func(tailItems []OMLXPrefillEntry) []byte {
		items := make([]map[string]any, 0, 256+len(tailItems))
		for i := range 256 {
			items = append(items, map[string]any{
				"request_id": fmt.Sprintf("pf-%03d", i+1),
				"processed":  int64(1001),
				"total":      8192,
				"phase":      "prefill",
			})
		}
		for _, tail := range tailItems {
			items = append(items, map[string]any{
				"request_id": tail.RequestID,
				"processed":  tail.Processed,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		return raw
	}

	buildReplacementTail := func(count int) []OMLXPrefillEntry {
		out := make([]OMLXPrefillEntry, count)
		for i := range count {
			out[i] = OMLXPrefillEntry{
				RequestID: fmt.Sprintf("rep-%03d", i+1),
				Processed: 1001,
			}
		}
		return out
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, repCount := range []int{255, 256, 512} {
			t.Run(fmt.Sprintf("replace_tail_with_%d_peers_then_below_peak_crawl_stalls_%s", repCount, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
				firstStall := time.Duration(-1)

				// Step 0: 256 heads at 1001 + sole tail T=1000.
				// Step 1: replace tail once with repCount peers at 1001 (without T).
				// Steps 2..25 (through 250s): T returns crawling 100..123 (< 1000).
				for step := 0; step <= 25; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(buildPayload([]OMLXPrefillEntry{{RequestID: "pf-tail-t", Processed: 1000}}))
					case 1:
						setPayload(buildPayload(buildReplacementTail(repCount)))
					default:
						setPayload(buildPayload([]OMLXPrefillEntry{{RequestID: "pf-tail-t", Processed: int64(100 + step - 2)}}))
					}
					a := client.AssessHealth(context.Background())
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("rep=%d step %d (+%v) cleared stall after %v", repCount, step, elapsed, firstStall)
					}
				}
				if firstStall != timeout {
					t.Fatalf("rep=%d below-peak crawl first stalled at %v, want %v", repCount, firstStall, timeout)
				}
			})
		}

		t.Run(fmt.Sprintf("replace_tail_with_256_peers_then_exceed_peak_stays_healthy_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			for step := 0; step <= 12; step++ {
				elapsed := time.Duration(step*10) * time.Second
				*curNow = now.Add(elapsed)
				switch step {
				case 0:
					setPayload(buildPayload([]OMLXPrefillEntry{{RequestID: "pf-tail-t", Processed: 1000}}))
				case 1:
					setPayload(buildPayload(buildReplacementTail(256)))
				default:
					setPayload(buildPayload([]OMLXPrefillEntry{{RequestID: "pf-tail-t", Processed: int64(1001 + step - 2)}}))
				}
				a := client.AssessHealth(context.Background())
				if !a.Healthy || a.Stalled {
					t.Fatalf("exceed-peak step %d (+%v) false-stalled: %+v", step, elapsed, a)
				}
			}
		})
	}
}

func TestOMLXStallDetectorPromotedTailAlternatingWith512FlatPeersStalls(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 15, 0, 0, time.UTC)

	marshalItems := func(t *testing.T, entries []OMLXPrefillEntry) []byte {
		t.Helper()
		items := make([]map[string]any, len(entries))
		for i, entry := range entries {
			items[i] = map[string]any{
				"request_id": entry.RequestID,
				"processed":  entry.Processed,
				"total":      8192,
				"phase":      "prefill",
			}
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal prefill items: %v", err)
		}
		return raw
	}

	build256HeadsWithTail := func(t *testing.T, tailID string, tailProc int64) []byte {
		t.Helper()
		entries := make([]OMLXPrefillEntry, 0, 257)
		for i := range 256 {
			entries = append(entries, OMLXPrefillEntry{RequestID: fmt.Sprintf("pf-%03d", i+1), Processed: 1001})
		}
		entries = append(entries, OMLXPrefillEntry{RequestID: tailID, Processed: tailProc})
		return marshalItems(t, entries)
	}

	build256HeadsWithTInHead := func(t *testing.T, tProc int64, keepPeer1InTail bool) []byte {
		t.Helper()
		entries := make([]OMLXPrefillEntry, 0, 257)
		entries = append(entries, OMLXPrefillEntry{RequestID: "pf-tail-t", Processed: tProc})
		for i := 1; i < 256; i++ {
			entries = append(entries, OMLXPrefillEntry{RequestID: fmt.Sprintf("pf-%03d", i+1), Processed: 1001})
		}
		if keepPeer1InTail {
			entries = append(entries, OMLXPrefillEntry{RequestID: "pf-001", Processed: 1001})
		}
		return marshalItems(t, entries)
	}

	build512FlatPeers := func(t *testing.T) []byte {
		t.Helper()
		entries := make([]OMLXPrefillEntry, 0, 512)
		for i := range 256 {
			entries = append(entries, OMLXPrefillEntry{RequestID: fmt.Sprintf("pf-%03d", i+1), Processed: 1001})
		}
		for i := range 256 {
			entries = append(entries, OMLXPrefillEntry{RequestID: fmt.Sprintf("flat-%03d", i+1), Processed: 1001})
		}
		return marshalItems(t, entries)
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, promoteKeepPeer1 := range []bool{false, true} {
			for _, revisitProc := range []int64{100, 101} {
				name := fmt.Sprintf("keepPeer1_%v_revisit_%d_%s", promoteKeepPeer1, revisitProc, timeout)
				t.Run(name, func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
					firstStall := time.Duration(-1)

					// Step 0: sole tail T=100.
					// Step 1: T promoted to head at 1000 (genuine advance at t=10s).
					// Steps 2..18 (through 180s): alternate 512 flat peers (without T)
					// and 256 heads containing T at revisitProc (100 or 101, both < 1000).
					for step := 0; step <= 18; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						switch {
						case step == 0:
							setPayload(build256HeadsWithTail(t, "pf-tail-t", 100))
						case step == 1:
							setPayload(build256HeadsWithTInHead(t, 1000, promoteKeepPeer1))
						case step%2 == 0:
							setPayload(build512FlatPeers(t))
						default:
							setPayload(build256HeadsWithTInHead(t, revisitProc, false))
						}
						a := client.AssessHealth(context.Background())
						if a.Stalled && firstStall < 0 {
							firstStall = elapsed
						}
						if firstStall >= 0 && !a.Stalled {
							t.Fatalf("%s step %d (+%v) cleared stall after %v", name, step, elapsed, firstStall)
						}
					}
					wantStall := 10*time.Second + timeout
					if firstStall != wantStall {
						t.Fatalf("%s first stalled at %v, want %v", name, firstStall, wantStall)
					}
				})
			}
		}
	}
}

func TestOMLXStallDetectorStaleOverflowSetsDoNotDelayStallOnBelowPeakReentry(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 20, 0, 0, time.UTC)

	buildSetWithTailT := func(t *testing.T, setPrefix string, tProc int64) []byte {
		t.Helper()
		items := make([]map[string]any, 0, 257)
		for i := range 256 {
			items = append(items, map[string]any{
				"request_id": fmt.Sprintf("%s-%03d", setPrefix, i+1),
				"processed":  int64(100),
				"total":      8192,
				"phase":      "prefill",
			})
		}
		items = append(items, map[string]any{
			"request_id": "pf-shared-t",
			"processed":  tProc,
			"total":      8192,
			"phase":      "prefill",
		})
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal set %s: %v", setPrefix, err)
		}
		return raw
	}

	buildSetWithHeadT := func(t *testing.T, setPrefix string, tProc int64) []byte {
		t.Helper()
		items := make([]map[string]any, 0, 257)
		items = append(items, map[string]any{
			"request_id": "pf-shared-t",
			"processed":  tProc,
			"total":      8192,
			"phase":      "prefill",
		})
		for i := range 256 {
			items = append(items, map[string]any{
				"request_id": fmt.Sprintf("%s-%03d", setPrefix, i+1),
				"processed":  int64(100),
				"total":      8192,
				"phase":      "prefill",
			})
		}
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal head set %s: %v", setPrefix, err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, reentryProc := range []int64{100, 101} {
			t.Run(fmt.Sprintf("setA_setB_setA_reentry_%d_%s", reentryProc, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
				firstStall := time.Duration(-1)

				// Step 0: Set A tail T=100.
				// Step 1: Set B head T=1000 (genuine advance at t=10s).
				// Steps 2..12: Set A tail T=reentryProc, then crawling below 1000.
				for step := 0; step <= 12; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					switch step {
					case 0:
						setPayload(buildSetWithTailT(t, "setA", 100))
					case 1:
						setPayload(buildSetWithHeadT(t, "setB", 1000))
					default:
						setPayload(buildSetWithTailT(t, "setA", reentryProc+int64(step-2)))
					}
					a := client.AssessHealth(context.Background())
					if a.Stalled && firstStall < 0 {
						firstStall = elapsed
					}
					if firstStall >= 0 && !a.Stalled {
						t.Fatalf("reentry=%d step %d (+%v) cleared stall after %v", reentryProc, step, elapsed, firstStall)
					}
				}
				wantStall := 10*time.Second + timeout
				if firstStall != wantStall {
					t.Fatalf("SetA->SetB->SetA(%d) first stalled at %v, want %v", reentryProc, firstStall, wantStall)
				}
			})
		}

		t.Run(fmt.Sprintf("eight_stale_sets_reentry_at_101_adds_zero_delay_%s", timeout), func(t *testing.T) {
			t.Parallel()
			client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
			firstStall := time.Duration(-1)

			// Seed eight distinct stale sets A0..A7 with tail T=100 at 1s intervals (t=0..7s),
			// then advance T to 1000 in Set B at t=10s (last genuine progress).
			// From t=20s onward (10s polling), cycling A0..A7 with T=101..102 (< 1000)
			// must stall at 10s + timeout (zero replay delay).
			for i := range 8 {
				*curNow = now.Add(time.Duration(i) * time.Second)
				setPayload(buildSetWithTailT(t, fmt.Sprintf("stale%d", i), 100))
				if a := client.AssessHealth(context.Background()); a.Stalled {
					t.Fatalf("seed stale%d stalled early: %+v", i, a)
				}
			}
			*curNow = now.Add(10 * time.Second)
			setPayload(buildSetWithHeadT(t, "setB", 1000))
			if a := client.AssessHealth(context.Background()); !a.Healthy || a.Stalled {
				t.Fatalf("setB advance at 10s failed: %+v", a)
			}

			for step := range 20 {
				elapsed := time.Duration(20+step*10) * time.Second
				*curNow = now.Add(elapsed)
				idx := step % 8
				round := step / 8
				setPayload(buildSetWithTailT(t, fmt.Sprintf("stale%d", idx), int64(101+round)))
				a := client.AssessHealth(context.Background())
				if a.Stalled && firstStall < 0 {
					firstStall = elapsed
				}
				if firstStall >= 0 && !a.Stalled {
					t.Fatalf("8-set cycle step %d (+%v) cleared stall after %v", step, elapsed, firstStall)
				}
			}
			wantStall := 10*time.Second + timeout
			if firstStall != wantStall {
				t.Fatalf("8 stale sets cycle first stalled at %v, want %v", firstStall, wantStall)
			}
		})
	}
}

func TestOMLXStallDetectorOverflow513AdvancingTailWithRotating512Peer(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 28, 4, 25, 0, 0, time.UTC)

	build513Payload := func(t *testing.T, totalPeers int, rotateLastPeer bool, step int, rotProc, tProc int64) []byte {
		t.Helper()
		items := make([]map[string]any, 0, totalPeers+1)
		for i := range totalPeers {
			reqID := fmt.Sprintf("pf-%03d", i+1)
			proc := int64(1001)
			if rotateLastPeer && i == totalPeers-1 {
				reqID = fmt.Sprintf("rot-peer-%d", step)
				proc = rotProc
			}
			items = append(items, map[string]any{
				"request_id": reqID,
				"processed":  proc,
				"total":      8192,
				"phase":      "prefill",
			})
		}
		items = append(items, map[string]any{
			"request_id": "pf-tail-513",
			"processed":  tProc,
			"total":      8192,
			"phase":      "prefill",
		})
		raw, err := json.Marshal(map[string]any{
			"active_models": map[string]any{
				"models": []map[string]any{{
					"id":         "Qwen3.5-9B-MLX-4bit",
					"prefilling": items,
				}},
			},
		})
		if err != nil {
			t.Fatalf("marshal 513 payload: %v", err)
		}
		return raw
	}

	for _, timeout := range []time.Duration{30 * time.Second, defaultOMLXStallTimeout} {
		for _, tc := range []struct {
			name           string
			totalPeers     int
			rotateLastPeer bool
		}{
			{name: "512_peers_rotating_512_advancing_513", totalPeers: 512, rotateLastPeer: true},
			{name: "512_peers_fixed_control", totalPeers: 512, rotateLastPeer: false},
			{name: "511_peers_rotating_511_total_512_control", totalPeers: 511, rotateLastPeer: true},
			{name: "1024_peers_rotating_1024_advancing_1025", totalPeers: 1024, rotateLastPeer: true},
		} {
			t.Run(fmt.Sprintf("%s_stays_healthy_%s", tc.name, timeout), func(t *testing.T) {
				t.Parallel()
				client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
				for step := 0; step <= 18; step++ {
					elapsed := time.Duration(step*10) * time.Second
					*curNow = now.Add(elapsed)
					setPayload(build513Payload(t, tc.totalPeers, tc.rotateLastPeer, step, 1001, int64(100+step)))
					a := client.AssessHealth(context.Background())
					if !a.Healthy || a.Stalled {
						t.Fatalf("%s step %d (+%v) false-stalled: healthy=%v stalled=%v dur=%v reason=%s",
							tc.name, step, elapsed, a.Healthy, a.Stalled, a.StallDuration, a.Reason)
					}
				}
			})
		}

		t.Run(fmt.Sprintf("negative_frozen_513_and_fake_rising_rotating_512_stall_%s", timeout), func(t *testing.T) {
			t.Parallel()
			for _, neg := range []struct {
				name       string
				fakeRising bool
			}{
				{name: "frozen_513_flat_rot_1001", fakeRising: false},
				{name: "frozen_513_fake_rising_rot", fakeRising: true},
			} {
				t.Run(neg.name, func(t *testing.T) {
					t.Parallel()
					client, curNow, setPayload := newLoopbackOMLXTestClient(t, timeout, now)
					firstStall := time.Duration(-1)
					for step := 0; step <= 12; step++ {
						elapsed := time.Duration(step*10) * time.Second
						*curNow = now.Add(elapsed)
						rotProc := int64(1001)
						if neg.fakeRising {
							rotProc = int64(500 + step*500)
						}
						setPayload(build513Payload(t, 512, true, step, rotProc, 100))
						a := client.AssessHealth(context.Background())
						if a.Stalled && firstStall < 0 {
							firstStall = elapsed
						}
						if firstStall >= 0 && !a.Stalled {
							t.Fatalf("%s step %d (+%v) cleared stall after %v", neg.name, step, elapsed, firstStall)
						}
					}
					if firstStall != timeout {
						t.Fatalf("%s first stalled at %v, want %v", neg.name, firstStall, timeout)
					}
				})
			}
		})
	}
}

func TestOMLXMountedV1SuffixPreservedAcrossHelpers(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name          string
		mountPrefix   string
		configBaseURL string
		wantSnapshot  string
	}{
		{
			name:          "lowercase_custom_v1_mount",
			mountPrefix:   "/custom/v1",
			configBaseURL: "/custom/v1/v1",
			wantSnapshot:  "/custom/v1/v1",
		},
		{
			name:          "uppercase_custom_V1_mount",
			mountPrefix:   "/custom/V1",
			configBaseURL: "/custom/V1",
			wantSnapshot:  "/custom/V1/v1",
		},
		{
			name:          "root_mount",
			mountPrefix:   "",
			configBaseURL: "",
			wantSnapshot:  "/v1",
		},
		{
			name:          "root_mount_configured_with_v1",
			mountPrefix:   "",
			configBaseURL: "/v1",
			wantSnapshot:  "/v1",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var (
				healthHits       atomic.Int32
				activityHits     atomic.Int32
				statsHits        atomic.Int32
				modelsStatusHits atomic.Int32
				statusHits       atomic.Int32
				updateCheckHits  atomic.Int32
				abortHits        atomic.Int32
				unexpectedMu     sync.Mutex
				unexpectedPaths  []string
			)

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/health":
					healthHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/admin/api/activity":
					activityHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"active_models":{"models":[{"id":"Qwen3.5-9B","prefilling":[{"request_id":"req-99","processed":450,"total":1000,"speed":950.0,"phase":"prefill"}]}]}}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/admin/api/stats":
					statsHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"loaded_models":1,"native_kernel_status":{"enabled":true},"ane_prefill":{"patch_available":false,"enabled":false},"custom_kernels":{"paged_attn":{"available":true}}}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/v1/models/status":
					modelsStatusHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"models":[{"id":"Qwen3.5-9B","loaded":true}]}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/api/status":
					statusHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"version":"0.8.6","models_loaded":1,"native_kernel_status":{"enabled":true}}`))
				case r.Method == http.MethodGet && r.URL.Path == tc.mountPrefix+"/admin/api/update-check":
					updateCheckHits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"current_version":"0.8.6","latest_version":"0.8.6","update_available":false}`))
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

			assertNoUnexpected := func(step string) {
				t.Helper()
				unexpectedMu.Lock()
				got := append([]string(nil), unexpectedPaths...)
				unexpectedMu.Unlock()
				if len(got) > 0 {
					t.Fatalf("%s sent requests to unexpected paths for mount %q: %v", step, tc.mountPrefix, got)
				}
			}

			cfg := OMLXConfig{
				BaseURL: srv.URL + tc.configBaseURL,
				APIKey:  "admin-secret",
			}
			backend, err := NewOMLXBackend(cfg)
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

			ctx := context.Background()

			// 1. Health + prefill activity probe via AssessHealth.
			health := backend.AssessHealth(ctx)
			if !health.Healthy || !health.HealthEndpointOK || !health.ActivityChecked {
				t.Fatalf("AssessHealth = %+v, want healthy with health+activity checked", health)
			}
			if healthHits.Load() != 1 || activityHits.Load() != 1 {
				t.Fatalf("AssessHealth hits = health:%d activity:%d, want 1/1", healthHits.Load(), activityHits.Load())
			}
			assertNoUnexpected("AssessHealth")

			// 2. Direct prefill poll via Telemetry().FetchActivity.
			activity, err := backend.Telemetry().FetchActivity(ctx)
			if err != nil {
				t.Fatalf("FetchActivity: %v", err)
			}
			if entry, found := activity.FindPrefill("req-99"); !found || entry.Processed != 450 {
				t.Fatalf("FindPrefill(req-99) = (%+v, %v), want found with processed=450", entry, found)
			}
			if activityHits.Load() != 2 {
				t.Fatalf("activityHits = %d, want 2", activityHits.Load())
			}
			assertNoUnexpected("FetchActivity")

			// 3. Stats via Telemetry().FetchStats.
			if _, err := backend.Telemetry().FetchStats(ctx); err != nil {
				t.Fatalf("FetchStats: %v", err)
			}
			if statsHits.Load() != 1 {
				t.Fatalf("statsHits = %d, want 1", statsHits.Load())
			}
			assertNoUnexpected("FetchStats")

			// 4. Single-request abort via backend.AbortRequest.
			if err := backend.AbortRequest(ctx, "Qwen3.5-9B", "req-99"); err != nil {
				t.Fatalf("AbortRequest: %v", err)
			}
			if abortHits.Load() != 1 {
				t.Fatalf("abortHits = %d, want 1", abortHits.Load())
			}
			assertNoUnexpected("AbortRequest")

			// 5. Update check via Telemetry().FetchUpdateCheck and RefreshOMLXRuntimeProbe.
			if upd, err := backend.Telemetry().FetchUpdateCheck(ctx); err != nil || upd.CurrentVersion != "0.8.6" {
				t.Fatalf("Telemetry().FetchUpdateCheck = (%+v, %v), want version 0.8.6", upd, err)
			}
			if updateCheckHits.Load() != 1 {
				t.Fatalf("updateCheckHits = %d, want 1", updateCheckHits.Load())
			}
			if probeSnap, err := backend.RefreshOMLXRuntimeProbe(ctx); err != nil || probeSnap.Version != "0.8.6" {
				t.Fatalf("RefreshOMLXRuntimeProbe = (%+v, %v), want version 0.8.6", probeSnap, err)
			}
			if statusHits.Load() != 1 || updateCheckHits.Load() != 2 {
				t.Fatalf("RefreshOMLXRuntimeProbe hits = status:%d updateCheck:%d, want 1/2", statusHits.Load(), updateCheckHits.Load())
			}
			assertNoUnexpected("RefreshOMLXRuntimeProbe")

			// 6. Snapshot publishes mounted /v1 endpoint without stripping the mount prefix.
			snap, specs, err := backend.Snapshot(ctx, time.Now())
			if err != nil {
				t.Fatalf("Snapshot: %v", err)
			}
			wantPublished := srv.URL + tc.wantSnapshot
			if len(snap.Models) != 1 || snap.Models[0].Endpoint == nil || snap.Models[0].Endpoint.BaseURL != wantPublished {
				t.Fatalf("Snapshot endpoint = %+v, want %q", snap.Models, wantPublished)
			}
			if len(specs) != 1 || specs[0].BaseURL != wantPublished {
				t.Fatalf("Snapshot DirectPiModelSpec = %+v, want %q", specs, wantPublished)
			}
			if modelsStatusHits.Load() != 1 {
				t.Fatalf("modelsStatusHits = %d, want 1", modelsStatusHits.Load())
			}
			assertNoUnexpected("Snapshot")

			// 7. Engine telemetry scrapers preserve the mount prefix.
			healthBefore := healthHits.Load()
			activityBefore := activityHits.Load()
			statsBefore := statsHits.Load()
			modelsBefore := modelsStatusHits.Load()
			statusBefore := statusHits.Load()

			engSnap, err := ScrapeOMLXBackendsTelemetry(ctx, backend)
			if err != nil || engSnap.OMLX == nil || !engSnap.OMLX.Healthy || engSnap.OMLX.BaseURL != wantRoot {
				t.Fatalf("ScrapeOMLXBackendsTelemetry = (%+v, %v), want healthy root %q", engSnap.OMLX, err, wantRoot)
			}
			if healthHits.Load() != healthBefore+1 || activityHits.Load() != activityBefore+1 ||
				statsHits.Load() != statsBefore+1 || modelsStatusHits.Load() != modelsBefore+1 ||
				statusHits.Load() != statusBefore+1 {
				t.Fatalf("ScrapeOMLXBackendsTelemetry deltas = health:%d activity:%d stats:%d models:%d status:%d, want 1/1/1/1/1",
					healthHits.Load()-healthBefore, activityHits.Load()-activityBefore,
					statsHits.Load()-statsBefore, modelsStatusHits.Load()-modelsBefore,
					statusHits.Load()-statusBefore)
			}
			assertNoUnexpected("ScrapeOMLXBackendsTelemetry")

			rtStatus, _ := ProbeOMLXEngineTelemetry(ctx, cfg)
			if !rtStatus.Healthy || rtStatus.BaseURL != wantRoot {
				t.Fatalf("ProbeOMLXEngineTelemetry = %+v, want healthy root %q", rtStatus, wantRoot)
			}
			if healthHits.Load() != healthBefore+2 || activityHits.Load() != activityBefore+2 ||
				statsHits.Load() != statsBefore+2 || modelsStatusHits.Load() != modelsBefore+2 ||
				statusHits.Load() != statusBefore+2 {
				t.Fatalf("ProbeOMLXEngineTelemetry deltas = health:%d activity:%d stats:%d models:%d status:%d, want 2/2/2/2/2",
					healthHits.Load()-healthBefore, activityHits.Load()-activityBefore,
					statsHits.Load()-statsBefore, modelsStatusHits.Load()-modelsBefore,
					statusHits.Load()-statusBefore)
			}
			assertNoUnexpected("ProbeOMLXEngineTelemetry")
		})
	}
}
