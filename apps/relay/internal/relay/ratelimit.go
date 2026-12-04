package relay

import (
	"cmp"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

// defaultMaxBuckets caps distinct client addresses held in memory at once.
const defaultMaxBuckets = 16384

// limiter is a token bucket per client address that refills perMinute tokens
// each minute up to a burst of perMinute.
type limiter struct {
	perMinute  float64
	maxBuckets int

	mu        sync.Mutex
	buckets   map[string]*bucket
	lastSweep time.Time
}

type bucket struct {
	tokens  float64
	updated time.Time
}

func newLimiter(perMinute int) *limiter {
	return newBoundedLimiter(perMinute, defaultMaxBuckets)
}

func newBoundedLimiter(perMinute, maxBuckets int) *limiter {
	if maxBuckets <= 0 {
		maxBuckets = defaultMaxBuckets
	}
	return &limiter{
		perMinute:  float64(perMinute),
		maxBuckets: maxBuckets,
		buckets:    map[string]*bucket{},
	}
}

func (l *limiter) sweepExpiredLocked(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.updated) >= time.Minute {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = now
}

func (l *limiter) evictExcessLocked() {
	target := (l.maxBuckets * 3) / 4
	if target >= l.maxBuckets {
		target = l.maxBuckets - 1
	}
	threshold := max(l.perMinute-1, 1)
	for k, b := range l.buckets {
		if len(l.buckets) <= target {
			return
		}
		if b.tokens >= threshold {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) <= target {
		return
	}
	type agedBucket struct {
		key     string
		updated time.Time
	}
	aged := make([]agedBucket, 0, len(l.buckets))
	for k, b := range l.buckets {
		aged = append(aged, agedBucket{key: k, updated: b.updated})
	}
	slices.SortFunc(aged, func(a, b agedBucket) int {
		return cmp.Compare(a.updated.UnixNano(), b.updated.UnixNano())
	})
	drop := len(l.buckets) - target
	for i := range drop {
		delete(l.buckets, aged[i].key)
	}
}

func (l *limiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	// A bucket untouched for a minute is full again, the same as no bucket,
	// so dropping it keeps memory proportional to recent clients.
	if l.lastSweep.IsZero() {
		l.lastSweep = now
	} else if now.Sub(l.lastSweep) >= time.Minute {
		l.sweepExpiredLocked(now)
	}
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= l.maxBuckets {
			l.sweepExpiredLocked(now)
			if len(l.buckets) >= l.maxBuckets {
				l.evictExcessLocked()
			}
		}
		b = &bucket{tokens: l.perMinute, updated: now}
		l.buckets[key] = b
	}
	if elapsed := now.Sub(b.updated); elapsed > 0 {
		b.tokens = min(l.perMinute, b.tokens+elapsed.Minutes()*l.perMinute)
		b.updated = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// clientAddress returns the address rate limits apply to. X-Forwarded-For is
// read right to left, and only while each hop is a trusted proxy, so a client
// cannot pick its own key by sending the header itself.
func clientAddress(r *http.Request, trusted []netip.Prefix) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	addr = addr.Unmap()
	hops := []string{}
	for _, value := range r.Header.Values("X-Forwarded-For") {
		hops = append(hops, strings.Split(value, ",")...)
	}
	for i := len(hops) - 1; i >= 0 && isTrusted(addr, trusted); i-- {
		hop, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			break
		}
		addr = hop.Unmap()
	}
	return addr.String()
}

func isTrusted(addr netip.Addr, trusted []netip.Prefix) bool {
	for _, prefix := range trusted {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// ClientAddress is the rate-limit key the Relay uses for a request, so the
// Push Service limits clients the same way.
func (s *Server) ClientAddress(r *http.Request) string {
	return clientAddress(r, s.trustedProxies)
}
