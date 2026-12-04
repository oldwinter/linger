package discovery

import (
	"context"
	"errors"
	"fmt"
	"time"
)

const (
	// DefaultLANProbeTimeout bounds how long mobile waits on LAN before failing over to Tailscale.
	DefaultLANProbeTimeout = 1500 * time.Millisecond
	// DefaultTailscaleProbeTimeout bounds how long mobile waits on Tailscale before failing over to E2EE Relay.
	DefaultTailscaleProbeTimeout = 3000 * time.Millisecond
)

// RoutePreference controls 3-tier transport selection order.
const (
	RouteAuto      = "auto"
	RouteLAN       = "lan"
	RouteTailscale = "tailscale"
	RouteRelay     = "relay"
)

// EndpointTarget describes one candidate transport endpoint for a host.
type EndpointTarget struct {
	URL            string
	TLS            bool
	TLSFingerprint string
	AllowPlainHTTP bool
	Via            string // "primary"/"lan", "fallback"/"tailscale", "relay", or "direct"
}

// ReachableResult reports which endpoint succeeded and how fast it responded.
type ReachableResult struct {
	Target EndpointTarget
	RTT    time.Duration
}

// ProbeFunc checks reachability of a candidate endpoint (for example GET /companion/v1/info).
type ProbeFunc func(ctx context.Context, target EndpointTarget) error

// ResolveReachableEndpoint probes LAN first with a bounded timeout and
// automatically fails over to Tailscale if LAN is unreachable.
func ResolveReachableEndpoint(
	ctx context.Context,
	lan *EndpointTarget,
	tailscale *EndpointTarget,
	probe ProbeFunc,
	lanTimeout time.Duration,
) (ReachableResult, error) {
	if probe == nil {
		return ReachableResult{}, errors.New("discovery: probe function is required")
	}
	if lanTimeout <= 0 {
		lanTimeout = DefaultLANProbeTimeout
	}

	var lanErr error
	if lan != nil && lan.URL != "" {
		lanCtx, cancel := context.WithTimeout(ctx, lanTimeout)
		start := time.Now()
		lanErr = probe(lanCtx, *lan)
		rtt := time.Since(start)
		cancel()
		if lanErr == nil {
			return ReachableResult{Target: *lan, RTT: rtt}, nil
		}
	}

	if tailscale != nil && tailscale.URL != "" {
		if ctx.Err() != nil {
			return ReachableResult{}, ctx.Err()
		}
		start := time.Now()
		tsErr := probe(ctx, *tailscale)
		rtt := time.Since(start)
		if tsErr == nil {
			return ReachableResult{Target: *tailscale, RTT: rtt}, nil
		}
		if lanErr != nil {
			return ReachableResult{}, fmt.Errorf("discovery: lan failed (%v) and tailscale failed (%w)", lanErr, tsErr)
		}
		return ReachableResult{}, fmt.Errorf("discovery: tailscale failed: %w", tsErr)
	}

	if lanErr != nil {
		return ReachableResult{}, fmt.Errorf("discovery: lan failed: %w", lanErr)
	}
	return ReachableResult{}, errors.New("discovery: no candidate endpoints provided")
}

// ResolveThreeTierEndpoint probes endpoints in 3-tier order (LAN direct ->
// Tailscale -> E2EE Relay), respecting preferredRoute when pinned to a single
// tier ("lan", "tailscale", or "relay").
func ResolveThreeTierEndpoint(
	ctx context.Context,
	lan *EndpointTarget,
	tailscale *EndpointTarget,
	relay *EndpointTarget,
	preferredRoute string,
	probe ProbeFunc,
	lanTimeout time.Duration,
	tailscaleTimeout time.Duration,
) (ReachableResult, error) {
	if probe == nil {
		return ReachableResult{}, errors.New("discovery: probe function is required")
	}
	if lanTimeout <= 0 {
		lanTimeout = DefaultLANProbeTimeout
	}
	if tailscaleTimeout <= 0 {
		tailscaleTimeout = DefaultTailscaleProbeTimeout
	}

	var plan []probeAttempt
	switch preferredRoute {
	case RouteLAN:
		plan = []probeAttempt{{name: "lan", target: lan, timeout: 0}}
	case RouteTailscale:
		plan = []probeAttempt{{name: "tailscale", target: tailscale, timeout: 0}}
	case RouteRelay:
		plan = []probeAttempt{{name: "relay", target: relay, timeout: 0}}
	default:
		plan = []probeAttempt{
			{name: "lan", target: lan, timeout: lanTimeout},
			{name: "tailscale", target: tailscale, timeout: tailscaleTimeout},
			{name: "relay", target: relay, timeout: 0},
		}
	}

	var errs []error
	tried := 0
	for idx, step := range plan {
		if step.target == nil || step.target.URL == "" {
			continue
		}
		if ctx.Err() != nil {
			return ReachableResult{}, ctx.Err()
		}
		tried++
		stepCtx := ctx
		var cancel context.CancelFunc
		// Only apply a tight failover timeout if there is a remaining candidate behind this one.
		if step.timeout > 0 && hasRemainingTarget(plan[idx+1:]) {
			stepCtx, cancel = context.WithTimeout(ctx, step.timeout)
		}
		start := time.Now()
		err := probe(stepCtx, *step.target)
		rtt := time.Since(start)
		if cancel != nil {
			cancel()
		}
		if err == nil {
			return ReachableResult{Target: *step.target, RTT: rtt}, nil
		}
		errs = append(errs, fmt.Errorf("%s failed: %w", step.name, err))
	}
	if tried == 0 {
		return ReachableResult{}, errors.New("discovery: no candidate endpoints provided")
	}
	return ReachableResult{}, fmt.Errorf("discovery: %w", errors.Join(errs...))
}

type probeAttempt struct {
	name    string
	target  *EndpointTarget
	timeout time.Duration
}

func hasRemainingTarget(rest []probeAttempt) bool {
	for _, s := range rest {
		if s.target != nil && s.target.URL != "" {
			return true
		}
	}
	return false
}
