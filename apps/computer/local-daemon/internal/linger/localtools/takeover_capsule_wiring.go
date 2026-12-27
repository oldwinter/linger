package localtools

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const (
	maxTrackedTakeoverBoundaries   = 32
	cuaHintsWorkspaceIndexFileName = "workspaces.json"
	maxTrackedHintsWorkspaces      = 64
	maxHintsWorkspaceIndexBytes    = 64 * 1024
)

var cuaHintsWorkspaceIndexMu sync.Mutex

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
