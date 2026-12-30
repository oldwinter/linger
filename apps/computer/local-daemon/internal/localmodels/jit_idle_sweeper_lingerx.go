package localmodels

import "time"

func (l *Library) hasPerModelIdleTTLPolicy() bool {
	if l == nil {
		return false
	}
	store := l.PresetStore()
	if store == nil {
		return false
	}
	doc, err := store.List()
	if err != nil {
		return false
	}
	for _, preset := range doc.Presets {
		if preset.IdleTTLSeconds != nil && *preset.IdleTTLSeconds > 0 {
			return true
		}
	}
	return false
}

// idleSweepTick derives a safe timer interval from the shortest active policy.
// A zero daemon default still permits explicit model and JIT policies to wake
// the sweeper without constructing a zero-duration ticker.
func (l *Library) idleSweepTick() time.Duration {
	if l == nil {
		return time.Second
	}
	l.mu.Lock()
	interval := l.idleSweepInterval
	shortest := time.Duration(0)
	if l.idleUnloadTTL > 0 {
		shortest = l.idleUnloadTTL
	}
	if l.current != nil {
		for _, model := range l.current.Models {
			if model.State != "loaded" {
				continue
			}
			ttl := l.idleTTLForModelLocked(model.ID)
			if ttl > 0 && (shortest <= 0 || ttl < shortest) {
				shortest = ttl
			}
		}
	}
	l.mu.Unlock()
	if interval <= 0 {
		interval = time.Second
	}
	if shortest > 0 && interval > shortest/2 {
		interval = shortest / 2
	}
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	return interval
}

func (l *Library) idleHealthCheckDue(last time.Time) (bool, time.Time) {
	now := time.Now()
	if last.IsZero() {
		return true, now
	}
	l.mu.Lock()
	interval := l.idleSweepInterval
	l.mu.Unlock()
	if interval <= 0 {
		interval = defaultIdleSweepInterval
	}
	return now.Sub(last) >= interval, now
}
