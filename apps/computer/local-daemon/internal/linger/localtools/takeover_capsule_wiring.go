package localtools

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const (
	maxTrackedTakeoverBoundaries   = 32
	cuaHintsWorkspaceIndexFileName = "workspaces.json"
	maxTrackedHintsWorkspaces      = 64
	maxHintsWorkspaceIndexBytes    = 64 * 1024
)

var cuaHintsWorkspaceIndexMu sync.Mutex

var (
	// Matches leading window header like `Window "BI Report"`, `- Window "Save As"`, or `window="BI Report"`.
	observedWindowHeaderPattern = regexp.MustCompile(`(?i)(?:^|\n)\s*(?:-\s+)?(?:\[\d+\]\s*)?(?:window(?:\s+title)?|AXWindow)\s*(?:=|:|\s)\s*"([^"\n]+)"`)
	// Detects secure/password AX roles even when the element has an empty or
	// omitted title (e.g. `[4] AXSecureTextField ""` or `[4] AXSecureTextField [focused]`).
	observedSecureLinePattern = regexp.MustCompile(`(?i)\b(axsecuretextfield|securetextfield|secure_text_field|axpasswordfield|passwordfield)\b|input\[type=["']?password["']?\]|\[secure\]`)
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

func (m *Manager) takeoverOperations() []*operation {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Collect(maps.Keys(m.operations))
}

func sanitizeHintRoomSegment(roomID string) string {
	trimmed := strings.TrimSpace(roomID)
	if trimmed == "" {
		return ""
	}
	return "room-" + sanitizeHintAgentSegment(trimmed)
}

func (m *Manager) recordTakeoverRoomWorkspaceMemory(roomID, workspaceDir string) {
	if m == nil {
		return
	}
	rid := strings.TrimSpace(roomID)
	if rid == "" || !isSafeWorkspaceDirPath(workspaceDir) {
		return
	}
	cleanWS := filepath.Clean(strings.TrimSpace(workspaceDir))
	m.takeoverBoundaryMu.Lock()
	if m.takeoverRoomWorkspaces == nil {
		m.takeoverRoomWorkspaces = map[string]string{}
	}
	if len(m.takeoverRoomWorkspaces) >= maxTrackedHintsWorkspaces {
		clear(m.takeoverRoomWorkspaces)
	}
	m.takeoverRoomWorkspaces[rid] = cleanWS
	m.takeoverBoundaryMu.Unlock()
}

func (m *Manager) lookupTakeoverRoomWorkspace(roomID string) string {
	if m == nil {
		return ""
	}
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return ""
	}
	m.takeoverBoundaryMu.Lock()
	ws := m.takeoverRoomWorkspaces[rid]
	m.takeoverBoundaryMu.Unlock()
	if isSafeWorkspaceDirPath(ws) {
		return filepath.Clean(ws)
	}
	baseDir := m.cuaHintsBaseDir()
	if baseDir == "" {
		return ""
	}
	cuaHintsWorkspaceIndexMu.Lock()
	defer cuaHintsWorkspaceIndexMu.Unlock()
	baseInfo, err := os.Lstat(baseDir)
	if err != nil || baseInfo.Mode()&os.ModeSymlink != 0 || !baseInfo.IsDir() {
		return ""
	}
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return ""
	}
	defer root.Close()
	_, roomMap := readWorkspaceIndexDataFromRoot(root)
	if dir, ok := roomMap[rid]; ok && isSafeWorkspaceDirPath(dir) {
		return filepath.Clean(dir)
	}
	return ""
}

func (m *Manager) resolveTakeoverHintsWorkspaceDir(op uiruntime.HumanTakeoverOperation) string {
	roomID := strings.TrimSpace(op.RoomID)
	agentID := strings.TrimSpace(op.AgentID)
	if isSafeWorkspaceDirPath(op.WorkspaceDir) {
		clean := filepath.Clean(strings.TrimSpace(op.WorkspaceDir))
		if roomID != "" {
			m.recordTakeoverRoomWorkspaceMemory(roomID, clean)
		}
		return clean
	}
	if m == nil {
		return ""
	}
	// Check active operations for a matching agent/room workspace if omitted.
	if op.OperationID != "" || agentID != "" || roomID != "" {
		for _, candidate := range m.takeoverOperations() {
			if candidate == nil || candidate.ended() ||
				(op.OperationID != "" && candidate.humanTakeoverOpID() != op.OperationID) ||
				(agentID != "" && strings.TrimSpace(candidate.spec.AgentID) != agentID) ||
				(roomID != "" && strings.TrimSpace(candidate.spec.ScopeID) != roomID) {
				continue
			}
			if dir := strings.TrimSpace(candidate.spec.ContextWorkspaceDir()); isSafeWorkspaceDirPath(dir) {
				clean := filepath.Clean(dir)
				if roomID != "" {
					m.recordTakeoverRoomWorkspaceMemory(roomID, clean)
				}
				return clean
			}
		}
	}
	// When room_id is specified, check whether this room previously
	// resolved/saved a dedicated workspace directory so post-operation
	// list/delete/clear_all stays scoped to that room and never spills into
	// shared default.
	if roomID != "" {
		if remembered := m.lookupTakeoverRoomWorkspace(roomID); remembered != "" {
			return remembered
		}
	}
	if strings.TrimSpace(m.options.StateDirectory) == "" {
		return ""
	}
	if agentID != "" {
		return filepath.Join(
			m.options.StateDirectory,
			"computer-tools",
			"cua-hints",
			sanitizeHintAgentSegment(agentID),
		)
	}
	if roomID != "" {
		return filepath.Join(
			m.options.StateDirectory,
			"computer-tools",
			"cua-hints",
			sanitizeHintRoomSegment(roomID),
		)
	}
	return filepath.Join(
		m.options.StateDirectory,
		"computer-tools",
		"cua-hints",
		"default",
	)
}

func (m *Manager) cuaHintsBaseDir() string {
	if m == nil || strings.TrimSpace(m.options.StateDirectory) == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(strings.TrimSpace(m.options.StateDirectory)), "computer-tools", "cua-hints")
}

func (m *Manager) recordRememberedTakeoverHintsWorkspace(roomID, workspaceDir string) {
	baseDir := m.cuaHintsBaseDir()
	if baseDir == "" || !isSafeWorkspaceDirPath(workspaceDir) {
		return
	}
	cleanWS := filepath.Clean(strings.TrimSpace(workspaceDir))
	info, err := os.Lstat(cleanWS)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return
	}
	rid := strings.TrimSpace(roomID)
	if rid != "" {
		m.recordTakeoverRoomWorkspaceMemory(rid, cleanWS)
	}

	cuaHintsWorkspaceIndexMu.Lock()
	defer cuaHintsWorkspaceIndexMu.Unlock()

	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return
	}
	baseInfo, err := os.Lstat(baseDir)
	if err != nil || baseInfo.Mode()&os.ModeSymlink != 0 || !baseInfo.IsDir() {
		return
	}
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return
	}
	defer root.Close()

	dirs, roomMap := readWorkspaceIndexDataFromRoot(root)
	changed := false
	if !slices.Contains(dirs, cleanWS) {
		dirs = append(dirs, cleanWS)
		if len(dirs) > maxTrackedHintsWorkspaces {
			dirs = dirs[len(dirs)-maxTrackedHintsWorkspaces:]
		}
		changed = true
	}
	if rid != "" && roomMap[rid] != cleanWS {
		if roomMap == nil {
			roomMap = map[string]string{}
		}
		if len(roomMap) >= maxTrackedHintsWorkspaces {
			clear(roomMap)
		}
		roomMap[rid] = cleanWS
		changed = true
	}
	if !changed {
		return
	}
	payload, err := json.MarshalIndent(struct {
		Version        int               `json:"version"`
		Workspaces     []string          `json:"workspaces"`
		RoomWorkspaces map[string]string `json:"room_workspaces,omitempty"`
	}{
		Version:        1,
		Workspaces:     dirs,
		RoomWorkspaces: roomMap,
	}, "", "  ")
	if err != nil {
		return
	}
	payload = append(payload, '\n')

	tmpName := ".workspaces-" + rand.Text() + ".tmp"
	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = root.Remove(tmpName)
		return
	}
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		_ = root.Remove(tmpName)
		return
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = root.Remove(tmpName)
		return
	}
	if err := f.Close(); err != nil {
		_ = root.Remove(tmpName)
		return
	}
	if err := root.Rename(tmpName, cuaHintsWorkspaceIndexFileName); err != nil {
		_ = root.Remove(tmpName)
	}
}

func readWorkspaceIndexFromRoot(root *os.Root) []string {
	dirs, _ := readWorkspaceIndexDataFromRoot(root)
	return dirs
}

func readWorkspaceIndexDataFromRoot(root *os.Root) ([]string, map[string]string) {
	if root == nil {
		return nil, nil
	}
	fi, err := root.Lstat(cuaHintsWorkspaceIndexFileName)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() || fi.Size() > maxHintsWorkspaceIndexBytes {
		return nil, nil
	}
	f, err := root.Open(cuaHintsWorkspaceIndexFileName)
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxHintsWorkspaceIndexBytes+1))
	if err != nil || len(raw) > maxHintsWorkspaceIndexBytes {
		return nil, nil
	}
	var disk struct {
		Workspaces     []string          `json:"workspaces"`
		RoomWorkspaces map[string]string `json:"room_workspaces,omitempty"`
	}
	if json.Unmarshal(raw, &disk) != nil {
		return nil, nil
	}
	out := make([]string, 0, len(disk.Workspaces))
	seen := map[string]struct{}{}
	for _, rawDir := range disk.Workspaces {
		if !isSafeWorkspaceDirPath(rawDir) {
			continue
		}
		clean := filepath.Clean(strings.TrimSpace(rawDir))
		if _, dup := seen[clean]; dup {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
		if len(out) >= maxTrackedHintsWorkspaces {
			break
		}
	}
	rooms := map[string]string{}
	for rid, rawDir := range disk.RoomWorkspaces {
		cleanRID := strings.TrimSpace(rid)
		if cleanRID == "" || !isSafeWorkspaceDirPath(rawDir) {
			continue
		}
		rooms[cleanRID] = filepath.Clean(strings.TrimSpace(rawDir))
		if len(rooms) >= maxTrackedHintsWorkspaces {
			break
		}
	}
	return out, rooms
}

func (m *Manager) collectAllTakeoverHintsWorkspaceDirs() []string {
	if m == nil {
		return nil
	}
	seen := map[string]struct{}{}
	var dirs []string
	add := func(raw string) {
		if !isSafeWorkspaceDirPath(raw) {
			return
		}
		clean := filepath.Clean(strings.TrimSpace(raw))
		if _, dup := seen[clean]; dup {
			return
		}
		seen[clean] = struct{}{}
		dirs = append(dirs, clean)
	}

	for _, candidate := range m.takeoverOperations() {
		if candidate == nil || candidate.ended() {
			continue
		}
		add(candidate.spec.ContextWorkspaceDir())
	}

	if baseDir := m.cuaHintsBaseDir(); baseDir != "" {
		cuaHintsWorkspaceIndexMu.Lock()
		if baseInfo, err := os.Lstat(baseDir); err == nil && baseInfo.Mode()&os.ModeSymlink == 0 && baseInfo.IsDir() {
			if root, err := os.OpenRoot(baseDir); err == nil {
				for _, indexed := range readWorkspaceIndexFromRoot(root) {
					add(indexed)
				}
				_ = root.Close()
			}
			if entries, err := os.ReadDir(baseDir); err == nil {
				for _, entry := range entries {
					if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
						continue
					}
					add(filepath.Join(baseDir, entry.Name()))
				}
			}
		}
		cuaHintsWorkspaceIndexMu.Unlock()
		add(filepath.Join(baseDir, "default"))
	}
	return dirs
}

func (m *Manager) listAggregatedTakeoverHints() ([]uiruntime.CUAHintEntry, error) {
	dirs := m.collectAllTakeoverHintsWorkspaceDirs()
	seen := map[string]struct{}{}
	var merged []uiruntime.CUAHintEntry
	for _, dir := range dirs {
		items, err := uiruntime.NewCUAHintsStore(dir).List()
		if err != nil {
			continue
		}
		for _, item := range items {
			if _, dup := seen[item.ID]; dup {
				continue
			}
			seen[item.ID] = struct{}{}
			merged = append(merged, item)
		}
	}
	slices.SortFunc(merged, func(a, b uiruntime.CUAHintEntry) int {
		if a.LastUsedAt != b.LastUsedAt {
			return strings.Compare(b.LastUsedAt, a.LastUsedAt)
		}
		return strings.Compare(b.CreatedAt, a.CreatedAt)
	})
	return merged, nil
}

func (m *Manager) recordObservedTakeoverBoundary(opID string, snap uiruntime.TakeoverBoundarySnapshot) {
	if m == nil {
		return
	}
	key := strings.TrimSpace(opID)
	if key == "" {
		// Never store into a global cross-operation slot; boundaries remain
		// strictly scoped to their owning operation.
		return
	}
	var exclusions []uiruntime.PrivacyExclusionRule
	if m.humanTakeover != nil {
		exclusions = m.humanTakeover.EffectivePrivacyExclusions()
	}
	sanitized, decision := uiruntime.SanitizeAndEvaluateTakeoverSnapshot(snap, exclusions)
	if decision.Sensitive {
		sanitized.IsSecureFocused = true
		sanitized.Elements = nil
	}
	m.storeObservedTakeoverBoundary(key, sanitized)
}

func (m *Manager) storeObservedTakeoverBoundary(opID string, sanitized uiruntime.TakeoverBoundarySnapshot) {
	if m == nil {
		return
	}
	key := strings.TrimSpace(opID)
	if key == "" {
		return
	}
	if sanitized.AppBundleID == "" && sanitized.WindowTitle == "" && !sanitized.IsSecureFocused && !sanitized.HasSecureElement && !sanitized.IsPrivateWindow {
		return
	}
	m.takeoverBoundaryMu.Lock()
	if m.takeoverBoundaries == nil {
		m.takeoverBoundaries = map[string]uiruntime.TakeoverBoundarySnapshot{}
	}
	if len(m.takeoverBoundaries) >= maxTrackedTakeoverBoundaries {
		clear(m.takeoverBoundaries)
	}
	m.takeoverBoundaries[key] = sanitized
	m.takeoverBoundaryMu.Unlock()
}

func (m *Manager) captureTakeoverBoundarySnapshot(
	ctx context.Context,
	op uiruntime.HumanTakeoverOperation,
) (uiruntime.TakeoverBoundarySnapshot, error) {
	if m == nil {
		return uiruntime.TakeoverBoundarySnapshot{}, nil
	}
	// Fail closed immediately when the desktop is locked/on a secure desktop
	// or Flight Mode (air-gap) is active.
	if isTakeoverDesktopLockedOrAirgap() {
		return uiruntime.TakeoverBoundarySnapshot{
			IsSecureFocused: true,
		}, nil
	}
	if m.options.HumanTakeoverBoundarySnapshotter != nil {
		return m.options.HumanTakeoverBoundarySnapshotter(ctx, op)
	}
	var cached uiruntime.TakeoverBoundarySnapshot
	var hasCached bool
	if opKey := strings.TrimSpace(op.OperationID); opKey != "" {
		m.takeoverBoundaryMu.Lock()
		cached, hasCached = m.takeoverBoundaries[opKey]
		m.takeoverBoundaryMu.Unlock()
	}

	live, hasLive := probeLiveForegroundBoundary(ctx)
	if hasLive {
		liveBundle := strings.TrimSpace(live.AppBundleID)
		liveName := strings.TrimSpace(live.AppName)
		liveTitle := strings.TrimSpace(live.WindowTitle)
		if !hasCached {
			if liveTitle == "" {
				live.IsSecureFocused = true
			}
			return live, nil
		}
		cachedBundle := strings.TrimSpace(cached.AppBundleID)
		// When live AppBundleID is missing, never overwrite live AppName or
		// WindowTitle with stale cached app metadata; treat missing bundle ID
		// conservatively so cached browser identity can never mask a sensitive
		// foreground app (e.g., 1Password).
		if liveBundle == "" {
			if liveTitle == "" || liveName == "" {
				live.IsSecureFocused = true
			}
			return live, nil
		}
		sameApp := cachedBundle != "" && strings.EqualFold(liveBundle, cachedBundle)
		if !sameApp {
			// User switched foreground apps during takeover (e.g. to a
			// password manager, banking app, or Privacy Shield excluded app).
			// Return live boundary directly so the privacy fuse evaluates the
			// actual active app instead of stale pre-takeover CUA context.
			if liveTitle == "" {
				live.IsSecureFocused = true
			}
			return live, nil
		}
		if liveTitle == "" {
			// Fail closed: an unreadable/empty foreground window title on the
			// same app cannot prove the user did not switch to an Incognito,
			// InPrivate, vault, or banking tab/window. Drop stale cached title
			// and elements and trip the privacy fuse.
			return uiruntime.TakeoverBoundarySnapshot{
				AppBundleID:     firstNonEmptyString(live.AppBundleID, cached.AppBundleID),
				AppName:         firstNonEmptyString(live.AppName, cached.AppName),
				IsSecureFocused: true,
			}, nil
		}
		merged := cached
		merged.AppBundleID = live.AppBundleID
		if liveName != "" {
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
		if strings.TrimSpace(live.BrowserURL) != "" {
			merged.BrowserURL = live.BrowserURL
		}
		if !strings.EqualFold(liveTitle, strings.TrimSpace(cached.WindowTitle)) {
			// Window/tab changed (e.g. Incognito/Private window or navigated
			// view): drop stale AX elements from the previous window.
			merged.Elements = nil
		}
		merged.WindowTitle = live.WindowTitle
		return merged, nil
	}
	if hasCached {
		return cached, nil
	}
	return uiruntime.TakeoverBoundarySnapshot{}, nil
}

func safeTakeoverHTTPErrorMessage(err error, fallback string) string {
	switch {
	case errors.Is(err, uiruntime.ErrCapsuleNotFound),
		errors.Is(err, uiruntime.ErrCapsuleSensitiveSkipped),
		errors.Is(err, uiruntime.ErrCapsuleWorkspaceUnavailable),
		errors.Is(err, uiruntime.ErrCUAHintSensitive),
		errors.Is(err, uiruntime.ErrCUAHintInvalid),
		errors.Is(err, uiruntime.ErrCUAHintUnsafePath):
		return err.Error()
	default:
		return fallback
	}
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
		if strings.TrimSpace(r.URL.Query().Get("workspace_dir")) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		agentID := strings.TrimSpace(r.URL.Query().Get("agent_id"))
		roomID := strings.TrimSpace(r.URL.Query().Get("room_id"))
		var (
			hints []uiruntime.CUAHintEntry
			err   error
		)
		if agentID == "" && roomID == "" {
			hints, err = m.listAggregatedTakeoverHints()
		} else {
			resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
				AgentID: agentID,
				RoomID:  roomID,
			})
			hints, err = uiruntime.NewCUAHintsStore(resolved).List()
		}
		if err != nil {
			code := uiruntime.ErrorCode(err)
			if code == "" {
				code = "HINTS_LIST_FAILED"
			}
			writeOpenKitchenError(w, http.StatusBadRequest, code, safeTakeoverHTTPErrorMessage(err, "Failed to read CUA hints"))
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
		if strings.TrimSpace(req.WorkspaceDir) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		saved, _, err := m.humanTakeover.RememberTakeoverCapsule(req.CapsuleID, req.RoomID, "")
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
			writeOpenKitchenErrorWithData(w, status, code, safeTakeoverHTTPErrorMessage(err, "Failed to save takeover hint"), m.openKitchen.Snapshot(false, 0))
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
			RoomID       string `json:"room_id,omitempty"`
			WorkspaceDir string `json:"workspace_dir,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		if strings.TrimSpace(req.WorkspaceDir) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		agentID := strings.TrimSpace(req.AgentID)
		roomID := strings.TrimSpace(req.RoomID)
		var (
			removed bool
			hints   []uiruntime.CUAHintEntry
		)
		if agentID == "" && roomID == "" {
			if !req.ClearAll && strings.TrimSpace(req.HintID) == "" {
				writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "hint_id or clear_all is required")
				return
			}
			var failed bool
			for _, dir := range m.collectAllTakeoverHintsWorkspaceDirs() {
				store := uiruntime.NewCUAHintsStore(dir)
				var ok bool
				var err error
				if req.ClearAll {
					err = store.ClearAll()
					ok = err == nil
				} else {
					ok, err = store.Delete(req.HintID)
				}
				removed = removed || ok
				failed = failed || err != nil
			}
			if failed && (req.ClearAll || !removed) {
				writeOpenKitchenError(w, http.StatusInternalServerError, "HINTS_DELETE_FAILED", "Failed to update all CUA hints")
				return
			}
			hints, _ = m.listAggregatedTakeoverHints()
		} else {
			resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
				AgentID: agentID,
				RoomID:  roomID,
			})
			store := uiruntime.NewCUAHintsStore(resolved)
			if req.ClearAll {
				if err := store.ClearAll(); err != nil {
					writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_CLEAR_FAILED", safeTakeoverHTTPErrorMessage(err, "Failed to clear CUA hints"))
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
					writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_DELETE_FAILED", safeTakeoverHTTPErrorMessage(err, "Failed to delete CUA hint"))
					return
				}
			}
			hints, _ = store.List()
		}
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
			FailClosed bool                             `json:"fail_closed,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		m.humanTakeover.SetPrivacyExclusionsWithFailClosed(req.Exclusions, req.FailClosed)
		writeOpenKitchenOK(w, map[string]any{
			"count":       len(m.humanTakeover.EffectivePrivacyExclusions()),
			"fail_closed": req.FailClosed,
		})
		return
	}

	writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown human takeover hints route")
}

type observedToolCallPayload struct {
	title           string
	appName         string
	browserURL      string
	isPrivate       bool
	body            string
	isSecureFocused bool
}

func parseObservedToolCallPayload(callArgs, result json.RawMessage) observedToolCallPayload {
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
		WindowTitle string          `json:"window_title"`
		Title       string          `json:"title"`
		AppName     string          `json:"app_name"`
		URL         string          `json:"url"`
		Text        string          `json:"text"`
		Content     json.RawMessage `json:"content"`
		Structured  struct {
			Tree        string `json:"tree_markdown"`
			Text        string `json:"text"`
			WindowTitle string `json:"window_title"`
			Title       string `json:"title"`
			AppName     string `json:"app_name"`
			URL         string `json:"url"`
			Incognito   bool   `json:"incognito"`
			Private     bool   `json:"private"`
			IsSecure    bool   `json:"is_secure"`
		} `json:"structuredContent"`
	}
	_ = json.Unmarshal(result, &resp)

	body := firstNonEmptyString(resp.Structured.Tree, resp.Text, resp.Structured.Text, extractCompactContentText(resp.Content, len(result)))
	title := firstNonEmptyString(resp.Structured.WindowTitle, resp.Structured.Title, resp.WindowTitle, resp.Title, args.WindowTitle, args.Title)
	if title == "" && body != "" {
		if m := observedWindowHeaderPattern.FindStringSubmatch(body); len(m) > 1 {
			title = strings.TrimSpace(m[1])
		}
	}
	return observedToolCallPayload{
		title:           title,
		appName:         firstNonEmptyString(resp.Structured.AppName, resp.AppName, args.AppName, args.App),
		browserURL:      firstNonEmptyString(resp.Structured.URL, resp.URL, args.URL),
		isPrivate:       args.Incognito || resp.Structured.Incognito || resp.Structured.Private,
		body:            body,
		isSecureFocused: resp.Structured.IsSecure,
	}
}

func extractWindowTitleFromToolCall(callArgs, result json.RawMessage) (title string, appName string, browserURL string, isPrivate bool) {
	parsed := parseObservedToolCallPayload(callArgs, result)
	return parsed.title, parsed.appName, parsed.browserURL, parsed.isPrivate
}

func buildObservedTakeoverBoundaryFromBody(
	meta uiruntime.TakeoverBoundarySnapshot,
	body string,
	exclusions []uiruntime.PrivacyExclusionRule,
) uiruntime.TakeoverBoundarySnapshot {
	builder := uiruntime.NewTakeoverBoundaryStreamBuilder(meta, exclusions)
	if !builder.Sensitive() && body != "" {
		rest := body
		for rest != "" {
			var rawLine string
			if idx := strings.IndexByte(rest, '\n'); idx >= 0 {
				rawLine = rest[:idx]
				rest = rest[idx+1:]
			} else {
				rawLine = rest
				rest = ""
			}
			line := strings.TrimSpace(rawLine)
			if line == "" {
				continue
			}
			// Inspect secure/password indicators BEFORE the titled-element parser
			// so untitled fields like `[4] AXSecureTextField ""` or
			// `[4] AXSecureTextField [focused]` ALWAYS trip the privacy fuse.
			if mayContainSecureLineMarker(line) && observedSecureLinePattern.MatchString(line) {
				builder.MarkSensitive("secure_input_field")
				break
			}
			role, rawTitle, ok := parseObservedAXRow(line)
			if !ok {
				if !builder.AddUnstructuredLine(line) {
					break
				}
				continue
			}
			title := strings.TrimSpace(rawTitle)
			if strings.EqualFold(role, "window") || strings.EqualFold(role, "AXWindow") {
				// The window title is compared separately from controls, but
				// still inspect any extra window headers for privacy.
				if !builder.AddUnstructuredLine(title) {
					break
				}
				continue
			}
			state := extractObservedAXState(line)
			if state == "secure" || containsASCIIFold(role, "secure") || containsASCIIFold(role, "password") {
				builder.MarkSensitive("secure_input_field")
				break
			}
			if !builder.AddElement(uiruntime.TakeoverAXElementSummary{
				Role:  role,
				Title: stripNonPrintables(title),
				State: state,
			}) {
				break
			}
		}
	}
	snap, decision := builder.Build()
	if decision.Sensitive {
		snap.IsSecureFocused = true
		snap.Elements = nil
	}
	return snap
}

func parseObservedAXElementsFromResult(result json.RawMessage) ([]uiruntime.TakeoverAXElementSummary, bool) {
	var resp struct {
		Text       string          `json:"text"`
		Content    json.RawMessage `json:"content"`
		Structured struct {
			Tree     string `json:"tree_markdown"`
			Text     string `json:"text"`
			IsSecure bool   `json:"is_secure"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &resp) != nil {
		return nil, false
	}
	body := firstNonEmptyString(resp.Structured.Tree, resp.Text, resp.Structured.Text, extractCompactContentText(resp.Content, len(result)))
	snap := buildObservedTakeoverBoundaryFromBody(
		uiruntime.TakeoverBoundarySnapshot{
			IsSecureFocused:  resp.Structured.IsSecure,
			HasSecureElement: resp.Structured.IsSecure,
		},
		body,
		nil,
	)
	sensitive := snap.IsSecureFocused || snap.HasSecureElement || snap.IsPrivateWindow ||
		(snap.PrivacyVerdict != nil && snap.PrivacyVerdict.Sensitive)
	return snap.Elements, sensitive
}

func mayContainSecureLineMarker(line string) bool {
	return containsASCIIFold(line, "secure") || containsASCIIFold(line, "password") ||
		strings.Contains(line, "\u017f")
}

func containsASCIIFold(s, lowerNeedle string) bool {
	n := len(lowerNeedle)
	if n == 0 || len(s) < n {
		return false
	}
	first := lowerNeedle[0]
	firstUpper := first
	if first >= 'a' && first <= 'z' {
		firstUpper = first - ('a' - 'A')
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		if s[i] != first && s[i] != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			c := s[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func isASCIIWhitespace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f'
}

func isAXRoleChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') ||
		b == '_' || b == '.' || b == ':' || b == '-'
}

// parseObservedAXRow matches concise AX summary lines of the form
// `(?:-\s+)?(?:\[\d+\]\s*)?([A-Za-z][A-Za-z0-9_.:-]{1,48})\s+"([^"]+)"`
// with zero heap allocations.
func parseObservedAXRow(line string) (role, title string, ok bool) {
	i := 0
	n := len(line)
	for i < n && isASCIIWhitespace(line[i]) {
		i++
	}
	if i+1 < n && line[i] == '-' && isASCIIWhitespace(line[i+1]) {
		i++
		for i < n && isASCIIWhitespace(line[i]) {
			i++
		}
	}
	if i < n && line[i] == '[' {
		j := i + 1
		for j < n && line[j] >= '0' && line[j] <= '9' {
			j++
		}
		if j > i+1 && j < n && line[j] == ']' {
			i = j + 1
			for i < n && isASCIIWhitespace(line[i]) {
				i++
			}
		}
	}
	if i >= n {
		return "", "", false
	}
	c0 := line[i]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z')) {
		return "", "", false
	}
	roleStart := i
	i++
	for i < n && i-roleStart < 49 && isAXRoleChar(line[i]) {
		i++
	}
	if i-roleStart < 2 {
		return "", "", false
	}
	role = line[roleStart:i]
	if i >= n || !isASCIIWhitespace(line[i]) {
		return "", "", false
	}
	for i < n && isASCIIWhitespace(line[i]) {
		i++
	}
	if i >= n || line[i] != '"' {
		return "", "", false
	}
	titleStart := i + 1
	relEnd := strings.IndexByte(line[titleStart:], '"')
	if relEnd <= 0 {
		return "", "", false
	}
	return role, line[titleStart : titleStart+relEnd], true
}

func extractObservedAXState(line string) string {
	for i := 0; i < len(line); i++ {
		if line[i] != '[' {
			continue
		}
		relEnd := strings.IndexByte(line[i+1:], ']')
		if relEnd < 0 {
			return ""
		}
		tag := line[i+1 : i+1+relEnd]
		switch tag {
		case "selected", "checked", "unchecked", "expanded", "collapsed",
			"active", "disabled", "enabled", "focused", "secure":
			return tag
		}
		i += relEnd + 1
	}
	return ""
}

func stripNonPrintables(s string) string {
	hasControl := false
	for _, r := range s {
		if unicode.IsControl(r) {
			hasControl = true
			break
		}
	}
	if !hasControl {
		return s
	}
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}
