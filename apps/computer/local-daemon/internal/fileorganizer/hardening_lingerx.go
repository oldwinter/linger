package fileorganizer

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	statefs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/text/unicode/norm"
)

const (
	maxRequestBytes      = 2 << 20
	creatingMarkerPrefix = ".linger-org-creating-"
	minBatchCreatedMilli = int64(946684800000)  // 2000-01-01T00:00:00Z
	maxBatchCreatedMilli = int64(4102444800000) // 2100-01-01T00:00:00Z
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

// decodeRequest enforces a strict 2 MiB upper bound (even for trailing whitespace),
// requires a top-level JSON object, disallows unknown fields, and rejects trailing tokens.
func decodeRequest(in io.Reader, dst *request) error {
	raw, err := io.ReadAll(io.LimitReader(in, maxRequestBytes+1))
	if err != nil {
		return err
	}
	if int64(len(raw)) > maxRequestBytes {
		return errInvalid
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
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

type namePolicy struct {
	caseInsensitive bool
	normInsensitive bool
}

func defaultNamePolicy() namePolicy {
	switch runtime.GOOS {
	case "darwin":
		return namePolicy{caseInsensitive: true, normInsensitive: true}
	case "windows":
		return namePolicy{caseInsensitive: true, normInsensitive: false}
	default:
		return namePolicy{caseInsensitive: false, normInsensitive: false}
	}
}

func (p namePolicy) fold(name string) string {
	if p.normInsensitive {
		name = norm.NFC.String(name)
	}
	if p.caseInsensitive {
		name = strings.ToLower(name)
	}
	return name
}

func toggleFirstASCIIAlpha(s string) (string, bool) {
	b := []byte(s)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - ('a' - 'A')
			return string(b), true
		}
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
			return string(b), true
		}
	}
	return "", false
}

// detectNamePolicy probes existing entries in root read-only to match the
// mounted filesystem's actual case and Unicode normalization behavior without
// mutating root, falling back to OS defaults when no suitable entry exists.
func detectNamePolicy(root *os.Root) namePolicy {
	p := defaultNamePolicy()
	if root == nil {
		return p
	}
	d, err := root.Open(".")
	if err != nil {
		return p
	}
	defer d.Close()
	names, err := d.Readdirnames(64)
	if err != nil && !errors.Is(err, io.EOF) {
		return p
	}
	caseProbed := false
	normProbed := false
	for _, n := range names {
		if !caseProbed {
			if alt, ok := toggleFirstASCIIAlpha(n); ok {
				origInfo, err1 := root.Lstat(n)
				altInfo, err2 := root.Lstat(alt)
				if err1 == nil {
					if err2 == nil && os.SameFile(origInfo, altInfo) {
						p.caseInsensitive = true
						caseProbed = true
					} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
						p.caseInsensitive = false
						caseProbed = true
					}
				}
			}
		}
		if !normProbed {
			nfc := norm.NFC.String(n)
			nfd := norm.NFD.String(n)
			if nfc != nfd {
				alt := nfc
				if alt == n {
					alt = nfd
				}
				origInfo, err1 := root.Lstat(n)
				altInfo, err2 := root.Lstat(alt)
				if err1 == nil {
					if err2 == nil && os.SameFile(origInfo, altInfo) {
						p.normInsensitive = true
						normProbed = true
					} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
						p.normInsensitive = false
						normProbed = true
					}
				}
			}
		}
		if caseProbed && normProbed {
			break
		}
	}
	return p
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

// openPinnedStorage validates, creates/verifies owner-only storage directories,
// and pins both the top-level storage root and per-folder state subdirectory as
// kernel-confined *os.Root handles so post-validation symlink swaps cannot escape.
func openPinnedStorage(canonicalRoot, rootID, storage string) (*os.Root, *os.Root, error) {
	if err := validateStoragePath(canonicalRoot, storage); err != nil {
		return nil, nil, err
	}
	if err := statefs.EnsureDir(storage); err != nil {
		return nil, nil, err
	}
	before, err := os.Lstat(storage)
	if err != nil || !before.IsDir() {
		return nil, nil, errInvalid
	}
	storageRoot, err := os.OpenRoot(storage)
	if err != nil {
		return nil, nil, err
	}
	opened, err := storageRoot.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		_ = storageRoot.Close()
		return nil, nil, errChanged
	}
	resolved, err := filepath.EvalSymlinks(storage)
	if err != nil || isWithinOrSame(canonicalRoot, resolved) || isWithinOrSame(resolved, canonicalRoot) {
		_ = storageRoot.Close()
		return nil, nil, errInvalid
	}
	afterResolved, err := os.Lstat(resolved)
	if err != nil || !os.SameFile(opened, afterResolved) {
		_ = storageRoot.Close()
		return nil, nil, errChanged
	}
	dirFile, err := storageRoot.Open(".")
	if err != nil {
		_ = storageRoot.Close()
		return nil, nil, err
	}
	checkErr := statefs.CheckFile(dirFile, "directory", true)
	_ = dirFile.Close()
	if checkErr != nil {
		_ = storageRoot.Close()
		return nil, nil, checkErr
	}

	subName := fmt.Sprintf("%x", sha256.Sum256([]byte(canonicalRoot+"\x00"+rootID)))
	stateRoot, err := openStateSubRoot(storageRoot, subName)
	if err != nil {
		_ = storageRoot.Close()
		return nil, nil, err
	}
	return storageRoot, stateRoot, nil
}

func openStateSubRoot(storageRoot *os.Root, subName string) (*os.Root, error) {
	if err := storageRoot.Mkdir(subName, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	before, err := storageRoot.Lstat(subName)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, errInvalid
	}
	subRoot, err := storageRoot.OpenRoot(subName)
	if err != nil {
		return nil, err
	}
	opened, err := subRoot.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		_ = subRoot.Close()
		return nil, errChanged
	}
	dirFile, err := subRoot.Open(".")
	if err != nil {
		_ = subRoot.Close()
		return nil, err
	}
	checkErr := statefs.CheckFile(dirFile, "directory", true)
	_ = dirFile.Close()
	if checkErr != nil {
		_ = subRoot.Close()
		return nil, checkErr
	}
	return subRoot, nil
}

func acquireRootLock(stateRoot *os.Root) (*os.File, bool, error) {
	if info, err := stateRoot.Lstat("lock"); err == nil && !info.Mode().IsRegular() {
		return nil, false, errInvalid
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	f, err := stateRoot.OpenFile("lock", os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, false, err
	}
	if err := statefs.CheckFile(f, "file", false); err != nil {
		_ = f.Close()
		return nil, false, err
	}
	opened, err := f.Stat()
	after, lerr := stateRoot.Lstat("lock")
	if err != nil || lerr != nil || !os.SameFile(opened, after) {
		_ = f.Close()
		return nil, false, errChanged
	}
	held, err := statefs.TryLock(f)
	if !held || err != nil {
		_ = f.Close()
		return nil, false, err
	}
	return f, true, nil
}

func loadFromRoot(dir *os.Root, name string, v any) error {
	before, err := dir.Lstat(name)
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() {
		return errInvalid
	}
	f, err := dir.OpenFile(name, readFlags, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(before, opened) {
		return errChanged
	}
	if err := statefs.CheckFile(f, "file", true); err != nil {
		return err
	}
	data, err := io.ReadAll(io.LimitReader(f, maxRequestBytes+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > maxRequestBytes {
		return errors.New("private file exceeds size limit")
	}
	return unmarshalNonNull(data, v)
}

func writeToRoot(dir *os.Root, name string, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if before, err := dir.Lstat(name); err == nil {
		if !before.Mode().IsRegular() {
			return errInvalid
		}
		existing, err := dir.OpenFile(name, readFlags, 0)
		if err != nil {
			return err
		}
		opened, statErr := existing.Stat()
		checkErr := statefs.CheckFile(existing, "file", true)
		_ = existing.Close()
		if statErr != nil || !os.SameFile(before, opened) || checkErr != nil {
			return errInvalid
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmp := "." + name + "." + hex.EncodeToString(nonce[:]) + ".tmp"
	f, err := dir.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = dir.Remove(tmp)
		}
	}()
	if err := statefs.CheckFile(f, "file", true); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := dir.Rename(tmp, name); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func listRootEntries(dir *os.Root) ([]string, error) {
	d, err := dir.Open(".")
	if err != nil {
		return nil, err
	}
	defer d.Close()
	names, err := d.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	slices.Sort(names)
	slices.Reverse(names)
	return names, nil
}

func isLowerHex(s string, length int) bool {
	if len(s) != length {
		return false
	}
	for i := range len(s) {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func newCreatingToken() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func validCreatingToken(tok string) bool {
	return isLowerHex(tok, 32)
}

func creatingMarkerName(tok string) string {
	return creatingMarkerPrefix + tok
}

// createOwnedDirectory creates a new target subfolder and writes a private
// sibling proof file in root binding the batch's random token to the new
// directory's exact filesystem identity until the caller durably records DirID.
// The new directory itself stays empty, and crash recovery binds b.Creating
// only if the directory is empty and matches the recorded proof identity.
func (b *batch) createOwnedDirectory(root *os.Root, it *item, save func() error) (string, error) {
	tok, err := newCreatingToken()
	if err != nil {
		return "", err
	}
	b.Creating = it.Folder
	b.CreatingToken = tok
	if err := save(); err != nil {
		return "", err
	}
	if err := root.Mkdir(it.Folder, 0o700); err != nil {
		return "", b.failDirectoryCreate(it, err, save)
	}
	sub, id, err := child(root, it.Folder)
	if err != nil {
		return "", b.failDirectoryCreate(it, err, save)
	}
	_ = sub.Close()
	marker := creatingMarkerName(tok)
	mf, err := root.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", b.failDirectoryCreate(it, err, save)
	}
	_, writeErr := mf.WriteString(id)
	syncErr := mf.Sync()
	closeErr := mf.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = root.Remove(marker)
		if writeErr != nil {
			return "", b.failDirectoryCreate(it, writeErr, save)
		}
		if syncErr != nil {
			return "", b.failDirectoryCreate(it, syncErr, save)
		}
		return "", b.failDirectoryCreate(it, closeErr, save)
	}
	b.bindDirectory(it.Folder, id)
	return marker, nil
}

// recoverOwnedDirectory refuses to adopt a pre-existing unrelated empty
// directory; it binds b.Creating only when the directory is empty and a
// single-link proof file for b.CreatingToken in root matches its exact DirID.
func (b *batch) recoverOwnedDirectory(root *os.Root) error {
	if b.Creating == "" {
		return nil
	}
	sub, id, err := child(root, b.Creating)
	if errors.Is(err, os.ErrNotExist) {
		if validCreatingToken(b.CreatingToken) {
			_ = root.Remove(creatingMarkerName(b.CreatingToken))
		}
		b.Creating = ""
		b.CreatingToken = ""
		return nil
	}
	if err != nil {
		return errChanged
	}
	defer sub.Close()
	if !validCreatingToken(b.CreatingToken) {
		return errChanged
	}
	f, err := sub.Open(".")
	if err != nil {
		return err
	}
	_, readErr := f.Readdirnames(1)
	_ = f.Close()
	if !errors.Is(readErr, io.EOF) {
		return errChanged
	}
	marker := creatingMarkerName(b.CreatingToken)
	info, err := root.Lstat(marker)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256 {
		return errChanged
	}
	mf, err := root.OpenFile(marker, readFlags, 0)
	if err != nil {
		return errChanged
	}
	opened, statErr := mf.Stat()
	_, idErr := identity(mf)
	proof, proofErr := io.ReadAll(io.LimitReader(mf, 257))
	_ = mf.Close()
	if statErr != nil || idErr != nil || proofErr != nil || !os.SameFile(info, opened) || string(proof) != id {
		return errChanged
	}
	if err := root.Remove(marker); err != nil {
		return err
	}
	b.bindDirectory(b.Creating, id)
	return nil
}

func (b *batch) retireCreating(root *os.Root) {
	if b.Creating != "" && validCreatingToken(b.CreatingToken) {
		_ = root.Remove(creatingMarkerName(b.CreatingToken))
	}
	b.Creating = ""
	b.CreatingToken = ""
}

func validBatchItemState(state string) bool {
	switch state {
	case "pending", "moving", "moved", "restoring", "restored":
		return true
	default:
		return false
	}
}

func validBatchItemIssue(code string) bool {
	switch code {
	case "", "invalid", "changed", "occupied", "failed":
		return true
	default:
		return false
	}
}

func validStamp(stamp string) bool {
	parts := strings.Split(stamp, ":")
	if len(parts) != 5 && len(parts) != 6 {
		return false
	}
	for _, num := range parts[:len(parts)-1] {
		if num == "" {
			return false
		}
		if _, err := strconv.ParseInt(num, 10, 64); err != nil {
			if _, uerr := strconv.ParseUint(num, 10, 64); uerr != nil {
				return false
			}
		}
	}
	return isLowerHex(parts[len(parts)-1], 64)
}

func validBatchMetadata(b *batch, persisted bool) bool {
	if b.Created < 0 {
		return false
	}
	if !persisted && b.ID == "" && b.Created == 0 {
		return true
	}
	if !batchName.MatchString(b.ID) {
		return false
	}
	if b.Created < minBatchCreatedMilli || b.Created > maxBatchCreatedMilli {
		return false
	}
	prefix, _, ok := strings.Cut(b.ID, "-")
	if !ok {
		return false
	}
	idMillis, err := strconv.ParseInt(prefix, 10, 64)
	return err == nil && idMillis == b.Created
}

// validateBatchWithPolicy enforces batch-wide structural and semantic invariants
// before any journal write or filesystem mutation: metadata timestamps, valid
// enums, state-transition consistency, Creating ownership invariants, unique
// sources/targets under the filesystem's folding policy, and consistent DirIDs.
func validateBatchWithPolicy(b *batch, persisted bool, policy namePolicy) error {
	if len(b.Items) > maxFiles {
		return errInvalid
	}
	if persisted && len(b.Items) == 0 {
		return errInvalid
	}
	if !validBatchMetadata(b, persisted) {
		return errInvalid
	}
	if b.Creating == "" {
		if b.CreatingToken != "" {
			return errInvalid
		}
	} else {
		if !leaf(b.Creating) || b.Undoing || b.Stale {
			return errInvalid
		}
		if b.CreatingToken != "" && !validCreatingToken(b.CreatingToken) {
			return errInvalid
		}
	}

	seenSources := make(map[string]struct{}, len(b.Items))
	seenTargets := make(map[string]struct{}, len(b.Items))
	folderSpelling := make(map[string]string, len(b.Items))
	folderDirID := make(map[string]string, len(b.Items))
	creatingMatched := b.Creating == ""

	for _, it := range b.Items {
		if !leaf(it.Source) || !leaf(it.Folder) || !leaf(it.Name) {
			return errInvalid
		}
		if !slices.Contains(groups, it.Group) || !validBatchItemState(it.State) || !validBatchItemIssue(it.Issue) {
			return errInvalid
		}
		if !validStamp(it.Stamp) {
			return errInvalid
		}
		if it.State != "pending" && it.DirID == "" {
			return errInvalid
		}
		if !b.Undoing && (it.State == "restoring" || it.State == "restored") {
			return errInvalid
		}
		if b.Creating != "" && it.Folder == b.Creating && it.State == "pending" && it.DirID == "" {
			creatingMatched = true
		}

		sk := policy.fold(it.Source)
		if _, dup := seenSources[sk]; dup {
			return errInvalid
		}
		seenSources[sk] = struct{}{}

		fk := policy.fold(it.Folder)
		if prev, ok := folderSpelling[fk]; ok {
			if prev != it.Folder || folderDirID[fk] != it.DirID {
				return errInvalid
			}
		} else {
			folderSpelling[fk] = it.Folder
			folderDirID[fk] = it.DirID
		}

		tk := fk + "/" + policy.fold(it.Name)
		if _, dup := seenTargets[tk]; dup {
			return errInvalid
		}
		seenTargets[tk] = struct{}{}
	}
	if !creatingMatched {
		return errInvalid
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
	b.CreatingToken = ""
	it.Issue = issue(err)
	if errors.Is(err, errChanged) {
		b.Stale = true
	}
	if saveErr := save(); saveErr != nil {
		return saveErr
	}
	return err
}
