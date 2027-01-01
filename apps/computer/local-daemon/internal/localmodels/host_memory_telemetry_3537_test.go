package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func newTestOMLXBackendFor3537(t *testing.T, cfg OMLXConfig) *OMLXBackend {
	t.Helper()
	if cfg.BaseURL == "" {
		cfg.BaseURL = "http://127.0.0.1:18080"
	}
	b, err := NewOMLXBackend(cfg)
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = b.Close(context.Background()) })
	return b
}

func TestIssue3537HostMemoryTelemetryMetalParity(t *testing.T) {
	t.Parallel()

	const (
		total24GiB  uint64 = 24 << 30
		metal12GiB  uint64 = 12 << 30
		model115GiB uint64 = (23 << 30) / 2 // 11.5 GiB
		wantRedline uint64 = 11_596_411_699 // floor(12 GiB * 90 / 100)
		wantCeiling uint64 = 10_952_166_604 // floor(12 GiB * 85 / 100)
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":             "custom/Qwen-11.5GiB",
						"model_type":     "llm",
						"loaded":         false,
						"context_length": 32768,
						"estimated_size": model115GiB,
					},
				},
			})
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"loaded_models":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	backend := newTestOMLXBackendFor3537(t, OMLXConfig{
		BaseURL:              srv.URL,
		TotalMemoryBytes:     total24GiB,
		MetalWorkingSetBytes: metal12GiB,
	})

	snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("backend.Snapshot: %v", err)
	}
	row := modelState(snap, normalizeOMLXWireModelID("custom/Qwen-11.5GiB"))
	if row == nil || row.FitsNow == nil || *row.FitsNow {
		t.Fatalf("OMLXBackend.Snapshot expected FitsNow=false for 11.5 GiB under 12 GiB Metal (redline %d), got %+v", wantRedline, row)
	}
	if got := computeOMLXSafeBudgetBytes(total24GiB, metal12GiB); got != wantRedline {
		t.Fatalf("computeOMLXSafeBudgetBytes(24GiB, 12GiB) = %d, want %d", got, wantRedline)
	}

	lib := New(Options{
		Tool:                 nil,
		Backends:             []LocalModelBackend{backend},
		HostTotalMemoryBytes: total24GiB,
	})
	t.Cleanup(lib.Close)

	telemetry, err := lib.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("ScrapeEngineTelemetry: %v", err)
	}
	if telemetry.HostMemory == nil {
		t.Fatal("HostMemory is nil")
	}
	hm := telemetry.HostMemory
	if hm.TotalBytes != total24GiB {
		t.Errorf("HostMemory.TotalBytes = %d, want %d", hm.TotalBytes, total24GiB)
	}
	if hm.MetalWorkingSetBytes != metal12GiB {
		t.Errorf("HostMemory.MetalWorkingSetBytes = %d, want %d", hm.MetalWorkingSetBytes, metal12GiB)
	}
	if hm.SafeCeilingBytes != wantCeiling {
		t.Errorf("HostMemory.SafeCeilingBytes = %d, want %d", hm.SafeCeilingBytes, wantCeiling)
	}
	if hm.SafeRedlineBytes != wantRedline {
		t.Errorf("HostMemory.SafeRedlineBytes = %d, want %d (delta=%+d bytes)", hm.SafeRedlineBytes, wantRedline, int64(hm.SafeRedlineBytes)-int64(wantRedline))
	}
	if hm.AvailableEstimateBytes != wantRedline {
		t.Errorf("HostMemory.AvailableEstimateBytes = %d, want %d", hm.AvailableEstimateBytes, wantRedline)
	}

	t.Run("saturating_available_estimate_when_loaded_exceeds_redline", func(t *testing.T) {
		t.Parallel()
		under := lib.collectHostMemoryTelemetry([]*OMLXBackend{backend}, []EngineModelTelemetry{
			{ID: "m1", OMLX: &EngineOMLXModelTelemetry{MemoryBytes: 6_200_000_000}},
		})
		if under == nil || under.AvailableEstimateBytes != wantRedline-6_200_000_000 {
			t.Fatalf("under-redline HostMemory = %+v, want avail %d", under, wantRedline-6_200_000_000)
		}
		over := lib.collectHostMemoryTelemetry([]*OMLXBackend{backend}, []EngineModelTelemetry{
			{ID: "m1", OMLX: &EngineOMLXModelTelemetry{MemoryBytes: wantRedline + (1 << 30)}},
		})
		if over == nil || over.AvailableEstimateBytes != 0 {
			t.Fatalf("over-redline HostMemory = %+v, want avail 0 (no underflow)", over)
		}
	})

	t.Run("detect_unified_memory_populates_budget_and_adaptive_guard", func(t *testing.T) {
		t.Parallel()
		b64 := newTestOMLXBackendFor3537(t, OMLXConfig{
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 64 << 30, 48 << 30
			},
		})
		lib64 := New(Options{Backends: []LocalModelBackend{b64}})
		t.Cleanup(lib64.Close)
		hm64 := lib64.collectHostMemoryTelemetry([]*OMLXBackend{b64}, nil)
		want64 := computeOMLXSafeBudgetBytes(64<<30, 48<<30)
		if hm64 == nil || hm64.TotalBytes != 64<<30 || hm64.MetalWorkingSetBytes != 48<<30 || hm64.SafeRedlineBytes != want64 {
			t.Fatalf("64 GiB DetectUnifiedMemory HostMemory = %+v, want total=%d metal=%d redline=%d", hm64, uint64(64<<30), uint64(48<<30), want64)
		}
		if hm64.OMLXMemoryGuardMode != "balanced" || hm64.OMLXMemoryGuardGB != 0 || hm64.OMLXMaxConcurrency != 4 {
			t.Fatalf("64 GiB DetectUnifiedMemory guard = (mode=%q gb=%d conc=%d), want (balanced, 0, 4)", hm64.OMLXMemoryGuardMode, hm64.OMLXMemoryGuardGB, hm64.OMLXMaxConcurrency)
		}
	})
}

func TestIssue3537SafeBudgetOverflowAndBoundaries(t *testing.T) {
	t.Parallel()

	const wantMax85 uint64 = 15_679_732_462_653_118_872
	cases := []struct {
		name  string
		total uint64
		metal uint64
		want  uint64
	}{
		{"zero_total_zero_metal", 0, 0, 0},
		{"zero_total_huge_metal", 0, math.MaxUint64, 0},
		{"24gib_12gib_metal", 24 << 30, 12 << 30, 11_596_411_699},
		{"24gib_metal_gt_total", 24 << 30, 48 << 30, UnifiedMemory24GiBSafeRedlineBytes},
		{"24gib_metal_overflow_boundary", 24 << 30, math.MaxUint64/90 + 2, UnifiedMemory24GiBSafeRedlineBytes},
		{"24gib_metal_max_uint64", 24 << 30, math.MaxUint64, UnifiedMemory24GiBSafeRedlineBytes},
		{"24gib_tiny_metal_does_not_zero", 24 << 30, 1, UnifiedMemory24GiBSafeRedlineBytes},
		{"16gib_10gib_metal", 16 << 30, 10 << 30, mulPercentFloor(10<<30, 85)},
		{"16gib_max_metal", 16 << 30, math.MaxUint64, 10 << 30},
		{"36gib_28gib_metal", 36 << 30, 28 << 30, mulPercentFloor(28<<30, 85)},
		{"max_total_max_metal", math.MaxUint64, math.MaxUint64, wantMax85},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := computeOMLXSafeBudgetBytes(tc.total, tc.metal); got != tc.want {
				t.Fatalf("computeOMLXSafeBudgetBytes(%d, %d) = %d, want %d", tc.total, tc.metal, got, tc.want)
			}
		})
	}

	// Verify collectHostMemoryTelemetry itself uses overflow-safe 90% arithmetic.
	for _, hugeMetal := range []uint64{math.MaxUint64/90 + 2, math.MaxUint64, 48 << 30} {
		lib := &Library{
			hostTotalMemoryBytes:     24 << 30,
			hostMetalWorkingSetBytes: hugeMetal,
		}
		hm := lib.collectHostMemoryTelemetry(nil, nil)
		if hm == nil || hm.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes {
			t.Fatalf("collectHostMemoryTelemetry(24GiB, metal=%d) = %+v, want SafeRedlineBytes=%d", hugeMetal, hm, UnifiedMemory24GiBSafeRedlineBytes)
		}
	}
}

func TestIssue3537MultiBackendOrderInvarianceAndTightening(t *testing.T) {
	t.Parallel()

	t.Run("mixed_tiers_nil_and_duplicate_entries_order_invariant", func(t *testing.T) {
		t.Parallel()
		bWide := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:              "http://127.0.0.1:18081",
			TotalMemoryBytes:     36 << 30,
			MetalWorkingSetBytes: 28 << 30,
		})
		bTight := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:              "http://127.0.0.1:18082",
			TotalMemoryBytes:     24 << 30,
			MetalWorkingSetBytes: 12 << 30,
			MemoryGuardGB:        11,
		})

		orders := [][]*OMLXBackend{
			{bWide, bTight},
			{bTight, bWide},
			{nil, bWide, nil, bTight, bWide, nil},
			{bTight, nil, bTight, bWide},
		}
		var baseline omlxBackendsUnifiedMemory
		for idx, order := range orders {
			got := resolveOMLXBackendsUnifiedMemory(order)
			if idx == 0 {
				baseline = got
			} else if got != baseline {
				t.Fatalf("order %d gave %+v, want %+v", idx, got, baseline)
			}
			if got.totalBytes != 24<<30 || got.metalWorkingSetBytes != 12<<30 || !got.hasGuard || got.guard.LimitGB != 11 {
				t.Fatalf("order %d unexpected resolved budget: %+v", idx, got)
			}
		}
	})

	t.Run("equal_tight_budgets_tiebreak_guard_deterministically", func(t *testing.T) {
		t.Parallel()
		pairCases := []struct {
			name    string
			cfgA    OMLXConfig
			cfgB    OMLXConfig
			wantGB  int
			wantCon int
			wantMod string
		}{
			{
				name:    "tighter_limit_gb_wins",
				cfgA:    OMLXConfig{BaseURL: "http://127.0.0.1:18091", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 14, MaxConcurrentRequests: 2},
				cfgB:    OMLXConfig{BaseURL: "http://127.0.0.1:18092", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 12, MaxConcurrentRequests: 2},
				wantGB:  12,
				wantCon: 2,
				wantMod: OMLXDefaultMemoryGuardMode,
			},
			{
				name:    "tighter_concurrency_wins_on_equal_gb",
				cfgA:    OMLXConfig{BaseURL: "http://127.0.0.1:18093", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 12, MaxConcurrentRequests: 2},
				cfgB:    OMLXConfig{BaseURL: "http://127.0.0.1:18094", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 12, MaxConcurrentRequests: 1},
				wantGB:  12,
				wantCon: 1,
				wantMod: OMLXDefaultMemoryGuardMode,
			},
			{
				name:    "lex_mode_tiebreak_on_equal_limits",
				cfgA:    OMLXConfig{BaseURL: "http://127.0.0.1:18095", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 12, MaxConcurrentRequests: 2, MemoryGuardMode: "safe"},
				cfgB:    OMLXConfig{BaseURL: "http://127.0.0.1:18096", TotalMemoryBytes: 24 << 30, MetalWorkingSetBytes: 12 << 30, MemoryGuardGB: 12, MaxConcurrentRequests: 2, MemoryGuardMode: "balanced"},
				wantGB:  12,
				wantCon: 2,
				wantMod: "balanced",
			},
		}
		for _, tc := range pairCases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				bA := newTestOMLXBackendFor3537(t, tc.cfgA)
				bB := newTestOMLXBackendFor3537(t, tc.cfgB)
				ab := resolveOMLXBackendsUnifiedMemory([]*OMLXBackend{bA, bB})
				ba := resolveOMLXBackendsUnifiedMemory([]*OMLXBackend{bB, bA})
				if ab != ba {
					t.Fatalf("[A,B]=%+v != [B,A]=%+v", ab, ba)
				}
				if ab.guard.LimitGB != tc.wantGB || ab.guard.MaxConcurrentRequests != tc.wantCon || ab.guard.Mode != tc.wantMod {
					t.Fatalf("guard=%+v, want gb=%d conc=%d mode=%q", ab.guard, tc.wantGB, tc.wantCon, tc.wantMod)
				}
			})
		}
	})

	t.Run("tighter_backend_metal_tightens_looser_library_host_metal_and_vice_versa", func(t *testing.T) {
		t.Parallel()
		b12 := newTestOMLXBackendFor3537(t, OMLXConfig{
			TotalMemoryBytes:     24 << 30,
			MetalWorkingSetBytes: 12 << 30,
		})
		libLooser := &Library{
			hostTotalMemoryBytes:     24 << 30,
			hostMetalWorkingSetBytes: 16 << 30,
		}
		hmLooser := libLooser.collectHostMemoryTelemetry([]*OMLXBackend{b12}, nil)
		if hmLooser == nil || hmLooser.MetalWorkingSetBytes != 12<<30 || hmLooser.SafeRedlineBytes != 11_596_411_699 {
			t.Fatalf("looser host Metal not tightened by backend: %+v", hmLooser)
		}

		libTighter := &Library{
			hostTotalMemoryBytes:     24 << 30,
			hostMetalWorkingSetBytes: 10 << 30,
		}
		hmTighter := libTighter.collectHostMemoryTelemetry([]*OMLXBackend{b12}, nil)
		want10Redline := mulPercentFloor(10<<30, 90)
		if hmTighter == nil || hmTighter.MetalWorkingSetBytes != 10<<30 || hmTighter.SafeRedlineBytes != want10Redline {
			t.Fatalf("tighter host Metal not preserved: %+v, want metal=%d redline=%d", hmTighter, uint64(10<<30), want10Redline)
		}
	})
}

func TestIssue3537SyntheticDetectorIsolationAndMismatchedHostGuard(t *testing.T) {
	t.Parallel()

	t.Run("all_injected_synthetic_24gib_zero_metal_suppresses_live_host_probe", func(t *testing.T) {
		t.Parallel()
		bSyn := newTestOMLXBackendFor3537(t, OMLXConfig{
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 24 << 30, 0
			},
		})
		res := resolveOMLXBackendsUnifiedMemory([]*OMLXBackend{nil, bSyn})
		if !res.suppressLiveHostProbe || res.totalBytes != 24<<30 || res.metalWorkingSetBytes != 0 {
			t.Fatalf("unexpected synthetic resolution: %+v", res)
		}
		lib := &Library{hostTotalMemoryBytes: 24 << 30}
		hm := lib.collectHostMemoryTelemetry([]*OMLXBackend{bSyn}, nil)
		if hm == nil || hm.TotalBytes != 24<<30 || hm.MetalWorkingSetBytes != 0 || hm.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes {
			t.Fatalf("synthetic (24 GiB, 0) leaked live Metal working set: %+v", hm)
		}
	})

	t.Run("all_injected_zero_total_suppresses_live_darwin_ram_probe", func(t *testing.T) {
		t.Parallel()
		bZero := newTestOMLXBackendFor3537(t, OMLXConfig{
			DetectUnifiedMemory: func() (uint64, uint64) { return 0, 0 },
		})
		lib := &Library{}
		if hm := lib.collectHostMemoryTelemetry([]*OMLXBackend{bZero}, nil); hm != nil {
			t.Fatalf("synthetic (0, 0) leaked live host memory: %+v", hm)
		}
	})

	t.Run("real_sibling_backend_metal_applies_alongside_synthetic_backend", func(t *testing.T) {
		t.Parallel()
		bSyn := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:             "http://127.0.0.1:18101",
			DetectUnifiedMemory: func() (uint64, uint64) { return 24 << 30, 0 },
		})
		bReal := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:              "http://127.0.0.1:18102",
			TotalMemoryBytes:     24 << 30,
			MetalWorkingSetBytes: 12 << 30,
		})
		lib := &Library{hostTotalMemoryBytes: 24 << 30}
		for _, order := range [][]*OMLXBackend{{bSyn, bReal}, {bReal, bSyn}} {
			res := resolveOMLXBackendsUnifiedMemory(order)
			if res.suppressLiveHostProbe {
				t.Fatalf("real sibling must not suppress live probe: %+v", res)
			}
			hm := lib.collectHostMemoryTelemetry(order, nil)
			if hm == nil || hm.MetalWorkingSetBytes != 12<<30 || hm.SafeRedlineBytes != 11_596_411_699 {
				t.Fatalf("real sibling Metal not applied: %+v", hm)
			}
		}
	})

	t.Run("mismatched_synthetic_host_total_never_inherits_live_host_metal", func(t *testing.T) {
		t.Parallel()
		// 37 GiB never matches real Apple Silicon physical RAM sizes.
		const syntheticTotal uint64 = 37 << 30
		lib := &Library{hostTotalMemoryBytes: syntheticTotal}
		hm := lib.collectHostMemoryTelemetry(nil, nil)
		wantCeiling := ComputeUnifiedMemoryBudget(syntheticTotal, 0).SafeCeiling
		if hm == nil || hm.TotalBytes != syntheticTotal || hm.MetalWorkingSetBytes != 0 || hm.SafeRedlineBytes != wantCeiling {
			t.Fatalf("synthetic 37 GiB host inherited live Metal: %+v, want metal=0 redline=%d", hm, wantCeiling)
		}
	})
}

func TestIssue3537DuplicateEndpointScrapeOrderInvariance(t *testing.T) {
	t.Parallel()

	const (
		total24GiB  uint64 = 24 << 30
		metal20GiB  uint64 = 20 << 30
		metal12GiB  uint64 = 12 << 30
		model115GiB uint64 = (23 << 30) / 2 // 11.5 GiB
		wantTight   uint64 = 11_596_411_699 // floor(12 GiB * 90 / 100)
		wantWide    uint64 = UnifiedMemory24GiBSafeRedlineBytes
	)

	var healthHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			healthHits.Add(1)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":             "custom/Qwen-11.5GiB",
						"model_type":     "llm",
						"loaded":         false,
						"context_length": 32768,
						"estimated_size": model115GiB,
					},
				},
			})
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"loaded_models":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	bWide := newTestOMLXBackendFor3537(t, OMLXConfig{
		BaseURL:              srv.URL,
		TotalMemoryBytes:     total24GiB,
		MetalWorkingSetBytes: metal20GiB,
	})
	bTight := newTestOMLXBackendFor3537(t, OMLXConfig{
		BaseURL:              srv.URL,
		TotalMemoryBytes:     total24GiB,
		MetalWorkingSetBytes: metal12GiB,
	})

	tightSnap, _, err := bTight.Snapshot(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("bTight.Snapshot: %v", err)
	}
	if row := modelState(tightSnap, normalizeOMLXWireModelID("custom/Qwen-11.5GiB")); row == nil || row.FitsNow == nil || *row.FitsNow {
		t.Fatalf("tight backend expected FitsNow=false for 11.5 GiB, got %+v", row)
	}

	orders := []struct {
		name     string
		backends []LocalModelBackend
	}{
		{"wide_then_tight", []LocalModelBackend{bWide, bTight}},
		{"tight_then_wide", []LocalModelBackend{bTight, bWide}},
	}
	for _, tc := range orders {
		lib := New(Options{
			Backends:                 tc.backends,
			HostTotalMemoryBytes:     total24GiB,
			HostMetalWorkingSetBytes: metal20GiB,
		})
		t.Cleanup(lib.Close)

		beforeHits := healthHits.Load()
		telemetry, err := lib.ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatalf("%s ScrapeEngineTelemetry: %v", tc.name, err)
		}
		if gotHits := healthHits.Load() - beforeHits; gotHits != 1 {
			t.Fatalf("%s network scrapes to duplicate endpoint = %d, want 1", tc.name, gotHits)
		}
		hm := telemetry.HostMemory
		if hm == nil {
			t.Fatalf("%s HostMemory is nil", tc.name)
		}
		if hm.MetalWorkingSetBytes != metal12GiB || hm.SafeRedlineBytes != wantTight || hm.AvailableEstimateBytes != wantTight {
			t.Fatalf("%s HostMemory = (metal=%d redline=%d avail=%d), want (metal=%d redline=%d avail=%d)",
				tc.name, hm.MetalWorkingSetBytes, hm.SafeRedlineBytes, hm.AvailableEstimateBytes, metal12GiB, wantTight, wantTight)
		}

		// Explicit selection remains authoritative and ignores registered siblings.
		selWide, err := lib.ScrapeEngineTelemetryWithSelectedOMLX(context.Background(), bWide)
		if err != nil {
			t.Fatalf("%s selected wide: %v", tc.name, err)
		}
		if selWide.HostMemory == nil || selWide.HostMemory.MetalWorkingSetBytes != metal20GiB || selWide.HostMemory.SafeRedlineBytes != wantWide {
			t.Fatalf("%s selected wide HostMemory = %+v, want metal=%d redline=%d", tc.name, selWide.HostMemory, metal20GiB, wantWide)
		}
		selTight, err := lib.ScrapeEngineTelemetryWithSelectedOMLX(context.Background(), bTight)
		if err != nil {
			t.Fatalf("%s selected tight: %v", tc.name, err)
		}
		if selTight.HostMemory == nil || selTight.HostMemory.MetalWorkingSetBytes != metal12GiB || selTight.HostMemory.SafeRedlineBytes != wantTight {
			t.Fatalf("%s selected tight HostMemory = %+v, want metal=%d redline=%d", tc.name, selTight.HostMemory, metal12GiB, wantTight)
		}
	}
}

func TestIssue3537MixedTierCrossedMinimaRedlineBound(t *testing.T) {
	t.Parallel()

	const (
		total24GiB  uint64 = 24 << 30
		total36GiB  uint64 = 36 << 30
		metal20GiB  uint64 = 20 << 30
		metal12GiB  uint64 = 12 << 30
		model105GiB uint64 = (21 << 30) / 2 // 10.5 GiB = 11,274,289,152 bytes
		wantTight   uint64 = 10_952_166_604 // floor(12 GiB * 85 / 100) from 36 GiB / 12 GiB backend
	)

	newServer := func() *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{
							"id":             "custom/Qwen-10.5GiB",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 32768,
							"estimated_size": model105GiB,
						},
					},
				})
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0}`))
			case "/admin/api/stats":
				_, _ = w.Write([]byte(`{"loaded_models":0}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)
		return srv
	}

	srvA := newServer()
	srvB := newServer()
	bA := newTestOMLXBackendFor3537(t, OMLXConfig{
		BaseURL:              srvA.URL,
		TotalMemoryBytes:     total24GiB,
		MetalWorkingSetBytes: metal20GiB,
	})
	bB := newTestOMLXBackendFor3537(t, OMLXConfig{
		BaseURL:              srvB.URL,
		TotalMemoryBytes:     total36GiB,
		MetalWorkingSetBytes: metal12GiB,
	})

	snapB, _, err := bB.Snapshot(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("bB.Snapshot: %v", err)
	}
	if row := modelState(snapB, normalizeOMLXWireModelID("custom/Qwen-10.5GiB")); row == nil || row.FitsNow == nil || *row.FitsNow {
		t.Fatalf("stricter backend B expected FitsNow=false for 10.5 GiB (%d > %d), got %+v", model105GiB, wantTight, row)
	}

	for _, order := range []struct {
		name     string
		backends []LocalModelBackend
	}{
		{"A_then_B", []LocalModelBackend{bA, bB}},
		{"B_then_A", []LocalModelBackend{bB, bA}},
	} {
		lib := New(Options{Backends: order.backends})
		t.Cleanup(lib.Close)

		telemetry, err := lib.ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatalf("%s ScrapeEngineTelemetry: %v", order.name, err)
		}
		hm := telemetry.HostMemory
		if hm == nil {
			t.Fatalf("%s HostMemory is nil", order.name)
		}
		if hm.TotalBytes != total24GiB || hm.MetalWorkingSetBytes != metal12GiB {
			t.Fatalf("%s HostMemory dims = (total=%d metal=%d), want (%d, %d)", order.name, hm.TotalBytes, hm.MetalWorkingSetBytes, total24GiB, metal12GiB)
		}
		if hm.SafeRedlineBytes != wantTight || hm.AvailableEstimateBytes != wantTight {
			t.Fatalf("%s crossed-tier redline overstated: redline=%d avail=%d, want %d (must not exceed B's 85%% budget)",
				order.name, hm.SafeRedlineBytes, hm.AvailableEstimateBytes, wantTight)
		}
		if hm.AvailableEstimateBytes >= model105GiB {
			t.Fatalf("%s AvailableEstimateBytes=%d >= 10.5 GiB (%d) while B returned FitsNow=false", order.name, hm.AvailableEstimateBytes, model105GiB)
		}
	}

	// Crossed Library host (36 GiB, 12 GiB) + backend A (24 GiB, 20 GiB) must also stay bounded by 85% of 12 GiB.
	libCrossedHost := &Library{
		hostTotalMemoryBytes:     total36GiB,
		hostMetalWorkingSetBytes: metal12GiB,
	}
	hmCrossed := libCrossedHost.collectHostMemoryTelemetry([]*OMLXBackend{bA}, nil)
	if hmCrossed == nil || hmCrossed.SafeRedlineBytes != wantTight || hmCrossed.AvailableEstimateBytes != wantTight {
		t.Fatalf("crossed host/backend HostMemory = %+v, want redline=avail=%d", hmCrossed, wantTight)
	}
}

func TestIssue3537UnknownLiveRAMDoesNotAdoptLiveMetal(t *testing.T) {
	// Sequential test: swaps the atomic live-host detector override cleanly.
	const (
		total24GiB  uint64 = 24 << 30
		total37GiB  uint64 = 37 << 30
		metal12GiB  uint64 = 12 << 30
		model115GiB uint64 = (23 << 30) / 2 // 11.5 GiB: fits 15.5 GiB redline, rejected by 10.8 GiB redline
		wantRedline uint64 = 11_596_411_699
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":             "custom/Qwen-11.5GiB",
						"model_type":     "llm",
						"loaded":         false,
						"context_length": 32768,
						"estimated_size": model115GiB,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	prev := detectHostUnifiedMemoryOverride.Load()
	t.Cleanup(func() { detectHostUnifiedMemoryOverride.Store(prev) })

	cases := []struct {
		name        string
		liveTotal   uint64
		liveMetal   uint64
		wantMetal   uint64
		wantRedline uint64
		wantFitsNow bool
	}{
		{
			name:        "matching_live_ram_adopts_metal",
			liveTotal:   total24GiB,
			liveMetal:   metal12GiB,
			wantMetal:   metal12GiB,
			wantRedline: wantRedline,
			wantFitsNow: false,
		},
		{
			name:        "mismatched_live_ram_ignores_metal",
			liveTotal:   total37GiB,
			liveMetal:   metal12GiB,
			wantMetal:   0,
			wantRedline: UnifiedMemory24GiBSafeRedlineBytes,
			wantFitsNow: true,
		},
		{
			name:        "unknown_zero_live_ram_ignores_metal",
			liveTotal:   0,
			liveMetal:   metal12GiB,
			wantMetal:   0,
			wantRedline: UnifiedMemory24GiBSafeRedlineBytes,
			wantFitsNow: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fn := func() (uint64, uint64) { return tc.liveTotal, tc.liveMetal }
			detectHostUnifiedMemoryOverride.Store(&fn)

			// 1. Single-backend path (resolveOMLXUnifiedMemory + OMLXBackend.Snapshot).
			gotTotal, gotMetal := resolveOMLXUnifiedMemory(OMLXConfig{TotalMemoryBytes: total24GiB})
			if gotTotal != total24GiB || gotMetal != tc.wantMetal {
				t.Fatalf("resolveOMLXUnifiedMemory = (%d, %d), want (%d, %d)", gotTotal, gotMetal, total24GiB, tc.wantMetal)
			}
			bSingle := newTestOMLXBackendFor3537(t, OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: total24GiB})
			snapSingle, _, err := bSingle.Snapshot(context.Background(), time.Now().UTC())
			if err != nil {
				t.Fatalf("bSingle.Snapshot: %v", err)
			}
			if row := modelState(snapSingle, normalizeOMLXWireModelID("custom/Qwen-11.5GiB")); row == nil || row.FitsNow == nil || *row.FitsNow != tc.wantFitsNow {
				t.Fatalf("bSingle.Snapshot FitsNow = %+v, want %v", row, tc.wantFitsNow)
			}

			// 2. Host memory telemetry aggregate path (with and without backend).
			libHost := &Library{hostTotalMemoryBytes: total24GiB}
			for _, label := range []string{"host_only", "with_backend"} {
				var backends []*OMLXBackend
				if label == "with_backend" {
					backends = []*OMLXBackend{bSingle}
				}
				hm := libHost.collectHostMemoryTelemetry(backends, nil)
				if hm == nil || hm.MetalWorkingSetBytes != tc.wantMetal || hm.SafeRedlineBytes != tc.wantRedline {
					t.Fatalf("collectHostMemoryTelemetry(%s) = %+v, want metal=%d redline=%d", label, hm, tc.wantMetal, tc.wantRedline)
				}
			}
		})
	}
}

func TestIssue3537PartialZeroRAMStartupOptionsRejectUnpairedMetal(t *testing.T) {
	// Sequential test: swaps the atomic live-host detector override cleanly.
	const (
		total24GiB  uint64 = 24 << 30
		metal12GiB  uint64 = 12 << 30
		loaded8GiB  uint64 = 8 << 30
		wantTight   uint64 = 11_596_411_699 // floor(12 GiB * 90 / 100)
		wantCeiling uint64 = 10_952_166_604 // floor(12 GiB * 85 / 100)
	)

	makeKitStatus := func(poolTotal uint64) map[string]any {
		row := model(testModel, "loaded")
		row["engine"] = EngineMLX
		row["pool"] = "unified"
		row["fit"] = "unified"
		row["memory_bytes"] = loaded8GiB
		row["concurrency"] = 2
		servingFixture(row)["engine_family"] = EngineMLX
		doc := status(row)
		doc["host"].(map[string]any)["ram_total_bytes"] = poolTotal
		doc["pools"] = []any{
			map[string]any{
				"id":          "unified",
				"kind":        "unified",
				"total_bytes": poolTotal,
				"used_bytes":  loaded8GiB,
				"holders":     []any{},
			},
		}
		return doc
	}

	prev := detectHostUnifiedMemoryOverride.Load()
	t.Cleanup(func() { detectHostUnifiedMemoryOverride.Store(prev) })

	runStartupCase := func(
		t *testing.T,
		startupTotal, startupMetal uint64,
		liveTotal, liveMetal uint64,
		backends []LocalModelBackend,
	) *EngineHostMemoryTelemetry {
		t.Helper()
		fn := func() (uint64, uint64) { return liveTotal, liveMetal }
		detectHostUnifiedMemoryOverride.Store(&fn)

		fake := newFakeTool(t)
		fake.write("status.json", makeKitStatus(total24GiB))
		lib := New(Options{
			Tool:                     &fake.tool,
			Backends:                 backends,
			HostTotalMemoryBytes:     startupTotal,
			HostMetalWorkingSetBytes: startupMetal,
			Environment: map[string]string{
				"LOCALMODELS_FAKE_TOOL": "1",
				"GORACE":                "atexit_sleep_ms=0",
				"PYTHONHOME":            "/elsewhere",
				"PATH":                  os.Getenv("PATH"),
			},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: time.Second,
		})
		t.Cleanup(lib.Close)

		_ = lib.Refresh(t.Context())
		telemetry, err := lib.ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatalf("ScrapeEngineTelemetry: %v", err)
		}
		if telemetry.HostMemory == nil {
			t.Fatal("HostMemory is nil")
		}
		return telemetry.HostMemory
	}

	t.Run("zero_ram_startup_metal_matches_zero_control_over_24gib_kit_pool", func(t *testing.T) {
		ctrl := runStartupCase(t, 0, 0, 0, 0, nil)
		partial := runStartupCase(t, 0, metal12GiB, 0, metal12GiB, nil)

		wantAvail := UnifiedMemory24GiBSafeRedlineBytes - loaded8GiB
		for label, hm := range map[string]*EngineHostMemoryTelemetry{
			"control_(0,0)":     ctrl,
			"partial_(0,12GiB)": partial,
		} {
			if hm.TotalBytes != total24GiB {
				t.Fatalf("%s TotalBytes = %d, want %d", label, hm.TotalBytes, total24GiB)
			}
			if hm.MetalWorkingSetBytes != 0 {
				t.Fatalf("%s MetalWorkingSetBytes = %d, want 0 (unpaired startup Metal must be ignored)", label, hm.MetalWorkingSetBytes)
			}
			if hm.SafeCeilingBytes != UnifiedMemory24GiBSafeCeilingBytes {
				t.Fatalf("%s SafeCeilingBytes = %d, want %d", label, hm.SafeCeilingBytes, UnifiedMemory24GiBSafeCeilingBytes)
			}
			if hm.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes {
				t.Fatalf("%s SafeRedlineBytes = %d, want %d", label, hm.SafeRedlineBytes, UnifiedMemory24GiBSafeRedlineBytes)
			}
			if hm.AvailableEstimateBytes != wantAvail {
				t.Fatalf("%s AvailableEstimateBytes = %d, want %d", label, hm.AvailableEstimateBytes, wantAvail)
			}
		}
	})

	t.Run("zero_ram_startup_recovers_when_later_live_ram_matches_pool", func(t *testing.T) {
		hm := runStartupCase(t, 0, metal12GiB, total24GiB, metal12GiB, nil)
		if hm.TotalBytes != total24GiB || hm.MetalWorkingSetBytes != metal12GiB || hm.SafeCeilingBytes != wantCeiling || hm.SafeRedlineBytes != wantTight {
			t.Fatalf("recovered live RAM HostMemory = %+v, want total=%d metal=%d ceiling=%d redline=%d", hm, total24GiB, metal12GiB, wantCeiling, wantTight)
		}
	})

	t.Run("explicit_full_host_pair_preserved_without_live_probe", func(t *testing.T) {
		hm := runStartupCase(t, total24GiB, metal12GiB, 0, 0, nil)
		if hm.TotalBytes != total24GiB || hm.MetalWorkingSetBytes != metal12GiB || hm.SafeCeilingBytes != wantCeiling || hm.SafeRedlineBytes != wantTight {
			t.Fatalf("explicit (24 GiB, 12 GiB) HostMemory = %+v, want total=%d metal=%d ceiling=%d redline=%d", hm, total24GiB, metal12GiB, wantCeiling, wantTight)
		}
	})

	t.Run("explicit_backend_limits_preserved_alongside_zero_ram_startup_sample", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_, _ = w.Write([]byte(`{"models":[]}`))
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0}`))
			case "/admin/api/stats":
				_, _ = w.Write([]byte(`{"loaded_models":0}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		bExplicit := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:              srv.URL,
			TotalMemoryBytes:     total24GiB,
			MetalWorkingSetBytes: metal12GiB,
		})
		hm := runStartupCase(t, 0, metal12GiB, 0, metal12GiB, []LocalModelBackend{bExplicit})
		if hm.TotalBytes != total24GiB || hm.MetalWorkingSetBytes != metal12GiB || hm.SafeCeilingBytes != wantCeiling || hm.SafeRedlineBytes != wantTight {
			t.Fatalf("explicit backend HostMemory = %+v, want total=%d metal=%d ceiling=%d redline=%d", hm, total24GiB, metal12GiB, wantCeiling, wantTight)
		}
	})

	t.Run("zero_ram_omlx_backend_never_leaks_unpaired_metal", func(t *testing.T) {
		fn := func() (uint64, uint64) { return 0, metal12GiB }
		detectHostUnifiedMemoryOverride.Store(&fn)

		if gotTotal, gotMetal := resolveOMLXUnifiedMemory(OMLXConfig{MetalWorkingSetBytes: metal12GiB}); gotTotal != 0 || gotMetal != 0 {
			t.Fatalf("resolveOMLXUnifiedMemory(0, 12 GiB) = (%d, %d), want (0, 0)", gotTotal, gotMetal)
		}
		if gotTotal, gotMetal := resolveOMLXUnifiedMemory(OMLXConfig{
			TotalMemoryBytes:    total24GiB,
			DetectUnifiedMemory: func() (uint64, uint64) { return 0, metal12GiB },
		}); gotTotal != total24GiB || gotMetal != 0 {
			t.Fatalf("resolveOMLXUnifiedMemory(24 GiB + zero-RAM detector 12 GiB) = (%d, %d), want (%d, 0)", gotTotal, gotMetal, total24GiB)
		}
		bPartialCfg := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:              "http://127.0.0.1:18191",
			MetalWorkingSetBytes: metal12GiB,
		})
		bPartialDet := newTestOMLXBackendFor3537(t, OMLXConfig{
			BaseURL:             "http://127.0.0.1:18192",
			DetectUnifiedMemory: func() (uint64, uint64) { return 0, metal12GiB },
		})
		lib := &Library{hostTotalMemoryBytes: total24GiB}
		for label, backend := range map[string]*OMLXBackend{
			"cfg_zero_ram":      bPartialCfg,
			"detector_zero_ram": bPartialDet,
		} {
			hm := lib.collectHostMemoryTelemetry([]*OMLXBackend{backend}, nil)
			if hm == nil || hm.TotalBytes != total24GiB || hm.MetalWorkingSetBytes != 0 || hm.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes {
				t.Fatalf("%s leaked unpaired Metal into 24 GiB Library: %+v", label, hm)
			}
		}
	})
}
