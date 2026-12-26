package fileorganizer

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"
)

var errBusy = errors.New("busy")

// resultCode maps top-level dispatch errors to the Desktop protocol code set,
// keeping per-item issue codes strictly within OrganizerIssue.
func resultCode(err error) string {
	if errors.Is(err, errBusy) {
		return "busy"
	}
	return issue(err)
}

// classifyRenameErr normalizes OS rename errors so a vanished source retires a
// stale batch as "changed" and destination collisions report "occupied".
func classifyRenameErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, errInvalid) || errors.Is(err, errChanged) || errors.Is(err, errOccupied) {
		return err
	}
	if errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: %w", errChanged, err)
	}
	if errors.Is(err, os.ErrExist) {
		return fmt.Errorf("%w: %w", errOccupied, err)
	}
	return err
}

func decodeRequest(in io.Reader, dst *request) error {
	dec := json.NewDecoder(io.LimitReader(in, 2<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errInvalid
	}
	return nil
}

func unmarshalNonNull(data []byte, v any) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return errInvalid
	}
	return json.Unmarshal(trimmed, v)
}

func hasControlRune(s string) bool {
	return !utf8.ValidString(s) || strings.IndexFunc(s, unicode.IsControl) >= 0
}

// resolveLongestExistingPath resolves symlinks along the deepest existing
// ancestor of target so overlap checks remain accurate when storage does not
// exist yet or passes through OS-level aliases (such as /var -> /private/var).
func resolveLongestExistingPath(target string) (string, error) {
	var tail []string
	cur := target
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return resolved, nil
		}
		// Reject a dangling symlink rather than walking above it.
		if info, lerr := os.Lstat(cur); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", errInvalid
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func isWithinOrSame(base, candidate string) bool {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		base = key(base)
		candidate = key(candidate)
	}
	rel, err := filepath.Rel(base, candidate)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// validateStoragePath rejects uncleaned, control-containing, or Root-overlapping
// storage locations so rules, locks, and batch journals can never collide with
// user files inside Root.
func validateStoragePath(canonicalRoot, storage string) error {
	if storage == "" || !filepath.IsAbs(storage) || hasControlRune(storage) {
		return errInvalid
	}
	if filepath.Clean(storage) != storage {
		return errInvalid
	}
	resolvedStorage, err := resolveLongestExistingPath(storage)
	if err != nil {
		return errInvalid
	}
	if isWithinOrSame(canonicalRoot, resolvedStorage) || isWithinOrSame(resolvedStorage, canonicalRoot) {
		return errInvalid
	}
	return nil
}

func validBatchItemState(state string) bool {
	switch state {
	case "pending", "moving", "moved", "restoring", "restored":
		return true
	default:
		return false
	}
}

// validateBatch enforces batch-wide structural invariants before any journal
// write or filesystem mutation: unique sources, unique case/NFC-folded targets,
// single canonical spelling and DirID per folder, valid states, and non-empty stamps.
func validateBatch(b *batch, requireNonEmpty bool) error {
	if len(b.Items) > maxFiles {
		return errInvalid
	}
	if requireNonEmpty && len(b.Items) == 0 {
		return errInvalid
	}
	if b.Creating != "" && !leaf(b.Creating) {
		return errInvalid
	}

	seenSources := make(map[string]struct{}, len(b.Items))
	seenTargets := make(map[string]struct{}, len(b.Items))
	folderSpelling := make(map[string]string, len(b.Items))
	folderDirID := make(map[string]string, len(b.Items))

	for _, it := range b.Items {
		if !leaf(it.Source) || !leaf(it.Folder) || !leaf(it.Name) || it.Stamp == "" || !validBatchItemState(it.State) {
			return errInvalid
		}
		if it.State != "pending" && it.DirID == "" {
			return errInvalid
		}
		sk := key(it.Source)
		if _, dup := seenSources[sk]; dup {
			return errInvalid
		}
		seenSources[sk] = struct{}{}

		fk := key(it.Folder)
		if prev, ok := folderSpelling[fk]; ok {
			if prev != it.Folder || folderDirID[fk] != it.DirID {
				return errInvalid
			}
		} else {
			folderSpelling[fk] = it.Folder
			folderDirID[fk] = it.DirID
		}

		tk := fk + "/" + key(it.Name)
		if _, dup := seenTargets[tk]; dup {
			return errInvalid
		}
		seenTargets[tk] = struct{}{}
	}
	return nil
}

func batchIndices(n int, undo bool) []int {
	indices := make([]int, n)
	if undo {
		for i := range n {
			indices[i] = n - 1 - i
		}
		return indices
	}
	for i := range n {
		indices[i] = i
	}
	return indices
}

func (b *batch) failDirectoryCreate(it *item, err error, save func() error) error {
	b.Creating = ""
	it.Issue = issue(err)
	if errors.Is(err, errChanged) {
		b.Stale = true
	}
	if saveErr := save(); saveErr != nil {
		return saveErr
	}
	return err
}
