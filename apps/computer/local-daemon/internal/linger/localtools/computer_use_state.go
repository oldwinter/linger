package localtools

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const (
	lingerCursorThemeID   = "com.heylinger.cursor.purple"
	lingerCursorThemeFile = lingerCursorThemeID + ".cua-theme"
	// defaultCuaOverlayIdleTimeout releases the floating LingerWindowShare
	// overlay and tray Computer Use badge after an Operation performs no CUA
	// desktop tool calls for this duration while not paused.
	defaultCuaOverlayIdleTimeout = 90 * time.Second
)

// ComputerUseApp describes one desktop application currently controlled by an
// active Computer Use Operation.
type ComputerUseApp struct {
	BundleID  string   `json:"bundle_id"`
	AppName   string   `json:"app_name"`
	PID       int      `json:"pid"`
	WindowIDs []uint32 `json:"window_ids"`
}

type activeComputerUseWindow struct {
	bundleID string
	appName  string
	pid      int
	windowID uint32
}

// cuaCursorThemeDir returns the directory holding the bundled Linger purple
// cursor theme beside cuaPath, or "" when the theme artifact is absent.
func cuaCursorThemeDir(cuaPath string) string {
	if !filepath.IsAbs(cuaPath) {
		return ""
	}
	themeDir := filepath.Join(filepath.Dir(cuaPath), "cursor-themes")
	info, err := os.Stat(filepath.Join(themeDir, lingerCursorThemeFile))
	if err != nil || info.IsDir() {
		return ""
	}
	return themeDir
}

func (m *Manager) recordComputerUseWindow(op *operation, pid int, bundleID, appName string, windowID uint32) {
	if m == nil || op == nil || windowID == 0 {
		return
	}
	bundleID = strings.TrimSpace(bundleID)
	appName = strings.TrimSpace(appName)
	m.computerUseMu.Lock()
	if m.computerUseWindows == nil {
		m.computerUseWindows = map[*operation]map[uint32]activeComputerUseWindow{}
	}
	windows := m.computerUseWindows[op]
	if windows == nil {
		windows = map[uint32]activeComputerUseWindow{}
		m.computerUseWindows[op] = windows
	}
	existing := windows[windowID]
	if pid > 0 {
		existing.pid = pid
	}
	if bundleID != "" {
		existing.bundleID = bundleID
	}
	if appName != "" {
		existing.appName = appName
	}
	existing.windowID = windowID
	windows[windowID] = existing
	m.computerUseMu.Unlock()
	if m.cuaPip != nil {
		m.cuaPip.RecordWindow(op, pid, bundleID, appName, windowID)
	}
}

func (m *Manager) clearComputerUseOperation(op *operation) bool {
	if m == nil || op == nil {
		return false
	}
	m.computerUseMu.Lock()
	had := len(m.computerUseWindows[op]) > 0
	delete(m.computerUseWindows, op)
	m.computerUseMu.Unlock()
	if m.cuaPip != nil {
		m.cuaPip.ClearOperation(op)
	}
	return had
}

func (m *Manager) hasComputerUseWindows(op *operation) bool {
	if m == nil || op == nil {
		return false
	}
	m.computerUseMu.Lock()
	has := len(m.computerUseWindows[op]) > 0
	m.computerUseMu.Unlock()
	return has
}

func (m *Manager) overlayIdleTimeout() time.Duration {
	if m != nil && m.cuaOverlayIdleTimeout > 0 {
		return m.cuaOverlayIdleTimeout
	}
	return defaultCuaOverlayIdleTimeout
}

// ReleaseOperationComputerUse hides any active desktop window-share overlay and
// tray entry held by the matching Operation without cancelling the Operation or
// closing its CUA driver, so subsequent CUA calls can re-attach cleanly.
func (m *Manager) ReleaseOperationComputerUse(identity mcpproxy.OperationIdentity) {
	op := m.operationForIdentity(identity)
	if op == nil {
		return
	}
	op.releaseComputerUseOverlay("background_waiting", nil)
}

func (op *operation) beginCuaOverlayCall() {
	if op == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	op.cuaActiveCalls++
	op.stopCuaOverlayIdleTimerLocked()
	op.cuaOverlayMu.Unlock()
}

func (op *operation) endCuaOverlayCall() {
	if op == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	if op.cuaActiveCalls > 0 {
		op.cuaActiveCalls--
	}
	if op.cuaActiveCalls == 0 {
		op.scheduleCuaOverlayIdleTimerLocked()
	}
	op.cuaOverlayMu.Unlock()
}

func (op *operation) closeCuaOverlay() {
	if op == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	op.cuaOverlayClosed = true
	op.stopCuaOverlayIdleTimerLocked()
	op.cuaOverlayMu.Unlock()
}

func (op *operation) stopCuaOverlayIdleTimer() {
	if op == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	op.stopCuaOverlayIdleTimerLocked()
	op.cuaOverlayMu.Unlock()
}

func (op *operation) stopCuaOverlayIdleTimerLocked() {
	op.cuaIdleGen++
	if op.cuaIdleTimer != nil {
		op.cuaIdleTimer.Stop()
		op.cuaIdleTimer = nil
	}
}

func (op *operation) scheduleCuaOverlayIdleTimer() {
	if op == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	op.scheduleCuaOverlayIdleTimerLocked()
	op.cuaOverlayMu.Unlock()
}

func (op *operation) scheduleCuaOverlayIdleTimerLocked() {
	if op.manager == nil || op.cuaOverlayClosed || op.ended() {
		op.stopCuaOverlayIdleTimerLocked()
		return
	}
	if op.cuaActiveCalls > 0 {
		op.stopCuaOverlayIdleTimerLocked()
		return
	}
	if !op.manager.hasComputerUseWindows(op) {
		op.stopCuaOverlayIdleTimerLocked()
		return
	}
	if op.pauseGate != nil && op.pauseGate.IsPaused() {
		op.stopCuaOverlayIdleTimerLocked()
		return
	}
	timeout := op.manager.overlayIdleTimeout()
	if op.cuaIdleTimer != nil {
		op.cuaIdleTimer.Stop()
	}
	op.cuaIdleGen++
	gen := op.cuaIdleGen
	op.cuaIdleTimer = time.AfterFunc(timeout, func() {
		op.onCuaOverlayIdle(gen)
	})
}

func (op *operation) trackCuaOverlayWindow(watcher *windowShareWatcher, taskID string, pid int, bundleID, appName string, windowID uint32) {
	if op == nil || windowID == 0 {
		return
	}
	op.cuaOverlayMu.Lock()
	defer op.cuaOverlayMu.Unlock()
	if op.cuaOverlayClosed || op.ended() {
		return
	}
	if op.manager != nil {
		op.manager.recordComputerUseWindow(op, pid, bundleID, appName, windowID)
	}
	if watcher != nil {
		watcher.watchWindowForTask(taskID, windowID, pid, appName, bundleID)
	}
	op.scheduleCuaOverlayIdleTimerLocked()
}

func (op *operation) onCuaOverlayIdle(gen uint64) {
	if op == nil {
		return
	}
	op.releaseComputerUseOverlay("idle_timeout", &gen)
}

// releaseComputerUseOverlay releases this Operation's tray Computer Use badge
// and ScreenCaptureKit floating preview card without cancelling op.ctx or
// tearing down op.cua, allowing future CUA calls to re-watch the window.
func (op *operation) releaseComputerUseOverlay(reason string, expectedGen *uint64) {
	if op == nil || op.manager == nil {
		return
	}
	op.cuaOverlayMu.Lock()
	if op.cuaOverlayClosed || op.ended() || op.cuaActiveCalls > 0 {
		op.cuaOverlayMu.Unlock()
		return
	}
	if expectedGen != nil && op.cuaIdleGen != *expectedGen {
		op.cuaOverlayMu.Unlock()
		return
	}
	paused := op.pauseGate != nil && op.pauseGate.IsPaused()
	if reason == "idle_timeout" && paused {
		op.cuaIdleTimer = nil
		op.cuaOverlayMu.Unlock()
		return
	}
	op.stopCuaOverlayIdleTimerLocked()
	hadWindows := op.manager.clearComputerUseOperation(op)
	var (
		watcher *windowShareWatcher
		taskID  string
	)
	op.cuaMu.Lock()
	if op.cua != nil {
		watcher = op.cua.windowShare
		taskID = op.cua.windowShareTaskID()
	}
	op.cuaMu.Unlock()
	if watcher != nil {
		watcher.stopTask(taskID)
	}
	if reason != "idle_timeout" && hadWindows && paused {
		op.pauseGate.SetPaused(false)
	}
	op.cuaOverlayMu.Unlock()
	if hadWindows {
		slog.Info("computer.window_share.overlay_released", "reason", reason, "task_id", taskID, "operation_id", op.identity.OperationID)
	}
}

// ActiveComputerUseApps returns the deduplicated list of desktop applications
// currently operated by active Computer Use Operations.
func (m *Manager) ActiveComputerUseApps() []ComputerUseApp {
	if m == nil {
		return nil
	}
	m.computerUseMu.Lock()
	defer m.computerUseMu.Unlock()
	if len(m.computerUseWindows) == 0 {
		return nil
	}
	type aggregated struct {
		app     ComputerUseApp
		windows map[uint32]bool
	}
	byKey := map[string]*aggregated{}
	for _, windows := range m.computerUseWindows {
		for _, entry := range windows {
			key := computerUseAppKey(entry.bundleID, entry.pid, entry.windowID)
			agg := byKey[key]
			if agg == nil {
				agg = &aggregated{
					app: ComputerUseApp{
						BundleID: entry.bundleID,
						AppName:  entry.appName,
						PID:      entry.pid,
					},
					windows: map[uint32]bool{},
				}
				byKey[key] = agg
			} else {
				if agg.app.BundleID == "" && entry.bundleID != "" {
					agg.app.BundleID = entry.bundleID
				}
				if agg.app.AppName == "" && entry.appName != "" {
					agg.app.AppName = entry.appName
				}
				if agg.app.PID == 0 && entry.pid > 0 {
					agg.app.PID = entry.pid
				}
			}
			agg.windows[entry.windowID] = true
		}
	}
	result := make([]ComputerUseApp, 0, len(byKey))
	for _, agg := range byKey {
		if agg.app.AppName == "" {
			if agg.app.BundleID != "" {
				agg.app.AppName = agg.app.BundleID
			} else if agg.app.PID > 0 {
				agg.app.AppName = fmt.Sprintf("PID %d", agg.app.PID)
			}
		}
		ids := make([]uint32, 0, len(agg.windows))
		for id := range agg.windows {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		agg.app.WindowIDs = ids
		result = append(result, agg.app)
	}
	slices.SortFunc(result, func(a, b ComputerUseApp) int {
		if cmp := strings.Compare(strings.ToLower(a.AppName), strings.ToLower(b.AppName)); cmp != 0 {
			return cmp
		}
		if cmp := strings.Compare(strings.ToLower(a.BundleID), strings.ToLower(b.BundleID)); cmp != 0 {
			return cmp
		}
		return a.PID - b.PID
	})
	return result
}

func computerUseAppKey(bundleID string, pid int, windowID uint32) string {
	if normalized := strings.ToLower(strings.TrimSpace(bundleID)); normalized != "" {
		return "bundle:" + normalized
	}
	if pid > 0 {
		return fmt.Sprintf("pid:%d", pid)
	}
	return fmt.Sprintf("window:%d", windowID)
}

// StopComputerUseApp stops the ScreenCaptureKit stream and visual overlay for
// the matching application and cancels active Operations targeting it.
func (m *Manager) StopComputerUseApp(bundleID string, pid int) {
	if m == nil {
		return
	}
	normalizedBundle := strings.ToLower(strings.TrimSpace(bundleID))
	if normalizedBundle == "" && pid <= 0 {
		return
	}
	var matchedOps []*operation
	m.computerUseMu.Lock()
	for op, windows := range m.computerUseWindows {
		matched := false
		for id, entry := range windows {
			if (pid > 0 && entry.pid == pid) || (normalizedBundle != "" && strings.EqualFold(entry.bundleID, normalizedBundle)) {
				delete(windows, id)
				matched = true
			}
		}
		if len(windows) == 0 {
			delete(m.computerUseWindows, op)
		}
		if matched {
			matchedOps = append(matchedOps, op)
		}
	}
	m.computerUseMu.Unlock()
	if shared := m.sharedWindowShareIfStarted(); shared != nil {
		shared.stopApp(bundleID, pid)
	}
	for _, op := range matchedOps {
		op.stopCuaOverlayIdleTimer()
		var watcher *windowShareWatcher
		var isShared bool
		op.cuaMu.Lock()
		if op.cua != nil {
			watcher, isShared = op.cua.windowShare, op.cua.windowShareShared
		}
		op.cuaMu.Unlock()
		if watcher != nil && !isShared {
			watcher.stopApp(bundleID, pid)
		}
		if op.cancel != nil {
			op.cancel()
		}
	}
}

// StopComputerUseForLeases stops active ScreenCaptureKit overlays and cancels
// ONLY operations whose exact non-reusable human-takeover LeaseToken appears in
// leases. Unleased operations, label/runRef aliases, and newer generations that
// reused an OperationID string are NEVER matched or cancelled.
func (m *Manager) StopComputerUseForLeases(leases []uiruntime.HumanTakeoverLeaseRef) {
	if m == nil || len(leases) == 0 {
		return
	}
	tokenSet := make(map[uint64]bool, len(leases))
	for _, l := range leases {
		if l.LeaseToken != 0 {
			tokenSet[l.LeaseToken] = true
		}
	}
	if len(tokenSet) == 0 {
		return
	}
	m.stopComputerUseMatching(func(op *operation) bool {
		if op == nil {
			return false
		}
		tok := op.humanTakeoverLeaseToken()
		return tok != 0 && tokenSet[tok]
	})
}

// StopComputerUseForTarget stops active ScreenCaptureKit overlays and cancels
// only Computer Use Operations belonging to the specified roomID or
// operationIDs so unrelated rooms continue unaffected.
func (m *Manager) StopComputerUseForTarget(roomID string, operationIDs []string) {
	if m == nil {
		return
	}
	roomID = strings.TrimSpace(roomID)
	opIDSet := make(map[string]bool, len(operationIDs))
	for _, id := range operationIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			opIDSet[trimmed] = true
		}
	}
	if roomID == "" && len(opIDSet) == 0 {
		return
	}
	m.stopComputerUseMatching(func(op *operation) bool {
		if op == nil {
			return false
		}
		// When exact operation IDs were supplied, match ONLY leased operations
		// whose assigned humanTakeoverOpID is in that set (never aliases or
		// roomID OR-matching).
		if len(opIDSet) > 0 {
			return op.humanTakeoverLeaseToken() != 0 && opIDSet[op.humanTakeoverOpID()]
		}
		return roomID != "" && strings.TrimSpace(op.spec.ScopeID) == roomID
	})
}

func (m *Manager) stopComputerUseMatching(matchesOp func(*operation) bool) {
	matchedSet := map[*operation]bool{}
	m.mu.Lock()
	for op := range m.operations {
		if matchesOp(op) {
			matchedSet[op] = true
		}
	}
	m.mu.Unlock()

	m.computerUseMu.Lock()
	for op := range m.computerUseWindows {
		if !matchedSet[op] && !matchesOp(op) {
			continue
		}
		matchedSet[op] = true
		delete(m.computerUseWindows, op)
	}
	m.computerUseMu.Unlock()

	if shared := m.sharedWindowShareIfStarted(); shared != nil {
		// Stop ONLY the matched operations' exact task IDs on the shared
		// windowShareWatcher (never stopApp by PID/bundle) so another running
		// operation controlling a different or shared window of the same app
		// retains its ScreenCaptureKit indicator and user stop control.
		stoppedTasks := map[string]bool{}
		for op := range matchedSet {
			taskID := strings.TrimSpace(op.label)
			if taskID == "" || stoppedTasks[taskID] {
				continue
			}
			stoppedTasks[taskID] = true
			shared.stopTask(taskID)
		}
	}
	for op := range matchedSet {
		var watcher *windowShareWatcher
		var isShared bool
		op.cuaMu.Lock()
		if op.cua != nil {
			watcher, isShared = op.cua.windowShare, op.cua.windowShareShared
		}
		op.cuaMu.Unlock()
		if watcher != nil && !isShared {
			watcher.stopAll()
		}
		if op.cancel != nil {
			op.cancel()
		}
	}
}

// StopAllComputerUse stops all active ScreenCaptureKit overlays and cancels all
// active Computer Use Operations, including active operations that have not yet
// registered a desktop window.
func (m *Manager) StopAllComputerUse() {
	if m == nil {
		return
	}
	m.takeover.revoke()
	matchedSet := map[*operation]bool{}
	m.mu.Lock()
	for op := range m.operations {
		if op != nil {
			matchedSet[op] = true
		}
	}
	m.mu.Unlock()

	m.computerUseMu.Lock()
	for op := range m.computerUseWindows {
		if op != nil {
			matchedSet[op] = true
		}
	}
	clear(m.computerUseWindows)
	m.computerUseMu.Unlock()

	if shared := m.sharedWindowShareIfStarted(); shared != nil {
		shared.stopAll()
	}
	if m.cuaPip != nil {
		m.cuaPip.ClearAll()
	}
	for op := range matchedSet {
		op.stopCuaOverlayIdleTimer()
		var watcher *windowShareWatcher
		var isShared bool
		op.cuaMu.Lock()
		if op.cua != nil {
			watcher, isShared = op.cua.windowShare, op.cua.windowShareShared
		}
		op.cuaMu.Unlock()
		if watcher != nil && !isShared {
			watcher.stopAll()
		}
		if op.cancel != nil {
			op.cancel()
		}
	}
}

func (m *Manager) sharedWindowShare() *windowShareWatcher {
	if m == nil {
		return nil
	}
	m.windowShareMu.Lock()
	defer m.windowShareMu.Unlock()
	if m.windowShare != nil {
		return m.windowShare
	}
	w := newWindowShareWatcher(m.options.WindowShareHelperPath, m.handleWindowShareStopped)
	if w == nil {
		return nil
	}
	if m.features().PiP {
		w.setPiPEnabled(true)
		w.setOnPauseToggled(m.handleWindowSharePauseToggled)
		if m.cuaPip != nil {
			w.setOnBoundsChanged(m.cuaPip.HandleNativeBoundsChanged)
			w.setPiPPolicy(m.cuaPip.EffectivePolicy())
		}
	}
	m.windowShare = w
	return w
}
func (m *Manager) sharedWindowShareIfStarted() *windowShareWatcher {
	if m == nil {
		return nil
	}
	m.windowShareMu.Lock()
	defer m.windowShareMu.Unlock()
	return m.windowShare
}
func (m *Manager) closeSharedWindowShare() {
	if m == nil {
		return
	}
	m.windowShareMu.Lock()
	w := m.windowShare
	m.windowShare = nil
	m.windowShareMu.Unlock()
	if w != nil {
		w.close()
	}
}
func (m *Manager) handleWindowShareStopped(event windowShareStoppedEvent) {
	if m == nil || event.WindowID == 0 {
		return
	}
	var (
		canceledOps []*operation
		clearedOps  []*operation
	)
	m.computerUseMu.Lock()
	for op, windows := range m.computerUseWindows {
		if event.TaskID != "" && op.label != "" && op.label != event.TaskID {
			continue
		}
		if _, ok := windows[event.WindowID]; !ok {
			continue
		}
		delete(windows, event.WindowID)
		if len(windows) == 0 {
			delete(m.computerUseWindows, op)
			clearedOps = append(clearedOps, op)
		}
		if event.StoppedByUser {
			canceledOps = append(canceledOps, op)
		}
	}
	m.computerUseMu.Unlock()
	for _, op := range clearedOps {
		op.stopCuaOverlayIdleTimer()
	}
	for _, op := range canceledOps {
		op.stopCuaOverlayIdleTimer()
		if op.cancel != nil {
			op.cancel()
		}
	}
}
func (m *Manager) handleWindowSharePauseToggled(paused bool) {
	if m == nil {
		return
	}
	var ops []*operation
	m.computerUseMu.Lock()
	for op := range m.computerUseWindows {
		ops = append(ops, op)
	}
	m.computerUseMu.Unlock()
	for _, op := range ops {
		op.cuaOverlayMu.Lock()
		if op.pauseGate != nil {
			op.pauseGate.SetPaused(paused)
		}
		if paused {
			op.stopCuaOverlayIdleTimerLocked()
		} else {
			op.scheduleCuaOverlayIdleTimerLocked()
		}
		op.cuaOverlayMu.Unlock()
	}
}

// SetComputerAutomationEnabled gates future Computer Use tool advertisement and
// Cua session opens. Disabling immediately stops active Computer Use operations
// and terminates any embedded cua-driver child; re-enabling invalidates the
// tool catalog cache so subsequent turns restore Computer Use seamlessly.
func (m *Manager) SetComputerAutomationEnabled(enabled bool) {
	if m == nil {
		return
	}
	m.computerAutomationDisabled.Store(!enabled)
	m.catalogMu.Lock()
	m.cached = nil
	m.catalogMu.Unlock()
	if !enabled {
		m.StopAllComputerUse()
		_ = m.stopEmbeddedCuaService(false)
	}
}
