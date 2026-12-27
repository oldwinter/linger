//go:build !windows

package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const runningAppsQueryTimeout = 3 * time.Second

var (
	runRunningAppsCmd   = runBoundedCommandOutput
	lookPathRunningApps = exec.LookPath
	runningAppsGetenv   = os.Getenv
)

func listRunningCuaAppsOS(ctx context.Context) ([]permission.RunningCuaApp, error) {
	switch runtime.GOOS {
	case "darwin":
		return listRunningDarwinApps(ctx)
	case "linux":
		return listRunningLinuxApps(ctx)
	default:
		return nil, fmt.Errorf("listing running apps is unsupported on %s", runtime.GOOS)
	}
}

func listRunningDarwinApps(ctx context.Context) ([]permission.RunningCuaApp, error) {
	queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
	defer cancel()
	// Query only regular GUI running applications from NSWorkspace; window
	// titles are never inspected or returned.
	script := `ObjC.import('AppKit'); const apps = $.NSWorkspace.sharedWorkspace.runningApplications; const out = []; const n = apps.count; for (let i = 0; i < n; i++) { const a = apps.objectAtIndex(i); if (Number(a.activationPolicy) !== 0) continue; const bid = a.bundleIdentifier ? ObjC.unwrap(a.bundleIdentifier) : ''; const name = a.localizedName ? ObjC.unwrap(a.localizedName) : ''; if (!bid && !name) continue; out.push({ label: name || bid, match_kind: bid ? 'bundle_id' : 'process_name', pattern: bid || name }); } JSON.stringify(out);`
	out, err := runRunningAppsCmd(queryCtx, 256*1024, "/usr/bin/osascript", "-l", "JavaScript", "-e", script)
	if err != nil {
		return nil, fmt.Errorf("failed to query running macOS applications: %w", err)
	}
	var apps []permission.RunningCuaApp
	if err := json.Unmarshal(bytes.TrimSpace(out), &apps); err != nil {
		return nil, fmt.Errorf("failed to parse running macOS applications: %w", err)
	}
	return apps, nil
}

func listRunningLinuxApps(ctx context.Context) ([]permission.RunningCuaApp, error) {
	if strings.TrimSpace(runningAppsGetenv("DISPLAY")) == "" {
		return nil, errors.New("desktop display is unavailable (DISPLAY is not set)")
	}
	var wmctrlErr error
	if wmctrlPath, err := lookPathRunningApps("wmctrl"); err == nil {
		queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
		// `wmctrl -lx` columns: <window_id> <desktop> <wm_class> <host> <title...>
		// Only extract column 3 (<wm_class>); discard column 5+ (<title>) strictly.
		out, runErr := runRunningAppsCmd(queryCtx, 256*1024, wmctrlPath, "-lx")
		cancel()
		if runErr == nil {
			return parseWmctrlRunningApps(out), nil
		}
		wmctrlErr = runErr
	} else {
		wmctrlErr = err
	}

	// Fallback to xprop (_NET_CLIENT_LIST + WM_CLASS only; never WM_NAME/_NET_WM_NAME).
	xpropPath, xpropLookErr := lookPathRunningApps("xprop")
	if xpropLookErr != nil {
		return nil, fmt.Errorf("unable to list running Linux applications (wmctrl: %w; xprop: %w)", wmctrlErr, xpropLookErr)
	}
	apps, xpropErr := listRunningLinuxAppsViaXprop(ctx, xpropPath)
	if xpropErr != nil {
		return nil, fmt.Errorf("unable to list running Linux applications (wmctrl: %w; xprop: %w)", wmctrlErr, xpropErr)
	}
	return apps, nil
}

func parseWmctrlRunningApps(out []byte) []permission.RunningCuaApp {
	var apps []permission.RunningCuaApp
	for line := range strings.SplitSeq(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		rawClass := strings.TrimSpace(fields[2])
		if rawClass == "" || rawClass == "N/A" {
			continue
		}
		label := rawClass
		if idx := strings.LastIndex(rawClass, "."); idx >= 0 && idx+1 < len(rawClass) {
			label = rawClass[idx+1:]
		}
		apps = append(apps, permission.RunningCuaApp{
			Label:     label,
			MatchKind: permission.CuaMatchKindWMClass,
			Pattern:   rawClass,
		})
	}
	return apps
}

func listRunningLinuxAppsViaXprop(ctx context.Context, xpropPath string) ([]permission.RunningCuaApp, error) {
	queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
	defer cancel()
	rootOut, err := runRunningAppsCmd(queryCtx, 256*1024, xpropPath, "-root", "_NET_CLIENT_LIST")
	if err != nil {
		return nil, err
	}
	wids := parseXpropWindowIDList(string(rootOut))
	apps := make([]permission.RunningCuaApp, 0, len(wids))
	for _, wid := range wids {
		winOut, winErr := runRunningAppsCmd(queryCtx, 32*1024, xpropPath, "-id", fmt.Sprintf("0x%x", wid), "WM_CLASS")
		if winErr != nil {
			continue
		}
		resName, resClass := parseXpropWMClass(string(winOut))
		rawClass := formatLinuxWMClass(resName, resClass)
		if rawClass == "" {
			continue
		}
		label := resClass
		if label == "" {
			label = resName
		}
		apps = append(apps, permission.RunningCuaApp{
			Label:     label,
			MatchKind: permission.CuaMatchKindWMClass,
			Pattern:   rawClass,
		})
	}
	return apps, nil
}

func parseXpropWindowIDList(raw string) []int64 {
	_, after, ok := strings.Cut(raw, "#")
	if !ok {
		return nil
	}
	var ids []int64
	for tok := range strings.SplitSeq(after, ",") {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			continue
		}
		id, err := strconv.ParseInt(tok, 0, 64)
		if err == nil && id > 0 {
			ids = append(ids, id)
		}
	}
	return ids
}

func parseXpropWMClass(raw string) (resName, resClass string) {
	_, after, ok := strings.Cut(raw, "=")
	if !ok {
		return "", ""
	}
	var quoted []string
	for part := range strings.SplitSeq(after, ",") {
		trimmed := strings.TrimSpace(part)
		trimmed = strings.Trim(trimmed, `"`)
		if trimmed != "" {
			quoted = append(quoted, trimmed)
		}
	}
	switch len(quoted) {
	case 0:
		return "", ""
	case 1:
		return quoted[0], quoted[0]
	default:
		return quoted[0], quoted[1]
	}
}

func formatLinuxWMClass(resName, resClass string) string {
	resName = strings.TrimSpace(resName)
	resClass = strings.TrimSpace(resClass)
	if resName != "" && resClass != "" {
		return resName + "." + resClass
	}
	if resClass != "" {
		return resClass
	}
	return resName
}

// lookupLinuxWindowsForBlockCheckOS enumerates visible Linux X11 windows in
// production (without window titles) so foreground/whole-screen privacy checks
// work outside an active localLinuxLease (e.g., progress screenshots, PiP, and
// Reviewer pre-flight checks).
func lookupLinuxWindowsForBlockCheckOS(ctx context.Context) ([]linuxWindowInfo, error) {
	if runtime.GOOS != "linux" {
		return nil, nil
	}
	if strings.TrimSpace(runningAppsGetenv("DISPLAY")) == "" {
		return nil, errors.New("desktop display is unavailable (DISPLAY is not set)")
	}
	queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
	defer cancel()

	activeWID := queryLinuxActiveWindowIDOS(queryCtx)

	if wmctrlPath, err := lookPathRunningApps("wmctrl"); err == nil {
		// `wmctrl -lpGx` columns:
		// 0:<wid> 1:<desktop> 2:<pid> 3:<x> 4:<y> 5:<w> 6:<h> 7:<wm_class> 8:<host> 9+:<title>
		// Window title columns (9+) are intentionally discarded.
		out, runErr := runRunningAppsCmd(queryCtx, 256*1024, wmctrlPath, "-lpGx")
		if runErr == nil {
			activeDesktop, hasActiveDesktop := queryLinuxActiveDesktopWmctrl(queryCtx, wmctrlPath)
			windows := parseWmctrlVisibleWindows(out, activeWID, activeDesktop, hasActiveDesktop)
			markHiddenLinuxWindowsViaXprop(queryCtx, windows)
			return windows, nil
		}
	}

	xpropPath, err := lookPathRunningApps("xprop")
	if err != nil {
		return nil, fmt.Errorf("unable to enumerate X11 windows for blocked-app check: %w", err)
	}
	rootOut, err := runRunningAppsCmd(queryCtx, 256*1024, xpropPath, "-root", "_NET_CLIENT_LIST")
	if err != nil {
		return nil, err
	}
	activeDesktop, hasActiveDesktop := queryLinuxActiveDesktopXprop(queryCtx, xpropPath)
	wids := parseXpropWindowIDList(string(rootOut))
	windows := make([]linuxWindowInfo, 0, len(wids))
	for idx, wid := range wids {
		winOut, winErr := runRunningAppsCmd(queryCtx, 32*1024, xpropPath, "-id", fmt.Sprintf("0x%x", wid), "WM_CLASS", "_NET_WM_PID", "_NET_WM_STATE", "_NET_WM_DESKTOP")
		if winErr != nil {
			continue
		}
		var resName, resClass string
		var pid int
		var winDesktop int64
		hasWinDesktop := false
		hidden := false
		for line := range strings.SplitSeq(string(winOut), "\n") {
			switch {
			case strings.HasPrefix(line, "WM_CLASS"):
				resName, resClass = parseXpropWMClass(line)
			case strings.HasPrefix(line, "_NET_WM_PID"):
				if _, after, ok := strings.Cut(line, "="); ok {
					pid, _ = strconv.Atoi(strings.TrimSpace(after))
				}
			case strings.HasPrefix(line, "_NET_WM_STATE"):
				if strings.Contains(line, "_NET_WM_STATE_HIDDEN") {
					hidden = true
				}
			case strings.HasPrefix(line, "_NET_WM_DESKTOP"):
				if d, ok := parseXpropCardinal(line); ok {
					winDesktop = d
					hasWinDesktop = true
				}
			}
		}
		wmClass := formatLinuxWMClass(resName, resClass)
		if wmClass == "" && pid == 0 {
			continue
		}
		appName := resClass
		if appName == "" {
			appName = resName
		}
		isActive := activeWID > 0 && wid == activeWID
		onCurrentDesktop := true
		if hasActiveDesktop && hasWinDesktop && winDesktop != -1 && winDesktop != 0xffffffff && winDesktop != activeDesktop {
			onCurrentDesktop = false
		}
		windows = append(windows, linuxWindowInfo{
			WindowID:   wid,
			PID:        pid,
			AppName:    appName,
			Class:      appName,
			WMClass:    wmClass,
			IsOnScreen: !hidden && (onCurrentDesktop || isActive),
			Active:     isActive,
			ZIndex:     idx + 1,
		})
	}
	return windows, nil
}

func queryLinuxActiveDesktopXprop(ctx context.Context, xpropPath string) (int64, bool) {
	out, err := runRunningAppsCmd(ctx, 16*1024, xpropPath, "-root", "_NET_CURRENT_DESKTOP")
	if err != nil {
		return 0, false
	}
	return parseXpropCardinal(string(out))
}

func parseXpropCardinal(raw string) (int64, bool) {
	_, after, ok := strings.Cut(raw, "=")
	if !ok {
		return 0, false
	}
	fields := strings.Fields(strings.TrimSpace(after))
	if len(fields) == 0 {
		return 0, false
	}
	v, err := strconv.ParseInt(fields[0], 0, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func queryLinuxActiveWindowIDOS(ctx context.Context) int64 {
	if xpropPath, err := lookPathRunningApps("xprop"); err == nil {
		if out, runErr := runRunningAppsCmd(ctx, 16*1024, xpropPath, "-root", "_NET_ACTIVE_WINDOW"); runErr == nil {
			ids := parseXpropWindowIDList(string(out))
			if len(ids) > 0 {
				return ids[0]
			}
		}
	}
	if xdotoolPath, err := lookPathRunningApps("xdotool"); err == nil {
		if out, runErr := runRunningAppsCmd(ctx, 16*1024, xdotoolPath, "getactivewindow"); runErr == nil {
			if id, parseErr := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64); parseErr == nil && id > 0 {
				return id
			}
		}
	}
	return 0
}

func queryLinuxActiveDesktopWmctrl(ctx context.Context, wmctrlPath string) (int, bool) {
	out, err := runRunningAppsCmd(ctx, 32*1024, wmctrlPath, "-d")
	if err != nil {
		return 0, false
	}
	for line := range strings.SplitSeq(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[1] != "*" {
			continue
		}
		desk, parseErr := strconv.Atoi(fields[0])
		if parseErr == nil {
			return desk, true
		}
	}
	return 0, false
}

func markHiddenLinuxWindowsViaXprop(ctx context.Context, windows []linuxWindowInfo) {
	if len(windows) == 0 {
		return
	}
	xpropPath, err := lookPathRunningApps("xprop")
	if err != nil {
		return
	}
	for i := range windows {
		if !windows[i].IsOnScreen || windows[i].Active || windows[i].WindowID <= 0 {
			continue
		}
		out, runErr := runRunningAppsCmd(ctx, 16*1024, xpropPath, "-id", fmt.Sprintf("0x%x", windows[i].WindowID), "_NET_WM_STATE")
		if runErr != nil {
			continue
		}
		if strings.Contains(string(out), "_NET_WM_STATE_HIDDEN") {
			windows[i].IsOnScreen = false
		}
	}
}

func parseWmctrlVisibleWindows(out []byte, activeWID int64, activeDesktop int, hasActiveDesktop bool) []linuxWindowInfo {
	var windows []linuxWindowInfo
	idx := 0
	for line := range strings.SplitSeq(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 8 {
			continue
		}
		wid, err := strconv.ParseInt(fields[0], 0, 64)
		if err != nil || wid <= 0 {
			continue
		}
		desktop, deskErr := strconv.Atoi(fields[1])
		pid, _ := strconv.Atoi(fields[2])
		x, xErr := strconv.Atoi(fields[3])
		y, yErr := strconv.Atoi(fields[4])
		w, wErr := strconv.Atoi(fields[5])
		h, hErr := strconv.Atoi(fields[6])
		rawClass := strings.TrimSpace(fields[7])
		if rawClass == "" || rawClass == "N/A" {
			continue
		}
		appName := rawClass
		if dot := strings.LastIndex(rawClass, "."); dot >= 0 && dot+1 < len(rawClass) {
			appName = rawClass[dot+1:]
		}
		var bounds *linuxWindowBounds
		if xErr == nil && yErr == nil && wErr == nil && hErr == nil && w > 0 && h > 0 {
			bounds = &linuxWindowBounds{X: x, Y: y, Width: w, Height: h}
		}
		isActive := activeWID > 0 && wid == activeWID
		onCurrentDesktop := true
		if hasActiveDesktop && deskErr == nil && desktop != -1 && desktop != activeDesktop {
			onCurrentDesktop = false
		}
		idx++
		windows = append(windows, linuxWindowInfo{
			WindowID:   wid,
			PID:        pid,
			AppName:    appName,
			Class:      appName,
			WMClass:    rawClass,
			IsOnScreen: onCurrentDesktop || isActive,
			Active:     isActive,
			ZIndex:     idx,
			Bounds:     bounds,
		})
	}
	return windows
}
