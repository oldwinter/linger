package mcpproxy

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

var spillOwners sync.Map

// RegisterSpillOwner binds a freshly-created spill artifact to its operation
// scope. Continuation reads fail closed when an artifact has no owner record.
func RegisterSpillOwner(path, scope string) {
	if path == "" || scope == "" {
		return
	}
	spillOwners.Store(path, scope)
}

// UnregisterSpillOwner removes the operation scope for a spill artifact.
func UnregisterSpillOwner(path string) { spillOwners.Delete(path) }

var (
	// ErrSpillUnavailable reports an absent, expired, or unauthorized spill.
	ErrSpillUnavailable = errors.New("spill artifact is unavailable")
	// ErrInvalidSpillID reports a spill identifier that cannot name a file.
	ErrInvalidSpillID = errors.New("spill_id is invalid")
	// ErrSpillOffset reports an offset outside the spill artifact.
	ErrSpillOffset = errors.New("spill offset is invalid")
)

// SpillChunk is one bounded continuation page. Data is always a byte slice
// from the original spill file and EOF is true only at the file end.
type SpillChunk struct {
	SpillID    string
	Offset     int
	NextOffset int
	TotalBytes int
	Data       []byte
	EOF        bool
}

func spillIDFromPath(path string) string {
	if path == "" {
		return ""
	}
	return filepath.Base(path)
}

func validSpillID(id string) bool {
	if id == "" || filepath.Base(id) != id || filepath.IsAbs(id) || strings.ContainsAny(id, `/\\`) {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return strings.HasSuffix(id, ".txt") && len(id) <= 192
}

// ReadSpillChunk serves the local tools/read_spill control RPC. The method is
// intentionally absent from upstream MCP tools/list and uses the same
// operation-scoped permission boundary as tools/call.
func ReadSpillChunk(dir, scope, spillID string, offset, maxBytes, budget int) (SpillChunk, error) {
	if strings.TrimSpace(dir) == "" || strings.TrimSpace(scope) == "" {
		return SpillChunk{}, ErrSpillUnavailable
	}
	if !validSpillID(spillID) {
		return SpillChunk{}, ErrInvalidSpillID
	}
	if offset < 0 {
		return SpillChunk{}, ErrSpillOffset
	}
	if maxBytes <= 0 {
		return SpillChunk{}, fmt.Errorf("max_bytes must be positive")
	}
	if budget <= 0 {
		return SpillChunk{}, ErrSpillUnavailable
	}
	if maxBytes > budget {
		maxBytes = budget
	}
	cleanDir := filepath.Clean(dir)
	info, err := os.Lstat(cleanDir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return SpillChunk{}, ErrSpillUnavailable
	}
	path := filepath.Join(cleanDir, spillID)
	owner, ok := spillOwners.Load(path)
	if !ok || owner != scope {
		return SpillChunk{}, ErrSpillUnavailable
	}
	fileInfo, err := os.Lstat(path)
	if err != nil || !fileInfo.Mode().IsRegular() || fileInfo.Mode()&os.ModeSymlink != 0 {
		return SpillChunk{}, ErrSpillUnavailable
	}
	resolvedDir, err := filepath.EvalSymlinks(cleanDir)
	if err != nil {
		return SpillChunk{}, ErrSpillUnavailable
	}
	resolvedPath, err := filepath.EvalSymlinks(path)
	if err != nil || filepath.Dir(resolvedPath) != resolvedDir {
		return SpillChunk{}, ErrSpillUnavailable
	}
	file, err := openSpillNoFollow(path)
	if err != nil {
		return SpillChunk{}, ErrSpillUnavailable
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil || !openedInfo.Mode().IsRegular() || !os.SameFile(fileInfo, openedInfo) {
		return SpillChunk{}, ErrSpillUnavailable
	}
	total := openedInfo.Size()
	if int64(offset) > total {
		return SpillChunk{}, ErrSpillOffset
	}
	data := make([]byte, maxBytes)
	read, readErr := file.ReadAt(data, int64(offset))
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return SpillChunk{}, ErrSpillUnavailable
	}
	data = data[:read]
	if int64(offset+read) < total && read > 0 && !utf8.Valid(data) {
		for trim := read - 1; trim >= max(1, read-3); trim-- {
			if utf8.Valid(data[:trim]) {
				data = data[:trim]
				read = trim
				break
			}
		}
	}
	next := offset + read
	return SpillChunk{SpillID: spillID, Offset: offset, NextOffset: next, TotalBytes: int(total), Data: data, EOF: int64(next) >= total}, nil
}
