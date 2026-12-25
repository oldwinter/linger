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
)

const (
	takeoverLiveProbeTimeout = 350 * time.Millisecond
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
	takeoverLiveProbeMu sync.RWMutex
	takeoverLiveProbeFn = defaultLiveForegroundBoundaryProbe
)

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

func defaultLiveForegroundBoundaryProbe(ctx context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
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
		return uiruntime.SanitizeTakeoverBoundarySnapshot(uiruntime.TakeoverBoundarySnapshot{
			AppBundleID: bundleID,
			AppName:     appName,
			WindowTitle: title,
		}), true

	case "windows":
		pid, hwnd, err := windowsForegroundWindow(probeCtx)
		if err != nil || pid <= 0 {
			return uiruntime.TakeoverBoundarySnapshot{}, false
		}
		id := windowsInspectWindowOS(int64(pid), hwnd)
		exe := firstNonEmptyString(id.HostedExeBase, id.ExeBase, windowsProcessExeBaseOS(int64(pid)))
		aumid := firstNonEmptyString(id.HostedAUMID, id.AUMID)
		bundleID := firstNonEmptyString(aumid, exe)
		if bundleID == "" && exe == "" {
			return uiruntime.TakeoverBoundarySnapshot{}, false
		}
		return uiruntime.SanitizeTakeoverBoundarySnapshot(uiruntime.TakeoverBoundarySnapshot{
			AppBundleID: bundleID,
			AppName:     exe,
		}), true

	default:
		return uiruntime.TakeoverBoundarySnapshot{}, false
	}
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
