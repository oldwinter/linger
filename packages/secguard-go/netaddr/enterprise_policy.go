package netaddr

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var (
	// ErrEnterpriseEgressBlocked reports that an outbound target is denied by
	// the configured EnterpriseEgressPolicy.
	ErrEnterpriseEgressBlocked = errors.New("target is blocked by enterprise egress policy")
	// ErrInvalidEnterprisePolicy reports an invalid or unsafe EnterpriseEgressPolicy
	// configuration (such as an unknown mode or a non-private/metadata CIDR).
	ErrInvalidEnterprisePolicy = errors.New("enterprise egress policy configuration is invalid")
)

// EnterpriseNetworkMode selects the outbound egress boundary enforced by
// EnterpriseEgressPolicy.
type EnterpriseNetworkMode string

const (
	// EnterpriseNetworkUnrestricted permits standard SSRF-guarded traffic
	// (public and private) while still blocking cloud IMDS, link-local,
	// zoned, and special ranges.
	EnterpriseNetworkUnrestricted EnterpriseNetworkMode = "unrestricted"
	// EnterpriseNetworkLANAllowlist permits loopback, admin-registered private
	// endpoints, validated private CIDRs, and explicitly allowlisted exact or
	// wildcard domains while blocking unauthorized public IPs/domains and all
	// cloud IMDS/link-local addresses.
	EnterpriseNetworkLANAllowlist EnterpriseNetworkMode = "lan_allowlist"
	// EnterpriseNetworkStrictAirgap blocks 100% of public IPs/domains and cloud
	// IMDS/link-local addresses, permitting only loopback and admin-registered
	// private LAN nodes (such as on-prem inference pool hosts or an internal
	// OIDC IdP) whose addresses pass IsPrivateIP validation.
	EnterpriseNetworkStrictAirgap EnterpriseNetworkMode = "strict_airgap"
)

// privateSupernets lists the authoritative private, loopback, and CGNAT CIDR
// supernets within which enterprise allowlist CIDRs must be strictly contained.
// Link-local ranges (169.254.0.0/16, fe80::/10) and public space are excluded.
var privateSupernets = []netip.Prefix{
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("::1/128"),
}

// EnterpriseEgressPolicy configures enterprise private-LAN egress enforcement
// layered on top of netaddr's baseline SSRF and cloud-IMDS guards.
type EnterpriseEgressPolicy struct {
	// Mode selects unrestricted, lan_allowlist, or strict_airgap enforcement.
	// Empty or unrecognized values fail closed during compilation.
	Mode EnterpriseNetworkMode

	// RegisteredPrivateEndpoints lists admin-registered internal endpoints
	// (bare private IP literals, exact internal hostnames, or host:port pairs)
	// permitted in strict_airgap and lan_allowlist modes. Every IP literal or
	// resolved IP must pass IsPrivateIP (rejecting 169.254.0.0/16, fe80::/10,
	// cloud IMDS, and all public IPs).
	RegisteredPrivateEndpoints []string

	// AllowedDomains lists exact hostnames ("oidc.corp.local") or wildcard
	// subdomains ("*.corp.local") permitted under lan_allowlist. Ignored under
	// strict_airgap.
	AllowedDomains []string

	// AllowedPrivateCIDRs lists validated private IPv4/IPv6 CIDR blocks
	// (for example "10.20.0.0/16" or "192.168.10.0/24") permitted under
	// lan_allowlist. Public CIDRs, link-local ranges, and cloud IMDS CIDRs are
	// rejected during compilation.
	AllowedPrivateCIDRs []string

	// DisallowLoopback disables the default loopback allowance (127.0.0.0/8,
	// ::1, localhost) when set to true.
	DisallowLoopback bool

	// AllowPublicDomains permits explicitly allowlisted AllowedDomains under
	// lan_allowlist to resolve to globally routable public IPs. Default false:
	// lan_allowlist requires resolved IPs to be private LAN addresses. This
	// setting is always ignored in strict_airgap mode, which blocks 100% of
	// public IPs.
	AllowPublicDomains bool

	// LookupNetIP overrides DNS resolution for testing or custom resolvers.
	// Defaults to net.DefaultResolver.LookupNetIP when nil.
	LookupNetIP func(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// EnterpriseClientOptions configures NewEnterpriseHTTPClient.
type EnterpriseClientOptions struct {
	Timeout       time.Duration
	Proxy         func(*http.Request) (*url.URL, error)
	CheckRedirect func(req *http.Request, via []*http.Request) error
}

type registeredEndpoint struct {
	isIP bool
	addr netip.Addr
	host string
	port string // optional; empty matches any port
}

type compiledDomainPattern struct {
	raw        string
	wildcard   bool
	baseDomain string // for "*.corp.local", baseDomain is "corp.local"
}

// CompiledEnterprisePolicy is an immutable, pre-validated enterprise egress
// policy safe for concurrent use across goroutines.
type CompiledEnterprisePolicy struct {
	mode               EnterpriseNetworkMode
	disallowLoopback   bool
	allowPublicDomains bool
	registered         []registeredEndpoint
	domains            []compiledDomainPattern
	privateCIDRs       []netip.Prefix
	lookupNetIP        func(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// ValidatePrivatePrefix verifies that prefix is a valid, canonical IPv4 or IPv6
// CIDR strictly contained within RFC1918, ULA, CGNAT, or loopback space,
// explicitly rejecting public ranges, IPv4-mapped IPv6 ranges, link-local ranges
// (169.254.0.0/16, fe80::/10), and cloud IMDS host prefixes.
func ValidatePrivatePrefix(prefix netip.Prefix) error {
	if !prefix.IsValid() {
		return fmt.Errorf("%w: invalid CIDR prefix", ErrInvalidEnterprisePolicy)
	}
	if prefix.Addr().Zone() != "" {
		return fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrZonedIP)
	}
	if prefix.Addr().Is4In6() {
		return fmt.Errorf("%w: IPv4-mapped IPv6 prefixes are not permitted", ErrInvalidEnterprisePolicy)
	}
	masked := prefix.Masked()
	addr := masked.Addr()
	if addr.Is4() && masked.Bits() == 32 && IsDisallowedMetadataOrSpecial(addr) {
		return fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrDisallowedIP)
	}
	if addr.Is6() && masked.Bits() == 128 && IsDisallowedMetadataOrSpecial(addr) {
		return fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrDisallowedIP)
	}
	for _, super := range privateSupernets {
		if super.Addr().Is4() != addr.Is4() {
			continue
		}
		if super.Contains(addr) && masked.Bits() >= super.Bits() {
			return nil
		}
	}
	if IsDisallowedMetadataOrSpecial(addr) {
		return fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrDisallowedIP)
	}
	return fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrNonPrivateIP)
}

// ValidateDomainPattern validates and normalizes an exact hostname or wildcard
// subdomain pattern ("*.corp.local"). It rejects empty patterns, bare "*",
// cloud metadata hostnames, IP literals, whitespace, and malformed wildcards.
func ValidateDomainPattern(pattern string) (string, error) {
	trimmed := strings.TrimSpace(pattern)
	if trimmed == "" {
		return "", fmt.Errorf("%w: domain pattern is empty", ErrInvalidEnterprisePolicy)
	}
	if hasControlOrSpace(trimmed) {
		return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrInvalidHost)
	}
	normalized := NormalizeHost(trimmed)
	if normalized == "" || normalized == "*" {
		return "", fmt.Errorf("%w: wildcard domain must specify a base domain", ErrInvalidEnterprisePolicy)
	}
	wildcard := false
	base := normalized
	if strings.HasPrefix(normalized, "*.") {
		wildcard = true
		base = strings.TrimPrefix(normalized, "*.")
	}
	if strings.Contains(base, "*") {
		return "", fmt.Errorf("%w: wildcard is only allowed as a single leading '*.' prefix", ErrInvalidEnterprisePolicy)
	}
	if base == "" || strings.HasPrefix(base, ".") || strings.Contains(base, "..") {
		return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrInvalidHost)
	}
	if strings.ContainsAny(base, "/:@?#%\\") {
		return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrInvalidHost)
	}
	if _, err := netip.ParseAddr(base); err == nil {
		return "", fmt.Errorf("%w: domain allowlist pattern must not be an IP literal", ErrInvalidEnterprisePolicy)
	}
	if IsNonCanonicalNumericHost(base) {
		return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrNonCanonicalIP)
	}
	if IsMetadataHostname(base) {
		return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrMetadataHost)
	}
	if wildcard && !strings.Contains(base, ".") {
		return "", fmt.Errorf("%w: wildcard domain must include at least two labels", ErrInvalidEnterprisePolicy)
	}
	labels := strings.Split(base, ".")
	for _, label := range labels {
		if !isValidDNSLabel(label) {
			return "", fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrInvalidHost)
		}
	}
	if wildcard {
		return "*." + base, nil
	}
	return base, nil
}

func isValidDNSLabel(label string) bool {
	if len(label) == 0 || len(label) > 63 {
		return false
	}
	if label[0] == '-' || label[len(label)-1] == '-' {
		return false
	}
	for i := 0; i < len(label); i++ {
		c := label[i]
		isAlpha := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if !isAlpha && !isDigit && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

// MatchDomainPattern reports whether host matches pattern, where pattern is an
// exact hostname ("oidc.corp.local") or a wildcard subdomain ("*.corp.local").
// A wildcard pattern "*.corp.local" matches "a.corp.local" and "a.b.corp.local"
// but does not match "corp.local" itself or "evilcorp.local".
func MatchDomainPattern(pattern, host string) bool {
	normPattern, err := ValidateDomainPattern(pattern)
	if err != nil {
		return false
	}
	if ValidateHostSyntax(host) != nil {
		return false
	}
	normHost := NormalizeHost(host)
	if _, parseErr := netip.ParseAddr(normHost); parseErr == nil {
		return false
	}
	if strings.HasPrefix(normPattern, "*.") {
		base := strings.TrimPrefix(normPattern, "*.")
		return len(normHost) > len(base)+1 && strings.HasSuffix(normHost, "."+base)
	}
	return normHost == normPattern
}

// CompileEnterpriseEgressPolicy validates and compiles policy into an immutable
// CompiledEnterprisePolicy. Invalid modes, cloud metadata endpoints, public
// CIDRs, or non-private registered IP endpoints are rejected fail-closed.
func CompileEnterpriseEgressPolicy(policy EnterpriseEgressPolicy) (*CompiledEnterprisePolicy, error) {
	switch policy.Mode {
	case EnterpriseNetworkUnrestricted, EnterpriseNetworkLANAllowlist, EnterpriseNetworkStrictAirgap:
	default:
		return nil, fmt.Errorf("%w: unsupported network mode %q", ErrInvalidEnterprisePolicy, policy.Mode)
	}

	compiled := &CompiledEnterprisePolicy{
		mode:               policy.Mode,
		disallowLoopback:   policy.DisallowLoopback,
		allowPublicDomains: policy.AllowPublicDomains && policy.Mode == EnterpriseNetworkLANAllowlist,
		lookupNetIP:        policy.LookupNetIP,
	}
	if compiled.lookupNetIP == nil {
		compiled.lookupNetIP = net.DefaultResolver.LookupNetIP
	}

	for _, raw := range policy.RegisteredPrivateEndpoints {
		ep, err := parseRegisteredEndpoint(raw)
		if err != nil {
			return nil, err
		}
		compiled.registered = append(compiled.registered, ep)
	}

	for _, raw := range policy.AllowedDomains {
		norm, err := ValidateDomainPattern(raw)
		if err != nil {
			return nil, err
		}
		if strings.HasPrefix(norm, "*.") {
			compiled.domains = append(compiled.domains, compiledDomainPattern{
				raw:        norm,
				wildcard:   true,
				baseDomain: strings.TrimPrefix(norm, "*."),
			})
		} else {
			compiled.domains = append(compiled.domains, compiledDomainPattern{
				raw:        norm,
				wildcard:   false,
				baseDomain: norm,
			})
		}
	}

	for _, raw := range policy.AllowedPrivateCIDRs {
		trimmed := strings.TrimSpace(raw)
		prefix, err := netip.ParsePrefix(trimmed)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid CIDR %q: %w", ErrInvalidEnterprisePolicy, raw, err)
		}
		if err := ValidatePrivatePrefix(prefix); err != nil {
			return nil, fmt.Errorf("CIDR %q: %w", raw, err)
		}
		compiled.privateCIDRs = append(compiled.privateCIDRs, prefix.Masked())
	}

	return compiled, nil
}

func parseRegisteredEndpoint(raw string) (registeredEndpoint, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint is empty", ErrInvalidEnterprisePolicy)
	}
	if hasControlOrSpace(trimmed) {
		return registeredEndpoint{}, fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrInvalidHost)
	}
	if strings.Contains(trimmed, "%") {
		return registeredEndpoint{}, fmt.Errorf("%w: %w", ErrInvalidEnterprisePolicy, ErrZonedIP)
	}

	host := trimmed
	port := ""

	// Try parsing as a bare IP literal first so unbracketed IPv6 addresses are
	// not misread as host:port.
	if addr, err := netip.ParseAddr(NormalizeHost(trimmed)); err == nil {
		if IsDisallowedMetadataOrSpecial(addr) {
			return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, ErrDisallowedIP)
		}
		if !IsPrivateIP(addr) {
			return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, ErrNonPrivateIP)
		}
		return registeredEndpoint{isIP: true, addr: addr.Unmap()}, nil
	}

	if h, p, splitErr := net.SplitHostPort(trimmed); splitErr == nil {
		portNum, convErr := strconv.Atoi(p)
		if convErr != nil || portNum < 1 || portNum > 65535 {
			return registeredEndpoint{}, fmt.Errorf("%w: invalid port in registered endpoint %q", ErrInvalidEnterprisePolicy, raw)
		}
		host = h
		port = strconv.Itoa(portNum)
	}

	if err := ValidateHostSyntax(host); err != nil {
		return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, err)
	}
	normalized := NormalizeHost(host)
	if addr, err := netip.ParseAddr(normalized); err == nil {
		if IsDisallowedMetadataOrSpecial(addr) {
			return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, ErrDisallowedIP)
		}
		if !IsPrivateIP(addr) {
			return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, ErrNonPrivateIP)
		}
		return registeredEndpoint{isIP: true, addr: addr.Unmap(), port: port}, nil
	}
	if strings.ContainsAny(normalized, "*/@?#\\") {
		return registeredEndpoint{}, fmt.Errorf("%w: registered endpoint %q: %w", ErrInvalidEnterprisePolicy, raw, ErrInvalidHost)
	}
	return registeredEndpoint{isIP: false, host: normalized, port: port}, nil
}

// Mode returns the compiled policy's network mode.
func (c *CompiledEnterprisePolicy) Mode() EnterpriseNetworkMode {
	if c == nil {
		return EnterpriseNetworkStrictAirgap
	}
	return c.mode
}

func (c *CompiledEnterprisePolicy) isLoopbackHost(normHost string) bool {
	if c.disallowLoopback {
		return false
	}
	return normHost == "localhost" || strings.HasSuffix(normHost, ".localhost")
}

func (c *CompiledEnterprisePolicy) isLoopbackAddr(addr netip.Addr) bool {
	if c.disallowLoopback {
		return false
	}
	return addr.Unmap().IsLoopback()
}

func (c *CompiledEnterprisePolicy) matchesRegisteredAddr(addr netip.Addr, port string) bool {
	ip := addr.Unmap()
	for _, ep := range c.registered {
		if !ep.isIP || ep.addr != ip {
			continue
		}
		if ep.port == "" || (port != "" && ep.port == port) {
			return true
		}
	}
	return false
}

func (c *CompiledEnterprisePolicy) matchesRegisteredHost(normHost, port string) bool {
	for _, ep := range c.registered {
		if ep.isIP || ep.host != normHost {
			continue
		}
		if ep.port == "" || (port != "" && ep.port == port) {
			return true
		}
	}
	return false
}

func (c *CompiledEnterprisePolicy) matchesPrivateCIDR(addr netip.Addr) bool {
	ip := addr.Unmap()
	for _, prefix := range c.privateCIDRs {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func (c *CompiledEnterprisePolicy) matchesAllowedDomain(normHost string) bool {
	for _, pat := range c.domains {
		if pat.wildcard {
			if len(normHost) > len(pat.baseDomain)+1 && strings.HasSuffix(normHost, "."+pat.baseDomain) {
				return true
			}
		} else if normHost == pat.baseDomain {
			return true
		}
	}
	return false
}

// CheckAddr validates a single IP address (without port context) against the
// compiled enterprise egress policy. Cloud IMDS, link-local (169.254.0.0/16,
// fe80::/10), zoned, and special ranges are always rejected in every mode.
func (c *CompiledEnterprisePolicy) CheckAddr(addr netip.Addr) error {
	return c.CheckAddrPort(addr, "")
}

// CheckAddrPort validates an IP address and optional port against the compiled
// enterprise egress policy.
func (c *CompiledEnterprisePolicy) CheckAddrPort(addr netip.Addr, port string) error {
	if c == nil {
		return ErrEnterpriseEgressBlocked
	}
	if addr.Zone() != "" {
		return ErrZonedIP
	}
	if IsDisallowedMetadataOrSpecial(addr) {
		return ErrDisallowedIP
	}
	ip := addr.Unmap()
	if c.disallowLoopback && IsLoopbackIP(ip) {
		return fmt.Errorf("%w: loopback IP %s is disallowed", ErrEnterpriseEgressBlocked, ip)
	}

	switch c.mode {
	case EnterpriseNetworkUnrestricted:
		return CheckAddr(ip, PolicyAllowPrivate)
	case EnterpriseNetworkStrictAirgap:
		if !IsPrivateIP(ip) {
			return fmt.Errorf("%w: %w", ErrEnterpriseEgressBlocked, ErrNonPrivateIP)
		}
		if c.isLoopbackAddr(ip) || c.matchesRegisteredAddr(ip, port) {
			return nil
		}
		return fmt.Errorf("%w: private IP %s is not registered for strict airgap egress", ErrEnterpriseEgressBlocked, ip)
	case EnterpriseNetworkLANAllowlist:
		if !IsPrivateIP(ip) {
			return fmt.Errorf("%w: %w", ErrEnterpriseEgressBlocked, ErrNonPrivateIP)
		}
		if c.isLoopbackAddr(ip) || c.matchesRegisteredAddr(ip, port) || c.matchesPrivateCIDR(ip) {
			return nil
		}
		return fmt.Errorf("%w: private IP %s is not in allowed LAN CIDRs or registered endpoints", ErrEnterpriseEgressBlocked, ip)
	default:
		return ErrEnterpriseEgressBlocked
	}
}

// CheckHost validates a target hostname or IP literal (pre-DNS) against the
// compiled enterprise egress policy.
func (c *CompiledEnterprisePolicy) CheckHost(host string) error {
	return c.CheckHostPort(host, "")
}

// CheckHostPort validates a target hostname or IP literal and optional port
// (pre-DNS) against the compiled enterprise egress policy.
func (c *CompiledEnterprisePolicy) CheckHostPort(host, port string) error {
	if c == nil {
		return ErrEnterpriseEgressBlocked
	}
	if err := ValidateHostSyntax(host); err != nil {
		return err
	}
	normHost := NormalizeHost(host)
	if addr, err := netip.ParseAddr(normHost); err == nil {
		return c.CheckAddrPort(addr, port)
	}

	switch c.mode {
	case EnterpriseNetworkUnrestricted:
		return nil
	case EnterpriseNetworkStrictAirgap:
		if c.isLoopbackHost(normHost) || c.matchesRegisteredHost(normHost, port) {
			return nil
		}
		return fmt.Errorf("%w: host %q is not registered for strict airgap egress", ErrEnterpriseEgressBlocked, normHost)
	case EnterpriseNetworkLANAllowlist:
		if c.isLoopbackHost(normHost) || c.matchesRegisteredHost(normHost, port) || c.matchesAllowedDomain(normHost) {
			return nil
		}
		return fmt.Errorf("%w: host %q is not in enterprise LAN allowlist", ErrEnterpriseEgressBlocked, normHost)
	default:
		return ErrEnterpriseEgressBlocked
	}
}

// FilterResolvedAddrs validates host and its DNS-resolved addresses against the
// compiled enterprise egress policy. Under strict_airgap and default
// lan_allowlist, any cloud IMDS address or public IP causes a fail-closed
// rejection, while ordinary link-local IPv6 addresses on dual-stack local hosts
// are filtered out if at least one permitted private IP remains.
func (c *CompiledEnterprisePolicy) FilterResolvedAddrs(host string, addrs []netip.Addr) ([]netip.Addr, error) {
	return c.filterResolvedAddrsPort(host, "", addrs)
}

func (c *CompiledEnterprisePolicy) filterResolvedAddrsPort(host, port string, addrs []netip.Addr) ([]netip.Addr, error) {
	if err := c.CheckHostPort(host, port); err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, errors.New("no IP addresses resolved")
	}
	normHost := NormalizeHost(host)

	switch c.mode {
	case EnterpriseNetworkUnrestricted:
		filtered, err := FilterAddrs(addrs, PolicyAllowPrivate)
		if err != nil {
			return nil, err
		}
		if c.disallowLoopback {
			for _, ip := range filtered {
				if IsLoopbackIP(ip) {
					return nil, fmt.Errorf("%w: host %q resolved to disallowed loopback IP %s", ErrEnterpriseEgressBlocked, normHost, ip)
				}
			}
		}
		return filtered, nil

	case EnterpriseNetworkStrictAirgap:
		isLoopbackName := c.isLoopbackHost(normHost)
		allowed := make([]netip.Addr, 0, len(addrs))
		var firstErr error
		for _, raw := range addrs {
			if raw.Zone() != "" {
				if firstErr == nil {
					firstErr = ErrZonedIP
				}
				continue
			}
			ip := raw.Unmap()
			// Fail closed immediately if DNS returns a cloud IMDS IP or any
			// public IP (prevents DNS rebinding / split-horizon exfiltration).
			if isExplicitCloudIMDS(ip) {
				return nil, ErrDisallowedIP
			}
			if IsPublicIP(ip) {
				return nil, fmt.Errorf("%w: host %q resolved to public IP %s: %w", ErrEnterpriseEgressBlocked, normHost, ip, ErrNonPrivateIP)
			}
			if IsDisallowedMetadataOrSpecial(ip) {
				if firstErr == nil {
					firstErr = ErrDisallowedIP
				}
				continue
			}
			if !IsPrivateIP(ip) {
				return nil, fmt.Errorf("%w: %w", ErrEnterpriseEgressBlocked, ErrNonPrivateIP)
			}
			if c.disallowLoopback && IsLoopbackIP(ip) {
				return nil, fmt.Errorf("%w: host %q resolved to disallowed loopback IP %s", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			if len(c.privateCIDRs) > 0 && !c.isLoopbackAddr(ip) && !c.matchesRegisteredAddr(ip, port) && !c.matchesPrivateCIDR(ip) {
				return nil, fmt.Errorf("%w: host %q resolved to private IP %s outside allowed LAN CIDRs", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			if isLoopbackName && !c.matchesRegisteredHost(normHost, port) && !ip.IsLoopback() {
				return nil, fmt.Errorf("%w: loopback host %q resolved to non-loopback IP %s", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			allowed = append(allowed, ip)
		}
		if len(allowed) == 0 {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, ErrEnterpriseEgressBlocked
		}
		return allowed, nil

	case EnterpriseNetworkLANAllowlist:
		isLoopbackName := c.isLoopbackHost(normHost)
		isDomainAllowlisted := c.matchesAllowedDomain(normHost)
		isRegisteredHost := c.matchesRegisteredHost(normHost, port)
		allowed := make([]netip.Addr, 0, len(addrs))
		var firstErr error
		for _, raw := range addrs {
			if raw.Zone() != "" {
				if firstErr == nil {
					firstErr = ErrZonedIP
				}
				continue
			}
			ip := raw.Unmap()
			if isExplicitCloudIMDS(ip) {
				return nil, ErrDisallowedIP
			}
			if IsDisallowedMetadataOrSpecial(ip) {
				if firstErr == nil {
					firstErr = ErrDisallowedIP
				}
				continue
			}
			if IsPublicIP(ip) {
				if c.allowPublicDomains && isDomainAllowlisted {
					allowed = append(allowed, ip)
					continue
				}
				return nil, fmt.Errorf("%w: host %q resolved to public IP %s: %w", ErrEnterpriseEgressBlocked, normHost, ip, ErrNonPrivateIP)
			}
			if !IsPrivateIP(ip) {
				return nil, fmt.Errorf("%w: %w", ErrEnterpriseEgressBlocked, ErrNonPrivateIP)
			}
			if c.disallowLoopback && IsLoopbackIP(ip) {
				return nil, fmt.Errorf("%w: host %q resolved to disallowed loopback IP %s", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			if isLoopbackName && !isDomainAllowlisted && !isRegisteredHost && !ip.IsLoopback() {
				return nil, fmt.Errorf("%w: loopback host %q resolved to non-loopback IP %s", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			if len(c.privateCIDRs) > 0 && !c.isLoopbackAddr(ip) && !c.matchesRegisteredAddr(ip, port) && !c.matchesPrivateCIDR(ip) {
				return nil, fmt.Errorf("%w: host %q resolved to private IP %s outside allowed LAN CIDRs", ErrEnterpriseEgressBlocked, normHost, ip)
			}
			allowed = append(allowed, ip)
		}
		if len(allowed) == 0 {
			if firstErr != nil {
				return nil, firstErr
			}
			return nil, ErrEnterpriseEgressBlocked
		}
		return allowed, nil

	default:
		return nil, ErrEnterpriseEgressBlocked
	}
}

func isExplicitCloudIMDS(ip netip.Addr) bool {
	if ip == alibabaIMDSAddr || ip == awsIPv6IMDSAddr {
		return true
	}
	// AWS/GCP/Azure IPv4 metadata range 169.254.169.254 (and full link-local IPv4 169.254.0.0/16).
	return ip.Is4() && ip.IsLinkLocalUnicast()
}

// CheckURL validates the host and explicit port of rawURL against the compiled
// enterprise egress policy without performing network I/O.
func (c *CompiledEnterprisePolicy) CheckURL(rawURL string) error {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("%w: invalid URL: %w", ErrEnterpriseEgressBlocked, err)
	}
	host := parsed.Hostname()
	if host == "" {
		return ErrEmptyHost
	}
	return c.CheckHostPort(host, parsed.Port())
}

// DialContext returns a connect-time SSRF and enterprise-egress-guarded dialer
// enforcing the compiled policy on host syntax, allowlists, DNS resolution, and
// the underlying socket connect target via net.Dialer.Control.
func (c *CompiledEnterprisePolicy) DialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if c == nil {
			return nil, ErrEnterpriseEgressBlocked
		}
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if err := c.CheckHostPort(host, port); err != nil {
			return nil, err
		}
		normHost := NormalizeHost(host)

		var targetAddrs []netip.Addr
		if ip, parseErr := netip.ParseAddr(normHost); parseErr == nil {
			if err := c.CheckAddrPort(ip, port); err != nil {
				return nil, err
			}
			targetAddrs = []netip.Addr{ip.Unmap()}
		} else {
			ips, lookupErr := c.lookupNetIP(ctx, "ip", host)
			if lookupErr != nil {
				return nil, lookupErr
			}
			allowed, filterErr := c.filterResolvedAddrsPort(host, port, ips)
			if filterErr != nil {
				return nil, filterErr
			}
			targetAddrs = PreferIPv4(allowed)
		}

		allowedSet := make(map[netip.Addr]struct{}, len(targetAddrs))
		for _, ip := range targetAddrs {
			allowedSet[ip.Unmap()] = struct{}{}
		}

		dialer := &net.Dialer{
			Timeout:   timeout,
			KeepAlive: 30 * time.Second,
			Control: func(_, sockAddr string, _ syscall.RawConn) error {
				addrPort, parseErr := netip.ParseAddrPort(sockAddr)
				if parseErr != nil {
					return ErrDisallowedIP
				}
				ip := addrPort.Addr().Unmap()
				if addrPort.Addr().Zone() != "" {
					return ErrZonedIP
				}
				if IsDisallowedMetadataOrSpecial(ip) {
					return ErrDisallowedIP
				}
				if c.disallowLoopback && IsLoopbackIP(ip) {
					return fmt.Errorf("%w: loopback IP %s is disallowed", ErrEnterpriseEgressBlocked, ip)
				}
				if _, ok := allowedSet[ip]; !ok {
					return ErrEnterpriseEgressBlocked
				}
				if c.mode == EnterpriseNetworkStrictAirgap && !IsPrivateIP(ip) {
					return fmt.Errorf("%w: %w", ErrEnterpriseEgressBlocked, ErrNonPrivateIP)
				}
				return nil
			},
		}

		var lastErr error
		for _, ip := range targetAddrs {
			endpoint := net.JoinHostPort(ip.String(), port)
			conn, dialErr := dialer.DialContext(ctx, network, endpoint)
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

// NewHTTPClient constructs an *http.Client guarded by the compiled enterprise
// egress policy, disabling 3xx redirects and implicit environment proxy
// inheritance by default.
func (c *CompiledEnterprisePolicy) NewHTTPClient(opts EnterpriseClientOptions) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = opts.Proxy
	dialTimeout := opts.Timeout
	if dialTimeout <= 0 {
		dialTimeout = 30 * time.Second
	}
	transport.DialContext = c.DialContext(dialTimeout)
	checkRedirect := opts.CheckRedirect
	if checkRedirect == nil {
		checkRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
	}
	return &http.Client{
		Transport:     transport,
		Timeout:       opts.Timeout,
		CheckRedirect: checkRedirect,
	}
}

// EnterpriseDialContext compiles policy and returns its connect-time guarded
// DialContext function.
func EnterpriseDialContext(policy EnterpriseEgressPolicy, timeout time.Duration) (func(ctx context.Context, network, address string) (net.Conn, error), error) {
	compiled, err := CompileEnterpriseEgressPolicy(policy)
	if err != nil {
		return nil, err
	}
	return compiled.DialContext(timeout), nil
}

// NewEnterpriseHTTPClient compiles policy and constructs an SSRF and
// enterprise-egress-hardened *http.Client.
func NewEnterpriseHTTPClient(policy EnterpriseEgressPolicy, opts EnterpriseClientOptions) (*http.Client, error) {
	compiled, err := CompileEnterpriseEgressPolicy(policy)
	if err != nil {
		return nil, err
	}
	return compiled.NewHTTPClient(opts), nil
}
