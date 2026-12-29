//go:build darwin

package localmodels

import (
	"context"
	"encoding/binary"
	"errors"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const defaultDarwinProbeRetryCooldown = 30 * time.Second

var errInvalidDarwinSysctlPayload = errors.New("invalid darwin sysctl integer payload")

// darwinPositiveCache caches a positive probe result permanently while
// deduplicating concurrent probes via single-flight and rate-limiting retries
// after transient failures. The probe callback always executes outside mu.
type darwinPositiveCache[T any] struct {
	mu            sync.Mutex
	value         T
	hasValue      bool
	probing       bool
	done          chan struct{}
	lastFail      time.Time
	hasFailed     bool
	probe         func() T
	isPositive    func(T) bool
	now           func() time.Time
	retryCooldown time.Duration
}

func newDarwinPositiveCache[T any](
	probe func() T,
	isPositive func(T) bool,
	now func() time.Time,
	retryCooldown time.Duration,
) *darwinPositiveCache[T] {
	if now == nil {
		now = time.Now
	}
	return &darwinPositiveCache[T]{
		probe:         probe,
		isPositive:    isPositive,
		now:           now,
		retryCooldown: retryCooldown,
	}
}

func (c *darwinPositiveCache[T]) get() T {
	var zero T
	if c == nil || c.probe == nil || c.isPositive == nil {
		return zero
	}
	nowFn := c.now
	if nowFn == nil {
		nowFn = time.Now
	}

	c.mu.Lock()
	if c.hasValue {
		v := c.value
		c.mu.Unlock()
		return v
	}
	if c.probing {
		done := c.done
		c.mu.Unlock()
		<-done
		c.mu.Lock()
		v := c.value
		c.mu.Unlock()
		return v
	}
	if c.hasFailed && c.retryCooldown > 0 {
		now := nowFn()
		if !now.Before(c.lastFail) && now.Sub(c.lastFail) < c.retryCooldown {
			c.mu.Unlock()
			return zero
		}
	}
	done := make(chan struct{})
	c.probing = true
	c.done = done
	c.mu.Unlock()

	completed := false
	var probed T
	var positive bool
	var failAt time.Time
	defer func() {
		c.mu.Lock()
		if completed {
			if positive {
				c.value = probed
				c.hasValue = true
				c.hasFailed = false
				c.lastFail = time.Time{}
			} else {
				c.hasFailed = true
				c.lastFail = failAt
			}
		}
		c.probing = false
		c.done = nil
		close(done)
		c.mu.Unlock()
	}()

	probed = c.probe()
	positive = c.isPositive(probed)
	if !positive {
		failAt = nowFn()
		completed = true
		return zero
	}
	completed = true
	return probed
}

// darwinUnifiedMemCache caches immutable physical RAM (hw.memsize) and Metal
// recommendedMaxWorkingSetSize positively while reading iogpu.wired_limit_mb
// live on every call.
type darwinUnifiedMemCache struct {
	total            *darwinPositiveCache[uint64]
	metal            *darwinPositiveCache[uint64]
	readWiredLimitMB func() (uint64, bool)
}

func newDarwinUnifiedMemCache(
	readMemsize func() uint64,
	readWiredLimitMB func() (uint64, bool),
	probeMetalWS func() uint64,
	now func() time.Time,
	retryCooldown time.Duration,
) *darwinUnifiedMemCache {
	if now == nil {
		now = time.Now
	}
	return &darwinUnifiedMemCache{
		total: newDarwinPositiveCache(
			readMemsize,
			func(v uint64) bool { return v > 0 },
			now,
			retryCooldown,
		),
		metal: newDarwinPositiveCache(
			probeMetalWS,
			func(v uint64) bool { return v > 0 },
			now,
			retryCooldown,
		),
		readWiredLimitMB: readWiredLimitMB,
	}
}

func (c *darwinUnifiedMemCache) detect() (totalBytes, metalWorkingSetBytes uint64) {
	if c == nil {
		return 0, 0
	}
	if c.total != nil {
		totalBytes = c.total.get()
	}
	if c.readWiredLimitMB != nil {
		if mb, ok := c.readWiredLimitMB(); ok {
			if wiredBytes, valid := wiredLimitMBToBytes(mb); valid {
				return totalBytes, wiredBytes
			}
		}
	}
	if c.metal != nil {
		metalWorkingSetBytes = c.metal.get()
	}
	return totalBytes, metalWorkingSetBytes
}

var defaultDarwinUnifiedMemCache = newDarwinUnifiedMemCache(
	readDarwinMemsize,
	readDarwinWiredLimitMB,
	probeDarwinMetalWorkingSet,
	time.Now,
	defaultDarwinProbeRetryCooldown,
)

func detectHostUnifiedMemory() (totalBytes, metalWorkingSetBytes uint64) {
	return defaultDarwinUnifiedMemCache.detect()
}

func isTerminalDarwinSysctlErr(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES)
}

// decodeDarwinSysctlMemsize decodes 4-byte or 8-byte little-endian hw.memsize
// payloads returned by unix.SysctlRaw on Darwin, rejecting zero, negative
// 64-bit values, and unexpected byte lengths.
func decodeDarwinSysctlMemsize(raw []byte) (uint64, bool) {
	switch len(raw) {
	case 8:
		v := int64(binary.LittleEndian.Uint64(raw))
		if v <= 0 {
			return 0, false
		}
		return uint64(v), true
	case 4:
		v := uint64(binary.LittleEndian.Uint32(raw))
		if v == 0 {
			return 0, false
		}
		return v, true
	default:
		return 0, false
	}
}

// decodeDarwinSysctlNonNegativeInt decodes a 4-byte or 8-byte little-endian
// integer sysctl payload, rejecting negative signed values and unexpected byte
// lengths.
func decodeDarwinSysctlNonNegativeInt(raw []byte) (uint64, bool) {
	switch len(raw) {
	case 4:
		v := int32(binary.LittleEndian.Uint32(raw))
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	case 8:
		v := int64(binary.LittleEndian.Uint64(raw))
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	default:
		return 0, false
	}
}

// wiredLimitMBToBytes converts a positive MiB wired limit into bytes while
// guarding against uint64 left-shift overflow.
func wiredLimitMBToBytes(mb uint64) (uint64, bool) {
	if mb == 0 || mb > math.MaxUint64>>20 {
		return 0, false
	}
	return mb << 20, true
}

func readDarwinSysctlUint64(name string) (uint64, error) {
	raw, err := unix.SysctlRaw(name)
	if err != nil {
		return 0, err
	}
	v, ok := decodeDarwinSysctlMemsize(raw)
	if !ok {
		return 0, errInvalidDarwinSysctlPayload
	}
	return v, nil
}

func readDarwinMemsize() uint64 {
	return readDarwinMemsizeWith(
		func() (uint64, error) { return readDarwinSysctlUint64("hw.memsize") },
		func() (string, bool) {
			return runLocalHostProbe(500*time.Millisecond, "/usr/sbin/sysctl", "-n", "hw.memsize")
		},
	)
}

func readDarwinMemsizeWith(readSysctl func() (uint64, error), fallback func() (string, bool)) uint64 {
	if readSysctl != nil {
		n, err := readSysctl()
		if err == nil && n > 0 {
			return n
		}
		if isTerminalDarwinSysctlErr(err) {
			return 0
		}
	}
	if fallback != nil {
		if raw, ok := fallback(); ok {
			if parsed, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 64); err == nil && parsed > 0 && parsed <= math.MaxInt64 {
				return parsed
			}
		}
	}
	return 0
}

func readDarwinWiredLimitMB() (uint64, bool) {
	raw, err := unix.SysctlRaw("iogpu.wired_limit_mb")
	if err != nil {
		return 0, false
	}
	return decodeDarwinSysctlNonNegativeInt(raw)
}

func probeDarwinMetalWorkingSet() uint64 {
	rawWS, ok := runLocalHostProbe(2*time.Second, "/usr/bin/osascript", "-l", "JavaScript", "-e",
		`ObjC.import("Metal"); const d = $.MTLCreateSystemDefaultDevice(); d ? String(d.recommendedMaxWorkingSetSize) : ""`)
	if !ok {
		return 0
	}
	ws, err := strconv.ParseUint(strings.TrimSpace(rawWS), 10, 64)
	if err != nil || ws == 0 {
		return 0
	}
	return ws
}

func runLocalHostProbe(timeout time.Duration, name string, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}
