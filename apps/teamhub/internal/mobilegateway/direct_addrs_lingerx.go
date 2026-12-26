// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

package mobilegateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// MaxManualVirtualNetHosts caps host-configured virtual LAN addresses so QR
// pairing payloads and mobile dial candidate lists stay bounded.
const MaxManualVirtualNetHosts = 8

// Errors reported when validating host-configured manual virtual LAN addresses.
var (
	ErrInvalidManualVirtualNetHost  = errors.New("invalid manual virtual LAN host")
	ErrTooManyManualVirtualNetHosts = errors.New("too many manual virtual LAN hosts")
)

// DirectAddrBucket names the 4-bucket classification for OS interface addresses.
type DirectAddrBucket string

const (
	// BucketExcluded contains addresses that must not be advertised.
	BucketExcluded DirectAddrBucket = "excluded"
	// BucketLAN contains addresses on physical local-area network interfaces.
	BucketLAN DirectAddrBucket = "lan"
	// BucketTailscale contains addresses from the Tailscale shared overlay.
	BucketTailscale DirectAddrBucket = "tailscale"
	// BucketVPN contains addresses from accepted virtual-LAN adapters.
	BucketVPN DirectAddrBucket = "vpn"
)

// InterfaceAddrEntry describes one IPv4 address bound to a named OS interface.
type InterfaceAddrEntry struct {
	Name       string
	Address    string
	PrefixBits int
	Internal   bool
}

// DirectAddressBuckets holds the deterministic 4-bucket address classification
// shared with Electron Desktop network discovery.
type DirectAddressBuckets struct {
	LAN       []string
	Tailscale []string
	VPN       []string
	Excluded  []string
}

var (
	excludedVirtualAdapterRe = regexp.MustCompile(`(?i)(?:vmware|vmnet|vmenet|virtualbox|vboxnet|vethernet|hyper-v|wsl|docker|^br-|^veth|virbr|^lxc|^lxd|podman|cni|flannel|mihomo|clash|^bridge|parallels|vnic|npcap|^awdl|^llw|^anpi|^tailscale)`)
	meshVirtualLanAdapterRe  = regexp.MustCompile(`(?i)(?:easytier|^et_|zerotier|^zt|^feth\d|netbird|^wt\d|nebula)`)
	tunnelVirtualLanAdapter  = regexp.MustCompile(`(?i)(?:wireguard|^wg\d|^tun|^tap|^utun)`)
	manualVirtualNetHostRe   = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$`)
	numericLabelsOnlyRe      = regexp.MustCompile(`^[0-9.]+$`)
)

// IsExcludedVirtualAdapter reports whether name matches a VM, container, proxy,
// or non-LAN virtual interface whose RFC 1918 addresses must never be advertised.
func IsExcludedVirtualAdapter(name string) bool {
	trimmed := strings.TrimSpace(name)
	return trimmed != "" && excludedVirtualAdapterRe.MatchString(trimmed)
}

// IsMeshVirtualLanAdapter reports whether name matches a dedicated virtual LAN
// mesh adapter (EasyTier, ZeroTier, NetBird, Nebula).
func IsMeshVirtualLanAdapter(name string) bool {
	trimmed := strings.TrimSpace(name)
	return trimmed != "" && meshVirtualLanAdapterRe.MatchString(trimmed)
}

// IsTunnelVirtualLanAdapter reports whether name matches a generic tunnel
// interface (WireGuard, tun/tap/utun) eligible for VPN when prefix <= 24.
func IsTunnelVirtualLanAdapter(name string) bool {
	trimmed := strings.TrimSpace(name)
	return trimmed != "" && tunnelVirtualLanAdapter.MatchString(trimmed)
}

func isCGNATIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
}

func isBenchmarkOrProxyTunIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19)
}

func isRFC1918IPv4(ip net.IP) bool {
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	return ip4[0] == 10 ||
		(ip4[0] == 192 && ip4[1] == 168) ||
		(ip4[0] == 172 && ip4[1] >= 16 && ip4[1] <= 31)
}

func isLoopbackIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 127
}

func isLinkLocalIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 169 && ip4[1] == 254
}

func isTailscaleManualHost(host string) bool {
	lower := strings.ToLower(strings.TrimSpace(host))
	if strings.HasSuffix(lower, ".ts.net") {
		labels := strings.Split(strings.TrimSuffix(lower, ".ts.net"), ".")
		if len(labels) >= 2 {
			valid := true
			for _, label := range labels {
				if label == "" {
					valid = false
					break
				}
			}
			if valid {
				return true
			}
		}
	}
	if ip := net.ParseIP(lower); ip != nil {
		return isCGNATIPv4(ip)
	}
	return false
}

func lanIPv4Priority(ip string) int {
	if strings.HasPrefix(ip, "192.168.") {
		return 0
	}
	if strings.HasPrefix(ip, "10.") {
		return 1
	}
	if parsed := net.ParseIP(ip); parsed != nil && isRFC1918IPv4(parsed) {
		return 2
	}
	return 3
}

// ClassifyInterfaceEntry classifies a single IPv4 interface address entry into
// one of the 4 buckets and reports whether a VPN hit came from a dedicated mesh
// adapter (ranked ahead of generic tunnel adapters).
func ClassifyInterfaceEntry(entry InterfaceAddrEntry) (bucket DirectAddrBucket, isMesh bool, canonicalIP string) {
	parsed := net.ParseIP(strings.TrimSpace(entry.Address))
	ip := parsed.To4()
	if ip == nil {
		return BucketExcluded, false, ""
	}
	canonicalIP = ip.String()
	if entry.Internal || isLoopbackIPv4(ip) || isLinkLocalIPv4(ip) || isBenchmarkOrProxyTunIPv4(ip) {
		return BucketExcluded, false, canonicalIP
	}
	if isCGNATIPv4(ip) {
		return BucketTailscale, false, canonicalIP
	}
	if !isRFC1918IPv4(ip) {
		return BucketExcluded, false, canonicalIP
	}
	if IsExcludedVirtualAdapter(entry.Name) {
		return BucketExcluded, false, canonicalIP
	}
	if IsMeshVirtualLanAdapter(entry.Name) {
		return BucketVPN, true, canonicalIP
	}
	if IsTunnelVirtualLanAdapter(entry.Name) {
		if entry.PrefixBits >= 1 && entry.PrefixBits <= 24 {
			return BucketVPN, false, canonicalIP
		}
		return BucketExcluded, false, canonicalIP
	}
	return BucketLAN, false, canonicalIP
}

// ClassifyInterfaceEntries classifies OS network interface entries into
// deterministic, deduplicated lan, tailscale, vpn, and excluded buckets.
func ClassifyInterfaceEntries(entries []InterfaceAddrEntry) DirectAddressBuckets {
	lanSet := map[string]struct{}{}
	tailscaleSet := map[string]struct{}{}
	vpnPriority := map[string]int{}
	excludedSet := map[string]struct{}{}

	for _, entry := range entries {
		bucket, isMesh, ip := ClassifyInterfaceEntry(entry)
		if ip == "" {
			continue
		}
		switch bucket {
		case BucketLAN:
			lanSet[ip] = struct{}{}
		case BucketTailscale:
			tailscaleSet[ip] = struct{}{}
		case BucketVPN:
			prio := 1
			if isMesh {
				prio = 0
			}
			if prev, exists := vpnPriority[ip]; !exists || prio < prev {
				vpnPriority[ip] = prio
			}
		default:
			excludedSet[ip] = struct{}{}
		}
	}

	// Ensure buckets are pairwise disjoint: LAN wins over VPN, and accepted
	// addresses are not also reported as excluded.
	for ip := range lanSet {
		delete(vpnPriority, ip)
		delete(excludedSet, ip)
	}
	for ip := range tailscaleSet {
		delete(vpnPriority, ip)
		delete(excludedSet, ip)
	}
	for ip := range vpnPriority {
		delete(excludedSet, ip)
	}

	lan := make([]string, 0, len(lanSet))
	for ip := range lanSet {
		lan = append(lan, ip)
	}
	slices.SortFunc(lan, func(a, b string) int {
		if pa, pb := lanIPv4Priority(a), lanIPv4Priority(b); pa != pb {
			return pa - pb
		}
		return strings.Compare(a, b)
	})

	tailscale := make([]string, 0, len(tailscaleSet))
	for ip := range tailscaleSet {
		tailscale = append(tailscale, ip)
	}
	slices.Sort(tailscale)

	vpn := make([]string, 0, len(vpnPriority))
	for ip := range vpnPriority {
		vpn = append(vpn, ip)
	}
	slices.SortFunc(vpn, func(a, b string) int {
		if pa, pb := vpnPriority[a], vpnPriority[b]; pa != pb {
			return pa - pb
		}
		return strings.Compare(a, b)
	})

	excluded := make([]string, 0, len(excludedSet))
	for ip := range excludedSet {
		excluded = append(excluded, ip)
	}
	slices.Sort(excluded)

	return DirectAddressBuckets{
		LAN:       lan,
		Tailscale: tailscale,
		VPN:       vpn,
		Excluded:  excluded,
	}
}

// collectOSInterfaceEntries reads active non-loopback IPv4 entries from OS
// network interfaces.
func collectOSInterfaceEntries() []InterfaceAddrEntry {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	entries := make([]InterfaceAddrEntry, 0, len(interfaces)*2)
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		internal := iface.Flags&net.FlagLoopback != 0
		ifaceAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range ifaceAddrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipNet.IP.To4()
			if ip4 == nil {
				continue
			}
			ones, bits := ipNet.Mask.Size()
			prefixBits := 0
			if bits == 32 && ones > 0 {
				prefixBits = ones
			}
			entries = append(entries, InterfaceAddrEntry{
				Name:       iface.Name,
				Address:    ip4.String(),
				PrefixBits: prefixBits,
				Internal:   internal,
			})
		}
	}
	return entries
}

func hasASCIIControlChar(raw string) bool {
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return true
		}
	}
	return false
}

// ValidateManualVirtualNetHost validates and normalizes one host-configured
// virtual LAN IPv4 address or hostname.
func ValidateManualVirtualNetHost(raw string) (string, error) {
	if hasASCIIControlChar(raw) {
		return "", fmt.Errorf("%w: %q contains control characters", ErrInvalidManualVirtualNetHost, raw)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 253 {
		return "", fmt.Errorf("%w: empty or too long", ErrInvalidManualVirtualNetHost)
	}
	if !manualVirtualNetHostRe.MatchString(trimmed) {
		return "", fmt.Errorf("%w: %q contains forbidden characters", ErrInvalidManualVirtualNetHost, trimmed)
	}
	if strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("%w: %q contains consecutive dots", ErrInvalidManualVirtualNetHost, trimmed)
	}
	lower := strings.ToLower(trimmed)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") {
		return "", fmt.Errorf("%w: loopback host %q is not allowed", ErrInvalidManualVirtualNetHost, trimmed)
	}
	if numericLabelsOnlyRe.MatchString(lower) {
		ip := net.ParseIP(lower).To4()
		if ip == nil {
			return "", fmt.Errorf("%w: %q is not a valid IPv4 address", ErrInvalidManualVirtualNetHost, trimmed)
		}
		if ip[0] == 0 || ip[0] >= 224 ||
			isLoopbackIPv4(ip) || isLinkLocalIPv4(ip) || isBenchmarkOrProxyTunIPv4(ip) {
			return "", fmt.Errorf("%w: reserved address %q is not allowed", ErrInvalidManualVirtualNetHost, trimmed)
		}
		return ip.String(), nil
	}
	for _, label := range strings.Split(lower, ".") {
		if label == "" || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return "", fmt.Errorf("%w: invalid DNS label in %q", ErrInvalidManualVirtualNetHost, trimmed)
		}
	}
	return lower, nil
}

// ParseManualVirtualNetHosts splits raw text on ASCII commas, Chinese commas
// (U+FF0C), or Unicode whitespace and validates up to MaxManualVirtualNetHosts unique entries.
func ParseManualVirtualNetHosts(raw string) ([]string, error) {
	tokens := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '\uff0c' || unicode.IsSpace(r)
	})
	return ValidateManualVirtualNetHosts(tokens)
}

// ValidateManualVirtualNetHosts validates, normalizes, and deduplicates a
// slice of manual virtual LAN hosts (up to MaxManualVirtualNetHosts).
func ValidateManualVirtualNetHosts(rawHosts []string) ([]string, error) {
	if len(rawHosts) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(rawHosts))
	out := make([]string, 0, min(len(rawHosts), MaxManualVirtualNetHosts))
	for _, item := range rawHosts {
		if hasASCIIControlChar(item) {
			return nil, fmt.Errorf("%w: %q contains control characters", ErrInvalidManualVirtualNetHost, item)
		}
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		host, err := ValidateManualVirtualNetHost(trimmed)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[host]; dup {
			continue
		}
		if len(out) >= MaxManualVirtualNetHosts {
			return nil, fmt.Errorf("%w: maximum is %d", ErrTooManyManualVirtualNetHosts, MaxManualVirtualNetHosts)
		}
		seen[host] = struct{}{}
		out = append(out, host)
	}
	return out, nil
}

// MergeManualVirtualNetHosts merges validated host-configured virtual LAN
// addresses ahead of auto-discovered candidates. Tailscale addresses
// (100.64.0.0/10 or *.ts.net) route into Tailscale; others prepend to VPN.
func MergeManualVirtualNetHosts(buckets DirectAddressBuckets, manualHosts []string) DirectAddressBuckets {
	lan := append([]string{}, buckets.LAN...)
	if lan == nil {
		lan = []string{}
	}
	lanSet := make(map[string]struct{}, len(lan))
	for _, host := range lan {
		lanSet[host] = struct{}{}
	}

	manualTailscale := make([]string, 0, len(manualHosts))
	manualVPN := make([]string, 0, len(manualHosts))
	for _, raw := range manualHosts {
		host, err := ValidateManualVirtualNetHost(raw)
		if err != nil {
			continue
		}
		if isTailscaleManualHost(host) {
			manualTailscale = append(manualTailscale, host)
		} else {
			manualVPN = append(manualVPN, host)
		}
	}

	tailscale := make([]string, 0, len(manualTailscale)+len(buckets.Tailscale))
	seenTailscale := make(map[string]struct{}, len(manualTailscale)+len(buckets.Tailscale))
	for _, host := range append(manualTailscale, buckets.Tailscale...) {
		if _, dup := seenTailscale[host]; dup {
			continue
		}
		seenTailscale[host] = struct{}{}
		tailscale = append(tailscale, host)
	}

	vpn := make([]string, 0, len(manualVPN)+len(buckets.VPN))
	seenVPN := make(map[string]struct{}, len(manualVPN)+len(buckets.VPN))
	for _, host := range append(manualVPN, buckets.VPN...) {
		if _, inLAN := lanSet[host]; inLAN {
			continue
		}
		if _, inTS := seenTailscale[host]; inTS {
			continue
		}
		if _, dup := seenVPN[host]; dup {
			continue
		}
		seenVPN[host] = struct{}{}
		vpn = append(vpn, host)
	}

	excluded := append([]string{}, buckets.Excluded...)
	if excluded == nil {
		excluded = []string{}
	}
	return DirectAddressBuckets{
		LAN:       lan,
		Tailscale: tailscale,
		VPN:       vpn,
		Excluded:  excluded,
	}
}

func buildDirectWebSocketURLs(hosts []string, port int) []string {
	if port <= 0 || len(hosts) == 0 {
		return []string{}
	}
	portStr := strconv.Itoa(port)
	out := make([]string, 0, len(hosts))
	seen := make(map[string]struct{}, len(hosts))
	for _, host := range hosts {
		trimmed := strings.TrimSpace(host)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, "ws://"+net.JoinHostPort(trimmed, portStr))
	}
	return out
}

func directURLsFromNamedAddrsLingerx(addrs []namedInterfaceAddr, port int) []string {
	lan := []string{}
	overlay := []string{}
	seen := map[string]struct{}{}
	portStr := strconv.Itoa(port)
	for _, entry := range addrs {
		ipNet, ok := entry.addr.(*net.IPNet)
		if !ok {
			continue
		}
		ip4 := ipNet.IP.To4()
		if ip4 == nil {
			continue
		}
		ones, bits := ipNet.Mask.Size()
		prefixBits := 0
		if bits == 32 && ones > 0 {
			prefixBits = ones
		}
		bucket, _, host := ClassifyInterfaceEntry(InterfaceAddrEntry{
			Name:       entry.ifaceName,
			Address:    ip4.String(),
			PrefixBits: prefixBits,
			Internal:   false,
		})
		if bucket != BucketLAN && bucket != BucketTailscale {
			continue
		}
		if _, dup := seen[host]; dup {
			continue
		}
		seen[host] = struct{}{}
		origin := "ws://" + net.JoinHostPort(host, portStr)
		if bucket == BucketLAN {
			lan = append(lan, origin)
		} else {
			overlay = append(overlay, origin)
		}
	}
	return append(lan, overlay...)
}

func classifyDirectEndpointURLsLingerx(endpoints []string) ([]string, []string) {
	lan := []string{}
	tailscale := []string{}
	seen := map[string]struct{}{}
	for _, raw := range endpoints {
		parsed, err := url.Parse(raw)
		if err != nil {
			continue
		}
		host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
		if host == "" {
			continue
		}
		if _, dup := seen[host]; dup {
			continue
		}
		ip := net.ParseIP(host).To4()
		if ip != nil {
			canon := ip.String()
			if _, dup := seen[canon]; dup {
				continue
			}
			seen[canon] = struct{}{}
			switch {
			case isRFC1918IPv4(ip):
				lan = append(lan, canon)
			case isCGNATIPv4(ip):
				tailscale = append(tailscale, canon)
			}
			continue
		}
		if isTailscaleManualHost(host) {
			seen[host] = struct{}{}
			tailscale = append(tailscale, host)
		}
	}
	return lan, tailscale
}

type persistedManualVirtualNetHosts struct {
	Hosts []string `json:"hosts"`
}

func loadManualVirtualNetHostsFile(path string) []string {
	if strings.TrimSpace(path) == "" {
		return []string{}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return []string{}
	}
	var payload persistedManualVirtualNetHosts
	if err := json.Unmarshal(raw, &payload); err != nil {
		return []string{}
	}
	validated, err := ValidateManualVirtualNetHosts(payload.Hosts)
	if err != nil {
		return []string{}
	}
	return validated
}

func saveManualVirtualNetHostsFile(path string, hosts []string) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	encoded, err := json.Marshal(persistedManualVirtualNetHosts{Hosts: hosts})
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".mobile-virtual-net-hosts-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
