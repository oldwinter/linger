package localmodels

import (
	"errors"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type libraryTuningState struct {
	mu                sync.Mutex
	maxConcurrency    map[string]int
	probedConcurrency map[string]*uint64
	foregroundQuietMs *uint64
	standbyPolicy     string
	sweeperStarted    bool
}

var libraryTuningRegistry sync.Map // map[*Library]*libraryTuningState

func (l *Library) tuningState() *libraryTuningState {
	if l == nil {
		return nil
	}
	if v, ok := libraryTuningRegistry.Load(l); ok {
		return v.(*libraryTuningState)
	}
	created := &libraryTuningState{
		maxConcurrency:    make(map[string]int),
		probedConcurrency: make(map[string]*uint64),
	}
	actual, _ := libraryTuningRegistry.LoadOrStore(l, created)
	return actual.(*libraryTuningState)
}

func cleanupLibraryTuningState(l *Library) {
	if l != nil {
		libraryTuningRegistry.Delete(l)
	}
}

// IdleUnloadTTL returns the Library's live idle auto-unload duration (0 means disabled).
func (l *Library) IdleUnloadTTL() time.Duration {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.idleUnloadTTL
}

// SetIdleUnloadTTL hot-updates the idle auto-unload TTL without restarting the
// Daemon or any loaded model. Passing <= 0 disables idle auto-unloading.
func (l *Library) SetIdleUnloadTTL(d time.Duration) {
	if l == nil {
		return
	}
	if d < 0 {
		d = 0
	}
	l.mu.Lock()
	l.idleUnloadTTL = d
	if d > 0 && l.current != nil {
		now := l.now()
		for _, m := range l.current.Models {
			if m.State == "loaded" {
				act := l.activity[m.ID]
				if act == nil {
					l.activity[m.ID] = &modelActivity{lastUsedAt: now}
				} else if act.lastUsedAt.IsZero() && act.activeLeases == 0 {
					act.lastUsedAt = now
				}
			}
		}
	}
	closed := l.closed
	l.mu.Unlock()

	if !closed && d > 0 {
		l.ensureIdleSweeperRunning()
	}
}

func (l *Library) ensureIdleSweeperRunning() {
	st := l.tuningState()
	if st == nil {
		return
	}
	st.mu.Lock()
	if st.sweeperStarted {
		st.mu.Unlock()
		return
	}
	st.sweeperStarted = true
	st.mu.Unlock()

	if l.hasAnySource() && l.track(1) {
		go func() {
			defer l.wg.Done()
			l.runIdleSweeper()
		}()
		return
	}
	st.mu.Lock()
	st.sweeperStarted = false
	st.mu.Unlock()
}

// SetMaxConcurrencyOverride caps reported snapshot concurrency for modelID to
// min(probed, limit). Passing limit <= 0 clears the override and restores the
// probed concurrency immediately.
func (l *Library) SetMaxConcurrencyOverride(modelID string, limit int) {
	if l == nil {
		return
	}
	key := strings.TrimSpace(modelID)
	if key == "" {
		return
	}
	st := l.tuningState()
	st.mu.Lock()
	if limit <= 0 {
		delete(st.maxConcurrency, key)
	} else {
		st.maxConcurrency[key] = limit
	}
	st.mu.Unlock()
	l.reapplyTuningAndPublish()
}

// MaxConcurrencyOverride returns the active concurrency cap for modelID, if any.
func (l *Library) MaxConcurrencyOverride(modelID string) (int, bool) {
	if l == nil {
		return 0, false
	}
	st := l.tuningState()
	st.mu.Lock()
	defer st.mu.Unlock()
	v, ok := st.maxConcurrency[strings.TrimSpace(modelID)]
	return v, ok
}

// SnapshotMaxConcurrencyOverrides returns a copy of all active per-model
// concurrency caps so fail-closed global resets can restore them on failure.
func (l *Library) SnapshotMaxConcurrencyOverrides() map[string]int {
	if l == nil {
		return nil
	}
	st := l.tuningState()
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.maxConcurrency) == 0 {
		return nil
	}
	out := make(map[string]int, len(st.maxConcurrency))
	for k, v := range st.maxConcurrency {
		out[k] = v
	}
	return out
}

// SetForegroundQuietMs sets (or clears when nil) the foreground quiet window
// propagated to ModelQueue on LocalModelsSnapshot.
func (l *Library) SetForegroundQuietMs(ms *uint64) {
	if l == nil {
		return
	}
	st := l.tuningState()
	st.mu.Lock()
	if ms == nil {
		st.foregroundQuietMs = nil
	} else {
		v := *ms
		st.foregroundQuietMs = &v
	}
	st.mu.Unlock()
	l.reapplyTuningAndPublish()
}

// ForegroundQuietMs returns the active foreground quiet window override, if set.
func (l *Library) ForegroundQuietMs() *uint64 {
	if l == nil {
		return nil
	}
	st := l.tuningState()
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.foregroundQuietMs == nil {
		return nil
	}
	v := *st.foregroundQuietMs
	return &v
}

// SetStandbyPolicy sets (or clears when empty) the standby policy propagated on
// LocalModelsSnapshot ("skip_when_standby", "wake_on_demand", or "fallback_route").
func (l *Library) SetStandbyPolicy(policy string) error {
	if l == nil {
		return nil
	}
	trimmed := strings.TrimSpace(policy)
	switch trimmed {
	case "", "skip_when_standby", "wake_on_demand", "fallback_route":
	default:
		return errors.New("invalid standby_policy value")
	}
	st := l.tuningState()
	st.mu.Lock()
	st.standbyPolicy = trimmed
	st.mu.Unlock()
	l.reapplyTuningAndPublish()
	return nil
}

// StandbyPolicy returns the active standby policy override, or empty when default.
func (l *Library) StandbyPolicy() string {
	if l == nil {
		return ""
	}
	st := l.tuningState()
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.standbyPolicy
}

// OMLXBackend returns the first registered *OMLXBackend if one is attached to Library.
func (l *Library) OMLXBackend() *OMLXBackend {
	if l == nil {
		return nil
	}
	for _, b := range l.backends {
		if omlx, ok := b.(*OMLXBackend); ok {
			return omlx
		}
	}
	return nil
}

// OMLXBackends returns all registered *OMLXBackend instances attached to Library.
func (l *Library) OMLXBackends() []*OMLXBackend {
	if l == nil || len(l.backends) == 0 {
		return nil
	}
	var out []*OMLXBackend
	for _, b := range l.backends {
		if omlx, ok := b.(*OMLXBackend); ok && omlx != nil {
			out = append(out, omlx)
		}
	}
	return out
}

// ActiveUseLeaseCount returns the number of active inference use leases across models.
func (l *Library) ActiveUseLeaseCount() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	total := 0
	for _, act := range l.activity {
		if act != nil && act.activeLeases > 0 {
			total += act.activeLeases
		}
	}
	return total
}

func (l *Library) reapplyTuningAndPublish() {
	if l == nil {
		return
	}
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed || l.current == nil {
		l.mu.Unlock()
		return
	}
	l.applyTuningOverlaysLocked(l.current)
	snap := cloneSnapshot(*l.current)
	l.mu.Unlock()
	if l.publish != nil {
		l.publish(snap)
	}
}

// applyTuningOverlaysLocked applies persistent health-tuning overrides onto
// snapshot (min(probed, override) concurrency, foreground_quiet_ms, standby_policy).
// Caller holds l.mu.
func (l *Library) applyTuningOverlaysLocked(snapshot *wire.LocalModelsSnapshot) {
	if l == nil || snapshot == nil {
		return
	}
	st := l.tuningState()
	st.mu.Lock()
	defer st.mu.Unlock()

	for i := range snapshot.Models {
		m := &snapshot.Models[i]
		override, hasOverride := st.maxConcurrency[m.ID]
		if !hasOverride && m.PiModel != "" {
			override, hasOverride = st.maxConcurrency[m.PiModel]
		}
		if hasOverride && override > 0 {
			if _, saved := st.probedConcurrency[m.ID]; !saved {
				if m.Concurrency != nil {
					v := *m.Concurrency
					st.probedConcurrency[m.ID] = &v
				} else {
					st.probedConcurrency[m.ID] = nil
				}
			}
			capVal := uint64(override)
			if probed := st.probedConcurrency[m.ID]; probed != nil && *probed > 0 && *probed < capVal {
				capVal = *probed
			} else if m.Concurrency != nil && *m.Concurrency > 0 && *m.Concurrency < capVal {
				capVal = *m.Concurrency
			}
			m.Concurrency = &capVal
		} else if probed, saved := st.probedConcurrency[m.ID]; saved {
			if probed != nil {
				v := *probed
				m.Concurrency = &v
			} else {
				m.Concurrency = nil
			}
			delete(st.probedConcurrency, m.ID)
		}
	}

	if st.foregroundQuietMs != nil {
		v := *st.foregroundQuietMs
		snapshot.ForegroundQuietMs = &v
	} else {
		snapshot.ForegroundQuietMs = nil
	}
	snapshot.StandbyPolicy = st.standbyPolicy
}
