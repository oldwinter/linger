package uiruntime

import (
	"encoding/binary"
	"math"
	"math/bits"
	"unsafe"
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

// MonitorHealth reports the live health of the local OS physical input monitor.
type MonitorHealth string

// MonitorHealth values distinguish healthy passive taps, degraded fallback
// polling, unavailable/failed monitors, and idle (no active CUA operations).
const (
	MonitorHealthIdle        MonitorHealth = "idle"
	MonitorHealthActive      MonitorHealth = "active"
	MonitorHealthDegraded    MonitorHealth = "degraded"
	MonitorHealthUnavailable MonitorHealth = "unavailable"
)

// MonitorStatusEvent describes an asynchronous health transition reported by
// the underlying platform monitor (e.g., helper crash, tap disabled by OS
// timeout, partial hook failure, or fallback to coarse idle polling).
type MonitorStatusEvent struct {
	Health MonitorHealth
	Reason string
	Fatal  bool
}

// InputSignal carries only event presence, category, optional pointer position
// (solely for micro-jitter distance filtering), and self-injection provenance.
// By construction it contains zero keylogging or content fields.
type InputSignal struct {
	Kind            InputKind
	X               float64
	Y               float64
	HasCoords       bool
	Click           bool
	IsAnchor        bool
	SelfInjected    bool
	AmbiguousSource bool
	SourceUserData  int64
	SourcePID       int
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

// HealthAwareInputMonitor is an optional extension implemented by platform
// monitors that can distinguish degraded fallback from complete unavailability
// and report mid-run health transitions (such as helper exit or tap disable).
type HealthAwareInputMonitor interface {
	InputMonitor
	// StartWithHealth begins passive observation, returning initial health and
	// invoking onHealth whenever runtime monitor health changes.
	StartWithHealth(onSignal func(InputSignal), onHealth func(MonitorStatusEvent)) (MonitorStatusEvent, error)
}

// Windows low-level hook constants and Win32 KBDLLHOOKSTRUCT field offsets.
// Win32 KBDLLHOOKSTRUCT layout (both 32-bit and 64-bit Windows):
//   - offset 0..3:  DWORD vkCode      (FORBIDDEN: never read or copied)
//   - offset 4..7:  DWORD scanCode    (FORBIDDEN: never read or copied)
//   - offset 8..11: DWORD flags       (allowed: injected-event bit only)
//   - offset 12..15: DWORD time       (not needed)
//   - offset 16..:  ULONG_PTR dwExtraInfo (allowed: self-inject magic tag)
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

	winKBDLLKeycodeRangeEnd uintptr = 8
	winKBDLLFlagsOffset     uintptr = 8
	winKBDLLFlagsSize       uintptr = 4
	winKBDLLExtraInfoOffset uintptr = 16
	winKBDLLExtraInfoSize   uintptr = unsafe.Sizeof(uintptr(0))
)

func isWindowsKeyboardTriggerMessage(msg uint32) bool {
	return msg == winWMKeyDown || msg == winWMSysKeyDown
}

func isWindowsMouseTriggerMessage(msg uint32) bool {
	switch msg {
	case winWMMouseMove,
		winWMLButtonDown,
		winWMRButtonDown,
		winWMMButtonDown,
		winWMXButtonDown,
		winWMMouseWheel,
		winWMMouseHWheel:
		return true
	default:
		return false
	}
}

// extractWindowsKeyboardMetaFromBytes reads ONLY the permitted flags (offset 8)
// and dwExtraInfo (offset 16) slices from a raw Win32 KBDLLHOOKSTRUCT buffer
// without touching bytes 0..7 (vkCode/scanCode). Used for cross-platform unit
// tests validating the zero-keylogging offset layout.
func extractWindowsKeyboardMetaFromBytes(buf []byte) (flags uint32, extraInfo uintptr, ok bool) {
	end := int(winKBDLLExtraInfoOffset + winKBDLLExtraInfoSize)
	if len(buf) < end {
		return 0, 0, false
	}
	flags = binary.LittleEndian.Uint32(buf[winKBDLLFlagsOffset : winKBDLLFlagsOffset+winKBDLLFlagsSize])
	if bits.UintSize == 32 {
		extraInfo = uintptr(binary.LittleEndian.Uint32(buf[winKBDLLExtraInfoOffset : winKBDLLExtraInfoOffset+4]))
	} else {
		extraInfo = uintptr(binary.LittleEndian.Uint64(buf[winKBDLLExtraInfoOffset : winKBDLLExtraInfoOffset+8]))
	}
	return flags, extraInfo, true
}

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

// ClassifyWindowsMouseEvent converts a Win32 WH_MOUSE_LL hook callback into an
// InputSignal. Injected events (LLMHF_INJECTED / LLMHF_LOWER_IL_INJECTED or
// SelfInjectMagic dwExtraInfo) are marked SelfInjected so CUA never pauses
// itself.
func ClassifyWindowsMouseEvent(msg uint32, x, y int32, flags uint32, extraInfo uintptr) (InputSignal, bool) {
	if !isWindowsMouseTriggerMessage(msg) {
		return InputSignal{}, false
	}
	injected := (flags&(winLLMHFInjected|winLLMHFLowerILInjected)) != 0 || isSelfInjectExtraInfo(extraInfo)
	switch msg {
	case winWMMouseMove:
		return InputSignal{
			Kind:         InputKindPointer,
			X:            float64(x),
			Y:            float64(y),
			HasCoords:    true,
			SelfInjected: injected,
		}, true
	case winWMLButtonDown, winWMRButtonDown, winWMMButtonDown, winWMXButtonDown:
		return InputSignal{
			Kind:         InputKindPointer,
			X:            float64(x),
			Y:            float64(y),
			HasCoords:    true,
			Click:        true,
			SelfInjected: injected,
		}, true
	case winWMMouseWheel, winWMMouseHWheel:
		return InputSignal{
			Kind:         InputKindScroll,
			SelfInjected: injected,
		}, true
	default:
		return InputSignal{}, false
	}
}

// ClassifyWindowsKeyboardEvent converts a Win32 WH_KEYBOARD_LL hook callback
// into a content-free keyboard presence InputSignal. Key codes and scan codes
// are never passed into or stored by this function.
func ClassifyWindowsKeyboardEvent(msg uint32, flags uint32, extraInfo uintptr) (InputSignal, bool) {
	if !isWindowsKeyboardTriggerMessage(msg) {
		return InputSignal{}, false
	}
	injected := (flags&(winLLKHFInjected|winLLKHFLowerILInjected)) != 0 || isSelfInjectExtraInfo(extraInfo)
	return InputSignal{
		Kind:         InputKindKeyboard,
		SelfInjected: injected,
	}, true
}
