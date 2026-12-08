//go:build linux || windows

package telemetry

import (
	"context"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func propFloatPtrEqual(a, b *float64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return math.Abs(*a-*b) <= 1e-9
}

func propSamplesEqual(a, b []NvidiaGPUSample) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Index != b[i].Index ||
			a[i].Name != b[i].Name ||
			a[i].ThrottleReasons != b[i].ThrottleReasons ||
			!propFloatPtrEqual(a[i].MemoryTotalMB, b[i].MemoryTotalMB) ||
			!propFloatPtrEqual(a[i].MemoryUsedMB, b[i].MemoryUsedMB) ||
			!propFloatPtrEqual(a[i].MemoryFreeMB, b[i].MemoryFreeMB) ||
			!propFloatPtrEqual(a[i].UtilPct, b[i].UtilPct) ||
			!propFloatPtrEqual(a[i].PowerDrawW, b[i].PowerDrawW) ||
			!propFloatPtrEqual(a[i].PowerLimitW, b[i].PowerLimitW) ||
			!propFloatPtrEqual(a[i].TempC, b[i].TempC) ||
			!propFloatPtrEqual(a[i].ClockMHz, b[i].ClockMHz) ||
			!propFloatPtrEqual(a[i].MaxClockMHz, b[i].MaxClockMHz) ||
			!propFloatPtrEqual(a[i].FanPct, b[i].FanPct) {
			return false
		}
	}
	return true
}

func propGenOptFloat(t *rapid.T, label string, low, high float64) *float64 {
	if !rapid.Bool().Draw(t, label+"_set") {
		return nil
	}
	v := math.Round(rapid.Float64Range(low, high).Draw(t, label+"_val")*10) / 10
	return &v
}

func propMutateSamples(gpus []NvidiaGPUSample) {
	for i := range gpus {
		gpus[i].Name = "MUTATED_CALLER_NAME"
		gpus[i].ThrottleReasons = "mutated_reason"
		for _, ptr := range []*float64{
			gpus[i].MemoryTotalMB,
			gpus[i].MemoryUsedMB,
			gpus[i].MemoryFreeMB,
			gpus[i].UtilPct,
			gpus[i].PowerDrawW,
			gpus[i].PowerLimitW,
			gpus[i].TempC,
			gpus[i].ClockMHz,
			gpus[i].MaxClockMHz,
			gpus[i].FanPct,
		} {
			if ptr != nil {
				*ptr = -99999.0
			}
		}
	}
}

// Covers commit 9fcc94042 (nvidia-smi-dynamic-ttl-and-static-cache).
func TestPropertyNvidiaSamplerDynamicTTLAndStaticCache_9fcc94042(t *testing.T) {
	t.Run("cloneNvidiaSamples_deep_copy_isolation", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			n := rapid.IntRange(0, 4).Draw(rt, "num_gpus")
			src := make([]NvidiaGPUSample, n)
			for i := range n {
				src[i] = NvidiaGPUSample{
					Index:           i,
					Name:            fmt.Sprintf("NVIDIA GPU %d", i),
					MemoryTotalMB:   propGenOptFloat(rt, fmt.Sprintf("mt_%d", i), 1024, 98304),
					MemoryUsedMB:    propGenOptFloat(rt, fmt.Sprintf("mu_%d", i), 0, 98304),
					MemoryFreeMB:    propGenOptFloat(rt, fmt.Sprintf("mf_%d", i), 0, 98304),
					UtilPct:         propGenOptFloat(rt, fmt.Sprintf("u_%d", i), 0, 100),
					PowerDrawW:      propGenOptFloat(rt, fmt.Sprintf("pd_%d", i), 0, 700),
					PowerLimitW:     propGenOptFloat(rt, fmt.Sprintf("pl_%d", i), 50, 700),
					TempC:           propGenOptFloat(rt, fmt.Sprintf("tc_%d", i), 20, 105),
					ClockMHz:        propGenOptFloat(rt, fmt.Sprintf("cm_%d", i), 100, 3500),
					MaxClockMHz:     propGenOptFloat(rt, fmt.Sprintf("mc_%d", i), 500, 3500),
					FanPct:          propGenOptFloat(rt, fmt.Sprintf("fp_%d", i), 0, 100),
					ThrottleReasons: rapid.SampledFrom([]string{"", "hw_thermal_slowdown", "sw_thermal_slowdown"}).Draw(rt, fmt.Sprintf("tr_%d", i)),
				}
			}

			origCopy := cloneNvidiaSamples(src)
			cloned := cloneNvidiaSamples(src)
			if !propSamplesEqual(src, cloned) {
				rt.Fatal("cloneNvidiaSamples did not preserve values")
			}

			// Mutate every field and pointer in cloned; src must remain identical to origCopy.
			propMutateSamples(cloned)
			if !propSamplesEqual(src, origCopy) {
				rt.Fatal("mutating cloned slice or its *float64 pointers mutated source")
			}
		})
	})

	t.Run("sample_enforces_dynamic_ttl_deep_copy_max_clock_backfill_and_thermal_backoff", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			steps := rapid.IntRange(2, 14).Draw(rt, "steps")

			type stepPlan struct {
				deltaMs      int64
				dynOK        bool
				maxClockMode int // 0 = positive value, 1 = [N/A], 2 = 0
				maxClockVal  float64
				tempC        float64
				thermOK      bool
				thermHasVal  bool
				thermVal     float64
			}

			plans := make([]stepPlan, steps)
			for i := range steps {
				plans[i] = stepPlan{
					deltaMs: rapid.SampledFrom([]int64{
						0, 100, 600, 1199, 1200, 1500, 15000, 59999, 60000, 90000,
					}).Draw(rt, fmt.Sprintf("delta_%d", i)),
					dynOK:        rapid.Bool().Draw(rt, fmt.Sprintf("dyn_ok_%d", i)),
					maxClockMode: rapid.IntRange(0, 2).Draw(rt, fmt.Sprintf("mc_mode_%d", i)),
					maxClockVal:  math.Round(rapid.Float64Range(1200, 3500).Draw(rt, fmt.Sprintf("mc_val_%d", i))),
					tempC:        math.Round(rapid.Float64Range(35, 85).Draw(rt, fmt.Sprintf("temp_%d", i))),
					thermOK:      rapid.Bool().Draw(rt, fmt.Sprintf("therm_ok_%d", i)),
					thermHasVal:  rapid.Bool().Draw(rt, fmt.Sprintf("therm_has_%d", i)),
					thermVal:     math.Round(rapid.Float64Range(70, 95).Draw(rt, fmt.Sprintf("therm_val_%d", i))),
				}
			}

			var curStep int
			var dynCalls, thermCalls int
			sampler := &nvidiaSampler{
				run: func(_ context.Context, args ...string) (string, bool) {
					p := plans[curStep]
					if strings.Contains(strings.Join(args, " "), "-d TEMPERATURE") {
						thermCalls++
						if !p.thermOK {
							return "", false
						}
						if !p.thermHasVal {
							return "GPU 00000000:01:00.0\n    Temperature\n        GPU Target Temperature : N/A\n", true
						}
						return fmt.Sprintf("GPU 00000000:01:00.0\n    Temperature\n        GPU Target Temperature : %.0f C\n", p.thermVal), true
					}
					dynCalls++
					if !p.dynOK {
						return "", false
					}
					mcField := "[N/A]"
					switch p.maxClockMode {
					case 0:
						mcField = fmt.Sprintf("%.0f", p.maxClockVal)
					case 2:
						mcField = "0"
					}
					return fmt.Sprintf("0, NVIDIA GeForce RTX 4060 Ti, 16380, 2000, 14380, 15, 40.0, 165.0, %.0f, 1800, %s, 30, 0x0000000000000001\n",
						p.tempC, mcField), true
				},
			}

			// Reference state machine for the sampler.
			now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
			var (
				hasCached        bool
				lastSuccessAt    time.Time
				cachedGPUs       []NvidiaGPUSample
				latchedMaxClock  *float64
				thermalDone      bool
				lastThermalFail  time.Time
				cachedThrottleC  *float64
				thermalSucceeded bool
				thermCallsAtDone int
			)

			for i := range steps {
				curStep = i
				if i > 0 {
					now = now.Add(time.Duration(plans[i].deltaMs) * time.Millisecond)
				}
				prevDynCalls := dynCalls
				prevThermCalls := thermCalls

				gpus, throttle, ok := sampler.sample(context.Background(), now)

				withinTTL := hasCached && now.Sub(lastSuccessAt) < nvidiaDynamicSampleTTL
				if withinTTL {
					if dynCalls != prevDynCalls || thermCalls != prevThermCalls {
						rt.Fatalf("step %d (within TTL %v): runner invoked (%d->%d dyn, %d->%d therm)",
							i, now.Sub(lastSuccessAt), prevDynCalls, dynCalls, prevThermCalls, thermCalls)
					}
					if !ok || !propSamplesEqual(gpus, cachedGPUs) || !propFloatPtrEqual(throttle, cachedThrottleC) {
						rt.Fatalf("step %d (within TTL): cached mismatch", i)
					}
				} else {
					if dynCalls != prevDynCalls+1 {
						rt.Fatalf("step %d (expired TTL): expected 1 dynamic call, got %d", i, dynCalls-prevDynCalls)
					}
					p := plans[i]
					if !p.dynOK {
						if ok {
							rt.Fatalf("step %d: expected ok=false on runner failure", i)
						}
						continue
					}
					if !ok || len(gpus) != 1 {
						rt.Fatalf("step %d: expected valid sample, got ok=%v len=%d", i, ok, len(gpus))
					}

					// MaxClockMHz latching & backfilling invariant.
					if p.maxClockMode == 0 && p.maxClockVal > 0 {
						if latchedMaxClock == nil {
							v := p.maxClockVal
							latchedMaxClock = &v
						}
						if gpus[0].MaxClockMHz == nil || *gpus[0].MaxClockMHz != p.maxClockVal {
							rt.Fatalf("step %d: expected MaxClockMHz=%v, got %v", i, p.maxClockVal, gpus[0].MaxClockMHz)
						}
					} else if latchedMaxClock != nil {
						if gpus[0].MaxClockMHz == nil || *gpus[0].MaxClockMHz != *latchedMaxClock {
							rt.Fatalf("step %d: expected backfilled MaxClockMHz=%v, got %v", i, *latchedMaxClock, gpus[0].MaxClockMHz)
						}
					}

					// Static thermal query once-after-success & 60s backoff-after-failure invariant.
					needThermal := !thermalDone && (lastThermalFail.IsZero() || now.Sub(lastThermalFail) >= nvidiaRetryBackoffTTL)
					if needThermal {
						if thermCalls != prevThermCalls+1 {
							rt.Fatalf("step %d: expected thermal query to execute", i)
						}
						if p.thermOK {
							thermalDone = true
							thermalSucceeded = true
							thermCallsAtDone = thermCalls
							if p.thermHasVal {
								v := p.thermVal
								cachedThrottleC = &v
							} else {
								cachedThrottleC = nil
							}
						} else {
							lastThermalFail = now
						}
					} else if thermCalls != prevThermCalls {
						rt.Fatalf("step %d: unexpected thermal query (done=%v, sinceFail=%v)", i, thermalDone, now.Sub(lastThermalFail))
					}

					if thermalSucceeded && thermCalls != thermCallsAtDone {
						rt.Fatalf("step %d: thermal query ran again after earlier success (%d -> %d)", i, thermCallsAtDone, thermCalls)
					}
					if !propFloatPtrEqual(throttle, cachedThrottleC) {
						rt.Fatalf("step %d: throttle=%v, want %v", i, throttle, cachedThrottleC)
					}

					hasCached = true
					lastSuccessAt = now
					cachedGPUs = cloneNvidiaSamples(gpus)
				}

				// Adversarially mutate returned slices and pointers after EVERY call to verify cache isolation.
				propMutateSamples(gpus)
				if throttle != nil {
					*throttle = -12345.0
				}
			}
		})
	})
}

func propThermalSeverityRank(state string) int {
	switch state {
	case "nominal":
		return 0
	case "fair":
		return 1
	case "serious":
		return 2
	case "critical":
		return 3
	default:
		return -1
	}
}

func propExpectedUnthrottledState(tempC float64, throttleTempC *float64) string {
	if throttleTempC != nil && *throttleTempC > 0 {
		switch {
		case tempC >= *throttleTempC-2:
			return "critical"
		case tempC >= *throttleTempC-8:
			return "serious"
		case tempC >= *throttleTempC-16:
			return "fair"
		default:
			return "nominal"
		}
	}
	switch {
	case tempC >= 84:
		return "critical"
	case tempC >= 78:
		return "serious"
	case tempC >= 68:
		return "fair"
	default:
		return "nominal"
	}
}

// Covers commit ecca72544 (nvidia-power-isolation-and-thermal-thresholds).
func TestPropertyNvidiaPowerIsolationAndThermalThresholds_ecca72544(t *testing.T) {
	t.Run("power_isolation_no_pointer_aliasing_and_thermal_state_mapping", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			numGPUs := rapid.IntRange(1, 4).Draw(rt, "num_gpus")
			gpus := make([]NvidiaGPUSample, numGPUs)
			for i := range numGPUs {
				gpus[i] = NvidiaGPUSample{
					Index:           i,
					Name:            fmt.Sprintf("NVIDIA RTX %d", 4060+i*10),
					MemoryTotalMB:   propGenOptFloat(rt, fmt.Sprintf("mt_%d", i), 4096, 49152),
					MemoryUsedMB:    propGenOptFloat(rt, fmt.Sprintf("mu_%d", i), 0, 4096),
					MemoryFreeMB:    propGenOptFloat(rt, fmt.Sprintf("mf_%d", i), 0, 49152),
					UtilPct:         propGenOptFloat(rt, fmt.Sprintf("util_%d", i), 0, 100),
					PowerDrawW:      propGenOptFloat(rt, fmt.Sprintf("pdraw_%d", i), 5, 600),
					PowerLimitW:     propGenOptFloat(rt, fmt.Sprintf("plim_%d", i), 50, 600),
					TempC:           propGenOptFloat(rt, fmt.Sprintf("temp_%d", i), 20, 115),
					ClockMHz:        propGenOptFloat(rt, fmt.Sprintf("clk_%d", i), 200, 3200),
					MaxClockMHz:     propGenOptFloat(rt, fmt.Sprintf("maxclk_%d", i), 1000, 3500),
					FanPct:          propGenOptFloat(rt, fmt.Sprintf("fan_%d", i), 0, 100),
					ThrottleReasons: rapid.SampledFrom([]string{"", "hw_thermal_slowdown", "sw_thermal_slowdown", "hw_power_brake", "hw_slowdown"}).Draw(rt, fmt.Sprintf("reason_%d", i)),
				}
			}

			var throttleTempC *float64
			throttleMode := rapid.IntRange(0, 2).Draw(rt, "throttle_mode")
			switch throttleMode {
			case 1:
				v := rapid.Float64Range(-10, 0).Draw(rt, "nonpos_throttle")
				throttleTempC = &v
			case 2:
				v := math.Round(rapid.Float64Range(40, 110).Draw(rt, "pos_throttle")*10) / 10
				throttleTempC = &v
			}

			var initPkgPtr *float64
			var initPkgVal float64
			if rapid.Bool().Draw(rt, "has_initial_package_w") {
				initPkgVal = math.Round(rapid.Float64Range(1, 300).Draw(rt, "pkg_w")*10) / 10
				v := initPkgVal
				initPkgPtr = &v
			}

			sample := rawHostSample{}
			sample.Power.PackageW = initPkgPtr

			applyNvidiaSamples(&sample, gpus, throttleTempC)

			// Power.PackageW must NEVER be mutated; only Power.GpuW is assigned.
			if sample.Power.PackageW != initPkgPtr {
				rt.Fatal("applyNvidiaSamples mutated Power.PackageW pointer")
			}
			if initPkgPtr != nil && *sample.Power.PackageW != initPkgVal {
				rt.Fatalf("applyNvidiaSamples mutated *Power.PackageW: got %v, want %v", *sample.Power.PackageW, initPkgVal)
			}
			if !propFloatPtrEqual(sample.Power.GpuW, gpus[0].PowerDrawW) {
				rt.Fatalf("Power.GpuW = %v, want %v", sample.Power.GpuW, gpus[0].PowerDrawW)
			}

			// ThrottleTempC must be copied without pointer aliasing.
			if throttleTempC == nil {
				if sample.Thermal.ThrottleTempC != nil {
					rt.Fatalf("expected nil ThrottleTempC, got %v", *sample.Thermal.ThrottleTempC)
				}
			} else {
				if sample.Thermal.ThrottleTempC == nil {
					rt.Fatal("expected non-nil ThrottleTempC")
				}
				if sample.Thermal.ThrottleTempC == throttleTempC {
					rt.Fatal("Thermal.ThrottleTempC aliased input pointer")
				}
				origLimit := *throttleTempC
				*throttleTempC = -777.0
				if *sample.Thermal.ThrottleTempC != origLimit {
					rt.Fatalf("mutating caller throttleTempC mutated sample: got %v, want %v", *sample.Thermal.ThrottleTempC, origLimit)
				}
				*throttleTempC = origLimit
			}

			// Thermal state & throttling invariants.
			primary := gpus[0]
			if primary.ThrottleReasons != "" {
				if !sample.Thermal.Throttling {
					rt.Fatal("expected Throttling=true when ThrottleReasons is non-empty")
				}
				if sample.Thermal.ThrottleReason != primary.ThrottleReasons {
					rt.Fatalf("ThrottleReason = %q, want %q", sample.Thermal.ThrottleReason, primary.ThrottleReasons)
				}
				if sample.Thermal.State == "" || sample.Thermal.State == "nominal" {
					rt.Fatalf("throttled state must not be empty or nominal, got %q", sample.Thermal.State)
				}
			} else if primary.TempC != nil {
				wantState := propExpectedUnthrottledState(*primary.TempC, throttleTempC)
				if sample.Thermal.State != wantState {
					rt.Fatalf("TempC=%v throttle=%v: state=%q, want %q", *primary.TempC, throttleTempC, sample.Thermal.State, wantState)
				}
			}
		})
	})

	t.Run("non_throttled_thermal_state_is_monotonic_in_temp", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var throttleTempC *float64
			if rapid.Bool().Draw(rt, "has_limit") {
				v := math.Round(rapid.Float64Range(50, 110).Draw(rt, "limit")*10) / 10
				throttleTempC = &v
			}
			t1 := math.Round(rapid.Float64Range(10, 120).Draw(rt, "t1")*10) / 10
			t2 := math.Round(rapid.Float64Range(t1, 125).Draw(rt, "t2")*10) / 10

			var s1, s2 rawHostSample
			applyNvidiaSamples(&s1, []NvidiaGPUSample{{Index: 0, Name: "RTX 4090", TempC: &t1}}, throttleTempC)
			applyNvidiaSamples(&s2, []NvidiaGPUSample{{Index: 0, Name: "RTX 4090", TempC: &t2}}, throttleTempC)

			r1 := propThermalSeverityRank(s1.Thermal.State)
			r2 := propThermalSeverityRank(s2.Thermal.State)
			if r1 < 0 || r2 < 0 || r1 > r2 {
				rt.Fatalf("non-monotonic thermal states for t1=%v <= t2=%v (limit=%v): %q (%d) -> %q (%d)",
					t1, t2, throttleTempC, s1.Thermal.State, r1, s2.Thermal.State, r2)
			}
		})
	})

	t.Run("empty_samples_slice_is_noop", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			pkg := rapid.Float64Range(1, 200).Draw(rt, "pkg")
			orig := rawHostSample{Architecture: "host"}
			orig.Power.PackageW = &pkg
			limit := 83.0
			applyNvidiaSamples(&orig, nil, &limit)
			if orig.Architecture != "host" || orig.Power.PackageW == nil || *orig.Power.PackageW != pkg || orig.Thermal.ThrottleTempC != nil {
				rt.Fatalf("empty gpus unexpectedly mutated sample: %+v", orig)
			}
		})
	})
}
