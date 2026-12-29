package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	maxOMLXUserSettingsBytes = 256 << 10

	windowsErrorAccessDenied      syscall.Errno = 5
	windowsErrorConnectionRefused syscall.Errno = 1225
	windowsWSAEACCES              syscall.Errno = 10013
)

type omlxLocalhostFamilyDetector func() (hasIPv4, hasIPv6 bool)

type omlxLoopbackDialFunc func(ctx context.Context, timeout time.Duration, network, addr string) (net.Conn, error)

type omlxUserSettingsDoc struct {
	Server struct {
		Host string `json:"host"`
		Port int    `json:"port"`
	} `json:"server"`
	Auth struct {
		APIKey string `json:"api_key"`
	} `json:"auth"`
}

func readUserOMLXSettings(homeDir string) (omlxUserSettingsDoc, bool) {
	if strings.TrimSpace(homeDir) == "" {
		return omlxUserSettingsDoc{}, false
	}
	path := filepath.Join(filepath.Clean(homeDir), ".omlx", "settings.json")
	file, err := os.Open(path)
	if err != nil {
		return omlxUserSettingsDoc{}, false
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxOMLXUserSettingsBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxOMLXUserSettingsBytes {
		return omlxUserSettingsDoc{}, false
	}
	var doc omlxUserSettingsDoc
	if err := json.Unmarshal(data, &doc); err != nil {
		return omlxUserSettingsDoc{}, false
	}
	return doc, true
}

func resolvedOMLXProbeBaseURL(validatedEndpoint, connectedHost string) string {
	trimmedHost := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(connectedHost), "]"), "[")
	if trimmedHost == "" {
		return ""
	}
	ip := net.ParseIP(trimmedHost)
	if ip == nil || !ip.IsLoopback() {
		return ""
	}
	parsed, ok := parseLoopbackHTTPURL(validatedEndpoint, true)
	if !ok {
		return ""
	}
	hostLiteral := ip.String()
	if ip4 := ip.To4(); ip4 != nil {
		hostLiteral = ip4.String()
	}
	basePath := strings.TrimSuffix(parsed.Path, "/health")
	return parsed.Scheme + "://" + net.JoinHostPort(hostLiteral, parsed.Port()) + basePath
}

func detectOMLXLocalhostFamilies() (bool, bool) {
	return detectOMLXLocalhostFamiliesFromAddrs(net.InterfaceAddrs)
}

func detectOMLXLocalhostFamiliesFromAddrs(listAddrs func() ([]net.Addr, error)) (bool, bool) {
	if listAddrs == nil {
		return true, true
	}
	addrs, err := listAddrs()
	if err != nil {
		return true, true
	}
	var hasV4, hasV6 bool
	for _, addr := range addrs {
		var ip net.IP
		switch v := addr.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil || !ip.IsLoopback() {
			continue
		}
		if ip4 := ip.To4(); ip4 != nil {
			if ip4.Equal(net.IPv4(127, 0, 0, 1)) {
				hasV4 = true
			}
		} else if ip.Equal(net.IPv6loopback) {
			hasV6 = true
		}
	}
	return normalizeOMLXLocalhostFamilies(hasV4, hasV6)
}

func normalizeOMLXLocalhostFamilies(hasV4, hasV6 bool) (bool, bool) {
	if !hasV4 && !hasV6 {
		return true, true
	}
	return hasV4, hasV6
}

func resolveOMLXLocalhostFamilies(detect omlxLocalhostFamilyDetector) (bool, bool) {
	if detect == nil {
		return detectOMLXLocalhostFamilies()
	}
	return normalizeOMLXLocalhostFamilies(detect())
}

type omlxLoopbackDialCandidate struct {
	network string
	addr    string
	ip      string
}

func dialOMLXDiscoveryLoopback(timeout time.Duration, onConnected func(string)) func(ctx context.Context, network, address string) (net.Conn, error) {
	return dialOMLXDiscoveryLoopbackWithHooks(timeout, nil, nil, onConnected)
}

func dialOMLXDiscoveryLoopbackWithHooks(
	timeout time.Duration,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
	onConnected func(string),
) func(ctx context.Context, network, address string) (net.Conn, error) {
	baseTimeout := timeout
	if baseTimeout <= 0 {
		baseTimeout = 5 * time.Second
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		switch network {
		case "tcp", "tcp4", "tcp6":
		default:
			return nil, fmt.Errorf("unsupported loopback dial network %q", network)
		}
		host, portStr, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("invalid loopback dial target %q: %w", address, err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("invalid loopback dial port %q", portStr)
		}
		if !isLoopbackHost(host) {
			return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
		}
		trimmedHost := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(host), "]"), "[")
		var candidates []omlxLoopbackDialCandidate
		if ip := net.ParseIP(trimmedHost); ip != nil {
			if !ip.IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
			}
			if !strings.Contains(trimmedHost, ":") {
				ip4 := ip.To4()
				if ip4 == nil {
					return nil, fmt.Errorf("invalid IPv4 loopback dial target %q", host)
				}
				candNet := "tcp4"
				if network == "tcp6" {
					candNet = "tcp6"
				}
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: candNet,
					addr:    net.JoinHostPort(ip4.String(), portStr),
					ip:      ip4.String(),
				})
			} else if ip4 := ip.To4(); ip4 != nil {
				candNet := "tcp4"
				if network == "tcp6" {
					candNet = "tcp6"
				}
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: candNet,
					addr:    net.JoinHostPort(ip4.String(), portStr),
					ip:      ip4.String(),
				})
			} else {
				candNet := "tcp6"
				if network == "tcp4" {
					candNet = "tcp4"
				}
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: candNet,
					addr:    net.JoinHostPort(ip.String(), portStr),
					ip:      ip.String(),
				})
			}
		} else if strings.EqualFold(trimmedHost, "localhost") {
			switch network {
			case "tcp4":
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: "tcp4",
					addr:    net.JoinHostPort("127.0.0.1", portStr),
					ip:      "127.0.0.1",
				})
			case "tcp6":
				candidates = append(candidates, omlxLoopbackDialCandidate{
					network: "tcp6",
					addr:    net.JoinHostPort("::1", portStr),
					ip:      "::1",
				})
			default:
				hasV4, hasV6 := resolveOMLXLocalhostFamilies(detectFamilies)
				if hasV4 {
					candidates = append(candidates, omlxLoopbackDialCandidate{
						network: "tcp4",
						addr:    net.JoinHostPort("127.0.0.1", portStr),
						ip:      "127.0.0.1",
					})
				}
				if hasV6 {
					candidates = append(candidates, omlxLoopbackDialCandidate{
						network: "tcp6",
						addr:    net.JoinHostPort("::1", portStr),
						ip:      "::1",
					})
				}
			}
		}
		if len(candidates) == 0 {
			return nil, fmt.Errorf("loopback host %q resolved to no loopback candidates", host)
		}

		var dialErrs []error
		for idx, cand := range candidates {
			if idx > 0 {
				if ctxErr := ctx.Err(); ctxErr != nil {
					dialErrs = append(dialErrs, ctxErr)
					break
				}
			}
			stepTimeout := baseTimeout
			if dl, ok := ctx.Deadline(); ok {
				rem := time.Until(dl)
				if rem <= 0 {
					stepTimeout = 1 * time.Nanosecond
				} else if rem < stepTimeout {
					stepTimeout = rem
				}
			}
			if remainingCandidates := len(candidates) - idx; remainingCandidates > 1 && stepTimeout > 1*time.Nanosecond {
				if split := stepTimeout / time.Duration(remainingCandidates); split > 0 {
					stepTimeout = split
				}
			}
			var conn net.Conn
			var dialErr error
			if rawDial != nil {
				conn, dialErr = rawDial(ctx, stepTimeout, cand.network, cand.addr)
			} else {
				dialer := net.Dialer{Timeout: stepTimeout}
				conn, dialErr = dialer.DialContext(ctx, cand.network, cand.addr)
			}
			if dialErr == nil {
				if onConnected != nil {
					onConnected(cand.ip)
				}
				return conn, nil
			}
			dialErrs = append(dialErrs, dialErr)
		}
		if len(dialErrs) == 1 {
			return nil, dialErrs[0]
		}
		return nil, errors.Join(dialErrs...)
	}
}

func wrapOneShotOMLXDiscoveryHTTPClientWithHooks(
	base *http.Client,
	timeout time.Duration,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
	onConnected func(string),
) *http.Client {
	client := wrapOneShotDirectLoopbackHTTPClient(base, timeout)
	if tr, ok := client.Transport.(*http.Transport); ok && tr != nil {
		hasCustomDial := false
		if base != nil {
			if baseTr, ok := base.Transport.(*http.Transport); ok && baseTr != nil && baseTr.DialContext != nil {
				hasCustomDial = true
			}
		}
		if !hasCustomDial {
			tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(timeout, detectFamilies, rawDial, onConnected)
		}
	}
	return client
}

func ensureOMLXDiscoveryLoopbackHTTPClientWithHooks(
	base *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) *http.Client {
	if base == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = nil
		tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		return &http.Client{Transport: tr}
	}
	if base.Transport == nil {
		cloned := *base
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.Proxy = nil
		tr.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		cloned.Transport = tr
		return &cloned
	}
	if tr, ok := base.Transport.(*http.Transport); ok && tr != nil && tr.DialContext == nil {
		cloned := *base
		trClone := tr.Clone()
		trClone.Proxy = nil
		trClone.DialContext = dialOMLXDiscoveryLoopbackWithHooks(0, detectFamilies, rawDial, nil)
		cloned.Transport = trClone
		return &cloned
	}
	return base
}

type omlxDialTarget struct {
	hasTarget bool
	endpoint  string
	ip        net.IP
	isIPv4    bool
	port      int
}

type omlxRefusalBranchEvidence struct {
	sawTCPDial        bool
	dialIsIPv4        bool
	sawConnectSyscall bool
}

type omlxRefusedFamilies struct {
	refusedIPv4 bool
	refusedIPv6 bool
	deniedIPv6  bool
}

func canonicalOMLXProbeURL(parsed *url.URL) (string, bool) {
	if parsed == nil {
		return "", false
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return "", false
	}
	host := parsed.Hostname()
	if strings.HasPrefix(parsed.Host, "[") && !strings.Contains(host, ":") {
		return "", false
	}
	var canonicalHost string
	if strings.EqualFold(host, "localhost") {
		canonicalHost = "localhost"
	} else {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return "", false
		}
		if ip4 := ip.To4(); ip4 != nil {
			canonicalHost = ip4.String()
		} else {
			canonicalHost = ip.String()
		}
	}
	return parsed.Scheme + "://" + net.JoinHostPort(canonicalHost, strconv.Itoa(port)) + parsed.Path, true
}

func canonicalOMLXLoopbackURL(rawURL string) string {
	parsed, ok := parseLoopbackHTTPURL(rawURL, true)
	if !ok {
		return ""
	}
	canonical, ok := canonicalOMLXProbeURL(parsed)
	if !ok {
		return ""
	}
	return canonical
}

func parseOMLXDialTarget(targetEndpoint string) (omlxDialTarget, bool) {
	if strings.TrimSpace(targetEndpoint) == "" {
		return omlxDialTarget{}, true
	}
	parsed, ok := parseLoopbackHTTPURL(targetEndpoint, true)
	if !ok {
		return omlxDialTarget{}, false
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65535 {
		return omlxDialTarget{}, false
	}
	canonicalEndpoint, ok := canonicalOMLXProbeURL(parsed)
	if !ok {
		return omlxDialTarget{}, false
	}
	host := parsed.Hostname()
	var ip net.IP
	isIPv4 := false
	if !strings.EqualFold(host, "localhost") {
		ip = net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return omlxDialTarget{}, false
		}
		if ip4 := ip.To4(); ip4 != nil {
			ip = ip4
			isIPv4 = true
		}
	}
	return omlxDialTarget{
		hasTarget: true,
		endpoint:  canonicalEndpoint,
		ip:        ip,
		isIPv4:    isIPv4,
		port:      port,
	}, true
}

func isOMLXProbeConnRefusedForOS(err error, goos string) bool {
	return isOMLXProbeConnRefusedAtEndpointForOS(err, "", goos)
}

func isOMLXProbeConnRefusedAtEndpointForOS(err error, targetEndpoint, goos string) bool {
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(targetEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = detectOMLXLocalhostFamilies()
	}
	return isOMLXProbeConnRefusedAtEndpointWithFamilies(err, targetEndpoint, goos, needV4, needV6)
}

func isOMLXProbeConnRefusedAtEndpointWithFamilies(err error, targetEndpoint, goos string, needV4, needV6 bool) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) ||
		errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, os.ErrDeadlineExceeded) ||
		errors.Is(err, syscall.ETIMEDOUT) ||
		errors.Is(err, windowsWSAETIMEDOUT) {
		return false
	}
	target, ok := parseOMLXDialTarget(targetEndpoint)
	if !ok {
		return false
	}
	if !needV4 && !needV6 {
		needV4, needV6 = true, true
	}
	allowDeniedIPv6 := target.hasTarget && target.ip == nil && needV4 && needV6
	var families omlxRefusedFamilies
	if !walkOMLXConnRefusedBranch(err, goos, target, allowDeniedIPv6, omlxRefusalBranchEvidence{}, &families, 0) {
		return false
	}
	if target.hasTarget && target.ip == nil {
		if families.refusedIPv6 && families.deniedIPv6 {
			return false
		}
		if needV4 && !families.refusedIPv4 {
			return false
		}
		if needV6 && !families.refusedIPv6 && !(needV4 && families.refusedIPv4 && families.deniedIPv6) {
			return false
		}
	}
	return true
}

func walkOMLXConnRefusedBranch(cur error, goos string, target omlxDialTarget, allowDeniedIPv6 bool, ev omlxRefusalBranchEvidence, families *omlxRefusedFamilies, depth int) bool {
	if cur == nil || depth > 64 {
		return false
	}
	if tc, ok := any(cur).(interface{ Timeout() bool }); ok && tc.Timeout() {
		return false
	}
	switch node := any(cur).(type) {
	case *url.Error:
		if node == nil || ev.sawTCPDial || ev.sawConnectSyscall || node.Err == nil {
			return false
		}
		if node.URL != "" {
			parsedURL, ok := parseLoopbackHTTPURL(node.URL, true)
			if !ok {
				return false
			}
			canonicalNodeURL, ok := canonicalOMLXProbeURL(parsedURL)
			if !ok {
				return false
			}
			if target.hasTarget && canonicalNodeURL != target.endpoint {
				return false
			}
		}
		return walkOMLXConnRefusedBranch(node.Err, goos, target, allowDeniedIPv6, ev, families, depth+1)
	case *net.OpError:
		if node == nil || ev.sawTCPDial || ev.sawConnectSyscall || node.Op != "dial" || node.Err == nil {
			return false
		}
		isIPv4, matched := matchesOMLXLoopbackDialOp(node.Net, node.Addr, target)
		if !matched {
			return false
		}
		ev.sawTCPDial = true
		ev.dialIsIPv4 = isIPv4
		return walkOMLXConnRefusedBranch(node.Err, goos, target, allowDeniedIPv6, ev, families, depth+1)
	case *os.SyscallError:
		if node == nil || !ev.sawTCPDial || ev.sawConnectSyscall || !isOMLXDialSyscallName(node.Syscall) || node.Err == nil {
			return false
		}
		ev.sawConnectSyscall = true
		return walkOMLXConnRefusedBranch(node.Err, goos, target, allowDeniedIPv6, ev, families, depth+1)
	case *os.PathError, *os.LinkError, *net.DNSError, *net.AddrError, net.InvalidAddrError, *net.ParseError:
		return false
	case syscall.Errno:
		if !ev.sawTCPDial || !ev.sawConnectSyscall {
			return false
		}
		if isOMLXRefusedErrno(node, goos) {
			if families != nil {
				if ev.dialIsIPv4 {
					families.refusedIPv4 = true
				} else {
					families.refusedIPv6 = true
				}
			}
			return true
		}
		if allowDeniedIPv6 && !ev.dialIsIPv4 && isOMLXAccessDeniedErrno(node, goos) {
			if families != nil {
				families.deniedIPv6 = true
			}
			return true
		}
		return false
	}
	if ev.sawConnectSyscall {
		return false
	}
	if mu, ok := cur.(interface{ Unwrap() []error }); ok {
		children := mu.Unwrap()
		nonNilChildren := 0
		for _, child := range children {
			if child == nil {
				continue
			}
			nonNilChildren++
			if !walkOMLXConnRefusedBranch(child, goos, target, allowDeniedIPv6, ev, families, depth+1) {
				return false
			}
		}
		return nonNilChildren > 0
	}
	if ev.sawTCPDial || ev.sawConnectSyscall {
		return false
	}
	if su, ok := cur.(interface{ Unwrap() error }); ok {
		if next := su.Unwrap(); next != nil {
			return walkOMLXConnRefusedBranch(next, goos, target, allowDeniedIPv6, ev, families, depth+1)
		}
	}
	return false
}

func isOMLXTCPNetworkForFamily(network string, isIPv4 bool) bool {
	switch network {
	case "tcp":
		return true
	case "tcp4":
		return isIPv4
	case "tcp6":
		return !isIPv4
	default:
		return false
	}
}

func extractOMLXDialTCPAddr(addr net.Addr) (net.IP, bool, int, bool) {
	if addr == nil {
		return nil, false, 0, false
	}
	if tcpAddr, ok := addr.(*net.TCPAddr); ok {
		if tcpAddr == nil || tcpAddr.IP == nil || !tcpAddr.IP.IsLoopback() || tcpAddr.Port <= 0 || tcpAddr.Port > 65535 {
			return nil, false, 0, false
		}
		if ip4 := tcpAddr.IP.To4(); ip4 != nil {
			if tcpAddr.Zone != "" {
				return nil, false, 0, false
			}
			return ip4, true, tcpAddr.Port, true
		}
		return tcpAddr.IP, false, tcpAddr.Port, true
	}
	host, portStr, err := net.SplitHostPort(addr.String())
	if err != nil || host == "" {
		return nil, false, 0, false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, false, 0, false
	}
	hasZone := false
	if zoneIdx := strings.IndexByte(host, '%'); zoneIdx >= 0 {
		if zoneIdx == len(host)-1 {
			return nil, false, 0, false
		}
		hasZone = true
		host = host[:zoneIdx]
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return nil, false, 0, false
	}
	if strings.Contains(host, ":") {
		if ip.To4() != nil {
			return nil, false, 0, false
		}
		return ip, false, port, true
	}
	ip4 := ip.To4()
	if ip4 == nil || hasZone {
		return nil, false, 0, false
	}
	return ip4, true, port, true
}

func matchesOMLXLoopbackDialOp(opNet string, addr net.Addr, target omlxDialTarget) (bool, bool) {
	ip, isIPv4, port, ok := extractOMLXDialTCPAddr(addr)
	if !ok {
		return false, false
	}
	if !isOMLXTCPNetworkForFamily(opNet, isIPv4) || !isOMLXTCPNetworkForFamily(addr.Network(), isIPv4) {
		return false, false
	}
	if !target.hasTarget {
		return isIPv4, true
	}
	if port != target.port {
		return false, false
	}
	if target.ip != nil {
		return isIPv4, isIPv4 == target.isIPv4 && ip.Equal(target.ip)
	}
	if isIPv4 {
		return true, ip.Equal(net.IPv4(127, 0, 0, 1))
	}
	return false, ip.Equal(net.IPv6loopback)
}

func isOMLXRefusedErrno(errno syscall.Errno, goos string) bool {
	if errno == syscall.ECONNREFUSED || errno == wsaeConnRefused {
		return true
	}
	return goos == "windows" && errno == windowsErrorConnectionRefused
}

func isOMLXAccessDeniedErrno(errno syscall.Errno, goos string) bool {
	if errno == syscall.EACCES || errno == syscall.EPERM || errno == windowsWSAEACCES {
		return true
	}
	return goos == "windows" && errno == windowsErrorAccessDenied
}

func isOMLXDialSyscallName(name string) bool {
	return strings.EqualFold(name, "connect") || strings.EqualFold(name, "connectex")
}

func pickFreeLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = ln.Close() }()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || addr.Port <= 0 {
		return 0, errors.New("unexpected loopback listener address")
	}
	return addr.Port, nil
}
