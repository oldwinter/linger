package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXTelemetryRejectsNonLoopback(t *testing.T) {
	if _, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: "http://192.168.1.50:8000"}); err == nil {
		t.Fatal("expected error for non-loopback telemetry URL")
	}
	if _, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: "https://127.0.0.1:8000"}); err == nil {
		t.Fatal("expected error for non-http scheme")
	}
}

func TestOMLXTelemetryStatsAndRedaction(t *testing.T) {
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
