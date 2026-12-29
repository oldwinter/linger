//go:build darwin

package localmodels

import (
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// darwinCPUBrandCache caches the non-empty machdep.cpu.brand_string value
// positively while retrying transient failures after a cooldown window.
type darwinCPUBrandCache struct {
	brand *darwinPositiveCache[string]
}

func newDarwinCPUBrandCache(
	readSysctl func() (string, error),
	fallback func() string,
	now func() time.Time,
	retryCooldown time.Duration,
) *darwinCPUBrandCache {
	if now == nil {
		now = time.Now
	}
	probe := func() string {
		if readSysctl != nil {
			val, err := readSysctl()
			if err == nil {
				if trimmed := cleanDarwinSysctlString(val); trimmed != "" {
					return trimmed
				}
			} else if isTerminalDarwinSysctlErr(err) {
				return ""
			}
		}
		if fallback != nil {
			return cleanDarwinSysctlString(fallback())
		}
		return ""
	}
	return &darwinCPUBrandCache{
		brand: newDarwinPositiveCache(
			probe,
			func(v string) bool { return v != "" },
			now,
			retryCooldown,
		),
	}
}

func (c *darwinCPUBrandCache) detect() string {
	if c == nil || c.brand == nil {
		return ""
	}
	return c.brand.get()
}

func cleanDarwinSysctlString(raw string) string {
	return strings.TrimSpace(strings.TrimRight(strings.TrimSpace(raw), "\x00"))
}

func readDarwinCPUBrandFallback() string {
	raw, ok := runLocalHostProbe(500*time.Millisecond, "/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string")
	if !ok {
		return ""
	}
	return cleanDarwinSysctlString(raw)
}

var defaultDarwinCPUBrandCache = newDarwinCPUBrandCache(
	func() (string, error) { return unix.Sysctl("machdep.cpu.brand_string") },
	readDarwinCPUBrandFallback,
	time.Now,
	defaultDarwinProbeRetryCooldown,
)

func detectHostCPUBrandString() string {
	return defaultDarwinCPUBrandCache.detect()
}
