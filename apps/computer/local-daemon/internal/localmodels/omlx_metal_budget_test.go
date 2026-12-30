package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXMetalWorkingSetAndResidentBytesFitsNow(t *testing.T) {
	t.Parallel()

	t.Run("resident_loaded_models_deduct_available_headroom_on_24gib", func(t *testing.T) {
		t.Parallel()
		var mu sync.Mutex
		nineBLoaded := true
		statusPoolUsed := uint64(0)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				mu.Lock()
				loaded9B := nineBLoaded
				poolUsed := statusPoolUsed
				mu.Unlock()
				doc := map[string]any{
					"model_memory_used": poolUsed,
					"models": []map[string]any{
						{
							"id":             "mlx-community/Qwen3.5-9B-oQ4e",
							"model_type":     "llm",
							"loaded":         loaded9B,
							"context_length": 65536,
							"actual_size":    uint64(6) << 30,
							"estimated_size": uint64(6) << 30,
						},
						{
							"id":             "mlx-community/Qwen3-Embedding-0.6B-8bit",
							"model_type":     "embedding",
							"loaded":         true,
							"pinned":         true,
							"actual_size":    uint64(800) << 20,
							"estimated_size": uint64(800) << 20,
						},
						{
							"id":             "mlx-community/Qwen3.5-4B-MLX-4bit",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": (uint64(5) << 30) / 2, // 2.5 GiB
						},
						{
							"id":             "mlx-community/Qwen2.5-14B-Instruct-4bit",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": uint64(10) << 30, // 10 GiB
						},
						{
							"id":             "custom/Big-20B-MLX",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": uint64(13) << 30, // 13 GiB
						},
					},
				}
				_ = json.NewEncoder(w).Encode(doc)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL: srv.URL,
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 24 << 30, 19_070_000_000
			},
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot: %v", err)
		}

		row9B := modelState(snap, normalizeOMLXWireModelID("mlx-community/Qwen3.5-9B-oQ4e"))
		row4B := modelState(snap, normalizeOMLXWireModelID("mlx-community/Qwen3.5-4B-MLX-4bit"))
		row14B := modelState(snap, normalizeOMLXWireModelID("mlx-community/Qwen2.5-14B-Instruct-4bit"))
		row20B := modelState(snap, normalizeOMLXWireModelID("custom/Big-20B-MLX"))

		if row9B == nil || row9B.FitsNow == nil || !*row9B.FitsNow {
			t.Fatalf("loaded 9B row should report FitsNow=true, got %+v", row9B)
		}
		if row4B == nil || row4B.FitsNow == nil || !*row4B.FitsNow {
			t.Fatalf("idle 4B row should fit in remaining UMA headroom, got %+v", row4B)
		}
		if row14B == nil || row14B.FitsNow == nil || *row14B.FitsNow {
			t.Fatalf("idle 14B (10 GiB) alongside 6.78 GiB resident must report FitsNow=false, got %+v", row14B)
		}
		if row20B == nil || row20B.FitsNow == nil || *row20B.FitsNow {
			t.Fatalf("idle 20B (13 GiB) alongside 6.78 GiB resident must report FitsNow=false, got %+v", row20B)
		}

		// Once 9B is unloaded (only 800 MiB pinned embedding resident),
		// remaining headroom is ~14.72 GiB so both 14B and 20B fit now.
		mu.Lock()
		nineBLoaded = false
		mu.Unlock()

		snapAfterUnload, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot after unload: %v", err)
		}
		row14BAfter := modelState(snapAfterUnload, normalizeOMLXWireModelID("mlx-community/Qwen2.5-14B-Instruct-4bit"))
		row20BAfter := modelState(snapAfterUnload, normalizeOMLXWireModelID("custom/Big-20B-MLX"))
		if row14BAfter == nil || row14BAfter.FitsNow == nil || !*row14BAfter.FitsNow {
			t.Fatalf("idle 14B should report FitsNow=true after 9B unloads, got %+v", row14BAfter)
		}
		if row20BAfter == nil || row20BAfter.FitsNow == nil || !*row20BAfter.FitsNow {
			t.Fatalf("idle 20B should report FitsNow=true after 9B unloads, got %+v", row20BAfter)
		}

		// If pool-reported live memory (weights + hot KV cache) rises to 6.5 GiB,
		// 6.5 + 10 = 16.5 GiB > 15.5 GiB so 14B flips back to FitsNow=false.
		mu.Lock()
		statusPoolUsed = (uint64(13) << 30) / 2 // 6.5 GiB
		mu.Unlock()
		snapKVHeavy, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot with KV pool usage: %v", err)
		}
		row14BKV := modelState(snapKVHeavy, normalizeOMLXWireModelID("mlx-community/Qwen2.5-14B-Instruct-4bit"))
		if row14BKV == nil || row14BKV.FitsNow == nil || *row14BKV.FitsNow {
			t.Fatalf("idle 14B must honor statusPoolUsedBytes (6.5 GiB) and report FitsNow=false, got %+v", row14BKV)
		}
	})

	t.Run("metal_workingset_cap_tightens_safe_budget_and_concurrency_live", func(t *testing.T) {
		t.Parallel()
		var metalWSBytes atomic.Uint64
		// 13 GiB Metal wired limit -> 90% safe redline = 11.7 GiB, 85% ceiling = 11.05 GiB.
		metalWSBytes.Store(13 << 30)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{
							"id":             "mlx-community/Qwen3-14B-4bit",
							"model_type":     "llm",
							"loaded":         true,
							"context_length": 65536,
							"actual_size":    (uint64(19) << 30) / 2, // 9.5 GiB
						},
						{
							"id":             "custom/Big-20B-MLX",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": (uint64(25) << 30) / 2, // 12.5 GiB
						},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 24 << 30, metalWSBytes.Load()
			},
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot: %v", err)
		}

		row14B := modelState(snap, normalizeOMLXWireModelID("mlx-community/Qwen3-14B-4bit"))
		if row14B == nil || row14B.FitsNow == nil || !*row14B.FitsNow {
			t.Fatalf("loaded 9.5 GiB model should fit under 11.7 GiB Metal budget, got %+v", row14B)
		}
		if row14B.Concurrency == nil || *row14B.Concurrency != 1 {
			t.Fatalf("loaded 9.5 GiB model under 13 GiB Metal working set must clamp Concurrency=1, got %+v", row14B.Concurrency)
		}
		if row14B.MemoryPressureWarning == nil || row14B.MemoryPressureWarning.Level != "soft" {
			t.Fatalf("loaded 9.5 GiB model under 11.7 GiB Metal budget must emit soft pressure warning, got %+v", row14B.MemoryPressureWarning)
		}

		row20B := modelState(snap, normalizeOMLXWireModelID("custom/Big-20B-MLX"))
		if row20B == nil || row20B.FitsNow == nil || *row20B.FitsNow {
			t.Fatalf("12.5 GiB model exceeding 11.7 GiB Metal safe budget must report FitsNow=false, got %+v", row20B)
		}

		// Huge MetalWorkingSetBytes must never overflow uint64 and wrap safe budget below 15.5 GiB.
		metalWSBytes.Store(math.MaxUint64/90 + 2)
		snapHugeWS, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot huge Metal WS: %v", err)
		}
		row14BHuge := modelState(snapHugeWS, normalizeOMLXWireModelID("mlx-community/Qwen3-14B-4bit"))
		if row14BHuge == nil || row14BHuge.FitsNow == nil || !*row14BHuge.FitsNow {
			t.Fatalf("huge Metal WS overflow must not wrap safe budget below 15.5 GiB: %+v", row14BHuge)
		}
	})

	t.Run("sixteen_and_thirtysix_gib_tiers_respect_metal_workingset_headroom", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{
							"id":             "custom/Medium-20B",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": uint64(22) << 30,
						},
						{
							"id":             "custom/Large-70B",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 65536,
							"estimated_size": uint64(26) << 30,
						},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		// 36 GiB Mac with 28 GiB Metal working set -> 85% = 23.8 GiB safe ceiling.
		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:              srv.URL,
			TotalMemoryBytes:     36 << 30,
			MetalWorkingSetBytes: 28 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot: %v", err)
		}
		m22 := modelState(snap, normalizeOMLXWireModelID("custom/Medium-20B"))
		m26 := modelState(snap, normalizeOMLXWireModelID("custom/Large-70B"))
		if m22 == nil || m22.FitsNow == nil || !*m22.FitsNow {
			t.Fatalf("22 GiB model should fit under 23.8 GiB Metal ceiling on 36 GiB Mac, got %+v", m22)
		}
		if m26 == nil || m26.FitsNow == nil || *m26.FitsNow {
			t.Fatalf("26 GiB model should NOT fit under 23.8 GiB Metal ceiling on 36 GiB Mac, got %+v", m26)
		}
	})

	t.Run("non_apple_silicon_zero_safe_budget_preserves_nil_fits_now", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{
							"id":             "custom/Big-20B-MLX",
							"model_type":     "llm",
							"loaded":         false,
							"context_length": 131072,
							"estimated_size": uint64(13) << 30,
						},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL: srv.URL,
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 0, 0
			},
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		snap, _, err := backend.Snapshot(context.Background(), time.Now().UTC())
		if err != nil {
			t.Fatalf("Snapshot: %v", err)
		}
		row := modelState(snap, normalizeOMLXWireModelID("custom/Big-20B-MLX"))
		if row == nil {
			t.Fatal("missing model row")
		}
		if row.FitsNow != nil {
			t.Fatalf("non-Apple-Silicon zero safeBudget must preserve FitsNow=nil, got %v", *row.FitsNow)
		}
		if len(snap.Pools) != 0 {
			t.Fatalf("zero totalBytes must preserve empty Pools, got %+v", snap.Pools)
		}
	})
}

func TestOMLXMetalResidentCollisionFitsNow(t *testing.T) {
	t.Parallel()

	t.Run("colliding_wire_ids_never_drop_loaded_resident_bytes_or_pool_usage", func(t *testing.T) {
		t.Parallel()
		var mu sync.Mutex
		modelsDoc := []map[string]any{
			{
				"id":             "org/model",
				"model_type":     "llm",
				"loaded":         false,
				"context_length": 32768,
				"estimated_size": uint64(4) << 30,
			},
			{
				"id":             "org--model",
				"model_type":     "llm",
				"loaded":         true,
				"context_length": 32768,
				"actual_size":    uint64(8) << 30,
				"estimated_size": uint64(8) << 30,
			},
			{
				"id":             "custom/Standby-14B",
				"model_type":     "llm",
				"loaded":         false,
				"context_length": 32768,
				"estimated_size": uint64(10) << 30,
			},
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models/status":
				mu.Lock()
				rows := append([]map[string]any(nil), modelsDoc...)
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]any{"models": rows})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL: srv.URL,
			DetectUnifiedMemory: func() (uint64, uint64) {
				return 24 << 30, 20 << 30
			},
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		assertEightGiBResident := func(label string) {
			t.Helper()
			snap, _, snapErr := backend.Snapshot(context.Background(), time.Now().UTC())
			if snapErr != nil {
				t.Fatalf("%s Snapshot: %v", label, snapErr)
			}
			standby := modelState(snap, normalizeOMLXWireModelID("custom/Standby-14B"))
			if standby == nil || standby.FitsNow == nil || *standby.FitsNow {
				t.Fatalf("%s: standby 10 GiB + 8 GiB resident (18 GiB > 15.5 GiB) must report FitsNow=false, got %+v", label, standby)
			}
			if len(snap.Pools) != 1 || snap.Pools[0].UsedBytes != uint64(8)<<30 {
				t.Fatalf("%s: expected pool UsedBytes=8GiB, got %+v", label, snap.Pools)
			}
		}

		assertEightGiBResident("idle_before_loaded")

		mu.Lock()
		modelsDoc[0], modelsDoc[1] = modelsDoc[1], modelsDoc[0]
		mu.Unlock()
		assertEightGiBResident("loaded_before_idle")
	})

	t.Run("distinct_colliding_loaded_models_sum_while_exact_duplicate_observations_take_max", func(t *testing.T) {
		t.Parallel()
		entriesDistinct := []omlxCatalogEntry{
			{ID: "org/model", ModelType: "llm", Loaded: true, ActualSize: uint64(6) << 30},
			{ID: "org--model", ModelType: "llm", Loaded: true, ActualSize: uint64(8) << 30},
		}
		if got, want := computeOMLXConfirmedResidentBytes(entriesDistinct, 0, true), uint64(14)<<30; got != want {
			t.Fatalf("distinct loaded served IDs resident = %d, want %d", got, want)
		}

		entriesDup := []omlxCatalogEntry{
			{ID: "org/model", ModelType: "llm", Loaded: false, EstimatedSize: uint64(6) << 30},
			{ID: "org/model", ModelType: "llm", Loaded: true, ActualSize: uint64(6) << 30},
			{ID: "org/model", ModelType: "llm", Loaded: true, ActualSize: uint64(8) << 30},
		}
		if got, want := computeOMLXConfirmedResidentBytes(entriesDup, 0, true), uint64(8)<<30; got != want {
			t.Fatalf("duplicate observations of exact servedID resident = %d, want %d", got, want)
		}
	})
}

func TestOMLXMetalDuplicateServedIDRowOrderInvariantFitsNow(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	idleRow := map[string]any{
		"id":             "a",
		"model_type":     "llm",
		"loaded":         false,
		"context_length": 32768,
		"estimated_size": uint64(8) << 30,
	}
	loadedRow := map[string]any{
		"id":             "a",
		"model_type":     "llm",
		"loaded":         true,
		"context_length": 32768,
		"actual_size":    uint64(8) << 30,
		"estimated_size": uint64(8) << 30,
	}
	modelsDoc := []map[string]any{idleRow, loadedRow}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			mu.Lock()
			rows := append([]map[string]any(nil), modelsDoc...)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"models": rows})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL: srv.URL,
		DetectUnifiedMemory: func() (uint64, uint64) {
			return 24 << 30, 20 << 30
		},
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	assertOrder := func(label string) bool {
		t.Helper()
		snap, _, snapErr := backend.Snapshot(context.Background(), time.Now().UTC())
		if snapErr != nil {
			t.Fatalf("%s Snapshot: %v", label, snapErr)
		}
		row := modelState(snap, normalizeOMLXWireModelID("a"))
		if row == nil {
			t.Fatalf("%s: missing row a", label)
		}
		if row.State != "loaded" {
			t.Fatalf("%s: row state = %q, want loaded", label, row.State)
		}
		if row.FitsNow == nil || !*row.FitsNow {
			t.Fatalf("%s: duplicate exact servedID row must report FitsNow=true (8 GiB resident <= 15.5 GiB), got %+v", label, row)
		}
		if len(snap.Pools) != 1 || snap.Pools[0].UsedBytes != uint64(8)<<30 {
			t.Fatalf("%s: expected pool UsedBytes=8GiB, got %+v", label, snap.Pools)
		}
		return *row.FitsNow
	}

	idleFirstFits := assertOrder("idle_before_loaded")

	mu.Lock()
	modelsDoc = []map[string]any{loadedRow, idleRow}
	mu.Unlock()

	loadedFirstFits := assertOrder("loaded_before_idle")
	if idleFirstFits != loadedFirstFits {
		t.Fatalf("duplicate servedID row order flipped FitsNow: idle_first=%v loaded_first=%v", idleFirstFits, loadedFirstFits)
	}
}

func TestOMLXMetalMixedDuplicateFieldsPreserveResidentFitsNow(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		dupA1     map[string]any
		dupA2     map[string]any
		extraRows []map[string]any
		wantPool  uint64
		wantAMem  uint64
	}{
		{
			name: "loaded_estimated_12gib_and_idle_actual_4gib",
			dupA1: map[string]any{
				"id":             "a",
				"model_type":     "llm",
				"loaded":         true,
				"context_length": 32768,
				"estimated_size": uint64(12) << 30,
			},
			dupA2: map[string]any{
				"id":             "a",
				"model_type":     "llm",
				"loaded":         false,
				"context_length": 32768,
				"actual_size":    uint64(4) << 30,
			},
			wantPool: uint64(12) << 30,
			wantAMem: uint64(12) << 30,
		},
		{
			name: "two_loaded_rows_actual_4gib_and_resident_estimated_12gib",
			dupA1: map[string]any{
				"id":             "a",
				"model_type":     "llm",
				"loaded":         true,
				"context_length": 32768,
				"actual_size":    uint64(4) << 30,
			},
			dupA2: map[string]any{
				"id":                      "a",
				"model_type":              "llm",
				"loaded":                  true,
				"context_length":          32768,
				"resident_estimated_size": uint64(12) << 30,
			},
			wantPool: uint64(12) << 30,
			wantAMem: uint64(12) << 30,
		},
		{
			name: "mixed_8gib_duplicate_plus_4gib_sibling_equals_12gib_pool",
			dupA1: map[string]any{
				"id":             "a",
				"model_type":     "llm",
				"loaded":         true,
				"context_length": 32768,
				"memory_bytes":   uint64(8) << 30,
			},
			dupA2: map[string]any{
				"id":             "a",
				"model_type":     "llm",
				"loaded":         false,
				"context_length": 32768,
				"actual_size":    uint64(4) << 30,
			},
			extraRows: []map[string]any{
				{
					"id":             "c",
					"model_type":     "llm",
					"loaded":         true,
					"context_length": 32768,
					"actual_size":    uint64(4) << 30,
				},
			},
			wantPool: uint64(12) << 30,
			wantAMem: uint64(8) << 30,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var mu sync.Mutex
			candidateB := map[string]any{
				"id":             "b",
				"model_type":     "llm",
				"loaded":         false,
				"context_length": 32768,
				"estimated_size": uint64(6) << 30,
			}
			var modelsDoc []map[string]any

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case "/v1/models/status":
					mu.Lock()
					rows := append([]map[string]any(nil), modelsDoc...)
					mu.Unlock()
					_ = json.NewEncoder(w).Encode(map[string]any{"models": rows})
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			backend, err := NewOMLXBackend(OMLXConfig{
				BaseURL: srv.URL,
				DetectUnifiedMemory: func() (uint64, uint64) {
					return 24 << 30, 20 << 30
				},
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			t.Cleanup(func() { _ = backend.Close(context.Background()) })

			checkOrder := func(label string, first, second map[string]any) {
				t.Helper()
				rows := []map[string]any{first, second}
				rows = append(rows, tc.extraRows...)
				rows = append(rows, candidateB)
				mu.Lock()
				modelsDoc = rows
				mu.Unlock()

				snap, _, snapErr := backend.Snapshot(context.Background(), time.Now().UTC())
				if snapErr != nil {
					t.Fatalf("%s Snapshot: %v", label, snapErr)
				}
				rowA := modelState(snap, normalizeOMLXWireModelID("a"))
				if rowA == nil || rowA.State != "loaded" || rowA.MemoryBytes != tc.wantAMem {
					t.Fatalf("%s row a = %+v, want loaded with MemoryBytes=%d", label, rowA, tc.wantAMem)
				}
				if len(snap.Pools) != 1 || snap.Pools[0].UsedBytes != tc.wantPool {
					t.Fatalf("%s pools = %+v, want single pool UsedBytes=%d", label, snap.Pools, tc.wantPool)
				}
				rowB := modelState(snap, normalizeOMLXWireModelID("b"))
				if rowB == nil || rowB.FitsNow == nil || *rowB.FitsNow {
					t.Fatalf("%s candidate b (6 GiB + 12 GiB resident = 18 GiB > 15.5 GiB) must report FitsNow=false, got %+v", label, rowB)
				}
			}

			checkOrder("order_1_2", tc.dupA1, tc.dupA2)
			checkOrder("order_2_1", tc.dupA2, tc.dupA1)
		})
	}
}
