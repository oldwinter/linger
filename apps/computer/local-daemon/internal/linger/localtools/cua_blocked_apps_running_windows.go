//go:build windows

package localtools

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"golang.org/x/sys/windows"
)

var runningAppsEnumState struct {
	sync.Mutex
	apps []permission.RunningCuaApp
}

var runningAppsEnumCallback = sync.OnceValue(func() uintptr {
	return windows.NewCallback(func(hwnd, _ uintptr) uintptr {
		id := windowsInspectWindowOS(0, int64(hwnd))
		if !id.Exists || !id.Visible || id.PID <= 0 {
			return 1
		}
		if isWindowsShellBackgroundClass(id.ClassName) || windowsIsLingerHostPIDOS(int(id.PID)) {
			return 1
		}
		// Never read window titles (GetWindowTextW): expose only app identity.
		switch {
		case strings.TrimSpace(id.HostedAUMID) != "":
			label := strings.TrimSuffix(strings.TrimSpace(id.HostedExeBase), ".exe")
			if label == "" {
				label = strings.TrimSpace(id.HostedAUMID)
			}
			runningAppsEnumState.apps = append(runningAppsEnumState.apps, permission.RunningCuaApp{
				Label:     label,
				MatchKind: permission.CuaMatchKindAUMID,
				Pattern:   strings.TrimSpace(id.HostedAUMID),
			})
		case strings.TrimSpace(id.HostedExeBase) != "":
			exe := strings.TrimSpace(id.HostedExeBase)
			runningAppsEnumState.apps = append(runningAppsEnumState.apps, permission.RunningCuaApp{
				Label:     strings.TrimSuffix(exe, ".exe"),
				MatchKind: permission.CuaMatchKindProcessName,
				Pattern:   exe,
			})
		case strings.TrimSpace(id.AUMID) != "" && !isApplicationFrameHostName(id.ExeBase):
			label := strings.TrimSuffix(strings.TrimSpace(id.ExeBase), ".exe")
			if label == "" {
				label = strings.TrimSpace(id.AUMID)
			}
			runningAppsEnumState.apps = append(runningAppsEnumState.apps, permission.RunningCuaApp{
				Label:     label,
				MatchKind: permission.CuaMatchKindAUMID,
				Pattern:   strings.TrimSpace(id.AUMID),
			})
		case strings.TrimSpace(id.ExeBase) != "" && !isApplicationFrameHostName(id.ExeBase):
			exe := strings.TrimSpace(id.ExeBase)
			runningAppsEnumState.apps = append(runningAppsEnumState.apps, permission.RunningCuaApp{
				Label:     strings.TrimSuffix(exe, ".exe"),
				MatchKind: permission.CuaMatchKindProcessName,
				Pattern:   exe,
			})
		}
		return 1
	})
})

func listRunningCuaAppsOS(_ context.Context) ([]permission.RunningCuaApp, error) {
	runningAppsEnumState.Lock()
	defer runningAppsEnumState.Unlock()
	runningAppsEnumState.apps = nil
	ok, _, callErr := procEnumWindows.Call(runningAppsEnumCallback(), 0)
	if ok == 0 {
		runningAppsEnumState.apps = nil
		return nil, fmt.Errorf("failed to enumerate running Windows applications: %w", callErr)
	}
	out := make([]permission.RunningCuaApp, len(runningAppsEnumState.apps))
	copy(out, runningAppsEnumState.apps)
	runningAppsEnumState.apps = nil
	return out, nil
}

func lookupLinuxWindowsForBlockCheckOS(_ context.Context) ([]linuxWindowInfo, error) {
	return nil, nil
}
