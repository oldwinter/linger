package localmodels

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"

	hubnetguard "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/netguard"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

var errHubDialPrivateBlocked = errors.New("hub dial to a private address is not allowed")

type hubDialDeps struct {
	lookup        hubnetguard.LookupNetIPFunc
	hasTUNFakeIP  func() bool
	airgapEnabled func() bool
	rawDial       func(ctx context.Context, network, address string) (net.Conn, error)
}

func validateHubRedirect(target, original *url.URL) error {
	if target == nil || target.Hostname() == "" || target.User != nil {
		return errors.New("hub redirect target is invalid")
	}
	private, err := hubnetguard.ClassifyHost(target.Hostname())
	if err != nil {
		return err
	}
	originLoopback := original != nil && isLoopbackHostname(original.Hostname())
	targetLoopback := isLoopbackHostname(target.Hostname())
	if private && !(originLoopback && targetLoopback) {
		return errors.New("hub redirect to a private address is not allowed")
	}
	if !targetLoopback {
		cleanTarget := netaddr.NormalizeHost(target.Hostname())
		if _, parseErr := netip.ParseAddr(cleanTarget); parseErr != nil {
			if !hubnetguard.IsPublicHostname(target.Hostname()) || validatePublicHTTPSHost(target.Hostname()) != nil {
				return errors.New("hub redirect to a non-public hostname is not allowed")
			}
		}
	}
	switch strings.ToLower(target.Scheme) {
	case "https":
		return nil
	case "http":
		if originLoopback && targetLoopback {
			return nil
		}
		return errors.New("hub redirect must use https")
	default:
		return errors.New("hub redirect scheme is not allowed")
	}
}

func validateHubEndpoint(raw string, allowLoopbackHTTP bool) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return errors.New("hub endpoint is invalid")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Opaque != "" {
		return errors.New("hub endpoint is invalid")
	}
	if allowLoopbackHTTP && isLoopbackHostname(parsed.Hostname()) && (parsed.Scheme == "http" || parsed.Scheme == "https") {
		return nil
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return errors.New("hub endpoint must use https")
	}
	private, err := hubnetguard.ClassifyHost(parsed.Hostname())
	if err != nil {
		return err
	}
	if private {
		return errors.New("hub endpoint must not target a private address")
	}
	cleanHost := netaddr.NormalizeHost(parsed.Hostname())
	if _, parseErr := netip.ParseAddr(cleanHost); parseErr != nil {
		if !hubnetguard.IsPublicHostname(parsed.Hostname()) || validatePublicHTTPSHost(parsed.Hostname()) != nil {
			return errors.New("hub endpoint must use a public hostname")
		}
	}
	return nil
}

func hubWarningCodeForError(ctx context.Context, err error) string {
	switch {
	case errors.Is(err, airgap.ErrBlocked):
		return "HUB_AIRGAP_BLOCKED"
	case errors.Is(err, errHubDialPrivateBlocked) || errors.Is(err, hubnetguard.ErrDisallowedIP) || errors.Is(err, hubnetguard.ErrMetadataHost):
		return "HUB_PRIVATE_ADDRESS_BLOCKED"
	case ctx.Err() != nil || isTimeoutError(err):
		return "HUB_TIMEOUT"
	default:
		return "HUB_UNREACHABLE"
	}
}

func hubErrorCodeFromWarnings(warnings []CustomHubSearchWarning) string {
	if len(warnings) == 0 {
		return "hub_unreachable"
	}
	allPrivateBlocked := true
	allTimeout := true
	for _, warning := range warnings {
		switch warning.Code {
		case "HUB_AIRGAP_BLOCKED":
			return "hub_airgap_blocked"
		case "HUB_PRIVATE_ADDRESS_BLOCKED":
			allTimeout = false
		case "HUB_TIMEOUT":
			allPrivateBlocked = false
		default:
			allPrivateBlocked = false
			allTimeout = false
		}
	}
	if allPrivateBlocked {
		return "hub_private_address_blocked"
	}
	if allTimeout {
		return "hub_timeout"
	}
	return "hub_unreachable"
}

func publicHubDialControl(
	allowedFakeIPs map[netip.Addr]struct{},
	airgapEnabled func() bool,
) func(string, string, syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		if airgapEnabled() {
			return airgap.ErrBlocked
		}
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil {
			return errHubDialPrivateBlocked
		}
		addr := addrPort.Addr()
		if hubnetguard.IsPublicIP(addr) {
			return nil
		}
		if len(allowedFakeIPs) > 0 && hubnetguard.IsTUNFakeIP(addr) {
			if _, ok := allowedFakeIPs[addr.Unmap()]; ok {
				return nil
			}
		}
		return errHubDialPrivateBlocked
	}
}

func publicHubDialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	return publicHubDialContextWithDeps(timeout, hubDialDeps{})
}

func publicHubDialContextWithDeps(
	timeout time.Duration,
	deps hubDialDeps,
) func(ctx context.Context, network, address string) (net.Conn, error) {
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	baseDialer := &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control:   publicHubDialControl(nil, airgapActive),
	}
	rawDial := baseDialer.DialContext
	if deps.rawDial != nil {
		rawDial = deps.rawDial
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgapActive() {
			host, _, _ := net.SplitHostPort(address)
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "model", "model_download", host)
			return nil, airgap.ErrBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		targets, allowedFakeIPs, err := resolvePublicHubAddrs(ctx, host, deps)
		if err != nil {
			return nil, err
		}
		dialFn := rawDial
		if deps.rawDial == nil && len(allowedFakeIPs) > 0 {
			perDial := &net.Dialer{
				Timeout:   timeout,
				KeepAlive: 30 * time.Second,
				Control:   publicHubDialControl(allowedFakeIPs, airgapActive),
			}
			dialFn = perDial.DialContext
		}
		var lastErr error
		for _, ip := range hubnetguard.PreferIPv4(targets) {
			conn, dialErr := dialFn(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		if lastErr == nil {
			return nil, errHubDialPrivateBlocked
		}
		return nil, lastErr
	}
}

func publicHubAddrs(ctx context.Context, host string) ([]netip.Addr, error) {
	addrs, _, err := resolvePublicHubAddrs(ctx, host, hubDialDeps{})
	return addrs, err
}

func resolvePublicHubAddrs(
	ctx context.Context,
	host string,
	deps hubDialDeps,
) ([]netip.Addr, map[netip.Addr]struct{}, error) {
	airgapActive := deps.airgapEnabled
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	if airgapActive() {
		return nil, nil, airgap.ErrBlocked
	}
	cleanHost := netaddr.NormalizeHost(host)
	if cleanHost == "" || strings.Contains(cleanHost, "%") {
		return nil, nil, errHubDialPrivateBlocked
	}
	if ip, err := netip.ParseAddr(cleanHost); err == nil {
		// Literal IPs (including literal 198.18.x.x) are never allowed through
		// the DNS-resolved TUN Fake-IP path.
		if !hubnetguard.IsPublicIP(ip) {
			return nil, nil, errHubDialPrivateBlocked
		}
		return []netip.Addr{ip.Unmap()}, nil, nil
	}
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return nil, nil, errHubDialPrivateBlocked
	}
	if validatePublicHTTPSHost(host) != nil {
		return nil, nil, errHubDialPrivateBlocked
	}
	lookup := deps.lookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupNetIP
	}
	hasTUN := deps.hasTUNFakeIP
	if hasTUN == nil {
		hasTUN = hubnetguard.HasActiveTUNFakeIPInterface
	}
	ips, err := lookup(ctx, "ip", host)
	if err != nil {
		return nil, nil, err
	}
	canUseFakeIP := !airgapActive() && hubnetguard.IsPublicHostname(host)
	var checkedTUN, tunActive bool
	tunOK := func() bool {
		if !checkedTUN {
			checkedTUN = true
			tunActive = hasTUN()
		}
		return tunActive
	}
	allowed := make([]netip.Addr, 0, len(ips))
	var allowedFakeIPs map[netip.Addr]struct{}
	for _, ip := range ips {
		if hubnetguard.IsPublicIP(ip) {
			allowed = append(allowed, ip.Unmap())
			continue
		}
		// Narrow TUN Fake-IP allowance: only for validated non-IP public
		// hostnames resolved via DNS when Air-Gap mode is OFF and this machine
		// currently has an UP non-loopback 198.18.0.0/15 interface.
		if canUseFakeIP && hubnetguard.IsTUNFakeIP(ip) && tunOK() {
			unmapped := ip.Unmap()
			if allowedFakeIPs == nil {
				allowedFakeIPs = make(map[netip.Addr]struct{}, len(ips))
			}
			allowedFakeIPs[unmapped] = struct{}{}
			allowed = append(allowed, unmapped)
		}
	}
	if len(allowed) == 0 {
		return nil, nil, errHubDialPrivateBlocked
	}
	return allowed, allowedFakeIPs, nil
}
