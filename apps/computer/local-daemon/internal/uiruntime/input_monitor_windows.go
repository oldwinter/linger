//go:build windows

package uiruntime

import (
	"runtime"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	winWHKeyboardLL = 13
	winWHMouseLL    = 14
	winWMQuit       = 0x0012
)

var (
	user32DLL               = windows.NewLazySystemDLL("user32.dll")
	kernel32DLL             = windows.NewLazySystemDLL("kernel32.dll")
	ntdllDLL                = windows.NewLazySystemDLL("ntdll.dll")
	procSetWindowsHookExW   = user32DLL.NewProc("SetWindowsHookExW")
	procUnhookWindowsHookEx = user32DLL.NewProc("UnhookWindowsHookEx")
	procCallNextHookEx      = user32DLL.NewProc("CallNextHookEx")
	procGetMessageW         = user32DLL.NewProc("GetMessageW")
	procPostThreadMessageW  = user32DLL.NewProc("PostThreadMessageW")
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

// winKBDLLHookStruct mirrors Win32 KBDLLHOOKSTRUCT memory layout.
// Note: vkCode and scanCode fields are intentionally unexported padding and
// are NEVER read, copied, logged, or forwarded (zero keylogging invariant).
type winKBDLLHookStruct struct {
	_           uint32 // vkCode (intentionally unread)
	_           uint32 // scanCode (intentionally unread)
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
	winHookActiveMu sync.RWMutex
	winHookOnSignal func(InputSignal)
	winMouseCB      = windows.NewCallback(winMouseHookProc)
	winKeyboardCB   = windows.NewCallback(winKeyboardHookProc)
)

func winMouseHookProc(nCode int32, wParam uintptr, lParam uintptr) uintptr {
	if nCode >= 0 && lParam != 0 {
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

func winKeyboardHookProc(nCode int32, wParam uintptr, lParam uintptr) uintptr {
	if nCode >= 0 && lParam != 0 {
		var info winKBDLLHookStruct
		//nolint:gosec // Copy Win32 KBDLLHOOKSTRUCT from OS callback lParam; vkCode/scanCode padding stays unread.
		_, _, _ = procRtlMoveMemory.Call(uintptr(unsafe.Pointer(&info)), lParam, unsafe.Sizeof(info))
		if sig, ok := ClassifyWindowsKeyboardEvent(uint32(wParam), info.Flags, info.DwExtraInfo); ok {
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
	mu       sync.Mutex
	running  bool
	threadID uint32
	done     chan struct{}
}

func newPlatformInputMonitor(_ func(int) bool) InputMonitor {
	return &windowsInputMonitor{}
}

func (m *windowsInputMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	if onSignal == nil {
		return true, nil
	}
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return false, nil
	}
	m.running = true
	done := make(chan struct{})
	m.done = done
	m.mu.Unlock()

	winHookActiveMu.Lock()
	winHookOnSignal = onSignal
	winHookActiveMu.Unlock()

	type startResult struct {
		ok       bool
		threadID uint32
	}
	startedCh := make(chan startResult, 1)

	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)

		tidRaw, _, _ := procGetCurrentThreadID.Call()
		tid := uint32(tidRaw)

		mouseHook, _, _ := procSetWindowsHookExW.Call(winWHMouseLL, winMouseCB, 0, 0)
		kbHook, _, _ := procSetWindowsHookExW.Call(winWHKeyboardLL, winKeyboardCB, 0, 0)
		if mouseHook == 0 && kbHook == 0 {
			startedCh <- startResult{ok: false}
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

		startedCh <- startResult{ok: true, threadID: tid}
		var msg winMsg
		for {
			//nolint:gosec // Win32 GetMessageW populates caller-allocated MSG struct synchronously.
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(ret) <= 0 {
				return
			}
		}
	}()

	res := <-startedCh
	if !res.ok {
		<-done
		winHookActiveMu.Lock()
		winHookOnSignal = nil
		winHookActiveMu.Unlock()
		m.mu.Lock()
		m.running = false
		m.threadID = 0
		m.done = nil
		m.mu.Unlock()
		return true, nil
	}
	m.mu.Lock()
	m.threadID = res.threadID
	m.mu.Unlock()
	return false, nil
}

func (m *windowsInputMonitor) Stop() {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	tid := m.threadID
	done := m.done
	m.running = false
	m.threadID = 0
	m.done = nil
	m.mu.Unlock()

	winHookActiveMu.Lock()
	winHookOnSignal = nil
	winHookActiveMu.Unlock()

	if tid != 0 {
		_, _, _ = procPostThreadMessageW.Call(uintptr(tid), winWMQuit, 0, 0)
	}
	if done != nil {
		<-done
	}
}
