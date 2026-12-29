package native

import (
	"strings"
	"sync"
	"sync/atomic"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var (
	fastShutdownManual atomic.Bool
	fastShutdownLeases atomic.Int64
)

// SetFastShutdown controls the manual process-wide fast-shutdown toggle.
// Scoped callers should prefer AcquireFastShutdown so concurrent shutdown and
// reversible update-drain operations never clear each other's active hold.
func SetFastShutdown(enabled bool) {
	fastShutdownManual.Store(enabled)
}

// AcquireFastShutdown enables fast-shutdown for the lifetime of the returned
// release function. Multiple callers may hold overlapping leases; fast-shutdown
// stays enabled until every lease is released and the manual toggle is false.
// The returned release function is idempotent.
func AcquireFastShutdown() func() {
	fastShutdownLeases.Add(1)
	var once sync.Once
	return func() {
		once.Do(func() {
			fastShutdownLeases.Add(-1)
		})
	}
}

// FastShutdownActive reports whether runtime teardown paths currently skip
// stdin-EOF exit waits and escalate directly to SIGTERM.
func FastShutdownActive() bool {
	return fastShutdownManual.Load() || fastShutdownLeases.Load() > 0
}

func isFastShutdown() bool {
	return FastShutdownActive()
}

func lineageOpIDFromEnvMap(env map[string]string) string {
	for k, v := range env {
		if strings.EqualFold(k, process.EnvOperationID) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func lineageOpIDFromEnvSlice(entries []string) string {
	for _, entry := range entries {
		k, v, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(k, process.EnvOperationID) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
