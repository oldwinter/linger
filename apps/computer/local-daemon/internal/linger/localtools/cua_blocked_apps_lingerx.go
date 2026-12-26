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
	"regexp"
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
	// Fast-path when no user blocklist rules are configured: skip cross-OS
	// foreground/path probes so unblocked calls (and human-takeover hooks)
	// never trigger extra OS lookups, while preserving the lightweight macOS
	// 4-app system-protected guard on explicit arguments and IDs.
	if store == nil || !store.HasRulesOrFailClosed() {
		if op.effectiveGOOS() == "darwin" {
			return op.checkProtectedMacArgsFast(ctx, tool, args)
		}
		return nil
	}
	switch op.effectiveGOOS() {
	case "windows":
		if tool == "get_desktop_state" || tool == "screenshot" {
			if blockErr := op.checkWindowsWholeScreenCaptureBlocked(ctx); blockErr != nil {
				return blockErr
			}
		}
	case "linux":
		if tool == "get_desktop_state" || tool == "screenshot" {
			if blockErr := op.checkLinuxWholeScreenBlockedOS(ctx); blockErr != nil {
				return blockErr
			}
		}
	}
	target := op.resolveCrossOSAppTarget(ctx, tool, args)
	return op.blockedTargetError(target)
}

// protectedMacAppNameAliases maps normalized macOS protected system app names
// strictly to the 4-entry permission.ProtectedMacAppBundleIDs baseline so
// zero-rule fast checks block app-targeting references without OS lookups.
// Localized CJK aliases use ASCII Unicode escapes to respect the English-only
// source policy while matching real localized macOS app names at runtime.
var protectedMacAppNameAliases = map[string]struct {
	bundleID string
	label    string
}{
	"system settings":                      {bundleID: "com.apple.systempreferences", label: "System Settings"},
	"systemsettings":                       {bundleID: "com.apple.systempreferences", label: "System Settings"},
	"system preferences":                   {bundleID: "com.apple.systempreferences", label: "System Preferences"},
	"systempreferences":                    {bundleID: "com.apple.systempreferences", label: "System Preferences"},
	"\u7cfb\u7edf\u8bbe\u7f6e":             {bundleID: "com.apple.systempreferences", label: "System Settings"},
	"\u7cfb\u7edf\u504f\u597d\u8bbe\u7f6e": {bundleID: "com.apple.systempreferences", label: "System Preferences"},
	"\u7cfb\u7d71\u8a2d\u5b9a":             {bundleID: "com.apple.systempreferences", label: "System Settings"},
	"\u7cfb\u7d71\u504f\u597d\u8a2d\u5b9a": {bundleID: "com.apple.systempreferences", label: "System Preferences"},
	"keychain access":                      {bundleID: "com.apple.keychainaccess", label: "Keychain Access"},
	"keychainaccess":                       {bundleID: "com.apple.keychainaccess", label: "Keychain Access"},
	"\u94a5\u5319\u4e32\u8bbf\u95ee":       {bundleID: "com.apple.keychainaccess", label: "Keychain Access"},
	"\u9470\u5319\u5708\u5b58\u53d6":       {bundleID: "com.apple.keychainaccess", label: "Keychain Access"},
	"security agent":                       {bundleID: "com.apple.SecurityAgent", label: "SecurityAgent"},
	"securityagent":                        {bundleID: "com.apple.SecurityAgent", label: "SecurityAgent"},
	"notification center":                  {bundleID: "com.apple.UserNotificationCenter", label: "Notification Center"},
	"user notification center":             {bundleID: "com.apple.UserNotificationCenter", label: "Notification Center"},
	"usernotificationcenter":               {bundleID: "com.apple.UserNotificationCenter", label: "Notification Center"},
	"\u901a\u77e5\u4e2d\u5fc3":             {bundleID: "com.apple.UserNotificationCenter", label: "Notification Center"},
}

func isProtectedMacAppLaunchOrControlTool(tool string) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "launch_app", "open_application", "activate_app", "quit_app", "close_app":
		return true
	default:
		return false
	}
}

func isProtectedMacWindowFocusTool(tool string) bool {
	switch strings.ToLower(strings.TrimSpace(tool)) {
	case "focus_window", "bring_to_front":
		return true
	default:
		return false
	}
}

func matchProtectedMacAppRef(raw string) (bundleID, label string, matched bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", false
	}
	if permission.IsProtectedMacApp(trimmed) {
		return trimmed, trimmed, true
	}
	norm := strings.ToLower(trimmed)
	if strings.ContainsAny(norm, `/\`) {
		norm = strings.ToLower(windowsPathBase(trimmed))
	}
	norm = strings.TrimSuffix(norm, ".app")
	norm = strings.TrimSpace(norm)
	if hit, ok := protectedMacAppNameAliases[norm]; ok {
		return hit.bundleID, hit.label, true
	}
	return "", "", false
}

var protectedMacScriptAppLiteral = regexp.MustCompile(`(?i)(?:getApp|Application)\s*\(\s*["']([^"']+)["']\s*\)|tell\s+(?:application|process)\s+["']([^"']+)["']`)

func (op *operation) checkProtectedMacArgsFast(ctx context.Context, tool string, args json.RawMessage) error {
	if len(args) == 0 {
		return nil
	}
	var payload map[string]any
	_ = json.Unmarshal(args, &payload)
	if payload == nil {
		return nil
	}
	checkPID := func(pid int) (resolvedAllowed bool, err error) {
		if pid <= 0 {
			return false, nil
		}
		bundleID, appName, ok := pidAppIdentity(ctx, pid)
		if !ok {
			return false, nil
		}
		if permission.IsProtectedMacApp(bundleID) {
			return false, op.blockedTargetError(&permission.Desktop{
				BundleID: strings.TrimSpace(bundleID),
				App:      firstNonEmptyCuaToken(appName, bundleID),
			})
		}
		if pBundle, pLabel, matched := matchProtectedMacAppRef(appName); matched {
			return false, op.blockedTargetError(&permission.Desktop{BundleID: pBundle, App: pLabel})
		}
		return true, nil
	}
	checkWindowID := func(wid int) (resolvedAllowed bool, err error) {
		if wid <= 0 {
			return false, nil
		}
		if ownerPID, found, ownerErr := windowOwnerPID(ctx, wid); ownerErr == nil && found && ownerPID > 0 {
			return checkPID(ownerPID)
		}
		return false, nil
	}
	checkStringFields := func(m map[string]any, keys ...string) error {
		for _, key := range keys {
			if raw, ok := m[key].(string); ok {
				if bundleID, label, matched := matchProtectedMacAppRef(raw); matched {
					return op.blockedTargetError(&permission.Desktop{BundleID: bundleID, App: label})
				}
			}
		}
		return nil
	}
	checkMap := func(actionTool string, m map[string]any) error {
		if m == nil {
			return nil
		}
		if err := checkStringFields(m, "bundle_id", "bundleId"); err != nil {
			return err
		}
		// Independently validate EVERY explicit pid, window_id, and
		// element_token present so an allowed pid can never mask a protected
		// window_id or element_token — while still avoiding OS probes when none
		// of those identity fields are present.
		resolvedAllowedTarget := false
		for _, pid := range positiveIntFields(m, "pid") {
			allowed, err := checkPID(pid)
			if err != nil {
				return err
			}
			if allowed {
				resolvedAllowedTarget = true
			}
		}
		for _, wid := range positiveIntFields(m, "window_id", "windowId") {
			allowed, err := checkWindowID(wid)
			if err != nil {
				return err
			}
			if allowed {
				resolvedAllowedTarget = true
			}
		}
		if token, _ := m["element_token"].(string); strings.TrimSpace(token) != "" {
			if key, ok := op.reads.window(token); ok {
				if key.pid > 0 {
					allowed, err := checkPID(int(key.pid))
					if err != nil {
						return err
					}
					if allowed {
						resolvedAllowedTarget = true
					}
				}
				if key.window > 0 {
					allowed, err := checkWindowID(int(key.window))
					if err != nil {
						return err
					}
					if allowed {
						resolvedAllowedTarget = true
					}
				}
			}
		}
		// Never short-circuit app-targeting selectors when an allowed pid is
		// also supplied: mixed payloads like launch_app({pid: safari, name:
		// "System Settings"}) or run_script({args: {pid: safari, app:
		// "Keychain Access"}}) must still be hard-denied, while element-action
		// labels (click/type_text/scroll) and allowed-app window titles remain
		// unblocked.
		switch {
		case isProtectedMacAppLaunchOrControlTool(actionTool):
			return checkStringFields(m, "name", "app", "app_name", "application", "path", "launch_path")
		case isProtectedMacWindowFocusTool(actionTool):
			if err := checkStringFields(m, "name", "app", "app_name", "application", "path", "launch_path"); err != nil {
				return err
			}
			if !resolvedAllowedTarget {
				return checkStringFields(m, "title")
			}
		case strings.EqualFold(strings.TrimSpace(actionTool), "run_script"):
			return checkStringFields(m, "app", "app_name", "application")
		}
		return nil
	}
	if err := checkMap(tool, payload); err != nil {
		return err
	}
	if nested, ok := payload["args"].(map[string]any); ok {
		if err := checkMap(tool, nested); err != nil {
			return err
		}
	}
	if readStep, ok := payload["read"].(map[string]any); ok {
		if err := checkMap("get_window_state", readStep); err != nil {
			return err
		}
	}
	if actions, ok := payload["actions"].([]any); ok {
		for _, item := range actions {
			step, _ := item.(map[string]any)
			stepTool := firstStringField(step, "tool", "action", "type")
			if err := checkMap(stepTool, step); err != nil {
				return err
			}
		}
	}
	if tool == "run_script" {
		scriptBody := loadScriptBodyForBlockCheck(payload)
		for _, match := range protectedMacScriptAppLiteral.FindAllStringSubmatch(scriptBody, -1) {
			ref := firstNonEmptyCuaToken(match[1], match[2])
			if bundleID, label, matched := matchProtectedMacAppRef(ref); matched {
				return op.blockedTargetError(&permission.Desktop{BundleID: bundleID, App: label})
			}
		}
	}
	return nil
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
		store := op.blockedAppsStore()
		if store == nil || !store.HasRulesOrFailClosed() {
			return &permission.Desktop{SkipPerAppGate: true}
		}
		return op.resolveWindowsAppTarget(ctx, tool, args)
	case "linux":
		store := op.blockedAppsStore()
		if store == nil || !store.HasRulesOrFailClosed() {
			return &permission.Desktop{SkipPerAppGate: true}
		}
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
	for _, key := range []string{"path", "launch_path"} {
		rawPath := firstStringField(step, key)
		if rawPath == "" {
			continue
		}
		base := windowsPathBase(rawPath)
		cand := &permission.Desktop{SkipPerAppGate: true}
		if base != "" {
			cand.ExeBase = base
			cand.ProcessName = base
			cand.App = base
		}
		if strings.Contains(rawPath, "!") {
			cand.AUMID = rawPath
		}
		// Immediately surface any blocked path/launch_path so pairing an
		// allowed path with a blocked launch_path (or vice versa) never bypasses.
		if op.isBlockedDesktopTarget(cand) {
			return cand
		}
		if base != "" {
			if d.ExeBase == "" {
				d.ExeBase = base
			} else if !strings.EqualFold(d.ExeBase, base) && d.HostedExeBase == "" {
				d.HostedExeBase = base
			}
			if d.ProcessName == "" {
				d.ProcessName = base
			}
			if d.App == "" {
				d.App = base
			}
		}
		if strings.Contains(rawPath, "!") {
			if d.AUMID == "" {
				d.AUMID = rawPath
			} else if !strings.EqualFold(d.AUMID, rawPath) && d.HostedAUMID == "" {
				d.HostedAUMID = rawPath
			}
		}
	}
	if d.App == "" && d.ProcessName == "" && d.ExeBase == "" && d.AUMID == "" && d.HostedExeBase == "" && d.HostedAUMID == "" && d.BundleID == "" {
		return op.resolveWindowsForegroundTarget(ctx)
	}
	return d
}

func windowsPathBase(raw string) string {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, `\`, "/")
	normalized = strings.TrimRight(normalized, "/")
	if normalized == "" {
		return ""
	}
	if idx := strings.LastIndex(normalized, "/"); idx >= 0 {
		return strings.TrimSpace(normalized[idx+1:])
	}
	return normalized
}

func windowsWindowIdentityToCuaApp(w windowsWindowIdentity) permission.CuaAppIdentity {
	proc := firstNonEmptyCuaToken(w.HostedExeBase, w.ExeBase)
	return permission.CuaAppIdentity{
		AppName:       proc,
		ProcessName:   proc,
		ExeBase:       strings.TrimSpace(w.ExeBase),
		AUMID:         strings.TrimSpace(w.AUMID),
		HostedExeBase: strings.TrimSpace(w.HostedExeBase),
		HostedAUMID:   strings.TrimSpace(w.HostedAUMID),
	}
}

// checkWindowsWholeScreenCaptureBlocked refuses whole-screen Windows captures
// whenever the store is fail-closed, the foreground window is blocked, ANY
// visible non-minimized window matches a blocked app, or enumeration fails.
func (op *operation) checkWindowsWholeScreenCaptureBlocked(ctx context.Context) error {
	if op == nil {
		return nil
	}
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
	if fg := op.resolveWindowsForegroundTarget(ctx); fg != nil {
		if err := op.blockedTargetError(fg); err != nil {
			return err
		}
	}
	windows, err := windowsEnumerateVisibleWindows()
	if err != nil {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage("", true),
			errNotSent,
		)
	}
	for _, w := range windows {
		if w.Minimized || (!w.Visible && !w.Exists) {
			continue
		}
		if blocked, label, failClosed, _ := store.MatchIdentity(windowsWindowIdentityToCuaApp(w)); blocked {
			return codedErrorf(
				permission.CodeCuaAppBlockedByUser,
				"%s: %w",
				permission.FormatCuaAppBlockedMessage(label, failClosed),
				errNotSent,
			)
		}
	}
	return nil
}

// recheckWindowsPostCaptureBlocked closes the Windows TOCTOU capture gap by
// re-verifying blocked-app state after a driver screenshot returns and before
// bytes are handed back to the caller.
func (op *operation) recheckWindowsPostCaptureBlocked(ctx context.Context, tool string, arguments map[string]any) error {
	if op == nil {
		return nil
	}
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
	if tool == "get_desktop_state" || tool == "screenshot" || arguments == nil || arguments["window_id"] == nil {
		return op.checkWindowsWholeScreenCaptureBlocked(ctx)
	}
	return op.blockedTargetError(op.resolveWindowsStepTarget(ctx, arguments))
}

func resultContainsImage(result json.RawMessage) bool {
	if len(result) == 0 || !bytes.Contains(result, []byte(`"image"`)) {
		return false
	}
	var envelope struct {
		Content []struct {
			Type string `json:"type"`
			Data string `json:"data"`
		} `json:"content"`
	}
	if json.Unmarshal(result, &envelope) != nil {
		return false
	}
	for _, item := range envelope.Content {
		if item.Type == "image" && strings.TrimSpace(item.Data) != "" {
			return true
		}
	}
	return false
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

func (op *operation) queryLinuxVisibleWindowsForBlockCheck(ctx context.Context) ([]linuxWindowInfo, error) {
	if lookupLinuxWindowsForBlockCheck != nil {
		return lookupLinuxWindowsForBlockCheck(ctx, op), nil
	}
	return lookupLinuxWindowsForBlockCheckOS(ctx)
}

func (op *operation) checkLinuxWholeScreenBlockedWindows(windows []linuxWindowInfo) error {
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
	for _, w := range windows {
		if !w.IsOnScreen && !w.Active {
			continue
		}
		if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
			return blockErr
		}
	}
	return nil
}

func (op *operation) checkLinuxWholeScreenBlockedOS(ctx context.Context) error {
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
	windows, err := op.queryLinuxVisibleWindowsForBlockCheck(ctx)
	if err != nil {
		return codedErrorf(
			permission.CodeCuaAppBlockedByUser,
			"%s: %w",
			permission.FormatCuaAppBlockedMessage("", true),
			errNotSent,
		)
	}
	return op.checkLinuxWholeScreenBlockedWindows(windows)
}

func (op *operation) checkLinuxWholeScreenBlocked(lease *localLinuxLease) error {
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
	if lease == nil {
		return op.checkLinuxWholeScreenBlockedOS(context.Background())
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
	return op.checkLinuxWholeScreenBlockedWindows(windows)
}

func pointInLinuxBounds(b *linuxWindowBounds, x, y int) bool {
	if b == nil || b.Width <= 0 || b.Height <= 0 {
		return false
	}
	return x >= b.X && x < b.X+b.Width && y >= b.Y && y < b.Y+b.Height
}

func linuxWindowHigherInStack(a, b linuxWindowInfo) bool {
	if a.Active != b.Active {
		return a.Active
	}
	if a.ZIndex != b.ZIndex {
		return a.ZIndex > b.ZIndex
	}
	return a.WindowID > b.WindowID
}

func (op *operation) checkLinuxCoordinatePointBlocked(windows []linuxWindowInfo, x, y int) error {
	var top *linuxWindowInfo
	anyBounds := false
	for i := range windows {
		w := windows[i]
		if !w.IsOnScreen && !w.Active {
			continue
		}
		if w.Bounds != nil && w.Bounds.Width > 0 && w.Bounds.Height > 0 {
			anyBounds = true
			if pointInLinuxBounds(w.Bounds, x, y) {
				if top == nil || linuxWindowHigherInStack(w, *top) {
					cp := w
					top = &cp
				}
			}
			continue
		}
		// If a visible blocked window has unknown geometry, fail closed rather
		// than risking sending pointer coordinates into it.
		if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
			return blockErr
		}
	}
	if top != nil {
		return op.blockedTargetError(linuxDesktopFromWindow(*top))
	}
	if !anyBounds {
		return op.checkLinuxWholeScreenBlockedWindows(windows)
	}
	return nil
}

func (op *operation) checkLinuxCoordinateActionBlocked(lease *localLinuxLease, action desktopAction) error {
	if !action.hasCoords {
		return nil
	}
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
	if err := op.checkLinuxCoordinatePointBlocked(windows, action.x, action.y); err != nil {
		return err
	}
	if action.hasToCoords {
		if err := op.checkLinuxCoordinatePointBlocked(windows, action.toX, action.toY); err != nil {
			return err
		}
		midX := (action.x + action.toX) / 2
		midY := (action.y + action.toY) / 2
		if err := op.checkLinuxCoordinatePointBlocked(windows, midX, midY); err != nil {
			return err
		}
	}
	return nil
}

func matchLinuxWindowsByTitle(windows []linuxWindowInfo, rawTitle string) []linuxWindowInfo {
	want := strings.TrimSpace(rawTitle)
	if want == "" {
		return nil
	}
	wantLower := strings.ToLower(want)
	var exact, foldExact, substr []linuxWindowInfo
	for _, w := range windows {
		t := strings.TrimSpace(w.Title)
		switch {
		case t == want:
			exact = append(exact, w)
		case strings.EqualFold(t, want):
			foldExact = append(foldExact, w)
		case strings.Contains(strings.ToLower(t), wantLower):
			substr = append(substr, w)
		}
	}
	switch {
	case len(exact) > 0:
		return exact
	case len(foldExact) > 0:
		return foldExact
	default:
		return substr
	}
}

func (op *operation) resolveLinuxAppTarget(ctx context.Context, tool string, args json.RawMessage) *permission.Desktop {
	var payload map[string]any
	_ = json.Unmarshal(args, &payload)

	windows, _ := op.queryLinuxVisibleWindowsForBlockCheck(ctx)

	switch tool {
	case "run_actions":
		if payload != nil {
			if actions, ok := payload["actions"].([]any); ok {
				var first *permission.Desktop
				for _, item := range actions {
					step, _ := item.(map[string]any)
					t := op.resolveLinuxStepTarget(step, windows)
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
			t := op.resolveLinuxStepTarget(scriptArgs, windows)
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
		for _, w := range windows {
			if !w.IsOnScreen && !w.Active {
				continue
			}
			d := linuxDesktopFromWindow(w)
			if op.isBlockedDesktopTarget(d) {
				return d
			}
		}
		return resolveLinuxActiveDesktop(windows)
	default:
		return op.resolveLinuxStepTarget(payload, windows)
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

func (op *operation) resolveLinuxStepTarget(step map[string]any, windows []linuxWindowInfo) *permission.Desktop {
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
				d := linuxDesktopFromWindow(w)
				if op.isBlockedDesktopTarget(d) {
					return d
				}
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
	if title := firstStringField(step, "title"); title != "" {
		matches := matchLinuxWindowsByTitle(windows, title)
		var first *permission.Desktop
		for _, w := range matches {
			d := linuxDesktopFromWindow(w)
			if first == nil {
				first = d
			}
			if op.isBlockedDesktopTarget(d) {
				return d
			}
		}
		if first != nil {
			return first
		}
	}
	if xVals := positiveIntFields(step, "x"); len(xVals) > 0 {
		if yVals := positiveIntFields(step, "y"); len(yVals) > 0 {
			var top *linuxWindowInfo
			for i := range windows {
				w := windows[i]
				if (!w.IsOnScreen && !w.Active) || w.Bounds == nil {
					continue
				}
				if pointInLinuxBounds(w.Bounds, xVals[0], yVals[0]) {
					if top == nil || linuxWindowHigherInStack(w, *top) {
						cp := w
						top = &cp
					}
				}
			}
			if top != nil {
				return linuxDesktopFromWindow(*top)
			}
		}
	}
	return resolveLinuxActiveDesktop(windows)
}

func (op *operation) checkLinuxLeaseTargetBlocked(lease *localLinuxLease, targetPID int, targetWindowID int64, targetApp, targetTitle string) error {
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
	if strings.TrimSpace(targetTitle) != "" {
		candidates := filterLinuxWindows(windows, targetPID, targetApp)
		for _, w := range matchLinuxWindowsByTitle(candidates, targetTitle) {
			if blockErr := op.blockedTargetError(linuxDesktopFromWindow(w)); blockErr != nil {
				return blockErr
			}
		}
	}
	if targetWindowID == 0 && targetPID == 0 && targetApp == "" && strings.TrimSpace(targetTitle) == "" {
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
	redactedPIDs := make(map[int64]bool)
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
			if item.PID > 0 {
				redactedPIDs[int64(item.PID)] = true
			}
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
	if len(kept) == 0 {
		if pidFloat, ok := asFloat64(sc["pid"]); ok && redactedPIDs[int64(pidFloat)] {
			delete(sc, "pid")
		}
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
	if store == nil || !store.HasRulesOrFailClosed() {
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
			if blocked, _, _, _ := store.MatchDesktop(d); blocked {
				return true
			}
		}
		windows, err := windowsEnumerateVisibleWindows()
		if err != nil {
			return true
		}
		for _, w := range windows {
			if w.Minimized || (!w.Visible && !w.Exists) {
				continue
			}
			if blocked, _, _, _ := store.MatchIdentity(windowsWindowIdentityToCuaApp(w)); blocked {
				return true
			}
		}
	case "linux":
		var windows []linuxWindowInfo
		var err error
		if lookupLinuxWindowsForBlockCheck != nil {
			windows = lookupLinuxWindowsForBlockCheck(ctx, nil)
		} else {
			windows, err = lookupLinuxWindowsForBlockCheckOS(ctx)
			if err != nil {
				return true
			}
		}
		for _, w := range windows {
			if !w.IsOnScreen && !w.Active {
				continue
			}
			if blocked, _, _, _ := store.MatchDesktop(linuxDesktopFromWindow(w)); blocked {
				return true
			}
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
