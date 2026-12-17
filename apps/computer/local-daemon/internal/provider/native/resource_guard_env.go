package native

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// EnvChildResourceGuard configures the gentle per-Operation child memory
	// and concurrency guard: "off", "conservative", or "balanced" (default).
	EnvChildResourceGuard = "LINGERX_CHILD_RESOURCE_GUARD"

	// ChildResourceGuardOff disables child resource guard injection.
	ChildResourceGuardOff = "off"
	// ChildResourceGuardConservative injects lower memory/CPU limits than balanced.
	ChildResourceGuardConservative = "conservative"
	// ChildResourceGuardBalanced is the default RAM-tiered gentle resource guard.
	ChildResourceGuardBalanced = "balanced"
)

// ChildResourceGuardLimits specifies the gentle runtime defaults injected into
// work-execution Operation child processes when unset.
type ChildResourceGuardLimits struct {
	NodeMaxOldSpaceMB int
	GoMemLimitMiB     int
	GoMaxProcs        int
}

var childResourceGuardOverride atomic.Value // string ("", "off", "conservative", "balanced")

// SetChildResourceGuardOverride updates the runtime default child resource
// guard mode without mutating process environment variables. Passing an empty
// string clears the override so environment/default resolution applies.
func SetChildResourceGuardOverride(mode string) {
	trimmed := strings.TrimSpace(mode)
	if trimmed == "" {
		childResourceGuardOverride.Store("")
		return
	}
	childResourceGuardOverride.Store(normalizeChildResourceGuardMode(trimmed))
}

// ChildResourceGuardOverride returns the active runtime override mode, or empty
// string when unset.
func ChildResourceGuardOverride() string {
	if v, ok := childResourceGuardOverride.Load().(string); ok {
		return v
	}
	return ""
}

// ResolveChildResourceGuardMode resolves LINGERX_CHILD_RESOURCE_GUARD from env
// first, then the runtime override configured by Resource Manager policy, then
// the daemon's own process environment, defaulting to "balanced".
func ResolveChildResourceGuardMode(env map[string]string) string {
	raw := lookupEnvCaseInsensitive(env, EnvChildResourceGuard)
	if raw == "" {
		raw = ChildResourceGuardOverride()
	}
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv(EnvChildResourceGuard))
	}
	return normalizeChildResourceGuardMode(raw)
}

func normalizeChildResourceGuardMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "off", "false", "0", "disabled", "none":
		return ChildResourceGuardOff
	case "conservative":
		return ChildResourceGuardConservative
	case "", "balanced", "default", "on", "true", "1":
		return ChildResourceGuardBalanced
	default:
		return ChildResourceGuardBalanced
	}
}

// ChildResourceGuardLimitsForRAM returns the gentle resource guard tier for
// totalRAMBytes and mode ("balanced" or "conservative"). When totalRAMBytes is
// unknown (<= 0), it falls back to the 17-28 GiB tier.
func ChildResourceGuardLimitsForRAM(totalRAMBytes int64, mode string) (ChildResourceGuardLimits, bool) {
	normalized := normalizeChildResourceGuardMode(mode)
	if normalized == ChildResourceGuardOff {
		return ChildResourceGuardLimits{}, false
	}
	const gib int64 = 1 << 30
	if totalRAMBytes <= 0 {
		totalRAMBytes = 24 * gib
	}

	if normalized == ChildResourceGuardConservative {
		switch {
		case totalRAMBytes <= 16*gib:
			return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 1536, GoMemLimitMiB: 1024, GoMaxProcs: 2}, true
		case totalRAMBytes <= 28*gib:
			return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 2048, GoMemLimitMiB: 1536, GoMaxProcs: 3}, true
		case totalRAMBytes <= 52*gib:
			return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 3072, GoMemLimitMiB: 2560, GoMaxProcs: 4}, true
		default:
			return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 4096, GoMemLimitMiB: 4096, GoMaxProcs: 6}, true
		}
	}

	switch {
	case totalRAMBytes <= 16*gib:
		return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 2048, GoMemLimitMiB: 1536, GoMaxProcs: 3}, true
	case totalRAMBytes <= 28*gib:
		return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 3072, GoMemLimitMiB: 2560, GoMaxProcs: 4}, true
	case totalRAMBytes <= 52*gib:
		return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 4096, GoMemLimitMiB: 4096, GoMaxProcs: 6}, true
	default:
		return ChildResourceGuardLimits{NodeMaxOldSpaceMB: 6144, GoMemLimitMiB: 6144, GoMaxProcs: 8}, true
	}
}

func isManagedOperationEnv(env map[string]string) bool {
	return strings.TrimSpace(lookupEnvCaseInsensitive(env, process.EnvManaged)) == "1"
}

// ApplyChildResourceGuardEnv injects gentle, idempotent Node/Go resource limits
// into env for work-execution Operation child processes, respecting existing
// user flags and LINGERX_CHILD_RESOURCE_GUARD overrides. It mutates env in place.
func ApplyChildResourceGuardEnv(env map[string]string) {
	applyChildResourceGuardEnvWithRAM(env, process.HostPhysicalRAMBytes())
}

func applyChildResourceGuardEnvWithRAM(env map[string]string, totalRAMBytes int64) {
	if len(env) == 0 || !isManagedOperationEnv(env) {
		return
	}
	mode := ResolveChildResourceGuardMode(env)
	limits, enabled := ChildResourceGuardLimitsForRAM(totalRAMBytes, mode)
	if !enabled {
		return
	}

	nodeKey, nodeVal, hasNode := findEnvCaseInsensitive(env, "NODE_OPTIONS")
	if !hasNode {
		nodeKey = "NODE_OPTIONS"
	}
	if !nodeOptionsHasMaxOldSpaceSize(nodeVal) {
		flag := fmt.Sprintf("--max-old-space-size=%d", limits.NodeMaxOldSpaceMB)
		trimmed := strings.TrimSpace(nodeVal)
		if trimmed == "" {
			env[nodeKey] = flag
		} else {
			env[nodeKey] = trimmed + " " + flag
		}
	}

	if _, existing, found := findEnvCaseInsensitive(env, "GOMEMLIMIT"); !found || strings.TrimSpace(existing) == "" {
		env["GOMEMLIMIT"] = fmt.Sprintf("%dMiB", limits.GoMemLimitMiB)
	}
	if _, existing, found := findEnvCaseInsensitive(env, "GOMAXPROCS"); !found || strings.TrimSpace(existing) == "" {
		env["GOMAXPROCS"] = strconv.Itoa(limits.GoMaxProcs)
	}
}

func nodeOptionsHasMaxOldSpaceSize(value string) bool {
	for _, token := range strings.Fields(value) {
		lower := strings.ToLower(token)
		if lower == "--max-old-space-size" ||
			strings.HasPrefix(lower, "--max-old-space-size=") ||
			lower == "--max_old_space_size" ||
			strings.HasPrefix(lower, "--max_old_space_size=") {
			return true
		}
	}
	return false
}

func findEnvCaseInsensitive(env map[string]string, name string) (string, string, bool) {
	if val, ok := env[name]; ok {
		return name, val, true
	}
	for k, v := range env {
		if strings.EqualFold(k, name) {
			return k, v, true
		}
	}
	return "", "", false
}

func lookupEnvCaseInsensitive(env map[string]string, name string) string {
	_, val, ok := findEnvCaseInsensitive(env, name)
	if !ok {
		return ""
	}
	return strings.TrimSpace(val)
}

// DetectV8HeapOOM reports whether any diagnostic text contains a Node.js V8
// heap out-of-memory signature. Used solely to append an operator-facing hint
// without altering structured failure codes or control flow.
func DetectV8HeapOOM(texts ...string) bool {
	for _, text := range texts {
		if text == "" {
			continue
		}
		lower := strings.ToLower(text)
		if strings.Contains(lower, "javascript heap out of memory") ||
			strings.Contains(lower, "reached heap limit") {
			return true
		}
	}
	return false
}

// V8HeapOOMHint returns a human-readable hint when LINGERX_CHILD_RESOURCE_GUARD
// is active, or empty string when the guard is disabled.
func V8HeapOOMHint(env map[string]string) string {
	mode := ResolveChildResourceGuardMode(env)
	if mode == ChildResourceGuardOff {
		return ""
	}
	return fmt.Sprintf(
		"Node.js V8 heap limit reached while %s=%s is active; set %s=off or set NODE_OPTIONS=--max-old-space-size=<MB> to relax.",
		EnvChildResourceGuard, mode, EnvChildResourceGuard,
	)
}
