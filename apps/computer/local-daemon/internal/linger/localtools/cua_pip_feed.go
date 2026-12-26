// Unified Watch PiP policy coordinator and cross-platform throttled CUA PiP
// feed (Alma A9 Phase 2).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"math"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	cuaPipSessionPrefix       = "cua-watch:"
	cuaPipMaxFPS              = 3
	cuaPipMinFrameInterval    = 334 * time.Millisecond
	cuaPipInputYieldDuration  = 1200 * time.Millisecond
	cuaPipWatchdogTimeout     = 4 * time.Second
	cuaPipCaptureTimeout      = 1500 * time.Millisecond
	cuaPipMaxFrameBytes       = maxOpenKitchenFrameBytes
	cuaPipMaxFrameBase64Len   = ((cuaPipMaxFrameBytes + 2) / 3) * 4
	cuaPipMaxFrameDataURLLen  = len("data:image/jpeg;base64,") + cuaPipMaxFrameBase64Len
	cuaPipMinFrameBase64Len   = 16
	cuaPipMaxReencodeB64Bytes = 12 * 1024 * 1024
)

var cuaPipInputTools = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"move_cursor":  true,
	"drag":         true,
	"scroll":       true,
	"type_text":    true,
	"set_value":    true,
	"press_key":    true,
	"hotkey":       true,
	"invoke_menu":  true,
}

// WatchPipRect represents a top-left screen-space rectangle in display points
// shared between Electron WatchPipModule and macOS native FloatingPIP.swift.
type WatchPipRect struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

// WatchPipPolicy is the unified preference, privacy, lock, airgap, and
// anti-overlap policy forwarded from Desktop WatchPipModule to the Local
// Computer Daemon and macOS native FloatingPIP.swift.
type WatchPipPolicy struct {
	AutoShow          bool          `json:"auto_show"`
	AlwaysOnTop       bool          `json:"always_on_top"`
	HideInFullscreen  bool          `json:"hide_in_fullscreen"`
	ContentProtection bool          `json:"content_protection"`
	Locked            bool          `json:"locked"`
	PrivacyVeil       bool          `json:"privacy_veil"`
	PrivacyReason     string        `json:"privacy_reason,omitempty"`
	AirgapPaused      bool          `json:"airgap_paused"`
	AvoidRect         *WatchPipRect `json:"avoid_rect,omitempty"`
}

// DefaultWatchPipPolicy returns the safe default Watch PiP policy.
func DefaultWatchPipPolicy() WatchPipPolicy {
	return WatchPipPolicy{
		AutoShow:          true,
		AlwaysOnTop:       true,
		HideInFullscreen:  false,
		ContentProtection: true,
	}
}

// WatchPipPolicyPatch is the JSON request body accepted by
// PUT /open-kitchen/watch-pip/policy.
type WatchPipPolicyPatch struct {
	AutoShow          *bool         `json:"auto_show,omitempty"`
	AlwaysOnTop       *bool         `json:"always_on_top,omitempty"`
	HideInFullscreen  *bool         `json:"hide_in_fullscreen,omitempty"`
	ContentProtection *bool         `json:"content_protection,omitempty"`
	Locked            *bool         `json:"locked,omitempty"`
	PrivacyVeil       *bool         `json:"privacy_veil,omitempty"`
	PrivacyReason     *string       `json:"privacy_reason,omitempty"`
	AirgapPaused      *bool         `json:"airgap_paused,omitempty"`
	AvoidRect         *WatchPipRect `json:"avoid_rect,omitempty"`
	ClearAvoidRect    bool          `json:"clear_avoid_rect,omitempty"`
	WatchPipVisible   *bool         `json:"watch_pip_visible,omitempty"`
	NativePipCapable  *bool         `json:"native_pip_capable,omitempty"`
}

// NativeCuaPipBounds reports the live visibility and top-left screen coordinates
// of the macOS native FloatingPIP overlay.
type NativeCuaPipBounds struct {
	Visible bool          `json:"visible"`
	Corner  int           `json:"corner,omitempty"`
	Bounds  *WatchPipRect `json:"bounds,omitempty"`
}

// NativeCuaPipState is included in OpenKitchenSnapshot so Desktop WatchPipModule
// can avoid overlapping macOS native FloatingPIP and decide when to display
// cross-platform throttled CUA cards.
type NativeCuaPipState struct {
	Supported bool          `json:"supported"`
	Active    bool          `json:"active"`
	Visible   bool          `json:"visible"`
	TaskCount int           `json:"task_count"`
	Corner    int           `json:"corner,omitempty"`
	Bounds    *WatchPipRect `json:"bounds,omitempty"`
}

type cuaPipSessionRecord struct {
	sessionID         string
	taskID            string
	op                *operation
	agentID           string
	roomID            string
	runRef            string
	pid               int
	windowID          uint32
	appName           string
	bundleID          string
	state             OpenKitchenState
	stepKind          string
	stepSummary       string
	captureGeneration uint64
	frameSeq          uint64
	frameDataURL      string
	frameWidth        int
	frameHeight       int
	lastFrameAt       time.Time
	watchStartedAt    time.Time
	watching          bool
	watchUntil        time.Time
	inputYieldUntil   time.Time
	feedStatus        string
	feedDegraded      bool
	updatedAt         time.Time
}

type cuaPipCaptureToken struct {
	sessionID  string
	op         *operation
	pid        int
	windowID   uint32
	privacyGen uint64
	sessionGen uint64
}

type cuaPipController struct {
	manager *Manager

	mu                       sync.Mutex
	closed                   bool
	privacyGeneration        uint64
	desktopPolicy            WatchPipPolicy
	nativePipCapableOverride *bool
	daemonAirgapPaused       bool
	daemonVaultFillCount     int
	nativeBounds             NativeCuaPipBounds
	sessions                 map[string]*cuaPipSessionRecord
	watchRunning             bool
	watchWake                chan struct{}
	stopWatch                chan struct{}
	watchDone                chan struct{}
	watchCtx                 context.Context
	cancelWatch              context.CancelFunc

	// Test seams.
	captureFrameFn      func(ctx context.Context, op *operation, pid int, windowID uint32) (*openKitchenCapturedFrame, error)
	nowFn               func() time.Time
	onNativeBlockedStop func(taskIDs []string, windowIDs []uint32, stopAll bool)
}

func newCuaPipController(manager *Manager) *cuaPipController {
	watchCtx, cancelWatch := context.WithCancel(context.Background())
	return &cuaPipController{
		manager:            manager,
		desktopPolicy:      DefaultWatchPipPolicy(),
		daemonAirgapPaused: airgap.Enabled(),
		sessions:           map[string]*cuaPipSessionRecord{},
		watchWake:          make(chan struct{}, 1),
		stopWatch:          make(chan struct{}),
		watchCtx:           watchCtx,
		cancelWatch:        cancelWatch,
		nowFn:              time.Now,
	}
}

func (c *cuaPipController) now() time.Time {
	if c != nil && c.nowFn != nil {
		return c.nowFn()
	}
	return time.Now()
}

func (c *cuaPipController) advancePrivacyGenerationLocked() {
	c.privacyGeneration++
	for _, rec := range c.sessions {
		rec.captureGeneration++
		rec.frameDataURL = ""
	}
}

func (c *cuaPipController) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	cancelWatch := c.cancelWatch
	close(c.stopWatch)
	watchDone := c.watchDone
	c.advancePrivacyGenerationLocked()
	clear(c.sessions)
	c.mu.Unlock()
	if cancelWatch != nil {
		cancelWatch()
	}
	if watchDone != nil {
		<-watchDone
	}
}

func cloneWatchPipRect(r *WatchPipRect) *WatchPipRect {
	if r == nil || r.Width <= 0 || r.Height <= 0 {
		return nil
	}
	cp := *r
	return &cp
}

func (c *cuaPipController) effectivePolicyLocked() WatchPipPolicy {
	policy := c.desktopPolicy
	policy.AvoidRect = cloneWatchPipRect(policy.AvoidRect)
	if c.daemonAirgapPaused || airgap.Enabled() {
		policy.AirgapPaused = true
	}
	if c.daemonVaultFillCount > 0 {
		policy.PrivacyVeil = true
		if policy.PrivacyReason == "" {
			policy.PrivacyReason = "vault_fill"
		}
	}
	if policy.Locked {
		policy.PrivacyVeil = true
		policy.PrivacyReason = "locked"
	}
	return policy
}

// EffectivePolicy returns the merged policy currently enforced across native
// FloatingPIP and cross-platform CUA Watch PiP.
func (c *cuaPipController) EffectivePolicy() WatchPipPolicy {
	if c == nil {
		return DefaultWatchPipPolicy()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.effectivePolicyLocked()
}

func (c *cuaPipController) nativePipSupportedLocked() bool {
	if c == nil || c.manager == nil {
		return false
	}
	if !c.manager.features().PiP {
		return false
	}
	if c.nativePipCapableOverride != nil {
		return *c.nativePipCapableOverride
	}
	goos := c.manager.goos
	if goos == "" {
		goos = runtime.GOOS
	}
	if goos != "darwin" {
		return false
	}
	return isDarwinNativePipOS()
}

// NativePipSupported reports whether macOS 14+ native FloatingPIP handles CUA
// cards on this machine. When false (Windows, Linux, macOS < 14, or PiP flag
// disabled), active CUA sessions automatically feed into WatchPipModule.
func (c *cuaPipController) NativePipSupported() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.nativePipSupportedLocked()
}

// ApplyPolicyPatch applies a partial policy update from Desktop WatchPipModule,
// immediately forwards it to the macOS native FloatingPIP watcher, and wipes
// cached CUA frames whenever locked, airgap-paused, or privacy-veiled.
func (c *cuaPipController) ApplyPolicyPatch(patch WatchPipPolicyPatch) WatchPipPolicy {
	if c == nil {
		return DefaultWatchPipPolicy()
	}
	c.mu.Lock()
	prevEffective := c.effectivePolicyLocked()
	if patch.AutoShow != nil {
		c.desktopPolicy.AutoShow = *patch.AutoShow
	}
	if patch.AlwaysOnTop != nil {
		c.desktopPolicy.AlwaysOnTop = *patch.AlwaysOnTop
	}
	if patch.HideInFullscreen != nil {
		c.desktopPolicy.HideInFullscreen = *patch.HideInFullscreen
	}
	if patch.ContentProtection != nil {
		c.desktopPolicy.ContentProtection = *patch.ContentProtection
	}
	if patch.Locked != nil {
		c.desktopPolicy.Locked = *patch.Locked
	}
	if patch.PrivacyVeil != nil {
		c.desktopPolicy.PrivacyVeil = *patch.PrivacyVeil
	}
	if patch.PrivacyReason != nil {
		c.desktopPolicy.PrivacyReason = strings.TrimSpace(*patch.PrivacyReason)
	}
	if patch.AirgapPaused != nil {
		c.desktopPolicy.AirgapPaused = *patch.AirgapPaused
	}
	if patch.ClearAvoidRect || (patch.WatchPipVisible != nil && !*patch.WatchPipVisible) {
		c.desktopPolicy.AvoidRect = nil
	} else if patch.AvoidRect != nil && patch.AvoidRect.Width > 0 && patch.AvoidRect.Height > 0 {
		c.desktopPolicy.AvoidRect = cloneWatchPipRect(patch.AvoidRect)
	}
	if patch.NativePipCapable != nil {
		val := *patch.NativePipCapable
		c.nativePipCapableOverride = &val
	}
	effective := c.effectivePolicyLocked()
	wasSuppressed := prevEffective.Locked || prevEffective.AirgapPaused || prevEffective.PrivacyVeil
	nowSuppressed := effective.Locked || effective.AirgapPaused || effective.PrivacyVeil
	// Advance capture generation when entering, updating, or exiting any
	// suppressed state so in-flight captures from before or during lock,
	// airgap, or privacy veil cannot publish after a quick unlock/clear.
	if nowSuppressed || wasSuppressed {
		c.advancePrivacyGenerationLocked()
	}
	hasSessions := len(c.sessions) > 0
	c.mu.Unlock()

	if c.manager != nil {
		if shared := c.manager.sharedWindowShareIfStarted(); shared != nil {
			shared.setPiPPolicy(effective)
		}
		if hasSessions && c.manager.openKitchen != nil {
			c.manager.openKitchen.NotifyCuaPipChanged()
		}
	}
	return effective
}

// SetDaemonAirgapPaused propagates local Flight Mode transitions immediately to
// native FloatingPIP and cross-platform CUA frames.
func (c *cuaPipController) SetDaemonAirgapPaused(paused bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	prevEffective := c.effectivePolicyLocked()
	c.daemonAirgapPaused = paused
	effective := c.effectivePolicyLocked()
	if paused || prevEffective.AirgapPaused || effective.AirgapPaused {
		c.advancePrivacyGenerationLocked()
	}
	c.mu.Unlock()

	if c.manager != nil {
		if shared := c.manager.sharedWindowShareIfStarted(); shared != nil {
			shared.setPiPPolicy(effective)
		}
		if c.manager.openKitchen != nil {
			c.manager.openKitchen.NotifyCuaPipChanged()
		}
	}
}

// HandleBlockedAppsChanged immediately advances capture generations, wipes
// cached CUA PiP frames, and stops live macOS 14+ native FloatingPIP
// ScreenCaptureKit streams whenever the user updates blocked-app rules.
//
// Lock ordering invariant: never hold c.mu or m.computerUseMu while running OS
// probes, acquiring op.cuaMu, or invoking windowShareWatcher stop methods.
func (c *cuaPipController) HandleBlockedAppsChanged() {
	if c == nil {
		return
	}
	store := (*permission.CuaBlockedAppsStore)(nil)
	if c.manager != nil {
		store = c.manager.CuaBlockedAppsStore()
	}
	failClosed := store != nil && store.IsFailClosed()
	matchBlocked := func(pid int, bundleID, appName string, windowID uint32) bool {
		if failClosed {
			return true
		}
		if c.manager == nil {
			return false
		}
		return c.manager.isWindowIdentityBlocked(context.Background(), pid, bundleID, appName, windowID)
	}

	type sessionSnapshot struct {
		sessionID string
		taskID    string
		pid       int
		bundleID  string
		appName   string
		windowID  uint32
	}
	type compWindowSnapshot struct {
		op       *operation
		windowID uint32
		pid      int
		bundleID string
		appName  string
	}

	// Phase 1: Snapshot CUA PiP sessions under c.mu only (zero OS probes).
	c.mu.Lock()
	c.advancePrivacyGenerationLocked()
	nativeSupported := c.nativePipSupportedLocked()
	hasSessions := len(c.sessions) > 0
	hadNativeBounds := c.nativeBounds.Visible
	onNativeStop := c.onNativeBlockedStop
	sessionSnaps := make([]sessionSnapshot, 0, len(c.sessions))
	for sessionID, rec := range c.sessions {
		sessionSnaps = append(sessionSnaps, sessionSnapshot{
			sessionID: sessionID,
			taskID:    rec.taskID,
			pid:       rec.pid,
			bundleID:  rec.bundleID,
			appName:   rec.appName,
			windowID:  rec.windowID,
		})
	}
	c.mu.Unlock()

	// Phase 2: Snapshot computerUseWindows under computerUseMu only (no op.cuaMu, no OS probes).
	var compSnaps []compWindowSnapshot
	if c.manager != nil {
		c.manager.computerUseMu.Lock()
		for op, windows := range c.manager.computerUseWindows {
			for wid, entry := range windows {
				compSnaps = append(compSnaps, compWindowSnapshot{
					op:       op,
					windowID: wid,
					pid:      entry.pid,
					bundleID: entry.bundleID,
					appName:  entry.appName,
				})
			}
		}
		c.manager.computerUseMu.Unlock()
	}

	// Phase 3: Evaluate blocklist matches outside all locks and collect per-op watchers
	// by acquiring op.cuaMu independently (never nested inside computerUseMu or c.mu).
	var blockedSessions []sessionSnapshot
	var blockedTasks []string
	var blockedWindows []uint32
	for _, snap := range sessionSnaps {
		if !matchBlocked(snap.pid, snap.bundleID, snap.appName, snap.windowID) {
			continue
		}
		blockedSessions = append(blockedSessions, snap)
		if snap.taskID != "" {
			blockedTasks = append(blockedTasks, snap.taskID)
		}
		if snap.windowID != 0 {
			blockedWindows = append(blockedWindows, snap.windowID)
		}
	}

	var blockedComp []compWindowSnapshot
	matchedOps := make(map[*operation]bool)
	for _, snap := range compSnaps {
		if !matchBlocked(snap.pid, snap.bundleID, snap.appName, snap.windowID) {
			continue
		}
		blockedComp = append(blockedComp, snap)
		if snap.op != nil {
			matchedOps[snap.op] = true
		}
	}

	var perOpWatchers []*windowShareWatcher
	for op := range matchedOps {
		op.cuaMu.Lock()
		if op.cua != nil && op.cua.windowShare != nil && !op.cua.windowShareShared {
			perOpWatchers = append(perOpWatchers, op.cua.windowShare)
		}
		op.cuaMu.Unlock()
	}

	stoppedWindowShare := false
	if c.manager != nil {
		if shared := c.manager.sharedWindowShareIfStarted(); shared != nil {
			if failClosed {
				shared.stopAll()
				stoppedWindowShare = true
			} else {
				if shared.stopMatchingIdentity(matchBlocked) {
					stoppedWindowShare = true
				}
				for _, tid := range blockedTasks {
					shared.stopTask(tid)
					stoppedWindowShare = true
				}
			}
		}
		for _, watcher := range perOpWatchers {
			if failClosed {
				watcher.stopAll()
				stoppedWindowShare = true
			} else if watcher.stopMatchingIdentity(matchBlocked) {
				stoppedWindowShare = true
			}
		}
	}

	// Phase 4: Re-acquire computerUseMu and c.mu independently with identity
	// verification to prune matched entries without TOCTOU races or lock nesting.
	if c.manager != nil && (failClosed || len(blockedComp) > 0) {
		c.manager.computerUseMu.Lock()
		if failClosed {
			clear(c.manager.computerUseWindows)
		} else {
			for _, snap := range blockedComp {
				windows := c.manager.computerUseWindows[snap.op]
				if windows == nil {
					continue
				}
				cur, ok := windows[snap.windowID]
				if !ok {
					continue
				}
				if cur.pid == snap.pid && cur.bundleID == snap.bundleID && cur.appName == snap.appName {
					delete(windows, snap.windowID)
					if len(windows) == 0 {
						delete(c.manager.computerUseWindows, snap.op)
					}
				}
			}
		}
		c.manager.computerUseMu.Unlock()
	}

	stoppedNativeSessions := false
	if nativeSupported && (failClosed || len(blockedSessions) > 0) {
		c.mu.Lock()
		if c.nativePipSupportedLocked() {
			if failClosed {
				if len(c.sessions) > 0 {
					clear(c.sessions)
					stoppedNativeSessions = true
				}
			} else {
				for _, snap := range blockedSessions {
					rec, ok := c.sessions[snap.sessionID]
					if !ok {
						continue
					}
					if rec.windowID == snap.windowID && rec.pid == snap.pid && rec.bundleID == snap.bundleID && rec.appName == snap.appName {
						delete(c.sessions, snap.sessionID)
						stoppedNativeSessions = true
					}
				}
			}
			if len(c.sessions) == 0 && c.nativeBounds.Visible {
				c.nativeBounds = NativeCuaPipBounds{}
			}
		}
		c.mu.Unlock()
	}

	if onNativeStop != nil && (failClosed || len(blockedTasks) > 0 || len(blockedWindows) > 0) {
		onNativeStop(blockedTasks, blockedWindows, failClosed)
	}
	if (hasSessions || stoppedNativeSessions || stoppedWindowShare || hadNativeBounds) && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

func (c *cuaPipController) isTargetBlocked(pid int, bundleID, appName string, windowID uint32) bool {
	if c == nil || c.manager == nil {
		return false
	}
	if c.manager.isWindowIdentityBlocked(context.Background(), pid, bundleID, appName, windowID) {
		return true
	}
	store := c.manager.CuaBlockedAppsStore()
	if store != nil && store.HasRulesOrFailClosed() {
		return c.manager.isForegroundWindowBlocked(context.Background())
	}
	return false
}

// SetDaemonVaultFillActive toggles real-time Fill-Not-Reveal privacy masking on
// native FloatingPIP and cross-platform CUA frames whenever a vault fill runs.
func (c *cuaPipController) SetDaemonVaultFillActive(active bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	prevEffective := c.effectivePolicyLocked()
	if active {
		c.daemonVaultFillCount++
	} else if c.daemonVaultFillCount > 0 {
		c.daemonVaultFillCount--
	}
	effective := c.effectivePolicyLocked()
	if effective.PrivacyVeil || prevEffective.PrivacyVeil {
		c.advancePrivacyGenerationLocked()
	}
	c.mu.Unlock()

	if c.manager != nil {
		if shared := c.manager.sharedWindowShareIfStarted(); shared != nil {
			shared.setPiPPolicy(effective)
		}
		if c.manager.openKitchen != nil {
			c.manager.openKitchen.NotifyCuaPipChanged()
		}
	}
}

// HandleNativeBoundsChanged records bounds reported by macOS FloatingPIP.swift
// and broadcasts an OpenKitchen snapshot update for anti-overlap coordination.
func (c *cuaPipController) HandleNativeBoundsChanged(bounds NativeCuaPipBounds) {
	if c == nil {
		return
	}
	c.mu.Lock()
	bounds.Bounds = cloneWatchPipRect(bounds.Bounds)
	c.nativeBounds = bounds
	c.mu.Unlock()

	if c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

// NativeState returns the current macOS native FloatingPIP state for inclusion
// in OpenKitchenSnapshot.
func (c *cuaPipController) NativeState() *NativeCuaPipState {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	supported := c.nativePipSupportedLocked()
	taskCount := len(c.sessions)
	bounds := c.nativeBounds
	c.mu.Unlock()

	state := &NativeCuaPipState{
		Supported: supported,
		Active:    supported && (taskCount > 0 || bounds.Visible),
		Visible:   supported && bounds.Visible,
		TaskCount: taskCount,
		Corner:    bounds.Corner,
		Bounds:    cloneWatchPipRect(bounds.Bounds),
	}
	return state
}

func cuaPipSessionIDForOp(op *operation) string {
	if op == nil {
		return ""
	}
	base := strings.TrimSpace(op.identity.OperationID)
	if base == "" {
		base = strings.TrimSpace(op.label)
	}
	if base == "" {
		base = fmt.Sprintf("op-%p", op)
	}
	return cuaPipSessionPrefix + base
}

func isCuaPipSessionID(sessionID string) bool {
	return strings.HasPrefix(sessionID, cuaPipSessionPrefix)
}

// RecordWindow registers or updates an active CUA operation window so
// cross-platform Watch PiP (and native task counts) stay in sync.
func (c *cuaPipController) RecordWindow(op *operation, pid int, bundleID, appName string, windowID uint32) {
	if c == nil || op == nil || windowID == 0 {
		return
	}
	if c.isTargetBlocked(pid, bundleID, appName, windowID) {
		c.ClearOperation(op)
		if c.manager != nil {
			if shared := c.manager.sharedWindowShareIfStarted(); shared != nil {
				if taskID := strings.TrimSpace(op.label); taskID != "" {
					shared.stopTask(taskID)
				}
				shared.stopMatchingIdentity(func(wPID int, wBundle, wApp string, wID uint32) bool {
					return wID == windowID || c.manager.isWindowIdentityBlocked(context.Background(), wPID, wBundle, wApp, wID)
				})
			}
		}
		return
	}
	sessionID := cuaPipSessionIDForOp(op)
	if sessionID == "" {
		return
	}
	now := c.now()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	rec := c.sessions[sessionID]
	if rec == nil {
		rec = &cuaPipSessionRecord{
			sessionID:         sessionID,
			taskID:            strings.TrimSpace(op.label),
			op:                op,
			agentID:           op.spec.AgentID,
			roomID:            op.spec.ScopeID,
			runRef:            op.spec.ExecutionRunRef,
			state:             OpenKitchenStateBrowsing,
			captureGeneration: c.privacyGeneration,
			feedStatus:        "live",
			stepKind:          "cua_control",
			stepSummary:       describeCuaStep("cua_control", appName),
		}
		c.sessions[sessionID] = rec
	} else if rec.windowID != windowID || (pid > 0 && rec.pid != pid) {
		// A new target must invalidate both the daemon frame and the
		// desktop's copy before the next capture can complete.
		rec.frameSeq++
		rec.frameDataURL = ""
		rec.frameWidth, rec.frameHeight = 0, 0
		rec.pid, rec.bundleID, rec.appName = 0, "", ""
		if rec.state != OpenKitchenStateUserTakingOver {
			rec.stepSummary = ""
		}
	}
	if rec.windowID != 0 && rec.windowID != windowID {
		rec.captureGeneration++
		rec.frameDataURL = ""
	}
	rec.op = op
	if pid > 0 {
		rec.pid = pid
	}
	if trimmed := strings.TrimSpace(bundleID); trimmed != "" {
		rec.bundleID = trimmed
	}
	if trimmed := strings.TrimSpace(appName); trimmed != "" {
		rec.appName = trimmed
	}
	rec.windowID = windowID
	if rec.stepSummary == "" {
		rec.stepSummary = describeCuaStep(rec.stepKind, rec.appName)
	}
	rec.updatedAt = now
	nativeSupported := c.nativePipSupportedLocked()
	c.mu.Unlock()

	if !nativeSupported && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

// ClearOperation removes a completed or cancelled CUA operation from tracking.
func (c *cuaPipController) ClearOperation(op *operation) {
	if c == nil || op == nil {
		return
	}
	c.mu.Lock()
	removed := false
	for id, rec := range c.sessions {
		if rec.op == op {
			rec.captureGeneration++
			rec.frameDataURL = ""
			delete(c.sessions, id)
			removed = true
		}
	}
	c.mu.Unlock()
	if removed && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

// ClearAll removes all tracked CUA watch sessions.
func (c *cuaPipController) ClearAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	had := len(c.sessions) > 0
	c.advancePrivacyGenerationLocked()
	clear(c.sessions)
	c.mu.Unlock()
	if had && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

// NoteInputActivity records a CUA keyboard/mouse input action and engages the
// Alma-inspired 1200ms input-yield capture pause so screenshots never contend
// with live pointer/keyboard dispatch.
func (c *cuaPipController) NoteInputActivity(op *operation, kind string) {
	if c == nil || op == nil {
		return
	}
	sessionID := cuaPipSessionIDForOp(op)
	now := c.now()
	c.mu.Lock()
	rec := c.sessions[sessionID]
	if rec == nil || c.closed {
		c.mu.Unlock()
		return
	}
	rec.inputYieldUntil = now.Add(cuaPipInputYieldDuration)
	rec.stepKind = kind
	rec.stepSummary = describeCuaStep(kind, rec.appName)
	rec.feedStatus = "input_yield"
	rec.feedDegraded = false
	rec.updatedAt = now
	nativeSupported := c.nativePipSupportedLocked()
	c.mu.Unlock()

	if !nativeSupported && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

func (c *cuaPipController) beginCaptureLocked(sessionID string, op *operation, requireWatching bool) (cuaPipCaptureToken, bool) {
	if c.closed || op == nil {
		return cuaPipCaptureToken{}, false
	}
	rec := c.sessions[sessionID]
	if rec == nil || rec.op != op || (requireWatching && !rec.watching) {
		return cuaPipCaptureToken{}, false
	}
	policy := c.effectivePolicyLocked()
	if policy.Locked || policy.AirgapPaused || policy.PrivacyVeil || op.isVaultScreenshotSuppressed() {
		rec.frameDataURL = ""
		return cuaPipCaptureToken{}, false
	}
	if c.isTargetBlocked(rec.pid, rec.bundleID, rec.appName, rec.windowID) {
		rec.frameDataURL = ""
		return cuaPipCaptureToken{}, false
	}
	return cuaPipCaptureToken{
		sessionID:  sessionID,
		op:         op,
		pid:        rec.pid,
		windowID:   rec.windowID,
		privacyGen: c.privacyGeneration,
		sessionGen: rec.captureGeneration,
	}, true
}

func (c *cuaPipController) beginCapture(sessionID string, op *operation, requireWatching bool) (cuaPipCaptureToken, bool) {
	if c == nil || op == nil || sessionID == "" {
		return cuaPipCaptureToken{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.beginCaptureLocked(sessionID, op, requireWatching)
}

func (c *cuaPipController) commitCapturedFrameLocked(
	token cuaPipCaptureToken,
	boundedURL string,
	width, height int,
	now time.Time,
	requireWatching bool,
	respectInputYield bool,
) bool {
	if c.closed || token.op == nil {
		return false
	}
	rec := c.sessions[token.sessionID]
	if rec == nil || rec.op != token.op || (requireWatching && !rec.watching) {
		return false
	}
	policy := c.effectivePolicyLocked()
	if policy.Locked || policy.AirgapPaused || policy.PrivacyVeil || token.op.isVaultScreenshotSuppressed() {
		rec.frameDataURL = ""
		return false
	}
	if c.isTargetBlocked(rec.pid, rec.bundleID, rec.appName, rec.windowID) {
		rec.frameDataURL = ""
		return false
	}
	if c.privacyGeneration != token.privacyGen ||
		rec.captureGeneration != token.sessionGen ||
		rec.pid != token.pid ||
		rec.windowID != token.windowID {
		return false
	}
	if respectInputYield && now.Before(rec.inputYieldUntil) {
		return false
	}
	if !rec.lastFrameAt.IsZero() && now.Sub(rec.lastFrameAt) < cuaPipMinFrameInterval {
		return false
	}
	rec.frameSeq++
	rec.frameDataURL = boundedURL
	rec.frameWidth = width
	rec.frameHeight = height
	rec.lastFrameAt = now
	rec.feedDegraded = false
	if now.Before(rec.inputYieldUntil) {
		rec.feedStatus = "input_yield"
	} else {
		rec.feedStatus = "live"
	}
	rec.updatedAt = now
	return true
}

// BeginOpportunisticCapture snapshots the session's monotonic privacy and
// capture generations before an asynchronous CUA screenshot capture starts so
// any intervening lock, Flight Mode, or vault suppression invalidates the frame.
func (c *cuaPipController) BeginOpportunisticCapture(op *operation) (cuaPipCaptureToken, bool) {
	if c == nil || op == nil {
		return cuaPipCaptureToken{}, false
	}
	return c.beginCapture(cuaPipSessionIDForOp(op), op, false)
}

// PublishOpportunisticFrameWithToken commits a previously captured CUA image
// only when the session's privacy and capture generations still match `token`.
func (c *cuaPipController) PublishOpportunisticFrameWithToken(token cuaPipCaptureToken, dataURL string, width, height int) bool {
	if c == nil || token.op == nil {
		return false
	}
	boundedURL, ok := sanitizeCuaPipFrameDataURL(dataURL)
	if !ok {
		return false
	}
	now := c.now()
	c.mu.Lock()
	committed := c.commitCapturedFrameLocked(token, boundedURL, width, height, now, false, false)
	nativeSupported := c.nativePipSupportedLocked()
	c.mu.Unlock()

	if !committed {
		return false
	}
	if !nativeSupported && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
	return true
}

// PublishOpportunisticFrame updates a cross-platform CUA session with an image
// already captured by a CUA tool call, honoring the 3 fps ceiling, the 192 KiB
// frame size hard cap, capture generation barriers, and all privacy/lock/airgap
// suppression rules.
func (c *cuaPipController) PublishOpportunisticFrame(op *operation, dataURL string, width, height int) bool {
	token, ok := c.BeginOpportunisticCapture(op)
	if !ok {
		return false
	}
	return c.PublishOpportunisticFrameWithToken(token, dataURL, width, height)
}

// SetWatching acquires or releases the zero-idle watch lease for a
// cross-platform CUA PiP session. Zero goroutines run when no session is watched.
func (c *cuaPipController) SetWatching(sessionID string, watching bool) bool {
	if c == nil || !isCuaPipSessionID(sessionID) {
		return false
	}
	c.mu.Lock()
	rec := c.sessions[sessionID]
	if rec == nil || c.closed {
		c.mu.Unlock()
		return false
	}
	now := c.now()
	rec.watching = watching
	if watching {
		rec.watchUntil = now.Add(openKitchenWatchTTL)
		if rec.watchStartedAt.IsZero() {
			rec.watchStartedAt = now
		}
		c.ensureWatcherLocked()
	} else {
		rec.captureGeneration++
		rec.watchUntil = time.Time{}
		rec.watchStartedAt = time.Time{}
	}
	select {
	case c.watchWake <- struct{}{}:
	default:
	}
	c.mu.Unlock()
	return true
}

// StartTakeover pauses the controlled CUA operation so the owner can take over.
func (c *cuaPipController) StartTakeover(sessionID string) error {
	if c == nil || !isCuaPipSessionID(sessionID) {
		return errors.New("session not found")
	}
	c.mu.Lock()
	rec := c.sessions[sessionID]
	if rec == nil || c.closed {
		c.mu.Unlock()
		return errors.New("session not found")
	}
	op := rec.op
	rec.state = OpenKitchenStateUserTakingOver
	rec.stepKind = "takeover"
	rec.stepSummary = "You are in control — hand back when ready"
	rec.updatedAt = c.now()
	c.mu.Unlock()

	if op != nil {
		if op.pauseGate != nil {
			op.pauseGate.SetPaused(true)
		}
		if op.openKitchenGate != nil {
			op.openKitchenGate.SetPaused(true)
		}
	}
	if c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
	return nil
}

// ResumeTakeover unpauses a CUA operation after human takeover.
func (c *cuaPipController) ResumeTakeover(sessionID string) error {
	if c == nil || !isCuaPipSessionID(sessionID) {
		return errors.New("session not found")
	}
	c.mu.Lock()
	rec := c.sessions[sessionID]
	if rec == nil || c.closed {
		c.mu.Unlock()
		return errors.New("session not found")
	}
	op := rec.op
	rec.state = OpenKitchenStateBrowsing
	rec.stepKind = "cua_control"
	rec.stepSummary = describeCuaStep("cua_control", rec.appName)
	rec.updatedAt = c.now()
	c.mu.Unlock()

	if op != nil {
		if op.pauseGate != nil {
			op.pauseGate.SetPaused(false)
		}
		if op.openKitchenGate != nil {
			op.openKitchenGate.SetPaused(false)
		}
	}
	if c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
	return nil
}

// StopSession performs an immediate emergency stop on a watched CUA operation.
func (c *cuaPipController) StopSession(sessionID string) bool {
	if c == nil || !isCuaPipSessionID(sessionID) {
		return false
	}
	c.mu.Lock()
	rec := c.sessions[sessionID]
	if rec == nil {
		c.mu.Unlock()
		return false
	}
	op := rec.op
	taskID := rec.taskID
	rec.captureGeneration++
	rec.frameDataURL = ""
	rec.watching = false
	rec.watchUntil = time.Time{}
	delete(c.sessions, sessionID)
	c.mu.Unlock()

	if c.manager != nil {
		if op != nil {
			c.manager.clearComputerUseOperation(op)
		}
		if shared := c.manager.sharedWindowShareIfStarted(); shared != nil && taskID != "" {
			shared.stopTask(taskID)
		}
		if op != nil && op.cancel != nil {
			op.cancel()
		}
		if c.manager.openKitchen != nil {
			c.manager.openKitchen.NotifyCuaPipChanged()
		}
	}
	return true
}

// SessionViews returns cross-platform CUA Watch PiP session views for
// OpenKitchenSnapshot when native macOS 14+ FloatingPIP is unavailable.
func (c *cuaPipController) SessionViews(includeFrame bool, minSeq uint64) []OpenKitchenSessionView {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.nativePipSupportedLocked() || len(c.sessions) == 0 {
		return nil
	}
	policy := c.effectivePolicyLocked()
	now := c.now()
	views := make([]OpenKitchenSessionView, 0, len(c.sessions))
	for _, rec := range c.sessions {
		blockedAppSuppressed := c.isTargetBlocked(rec.pid, rec.bundleID, rec.appName, rec.windowID)
		vaultSuppressed := policy.PrivacyVeil || blockedAppSuppressed || (rec.op != nil && rec.op.isVaultScreenshotSuppressed())
		inputYieldActive := now.Before(rec.inputYieldUntil)
		feedStatus := rec.feedStatus
		feedDegraded := rec.feedDegraded
		if blockedAppSuppressed {
			feedStatus = "privacy_blocked"
			feedDegraded = false
		} else if policy.Locked || policy.AirgapPaused || vaultSuppressed {
			feedStatus = "paused"
			feedDegraded = false
		} else if inputYieldActive {
			feedStatus = "input_yield"
			feedDegraded = false
		} else if rec.watching {
			refTime := rec.lastFrameAt
			if refTime.IsZero() {
				refTime = rec.watchStartedAt
			}
			if !refTime.IsZero() && now.Sub(refTime) >= cuaPipWatchdogTimeout {
				feedStatus = "watchdog_timeout"
				feedDegraded = true
			} else if feedStatus == "" || feedStatus == "input_yield" {
				feedStatus = "live"
				feedDegraded = false
			}
		} else if feedStatus == "" {
			feedStatus = "live"
		}

		label := rec.appName
		if label == "" {
			label = rec.bundleID
		}
		if label == "" {
			label = "Desktop App"
		}
		view := OpenKitchenSessionView{
			SessionID:       rec.sessionID,
			AgentID:         rec.agentID,
			RoomID:          rec.roomID,
			RunRef:          rec.runRef,
			TaskID:          rec.taskID,
			SourceKind:      "cua",
			AppName:         rec.appName,
			BundleID:        rec.bundleID,
			State:           rec.state,
			PageTitle:       label,
			Domain:          label,
			StepKind:        rec.stepKind,
			StepSummary:     rec.stepSummary,
			FrameSeq:        rec.frameSeq,
			FrameWidth:      rec.frameWidth,
			FrameHeight:     rec.frameHeight,
			CanTakeOver:     rec.state == OpenKitchenStateBrowsing || rec.state == OpenKitchenStateNeedsTakeover,
			Interactive:     rec.state == OpenKitchenStateUserTakingOver,
			Isolated:        false,
			VaultFillActive: vaultSuppressed,
			FeedStatus:      feedStatus,
			FeedDegraded:    feedDegraded,
			UpdatedAt:       rec.updatedAt.UTC().Format(time.RFC3339),
		}
		if inputYieldActive {
			view.InputYieldUntil = rec.inputYieldUntil.UTC().Format(time.RFC3339)
		}
		if includeFrame {
			if blockedAppSuppressed {
				view.StepSummary = "Paused — blocked app protected"
				view.FrameDataURL = cuaPipRedactedPlaceholderDataURL()
				view.FrameWidth = 16
				view.FrameHeight = 9
			} else if !policy.Locked && !policy.AirgapPaused && !vaultSuppressed && rec.frameDataURL != "" && (minSeq == 0 || rec.frameSeq > minSeq) {
				view.FrameDataURL = rec.frameDataURL
			}
		} else if blockedAppSuppressed {
			view.StepSummary = "Paused — blocked app protected"
		}
		views = append(views, view)
	}
	slices.SortFunc(views, func(a, b OpenKitchenSessionView) int {
		return strings.Compare(b.UpdatedAt, a.UpdatedAt)
	})
	return views
}

func (c *cuaPipController) ensureWatcherLocked() {
	if c.watchRunning || c.closed {
		return
	}
	c.watchRunning = true
	c.watchDone = make(chan struct{})
	go c.watchLoop(c.watchDone)
}

func (c *cuaPipController) watchLoop(done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(cuaPipMinFrameInterval)
	defer ticker.Stop()
	for {
		select {
		case <-c.stopWatch:
			return
		case <-c.watchWake:
		case <-ticker.C:
		}
		type captureTarget struct {
			token    cuaPipCaptureToken
			pid      int
			windowID uint32
		}
		var targets []captureTarget
		var watchdogChanged bool
		c.mu.Lock()
		now := c.now()
		policy := c.effectivePolicyLocked()
		anyWatching := false
		for _, rec := range c.sessions {
			if rec.watching && now.After(rec.watchUntil) {
				rec.captureGeneration++
				rec.watching = false
				rec.watchStartedAt = time.Time{}
			}
			if !rec.watching || c.nativePipSupportedLocked() {
				continue
			}
			anyWatching = true
			if policy.Locked || policy.AirgapPaused || policy.PrivacyVeil || (rec.op != nil && rec.op.isVaultScreenshotSuppressed()) {
				rec.captureGeneration++
				rec.frameDataURL = ""
				continue
			}
			// Alma-inspired 1200ms keyboard/mouse input yield pause.
			if now.Before(rec.inputYieldUntil) {
				if rec.feedStatus != "input_yield" {
					rec.feedStatus = "input_yield"
					rec.feedDegraded = false
					watchdogChanged = true
				}
				continue
			}
			// 4-second frame watchdog check.
			refTime := rec.lastFrameAt
			if refTime.IsZero() {
				refTime = rec.watchStartedAt
			}
			if !refTime.IsZero() && now.Sub(refTime) >= cuaPipWatchdogTimeout {
				if !rec.feedDegraded || rec.feedStatus != "watchdog_timeout" {
					rec.feedDegraded = true
					rec.feedStatus = "watchdog_timeout"
					rec.updatedAt = now
					watchdogChanged = true
				}
			}
			// Enforce 3 fps ceiling (>= 334ms between captures).
			if !rec.lastFrameAt.IsZero() && now.Sub(rec.lastFrameAt) < cuaPipMinFrameInterval {
				continue
			}
			token, ok := c.beginCaptureLocked(rec.sessionID, rec.op, true)
			if !ok {
				continue
			}
			targets = append(targets, captureTarget{
				token:    token,
				pid:      rec.pid,
				windowID: rec.windowID,
			})
		}
		if !anyWatching || c.closed {
			c.watchRunning = false
			c.mu.Unlock()
			return
		}
		captureFn := c.captureFrameFn
		c.mu.Unlock()

		if watchdogChanged && c.manager != nil && c.manager.openKitchen != nil {
			c.manager.openKitchen.NotifyCuaPipChanged()
		}

		for _, target := range targets {
			if c.watchCtx.Err() != nil {
				return
			}
			c.captureAndPublishWithToken(c.watchCtx, target.token, target.pid, target.windowID, captureFn)
		}
	}
}

func (c *cuaPipController) captureAndPublish(
	ctx context.Context,
	sessionID string,
	op *operation,
	pid int,
	windowID uint32,
	captureFn func(ctx context.Context, op *operation, pid int, windowID uint32) (*openKitchenCapturedFrame, error),
) {
	token, ok := c.beginCapture(sessionID, op, true)
	if !ok {
		return
	}
	c.captureAndPublishWithToken(ctx, token, pid, windowID, captureFn)
}

func (c *cuaPipController) captureAndPublishWithToken(
	ctx context.Context,
	token cuaPipCaptureToken,
	pid int,
	windowID uint32,
	captureFn func(ctx context.Context, op *operation, pid int, windowID uint32) (*openKitchenCapturedFrame, error),
) {
	if token.op == nil || token.op.isVaultScreenshotSuppressed() {
		return
	}
	if c.isTargetBlocked(pid, "", "", windowID) {
		return
	}
	captureCtx, cancel := context.WithTimeout(ctx, cuaPipCaptureTimeout)
	defer cancel()
	if captureFn == nil {
		captureFn = captureCuaWindowFrame
	}
	frame, err := captureFn(captureCtx, token.op, pid, windowID)
	if err != nil || frame == nil {
		return
	}
	boundedURL, ok := sanitizeCuaPipFrameDataURL(frame.DataURL)
	if !ok {
		return
	}
	now := c.now()
	c.mu.Lock()
	committed := c.commitCapturedFrameLocked(token, boundedURL, frame.Width, frame.Height, now, true, true)
	c.mu.Unlock()

	if committed && c.manager != nil && c.manager.openKitchen != nil {
		c.manager.openKitchen.NotifyCuaPipChanged()
	}
}

func isValidBase64Byte(b byte) bool {
	return (b >= 'A' && b <= 'Z') ||
		(b >= 'a' && b <= 'z') ||
		(b >= '0' && b <= '9') ||
		b == '+' || b == '/' || b == '='
}

func cuaPipBase64DecodedLenWithinLimit(payload string) bool {
	n := len(payload)
	if n < cuaPipMinFrameBase64Len || n > cuaPipMaxFrameBase64Len {
		return false
	}
	for i := 0; i < n; i++ {
		if !isValidBase64Byte(payload[i]) {
			return false
		}
	}
	padding := 0
	if strings.HasSuffix(payload, "==") {
		padding = 2
	} else if strings.HasSuffix(payload, "=") {
		padding = 1
	}
	decoded := (n*3)/4 - padding
	return decoded >= 0 && decoded <= cuaPipMaxFrameBytes
}

func sanitizeCuaPipFrameDataURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > cuaPipMaxFrameDataURLLen {
		return "", false
	}
	commaIdx := strings.IndexByte(trimmed, ',')
	if commaIdx <= 0 {
		return "", false
	}
	prefix := strings.ToLower(trimmed[:commaIdx+1])
	switch prefix {
	case "data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,":
	default:
		return "", false
	}
	payload := trimmed[commaIdx+1:]
	if !cuaPipBase64DecodedLenWithinLimit(payload) {
		return "", false
	}
	return trimmed, true
}

func encodeCuaPipJPEGWithinLimit(img image.Image, quality int) (string, bool) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		return "", false
	}
	if buf.Len() == 0 || buf.Len() > cuaPipMaxFrameBytes {
		return "", false
	}
	encoded := base64.StdEncoding.EncodeToString(buf.Bytes())
	return sanitizeCuaPipFrameDataURL("data:image/jpeg;base64," + encoded)
}

func reencodeCuaPipFrameWithinLimit(encoded string, width, height int) (*openKitchenCapturedFrame, error) {
	if len(encoded) > cuaPipMaxReencodeB64Bytes {
		return nil, errors.New("CUA frame exceeds size limit")
	}
	rawBytes, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, errors.New("CUA frame exceeds size limit")
	}
	decoded, _, err := decodeImageBounded(rawBytes)
	if err != nil {
		return nil, errors.New("CUA frame exceeds size limit")
	}
	bounds := decoded.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	outW, outH := width, height
	if outW <= 0 || outH <= 0 {
		outW, outH = srcW, srcH
	}
	for _, quality := range []int{openKitchenJPEGQuality, openKitchenJPEGQualityLow} {
		if url, ok := encodeCuaPipJPEGWithinLimit(decoded, quality); ok {
			return &openKitchenCapturedFrame{
				DataURL: url,
				Width:   outW,
				Height:  outH,
			}, nil
		}
	}
	if srcW <= 0 || srcH <= 0 {
		return nil, errors.New("CUA frame exceeds size limit")
	}
	maxSide := max(srcW, srcH)
	for _, targetMax := range []int{960, 640, 480} {
		if maxSide <= targetMax {
			continue
		}
		scale := float64(targetMax) / float64(maxSide)
		dstW := max(1, int(math.Round(float64(srcW)*scale)))
		dstH := max(1, int(math.Round(float64(srcH)*scale)))
		resized := downscaleImage(decoded, dstW, dstH)
		for _, quality := range []int{50, openKitchenJPEGQualityLow} {
			if url, ok := encodeCuaPipJPEGWithinLimit(resized, quality); ok {
				return &openKitchenCapturedFrame{
					DataURL: url,
					Width:   dstW,
					Height:  dstH,
				}, nil
			}
		}
	}
	return nil, errors.New("CUA frame exceeds size limit")
}

func captureCuaWindowFrame(ctx context.Context, op *operation, pid int, windowID uint32) (*openKitchenCapturedFrame, error) {
	if op == nil || windowID == 0 {
		return nil, errors.New("no active CUA window")
	}
	op.cuaMu.Lock()
	session := op.cua
	op.cuaMu.Unlock()
	if session == nil || session.client == nil {
		return nil, errors.New("no active CUA client")
	}
	args := map[string]any{
		"session":                    session.label,
		"window_id":                  windowID,
		"include_screenshot":         true,
		"include_accessibility_tree": false,
		"display_only":               true,
	}
	if pid > 0 {
		args["pid"] = pid
	}
	raw, err := session.client.request(ctx, "tools/call", map[string]any{
		"name":      "get_window_state",
		"arguments": args,
	})
	if err != nil {
		return nil, err
	}
	return extractCapturedFrameFromToolResult(raw)
}

func extractCapturedFrameFromToolResult(raw json.RawMessage) (*openKitchenCapturedFrame, error) {
	compacted := compactScreenshots(raw)
	var reply struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type     string `json:"type"`
			MimeType string `json:"mimeType"`
			Data     string `json:"data"`
		} `json:"content"`
		Structured struct {
			ScreenshotWidth  int `json:"screenshot_width"`
			ScreenshotHeight int `json:"screenshot_height"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(compacted, &reply); err != nil || reply.IsError {
		return nil, errors.New("invalid CUA frame response")
	}
	sawOversized := false
	for _, item := range reply.Content {
		if item.Type != "image" || strings.TrimSpace(item.Data) == "" {
			continue
		}
		mime := strings.TrimSpace(item.MimeType)
		if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
			continue
		}
		encoded := strings.TrimSpace(item.Data)
		if url, ok := sanitizeCuaPipFrameDataURL("data:" + mime + ";base64," + encoded); ok {
			return &openKitchenCapturedFrame{
				DataURL: url,
				Width:   reply.Structured.ScreenshotWidth,
				Height:  reply.Structured.ScreenshotHeight,
			}, nil
		}
		if len(encoded) > cuaPipMaxFrameBase64Len {
			reencoded, rErr := reencodeCuaPipFrameWithinLimit(
				encoded,
				reply.Structured.ScreenshotWidth,
				reply.Structured.ScreenshotHeight,
			)
			if rErr == nil && reencoded != nil {
				return reencoded, nil
			}
			sawOversized = true
		}
	}
	if sawOversized {
		return nil, errors.New("CUA frame exceeds size limit")
	}
	return nil, errors.New("no image frame in CUA response")
}

func describeCuaStep(kind, appName string) string {
	target := strings.TrimSpace(appName)
	if target == "" {
		target = "desktop app"
	}
	switch kind {
	case "click", "double_click", "right_click":
		return "Clicking in " + target
	case "type_text", "set_value", "press_key", "hotkey":
		return "Typing in " + target
	case "scroll":
		return "Scrolling " + target
	case "drag":
		return "Dragging in " + target
	case "invoke_menu":
		return "Using menu in " + target
	default:
		return "Working in " + target
	}
}
