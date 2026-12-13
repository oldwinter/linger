package telemetry

import (
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type collectorHealthHooks struct {
	mu            sync.RWMutex
	onIncident    func(IncidentEventInput)
	onSnapshot    func(wire.SystemTelemetrySnapshot)
	idleUnloadTTL func() time.Duration
}

func (c *Collector) ensureHealthHooks() *collectorHealthHooks {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.healthHooks == nil {
		c.healthHooks = &collectorHealthHooks{}
	}
	h := c.healthHooks
	c.mu.Unlock()
	return h
}

// SetIncidentObserver registers an observer invoked for every structured
// lifecycle/incident event recorded into the Collector's ring buffer.
func (c *Collector) SetIncidentObserver(fn func(IncidentEventInput)) {
	if h := c.ensureHealthHooks(); h != nil {
		h.mu.Lock()
		h.onIncident = fn
		h.mu.Unlock()
	}
}

// SetSnapshotObserver registers an observer invoked after each host telemetry sample.
func (c *Collector) SetSnapshotObserver(fn func(wire.SystemTelemetrySnapshot)) {
	if h := c.ensureHealthHooks(); h != nil {
		h.mu.Lock()
		h.onSnapshot = fn
		h.mu.Unlock()
	}
}

// LatestCachedSnapshot returns a copy of the most recently sampled telemetry
// snapshot without triggering any subprocesses or I/O.
func (c *Collector) LatestCachedSnapshot() *wire.SystemTelemetrySnapshot {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cachedSnapshot == nil {
		return nil
	}
	cp := *c.cachedSnapshot
	return &cp
}

func (c *Collector) notifyHealthSnapshot(snap wire.SystemTelemetrySnapshot) {
	if c == nil {
		return
	}
	c.mu.Lock()
	h := c.healthHooks
	c.mu.Unlock()
	if h == nil {
		return
	}
	h.mu.RLock()
	fn := h.onSnapshot
	h.mu.RUnlock()
	if fn != nil {
		fn(snap)
	}
}

// SetIdleUnloadTTLProvider wires the live Library.IdleUnloadTTL getter into
// both the Collector and its Tracker so KeepAliveRemainingSec reflects real TTL.
func (c *Collector) SetIdleUnloadTTLProvider(fn func() time.Duration) {
	if h := c.ensureHealthHooks(); h != nil {
		h.mu.Lock()
		h.idleUnloadTTL = fn
		h.mu.Unlock()
	}
	if c != nil && c.tracker != nil {
		c.tracker.SetIdleUnloadTTLProvider(fn)
	}
}

func (c *Collector) notifyHealthIncident(input IncidentEventInput) {
	if c == nil {
		return
	}
	c.mu.Lock()
	h := c.healthHooks
	c.mu.Unlock()
	if h == nil {
		return
	}
	h.mu.RLock()
	fn := h.onIncident
	h.mu.RUnlock()
	if fn != nil {
		fn(input)
	}
}

func (c *Collector) effectiveKeepAliveSeconds() uint64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	h := c.healthHooks
	c.mu.Unlock()
	if h != nil {
		h.mu.RLock()
		fn := h.idleUnloadTTL
		h.mu.RUnlock()
		if fn != nil {
			if d := fn(); d > 0 {
				return uint64(d / time.Second)
			}
			return 0
		}
	}
	if c.tracker != nil {
		if d := c.tracker.IdleUnloadTTL(); d > 0 {
			return uint64(d / time.Second)
		}
	}
	return 0
}

func computeKeepAliveRemaining(now, lastAct time.Time, ttlSec uint64) *uint64 {
	if ttlSec == 0 {
		return nil
	}
	elapsed := uint64(max(now.Sub(lastAct).Seconds(), 0))
	rem := uint64(0)
	if elapsed < ttlSec {
		rem = ttlSec - elapsed
	}
	return &rem
}
