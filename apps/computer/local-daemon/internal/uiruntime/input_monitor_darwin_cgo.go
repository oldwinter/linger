//go:build darwin && cgo

package uiruntime

/*
#cgo LDFLAGS: -framework CoreGraphics -framework CoreFoundation

#include <CoreGraphics/CoreGraphics.h>
#include <CoreFoundation/CoreFoundation.h>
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

static CGEventRef lingerEventTapCB(
	CGEventTapProxy proxy,
	CGEventType type,
	CGEventRef event,
	void *userInfo
) {
	(void)proxy;
	if (event == NULL) {
		return event;
	}
	if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
		return event;
	}

	// Strictly zero keylogging: NEVER read kCGKeyboardEventKeycode or unicode
	// strings. Observe only presence, coarse category, pointer location, and
	// source provenance (userData + source Unix PID).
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
		kindCode = 2;
		break;
	default:
		return event;
	}

	lingerDarwinInputCallback((uintptr_t)userInfo, kindCode, x, y, hasCoords, isClick, userData, sourcePID);
	return event;
}

typedef struct {
	CFMachPortRef tap;
	CFRunLoopSourceRef source;
	CFRunLoopRef runLoop;
} lingerDarwinTapCtx;

static int lingerStartDarwinTap(lingerDarwinTapCtx *ctx, uintptr_t handle) {
	if (ctx == NULL) {
		return 0;
	}
	CGEventMask mask =
		CGEventMaskBit(kCGEventMouseMoved) |
		CGEventMaskBit(kCGEventLeftMouseDragged) |
		CGEventMaskBit(kCGEventRightMouseDragged) |
		CGEventMaskBit(kCGEventOtherMouseDragged) |
		CGEventMaskBit(kCGEventLeftMouseDown) |
		CGEventMaskBit(kCGEventRightMouseDown) |
		CGEventMaskBit(kCGEventOtherMouseDown) |
		CGEventMaskBit(kCGEventScrollWheel) |
		CGEventMaskBit(kCGEventKeyDown);

	CFMachPortRef tap = CGEventTapCreate(
		kCGSessionEventTap,
		kCGHeadInsertEventTap,
		kCGEventTapOptionListenOnly,
		mask,
		lingerEventTapCB,
		(void *)handle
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
	CFRunLoopAddSource(rl, source, kCFRunLoopCommonModes);
	CGEventTapEnable(tap, true);

	ctx->tap = tap;
	ctx->source = source;
	ctx->runLoop = rl;
	return 1;
}

static void lingerRunDarwinTapLoop(void) {
	CFRunLoopRun();
}

static void lingerStopDarwinTap(lingerDarwinTapCtx *ctx) {
	if (ctx == NULL) {
		return;
	}
	if (ctx->tap != NULL) {
		CGEventTapEnable(ctx->tap, false);
	}
	if (ctx->runLoop != NULL) {
		CFRunLoopStop(ctx->runLoop);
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
)

type darwinTapRegistration struct {
	onSignal  func(InputSignal)
	isSelfPID func(int) bool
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

type darwinCGEventTapMonitor struct {
	isSelfPID func(int) bool

	mu      sync.Mutex
	running bool
	handle  uintptr
	ctx     *C.lingerDarwinTapCtx
	done    chan struct{}
}

func newPlatformInputMonitor(isSelfPID func(int) bool) InputMonitor {
	return &darwinCGEventTapMonitor{isSelfPID: isSelfPID}
}

func (m *darwinCGEventTapMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	if onSignal == nil {
		return true, nil
	}
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return false, nil
	}
	handle := darwinTapNextHandle.Add(1)
	if handle == 0 {
		handle = darwinTapNextHandle.Add(1)
	}
	darwinTapRegistryMu.Lock()
	darwinTapRegistry[handle] = &darwinTapRegistration{
		onSignal:  onSignal,
		isSelfPID: m.isSelfPID,
	}
	darwinTapRegistryMu.Unlock()

	tapCtx := new(C.lingerDarwinTapCtx)
	startedCh := make(chan bool, 1)
	done := make(chan struct{})
	m.running = true
	m.handle = handle
	m.ctx = tapCtx
	m.done = done
	m.mu.Unlock()

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		ok := C.lingerStartDarwinTap(tapCtx, C.uintptr_t(handle)) != 0
		startedCh <- ok
		if !ok {
			darwinTapRegistryMu.Lock()
			delete(darwinTapRegistry, handle)
			darwinTapRegistryMu.Unlock()
			return
		}
		C.lingerRunDarwinTapLoop()
		C.lingerDestroyDarwinTap(tapCtx)
		darwinTapRegistryMu.Lock()
		delete(darwinTapRegistry, handle)
		darwinTapRegistryMu.Unlock()
	}()

	started := <-startedCh
	if !started {
		<-done
		m.mu.Lock()
		m.running = false
		m.handle = 0
		m.ctx = nil
		m.done = nil
		m.mu.Unlock()
		// Missing Accessibility/Input Monitoring permission or headless CI:
		// degrade silently without prompting or crashing.
		return true, nil
	}
	return false, nil
}

func (m *darwinCGEventTapMonitor) Stop() {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	handle := m.handle
	tapCtx := m.ctx
	done := m.done
	m.running = false
	m.handle = 0
	m.ctx = nil
	m.done = nil
	m.mu.Unlock()

	darwinTapRegistryMu.Lock()
	delete(darwinTapRegistry, handle)
	darwinTapRegistryMu.Unlock()

	if tapCtx != nil {
		C.lingerStopDarwinTap(tapCtx)
	}
	if done != nil {
		<-done
	}
}
