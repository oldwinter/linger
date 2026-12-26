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
	proofMarkerHeader    = "linger-org-proof\n"
	probeMarkerPrefix    = ".linger-org-probe-"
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

type probedNamePolicy struct {
	namePolicy
	caseProbed bool
	normProbed bool
}

// probeNamePolicyReadOnly probes existing entries in root read-only to match
// the mounted filesystem's actual case and Unicode normalization behavior
// without mutating root, recording whether each dimension was directly observed.
func probeNamePolicyReadOnly(root *os.Root) probedNamePolicy {
	res := probedNamePolicy{namePolicy: defaultNamePolicy()}
	if root == nil {
		return res
	}
	d, err := root.Open(".")
	if err != nil {
		return res
	}
	defer d.Close()
	names, err := d.Readdirnames(64)
	if err != nil && !errors.Is(err, io.EOF) {
		return res
	}
	for _, n := range names {
		if !res.caseProbed {
			if alt, ok := toggleFirstASCIIAlpha(n); ok {
				origInfo, err1 := root.Lstat(n)
				altInfo, err2 := root.Lstat(alt)
				if err1 == nil {
					if err2 == nil && os.SameFile(origInfo, altInfo) {
						res.caseInsensitive = true
						res.caseProbed = true
					} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
						res.caseInsensitive = false
						res.caseProbed = true
					}
				}
			}
		}
		if !res.normProbed {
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
						res.normInsensitive = true
						res.normProbed = true
					} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
						res.normInsensitive = false
						res.normProbed = true
					}
				}
			}
		}
		if res.caseProbed && res.normProbed {
			break
		}
	}
	return res
}

// detectNamePolicy returns the read-only filesystem policy for preview and
// readBatch, falling back cleanly to the OS native default when no probeable
// entry exists in root so case-sensitive filesystems are never falsely rejected.
func detectNamePolicy(root *os.Root) namePolicy {
	return probeNamePolicyReadOnly(root).namePolicy
}

// batchHasFoldedCollisionCandidates reports whether any two items in b have
// distinct exact names that collide when case-folded or NFC-normalized.
func batchHasFoldedCollisionCandidates(b *batch) (needsCase, needsNorm bool) {
	caseOnly := namePolicy{caseInsensitive: true, normInsensitive: false}
	normOnly := namePolicy{caseInsensitive: false, normInsensitive: true}
	both := namePolicy{caseInsensitive: true, normInsensitive: true}

	checkPair := func(a, c string) {
		if a == c {
			return
		}
		if caseOnly.fold(a) == caseOnly.fold(c) {
			needsCase = true
		}
		if normOnly.fold(a) == normOnly.fold(c) {
			needsNorm = true
		}
		if !needsCase && !needsNorm && both.fold(a) == both.fold(c) {
			needsCase = true
			needsNorm = true
		}
	}

	for i := range b.Items {
		for j := i + 1; j < len(b.Items); j++ {
			a, c := b.Items[i], b.Items[j]
			checkPair(a.Source, c.Source)
			checkPair(a.Folder, c.Folder)
			if both.fold(a.Folder) == both.fold(c.Folder) {
				checkPair(a.Name, c.Name)
			}
			if needsCase && needsNorm {
				return true, true
			}
		}
	}
	return needsCase, needsNorm
}

// probeNamePolicyWithTemp resolves indeterminate filesystem dimensions during
// mutating apply/preflight using ephemeral hidden probe files inside root that
// are always removed via defer, failing safe to conservative folding on error.
func probeNamePolicyWithTemp(root *os.Root, p probedNamePolicy, needCase, needNorm bool) probedNamePolicy {
	if root == nil || (!needCase && !needNorm) {
		return p
	}
	tok, err := newCreatingToken()
	if err != nil {
		if needCase {
			p.caseInsensitive = true
		}
		if needNorm {
			p.normInsensitive = true
		}
		return p
	}
	if needCase {
		lowerName := probeMarkerPrefix + tok + "-a"
		upperName := probeMarkerPrefix + tok + "-A"
		f, err := root.OpenFile(lowerName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			p.caseInsensitive = true
		} else {
			_ = f.Close()
			defer func() { _ = root.Remove(lowerName) }()
			origInfo, err1 := root.Lstat(lowerName)
			altInfo, err2 := root.Lstat(upperName)
			if err1 == nil {
				if err2 == nil && os.SameFile(origInfo, altInfo) {
					p.caseInsensitive = true
					p.caseProbed = true
				} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
					p.caseInsensitive = false
					p.caseProbed = true
				} else {
					p.caseInsensitive = true
				}
			} else {
				p.caseInsensitive = true
			}
		}
	}
	if needNorm {
		nfcName := probeMarkerPrefix + tok + "-caf\u00e9"
		nfdName := probeMarkerPrefix + tok + "-cafe\u0301"
		f, err := root.OpenFile(nfcName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			p.normInsensitive = true
		} else {
			_ = f.Close()
			defer func() { _ = root.Remove(nfcName) }()
			origInfo, err1 := root.Lstat(nfcName)
			altInfo, err2 := root.Lstat(nfdName)
			if err1 == nil {
				if err2 == nil && os.SameFile(origInfo, altInfo) {
					p.normInsensitive = true
					p.normProbed = true
				} else if errors.Is(err2, os.ErrNotExist) || (err2 == nil && !os.SameFile(origInfo, altInfo)) {
					p.normInsensitive = false
					p.normProbed = true
				} else {
					p.normInsensitive = true
				}
			} else {
				p.normInsensitive = true
			}
		}
	}
	return p
}

// resolveBatchNamePolicy uses read-only probing first and only creates an
// ephemeral temp probe in root when a batch actually contains a folded
// collision candidate on an unprobed filesystem dimension.
func resolveBatchNamePolicy(root *os.Root, b *batch) namePolicy {
	p := probeNamePolicyReadOnly(root)
	needsCase, needsNorm := batchHasFoldedCollisionCandidates(b)
	if (needsCase && !p.caseProbed) || (needsNorm && !p.normProbed) {
		p = probeNamePolicyWithTemp(root, p, needsCase && !p.caseProbed, needsNorm && !p.normProbed)
	}
	return p.namePolicy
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

// ensurePinnedStorageDir walks up to the deepest existing non-symlink ancestor,
// pins it with os.OpenRoot, and creates any missing subdirectories component by
// component strictly through pinned *os.Root handles (avoiding path-based MkdirAll).
func ensurePinnedStorageDir(storage string) (*os.Root, string, error) {
	cur := storage
	var missing []string
	for {
		info, err := os.Lstat(cur)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return nil, "", errInvalid
			}
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return nil, "", errInvalid
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}

	canonicalBase, err := filepath.EvalSymlinks(cur)
	if err != nil {
		return nil, "", errInvalid
	}
	beforeBase, err := os.Lstat(canonicalBase)
	if err != nil || !beforeBase.IsDir() {
		return nil, "", errInvalid
	}
	curRoot, err := os.OpenRoot(canonicalBase)
	if err != nil {
		return nil, "", err
	}
	openedBase, err := curRoot.Stat(".")
	if err != nil || !os.SameFile(beforeBase, openedBase) {
		_ = curRoot.Close()
		return nil, "", errChanged
	}

	for i := len(missing) - 1; i >= 0; i-- {
		seg := missing[i]
		if err := curRoot.Mkdir(seg, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			_ = curRoot.Close()
			return nil, "", err
		}
		beforeSeg, err := curRoot.Lstat(seg)
		if err != nil {
			_ = curRoot.Close()
			return nil, "", err
		}
		if !beforeSeg.IsDir() {
			_ = curRoot.Close()
			return nil, "", errInvalid
		}
		nextRoot, err := curRoot.OpenRoot(seg)
		if err != nil {
			_ = curRoot.Close()
			return nil, "", err
		}
		openedSeg, err := nextRoot.Stat(".")
		if err != nil || !os.SameFile(beforeSeg, openedSeg) {
			_ = nextRoot.Close()
			_ = curRoot.Close()
			return nil, "", errChanged
		}
		_ = curRoot.Close()
		curRoot = nextRoot
		canonicalBase = filepath.Join(canonicalBase, seg)
	}
	return curRoot, canonicalBase, nil
}

// openPinnedStorage validates, pins, and creates missing storage directories
// component-by-component through kernel-confined *os.Root handles so neither
// pre-creation MkdirAll nor post-validation symlink/junction swaps can escape.
func openPinnedStorage(canonicalRoot, rootID, storage string) (*os.Root, *os.Root, error) {
	if err := validateStoragePath(canonicalRoot, storage); err != nil {
		return nil, nil, err
	}
	storageRoot, canonicalStorage, err := ensurePinnedStorageDir(storage)
	if err != nil {
		return nil, nil, err
	}
	if isWithinOrSame(canonicalRoot, canonicalStorage) || isWithinOrSame(canonicalStorage, canonicalRoot) {
		_ = storageRoot.Close()
		return nil, nil, errInvalid
	}
	if err := tightenPinnedDirOS(storageRoot); err != nil {
		_ = storageRoot.Close()
		return nil, nil, err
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
	if err := tightenPinnedDirOS(subRoot); err != nil {
		_ = subRoot.Close()
		return nil, err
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

func isCreatingMarkerName(name string) bool {
	if !strings.HasPrefix(name, creatingMarkerPrefix) {
		return false
	}
	return validCreatingToken(name[len(creatingMarkerPrefix):])
}

func isInternalArtifactName(name string) bool {
	if isCreatingMarkerName(name) {
		return true
	}
	return strings.HasPrefix(name, probeMarkerPrefix) && len(name) >= len(probeMarkerPrefix)+32 && validCreatingToken(name[len(probeMarkerPrefix):len(probeMarkerPrefix)+32])
}

func proofMarkerPrefix(batchID string) string {
	return proofMarkerHeader + batchID + "\n"
}

func proofMarkerPayload(batchID, dirID string) string {
	return proofMarkerPrefix(batchID) + dirID
}

func validDirIDFormat(dirID string) bool {
	parts := strings.Split(dirID, ":")
	if len(parts) != 2 && len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		if _, err := strconv.ParseInt(p, 10, 64); err != nil {
			if _, uerr := strconv.ParseUint(p, 10, 64); uerr != nil {
				return false
			}
		}
	}
	return true
}

func (b *batch) proofPayloadMatchesBatch(payload string) bool {
	dirID, ok := strings.CutPrefix(payload, proofMarkerPrefix(b.ID))
	if !ok || !validDirIDFormat(dirID) {
		return false
	}
	hasUnboundPending := false
	for _, it := range b.Items {
		if it.DirID == dirID {
			return true
		}
		if it.DirID == "" {
			hasUnboundPending = true
		}
	}
	return b.Undoing && hasUnboundPending
}

// cleanupBatchMarker removes ONLY this batch's own verified proof marker after
// a durable journal commit. It never sweeps unrelated files or other batches'
// active proof markers, and refuses to delete a file whose content does not
// match this batch's exact ID and DirID payload.
func (b *batch) cleanupBatchMarker(root *os.Root) error {
	tok := b.CleanupToken
	if tok == "" {
		return nil
	}
	if !validCreatingToken(tok) {
		b.CleanupToken = ""
		return nil
	}
	marker := creatingMarkerName(tok)
	info, err := root.Lstat(marker)
	if errors.Is(err, os.ErrNotExist) {
		b.CleanupToken = ""
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > 512 {
		b.CleanupToken = ""
		return nil
	}
	mf, err := root.OpenFile(marker, readFlags, 0)
	if errors.Is(err, os.ErrNotExist) {
		b.CleanupToken = ""
		return nil
	}
	if err != nil {
		return err
	}
	opened, err := mf.Stat()
	if err != nil {
		_ = mf.Close()
		return err
	}
	if !os.SameFile(info, opened) {
		_ = mf.Close()
		return nil
	}
	_, err = identity(mf)
	if errors.Is(err, errInvalid) {
		_ = mf.Close()
		b.CleanupToken = ""
		return nil
	}
	if err != nil {
		_ = mf.Close()
		return err
	}
	data, err := io.ReadAll(io.LimitReader(mf, 513))
	_ = mf.Close()
	if err != nil {
		return err
	}
	if !b.proofPayloadMatchesBatch(string(data)) {
		b.CleanupToken = ""
		return nil
	}
	if err := root.Remove(marker); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	b.CleanupToken = ""
	return nil
}

// createOwnedDirectory creates a new target subfolder and writes a private
// sibling proof file in root binding this batch's ID and random token to the
// new directory's exact filesystem identity until the caller durably records
// DirID. The new directory itself stays empty.
func (b *batch) createOwnedDirectory(root *os.Root, it *item, save func() error) error {
	tok, err := newCreatingToken()
	if err != nil {
		return err
	}
	b.Creating = it.Folder
	b.CreatingToken = tok
	if err := save(); err != nil {
		return err
	}
	if err := root.Mkdir(it.Folder, 0o700); err != nil {
		return b.failDirectoryCreate(it, err, save)
	}
	sub, id, err := child(root, it.Folder)
	if err != nil {
		return b.failDirectoryCreate(it, err, save)
	}
	_ = sub.Close()
	marker := creatingMarkerName(tok)
	mf, err := root.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return b.failDirectoryCreate(it, err, save)
	}
	_, writeErr := mf.WriteString(proofMarkerPayload(b.ID, id))
	syncErr := mf.Sync()
	closeErr := mf.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = root.Remove(marker)
		if writeErr != nil {
			return b.failDirectoryCreate(it, writeErr, save)
		}
		if syncErr != nil {
			return b.failDirectoryCreate(it, syncErr, save)
		}
		return b.failDirectoryCreate(it, closeErr, save)
	}
	b.bindDirectory(it.Folder, id)
	return nil
}

// recoverOwnedDirectory refuses to adopt a pre-existing unrelated empty
// directory; it binds b.Creating only when the directory is empty and a
// single-link proof file for b.CreatingToken in root matches this batch's ID
// and the directory's exact DirID. Removal is deferred via b.CleanupToken
// until AFTER the updated journal is durably saved.
func (b *batch) recoverOwnedDirectory(root *os.Root) error {
	if b.Creating == "" {
		return nil
	}
	var marker string
	if validCreatingToken(b.CreatingToken) {
		marker = creatingMarkerName(b.CreatingToken)
	}
	sub, id, err := child(root, b.Creating)
	if errors.Is(err, os.ErrNotExist) {
		if b.CreatingToken != "" {
			b.CleanupToken = b.CreatingToken
		}
		b.Creating = ""
		b.CreatingToken = ""
		return nil
	}
	if err != nil {
		return errChanged
	}
	defer sub.Close()
	if marker == "" {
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
	info, err := root.Lstat(marker)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 512 {
		return errChanged
	}
	mf, err := root.OpenFile(marker, readFlags, 0)
	if err != nil {
		return errChanged
	}
	opened, statErr := mf.Stat()
	_, idErr := identity(mf)
	proof, proofErr := io.ReadAll(io.LimitReader(mf, 513))
	_ = mf.Close()
	if statErr != nil || idErr != nil || proofErr != nil || !os.SameFile(info, opened) || string(proof) != proofMarkerPayload(b.ID, id) {
		return errChanged
	}
	b.bindDirectory(b.Creating, id)
	return nil
}

func (b *batch) retireCreating() {
	if b.Creating != "" && validCreatingToken(b.CreatingToken) {
		b.CleanupToken = b.CreatingToken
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

func validStateIssueCombination(undoing bool, state, code string) bool {
	switch state {
	case "restored":
		return code == ""
	case "moved":
		return undoing || code == ""
	case "moving", "restoring":
		return code == "" || code == "changed"
	case "pending":
		return validBatchItemIssue(code)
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
		if !leaf(b.Creating) || b.Undoing || b.Stale || !validCreatingToken(b.CreatingToken) {
			return errInvalid
		}
	}
	if b.CleanupToken != "" && (!validCreatingToken(b.CleanupToken) || b.CleanupToken == b.CreatingToken) {
		return errInvalid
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
		if !validStateIssueCombination(b.Undoing, it.State, it.Issue) {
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
