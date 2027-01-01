package mcpproxy

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const maxPendingSpillIdentities = 1024

type spillOwnerRecord struct {
	scope    string
	identity spillFileIdentity
	pinned   bool
}

var (
	spillOwners            sync.Map
	pendingSpillMu         sync.Mutex
	pendingSpillIdentities = make(map[string]spillFileIdentity)
	pendingSpillOrder      []string
)

func prunePendingSpillOrderLocked() {
	if len(pendingSpillIdentities) == 0 {
		pendingSpillOrder = nil
		return
	}
	for len(pendingSpillOrder) > 0 {
		if _, ok := pendingSpillIdentities[pendingSpillOrder[0]]; ok {
			break
		}
		pendingSpillOrder = pendingSpillOrder[1:]
	}
	if cap(pendingSpillOrder) > 2*maxPendingSpillIdentities && len(pendingSpillOrder) <= maxPendingSpillIdentities {
		compacted := make([]string, len(pendingSpillOrder))
		copy(compacted, pendingSpillOrder)
		pendingSpillOrder = compacted
	}
}

func recordPendingSpillIdentity(path string, identity spillFileIdentity) {
	cleanPath := filepath.Clean(strings.TrimSpace(path))
	if cleanPath == "" || cleanPath == "." {
		return
	}
	pendingSpillMu.Lock()
	defer pendingSpillMu.Unlock()
	prunePendingSpillOrderLocked()
	if _, exists := pendingSpillIdentities[cleanPath]; !exists {
		for len(pendingSpillIdentities) >= maxPendingSpillIdentities && len(pendingSpillOrder) > 0 {
			oldest := pendingSpillOrder[0]
			pendingSpillOrder = pendingSpillOrder[1:]
			delete(pendingSpillIdentities, oldest)
		}
		pendingSpillOrder = append(pendingSpillOrder, cleanPath)
	}
	pendingSpillIdentities[cleanPath] = identity
}

func consumePendingSpillIdentity(path string) (spillFileIdentity, bool) {
	pendingSpillMu.Lock()
	defer pendingSpillMu.Unlock()
	identity, ok := pendingSpillIdentities[path]
	if ok {
		delete(pendingSpillIdentities, path)
		prunePendingSpillOrderLocked()
	}
	return identity, ok
}

func deletePendingSpillIdentity(path string) {
	pendingSpillMu.Lock()
	defer pendingSpillMu.Unlock()
	delete(pendingSpillIdentities, path)
	prunePendingSpillOrderLocked()
}

// RegisterSpillOwner binds a freshly-created spill artifact to its operation
// scope and pins its single-link regular-file identity. Continuation reads fail
// closed when an artifact has no pinned owner record.
func RegisterSpillOwner(path, scope string) {
	trimmedPath := strings.TrimSpace(path)
	if trimmedPath == "" || strings.TrimSpace(scope) == "" || hasRawTraversalOrNul(trimmedPath) {
		return
	}
	cleanPath := filepath.Clean(trimmedPath)
	if identity, ok := consumePendingSpillIdentity(cleanPath); ok {
		spillOwners.Store(cleanPath, spillOwnerRecord{
			scope:    scope,
			identity: identity,
			pinned:   true,
		})
		return
	}
	if raw, ok := spillOwners.Load(cleanPath); ok {
		if existing, valid := raw.(spillOwnerRecord); valid && existing.pinned {
			existing.scope = scope
			spillOwners.Store(cleanPath, existing)
			return
		}
	}
	identity, ok := probeSpillFileIdentityConfined(cleanPath)
	if !ok {
		spillOwners.Delete(cleanPath)
		return
	}
	spillOwners.Store(cleanPath, spillOwnerRecord{
		scope:    scope,
		identity: identity,
		pinned:   true,
	})
}

// UnregisterSpillOwner removes the operation scope and pinned identity for a spill artifact.
func UnregisterSpillOwner(path string) {
	trimmedPath := strings.TrimSpace(path)
	if trimmedPath == "" {
		return
	}
	cleanPath := filepath.Clean(trimmedPath)
	spillOwners.Delete(cleanPath)
	deletePendingSpillIdentity(cleanPath)
}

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
	if id == "" || filepath.Base(id) != id || filepath.IsAbs(id) || strings.ContainsAny(id, `/\`) {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return strings.HasSuffix(id, ".txt") && len(id) <= 192
}

func hasRawTraversalOrNul(path string) bool {
	if strings.ContainsRune(path, 0) {
		return true
	}
	for _, seg := range strings.FieldsFunc(path, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isSafeSinglePathSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, `/\`) {
		return false
	}
	for _, r := range seg {
		if r == 0 || unicode.IsControl(r) {
			return false
		}
	}
	return filepath.Base(seg) == seg
}

func isSpillSubdirMarker(seg string) bool {
	switch seg {
	case ".tool-outputs", ".mcp-outputs", "tool-outputs", "mcp-outputs":
		return true
	default:
		return false
	}
}

func joinRootPrefix(volRoot string, segs []string) string {
	if len(segs) == 0 {
		return volRoot
	}
	parts := make([]string, 0, len(segs)+1)
	parts = append(parts, volRoot)
	parts = append(parts, segs...)
	return filepath.Join(parts...)
}

// splitSpillRoot separates an absolute spill directory into a workspace/root
// boundary and relative path components that must be traversed strictly inside
// os.Root without following symlinks.
func splitSpillRoot(dir string) (string, []string, error) {
	raw := strings.TrimSpace(dir)
	if raw == "" || !filepath.IsAbs(raw) || hasRawTraversalOrNul(raw) {
		return "", nil, errors.New("spill directory path is invalid")
	}
	cleanDir := filepath.Clean(raw)
	vol := filepath.VolumeName(cleanDir)
	volRoot := vol + string(filepath.Separator)
	rest := strings.TrimPrefix(cleanDir[len(vol):], string(filepath.Separator))
	if rest == "" {
		return "", nil, errors.New("spill directory cannot be filesystem root")
	}
	segs := strings.Split(rest, string(filepath.Separator))
	for _, seg := range segs {
		if !isSafeSinglePathSegment(seg) {
			return "", nil, errors.New("spill directory contains invalid segment")
		}
	}

	// Confine all components from "playground" onward inside the workspace root.
	switch {
	case len(segs) >= 3 && segs[len(segs)-3] == "playground":
		idx := len(segs) - 3
		return joinRootPrefix(volRoot, segs[:idx]), segs[idx:], nil
	case len(segs) >= 2 && segs[len(segs)-2] == "playground":
		idx := len(segs) - 2
		return joinRootPrefix(volRoot, segs[:idx]), segs[idx:], nil
	case segs[len(segs)-1] == "playground":
		idx := len(segs) - 1
		return joinRootPrefix(volRoot, segs[:idx]), segs[idx:], nil
	}
	for i := len(segs) - 1; i >= 0; i-- {
		if segs[i] == "playground" {
			return joinRootPrefix(volRoot, segs[:i]), segs[i:], nil
		}
	}
	for i := len(segs) - 1; i >= 0; i-- {
		if isSpillSubdirMarker(segs[i]) {
			return joinRootPrefix(volRoot, segs[:i]), segs[i:], nil
		}
	}

	// For standalone spill directories without a workspace playground prefix,
	// anchor at the deepest existing real directory ancestor without following symlinks.
	for k := len(segs); k >= 1; k-- {
		candidate := joinRootPrefix(volRoot, segs[:k])
		info, err := os.Lstat(candidate)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", nil, errors.New("spill directory ancestor is not a real directory")
		}
		if k == len(segs) {
			parent := joinRootPrefix(volRoot, segs[:k-1])
			if k > 1 {
				parentInfo, parentErr := os.Lstat(parent)
				if parentErr != nil || parentInfo.Mode()&os.ModeSymlink != 0 || !parentInfo.IsDir() {
					return "", nil, errors.New("spill parent directory is not a real directory")
				}
			}
			return parent, segs[k-1:], nil
		}
		return candidate, segs[k:], nil
	}
	return "", nil, errors.New("spill directory root does not exist")
}

func canonicalizeSpillRootDir(rootDir string) (string, error) {
	canon, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(canon)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", errors.New("spill root is not a real directory")
	}
	return canon, nil
}

func stepSpillSubroot(parent *os.Root, seg string, create bool) (*os.Root, error) {
	if !isSafeSinglePathSegment(seg) {
		return nil, errors.New("invalid spill path segment")
	}
	info, err := parent.Lstat(seg)
	if errors.Is(err, fs.ErrNotExist) {
		if !create {
			return nil, err
		}
		if mkErr := parent.Mkdir(seg, 0o700); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
			return nil, mkErr
		}
		info, err = parent.Lstat(seg)
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("spill directory component is not a real directory")
	}
	child, err := parent.OpenRoot(seg)
	if err != nil {
		return nil, err
	}
	openedInfo, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, err
	}
	if !openedInfo.IsDir() || !os.SameFile(info, openedInfo) {
		_ = child.Close()
		return nil, errors.New("spill directory component changed during open")
	}
	afterInfo, err := parent.Lstat(seg)
	if err != nil || afterInfo.Mode()&os.ModeSymlink != 0 || !afterInfo.IsDir() || !os.SameFile(afterInfo, openedInfo) {
		_ = child.Close()
		return nil, errors.New("spill directory component changed after open")
	}
	return child, nil
}

func openSpillDirRoot(dir string, create bool) (*os.Root, error) {
	rootDir, relParts, err := splitSpillRoot(dir)
	if err != nil {
		return nil, err
	}
	canonRoot, err := canonicalizeSpillRootDir(rootDir)
	if err != nil {
		return nil, err
	}
	cur, err := os.OpenRoot(canonRoot)
	if err != nil {
		return nil, err
	}
	for _, seg := range relParts {
		next, stepErr := stepSpillSubroot(cur, seg, create)
		_ = cur.Close()
		if stepErr != nil {
			return nil, stepErr
		}
		cur = next
	}
	return cur, nil
}

func removeSpillDirConfined(dir string) error {
	rootDir, relParts, err := splitSpillRoot(dir)
	if err != nil {
		return err
	}
	if len(relParts) == 0 {
		return errors.New("spill cleanup target is empty")
	}
	canonRoot, err := canonicalizeSpillRootDir(rootDir)
	if err != nil {
		return err
	}
	cur, err := os.OpenRoot(canonRoot)
	if err != nil {
		return err
	}
	defer func() { _ = cur.Close() }()
	for _, seg := range relParts[:len(relParts)-1] {
		next, stepErr := stepSpillSubroot(cur, seg, false)
		if stepErr != nil {
			return stepErr
		}
		_ = cur.Close()
		cur = next
	}
	leaf := relParts[len(relParts)-1]
	if !isSafeSinglePathSegment(leaf) {
		return errors.New("invalid spill cleanup leaf segment")
	}
	info, err := cur.Lstat(leaf)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("spill cleanup target is not a real directory")
	}
	return cur.RemoveAll(leaf)
}

func probeSpillFileIdentityConfined(cleanPath string) (spillFileIdentity, bool) {
	base := filepath.Base(cleanPath)
	if !validSpillID(base) {
		return spillFileIdentity{}, false
	}
	dirRoot, err := openSpillDirRoot(filepath.Dir(cleanPath), false)
	if err != nil {
		return spillFileIdentity{}, false
	}
	defer dirRoot.Close()
	lstatBefore, err := dirRoot.Lstat(base)
	if err != nil || !lstatBefore.Mode().IsRegular() || lstatBefore.Mode()&os.ModeSymlink != 0 {
		return spillFileIdentity{}, false
	}
	file, err := openSpillInRootReadOnly(dirRoot, base)
	if err != nil {
		return spillFileIdentity{}, false
	}
	defer file.Close()
	identity, openedInfo, err := captureSpillFileIdentity(file)
	if err != nil || !os.SameFile(lstatBefore, openedInfo) {
		return spillFileIdentity{}, false
	}
	lstatAfter, err := dirRoot.Lstat(base)
	if err != nil || !lstatAfter.Mode().IsRegular() || lstatAfter.Mode()&os.ModeSymlink != 0 || !os.SameFile(lstatAfter, openedInfo) {
		return spillFileIdentity{}, false
	}
	return identity, true
}

// ReadSpillChunk serves the local tools/read_spill control RPC. The method is
// intentionally absent from upstream MCP tools/list and uses the same
// operation-scoped permission boundary as tools/call.
func ReadSpillChunk(dir, scope, spillID string, offset, maxBytes, budget int) (SpillChunk, error) {
	if strings.TrimSpace(dir) == "" || strings.TrimSpace(scope) == "" || hasRawTraversalOrNul(dir) {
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
	cleanDir := filepath.Clean(strings.TrimSpace(dir))
	path := filepath.Join(cleanDir, spillID)
	rawOwner, ok := spillOwners.Load(path)
	if !ok {
		return SpillChunk{}, ErrSpillUnavailable
	}
	record, ok := rawOwner.(spillOwnerRecord)
	if !ok || !record.pinned || record.scope != scope {
		return SpillChunk{}, ErrSpillUnavailable
	}

	dirRoot, err := openSpillDirRoot(dir, false)
	if err != nil {
		return SpillChunk{}, ErrSpillUnavailable
	}
	defer dirRoot.Close()

	lstatBefore, err := dirRoot.Lstat(spillID)
	if err != nil || !lstatBefore.Mode().IsRegular() || lstatBefore.Mode()&os.ModeSymlink != 0 {
		return SpillChunk{}, ErrSpillUnavailable
	}
	file, err := openSpillInRootReadOnly(dirRoot, spillID)
	if err != nil {
		return SpillChunk{}, ErrSpillUnavailable
	}
	defer file.Close()

	openedIdentity, openedInfo, err := captureSpillFileIdentity(file)
	if err != nil || openedIdentity != record.identity || !os.SameFile(lstatBefore, openedInfo) {
		return SpillChunk{}, ErrSpillUnavailable
	}
	lstatAfter, err := dirRoot.Lstat(spillID)
	if err != nil || !lstatAfter.Mode().IsRegular() || lstatAfter.Mode()&os.ModeSymlink != 0 || !os.SameFile(lstatAfter, openedInfo) {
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
