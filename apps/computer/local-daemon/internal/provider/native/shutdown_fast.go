package native

import (
	"strings"
	"sync/atomic"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var fastShutdownActive atomic.Bool

// SetFastShutdown controls whether runtime teardown paths skip lengthy
// stdin-EOF exit waits and escalate directly to SIGTERM during daemon shutdown.
func SetFastShutdown(enabled bool) {
	fastShutdownActive.Store(enabled)
}

func isFastShutdown() bool {
	return fastShutdownActive.Load()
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
