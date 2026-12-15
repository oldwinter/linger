package localvault

import (
	"context"
	"sync"
	"time"
)

const (
	watcherDebounceWindow = 400 * time.Millisecond
	watcherActiveInterval = 3 * time.Second
	watcherIdleInterval   = 15 * time.Second
	watcherActiveHorizon  = 60 * time.Second
)

// debouncedWatcher coordinates periodic and event-triggered incremental syncs
// without holding persistent OS directory file descriptors or spawning child
// processes. On Stop(), the goroutine exits synchronously with zero FD leaks.
type debouncedWatcher struct {
	mu           sync.Mutex
	activeUntil  time.Time
	stopped      bool
	cancel       context.CancelFunc
	triggerCh    chan struct{}
	wg           sync.WaitGroup
	onSync       func(context.Context)
	now          func() time.Time
	debounce     time.Duration
	activePeriod time.Duration
	idlePeriod   time.Duration
}

func newDebouncedWatcher(onSync func(context.Context), now func() time.Time) *debouncedWatcher {
	if now == nil {
		now = time.Now
	}
	ctx, cancel := context.WithCancel(context.Background())
	w := &debouncedWatcher{
		cancel:       cancel,
		triggerCh:    make(chan struct{}, 1),
		onSync:       onSync,
		now:          now,
		debounce:     watcherDebounceWindow,
		activePeriod: watcherActiveInterval,
		idlePeriod:   watcherIdleInterval,
	}
	w.wg.Add(1)
	go w.loop(ctx)
	return w
}

func (w *debouncedWatcher) MarkActive() {
	w.mu.Lock()
	w.activeUntil = w.now().Add(watcherActiveHorizon)
	w.mu.Unlock()
}

func (w *debouncedWatcher) NotifyChanged() {
	w.mu.Lock()
	stopped := w.stopped
	w.mu.Unlock()
	if stopped {
		return
	}
	select {
	case w.triggerCh <- struct{}{}:
	default:
	}
}

func (w *debouncedWatcher) Stop() {
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return
	}
	w.stopped = true
	cancel := w.cancel
	w.mu.Unlock()
	cancel()
	w.wg.Wait()
}

func (w *debouncedWatcher) nextPeriod() time.Duration {
	w.mu.Lock()
	active := w.now().Before(w.activeUntil)
	w.mu.Unlock()
	if active {
		return w.activePeriod
	}
	return w.idlePeriod
}

func (w *debouncedWatcher) loop(ctx context.Context) {
	defer w.wg.Done()
	timer := time.NewTimer(w.nextPeriod())
	defer timer.Stop()

	var debounceTimer *time.Timer
	var debounceCh <-chan time.Time

	for {
		select {
		case <-ctx.Done():
			if debounceTimer != nil {
				debounceTimer.Stop()
			}
			return
		case <-w.triggerCh:
			if debounceTimer == nil {
				debounceTimer = time.NewTimer(w.debounce)
				debounceCh = debounceTimer.C
			} else {
				if !debounceTimer.Stop() {
					select {
					case <-debounceTimer.C:
					default:
					}
				}
				debounceTimer.Reset(w.debounce)
			}
		case <-debounceCh:
			debounceTimer = nil
			debounceCh = nil
			w.onSync(ctx)
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(w.nextPeriod())
		case <-timer.C:
			w.onSync(ctx)
			timer.Reset(w.nextPeriod())
		}
	}
}
