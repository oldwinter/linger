package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// lookupLinuxWindowsForBlockCheck is an optional test seam supplying visible
// Linux X11 window metadata for cross-OS blocked-app target resolution.
var lookupLinuxWindowsForBlockCheck func(ctx context.Context, op *operation) []linuxWindowInfo

// listRunningCuaAppsFn is an optional test seam overriding OS running-app
// enumeration for cua_blocked_apps_list_running.
var listRunningCuaAppsFn func(ctx context.Context) ([]permission.RunningCuaApp, error)

func (m *Manager) initCuaBlockedApps(stateDir string) {
	if m == nil {
		return
	}
	store := permission.NewCuaBlockedAppsStore(stateDir)
	m.SetCuaBlockedApps(store)
}

// SetCuaBlockedApps binds a shared live blocked-apps store (typically owned by
// LocalAiController) so updates via local_ai_control take effect immediately
// across Reviewer, CUA drivers, progress screenshots, and Watch PiP.
func (m *Manager) SetCuaBlockedApps(store *permission.CuaBlockedAppsStore) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.cuaBlockedApps = store
	m.mu.Unlock()
	if store != nil {
		store.SetOnChange(m.handleCuaBlockedAppsChanged)
	}
}

// CuaBlockedAppsStore returns the Manager's active blocked-apps store, or nil.
func (m *Manager) CuaBlockedAppsStore() *permission.CuaBlockedAppsStore {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	store := m.cuaBlockedApps
	m.mu.Unlock()
	return store
}

func (m *Manager) handleCuaBlockedAppsChanged() {
	if m == nil {
		return
	}
	if m.cuaPip != nil {
		m.cuaPip.HandleBlockedAppsChanged()
	}
}

func (op *operation) blockedAppsStore() *permission.CuaBlockedAppsStore {
	if op == nil || op.manager == nil {
		return nil
	}
	return op.manager.CuaBlockedAppsStore()
}

func (op *operation) effectiveGOOS() string {
	if op != nil && op.manager != nil {
		if op.manager.goos != "" {
			return op.manager.goos
		}
		if op.manager.localLinux() {
			return "linux"
		}
	}
	return runtime.GOOS
}

func (op *operation) isBlockedAppIdentity(id permission.CuaAppIdentity) bool {
	if permission.IsProtectedMacApp(id.BundleID) {
		return true
	}
	store := op.blockedAppsStore()
	if store == nil {
		return false
	}
	blocked, _, _, _ := store.MatchIdentity(id)
	return blocked
}

func (op *operation) isBlockedDesktopTarget(target *permission.Desktop) bool {
	if target == nil {
		store := op.blockedAppsStore()
		return store != nil && store.IsFailClosed()
	}
	if permission.IsProtectedMacApp(target.BundleID) {
		return true
	}
	store := op.blockedAppsStore()
	if store == nil {
		return false
	}
	blocked, _, _, _ := store.MatchDesktop(target)
	return blocked
}

func (op *operation) blockedTargetError(target *permission.Desktop) error {
	store := op.blockedAppsStore()
	if target != nil && permission.IsProtectedMacApp(target.BundleID) {
		name := target.App
		if name == "" {
			name = target.BundleID
		}
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage(name, false),
			errNotSent,
		)
	}
	if store == nil {
		return nil
	}
	if blocked, label, failClosed, _ := store.MatchDesktop(target); blocked {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage(label, failClosed),
			errNotSent,
		)
	}
	return nil
}

// checkBlockedComputerCall enforces host-local blocked-app rules directly on
// CUA driver calls as defense-in-depth alongside permission.Reviewer.
func (op *operation) checkBlockedComputerCall(ctx context.Context, tool string, args json.RawMessage) error {
	if op == nil {
		return nil
	}
	if permission.AppAgnosticComputerReadTool("mcp__computer__" + tool) {
		return nil
	}
	store := op.blockedAppsStore()
	if store != nil && store.IsFailClosed() {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage("", true),
			errNotSent,
		)
	}
	target := op.resolveCrossOSAppTarget(ctx, tool, args)
	return op.blockedTargetError(target)
}

// resolveCrossOSAppTarget identifies the target application across macOS,
// Windows, and Linux so Reviewer and CUA execution enforce user-blocked apps
// uniformly without changing non-macOS per-app approval semantics for allowed apps.
func (op *operation) resolveCrossOSAppTarget(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	if op == nil {
		return nil
	}
	switch op.effectiveGOOS() {
	case "darwin":
		return op.resolveDarwinAppTargetForBlock(ctx, tool, args)
	case "windows":
		return op.resolveWindowsAppTarget(ctx, tool, args)
	case "linux":
		return op.resolveLinuxAppTarget(ctx, tool, args)
	default:
		return &permission.Desktop{SkipPerAppGate: true}
	}
}

func (op *operation) resolveDarwinAppTargetForBlock(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	if tool == "get_desktop_state" || tool == "screenshot" {
		if frontPID, err := frontmostPID(ctx); err == nil && frontPID > 0 {
			if bundleID, appName, ok := pidAppIdentity(ctx, frontPID); ok {
				return &permission.Desktop{
					BundleID:    bundleID,
					App:         appName,
					ProcessName: appName,
				}
			}
		}
		return nil
	}
	target := op.resolveAppTarget(ctx, tool, args)
	if target != nil {
		if target.ProcessName == "" && target.App != "" {
			target.ProcessName = target.App
		}
		return target
	}
	// If launch_app named an app whose bundle could not be resolved locally,
	// still check process_name block rules so blocked names are hard-denied.
	if tool == "launch_app" {
		var payload map[string]any
		if json.Unmarshal(args, &payload) == nil && payload != nil {
			name, _ := payload["name"].(string)
			name = strings.TrimSpace(name)
			if name != "" {
				cand := &permission.Desktop{App: name, ProcessName: name}
				if op.isBlockedDesktopTarget(cand) {
					return cand
				}
			}
		}
	}
	return nil
}

func (op *operation) resolveWindowsAppTarget(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	var payload map[string]any
	_ = json.Unmarshal(args, &payload)

	switch tool {
	case "run_actions":
		return op.resolveWindowsRunActionsTarget(ctx, payload)
	case "run_script":
		return op.resolveWindowsRunScriptTarget(ctx, payload)
	case "get_desktop_state", "screenshot":
		return op.resolveWindowsForegroundTarget(ctx)
	default:
		return op.resolveWindowsStepTarget(ctx, payload)
	}
}

func (op *operation) resolveWindowsForegroundTarget(ctx context.Context) *permission.Desktop {
	frontPID, frontWID, err := windowsForegroundWindow(ctx)
	if err != nil || (frontPID <= 0 && frontWID <= 0) {
		return &permission.Desktop{SkipPerAppGate: true}
	}
	return windowsDesktopFromPIDAndWindow(int64(frontPID), frontWID)
}

func windowsDesktopFromPIDAndWindow(pid, wid int64) *permission.Desktop {
	d := &permission.Desktop{SkipPerAppGate: true}
	if wid > 0 {
		id := windowsInspectWindow(pid, wid)
		d.ExeBase = strings.TrimSpace(id.ExeBase)
		d.AUMID = strings.TrimSpace(id.AUMID)
		d.HostedExeBase = strings.TrimSpace(id.HostedExeBase)
		d.HostedAUMID = strings.TrimSpace(id.HostedAUMID)
		if pid <= 0 && id.PID > 0 {
			pid = id.PID
		}
	}
	if pid > 0 && d.ExeBase == "" {
		d.ExeBase = strings.TrimSpace(windowsProcessExeBase(pid))
	}
	d.ProcessName = firstNonEmptyCuaToken(d.HostedExeBase, d.ExeBase)
	d.App = d.ProcessName
	return d
}

func (op *operation) resolveWindowsStepTarget(ctx context.Context, step map[string]any) *permission.Desktop {
	if step == nil {
		return op.resolveWindowsForegroundTarget(ctx)
	}
	var pid int64
	if pids := positiveIntFields(step, "pid"); len(pids) > 0 {
		pid = int64(pids[0])
	}
	var wid int64
	if wids := positiveIntFields(step, "window_id", "windowId"); len(wids) > 0 {
		wid = int64(wids[0])
	}
	if token, _ := step["element_token"].(string); token != "" {
		if key, ok := op.reads.window(token); ok {
			if pid == 0 && key.pid > 0 {
				pid = key.pid
			}
			if wid == 0 && key.window > 0 {
				wid = key.window
			}
		}
	}

	var d *permission.Desktop
	if pid > 0 || wid > 0 {
		d = windowsDesktopFromPIDAndWindow(pid, wid)
	} else {
		d = &permission.Desktop{SkipPerAppGate: true}
	}
	if appName := firstStringField(step, "app", "name", "exe"); appName != "" {
		if d.App == "" {
			d.App = appName
		}
		if d.ProcessName == "" {
			d.ProcessName = appName
		}
		if d.ExeBase == "" && strings.HasSuffix(strings.ToLower(appName), ".exe") {
			d.ExeBase = appName
		}
	}
	if aumid := firstStringField(step, "aumid"); aumid != "" {
		if d.AUMID == "" {
			d.AUMID = aumid
		}
	}
	if bundle := firstStringField(step, "bundle_id", "bundleId"); bundle != "" {
		if d.BundleID == "" {
			d.BundleID = bundle
		}
		if d.AUMID == "" && strings.Contains(bundle, "!") {
			d.AUMID = bundle
		}
	}
	if d.App == "" && d.ProcessName == "" && d.ExeBase == "" && d.AUMID == "" && d.HostedExeBase == "" && d.HostedAUMID == "" && d.BundleID == "" {
		return op.resolveWindowsForegroundTarget(ctx)
	}
	return d
}

func (op *operation) resolveWindowsRunActionsTarget(ctx context.Context, payload map[string]any) *permission.Desktop {
	if payload == nil {
		return &permission.Desktop{SkipPerAppGate: true}
	}
	var first *permission.Desktop
	if actions, ok := payload["actions"].([]any); ok {
		for _, item := range actions {
			step, _ := item.(map[string]any)
			t := op.resolveWindowsStepTarget(ctx, step)
			if first == nil && t != nil {
				first = t
			}
			if op.isBlockedDesktopTarget(t) {
				return t
			}
		}
	}
	if readStep, ok := payload["read"].(map[string]any); ok && len(readStep) > 0 {
		t := op.resolveWindowsStepTarget(ctx, readStep)
		if op.isBlockedDesktopTarget(t) {
			return t
		}
		if first == nil {
			first = t
		}
	}
	if first != nil {
		return first
	}
	return &permission.Desktop{SkipPerAppGate: true}
}

func (op *operation) resolveWindowsRunScriptTarget(ctx context.Context, payload map[string]any) *permission.Desktop {
	if payload == nil {
		return &permission.Desktop{SkipPerAppGate: true}
	}
	var first *permission.Desktop
	if scriptArgs, ok := payload["args"].(map[string]any); ok && len(scriptArgs) > 0 {
		t := op.resolveWindowsStepTarget(ctx, scriptArgs)
		if op.isBlockedDesktopTarget(t) {
			return t
		}
		first = t
	}
	scriptBody := loadScriptBodyForBlockCheck(payload)
	for _, match := range scriptGetAppLiteral.FindAllStringSubmatch(scriptBody, -1) {
		if len(match) != 2 {
			continue
		}
		ref := strings.TrimSpace(match[1])
		if ref == "" {
			continue
		}
		cand := &permission.Desktop{
			App:            ref,
			ProcessName:    ref,
			ExeBase:        ref,
			AUMID:          ref,
			BundleID:       ref,
			SkipPerAppGate: true,
		}
		if op.isBlockedDesktopTarget(cand) {
			return cand
		}
		if first == nil {
			first = cand
		}
	}
	if first != nil {
		return first
	}
	return op.resolveWindowsForegroundTarget(ctx)
}

func loadScriptBodyForBlockCheck(payload map[string]any) string {
	scriptBody, _ := payload["script"].(string)
	if strings.TrimSpace(scriptBody) != "" {
		return scriptBody
	}
	if path, _ := payload["script_file"].(string); strings.TrimSpace(path) != "" {
		if loaded, err := permission.SkillScript(path); err == nil {
			return loaded
		}
	}
	return ""
}

func (op *operation) resolveLinuxAppTarget(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	var payload map[string]any
	_ = json.Unmarshal(args, &payload)

	var windows []linuxWindowInfo
	if lookupLinuxWindowsForBlockCheck != nil {
		windows = lookupLinuxWindowsForBlockCheck(ctx, op)
	}

	switch tool {
	case "run_actions":
		if payload != nil {
			if actions, ok := payload["actions"].([]any); ok {
				var first *permission.Desktop
				for _, item := range actions {
					step, _ := item.(map[string]any)
					t := resolveLinuxStepTarget(step, windows)
					if first == nil && t != nil {
						first = t
					}
					if op.isBlockedDesktopTarget(t) {
						return t
					}
				}
				if first != nil {
					return first
				}
			}
		}
		return &permission.Desktop{SkipPerAppGate: true}
	case "run_script":
		var first *permission.Desktop
		if scriptArgs, ok := payload["args"].(map[string]any); ok && len(scriptArgs) > 0 {
			t := resolveLinuxStepTarget(scriptArgs, windows)
			if op.isBlockedDesktopTarget(t) {
				return t
			}
			first = t
		}
		for _, match := range scriptGetAppLiteral.FindAllStringSubmatch(loadScriptBodyForBlockCheck(payload), -1) {
			if len(match) != 2 {
				continue
			}
			ref := strings.TrimSpace(match[1])
			if ref == "" {
				continue
			}
			cand := &permission.Desktop{
				App:            ref,
				ProcessName:    ref,
				WMClass:        ref,
				SkipPerAppGate: true,
			}
			if op.isBlockedDesktopTarget(cand) {
				return cand
			}
			if first == nil {
				first = cand
			}
		}
		if first != nil {
			return first
		}
		return resolveLinuxActiveDesktop(windows)
	case "get_desktop_state", "screenshot":
		return resolveLinuxActiveDesktop(windows)
	default:
		return resolveLinuxStepTarget(payload, windows)
	}
}

func resolveLinuxActiveDesktop(windows []linuxWindowInfo) *permission.Desktop {
	for _, w := range windows {
		if w.Active {
			return linuxDesktopFromWindow(w)
		}
	}
	return &permission.Desktop{SkipPerAppGate: true}
}

func linuxDesktopFromWindow(w linuxWindowInfo) *permission.Desktop {
	wmClass := firstNonEmptyCuaToken(w.WMClass, w.Class, w.AppName)
	appName := firstNonEmptyCuaToken(w.AppName, w.Class, w.WMClass)
	return &permission.Desktop{
		App:            appName,
		ProcessName:    appName,
		WMClass:        wmClass,
		SkipPerAppGate: true,
	}
}

func resolveLinuxStepTarget(step map[string]any, windows []linuxWindowInfo) *permission.Desktop {
	if step == nil {
		return resolveLinuxActiveDesktop(windows)
	}
	if wids := positiveIntFields(step, "window_id", "windowId"); len(wids) > 0 {
		for _, w := range windows {
			if w.WindowID == int64(wids[0]) {
				return linuxDesktopFromWindow(w)
			}
		}
	}
	if pids := positiveIntFields(step, "pid"); len(pids) > 0 {
		for _, w := range windows {
			if w.PID == pids[0] {
				return linuxDesktopFromWindow(w)
			}
		}
	}
	explicitApp := firstStringField(step, "application", "app", "name", "wm_class", "class", "bundle_id")
	if explicitApp != "" {
		for _, w := range windows {
			if matchesLinuxAppName(w.AppName, explicitApp) || matchesLinuxAppName(w.Class, explicitApp) || matchesLinuxAppName(w.WMClass, explicitApp) {
				return linuxDesktopFromWindow(w)
			}
		}
		return &permission.Desktop{
			App:            explicitApp,
			ProcessName:    explicitApp,
			WMClass:        explicitApp,
			BundleID:       explicitApp,
			SkipPerAppGate: true,
		}
	}
	return resolveLinuxActiveDesktop(windows)
}

func (op *operation) checkLinuxLeaseTargetBlocked(lease *localLinuxLease, targetPID int, targetWindowID int64, targetApp string) error {
	store := op.blockedAppsStore()
	if store == nil || !store.HasRulesOrFailClosed() {
		return nil
	}
	if store.IsFailClosed() {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage("", true),
			errNotSent,
		)
	}
	if trimmed := strings.TrimSpace(targetApp); trimmed != "" {
		if err := op.blockedTargetError(&permission.Desktop{
			App:            trimmed,
			ProcessName:    trimmed,
			WMClass:        trimmed,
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
				return op.blockedTargetError(linuxDesktopFromWindow(w))
			}
		}
	}
	if targetPID > 0 {
		for _, w := range windows {
			if w.PID == targetPID {
				return op.blockedTargetError(linuxDesktopFromWindow(w))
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
	if targetWindowID == 0 && targetPID == 0 && targetApp == "" {
		return op.blockedTargetError(resolveLinuxActiveDesktop(windows))
	}
	return nil
}

// filterBlockedLinuxWindows strips blocked windows before formatting or
// returning Linux list_windows output, returning only kept windows and the
// anonymous redacted count.
func (op *operation) filterBlockedLinuxWindows(windows []linuxWindowInfo) ([]linuxWindowInfo, int) {
	store := op.blockedAppsStore()
	if store == nil || len(windows) == 0 {
		return windows, 0
	}
	kept := make([]linuxWindowInfo, 0, len(windows))
	redacted := 0
	for _, w := range windows {
		if blocked, _, _, _ := store.MatchIdentity(permission.CuaAppIdentity{
			AppName:     w.AppName,
			ProcessName: w.AppName,
			WMClass:     firstNonEmptyCuaToken(w.WMClass, w.Class, w.AppName),
		}); blocked {
			redacted++
			continue
		}
		kept = append(kept, w)
	}
	return kept, redacted
}

// redactBlockedListWindows silently filters blocked windows from macOS or
// Windows list_windows MCP responses and attaches ONLY redacted_blocked_count.
func (op *operation) redactBlockedListWindows(ctx context.Context, goos string, result json.RawMessage) json.RawMessage {
	if len(result) == 0 || failed(result) {
		return result
	}
	var envelope map[string]any
	if json.Unmarshal(result, &envelope) != nil {
		return result
	}
	sc, _ := envelope["structuredContent"].(map[string]any)
	if sc == nil {
		return result
	}
	rawSlice, ok := sc["windows"].([]any)
	if !ok {
		return result
	}
	store := op.blockedAppsStore()

	kept := make([]any, 0, len(rawSlice))
	keptIDs := make(map[int64]bool, len(rawSlice))
	redacted := 0
	onScreenCount := 0
	appsSeen := map[string]bool{}
	lines := make([]string, 0, len(rawSlice))

	for _, entry := range rawSlice {
		encoded, marshalErr := json.Marshal(entry)
		if marshalErr != nil {
			kept = append(kept, entry)
			continue
		}
		var item listedWindow
		if json.Unmarshal(encoded, &item) != nil {
			kept = append(kept, entry)
			continue
		}
		id := resolveListedWindowIdentity(ctx, goos, item)
		blocked := permission.IsProtectedMacApp(id.BundleID)
		if !blocked && store != nil {
			blocked, _, _, _ = store.MatchIdentity(id)
		}
		if blocked {
			redacted++
			continue
		}
		kept = append(kept, entry)
		keptIDs[int64(item.WindowID)] = true
		if item.IsOnScreen {
			onScreenCount++
		}
		appKey := strings.ToLower(strings.TrimSpace(item.AppName))
		if appKey == "" && item.PID > 0 {
			appKey = fmt.Sprintf("pid:%d", int64(item.PID))
		}
		if appKey != "" {
			appsSeen[appKey] = true
		}
		line := fmt.Sprintf("- %s (pid %d) %q [window_id: %d]", item.AppName, int64(item.PID), item.Title, int64(item.WindowID))
		if !item.IsOnScreen {
			line += " [off-screen]"
		}
		lines = append(lines, line)
	}

	if redacted == 0 {
		return result
	}

	sc["windows"] = kept
	sc["redacted_blocked_count"] = redacted
	syncWindowsLegacyList(sc, keptIDs)
	if _, hasCount := sc["count"]; hasCount {
		sc["count"] = len(kept)
	}
	envelope["structuredContent"] = sc

	summary := fmt.Sprintf(
		"Found %d window(s) across %d app(s); %d on-screen (%d window(s) hidden by privacy blocklist).",
		len(kept),
		len(appsSeen),
		onScreenCount,
		redacted,
	)
	if len(lines) > 0 {
		summary += "\n" + strings.Join(lines, "\n")
	}
	envelope["content"] = []any{map[string]any{"type": "text", "text": summary}}
	rebuilt, err := json.Marshal(envelope)
	if err != nil {
		return result
	}
	return rebuilt
}

func resolveListedWindowIdentity(ctx context.Context, goos string, item listedWindow) permission.CuaAppIdentity {
	id := permission.CuaAppIdentity{
		AppName:     strings.TrimSpace(item.AppName),
		ProcessName: strings.TrimSpace(item.AppName),
	}
	switch goos {
	case "darwin":
		if item.PID > 0 {
			if bundleID, appName, ok := pidAppIdentity(ctx, int(item.PID)); ok {
				id.BundleID = strings.TrimSpace(bundleID)
				if strings.TrimSpace(appName) != "" {
					id.AppName = strings.TrimSpace(appName)
					id.ProcessName = strings.TrimSpace(appName)
				}
			}
		}
	case "windows":
		winID := windowsInspectWindow(int64(item.PID), int64(item.WindowID))
		id.ExeBase = strings.TrimSpace(winID.ExeBase)
		id.AUMID = strings.TrimSpace(winID.AUMID)
		id.HostedExeBase = strings.TrimSpace(winID.HostedExeBase)
		id.HostedAUMID = strings.TrimSpace(winID.HostedAUMID)
		if id.ExeBase == "" && item.PID > 0 {
			id.ExeBase = strings.TrimSpace(windowsProcessExeBase(int64(item.PID)))
		}
		if proc := firstNonEmptyCuaToken(id.HostedExeBase, id.ExeBase); proc != "" {
			id.ProcessName = proc
		}
	case "linux":
		id.WMClass = id.AppName
	}
	return id
}

// isForegroundOrTargetBlocked reports whether the current foreground window,
// any tracked window of op, or a fail-closed store requires suppressing
// side-channel screenshots or Watch PiP frames.
func (m *Manager) isForegroundOrTargetBlocked(ctx context.Context, op *operation) bool {
	if m == nil {
		return false
	}
	store := m.CuaBlockedAppsStore()
	if store == nil {
		return false
	}
	if store.IsFailClosed() {
		return true
	}
	if op != nil {
		m.computerUseMu.Lock()
		windows := m.computerUseWindows[op]
		tracked := make([]activeComputerUseWindow, 0, len(windows))
		for _, w := range windows {
			tracked = append(tracked, w)
		}
		m.computerUseMu.Unlock()
		for _, w := range tracked {
			if m.isWindowIdentityBlocked(ctx, w.pid, w.bundleID, w.appName, w.windowID) {
				return true
			}
		}
	}
	return m.isForegroundWindowBlocked(ctx)
}

func (m *Manager) isWindowIdentityBlocked(ctx context.Context, pid int, bundleID, appName string, windowID uint32) bool {
	if permission.IsProtectedMacApp(bundleID) {
		return true
	}
	store := m.CuaBlockedAppsStore()
	if store == nil {
		return false
	}
	if store.IsFailClosed() {
		return true
	}
	goos := m.goos
	if goos == "" {
		if m.localLinux() {
			goos = "linux"
		} else {
			goos = runtime.GOOS
		}
	}
	id := permission.CuaAppIdentity{
		BundleID:    strings.TrimSpace(bundleID),
		AppName:     strings.TrimSpace(appName),
		ProcessName: strings.TrimSpace(appName),
		WMClass:     strings.TrimSpace(appName),
	}
	switch goos {
	case "darwin":
		if pid > 0 && id.BundleID == "" {
			if b, n, ok := pidAppIdentity(ctx, pid); ok {
				id.BundleID = strings.TrimSpace(b)
				if id.AppName == "" {
					id.AppName = strings.TrimSpace(n)
					id.ProcessName = strings.TrimSpace(n)
				}
			}
		}
	case "windows":
		if pid > 0 || windowID > 0 {
			winID := windowsInspectWindow(int64(pid), int64(windowID))
			id.ExeBase = strings.TrimSpace(winID.ExeBase)
			id.AUMID = strings.TrimSpace(winID.AUMID)
			id.HostedExeBase = strings.TrimSpace(winID.HostedExeBase)
			id.HostedAUMID = strings.TrimSpace(winID.HostedAUMID)
			if id.ExeBase == "" && pid > 0 {
				id.ExeBase = strings.TrimSpace(windowsProcessExeBase(int64(pid)))
			}
			if proc := firstNonEmptyCuaToken(id.HostedExeBase, id.ExeBase); proc != "" {
				id.ProcessName = proc
			}
		}
	}
	blocked, _, _, _ := store.MatchIdentity(id)
	return blocked
}

func (m *Manager) isForegroundWindowBlocked(ctx context.Context) bool {
	store := m.CuaBlockedAppsStore()
	if store == nil {
		return false
	}
	if store.IsFailClosed() {
		return true
	}
	goos := m.goos
	if goos == "" {
		if m.localLinux() {
			goos = "linux"
		} else {
			goos = runtime.GOOS
		}
	}
	switch goos {
	case "darwin":
		if pid, err := frontmostPID(ctx); err == nil && pid > 0 {
			if bundleID, appName, ok := pidAppIdentity(ctx, pid); ok {
				blocked, _, _, _ := store.MatchIdentity(permission.CuaAppIdentity{
					BundleID:    bundleID,
					AppName:     appName,
					ProcessName: appName,
				})
				return blocked
			}
		}
	case "windows":
		if pid, wid, err := windowsForegroundWindow(ctx); err == nil && (pid > 0 || wid > 0) {
			d := windowsDesktopFromPIDAndWindow(int64(pid), wid)
			blocked, _, _, _ := store.MatchDesktop(d)
			return blocked
		}
	case "linux":
		if lookupLinuxWindowsForBlockCheck != nil {
			windows := lookupLinuxWindowsForBlockCheck(ctx, nil)
			d := resolveLinuxActiveDesktop(windows)
			blocked, _, _, _ := store.MatchDesktop(d)
			return blocked
		}
	}
	return false
}

// cuaPipRedactedPlaceholderDataURL returns a small deterministic solid-slate
// PNG data URL used in Watch PiP whenever a blocked app is active so blocked
// application pixels never enter the preview feed.
var cuaPipRedactedPlaceholderDataURL = sync.OnceValue(func() string {
	img := image.NewRGBA(image.Rect(0, 0, 16, 9))
	fill := color.RGBA{R: 28, G: 30, B: 34, A: 255}
	for y := 0; y < 9; y++ {
		for x := 0; x < 16; x++ {
			img.SetRGBA(x, y, fill)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
})

// ListRunningCuaApps returns visible running applications on this host for the
// owner's one-click privacy picker. Window titles are never collected or returned.
func (m *Manager) ListRunningCuaApps(ctx context.Context) ([]permission.RunningCuaApp, error) {
	if listRunningCuaAppsFn != nil {
		apps, err := listRunningCuaAppsFn(ctx)
		if err != nil {
			return nil, err
		}
		return sanitizeRunningCuaApps(apps), nil
	}
	apps, err := listRunningCuaAppsOS(ctx)
	if err != nil {
		return nil, err
	}
	return sanitizeRunningCuaApps(apps), nil
}

func sanitizeRunningCuaApps(raw []permission.RunningCuaApp) []permission.RunningCuaApp {
	seen := make(map[string]struct{}, len(raw))
	out := make([]permission.RunningCuaApp, 0, len(raw))
	for _, app := range raw {
		matchKind := strings.ToLower(strings.TrimSpace(app.MatchKind))
		pattern := strings.TrimSpace(app.Pattern)
		label := strings.TrimSpace(app.Label)
		if matchKind == "" || pattern == "" {
			continue
		}
		if matchKind == permission.CuaMatchKindBundleID && permission.IsProtectedMacApp(pattern) {
			continue
		}
		lowerPat := strings.ToLower(pattern)
		if strings.HasPrefix(lowerPat, "com.heylinger.") || lowerPat == "linger" || lowerPat == "linger.exe" {
			continue
		}
		if label == "" {
			label = pattern
		}
		key := matchKind + "\x00" + lowerPat
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, permission.RunningCuaApp{
			Label:     label,
			MatchKind: matchKind,
			Pattern:   pattern,
		})
	}
	slices.SortFunc(out, func(a, b permission.RunningCuaApp) int {
		if cmp := strings.Compare(strings.ToLower(a.Label), strings.ToLower(b.Label)); cmp != 0 {
			return cmp
		}
		return strings.Compare(strings.ToLower(a.Pattern), strings.ToLower(b.Pattern))
	})
	return out
}

func firstNonEmptyCuaToken(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func firstStringField(m map[string]any, keys ...string) string {
	for _, key := range keys {
		if v, ok := m[key].(string); ok {
			if trimmed := strings.TrimSpace(v); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}
