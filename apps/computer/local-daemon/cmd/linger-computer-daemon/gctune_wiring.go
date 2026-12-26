// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package main

import (
	"log/slog"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gctune"
)

type daemonGCTuneIdleHook struct {
	id uint64
	fn func()
}

type daemonGCTuneIdleRegistry struct {
	mu     sync.Mutex
	nextID uint64
	hooks  []daemonGCTuneIdleHook
}

func newDaemonGCTuneIdleRegistry() *daemonGCTuneIdleRegistry {
	return &daemonGCTuneIdleRegistry{}
}

func (r *daemonGCTuneIdleRegistry) register(fn func()) (unregister func()) {
	if fn == nil {
		return func() {}
	}
	r.mu.Lock()
	r.nextID++
	id := r.nextID
	r.hooks = append(r.hooks, daemonGCTuneIdleHook{id: id, fn: fn})
	r.mu.Unlock()

	return sync.OnceFunc(func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		for i, h := range r.hooks {
			if h.id == id {
				r.hooks = append(r.hooks[:i], r.hooks[i+1:]...)
				return
			}
		}
	})
}

func (r *daemonGCTuneIdleRegistry) runAll() {
	r.mu.Lock()
	if len(r.hooks) == 0 {
		r.mu.Unlock()
		return
	}
	snapshot := make([]func(), len(r.hooks))
	for i, h := range r.hooks {
		snapshot[i] = h.fn
	}
	r.mu.Unlock()

	for _, fn := range snapshot {
		invokeDaemonIdleHookSafe(fn)
	}
}

func invokeDaemonIdleHookSafe(fn func()) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("daemon.gctune_idle_hook_panic", "panic", r)
		}
	}()
	fn()
}

var daemonGCTuneIdleHooks = newDaemonGCTuneIdleRegistry()

type daemonIdleMemorySweeper interface {
	SweepIdleMemory() daemon.IdleMemorySweepStats
}

// registerDaemonGCTuneIdleHook registers a subsystem idle-cleanup callback to
// run when the gctune pacer enters a quiet spell prior to OS memory return.
func registerDaemonGCTuneIdleHook(fn func()) (unregister func()) {
	return daemonGCTuneIdleHooks.register(fn)
}

// registerDaemonIdleMemorySweeper wires (*daemon.Daemon).SweepIdleMemory into
// the gctune quiet-spell OnIdle registry so idle in-process caches are evicted
// right before runtime.GC and debug.FreeOSMemory return pages to the OS.
func registerDaemonIdleMemorySweeper(d *daemon.Daemon) (unregister func()) {
	if d == nil {
		return func() {}
	}
	return registerIdleMemorySweeperHook(daemonGCTuneIdleHooks, d)
}

func registerIdleMemorySweeperHook(reg *daemonGCTuneIdleRegistry, sweeper daemonIdleMemorySweeper) (unregister func()) {
	if reg == nil || sweeper == nil {
		return func() {}
	}
	return reg.register(func() {
		_ = sweeper.SweepIdleMemory()
	})
}

// startDaemonGCTune starts the adaptive Go runtime GC pacer for the resident
// daemon, wiring registered OnIdle callbacks and returning an idempotent stop
// function for clean daemon shutdown.
func startDaemonGCTune(opts ...gctune.Options) (stop func()) {
	var merged gctune.Options
	var extraOnIdle []func()
	for _, opt := range opts {
		if opt.OnIdle != nil {
			extraOnIdle = append(extraOnIdle, opt.OnIdle)
		}
		if opt.BaseMemLimit > 0 {
			merged.BaseMemLimit = opt.BaseMemLimit
		}
		if opt.TickInterval > 0 {
			merged.TickInterval = opt.TickInterval
		}
	}
	merged.OnIdle = func() {
		daemonGCTuneIdleHooks.runAll()
		for _, fn := range extraOnIdle {
			invokeDaemonIdleHookSafe(fn)
		}
	}
	return gctune.Start(merged)
}
