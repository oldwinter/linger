//go:build darwin

package localmodels

import (
	"encoding/binary"
	"errors"
	"math"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestDarwinUnifiedMemoryRealHostSmoke(t *testing.T) {
	t.Parallel()

	rawTotal, err := readDarwinSysctlUint64("hw.memsize")
	if err != nil || rawTotal == 0 {
		t.Fatalf("readDarwinSysctlUint64(hw.memsize) = (%d, %v), want positive value", rawTotal, err)
	}

	total1, metal1 := DetectHostUnifiedMemory()
	if total1 == 0 {
		t.Fatalf("DetectHostUnifiedMemory() totalBytes = 0, want > 0")
	}
	if total1 != rawTotal {
		t.Fatalf("DetectHostUnifiedMemory() totalBytes = %d, want hw.memsize %d", total1, rawTotal)
	}
	if _, wiredErr := unix.SysctlRaw("iogpu.wired_limit_mb"); wiredErr == nil && metal1 == 0 {
		t.Fatalf("DetectHostUnifiedMemory() metalWorkingSetBytes = 0 on host with iogpu.wired_limit_mb, want > 0")
	}
	t.Logf("darwin host unified memory: total=%d metal=%d", total1, metal1)

	total2, metal2 := DetectHostUnifiedMemory()
	if total2 != total1 || metal2 != metal1 {
		t.Fatalf("repeat DetectHostUnifiedMemory() = (%d, %d), want (%d, %d)", total2, metal2, total1, metal1)
	}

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
		func() (uint64, bool) { return 0, true },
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
		func() (uint64, bool) { return wiredMB.Load(), true },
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
		func() (uint64, bool) { return wiredMB.Load(), true },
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

func TestDarwinWiredLimitDecodersAndOverflowGuards(t *testing.T) {
	t.Parallel()

	encodeInt32 := func(v int32) []byte {
		b := make([]byte, 4)
		binary.LittleEndian.PutUint32(b, uint32(v))
		return b
	}
	encodeInt64 := func(v int64) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint64(b, uint64(v))
		return b
	}
	encodeUint64 := func(v uint64) []byte {
		b := make([]byte, 8)
		binary.LittleEndian.PutUint64(b, v)
		return b
	}

	// Negative 32-bit and 64-bit signed values and bogus byte lengths must be rejected.
	invalidPayloads := [][]byte{
		encodeInt32(-1),
		encodeInt32(math.MinInt32),
		encodeInt64(-1),
		encodeInt64(-100),
		encodeInt64(math.MinInt64),
		{},
		{1},
		{1, 2},
		{1, 2, 3},
		{1, 2, 3, 4, 5},
		{1, 2, 3, 4, 5, 6, 7},
		{1, 2, 3, 4, 5, 6, 7, 8, 9},
		make([]byte, 16),
	}
	for i, raw := range invalidPayloads {
		if got, ok := decodeDarwinSysctlNonNegativeInt(raw); ok || got != 0 {
			t.Errorf("case %d: decodeDarwinSysctlNonNegativeInt(%x) = (%d, %v), want (0, false)", i, raw, got, ok)
		}
	}

	// Valid non-negative 4-byte and 8-byte payloads decode cleanly.
	if got, ok := decodeDarwinSysctlNonNegativeInt(encodeInt32(0)); !ok || got != 0 {
		t.Errorf("decodeDarwinSysctlNonNegativeInt(int32(0)) = (%d, %v), want (0, true)", got, ok)
	}
	if got, ok := decodeDarwinSysctlNonNegativeInt(encodeInt32(12288)); !ok || got != 12288 {
		t.Errorf("decodeDarwinSysctlNonNegativeInt(int32(12288)) = (%d, %v), want (12288, true)", got, ok)
	}
	if got, ok := decodeDarwinSysctlNonNegativeInt(encodeUint64(math.MaxUint64>>20 + 1)); !ok || got != math.MaxUint64>>20+1 {
		t.Errorf("decodeDarwinSysctlNonNegativeInt(MaxUint64>>20+1) = (%d, %v), want (%d, true)", got, ok, uint64(math.MaxUint64>>20+1))
	}

	// wiredLimitMBToBytes guards zero and uint64 << 20 overflow while allowing exact max.
	if got, ok := wiredLimitMBToBytes(0); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(0) = (%d, %v), want (0, false)", got, ok)
	}
	if got, ok := wiredLimitMBToBytes(math.MaxUint64>>20 + 1); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64>>20+1) = (%d, %v), want (0, false)", got, ok)
	}
	if got, ok := wiredLimitMBToBytes(math.MaxUint64); ok || got != 0 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64) = (%d, %v), want (0, false)", got, ok)
	}
	maxSafeMB := uint64(math.MaxUint64 >> 20)
	if got, ok := wiredLimitMBToBytes(maxSafeMB); !ok || got != maxSafeMB<<20 {
		t.Errorf("wiredLimitMBToBytes(MaxUint64>>20) = (%d, %v), want (%d, true)", got, ok, maxSafeMB<<20)
	}

	// Overflowing or negative raw wired limits must fall back cleanly to Metal without poisoning.
	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	var currentRaw atomic.Value
	currentRaw.Store(encodeUint64(math.MaxUint64>>20 + 1))
	var metalCalls atomic.Int32

	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, bool) {
			raw := currentRaw.Load().([]byte)
			return decodeDarwinSysctlNonNegativeInt(raw)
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
		{"overflow_mb", encodeUint64(math.MaxUint64>>20 + 1)},
		{"neg_int32", encodeInt32(-1)},
		{"neg_int64", encodeInt64(-100)},
		{"bogus_len", []byte{1, 2, 3}},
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
	wiredReadSeen := make(chan struct{}, workers+4)

	var wiredMB atomic.Uint64
	var memCalls atomic.Int32
	var metalCalls atomic.Int32

	cache := newDarwinUnifiedMemCache(
		func() uint64 {
			memCalls.Add(1)
			return 24 << 30
		},
		func() (uint64, bool) {
			mb := wiredMB.Load()
			wiredReadSeen <- struct{}{}
			return mb, true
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

	// Release the single-flight Metal probe; all 16 workers must receive the probed value.
	wiredMB.Store(0)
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

func TestDarwinUnifiedMemoryProbePanicDoesNotDeadlock(t *testing.T) {
	t.Parallel()

	clock := newTestClock(time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC))
	probeEntered := make(chan struct{})
	releasePanic := make(chan struct{})
	waiterPassedWired := make(chan struct{}, 2)

	var metalCalls atomic.Int32
	cache := newDarwinUnifiedMemCache(
		func() uint64 { return 24 << 30 },
		func() (uint64, bool) {
			waiterPassedWired <- struct{}{}
			return 0, true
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
		func() (uint64, bool) { return 0, true },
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
