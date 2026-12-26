// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package gctune

import (
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	// MaxProcs is the default upper bound on GOMAXPROCS when the process
	// environment does not specify GOMAXPROCS explicitly.
	MaxProcs = 4

	wideLinger = time.Second

	envGCTune   = "LINGER_DAEMON_GCTUNE"
	envMaxProcs = "GOMAXPROCS"
)

type procsController struct {
	mu          sync.Mutex
	active      bool
	narrowed    bool
	narrowProcs int
	wideProcs   int
	wideCount   int
	wideGen     uint64
	wideTimer   *time.Timer

	linger      time.Duration
	setMaxProcs func(int) int
	lookupEnv   func(string) (string, bool)
}

func newProcsController(
	linger time.Duration,
	setMaxProcs func(int) int,
	lookupEnv func(string) (string, bool),
) *procsController {
	if linger <= 0 {
		linger = wideLinger
	}
	if setMaxProcs == nil {
		setMaxProcs = runtime.GOMAXPROCS
	}
	if lookupEnv == nil {
		lookupEnv = os.LookupEnv
	}
	return &procsController{
		linger:      linger,
		setMaxProcs: setMaxProcs,
		lookupEnv:   lookupEnv,
	}
}

var defaultProcs = newProcsController(wideLinger, runtime.GOMAXPROCS, os.LookupEnv)

// Wide temporarily lifts the MaxProcs cap back to the pre-cap GOMAXPROCS for a
// CPU-parallel burst, and returns an idempotent done callback. Once the last
// active Wide caller finishes, the controller lingers for 1 second before
// narrowing back to MaxProcs so back-to-back bursts coalesce without repeated
// STW transitions.
func Wide() (done func()) {
	return defaultProcs.wide()
}

func (c *procsController) activate(maxProcs int) (restore func()) {
	if maxProcs <= 0 || isGCTuneDisabled(c.lookupEnv) || hasNonEmptyEnv(c.lookupEnv, envMaxProcs) {
		return func() {}
	}
	c.mu.Lock()
	current := c.setMaxProcs(0)
	if current <= maxProcs {
		c.mu.Unlock()
		return func() {}
	}
	if c.wideTimer != nil {
		c.wideTimer.Stop()
		c.wideTimer = nil
	}
	c.active = true
	c.narrowProcs = maxProcs
	c.wideProcs = current
	c.wideGen++
	if c.wideCount == 0 {
		c.setMaxProcs(maxProcs)
		c.narrowed = true
	} else {
		c.narrowed = false
	}
	c.mu.Unlock()

	return sync.OnceFunc(func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.wideTimer != nil {
			c.wideTimer.Stop()
			c.wideTimer = nil
		}
		c.wideGen++
		if !c.active {
			return
		}
		c.active = false
		c.narrowed = false
		c.setMaxProcs(current)
	})
}

func (c *procsController) wide() (done func()) {
	c.mu.Lock()
	if !c.active {
		c.mu.Unlock()
		return func() {}
	}
	c.wideCount++
	c.wideGen++
	if c.wideTimer != nil {
		c.wideTimer.Stop()
		c.wideTimer = nil
	}
	if c.narrowed {
		c.setMaxProcs(c.wideProcs)
		c.narrowed = false
	}
	c.mu.Unlock()

	return sync.OnceFunc(func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.wideCount > 0 {
			c.wideCount--
		}
		if c.wideCount > 0 || !c.active {
			return
		}
		c.wideGen++
		gen := c.wideGen
		c.wideTimer = time.AfterFunc(c.linger, func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			if !c.active || c.wideCount > 0 || c.wideGen != gen || c.narrowed {
				return
			}
			c.setMaxProcs(c.narrowProcs)
			c.narrowed = true
			c.wideTimer = nil
		})
	})
}

func isGCTuneDisabled(lookupEnv func(string) (string, bool)) bool {
	raw, ok := lookupEnv(envGCTune)
	if !ok {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "off", "0", "false", "disabled", "no":
		return true
	default:
		return false
	}
}

func hasNonEmptyEnv(lookupEnv func(string) (string, bool), key string) bool {
	raw, ok := lookupEnv(key)
	return ok && strings.TrimSpace(raw) != ""
}
