package vaultmirror

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
)

var fixedMirrorZipModTime = time.Date(1980, time.January, 1, 0, 0, 0, 0, time.UTC)

// ValidateRelativePath validates and normalizes a forward-slash relative path
// inside a mirror root, rejecting traversal, absolute paths, and null bytes.
func ValidateRelativePath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, 0) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "\\") {
		return "", fmt.Errorf("%w: unsafe mirror path", ErrInvalid)
	}
	slash := strings.ReplaceAll(raw, "\\", "/")
	for _, seg := range strings.Split(slash, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: unsafe mirror path segment", ErrInvalid)
		}
		if len(seg) >= 2 && seg[1] == ':' && ((seg[0] >= 'A' && seg[0] <= 'Z') || (seg[0] >= 'a' && seg[0] <= 'z')) {
			return "", fmt.Errorf("%w: drive-prefixed mirror path is not allowed", ErrInvalid)
		}
	}
	clean := path.Clean(slash)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", fmt.Errorf("%w: invalid mirror path", ErrInvalid)
	}
	return clean, nil
}

// SyncOutcome describes what a single incremental disk sync pass did.
type SyncOutcome struct {
	Manifest               Manifest
	WrittenFiles           []string
	UnchangedFiles         int
	RemovedFiles           []string
	PreservedExternalEdits []string
}

// ReadManifest loads manifest.json from mirrorDir, returning an empty Manifest
// when the directory has not been synced yet.
func ReadManifest(mirrorDir string) (Manifest, bool, error) {
	raw, err := readContainedFile(mirrorDir, ManifestFilename, MaxMirrorFileReadBytes)
	if errors.Is(err, os.ErrNotExist) {
		return Manifest{
			SchemaVersion: ManifestSchemaVersion,
			AgentDirs:     map[string]string{},
			Entries:       map[string]ManifestEntry{},
			Redactions:    []RedactionFinding{},
		}, false, nil
	}
	if err != nil {
		return Manifest{}, false, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, false, fmt.Errorf("decode vault mirror manifest: %w", err)
	}
	if m.AgentDirs == nil {
		m.AgentDirs = map[string]string{}
	}
	if m.Entries == nil {
		m.Entries = map[string]ManifestEntry{}
	}
	if m.Redactions == nil {
		m.Redactions = []RedactionFinding{}
	}
	return m, true, nil
}

// SyncToDisk incrementally projects desired files into mirrorDir using atomic
// temp-file + fsync + rename writes. Files unchanged on disk are skipped so
// mtimes stay untouched, and externally modified files are NEVER overwritten
// unless explicitly listed in forceOverwrite.
func SyncToDisk(
	mirrorDir, tenantID, ownerActorID string,
	desired map[string]RenderedFile,
	agentDirs map[string]string,
	redactions []RedactionFinding,
	forceOverwrite map[string]bool,
	now time.Time,
) (SyncOutcome, error) {
	if err := ensureRegularDirectory(mirrorDir, 0o700); err != nil {
		return SyncOutcome{}, err
	}
	prev, _, err := ReadManifest(mirrorDir)
	if err != nil {
		// Corrupt manifest falls back to empty baseline so recovery can proceed.
		prev = Manifest{
			SchemaVersion: ManifestSchemaVersion,
			AgentDirs:     map[string]string{},
			Entries:       map[string]ManifestEntry{},
			Redactions:    []RedactionFinding{},
		}
	}

	nextEntries := make(map[string]ManifestEntry, len(desired))
	written := make([]string, 0)
	removed := make([]string, 0)
	preserved := make([]string, 0)
	unchanged := 0

	desiredPaths := make([]string, 0, len(desired))
	for rel := range desired {
		desiredPaths = append(desiredPaths, rel)
	}
	slices.Sort(desiredPaths)

	for _, rel := range desiredPaths {
		file := desired[rel]
		cleanRel, valErr := ValidateRelativePath(rel)
		if valErr != nil {
			return SyncOutcome{}, valErr
		}
		if cleanRel == ManifestFilename {
			continue
		}

		diskBytes, diskErr := readContainedFile(mirrorDir, cleanRel, MaxMirrorFileReadBytes)
		hasDisk := diskErr == nil
		if diskErr != nil && !errors.Is(diskErr, os.ErrNotExist) {
			return SyncOutcome{}, diskErr
		}
		diskHash := ""
		if hasDisk {
			diskHash = sha256Hex(diskBytes)
		}

		prevEntry, hadPrev := prev.Entries[cleanRel]
		externallyModified := hasDisk && diskHash != file.SHA256 && (!hadPrev || diskHash != prevEntry.SyncedSHA256)
		if externallyModified && !forceOverwrite[cleanRel] {
			// Preserve the user's external edit untouched (including when manifest.json
			// is missing or corrupt) and keep the previous synced baseline if one existed.
			preserved = append(preserved, cleanRel)
			if hadPrev {
				nextEntries[cleanRel] = prevEntry
			}
			continue
		}

		if hasDisk && diskHash == file.SHA256 {
			unchanged++
		} else {
			if err := atomicWriteContainedFile(mirrorDir, cleanRel, file.Content, 0o600); err != nil {
				return SyncOutcome{}, err
			}
			written = append(written, cleanRel)
		}

		nextEntries[cleanRel] = ManifestEntry{
			RelativePath:     cleanRel,
			AssetKind:        file.AssetKind,
			AgentActorID:     file.AgentActorID,
			AgentName:        file.AgentName,
			Editable:         file.Editable && !file.ApplyBackBlocked,
			ReadOnlyReason:   file.ReadOnlyReason,
			BaseRevision:     file.BaseRevision,
			SyncedSHA256:     file.SHA256,
			SizeBytes:        int64(len(file.Content)),
			RedactionCount:   len(file.Redactions),
			ApplyBackBlocked: file.ApplyBackBlocked,
			UpdatedAt:        file.UpdatedAt.UTC(),
		}
	}

	// Remove stale files from previous sync ONLY if untouched on disk.
	prevPaths := make([]string, 0, len(prev.Entries))
	for rel := range prev.Entries {
		if _, stillDesired := desired[rel]; !stillDesired {
			prevPaths = append(prevPaths, rel)
		}
	}
	slices.Sort(prevPaths)
	for _, rel := range prevPaths {
		prevEntry := prev.Entries[rel]
		diskBytes, diskErr := readContainedFile(mirrorDir, rel, MaxMirrorFileReadBytes)
		if errors.Is(diskErr, os.ErrNotExist) {
			continue
		}
		if diskErr != nil {
			continue
		}
		if sha256Hex(diskBytes) != prevEntry.SyncedSHA256 && !forceOverwrite[rel] {
			// User modified a file whose authority disappeared: preserve it!
			preserved = append(preserved, rel)
			nextEntries[rel] = prevEntry
			continue
		}
		if err := removeContainedFileAndPruneEmptyParents(mirrorDir, rel); err == nil {
			removed = append(removed, rel)
		}
	}

	if redactions == nil {
		redactions = []RedactionFinding{}
	}
	nextManifest := Manifest{
		SchemaVersion: ManifestSchemaVersion,
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		SyncedAt:      now.UTC(),
		AgentDirs:     agentDirs,
		Entries:       nextEntries,
		Redactions:    redactions,
	}
	manifestBytes, err := marshalPrettyJSON(nextManifest)
	if err != nil {
		return SyncOutcome{}, err
	}
	if err := atomicWriteContainedFile(mirrorDir, ManifestFilename, manifestBytes, 0o600); err != nil {
		return SyncOutcome{}, err
	}

	slices.Sort(written)
	slices.Sort(removed)
	slices.Sort(preserved)
	return SyncOutcome{
		Manifest:               nextManifest,
		WrittenFiles:           written,
		UnchangedFiles:         unchanged,
		RemovedFiles:           removed,
		PreservedExternalEdits: preserved,
	}, nil
}

// InspectDisk compares current authoritative desired files, manifest.json
// baseline, and actual on-disk bytes without modifying the filesystem.
func InspectDisk(mirrorDir string, desired map[string]RenderedFile) (Manifest, bool, []TreeEntry, error) {
	manifest, hasManifest, err := ReadManifest(mirrorDir)
	if err != nil {
		return Manifest{}, false, nil, err
	}
	allPaths := make(map[string]struct{}, len(desired)+len(manifest.Entries))
	for p := range desired {
		allPaths[p] = struct{}{}
	}
	for p := range manifest.Entries {
		allPaths[p] = struct{}{}
	}
	sortedPaths := make([]string, 0, len(allPaths))
	for p := range allPaths {
		sortedPaths = append(sortedPaths, p)
	}
	slices.Sort(sortedPaths)

	entries := make([]TreeEntry, 0, len(sortedPaths))
	for _, rel := range sortedPaths {
		file, inDesired := desired[rel]
		prevEntry, inManifest := manifest.Entries[rel]

		diskBytes, diskErr := readContainedFile(mirrorDir, rel, MaxMirrorFileReadBytes)
		hasDisk := diskErr == nil
		diskHash := ""
		if hasDisk {
			diskHash = sha256Hex(diskBytes)
		}

		if inDesired {
			status := classifySyncStatus(file, prevEntry, inManifest, hasDisk, diskHash)
			sizeBytes := int64(len(file.Content))
			if hasDisk {
				sizeBytes = int64(len(diskBytes))
			}
			entry := TreeEntry{
				RelativePath:     rel,
				AssetKind:        file.AssetKind,
				AgentActorID:     file.AgentActorID,
				AgentName:        file.AgentName,
				Editable:         file.Editable && !file.ApplyBackBlocked,
				ReadOnlyReason:   file.ReadOnlyReason,
				SyncStatus:       status,
				SizeBytes:        sizeBytes,
				BaseRevision:     file.BaseRevision,
				SyncedSHA256:     prevEntry.SyncedSHA256,
				AuthoritySHA256:  file.SHA256,
				DiskSHA256:       diskHash,
				RedactionCount:   len(file.Redactions),
				ApplyBackBlocked: file.ApplyBackBlocked,
				UpdatedAt:        file.UpdatedAt.UTC(),
			}
			entries = append(entries, entry)
			continue
		}

		// File is only in manifest (stale/deleted agent) and was modified on disk.
		if hasDisk && diskHash != prevEntry.SyncedSHA256 {
			entries = append(entries, TreeEntry{
				RelativePath:     rel,
				AssetKind:        prevEntry.AssetKind,
				AgentActorID:     prevEntry.AgentActorID,
				AgentName:        prevEntry.AgentName,
				Editable:         false,
				ReadOnlyReason:   "authority_removed",
				SyncStatus:       SyncStatusOrphanedLocalEdit,
				SizeBytes:        int64(len(diskBytes)),
				BaseRevision:     prevEntry.BaseRevision,
				SyncedSHA256:     prevEntry.SyncedSHA256,
				DiskSHA256:       diskHash,
				RedactionCount:   prevEntry.RedactionCount,
				ApplyBackBlocked: true,
				UpdatedAt:        prevEntry.UpdatedAt.UTC(),
			})
		}
	}
	return manifest, hasManifest, entries, nil
}

func classifySyncStatus(file RenderedFile, prev ManifestEntry, inManifest, hasDisk bool, diskHash string) FileSyncStatus {
	if !hasDisk {
		return SyncStatusMissingOnDisk
	}
	if diskHash == file.SHA256 {
		if file.ApplyBackBlocked {
			return SyncStatusRedactedReadOnly
		}
		return SyncStatusSynced
	}
	if !inManifest {
		if !file.Editable || file.ApplyBackBlocked {
			return SyncStatusReadOnlyModified
		}
		return SyncStatusLocalModified
	}
	diskChangedFromSynced := diskHash != prev.SyncedSHA256
	authorityChangedFromSynced := file.SHA256 != prev.SyncedSHA256

	if !diskChangedFromSynced && authorityChangedFromSynced {
		// Disk still matches old baseline; a debounced sync hasn't landed yet.
		if file.ApplyBackBlocked {
			return SyncStatusRedactedReadOnly
		}
		return SyncStatusSynced
	}
	if file.ApplyBackBlocked {
		return SyncStatusRedactedReadOnly
	}
	if !file.Editable {
		return SyncStatusReadOnlyModified
	}
	if diskChangedFromSynced && authorityChangedFromSynced {
		return SyncStatusConflict
	}
	return SyncStatusLocalModified
}

// BuildMirrorZIP builds a deterministic, redacted ZIP archive of the current
// mirror files plus manifest.json for Web-only browser download.
func BuildMirrorZIP(desired map[string]RenderedFile, manifest Manifest) ([]byte, string, error) {
	files := make(map[string][]byte, len(desired)+1)
	for rel, file := range desired {
		files[rel] = file.Content
	}
	manifestBytes, err := marshalPrettyJSON(manifest)
	if err != nil {
		return nil, "", err
	}
	files[ManifestFilename] = manifestBytes

	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	slices.Sort(names)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range names {
		header := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: fixedMirrorZipModTime,
		}
		header.SetMode(0o644)
		w, err := zw.CreateHeader(header)
		if err != nil {
			_ = zw.Close()
			return nil, "", err
		}
		if _, err := w.Write(files[name]); err != nil {
			_ = zw.Close()
			return nil, "", err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, "", err
	}
	archiveBytes := buf.Bytes()
	return archiveBytes, sha256Hex(archiveBytes), nil
}

func ensureRegularDirectory(dir string, perm os.FileMode) error {
	if err := os.MkdirAll(dir, perm); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("%w: target root is not a regular directory", ErrInvalid)
	}
	return nil
}

// readContainedFile reads relPath strictly within rootDir via os.OpenRoot,
// rejecting symlinks, non-regular files, and files exceeding maxBytes.
func readContainedFile(rootDir, relPath string, maxBytes int64) ([]byte, error) {
	cleanRel, err := ValidateRelativePath(relPath)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()

	osRel := filepath.FromSlash(cleanRel)
	info, err := root.Lstat(osRel)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %s is not a regular file", ErrInvalid, cleanRel)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%w: %s exceeds maximum readable size", ErrInvalid, cleanRel)
	}
	f, err := root.Open(osRel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: %s exceeds maximum readable size", ErrInvalid, cleanRel)
	}
	return data, nil
}

// atomicWriteContainedFile writes data to relPath inside rootDir via temp file
// + fsync + rename, verifying every parent segment is a non-symlink directory.
func atomicWriteContainedFile(rootDir, relPath string, data []byte, perm os.FileMode) error {
	cleanRel, err := ValidateRelativePath(relPath)
	if err != nil {
		return err
	}
	if err := ensureRegularDirectory(rootDir, 0o700); err != nil {
		return err
	}
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return err
	}
	defer root.Close()

	segments := strings.Split(cleanRel, "/")
	parentSegs := segments[:len(segments)-1]
	cur := ""
	for _, seg := range parentSegs {
		if cur == "" {
			cur = seg
		} else {
			cur = filepath.Join(cur, seg)
		}
		info, statErr := root.Lstat(cur)
		if errors.Is(statErr, os.ErrNotExist) {
			if mkErr := root.Mkdir(cur, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				return mkErr
			}
		} else if statErr != nil {
			return statErr
		} else if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: path segment %s is not a regular directory", ErrInvalid, cur)
		}
	}

	osRel := filepath.FromSlash(cleanRel)
	if existing, statErr := root.Lstat(osRel); statErr == nil {
		if existing.Mode()&os.ModeSymlink != 0 || !existing.Mode().IsRegular() {
			return fmt.Errorf("%w: target %s is not a regular file", ErrInvalid, cleanRel)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}

	fullTarget := filepath.Join(rootDir, osRel)
	parentAbs := filepath.Dir(fullTarget)
	return atomicWriteFileDirect(parentAbs, filepath.Base(fullTarget), data, perm)
}

var syncAtomicFile = func(f *os.File) error {
	return f.Sync()
}

func atomicWriteFileDirect(parentDir, fileName string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(parentDir, ".linger-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		_ = tmp.Close()
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(perm); err != nil && runtime.GOOS != "windows" {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := syncAtomicFile(tmp); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	target := filepath.Join(parentDir, fileName)
	if err := renameRetrying(tmpPath, target); err != nil {
		return err
	}
	committed = true
	return nil
}

func renameRetrying(from, to string) error {
	var lastErr error
	wait := 25 * time.Millisecond
	for attempt := 0; attempt < 8; attempt++ {
		err := os.Rename(from, to)
		if err == nil {
			return nil
		}
		lastErr = err
		if runtime.GOOS != "windows" && !errors.Is(err, syscall.EBUSY) {
			return err
		}
		time.Sleep(wait)
		if wait < 400*time.Millisecond {
			wait *= 2
		}
	}
	return lastErr
}

func removeContainedFileAndPruneEmptyParents(rootDir, relPath string) error {
	cleanRel, err := ValidateRelativePath(relPath)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		return err
	}
	defer root.Close()

	osRel := filepath.FromSlash(cleanRel)
	if err := root.Remove(osRel); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	parent := path.Dir(cleanRel)
	for parent != "." && parent != "/" && parent != "" {
		if err := root.Remove(filepath.FromSlash(parent)); err != nil {
			break
		}
		parent = path.Dir(parent)
	}
	return nil
}

func marshalPrettyJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
