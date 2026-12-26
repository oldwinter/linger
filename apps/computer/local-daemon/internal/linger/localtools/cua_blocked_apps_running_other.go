//go:build !windows

package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const runningAppsQueryTimeout = 3 * time.Second

func listRunningCuaAppsOS(ctx context.Context) ([]permission.RunningCuaApp, error) {
	switch runtime.GOOS {
	case "darwin":
		return listRunningDarwinApps(ctx)
	case "linux":
		return listRunningLinuxApps(ctx)
	default:
		return []permission.RunningCuaApp{}, nil
	}
}

func listRunningDarwinApps(ctx context.Context) ([]permission.RunningCuaApp, error) {
	queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
	defer cancel()
	// Query only regular GUI running applications from NSWorkspace; window
	// titles are never inspected or returned.
	script := `ObjC.import('AppKit'); const apps = $.NSWorkspace.sharedWorkspace.runningApplications; const out = []; const n = apps.count; for (let i = 0; i < n; i++) { const a = apps.objectAtIndex(i); if (Number(a.activationPolicy) !== 0) continue; const bid = a.bundleIdentifier ? ObjC.unwrap(a.bundleIdentifier) : ''; const name = a.localizedName ? ObjC.unwrap(a.localizedName) : ''; if (!bid && !name) continue; out.push({ label: name || bid, match_kind: bid ? 'bundle_id' : 'process_name', pattern: bid || name }); } JSON.stringify(out);`
	out, err := runBoundedCommandOutput(queryCtx, 256*1024, "/usr/bin/osascript", "-l", "JavaScript", "-e", script)
	if err != nil {
		return []permission.RunningCuaApp{}, nil
	}
	var apps []permission.RunningCuaApp
	if json.Unmarshal(bytes.TrimSpace(out), &apps) != nil {
		return []permission.RunningCuaApp{}, nil
	}
	return apps, nil
}

func listRunningLinuxApps(ctx context.Context) ([]permission.RunningCuaApp, error) {
	if strings.TrimSpace(os.Getenv("DISPLAY")) == "" {
		return []permission.RunningCuaApp{}, nil
	}
	wmctrlPath, err := exec.LookPath("wmctrl")
	if err != nil {
		return []permission.RunningCuaApp{}, nil
	}
	queryCtx, cancel := context.WithTimeout(ctx, runningAppsQueryTimeout)
	defer cancel()
	// `wmctrl -lx` columns: <window_id> <desktop> <wm_class> <host> <title...>
	// Only extract column 3 (<wm_class>); discard column 5+ (<title>) strictly.
	out, err := runBoundedCommandOutput(queryCtx, 256*1024, wmctrlPath, "-lx")
	if err != nil {
		return []permission.RunningCuaApp{}, nil
	}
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
	return apps, nil
}
