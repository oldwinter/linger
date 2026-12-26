package discovery

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const (
	// DefaultLANProbeTimeout bounds how long mobile waits on LAN before failing over to Tailscale.
	DefaultLANProbeTimeout = 1500 * time.Millisecond
	// DefaultTailscaleProbeTimeout bounds how long mobile waits on Tailscale before failing over to E2EE Relay.
	DefaultTailscaleProbeTimeout = 3000 * time.Millisecond
)

// RoutePreference controls multi-tier transport selection order.
const (
	RouteAuto           = "auto"
	RouteLAN            = "lan"
	RouteTailscale      = "tailscale"
	RouteVPN            = "vpn"
	RouteVirtualLANOnly = "virtual_lan_only"
	RouteSkipVirtualLAN = "skip_virtual_lan"
	RouteRelay          = "relay"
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

// ResolveThreeTierEndpoint probes endpoints in multi-tier order while
// honoring all route preferences ("auto", "lan", "tailscale", "vpn",
// "virtual_lan_only", "skip_virtual_lan", and "relay").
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
	return ResolveFourTierEndpoint(
		ctx,
		lan,
		tailscale,
		nil,
		relay,
		preferredRoute,
		probe,
		lanTimeout,
		tailscaleTimeout,
	)
}

// ResolveFourTierEndpoint probes endpoints in 4-tier order (LAN direct ->
// Tailscale -> Virtual LAN VPN -> E2EE Relay), respecting preferredRoute
// semantics identically to relaytransport.Transport.
func ResolveFourTierEndpoint(
	ctx context.Context,
	lan *EndpointTarget,
	tailscale *EndpointTarget,
	vpn []*EndpointTarget,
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

	var (
		lanTargets       []*EndpointTarget
		tailscaleTargets []*EndpointTarget
		vpnTargets       []*EndpointTarget
	)
	if lan != nil && strings.TrimSpace(lan.URL) != "" {
		switch {
		case strings.EqualFold(strings.TrimSpace(lan.Via), RouteVPN):
			vpnTargets = append(vpnTargets, lan)
		case isTailscaleHostURL(lan.URL):
			tailscaleTargets = append(tailscaleTargets, lan)
		default:
			lanTargets = append(lanTargets, lan)
		}
	}
	if tailscale != nil && strings.TrimSpace(tailscale.URL) != "" {
		if strings.EqualFold(strings.TrimSpace(tailscale.Via), RouteVPN) {
			vpnTargets = append(vpnTargets, tailscale)
		} else {
			tailscaleTargets = append(tailscaleTargets, tailscale)
		}
	}
	for _, entry := range vpn {
		if entry == nil || strings.TrimSpace(entry.URL) == "" {
			continue
		}
		if isTailscaleHostURL(entry.URL) {
			tailscaleTargets = append(tailscaleTargets, entry)
		} else {
			vpnTargets = append(vpnTargets, entry)
		}
	}

	appendTier := func(plan []probeAttempt, name string, targets []*EndpointTarget, timeout time.Duration) []probeAttempt {
		for _, target := range targets {
			plan = append(plan, probeAttempt{name: name, target: target, timeout: timeout})
		}
		return plan
	}

	var plan []probeAttempt
	switch relaytransport.NormalizePreferredRoute(preferredRoute) {
	case RouteLAN:
		plan = appendTier(plan, "lan", lanTargets, lanTimeout)
	case RouteTailscale:
		plan = appendTier(plan, "tailscale", tailscaleTargets, tailscaleTimeout)
	case RouteVPN:
		plan = appendTier(plan, "vpn", vpnTargets, tailscaleTimeout)
	case RouteVirtualLANOnly:
		plan = appendTier(plan, "tailscale", tailscaleTargets, tailscaleTimeout)
		plan = appendTier(plan, "vpn", vpnTargets, tailscaleTimeout)
	case RouteSkipVirtualLAN:
		plan = appendTier(plan, "lan", lanTargets, lanTimeout)
		plan = append(plan, probeAttempt{name: "relay", target: relay, timeout: 0})
	case RouteRelay:
		plan = append(plan, probeAttempt{name: "relay", target: relay, timeout: 0})
	default:
		plan = appendTier(plan, "lan", lanTargets, lanTimeout)
		plan = appendTier(plan, "tailscale", tailscaleTargets, tailscaleTimeout)
		plan = appendTier(plan, "vpn", vpnTargets, tailscaleTimeout)
		plan = append(plan, probeAttempt{name: "relay", target: relay, timeout: 0})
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
