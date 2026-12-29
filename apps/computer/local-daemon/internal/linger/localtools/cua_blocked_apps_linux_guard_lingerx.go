package localtools

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func nonNegativeIntField(step map[string]any, key string) (int, bool) {
	if step == nil {
		return 0, false
	}
	raw, ok := step[key]
	if !ok || raw == nil {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		if v >= 0 && v == float64(int(v)) {
			return int(v), true
		}
	case int:
		if v >= 0 {
			return v, true
		}
	case int64:
		if v >= 0 {
			return int(v), true
		}
	case json.Number:
		if n, err := v.Int64(); err == nil && n >= 0 {
			return int(n), true
		}
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
			return n, true
		}
	}
	return 0, false
}

func collectLinuxCoordinateCandidates(step map[string]any, windows []linuxWindowInfo) []*permission.Desktop {
	x, hasX := nonNegativeIntField(step, "x")
	y, hasY := nonNegativeIntField(step, "y")
	if !hasX || !hasY {
		return nil
	}
	var out []*permission.Desktop
	if top := linuxTopWindowAtPoint(windows, x, y); top != nil {
		out = append(out, linuxDesktopFromWindow(*top))
	}
	if toX, hasToX := nonNegativeIntField(step, "to_x"); hasToX {
		if toY, hasToY := nonNegativeIntField(step, "to_y"); hasToY {
			if top := linuxTopWindowAtPoint(windows, toX, toY); top != nil {
				out = append(out, linuxDesktopFromWindow(*top))
			}
			if mid := linuxTopWindowAtPoint(windows, (x+toX)/2, (y+toY)/2); mid != nil {
				out = append(out, linuxDesktopFromWindow(*mid))
			}
		}
	}
	for _, w := range windows {
		if (!w.IsOnScreen && !w.Active) || (w.Bounds != nil && w.Bounds.Width > 0 && w.Bounds.Height > 0) {
			continue
		}
		// Mirror checkLinuxCoordinatePointBlocked fail-closed behavior when a
		// visible window lacks geometry metadata.
		out = append(out, linuxDesktopFromWindow(w))
	}
	return out
}

func linuxGetWindowStateRequestsScreen(step map[string]any) bool {
	if step == nil {
		return false
	}
	if includeScreen, _ := step["include_screenshot"].(bool); includeScreen {
		return true
	}
	if includeTree, ok := step["include_accessibility_tree"].(bool); ok && !includeTree {
		return true
	}
	return false
}

func linuxToolRequiresActiveDesktopCheck(tool string, step map[string]any) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "focus_window", "bring_to_front", "open_application", "open_url", "launch_app", "list_windows":
		return false
	case "get_window_state":
		if step == nil || linuxGetWindowStateRequestsScreen(step) {
			return true
		}
		hasPID := len(positiveIntFields(step, "pid")) > 0
		hasWID := len(positiveIntFields(step, "window_id", "windowId")) > 0
		return !hasPID && !hasWID
	default:
		return true
	}
}

func (op *operation) blockedActiveLinuxError(failClosed, notSent bool) error {
	msg := permission.FormatCuaAppBlockedMessage("", failClosed)
	if notSent {
		return codedErrorf(permission.CodeCuaAppBlockedByUser, "%s: %w", msg, errNotSent)
	}
	return codedErrorf(permission.CodeCuaAppBlockedByUser, "%s", msg)
}

func (op *operation) checkLinuxActiveWindowInList(lease *localLinuxLease, windows []linuxWindowInfo, notSent bool) error {
	store := op.blockedAppsStore()
	if store == nil || !store.HasRulesOrFailClosed() {
		return nil
	}
	if store.IsFailClosed() {
		return op.blockedActiveLinuxError(true, notSent)
	}
	if active := resolveLinuxActiveDesktop(windows); op.isBlockedDesktopTarget(active) {
		return op.blockedActiveLinuxError(false, notSent)
	}
	if lease == nil {
		return nil
	}
	if activeRaw, err := lease.Action("active-window"); err == nil && !activeWindowEmpty(activeRaw) {
		if activeWID, parseErr := strconv.ParseInt(strings.TrimSpace(string(activeRaw)), 10, 64); parseErr == nil && activeWID > 0 {
			for _, w := range windows {
				if w.WindowID == activeWID && op.isBlockedDesktopTarget(linuxDesktopFromWindow(w)) {
					return op.blockedActiveLinuxError(false, notSent)
				}
			}
		}
		if activePID, pidErr := activeWindowPID(lease, activeRaw); pidErr == nil && activePID > 0 {
			for _, w := range windows {
				if w.PID == activePID && op.isBlockedDesktopTarget(linuxDesktopFromWindow(w)) {
					return op.blockedActiveLinuxError(false, notSent)
				}
			}
		}
	}
	return nil
}

func (op *operation) checkLinuxActiveWindowBlocked(lease *localLinuxLease, notSent bool) error {
	store := op.blockedAppsStore()
	if store == nil || !store.HasRulesOrFailClosed() {
		return nil
	}
	if store.IsFailClosed() {
		return op.blockedActiveLinuxError(true, notSent)
	}
	if lease == nil {
		return nil
	}
	windows, err := queryLinuxWindows(lease)
	if err != nil {
		return op.blockedActiveLinuxError(true, notSent)
	}
	return op.checkLinuxActiveWindowInList(lease, windows, notSent)
}

func (op *operation) checkLinuxWindowStateBlocked(lease *localLinuxLease, state *windowState, checkActive, notSent bool) error {
	store := op.blockedAppsStore()
	if store == nil || !store.HasRulesOrFailClosed() {
		return nil
	}
	if store.IsFailClosed() {
		return op.blockedActiveLinuxError(true, notSent)
	}
	if state != nil {
		if app := strings.TrimSpace(state.App); app != "" {
			if blocked, _, failClosed, _ := store.MatchIdentity(permission.CuaAppIdentity{
				AppName:     app,
				ProcessName: app,
				WMClass:     app,
			}); blocked {
				return op.blockedActiveLinuxError(failClosed, notSent)
			}
		}
		if lease != nil && (state.PID > 0 || !activeWindowEmpty(state.windowID)) {
			windows, err := queryLinuxWindows(lease)
			if err != nil {
				return op.blockedActiveLinuxError(true, notSent)
			}
			stateWID, widErr := strconv.ParseInt(strings.TrimSpace(string(state.windowID)), 10, 64)
			for _, w := range windows {
				if (widErr == nil && stateWID > 0 && w.WindowID == stateWID) || (state.PID > 0 && w.PID == state.PID) {
					if op.isBlockedDesktopTarget(linuxDesktopFromWindow(w)) {
						return op.blockedActiveLinuxError(false, notSent)
					}
				}
			}
			if checkActive {
				return op.checkLinuxActiveWindowInList(lease, windows, notSent)
			}
			return nil
		}
	}
	if checkActive {
		return op.checkLinuxActiveWindowBlocked(lease, notSent)
	}
	return nil
}

func (op *operation) checkLinuxLeaseTargetBlockedWithOptions(
	lease *localLinuxLease,
	targetPID int,
	targetWindowID int64,
	targetApp, targetTitle string,
	includeActiveDesktop bool,
) error {
	store := op.blockedAppsStore()
	if store == nil || !store.HasRulesOrFailClosed() {
		return nil
	}
	if store.IsFailClosed() {
		return op.blockedActiveLinuxError(true, true)
	}
	if trimmed := strings.TrimSpace(targetApp); trimmed != "" {
		base := windowsPathBase(trimmed)
		token := firstNonEmptyCuaToken(base, trimmed)
		if err := op.blockedTargetError(&permission.Desktop{
			App:            token,
			ProcessName:    token,
			WMClass:        token,
			SkipPerAppGate: true,
		}); err != nil {
			return err
		}
	}
	if lease == nil {
		return nil
	}
	windows, err := queryLinuxWindows(lease)
	if err != nil {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage("", true),
			err,
		)
	}
	if targetWindowID > 0 {
		for _, w := range windows {
			if w.WindowID == targetWindowID {
				if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
					return blockErr
				}
			}
		}
	}
	if targetPID > 0 {
		for _, w := range windows {
			if w.PID == targetPID {
				if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
					return blockErr
				}
			}
		}
	}
	if targetApp != "" {
		for _, w := range windows {
			if matchesLinuxAppName(w.AppName, targetApp) || matchesLinuxAppName(w.Class, targetApp) || matchesLinuxAppName(w.WMClass, targetApp) {
				if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
					return blockErr
				}
			}
		}
	}
	if strings.TrimSpace(targetTitle) != "" {
		for _, w := range matchLinuxWindowsByTitle(windows, targetTitle) {
			if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
				return blockErr
			}
		}
	}
	if includeActiveDesktop || (targetWindowID == 0 && targetPID == 0 && targetApp == "" && strings.TrimSpace(targetTitle) == "") {
		return op.checkLinuxActiveWindowInList(lease, windows, true)
	}
	return nil
}

func (op *operation) checkLinuxFocusOrLaunchTargetBlocked(lease *localLinuxLease, action desktopAction) error {
	appTarget := action.targetApp
	if appTarget == "" && action.command == "run" && len(action.values) > 0 {
		appTarget = action.values[0]
	}
	return op.checkLinuxLeaseTargetBlockedWithOptions(
		lease,
		action.targetPID,
		action.targetWindowID,
		appTarget,
		action.targetTitle,
		false,
	)
}

func (op *operation) checkLinuxActionBlockedBeforeDispatch(lease *localLinuxLease, action desktopAction) error {
	if action.focuses() || action.opens() {
		return op.checkLinuxFocusOrLaunchTargetBlocked(lease, action)
	}
	if action.name == "get_window_state" {
		includeActive := action.targetPID == 0 && action.targetWindowID == 0
		return op.checkLinuxLeaseTargetBlockedWithOptions(
			lease,
			action.targetPID,
			action.targetWindowID,
			action.targetApp,
			action.targetTitle,
			includeActive,
		)
	}
	return op.checkLinuxLeaseTargetBlocked(lease, action.targetPID, action.targetWindowID, action.targetApp, action.targetTitle)
}

func (op *operation) readLinuxWindowStateGuarded(lease *localLinuxLease, notSent bool) (*windowState, error) {
	if blockErr := op.checkLinuxActiveWindowBlocked(lease, notSent); blockErr != nil {
		return nil, blockErr
	}
	state := readWindowState(lease)
	if blockErr := op.checkLinuxWindowStateBlocked(lease, state, true, notSent); blockErr != nil {
		return nil, blockErr
	}
	return state, nil
}

func (op *operation) awaitReadableGuarded(lease *localLinuxLease, state *windowState) (*windowState, error, error) {
	deadline := time.Now().Add(launchTreeWait)
	for (state == nil || len(state.Elements) == 0) && time.Now().Before(deadline) {
		if err := sleepContext(lease.ToolContext(), pagePoll); err != nil {
			return state, err, nil
		}
		next, blockErr := op.readLinuxWindowStateGuarded(lease, false)
		if blockErr != nil {
			return nil, nil, blockErr
		}
		state = next
	}
	return state, nil, nil
}

func (op *operation) awaitPageLoadGuarded(lease *localLinuxLease, state *windowState) (*windowState, error, error) {
	deadline := time.Now().Add(pageLoadWait)
	for state != nil && state.Loading && time.Now().Before(deadline) {
		if err := sleepContext(lease.ToolContext(), pagePoll); err != nil {
			return state, err, nil
		}
		next, blockErr := op.readLinuxWindowStateGuarded(lease, false)
		if blockErr != nil {
			return nil, nil, blockErr
		}
		state = next
	}
	return state, nil, nil
}

func (op *operation) observeLinuxGuarded(
	lease *localLinuxLease,
	settler *actionSettler,
	shot func() ([]byte, error),
	launched bool,
	window launchMark,
	report map[string]any,
) ([]byte, *windowState, error) {
	var frame []byte
	var err error
	if launched {
		var opened bool
		opened, err = awaitWindow(lease, window)
		report["window_opened"] = opened
	} else if settler != nil {
		err = settler.wait(lease.ToolContext(), sleepContext)
	} else {
		err = sleepContext(lease.ToolContext(), inputPause)
	}
	state, blockErr := op.readLinuxWindowStateGuarded(lease, false)
	if blockErr != nil {
		return nil, nil, blockErr
	}
	if launched && err == nil {
		state, err, blockErr = op.awaitReadableGuarded(lease, state)
		if blockErr != nil {
			return nil, nil, blockErr
		}
	}
	if err == nil && state != nil && state.Loading {
		state, err, blockErr = op.awaitPageLoadGuarded(lease, state)
		if blockErr != nil {
			return nil, nil, blockErr
		}
		if state != nil && state.Loading {
			report["loading"] = true
		}
	}
	if err == nil && state.needsScreenshot() {
		frame, err = shot()
	}
	if err != nil {
		report["observation"] = "the input was sent, but the screen could not be observed: " + err.Error()
		frame = nil
	}
	return frame, state, nil
}
