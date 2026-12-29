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

const (
	defaultDarwinProbeRetryCooldown = 30 * time.Second
	darwinWiredLimitMaxEINTRRetries = 3
)

var errInvalidDarwinSysctlPayload = errors.New("invalid darwin sysctl integer payload")

type darwinWiredLimitStatus uint8

const (
	// wiredLimitConfirmed indicates iogpu.wired_limit_mb was read and decoded
	// cleanly; mb == 0 means explicitly unset/reset, mb > 0 means an active cap.
	wiredLimitConfirmed darwinWiredLimitStatus = iota
	// wiredLimitUnsupported indicates the kernel rejected iogpu.wired_limit_mb
	// with a terminal error (ENOENT, EPERM, or EACCES).
	wiredLimitUnsupported
	// wiredLimitInvalid indicates the kernel returned an unexpected payload
	// width or a MiB value that overflows uint64 bytes.
	wiredLimitInvalid
	// wiredLimitTransientError indicates a transient syscall failure (such as
	// EINTR, ENOMEM, or EIO) that must not relax a previously confirmed cap.
	wiredLimitTransientError
)

func (s darwinWiredLimitStatus) String() string {
	switch s {
	case wiredLimitConfirmed:
		return "confirmed"
	case wiredLimitUnsupported:
		return "unsupported"
	case wiredLimitInvalid:
		return "invalid"
	case wiredLimitTransientError:
		return "transient_error"
	default:
		return "unknown"
	}
}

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
// live on every call. Reading and publishing iogpu.wired_limit_mb are
// serialized under wiredMu (outside total and metal probes) so an older
// concurrent sample cannot overwrite or clear a newer confirmed cap. If a
// transient read error occurs after a confirmed positive wired limit override,
// the last confirmed override is preserved as a conservative ceiling until a
// subsequent read replaces or clears it.
type darwinUnifiedMemCache struct {
	total            *darwinPositiveCache[uint64]
	metal            *darwinPositiveCache[uint64]
	readWiredLimitMB func() (uint64, darwinWiredLimitStatus)
	wiredMu          sync.Mutex
	lastWiredBytes   uint64
}

func newDarwinUnifiedMemCache(
	readMemsize func() uint64,
	readWiredLimitMB func() (uint64, darwinWiredLimitStatus),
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

func (c *darwinUnifiedMemCache) detectWiredLimitBytes() uint64 {
	c.wiredMu.Lock()
	defer c.wiredMu.Unlock()

	if c.readWiredLimitMB == nil {
		return 0
	}
	mb, status := c.readWiredLimitMB()
	switch status {
	case wiredLimitConfirmed:
		if wiredBytes, valid := wiredLimitMBToBytes(mb); valid {
			c.lastWiredBytes = wiredBytes
			return wiredBytes
		}
		c.lastWiredBytes = 0
		return 0
	case wiredLimitTransientError:
		return c.lastWiredBytes
	default:
		// wiredLimitUnsupported or wiredLimitInvalid: clear any stale override
		// and fall through to the Metal working set probe.
		c.lastWiredBytes = 0
		return 0
	}
}

func (c *darwinUnifiedMemCache) detect() (totalBytes, metalWorkingSetBytes uint64) {
	if c == nil {
		return 0, 0
	}
	if c.total != nil {
		totalBytes = c.total.get()
	}
	if wiredBytes := c.detectWiredLimitBytes(); wiredBytes > 0 {
		return totalBytes, wiredBytes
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

// decodeDarwinWiredLimitMB decodes the little-endian unsigned integer payload
// returned by unix.SysctlRaw("iogpu.wired_limit_mb") on Darwin. macOS exports
// this sysctl using the 4-byte unsigned integer ABI (OID format "IU", uint32);
// 8-byte unsigned payloads (uint64) are also accepted defensively, with MiB-to-
// byte shift overflow guarded separately by wiredLimitMBToBytes.
func decodeDarwinWiredLimitMB(raw []byte) (uint64, bool) {
	switch len(raw) {
	case 4:
		return uint64(binary.LittleEndian.Uint32(raw)), true
	case 8:
		return binary.LittleEndian.Uint64(raw), true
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

func readDarwinWiredLimitMB() (uint64, darwinWiredLimitStatus) {
	return readDarwinWiredLimitMBWith(func() ([]byte, error) {
		return unix.SysctlRaw("iogpu.wired_limit_mb")
	})
}

func readDarwinWiredLimitMBWith(readRaw func() ([]byte, error)) (uint64, darwinWiredLimitStatus) {
	if readRaw == nil {
		return 0, wiredLimitUnsupported
	}
	for range darwinWiredLimitMaxEINTRRetries {
		raw, err := readRaw()
		if err != nil {
			if errors.Is(err, unix.EINTR) {
				continue
			}
			if isTerminalDarwinSysctlErr(err) {
				return 0, wiredLimitUnsupported
			}
			return 0, wiredLimitTransientError
		}
		mb, ok := decodeDarwinWiredLimitMB(raw)
		if !ok {
			return 0, wiredLimitInvalid
		}
		if mb > 0 {
			if _, valid := wiredLimitMBToBytes(mb); !valid {
				return 0, wiredLimitInvalid
			}
		}
		return mb, wiredLimitConfirmed
	}
	return 0, wiredLimitTransientError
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
