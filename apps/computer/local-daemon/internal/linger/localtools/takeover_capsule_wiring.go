package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const maxTrackedTakeoverBoundaries = 32

var (
	// Matches concise AX summary lines produced by CUA observations, e.g.
	// `[12] AXButton "Apply Filter" [enabled]` or `[4] AXSecureTextField "Password"`.
	observedAXRowPattern = regexp.MustCompile(`^\s*(?:\[\d+\]\s*)?([A-Za-z][A-Za-z0-9_.:-]{1,48})\s+"([^"]{1,160})"`)
	// Matches optional bracketed state tags like `[selected]` / `[checked]` / `[expanded]`.
	observedAXStatePattern = regexp.MustCompile(`\[(selected|checked|unchecked|expanded|collapsed|active|disabled|enabled|focused|secure)\]`)
	// Matches leading window header like `Window "BI Report"` or `window="BI Report"`.
	observedWindowHeaderPattern = regexp.MustCompile(`(?i)(?:^|\n)\s*window(?:\s+title)?\s*(?:=|:|\s)\s*"([^"\n]{1,160})"`)
)

func sanitizeHintAgentSegment(agentID string) string {
	trimmed := strings.TrimSpace(agentID)
	if trimmed == "" {
		return "default"
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), 64))
	for _, r := range trimmed {
		if b.Len() >= 64 {
			break
		}
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}

func isSafeWorkspaceDirPath(dir string) bool {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return false
	}
	if strings.Contains(trimmed, "\x00") {
		return false
	}
	clean := filepath.Clean(trimmed)
	for _, seg := range strings.Split(clean, string(filepath.Separator)) {
		if seg == ".." {
			return false
		}
	}
	return true
}

func (m *Manager) resolveTakeoverHintsWorkspaceDir(op uiruntime.HumanTakeoverOperation) string {
	if isSafeWorkspaceDirPath(op.WorkspaceDir) {
		return filepath.Clean(strings.TrimSpace(op.WorkspaceDir))
	}
	if m == nil {
		return ""
	}
	// Check active operations for a matching agent/room workspace if omitted.
	if op.OperationID != "" || op.AgentID != "" || op.RoomID != "" {
		m.mu.Lock()
		for candidate := range m.operations {
			if candidate == nil || candidate.closing {
				continue
			}
			if op.OperationID != "" && candidate.humanTakeoverOpID() == op.OperationID {
				if dir := strings.TrimSpace(candidate.spec.ContextWorkspaceDir()); isSafeWorkspaceDirPath(dir) {
					m.mu.Unlock()
					return filepath.Clean(dir)
				}
			}
			if op.AgentID != "" && strings.TrimSpace(candidate.spec.AgentID) == op.AgentID {
				if dir := strings.TrimSpace(candidate.spec.ContextWorkspaceDir()); isSafeWorkspaceDirPath(dir) {
					m.mu.Unlock()
					return filepath.Clean(dir)
				}
			}
		}
		m.mu.Unlock()
	}
	if strings.TrimSpace(m.options.StateDirectory) == "" {
		return ""
	}
	return filepath.Join(
		m.options.StateDirectory,
		"computer-tools",
		"cua-hints",
		sanitizeHintAgentSegment(op.AgentID),
	)
}

func (m *Manager) recordObservedTakeoverBoundary(opID string, snap uiruntime.TakeoverBoundarySnapshot) {
	if m == nil {
		return
	}
	sanitized := uiruntime.SanitizeTakeoverBoundarySnapshot(snap)
	if sanitized.AppBundleID == "" && sanitized.WindowTitle == "" && !sanitized.IsSecureFocused && !sanitized.HasSecureElement && !sanitized.IsPrivateWindow {
		return
	}
	key := strings.TrimSpace(opID)
	if key == "" {
		key = "_latest"
	}
	m.takeoverBoundaryMu.Lock()
	if m.takeoverBoundaries == nil {
		m.takeoverBoundaries = map[string]uiruntime.TakeoverBoundarySnapshot{}
	}
	if len(m.takeoverBoundaries) >= maxTrackedTakeoverBoundaries {
		clear(m.takeoverBoundaries)
	}
	m.takeoverBoundaries[key] = sanitized
	m.takeoverBoundaries["_latest"] = sanitized
	m.takeoverBoundaryMu.Unlock()
}

func (m *Manager) captureTakeoverBoundarySnapshot(
	ctx context.Context,
	op uiruntime.HumanTakeoverOperation,
) (uiruntime.TakeoverBoundarySnapshot, error) {
	if m == nil {
		return uiruntime.TakeoverBoundarySnapshot{}, nil
	}
	if m.options.HumanTakeoverBoundarySnapshotter != nil {
		return m.options.HumanTakeoverBoundarySnapshotter(ctx, op)
	}
	m.takeoverBoundaryMu.Lock()
	cached, hasCached := m.takeoverBoundaries[strings.TrimSpace(op.OperationID)]
	if !hasCached {
		cached, hasCached = m.takeoverBoundaries["_latest"]
	}
	m.takeoverBoundaryMu.Unlock()

	live, hasLive := probeLiveForegroundBoundary(ctx)
	if hasLive {
		live = uiruntime.SanitizeTakeoverBoundarySnapshot(live)
		if !hasCached {
			return live, nil
		}
		sameApp := strings.EqualFold(strings.TrimSpace(live.AppBundleID), strings.TrimSpace(cached.AppBundleID))
		if !sameApp && strings.TrimSpace(live.AppBundleID) != "" {
			// User switched foreground apps during takeover (e.g. to a
			// password manager, banking app, or Privacy Shield excluded app).
			// Return live boundary directly so the privacy fuse evaluates the
			// actual active app instead of stale pre-takeover CUA context.
			return live, nil
		}
		merged := cached
		if live.AppBundleID != "" && merged.AppBundleID == "" {
			merged.AppBundleID = live.AppBundleID
		}
		if live.AppName != "" && merged.AppName == "" {
			merged.AppName = live.AppName
		}
		if live.IsSecureFocused {
			merged.IsSecureFocused = true
		}
		if live.HasSecureElement {
			merged.HasSecureElement = true
		}
		if live.IsPrivateWindow {
			merged.IsPrivateWindow = true
		}
		if live.WindowTitle != "" {
			if !strings.EqualFold(strings.TrimSpace(live.WindowTitle), strings.TrimSpace(cached.WindowTitle)) {
				// Window/tab changed (e.g. Incognito/Private window or navigated
				// view): drop stale AX elements from the previous window.
				merged.Elements = nil
			}
			merged.WindowTitle = live.WindowTitle
		}
		return merged, nil
	}
	if hasCached {
		return cached, nil
	}
	return uiruntime.TakeoverBoundarySnapshot{}, nil
}

func (m *Manager) handleHumanTakeoverHintsRequest(w http.ResponseWriter, r *http.Request, subpath string) {
	if m == nil || m.humanTakeover == nil {
		writeOpenKitchenError(w, http.StatusServiceUnavailable, "HUMAN_TAKEOVER_UNAVAILABLE", "Human takeover controller is unavailable")
		return
	}
	switch subpath {
	case "/human-takeover/hints":
		if r.Method != http.MethodGet {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		agentID := strings.TrimSpace(r.URL.Query().Get("agent_id"))
		workspaceDir := strings.TrimSpace(r.URL.Query().Get("workspace_dir"))
		if workspaceDir != "" && !isSafeWorkspaceDirPath(workspaceDir) {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Invalid workspace directory path")
			return
		}
		resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
			AgentID:      agentID,
			WorkspaceDir: workspaceDir,
		})
		hints, err := uiruntime.NewCUAHintsStore(resolved).List()
		if err != nil {
			code := uiruntime.ErrorCode(err)
			if code == "" {
				code = "HINTS_LIST_FAILED"
			}
			writeOpenKitchenError(w, http.StatusBadRequest, code, err.Error())
			return
		}
		if hints == nil {
			hints = []uiruntime.CUAHintEntry{}
		}
		writeOpenKitchenOK(w, map[string]any{
			"hints":     hints,
			"max_hints": uiruntime.MaxCUAHintsPerWorkspace,
		})
		return

	case "/human-takeover/hints/remember":
		if r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			CapsuleID    string `json:"capsule_id"`
			RoomID       string `json:"room_id,omitempty"`
			WorkspaceDir string `json:"workspace_dir,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		ws := strings.TrimSpace(req.WorkspaceDir)
		if ws != "" && !isSafeWorkspaceDirPath(ws) {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Invalid workspace directory path")
			return
		}
		saved, _, err := m.humanTakeover.RememberTakeoverCapsule(req.CapsuleID, req.RoomID, ws)
		if err != nil {
			code := uiruntime.ErrorCode(err)
			if code == "" {
				code = "HINT_REMEMBER_FAILED"
			}
			status := http.StatusBadRequest
			switch {
			case errors.Is(err, uiruntime.ErrCapsuleNotFound):
				status = http.StatusNotFound
			case errors.Is(err, uiruntime.ErrCapsuleSensitiveSkipped), errors.Is(err, uiruntime.ErrCUAHintSensitive):
				status = http.StatusForbidden
			}
			writeOpenKitchenErrorWithData(w, status, code, err.Error(), m.openKitchen.Snapshot(false, 0))
			return
		}
		writeOpenKitchenOK(w, map[string]any{
			"hint":     saved,
			"snapshot": m.openKitchen.Snapshot(false, 0),
		})
		return

	case "/human-takeover/hints/dismiss":
		if r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			CapsuleID string `json:"capsule_id,omitempty"`
			RoomID    string `json:"room_id,omitempty"`
		}
		if !decodeOpenKitchenBody(w, r, &req) {
			return
		}
		cleared, _ := m.humanTakeover.DismissTakeoverCapsule(req.CapsuleID, req.RoomID)
		writeOpenKitchenOK(w, map[string]any{
			"dismissed": cleared,
			"snapshot":  m.openKitchen.Snapshot(false, 0),
		})
		return

	case "/human-takeover/hints/delete":
		if r.Method != http.MethodPost && r.Method != http.MethodDelete {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			HintID       string `json:"hint_id,omitempty"`
			ClearAll     bool   `json:"clear_all,omitempty"`
			AgentID      string `json:"agent_id,omitempty"`
			WorkspaceDir string `json:"workspace_dir,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		ws := strings.TrimSpace(req.WorkspaceDir)
		if ws != "" && !isSafeWorkspaceDirPath(ws) {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Invalid workspace directory path")
			return
		}
		resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
			AgentID:      strings.TrimSpace(req.AgentID),
			WorkspaceDir: ws,
		})
		store := uiruntime.NewCUAHintsStore(resolved)
		var removed bool
		if req.ClearAll {
			if err := store.ClearAll(); err != nil {
				writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_CLEAR_FAILED", err.Error())
				return
			}
			removed = true
		} else {
			if strings.TrimSpace(req.HintID) == "" {
				writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "hint_id or clear_all is required")
				return
			}
			var err error
			removed, err = store.Delete(req.HintID)
			if err != nil {
				writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_DELETE_FAILED", err.Error())
				return
			}
		}
		hints, _ := store.List()
		if hints == nil {
			hints = []uiruntime.CUAHintEntry{}
		}
		writeOpenKitchenOK(w, map[string]any{
			"removed": removed,
			"hints":   hints,
		})
		return

	case "/human-takeover/privacy-exclusions":
		if r.Method != http.MethodPut && r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			Exclusions []uiruntime.PrivacyExclusionRule `json:"exclusions"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		m.humanTakeover.SetPrivacyExclusions(req.Exclusions)
		writeOpenKitchenOK(w, map[string]any{
			"count": len(m.humanTakeover.EffectivePrivacyExclusions()),
		})
		return
	}

	writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown human takeover hints route")
}

func extractWindowTitleFromToolCall(callArgs, result json.RawMessage) (title string, appName string, browserURL string, isPrivate bool) {
	var args struct {
		WindowTitle string `json:"window_title"`
		Title       string `json:"title"`
		AppName     string `json:"app_name"`
		App         string `json:"app"`
		URL         string `json:"url"`
		Incognito   bool   `json:"incognito"`
	}
	_ = json.Unmarshal(callArgs, &args)

	var resp struct {
		WindowTitle string `json:"window_title"`
		Title       string `json:"title"`
		AppName     string `json:"app_name"`
		URL         string `json:"url"`
		Text        string `json:"text"`
		Structured  struct {
			WindowTitle string `json:"window_title"`
			Title       string `json:"title"`
			AppName     string `json:"app_name"`
			URL         string `json:"url"`
			Incognito   bool   `json:"incognito"`
			Private     bool   `json:"private"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(result, &resp)

	title = firstNonEmptyString(resp.Structured.WindowTitle, resp.Structured.Title, resp.WindowTitle, resp.Title, args.WindowTitle, args.Title)
	if title == "" && resp.Text != "" {
		if m := observedWindowHeaderPattern.FindStringSubmatch(resp.Text); len(m) > 1 {
			title = strings.TrimSpace(m[1])
		}
	}
	appName = firstNonEmptyString(resp.Structured.AppName, resp.AppName, args.AppName, args.App)
	browserURL = firstNonEmptyString(resp.Structured.URL, resp.URL, args.URL)
	isPrivate = args.Incognito || resp.Structured.Incognito || resp.Structured.Private
	return title, appName, browserURL, isPrivate
}

func parseObservedAXElementsFromResult(result json.RawMessage) ([]uiruntime.TakeoverAXElementSummary, bool) {
	var resp struct {
		Text       string `json:"text"`
		Structured struct {
			Text     string `json:"text"`
			IsSecure bool   `json:"is_secure"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &resp) != nil {
		return nil, false
	}
	isSecureFocused := resp.Structured.IsSecure
	body := firstNonEmptyString(resp.Text, resp.Structured.Text)
	if body == "" {
		return nil, isSecureFocused
	}
	lines := strings.Split(body, "\n")
	elements := make([]uiruntime.TakeoverAXElementSummary, 0, min(len(lines), uiruntime.MaxTakeoverBoundaryElements))
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		m := observedAXRowPattern.FindStringSubmatch(line)
		if len(m) < 3 {
			continue
		}
		role := strings.TrimSpace(m[1])
		title := strings.TrimSpace(m[2])
		state := ""
		if sm := observedAXStatePattern.FindStringSubmatch(line); len(sm) > 1 {
			state = strings.ToLower(sm[1])
		}
		secure := state == "secure" || strings.Contains(strings.ToLower(role), "secure") || strings.Contains(strings.ToLower(role), "password")
		if secure {
			isSecureFocused = true
			if len(elements) < uiruntime.MaxTakeoverBoundaryElements {
				elements = append(elements, uiruntime.TakeoverAXElementSummary{
					Role:     role,
					IsSecure: true,
				})
			}
			continue
		}
		if len(elements) >= uiruntime.MaxTakeoverBoundaryElements {
			continue
		}
		elements = append(elements, uiruntime.TakeoverAXElementSummary{
			Role:  role,
			Title: stripNonPrintables(title),
			State: state,
		})
	}
	return elements, isSecureFocused
}

func stripNonPrintables(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}
