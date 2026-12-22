//go:build darwin && cgo

package uiruntime

/*
#cgo LDFLAGS: -framework CoreGraphics -framework CoreFoundation

#include <CoreGraphics/CoreGraphics.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdatomic.h>
#include <stdint.h>

extern void lingerDarwinInputCallback(
	uintptr_t handle,
	int kindCode,
	double x,
	double y,
	int hasCoords,
	int isClick,
	int64_t userData,
	int32_t sourcePID
);

extern void lingerDarwinHealthCallback(
	uintptr_t handle,
	int eventCode
);

typedef struct {
	CFMachPortRef tap;
	CFRunLoopSourceRef source;
	CFRunLoopRef runLoop;
	CFRunLoopObserverRef entryObserver;
	uintptr_t handle;
	int readyNotified;
	atomic_int stopRequested;
} lingerDarwinTapCtx;

static CGEventRef lingerEventTapCB(
	CGEventTapProxy proxy,
	CGEventType type,
	CGEventRef event,
	void *userInfo
) {
	(void)proxy;
	lingerDarwinTapCtx *ctx = (lingerDarwinTapCtx *)userInfo;
	if (event == NULL || ctx == NULL) {
		return event;
	}
	if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
		int reenabled = 0;
		if (ctx->tap != NULL) {
			CGEventTapEnable(ctx->tap, true);
			reenabled = CGEventTapIsEnabled(ctx->tap) ? 1 : 0;
		}
		lingerDarwinHealthCallback(ctx->handle, reenabled ? 2 : 3); // 2=degraded tap_disabled, 3=fatal tap_disabled
		return event;
	}

	// Strictly zero keylogging: NEVER read kCGKeyboardEventKeycode, modifier
	// flag bitmasks, or unicode strings. Observe only presence, coarse
	// category, pointer location, and source provenance (userData + Unix PID).
	int64_t userData = CGEventGetIntegerValueField(event, kCGEventSourceUserData);
	int32_t sourcePID = (int32_t)CGEventGetIntegerValueField(event, kCGEventSourceUnixProcessID);

	int kindCode = 0; // 1=pointer, 2=keyboard, 3=scroll
	int hasCoords = 0;
	int isClick = 0;
	double x = 0.0;
	double y = 0.0;

	switch (type) {
	case kCGEventMouseMoved:
	case kCGEventLeftMouseDragged:
	case kCGEventRightMouseDragged:
	case kCGEventOtherMouseDragged: {
		CGPoint pt = CGEventGetLocation(event);
		kindCode = 1;
		hasCoords = 1;
		x = pt.x;
		y = pt.y;
		break;
	}
	case kCGEventLeftMouseDown:
	case kCGEventRightMouseDown:
	case kCGEventOtherMouseDown: {
		CGPoint pt = CGEventGetLocation(event);
		kindCode = 1;
		hasCoords = 1;
		isClick = 1;
		x = pt.x;
		y = pt.y;
		break;
	}
	case kCGEventScrollWheel:
		kindCode = 3;
		break;
	case kCGEventKeyDown:
	case kCGEventFlagsChanged:
		kindCode = 2;
		break;
	default:
		return event;
	}

	lingerDarwinInputCallback(ctx->handle, kindCode, x, y, hasCoords, isClick, userData, sourcePID);
	return event;
}

static void lingerRunLoopEntryCB(CFRunLoopObserverRef observer, CFRunLoopActivity activity, void *info) {
	(void)observer;
	(void)activity;
	lingerDarwinTapCtx *ctx = (lingerDarwinTapCtx *)info;
	if (ctx == NULL) {
		return;
	}
	if (atomic_load(&ctx->stopRequested)) {
		CFRunLoopStop(CFRunLoopGetCurrent());
		return;
	}
	if (ctx->readyNotified) {
		return;
	}
	ctx->readyNotified = 1;
	lingerDarwinHealthCallback(ctx->handle, 1); // runloop_entered
}

static int lingerCurrentCursorAnchor(double *outX, double *outY) {
	CGEventRef ev = CGEventCreate(NULL);
	if (ev == NULL) {
		return 0;
	}
	CGPoint pt = CGEventGetLocation(ev);
	CFRelease(ev);
	*outX = pt.x;
	*outY = pt.y;
	return 1;
}

static int lingerStartDarwinTap(lingerDarwinTapCtx *ctx, uintptr_t handle) {
	if (ctx == NULL) {
		return 0;
	}
	ctx->handle = handle;
	ctx->readyNotified = 0;

	CGEventMask mask =
		CGEventMaskBit(kCGEventMouseMoved) |
		CGEventMaskBit(kCGEventLeftMouseDragged) |
		CGEventMaskBit(kCGEventRightMouseDragged) |
		CGEventMaskBit(kCGEventOtherMouseDragged) |
		CGEventMaskBit(kCGEventLeftMouseDown) |
		CGEventMaskBit(kCGEventRightMouseDown) |
		CGEventMaskBit(kCGEventOtherMouseDown) |
		CGEventMaskBit(kCGEventScrollWheel) |
		CGEventMaskBit(kCGEventKeyDown) |
		CGEventMaskBit(kCGEventFlagsChanged);

	CFMachPortRef tap = CGEventTapCreate(
		kCGSessionEventTap,
		kCGHeadInsertEventTap,
		kCGEventTapOptionListenOnly,
		mask,
		lingerEventTapCB,
		(void *)ctx
	);
	if (tap == NULL) {
		return 0;
	}
	CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
	if (source == NULL) {
		CFMachPortInvalidate(tap);
		CFRelease(tap);
		return 0;
	}
	CFRunLoopRef rl = CFRunLoopGetCurrent();
	CFRetain(rl);

	CFRunLoopObserverContext obsCtx = {0, (void *)ctx, NULL, NULL, NULL};
	CFRunLoopObserverRef obs = CFRunLoopObserverCreate(
		kCFAllocatorDefault,
		kCFRunLoopEntry,
		false,
		0,
		lingerRunLoopEntryCB,
		&obsCtx
	);
	if (obs != NULL) {
		CFRunLoopAddObserver(rl, obs, kCFRunLoopCommonModes);
	}
	CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
	CGEventTapEnable(tap, true);

	ctx->tap = tap;
	ctx->source = source;
	ctx->runLoop = rl;
	ctx->entryObserver = obs;
	return 1;
}

static void lingerRunDarwinTapLoop(void) {
	CFRunLoopRun();
}

static void lingerStopDarwinTap(lingerDarwinTapCtx *ctx) {
	if (ctx == NULL) {
		return;
	}
	atomic_store(&ctx->stopRequested, 1);
	if (ctx->tap != NULL) {
		CGEventTapEnable(ctx->tap, false);
	}
	if (ctx->runLoop != NULL) {
		CFRunLoopStop(ctx->runLoop);
		CFRunLoopWakeUp(ctx->runLoop);
	}
}

static void lingerDestroyDarwinTap(lingerDarwinTapCtx *ctx) {
	if (ctx == NULL) {
		return;
	}
	if (ctx->tap != NULL) {
		CGEventTapEnable(ctx->tap, false);
		CFMachPortInvalidate(ctx->tap);
	}
	if (ctx->runLoop != NULL && ctx->entryObserver != NULL) {
		CFRunLoopRemoveObserver(ctx->runLoop, ctx->entryObserver, kCFRunLoopCommonModes);
	}
	if (ctx->entryObserver != NULL) {
		CFRelease(ctx->entryObserver);
		ctx->entryObserver = NULL;
	}
	if (ctx->runLoop != NULL && ctx->source != NULL) {
		CFRunLoopRemoveSource(ctx->runLoop, ctx->source, kCFRunLoopCommonModes);
	}
	if (ctx->source != NULL) {
		CFRelease(ctx->source);
		ctx->source = NULL;
	}
	if (ctx->tap != NULL) {
		CFRelease(ctx->tap);
		ctx->tap = NULL;
	}
	if (ctx->runLoop != NULL) {
		CFRelease(ctx->runLoop);
		ctx->runLoop = NULL;
	}
}
*/
import "C"

import (
	"runtime"
	"sync"
	"sync/atomic"
	"time"
)

type darwinTapRegistration struct {
	monitor    *darwinCGEventTapMonitor
	runID      uint64
	tapCtx     *C.lingerDarwinTapCtx
	onSignal   func(InputSignal)
	onHealth   func(MonitorStatusEvent)
	isSelfPID  func(int) bool
	enteredCh  chan struct{}
	enteredOne sync.Once
	fatalOnce  sync.Once
}

var (
	darwinTapRegistryMu sync.RWMutex
	darwinTapRegistry   = map[uintptr]*darwinTapRegistration{}
	darwinTapNextHandle atomic.Uintptr
)

//export lingerDarwinInputCallback
func lingerDarwinInputCallback(
	handle C.uintptr_t,
	kindCode C.int,
	x C.double,
	y C.double,
	hasCoords C.int,
	isClick C.int,
	userData C.int64_t,
	sourcePID C.int32_t,
) {
	darwinTapRegistryMu.RLock()
	reg := darwinTapRegistry[uintptr(handle)]
	darwinTapRegistryMu.RUnlock()
	if reg == nil || reg.onSignal == nil {
		return
	}
	var kind InputKind
	switch int(kindCode) {
	case 1:
		kind = InputKindPointer
	case 2:
		kind = InputKindKeyboard
	case 3:
		kind = InputKindScroll
	default:
		return
	}
	sig, ok := ClassifyDarwinEvent(
		kind,
		float64(x),
		float64(y),
		hasCoords != 0,
		isClick != 0,
		int64(userData),
		int(sourcePID),
		reg.isSelfPID,
	)
	if !ok {
		return
	}
	reg.onSignal(sig)
}

//export lingerDarwinHealthCallback
func lingerDarwinHealthCallback(handle C.uintptr_t, eventCode C.int) {
	darwinTapRegistryMu.RLock()
	reg := darwinTapRegistry[uintptr(handle)]
	darwinTapRegistryMu.RUnlock()
	if reg == nil {
		return
	}
	switch int(eventCode) {
	case 1:
		reg.enteredOne.Do(func() {
			close(reg.enteredCh)
		})
	case 2:
		ev := MonitorStatusEvent{
			Health: MonitorHealthDegraded,
			Reason: "tap_disabled",
		}
		if reg.monitor != nil {
			reg.monitor.setHealthIfRunID(reg.runID, ev)
		}
		if reg.onHealth != nil {
			reg.onHealth(ev)
		}
	case 3:
		reg.fatalOnce.Do(func() {
			darwinTapRegistryMu.Lock()
			delete(darwinTapRegistry, uintptr(handle))
			darwinTapRegistryMu.Unlock()
			if reg.tapCtx != nil {
				C.lingerStopDarwinTap(reg.tapCtx)
			}
			if reg.monitor != nil {
				reg.monitor.clearIfRunID(reg.runID)
			}
			if reg.onHealth != nil {
				reg.onHealth(MonitorStatusEvent{
					Health: MonitorHealthUnavailable,
					Reason: "tap_disabled",
					Fatal:  true,
				})
			}
		})
	}
}

type darwinCGEventTapMonitor struct {
	isSelfPID    func(int) bool
	startTimeout time.Duration
	startTapFn   func(uintptr) bool
	runLoopFn    func()

	mu           sync.Mutex
	runID        uint64
	running      bool
	stopping     atomic.Bool
	handle       uintptr
	ctx          *C.lingerDarwinTapCtx
	done         chan struct{}
	activeHealth MonitorStatusEvent
}

func notifyDarwinHealthForTest(handle uintptr, eventCode int) {
	lingerDarwinHealthCallback(C.uintptr_t(handle), C.int(eventCode))
}

func newPlatformInputMonitor(isSelfPID func(int) bool) InputMonitor {
	return &darwinCGEventTapMonitor{isSelfPID: isSelfPID}
}

func (m *darwinCGEventTapMonitor) setHealthIfRunID(runID uint64, ev MonitorStatusEvent) {
	m.mu.Lock()
	if m.runID == runID && m.running {
		m.activeHealth = ev
	}
	m.mu.Unlock()
}

func (m *darwinCGEventTapMonitor) clearIfRunID(runID uint64) bool {
	m.mu.Lock()
	cleared := false
	if m.runID == runID {
		m.running = false
		m.handle = 0
		m.ctx = nil
		m.done = nil
		m.activeHealth = MonitorStatusEvent{}
		cleared = true
	}
	m.mu.Unlock()
	return cleared
}

func (m *darwinCGEventTapMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	ev, err := m.StartWithHealth(onSignal, nil)
	return ev.Health != MonitorHealthActive, err
}

func (m *darwinCGEventTapMonitor) StartWithHealth(
	onSignal func(InputSignal),
	onHealth func(MonitorStatusEvent),
) (MonitorStatusEvent, error) {
	if onSignal == nil {
		return MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "no_callback"}, nil
	}
	m.mu.Lock()
	if m.running {
		current := m.activeHealth
		if current.Health == "" {
			current = MonitorStatusEvent{Health: MonitorHealthActive}
		}
		m.mu.Unlock()
		return current, nil
	}
	m.runID++
	runID := m.runID
	handle := darwinTapNextHandle.Add(1)
	if handle == 0 {
		handle = darwinTapNextHandle.Add(1)
	}
	tapCtx := new(C.lingerDarwinTapCtx)
	enteredCh := make(chan struct{})
	reg := &darwinTapRegistration{
		monitor:   m,
		runID:     runID,
		tapCtx:    tapCtx,
		onSignal:  onSignal,
		onHealth:  onHealth,
		isSelfPID: m.isSelfPID,
		enteredCh: enteredCh,
	}
	darwinTapRegistryMu.Lock()
	darwinTapRegistry[handle] = reg
	darwinTapRegistryMu.Unlock()

	startedCh := make(chan bool, 1)
	done := make(chan struct{})
	m.running = true
	m.stopping.Store(false)
	m.handle = handle
	// Publish m.ctx ONLY from the owning OS thread under m.mu AFTER
	// lingerStartDarwinTap succeeds and runID is verified still active.
	m.ctx = nil
	m.done = done
	m.activeHealth = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "monitor_starting"}
	startTimeout := m.startTimeout
	if startTimeout <= 0 {
		startTimeout = 2 * time.Second
	}
	startTapFn := m.startTapFn
	runLoopFn := m.runLoopFn
	m.mu.Unlock()

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		var ok bool
		if startTapFn != nil {
			ok = startTapFn(handle)
		} else {
			ok = C.lingerStartDarwinTap(tapCtx, C.uintptr_t(handle)) != 0
		}
		if !ok {
			startedCh <- false
			darwinTapRegistryMu.Lock()
			delete(darwinTapRegistry, handle)
			darwinTapRegistryMu.Unlock()
			m.clearIfRunID(runID)
			return
		}

		// Atomically verify this generation is still active and publish tapCtx
		// under m.mu BEFORE signaling ready or entering CFRunLoopRun. If
		// StartWithHealth timed out or Stop() retired this runID while tap
		// setup was slow, destroy all CoreFoundation resources on this owning
		// OS thread and exit immediately WITHOUT ever calling CFRunLoopRun.
		m.mu.Lock()
		stillActive := m.running && m.runID == runID
		if stillActive {
			m.ctx = tapCtx
		}
		m.mu.Unlock()
		if !stillActive {
			if startTapFn == nil {
				C.lingerDestroyDarwinTap(tapCtx)
			}
			darwinTapRegistryMu.Lock()
			delete(darwinTapRegistry, handle)
			darwinTapRegistryMu.Unlock()
			startedCh <- false
			return
		}

		var ax, ay C.double
		if startTapFn == nil && C.lingerCurrentCursorAnchor(&ax, &ay) != 0 {
			onSignal(InputSignal{
				Kind:      InputKindPointer,
				X:         float64(ax),
				Y:         float64(ay),
				HasCoords: true,
				IsAnchor:  true,
			})
		}

		// Re-check right before entering CFRunLoopRun in case Stop() arrived
		// while querying the cursor anchor.
		m.mu.Lock()
		stillActive = m.running && m.runID == runID
		m.mu.Unlock()
		if !stillActive {
			if startTapFn == nil {
				C.lingerDestroyDarwinTap(tapCtx)
			}
			darwinTapRegistryMu.Lock()
			delete(darwinTapRegistry, handle)
			darwinTapRegistryMu.Unlock()
			startedCh <- false
			return
		}

		startedCh <- true
		if runLoopFn != nil {
			runLoopFn()
		} else {
			C.lingerRunDarwinTapLoop()
		}
		if startTapFn == nil {
			C.lingerDestroyDarwinTap(tapCtx)
		}
		darwinTapRegistryMu.Lock()
		delete(darwinTapRegistry, handle)
		darwinTapRegistryMu.Unlock()
		// Atomically clear this generation's running flag BEFORE reporting
		// fatal exit so a backoff retry genuinely starts a fresh tap loop.
		wasActive := m.clearIfRunID(runID)
		if wasActive && !m.stopping.Load() && onHealth != nil {
			reg.fatalOnce.Do(func() {
				onHealth(MonitorStatusEvent{
					Health: MonitorHealthUnavailable,
					Reason: "tap_loop_exited",
					Fatal:  true,
				})
			})
		}
	}()

	var started bool
	select {
	case started = <-startedCh:
	case <-time.After(startTimeout):
		m.Stop()
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "tap_start_timeout",
		}, nil
	}
	if !started {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
		m.clearIfRunID(runID)
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "permission_denied",
		}, nil
	}
	// Wait for CFRunLoopRun to actually enter before declaring active; never
	// report active if the loop exited prematurely, died via fatal callback,
	// or timed out entering.
	select {
	case <-enteredCh:
		m.mu.Lock()
		stillRunning := m.running && m.runID == runID
		if stillRunning {
			if m.activeHealth.Health == "" || m.activeHealth.Reason == "monitor_starting" {
				m.activeHealth = MonitorStatusEvent{Health: MonitorHealthActive}
			}
			ev := m.activeHealth
			m.mu.Unlock()
			return ev, nil
		}
		m.mu.Unlock()
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "tap_loop_exited",
		}, nil
	case <-done:
		m.clearIfRunID(runID)
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "tap_loop_exited",
		}, nil
	case <-time.After(500 * time.Millisecond):
		m.Stop()
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "tap_start_timeout",
		}, nil
	}
}

func (m *darwinCGEventTapMonitor) Stop() {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	m.runID++
	m.stopping.Store(true)
	handle := m.handle
	tapCtx := m.ctx
	done := m.done
	m.running = false
	m.handle = 0
	m.ctx = nil
	m.done = nil
	m.activeHealth = MonitorStatusEvent{}
	m.mu.Unlock()

	darwinTapRegistryMu.Lock()
	delete(darwinTapRegistry, handle)
	darwinTapRegistryMu.Unlock()

	if tapCtx != nil {
		C.lingerStopDarwinTap(tapCtx)
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}
