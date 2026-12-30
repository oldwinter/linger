// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package mobilegateway

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	tunnelPath       = "/v1/intranet-tunnel"
	tunnelDenied     = "TARGET_DENIED"
	tunnelAirgap     = "AIRGAP_BLOCKED"
	tunnelDialFailed = "DIAL_FAILED"
)

var (
	errTunnelDenied = errors.New("intranet destination denied")
	tunnelLabel     = regexp.MustCompile("^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
)

type tunnelTarget struct {
	host string
	port uint16
}

func (t tunnelTarget) address() string {
	return net.JoinHostPort(t.host, strconv.Itoa(int(t.port)))
}

func (t tunnelTarget) permitted(cfg TunnelConfig) bool {
	if !cfg.Enabled || forbiddenTunnelPort(t.port) {
		return false
	}
	switch t.port {
	case 80, 443, 3000, 5173:
		return true
	}
	return (t.port >= 8000 && t.port <= 9999) || slices.Contains(cfg.Allowlist, t.address())
}

func forbiddenTunnelPort(p uint16) bool {
	switch p {
	case 0, 22, 23, 135, 139, 445, 3306, 3389, 5432, 6379, 2375, 2376, 27017:
		return true
	}
	return false
}

// Keep syntax separate from permission so even a denied literal or port can
// be audited. Never retain raw query strings or malformed destinations.
func parseTunnelTarget(raw string) (tunnelTarget, bool) {
	host, port, err := net.SplitHostPort(raw)
	if err != nil || len(host) == 0 || len(host) > 253 || len(port) > 5 || strings.ContainsAny(raw, "[]") {
		return tunnelTarget{}, false
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil || strconv.FormatUint(p, 10) != port {
		return tunnelTarget{}, false
	}
	for _, label := range strings.Split(host, ".") {
		if !tunnelLabel.MatchString(label) {
			return tunnelTarget{}, false
		}
	}
	return tunnelTarget{strings.ToLower(host), uint16(p)}, true
}

func (m *tunnelManager) validTarget(t tunnelTarget) bool {
	if forbiddenTunnelPort(t.port) || netaddr.ValidateHostSyntax(t.host) != nil ||
		t.host == "localhost" || strings.HasSuffix(t.host, ".localhost") {
		return false
	}
	if ip, err := netip.ParseAddr(t.host); err == nil {
		return m.privatePeer(ip)
	}
	return true
}

// Check live interfaces on every dial, including after a VPN or DHCP change.
// An incomplete view of the machine's addresses is not safe to use.
func (m *tunnelManager) privatePeer(ip netip.Addr) bool {
	if !ip.Is4() || !ip.IsPrivate() || netaddr.IsDisallowedMetadataOrSpecial(ip) {
		return false
	}
	addrs, err := m.interfaces()
	if err != nil || len(addrs) == 0 {
		return false
	}
	for _, addr := range addrs {
		var local net.IP
		switch a := addr.(type) {
		case *net.IPNet:
			local = a.IP
			if local.To4() == nil {
				continue
			}
			if len(a.Mask) != net.IPv4len && len(a.Mask) != net.IPv6len {
				return false
			}
			mask4 := a.Mask[len(a.Mask)-net.IPv4len:]
			if ones, bits := mask4.Size(); bits == 32 && ones < 31 && a.Contains(net.IP(ip.AsSlice())) {
				// Do not target the directed broadcast of a directly attached network.
				b := ip.As4()
				broadcast := true
				for i, octet := range b {
					if octet|mask4[i] != 0xff {
						broadcast = false
						break
					}
				}
				if broadcast {
					return false
				}
			}
		case *net.IPAddr:
			local = a.IP
		default:
			return false
		}
		if local.Equal(net.IP(ip.AsSlice())) {
			return false
		}
	}
	return true
}

type tunnelControl func(string, string, syscall.RawConn) error

// Control receives the numeric address selected by net.Dialer immediately
// before connect. Check both the pinned endpoint and the current host policy.
func (g *Gateway) tunnelControl(ctx context.Context, peer netip.AddrPort) tunnelControl {
	return func(network, address string, _ syscall.RawConn) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if g.IsAirGapped() || airgap.CheckHost(peer.Addr().String()) != nil {
			return airgap.ErrBlocked
		}
		actual, err := netip.ParseAddrPort(address)
		if err != nil || network != "tcp4" || !g.tunnels.privatePeer(actual.Addr()) ||
			actual != peer || forbiddenTunnelPort(actual.Port()) {
			return errTunnelDenied
		}
		return ctx.Err()
	}
}

func dialTunnelPeer(ctx context.Context, addr string, control tunnelControl) (net.Conn, error) {
	d := net.Dialer{Control: control, Timeout: 15 * time.Second}
	return d.DialContext(ctx, "tcp4", addr)
}

func (g *Gateway) connectTunnel(ctx context.Context, t tunnelTarget) (net.Conn, netip.Addr, string) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var ip netip.Addr
	if g.IsAirGapped() || airgap.CheckHost(t.host) != nil {
		return nil, ip, tunnelAirgap
	}
	ip, err := netip.ParseAddr(t.host)
	if err != nil {
		// Resolve once, reject mixed answers, then dial only a pinned IP. This
		// also prevents Happy Eyeballs from making an unchecked second attempt.
		answers, lookupErr := g.tunnels.lookup(ctx, "ip4", t.host)
		if lookupErr != nil || len(answers) == 0 {
			return nil, ip, tunnelDialFailed
		}
		for _, answer := range answers {
			if !g.tunnels.privatePeer(answer) {
				return nil, answer, tunnelDenied
			}
		}
		ip = answers[0]
	}
	if !g.tunnels.privatePeer(ip) || forbiddenTunnelPort(t.port) {
		return nil, ip, tunnelDenied
	}
	peer := netip.AddrPortFrom(ip, t.port)
	conn, err := g.tunnels.dial(ctx, peer.String(), g.tunnelControl(ctx, peer))
	switch {
	case errors.Is(err, airgap.ErrBlocked):
		return nil, ip, tunnelAirgap
	case errors.Is(err, errTunnelDenied):
		return nil, ip, tunnelDenied
	case err != nil:
		return nil, ip, tunnelDialFailed
	}
	return conn, ip, ""
}
