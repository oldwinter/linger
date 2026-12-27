// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

// Package gctune provides adaptive Go runtime memory governance for the Local
// Computer Daemon: capping GOMAXPROCS to MaxProcs with Wide() burst support,
// floating a soft memory limit via AdaptiveLimit to prevent GC CPU thrashing,
// pacing GOGC with a 12.5% deadband, and returning unused heap pages to the OS
// during quiet spells and after heavy bursts.
package gctune

import (
	"log/slog"
	"math"
	"os"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultDaemonMemLimit is the baseline soft memory limit (256 MiB) for the
	// Local Computer Daemon when neither GOMEMLIMIT nor LINGER_DAEMON_MEMLIMIT
	// is configured.
	DefaultDaemonMemLimit int64 = 256 << 20

	// Floor is the minimum target total heap size (48 MiB) maintained by
	// Headroom so a small working set does not trigger overly frequent GC.
	Floor int64 = 48 << 20

	minHeadroom         int64   = 16 << 20
	adaptiveMinMargin   int64   = 96 << 20
	adaptiveStep        int64   = 32 << 20
	gcShare             float64 = 0.004
	markPerByte         float64 = 1e-9
	defaultTickInterval         = 2 * time.Second
	quietTicksRequired          = 3
	quietAllocThreshold uint64  = 1 << 20
	quietResidentSlack  int64   = 8 << 20
	loadReturnInterval          = 30 * time.Second
	loadResidentSlack   int64   = 48 << 20
	minGOGC                     = 20
	maxGOGC                     = 800
	defaultGOGC                 = 100

	envGOGC             = "GOGC"
	envGoMemLimit       = "GOMEMLIMIT"
	envDaemonMemLimit   = "LINGER_DAEMON_MEMLIMIT"
	decimalKilobyteSize = int64(1000)
)

// Options configures the adaptive GC pacer started by Start.
type Options struct {
	// OnIdle is invoked once per quiet spell (3 consecutive 2-second ticks with
	// < 1 MiB allocated and resident heap > live + 8 MiB) immediately before
	// runtime.GC and debug.FreeOSMemory. Panics inside OnIdle are recovered and
	// logged so the pacer continues safely.
	OnIdle func()

	// BaseMemLimit overrides DefaultDaemonMemLimit when neither GOMEMLIMIT nor
	// LINGER_DAEMON_MEMLIMIT is set in the environment.
	BaseMemLimit int64

	// TickInterval overrides the default 2-second pacing tick when positive.
	TickInterval time.Duration
}

type runtimeSnapshot struct {
	live         int64
	other        int64
	heapResident int64
	allocTotal   uint64
}

type pacerDeps struct {
	procs          *procsController
	lookupEnv      func(string) (string, bool)
	now            func() time.Time
	sample         func() runtimeSnapshot
	setGCPercent   func(int) int
	setMemoryLimit func(int64) int64
	runtimeGC      func()
	freeOSMemory   func()
}

type metricsSampler struct {
	samples [7]metrics.Sample
}

func newMetricsSampler() *metricsSampler {
	return &metricsSampler{
		samples: [7]metrics.Sample{
			{Name: "/gc/heap/live:bytes"},
			{Name: "/gc/heap/allocs:bytes"},
			{Name: "/memory/classes/heap/objects:bytes"},
			{Name: "/memory/classes/heap/unused:bytes"},
			{Name: "/memory/classes/heap/free:bytes"},
			{Name: "/memory/classes/heap/released:bytes"},
			{Name: "/memory/classes/total:bytes"},
		},
	}
}

func (s *metricsSampler) read() runtimeSnapshot {
	metrics.Read(s.samples[:])
	gcLive := sampleUint64(s.samples[0])
	allocTotal := sampleUint64(s.samples[1])
	heapObjects := sampleUint64(s.samples[2])
	heapUnused := sampleUint64(s.samples[3])
	heapFree := sampleUint64(s.samples[4])
	heapReleased := sampleUint64(s.samples[5])
	totalMem := sampleUint64(s.samples[6])

	live := clampUint64ToInt64(gcLive)
	if live == 0 {
		live = clampUint64ToInt64(heapObjects)
	}
	heapResidentU := saturatingAddUint64(saturatingAddUint64(heapObjects, heapUnused), heapFree)
	heapResident := clampUint64ToInt64(heapResidentU)

	var totalResidentU uint64
	if totalMem > heapReleased {
		totalResidentU = totalMem - heapReleased
	}
	var otherU uint64
	if totalResidentU > heapResidentU {
		otherU = totalResidentU - heapResidentU
	}
	return runtimeSnapshot{
		live:         live,
		other:        clampUint64ToInt64(otherU),
		heapResident: heapResident,
		allocTotal:   allocTotal,
	}
}

func sampleUint64(s metrics.Sample) uint64 {
	if s.Value.Kind() != metrics.KindUint64 {
		return 0
	}
	return s.Value.Uint64()
}

func defaultPacerDeps() pacerDeps {
	sampler := newMetricsSampler()
	return pacerDeps{
		procs:          defaultProcs,
		lookupEnv:      os.LookupEnv,
		now:            time.Now,
		sample:         sampler.read,
		setGCPercent:   debug.SetGCPercent,
		setMemoryLimit: debug.SetMemoryLimit,
		runtimeGC:      runtime.GC,
		freeOSMemory:   debug.FreeOSMemory,
	}
}

// AdaptiveLimit computes a floating soft memory limit that never drops below
// base and grows in 32 MiB steps to cover live + other + max(live/2, 96 MiB),
// preventing GC CPU thrashing when the live heap exceeds base.
func AdaptiveLimit(base, live, other int64) int64 {
	if base < 0 {
		base = 0
	}
	if live < 0 {
		live = 0
	}
	if other < 0 {
		other = 0
	}
	margin := max(live/2, adaptiveMinMargin)
	need := saturatingAddInt64(saturatingAddInt64(live, other), margin)
	if need <= base {
		return base
	}
	return roundUpStep(need, adaptiveStep)
}

// Headroom returns the target heap headroom (bytes above live) for the given
// live heap size and allocation rate in bytes per second, balancing the 0.4%
// single-core GC CPU budget against the 48 MiB heap floor and 16 MiB minimum
// headroom.
func Headroom(live int64, allocRate float64) int64 {
	if live < 0 {
		live = 0
	}
	if allocRate < 0 || math.IsNaN(allocRate) {
		allocRate = 0
	}
	headroom := minHeadroom
	if !math.IsInf(allocRate, 0) && live > 0 && allocRate > 0 {
		cpuHeadroom := float64(live) * markPerByte * allocRate / gcShare
		if cpuHeadroom >= float64(math.MaxInt64/2) {
			headroom = math.MaxInt64 / 2
		} else if int64(cpuHeadroom) > headroom {
			headroom = int64(cpuHeadroom)
		}
	}
	if floorHeadroom := Floor - live; floorHeadroom > headroom {
		headroom = floorHeadroom
	}
	return headroom
}

// Start activates the adaptive GC pacer, MaxProcs cap, and idle OS memory
// return loop, and returns an idempotent stop function that shuts down the
// background goroutine and restores any modified Go runtime settings.
//
// When LINGER_DAEMON_GCTUNE is set to "off" (or "0"/"false"/"disabled"/"no"),
// Start is a no-op and spawns no goroutines. Explicit GOMAXPROCS, GOGC, and
// GOMEMLIMIT environment variables are always respected without overriding.
func Start(opts ...Options) (stop func()) {
	var merged Options
	for _, opt := range opts {
		if opt.OnIdle != nil {
			merged.OnIdle = opt.OnIdle
		}
		if opt.BaseMemLimit > 0 {
			merged.BaseMemLimit = opt.BaseMemLimit
		}
		if opt.TickInterval > 0 {
			merged.TickInterval = opt.TickInterval
		}
	}
	return startWithDeps(merged, defaultPacerDeps())
}

type pacer struct {
	deps         pacerDeps
	onIdle       func()
	tickInterval time.Duration

	manageGOGC     bool
	manageMemLimit bool
	baseMemLimit   int64

	havePrevGOGC     bool
	prevGOGC         int
	lastGOGC         int
	havePrevMemLimit bool
	prevMemLimit     int64
	lastMemLimit     int64

	prevAllocTotal     uint64
	prevTick           time.Time
	emaRate            float64
	quietTicks         int
	reclaimedThisSpell bool
	lastReturn         time.Time
}

func startWithDeps(opts Options, deps pacerDeps) (stop func()) {
	if isGCTuneDisabled(deps.lookupEnv) {
		return func() {}
	}

	p := newPacer(opts, deps)
	restoreProcs := deps.procs.activate(MaxProcs)
	p.applyInitial()

	stopCh := make(chan struct{})
	exitedCh := make(chan struct{})
	go p.runLoop(stopCh, exitedCh)

	return sync.OnceFunc(func() {
		close(stopCh)
		<-exitedCh
		p.restore()
		restoreProcs()
	})
}

func newPacer(opts Options, deps pacerDeps) *pacer {
	tickInterval := opts.TickInterval
	if tickInterval <= 0 {
		tickInterval = defaultTickInterval
	}
	baseLimit := opts.BaseMemLimit
	if baseLimit <= 0 {
		baseLimit = DefaultDaemonMemLimit
	}

	manageGOGC := !hasNonEmptyEnv(deps.lookupEnv, envGOGC)
	manageMemLimit := !hasNonEmptyEnv(deps.lookupEnv, envGoMemLimit)
	if manageMemLimit {
		if raw, ok := deps.lookupEnv(envDaemonMemLimit); ok && strings.TrimSpace(raw) != "" {
			parsed, off, valid := parseMemoryLimit(raw)
			switch {
			case !valid:
				slog.Warn("gctune.invalid_memlimit", "env", envDaemonMemLimit, "value", raw, "fallback_bytes", baseLimit)
			case off:
				manageMemLimit = false
			default:
				baseLimit = parsed
			}
		}
	}

	return &pacer{
		deps:           deps,
		onIdle:         opts.OnIdle,
		tickInterval:   tickInterval,
		manageGOGC:     manageGOGC,
		manageMemLimit: manageMemLimit,
		baseMemLimit:   baseLimit,
	}
}

func (p *pacer) applyInitial() {
	now := p.deps.now()
	snap := p.deps.sample()
	p.prevAllocTotal = snap.allocTotal
	p.prevTick = now
	p.lastReturn = now

	if p.manageMemLimit {
		targetLimit := AdaptiveLimit(p.baseMemLimit, snap.live, snap.other)
		p.prevMemLimit = p.deps.setMemoryLimit(targetLimit)
		p.havePrevMemLimit = true
		p.lastMemLimit = targetLimit
	}
	if p.manageGOGC {
		headroom := Headroom(snap.live, 0)
		targetGOGC := computeTargetGOGC(snap.live, headroom)
		p.prevGOGC = p.deps.setGCPercent(targetGOGC)
		p.havePrevGOGC = true
		p.lastGOGC = targetGOGC
	}
}

func (p *pacer) runLoop(stopCh <-chan struct{}, exitedCh chan<- struct{}) {
	defer close(exitedCh)
	ticker := time.NewTicker(p.tickInterval)
	defer ticker.Stop()

	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			p.step(p.deps.now())
		}
	}
}

func (p *pacer) step(now time.Time) {
	snap := p.deps.sample()
	dt := now.Sub(p.prevTick).Seconds()
	if dt <= 0 {
		dt = p.tickInterval.Seconds()
	}

	var allocDelta uint64
	if snap.allocTotal >= p.prevAllocTotal {
		allocDelta = snap.allocTotal - p.prevAllocTotal
	}
	p.prevAllocTotal = snap.allocTotal
	p.prevTick = now

	instRate := float64(allocDelta) / dt
	if instRate > p.emaRate {
		p.emaRate = instRate
	} else {
		p.emaRate = 0.5*p.emaRate + 0.5*instRate
	}

	if p.manageMemLimit {
		targetLimit := AdaptiveLimit(p.baseMemLimit, snap.live, snap.other)
		if !p.havePrevMemLimit || targetLimit != p.lastMemLimit {
			prev := p.deps.setMemoryLimit(targetLimit)
			if !p.havePrevMemLimit {
				p.prevMemLimit = prev
				p.havePrevMemLimit = true
			}
			p.lastMemLimit = targetLimit
		}
	}

	headroom := Headroom(snap.live, p.emaRate)
	if p.manageGOGC {
		targetGOGC := computeTargetGOGC(snap.live, headroom)
		if !p.havePrevGOGC || shouldUpdateGOGC(p.lastGOGC, targetGOGC) {
			prev := p.deps.setGCPercent(targetGOGC)
			if !p.havePrevGOGC {
				p.prevGOGC = prev
				p.havePrevGOGC = true
			}
			p.lastGOGC = targetGOGC
		}
	}

	if allocDelta < quietAllocThreshold {
		p.quietTicks++
	} else {
		p.quietTicks = 0
		p.reclaimedThisSpell = false
	}

	reclaimedNow := false
	if p.quietTicks >= quietTicksRequired && !p.reclaimedThisSpell && snap.heapResident > saturatingAddInt64(snap.live, quietResidentSlack) {
		p.reclaimedThisSpell = true
		p.lastReturn = now
		reclaimedNow = true
		p.runOnIdleSafe()
		p.deps.runtimeGC()
		p.deps.freeOSMemory()

		// Re-baseline allocTotal so allocations performed by OnIdle or GC do not
		// reset reclaimedThisSpell on the following tick.
		post := p.deps.sample()
		p.prevAllocTotal = post.allocTotal
		if p.manageMemLimit {
			postLimit := AdaptiveLimit(p.baseMemLimit, post.live, post.other)
			if postLimit != p.lastMemLimit {
				p.deps.setMemoryLimit(postLimit)
				p.lastMemLimit = postLimit
			}
		}
	}

	if !reclaimedNow && now.Sub(p.lastReturn) >= loadReturnInterval {
		threshold := saturatingAddInt64(saturatingAddInt64(snap.live, headroom), loadResidentSlack)
		if snap.heapResident > threshold {
			p.lastReturn = now
			p.deps.freeOSMemory()
		}
	}
}

func (p *pacer) runOnIdleSafe() {
	if p.onIdle == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			slog.Error("gctune.on_idle_panic", "panic", r)
		}
	}()
	p.onIdle()
}

func (p *pacer) restore() {
	if p.havePrevGOGC {
		p.deps.setGCPercent(p.prevGOGC)
		p.havePrevGOGC = false
	}
	if p.havePrevMemLimit {
		p.deps.setMemoryLimit(p.prevMemLimit)
		p.havePrevMemLimit = false
	}
}

func computeTargetGOGC(live, headroom int64) int {
	if live <= 0 {
		return defaultGOGC
	}
	if headroom <= 0 {
		return minGOGC
	}
	pct := float64(headroom) * 100.0 / float64(live)
	if pct < float64(minGOGC) {
		return minGOGC
	}
	if pct > float64(maxGOGC) {
		return maxGOGC
	}
	return int(math.Round(pct))
}

// shouldUpdateGOGC enforces a > 12.5% (1/8) deadband around lastGOGC to avoid
// calling debug.SetGCPercent (and its STW synchronization) for minor drift.
func shouldUpdateGOGC(lastGOGC, targetGOGC int) bool {
	if lastGOGC <= 0 {
		return true
	}
	diff := targetGOGC - lastGOGC
	if diff < 0 {
		diff = -diff
	}
	return diff*8 > lastGOGC
}

func parseMemoryLimit(raw string) (limit int64, off bool, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false, false
	}
	switch strings.ToLower(trimmed) {
	case "off", "0", "none", "unlimited":
		return 0, true, true
	}

	split := 0
	for split < len(trimmed) && trimmed[split] >= '0' && trimmed[split] <= '9' {
		split++
	}
	if split == 0 {
		return 0, false, false
	}
	num, err := strconv.ParseInt(trimmed[:split], 10, 64)
	if err != nil || num <= 0 {
		return 0, false, false
	}

	suffix := strings.ToLower(strings.TrimSpace(trimmed[split:]))
	var mult int64
	switch suffix {
	case "", "b":
		mult = 1
	case "kib", "k":
		mult = 1 << 10
	case "mib", "m":
		mult = 1 << 20
	case "gib", "g":
		mult = 1 << 30
	case "tib", "t":
		mult = 1 << 40
	case "kb":
		mult = decimalKilobyteSize
	case "mb":
		mult = decimalKilobyteSize * decimalKilobyteSize
	case "gb":
		mult = decimalKilobyteSize * decimalKilobyteSize * decimalKilobyteSize
	case "tb":
		mult = decimalKilobyteSize * decimalKilobyteSize * decimalKilobyteSize * decimalKilobyteSize
	default:
		return 0, false, false
	}

	if num > math.MaxInt64/mult {
		return 0, false, false
	}
	return num * mult, false, true
}

func roundUpStep(n, step int64) int64 {
	if n <= 0 || step <= 0 {
		return n
	}
	rem := n % step
	if rem == 0 {
		return n
	}
	add := step - rem
	if n > math.MaxInt64-add {
		return math.MaxInt64
	}
	return n + add
}

func saturatingAddInt64(a, b int64) int64 {
	if b > 0 && a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

func saturatingAddUint64(a, b uint64) uint64 {
	if a > math.MaxUint64-b {
		return math.MaxUint64
	}
	return a + b
}

func clampUint64ToInt64(v uint64) int64 {
	if v > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(v)
}
