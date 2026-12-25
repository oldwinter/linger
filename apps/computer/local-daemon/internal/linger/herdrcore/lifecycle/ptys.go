// Package lifecycle provides read-only host PTY quota telemetry and structured
// PTY exhaustion classification for herdr-core terminals.
package lifecycle

import (
	"errors"
	"fmt"
	"strings"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

// PTYExhaustedCode is the structured error status returned when terminal
// creation fails due to host PTY exhaustion (ENXIO, ENOSPC, or os error 6).
const PTYExhaustedCode = "pty_exhausted"

// MinPTYReserve is the minimum headroom reserve below kernel PTY max.
const MinPTYReserve = 96

// PTYUsage summarizes host PTY allocation against kernel limits.
type PTYUsage struct {
	Used    int `json:"used"`
	Max     int `json:"max"`
	Reserve int `json:"reserve"`
}

// ComputePTYReserve returns max(96, maxPTYs/5), clamped cleanly when
// maxPTYs is smaller than 96 or non-positive.
func ComputePTYReserve(maxPTYs int) int {
	if maxPTYs <= 0 {
		return 0
	}
	reserve := maxPTYs / 5
	if reserve < MinPTYReserve {
		reserve = MinPTYReserve
	}
	if reserve > maxPTYs {
		return maxPTYs
	}
	return reserve
}

// IsPTYExhaustedError reports whether err represents host PTY exhaustion
// (ENXIO, ENOSPC, or upstream herdr-core os error 6 / openpty failure).
func IsPTYExhaustedError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ENXIO) || errors.Is(err, syscall.ENOSPC) {
		return true
	}
	var hcErr *herdrcore.Error
	if errors.As(err, &hcErr) {
		if strings.EqualFold(strings.TrimSpace(hcErr.Kind), PTYExhaustedCode) {
			return true
		}
		if matchesPTYExhaustedSignature(hcErr.Message) || matchesPTYExhaustedSignature(hcErr.Hint) {
			return true
		}
	}
	return matchesPTYExhaustedSignature(err.Error())
}

func matchesPTYExhaustedSignature(raw string) bool {
	if raw == "" {
		return false
	}
	lower := strings.ToLower(raw)
	if strings.Contains(lower, "pty_exhausted") ||
		strings.Contains(lower, "os error 6") ||
		strings.Contains(lower, "enxio") ||
		strings.Contains(lower, "out of ptys") ||
		strings.Contains(lower, "no more ptys") ||
		strings.Contains(lower, "all ptys in use") {
		return true
	}
	if (strings.Contains(lower, "os error 28") || strings.Contains(lower, "enospc")) &&
		(strings.Contains(lower, "pty") || strings.Contains(lower, "ptmx") || strings.Contains(lower, "tty")) {
		return true
	}
	return false
}

// FormatPTYExhaustedMessage builds an actionable human-readable message for
// pty_exhausted responses, including current used/max telemetry when available.
func FormatPTYExhaustedMessage(usage *PTYUsage) string {
	if usage != nil && usage.Max > 0 {
		return fmt.Sprintf(
			"Host PTY limit reached (%d/%d PTYs in use; safety reserve %d). Close unused terminals before starting a new one.",
			usage.Used,
			usage.Max,
			usage.Reserve,
		)
	}
	return "Host PTY limit reached. Close unused terminals before starting a new one."
}
