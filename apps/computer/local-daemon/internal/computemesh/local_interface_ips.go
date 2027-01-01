package computemesh

import (
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const defaultLocalInterfaceIPCacheTTL = 2 * time.Second

type localInterfaceIPCache struct {
	mu          sync.RWMutex
	ttl         time.Duration
	nowFn       func() time.Time
	addrsFn     func() ([]net.Addr, error)
	cachedAddrs map[netip.Addr]struct{}
	cachedAt    time.Time
	hasCache    bool
}

func newLocalInterfaceIPCache(
	ttl time.Duration,
	nowFn func() time.Time,
	addrsFn func() ([]net.Addr, error),
) *localInterfaceIPCache {
	if ttl <= 0 {
		ttl = defaultLocalInterfaceIPCacheTTL
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	if addrsFn == nil {
		addrsFn = net.InterfaceAddrs
	}
	return &localInterfaceIPCache{
		ttl:     ttl,
		nowFn:   nowFn,
		addrsFn: addrsFn,
	}
}

func (c *localInterfaceIPCache) contains(addr netip.Addr) (bool, error) {
	if !addr.IsValid() {
		return false, nil
	}
	norm := addr.Unmap().WithZone("")
	now := c.nowFn()

	c.mu.RLock()
	if c.hasCache {
		elapsed := now.Sub(c.cachedAt)
		if elapsed >= 0 && elapsed < c.ttl {
			_, found := c.cachedAddrs[norm]
			c.mu.RUnlock()
			return found, nil
		}
	}
	c.mu.RUnlock()

	c.mu.Lock()
	defer c.mu.Unlock()
	now = c.nowFn()
	if c.hasCache {
		elapsed := now.Sub(c.cachedAt)
		if elapsed >= 0 && elapsed < c.ttl {
			_, found := c.cachedAddrs[norm]
			return found, nil
		}
	}

	rawAddrs, err := c.addrsFn()
	if err != nil {
		// Fail closed without caching the enumeration error so subsequent calls
		// recover immediately once interface enumeration succeeds.
		c.hasCache = false
		c.cachedAddrs = nil
		return false, err
	}
	next := make(map[netip.Addr]struct{}, len(rawAddrs))
	for _, raw := range rawAddrs {
		var ip net.IP
		switch v := raw.(type) {
		case *net.IPNet:
			if v != nil {
				ip = v.IP
			}
		case *net.IPAddr:
			if v != nil {
				ip = v.IP
			}
		}
		if ip == nil {
			continue
		}
		if parsed, ok := netip.AddrFromSlice(ip); ok {
			next[parsed.Unmap().WithZone("")] = struct{}{}
		}
	}
	c.cachedAddrs = next
	c.cachedAt = now
	c.hasCache = true
	_, found := next[norm]
	return found, nil
}

var defaultLocalInterfaceIPs atomic.Pointer[localInterfaceIPCache]

func init() {
	defaultLocalInterfaceIPs.Store(newLocalInterfaceIPCache(defaultLocalInterfaceIPCacheTTL, time.Now, net.InterfaceAddrs))
}

func activeLocalInterfaceIPCache() *localInterfaceIPCache {
	if c := defaultLocalInterfaceIPs.Load(); c != nil {
		return c
	}
	fresh := newLocalInterfaceIPCache(defaultLocalInterfaceIPCacheTTL, time.Now, net.InterfaceAddrs)
	if defaultLocalInterfaceIPs.CompareAndSwap(nil, fresh) {
		return fresh
	}
	return defaultLocalInterfaceIPs.Load()
}

// IsLocalInterfaceIP reports whether addr matches any IP address currently
// assigned to a local network interface on this host (normalizing IPv4-mapped
// IPv6 and zoned IPv6 addresses). Results are cached briefly to avoid per-dial
// syscall overhead; enumeration errors are never cached and are returned so
// callers can fail closed.
func IsLocalInterfaceIP(addr netip.Addr) (bool, error) {
	return activeLocalInterfaceIPCache().contains(addr)
}

// IsValidPort reports whether port is a canonical ASCII base-10 TCP port in
// 1..65535 with no leading zeros, signs, whitespace, or non-ASCII digits.
func IsValidPort(port string) bool {
	if len(port) == 0 || len(port) > 5 || port[0] < '1' || port[0] > '9' {
		return false
	}
	for i := 1; i < len(port); i++ {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(port)
	return err == nil && n >= 1 && n <= 65535
}

// canonicalizeSelfEndpointPort parses an ASCII-digit TCP port in 1..65535,
// stripping leading zeros into canonical decimal form so self-endpoint matching
// still catches non-canonical numeric ports as defense in depth.
func canonicalizeSelfEndpointPort(port string) (string, bool) {
	if len(port) == 0 {
		return "", false
	}
	for i := range len(port) {
		if port[i] < '0' || port[i] > '9' {
			return "", false
		}
	}
	trimmed := strings.TrimLeft(port, "0")
	if len(trimmed) == 0 || len(trimmed) > 5 {
		return "", false
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 1 || n > 65535 {
		return "", false
	}
	return strconv.Itoa(n), true
}
