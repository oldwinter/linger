package telemetry

import (
	"sync"
	"time"
)

type collectorHealthHooks struct {
	mu            sync.RWMutex
	onIncident    func(IncidentEventInput)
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
