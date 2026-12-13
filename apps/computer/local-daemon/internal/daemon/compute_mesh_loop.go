package daemon

import (
	"context"
	"time"

	computemeshpkg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// idleComputeMeshLoopInterval throttles background Compute Mesh telemetry
	// polling when the host has no loaded local models, no online remote peers,
	// normal Game-Mode state, and no recent on-demand telemetry requests.
	idleComputeMeshLoopInterval = 60 * time.Second
	// computeMeshTelemetryDemandTTL keeps the loop at active cadence briefly
	// after an on-demand system_telemetry snapshot so UI charts stay smooth.
	computeMeshTelemetryDemandTTL = 60 * time.Second
)

type computeMeshLoopState struct {
	idleInterval         time.Duration
	telemetryDemandUntil time.Time
	wakeCh               chan struct{}
}

func newComputeMeshLoopState() computeMeshLoopState {
	return computeMeshLoopState{
		wakeCh: make(chan struct{}, 1),
	}
}

// SetComputeMeshIdleInterval overrides the idle polling cadence used by
// RunAdaptiveComputeMeshLoop when no local models, remote peers, or live
// telemetry consumers are active.
func (c *LocalAiController) SetComputeMeshIdleInterval(interval time.Duration) {
	if c == nil || interval <= 0 {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().meshLoop.idleInterval = interval
	c.mu.Unlock()
}

// NotifyComputeMeshActivity nudges RunAdaptiveComputeMeshLoop to re-evaluate
// cadence immediately (for example when a local model loads or unloads).
func (c *LocalAiController) NotifyComputeMeshActivity() {
	if c == nil {
		return
	}
	ch := c.computeMeshWakeChannel()
	select {
	case ch <- struct{}{}:
	default:
	}
}

// NotifyComputeMeshLocalModels wakes the adaptive Compute Mesh loop when a
// local models snapshot transitions between idle and active loaded models,
// avoiding spurious wakeups during repeated idle snapshots.
func (c *LocalAiController) NotifyComputeMeshLocalModels(snapshot wire.LocalModelsSnapshot) {
	if c == nil {
		return
	}
	_, loaded, _ := extractLocalMeshModels(&snapshot)
	if len(loaded) > 0 || c.localPeerHasLoadedModels() {
		c.NotifyComputeMeshActivity()
	}
}

// NoteTelemetryDemand marks recent on-demand system_telemetry demand so
// RunAdaptiveComputeMeshLoop temporarily uses active cadence for smooth UI
// updates and returns to idle cadence once polling stops.
func (c *LocalAiController) NoteTelemetryDemand() {
	if c == nil {
		return
	}
	c.mu.Lock()
	p2 := c.ensureP2Locked()
	if p2.meshLoop.wakeCh == nil {
		p2.meshLoop.wakeCh = make(chan struct{}, 1)
	}
	nowFn := c.now
	if nowFn == nil {
		nowFn = time.Now
	}
	p2.meshLoop.telemetryDemandUntil = nowFn().Add(computeMeshTelemetryDemandTTL)
	ch := p2.meshLoop.wakeCh
	c.mu.Unlock()

	select {
	case ch <- struct{}{}:
	default:
	}
}

func (c *LocalAiController) computeMeshWakeChannel() chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	p2 := c.ensureP2Locked()
	if p2.meshLoop.wakeCh == nil {
		p2.meshLoop.wakeCh = make(chan struct{}, 1)
	}
	return p2.meshLoop.wakeCh
}

func (c *LocalAiController) currentMeshTime() time.Time {
	c.mu.RLock()
	nowFn := c.now
	c.mu.RUnlock()
	if nowFn == nil {
		return time.Now()
	}
	return nowFn()
}

func (c *LocalAiController) computeMeshIntervals() (active, idle time.Duration) {
	c.mu.RLock()
	active = c.meshLoopInterval
	if c.p2 != nil {
		idle = c.p2.meshLoop.idleInterval
	}
	c.mu.RUnlock()
	if active <= 0 {
		active = defaultComputeMeshLoopInterval
	}
	if idle <= 0 {
		idle = idleComputeMeshLoopInterval
	}
	if idle < active {
		idle = active
	}
	return active, idle
}

func (c *LocalAiController) hasLoadedLocalModelsNow() bool {
	c.mu.RLock()
	snapFn := c.localModelsSnapshot
	c.mu.RUnlock()
	if snapFn == nil {
		return false
	}
	_, loaded, _ := extractLocalMeshModels(snapFn())
	return len(loaded) > 0
}

func (c *LocalAiController) localPeerHasLoadedModels() bool {
	if c == nil || c.meshRouter == nil {
		return false
	}
	for _, peer := range c.meshRouter.SnapshotPeers() {
		if peer.IsLocal && len(peer.LoadedModels) > 0 {
			return true
		}
	}
	return false
}

func (c *LocalAiController) hasOnlineRemotePeer() bool {
	if c == nil || c.meshRouter == nil {
		return false
	}
	for _, peer := range c.meshRouter.SnapshotPeers() {
		if !peer.IsLocal && peer.Online {
			return true
		}
	}
	return false
}

// computeMeshHasActiveWorkload reports whether Game-Mode foreground detection
// is relevant: at least one loaded local model, an online remote peer, or a
// non-normal Game-Mode state awaiting recovery.
func (c *LocalAiController) computeMeshHasActiveWorkload() bool {
	if c == nil {
		return false
	}
	if c.hasLoadedLocalModelsNow() || c.hasOnlineRemotePeer() {
		return true
	}
	if c.gameMode != nil {
		state := c.gameMode.Status().State
		if state == computemeshpkg.YieldStateYielding || state == computemeshpkg.YieldStateCooldown {
			return true
		}
	}
	return false
}

func (c *LocalAiController) hasRecentTelemetryDemand(now time.Time) bool {
	c.mu.RLock()
	var until time.Time
	if c.p2 != nil {
		until = c.p2.meshLoop.telemetryDemandUntil
	}
	c.mu.RUnlock()
	return !until.IsZero() && now.Before(until)
}

func (c *LocalAiController) computeMeshLoopIsActive(now time.Time) bool {
	return c.computeMeshHasActiveWorkload() || c.hasRecentTelemetryDemand(now)
}

func (c *LocalAiController) nextComputeMeshDelay(now time.Time) time.Duration {
	active, idle := c.computeMeshIntervals()
	if c.computeMeshLoopIsActive(now) {
		return active
	}
	return idle
}

// installIdleAwareForegroundProbe wraps the default OS foreground probe so
// idle hosts (no loaded local models, no online remote peers, normal Game-Mode
// state) skip spawning lsappinfo subprocesses completely. Explicit test probes
// installed via SetForegroundProbe are left untouched.
func (c *LocalAiController) installIdleAwareForegroundProbe() {
	c.installIdleAwareForegroundProbeWith(computemeshpkg.ProbeForegroundContext)
}

func (c *LocalAiController) installIdleAwareForegroundProbeWith(probe func(context.Context) computemeshpkg.ForegroundContext) {
	if c == nil || probe == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.foregroundProbe != nil {
		return
	}
	c.foregroundProbe = func(ctx context.Context) computemeshpkg.ForegroundContext {
		if !c.computeMeshHasActiveWorkload() {
			return computemeshpkg.ForegroundContext{}
		}
		return probe(ctx)
	}
}

// RunAdaptiveComputeMeshLoop runs the Compute Mesh heartbeat and Game-Mode
// evaluation loop with adaptive cadence: activeInterval (default 5s) while
// local models, remote peers, Game-Mode transitions, or on-demand telemetry
// polling are active, and idleInterval (default 60s, with foreground probing
// skipped) when completely idle.
func (c *LocalAiController) RunAdaptiveComputeMeshLoop(ctx context.Context) {
	if c == nil || ctx == nil || ctx.Err() != nil {
		return
	}
	c.installIdleAwareForegroundProbe()
	wakeCh := c.computeMeshWakeChannel()

	c.RefreshComputeMeshOnce(ctx)
	if ctx.Err() != nil {
		return
	}
	lastTickMono := time.Now()
	timer := time.NewTimer(c.nextComputeMeshDelay(c.currentMeshTime()))
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if ctx.Err() != nil {
				return
			}
			c.RefreshComputeMeshOnce(ctx)
			lastTickMono = time.Now()
			timer.Reset(c.nextComputeMeshDelay(c.currentMeshTime()))
		case <-wakeCh:
			if ctx.Err() != nil {
				return
			}
			now := c.currentMeshTime()
			if !c.computeMeshLoopIsActive(now) && !c.localPeerHasLoadedModels() {
				continue
			}
			activeInterval, _ := c.computeMeshIntervals()
			elapsed := time.Since(lastTickMono)
			timer.Stop()
			if elapsed >= activeInterval {
				c.RefreshComputeMeshOnce(ctx)
				lastTickMono = time.Now()
				timer.Reset(c.nextComputeMeshDelay(c.currentMeshTime()))
			} else {
				wait := activeInterval - elapsed
				if wait <= 0 {
					wait = time.Millisecond
				}
				timer.Reset(wait)
			}
		}
	}
}
