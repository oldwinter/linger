//go:build darwin

package localtools

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

type windowShareStoppedEvent struct {
	TaskID        string
	WindowID      uint32
	PID           int
	BundleID      string
	StoppedByUser bool
}

type watchedWindow struct {
	taskID   string
	windowID uint32
	pid      int
	appName  string
	bundleID string
}

// windowShareWatcher runs the optional macOS ScreenCaptureKit helper bundle
// (`LingerWindowShare.app/Contents/MacOS/linger-window-share`, falling back to
// a sibling `linger-window-share`) so every active captured window displays
// macOS's native ScreenCaptureKit sharing indicator and menu-bar popover, and
// clicking "Stop Sharing" cancels the active operation immediately. Multiple
// windows and concurrent tasks can be watched in one shared helper process so
// their floating previews stack cleanly. When the helper is not installed, all
// operations gracefully no-op.
type windowShareWatcher struct {
	mu              sync.Mutex
	helperPath      string
	pipEnabled      bool
	pipPolicy       WatchPipPolicy
	hasPiPPolicy    bool
	nativeBounds    NativeCuaPipBounds
	onStopped       func(windowShareStoppedEvent)
	onPauseToggled  func(bool)
	onBoundsChanged func(NativeCuaPipBounds)
	cmd             *exec.Cmd
	stdin           io.WriteCloser
	done            chan struct{}
	watched         map[uint32]watchedWindow
	watchedByTask   map[string]map[uint32]watchedWindow
	lastTaskWindow  map[string]uint32
	closed          bool
	startFailed     bool
}

func newWindowShareWatcher(helperPath string, onStopped func(windowShareStoppedEvent)) *windowShareWatcher {
	if helperPath == "" {
		helperPath = discoverWindowShareHelper()
	}
	return &windowShareWatcher{
		helperPath:     helperPath,
		pipPolicy:      DefaultWatchPipPolicy(),
		onStopped:      onStopped,
		watched:        map[uint32]watchedWindow{},
		watchedByTask:  map[string]map[uint32]watchedWindow{},
		lastTaskWindow: map[string]uint32{},
	}
}

func (w *windowShareWatcher) setPiPEnabled(enabled bool) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.pipEnabled = enabled
	w.mu.Unlock()
}

func (w *windowShareWatcher) setOnPauseToggled(fn func(bool)) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.onPauseToggled = fn
	w.mu.Unlock()
}

func (w *windowShareWatcher) setOnBoundsChanged(fn func(NativeCuaPipBounds)) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.onBoundsChanged = fn
	w.mu.Unlock()
}

func (w *windowShareWatcher) setPiPPolicy(policy WatchPipPolicy) {
	if w == nil {
		return
	}
	policy.AvoidRect = cloneWatchPipRect(policy.AvoidRect)
	w.mu.Lock()
	w.pipPolicy = policy
	w.hasPiPPolicy = true
	if !w.closed && w.stdin != nil {
		w.sendLocked(pipPolicyCommandPayload(policy))
	}
	w.mu.Unlock()
}

func pipPolicyCommandPayload(policy WatchPipPolicy) map[string]any {
	body := map[string]any{
		"auto_show":          policy.AutoShow,
		"always_on_top":      policy.AlwaysOnTop,
		"hide_in_fullscreen": policy.HideInFullscreen,
		"content_protection": policy.ContentProtection,
		"locked":             policy.Locked,
		"privacy_veil":       policy.PrivacyVeil,
		"airgap_paused":      policy.AirgapPaused,
	}
	if policy.PrivacyReason != "" {
		body["privacy_reason"] = policy.PrivacyReason
	}
	if policy.AvoidRect != nil && policy.AvoidRect.Width > 0 && policy.AvoidRect.Height > 0 {
		body["avoid_rect"] = map[string]any{
			"x":      policy.AvoidRect.X,
			"y":      policy.AvoidRect.Y,
			"width":  policy.AvoidRect.Width,
			"height": policy.AvoidRect.Height,
		}
	}
	return map[string]any{"pip_policy": body}
}

func (w *windowShareWatcher) helperPID() int {
	if w == nil {
		return 0
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cmd == nil || w.cmd.Process == nil {
		return 0
	}
	return w.cmd.Process.Pid
}

func (w *windowShareWatcher) sendActivity(windowID uint32, kind string, nx, ny, sx, sy float64, hasScreen bool) {
	w.sendActivityForTask("", windowID, kind, nx, ny, sx, sy, hasScreen)
}

func (w *windowShareWatcher) sendActivityForTask(taskID string, windowID uint32, kind string, nx, ny, sx, sy float64, hasScreen bool) {
	if w == nil || windowID == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || !w.pipEnabled || w.stdin == nil {
		return
	}
	if taskID != "" {
		if windows := w.watchedByTask[taskID]; windows == nil || windows[windowID].windowID == 0 {
			if _, ok := w.watched[windowID]; !ok {
				return
			}
		}
	} else if _, ok := w.watched[windowID]; !ok {
		return
	}
	activity := map[string]any{
		"window_id": windowID,
		"kind":      kind,
		"nx":        nx,
		"ny":        ny,
	}
	if taskID != "" {
		activity["task_id"] = taskID
	}
	if hasScreen {
		activity["sx"] = sx
		activity["sy"] = sy
	}
	w.sendLocked(map[string]any{"activity": activity})
}

func discoverWindowShareHelper() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return discoverWindowShareHelperForExecutable(exe)
}

func discoverWindowShareHelperForExecutable(exe string) string {
	exeDir := filepath.Dir(exe)
	if helper := discoverWindowShareHelperInDir(exeDir); helper != "" {
		return helper
	}
	// When the daemon runs from an externalized V2 store directory and
	// LINGER_COMPUTER_TOOLS_DIR points back to resources/cli/computer-tools,
	// keep resolving the Shell-bundled LingerWindowShare.app under
	// resources/computer/.
	if tools := ToolsDirectory(exe); tools != "" {
		shellComputerDir := filepath.Join(filepath.Dir(filepath.Dir(tools)), "computer")
		if shellComputerDir != exeDir {
			return discoverWindowShareHelperInDir(shellComputerDir)
		}
	}
	return ""
}

func discoverWindowShareHelperInDir(dir string) string {
	candidates := []string{
		filepath.Join(dir, "LingerWindowShare.app", "Contents", "MacOS", "linger-window-share"),
		filepath.Join(dir, "linger-window-share"),
	}
	for _, candidate := range candidates {
		file, _, err := openValidatedBundledExecutable(candidate)
		if err == nil {
			_ = file.Close()
			return filepath.Clean(candidate)
		}
	}
	return ""
}

func (w *windowShareWatcher) watchWindow(windowID uint32, pid int, appName, bundleID string) {
	w.watchWindowForTask("", windowID, pid, appName, bundleID)
}

func (w *windowShareWatcher) watchWindowForTask(taskID string, windowID uint32, pid int, appName, bundleID string) {
	if w == nil || windowID == 0 {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.startFailed || w.helperPath == "" {
		return
	}
	if w.watched == nil {
		w.watched = map[uint32]watchedWindow{}
	}
	if w.watchedByTask == nil {
		w.watchedByTask = map[string]map[uint32]watchedWindow{}
	}
	if w.lastTaskWindow == nil {
		w.lastTaskWindow = map[string]uint32{}
	}
	taskWindows := w.watchedByTask[taskID]
	if existing, ok := taskWindows[windowID]; ok {
		changed := false
		if pid > 0 && existing.pid == 0 {
			existing.pid = pid
			changed = true
		}
		if appName != "" && existing.appName == "" {
			existing.appName = appName
			changed = true
		}
		if bundleID != "" && existing.bundleID == "" {
			existing.bundleID = bundleID
			changed = true
		}
		switchedWindow := w.lastTaskWindow[taskID] != windowID
		if !changed && !switchedWindow {
			return
		}
		taskWindows[windowID] = existing
		w.watched[windowID] = existing
		w.lastTaskWindow[taskID] = windowID
		if w.stdin != nil {
			w.sendLocked(watchCommandPayload(existing))
		}
		return
	}
	if w.cmd == nil {
		if !w.startLocked() {
			return
		}
	}
	entry := watchedWindow{
		taskID:   taskID,
		windowID: windowID,
		pid:      pid,
		appName:  appName,
		bundleID: bundleID,
	}
	if w.sendLocked(watchCommandPayload(entry)) {
		if taskWindows == nil {
			taskWindows = map[uint32]watchedWindow{}
			w.watchedByTask[taskID] = taskWindows
		}
		taskWindows[windowID] = entry
		w.watched[windowID] = entry
		w.lastTaskWindow[taskID] = windowID
	}
}

func watchCommandPayload(entry watchedWindow) map[string]any {
	payload := map[string]any{"watch": entry.windowID}
	if entry.taskID != "" {
		payload["task_id"] = entry.taskID
	}
	if entry.pid > 0 {
		payload["pid"] = entry.pid
	}
	if entry.appName != "" {
		payload["app_name"] = entry.appName
	}
	if entry.bundleID != "" {
		payload["bundle_id"] = entry.bundleID
	}
	return payload
}

func (w *windowShareWatcher) rebuildWatchedLocked() {
	clear(w.watched)
	for _, windows := range w.watchedByTask {
		for id, entry := range windows {
			w.watched[id] = entry
		}
	}
}

func (w *windowShareWatcher) stopWindow(windowID uint32) {
	if w == nil || windowID == 0 {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		if _, ok := w.watched[windowID]; ok {
			for tid, windows := range w.watchedByTask {
				delete(windows, windowID)
				if len(windows) == 0 {
					delete(w.watchedByTask, tid)
					delete(w.lastTaskWindow, tid)
				}
			}
			delete(w.watched, windowID)
			if w.stdin != nil {
				w.sendLocked(map[string]any{"stop": windowID})
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopTask(taskID string) {
	if w == nil {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		if windows, ok := w.watchedByTask[taskID]; ok && len(windows) > 0 {
			delete(w.watchedByTask, taskID)
			delete(w.lastTaskWindow, taskID)
			w.rebuildWatchedLocked()
			if w.stdin != nil {
				if taskID != "" {
					w.sendLocked(map[string]any{"stop_task": taskID})
				}
				// Also send per-window stop for windows no longer watched by any
				// other task so older Shell-bundled helpers that ignore stop_task
				// still release their ScreenCaptureKit streams and indicators.
				unshared := make([]uint32, 0, len(windows))
				for id := range windows {
					if _, stillShared := w.watched[id]; !stillShared {
						unshared = append(unshared, id)
					}
				}
				slices.Sort(unshared)
				for _, id := range unshared {
					w.sendLocked(map[string]any{"stop": id})
				}
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopApp(bundleID string, pid int) {
	if w == nil {
		return
	}
	normalizedBundle := strings.ToLower(strings.TrimSpace(bundleID))
	if normalizedBundle == "" && pid <= 0 {
		return
	}
	var unpauseCB func(bool)
	w.mu.Lock()
	if !w.closed {
		matched := false
		for tid, windows := range w.watchedByTask {
			for id, entry := range windows {
				if (pid > 0 && entry.pid == pid) || (normalizedBundle != "" && strings.EqualFold(entry.bundleID, normalizedBundle)) {
					delete(windows, id)
					matched = true
				}
			}
			if len(windows) == 0 {
				delete(w.watchedByTask, tid)
				delete(w.lastTaskWindow, tid)
			}
		}
		if matched {
			w.rebuildWatchedLocked()
			if w.stdin != nil {
				payload := map[string]any{}
				if pid > 0 {
					payload["pid"] = pid
				}
				if normalizedBundle != "" {
					payload["bundle_id"] = strings.TrimSpace(bundleID)
				}
				w.sendLocked(map[string]any{"stop_app": payload})
			}
			if len(w.watched) == 0 {
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) stopMatchingIdentity(match func(pid int, bundleID, appName string, windowID uint32) bool) bool {
	if w == nil || match == nil {
		return false
	}
	var unpauseCB func(bool)
	var boundsCB func(NativeCuaPipBounds)
	matched := false
	w.mu.Lock()
	if !w.closed && len(w.watched) > 0 {
		removedWindows := map[uint32]bool{}
		emptiedTasks := make([]string, 0)
		for tid, windows := range w.watchedByTask {
			taskMatched := false
			for id, entry := range windows {
				if match(entry.pid, entry.bundleID, entry.appName, entry.windowID) {
					delete(windows, id)
					removedWindows[id] = true
					taskMatched = true
					matched = true
				}
			}
			if taskMatched && len(windows) == 0 {
				delete(w.watchedByTask, tid)
				delete(w.lastTaskWindow, tid)
				if tid != "" {
					emptiedTasks = append(emptiedTasks, tid)
				}
			}
		}
		if matched {
			w.rebuildWatchedLocked()
			if w.stdin != nil {
				slices.Sort(emptiedTasks)
				for _, tid := range emptiedTasks {
					w.sendLocked(map[string]any{"stop_task": tid})
				}
				unshared := make([]uint32, 0, len(removedWindows))
				for id := range removedWindows {
					if _, stillWatched := w.watched[id]; !stillWatched {
						unshared = append(unshared, id)
					}
				}
				slices.Sort(unshared)
				for _, id := range unshared {
					w.sendLocked(map[string]any{"stop": id})
				}
			}
			if len(w.watched) == 0 {
				if w.nativeBounds.Visible {
					w.nativeBounds = NativeCuaPipBounds{}
					boundsCB = w.onBoundsChanged
				}
				unpauseCB = w.onPauseToggled
			}
		}
	}
	w.mu.Unlock()
	if boundsCB != nil {
		boundsCB(NativeCuaPipBounds{})
	}
	if unpauseCB != nil {
		unpauseCB(false)
	}
	return matched
}

func (w *windowShareWatcher) stopAll() {
	if w == nil {
		return
	}
	var unpauseCB func(bool)
	var boundsCB func(NativeCuaPipBounds)
	w.mu.Lock()
	if !w.closed && len(w.watched) > 0 {
		clear(w.watched)
		clear(w.watchedByTask)
		clear(w.lastTaskWindow)
		if w.nativeBounds.Visible {
			w.nativeBounds = NativeCuaPipBounds{}
			boundsCB = w.onBoundsChanged
		}
		if w.stdin != nil {
			w.sendLocked(map[string]any{"stop_all": true})
		}
		unpauseCB = w.onPauseToggled
	}
	w.mu.Unlock()
	if boundsCB != nil {
		boundsCB(NativeCuaPipBounds{})
	}
	if unpauseCB != nil {
		unpauseCB(false)
	}
}

func (w *windowShareWatcher) close() {
	if w == nil {
		return
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	stdin := w.stdin
	cmd := w.cmd
	done := w.done
	unpauseCB := w.onPauseToggled
	var boundsCB func(NativeCuaPipBounds)
	if w.nativeBounds.Visible {
		w.nativeBounds = NativeCuaPipBounds{}
		boundsCB = w.onBoundsChanged
	}
	w.stdin, w.cmd, w.done = nil, nil, nil
	clear(w.watched)
	clear(w.watchedByTask)
	clear(w.lastTaskWindow)
	w.mu.Unlock()
	if boundsCB != nil {
		boundsCB(NativeCuaPipBounds{})
	}
	if unpauseCB != nil {
		unpauseCB(false)
	}
	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if done != nil {
		<-done
	}
}

func (w *windowShareWatcher) startLocked() bool {
	var args []string
	if w.pipEnabled {
		args = append(args, "--pip")
	}
	cmd := exec.CommandContext(context.Background(), w.helperPath, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		w.startFailed = true
		return false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		w.startFailed = true
		return false
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		w.startFailed = true
		slog.Debug("computer.window_share.start_skipped", "helper", w.helperPath, "error", err)
		return false
	}
	done := make(chan struct{})
	w.cmd = cmd
	w.stdin = stdin
	w.done = done
	if w.hasPiPPolicy {
		w.sendLocked(pipPolicyCommandPayload(w.pipPolicy))
	}
	go w.readLoop(stdout, cmd, done)
	return true
}

func (w *windowShareWatcher) sendLocked(msg map[string]any) bool {
	if w.stdin == nil {
		return false
	}
	line, err := json.Marshal(msg)
	if err != nil {
		return false
	}
	line = append(line, '\n')
	if _, err := w.stdin.Write(line); err != nil {
		slog.Warn("computer.window_share.write_failed", "error", err)
		return false
	}
	return true
}

func (w *windowShareWatcher) readLoop(stdout io.Reader, cmd *exec.Cmd, done chan struct{}) {
	defer close(done)
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		var event struct {
			TaskID        string `json:"task_id"`
			StoppedByUser uint32 `json:"stopped_by_user"`
			Stopped       uint32 `json:"stopped"`
			PID           int    `json:"pid"`
			BundleID      string `json:"bundle_id"`
			PauseToggled  bool   `json:"pause_toggled"`
			Paused        bool   `json:"paused"`
			PiPBounds     *struct {
				Visible bool `json:"visible"`
				X       int  `json:"x"`
				Y       int  `json:"y"`
				Width   int  `json:"width"`
				Height  int  `json:"height"`
				Corner  int  `json:"corner"`
			} `json:"pip_bounds"`
		}
		if json.Unmarshal(scanner.Bytes(), &event) != nil {
			continue
		}
		if event.PiPBounds != nil {
			next := NativeCuaPipBounds{
				Visible: event.PiPBounds.Visible,
				Corner:  event.PiPBounds.Corner,
			}
			if event.PiPBounds.Visible && event.PiPBounds.Width > 0 && event.PiPBounds.Height > 0 {
				next.Bounds = &WatchPipRect{
					X:      event.PiPBounds.X,
					Y:      event.PiPBounds.Y,
					Width:  event.PiPBounds.Width,
					Height: event.PiPBounds.Height,
				}
			}
			w.mu.Lock()
			w.nativeBounds = next
			boundsCB := w.onBoundsChanged
			w.mu.Unlock()
			if boundsCB != nil {
				boundsCB(next)
			}
			continue
		}
		if event.PauseToggled {
			w.mu.Lock()
			pauseCB := w.onPauseToggled
			w.mu.Unlock()
			if pauseCB != nil {
				pauseCB(event.Paused)
			}
			continue
		}
		windowID := event.StoppedByUser
		stoppedByUser := true
		if windowID == 0 {
			windowID = event.Stopped
			stoppedByUser = false
		}
		if windowID == 0 {
			continue
		}
		w.mu.Lock()
		stored, hadStored := w.watched[windowID]
		for tid, windows := range w.watchedByTask {
			delete(windows, windowID)
			if len(windows) == 0 {
				delete(w.watchedByTask, tid)
				delete(w.lastTaskWindow, tid)
			}
		}
		delete(w.watched, windowID)
		cb := w.onStopped
		var unpauseCB func(bool)
		if len(w.watched) == 0 {
			unpauseCB = w.onPauseToggled
		}
		w.mu.Unlock()
		pid := event.PID
		bundleID := event.BundleID
		if hadStored {
			if pid == 0 {
				pid = stored.pid
			}
			if bundleID == "" {
				bundleID = stored.bundleID
			}
		}
		if stoppedByUser {
			slog.Info("computer.window_share.stopped_by_user", "window_id", windowID, "pid", pid, "bundle_id", bundleID, "task_id", event.TaskID)
		} else {
			slog.Debug("computer.window_share.stopped", "window_id", windowID, "pid", pid, "bundle_id", bundleID, "task_id", event.TaskID)
		}
		// Invoke onStopped (cancelling the Operation on stopped_by_user) BEFORE
		// unpausing pauseGate so a paused waiter cannot dispatch another action
		// into the window after the user clicked Stop.
		if cb != nil {
			cb(windowShareStoppedEvent{
				TaskID:        event.TaskID,
				WindowID:      windowID,
				PID:           pid,
				BundleID:      bundleID,
				StoppedByUser: stoppedByUser,
			})
		}
		if unpauseCB != nil {
			unpauseCB(false)
		}
	}
	_ = cmd.Wait()
	w.mu.Lock()
	var orphaned []watchedWindow
	var cb func(windowShareStoppedEvent)
	var unpauseCB func(bool)
	var boundsCB func(NativeCuaPipBounds)
	if w.cmd == cmd {
		w.cmd, w.stdin, w.done = nil, nil, nil
		unpauseCB = w.onPauseToggled
		if w.nativeBounds.Visible {
			w.nativeBounds = NativeCuaPipBounds{}
			boundsCB = w.onBoundsChanged
		}
		if !w.closed {
			cb = w.onStopped
			for _, windows := range w.watchedByTask {
				for _, entry := range windows {
					orphaned = append(orphaned, entry)
				}
			}
		}
		clear(w.watched)
		clear(w.watchedByTask)
		clear(w.lastTaskWindow)
	}
	w.mu.Unlock()
	if boundsCB != nil {
		boundsCB(NativeCuaPipBounds{})
	}
	if cb != nil {
		for _, entry := range orphaned {
			cb(windowShareStoppedEvent{
				TaskID:        entry.taskID,
				WindowID:      entry.windowID,
				PID:           entry.pid,
				BundleID:      entry.bundleID,
				StoppedByUser: false,
			})
		}
	}
	if unpauseCB != nil {
		unpauseCB(false)
	}
}
