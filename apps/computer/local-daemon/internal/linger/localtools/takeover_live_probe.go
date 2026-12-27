package localtools

import (
	"context"
	"encoding/json"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	takeoverLiveProbeTimeout = 600 * time.Millisecond
)

const macFrontmostWindowTitleScript = `ObjC.import('CoreGraphics');
function run(argv) {
	const pid = Number(argv[0]);
	const raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
	const list = raw ? (ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || []) : [];
	for (const w of list) {
		if (Number(w.kCGWindowOwnerPID || 0) !== pid) continue;
		if (w.kCGWindowIsOnscreen === false) continue;
		if (Number(w.kCGWindowLayer || 0) !== 0) continue;
		const alpha = typeof w.kCGWindowAlpha === 'number' ? w.kCGWindowAlpha : 1;
		if (alpha <= 0.01) continue;
		const title = String(w.kCGWindowName || '').trim();
		if (title) return JSON.stringify({title: title});
	}
	return JSON.stringify({title: ''});
}`

var (
	takeoverLiveProbeMu          sync.RWMutex
	takeoverLiveProbeFn          = defaultLiveForegroundBoundaryProbe
	takeoverDesktopReadyFn       = desktopReady
	takeoverAirgapEnabledFn      = airgap.Enabled
	takeoverWindowsWindowTitleFn = windowsWindowTitleOS
)

func isTakeoverDesktopLockedOrAirgap() bool {
	takeoverLiveProbeMu.RLock()
	readyFn := takeoverDesktopReadyFn
	airgapFn := takeoverAirgapEnabledFn
	takeoverLiveProbeMu.RUnlock()
	if airgapFn != nil && airgapFn() {
		return true
	}
	if readyFn != nil && readyFn() != nil {
		return true
	}
	return false
}

func lookupWindowsWindowTitle(hwnd int64) string {
	takeoverLiveProbeMu.RLock()
	fn := takeoverWindowsWindowTitleFn
	takeoverLiveProbeMu.RUnlock()
	if fn == nil {
		return ""
	}
	return strings.TrimSpace(fn(hwnd))
}

func probeLiveForegroundBoundary(ctx context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
	takeoverLiveProbeMu.RLock()
	fn := takeoverLiveProbeFn
	takeoverLiveProbeMu.RUnlock()
	if fn == nil {
		return uiruntime.TakeoverBoundarySnapshot{}, false
	}
	return fn(ctx)
}

func setTakeoverLiveForegroundProbeForTest(
	fn func(context.Context) (uiruntime.TakeoverBoundarySnapshot, bool),
) func() {
	takeoverLiveProbeMu.Lock()
	prev := takeoverLiveProbeFn
	takeoverLiveProbeFn = fn
	takeoverLiveProbeMu.Unlock()
	return func() {
		takeoverLiveProbeMu.Lock()
		takeoverLiveProbeFn = prev
		takeoverLiveProbeMu.Unlock()
	}
}

func setTakeoverDesktopReadyForTest(fn func() error) func() {
	takeoverLiveProbeMu.Lock()
	prev := takeoverDesktopReadyFn
	takeoverDesktopReadyFn = fn
	takeoverLiveProbeMu.Unlock()
	return func() {
		takeoverLiveProbeMu.Lock()
		takeoverDesktopReadyFn = prev
		takeoverLiveProbeMu.Unlock()
	}
}

func setTakeoverAirgapEnabledForTest(fn func() bool) func() {
	takeoverLiveProbeMu.Lock()
	prev := takeoverAirgapEnabledFn
	takeoverAirgapEnabledFn = fn
	takeoverLiveProbeMu.Unlock()
	return func() {
		takeoverLiveProbeMu.Lock()
		takeoverAirgapEnabledFn = prev
		takeoverLiveProbeMu.Unlock()
	}
}

func setTakeoverWindowsWindowTitleForTest(fn func(int64) string) func() {
	takeoverLiveProbeMu.Lock()
	prev := takeoverWindowsWindowTitleFn
	takeoverWindowsWindowTitleFn = fn
	takeoverLiveProbeMu.Unlock()
	return func() {
		takeoverLiveProbeMu.Lock()
		takeoverWindowsWindowTitleFn = prev
		takeoverLiveProbeMu.Unlock()
	}
}

func defaultLiveForegroundBoundaryProbe(ctx context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
	if isTakeoverDesktopLockedOrAirgap() {
		return uiruntime.TakeoverBoundarySnapshot{
			IsSecureFocused: true,
		}, true
	}
	probeCtx, cancel := context.WithTimeout(ctx, takeoverLiveProbeTimeout)
	defer cancel()

	switch runtime.GOOS {
	case "darwin":
		pid, err := frontmostPID(probeCtx)
		if err != nil || pid <= 0 {
			return uiruntime.TakeoverBoundarySnapshot{}, false
		}
		bundleID, appName, ok := pidAppIdentity(probeCtx, pid)
		title := lookupMacFrontmostWindowTitle(probeCtx, pid)
		if !ok && bundleID == "" && appName == "" && title == "" {
			return uiruntime.TakeoverBoundarySnapshot{}, false
		}
		return uiruntime.TakeoverBoundarySnapshot{
			AppBundleID: strings.TrimSpace(bundleID),
			AppName:     strings.TrimSpace(appName),
			WindowTitle: strings.TrimSpace(title),
		}, true

	case "windows":
		return probeWindowsForegroundBoundary(probeCtx)

	default:
		return uiruntime.TakeoverBoundarySnapshot{}, false
	}
}

func probeWindowsForegroundBoundary(ctx context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
	pid, hwnd, err := windowsForegroundWindow(ctx)
	if err != nil || pid <= 0 {
		return uiruntime.TakeoverBoundarySnapshot{}, false
	}
	id := windowsInspectWindow(int64(pid), hwnd)
	exe := firstNonEmptyString(id.HostedExeBase, id.ExeBase, windowsProcessExeBaseOS(int64(pid)))
	aumid := firstNonEmptyString(id.HostedAUMID, id.AUMID)
	bundleID := firstNonEmptyString(aumid, exe)
	title := lookupWindowsWindowTitle(hwnd)
	if bundleID == "" && exe == "" && title == "" {
		return uiruntime.TakeoverBoundarySnapshot{}, false
	}
	return uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: strings.TrimSpace(bundleID),
		AppName:     strings.TrimSpace(exe),
		WindowTitle: strings.TrimSpace(title),
	}, true
}

func lookupMacFrontmostWindowTitle(ctx context.Context, pid int) string {
	if runtime.GOOS != "darwin" || pid <= 0 {
		return ""
	}
	out, err := runBoundedCommandOutput(
		ctx,
		macLookupMaxOutputBytes,
		"/usr/bin/osascript",
		"-l",
		"JavaScript",
		"-e",
		macFrontmostWindowTitleScript,
		"--",
		strconv.Itoa(pid),
	)
	if err != nil {
		return ""
	}
	var payload struct {
		Title string `json:"title"`
	}
	if json.Unmarshal(out, &payload) != nil {
		return ""
	}
	return strings.TrimSpace(payload.Title)
}
