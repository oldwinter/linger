package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"runtime"
	"slices"
	"strings"
	"time"
)

func (c *cuaSession) hasWinKnown(pid any) bool {
	p, ok := asFloat64(pid)
	if !ok || p <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.winKnown != nil && c.winKnown[int(p)] != nil
}

// shouldProbeOwnedWindows avoids per-input list_windows round trips and false
// positives on sibling windows: it probes only on Windows and macOS, only
// after list_windows has established a baseline for pid, only for actions that
// can open dialogs, and only when the target window's readback was empty,
// unchanged, or reindexed.
func (c *cuaSession) shouldProbeOwnedWindows(platform, toolName string, pid any, readUnavailable, wasReindexed, wasUnchanged bool) bool {
	if (platform != "windows" && platform != "darwin") || !c.hasWinKnown(pid) {
		return false
	}
	switch toolName {
	case "click", "double_click", "press_key", "hotkey", "invoke_menu", "run_actions":
	default:
		return false
	}
	if platform == "windows" && (toolName == "hotkey" || toolName == "invoke_menu") {
		return true
	}
	return readUnavailable || wasReindexed || wasUnchanged
}

// recordWindowsKnown remembers ordinary (non-floating) window IDs per pid from
// list_windows or launch_app on Windows and macOS so post-input probes can
// detect newly spawned owned dialogs without false-positiving on pre-existing
// sibling windows. Floating layer-3 panels are tracked separately via
// recordPanelsKnown so unfiltered list_windows calls never erase their baseline.
func (c *cuaSession) recordWindowsKnown(name string, arguments map[string]any, result json.RawMessage) {
	if name != "list_windows" && name != "launch_app" {
		return
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			PID     float64         `json:"pid"`
			Windows *[]listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &listed) != nil || listed.IsError || listed.Structured.Windows == nil {
		return
	}
	filterPID, hasFilter := asFloat64(arguments["pid"])
	if !hasFilter && listed.Structured.PID > 0 {
		filterPID, hasFilter = listed.Structured.PID, true
	}
	appFilter, _ := arguments["app"].(string)
	isWin := c.targetOS() == "windows"
	partial := isWin && (name == "launch_app" || strings.TrimSpace(appFilter) != "")
	grouped := map[int]map[float64]bool{}
	if hasFilter && filterPID > 0 {
		grouped[int(filterPID)] = map[float64]bool{}
	}
	for _, item := range *listed.Structured.Windows {
		if item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer {
			continue
		}
		if runtime.GOOS == "darwin" && isHelperMacWindow(item) {
			continue
		}
		p := item.PID
		if p <= 0 && hasFilter {
			p = filterPID
		}
		if p <= 0 || item.WindowID <= 0 {
			continue
		}
		if isWin && isExcludedWindowsBackgroundWindow(item, windowsInspectWindow(int64(p), int64(item.WindowID))) {
			continue
		}
		if grouped[int(p)] == nil {
			grouped[int(p)] = map[float64]bool{}
		}
		grouped[int(p)][item.WindowID] = true
	}
	var goneByPID map[int][]float64
	c.mu.Lock()
	if c.winKnown == nil {
		c.winKnown = map[int]map[float64]bool{}
	}
	for pid, known := range grouped {
		if partial {
			c.mergeWinKnownLocked(pid, known)
			continue
		}
		if gone := c.replaceWinKnownLocked(pid, known); len(gone) > 0 {
			if goneByPID == nil {
				goneByPID = map[int][]float64{}
			}
			goneByPID[pid] = gone
		}
	}
	c.mu.Unlock()
	for pid, gone := range goneByPID {
		c.forgetWindows(pid, gone)
	}
}

func (c *cuaSession) mergeWinKnownLocked(pid int, known map[float64]bool) {
	if len(known) == 0 {
		if c.winKnown[pid] == nil {
			c.winKnown[pid] = map[float64]bool{}
		}
		return
	}
	if c.winKnown[pid] == nil {
		c.winKnown[pid] = maps.Clone(known)
		return
	}
	for wid := range known {
		c.winKnown[pid][wid] = true
	}
}

// replaceWinKnownLocked replaces c.winKnown[pid] with known and returns window
// IDs that disappeared since the previous snapshot so callers can prune their
// snapshot baselines after releasing c.mu.
func (c *cuaSession) replaceWinKnownLocked(pid int, known map[float64]bool) []float64 {
	var gone []float64
	for wid := range c.winKnown[pid] {
		if !known[wid] {
			gone = append(gone, wid)
		}
	}
	c.winKnown[pid] = known
	return gone
}

func listWindowsCount(result json.RawMessage) int {
	var parsed struct {
		Structured struct {
			Windows []json.RawMessage `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil {
		return 0
	}
	return len(parsed.Structured.Windows)
}

func (c *cuaSession) recordKnownModals(pid int, ids []uint32) {
	if pid <= 0 || len(ids) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.knownModals == nil {
		c.knownModals = map[int]map[float64]bool{}
	}
	set := c.knownModals[pid]
	if set == nil {
		set = map[float64]bool{}
		c.knownModals[pid] = set
	}
	for _, id := range ids {
		if id > 0 {
			set[float64(id)] = true
		}
	}
}

func (c *cuaSession) isKnownModal(pid int, wid float64) bool {
	if pid <= 0 || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.knownModals[pid][wid]
}

func (c *cuaSession) evictKnownModal(pid int, wid float64) {
	if pid <= 0 || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if set := c.knownModals[pid]; set != nil {
		delete(set, wid)
		if len(set) == 0 {
			delete(c.knownModals, pid)
		}
	}
}

func (c *cuaSession) isKnownOrdinaryWindow(pid int, wid float64) bool {
	if pid <= 0 || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.winKnown[pid][wid]
}

// isTargetModalPanel reports whether window is an active floating or modal
// panel of pid. When requireOnScreen is true (once pid is frontmost or before
// routing desktop-scoped keys in sendKeys), an ordered-out panel with
// OnScreen == false is refused and evicted from knownModals so keystrokes are
// never misdirected to the app's main document window.
//
// Targeted single-window lookupWindowDisplayInfo is gated to run only when
// modalPanels errored, window is a recorded knownModal, or window is not in
// c.winKnown[pid], avoiding an extra osascript fork on ordinary layer-0 windows.
func (c *cuaSession) isTargetModalPanel(ctx context.Context, pid, window any, requireOnScreen bool) bool {
	number, ok := pid.(float64)
	id, named := window.(float64)
	if !ok || !named || number <= 0 || id <= 0 {
		return false
	}
	pidInt := int(number)
	knownModal := c.isKnownModal(pidInt, id)
	knownOrdinary := c.isKnownOrdinaryWindow(pidInt, id)
	panels, err := modalPanels(c.authorizeMacAX(ctx, pidInt), pidInt)
	if err == nil {
		for _, panel := range panels {
			if panel.WindowID == id {
				if panelVisible(panel) && panelIsOverlay(panel) {
					return true
				}
				if requireOnScreen && knownModal {
					c.evictKnownModal(pidInt, id)
				}
				return false
			}
		}
		if requireOnScreen {
			if knownModal {
				c.evictKnownModal(pidInt, id)
			}
			return false
		}
		if knownOrdinary && !knownModal {
			return false
		}
	}
	if info, found := lookupWindowDisplayInfo(ctx, pidInt, id); found {
		if windowDisplayInfoIsOverlay(info, requireOnScreen) {
			return true
		}
	}
	if requireOnScreen && knownModal {
		c.evictKnownModal(pidInt, id)
	}
	return false
}

func (c *cuaSession) forgetWindows(pid int, windowIDs []float64) {
	if pid <= 0 {
		return
	}
	if len(windowIDs) > 0 {
		c.mu.Lock()
		if set := c.knownModals[pid]; set != nil {
			for _, wid := range windowIDs {
				delete(set, wid)
			}
			if len(set) == 0 {
				delete(c.knownModals, pid)
			}
		}
		if len(c.winFileDialogs) > 0 {
			for _, wid := range windowIDs {
				delete(c.winFileDialogs, fmt.Sprintf("%d:%d", pid, int64(wid)))
			}
		}
		c.mu.Unlock()
	}
	if c.snapshots == nil {
		return
	}
	for _, wid := range windowIDs {
		c.snapshots.forgetWindow(float64(pid), wid)
	}
}

// recordWindowsList records ordinary (non-floating) windows for a single pid
// (used by launch_app paths so launches establish the same baseline as
// list_windows).
func (c *cuaSession) recordWindowsList(pid int, windows []listedWindow) {
	if pid <= 0 {
		return
	}
	known := map[float64]bool{}
	for _, item := range windows {
		if item.WindowID <= 0 || item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer {
			continue
		}
		if runtime.GOOS == "darwin" && isHelperMacWindow(item) {
			continue
		}
		known[item.WindowID] = true
	}
	c.mu.Lock()
	if c.winKnown == nil {
		c.winKnown = map[int]map[float64]bool{}
	}
	gone := c.replaceWinKnownLocked(pid, known)
	c.mu.Unlock()
	c.forgetWindows(pid, gone)
}

// recordPanelsKnown records visible, named, non-helper macOS layer-3 floating
// panel IDs for pid. It must only be called when modalPanels succeeded for pid.
func (c *cuaSession) recordPanelsKnown(pid int, panels []modalPanel) {
	if pid <= 0 {
		return
	}
	known := map[float64]bool{}
	liveModals := map[float64]bool{}
	for _, panel := range panels {
		if isListableMacFloatingPanel(panel, pid, "") {
			known[panel.WindowID] = true
		}
		if panelVisible(panel) && panelIsModal(panel) && panel.WindowID > 0 {
			liveModals[panel.WindowID] = true
		}
	}
	c.mu.Lock()
	if c.panelKnown == nil {
		c.panelKnown = map[int]map[float64]bool{}
	}
	c.panelKnown[pid] = known
	if len(liveModals) == 0 {
		delete(c.knownModals, pid)
	} else {
		if c.knownModals == nil {
			c.knownModals = map[int]map[float64]bool{}
		}
		c.knownModals[pid] = liveModals
	}
	c.mu.Unlock()
}

// detectNewOwnedWindows checks whether a Windows or macOS input spawned a new
// visible window (or, on macOS, a named layer-3 floating panel) belonging to
// the same pid. Newly opened layer-0 windows on macOS are only returned in
// confirmedDialogIDs when Accessibility confirms modal/sheet semantics, so
// ui.app() never diverts input to an async ordinary document window.
func (c *cuaSession) detectNewOwnedWindows(ctx context.Context, platform string, pid, currentWindow, session any, preloaded panelProbeResult) ([]json.RawMessage, []uint32, panelProbeResult) {
	if platform != "windows" && platform != "darwin" {
		return nil, nil, preloaded
	}
	p, okP := asFloat64(pid)
	w, okW := asFloat64(currentWindow)
	if !okP || !okW || p <= 0 {
		return nil, nil, preloaded
	}
	c.mu.Lock()
	hasBaseline := c.winKnown != nil && c.winKnown[int(p)] != nil
	c.mu.Unlock()
	if !hasBaseline {
		return nil, nil, preloaded
	}
	data, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": map[string]any{"pid": p, "session": session}})
	if err != nil {
		return nil, nil, preloaded
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows *[]listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(data, &listed) != nil || listed.IsError || listed.Structured.Windows == nil {
		return nil, nil, preloaded
	}
	panelState := preloaded
	if platform == "darwin" && !panelState.attempted {
		panelState.attempted = true
		if panels, panelErr := modalPanels(c.authorizeMacAX(ctx, int(p)), int(p)); panelErr == nil {
			panelState.panels = panels
			panelState.ok = true
		}
	}
	var winTargetID windowsWindowIdentity
	var winCandIDs map[float64]windowsWindowIdentity
	if platform == "windows" {
		winTargetID = windowsInspectWindow(int64(p), int64(w))
		winCandIDs = make(map[float64]windowsWindowIdentity, len(*listed.Structured.Windows))
		for _, item := range *listed.Structured.Windows {
			if item.WindowID <= 0 || (item.PID > 0 && int(item.PID) != int(p)) {
				continue
			}
			winCandIDs[item.WindowID] = windowsInspectWindow(int64(p), int64(item.WindowID))
		}
	}
	c.mu.Lock()
	prev := c.winKnown[int(p)]
	var prevPanels map[float64]bool
	if c.panelKnown != nil {
		prevPanels = c.panelKnown[int(p)]
	}
	current := map[float64]bool{}
	var notes []json.RawMessage
	var newLayer0Candidates []listedWindow
	var windowsDialogIDs []uint32
	emitted := map[float64]bool{}
	driverFloating := map[float64]listedWindow{}
	for _, item := range *listed.Structured.Windows {
		if item.WindowID <= 0 {
			continue
		}
		if item.PID > 0 && int(item.PID) != int(p) {
			continue
		}
		if platform == "darwin" && isHelperMacWindow(item) {
			continue
		}
		var candID windowsWindowIdentity
		if platform == "windows" {
			candID = winCandIDs[item.WindowID]
			if isExcludedWindowsBackgroundWindow(item, candID) {
				continue
			}
		}
		if platform == "darwin" && item.Layer == floatingPanelLayer {
			if item.IsOnScreen && strings.TrimSpace(item.Title) != "" {
				driverFloating[item.WindowID] = item
			}
			continue
		}
		current[item.WindowID] = true
		if item.WindowID == w || !item.IsOnScreen {
			continue
		}
		if platform == "windows" && !isWindowsCandidateOwnedByTarget(candID, winTargetID, int64(w)) {
			continue
		}
		if prev != nil && !prev[item.WindowID] && !emitted[item.WindowID] {
			emitted[item.WindowID] = true
			note, _ := json.Marshal(map[string]string{
				"type": "text",
				"text": fmt.Sprintf("NEW_OWNED_WINDOW window_id=%d title=%q", int64(item.WindowID), item.Title),
			})
			notes = append(notes, note)
			if platform == "darwin" && item.Layer == 0 && strings.TrimSpace(item.Title) != "" {
				newLayer0Candidates = append(newLayer0Candidates, item)
			} else if platform == "windows" && isListableWindowsOwnedDialog(item, candID) {
				windowsDialogIDs = append(windowsDialogIDs, uint32(item.WindowID))
			}
		}
	}
	if platform == "darwin" && panelState.ok {
		currentPanels := map[float64]bool{}
		for _, panel := range panelState.panels {
			if !isListableMacFloatingPanel(panel, int(p), "") {
				continue
			}
			currentPanels[panel.WindowID] = true
			if panel.WindowID == w || emitted[panel.WindowID] {
				continue
			}
			if prevPanels != nil && !prevPanels[panel.WindowID] {
				emitted[panel.WindowID] = true
				note, _ := json.Marshal(map[string]string{
					"type": "text",
					"text": fmt.Sprintf("NEW_FLOATING_PANEL window_id=%v title=%q", panel.WindowID, panel.Title),
				})
				notes = append(notes, note)
			}
		}
		for wid, item := range driverFloating {
			if currentPanels[wid] {
				continue
			}
			currentPanels[wid] = true
			if wid == w || emitted[wid] {
				continue
			}
			if prevPanels != nil && !prevPanels[wid] {
				emitted[wid] = true
				note, _ := json.Marshal(map[string]string{
					"type": "text",
					"text": fmt.Sprintf("NEW_FLOATING_PANEL window_id=%v title=%q", wid, item.Title),
				})
				notes = append(notes, note)
			}
		}
		if c.panelKnown == nil {
			c.panelKnown = map[int]map[float64]bool{}
		}
		c.panelKnown[int(p)] = currentPanels
	}
	gone := c.replaceWinKnownLocked(int(p), current)
	c.mu.Unlock()
	c.forgetWindows(int(p), gone)

	confirmedDialogIDs := windowsDialogIDs
	for _, item := range newLayer0Candidates {
		if c.probeMacLayer0Modal(ctx, p, item.WindowID, session) {
			confirmedDialogIDs = append(confirmedDialogIDs, uint32(item.WindowID))
		}
	}
	return notes, confirmedDialogIDs, panelState
}

// probeMacLayer0Modal inspects a newly appeared layer-0 macOS window through
// cua-driver (which already holds Accessibility without macOS Automation) to
// confirm whether it is a modal dialog or sheet. Uses an unobserved shallow
// read so snapshot baselines are never overwritten.
func (c *cuaSession) probeMacLayer0Modal(ctx context.Context, pid, windowID float64, session any) bool {
	if c.client == nil || pid <= 0 || windowID <= 0 {
		return false
	}
	// Never probe an already-observed window: calling get_window_state in
	// cua-driver creates a new snapshot and invalidates the Agent's live tokens.
	if c.snapshots != nil && c.snapshots.hasBaseline(pid, windowID) {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()
	data, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                        pid,
			"window_id":                  windowID,
			"session":                    session,
			"include_screenshot":         false,
			"include_accessibility_tree": true,
			"tree_format":                "both",
			"max_depth":                  float64(1),
			"max_elements":               float64(32),
			"timeout_ms":                 float64(800),
		},
	})
	if err != nil {
		return false
	}
	return isMacModalWindowState(data)
}

func (c *cuaSession) findMacSheetHostWindow(ctx context.Context, baseArgs map[string]any, picked []listedWindow, triedOwner any) (float64, json.RawMessage) {
	if c.client == nil {
		return 0, nil
	}
	pid := baseArgs["pid"]
	type sheetMatch struct {
		wid float64
		res json.RawMessage
	}
	var matches []sheetMatch
	scanCtx, scanCancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer scanCancel()
	for _, item := range picked {
		if scanCtx.Err() != nil {
			break
		}
		if item.WindowID <= 0 || item.Layer != 0 || !item.IsOnScreen {
			continue
		}
		if item.WindowID == baseArgs["window_id"] || item.WindowID == triedOwner {
			continue
		}
		alreadyObserved := c.snapshots != nil && c.snapshots.hasBaseline(pid, item.WindowID)
		var (
			cand    json.RawMessage
			candErr error
		)
		if alreadyObserved {
			// Keep c.snapshots synchronized when inspecting an already-observed
			// sibling window so remap carries over any live element tokens on it.
			obsProbeArgs := map[string]any{
				"pid":                        pid,
				"window_id":                  item.WindowID,
				"session":                    baseArgs["session"],
				"include_screenshot":         false,
				"include_accessibility_tree": true,
				"tree_format":                "both",
				"timeout_ms":                 float64(windowRetryTimeoutMs),
			}
			probeCtx, cancel := context.WithTimeout(scanCtx, 1200*time.Millisecond)
			cand, candErr = c.client.request(probeCtx, "tools/call", map[string]any{"name": "get_window_state", "arguments": obsProbeArgs})
			cancel()
			if candErr != nil {
				c.snapshots.forgetWindow(pid, item.WindowID)
			}
		} else {
			probeArgs := maps.Clone(baseArgs)
			probeArgs["window_id"] = item.WindowID
			probeArgs["include_screenshot"] = false
			delete(probeArgs, "since")
			if probeArgs["max_depth"] == nil && probeArgs["query"] == nil {
				probeArgs["max_depth"] = float64(3)
				probeArgs["max_elements"] = float64(32)
				probeArgs["timeout_ms"] = float64(windowRetryTimeoutMs)
			}
			probeCtx, cancel := context.WithTimeout(scanCtx, 800*time.Millisecond)
			cand, candErr = c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{"name": "get_window_state", "arguments": probeArgs})
			cancel()
		}
		if candErr != nil || failed(cand) || !isMacSheetHostState(cand) {
			continue
		}
		matches = append(matches, sheetMatch{wid: item.WindowID, res: cand})
		if len(matches) > 1 {
			return 0, nil
		}
	}
	if len(matches) != 1 {
		return 0, nil
	}
	winner := matches[0]
	obsArgs := maps.Clone(baseArgs)
	obsArgs["window_id"] = winner.wid
	obs, obsErr := c.client.request(ctx, "tools/call", map[string]any{"name": "get_window_state", "arguments": obsArgs})
	if obsErr == nil && !failed(obs) {
		return winner.wid, obs
	}
	if obsErr != nil && c.snapshots != nil {
		c.snapshots.forgetWindow(pid, winner.wid)
	}
	return winner.wid, winner.res
}

func (c *cuaSession) probeMacSheetHostForUnresolvedWindow(ctx context.Context, pid, unresolvedWid, session any) float64 {
	if c.client == nil {
		return 0
	}
	p, okP := asFloat64(pid)
	uWid, okW := asFloat64(unresolvedWid)
	if !okP || !okW || p <= 0 || uWid <= 0 {
		return 0
	}
	c.mu.Lock()
	var knownWids []float64
	if c.winKnown != nil {
		for wid := range c.winKnown[int(p)] {
			if wid > 0 && wid != uWid {
				knownWids = append(knownWids, wid)
			}
		}
	}
	c.mu.Unlock()
	if len(knownWids) == 0 {
		return 0
	}
	slices.Sort(knownWids)
	var matchedWid float64
	scanCtx, scanCancel := context.WithTimeout(ctx, 2000*time.Millisecond)
	defer scanCancel()
	for _, candWid := range knownWids {
		if scanCtx.Err() != nil {
			break
		}
		if c.isWindowOffscreen(candWid) || c.isWindowOtherSpace(candWid) {
			continue
		}
		alreadyObserved := c.snapshots != nil && c.snapshots.hasBaseline(p, candWid)
		var (
			data     json.RawMessage
			probeErr error
		)
		if alreadyObserved {
			probeCtx, cancel := context.WithTimeout(scanCtx, 1000*time.Millisecond)
			data, probeErr = c.client.request(probeCtx, "tools/call", map[string]any{
				"name": "get_window_state",
				"arguments": map[string]any{
					"pid":                        pid,
					"window_id":                  candWid,
					"session":                    session,
					"include_screenshot":         false,
					"include_accessibility_tree": true,
					"tree_format":                "both",
					"timeout_ms":                 float64(1000),
				},
			})
			cancel()
			if probeErr != nil {
				c.snapshots.forgetWindow(p, candWid)
			}
		} else {
			probeCtx, cancel := context.WithTimeout(scanCtx, 600*time.Millisecond)
			data, probeErr = c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
				"name": "get_window_state",
				"arguments": map[string]any{
					"pid":                        pid,
					"window_id":                  candWid,
					"session":                    session,
					"include_screenshot":         false,
					"include_accessibility_tree": true,
					"tree_format":                "both",
					"max_depth":                  float64(2),
					"max_elements":               float64(32),
					"timeout_ms":                 float64(600),
				},
			})
			cancel()
		}
		if probeErr == nil && isMacSheetHostState(data) {
			if matchedWid > 0 {
				return 0
			}
			matchedWid = candWid
		}
	}
	return matchedWid
}

func (c *cuaSession) windowHasUnresolvedAXUnobserved(ctx context.Context, pid any, windowID float64, session any) bool {
	if c.client == nil {
		return false
	}
	// An already-observed window with a recorded resolved AX snapshot is never
	// ax_window_unresolved; avoid re-snapshotting it and invalidating live tokens.
	if c.snapshots != nil && c.snapshots.hasBaseline(pid, windowID) && !c.isWindowAXUnresolved(windowID) {
		return false
	}
	probeBudget := 800 * time.Millisecond
	timeoutMS := 500
	if c.uiFeatures().SaveV2 {
		probeBudget = 1800 * time.Millisecond
		timeoutMS = 1500
	}
	probeCtx, cancel := context.WithTimeout(ctx, probeBudget)
	defer cancel()
	if c.uiFeatures().SaveV2 {
		if deadline, ok := probeCtx.Deadline(); ok {
			rem := int(time.Until(deadline).Milliseconds())
			if rem <= 0 {
				return false
			}
			if rem < timeoutMS {
				timeoutMS = rem
			}
		}
	}
	if session == nil {
		session = c.label
	}
	result, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
		"name": "get_window_state",
		"arguments": map[string]any{
			"pid":                pid,
			"window_id":          windowID,
			"include_screenshot": false,
			"max_depth":          1,
			"max_elements":       5,
			"timeout_ms":         timeoutMS,
			"session":            session,
		},
	})
	if c.snapshots != nil {
		c.snapshots.forgetWindow(pid, windowID)
	}
	if err != nil {
		return false
	}
	var state struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Degraded string            `json:"degraded_reason"`
			Tree     string            `json:"tree_markdown"`
			Elements []json.RawMessage `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &state) != nil || state.IsError {
		return false
	}
	if state.Structured.Degraded == "ax_window_unresolved" {
		return true
	}
	// On macOS 26+, out-of-process ViewBridge NSSavePanel/NSOpenPanel sheets can
	// present an empty 0-element Layer-0 shell window above the host window
	// without setting degraded_reason="ax_window_unresolved". The caller still
	// verifies windowHostsAttachedSheet(target) before allowing input.
	return c.uiFeatures().SaveV2 && len(state.Structured.Elements) == 0 && strings.TrimSpace(state.Structured.Tree) == ""
}

func (c *cuaSession) windowHostsAttachedSheet(ctx context.Context, pid, windowID float64, session any) bool {
	if c.client == nil || pid <= 0 || windowID <= 0 {
		return false
	}
	if session == nil {
		session = c.label
	}
	if !c.uiFeatures().SaveV2 {
		probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
		defer cancel()
		data, err := c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
			"name": "get_window_state",
			"arguments": map[string]any{
				"pid":                        pid,
				"window_id":                  windowID,
				"session":                    session,
				"include_screenshot":         false,
				"include_accessibility_tree": true,
				"tree_format":                "both",
				"max_depth":                  float64(3),
				"timeout_ms":                 float64(800),
			},
		})
		if c.snapshots != nil {
			c.snapshots.forgetWindow(pid, windowID)
		}
		return err == nil && !failed(data) && isMacSheetHostState(data)
	}
	// AXSheet is a depth-1 child of AXWindow; keep the probe shallow and give
	// macOS XPC ViewBridge sheets enough time to respond.
	probeCtx, cancel := context.WithTimeout(ctx, 2800*time.Millisecond)
	defer cancel()
	probe := func(maxDepth, maxElements float64) (json.RawMessage, error) {
		timeoutMS := float64(2500)
		if deadline, ok := probeCtx.Deadline(); ok {
			rem := float64(time.Until(deadline).Milliseconds())
			if rem <= 0 {
				return nil, context.DeadlineExceeded
			}
			if rem < timeoutMS {
				timeoutMS = rem
			}
		}
		args := map[string]any{
			"pid":                        pid,
			"window_id":                  windowID,
			"session":                    session,
			"include_screenshot":         false,
			"include_accessibility_tree": true,
			"tree_format":                "both",
			"max_depth":                  maxDepth,
			"timeout_ms":                 timeoutMS,
		}
		if maxElements > 0 {
			args["max_elements"] = maxElements
		}
		return c.client.requestUnobserved(probeCtx, "tools/call", map[string]any{
			"name":      "get_window_state",
			"arguments": args,
		})
	}
	data, err := probe(2, 32)
	matched := err == nil && !failed(data) && isMacSheetHostState(data)
	if !matched && err == nil && !failed(data) && probeCtx.Err() == nil {
		// Wide document windows (e.g. TextEdit's AXRuler + toolbar) can fill 32
		// depth-2 nodes before reaching a direct-child AXSheet; re-probe depth-1
		// children without an element cap within the same budget.
		if shallow, shallowErr := probe(1, 0); shallowErr == nil && !failed(shallow) {
			matched = isMacSheetHostState(shallow)
		}
	}
	// The shallow unobserved probe replaces cua-driver's window snapshot without
	// recording full rows in c.snapshots; drop the baseline so the immediate
	// post-input withWindowState performs a clean full read instead of diffing
	// against an unrecorded snapshot_id.
	if c.snapshots != nil {
		c.snapshots.forgetWindow(pid, windowID)
	}
	return matched
}

func (c *cuaSession) verifiedAttachedSheetAboveTarget(ctx context.Context, pid float64, windows []listedWindow, targetIdx int, top *listedWindow, session any) (bool, map[float64]bool) {
	if c.client == nil || targetIdx < 0 || targetIdx >= len(windows) {
		return false, nil
	}
	target := windows[targetIdx]
	if target.Layer != 0 || !target.IsOnScreen {
		return false, nil
	}
	verifyCtx := ctx
	if c.uiFeatures().SaveV2 {
		var verifyCancel context.CancelFunc
		verifyCtx, verifyCancel = context.WithTimeout(ctx, 4500*time.Millisecond)
		defer verifyCancel()
	}
	checkedTop := top == nil || top.Layer == floatingPanelLayer
	var unresolved map[float64]bool
	for i, w := range windows {
		if w.WindowID == target.WindowID || !w.IsOnScreen {
			continue
		}
		isAbove := (top != nil && w.WindowID == top.WindowID) || w.ZIndex > target.ZIndex || (w.ZIndex == target.ZIndex && i < targetIdx)
		if !isAbove {
			continue
		}
		if top != nil && w.WindowID == top.WindowID {
			checkedTop = true
		}
		if w.Layer == floatingPanelLayer {
			continue
		}
		if verifyCtx.Err() != nil || w.Layer != 0 || !c.windowHasUnresolvedAXUnobserved(verifyCtx, pid, w.WindowID, session) {
			return false, nil
		}
		if unresolved == nil {
			unresolved = map[float64]bool{}
		}
		unresolved[w.WindowID] = true
	}
	if !checkedTop || len(unresolved) == 0 {
		return false, nil
	}
	if verifyCtx.Err() != nil || !c.windowHostsAttachedSheet(verifyCtx, pid, target.WindowID, session) {
		return false, nil
	}
	return true, unresolved
}

// includeAppWindow keeps ordinary windows (Layer == 0, excluding tiny helper
// overlays when bounds are reported) plus on-screen floating utility and modal
// panels (NSFloatingWindowLevel = 3, NSModalPanelWindowLevel = 8) larger than
// 40x40, while excluding menu bars, status items (Layer >= 24), and internal
// helper windows.
func includeAppWindow(item listedWindow) bool {
	if isHelperMacWindow(item) {
		return false
	}
	if item.Layer == 0 {
		return true
	}
	return (item.Layer == floatingPanelLayer || item.Layer == modalPanelLayer) && item.IsOnScreen && item.Bounds.Width > minVisiblePanelSide && item.Bounds.Height > minVisiblePanelSide
}

func (c *cuaSession) recordMacVisibility(vis macWindowVisibility) {
	if len(vis.offscreen) == 0 && len(vis.otherSpace) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.offscreen == nil {
		c.offscreen = map[uint32]bool{}
	}
	if c.otherSpace == nil {
		c.otherSpace = map[uint32]bool{}
	}
	for id, isOff := range vis.offscreen {
		if isOff {
			c.offscreen[id] = true
		} else {
			delete(c.offscreen, id)
		}
	}
	for id, isOther := range vis.otherSpace {
		if isOther {
			c.otherSpace[id] = true
			delete(c.offscreen, id)
		} else {
			delete(c.otherSpace, id)
		}
	}
}

func (c *cuaSession) recordWindowSpaceState(windows []listedWindow) {
	if runtime.GOOS != "darwin" || len(windows) == 0 {
		return
	}
	vis := macWindowVisibility{
		offscreen:  make(map[uint32]bool, len(windows)),
		otherSpace: make(map[uint32]bool, len(windows)),
	}
	for _, item := range windows {
		if item.WindowID <= 0 || isHelperMacWindow(item) {
			continue
		}
		wid := uint32(item.WindowID)
		other := isOtherSpaceWindow(item)
		vis.otherSpace[wid] = other
		vis.offscreen[wid] = !item.IsOnScreen && !other
	}
	c.recordMacVisibility(vis)
}

func (c *cuaSession) isWindowOffscreen(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.offscreen[uint32(wid)]
}

func (c *cuaSession) isWindowOtherSpace(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.otherSpace[uint32(wid)]
}

func (c *cuaSession) clearWindowOtherSpace(windowID any) {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.otherSpace, uint32(wid))
	delete(c.offscreen, uint32(wid))
}

func (c *cuaSession) setWindowAXUnresolved(windowID any, unresolved bool) {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if unresolved {
		if c.axUnresolved == nil {
			c.axUnresolved = map[uint32]bool{}
		}
		c.axUnresolved[uint32(wid)] = true
		return
	}
	delete(c.axUnresolved, uint32(wid))
}

func (c *cuaSession) isWindowAXUnresolved(windowID any) bool {
	wid, ok := asFloat64(windowID)
	if !ok || wid <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.axUnresolved[uint32(wid)]
}

func (c *cuaSession) setCoordScale(pid, windowID any, scale windowCoordScale) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.coordScales == nil {
		c.coordScales = map[string]windowCoordScale{}
	}
	if scale.scaleX <= 0 || scale.scaleY <= 0 {
		delete(c.coordScales, key)
		return
	}
	c.coordScales[key] = scale
}

func (c *cuaSession) coordScaleFor(pid, windowID any) (windowCoordScale, bool) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return windowCoordScale{1, 1}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	scale, ok := c.coordScales[key]
	return scale, ok
}

func (c *cuaSession) setLogicalScale(pid, windowID any, scale logicalWindowScale) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.logicalScales == nil {
		c.logicalScales = map[string]logicalWindowScale{}
	}
	if scale.scaleX <= 0 || scale.scaleY <= 0 || scale.winW <= 0 || scale.winH <= 0 {
		delete(c.logicalScales, key)
		return
	}
	c.logicalScales[key] = scale
}

func (c *cuaSession) logicalScaleFor(pid, windowID any, winW, winH float64) (float64, float64, bool) {
	key := windowSnapshotKey(pid, windowID)
	if key == "" {
		return 0, 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	scale, ok := c.logicalScales[key]
	if !ok || scale.scaleX <= 0 || scale.scaleY <= 0 {
		return 0, 0, false
	}
	if winW > 0 && winH > 0 {
		if scale.winW <= 0 || scale.winH <= 0 || math.Abs(scale.winW-winW) > 2 || math.Abs(scale.winH-winH) > 2 {
			return 0, 0, false
		}
	}
	return scale.scaleX, scale.scaleY, true
}

var windowPointerTools = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"move_cursor":  true,
	"drag":         true,
	"scroll":       true,
}

func (c *cuaSession) invalidateSnapshotsAfterPause() {
	if c == nil {
		return
	}
	if c.snapshots != nil {
		c.snapshots.invalidateAll()
	}
	c.mu.Lock()
	clear(c.panelCache)
	clear(c.sheetHostActive)
	c.mu.Unlock()
}

func (c *cuaSession) markSheetHost(pid, window any) {
	if c == nil {
		return
	}
	pVal, okP := asFloat64(pid)
	wVal, okW := asFloat64(window)
	if !okP || !okW || pVal <= 0 || wVal <= 0 {
		return
	}
	c.mu.Lock()
	if c.sheetHostActive == nil {
		c.sheetHostActive = map[uint32]int{}
	}
	c.sheetHostActive[uint32(wVal)] = int(pVal)
	c.mu.Unlock()
}

func (c *cuaSession) clearSheetHost(window any) {
	if c == nil {
		return
	}
	wVal, okW := asFloat64(window)
	if !okW || wVal <= 0 {
		return
	}
	c.mu.Lock()
	delete(c.sheetHostActive, uint32(wVal))
	c.mu.Unlock()
}

func (c *cuaSession) isSheetHost(pid, window any) bool {
	if c == nil {
		return false
	}
	pVal, okP := asFloat64(pid)
	wVal, okW := asFloat64(window)
	if !okP || !okW || pVal <= 0 || wVal <= 0 {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sheetHostActive[uint32(wVal)] == int(pVal)
}

func isMacFileSheetHotkey(toolName string, arguments map[string]any) bool {
	if toolName != "hotkey" {
		return false
	}
	rawKeys, ok := arguments["keys"].([]any)
	if !ok || len(rawKeys) < 2 || len(rawKeys) > 3 {
		return false
	}
	hasCmd := false
	hasShift := false
	mainKey := ""
	for _, k := range rawKeys {
		s, ok := k.(string)
		if !ok {
			return false
		}
		low := strings.ToLower(strings.TrimSpace(s))
		switch low {
		case "cmd", "command", "super", "meta":
			hasCmd = true
		case "shift":
			hasShift = true
		default:
			if mainKey != "" {
				return false
			}
			mainKey = low
		}
	}
	if !hasCmd {
		return false
	}
	if !hasShift {
		return mainKey == "s" || mainKey == "o" || mainKey == "p"
	}
	return mainKey == "s" || mainKey == "g"
}

func isMacNewWindowHotkey(toolName string, arguments map[string]any) bool {
	if toolName != "hotkey" {
		return false
	}
	rawKeys, ok := arguments["keys"].([]any)
	if !ok || len(rawKeys) < 2 || len(rawKeys) > 3 {
		return false
	}
	hasCmd := false
	hasN := false
	for _, k := range rawKeys {
		s, ok := k.(string)
		if !ok {
			return false
		}
		low := strings.ToLower(strings.TrimSpace(s))
		if low == "cmd" || low == "command" || low == "super" || low == "meta" {
			hasCmd = true
		} else if low == "n" {
			hasN = true
		}
	}
	return hasCmd && hasN
}

func (c *cuaSession) notifyPiPActivity(name string, arguments map[string]any) {
	if c == nil || c.windowShare == nil || !windowPointerTools[name] || !c.uiFeatures().PiP {
		return
	}
	var windowID uint32
	if rawWin, ok := asFloat64(arguments["window_id"]); ok && rawWin > 0 {
		windowID = uint32(rawWin)
	}
	if windowID == 0 {
		return
	}
	if token, ok := arguments["element_token"].(string); ok && token != "" && c.snapshots != nil {
		if nx, ny, sx, sy, found := c.snapshots.elementScreenCenter(token); found {
			c.windowShare.sendActivityForTask(c.windowShareTaskID(), windowID, name, nx, ny, sx, sy, true)
			return
		}
	}
	if x, okX := asFloat64(arguments["x"]); okX {
		if y, okY := asFloat64(arguments["y"]); okY && c.snapshots != nil {
			if winX, winY, winW, winH, found := c.snapshots.windowBounds(arguments["pid"], arguments["window_id"]); found && winW > 0 && winH > 0 {
				nx := math.Max(0, math.Min(1, x/winW))
				ny := math.Max(0, math.Min(1, y/winH))
				c.windowShare.sendActivityForTask(c.windowShareTaskID(), windowID, name, nx, ny, winX+x, winY+y, true)
			}
		}
	}
}

func (c *cuaSession) scalePointerArgs(name string, arguments map[string]any) {
	if !windowPointerTools[name] {
		return
	}
	pid := arguments["pid"]
	windowID := arguments["window_id"]
	if pid == nil || windowID == nil {
		if target, ok := arguments["target"].(map[string]any); ok && target["kind"] == "window" {
			if pid == nil {
				pid = target["pid"]
			}
			if windowID == nil {
				windowID = target["window_id"]
			}
		}
	}
	scale, ok := c.coordScaleFor(pid, windowID)
	if !ok || (scale.scaleX == 1 && scale.scaleY == 1) {
		return
	}
	scalePair := func(kx, ky string) {
		x, okX := asFloat64(arguments[kx])
		y, okY := asFloat64(arguments[ky])
		if !okX || !okY {
			return
		}
		arguments[kx] = float64(int(x*scale.scaleX + 0.5))
		arguments[ky] = float64(int(y*scale.scaleY + 0.5))
	}
	scalePair("x", "y")
	scalePair("from_x", "from_y")
	scalePair("to_x", "to_y")
	scalePair("end_x", "end_y")
}

func (c *cuaSession) restoreFocusIfStolenWithLeaseRev(ctx context.Context, prevFrontPID, targetPID int, leaseToken uint64, opID string, expectedRev uint64) {
	c.restoreFocusIfStolenForLeaseOS(ctx, runtime.GOOS, prevFrontPID, targetPID, leaseToken, opID, expectedRev, true)
}

func (c *cuaSession) restoreFocusIfStolenForOS(ctx context.Context, goos string, prevFrontPID, targetPID int) {
	var opID string
	var leaseToken uint64
	if c.op != nil {
		opID = c.op.humanTakeoverOpID()
		leaseToken = c.op.humanTakeoverLeaseToken()
	}
	c.restoreFocusIfStolenForLeaseOS(ctx, goos, prevFrontPID, targetPID, leaseToken, opID, 0, false)
}

func (c *cuaSession) restoreFocusIfStolenForLeaseOS(ctx context.Context, goos string, prevFrontPID, targetPID int, leaseToken uint64, opID string, expectedRev uint64, hasExpectedRev bool) {
	if goos != "darwin" || prevFrontPID <= 0 || targetPID <= 0 || prevFrontPID == targetPID {
		return
	}
	ht := c.humanTakeover()
	preRev := expectedRev
	if ht != nil {
		if ht.IsPausedForLease(leaseToken, opID) || ht.IsStoppedForLease(leaseToken, opID) || ht.IsMonitorPendingStart() {
			return
		}
		if hasExpectedRev {
			if ht.LeaseRevision(leaseToken, opID) != expectedRev {
				return
			}
		} else {
			preRev = ht.LeaseRevision(leaseToken, opID)
		}
	}
	c.mu.Lock()
	leased := c.leased
	c.mu.Unlock()
	if leased == targetPID && (isLingerHostApp(ctx, prevFrontPID) || c.isOwnedBrowserPID(ctx, prevFrontPID)) {
		// targetPID is already this session's actively leased foreground app
		// and prevFrontPID was Linger or our own managed browser, not a user
		// app takeover; do not push targetPID away and poison our own lease.
		return
	}
	currentFront, err := frontmostPID(ctx)
	if err != nil || currentFront != targetPID {
		return
	}
	// Leaf check AFTER frontmostPID query and immediately BEFORE activateAppPID
	// so human takeover — including a fast KeepControl + ResumeNow cycle after
	// input dispatch or during the frontmostPID query — never gets overridden
	// by a stale focus restoration.
	if ht != nil && (ht.IsPausedForLease(leaseToken, opID) || ht.IsStoppedForLease(leaseToken, opID) || ht.IsMonitorPendingStart() || ht.LeaseRevision(leaseToken, opID) != preRev) {
		return
	}
	activateAppPID(ctx, prevFrontPID)
}

// appWindows lists an app's ordinary windows and floating panels, front first.
func (c *cuaSession) appWindows(ctx context.Context, pid any) ([]listedWindow, error) {
	result, err := c.client.request(ctx, "tools/call", map[string]any{"name": "list_windows", "arguments": map[string]any{"pid": pid, "session": c.label}})
	if err != nil {
		return nil, err
	}
	var listed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			Windows []listedWindow `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(result, &listed); err != nil {
		return nil, err
	}
	if listed.IsError {
		return nil, errors.New("list_windows returned an error")
	}
	windows := slices.DeleteFunc(listed.Structured.Windows, func(item listedWindow) bool { return !includeAppWindow(item) })
	c.recordWindowSpaceState(windows)
	// Prefer current-Space visible windows first, then open other-Space windows,
	// then minimized or hidden windows.
	slices.SortStableFunc(windows, func(a, b listedWindow) int {
		if ra, rb := windowVisibilityRank(a), windowVisibilityRank(b); ra != rb {
			return rb - ra
		}
		return b.ZIndex - a.ZIndex
	})
	return windows, nil
}
