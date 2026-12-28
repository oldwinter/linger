package localmodels

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

// ValidateSelectedDownloadFiles strictly validates an optional list of relative
// filenames for selective model file downloads. Every entry must be a clean
// POSIX-style relative path without traversal (".."), absolute prefixes,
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
		if _, dup := seen[cleaned]; !dup {
			seen[cleaned] = struct{}{}
			out = append(out, cleaned)
		}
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

// NormalizeOMLXActionSelectedFiles validates and deduplicates selective
// download filenames for ActionDownload, returning nil when empty.
func NormalizeOMLXActionSelectedFiles(files []string) ([]string, error) {
	cleaned, err := ValidateSelectedDownloadFiles(files)
	if err != nil {
		return nil, err
	}
	return slices.Clone(cleaned), nil
}

const maxSelectiveStageWalkDepth = 8

// CommitStagedSelectedDownloadFiles filters regular files staged inside
// stageModelsDir against the validated selected allowlist, rejects any symlink
// along either stageModelsDir or weightsDir, and atomically places ONLY the
// selected files into weightsDir via PlaceSelectedDownloadFileAtomic without
// touching or wiping pre-existing weights.
func CommitStagedSelectedDownloadFiles(stageModelsDir, weightsDir string, selected []string) (int, error) {
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return 0, err
	}
	if len(validSelected) == 0 {
		return 0, nil
	}
	cleanWeights := filepath.Clean(strings.TrimSpace(weightsDir))
	if err := ValidateSelectedDownloadTargetsInDir(cleanWeights, validSelected); err != nil {
		return 0, err
	}
	cleanStage := filepath.Clean(strings.TrimSpace(stageModelsDir))
	if cleanStage == "" || cleanStage == "." {
		return 0, nil
	}
	info, statErr := os.Lstat(cleanStage)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return 0, nil
		}
		return 0, fmt.Errorf("%w: cannot stat selective download stage directory", ErrInvalidSelectedDownloadFiles)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return 0, fmt.Errorf("%w: selective download stage directory is invalid or a symlink", ErrInvalidSelectedDownloadFiles)
	}

	allow := make(map[string]struct{}, len(validSelected))
	for _, rel := range validSelected {
		allow[rel] = struct{}{}
	}

	type stagedMatch struct {
		srcAbs  string
		destRel string
	}
	var matches []stagedMatch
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
				if err := walkStage(childAbs, childRel, depth+1); err != nil {
					return err
				}
				continue
			}
			if !childInfo.Mode().IsRegular() {
				continue
			}
			if _, ok := allow[childRel]; ok {
				matches = append(matches, stagedMatch{srcAbs: childAbs, destRel: childRel})
				continue
			}
			// Support <model-subdir>/<selected-rel> layouts written by downloaders
			// that group each model's shards in a subdirectory under models/.
			if first, rest, hasSlash := strings.Cut(childRel, "/"); hasSlash && first != "" {
				if _, ok := allow[rest]; ok {
					matches = append(matches, stagedMatch{srcAbs: childAbs, destRel: childRel})
				}
			}
		}
		return nil
	}
	if err := walkStage(cleanStage, "", 0); err != nil {
		return 0, err
	}

	placed := 0
	for _, m := range matches {
		srcInfo, lstatErr := os.Lstat(m.srcAbs)
		if lstatErr != nil || srcInfo.Mode()&os.ModeSymlink != 0 || !srcInfo.Mode().IsRegular() {
			return placed, fmt.Errorf("%w: staged file became unsafe before placement", ErrInvalidSelectedDownloadFiles)
		}
		f, openErr := os.Open(m.srcAbs)
		if openErr != nil {
			return placed, fmt.Errorf("open staged selected file: %w", openErr)
		}
		_, placeErr := PlaceSelectedDownloadFileAtomic(cleanWeights, m.destRel, f, 0)
		_ = f.Close()
		if placeErr != nil {
			return placed, placeErr
		}
		placed++
	}
	return placed, nil
}

// VerifySelectedDownloadFilesInDir verifies that weightsDir and every selected
// target path remain free of symlinks and path traversal after a direct-writing
// downloader finishes.
func VerifySelectedDownloadFilesInDir(weightsDir string, selected []string) error {
	return ValidateSelectedDownloadTargetsInDir(weightsDir, selected)
}
