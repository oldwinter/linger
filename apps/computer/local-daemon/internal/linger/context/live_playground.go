package lingercontext

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// PlaygroundFolder names one folder the live voice may read: a delegated
// Task's output folder, or a Meta Room's own folder. TeamHub authorizes the
// names; this endpoint only resolves folders it retained for the Agent.
type PlaygroundFolder struct {
	TaskID       string `json:"task_id,omitempty"`
	OriginRoomID string `json:"origin_room_id,omitempty"`
	RoomID       string `json:"room_id,omitempty"`
}

var (
	// ErrPlaygroundFolder means the endpoint holds no such folder for the Agent.
	ErrPlaygroundFolder = errors.New("playground folder is not available to this Agent")
	// ErrPlaygroundPath means a path is malformed, leaves its folder or passes a link.
	ErrPlaygroundPath = errors.New("playground path is invalid")
	// ErrPlaygroundNotFolder means a list named a file.
	ErrPlaygroundNotFolder = errors.New("playground path is not a folder")
	// ErrPlaygroundNotFile means a read named a folder or a special file.
	ErrPlaygroundNotFile = errors.New("playground path is not a single regular file")
)

const (
	// maxPlaygroundEntries bounds one listing.
	maxPlaygroundEntries = 100
	// MaxPlaygroundReadBytes keeps one read's base64 inside the Runner
	// Gateway's 256 KiB string limit.
	MaxPlaygroundReadBytes = 192 * 1024
)

// PlaygroundDirectory resolves folder to its directory on this endpoint.
func (s *ViewStore) PlaygroundDirectory(ctx context.Context, tenantID, agentID string, folder PlaygroundFolder) (string, error) {
	if tenantID == "" || agentID == "" {
		return "", ErrPlaygroundFolder
	}
	switch {
	case folder.TaskID != "" && folder.OriginRoomID != "" && folder.RoomID == "":
		return s.taskPlaygroundDirectory(ctx, SharedTaskScope{Version: 1, TenantID: tenantID, AgentID: agentID,
			OriginRoomID: folder.OriginRoomID, Role: sharedTaskRoleAlterEgo, TaskID: folder.TaskID})
	case folder.RoomID != "" && folder.TaskID == "" && folder.OriginRoomID == "":
		return s.roomPlaygroundDirectory(ctx, tenantID, agentID, folder.RoomID)
	default:
		return "", ErrPlaygroundFolder
	}
}

func (s *ViewStore) taskPlaygroundDirectory(ctx context.Context, scope SharedTaskScope) (string, error) {
	if !sharedTaskIDPattern.MatchString(scope.TaskID) {
		return "", ErrPlaygroundFolder
	}
	storage := s.sharedTaskStorage()
	if storage == nil {
		return "", ErrSharedTaskStorageUnavailable
	}
	var found bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM shared_task_scopes WHERE json_extract(scope_json,'$.tenant_id')=? AND json_extract(scope_json,'$.agent_id')=? AND json_extract(scope_json,'$.origin_room_id')=? AND json_extract(scope_json,'$.task_id')=? AND json_extract(scope_json,'$.role')='alter_ego')`, scope.TenantID, scope.AgentID, scope.OriginRoomID, scope.TaskID).Scan(&found)
	if err != nil {
		return "", err
	}
	if !found {
		return "", ErrPlaygroundFolder
	}
	baseRoot, roomComponents, err := s.resolveSharedTaskRoom(ctx, storage, scope)
	if err != nil {
		return "", err
	}
	relative := filepath.Join(append(slices.Clone(roomComponents), scope.TaskID)...)
	directory := filepath.Join(baseRoot, relative)
	return directory, realDirectories(baseRoot, relative)
}

// roomPlaygroundDirectory is ./playground/<roomID> of the Agent's Meta
// Context for that Room, the folder its Meta Runs write.
func (s *ViewStore) roomPlaygroundDirectory(ctx context.Context, tenantID, agentID, roomID string) (string, error) {
	if !sharedTaskIDPattern.MatchString(roomID) {
		return "", ErrPlaygroundFolder
	}
	key, err := json.Marshal([]string{"meta", agentID, "room", roomID})
	if err != nil {
		return "", err
	}
	record, err := s.readOnce(ctx, string(key))
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrPlaygroundFolder
	}
	if err != nil {
		return "", err
	}
	if record.View.TenantID != tenantID || record.View.AgentID != agentID {
		return "", ErrPlaygroundFolder
	}
	effectiveWorkspace := record.EffectiveWorkspacePath()
	return filepath.Join(effectiveWorkspace, sharedTaskPlayground, roomID),
		realDirectories(effectiveWorkspace, filepath.Join(sharedTaskPlayground, roomID))
}

// realDirectories requires every component of relative under root to be a
// real directory, so no link leads out of the folder.
func realDirectories(root, relative string) error {
	current := root
	for _, part := range append([]string{""}, strings.Split(relative, string(filepath.Separator))...) {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if errors.Is(err, fs.ErrNotExist) {
			return ErrPlaygroundFolder
		}
		if err != nil {
			return err
		}
		if !realDirectory(info) {
			return fmt.Errorf("%w: %s", ErrSharedTaskPathConflict, current)
		}
	}
	return nil
}

// OpenPlaygroundFile opens one regular file of a folder. A link anywhere on
// its path, or a file with another hard link, is refused.
func (s *ViewStore) OpenPlaygroundFile(ctx context.Context, tenantID, agentID string, folder PlaygroundFolder, relative string) (*os.File, os.FileInfo, error) {
	directory, err := s.PlaygroundDirectory(ctx, tenantID, agentID, folder)
	if err != nil {
		return nil, nil, err
	}
	file, info, err := openPlaygroundPathInfo(directory, relative)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() || !singleLinkFile(file) {
		_ = file.Close()
		return nil, nil, ErrPlaygroundNotFile
	}
	return file, info, nil
}

// PlaygroundFilePath is the path of one regular file of a folder, checked
// the way OpenPlaygroundFile checks it, for a program that reads it itself.
func (s *ViewStore) PlaygroundFilePath(ctx context.Context, tenantID, agentID string, folder PlaygroundFolder, relative string) (string, error) {
	file, _, err := s.OpenPlaygroundFile(ctx, tenantID, agentID, folder, relative)
	if err != nil {
		return "", err
	}
	_ = file.Close()
	directory, err := s.PlaygroundDirectory(ctx, tenantID, agentID, folder)
	if err != nil {
		return "", err
	}
	return filepath.Join(directory, filepath.FromSlash(strings.TrimRight(relative, "/"))), nil
}

func hasWindowsDrivePrefix(relative string) bool {
	if len(relative) < 2 || relative[1] != ':' {
		return false
	}
	ch := relative[0]
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
}

type openFileLinkState struct {
	regular      bool
	reparsePoint bool
	linkCount    uint64
}

func toLinkCount[T ~uint16 | ~uint32 | ~uint64](n T) uint64 {
	return uint64(n)
}

func isSingleLinkFileState(state openFileLinkState, err error) bool {
	return err == nil && state.regular && !state.reparsePoint && state.linkCount == 1
}

func checkSingleLinkFile(file *os.File, inspect func(*os.File) (openFileLinkState, error)) bool {
	if file == nil || inspect == nil {
		return false
	}
	state, err := inspect(file)
	return isSingleLinkFileState(state, err)
}

func openPlaygroundPath(directory, relative string) (*os.File, error) {
	file, _, err := openPlaygroundPathInfo(directory, relative)
	return file, err
}

func openPlaygroundPathInfo(directory, relative string) (*os.File, os.FileInfo, error) {
	if strings.ContainsAny(relative, "\\\x00") || strings.HasPrefix(relative, "/") || hasWindowsDrivePrefix(relative) {
		return nil, nil, ErrPlaygroundPath
	}
	if slices.Contains(strings.Split(relative, "/"), "..") {
		return nil, nil, ErrPlaygroundPath
	}
	relative = strings.TrimRight(relative, "/")
	if relative == "" || relative == "." {
		file, err := os.Open(directory)
		if err != nil {
			return nil, nil, err
		}
		info, err := file.Stat()
		if err != nil {
			_ = file.Close()
			return nil, nil, ErrPlaygroundPath
		}
		return file, info, nil
	}
	if _, err := safeJoin(directory, relative); err != nil {
		return nil, nil, ErrPlaygroundPath
	}
	file, err := openContextFile(directory, relative)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return nil, nil, ErrPlaygroundPath
		}
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, ErrPlaygroundPath
	}
	if directoryLink(info) {
		_ = file.Close()
		return nil, nil, ErrPlaygroundPath
	}
	if !info.IsDir() && (!info.Mode().IsRegular() || !singleLinkFile(file)) {
		_ = file.Close()
		return nil, nil, ErrPlaygroundNotFile
	}
	return file, info, nil
}

// inspectPlaygroundListEntry opens a direct child entry under parentRelative
// through openPlaygroundPathInfo, verifies link and single-link invariants on
// the opened handle, and closes the handle immediately before returning.
func inspectPlaygroundListEntry(directory, parentRelative, name string) (os.FileInfo, bool) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
		return nil, false
	}
	entryRelative := name
	if parentRelative != "" && parentRelative != "." {
		entryRelative = parentRelative + "/" + name
	}
	entryFile, info, err := openPlaygroundPathInfo(directory, entryRelative)
	if err != nil {
		return nil, false
	}
	defer entryFile.Close()
	if directoryLink(info) {
		return nil, false
	}
	return info, true
}

// ListPlayground lists one folder: name, whether it is a folder, size and
// modification time of up to 100 entries. Links (including symlinks,
// junctions, reparse points, and multi-link hard links) are left out.
func (s *ViewStore) ListPlayground(ctx context.Context, tenantID, agentID string, folder PlaygroundFolder, relative string) (map[string]any, error) {
	directory, err := s.PlaygroundDirectory(ctx, tenantID, agentID, folder)
	if err != nil {
		return nil, err
	}
	file, info, err := openPlaygroundPathInfo(directory, relative)
	if err != nil {
		if errors.Is(err, ErrPlaygroundNotFile) {
			return nil, ErrPlaygroundNotFolder
		}
		return nil, err
	}
	defer file.Close()
	if !realDirectory(info) {
		return nil, ErrPlaygroundNotFolder
	}
	entries, err := file.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	parentRelative := strings.TrimRight(relative, "/")
	items := make([]map[string]any, 0, min(len(entries), maxPlaygroundEntries))
	total := 0
	for _, entry := range entries {
		entryType := entry.Type()
		if entryType&(os.ModeSymlink|os.ModeIrregular) != 0 {
			continue
		}
		if !entry.IsDir() && !entryType.IsRegular() {
			continue
		}
		entryInfo, ok := inspectPlaygroundListEntry(directory, parentRelative, entry.Name())
		if !ok {
			continue
		}
		total++
		if len(items) == maxPlaygroundEntries {
			continue
		}
		item := map[string]any{
			"name":        entry.Name(),
			"directory":   entryInfo.IsDir(),
			"modified_ns": strconv.FormatInt(entryInfo.ModTime().UnixNano(), 10),
		}
		if !entryInfo.IsDir() {
			item["size"] = entryInfo.Size()
		}
		items = append(items, item)
	}
	return map[string]any{"files": items, "total": total}, nil
}

// ReadPlayground reads up to limit bytes of one file from offset. TeamHub
// joins reads into a whole file and checks it did not change in between.
func (s *ViewStore) ReadPlayground(ctx context.Context, tenantID, agentID string, folder PlaygroundFolder, relative string, offset, limit int64) (map[string]any, error) {
	if offset < 0 || limit <= 0 || limit > MaxPlaygroundReadBytes {
		return nil, ErrPlaygroundPath
	}
	file, info, err := s.OpenPlaygroundFile(ctx, tenantID, agentID, folder, relative)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if _, err = file.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(file, limit))
	if err != nil {
		return nil, err
	}
	next := offset + int64(len(data))
	return map[string]any{"data_base64": base64.StdEncoding.EncodeToString(data), "size": info.Size(),
		"modified_ns": strconv.FormatInt(info.ModTime().UnixNano(), 10), "offset": offset, "next_offset": next,
		"eof": next >= info.Size()}, nil
}
