package connectoringress

import (
	"encoding/json"
	"errors"
	"time"
)

const (
	// DefaultEnvelopeRetention bounds how long an offline host's verified
	// connector envelopes are buffered in memory before eviction.
	DefaultEnvelopeRetention = 24 * time.Hour
	// DefaultMaxQueuedPerHost caps queued envelopes buffered per host ID.
	DefaultMaxQueuedPerHost = 256
	// DefaultMaxQueuedBytesPerHost caps queued payload bytes buffered per host ID.
	DefaultMaxQueuedBytesPerHost = 16 * 1024 * 1024
	// DefaultDeliveryLease bounds how long a leased envelope waits for ACK
	// before becoming eligible for redelivery.
	DefaultDeliveryLease = 30 * time.Second
	// defaultMaxDedupePerHost bounds recent delivery-ID dedupe entries tracked
	// per host so online high-throughput hosts never grow memory unboundedly.
	defaultMaxDedupePerHost = 1024
)

// ErrQueueFull reports that a host's bounded offline queue has reached its
// envelope count or byte limit.
var ErrQueueFull = errors.New("connector host offline queue is full")

// Envelope is one verified external channel callback buffered for delivery to
// its owning local TeamHub host.
type Envelope struct {
	EnvelopeID string            `json:"envelope_id"`
	HostID     string            `json:"host_id"`
	RouteID    string            `json:"route_id"`
	Provider   Provider          `json:"provider"`
	EventType  string            `json:"event_type"`
	DeliveryID string            `json:"delivery_id,omitempty"`
	ReceivedAt time.Time         `json:"received_at"`
	ExpiresAt  time.Time         `json:"expires_at"`
	Headers    map[string]string `json:"headers,omitempty"`
	Payload    json.RawMessage   `json:"payload"`
}

// QueueStats reports bounded queue occupancy for one host.
type QueueStats struct {
	Count int
	Bytes int
}

type queuedEnvelope struct {
	env         Envelope
	bytes       int
	leasedUntil time.Time
	leaseID     uint64
}

type dedupeEntry struct {
	key       string
	expiresAt time.Time
}

type hostQueue struct {
	maxCount  int
	maxBytes  int
	maxDedupe int
	leaseTTL  time.Duration

	nextLeaseID  uint64
	items        []queuedEnvelope
	totalBytes   int
	recentDedupe map[string]time.Time
	dedupeOrder  []dedupeEntry
	dedupeHead   int
}

func newHostQueue(maxCount, maxBytes int, leaseTTL time.Duration) *hostQueue {
	return &hostQueue{
		maxCount:     maxCount,
		maxBytes:     maxBytes,
		maxDedupe:    max(maxCount*4, defaultMaxDedupePerHost),
		leaseTTL:     leaseTTL,
		recentDedupe: make(map[string]time.Time),
	}
}

func (q *hostQueue) compactDedupeOrder() {
	if q.dedupeHead == 0 {
		return
	}
	if q.dedupeHead >= len(q.dedupeOrder) {
		q.dedupeOrder = nil
		q.dedupeHead = 0
		return
	}
	if q.dedupeHead*2 >= len(q.dedupeOrder) {
		remaining := copy(q.dedupeOrder, q.dedupeOrder[q.dedupeHead:])
		clear(q.dedupeOrder[remaining:])
		q.dedupeOrder = q.dedupeOrder[:remaining]
		q.dedupeHead = 0
	}
}

func (q *hostQueue) recordDedupe(key string, expiresAt, now time.Time) {
	if _, exists := q.recentDedupe[key]; !exists && len(q.recentDedupe) >= q.maxDedupe {
		for k, exp := range q.recentDedupe {
			if !exp.After(now) {
				delete(q.recentDedupe, k)
			}
		}
		for len(q.recentDedupe) >= q.maxDedupe && q.dedupeHead < len(q.dedupeOrder) {
			front := q.dedupeOrder[q.dedupeHead]
			q.dedupeOrder[q.dedupeHead] = dedupeEntry{}
			q.dedupeHead++
			if cur, ok := q.recentDedupe[front.key]; ok && cur.Equal(front.expiresAt) {
				delete(q.recentDedupe, front.key)
			}
		}
		for k := range q.recentDedupe {
			if len(q.recentDedupe) < q.maxDedupe {
				break
			}
			delete(q.recentDedupe, k)
		}
		q.compactDedupeOrder()
	}
	q.recentDedupe[key] = expiresAt
	q.dedupeOrder = append(q.dedupeOrder, dedupeEntry{key: key, expiresAt: expiresAt})
}

func (q *hostQueue) purgeExpired(now time.Time) int {
	removed := 0
	kept := q.items[:0]
	for _, item := range q.items {
		if !item.env.ExpiresAt.After(now) {
			q.totalBytes -= item.bytes
			removed++
			continue
		}
		kept = append(kept, item)
	}
	if len(kept) < len(q.items) {
		clear(q.items[len(kept):])
	}
	q.items = kept
	if q.totalBytes < 0 {
		q.totalBytes = 0
	}
	for q.dedupeHead < len(q.dedupeOrder) {
		front := q.dedupeOrder[q.dedupeHead]
		if front.expiresAt.After(now) {
			break
		}
		if cur, ok := q.recentDedupe[front.key]; ok && !cur.After(now) {
			delete(q.recentDedupe, front.key)
		}
		q.dedupeOrder[q.dedupeHead] = dedupeEntry{}
		q.dedupeHead++
	}
	q.compactDedupeOrder()
	return removed
}

func envelopeDedupeKey(env Envelope) string {
	if env.Provider != "" {
		return env.RouteID + "\x00" + SignedDedupeKey(env.Provider, env.Payload)
	}
	if env.DeliveryID != "" {
		return env.RouteID + "\x00" + env.DeliveryID
	}
	return env.RouteID + "\x00" + signedBodyDedupeKey("raw", env.Payload)
}

// enqueue inserts env into the host's bounded queue. It returns (true, nil)
// when env was enqueued, (false, nil) when it matched a recent signed dedupe
// key, and ErrQueueFull when count or byte caps would be exceeded.
func (q *hostQueue) enqueue(env Envelope, now time.Time) (bool, error) {
	q.purgeExpired(now)
	dedupeKey := envelopeDedupeKey(env)
	if exp, seen := q.recentDedupe[dedupeKey]; seen && exp.After(now) {
		return false, nil
	}
	size := len(env.Payload)
	if size == 0 {
		size = 1
	}
	if len(q.items) >= q.maxCount || q.totalBytes+size > q.maxBytes {
		return false, ErrQueueFull
	}
	q.items = append(q.items, queuedEnvelope{
		env:   cloneEnvelope(env),
		bytes: size,
	})
	q.totalBytes += size
	q.recordDedupe(dedupeKey, env.ExpiresAt, now)
	return true, nil
}

// lease returns up to limit unleased (or lease-expired) envelopes and marks
// them leased until now+leaseTTL.
func (q *hostQueue) lease(limit int, now time.Time) []Envelope {
	out, _ := q.leaseWithID(limit, now)
	return out
}

// leaseWithID leases up to limit envelopes under a unique lease identifier so
// failed deliveries can release only their own unsent leases without clobbering
// a newer connection's lease.
func (q *hostQueue) leaseWithID(limit int, now time.Time) ([]Envelope, uint64) {
	q.purgeExpired(now)
	if limit <= 0 {
		limit = 1
	}
	q.nextLeaseID++
	leaseID := q.nextLeaseID
	out := make([]Envelope, 0, min(limit, len(q.items)))
	for i := range q.items {
		if len(out) >= limit {
			break
		}
		if !q.items[i].leasedUntil.IsZero() && q.items[i].leasedUntil.After(now) {
			continue
		}
		q.items[i].leasedUntil = now.Add(q.leaseTTL)
		q.items[i].leaseID = leaseID
		out = append(out, cloneEnvelope(q.items[i].env))
	}
	return out, leaseID
}

// releaseLease clears active leases matching leaseID for the specified
// envelope IDs so another host connection can deliver them immediately.
func (q *hostQueue) releaseLease(leaseID uint64, ids []string) int {
	if leaseID == 0 || len(ids) == 0 || len(q.items) == 0 {
		return 0
	}
	idSet := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id != "" {
			idSet[id] = struct{}{}
		}
	}
	if len(idSet) == 0 {
		return 0
	}
	released := 0
	for i := range q.items {
		if q.items[i].leaseID != leaseID {
			continue
		}
		if _, ok := idSet[q.items[i].env.EnvelopeID]; ok {
			q.items[i].leasedUntil = time.Time{}
			q.items[i].leaseID = 0
			released++
		}
	}
	return released
}

// ack removes all acknowledged envelopes by envelope ID.
func (q *hostQueue) ack(ids []string) int {
	if len(ids) == 0 || len(q.items) == 0 {
		return 0
	}
	idSet := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id != "" {
			idSet[id] = struct{}{}
		}
	}
	if len(idSet) == 0 {
		return 0
	}
	removed := 0
	kept := q.items[:0]
	for _, item := range q.items {
		if _, ok := idSet[item.env.EnvelopeID]; ok {
			q.totalBytes -= item.bytes
			removed++
			continue
		}
		kept = append(kept, item)
	}
	if len(kept) < len(q.items) {
		clear(q.items[len(kept):])
	}
	q.items = kept
	if q.totalBytes < 0 {
		q.totalBytes = 0
	}
	return removed
}

func (q *hostQueue) stats(now time.Time) QueueStats {
	q.purgeExpired(now)
	return QueueStats{Count: len(q.items), Bytes: q.totalBytes}
}

func cloneEnvelope(env Envelope) Envelope {
	cp := env
	if len(env.Payload) > 0 {
		cp.Payload = append(json.RawMessage(nil), env.Payload...)
	}
	if len(env.Headers) > 0 {
		cp.Headers = make(map[string]string, len(env.Headers))
		for k, v := range env.Headers {
			cp.Headers[k] = v
		}
	}
	return cp
}
