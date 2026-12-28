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
		caseInsensitive := selectiveVolumeCaseInsensitiveFn(cleanWeights)
		if posixRel, inside, _ := declaredDirRelPathUnderRoot(cleanWeights, row.Storage.Dir, caseInsensitive); inside && posixRel != "" {
			if validRel, vErr := ValidateSelectedDownloadFiles([]string{posixRel}); vErr == nil && len(validRel) == 1 {
				if err := verifyRelativeSubdirNoSymlinks(cleanWeights, validRel[0]); err != nil {
					return "", "", err
				}
				return filepath.Join(cleanWeights, filepath.FromSlash(validRel[0])), validRel[0], nil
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

// selectiveVolumeCaseInsensitiveFn reports whether cleanWeights resides on a
// case-insensitive volume. Tests may override this hook to verify macOS/Windows
// case-insensitive volume semantics deterministically on case-sensitive Linux.
var selectiveVolumeCaseInsensitiveFn = detectVolumeCaseInsensitive

func togglePathLetterCase(absPath string) (string, bool) {
	dir := filepath.Dir(absPath)
	base := filepath.Base(absPath)
	if base == "" || base == "." || base == string(filepath.Separator) {
		return "", false
	}
	b := []byte(base)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - ('a' - 'A')
			return filepath.Join(dir, string(b)), true
		}
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
			return filepath.Join(dir, string(b)), true
		}
	}
	return "", false
}

func detectVolumeCaseInsensitive(cleanWeights string) bool {
	if runtime.GOOS == "windows" {
		return true
	}
	probeDir := filepath.Clean(strings.TrimSpace(cleanWeights))
	for probeDir != "" {
		info, err := os.Stat(probeDir)
		if err == nil && info.IsDir() {
			// Probe an existing child entry INSIDE probeDir first so mounted
			// sub-volumes (e.g. a case-sensitive volume mounted under a
			// case-insensitive parent like /Volumes) test their own filesystem
			// rather than their parent mount's case-sensitivity.
			if entries, rErr := os.ReadDir(probeDir); rErr == nil {
				for _, entry := range entries {
					child := filepath.Join(probeDir, entry.Name())
					if swappedChild, ok := togglePathLetterCase(child); ok {
						if cInfo, cErr := os.Lstat(child); cErr == nil {
							if sInfo, sErr := os.Lstat(swappedChild); sErr == nil && os.SameFile(cInfo, sInfo) {
								return true
							}
							return false
						}
					}
				}
			}
			if swapped, ok := togglePathLetterCase(probeDir); ok {
				if swappedInfo, sErr := os.Stat(swapped); sErr == nil && os.SameFile(info, swappedInfo) {
					return true
				}
				return false
			}
		}
		parent := filepath.Dir(probeDir)
		if parent == probeDir {
			break
		}
		probeDir = parent
	}
	return runtime.GOOS == "darwin"
}

// resolvePhysicalPath resolves symlinks along the longest existing prefix of
// absPath (including dangling symlinks whose target does not exist yet) and
// re-attaches any non-existing trailing segments cleanly.
func resolvePhysicalPath(absPath string) string {
	return resolvePhysicalPathDepth(absPath, 0)
}

func resolvePhysicalPathDepth(absPath string, depth int) string {
	if depth > 16 {
		return filepath.Clean(absPath)
	}
	cur := filepath.Clean(absPath)
	var tail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			out := filepath.Clean(resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return out
		}
		if info, lErr := os.Lstat(cur); lErr == nil && info.Mode()&os.ModeSymlink != 0 {
			if target, rErr := os.Readlink(cur); rErr == nil {
				if !filepath.IsAbs(target) {
					target = filepath.Join(filepath.Dir(cur), target)
				}
				resolvedTarget := resolvePhysicalPathDepth(target, depth+1)
				for i := len(tail) - 1; i >= 0; i-- {
					resolvedTarget = filepath.Join(resolvedTarget, tail[i])
				}
				return filepath.Clean(resolvedTarget)
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(absPath)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func splitVolumeAndSegments(absPath string) (string, []string) {
	cleaned := filepath.Clean(absPath)
	vol := filepath.VolumeName(cleaned)
	rest := strings.TrimPrefix(cleaned, vol)
	slashed := strings.Trim(filepath.ToSlash(rest), "/")
	if slashed == "" {
		return vol, nil
	}
	return vol, strings.Split(slashed, "/")
}

func exactRelPath(base, target string) (posixRel string, inside bool, sameAsRoot bool) {
	rel, err := filepath.Rel(base, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false, false
	}
	if rel == "." {
		return "", false, true
	}
	norm := path.Clean(filepath.ToSlash(rel))
	if norm == "." || norm == ".." || strings.HasPrefix(norm, "../") {
		return "", false, false
	}
	return norm, true, false
}

func caseInsensitiveRelPath(base, target string) (posixRel string, inside bool, sameAsRoot bool) {
	baseVol, baseSegs := splitVolumeAndSegments(base)
	targetVol, targetSegs := splitVolumeAndSegments(target)
	if !strings.EqualFold(baseVol, targetVol) {
		return "", false, false
	}
	if len(targetSegs) < len(baseSegs) {
		return "", false, false
	}
	for i := range baseSegs {
		if !strings.EqualFold(baseSegs[i], targetSegs[i]) {
			return "", false, false
		}
	}
	if len(targetSegs) == len(baseSegs) {
		return "", false, true
	}
	norm := path.Clean(strings.Join(targetSegs[len(baseSegs):], "/"))
	if norm == "." || norm == ".." || strings.HasPrefix(norm, "../") {
		return "", false, false
	}
	return norm, true, false
}

func sameFileAncestorRelPath(weightsInfo os.FileInfo, candidate string) (posixRel string, inside bool, sameAsRoot bool) {
	if weightsInfo == nil {
		return "", false, false
	}
	cur := filepath.Clean(candidate)
	var tail []string
	for {
		if curInfo, err := os.Stat(cur); err == nil && os.SameFile(weightsInfo, curInfo) {
			if len(tail) == 0 {
				return "", false, true
			}
			slices.Reverse(tail)
			norm := path.Clean(strings.Join(tail, "/"))
			if norm == "." || norm == ".." || strings.HasPrefix(norm, "../") {
				return "", false, false
			}
			return norm, true, false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
	return "", false, false
}

// declaredDirRelPathUnderRoot maps a requesting model's own declared
// Storage.Dir into a relative path under cleanWeights WITHOUT following
// symlinks inside cleanWeights (so a requesting model declaring a symlinked
// subdirectory is rejected by verifyRelativeSubdirNoSymlinks rather than
// silently redirected). Physical/case-variant root aliases (e.g. /Models vs
// /models or /var vs /private/var) still resolve cleanly.
func declaredDirRelPathUnderRoot(cleanWeights, rawPath string, caseInsensitive bool) (posixRel string, inside bool, sameAsRoot bool) {
	cleaned := filepath.Clean(strings.TrimSpace(rawPath))
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return "", false, false
	}
	if rel, ok, same := exactRelPath(cleanWeights, cleaned); ok || same {
		return rel, ok, same
	}
	weightsInfo, _ := os.Stat(cleanWeights)
	if rel, ok, same := sameFileAncestorRelPath(weightsInfo, cleaned); ok || same {
		return rel, ok, same
	}
	if caseInsensitive {
		if rel, ok, same := caseInsensitiveRelPath(cleanWeights, cleaned); ok || same {
			return rel, ok, same
		}
		physWeights := resolvePhysicalPath(cleanWeights)
		if physWeights != cleanWeights {
			if rel, ok, same := caseInsensitiveRelPath(physWeights, cleaned); ok || same {
				return rel, ok, same
			}
		}
	}
	return "", false, false
}

// physicalRelPathUnderRoot ALWAYS resolves symlinks along the longest existing
// prefix of BOTH cleanWeights and rawPath BEFORE checking root containment, so
// symlinked peers (e.g. models/alias -> models/shared) and case-variant roots
// (/Models/shared vs /models/shared) always map to their true physical relative
// path inside the weights root.
func physicalRelPathUnderRoot(cleanWeights, rawPath string, caseInsensitive bool) (posixRel string, inside bool, sameAsRoot bool) {
	cleaned := filepath.Clean(strings.TrimSpace(rawPath))
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return "", false, false
	}
	physWeights := resolvePhysicalPath(cleanWeights)
	physTarget := resolvePhysicalPath(cleaned)

	if rel, ok, same := exactRelPath(physWeights, physTarget); ok || same {
		return rel, ok, same
	}
	// Physical ancestor matching via os.SameFile catches case-variant existing
	// roots on macOS APFS / Windows NTFS (where EvalSymlinks preserves input
	// casing) as well as bind mounts.
	weightsInfo, wErr := os.Stat(physWeights)
	if wErr != nil && physWeights != cleanWeights {
		weightsInfo, _ = os.Stat(cleanWeights)
	}
	if rel, ok, same := sameFileAncestorRelPath(weightsInfo, physTarget); ok || same {
		return rel, ok, same
	}
	// Volume case-insensitivity fallback for non-existing case-variant ancestors
	// on macOS/Windows (and deterministic Linux CI testing via volume hook).
	if caseInsensitive {
		if rel, ok, same := caseInsensitiveRelPath(physWeights, physTarget); ok || same {
			return rel, ok, same
		}
		if physWeights != cleanWeights || physTarget != cleaned {
			if rel, ok, same := caseInsensitiveRelPath(cleanWeights, cleaned); ok || same {
				return rel, ok, same
			}
		}
	}
	return "", false, false
}

// samePhysicalPath reports whether pathA and pathB denote the exact same
// physical path after resolving existing symlink prefixes, checking os.SameFile
// when both exist, and applying caseInsensitive comparison only on
// case-insensitive volumes.
func samePhysicalPath(pathA, pathB string, caseInsensitive bool) bool {
	cleanA := filepath.Clean(strings.TrimSpace(pathA))
	cleanB := filepath.Clean(strings.TrimSpace(pathB))
	if cleanA == "" || cleanB == "" {
		return false
	}
	physA := resolvePhysicalPath(cleanA)
	physB := resolvePhysicalPath(cleanB)
	if physA == physB {
		return true
	}
	if infoA, errA := os.Stat(physA); errA == nil {
		if infoB, errB := os.Stat(physB); errB == nil && os.SameFile(infoA, infoB) {
			return true
		}
	}
	if !caseInsensitive {
		return false
	}
	volA, segsA := splitVolumeAndSegments(physA)
	volB, segsB := splitVolumeAndSegments(physB)
	if !strings.EqualFold(volA, volB) || len(segsA) != len(segsB) {
		return false
	}
	for i := range segsA {
		if !strings.EqualFold(segsA[i], segsB[i]) {
			return false
		}
	}
	return true
}

func selectiveRelPathsOverlap(a, b string, caseInsensitive bool) bool {
	na := strings.Trim(path.Clean(strings.TrimSpace(a)), "/")
	nb := strings.Trim(path.Clean(strings.TrimSpace(b)), "/")
	if na == "" || na == "." || nb == "" || nb == "." {
		return false
	}
	if caseInsensitive {
		na = strings.ToLower(na)
		nb = strings.ToLower(nb)
	}
	return na == nb || strings.HasPrefix(na, nb+"/") || strings.HasPrefix(nb, na+"/")
}

func validatePeerClaimOverlap(
	cleanWeights string,
	targetID string,
	targetPhysRel string,
	caseInsensitive bool,
	claim rawModelOwnershipClaim,
) error {
	otherID := strings.TrimSpace(claim.ModelID)
	if otherID == "" || otherID == targetID {
		return nil
	}
	if otherCanon, canonErr := CanonicalSelectiveDownloadModelSubdir(otherID); canonErr == nil {
		if selectiveRelPathsOverlap(targetPhysRel, otherCanon, caseInsensitive) {
			return fmt.Errorf("%w: destination directory collides with canonical directory of model %q", ErrInvalidSelectedDownloadFiles, otherID)
		}
		otherCanonAbs := filepath.Join(cleanWeights, filepath.FromSlash(otherCanon))
		if otherCanonPhys, inside, _ := physicalRelPathUnderRoot(cleanWeights, otherCanonAbs, caseInsensitive); inside && otherCanonPhys != "" {
			if selectiveRelPathsOverlap(targetPhysRel, otherCanonPhys, caseInsensitive) {
				return fmt.Errorf("%w: destination directory collides with resolved canonical directory of model %q", ErrInvalidSelectedDownloadFiles, otherID)
			}
		}
	}
	if rawDir := strings.TrimSpace(claim.Dir); rawDir != "" {
		otherRel, inside, sameAsRoot := physicalRelPathUnderRoot(cleanWeights, rawDir, caseInsensitive)
		if sameAsRoot && claim.DedicatedDir {
			return fmt.Errorf("%w: another catalog model %q claims entire weights directory", ErrInvalidSelectedDownloadFiles, otherID)
		}
		if inside && otherRel != "" && selectiveRelPathsOverlap(targetPhysRel, otherRel, caseInsensitive) {
			return fmt.Errorf("%w: destination directory collides with storage directory of model %q", ErrInvalidSelectedDownloadFiles, otherID)
		}
	}
	if rawPrimary := strings.TrimSpace(claim.PrimaryPath); rawPrimary != "" {
		if otherFileRel, inside, _ := physicalRelPathUnderRoot(cleanWeights, rawPrimary, caseInsensitive); inside && otherFileRel != "" {
			if selectiveRelPathsOverlap(targetPhysRel, otherFileRel, caseInsensitive) {
				return fmt.Errorf("%w: destination directory collides with primary storage path of model %q", ErrInvalidSelectedDownloadFiles, otherID)
			}
		}
	}
	for _, rawFile := range claim.FilePaths {
		if trimmedFile := strings.TrimSpace(rawFile); trimmedFile != "" {
			if otherFileRel, inside, _ := physicalRelPathUnderRoot(cleanWeights, trimmedFile, caseInsensitive); inside && otherFileRel != "" {
				if selectiveRelPathsOverlap(targetPhysRel, otherFileRel, caseInsensitive) {
					return fmt.Errorf("%w: destination directory collides with storage file of model %q", ErrInvalidSelectedDownloadFiles, otherID)
				}
			}
		}
	}
	if claim.IndeterminateInventory {
		return fmt.Errorf("%w: peer catalog model %q has indeterminate storage inventory", ErrInvalidSelectedDownloadFiles, otherID)
	}
	return nil
}

// ValidateUniqueModelDestinationInSnapshot resolves modelID's owning
// destination directory inside weightsDir and proves that no other distinct
// catalog row in snap owns, shares, contains, or nests inside that directory
// (checking both explicit storage paths — always after resolving symlinks —
// and canonical per-model destinations using accurate volume case-sensitivity).
// Whenever snap is non-nil, snap MUST be Available and contain modelID exactly
// once (count == 1); unavailable snapshots and missing or duplicate rows fail
// closed so a model can never silently fall back to a canonical directory.
func ValidateUniqueModelDestinationInSnapshot(
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
) (destDir string, relSubdir string, err error) {
	return ValidateUniqueModelDestinationInSnapshotWithPeerClaims(weightsDir, modelID, row, snap, nil)
}

// ValidateUniqueModelDestinationInSnapshotWithPeerClaims extends
// ValidateUniqueModelDestinationInSnapshot to ALSO check all raw peer claims
// captured BEFORE the 1,024-row display cap, backend merge eviction, or
// job-window row restoration (plus any down producer's last-known claims).
func ValidateUniqueModelDestinationInSnapshotWithPeerClaims(
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	peerClaims []rawModelOwnershipClaim,
) (destDir string, relSubdir string, err error) {
	id := strings.TrimSpace(modelID)
	if snap != nil {
		if !snap.Available {
			return "", "", fmt.Errorf("%w: catalog snapshot is unavailable for destination ownership verification", ErrInvalidSelectedDownloadFiles)
		}
		var (
			matched *wire.LocalModel
			count   int
		)
		for i := range snap.Models {
			if strings.TrimSpace(snap.Models[i].ID) == id {
				count++
				if matched == nil {
					copied := snap.Models[i]
					matched = &copied
				}
			}
		}
		if count == 0 || matched == nil {
			return "", "", fmt.Errorf("%w: owning model %q is absent from catalog snapshot", ErrInvalidSelectedDownloadFiles, id)
		}
		if count > 1 {
			return "", "", fmt.Errorf("%w: ambiguous duplicate catalog entries for %q", ErrInvalidSelectedDownloadFiles, id)
		}
		row = matched
	}
	destDir, relSubdir, err = ResolveSelectiveDownloadModelDir(weightsDir, id, row)
	if err != nil {
		return "", "", err
	}
	if snap == nil && len(peerClaims) == 0 {
		return destDir, relSubdir, nil
	}
	cleanWeights := filepath.Clean(strings.TrimSpace(weightsDir))
	caseInsensitive := selectiveVolumeCaseInsensitiveFn(cleanWeights)
	targetPhysRel, targetInside, _ := physicalRelPathUnderRoot(cleanWeights, destDir, caseInsensitive)
	if !targetInside || targetPhysRel == "" {
		targetPhysRel = relSubdir
	}
	if snap != nil {
		for _, other := range snap.Models {
			if err := validatePeerClaimOverlap(cleanWeights, id, targetPhysRel, caseInsensitive, rawModelClaimFromModel(other)); err != nil {
				return "", "", err
			}
		}
	}
	for _, claim := range peerClaims {
		if err := validatePeerClaimOverlap(cleanWeights, id, targetPhysRel, caseInsensitive, claim); err != nil {
			return "", "", err
		}
	}
	return destDir, relSubdir, nil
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
	return ValidateSelectedDownloadTargetsForModelWithSnapshot(weightsDir, modelID, row, nil, selected)
}

// ValidateSelectedDownloadTargetsForModelWithSnapshot validates every selected
// relative wire path ONCE against the public 256-byte filename limit (never
// penalizing the wire filename with the internal model directory prefix),
// proves unique destination directory ownership across snap, and enforces
// containment and symlink safety inside the resolved destination directory.
func ValidateSelectedDownloadTargetsForModelWithSnapshot(
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	selected []string,
) (string, error) {
	return ValidateSelectedDownloadTargetsForModelWithSnapshotAndPeers(weightsDir, modelID, row, snap, nil, selected)
}

// ValidateSelectedDownloadTargetsForModelWithSnapshotAndPeers validates every
// selected relative path inside modelID's owning destination directory while
// checking destination uniqueness across both snap and raw peerClaims.
func ValidateSelectedDownloadTargetsForModelWithSnapshotAndPeers(
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	peerClaims []rawModelOwnershipClaim,
	selected []string,
) (string, error) {
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return "", err
	}
	destDir, _, err := ValidateUniqueModelDestinationInSnapshotWithPeerClaims(weightsDir, modelID, row, snap, peerClaims)
	if err != nil {
		return "", err
	}
	if len(validSelected) == 0 {
		return destDir, nil
	}
	if err := ValidateSelectedDownloadTargetsInDir(destDir, validSelected); err != nil {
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

type preparedSelectedDownloadFile struct {
	rel     string
	tmpPath string
	target  string
	renamed bool
}

type preparedSelectedDownloadBatch struct {
	destDir       string
	validSelected []string
	files         []preparedSelectedDownloadFile
}

func (b *preparedSelectedDownloadBatch) Cleanup() {
	if b == nil {
		return
	}
	for i := range b.files {
		if !b.files[i].renamed && b.files[i].tmpPath != "" {
			_ = os.Remove(b.files[i].tmpPath)
		}
	}
}

func prepareSelectedDownloadTempFile(destDir, relPath string, data io.Reader, maxBytes int64) (preparedSelectedDownloadFile, error) {
	if data == nil {
		return preparedSelectedDownloadFile{}, fmt.Errorf("%w: data reader is required", ErrInvalidSelectedDownloadFiles)
	}
	cleanDir := filepath.Clean(strings.TrimSpace(destDir))
	if cleanDir == "" || cleanDir == "." {
		return preparedSelectedDownloadFile{}, fmt.Errorf("%w: weights directory is required", ErrInvalidSelectedDownloadFiles)
	}
	valid, err := ValidateSelectedDownloadFiles([]string{relPath})
	if err != nil || len(valid) != 1 {
		if err != nil {
			return preparedSelectedDownloadFile{}, err
		}
		return preparedSelectedDownloadFile{}, ErrInvalidSelectedDownloadFiles
	}
	rel := valid[0]
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{rel}); err != nil {
		return preparedSelectedDownloadFile{}, err
	}
	target, err := resolveSafeSelectedTargetInDir(cleanDir, rel)
	if err != nil {
		return preparedSelectedDownloadFile{}, err
	}
	parentDir := filepath.Dir(target)
	if err := os.MkdirAll(parentDir, 0o700); err != nil {
		return preparedSelectedDownloadFile{}, fmt.Errorf("create selected file parent directory: %w", err)
	}
	// Re-verify after MkdirAll so no symlink was raced into place.
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{rel}); err != nil {
		return preparedSelectedDownloadFile{}, err
	}
	tmp, err := os.CreateTemp(parentDir, ".omlx-selected-*.tmp")
	if err != nil {
		return preparedSelectedDownloadFile{}, fmt.Errorf("create selected file temp: %w", err)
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
		return preparedSelectedDownloadFile{}, err
	}
	src := data
	if maxBytes > 0 {
		src = io.LimitReader(data, maxBytes+1)
	}
	n, copyErr := io.Copy(tmp, src)
	if copyErr != nil {
		_ = tmp.Close()
		return preparedSelectedDownloadFile{}, copyErr
	}
	if maxBytes > 0 && n > maxBytes {
		_ = tmp.Close()
		return preparedSelectedDownloadFile{}, fmt.Errorf("%w: downloaded file exceeds %d byte cap", ErrInvalidSelectedDownloadFiles, maxBytes)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return preparedSelectedDownloadFile{}, err
	}
	if err := tmp.Close(); err != nil {
		return preparedSelectedDownloadFile{}, err
	}
	cleanup = false
	return preparedSelectedDownloadFile{
		rel:     rel,
		tmpPath: tmpPath,
		target:  target,
	}, nil
}

// PlaceSelectedDownloadFileAtomic writes a validated selective model file
// atomically inside weightsDir using a sibling temporary file, fsync, 0600
// permissions, symlink verification, and rename so partial files never pollute
// the shared weights directory.
func PlaceSelectedDownloadFileAtomic(weightsDir, relPath string, data io.Reader, maxBytes int64) (string, error) {
	prep, err := prepareSelectedDownloadTempFile(weightsDir, relPath, data, maxBytes)
	if err != nil {
		return "", err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(prep.tmpPath)
		}
	}()
	cleanDir := filepath.Clean(strings.TrimSpace(weightsDir))
	if err := ValidateSelectedDownloadTargetsInDir(cleanDir, []string{prep.rel}); err != nil {
		return "", err
	}
	if err := os.Rename(prep.tmpPath, prep.target); err != nil {
		return "", err
	}
	cleanup = false
	if runtime.GOOS != "windows" {
		_ = os.Chmod(prep.target, 0o600)
	}
	return prep.target, nil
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

func allowedSelectiveStagePrefixes(
	cleanWeights string,
	modelID string,
	relSubdir string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	peerClaims []rawModelOwnershipClaim,
) map[string]struct{} {
	prefixes := make(map[string]struct{}, 6)
	add := func(dst map[string]struct{}, p string) {
		p = strings.Trim(path.Clean(strings.TrimSpace(p)), "/")
		if p != "" && p != "." && p != ".." && !strings.HasPrefix(p, "../") {
			dst[p] = struct{}{}
		}
	}
	// Only exact catalog-backed roots are accepted; never synthesize cross-row
	// aliases such as ":" -> "-" or ":" -> "_" that can match another valid ID.
	add(prefixes, relSubdir)
	add(prefixes, modelID)
	if row != nil {
		if slug := normalizeHFRepoSlug(row.SourceURL); slug != "" {
			add(prefixes, slug)
			if owner, repo, ok := strings.Cut(slug, "/"); ok {
				add(prefixes, repo)
				add(prefixes, "models--"+owner+"--"+repo)
			}
		}
	}
	if snap == nil && len(peerClaims) == 0 {
		return prefixes
	}
	// Exclude any prefix claimed by any other distinct catalog row using the
	// weights volume's actual case-sensitivity semantics.
	caseInsensitive := selectiveVolumeCaseInsensitiveFn(cleanWeights)
	normKey := func(p string) string {
		if caseInsensitive {
			return strings.ToLower(p)
		}
		return p
	}
	foreignCap := len(peerClaims) * 4
	if snap != nil {
		foreignCap += len(snap.Models) * 4
	}
	foreignClaims := make(map[string]struct{}, foreignCap)
	addForeign := func(p string) {
		p = strings.Trim(path.Clean(strings.TrimSpace(p)), "/")
		if p != "" && p != "." && p != ".." && !strings.HasPrefix(p, "../") {
			foreignClaims[normKey(p)] = struct{}{}
		}
	}
	id := strings.TrimSpace(modelID)
	recordForeignClaim := func(claim rawModelOwnershipClaim) {
		otherID := strings.TrimSpace(claim.ModelID)
		if otherID == "" || otherID == id {
			return
		}
		addForeign(otherID)
		if otherCanon, err := CanonicalSelectiveDownloadModelSubdir(otherID); err == nil {
			addForeign(otherCanon)
		}
		if strings.TrimSpace(claim.Dir) != "" {
			if otherRel, inside, _ := physicalRelPathUnderRoot(cleanWeights, claim.Dir, caseInsensitive); inside && otherRel != "" {
				addForeign(otherRel)
			}
		}
		if otherSlug := normalizeHFRepoSlug(claim.SourceURL); otherSlug != "" {
			addForeign(otherSlug)
			if owner, repo, ok := strings.Cut(otherSlug, "/"); ok {
				addForeign(repo)
				addForeign("models--" + owner + "--" + repo)
			}
		}
	}
	if snap != nil {
		for _, other := range snap.Models {
			recordForeignClaim(rawModelClaimFromModel(other))
		}
	}
	for _, claim := range peerClaims {
		recordForeignClaim(claim)
	}
	for p := range prefixes {
		if _, claimedByOther := foreignClaims[normKey(p)]; claimedByOther {
			delete(prefixes, p)
		}
	}
	return prefixes
}

// CommitStagedSelectedDownloadFilesForModel verifies and atomically commits
// staged selective download files without a full catalog snapshot (standalone
// helper; production Library paths call CommitStagedSelectedDownloadFilesForModelWithSnapshot).
func CommitStagedSelectedDownloadFilesForModel(
	stageModelsDir string,
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	selected []string,
) (int, string, error) {
	return CommitStagedSelectedDownloadFilesForModelWithSnapshot(stageModelsDir, weightsDir, modelID, row, nil, selected)
}

// PrepareStagedSelectedDownloadFilesForModelWithSnapshot performs all off-lock
// manifest verification, root confinement proof, and temp-file copy + fsync
// preparation without renaming any target file yet. Callers fence final
// ownership re-verification and atomic os.Rename under the catalog lock,
// calling Cleanup on abort so destination bytes are never touched.
func PrepareStagedSelectedDownloadFilesForModelWithSnapshot(
	stageModelsDir string,
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	pinnedDestDir string,
	selected []string,
) (*preparedSelectedDownloadBatch, error) {
	return PrepareStagedSelectedDownloadFilesForModelWithSnapshotAndPeers(
		stageModelsDir,
		weightsDir,
		modelID,
		row,
		snap,
		nil,
		pinnedDestDir,
		selected,
	)
}

// PrepareStagedSelectedDownloadFilesForModelWithSnapshotAndPeers extends
// PrepareStagedSelectedDownloadFilesForModelWithSnapshot to also check raw
// peer ownership claims captured before the 1,024-row display cap, backend
// merge eviction, or job-window row restoration.
func PrepareStagedSelectedDownloadFilesForModelWithSnapshotAndPeers(
	stageModelsDir string,
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	peerClaims []rawModelOwnershipClaim,
	pinnedDestDir string,
	selected []string,
) (*preparedSelectedDownloadBatch, error) {
	validSelected, err := ValidateSelectedDownloadFiles(selected)
	if err != nil {
		return nil, err
	}
	if len(validSelected) == 0 {
		return nil, fmt.Errorf("%w: selected_files must not be empty for staged commit", ErrInvalidSelectedDownloadFiles)
	}
	destDir, relSubdir, err := ValidateUniqueModelDestinationInSnapshotWithPeerClaims(weightsDir, modelID, row, snap, peerClaims)
	if err != nil {
		return nil, err
	}
	caseInsensitive := selectiveVolumeCaseInsensitiveFn(filepath.Clean(strings.TrimSpace(weightsDir)))
	if strings.TrimSpace(pinnedDestDir) != "" && !samePhysicalPath(destDir, pinnedDestDir, caseInsensitive) {
		return nil, fmt.Errorf("%w: model destination changed from pinned preflight directory", ErrInvalidSelectedDownloadFiles)
	}
	if err := ValidateSelectedDownloadTargetsInDir(destDir, validSelected); err != nil {
		return nil, err
	}
	cleanWeights := filepath.Clean(strings.TrimSpace(weightsDir))
	cleanStage := filepath.Clean(strings.TrimSpace(stageModelsDir))
	if cleanStage == "" || cleanStage == "." {
		return nil, fmt.Errorf("%w: selective download stage directory is required", ErrInvalidSelectedDownloadFiles)
	}
	info, statErr := os.Lstat(cleanStage)
	if statErr != nil {
		return nil, fmt.Errorf("%w: selective download stage directory is missing or unreadable", ErrInvalidSelectedDownloadFiles)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, fmt.Errorf("%w: selective download stage directory is invalid or a symlink", ErrInvalidSelectedDownloadFiles)
	}

	if snap != nil {
		row = catalogRowInSnapshot(snap, modelID)
	}
	allow := make(map[string]struct{}, len(validSelected))
	allowedFlatDirs := make(map[string]struct{})
	for _, rel := range validSelected {
		allow[rel] = struct{}{}
		parts := strings.Split(rel, "/")
		for i := 1; i < len(parts); i++ {
			allowedFlatDirs[strings.Join(parts[:i], "/")] = struct{}{}
		}
	}
	owningPrefixes := allowedSelectiveStagePrefixes(cleanWeights, modelID, relSubdir, row, snap, peerClaims)

	type stagedMatch struct {
		srcAbs  string
		rootKey string
		rel     string
	}
	matchedByRel := make(map[string]stagedMatch, len(validSelected))
	matchedRoots := make(map[string]struct{})
	var (
		allFiles []string
		allDirs  []string
	)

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
				allDirs = append(allDirs, childRel)
				if err := walkStage(childAbs, childRel, depth+1); err != nil {
					return err
				}
				continue
			}
			if !childInfo.Mode().IsRegular() {
				return fmt.Errorf("%w: non-regular staged file %q refused", ErrInvalidSelectedDownloadFiles, childRel)
			}
			allFiles = append(allFiles, childRel)
			if _, ok := allow[childRel]; ok {
				if err := recordMatch("", childRel, childAbs); err != nil {
					return err
				}
			}
			// Match exact catalog-backed owning model subdirectory prefixes
			// (e.g. <relSubdir>/<rel>, <modelID>/<rel>, or verified <owner>/<repo>/<rel>).
			for prefix := range owningPrefixes {
				withSlash := prefix + "/"
				if strings.HasPrefix(childRel, withSlash) {
					rest := strings.TrimPrefix(childRel, withSlash)
					if _, ok := allow[rest]; ok {
						if err := recordMatch(prefix, rest, childAbs); err != nil {
							return err
						}
					}
				}
			}
		}
		return nil
	}
	if err := walkStage(cleanStage, "", 0); err != nil {
		return nil, err
	}

	// Complete 1-to-1 manifest check BEFORE placing any file: fail closed if
	// any requested file is missing (including partial or ignored staging).
	for _, rel := range validSelected {
		if _, ok := matchedByRel[rel]; !ok {
			return nil, fmt.Errorf("%w: missing requested staged file %q", ErrInvalidSelectedDownloadFiles, rel)
		}
	}
	if len(matchedRoots) != 1 {
		return nil, fmt.Errorf("%w: selective download stage did not resolve to a unique owning root", ErrInvalidSelectedDownloadFiles)
	}
	var uniqueRoot string
	for r := range matchedRoots {
		uniqueRoot = r
	}

	// Full stage root confinement proof BEFORE writing any temp file:
	// reject ANY foreign file or sibling directory anywhere in stageModelsDir,
	// including foreign sibling repositories under the same HF owner namespace.
	if uniqueRoot == "" {
		for _, d := range allDirs {
			if _, ok := allowedFlatDirs[d]; !ok {
				return nil, fmt.Errorf("%w: foreign subdirectory %q refused inside flat selective download stage", ErrInvalidSelectedDownloadFiles, d)
			}
		}
		for _, f := range allFiles {
			if strings.Contains(f, "/") {
				parent := path.Dir(f)
				if _, ok := allowedFlatDirs[parent]; !ok {
					return nil, fmt.Errorf("%w: foreign nested file %q refused inside flat selective download stage", ErrInvalidSelectedDownloadFiles, f)
				}
			}
		}
	} else {
		rootAncestors := make(map[string]struct{})
		parts := strings.Split(uniqueRoot, "/")
		for i := 1; i < len(parts); i++ {
			rootAncestors[strings.Join(parts[:i], "/")] = struct{}{}
		}
		rootWithSlash := uniqueRoot + "/"
		for _, d := range allDirs {
			if d == uniqueRoot || strings.HasPrefix(d, rootWithSlash) {
				continue
			}
			if _, isAnc := rootAncestors[d]; isAnc {
				continue
			}
			return nil, fmt.Errorf("%w: foreign directory %q outside owning stage root %q", ErrInvalidSelectedDownloadFiles, d, uniqueRoot)
		}
		for _, f := range allFiles {
			if !strings.HasPrefix(f, rootWithSlash) {
				return nil, fmt.Errorf("%w: foreign file %q outside owning stage root %q", ErrInvalidSelectedDownloadFiles, f, uniqueRoot)
			}
		}
	}

	batch := &preparedSelectedDownloadBatch{
		destDir:       destDir,
		validSelected: validSelected,
		files:         make([]preparedSelectedDownloadFile, 0, len(validSelected)),
	}
	for _, rel := range validSelected {
		m := matchedByRel[rel]
		srcInfo, lstatErr := os.Lstat(m.srcAbs)
		if lstatErr != nil || srcInfo.Mode()&os.ModeSymlink != 0 || !srcInfo.Mode().IsRegular() {
			batch.Cleanup()
			return nil, fmt.Errorf("%w: staged file %q became unsafe before placement", ErrInvalidSelectedDownloadFiles, rel)
		}
		f, openErr := os.Open(m.srcAbs)
		if openErr != nil {
			batch.Cleanup()
			return nil, fmt.Errorf("open staged selected file: %w", openErr)
		}
		prep, prepErr := prepareSelectedDownloadTempFile(destDir, rel, f, 0)
		_ = f.Close()
		if prepErr != nil {
			batch.Cleanup()
			return nil, prepErr
		}
		batch.files = append(batch.files, prep)
	}
	return batch, nil
}

// CommitStagedSelectedDownloadFilesForModelWithSnapshot proves unique target
// directory ownership across snap, verifies a complete 1-to-1 regular file
// manifest for every requested file inside stageModelsDir under a single
// catalog-backed owning stage root for modelID, rejects ANY foreign file or
// sibling directory (including under the same Hugging Face owner namespace)
// and ANY symlink/non-regular entry before touching destination weights, and
// atomically places ONLY the requested files into modelID's owning destination.
func CommitStagedSelectedDownloadFilesForModelWithSnapshot(
	stageModelsDir string,
	weightsDir string,
	modelID string,
	row *wire.LocalModel,
	snap *wire.LocalModelsSnapshot,
	selected []string,
) (int, string, error) {
	batch, err := PrepareStagedSelectedDownloadFilesForModelWithSnapshot(
		stageModelsDir, weightsDir, modelID, row, snap, "", selected,
	)
	if err != nil {
		return 0, "", err
	}
	defer batch.Cleanup()
	if err := ValidateSelectedDownloadTargetsInDir(batch.destDir, batch.validSelected); err != nil {
		return 0, batch.destDir, err
	}
	placed := 0
	for i := range batch.files {
		if err := os.Rename(batch.files[i].tmpPath, batch.files[i].target); err != nil {
			return placed, batch.destDir, err
		}
		batch.files[i].renamed = true
		if runtime.GOOS != "windows" {
			_ = os.Chmod(batch.files[i].target, 0o600)
		}
		placed++
	}
	return placed, batch.destDir, nil
}

func catalogRowInSnapshot(snap *wire.LocalModelsSnapshot, modelID string) *wire.LocalModel {
	if snap == nil {
		return nil
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil
	}
	var matched *wire.LocalModel
	for i := range snap.Models {
		if snap.Models[i].ID == id {
			if matched != nil {
				return nil
			}
			copied := snap.Models[i]
			matched = &copied
		}
	}
	return matched
}
