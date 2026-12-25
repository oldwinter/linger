package lifecycle

import (
	"container/list"
	"strings"
	"sync"
	"time"
)

const (
	// MaxParkedHolds bounds the ParkedHolds LRU cache to 32 entries.
	MaxParkedHolds = 32
	// MobileDisconnectGrace holds a mobile client's viewport size for 15s on
	// disconnect to prevent rapid desktop/mobile reflow flapping.
	MobileDisconnectGrace = 15 * time.Second
	// DesktopParkTTL keeps desktop column holds after view exit until resumed.
	DesktopParkTTL = 10 * time.Minute
)

// ParkedHold records a terminal's preserved viewport dimensions during view
// exit or brief mobile disconnect linger.
type ParkedHold struct {
	Address   string    `json:"address"`
	Cols      uint16    `json:"cols"`
	Rows      uint16    `json:"rows"`
	Mobile    bool      `json:"mobile"`
	ParkedAt  time.Time `json:"parked_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// ParkedHolds maintains a thread-safe LRU (capacity 32) holding terminal
// column/row dimensions across view exits and 15s mobile disconnect linger.
type ParkedHolds struct {
	mu      sync.Mutex
	cap     int
	now     func() time.Time
	ll      *list.List
	entries map[string]*list.Element
}

// NewParkedHolds creates a ParkedHolds LRU cache with optional capacity and clock.
func NewParkedHolds(capacity int, now func() time.Time) *ParkedHolds {
	if capacity <= 0 {
		capacity = MaxParkedHolds
	}
	if now == nil {
		now = time.Now
	}
	return &ParkedHolds{
		cap:     capacity,
		now:     now,
		ll:      list.New(),
		entries: make(map[string]*list.Element, capacity),
	}
}

// Park stores or refreshes a column/row hold for address. Mobile disconnects
// receive a 15-second linger grace; desktop exits receive DesktopParkTTL.
func (p *ParkedHolds) Park(address string, cols, rows uint16, mobile bool) ParkedHold {
	if p == nil {
		return ParkedHold{}
	}
	addr := strings.TrimSpace(address)
	if addr == "" || cols == 0 || rows == 0 {
		return ParkedHold{}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	ttl := DesktopParkTTL
	if mobile {
		ttl = MobileDisconnectGrace
	}
	hold := ParkedHold{
		Address:   addr,
		Cols:      cols,
		Rows:      rows,
		Mobile:    mobile,
		ParkedAt:  now,
		ExpiresAt: now.Add(ttl),
	}
	if elem, ok := p.entries[addr]; ok {
		elem.Value = hold
		p.ll.MoveToFront(elem)
		return hold
	}
	elem := p.ll.PushFront(hold)
	p.entries[addr] = elem
	for p.ll.Len() > p.cap {
		oldest := p.ll.Back()
		if oldest == nil {
			break
		}
		oldHold := oldest.Value.(ParkedHold)
		delete(p.entries, oldHold.Address)
		p.ll.Remove(oldest)
	}
	return hold
}

// Active returns the currently valid parked hold for address, or false if
// absent or expired.
func (p *ParkedHolds) Active(address string) (ParkedHold, bool) {
	if p == nil {
		return ParkedHold{}, false
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return ParkedHold{}, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	elem, ok := p.entries[addr]
	if !ok {
		return ParkedHold{}, false
	}
	hold := elem.Value.(ParkedHold)
	if !p.now().Before(hold.ExpiresAt) {
		delete(p.entries, addr)
		p.ll.Remove(elem)
		return ParkedHold{}, false
	}
	p.ll.MoveToFront(elem)
	return hold, true
}

// Release removes a parked hold when a viewer reconnects or a terminal closes.
func (p *ParkedHolds) Release(address string) bool {
	if p == nil {
		return false
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	elem, ok := p.entries[addr]
	if !ok {
		return false
	}
	delete(p.entries, addr)
	p.ll.Remove(elem)
	return true
}

// SweepExpired evicts all expired holds and returns the count removed.
func (p *ParkedHolds) SweepExpired() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	removed := 0
	for elem := p.ll.Back(); elem != nil; {
		prev := elem.Prev()
		hold := elem.Value.(ParkedHold)
		if !now.Before(hold.ExpiresAt) {
			delete(p.entries, hold.Address)
			p.ll.Remove(elem)
			removed++
		}
		elem = prev
	}
	return removed
}

// Len returns the current number of entries held in the LRU cache.
func (p *ParkedHolds) Len() int {
	if p == nil {
		return 0
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ll.Len()
}
