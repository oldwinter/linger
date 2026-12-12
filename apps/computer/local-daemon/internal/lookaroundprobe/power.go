// Package lookaroundprobe executes strictly read-only, shell-free Stage-0
// Look Around workspace fingerprint and host wake-state probes confined to an
// authorized WorkspaceGrant without starting a coding runtime or consuming LLM tokens.
package lookaroundprobe

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

// WakeStatus reports whether the host is fully awake for scheduled Look Around sweeps.
type WakeStatus struct {
	Awake  bool
	Reason string
}

// CheckWakeState reports whether the local host is in full wake (display/user
// capable). Non-macOS hosts always report awake; macOS checks system power state
// and fails open if system inspection is unavailable.
func CheckWakeState(ctx context.Context) WakeStatus {
	return checkPlatformWakeState(ctx)
}

// ParseMacOSSystemState parses `pmset -g systemstate` output to distinguish full
// wake from macOS dark wake or display sleep. Unrecognized output fails open as awake.
func ParseMacOSSystemState(output string) WakeStatus {
	var (
		hasPowerState   bool
		powerState      int
		hasCapabilities bool
		hasGraphics     bool
	)
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "current power state:") {
			value := strings.TrimSpace(line[len("current power state:"):])
			fields := strings.Fields(value)
			if len(fields) > 0 {
				if parsed, err := strconv.Atoi(fields[0]); err == nil {
					hasPowerState = true
					powerState = parsed
				}
			}
			continue
		}
		if strings.HasPrefix(lower, "current system capabilities are:") {
			hasCapabilities = true
			caps := strings.TrimSpace(line[len("current system capabilities are:"):])
			for _, token := range strings.Fields(caps) {
				if strings.EqualFold(token, "graphics") {
					hasGraphics = true
					break
				}
			}
		}
	}
	if hasPowerState && powerState < 4 {
		return WakeStatus{
			Awake:  false,
			Reason: fmt.Sprintf("macos_dark_wake_state_%d", powerState),
		}
	}
	if hasCapabilities && !hasGraphics {
		return WakeStatus{
			Awake:  false,
			Reason: "macos_display_asleep",
		}
	}
	return WakeStatus{Awake: true}
}
