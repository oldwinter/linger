package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

func TestIssue3537ConcurrencyProbeUnifiedMetalParity(t *testing.T) {
	t.Parallel()

	t.Run("tighter_backend_metal_caps_mlx_and_omlx_without_relaxing_stricter_caps", func(t *testing.T) {
		t.Parallel()
		b12 := newTestOMLXBackendFor3537(t, OMLXConfig{
			TotalMemoryBytes:     24 << 30,
			MetalWorkingSetBytes: 12 << 30,
		})
		lib := New(Options{
			Backends:                 []LocalModelBackend{b12},
			HostTotalMemoryBytes:     24 << 30,
			HostMetalWorkingSetBytes: 16 << 30, // looser than backend's 12 GiB
		})
		t.Cleanup(lib.Close)

		// Under 24 GiB / 12 GiB Metal: SafeCeiling = 10.20 GiB, reserve = 3 GiB,
		// so headroom threshold for concurrency=2 is 7.20 GiB.
		snap := wire.LocalModelsSnapshot{
			Available: true,
			Pools:     []wire.LocalModelPool{{ID: "unified", Kind: "unified", TotalBytes: 24 << 30}},
			Models: []wire.LocalModel{
				{ID: "heavy-mlx", Engine: EngineMLX, Pool: "unified", State: "loaded", MemoryBytes: 9 << 30, Concurrency: uint64Ptr(4)},
				{ID: "mid-omlx", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 6 << 30, Concurrency: uint64Ptr(4)},
				{ID: "pre-capped", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 4 << 30, Concurrency: uint64Ptr(1)},
			},
		}
		lib.reconcileProbes(context.Background(), &snap, nil)

		if got := modelState(snap, "heavy-mlx"); got == nil || got.Concurrency == nil || *got.Concurrency != 1 {
			t.Fatalf("heavy-mlx (9 GiB under 12 GiB Metal) concurrency = %+v, want 1", got)
		}
		if got := modelState(snap, "mid-omlx"); got == nil || got.Concurrency == nil || *got.Concurrency != 2 {
			t.Fatalf("mid-omlx (6 GiB under 12 GiB Metal) concurrency = %+v, want 2", got)
		}
		if got := modelState(snap, "pre-capped"); got == nil || got.Concurrency == nil || *got.Concurrency != 1 {
			t.Fatalf("pre-capped (existing cap 1) was relaxed: %+v", got)
		}
	})

	t.Run("tighter_backend_total_caps_looser_library_total", func(t *testing.T) {
		t.Parallel()
		b16 := newTestOMLXBackendFor3537(t, OMLXConfig{
			TotalMemoryBytes:     16 << 30,
			MetalWorkingSetBytes: 12 << 30,
		})
		lib := New(Options{
			Backends:             []LocalModelBackend{b16},
			HostTotalMemoryBytes: 24 << 30,
		})
		t.Cleanup(lib.Close)

		snap := wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: "small-omlx", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 4 << 30, Concurrency: uint64Ptr(2)},
			},
		}
		lib.reconcileProbes(context.Background(), &snap, nil)
		if got := modelState(snap, "small-omlx"); got == nil || got.Concurrency == nil || *got.Concurrency != 1 {
			t.Fatalf("16 GiB backend did not tighten 24 GiB library total to concurrency=1: %+v", got)
		}
	})

	t.Run("synthetic_detector_isolation_and_mismatched_pool_total_guard", func(t *testing.T) {
		t.Parallel()
		bSyn := newTestOMLXBackendFor3537(t, OMLXConfig{
			DetectUnifiedMemory: func() (uint64, uint64) { return 24 << 30, 0 },
		})
		libSyn := New(Options{
			Backends:             []LocalModelBackend{bSyn},
			HostTotalMemoryBytes: 24 << 30,
		})
		t.Cleanup(libSyn.Close)

		// Under synthetic (24 GiB, 0): SafeCeiling = 15 GiB, 15 - 3 = 12 GiB >= 9 GiB -> allows 2.
		snapSyn := wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: "mid-9gib", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 9 << 30, Concurrency: uint64Ptr(4)},
			},
		}
		libSyn.reconcileProbes(context.Background(), &snapSyn, nil)
		if got := modelState(snapSyn, "mid-9gib"); got == nil || got.Concurrency == nil || *got.Concurrency != 2 {
			t.Fatalf("synthetic (24 GiB, 0) concurrency = %+v, want 2", got)
		}

		// Mismatched synthetic 37 GiB pool with HostTotalMemoryBytes == 0 must not inherit live 24 GiB Metal.
		libPool := New(Options{})
		t.Cleanup(libPool.Close)
		snapPool := wire.LocalModelsSnapshot{
			Available: true,
			Pools:     []wire.LocalModelPool{{ID: "unified", Kind: "unified", TotalBytes: 37 << 30}},
			Models: []wire.LocalModel{
				{ID: "big-37gib", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 20 << 30, Concurrency: uint64Ptr(4)},
			},
		}
		libPool.reconcileProbes(context.Background(), &snapPool, nil)
		if got := modelState(snapPool, "big-37gib"); got == nil || got.Concurrency == nil || *got.Concurrency != 4 {
			t.Fatalf("synthetic 37 GiB pool inherited mismatched live host Metal: %+v", got)
		}
	})

	t.Run("detect_unified_memory_runs_outside_library_mu_and_only_for_mlx_rows", func(t *testing.T) {
		t.Parallel()
		var detectCalls atomic.Int32
		var lib *Library
		b := newTestOMLXBackendFor3537(t, OMLXConfig{
			DetectUnifiedMemory: func() (uint64, uint64) {
				detectCalls.Add(1)
				// Acquiring lib.mu here deadlocks immediately if reconcileProbes holds lib.mu.
				lib.mu.Lock()
				closed := lib.closed
				lib.mu.Unlock()
				if closed {
					t.Error("library unexpectedly closed during reconcileProbes")
				}
				return 24 << 30, 12 << 30
			},
		})
		lib = New(Options{Backends: []LocalModelBackend{b}})
		t.Cleanup(lib.Close)

		llamaSnap := wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: "llama-only", Engine: "llama.cpp", Pool: "system", State: "loaded", MemoryBytes: 8 << 30, Concurrency: uint64Ptr(2)},
			},
		}
		lib.reconcileProbes(context.Background(), &llamaSnap, nil)
		if got := detectCalls.Load(); got != 0 {
			t.Fatalf("non-MLX snapshot invoked DetectUnifiedMemory %d times, want 0", got)
		}

		mlxSnap := wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: "omlx-row", Engine: EngineOMLX, Pool: "unified", State: "loaded", MemoryBytes: 9 << 30, Concurrency: uint64Ptr(4)},
			},
		}
		lib.reconcileProbes(context.Background(), &mlxSnap, nil)
		if got := detectCalls.Load(); got != 1 {
			t.Fatalf("MLX snapshot invoked DetectUnifiedMemory %d times, want 1", got)
		}
		if row := modelState(mlxSnap, "omlx-row"); row == nil || row.Concurrency == nil || *row.Concurrency != 1 {
			t.Fatalf("omlx-row not capped via outside-mu detector: %+v", row)
		}
	})
}
