package edgemodel

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
)

type budgetTestTelemetry struct {
	tel DeviceTelemetry
}

func (f budgetTestTelemetry) ReadTelemetry() DeviceTelemetry {
	return f.tel
}

func findModelProfile(t *testing.T, models []ModelProfile, id ModelID) ModelProfile {
	t.Helper()
	for _, m := range models {
		if m.ID == id {
			return m
		}
	}
	t.Fatalf("model %q not found in catalog", id)
	return ModelProfile{}
}

func TestLoadModelEnforcesCumulativeLoadedMemory(t *testing.T) {
	t.Run("SequentialLoadsExceedCapUnloadRecoversAndReloadIsIdempotent", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": "ready"},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "ready"},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})

		st := em.ProbeBridge(context.Background())
		if !st.BridgeReachable {
			t.Fatalf("expected reachable bridge, got %+v", st)
		}

		// Loading Model A (600 MB <= 1000 MB) must succeed.
		if err := em.LoadModel(ModelTinyText05B); err != nil {
			t.Fatalf("LoadModel(%s) failed unexpectedly: %v", ModelTinyText05B, err)
		}
		if prof := findModelProfile(t, em.Status().Models, ModelTinyText05B); prof.State != ModelStateLoaded {
			t.Fatalf("expected %s loaded, got %s", ModelTinyText05B, prof.State)
		}

		// Reloading already-loaded Model A must not double-count it (600 MB <= 1000 MB).
		if err := em.LoadModel(ModelTinyText05B); err != nil {
			t.Fatalf("reloading already-loaded %s failed unexpectedly: %v", ModelTinyText05B, err)
		}

		// Loading Model B (600 MB + 600 MB = 1200 MB > 1000 MB) must be rejected.
		err := em.LoadModel(ModelEdgeChat15B)
		if err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected memory_budget_exceeded when cumulative 1200 MB > 1000 MB, got err=%v", err)
		}
		st = em.Status()
		if prof := findModelProfile(t, st.Models, ModelEdgeChat15B); prof.State != ModelStatePaused {
			t.Fatalf("expected rejected %s paused, got %s", ModelEdgeChat15B, prof.State)
		}
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.State != ModelStateLoaded {
			t.Fatalf("expected already-loaded %s to remain loaded, got %s", ModelTinyText05B, prof.State)
		}

		// Unloading Model A frees its 600 MB so loading Model B now succeeds.
		if err := em.UnloadModel(ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel(%s): %v", ModelTinyText05B, err)
		}
		if err := em.LoadModel(ModelEdgeChat15B); err != nil {
			t.Fatalf("LoadModel(%s) after unloading %s failed: %v", ModelEdgeChat15B, ModelTinyText05B, err)
		}
		if prof := findModelProfile(t, em.Status().Models, ModelEdgeChat15B); prof.State != ModelStateLoaded {
			t.Fatalf("expected %s loaded after unload, got %s", ModelEdgeChat15B, prof.State)
		}

		// Reloading Model B remains idempotent.
		if err := em.LoadModel(ModelEdgeChat15B); err != nil {
			t.Fatalf("reloading %s failed: %v", ModelEdgeChat15B, err)
		}
	})

	t.Run("BuiltinOnlyDefaultEmbedDoesNotConsumeBridgeBudget", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "apple_fm",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 480, "status": "ready"},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       512,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		_ = em.ProbeBridge(context.Background())

		// ModelEmbedMultilingual starts loaded on BackendBuiltin (not served by bridge),
		// so a 480 MB bridge model must still fit under a 512 MB cap.
		if err := em.LoadModel(ModelTinyText05B); err != nil {
			t.Fatalf("expected 480 MB bridge model to fit under 512 MB cap, got %v", err)
		}
	})

	t.Run("BridgeLoadedEmbedModelCountsTowardCumulativeBudget", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelEmbedMultilingual), "memory_mb": 500, "status": "loaded"},
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": "ready"},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		_ = em.ProbeBridge(context.Background())

		err := em.LoadModel(ModelTinyText05B)
		if err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected memory_budget_exceeded for 500 MB + 600 MB > 1000 MB, got err=%v", err)
		}
	})
}

func TestLoadModelCumulativeMemoryOverflowSaturatesAndRejects(t *testing.T) {
	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       4096,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 8192,
		Thermal:           ThermalNominal,
	}})

	em.mu.Lock()
	em.bridgeReachable = true
	em.bridgeBackend = BackendLlamaCpp
	em.bridgeModels = []string{
		string(ModelTinyText05B),
		string(ModelASRWhisperTiny),
		string(ModelEdgeChat15B),
	}
	for i := range em.models {
		switch em.models[i].ID {
		case ModelTinyText05B:
			em.models[i].State = ModelStateLoaded
			em.models[i].ActiveBackend = BackendLlamaCpp
			em.models[i].MemoryBytes = math.MaxInt64/2 + 1024
		case ModelASRWhisperTiny:
			em.models[i].State = ModelStateLoaded
			em.models[i].ActiveBackend = BackendLlamaCpp
			em.models[i].MemoryBytes = math.MaxInt64/2 + 1024
		case ModelEdgeChat15B:
			em.models[i].State = ModelStateReady
			em.models[i].ActiveBackend = BackendLlamaCpp
			em.models[i].MemoryBytes = 256 * 1024 * 1024
		}
	}
	em.mu.Unlock()

	err := em.LoadModel(ModelEdgeChat15B)
	if err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
		t.Fatalf("expected saturating cumulative overflow to reject load with memory_budget_exceeded, got err=%v", err)
	}

	// A corrupted negative MemoryBytes on an already-loaded bridge model must also fail closed
	// rather than subtracting from the requested model's footprint.
	em.mu.Lock()
	for i := range em.models {
		switch em.models[i].ID {
		case ModelTinyText05B:
			em.models[i].State = ModelStateLoaded
			em.models[i].ActiveBackend = BackendLlamaCpp
			em.models[i].MemoryBytes = -2048 * 1024 * 1024
		case ModelASRWhisperTiny:
			em.models[i].State = ModelStateReady
			em.models[i].MemoryBytes = 160 * 1024 * 1024
		case ModelEdgeChat15B:
			em.models[i].State = ModelStateReady
			em.models[i].MemoryBytes = 512 * 1024 * 1024
		}
	}
	em.mu.Unlock()

	err = em.LoadModel(ModelEdgeChat15B)
	if err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
		t.Fatalf("expected negative loaded footprint to fail closed with memory_budget_exceeded, got err=%v", err)
	}
}

func TestBridgeProbeMemoryMBInt64OverflowSaturatesAndBlocksGuardrail(t *testing.T) {
	boundary64 := int64(math.MaxInt64)/(1024*1024) + 1
	if int64(math.MaxInt) < boundary64 {
		t.Skip("64-bit int required for int64 memory_mb multiplication overflow cases")
	}

	cases := []struct {
		name     string
		memoryMB int
	}{
		{name: "ExactWrapBoundary", memoryMB: int(boundary64)},
		{name: "WrapPastBoundary", memoryMB: int(boundary64 + 99)},
		{name: "MaxInt", memoryMB: math.MaxInt},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/models" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"backend": "llama_cpp",
						"data": []map[string]any{
							{
								"id":        string(ModelTinyText05B),
								"memory_mb": tc.memoryMB,
								"status":    "ready",
							},
						},
					})
					return
				}
				http.NotFound(w, r)
			}))
			defer srv.Close()

			em := New(config.EdgeAIPreferences{
				Enabled:           true,
				Backend:           "auto",
				BridgeURL:         srv.URL,
				MaxMemoryMB:       1024,
				MinBatteryPercent: 20,
				ThermalGuard:      "balanced",
			})
			em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
				BatteryPercent:    90,
				AvailableMemoryMB: 4096,
				Thermal:           ThermalNominal,
			}})

			st := em.ProbeBridge(context.Background())
			if !st.BridgeReachable {
				t.Fatalf("expected reachable bridge, got %+v", st)
			}

			prof := findModelProfile(t, st.Models, ModelTinyText05B)
			if prof.MemoryBytes != math.MaxInt64 {
				t.Fatalf("expected MemoryBytes saturated to math.MaxInt64 (%d), got %d", int64(math.MaxInt64), prof.MemoryBytes)
			}

			dec := em.EvaluateBudget(ModelTinyText05B)
			if dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("expected overflow memory_mb rejected by EvaluateBudget, got %+v", dec)
			}

			if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
				t.Fatalf("expected overflow memory_mb rejected by LoadModel, got err=%v", err)
			}

			if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
				t.Fatalf("expected overflow memory_mb to fall back to BackendBuiltin, got eng=%v kind=%s", eng, kind)
			}
		})
	}
}

func TestNegativeMemoryMBAndNegativeRequestedBytesFailClosed(t *testing.T) {
	t.Run("BridgeNegativeMemoryMBFailsClosed", func(t *testing.T) {
		for _, badMB := range []int{-1, -512, math.MinInt} {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/models" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"backend": "llama_cpp",
						"data": []map[string]any{
							{
								"id":        string(ModelTinyText05B),
								"memory_mb": badMB,
								"status":    "ready",
							},
						},
					})
					return
				}
				http.NotFound(w, r)
			}))

			em := New(config.EdgeAIPreferences{
				Enabled:           true,
				Backend:           "auto",
				BridgeURL:         srv.URL,
				MaxMemoryMB:       1024,
				MinBatteryPercent: 20,
				ThermalGuard:      "balanced",
			})
			em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
				BatteryPercent:    90,
				AvailableMemoryMB: 4096,
				Thermal:           ThermalNominal,
			}})

			st := em.ProbeBridge(context.Background())
			srv.Close()

			prof := findModelProfile(t, st.Models, ModelTinyText05B)
			if prof.MemoryBytes < 0 {
				t.Fatalf("memory_mb=%d produced negative MemoryBytes %d", badMB, prof.MemoryBytes)
			}

			dec := em.EvaluateBudget(ModelTinyText05B)
			if dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("memory_mb=%d bypassed EvaluateBudget: %+v", badMB, dec)
			}

			if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
				t.Fatalf("memory_mb=%d bypassed LoadModel: err=%v", badMB, err)
			}

			if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
				t.Fatalf("memory_mb=%d bypassed activeBridgeIfAllowed: eng=%v kind=%s", badMB, eng, kind)
			}
		}
	})

	t.Run("DirectEvaluateBudgetPolicyNegativeAndOverflowInputs", func(t *testing.T) {
		normalPolicy := BudgetPolicy{MaxMemoryMB: 1024, MinBatteryPercent: 20, ThermalGuard: "balanced"}
		normalTel := DeviceTelemetry{BatteryPercent: 90, AvailableMemoryMB: 4096, Thermal: ThermalNominal}

		// Negative requestedModelBytes must always fail closed, even when policy/telemetry caps are 0.
		for _, reqBytes := range []int64{-1, -512 * 1024 * 1024, math.MinInt64} {
			dec := evaluateBudgetPolicyWithBattery(true, normalPolicy, normalTel, true, reqBytes)
			if dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("requestedModelBytes=%d bypassed budget guardrail: %+v", reqBytes, dec)
			}
			zeroCapDec := evaluateBudgetPolicyWithBattery(true, BudgetPolicy{ThermalGuard: "balanced"}, DeviceTelemetry{BatteryPercent: 90, Thermal: ThermalNominal}, true, reqBytes)
			if zeroCapDec.Allowed || !zeroCapDec.Degraded || zeroCapDec.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("requestedModelBytes=%d bypassed zero-cap budget guardrail: %+v", reqBytes, zeroCapDec)
			}
		}

		// Negative policy.MaxMemoryMB fails closed with zero recommended bytes.
		negPolicyDec := evaluateBudgetPolicyWithBattery(true, BudgetPolicy{MaxMemoryMB: -512, MinBatteryPercent: 20, ThermalGuard: "balanced"}, normalTel, true, 128*1024*1024)
		if negPolicyDec.Allowed || !negPolicyDec.Degraded || negPolicyDec.ReasonCode != "memory_budget_exceeded" || negPolicyDec.MaxRecommendedModelBytes != 0 {
			t.Fatalf("expected negative MaxMemoryMB to fail closed with 0 recommended bytes, got %+v", negPolicyDec)
		}

		// Huge policy.MaxMemoryMB and huge AvailableMemoryMB must never wrap negative.
		boundary64 := int64(math.MaxInt64)/(1024*1024) + 1
		if int64(math.MaxInt) >= boundary64 {
			hugePolicy := BudgetPolicy{MaxMemoryMB: int(boundary64), MinBatteryPercent: 20, ThermalGuard: "balanced"}
			tel2G := DeviceTelemetry{BatteryPercent: 90, AvailableMemoryMB: 2048, Thermal: ThermalNominal}
			dec := evaluateBudgetPolicyWithBattery(true, hugePolicy, tel2G, true, 1600*1024*1024)
			wantSafeAvail := int64(1536 * 1024 * 1024)
			if dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" || dec.MaxRecommendedModelBytes != wantSafeAvail {
				t.Fatalf("huge MaxMemoryMB should tighten to safeAvail (%d) and reject 1600 MB, got %+v", wantSafeAvail, dec)
			}

			// Saturated requestedModelBytes == math.MaxInt64 must fail closed even when policy also saturates.
			satDec := evaluateBudgetPolicyWithBattery(true, BudgetPolicy{MaxMemoryMB: math.MaxInt, ThermalGuard: "balanced"}, DeviceTelemetry{BatteryPercent: 90, Thermal: ThermalNominal}, true, math.MaxInt64)
			if satDec.Allowed || satDec.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("saturated requestedModelBytes must fail closed even when policy saturates, got %+v", satDec)
			}

			// Huge AvailableMemoryMB (both exact overflow and half-range where availBytes*3 would overflow).
			for _, hugeAvailMB := range []int{int(boundary64), math.MaxInt, int(int64(math.MaxInt64)/(1024*1024)/2 + 1)} {
				hugeTel := DeviceTelemetry{BatteryPercent: 90, AvailableMemoryMB: hugeAvailMB, Thermal: ThermalNominal}
				availDec := evaluateBudgetPolicyWithBattery(true, normalPolicy, hugeTel, true, 1200*1024*1024)
				if availDec.Allowed || availDec.ReasonCode != "memory_budget_exceeded" || availDec.MaxRecommendedModelBytes != 1024*1024*1024 {
					t.Fatalf("AvailableMemoryMB=%d broke budget guardrail: %+v", hugeAvailMB, availDec)
				}
			}
		}
	})
}

func TestMemoryConversionAndAdditionHelpers(t *testing.T) {
	if got := mbToBytesSaturating(math.MinInt); got != 0 {
		t.Fatalf("mbToBytesSaturating(MinInt) = %d, want 0", got)
	}
	if got := mbToBytesSaturating(-1); got != 0 {
		t.Fatalf("mbToBytesSaturating(-1) = %d, want 0", got)
	}
	if got := mbToBytesSaturating(0); got != 0 {
		t.Fatalf("mbToBytesSaturating(0) = %d, want 0", got)
	}
	if got := mbToBytesSaturating(1); got != 1024*1024 {
		t.Fatalf("mbToBytesSaturating(1) = %d, want %d", got, 1024*1024)
	}
	if int64(math.MaxInt) >= maxSafeMBInt64+1 {
		if got := mbToBytesSaturating(int(maxSafeMBInt64)); got != maxSafeMBInt64*bytesPerMB {
			t.Fatalf("mbToBytesSaturating(maxSafeMBInt64) = %d, want %d", got, maxSafeMBInt64*bytesPerMB)
		}
		if got := mbToBytesSaturating(int(maxSafeMBInt64 + 1)); got != math.MaxInt64 {
			t.Fatalf("mbToBytesSaturating(maxSafeMBInt64+1) = %d, want MaxInt64", got)
		}
		if got := mbToBytesSaturating(math.MaxInt); got != math.MaxInt64 {
			t.Fatalf("mbToBytesSaturating(MaxInt) = %d, want MaxInt64", got)
		}
	}

	addCases := []struct {
		name string
		a, b int64
		want int64
	}{
		{name: "Zeros", a: 0, b: 0, want: 0},
		{name: "Normal", a: 480 * bytesPerMB, b: 192 * bytesPerMB, want: 672 * bytesPerMB},
		{name: "ExactMax", a: math.MaxInt64 - 10, b: 10, want: math.MaxInt64},
		{name: "OverflowByOne", a: math.MaxInt64 - 10, b: 11, want: math.MaxInt64},
		{name: "HalfMaxOverflow", a: math.MaxInt64/2 + 1, b: math.MaxInt64/2 + 1, want: math.MaxInt64},
		{name: "NegativeFirstFailsClosed", a: -1, b: 100, want: math.MaxInt64},
		{name: "NegativeSecondFailsClosed", a: 100, b: -1, want: math.MaxInt64},
		{name: "BothMinInt64FailClosed", a: math.MinInt64, b: math.MinInt64, want: math.MaxInt64},
	}
	for _, tc := range addCases {
		if got := addInt64BytesSaturating(tc.a, tc.b); got != tc.want {
			t.Fatalf("addInt64BytesSaturating(%s: %d, %d) = %d, want %d", tc.name, tc.a, tc.b, got, tc.want)
		}
	}
}

func TestConcurrentLoadModelRespectsCumulativeMemoryCap(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "llama_cpp",
				"data": []map[string]any{
					{"id": string(ModelTinyText05B), "memory_mb": 600, "status": "ready"},
					{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "ready"},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		BridgeURL:         srv.URL,
		MaxMemoryMB:       1000,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           ThermalNominal,
	}})
	_ = em.ProbeBridge(context.Background())

	start := make(chan struct{})
	errs := make([]error, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		errs[0] = em.LoadModel(ModelTinyText05B)
	}()
	go func() {
		defer wg.Done()
		<-start
		errs[1] = em.LoadModel(ModelEdgeChat15B)
	}()
	close(start)
	wg.Wait()

	succeeded := 0
	for _, err := range errs {
		if err == nil {
			succeeded++
		} else if !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("unexpected concurrent LoadModel error: %v", err)
		}
	}
	if succeeded != 1 {
		t.Fatalf("expected exactly 1 of 2 concurrent 600 MB loads to succeed under 1000 MB cap, got %d (errs=%v)", succeeded, errs)
	}
}

func TestBridgeInferenceEvaluateBudgetAndStatusEnforceCumulativeCap(t *testing.T) {
	t.Run("InferenceAndEvaluateBudgetBlockOverCapAndAllowResidentOrWithinCap", func(t *testing.T) {
		var (
			embedMemMB atomic.Int64
			chatCalls  atomic.Int64
			embedCalls atomic.Int64
		)
		embedMemMB.Store(600)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": "loaded"},
						{"id": string(ModelEmbedMultilingual), "memory_mb": embedMemMB.Load(), "status": "ready"},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "ready"},
					},
				})
			case "/v1/chat/completions":
				chatCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"model": string(ModelTinyText05B),
					"choices": []map[string]any{
						{"message": map[string]string{"content": `{"title":"Bridge Note","cleaned_text":"Ship fix.","tags":["mobile"],"todos":["Verify budget"]}`}},
					},
				})
			case "/v1/embeddings":
				embedCalls.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{
						{"index": 0, "embedding": []float32{0.6, 0.8, 0.0, 0.0}},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})

		st := em.ProbeBridge(context.Background())
		if !st.BridgeReachable || !st.Budget.Allowed || st.Budget.Degraded {
			t.Fatalf("expected healthy bridge with 600 MB resident <= 1000 MB cap, got %+v", st)
		}

		// Already-resident ModelTinyText05B (600 MB <= 1000 MB) is allowed without double-counting.
		if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed {
			t.Fatalf("expected already-resident %s allowed under 1000 MB cap, got %+v", ModelTinyText05B, dec)
		}
		note, err := em.StructurePocketNote(context.Background(), "um ship fix")
		if err != nil {
			t.Fatalf("StructurePocketNote via resident bridge model: %v", err)
		}
		if note.Backend != BackendLlamaCpp || chatCalls.Load() != 1 {
			t.Fatalf("expected resident bridge model to serve StructurePocketNote, got backend=%s chatCalls=%d", note.Backend, chatCalls.Load())
		}

		// Requesting another 600 MB model (600 + 600 = 1200 MB > 1000 MB) must be blocked in
		// EvaluateBudget, activeBridgeIfAllowed, EmbedTexts, and scenario helpers.
		if dec := em.EvaluateBudget(ModelEmbedMultilingual); dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget(%s) blocked when 600+600 > 1000 MB, got %+v", ModelEmbedMultilingual, dec)
		}
		if dec := em.EvaluateBudget(ModelEdgeChat15B); dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget(%s) blocked when 600+600 > 1000 MB, got %+v", ModelEdgeChat15B, dec)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelEmbedMultilingual); eng != nil || kind != BackendBuiltin {
			t.Fatalf("expected activeBridgeIfAllowed(%s) fallback to builtin, got eng=%v kind=%s", ModelEmbedMultilingual, eng, kind)
		}
		vecs, err := em.EmbedTexts(context.Background(), []string{"budget check"})
		if err != nil {
			t.Fatalf("EmbedTexts fallback: %v", err)
		}
		if embedCalls.Load() != 0 || len(vecs) != 1 || len(vecs[0]) != DefaultEmbeddingDim {
			t.Fatalf("expected EmbedTexts to fall back to builtin without calling bridge, embedCalls=%d dim=%d", embedCalls.Load(), len(vecs[0]))
		}
		ans, err := em.AnswerOfflineEmergency(context.Background(), "When is release?", []GroundingItem{
			{SourceType: "memory", SourceID: "m1", Title: "Release", Snippet: "Ship on Friday"},
		})
		if err != nil {
			t.Fatalf("AnswerOfflineEmergency fallback: %v", err)
		}
		if ans.Backend != BackendBuiltin || chatCalls.Load() != 1 {
			t.Fatalf("expected AnswerOfflineEmergency to fall back to builtin when 600+600 > 1000 MB, backend=%s chatCalls=%d", ans.Backend, chatCalls.Load())
		}

		// Once combined footprint fits (600 + 300 = 900 MB <= 1000 MB), bridge embeddings proceed.
		embedMemMB.Store(300)
		_ = em.ProbeBridge(context.Background())
		if dec := em.EvaluateBudget(ModelEmbedMultilingual); !dec.Allowed {
			t.Fatalf("expected EvaluateBudget(%s) allowed for 600+300 <= 1000 MB, got %+v", ModelEmbedMultilingual, dec)
		}
		vecs, err = em.EmbedTexts(context.Background(), []string{"budget check"})
		if err != nil {
			t.Fatalf("EmbedTexts via bridge: %v", err)
		}
		if embedCalls.Load() != 1 || len(vecs) != 1 || len(vecs[0]) != 4 {
			t.Fatalf("expected bridge embedding call when 600+300 <= 1000 MB, embedCalls=%d dim=%d", embedCalls.Load(), len(vecs[0]))
		}
	})

	t.Run("StatusAndGuardrailStatusReflectOverCapResidentBridgeModels", func(t *testing.T) {
		var bothLoaded atomic.Bool
		bothLoaded.Store(true)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				st := "ready"
				if bothLoaded.Load() {
					st = "loaded"
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": st},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": st},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})

		st := em.ProbeBridge(context.Background())
		if st.Budget.Allowed || !st.Budget.Degraded || st.Budget.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected Status().Budget degraded on 1200 MB resident > 1000 MB cap, got %+v", st.Budget)
		}
		if !st.Guardrails.Degraded || st.Guardrails.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected Status().Guardrails degraded on 1200 MB resident > 1000 MB cap, got %+v", st.Guardrails)
		}
		if gs := em.GuardrailStatus(); !gs.Degraded || gs.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected GuardrailStatus() degraded on 1200 MB resident > 1000 MB cap, got %+v", gs)
		}
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.State != ModelStatePaused {
			t.Fatalf("expected over-cap loaded bridge model paused in status snapshot, got %s", prof.State)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
			t.Fatalf("expected activeBridgeIfAllowed blocked while resident 1200 MB > 1000 MB, got eng=%v kind=%s", eng, kind)
		}

		// When bridge reports 0 models loaded, Status returns to healthy/non-degraded.
		bothLoaded.Store(false)
		st = em.ProbeBridge(context.Background())
		if !st.Budget.Allowed || st.Budget.Degraded || st.Guardrails.Degraded {
			t.Fatalf("expected healthy Status when 0 bridge models are loaded, got budget=%+v guardrails=%+v", st.Budget, st.Guardrails)
		}
	})
}

func TestLoadModelChargesBuiltinFallbackAtActualBackendSize(t *testing.T) {
	var residentMemMB atomic.Int64
	residentMemMB.Store(600)

	// Bridge only advertises ModelEdgeChat15B (loaded); it does NOT advertise ModelTinyText05B.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "llama_cpp",
				"data": []map[string]any{
					{"id": string(ModelEdgeChat15B), "memory_mb": residentMemMB.Load(), "status": "loaded"},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		BridgeURL:         srv.URL,
		MaxMemoryMB:       1000,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           ThermalNominal,
	}})
	_ = em.ProbeBridge(context.Background())

	// ModelTinyText05B falls back to BackendBuiltin (16 MiB), NOT its 480 MB bridge footprint,
	// so 600 MiB resident + 16 MiB builtin = 616 MiB <= 1000 MiB must succeed.
	if err := em.LoadModel(ModelTinyText05B); err != nil {
		t.Fatalf("expected builtin fallback LoadModel(%s) to succeed at 600+16 MiB <= 1000 MiB, got %v", ModelTinyText05B, err)
	}
	prof := findModelProfile(t, em.Status().Models, ModelTinyText05B)
	if prof.State != ModelStateLoaded || prof.ActiveBackend != BackendBuiltin {
		t.Fatalf("expected %s loaded on %s, got state=%s backend=%s", ModelTinyText05B, BackendBuiltin, prof.State, prof.ActiveBackend)
	}

	// When resident bridge memory + 16 MiB builtin fallback exceeds MaxMemoryMB (992 + 16 = 1008 > 1000),
	// LoadModel must still fail closed.
	residentMemMB.Store(992)
	_ = em.ProbeBridge(context.Background())
	err := em.LoadModel(ModelTinyText05B)
	if err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
		t.Fatalf("expected builtin fallback rejected when 992+16 MiB > 1000 MiB, got err=%v", err)
	}
}

func TestBridgeReportedResidencySurvivesLocalUnloadUntilReprobe(t *testing.T) {
	t.Run("LocalUnloadDoesNotClearBridgeResidencyUntilBridgeReportsUnloaded", func(t *testing.T) {
		var modelAStatus atomic.Value
		modelAStatus.Store("loaded")

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": modelAStatus.Load().(string)},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "available"},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		_ = em.ProbeBridge(context.Background())

		// Local UnloadModel only changes local catalog state; model A remains resident on the bridge.
		if err := em.UnloadModel(ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel(%s): %v", ModelTinyText05B, err)
		}

		// Loading model B (600 MB + 600 MB bridge-resident A = 1200 MB > 1000 MB) must still be rejected.
		if err := em.LoadModel(ModelEdgeChat15B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected LoadModel(%s) blocked while %s remains bridge-resident, got err=%v", ModelEdgeChat15B, ModelTinyText05B, err)
		}
		if dec := em.EvaluateBudget(ModelEdgeChat15B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget(%s) blocked while %s remains bridge-resident, got %+v", ModelEdgeChat15B, ModelTinyText05B, dec)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelEdgeChat15B); eng != nil || kind != BackendBuiltin {
			t.Fatalf("expected activeBridgeIfAllowed(%s) blocked while %s remains bridge-resident, got eng=%v kind=%s", ModelEdgeChat15B, ModelTinyText05B, eng, kind)
		}

		// Re-loading model A itself must not double-count its bridge residency (600 MB <= 1000 MB).
		if err := em.LoadModel(ModelTinyText05B); err != nil {
			t.Fatalf("re-loading bridge-resident %s failed unexpectedly: %v", ModelTinyText05B, err)
		}
		if err := em.UnloadModel(ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel(%s) second time: %v", ModelTinyText05B, err)
		}

		// Once the bridge actually reports model A as available and we re-probe, model B fits and loads.
		modelAStatus.Store("available")
		_ = em.ProbeBridge(context.Background())
		if err := em.LoadModel(ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(%s) to succeed after bridge confirmed %s unloaded, got %v", ModelEdgeChat15B, ModelTinyText05B, err)
		}
		prof := findModelProfile(t, em.Status().Models, ModelEdgeChat15B)
		if prof.State != ModelStateLoaded || prof.ActiveBackend != BackendLlamaCpp {
			t.Fatalf("expected %s loaded on %s, got state=%s backend=%s", ModelEdgeChat15B, BackendLlamaCpp, prof.State, prof.ActiveBackend)
		}
	})

	t.Run("NonCatalogBridgeResidentModelCountsTowardCumulativeCap", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": "custom-qwen-3b", "memory_mb": 700, "status": "loaded"},
						{"id": string(ModelTinyText05B), "memory_mb": 480, "status": "ready"},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected LoadModel blocked by 700 MB non-catalog resident + 480 MB > 1000 MB, got err=%v", err)
		}
		if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget blocked by non-catalog resident model, got %+v", dec)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
			t.Fatalf("expected activeBridgeIfAllowed blocked by non-catalog resident model, got eng=%v kind=%s", eng, kind)
		}
	})
}

func TestBridgeHealthLoadedModelsRespectsExplicitModelDetailsStatus(t *testing.T) {
	t.Run("ReadyModelsListedInHealthLoadedModelsAreNotMarkedResident", func(t *testing.T) {
		// Native Android/iOS bridges fall back to listing READY models in
		// /v1/health.loaded_models when 0 models are actually LOADED.
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "ok",
					"backend":       "apple_fm",
					"thermal_state": "nominal",
					"battery_safe":  true,
					"loaded_models": []string{string(ModelTinyText05B), string(ModelASRWhisperTiny)},
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "apple_fm",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 420, "status": "ready"},
						{"id": string(ModelASRWhisperTiny), "memory_mb": 128, "status": "ready"},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       512,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})

		st := em.ProbeBridge(context.Background())
		if !st.BridgeReachable || !st.Budget.Allowed || st.Budget.Degraded || st.Guardrails.Degraded {
			t.Fatalf("expected healthy non-degraded status when /v1/models explicitly reports ready, got budget=%+v guardrails=%+v", st.Budget, st.Guardrails)
		}
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.State != ModelStateReady {
			t.Fatalf("expected %s to remain ready, got %s", ModelTinyText05B, prof.State)
		}
		if prof := findModelProfile(t, st.Models, ModelASRWhisperTiny); prof.State != ModelStateReady {
			t.Fatalf("expected %s to remain ready, got %s", ModelASRWhisperTiny, prof.State)
		}
		em.mu.RLock()
		resCount := len(em.bridgeResident)
		em.mu.RUnlock()
		if resCount != 0 {
			t.Fatalf("expected 0 bridgeResident entries for ready-only models, got %d", resCount)
		}

		// Loading ModelTinyText05B (420 MB <= 512 MB) must succeed because ModelASRWhisperTiny is not resident.
		if err := em.LoadModel(ModelTinyText05B); err != nil {
			t.Fatalf("expected LoadModel(%s) to succeed at 420 MB <= 512 MB, got %v", ModelTinyText05B, err)
		}
	})

	t.Run("ExplicitAvailableStatusClearsResidencyEvenIfHealthStillListsModel", func(t *testing.T) {
		var modelAStatus atomic.Value
		modelAStatus.Store("loaded")

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				// Intentionally keep listing ModelTinyText05B in health.loaded_models
				// while /v1/models transitions it from loaded to available.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "ok",
					"backend":       "llama_cpp",
					"thermal_state": "nominal",
					"battery_safe":  true,
					"loaded_models": []string{string(ModelTinyText05B)},
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": modelAStatus.Load().(string)},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "available"},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})

		_ = em.ProbeBridge(context.Background())
		if err := em.LoadModel(ModelEdgeChat15B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected LoadModel(%s) blocked while %s is loaded, got err=%v", ModelEdgeChat15B, ModelTinyText05B, err)
		}

		// Transition /v1/models status to available while /v1/health still lists model A.
		modelAStatus.Store("available")
		st := em.ProbeBridge(context.Background())
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.State != ModelStateReady {
			t.Fatalf("expected %s state cleared to ready after explicit available status, got %s", ModelTinyText05B, prof.State)
		}
		em.mu.RLock()
		resCount := len(em.bridgeResident)
		em.mu.RUnlock()
		if resCount != 0 {
			t.Fatalf("expected bridgeResident cleared after explicit available status, got %d", resCount)
		}
		if err := em.LoadModel(ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(%s) to succeed once %s became available, got %v", ModelEdgeChat15B, ModelTinyText05B, err)
		}
	})
}

func TestUnadvertisedModelBudgetAndBridgeActivationConsistency(t *testing.T) {
	var chatCalls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			// Advertise only ModelEdgeChat15B (loaded at 600 MB); do NOT advertise ModelTinyText05B.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "llama_cpp",
				"data": []map[string]any{
					{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "loaded"},
				},
			})
		case "/v1/chat/completions":
			chatCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": string(ModelTinyText05B),
				"choices": []map[string]any{
					{"message": map[string]string{"content": `{"title":"Unexpected Bridge","cleaned_text":"Should not call bridge."}`}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		BridgeURL:         srv.URL,
		MaxMemoryMB:       1000,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           ThermalNominal,
	}})
	_ = em.ProbeBridge(context.Background())

	// ModelTinyText05B is not advertised by the bridge, so LoadModel falls back to BackendBuiltin (16 MiB),
	// EvaluateBudget agrees it is allowed (not falsely adding 480 MB onto the 600 MB resident bridge model),
	// and activeBridgeIfAllowed returns nil so inference stays on BackendBuiltin.
	if err := em.LoadModel(ModelTinyText05B); err != nil {
		t.Fatalf("LoadModel(%s) fallback failed: %v", ModelTinyText05B, err)
	}
	if prof := findModelProfile(t, em.Status().Models, ModelTinyText05B); prof.ActiveBackend != BackendBuiltin {
		t.Fatalf("expected %s on BackendBuiltin, got %s", ModelTinyText05B, prof.ActiveBackend)
	}
	if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
		t.Fatalf("expected EvaluateBudget(%s) allowed for unadvertised fallback under 1000 MB cap, got %+v", ModelTinyText05B, dec)
	}
	if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
		t.Fatalf("expected activeBridgeIfAllowed(%s) nil/builtin for unadvertised model, got eng=%v kind=%s", ModelTinyText05B, eng, kind)
	}
	note, err := em.StructurePocketNote(context.Background(), "um check unadvertised fallback")
	if err != nil {
		t.Fatalf("StructurePocketNote: %v", err)
	}
	if note.Backend != BackendBuiltin || chatCalls.Load() != 0 {
		t.Fatalf("expected unadvertised model to run on BackendBuiltin without calling bridge, backend=%s chatCalls=%d", note.Backend, chatCalls.Load())
	}

	// Even under a generous 4000 MB cap, activeBridgeIfAllowed must still return nil
	// for an unadvertised model so inference stays consistent with LoadModel.
	em.Configure(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		BridgeURL:         srv.URL,
		MaxMemoryMB:       4000,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 8192,
		Thermal:           ThermalNominal,
	}})
	_ = em.ProbeBridge(context.Background())
	if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
		t.Fatalf("expected activeBridgeIfAllowed(%s) nil/builtin under 4000 MB cap when unadvertised, got eng=%v kind=%s", ModelTinyText05B, eng, kind)
	}
}

func TestLoadedStatusOverflowAndNegativeMemoryMBFailClosedEverywhere(t *testing.T) {
	cases := []struct {
		name     string
		memoryMB int
	}{
		{name: "NegativeLoadedMemoryMB", memoryMB: -50},
	}
	boundary64 := int64(math.MaxInt64)/(1024*1024) + 1
	if int64(math.MaxInt) >= boundary64 {
		cases = append(cases, struct {
			name     string
			memoryMB int
		}{name: "OverflowLoadedMemoryMB", memoryMB: int(boundary64)})
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/models" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"backend": "llama_cpp",
						"data": []map[string]any{
							{"id": string(ModelTinyText05B), "memory_mb": tc.memoryMB, "status": "loaded"},
							{"id": string(ModelEdgeChat15B), "memory_mb": 256, "status": "ready"},
						},
					})
					return
				}
				http.NotFound(w, r)
			}))
			defer srv.Close()

			em := New(config.EdgeAIPreferences{
				Enabled:           true,
				Backend:           "auto",
				BridgeURL:         srv.URL,
				MaxMemoryMB:       2048,
				MinBatteryPercent: 20,
				ThermalGuard:      "balanced",
			})
			em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
				BatteryPercent:    90,
				AvailableMemoryMB: 4096,
				Thermal:           ThermalNominal,
			}})

			st := em.ProbeBridge(context.Background())
			em.mu.RLock()
			resBytes, ok := em.bridgeResident[string(ModelTinyText05B)]
			em.mu.RUnlock()
			if !ok || resBytes != math.MaxInt64 {
				t.Fatalf("expected bridgeResident[%s] == MaxInt64, got ok=%v bytes=%d", ModelTinyText05B, ok, resBytes)
			}
			if st.Budget.Allowed || !st.Budget.Degraded || st.Budget.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("expected Status().Budget fail-closed, got %+v", st.Budget)
			}
			if gs := em.GuardrailStatus(); !gs.Degraded || gs.ReasonCode != "memory_budget_exceeded" {
				t.Fatalf("expected GuardrailStatus fail-closed, got %+v", gs)
			}
			for _, id := range []ModelID{ModelTinyText05B, ModelEdgeChat15B} {
				if dec := em.EvaluateBudget(id); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
					t.Fatalf("expected EvaluateBudget(%s) fail-closed, got %+v", id, dec)
				}
				if err := em.LoadModel(id); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
					t.Fatalf("expected LoadModel(%s) fail-closed, got err=%v", id, err)
				}
				if eng, kind := em.activeBridgeIfAllowed(id); eng != nil || kind != BackendBuiltin {
					t.Fatalf("expected activeBridgeIfAllowed(%s) nil/builtin, got eng=%v kind=%s", id, eng, kind)
				}
			}
		})
	}
}

func TestBridgeResidentClearedOnDisconnectReplacementAndFailedDiscovery(t *testing.T) {
	newResidentEdgeModel := func(t *testing.T) (*EdgeModel, *httptest.Server) {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(ModelTinyText05B), "memory_mb": 600, "status": "loaded"},
						{"id": string(ModelEdgeChat15B), "memory_mb": 600, "status": "ready"},
					},
				})
				return
			}
			http.NotFound(w, r)
		}))
		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			BridgeURL:         srv.URL,
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		_ = em.ProbeBridge(context.Background())
		em.mu.RLock()
		n := len(em.bridgeResident)
		em.mu.RUnlock()
		if n != 1 {
			srv.Close()
			t.Fatalf("expected 1 resident model after initial probe, got %d", n)
		}
		return em, srv
	}

	t.Run("UnreachableProbeClearsBridgeResident", func(t *testing.T) {
		em, srv := newResidentEdgeModel(t)
		srv.Close()
		st := em.ProbeBridge(context.Background())
		if st.BridgeReachable {
			t.Fatalf("expected bridge unreachable after server close, got %+v", st)
		}
		em.mu.RLock()
		n := len(em.bridgeResident)
		em.mu.RUnlock()
		if n != 0 {
			t.Fatalf("expected bridgeResident cleared after failed probe, got %d", n)
		}
		if err := em.LoadModel(ModelEdgeChat15B); err != nil {
			t.Fatalf("expected builtin LoadModel to succeed after disconnect, got %v", err)
		}
	})

	t.Run("SetBridgeEngineReplacementAndNilClearBridgeResident", func(t *testing.T) {
		em, srv := newResidentEdgeModel(t)
		defer srv.Close()

		em.SetBridgeEngine(&fakeBridgeEngine{name: BackendAppleFM})
		em.mu.RLock()
		n := len(em.bridgeResident)
		reachable := em.bridgeReachable
		em.mu.RUnlock()
		if n != 0 || reachable {
			t.Fatalf("expected SetBridgeEngine replacement to clear bridgeResident and reachability, got n=%d reachable=%v", n, reachable)
		}

		// Re-populate then clear with nil.
		em2, srv2 := newResidentEdgeModel(t)
		defer srv2.Close()
		em2.SetBridgeEngine(nil)
		em2.mu.RLock()
		n2 := len(em2.bridgeResident)
		em2.mu.RUnlock()
		if n2 != 0 {
			t.Fatalf("expected SetBridgeEngine(nil) to clear bridgeResident, got %d", n2)
		}
	})

	t.Run("FailedDiscoverBridgeClearsBridgeResident", func(t *testing.T) {
		em, srv := newResidentEdgeModel(t)
		defer srv.Close()

		deadSrv := httptest.NewServer(http.NotFoundHandler())
		deadURL := deadSrv.URL
		deadSrv.Close()

		st, err := em.DiscoverBridge(context.Background(), BridgeCandidate{
			Name:    "dead",
			Backend: BackendLlamaCpp,
			URL:     deadURL,
		})
		if err == nil || st.BridgeReachable {
			t.Fatalf("expected failed DiscoverBridge, got st=%+v err=%v", st, err)
		}
		em.mu.RLock()
		n := len(em.bridgeResident)
		em.mu.RUnlock()
		if n != 0 {
			t.Fatalf("expected bridgeResident cleared after failed DiscoverBridge, got %d", n)
		}
	})
}

func TestProbeResultUntrimmedModelIDsNormalizedForBudgetAndResidency(t *testing.T) {
	t.Run("UntrimmedValidLoadedIDEnforcesCumulativeCap", func(t *testing.T) {
		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		em.SetBridgeEngine(&fakeBridgeEngine{
			name: BackendLlamaCpp,
			probeFn: func(_ context.Context) (ProbeResult, error) {
				return ProbeResult{
					Reachable: true,
					Backend:   BackendLlamaCpp,
					Models:    []string{"  " + string(ModelTinyText05B) + "\t", " " + string(ModelEdgeChat15B) + " "},
					ModelDetails: []BridgeModelInfo{
						{ID: "  " + string(ModelTinyText05B) + "  ", MemoryMB: 600, Status: " LOADED "},
						{ID: "\t" + string(ModelEdgeChat15B) + " ", MemoryMB: 600, Status: " ready "},
					},
					Health: &BridgeHealth{
						Status:       "ok",
						LoadedModels: []string{" " + string(ModelTinyText05B) + " "},
					},
				}, nil
			},
		})

		st := em.ProbeBridge(context.Background())
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.MemoryBytes != 600*bytesPerMB || prof.State != ModelStateLoaded {
			t.Fatalf("expected untrimmed %s updated to 600 MB loaded, got %+v", ModelTinyText05B, prof)
		}
		if err := em.LoadModel(ModelEdgeChat15B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected cumulative cap enforced for untrimmed IDs, got err=%v", err)
		}
		if dec := em.EvaluateBudget(ModelEdgeChat15B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget blocked for untrimmed IDs, got %+v", dec)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng == nil || kind != BackendLlamaCpp {
			t.Fatalf("expected normalized untrimmed %s usable on bridge, got eng=%v kind=%s", ModelTinyText05B, eng, kind)
		}
	})

	t.Run("UntrimmedNegativeMemoryMBFailsClosed", func(t *testing.T) {
		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       2048,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           ThermalNominal,
		}})
		em.SetBridgeEngine(&fakeBridgeEngine{
			name: BackendLlamaCpp,
			probeFn: func(_ context.Context) (ProbeResult, error) {
				return ProbeResult{
					Reachable: true,
					Backend:   BackendLlamaCpp,
					Models:    []string{"  " + string(ModelTinyText05B) + "  "},
					ModelDetails: []BridgeModelInfo{
						{ID: "\n" + string(ModelTinyText05B) + "\t", MemoryMB: -10, Status: " loaded "},
					},
				}, nil
			},
		})

		st := em.ProbeBridge(context.Background())
		if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.MemoryBytes != math.MaxInt64 {
			t.Fatalf("expected untrimmed negative memory_mb saturated to MaxInt64, got %d", prof.MemoryBytes)
		}
		if st.Budget.Allowed || st.Budget.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected Status().Budget fail-closed on untrimmed negative memory_mb, got %+v", st.Budget)
		}
		if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected EvaluateBudget fail-closed on untrimmed negative memory_mb, got %+v", dec)
		}
		if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("expected LoadModel fail-closed on untrimmed negative memory_mb, got err=%v", err)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
			t.Fatalf("expected activeBridgeIfAllowed nil/builtin on untrimmed negative memory_mb, got eng=%v kind=%s", eng, kind)
		}
	})
}

func TestNegativeBridgeModelMemoryDoesNotPoisonCatalogBaselineAfterDisconnectOrReprobe(t *testing.T) {
	baselineCatalog := DefaultCatalog()
	var wantTinyBaselineBytes int64
	for _, m := range baselineCatalog {
		if m.ID == ModelTinyText05B {
			wantTinyBaselineBytes = m.MemoryBytes
			break
		}
	}
	if wantTinyBaselineBytes <= 0 {
		t.Fatalf("expected positive catalog baseline for %s, got %d", ModelTinyText05B, wantTinyBaselineBytes)
	}

	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       1024,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           ThermalNominal,
	}})

	malformedBridge := &fakeBridgeEngine{
		name: BackendLlamaCpp,
		probeFn: func(_ context.Context) (ProbeResult, error) {
			return ProbeResult{
				Reachable: true,
				Backend:   BackendLlamaCpp,
				Models:    []string{string(ModelTinyText05B)},
				ModelDetails: []BridgeModelInfo{
					{ID: string(ModelTinyText05B), MemoryMB: -100, Status: ModelStateReady},
				},
			}, nil
		},
	}

	// 1. While the malformed bridge is active, fail closed without mutating the catalog baseline.
	em.SetBridgeEngine(malformedBridge)
	st := em.ProbeBridge(context.Background())
	if prof := findModelProfile(t, st.Models, ModelTinyText05B); prof.MemoryBytes != math.MaxInt64 {
		t.Fatalf("expected active malformed bridge status to fail-closed with MaxInt64, got %d", prof.MemoryBytes)
	}
	if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" {
		t.Fatalf("expected EvaluateBudget fail-closed while malformed bridge active, got %+v", dec)
	}
	if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
		t.Fatalf("expected LoadModel fail-closed while malformed bridge active, got err=%v", err)
	}
	if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
		t.Fatalf("expected activeBridgeIfAllowed fallback while malformed bridge active, got eng=%v kind=%s", eng, kind)
	}

	// Verify immutable internal catalog baseline was never overwritten.
	em.mu.RLock()
	var internalBaseline int64
	for _, prof := range em.models {
		if prof.ID == ModelTinyText05B {
			internalBaseline = prof.MemoryBytes
			break
		}
	}
	em.mu.RUnlock()
	if internalBaseline != wantTinyBaselineBytes {
		t.Fatalf("catalog baseline was mutated: got %d, want %d", internalBaseline, wantTinyBaselineBytes)
	}

	// 2. Disconnecting via SetBridgeEngine(nil) immediately restores clean baseline and allows EvaluateBudget + LoadModel.
	em.SetBridgeEngine(nil)
	stAfterDisconnect := em.Status()
	if prof := findModelProfile(t, stAfterDisconnect.Models, ModelTinyText05B); prof.MemoryBytes != wantTinyBaselineBytes {
		t.Fatalf("expected Status().Models baseline %d after SetBridgeEngine(nil), got %d", wantTinyBaselineBytes, prof.MemoryBytes)
	}
	if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
		t.Fatalf("expected EvaluateBudget to recover after SetBridgeEngine(nil), got %+v", dec)
	}
	if err := em.LoadModel(ModelTinyText05B); err != nil {
		t.Fatalf("expected LoadModel to succeed after SetBridgeEngine(nil), got %v", err)
	}

	// 3. Re-attach malformed bridge, then recover by re-probing a healthy bridge that omits MemoryMB (0 -> baseline).
	em.SetBridgeEngine(malformedBridge)
	_ = em.ProbeBridge(context.Background())
	if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed {
		t.Fatalf("expected EvaluateBudget fail-closed on re-attached malformed bridge, got %+v", dec)
	}
	em.SetBridgeEngine(&fakeBridgeEngine{
		name: BackendLlamaCpp,
		probeFn: func(_ context.Context) (ProbeResult, error) {
			return ProbeResult{
				Reachable: true,
				Backend:   BackendLlamaCpp,
				Models:    []string{string(ModelTinyText05B)},
				ModelDetails: []BridgeModelInfo{
					{ID: string(ModelTinyText05B), MemoryMB: 0, Status: ModelStateReady},
				},
			}, nil
		},
	})
	stHealthy := em.ProbeBridge(context.Background())
	if prof := findModelProfile(t, stHealthy.Models, ModelTinyText05B); prof.MemoryBytes != wantTinyBaselineBytes {
		t.Fatalf("expected healthy re-probe with MemoryMB=0 to use baseline %d, got %d", wantTinyBaselineBytes, prof.MemoryBytes)
	}
	if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
		t.Fatalf("expected EvaluateBudget allowed after healthy re-probe, got %+v", dec)
	}
}

func TestNegativeBridgeHealthMemoryLimitFailsClosedAndRecovers(t *testing.T) {
	for _, negLimit := range []int{-1, -512, math.MinInt} {
		em := New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       4096,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 8192,
			Thermal:           ThermalNominal,
		}})

		var limit atomic.Int64
		limit.Store(int64(negLimit))
		em.SetBridgeEngine(&fakeBridgeEngine{
			name: BackendAppleFM,
			probeFn: func(_ context.Context) (ProbeResult, error) {
				safe := true
				return ProbeResult{
					Reachable: true,
					Backend:   BackendAppleFM,
					Models:    []string{string(ModelTinyText05B)},
					ModelDetails: []BridgeModelInfo{
						{ID: string(ModelTinyText05B), MemoryMB: 384, Status: ModelStateReady},
					},
					Health: &BridgeHealth{
						Status:        "ok",
						Backend:       BackendAppleFM,
						ThermalState:  ThermalNominal,
						BatterySafe:   &safe,
						MemoryLimitMB: int(limit.Load()),
					},
				}, nil
			},
		})

		st := em.ProbeBridge(context.Background())
		if st.Budget.Allowed || !st.Budget.Degraded || st.Budget.ReasonCode != "memory_budget_exceeded" || st.Budget.MaxRecommendedModelBytes != 0 {
			t.Fatalf("limit=%d: expected Status().Budget fail-closed, got %+v", negLimit, st.Budget)
		}
		if !st.Guardrails.Degraded || st.Guardrails.ReasonCode != "memory_budget_exceeded" || st.Guardrails.MemoryLimitMB != 0 {
			t.Fatalf("limit=%d: expected Status().Guardrails fail-closed, got %+v", negLimit, st.Guardrails)
		}
		if st.ActiveBackend != BackendBuiltin {
			t.Fatalf("limit=%d: expected ActiveBackend degraded to builtin, got %s", negLimit, st.ActiveBackend)
		}
		if gs := em.GuardrailStatus(); !gs.Degraded || gs.ReasonCode != "memory_budget_exceeded" || gs.MemoryLimitMB != 0 {
			t.Fatalf("limit=%d: expected GuardrailStatus fail-closed, got %+v", negLimit, gs)
		}
		if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed || !dec.Degraded || dec.ReasonCode != "memory_budget_exceeded" || dec.MaxRecommendedModelBytes != 0 {
			t.Fatalf("limit=%d: expected EvaluateBudget fail-closed, got %+v", negLimit, dec)
		}
		if err := em.LoadModel(ModelTinyText05B); err == nil || !strings.Contains(err.Error(), "memory_budget_exceeded") {
			t.Fatalf("limit=%d: expected LoadModel fail-closed, got err=%v", negLimit, err)
		}
		if eng, kind := em.activeBridgeIfAllowed(ModelTinyText05B); eng != nil || kind != BackendBuiltin {
			t.Fatalf("limit=%d: expected activeBridgeIfAllowed fallback to builtin, got eng=%v kind=%s", negLimit, eng, kind)
		}

		// Recovery on healthy re-probe.
		limit.Store(1024)
		stRec := em.ProbeBridge(context.Background())
		if !stRec.Budget.Allowed || stRec.Budget.Degraded || stRec.Guardrails.Degraded || stRec.Guardrails.MemoryLimitMB != 1024 {
			t.Fatalf("limit=%d: expected recovery on positive MemoryLimitMB, got budget=%+v guardrails=%+v", negLimit, stRec.Budget, stRec.Guardrails)
		}
		if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
			t.Fatalf("limit=%d: expected EvaluateBudget allowed after recovery, got %+v", negLimit, dec)
		}

		// Re-inject negative limit and verify SetBridgeEngine(nil) also recovers cleanly.
		limit.Store(int64(negLimit))
		_ = em.ProbeBridge(context.Background())
		if dec := em.EvaluateBudget(ModelTinyText05B); dec.Allowed {
			t.Fatalf("limit=%d: expected EvaluateBudget blocked again, got %+v", negLimit, dec)
		}
		em.SetBridgeEngine(nil)
		if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
			t.Fatalf("limit=%d: expected EvaluateBudget allowed after SetBridgeEngine(nil), got %+v", negLimit, dec)
		}
	}
}

func TestConcurrentMalformedBridgeProbeAndDisconnectRaceFree(t *testing.T) {
	em := New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       1024,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(budgetTestTelemetry{tel: DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           ThermalNominal,
	}})

	badBridge := &fakeBridgeEngine{
		name: BackendLlamaCpp,
		probeFn: func(_ context.Context) (ProbeResult, error) {
			return ProbeResult{
				Reachable: true,
				Backend:   BackendLlamaCpp,
				Models:    []string{string(ModelTinyText05B)},
				ModelDetails: []BridgeModelInfo{
					{ID: string(ModelTinyText05B), MemoryMB: -100, Status: ModelStateReady},
				},
				Health: &BridgeHealth{
					Status:        "ok",
					MemoryLimitMB: -1,
				},
			}, nil
		},
	}

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				if (idx+j)%2 == 0 {
					em.SetBridgeEngine(badBridge)
					_ = em.ProbeBridge(context.Background())
				} else {
					em.SetBridgeEngine(nil)
				}
				_ = em.EvaluateBudget(ModelTinyText05B)
				_ = em.GuardrailStatus()
				_ = em.Status()
			}
		}(i)
	}
	wg.Wait()

	em.SetBridgeEngine(nil)
	if dec := em.EvaluateBudget(ModelTinyText05B); !dec.Allowed || dec.Degraded {
		t.Fatalf("expected clean baseline recovery after concurrent race stress, got %+v", dec)
	}
}
