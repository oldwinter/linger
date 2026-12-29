//go:build darwin

package localmodels

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/sys/unix"
)

func TestDarwinUnifiedMemoryRealHostSmoke(t *testing.T) {
	t.Parallel()

	rawTotal, err := readDarwinSysctlUint64("hw.memsize")
	if err != nil || rawTotal == 0 {
		t.Fatalf("readDarwinSysctlUint64(hw.memsize) = (%d, %v), want positive value", rawTotal, err)
	}

	beforeMB, beforeStatus := readDarwinWiredLimitMB()
	total1, metal1 := DetectHostUnifiedMemory()
	afterMB, afterStatus := readDarwinWiredLimitMB()

	if total1 == 0 {
		t.Fatalf("DetectHostUnifiedMemory() totalBytes = 0, want > 0")
	}
	if total1 != rawTotal {
		t.Fatalf("DetectHostUnifiedMemory() totalBytes = %d, want hw.memsize %d", total1, rawTotal)
	}
	if beforeStatus == wiredLimitConfirmed && afterStatus == wiredLimitConfirmed && beforeMB > 0 && beforeMB == afterMB {
		if wantWiredBytes, valid := wiredLimitMBToBytes(beforeMB); valid && metal1 != wantWiredBytes {
			t.Fatalf("DetectHostUnifiedMemory() metalWorkingSetBytes = %d, want live wired limit %d (%d MiB)", metal1, wantWiredBytes, beforeMB)
		}
	}
	t.Logf("darwin host unified memory: total=%d workingSet=%d wiredBefore=(%d,%s) wiredAfter=(%d,%s)",
		total1, metal1, beforeMB, beforeStatus, afterMB, afterStatus)

	total2, metal2 := DetectHostUnifiedMemory()
	if total2 != total1 {
		t.Fatalf("repeat DetectHostUnifiedMemory() totalBytes = %d, want %d", total2, total1)
	}
	t.Logf("repeat darwin host unified memory: total=%d workingSet=%d", total2, metal2)

	brand1 := detectHostCPUBrandString()
	if runtime.GOARCH == "arm64" && brand1 == "" {
		t.Fatalf("detectHostCPUBrandString() = %q on arm64 Darwin, want non-empty brand", brand1)
	}
	brand2 := detectHostCPUBrandString()
	if brand2 != brand1 {
		t.Fatalf("repeat detectHostCPUBrandString() = %q, want %q", brand2, brand1)
	}
}

func TestDarwinUnifiedMemoryTransientFailureRecoveryAndPositiveCache(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var memCalls atomic.Int32
	var metalCalls atomic.Int32
	var shouldSucceed atomic.Bool

	cache := newDarwinUnifiedMemCache(
		func() uint64 {
			memCalls.Add(1)
			if !shouldSucceed.Load() {
				return 0
			}
			return 24 << 30
		},
		func() (uint64, darwinWiredLimitStatus) { return 0, wiredLimitConfirmed },
		func() uint64 {
			metalCalls.Add(1)
			if !shouldSucceed.Load() {
				return 0
			}
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)

	// Cold-boot transient failure returns (0, 0) without permanently poisoning.
	total, metal := cache.detect()
	if total != 0 || metal != 0 {
		t.Fatalf("initial detect() = (%d, %d), want (0, 0)", total, metal)
	}
	if memCalls.Load() != 1 || metalCalls.Load() != 1 {
		t.Fatalf("initial probe counts = (mem=%d, metal=%d), want (1, 1)", memCalls.Load(), metalCalls.Load())
	}

	// Within retry cooldown, subsequent calls must not re-probe.
	shouldSucceed.Store(true)
	clock.Advance(29 * time.Second)
	total, metal = cache.detect()
	if total != 0 || metal != 0 {
		t.Fatalf("within-cooldown detect() = (%d, %d), want (0, 0)", total, metal)
	}
	if memCalls.Load() != 1 || metalCalls.Load() != 1 {
		t.Fatalf("within-cooldown probe counts = (mem=%d, metal=%d), want (1, 1)", memCalls.Load(), metalCalls.Load())
	}

	// After cooldown elapses, probe retries and caches positively.
	clock.Advance(1 * time.Second)
	total, metal = cache.detect()
	if total != 24<<30 || metal != 19_069_665_280 {
		t.Fatalf("post-cooldown detect() = (%d, %d), want (%d, %d)", total, metal, uint64(24<<30), uint64(19_069_665_280))
	}
	if memCalls.Load() != 2 || metalCalls.Load() != 2 {
		t.Fatalf("post-cooldown probe counts = (mem=%d, metal=%d), want (2, 2)", memCalls.Load(), metalCalls.Load())
	}

	// Subsequent calls hit positive cache without re-probing, even far later.
	clock.Advance(10 * time.Minute)
	total, metal = cache.detect()
	if total != 24<<30 || metal != 19_069_665_280 {
		t.Fatalf("cached detect() = (%d, %d), want (%d, %d)", total, metal, uint64(24<<30), uint64(19_069_665_280))
	}
	if memCalls.Load() != 2 || metalCalls.Load() != 2 {
		t.Fatalf("cached probe counts = (mem=%d, metal=%d), want (2, 2)", memCalls.Load(), metalCalls.Load())
	}
}

func TestDarwinUnifiedMemoryLiveWiredLimitOverride(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var wiredMB atomic.Uint64
	var metalCalls atomic.Int32
	var memCalls atomic.Int32

	cache := newDarwinUnifiedMemCache(
		func() uint64 {
			memCalls.Add(1)
			return 24 << 30
		},
		func() (uint64, darwinWiredLimitStatus) { return wiredMB.Load(), wiredLimitConfirmed },
		func() uint64 {
			metalCalls.Add(1)
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)

	// Start at 0 -> probes Metal once and caches it.
	total, ws := cache.detect()
	if total != 24<<30 || ws != 19_069_665_280 {
		t.Fatalf("wired=0 detect() = (%d, %d), want (%d, %d)", total, ws, uint64(24<<30), uint64(19_069_665_280))
	}
	if metalCalls.Load() != 1 || memCalls.Load() != 1 {
		t.Fatalf("counts = (mem=%d, metal=%d), want (1, 1)", memCalls.Load(), metalCalls.Load())
	}

	// Dynamic 0 -> 12288 -> 8192 -> 0 reflects live without re-probing Metal.
	wiredMB.Store(12288)
	total, ws = cache.detect()
	if total != 24<<30 || ws != 12288<<20 {
		t.Fatalf("wired=12288 detect() = (%d, %d), want (%d, %d)", total, ws, uint64(24<<30), uint64(12288<<20))
	}

	wiredMB.Store(8192)
	total, ws = cache.detect()
	if total != 24<<30 || ws != 8192<<20 {
		t.Fatalf("wired=8192 detect() = (%d, %d), want (%d, %d)", total, ws, uint64(24<<30), uint64(8192<<20))
	}

	wiredMB.Store(0)
	total, ws = cache.detect()
	if total != 24<<30 || ws != 19_069_665_280 {
		t.Fatalf("wired reset to 0 detect() = (%d, %d), want cached Metal (%d, %d)", total, ws, uint64(24<<30), uint64(19_069_665_280))
	}
	if metalCalls.Load() != 1 || memCalls.Load() != 1 {
		t.Fatalf("live wired limit transitions should not re-probe Metal/memsize: mem=%d metal=%d", memCalls.Load(), metalCalls.Load())
	}

	// Startup with wired limit already set skips Metal until reset to 0.
	var lazyMetalCalls atomic.Int32
	wiredMB.Store(12288)
	lazyCache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) { return wiredMB.Load(), wiredLimitConfirmed },
		func() uint64 {
			lazyMetalCalls.Add(1)
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)
	_, ws = lazyCache.detect()
	if ws != 12288<<20 || lazyMetalCalls.Load() != 0 {
		t.Fatalf("startup wired=12288 got ws=%d metalCalls=%d, want %d and 0", ws, lazyMetalCalls.Load(), uint64(12288<<20))
	}
	wiredMB.Store(0)
	_, ws = lazyCache.detect()
	if ws != 19_069_665_280 || lazyMetalCalls.Load() != 1 {
		t.Fatalf("reset to 0 got ws=%d metalCalls=%d, want %d and 1", ws, lazyMetalCalls.Load(), uint64(19_069_665_280))
	}
}

func TestDarwinUnifiedMemoryTransientWiredLimitPreservation(t *testing.T) {
	t.Parallel()

	type wiredReading struct {
		mb     uint64
		status darwinWiredLimitStatus
	}

	const expected2048Ceiling uint64 = 1_825_361_100 // floor(2048 MiB * 85 / 100)

	for _, tc := range []struct {
		name    string
		metalWS uint64
	}{
		{name: "metal_available", metalWS: 19_069_665_280},
		{name: "metal_unavailable", metalWS: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
			var mu sync.Mutex
			current := wiredReading{mb: 2048, status: wiredLimitConfirmed}
			setReading := func(mb uint64, status darwinWiredLimitStatus) {
				mu.Lock()
				current = wiredReading{mb: mb, status: status}
				mu.Unlock()
			}
			var metalCalls atomic.Int32

			cache := newDarwinUnifiedMemCache(
				func() uint64 { return 24 << 30 },
				func() (uint64, darwinWiredLimitStatus) {
					mu.Lock()
					r := current
					mu.Unlock()
					return r.mb, r.status
				},
				func() uint64 {
					metalCalls.Add(1)
					return tc.metalWS
				},
				clock.Now,
				30*time.Second,
			)

			// 1. Confirmed 2048 MiB establishes a 1.825 GiB safe ceiling and concurrency 1.
			tot, ws := cache.detect()
			b := ComputeUnifiedMemoryBudget(tot, ws)
			if tot != 24<<30 || ws != 2048<<20 || b.SafeCeiling != expected2048Ceiling || b.MaxSafeConcurrency(0, 2) != 1 {
				t.Fatalf("confirmed 2048 MiB got (tot=%d, ws=%d, ceiling=%d, conc=%d), want (24GiB, 2GiB, %d, 1)",
					tot, ws, b.SafeCeiling, b.MaxSafeConcurrency(0, 2), expected2048Ceiling)
			}
			if metalCalls.Load() != 0 {
				t.Fatalf("confirmed 2048 MiB should skip Metal probe, got %d calls", metalCalls.Load())
			}

			// 2. Transient read error must preserve 2048 MiB and never raise the ceiling or probe Metal.
			setReading(0, wiredLimitTransientError)
			tot, ws = cache.detect()
			b = ComputeUnifiedMemoryBudget(tot, ws)
			if tot != 24<<30 || ws != 2048<<20 || b.SafeCeiling != expected2048Ceiling || b.MaxSafeConcurrency(0, 2) != 1 {
				t.Fatalf("transient error after 2048 MiB got (tot=%d, ws=%d, ceiling=%d, conc=%d), want preserved (24GiB, 2GiB, %d, 1)",
					tot, ws, b.SafeCeiling, b.MaxSafeConcurrency(0, 2), expected2048Ceiling)
			}
			if metalCalls.Load() != 0 {
				t.Fatalf("transient error with preserved override should skip Metal probe, got %d calls", metalCalls.Load())
			}

			// 3. Recovery to 4096 MiB replaces the preserved bound.
			setReading(4096, wiredLimitConfirmed)
			tot, ws = cache.detect()
			if tot != 24<<30 || ws != 4096<<20 {
				t.Fatalf("recovery 4096 MiB got (%d, %d), want (%d, %d)", tot, ws, uint64(24<<30), uint64(4096<<20))
			}

			// 4. Subsequent transient error preserves the updated 4096 MiB bound.
			setReading(0, wiredLimitTransientError)
			tot, ws = cache.detect()
			if tot != 24<<30 || ws != 4096<<20 || metalCalls.Load() != 0 {
				t.Fatalf("transient error after 4096 MiB got (tot=%d, ws=%d, metalCalls=%d), want (%d, %d, 0)",
					tot, ws, metalCalls.Load(), uint64(24<<30), uint64(4096<<20))
			}

			// 5. Confirmed explicit 0 clears the preserved override and falls back to Metal.
			setReading(0, wiredLimitConfirmed)
			tot, ws = cache.detect()
			if tot != 24<<30 || ws != tc.metalWS || metalCalls.Load() != 1 {
				t.Fatalf("confirmed 0 got (tot=%d, ws=%d, metalCalls=%d), want (%d, %d, 1)",
					tot, ws, metalCalls.Load(), uint64(24<<30), tc.metalWS)
			}

			// 6. A transient error after confirmed 0 must NOT resurrect stale 4096 MiB.
			setReading(0, wiredLimitTransientError)
			tot, ws = cache.detect()
			if tot != 24<<30 || ws != tc.metalWS {
				t.Fatalf("transient error after confirmed 0 got (tot=%d, ws=%d), want Metal (%d, %d)",
					tot, ws, uint64(24<<30), tc.metalWS)
			}
		})
	}

	// Unsupported and invalid readings clear any prior preserved override and fall back cleanly.
	for _, clearStatus := range []darwinWiredLimitStatus{wiredLimitUnsupported, wiredLimitInvalid} {
		t.Run("clear_on_"+clearStatus.String(), func(t *testing.T) {
			t.Parallel()
			clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
			var mu sync.Mutex
			current := wiredReading{mb: 2048, status: wiredLimitConfirmed}
			var metalCalls atomic.Int32
			cache := newDarwinUnifiedMemCache(
				func() uint64 { return 24 << 30 },
				func() (uint64, darwinWiredLimitStatus) {
					mu.Lock()
					r := current
					mu.Unlock()
					return r.mb, r.status
				},
				func() uint64 {
					metalCalls.Add(1)
					return 19_069_665_280
				},
				clock.Now,
				30*time.Second,
			)
			if _, ws := cache.detect(); ws != 2048<<20 {
				t.Fatalf("initial confirmed 2048 got ws=%d, want %d", ws, uint64(2048<<20))
			}
			mu.Lock()
			current = wiredReading{mb: 0, status: clearStatus}
			mu.Unlock()
			if _, ws := cache.detect(); ws != 19_069_665_280 || metalCalls.Load() != 1 {
				t.Fatalf("%s got ws=%d metalCalls=%d, want (%d, 1)", clearStatus, ws, metalCalls.Load(), uint64(19_069_665_280))
			}
			// Subsequent transient error after clear stays on Metal rather than resurrecting 2048 MiB.
			mu.Lock()
			current = wiredReading{mb: 0, status: wiredLimitTransientError}
			mu.Unlock()
			if _, ws := cache.detect(); ws != 19_069_665_280 {
				t.Fatalf("transient after %s got ws=%d, want %d", clearStatus, ws, uint64(19_069_665_280))
			}
		})
	}

	// Initial transient error with no prior confirmed override falls through to Metal.
	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var initMetalCalls atomic.Int32
	initErrCache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) { return 0, wiredLimitTransientError },
		func() uint64 {
			initMetalCalls.Add(1)
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)
	if tot, ws := initErrCache.detect(); tot != 24<<30 || ws != 19_069_665_280 || initMetalCalls.Load() != 1 {
		t.Fatalf("initial transient error got (tot=%d, ws=%d, metalCalls=%d), want (%d, %d, 1)",
			tot, ws, initMetalCalls.Load(), uint64(24<<30), uint64(19_069_665_280))
	}
}

func TestDarwinWiredLimitEINTRBoundedRetryAndClassification(t *testing.T) {
	t.Parallel()

	encodeUint32 := func(v uint32) []byte {
		b := make([]byte, 4)
		binary.LittleEndian.PutUint32(b, v)
		return b
	}
	encodeUint64 := func(v uint64) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint64(b, v)
		return b
	}

	// Two EINTRs followed by success on attempt 3 succeeds cleanly.
	var calls atomic.Int32
	mb, status := readDarwinWiredLimitMBWith(func() ([]byte, error) {
		switch calls.Add(1) {
		case 1:
			return nil, unix.EINTR
		case 2:
			return nil, fmt.Errorf("sysctl interrupted: %w", unix.EINTR)
		default:
			return encodeUint32(2048), nil
		}
	})
	if mb != 2048 || status != wiredLimitConfirmed || calls.Load() != 3 {
		t.Fatalf("EINTR x2 then 2048 = (%d, %s, calls=%d), want (2048, confirmed, 3)", mb, status, calls.Load())
	}

	// Persistent EINTR stops at darwinWiredLimitMaxEINTRRetries without looping forever.
	calls.Store(0)
	mb, status = readDarwinWiredLimitMBWith(func() ([]byte, error) {
		calls.Add(1)
		return nil, unix.EINTR
	})
	if mb != 0 || status != wiredLimitTransientError || calls.Load() != darwinWiredLimitMaxEINTRRetries {
		t.Fatalf("persistent EINTR = (%d, %s, calls=%d), want (0, transient_error, %d)",
			mb, status, calls.Load(), darwinWiredLimitMaxEINTRRetries)
	}

	// Non-EINTR transient errors fail immediately in 1 attempt.
	for _, errVal := range []error{unix.ENOMEM, unix.EIO, errors.New("unexpected kernel error")} {
		calls.Store(0)
		mb, status = readDarwinWiredLimitMBWith(func() ([]byte, error) {
			calls.Add(1)
			return nil, errVal
		})
		if mb != 0 || status != wiredLimitTransientError || calls.Load() != 1 {
			t.Fatalf("transient %v = (%d, %s, calls=%d), want (0, transient_error, 1)", errVal, mb, status, calls.Load())
		}
	}

	// Terminal errors classify as wiredLimitUnsupported immediately without retrying.
	for _, errVal := range []error{unix.ENOENT, unix.EPERM, unix.EACCES, fmt.Errorf("wrapped: %w", unix.ENOENT)} {
		calls.Store(0)
		mb, status = readDarwinWiredLimitMBWith(func() ([]byte, error) {
			calls.Add(1)
			return nil, errVal
		})
		if mb != 0 || status != wiredLimitUnsupported || calls.Load() != 1 {
			t.Fatalf("terminal %v = (%d, %s, calls=%d), want (0, unsupported, 1)", errVal, mb, status, calls.Load())
		}
	}

	// Invalid widths and overflowing 8-byte MiB values classify as wiredLimitInvalid.
	for i, raw := range [][]byte{
		{},
		{1, 2, 3},
		encodeUint64(math.MaxUint64>>20 + 1),
		encodeUint64(math.MaxUint64),
	} {
		mb, status = readDarwinWiredLimitMBWith(func() ([]byte, error) { return raw, nil })
		if mb != 0 || status != wiredLimitInvalid {
			t.Fatalf("invalid case %d (%x) = (%d, %s), want (0, invalid)", i, raw, mb, status)
		}
	}

	// Nil reader reports unsupported cleanly.
	if mb, status = readDarwinWiredLimitMBWith(nil); mb != 0 || status != wiredLimitUnsupported {
		t.Fatalf("nil reader = (%d, %s), want (0, unsupported)", mb, status)
	}
}

func TestDarwinWiredLimitDecodersAndOverflowGuards(t *testing.T) {
	t.Parallel()

	encodeUint32 := func(v uint32) []byte {
		b := make([]byte, 4)
		binary.LittleEndian.PutUint32(b, v)
		return b
	}
	encodeUint64 := func(v uint64) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint64(b, v)
		return b
	}

	// Invalid byte lengths must be rejected.
	invalidLenPayloads := [][]byte{
		nil,
		{},
		{1},
		{1, 2},
		{1, 2, 3},
		{1, 2, 3, 4, 5},
		{1, 2, 3, 4, 5, 6, 7},
		{1, 2, 3, 4, 5, 6, 7, 8, 9},
		make([]byte, 16),
	}
	for i, raw := range invalidLenPayloads {
		if got, ok := decodeDarwinWiredLimitMB(raw); ok || got != 0 {
			t.Errorf("case %d: decodeDarwinWiredLimitMB(%x) = (%d, %v), want (0, false)", i, raw, got, ok)
		}
	}

	// Darwin 4-byte unsigned IU ABI accepts the full uint32 domain [0, MaxUint32].
	for _, tc := range []uint32{0, 1, 12288, 0x80000000, math.MaxUint32} {
		raw := encodeUint32(tc)
		if got, ok := decodeDarwinWiredLimitMB(raw); !ok || got != uint64(tc) {
			t.Errorf("decodeDarwinWiredLimitMB(uint32(%#x)) = (%d, %v), want (%d, true)", tc, got, ok, uint64(tc))
		}
		mb, status := readDarwinWiredLimitMBWith(func() ([]byte, error) { return raw, nil })
		if status != wiredLimitConfirmed || mb != uint64(tc) {
			t.Errorf("readDarwinWiredLimitMBWith(uint32(%#x)) = (%d, %s), want (%d, confirmed)", tc, mb, status, uint64(tc))
		}
	}

	// Even max 4-byte IU value converts without shift overflow and preserves 24 GiB ceiling.
	maxIUBytes, ok := wiredLimitMBToBytes(math.MaxUint32)
	if !ok || maxIUBytes != uint64(math.MaxUint32)<<20 {
		t.Fatalf("wiredLimitMBToBytes(MaxUint32) = (%d, %v), want (%d, true)", maxIUBytes, ok, uint64(math.MaxUint32)<<20)
	}
	if b := ComputeUnifiedMemoryBudget(24<<30, maxIUBytes); b.SafeCeiling != UnifiedMemory24GiBSafeCeilingBytes {
		t.Fatalf("ComputeUnifiedMemoryBudget(24GiB, MaxUint32<<20).SafeCeiling = %d, want %d", b.SafeCeiling, UnifiedMemory24GiBSafeCeilingBytes)
	}

	// Defensive 8-byte unsigned payloads decode cleanly; wiredLimitMBToBytes enforces <= MaxUint64>>20.
	maxSafeMB := uint64(math.MaxUint64 >> 20)
	if got, ok := decodeDarwinWiredLimitMB(encodeUint64(maxSafeMB)); !ok || got != maxSafeMB {
		t.Errorf("decodeDarwinWiredLimitMB(MaxUint64>>20) = (%d, %v), want (%d, true)", got, ok, maxSafeMB)
	}
	if got, ok := decodeDarwinWiredLimitMB(encodeUint64(maxSafeMB + 1)); !ok || got != maxSafeMB+1 {
		t.Errorf("decodeDarwinWiredLimitMB(MaxUint64>>20+1) = (%d, %v), want (%d, true)", got, ok, maxSafeMB+1)
	}

	// wiredLimitMBToBytes guards zero and uint64 << 20 overflow while allowing exact max.
	if got, ok := wiredLimitMBToBytes(0); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(0) = (%d, %v), want (0, false)", got, ok)
	}
	if got, ok := wiredLimitMBToBytes(maxSafeMB + 1); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64>>20+1) = (%d, %v), want (0, false)", got, ok)
	}
	if got, ok := wiredLimitMBToBytes(math.MaxUint64); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64) = (%d, %v), want (0, false)", got, ok)
	}
	if got, ok := wiredLimitMBToBytes(maxSafeMB); !ok || got != maxSafeMB<<20 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64>>20) = (%d, %v), want (%d, true)", got, ok, maxSafeMB<<20)
	}

	// Overflowing 8-byte or invalid-length raw wired limits fall back cleanly to Metal without poisoning.
	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var currentRaw atomic.Value
	currentRaw.Store(encodeUint64(maxSafeMB + 1))
	var metalCalls atomic.Int32

	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) {
			raw := currentRaw.Load().([]byte)
			return readDarwinWiredLimitMBWith(func() ([]byte, error) { return raw, nil })
		},
		func() uint64 {
			metalCalls.Add(1)
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)

	for _, tc := range []struct {
		name string
		raw  []byte
	}{
		{"overflow_1shl44", encodeUint64(maxSafeMB + 1)},
		{"overflow_max_u64", encodeUint64(math.MaxUint64)},
		{"bogus_len_3", []byte{1, 2, 3}},
		{"bogus_len_0", []byte{}},
	} {
		currentRaw.Store(tc.raw)
		total, ws := cache.detect()
		if total != 24<<30 || ws != 19_069_665_280 {
			t.Fatalf("%s: detect() = (%d, %d), want Metal fallback (%d, %d)", tc.name, total, ws, uint64(24<<30), uint64(19_069_665_280))
		}
	}
	if metalCalls.Load() != 1 {
		t.Fatalf("Metal fallback should remain positively cached across invalid wired limits: metalCalls=%d, want 1", metalCalls.Load())
	}
}

func TestDarwinMemsizeSysctlAndFallback(t *testing.T) {
	t.Parallel()

	// Zero-fork sysctl success never invokes subprocess fallback.
	var fallbackCalls atomic.Int32
	got := readDarwinMemsizeWith(
		func() (uint64, error) { return 24 << 30, nil },
		func() (string, bool) {
			fallbackCalls.Add(1)
			return "25769803776\n", true
		},
	)
	if got != 24<<30 || fallbackCalls.Load() != 0 {
		t.Fatalf("sysctl success got=(%d, fallback=%d), want (%d, 0)", got, fallbackCalls.Load(), uint64(24<<30))
	}

	// Terminal kernel errors (ENOENT/EPERM/EACCES) must not spawn /usr/sbin/sysctl.
	for _, termErr := range []error{unix.ENOENT, unix.EPERM, unix.EACCES} {
		fallbackCalls.Store(0)
		got = readDarwinMemsizeWith(
			func() (uint64, error) { return 0, termErr },
			func() (string, bool) {
				fallbackCalls.Add(1)
				return "25769803776\n", true
			},
		)
		if got != 0 || fallbackCalls.Load() != 0 {
			t.Fatalf("terminal err %v got=(%d, fallback=%d), want (0, 0)", termErr, got, fallbackCalls.Load())
		}
	}

	// Unexpected transient error falls back to /usr/sbin/sysctl output.
	fallbackCalls.Store(0)
	got = readDarwinMemsizeWith(
		func() (uint64, error) { return 0, errors.New("transient sysctl failure") },
		func() (string, bool) {
			fallbackCalls.Add(1)
			return "25769803776\n", true
		},
	)
	if got != 24<<30 || fallbackCalls.Load() != 1 {
		t.Fatalf("transient fallback got=(%d, fallback=%d), want (%d, 1)", got, fallbackCalls.Load(), uint64(24<<30))
	}

	// decodeDarwinSysctlMemsize rejects zero, negative int64, and bad lengths.
	neg64 := make([]byte, 8)
	binary.LittleEndian.PutUint64(neg64, math.MaxUint64)
	if v, ok := decodeDarwinSysctlMemsize(neg64); ok || v != 0 {
		t.Fatalf("decodeDarwinSysctlMemsize(MaxUint64) = (%d, %v), want (0, false)", v, ok)
	}
	zero8 := make([]byte, 8)
	if v, ok := decodeDarwinSysctlMemsize(zero8); ok || v != 0 {
		t.Fatalf("decodeDarwinSysctlMemsize(zero8) = (%d, %v), want (0, false)", v, ok)
	}
	ram3G := make([]byte, 4)
	binary.LittleEndian.PutUint32(ram3G, 3<<30)
	if v, ok := decodeDarwinSysctlMemsize(ram3G); !ok || v != 3<<30 {
		t.Fatalf("decodeDarwinSysctlMemsize(3GiB 4-byte) = (%d, %v), want (%d, true)", v, ok, uint64(3<<30))
	}
}

func TestDarwinUnifiedMemorySingleFlightAndWiredLimitNonBlocking(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	const workers = 16

	probeEntered := make(chan struct{})
	releaseProbe := make(chan struct{})
	wiredReadSeen := make(chan struct{}, workers+8)

	var wiredMB atomic.Uint64
	var wiredStatus atomic.Uint32
	wiredStatus.Store(uint32(wiredLimitConfirmed))
	var memCalls atomic.Int32
	var metalCalls atomic.Int32

	cache := newDarwinUnifiedMemCache(
		func() uint64 {
			memCalls.Add(1)
			return 24 << 30
		},
		func() (uint64, darwinWiredLimitStatus) {
			mb := wiredMB.Load()
			st := darwinWiredLimitStatus(wiredStatus.Load())
			wiredReadSeen <- struct{}{}
			return mb, st
		},
		func() uint64 {
			if metalCalls.Add(1) == 1 {
				close(probeEntered)
			}
			<-releaseProbe
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)

	type result struct {
		total uint64
		metal uint64
	}
	results := make([]result, workers)
	var wg sync.WaitGroup

	// Start worker 0 first so it deterministically owns the in-flight Metal probe.
	wg.Add(1)
	go func() {
		defer wg.Done()
		total, ws := cache.detect()
		results[0] = result{total: total, metal: ws}
	}()
	<-probeEntered
	<-wiredReadSeen

	// Launch remaining 15 concurrent callers while Metal probe is blocked.
	for i := 1; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			total, ws := cache.detect()
			results[idx] = result{total: total, metal: ws}
		}(i)
	}
	for i := 1; i < workers; i++ {
		<-wiredReadSeen
	}
	for range 64 {
		runtime.Gosched()
	}

	// While Metal probe is still blocked, a caller seeing iogpu.wired_limit_mb > 0
	// must complete immediately without waiting on the Metal single-flight.
	wiredMB.Store(12288)
	bypassDone := make(chan result, 1)
	go func() {
		total, ws := cache.detect()
		bypassDone <- result{total: total, metal: ws}
	}()
	select {
	case got := <-bypassDone:
		if got.total != 24<<30 || got.metal != 12288<<20 {
			t.Fatalf("wired-limit bypass detect() = %+v, want (%d, %d)", got, uint64(24<<30), uint64(12288<<20))
		}
	case <-time.After(2 * time.Second):
		close(releaseProbe)
		t.Fatal("wired-limit caller blocked on slow in-flight Metal probe")
	}
	<-wiredReadSeen

	// A subsequent transient wired-limit error while Metal is STILL blocked must also
	// return the preserved 12288 MiB override immediately without blocking on Metal.
	wiredMB.Store(0)
	wiredStatus.Store(uint32(wiredLimitTransientError))
	preservedDone := make(chan result, 1)
	go func() {
		total, ws := cache.detect()
		preservedDone <- result{total: total, metal: ws}
	}()
	select {
	case got := <-preservedDone:
		if got.total != 24<<30 || got.metal != 12288<<20 {
			t.Fatalf("transient-error preserved bypass detect() = %+v, want (%d, %d)", got, uint64(24<<30), uint64(12288<<20))
		}
	case <-time.After(2 * time.Second):
		close(releaseProbe)
		t.Fatal("transient wired-limit caller blocked on slow in-flight Metal probe despite preserved override")
	}
	<-wiredReadSeen

	// Release the single-flight Metal probe; all 16 workers must receive the probed value.
	wiredStatus.Store(uint32(wiredLimitConfirmed))
	close(releaseProbe)
	wg.Wait()

	if metalCalls.Load() != 1 {
		t.Fatalf("single-flight metalCalls = %d, want 1", metalCalls.Load())
	}
	if memCalls.Load() != 1 {
		t.Fatalf("single-flight memCalls = %d, want 1", memCalls.Load())
	}
	for i, res := range results {
		if res.total != 24<<30 || res.metal != 19_069_665_280 {
			t.Fatalf("worker %d result = %+v, want (%d, %d)", i, res, uint64(24<<30), uint64(19_069_665_280))
		}
	}
}

func TestDarwinUnifiedMemoryConcurrentWiredUpdatesAndTransientErrors(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var seq atomic.Uint64
	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) {
			switch seq.Add(1) % 4 {
			case 0:
				return 2048, wiredLimitConfirmed
			case 1:
				return 0, wiredLimitTransientError
			case 2:
				return 4096, wiredLimitConfirmed
			default:
				return 0, wiredLimitConfirmed
			}
		},
		func() uint64 { return 19_069_665_280 },
		clock.Now,
		30*time.Second,
	)

	const (
		goroutines = 12
		iterations = 100
	)
	var wg sync.WaitGroup
	wg.Add(goroutines)
	for range goroutines {
		go func() {
			defer wg.Done()
			for range iterations {
				tot, ws := cache.detect()
				if tot != 24<<30 {
					t.Errorf("concurrent detect() total = %d, want %d", tot, uint64(24<<30))
					return
				}
				switch ws {
				case 2048 << 20, 4096 << 20, 19_069_665_280:
				default:
					t.Errorf("concurrent detect() workingSet = %d, unexpected value", ws)
					return
				}
			}
		}()
	}
	wg.Wait()
}

func TestDarwinUnifiedMemoryProbePanicDoesNotDeadlock(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	probeEntered := make(chan struct{})
	releasePanic := make(chan struct{})
	waiterPassedWired := make(chan struct{}, 2)

	var metalCalls atomic.Int32
	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) {
			waiterPassedWired <- struct{}{}
			return 0, wiredLimitConfirmed
		},
		func() uint64 {
			if metalCalls.Add(1) == 1 {
				close(probeEntered)
				<-releasePanic
				panic("simulated metal probe panic")
			}
			return 19_069_665_280
		},
		clock.Now,
		30*time.Second,
	)

	panicked := make(chan any, 1)
	go func() {
		defer func() {
			panicked <- recover()
		}()
		_, _ = cache.detect()
	}()
	<-probeEntered
	<-waiterPassedWired

	waiterDone := make(chan uint64, 1)
	go func() {
		_, ws := cache.detect()
		waiterDone <- ws
	}()
	<-waiterPassedWired
	for range 64 {
		runtime.Gosched()
	}

	close(releasePanic)
	if r := <-panicked; r == nil {
		t.Fatal("expected first Metal probe to panic")
	}

	select {
	case ws := <-waiterDone:
		if ws != 0 && ws != 19_069_665_280 {
			t.Fatalf("waiter after panicked probe got ws=%d, want 0 or recovered value", ws)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter deadlocked after Metal probe panic")
	}

	// Subsequent call must recover cleanly and cache the real value.
	total, ws := cache.detect()
	if total != 24<<30 || ws != 19_069_665_280 {
		t.Fatalf("post-panic recovery detect() = (%d, %d), want (%d, %d)", total, ws, uint64(24<<30), uint64(19_069_665_280))
	}
	if metalCalls.Load() != 2 {
		t.Fatalf("post-panic metalCalls = %d, want 2", metalCalls.Load())
	}

	// Panic inside readWiredLimitMB must unlock wiredMu via defer and keep the prior cap intact.
	var wiredStep atomic.Int32
	wiredPanicCache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) {
			switch wiredStep.Add(1) {
			case 1:
				return 2048, wiredLimitConfirmed
			case 2:
				panic("simulated wired limit reader panic")
			default:
				return 0, wiredLimitTransientError
			}
		},
		func() uint64 { return 19_069_665_280 },
		clock.Now,
		30*time.Second,
	)
	if _, got := wiredPanicCache.detect(); got != 2048<<20 {
		t.Fatalf("initial wired limit = %d, want %d", got, uint64(2048<<20))
	}
	wiredPanicked := make(chan any, 1)
	go func() {
		defer func() { wiredPanicked <- recover() }()
		_, _ = wiredPanicCache.detect()
	}()
	if r := <-wiredPanicked; r == nil {
		t.Fatal("expected wired limit reader to panic on step 2")
	}
	if _, got := wiredPanicCache.detect(); got != 2048<<20 {
		t.Fatalf("post-wired-panic transient detect() = %d, want preserved %d", got, uint64(2048<<20))
	}
}

func TestDarwinUnifiedMemoryClockRewindAllowsRetry(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	var currentMu sync.Mutex
	current := base
	nowFn := func() time.Time {
		currentMu.Lock()
		defer currentMu.Unlock()
		return current
	}
	setNow := func(ts time.Time) {
		currentMu.Lock()
		current = ts
		currentMu.Unlock()
	}

	var metalCalls atomic.Int32
	var succeedOnCall atomic.Int32
	succeedOnCall.Store(3)

	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, darwinWiredLimitStatus) { return 0, wiredLimitConfirmed },
		func() uint64 {
			if metalCalls.Add(1) >= succeedOnCall.Load() {
				return 19_069_665_280
			}
			return 0
		},
		nowFn,
		30*time.Second,
	)

	// Call 1 fails at base.
	if _, ws := cache.detect(); ws != 0 || metalCalls.Load() != 1 {
		t.Fatalf("call 1 got ws=%d calls=%d, want (0, 1)", ws, metalCalls.Load())
	}
	// Within cooldown at base+10s: must not retry.
	setNow(base.Add(10 * time.Second))
	if _, ws := cache.detect(); ws != 0 || metalCalls.Load() != 1 {
		t.Fatalf("within cooldown got ws=%d calls=%d, want (0, 1)", ws, metalCalls.Load())
	}

	// Clock jumps backward before lastFail (base-5s): must allow immediate retry.
	setNow(base.Add(-5 * time.Second))
	if _, ws := cache.detect(); ws != 0 || metalCalls.Load() != 2 {
		t.Fatalf("after clock rewind got ws=%d calls=%d, want (0, 2)", ws, metalCalls.Load())
	}

	// Cooldown re-arms relative to rewound timestamp (base-5s -> base+25s).
	setNow(base.Add(10 * time.Second))
	if _, ws := cache.detect(); ws != 0 || metalCalls.Load() != 2 {
		t.Fatalf("within rewound cooldown got ws=%d calls=%d, want (0, 2)", ws, metalCalls.Load())
	}

	// Past rewound cooldown (base+25s): retries and succeeds.
	setNow(base.Add(25 * time.Second))
	if _, ws := cache.detect(); ws != 19_069_665_280 || metalCalls.Load() != 3 {
		t.Fatalf("after rewound cooldown got ws=%d calls=%d, want (%d, 3)", ws, metalCalls.Load(), uint64(19_069_665_280))
	}
}

func TestDarwinCPUBrandCacheRecoverySingleFlightAndPanicSafety(t *testing.T) {
	t.Parallel()

	// 1. Positive sysctl result trims NUL/whitespace, skips fallback, and caches positively.
	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var sysctlCalls atomic.Int32
	var fallbackCalls atomic.Int32
	fastCache := newDarwinCPUBrandCache(
		func() (string, error) {
			sysctlCalls.Add(1)
			return "  Apple M6\x00\n", nil
		},
		func() string {
			fallbackCalls.Add(1)
			return "Apple M6"
		},
		clock.Now,
		30*time.Second,
	)
	if got := fastCache.detect(); got != "Apple M6" {
		t.Fatalf("fastCache.detect() = %q, want Apple M6", got)
	}
	if got := fastCache.detect(); got != "Apple M6" {
		t.Fatalf("repeat fastCache.detect() = %q, want Apple M6", got)
	}
	if sysctlCalls.Load() != 1 || fallbackCalls.Load() != 0 {
		t.Fatalf("fastCache counts = (sysctl=%d, fallback=%d), want (1, 0)", sysctlCalls.Load(), fallbackCalls.Load())
	}

	// 2. Terminal sysctl errors skip fallback without wasting forks.
	for _, termErr := range []error{unix.ENOENT, unix.EPERM, unix.EACCES} {
		var fb atomic.Int32
		termCache := newDarwinCPUBrandCache(
			func() (string, error) { return "", termErr },
			func() string {
				fb.Add(1)
				return "Apple M6"
			},
			clock.Now,
			30*time.Second,
		)
		if got := termCache.detect(); got != "" || fb.Load() != 0 {
			t.Fatalf("terminal err %v got=(%q, fallback=%d), want (\"\", 0)", termErr, got, fb.Load())
		}
	}

	// 3. Transient failure retries after cooldown and caches positively on recovery.
	var retrySysctlCalls atomic.Int32
	var retryFallbackCalls atomic.Int32
	var recoverNow atomic.Bool
	retryCache := newDarwinCPUBrandCache(
		func() (string, error) {
			retrySysctlCalls.Add(1)
			return "", errors.New("transient sysctl error")
		},
		func() string {
			retryFallbackCalls.Add(1)
			if !recoverNow.Load() {
				return ""
			}
			return "Apple M6\n"
		},
		clock.Now,
		30*time.Second,
	)
	if got := retryCache.detect(); got != "" {
		t.Fatalf("initial retryCache.detect() = %q, want empty", got)
	}
	recoverNow.Store(true)
	clock.Advance(20 * time.Second)
	if got := retryCache.detect(); got != "" {
		t.Fatalf("within-cooldown retryCache.detect() = %q, want empty", got)
	}
	if retryFallbackCalls.Load() != 1 {
		t.Fatalf("within-cooldown fallbackCalls = %d, want 1", retryFallbackCalls.Load())
	}
	clock.Advance(10 * time.Second)
	if got := retryCache.detect(); got != "Apple M6" {
		t.Fatalf("post-cooldown retryCache.detect() = %q, want Apple M6", got)
	}
	if got := retryCache.detect(); got != "Apple M6" {
		t.Fatalf("cached retryCache.detect() = %q, want Apple M6", got)
	}
	if retrySysctlCalls.Load() != 2 || retryFallbackCalls.Load() != 2 {
		t.Fatalf("retryCache counts = (sysctl=%d, fallback=%d), want (2, 2)", retrySysctlCalls.Load(), retryFallbackCalls.Load())
	}

	// 4. Single-flight deduplicates concurrent callers under -race.
	const workers = 16
	entered := make(chan struct{})
	release := make(chan struct{})
	var sfCalls atomic.Int32
	sfCache := newDarwinCPUBrandCache(
		func() (string, error) {
			if sfCalls.Add(1) == 1 {
				close(entered)
			}
			<-release
			return "Apple M6\x00", nil
		},
		nil,
		clock.Now,
		30*time.Second,
	)
	brands := make([]string, workers)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		brands[0] = sfCache.detect()
	}()
	<-entered
	for i := 1; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			brands[idx] = sfCache.detect()
		}(i)
	}
	for range 64 {
		runtime.Gosched()
	}
	close(release)
	wg.Wait()
	if sfCalls.Load() != 1 {
		t.Fatalf("brand single-flight calls = %d, want 1", sfCalls.Load())
	}
	for i, b := range brands {
		if b != "Apple M6" {
			t.Fatalf("worker %d brand = %q, want Apple M6", i, b)
		}
	}

	// 5. Panic inside brand probe does not deadlock waiters and allows recovery.
	panicEntered := make(chan struct{})
	releasePanic := make(chan struct{})
	var panicCalls atomic.Int32
	panicCache := newDarwinCPUBrandCache(
		func() (string, error) {
			if panicCalls.Add(1) == 1 {
				close(panicEntered)
				<-releasePanic
				panic("simulated brand probe panic")
			}
			return "Apple M6", nil
		},
		nil,
		clock.Now,
		30*time.Second,
	)
	panicked := make(chan any, 1)
	go func() {
		defer func() {
			panicked <- recover()
		}()
		_ = panicCache.detect()
	}()
	<-panicEntered
	waiterDone := make(chan string, 1)
	go func() {
		waiterDone <- panicCache.detect()
	}()
	for range 64 {
		runtime.Gosched()
	}
	close(releasePanic)
	if r := <-panicked; r == nil {
		t.Fatal("expected first brand probe to panic")
	}
	select {
	case got := <-waiterDone:
		if got != "" && got != "Apple M6" {
			t.Fatalf("waiter after panicked brand probe got %q, want empty or Apple M6", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter deadlocked after brand probe panic")
	}
	if got := panicCache.detect(); got != "Apple M6" {
		t.Fatalf("post-panic brand recovery = %q, want Apple M6", got)
	}
	if panicCalls.Load() != 2 {
		t.Fatalf("post-panic brand calls = %d, want 2", panicCalls.Load())
	}
}

func TestDarwinUnifiedMemoryWiredLimitSerializedOrdering(t *testing.T) {
	t.Parallel()

	const expected2048Ceiling uint64 = 1_825_361_100 // floor(2048 MiB * 85 / 100)

	for _, change := range [][2]uint32{{12288, 2048}, {0, 2048}, {2048, 0}} {
		for _, metal := range []uint64{0, 19_069_665_280} {
			name := fmt.Sprintf("old%d_new%d_metal%d", change[0], change[1], metal)
			t.Run(name, func(t *testing.T) {
				t.Parallel()

				var live atomic.Uint32
				live.Store(change[0])
				var readCalls atomic.Int32
				var failEIO atomic.Bool

				captured := make(chan struct{})
				releaseA := make(chan struct{})

				reader := func() (uint64, darwinWiredLimitStatus) {
					n := readCalls.Add(1)
					return readDarwinWiredLimitMBWith(func() ([]byte, error) {
						if failEIO.Load() {
							return nil, unix.EIO
						}
						raw := binary.LittleEndian.AppendUint32(nil, live.Load())
						if n == 1 {
							close(captured)
							<-releaseA
						}
						return raw, nil
					})
				}

				c := newDarwinUnifiedMemCache(
					func() uint64 { return 24 << 30 },
					reader,
					func() uint64 { return metal },
					nil,
					30*time.Second,
				)

				aDone := make(chan uint64, 1)
				go func() {
					_, ws := c.detect()
					aDone <- ws
				}()
				<-captured

				// Update the live source value to change[1] while A is paused inside the read,
				// then start B asynchronously so a serialized implementation blocks B on wiredMu
				// rather than allowing B to publish ahead of A.
				live.Store(change[1])
				bStarted := make(chan struct{})
				bDone := make(chan uint64, 1)
				go func() {
					close(bStarted)
					_, ws := c.detect()
					bDone <- ws
				}()
				<-bStarted
				for range 64 {
					runtime.Gosched()
				}
				if gotCalls := readCalls.Load(); gotCalls != 1 {
					t.Errorf("concurrent reader B entered readWiredLimitMB while A was still in progress: readCalls=%d, want 1", gotCalls)
				}

				close(releaseA)
				<-aDone
				bWS := <-bDone

				want := uint64(change[1]) << 20
				if want == 0 {
					want = metal
				}
				if bWS != want {
					t.Fatalf("B workingSet = %d, want %d", bWS, want)
				}

				// Call C hits a transient EIO after both A and B finished; it must reflect
				// B's newer confirmed limit, never A's older sample.
				failEIO.Store(true)
				ram, cWS := c.detect()
				failEIO.Store(false)
				_, dWS := c.detect()

				if dWS != want {
					t.Fatalf("control read D workingSet = %d, want %d", dWS, want)
				}
				if cWS != want {
					b := ComputeUnifiedMemoryBudget(ram, cWS)
					t.Fatalf("stale override on EIO: got=%d want=%d (SafeCeiling=%d MaxSafeConcurrency(0,2)=%d)",
						cWS, want, b.SafeCeiling, b.MaxSafeConcurrency(0, 2))
				}
				if change[1] == 2048 {
					b := ComputeUnifiedMemoryBudget(ram, cWS)
					if b.SafeCeiling != expected2048Ceiling || b.MaxSafeConcurrency(0, 2) != 1 {
						t.Fatalf("2048 MiB budget after EIO = (SafeCeiling=%d, conc=%d), want (%d, 1)",
							b.SafeCeiling, b.MaxSafeConcurrency(0, 2), expected2048Ceiling)
					}
				}
			})
		}
	}
}

func TestDarwinUnifiedMemoryBlockedMetalWiredOrderSynctest(t *testing.T) {
	t.Parallel()

	synctest.Test(t, func(t *testing.T) {
		var live atomic.Uint32
		live.Store(0)
		var readCalls atomic.Int32
		var failENOMEM atomic.Bool
		var metalCalls atomic.Int32

		metalEntered := make(chan struct{})
		releaseMetal := make(chan struct{})
		aCaptured := make(chan struct{})
		releaseA := make(chan struct{})

		reader := func() (uint64, darwinWiredLimitStatus) {
			n := readCalls.Add(1)
			return readDarwinWiredLimitMBWith(func() ([]byte, error) {
				if failENOMEM.Load() {
					return nil, unix.ENOMEM
				}
				raw := binary.LittleEndian.AppendUint32(nil, live.Load())
				if n == 2 {
					close(aCaptured)
					<-releaseA
				}
				return raw, nil
			})
		}

		c := newDarwinUnifiedMemCache(
			func() uint64 { return 24 << 30 },
			reader,
			func() uint64 {
				if metalCalls.Add(1) == 1 {
					close(metalEntered)
				}
				<-releaseMetal
				return 19_069_665_280
			},
			time.Now,
			30*time.Second,
		)

		// 1. Hold one Metal probe open on releaseMetal.
		mDone := make(chan uint64, 1)
		go func() {
			_, ws := c.detect()
			mDone <- ws
		}()
		<-metalEntered

		// 2. Start A capturing 0 while Metal is blocked; update live to 2048 and start B.
		aDone := make(chan uint64, 1)
		go func() {
			_, ws := c.detect()
			aDone <- ws
		}()
		<-aCaptured

		live.Store(2048)
		bStarted := make(chan struct{})
		bDone := make(chan uint64, 1)
		go func() {
			close(bStarted)
			_, ws := c.detect()
			bDone <- ws
		}()
		<-bStarted
		for range 64 {
			runtime.Gosched()
		}
		if gotCalls := readCalls.Load(); gotCalls != 2 {
			t.Errorf("concurrent reader B entered readWiredLimitMB while A held wired read: readCalls=%d, want 2", gotCalls)
		}

		// Release A: A clears lastWiredBytes=0, unlocks wiredMu, and blocks in metal.get();
		// B then acquires wiredMu, confirms 2048 MiB, and returns immediately without waiting on Metal.
		close(releaseA)
		bWS := <-bDone
		if bWS != 2048<<20 {
			close(releaseMetal)
			<-mDone
			<-aDone
			t.Fatalf("B workingSet while Metal blocked = %d, want %d", bWS, uint64(2048<<20))
		}

		// Wait until M (on releaseMetal) and A (on metal single-flight done) are durably blocked.
		synctest.Wait()

		// 3. ENOMEM must preserve 2048 MiB and return immediately without blocking on Metal.
		failENOMEM.Store(true)
		_, cWS := c.detect()
		failENOMEM.Store(false)
		if cWS != 2048<<20 {
			close(releaseMetal)
			<-mDone
			<-aDone
			t.Fatalf("ENOMEM workingSet while Metal blocked = %d, want %d", cWS, uint64(2048<<20))
		}

		// Release Metal probe and verify both M and A receive the probed value with exactly 1 Metal call.
		close(releaseMetal)
		if mWS := <-mDone; mWS != 19_069_665_280 {
			t.Fatalf("M workingSet = %d, want 19069665280", mWS)
		}
		if aWS := <-aDone; aWS != 19_069_665_280 {
			t.Fatalf("A workingSet = %d, want 19069665280", aWS)
		}
		if got := metalCalls.Load(); got != 1 {
			t.Fatalf("metalCalls = %d, want 1", got)
		}
	})
}

func TestDarwinUnifiedMemoryWiredLimitSchedulingStress(t *testing.T) {
	t.Parallel()

	const (
		rounds  = 200
		readers = 16
	)
	for round := range rounds {
		var sampleSeq atomic.Int32
		var failEIO atomic.Bool

		reader := func() (uint64, darwinWiredLimitStatus) {
			return readDarwinWiredLimitMBWith(func() ([]byte, error) {
				if failEIO.Load() {
					return nil, unix.EIO
				}
				if sampleSeq.Add(1) < readers {
					return binary.LittleEndian.AppendUint32(nil, 12288), nil
				}
				return binary.LittleEndian.AppendUint32(nil, 2048), nil
			})
		}

		c := newDarwinUnifiedMemCache(
			func() uint64 { return 24 << 30 },
			reader,
			func() uint64 { return 19_069_665_280 },
			nil,
			30*time.Second,
		)

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(readers)
		for range readers {
			go func() {
				defer wg.Done()
				<-start
				_, _ = c.detect()
			}()
		}
		close(start)
		wg.Wait()

		failEIO.Store(true)
		_, got := c.detect()
		if got != 2048<<20 {
			t.Fatalf("round %d: EIO after concurrent 12288->2048 readers got %d, want %d", round, got, uint64(2048<<20))
		}
	}
}
