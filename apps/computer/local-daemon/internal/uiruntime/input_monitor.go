package uiruntime

import (
	"math"
	"math/bits"
)

// SelfInjectMagic marks synthetic OS input events injected by LingerX itself
// (macOS kCGEventSourceUserData / Windows SendInput dwExtraInfo) so the passive
// physical input monitor ignores automation-generated events and never
// self-pauses.
const (
	SelfInjectMagic   int64  = 0x4C4E475243554101 // "LNGRCUA\x01"
	SelfInjectMagic32 uint32 = 0x4C4E4752         // "LNGR" for 32-bit uintptr
)

// InputKind classifies physical human input strictly by coarse category.
// No keycodes, characters, shortcut chords, text, or window titles are ever
// captured, logged, or stored.
type InputKind string

// InputKind values identify the coarse physical input category without
// capturing keycodes, characters, or content.
const (
	InputKindPointer  InputKind = "pointer"
	InputKindKeyboard InputKind = "keyboard"
	InputKindScroll   InputKind = "scroll"
)

// InputSignal carries only event presence, category, optional pointer position
// (solely for micro-jitter distance filtering), and self-injection provenance.
// By construction it contains zero keylogging or content fields.
type InputSignal struct {
	Kind           InputKind
	X              float64
	Y              float64
	HasCoords      bool
	Click          bool
	SelfInjected   bool
	SourceUserData int64
	SourcePID      int
}

// InputMonitor passively observes local OS mouse/keyboard presence without
// consuming events or capturing input content.
type InputMonitor interface {
	// Start begins passive observation and forwards presence signals to onSignal.
	// If the OS denies permission or runs headless without a display server,
	// Start returns degraded=true, err=nil instead of failing or prompting.
	Start(onSignal func(InputSignal)) (degraded bool, err error)
	// Stop terminates passive observation and releases all OS hooks, taps,
	// threads, and timers. Stop must be safe to call multiple times.
	Stop()
}

// Windows low-level hook constants mirrored here so cross-platform unit tests
// can verify Windows self-injection and zero-keylogging rules on any OS.
const (
	winWMKeyDown    uint32 = 0x0100
	winWMSysKeyDown uint32 = 0x0104

	winWMMouseMove   uint32 = 0x0200
	winWMLButtonDown uint32 = 0x0201
	winWMRButtonDown uint32 = 0x0204
	winWMMButtonDown uint32 = 0x0207
	winWMMouseWheel  uint32 = 0x020A
	winWMXButtonDown uint32 = 0x020B
	winWMMouseHWheel uint32 = 0x020E

	winLLMHFInjected        uint32 = 0x00000001
	winLLMHFLowerILInjected uint32 = 0x00000002
	winLLKHFInjected        uint32 = 0x00000010
	winLLKHFLowerILInjected uint32 = 0x00000002
)

func selfInjectMagicUintptr() uintptr {
	if bits.UintSize == 32 {
		return uintptr(SelfInjectMagic32)
	}
	return uintptr(uint64(SelfInjectMagic))
}

func isSelfInjectExtraInfo(extraInfo uintptr) bool {
	if extraInfo == 0 {
		return false
	}
	if extraInfo == selfInjectMagicUintptr() {
		return true
	}
	return extraInfo == uintptr(SelfInjectMagic32)
}

// ClassifyDarwinEvent converts a macOS CoreGraphics event's metadata (never
// keycode or text) into an InputSignal, marking events tagged with
// SelfInjectMagic or emitted by a registered self/driver PID as SelfInjected.
func ClassifyDarwinEvent(
	kind InputKind,
	x, y float64,
	hasCoords, click bool,
	userData int64,
	sourcePID int,
	isSelfPID func(int) bool,
) (InputSignal, bool) {
	switch kind {
	case InputKindPointer, InputKindKeyboard, InputKindScroll:
	default:
		return InputSignal{}, false
	}
	if hasCoords && (math.IsNaN(x) || math.IsInf(x, 0) || math.IsNaN(y) || math.IsInf(y, 0)) {
		hasCoords = false
		x, y = 0, 0
	}
	self := userData == SelfInjectMagic ||
		(sourcePID > 0 && isSelfPID != nil && isSelfPID(sourcePID))
	return InputSignal{
		Kind:           kind,
		X:              x,
		Y:              y,
		HasCoords:      hasCoords,
		Click:          click,
		SelfInjected:   self,
		SourceUserData: userData,
		SourcePID:      sourcePID,
	}, true
}

// ClassifyWindowsMouseEvent classifies a Windows WH_MOUSE_LL notification using
// only message type, pointer coordinates, injection flags, and dwExtraInfo.
func ClassifyWindowsMouseEvent(msg uint32, x, y int32, flags uint32, extraInfo uintptr) (InputSignal, bool) {
	self := (flags&(winLLMHFInjected|winLLMHFLowerILInjected)) != 0 || isSelfInjectExtraInfo(extraInfo)
	switch msg {
	case winWMMouseMove:
		return InputSignal{
			Kind:         InputKindPointer,
			X:            float64(x),
			Y:            float64(y),
			HasCoords:    true,
			SelfInjected: self,
		}, true
	case winWMLButtonDown, winWMRButtonDown, winWMMButtonDown, winWMXButtonDown:
		return InputSignal{
			Kind:         InputKindPointer,
			X:            float64(x),
			Y:            float64(y),
			HasCoords:    true,
			Click:        true,
			SelfInjected: self,
		}, true
	case winWMMouseWheel, winWMMouseHWheel:
		return InputSignal{
			Kind:         InputKindScroll,
			SelfInjected: self,
		}, true
	default:
		return InputSignal{}, false
	}
}

// ClassifyWindowsKeyboardEvent classifies a Windows WH_KEYBOARD_LL notification
// strictly by event presence and injection provenance. By design it does not
// accept vkCode or scanCode parameters so keyboard content can never enter Go.
func ClassifyWindowsKeyboardEvent(msg uint32, flags uint32, extraInfo uintptr) (InputSignal, bool) {
	if msg != winWMKeyDown && msg != winWMSysKeyDown {
		return InputSignal{}, false
	}
	self := (flags&(winLLKHFInjected|winLLKHFLowerILInjected)) != 0 || isSelfInjectExtraInfo(extraInfo)
	return InputSignal{
		Kind:         InputKindKeyboard,
		SelfInjected: self,
	}, true
}
