package localmodels

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// ValidateSelectedDownloadFiles strictly validates an optional list of relative
// filenames for selective model file downloads. Every entry must be a unique,
// clean POSIX-style relative path without traversal (".."), absolute prefixes,
// backslashes, control characters, glob wildcards, or query/fragment syntax.
func ValidateSelectedDownloadFiles(files []string) ([]string, error) {
	if len(files) == 0 {
		return nil, nil
	}
	if len(files) > maxSelectedDownloadFiles {
		return nil, fmt.Errorf("%w: exceeds maximum of %d files", ErrInvalidSelectedDownloadFiles, maxSelectedDownloadFiles)
	}
	seen := make(map[string]struct{}, len(files))
	out := make([]string, 0, len(files))
	for _, raw := range files {
		if raw == "" || raw != strings.TrimSpace(raw) {
			return nil, fmt.Errorf("%w: empty or whitespace-padded filename", ErrInvalidSelectedDownloadFiles)
		}
		if len(raw) > maxSelectedDownloadFileLen {
			return nil, fmt.Errorf("%w: filename exceeds %d bytes", ErrInvalidSelectedDownloadFiles, maxSelectedDownloadFileLen)
		}
		if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") {
			return nil, fmt.Errorf("%w: absolute, trailing-slash, or flag-like filename", ErrInvalidSelectedDownloadFiles)
		}
		if strings.Contains(raw, "\\") || strings.Contains(raw, "//") || strings.Contains(raw, ":") {
			return nil, fmt.Errorf("%w: disallowed separator or drive prefix", ErrInvalidSelectedDownloadFiles)
		}
		for i := 0; i < len(raw); i++ {
			c := raw[i]
			if c < 0x20 || c >= 0x7f {
				return nil, fmt.Errorf("%w: control or non-ASCII byte", ErrInvalidSelectedDownloadFiles)
			}
			switch c {
			case '?', '#', '*', '[', ']', '~', '$', '`', '"', '\'', ';', '|', '&', '<', '>':
				return nil, fmt.Errorf("%w: disallowed shell or URL character", ErrInvalidSelectedDownloadFiles)
			}
		}
		segments := strings.Split(raw, "/")
		for _, seg := range segments {
			if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, "..") {
				return nil, fmt.Errorf("%w: path traversal segment", ErrInvalidSelectedDownloadFiles)
			}
		}
		cleaned := path.Clean(raw)
		if cleaned != raw || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return nil, fmt.Errorf("%w: non-canonical relative filename", ErrInvalidSelectedDownloadFiles)
		}
		if _, dup := seen[cleaned]; dup {
			return nil, fmt.Errorf("%w: duplicate filename %q", ErrInvalidSelectedDownloadFiles, cleaned)
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	return out, nil
}

// ValidateSelectedDownloadTargetsInDir verifies every selected relative
// filename stays strictly inside weightsDir and rejects any existing symlink
// along weightsDir itself, any intermediate subdirectory, or the target leaf.
func ValidateSelectedDownloadTargetsInDir(weightsDir string, selected []string) error {
	cleanDir := filepath.Clean(strings.TrimSpace(weightsDir))
	if cleanDir == "" || cleanDir == "." {
		return fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return err
	}
	if len(validSelected) == 0 {
		return nil
	}
	if info, statErr := os.Lstat(cleanDir); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: weights directory is a symlink", ErrInvalidSelectedDownloadFiles)
		}
		if !info.IsDir() {
			return fmt.Errorf("%w: weights directory is not a directory", ErrInvalidSelectedDownloadFiles)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf("%w: cannot stat weights directory", ErrInvalidSelectedDownloadFiles)
	}
	for _, rel := range validSelected {
		if _, err := resolveSafeSelectedTargetInDir(cleanDir, rel); err != nil {
			return err
		}
	}
	return nil
}

func resolveSafeSelectedTargetInDir(cleanDir, rel string) (string, error) {
	joined := filepath.Join(cleanDir, filepath.FromSlash(rel))
	backRel, relErr := filepath.Rel(cleanDir, joined)
	if relErr != nil || backRel == "." || backRel == ".." || strings.HasPrefix(backRel, ".."+string(filepath.Separator)) || filepath.IsAbs(backRel) {
		return "", fmt.Errorf("%w: file escapes weights directory", ErrInvalidSelectedDownloadFiles)
	}
	cur := cleanDir
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		info, statErr := os.Lstat(cur)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				// Remaining deeper components do not exist yet.
				break
			}
			return "", fmt.Errorf("%w: cannot inspect target path", ErrInvalidSelectedDownloadFiles)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: symlink component refused inside weights directory", ErrInvalidSelectedDownloadFiles)
		}
		isLeaf := i == len(parts)-1
		if !isLeaf && !info.IsDir() {
			return "", fmt.Errorf("%w: non-directory ancestor inside weights directory", ErrInvalidSelectedDownloadFiles)
		}
		if isLeaf && info.IsDir() {
			return "", fmt.Errorf("%w: target filename resolves to an existing directory", ErrInvalidSelectedDownloadFiles)
		}
	}
	return joined, nil
}

// CanonicalSelectiveDownloadModelSubdir derives a deterministic, collision-free,
// cross-platform safe directory name for modelID inside the shared weights
// directory so two distinct models can never share a flat target path.
func CanonicalSelectiveDownloadModelSubdir(modelID string) (string, error) {
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return "", fmt.Errorf("%w: invalid owning model identifier", ErrInvalidSelectedDownloadFiles)
	}
	var slug strings.Builder
	for i := 0; i < len(id) && slug.Len() < 64; i++ {
		c := id[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			slug.WriteByte(c)
		} else {
			slug.WriteByte('-')
		}
	}
	prefix := strings.Trim(slug.String(), "-_")
	if prefix == "" {
		prefix = "model"
	}
	sum := sha256.Sum256([]byte(id))
	return prefix + "-" + hex.EncodeToString(sum[:6]), nil
}

// ResolveSelectiveDownloadModelDir resolves the explicit, model-owned
// destination directory inside weightsDir for modelID. When the catalog row
// declares a dedicated per-model storage directory strictly inside weightsDir,
// that directory is reused; otherwise a canonical per-model subdirectory under
// weightsDir is derived from modelID. Two distinct models never share a flat
// destination directory.
func ResolveSelectiveDownloadModelDir(weightsDir, modelID string, row *wire.LocalModel) (destDir string, relSubdir string, err error) {
	cleanWeights := filepath.Clean(strings.TrimSpace(weightsDir))
	if cleanWeights == "" || cleanWeights == "." {
		return "", "", fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	if !ValidModelID(strings.TrimSpace(modelID)) {
		return "", "", fmt.Errorf("%w: invalid owning model identifier", ErrInvalidSelectedDownloadFiles)
	}
	if info, statErr := os.Lstat(cleanWeights); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", fmt.Errorf("%w: weights directory is invalid or a symlink", ErrInvalidSelectedDownloadFiles)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return "", "", fmt.Errorf("%w: cannot stat weights directory", ErrInvalidSelectedDownloadFiles)
	}

	if row != nil && row.Storage != nil && row.Storage.DedicatedDir && strings.TrimSpace(row.Storage.Dir) != "" {
		rawDir := filepath.Clean(strings.TrimSpace(row.Storage.Dir))
		if filepath.IsAbs(rawDir) {
			rel, relErr := filepath.Rel(cleanWeights, rawDir)
			if relErr == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
				posixRel := filepath.ToSlash(rel)
				if validRel, vErr := ValidateSelectedDownloadFiles([]string{posixRel}); vErr == nil && len(validRel) == 1 {
					if err := verifyRelativeSubdirNoSymlinks(cleanWeights, validRel[0]); err != nil {
						return "", "", err
					}
					return filepath.Join(cleanWeights, filepath.FromSlash(validRel[0])), validRel[0], nil
				}
			}
		}
	}

	subdir, err := CanonicalSelectiveDownloadModelSubdir(modelID)
	if err != nil {
		return "", "", err
	}
	if err := verifyRelativeSubdirNoSymlinks(cleanWeights, subdir); err != nil {
		return "", "", err
	}
	return filepath.Join(cleanWeights, filepath.FromSlash(subdir)), subdir, nil
}

func verifyRelativeSubdirNoSymlinks(cleanWeights, relSubdir string) error {
	cur := cleanWeights
	for _, part := range strings.Split(relSubdir, "/") {
		cur = filepath.Join(cur, part)
		info, statErr := os.Lstat(cur)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return nil
			}
			return fmt.Errorf("%w: cannot inspect model destination directory", ErrInvalidSelectedDownloadFiles)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: model destination directory is not a safe directory", ErrInvalidSelectedDownloadFiles)
		}
	}
	return nil
}

// ValidateSelectedDownloadTargetsForModel validates every selected relative
// path inside modelID's owning destination directory under weightsDir.
func ValidateSelectedDownloadTargetsForModel(weightsDir, modelID string, row *wire.LocalModel, selected []string) (string, error) {
	destDir, relSubdir, err := ResolveSelectiveDownloadModelDir(weightsDir, modelID, row)
	if err != nil {
		return "", err
	}
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return "", err
	}
	if len(validSelected) == 0 {
		return destDir, nil
	}
	prefixed := make([]string, len(validSelected))
	for i, rel := range validSelected {
		prefixed[i] = relSubdir + "/" + rel
	}
	if err := ValidateSelectedDownloadTargetsInDir(weightsDir, prefixed); err != nil {
		return "", err
	}
	return destDir, nil
}

// FilterSelectedDownloadFiles filters available repository filenames against an
// optional selected allowlist while asserting that every resolved destination
// remains strictly inside the existing weightsDir with zero symlink traversal
// (reusing the exact same weights store with zero duplicate directory creation).
func FilterSelectedDownloadFiles(weightsDir string, available []string, selected []string) ([]string, error) {
	cleanDir := filepath.Clean(strings.TrimSpace(weightsDir))
	if cleanDir == "" || cleanDir == "." {
		return nil, fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	validAvail, err := ValidateSelectedDownloadFiles(available)
	if err != nil {
		return nil, err
	}
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return nil, err
	}
	if len(validSelected) == 0 {
		if err := ValidateSelectedDownloadTargetsInDir(cleanDir, validAvail); err != nil {
			return nil, err
		}
		return validAvail, nil
	}
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, validSelected); err != nil {
		return nil, err
	}
	allow := make(map[string]struct{}, len(validSelected))
	for _, rel := range validSelected {
		allow[rel] = struct{}{}
	}
	filtered := make([]string, 0, len(validSelected))
	for _, rel := range validAvail {
		if _, ok := allow[rel]; ok {
			filtered = append(filtered, rel)
		}
	}
	return filtered, nil
}

// PlaceSelectedDownloadFileAtomic writes a validated selective model file
// atomically inside weightsDir using a sibling temporary file, fsync, 0600
// permissions, symlink verification, and rename so partial files never pollute
// the shared weights directory.
func PlaceSelectedDownloadFileAtomic(weightsDir, relPath string, data io.Reader, maxBytes int64) (string, error) {
	if data == nil {
		return "", fmt.Errorf("%w: data reader is required", ErrInvalidSelectedDownloadFiles)
	}
	cleanDir := filepath.Clean(strings.TrimSpace(weightsDir))
	if cleanDir == "" || cleanDir == "." {
		return "", fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	valid, err := ValidateSelectedDownloadFiles([]string{relPath})
	if err != nil || len(valid) != 1 {
		if err != nil {
			return "", err
		}
		return "", ErrInvalidSelectedDownloadFiles
	}
	rel := valid[0]
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{rel}); err != nil {
		return "", err
	}
	target, err := resolveSafeSelectedTargetInDir(cleanDir, rel)
	if err != nil {
		return "", err
	}
	parentDir := filepath.Dir(target)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return "", fmt.Errorf("create selected file parent directory: %w", err)
	}
	// Re-verify after MkdirAll so no symlink was raced into place.
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{rel}); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(parentDir, ".omlx-selected-*.tmp")
	if err != nil {
		return "", fmt.Errorf("create selected file temp: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return "", err
	}
	src := data
	if maxBytes > 0 {
		src = io.LimitReader(data, maxBytes+1)
	}
	n, copyErr := io.Copy(tmp, src)
	if copyErr != nil {
		_ = tmp.Close()
		return "", copyErr
	}
	if maxBytes > 0 && n > maxBytes {
		_ = tmp.Close()
		return "", fmt.Errorf("%w: downloaded file exceeds %d byte cap", ErrInvalidSelectedDownloadFiles, maxBytes)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{rel}); err != nil {
		return "", err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return "", err
	}
	cleanup = false
	if runtime.GOOS != "windows" {
		_ = os.Chmod(target, 0o600)
	}
	return target, nil
}

// NormalizeOMLXActionSelectedFiles strictly validates selective download
// filenames for ActionDownload (rejecting duplicates and invalid paths),
// returning nil when empty.
func NormalizeOMLXActionSelectedFiles(files []string) ([]string, error) {
	cleaned, err := ValidateSelectedDownloadFiles(files)
	if err != nil {
		return nil, err
	}
	return slices.Clone(cleaned), nil
}

const maxSelectiveStageWalkDepth = 8

func allowedSelectiveStagePrefixes(modelID, relSubdir string, row *wire.LocalModel) map[string]struct{} {
	prefixes := make(map[string]struct{}, 8)
	add := func(p string) {
		p = strings.Trim(strings.TrimSpace(p), "/")
		if p != "" {
			prefixes[p] = struct{}{}
		}
	}
	add(relSubdir)
	add(modelID)
	if strings.Contains(modelID, ":") {
		add(strings.ReplaceAll(modelID, ":", "_"))
		add(strings.ReplaceAll(modelID, ":", "-"))
	}
	if row != nil {
		if slug := normalizeHFRepoSlug(row.SourceURL); slug != "" {
			add(slug)
			if owner, repo, ok := strings.Cut(slug, "/"); ok {
				add(repo)
				add("models--" + owner + "--" + repo)
			}
		}
	}
	return prefixes
}

// CommitStagedSelectedDownloadFilesForModel verifies a complete 1-to-1 regular
// file manifest for every requested file inside stageModelsDir under a unique
// owning stage root for modelID, rejects any foreign or ambiguous staged root
// and any symlink/non-regular entry, and atomically places ONLY the requested
// files into modelID's dedicated destination directory inside weightsDir
// without touching or overwriting any other model's files.
func CommitStagedSelectedDownloadFilesForModel(
	stageModelsDir string,
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	selected []string,
) (int, string, error) {
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return 0, "", err
	}
	if len(validSelected) == 0 {
		return 0, "", fmt.Errorf("%w: selected_files must not be empty for staged commit", ErrInvalidSelectedDownloadFiles)
	}
	destDir, relSubdir, err := ResolveSelectiveDownloadModelDir(weightsDir, modelID, row)
	if err != nil {
		return 0, "", err
	}
	if _, err := ValidateSelectedDownloadTargetsForModel(weightsDir, modelID, row, validSelected); err != nil {
		return 0, "", err
	}
	cleanStage := filepath.Clean(strings.TrimSpace(stageModelsDir))
	if cleanStage == "" || cleanStage == "." {
		return 0, "", fmt.Errorf("%w: selective download stage directory is required", ErrInvalidSelectedDownloadFiles)
	}
	info, statErr := os.Lstat(cleanStage)
	if statErr != nil {
		return 0, "", fmt.Errorf("%w: selective download stage directory is missing or unreadable", ErrInvalidSelectedDownloadFiles)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return 0, "", fmt.Errorf("%w: selective download stage directory is invalid or a symlink", ErrInvalidSelectedDownloadFiles)
	}

	allow := make(map[string]struct{}, len(validSelected))
	selectedNestedDirs := make(map[string]struct{})
	for _, rel := range validSelected {
		allow[rel] = struct{}{}
		if first, _, hasSlash := strings.Cut(rel, "/"); hasSlash && first != "" {
			selectedNestedDirs[first] = struct{}{}
		}
	}
	owningPrefixes := allowedSelectiveStagePrefixes(modelID, relSubdir, row)
	owningTopSegments := make(map[string]struct{}, len(owningPrefixes))
	for p := range owningPrefixes {
		if first, _, hasSlash := strings.Cut(p, "/"); hasSlash {
			owningTopSegments[first] = struct{}{}
		} else {
			owningTopSegments[p] = struct{}{}
		}
	}

	type stagedMatch struct {
		srcAbs  string
		rootKey string
		rel     string
	}
	matchedByRel := make(map[string]stagedMatch, len(validSelected))
	matchedRoots := make(map[string]struct{})

	// Inspect top-level stage entries first to reject any foreign model
	// subdirectory immediately (unless it is a declared nested path component
	// of selected_files or belongs to the owning model's allowed prefixes).
	topEntries, readTopErr := os.ReadDir(cleanStage)
	if readTopErr != nil {
		return 0, "", fmt.Errorf("%w: cannot read selective download stage directory", ErrInvalidSelectedDownloadFiles)
	}
	for _, te := range topEntries {
		name := te.Name()
		if name == "" || name == "." || name == ".." || strings.Contains(name, "..") {
			return 0, "", fmt.Errorf("%w: invalid entry inside selective download stage", ErrInvalidSelectedDownloadFiles)
		}
		childAbs := filepath.Join(cleanStage, name)
		childInfo, lstatErr := os.Lstat(childAbs)
		if lstatErr != nil {
			return 0, "", fmt.Errorf("%w: cannot inspect staged entry", ErrInvalidSelectedDownloadFiles)
		}
		if childInfo.Mode()&os.ModeSymlink != 0 {
			return 0, "", fmt.Errorf("%w: symlink refused inside selective download stage", ErrInvalidSelectedDownloadFiles)
		}
		if childInfo.IsDir() {
			_, isOwnTop := owningTopSegments[name]
			_, isSelectedNested := selectedNestedDirs[name]
			if !isOwnTop && !isSelectedNested {
				return 0, "", fmt.Errorf("%w: foreign model subdirectory %q refused inside selective download stage", ErrInvalidSelectedDownloadFiles, name)
			}
		}
	}

	recordMatch := func(rootKey, rel, absPath string) error {
		if prev, dup := matchedByRel[rel]; dup {
			return fmt.Errorf("%w: ambiguous duplicate staged file for %q (%s vs %s)", ErrInvalidSelectedDownloadFiles, rel, prev.rootKey, rootKey)
		}
		matchedByRel[rel] = stagedMatch{srcAbs: absPath, rootKey: rootKey, rel: rel}
		matchedRoots[rootKey] = struct{}{}
		if len(matchedRoots) > 1 {
			return fmt.Errorf("%w: ambiguous multiple staged roots matched selected_files", ErrInvalidSelectedDownloadFiles)
		}
		return nil
	}

	var walkStage func(absDir, relPrefix string, depth int) error
	walkStage = func(absDir, relPrefix string, depth int) error {
		if depth > maxSelectiveStageWalkDepth {
			return fmt.Errorf("%w: selective download stage exceeded maximum nesting depth", ErrInvalidSelectedDownloadFiles)
		}
		entries, readErr := os.ReadDir(absDir)
		if readErr != nil {
			return fmt.Errorf("%w: cannot read selective download stage directory", ErrInvalidSelectedDownloadFiles)
		}
		for _, entry := range entries {
			name := entry.Name()
			if name == "" || name == "." || name == ".." || strings.Contains(name, "..") {
				return fmt.Errorf("%w: invalid entry inside selective download stage", ErrInvalidSelectedDownloadFiles)
			}
			childAbs := filepath.Join(absDir, name)
			childInfo, lstatErr := os.Lstat(childAbs)
			if lstatErr != nil {
				return fmt.Errorf("%w: cannot inspect staged file", ErrInvalidSelectedDownloadFiles)
			}
			if childInfo.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: symlink refused inside selective download stage", ErrInvalidSelectedDownloadFiles)
			}
			childRel := name
			if relPrefix != "" {
				childRel = relPrefix + "/" + name
			}
			if childInfo.IsDir() {
				// Reject a staged directory sitting at a requested file path.
				if _, isTarget := allow[childRel]; isTarget {
					return fmt.Errorf("%w: staged path %q is a directory, expected regular file", ErrInvalidSelectedDownloadFiles, childRel)
				}
				if err := walkStage(childAbs, childRel, depth+1); err != nil {
					return err
				}
				continue
			}
			if !childInfo.Mode().IsRegular() {
				return fmt.Errorf("%w: non-regular staged file %q refused", ErrInvalidSelectedDownloadFiles, childRel)
			}
			if _, ok := allow[childRel]; ok {
				if err := recordMatch("", childRel, childAbs); err != nil {
					return err
				}
				continue
			}
			// Match owning model subdirectory prefixes (e.g. <relSubdir>/<rel>,
			// <modelID>/<rel>, or verified <owner>/<repo>/<rel>).
			for prefix := range owningPrefixes {
				withSlash := prefix + "/"
				if strings.HasPrefix(childRel, withSlash) {
					rest := strings.TrimPrefix(childRel, withSlash)
					if _, ok := allow[rest]; ok {
						if err := recordMatch(prefix, rest, childAbs); err != nil {
							return err
						}
						break
					}
				}
			}
		}
		return nil
	}
	if err := walkStage(cleanStage, "", 0); err != nil {
		return 0, "", err
	}

	// Complete 1-to-1 manifest check BEFORE placing any file: fail closed if
	// any requested file is missing (including partial or ignored staging).
	for _, rel := range validSelected {
		if _, ok := matchedByRel[rel]; !ok {
			return 0, "", fmt.Errorf("%w: missing requested staged file %q", ErrInvalidSelectedDownloadFiles, rel)
		}
	}

	placed := 0
	for _, rel := range validSelected {
		m := matchedByRel[rel]
		srcInfo, lstatErr := os.Lstat(m.srcAbs)
		if lstatErr != nil || srcInfo.Mode()&os.ModeSymlink != 0 || !srcInfo.Mode().IsRegular() {
			return placed, destDir, fmt.Errorf("%w: staged file %q became unsafe before placement", ErrInvalidSelectedDownloadFiles, rel)
		}
		f, openErr := os.Open(m.srcAbs)
		if openErr != nil {
			return placed, destDir, fmt.Errorf("open staged selected file: %w", openErr)
		}
		_, placeErr := PlaceSelectedDownloadFileAtomic(destDir, rel, f, 0)
		_ = f.Close()
		if placeErr != nil {
			return placed, destDir, placeErr
		}
		placed++
	}
	return placed, destDir, nil
}
