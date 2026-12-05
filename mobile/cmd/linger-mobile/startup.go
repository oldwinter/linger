package main

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// startupFirstFrameFallbackDelay ensures deferred services still start if a
	// platform backend never emits OnReadyToShow, while staying comfortably
	// longer than cold SwiftShader GLSL shader compilation (~14s on CI) so
	// background discovery/update work never races ahead of the first frame.
	startupFirstFrameFallbackDelay = 25 * time.Second

	// startupUpdaterGraceDelay waits briefly after the first frame is presented
	// before querying native PackageManager metadata and GitHub Releases so cold
	// launch never competes with updater JNI/network I/O or mid-launch banners.
	startupUpdaterGraceDelay = 4 * time.Second
)

// notifyCoalescer collapses rapid bursts of background store.Notify() calls
// into a single pending UI update callback so slow software renderers do not
// queue redundant back-to-back full-screen frames.
type notifyCoalescer struct {
	schedule func(func())
	run      func()
	pending  atomic.Bool
	closed   atomic.Bool
}

func newNotifyCoalescer(schedule func(func()), run func()) *notifyCoalescer {
	return &notifyCoalescer{
		schedule: schedule,
		run:      run,
	}
}

// Notify requests a UI repaint, coalescing concurrent calls while one update is
// already queued. A notification arriving after the scheduled callback begins
// executing cleanly queues one follow-up update so no state mutation is lost.
func (c *notifyCoalescer) Notify() {
	if c == nil || c.schedule == nil || c.closed.Load() {
		return
	}
	if !c.pending.CompareAndSwap(false, true) {
		return
	}
	c.schedule(func() {
		c.pending.Store(false)
		if c.closed.Load() {
			return
		}
		if c.run != nil {
			c.run()
		}
	})
}

// Close prevents any further updates from being scheduled or executed.
func (c *notifyCoalescer) Close() {
	if c == nil {
		return
	}
	c.closed.Store(true)
}

type startupHooks struct {
	FallbackDelay    time.Duration
	UpdaterDelay     time.Duration
	OnAfterFrame     func(ctx context.Context)
	OnDeferredUpdate func(ctx context.Context)
}

// startupOrchestrator gates non-essential cold-launch background services
// (mDNS discovery, push listener wiring, host auto-reconnect, and Android
// background update checks) behind first-frame presentation so the initial UI
// frame hydrates without competing with background JNI, network, or extra
// repaint traffic.
type startupOrchestrator struct {
	ctx    context.Context
	cancel context.CancelFunc
	hooks  startupHooks

	mu            sync.Mutex
	closed        bool
	started       bool
	fallbackTimer *time.Timer
	updaterTimer  *time.Timer
}

func newStartupOrchestrator(parent context.Context, hooks startupHooks) *startupOrchestrator {
	if parent == nil {
		parent = context.Background()
	}
	if hooks.FallbackDelay <= 0 {
		hooks.FallbackDelay = startupFirstFrameFallbackDelay
	}
	if hooks.UpdaterDelay < 0 {
		hooks.UpdaterDelay = 0
	}
	ctx, cancel := context.WithCancel(parent)
	return &startupOrchestrator{
		ctx:    ctx,
		cancel: cancel,
		hooks:  hooks,
	}
}

// ArmFallback starts the safety timer that triggers post-launch services even
// if OnReadyToShow never fires on a given platform.
func (o *startupOrchestrator) ArmFallback() {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed || o.started || o.fallbackTimer != nil {
		return
	}
	o.fallbackTimer = time.AfterFunc(o.hooks.FallbackDelay, func() {
		o.MarkFirstFrame()
	})
}

// MarkFirstFrame runs post-first-frame services once and schedules the deferred
// updater check after UpdaterDelay.
func (o *startupOrchestrator) MarkFirstFrame() {
	o.mu.Lock()
	if o.closed || o.started {
		o.mu.Unlock()
		return
	}
	o.started = true
	if o.fallbackTimer != nil {
		o.fallbackTimer.Stop()
		o.fallbackTimer = nil
	}
	onAfter := o.hooks.OnAfterFrame
	onUpdate := o.hooks.OnDeferredUpdate
	updDelay := o.hooks.UpdaterDelay
	ctx := o.ctx
	if onUpdate != nil {
		if updDelay <= 0 {
			go func() {
				if ctx.Err() == nil {
					onUpdate(ctx)
				}
			}()
		} else {
			o.updaterTimer = time.AfterFunc(updDelay, func() {
				if ctx.Err() == nil {
					onUpdate(ctx)
				}
			})
		}
	}
	o.mu.Unlock()

	if onAfter != nil && ctx.Err() == nil {
		onAfter(ctx)
	}
}

// Context returns the orchestrator lifecycle context (canceled on Close).
func (o *startupOrchestrator) Context() context.Context {
	return o.ctx
}

// Close cancels pending startup timers and background contexts.
func (o *startupOrchestrator) Close() {
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	o.closed = true
	if o.fallbackTimer != nil {
		o.fallbackTimer.Stop()
		o.fallbackTimer = nil
	}
	if o.updaterTimer != nil {
		o.updaterTimer.Stop()
		o.updaterTimer = nil
	}
	o.mu.Unlock()
	o.cancel()
}
