package corebridge

import (
	"encoding/json"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

const defaultCoalesceWindow = 20 * time.Millisecond

type notifyCoalescer struct {
	window time.Duration
	emit   func(rev uint64, dirty []string)

	rev atomic.Uint64

	mu      sync.Mutex
	closed  bool
	inEmit  int
	pending map[string]struct{}
	timer   *time.Timer
	wg      sync.WaitGroup
}

func newNotifyCoalescer(window time.Duration, emit func(rev uint64, dirty []string)) *notifyCoalescer {
	if window <= 0 {
		window = defaultCoalesceWindow
	}
	c := &notifyCoalescer{
		window:  window,
		emit:    emit,
		pending: map[string]struct{}{},
	}
	c.rev.Store(1)
	return c
}

func (c *notifyCoalescer) Rev() uint64 {
	return c.rev.Load()
}

func (c *notifyCoalescer) MarkDirty(scopes ...string) uint64 {
	rev := c.rev.Add(1)
	if len(scopes) == 0 {
		scopes = []string{"core", "rooms", "live", "settings"}
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return rev
	}
	for _, sc := range scopes {
		if sc != "" {
			c.pending[sc] = struct{}{}
		}
	}
	if c.timer == nil {
		c.timer = time.AfterFunc(c.window, c.flush)
	}
	c.mu.Unlock()
	return rev
}

func (c *notifyCoalescer) flush() {
	c.mu.Lock()
	if c.closed || len(c.pending) == 0 {
		c.timer = nil
		c.mu.Unlock()
		return
	}
	dirty := make([]string, 0, len(c.pending))
	for sc := range c.pending {
		dirty = append(dirty, sc)
	}
	sort.Strings(dirty)
	clear(c.pending)
	c.timer = nil
	emit := c.emit
	rev := c.rev.Load()
	c.inEmit++
	c.wg.Add(1)
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		c.inEmit--
		c.mu.Unlock()
		c.wg.Done()
	}()
	if emit != nil {
		emit(rev, dirty)
	}
}

func (c *notifyCoalescer) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	clear(c.pending)
	inEmit := c.inEmit > 0
	c.mu.Unlock()
	if !inEmit {
		c.wg.Wait()
	}
}

func marshalEvent(ev EventEnvelope) []byte {
	ev.V = SchemaVersion
	raw, err := json.Marshal(ev)
	if err != nil {
		return nil
	}
	return raw
}
