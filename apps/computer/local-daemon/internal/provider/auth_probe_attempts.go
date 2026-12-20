package provider

import "time"

// withAuthProbeAttempts carries the monitor's current state into full
// discovery. Auth-only refreshes already receive an attempt directly; without
// this bridge, scheduled/full discovery clamps every ACP failure to attempt=1
// in its log even while backoff has escalated.
func withAuthProbeAttempts(options DiscoveryOptions, backoff *runtimeProbeBackoff, now time.Time, stabilityWindow time.Duration) DiscoveryOptions {
	if backoff == nil {
		return options
	}
	types := options.Runtimes
	if len(types) == 0 {
		types = AllRuntimeTypes()
	}
	options.AuthProbeAttempts = make(map[string]int, len(types))
	for _, kind := range types {
		options.AuthProbeAttempts[kind] = backoff.nextAttempt(kind, now, stabilityWindow)
	}
	return options
}
