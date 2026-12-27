//go:build darwin

package localmodels

import (
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

var (
	darwinCPUBrandOnce sync.Once
	darwinCPUBrand     string
)

func detectHostCPUBrandString() string {
	darwinCPUBrandOnce.Do(func() {
		if val, err := unix.Sysctl("machdep.cpu.brand_string"); err == nil {
			if trimmed := strings.TrimSpace(strings.TrimRight(val, "\x00")); trimmed != "" {
				darwinCPUBrand = trimmed
				return
			}
		}
		if raw, ok := runLocalHostProbe(500*time.Millisecond, "/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"); ok {
			darwinCPUBrand = strings.TrimSpace(raw)
		}
	})
	return darwinCPUBrand
}
