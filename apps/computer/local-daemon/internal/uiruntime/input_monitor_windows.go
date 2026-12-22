//go:build windows

package uiruntime

import (
	"runtime"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winWHKeyboardLL = 13
	winWHMouseLL    = 14
	winWMQuit       = 0x0012
	winPMNoRemove   = 0x0000
)

var (
	user32DLL               = windows.NewLazySystemDLL("user32.dll")
	kernel32DLL             = windows.NewLazySystemDLL("kernel32.dll")
	ntdllDLL                = windows.NewLazySystemDLL("ntdll.dll")
	procSetWindowsHookExW   = user32DLL.NewProc("SetWindowsHookExW")
	procUnhookWindowsHookEx = user32DLL.NewProc("UnhookWindowsHookEx")
	procCallNextHookEx      = user32DLL.NewProc("CallNextHookEx")
	procGetMessageW         = user32DLL.NewProc("GetMessageW")
	procPeekMessageW        = user32DLL.NewProc("PeekMessageW")
	procPostThreadMessageW  = user32DLL.NewProc("PostThreadMessageW")
	procGetCursorPos        = user32DLL.NewProc("GetCursorPos")
	procGetCurrentThreadID  = kernel32DLL.NewProc("GetCurrentThreadId")
	procRtlMoveMemory       = ntdllDLL.NewProc("RtlMoveMemory")
)

type winPoint struct {
	X int32
	Y int32
}

type winMSLLHookStruct struct {
	Pt          winPoint
	MouseData   uint32
	Flags       uint32
	Time        uint32
	DwExtraInfo uintptr
}

type winMsg struct {
	HWnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      winPoint
}

var (
	winHookActiveMu    sync.RWMutex
	winHookActiveRunID uint64
	winHookOnSignal    func(InputSignal)
	winMouseCB         = windows.NewCallback(winMouseHookProc)
	winKeyboardCB      = windows.NewCallback(winKeyboardHookProc)
)

func winMouseHookProc(nCode int32, wParam uintptr, lParam uintptr) uintptr {
	if nCode >= 0 && lParam != 0 && isWindowsMouseTriggerMessage(uint32(wParam)) {
		var info winMSLLHookStruct
		//nolint:gosec // Copy Win32 MSLLHOOKSTRUCT from OS callback lParam into stack struct.
		_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&info)), lParam, unsafe.Sizeof(info))
		if sig, ok := ClassifyWindowsMouseEvent(uint32(wParam), info.Pt.X, info.Pt.Y, info.Flags, info.DwExtraInfo); ok {
			winHookActiveMu.RLock()
			cb := winHookOnSignal
			winHookActiveMu.RUnlock()
			if cb != nil {
				cb(sig)
			}
		}
	}
	ret, _, _ := procCallNextHookEx.Call(0, uintptr(nCode), wParam, lParam)
	return ret
}

// winKeyboardHookProc strictly obeys the zero-keylogging redline: it filters
// wParam first, then reads ONLY KBDLLHOOKSTRUCT.flags (offset 8, 4 bytes) and
// KBDLLHOOKSTRUCT.dwExtraInfo (offset 16, sizeof(uintptr)). Bytes 0..7
// (vkCode and scanCode) are NEVER read, copied, or allocated.
func winKeyboardHookProc(nCode int32, wParam uintptr, lParam uintptr) uintptr {
	if nCode >= 0 && lParam != 0 && isWindowsKeyboardTriggerMessage(uint32(wParam)) {
		var flags uint32
		var extraInfo uintptr
		//nolint:gosec // Read ONLY flags (offset 8, 4B) and dwExtraInfo (offset 16); never read vkCode/scanCode (0..7).
		_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&flags)), lParam+winKBDLLFlagsOffset, winKBDLLFlagsSize)
		//nolint:gosec // Read ONLY dwExtraInfo (offset 16); never read vkCode/scanCode (0..7).
		_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&extraInfo)), lParam+winKBDLLExtraInfoOffset, winKBDLLExtraInfoSize)
		if sig, ok := ClassifyWindowsKeyboardEvent(uint32(wParam), flags, extraInfo); ok {
			winHookActiveMu.RLock()
			cb := winHookOnSignal
			winHookActiveMu.RUnlock()
			if cb != nil {
				cb(sig)
			}
		}
	}
	ret, _, _ := procCallNextHookEx.Call(0, uintptr(nCode), wParam, lParam)
	return ret
}

type windowsInputMonitor struct {
	mu           sync.Mutex
	runID        uint64
	running      bool
	stopping     atomic.Bool
	threadID     uint32
	done         chan struct{}
	activeHealth MonitorStatusEvent
}

func newPlatformInputMonitor(_ func(int) bool) InputMonitor {
	return &windowsInputMonitor{}
}

func (m *windowsInputMonitor) clearIfRunID(runID uint64) bool {
	m.mu.Lock()
	cleared := false
	if m.runID == runID {
		m.running = false
		m.threadID = 0
		m.done = nil
		m.activeHealth = MonitorStatusEvent{}
		cleared = true
	}
	m.mu.Unlock()
	if cleared {
		winHookActiveMu.Lock()
		if winHookActiveRunID == runID {
			winHookOnSignal = nil
		}
		winHookActiveMu.Unlock()
	}
	return cleared
}

func (m *windowsInputMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	ev, err := m.StartWithHealth(onSignal, nil)
	return ev.Health != MonitorHealthActive, err
}

func (m *windowsInputMonitor) StartWithHealth(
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
	m.running = true
	m.stopping.Store(false)
	done := make(chan struct{})
	m.done = done
	m.activeHealth = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "monitor_starting"}
	m.mu.Unlock()

	winHookActiveMu.Lock()
	winHookActiveRunID = runID
	winHookOnSignal = onSignal
	winHookActiveMu.Unlock()

	type startResult struct {
		health   MonitorStatusEvent
		threadID uint32
	}
	startedCh := make(chan startResult, 1)

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		tidRaw, _, _ := procGetCurrentThreadID.Call()
		tid := uint32(tidRaw)

		// Force creation of the thread's Win32 message queue before reporting
		// ready so PostThreadMessageW(WM_QUIT) from an immediate Stop() never
		// races against queue initialization.
		var initMsg winMsg
		//nolint:gosec // PeekMessageW initializes the thread message queue with a stack MSG.
		_, _, _ = procPeekMessageW.Call(uintptr(unsafe.Pointer(&initMsg)), 0, 0, 0, winPMNoRemove)

		mouseHook, _, _ := procSetWindowsHookExW.Call(winWHMouseLL, winMouseCB, 0, 0)
		kbHook, _, _ := procSetWindowsHookExW.Call(winWHKeyboardLL, winKeyboardCB, 0, 0)
		if mouseHook == 0 && kbHook == 0 {
			m.clearIfRunID(runID)
			startedCh <- startResult{
				health: MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "hook_failed"},
			}
			return
		}
		defer func() {
			if mouseHook != 0 {
				_, _, _ = procUnhookWindowsHookEx.Call(mouseHook)
			}
			if kbHook != 0 {
				_, _, _ = procUnhookWindowsHookEx.Call(kbHook)
			}
		}()

		// Establish initial pointer anchor so the very first large move pauses.
		var pt winPoint
		//nolint:gosec // GetCursorPos populates stack POINT with current cursor coordinates.
		if ok, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); ok != 0 {
			onSignal(InputSignal{
				Kind:      InputKindPointer,
				X:         float64(pt.X),
				Y:         float64(pt.Y),
				HasCoords: true,
				IsAnchor:  true,
			})
		}

		initialHealth := MonitorStatusEvent{Health: MonitorHealthActive}
		if mouseHook == 0 || kbHook == 0 {
			initialHealth = MonitorStatusEvent{
				Health: MonitorHealthDegraded,
				Reason: "hook_partial_failure",
			}
		}

		// Atomically verify this generation is still active and hand off
		// threadID under m.mu BEFORE signaling ready or entering GetMessageW.
		// If StartWithHealth timed out or Stop() retired this runID while
		// SetWindowsHookExW was slow, bail out immediately so deferred
		// UnhookWindowsHookEx runs and no orphaned thread enters the pump.
		m.mu.Lock()
		stillActive := m.running && m.runID == runID
		if stillActive {
			m.threadID = tid
			m.activeHealth = initialHealth
		}
		m.mu.Unlock()
		if !stillActive {
			startedCh <- startResult{
				health: MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "hook_loop_exited"},
			}
			return
		}
		startedCh <- startResult{health: initialHealth, threadID: tid}

		var msg winMsg
		for {
			//nolint:gosec // Win32 GetMessageW populates caller-allocated MSG struct synchronously.
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(ret) <= 0 {
				// Atomically clear this generation's running state BEFORE
				// reporting fatal exit so backoff retry spawns a fresh loop.
				// clearIfRunID returns false if Stop() already retired runID.
				wasActive := m.clearIfRunID(runID)
				if wasActive && !m.stopping.Load() && onHealth != nil {
					onHealth(MonitorStatusEvent{
						Health: MonitorHealthUnavailable,
						Reason: "hook_loop_exited",
						Fatal:  true,
					})
				}
				return
			}
		}
	}()

	var res startResult
	select {
	case res = <-startedCh:
	case <-time.After(2 * time.Second):
		m.Stop()
		return MonitorStatusEvent{
			Health: MonitorHealthUnavailable,
			Reason: "hook_start_timeout",
		}, nil
	}
	if res.health.Health == MonitorHealthUnavailable {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
		m.clearIfRunID(runID)
		return res.health, nil
	}
	m.mu.Lock()
	stillRunning := m.running && m.runID == runID
	m.mu.Unlock()
	if !stillRunning {
		return MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "hook_loop_exited"}, nil
	}
	return res.health, nil
}

func (m *windowsInputMonitor) Stop() {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	stoppedRunID := m.runID
	m.runID++
	m.stopping.Store(true)
	tid := m.threadID
	done := m.done
	m.running = false
	m.threadID = 0
	m.done = nil
	m.activeHealth = MonitorStatusEvent{}
	m.mu.Unlock()

	winHookActiveMu.Lock()
	if winHookActiveRunID == stoppedRunID {
		winHookOnSignal = nil
	}
	winHookActiveMu.Unlock()

	if tid != 0 {
		for attempt := 0; attempt < 5; attempt++ {
			posted, _, _ := procPostThreadMessageW.Call(uintptr(tid), winWMQuit, 0, 0)
			if posted != 0 {
				break
			}
			select {
			case <-done:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}
