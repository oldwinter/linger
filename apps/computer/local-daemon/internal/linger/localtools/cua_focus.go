package localtools

import (
	"context"
	"encoding/json"
	"runtime"
	"strings"
)

// cuaReadTools send no input.
var cuaReadTools = map[string]bool{"list_windows": true, "get_window_state": true, "get_desktop_state": true, "get_screen_size": true, "get_cursor_position": true, checkPermissionsTool: true, "report_blocker": true}

// backgroundTools are the macOS inputs Cua delivers to the target app in the
// background, without the front window or the clipboard. A double-click and
// invoke_menu are excluded: double_click may fall back to foreground on Finder
// rows, and invoke_menu may activate or retry in foreground when macOS disables
// a menu item in the background.
var backgroundTools = map[string]bool{"click": true, "right_click": true, "scroll": true}

// needsFocus reports a call that must not run beside browser calls; see
// focusGate. Only reads and a macOS background input to a known app other
// than a Chromium browser run beside them. Keys and text may go to the
// front app or through the clipboard, and a script or a batch may send
// anything. Chrome is left out because its window may be a Playwright
// browser's, whose page a background click would meet mid-action.
func (c *cuaSession) needsFocus(ctx context.Context, name string, args json.RawMessage) bool {
	switch {
	case cuaReadTools[name]:
		return false
	case runtime.GOOS != "darwin" || !backgroundTools[name]:
		return true
	}
	var arguments map[string]any
	if json.Unmarshal(args, &arguments) != nil {
		return true
	}
	if modifiers, _ := arguments["modifier"].([]any); len(modifiers) > 0 || foregroundInput(name, arguments) {
		return true
	}
	if c.isWindowOtherSpace(arguments["window_id"]) {
		// Windows open on another macOS Space refuse background input until
		// their Space is brought active via focusApp.
		return true
	}
	if name == "click" && arguments["x"] != nil && c.isWindowAXUnresolved(arguments["window_id"]) {
		// On-screen windows with unresolved AX surfaces refuse background pixel
		// clicks and may upgrade to foreground delivery in sendInputDetailed.
		return true
	}
	pid, _ := arguments["pid"].(float64)
	if token, ok := arguments["element_token"].(string); ok {
		if name == "click" && (c.isMenuBarToken(token) || c.isOverlayEditableToken(token)) {
			// Menu bar items and floating inline editors (such as Finder's
			// ShrinkToFit Text Field) sit outside the window bounds and may
			// upgrade to foreground delivery in sendInput.
			return true
		}
		if key, _, found := c.op.reads.row(token); found {
			if c.isWindowOtherSpace(float64(key.window)) {
				return true
			}
			if pid == 0 {
				pid = float64(key.pid)
			}
		}
	}
	return pid <= 0 || c.op.manager.chromiumProcess(ctx, int(pid))
}

// deferFocusForMacBackgroundAXType reports whether a macOS type_text call is
// eligible to attempt non-focus background AXValue typing before acquiring
// holdFocusedInput. On fallback, cuaSession.call acquires holdFocusedInput
// before focusAppWithPanel so an active external foreground lease still blocks
// focus-stealing keyboard replay.
func (c *cuaSession) deferFocusForMacBackgroundAXType(ctx context.Context, name string, args json.RawMessage) bool {
	if runtime.GOOS != "darwin" || name != "type_text" || holdsFocus(ctx) || !c.uiFeatures().AXBoost {
		return false
	}
	var arguments map[string]any
	if json.Unmarshal(args, &arguments) != nil {
		return false
	}
	if !keyboardInput(name, arguments) || foregroundInput(name, arguments) || c.isWindowOtherSpace(arguments["window_id"]) {
		return false
	}
	pid, _ := arguments["pid"].(float64)
	if pid <= 0 {
		return false
	}
	bundleID, _, hasBundle := electronAXAppIdentity(ctx, int(pid))
	if !hasBundle || strings.TrimSpace(bundleID) == "" || isMacBrowserBundle(bundleID) {
		return false
	}
	return !c.op.manager.chromiumProcess(ctx, int(pid))
}
