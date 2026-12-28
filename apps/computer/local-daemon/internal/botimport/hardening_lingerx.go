package botimport

import (
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const maxSymlinkResolutionHops = 40

var extraSensitiveDirNames = map[string]bool{
	".docker": true,
	".azure":  true,
	".gcloud": true,
	".pki":    true,
}

var windowsReservedDeviceNames = map[string]bool{
	"con":       true,
	"prn":       true,
	"aux":       true,
	"nul":       true,
	"conin$":    true,
	"conout$":   true,
	"com0":      true,
	"com1":      true,
	"com2":      true,
	"com3":      true,
	"com4":      true,
	"com5":      true,
	"com6":      true,
	"com7":      true,
	"com8":      true,
	"com9":      true,
	"com\u00b9": true,
	"com\u00b2": true,
	"com\u00b3": true,
	"lpt0":      true,
	"lpt1":      true,
	"lpt2":      true,
	"lpt3":      true,
	"lpt4":      true,
	"lpt5":      true,
	"lpt6":      true,
	"lpt7":      true,
	"lpt8":      true,
	"lpt9":      true,
	"lpt\u00b9": true,
	"lpt\u00b2": true,
	"lpt\u00b3": true,
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func hasControlOrNUL(s string) bool {
	for i := range len(s) {
		b := s[i]
		if b < 0x20 || b == 0x7f {
			return true
		}
	}
	return false
}

func hasWindowsDriveOrUNC(s string) bool {
	if strings.HasPrefix(s, `\\`) || strings.HasPrefix(s, "//") {
		return true
	}
	if len(s) >= 2 && s[1] == ':' {
		c := s[0]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
			return true
		}
	}
	return false
}

// normalizeSensitiveToken applies NFKC normalization, removes invisible
// Unicode format runes (zero-width spaces, BOM, bidi overrides), lowercases,
// and folds Turkish dotted-I decomposition so obfuscated filenames cannot
// bypass sensitive-path rules.
func normalizeSensitiveToken(raw string) string {
	if isASCII(raw) {
		return strings.ToLower(strings.TrimSpace(raw))
	}
	nfkc := norm.NFKC.String(raw)
	var b strings.Builder
	b.Grow(len(nfkc))
	for _, r := range nfkc {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		b.WriteRune(r)
	}
	lower := strings.ToLower(strings.TrimSpace(b.String()))
	// Go lowercases U+0130 ('İ') to "i\u0307"; fold combining dot above after 'i'.
	return strings.ReplaceAll(lower, "i\u0307", "i")
}

func stripNTFSStreamAndTrailingDots(seg string) string {
	base := seg
	if idx := strings.IndexByte(base, ':'); idx >= 0 {
		base = base[:idx]
	}
	if base == "." || base == ".." {
		return base
	}
	return strings.TrimRight(base, ". ")
}

func isWindowsReservedDeviceName(seg string) bool {
	if seg == "" {
		return false
	}
	stem := normalizeSensitiveToken(seg)
	if stem == "" {
		return false
	}
	if idx := strings.IndexByte(stem, ':'); idx >= 0 {
		stem = stem[:idx]
	}
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	stem = strings.TrimRight(stem, " .")
	return windowsReservedDeviceNames[stem]
}

func isSensitiveDirectoryNameHardened(name string) bool {
	if hasControlOrNUL(name) {
		return true
	}
	lower := stripNTFSStreamAndTrailingDots(normalizeSensitiveToken(name))
	if lower == "" {
		return false
	}
	if sensitiveDirNames[lower] || extraSensitiveDirNames[lower] || isWindowsReservedDeviceName(lower) {
		return true
	}
	return strings.Contains(lower, "secret") ||
		strings.Contains(lower, "credential") ||
		strings.Contains(lower, "token") ||
		strings.Contains(lower, "keychain")
}

func isExtraSensitiveBaseName(lower string) bool {
	if lower == ".envrc" || lower == ".pgpass" || lower == ".htpasswd" || lower == ".my.cnf" {
		return true
	}
	if strings.HasPrefix(lower, ".env-") || strings.HasPrefix(lower, ".env_") || strings.HasPrefix(lower, ".env~") {
		return true
	}
	return isWindowsReservedDeviceName(lower)
}

func isSensitivePathHardened(relPath string) bool {
	if relPath == "" {
		return false
	}
	if hasControlOrNUL(relPath) {
		return true
	}
	if hasWindowsDriveOrUNC(relPath) {
		return true
	}
	slashed := strings.ReplaceAll(relPath, "\\", "/")
	if hasWindowsDriveOrUNC(slashed) {
		return true
	}
	if !isASCII(slashed) {
		nfkcSlashed := strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/")
		if hasWindowsDriveOrUNC(nfkcSlashed) {
			return true
		}
	}

	rawParts := strings.Split(slashed, "/")
	lastNonEmpty := -1
	for i := len(rawParts) - 1; i >= 0; i-- {
		if strings.TrimSpace(rawParts[i]) != "" {
			lastNonEmpty = i
			break
		}
	}
	if lastNonEmpty < 0 {
		return false
	}

	for i, part := range rawParts {
		normPart := normalizeSensitiveToken(part)
		if normPart == "" || normPart == "." {
			continue
		}
		if normPart == ".." {
			return true
		}
		if strings.Contains(normPart, ":") {
			return true
		}
		cleaned := stripNTFSStreamAndTrailingDots(normPart)
		if cleaned == ".." {
			return true
		}
		if isSensitiveDirectoryNameHardened(cleaned) || isWindowsReservedDeviceName(cleaned) {
			return true
		}
		if i == lastNonEmpty {
			if isSensitiveBaseName(cleaned) || isExtraSensitiveBaseName(cleaned) {
				return true
			}
			if cleaned != normPart && (isSensitiveBaseName(normPart) || isExtraSensitiveBaseName(normPart)) {
				return true
			}
		}
	}
	return false
}

func escapesRootHardened(rel string) bool {
	if rel == "" {
		return false
	}
	if hasControlOrNUL(rel) || filepath.IsAbs(rel) || hasWindowsDriveOrUNC(rel) {
		return true
	}
	slashed := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(slashed, "/") || hasWindowsDriveOrUNC(slashed) {
		return true
	}
	cleaned := path.Clean(slashed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return true
	}
	if isASCII(slashed) {
		return false
	}
	nfkcCleaned := path.Clean(strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/"))
	return nfkcCleaned == ".." || strings.HasPrefix(nfkcCleaned, "../")
}

// sanitizeReadError removes filesystem host paths from OS path errors while
// preserving sentinel errors (ErrNotExist, ErrPermission, package sentinels).
func sanitizeReadError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, ErrSensitivePathBlocked),
		errors.Is(err, ErrSymlinkEscapeBlocked),
		errors.Is(err, ErrHardlinkBlocked),
		errors.Is(err, ErrFileTooLarge),
		errors.Is(err, ErrBinaryFile):
		return err
	case isSymlinkLoopErr(err) ||
		strings.Contains(strings.ToLower(err.Error()), "too many links") ||
		strings.Contains(strings.ToLower(err.Error()), "path escapes from parent"):
		return ErrSymlinkEscapeBlocked
	}
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		if pathErr.Err != nil {
			return fmt.Errorf("%s failed: %w", pathErr.Op, pathErr.Err)
		}
		return fmt.Errorf("%s failed", pathErr.Op)
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		if linkErr.Err != nil {
			return fmt.Errorf("%s failed: %w", linkErr.Op, linkErr.Err)
		}
		return fmt.Errorf("%s failed", linkErr.Op)
	}
	return err
}

func pathWithinAnyRoot(roots []string, candidate string) (string, string, bool) {
	cleaned := filepath.Clean(candidate)
	for _, root := range roots {
		rel, err := filepath.Rel(root, cleaned)
		if err == nil && !escapesRoot(rel) {
			return root, rel, true
		}
	}
	return "", "", false
}

// inspectFailedAncestorSymlinkUsing walks parent components of cur under
// matchedRoot to detect an ancestor symlink, directory junction
// (os.ModeIrregular), or Windows reparse point pointing outside root or into a
// sensitive path, even when the leaf itself exists through a junction.
func inspectFailedAncestorSymlinkUsing(
	roots []string,
	matchedRoot, rel string,
	visited map[string]bool,
	lstat func(string) (os.FileInfo, error),
) (nextPath string, classified error, resolved bool) {
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if len(parts) < 2 {
		return "", nil, false
	}
	if lstat == nil {
		lstat = os.Lstat
	}
	prefix := matchedRoot
	for i := range len(parts) - 1 {
		prefix = filepath.Join(prefix, parts[i])
		aInfo, aErr := lstat(prefix)
		if aErr != nil {
			return "", nil, false //nolint:nilerr // missing ancestor stops scan so caller handles original error
		}
		if aInfo.Mode()&os.ModeIrregular != 0 || (aInfo.Mode()&os.ModeSymlink == 0 && isReparsePoint(prefix, aInfo)) {
			return "", ErrSymlinkEscapeBlocked, true
		}
		if aInfo.Mode()&os.ModeSymlink == 0 {
			continue
		}
		if visited[prefix] {
			return "", ErrSymlinkEscapeBlocked, true
		}
		visited[prefix] = true
		linkTarget, rerr := os.Readlink(prefix)
		if rerr != nil {
			return "", sanitizeReadError(rerr), true
		}
		var resolvedPrefix string
		if filepath.IsAbs(linkTarget) {
			resolvedPrefix = filepath.Clean(linkTarget)
		} else {
			resolvedPrefix = filepath.Clean(filepath.Join(filepath.Dir(prefix), linkTarget))
		}
		pRel, inside := "", false
		if _, r, ok := pathWithinAnyRoot(roots, resolvedPrefix); ok {
			pRel, inside = r, true
		}
		if !inside {
			return "", ErrSymlinkEscapeBlocked, true
		}
		if pRel != "." && (IsSensitivePath(pRel) || IsSensitivePath(filepath.Base(resolvedPrefix))) {
			return "", ErrSensitivePathBlocked, true
		}
		remaining := filepath.Join(parts[i+1:]...)
		next := filepath.Clean(filepath.Join(resolvedPrefix, remaining))
		_, nextRel, nextInside := pathWithinAnyRoot(roots, next)
		if !nextInside || nextRel == "." {
			return "", ErrSymlinkEscapeBlocked, true
		}
		if IsSensitivePath(nextRel) || IsSensitivePath(filepath.Base(next)) {
			return "", ErrSensitivePathBlocked, true
		}
		return next, nil, true
	}
	return "", nil, false
}

// classifyFailedSymlinkRead inspects a failed symlink or path resolution under
// rootDir/realRoot to classify escaping symlinks, Windows directory junctions,
// symlink cycles, and dangling symlinks to sensitive paths without leaking host
// filesystem paths.
func classifyFailedSymlinkRead(rootDir, realRoot, targetPath string, cause error) error {
	return classifyFailedSymlinkReadUsing(rootDir, realRoot, targetPath, cause, os.Lstat)
}

func classifyFailedSymlinkReadUsing(
	rootDir, realRoot, targetPath string,
	cause error,
	lstat func(string) (os.FileInfo, error),
) error {
	if isSymlinkLoopErr(cause) || strings.Contains(strings.ToLower(cause.Error()), "too many links") {
		return ErrSymlinkEscapeBlocked
	}
	if lstat == nil {
		lstat = os.Lstat
	}
	roots := []string{filepath.Clean(realRoot)}
	if cleanRoot := filepath.Clean(rootDir); cleanRoot != roots[0] {
		roots = append(roots, cleanRoot)
	}

	cur := filepath.Clean(targetPath)
	visited := make(map[string]bool, 8)
	for hops := 0; hops <= maxSymlinkResolutionHops; hops++ {
		matchedRoot, rel, inside := pathWithinAnyRoot(roots, cur)
		info, lerr := lstat(cur)
		if lerr != nil {
			if !inside || rel == "." {
				return ErrSymlinkEscapeBlocked
			}
			if IsSensitivePath(rel) || IsSensitivePath(filepath.Base(cur)) {
				return ErrSensitivePathBlocked
			}
			if hops == maxSymlinkResolutionHops {
				return sanitizeReadError(cause)
			}
			if next, classified, ok := inspectFailedAncestorSymlinkUsing(roots, matchedRoot, rel, visited, lstat); ok {
				if classified != nil {
					return classified
				}
				cur = next
				continue
			}
			return sanitizeReadError(cause)
		}
		// Inspect ancestor components even when Lstat(cur) succeeds: on Windows,
		// os.Lstat follows directory junctions (os.ModeIrregular /
		// FILE_ATTRIBUTE_REPARSE_POINT) in parent segments and reports the
		// outside target as a regular file while filepath.EvalSymlinks fails
		// with ERROR_PATH_NOT_FOUND.
		if inside && rel != "." {
			if next, classified, ok := inspectFailedAncestorSymlinkUsing(roots, matchedRoot, rel, visited, lstat); ok {
				if classified != nil {
					return classified
				}
				if hops == maxSymlinkResolutionHops {
					return ErrSymlinkEscapeBlocked
				}
				cur = next
				continue
			}
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if info.Mode()&os.ModeIrregular != 0 || isReparsePoint(cur, info) {
				return ErrSymlinkEscapeBlocked
			}
			if !info.Mode().IsRegular() {
				return ErrSensitivePathBlocked
			}
			return sanitizeReadError(cause)
		}
		if hops == maxSymlinkResolutionHops || visited[cur] {
			return ErrSymlinkEscapeBlocked
		}
		visited[cur] = true

		linkTarget, rerr := os.Readlink(cur)
		if rerr != nil {
			return sanitizeReadError(rerr)
		}
		var next string
		if filepath.IsAbs(linkTarget) {
			next = filepath.Clean(linkTarget)
		} else {
			next = filepath.Clean(filepath.Join(filepath.Dir(cur), linkTarget))
		}
		_, nextRel, nextInside := pathWithinAnyRoot(roots, next)
		if !nextInside || nextRel == "." {
			return ErrSymlinkEscapeBlocked
		}
		if IsSensitivePath(nextRel) || IsSensitivePath(filepath.Base(next)) {
			return ErrSensitivePathBlocked
		}
		cur = next
	}
	return ErrSymlinkEscapeBlocked
}

func boundedReadLimit(maxBytes int64) int64 {
	if maxBytes == math.MaxInt64 {
		return math.MaxInt64
	}
	return maxBytes + 1
}

// openAndVerifyConfinedRegularFile opens realRel under realRoot by walking
// every intermediate directory segment individually via os.Root.Lstat +
// os.Root.OpenRoot + os.SameFile so no TOCTOU swap of an intermediate
// directory to an in-root symlink can bypass IsSensitivePath.
func openAndVerifyConfinedRegularFile(realRoot, realRel string, maxBytes int64) (*os.Root, *os.File, os.FileInfo, error) {
	relSlash := filepath.ToSlash(realRel)
	segments := strings.Split(relSlash, "/")
	if len(segments) == 0 {
		return nil, nil, nil, ErrSymlinkEscapeBlocked
	}
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
		if strings.ContainsRune(seg, ':') {
			return nil, nil, nil, ErrSensitivePathBlocked
		}
	}

	curRoot, err := os.OpenRoot(realRoot)
	if err != nil {
		return nil, nil, nil, sanitizeReadError(err)
	}

	for _, dirSeg := range segments[:len(segments)-1] {
		segInfo, lerr := curRoot.Lstat(dirSeg)
		if lerr != nil {
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(lerr)
		}
		if segInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || isReparsePoint("", segInfo) {
			_ = curRoot.Close()
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
		if !segInfo.IsDir() {
			_ = curRoot.Close()
			return nil, nil, nil, ErrSensitivePathBlocked
		}
		nextRoot, oerr := curRoot.OpenRoot(dirSeg)
		if oerr != nil {
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(oerr)
		}
		nextInfo, serr := nextRoot.Stat(".")
		if serr != nil {
			_ = nextRoot.Close()
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(serr)
		}
		if !os.SameFile(segInfo, nextInfo) {
			_ = nextRoot.Close()
			_ = curRoot.Close()
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
		_ = curRoot.Close()
		curRoot = nextRoot
	}

	leaf := segments[len(segments)-1]
	// Pre-open Lstat rejects FIFOs, sockets, devices, directories, and
	// race-swapped symlinks without risking a blocking open(2) call.
	linfo, err := curRoot.Lstat(leaf)
	if err != nil {
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if linfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || isReparsePoint("", linfo) {
		_ = curRoot.Close()
		return nil, nil, nil, ErrSymlinkEscapeBlocked
	}
	if !linfo.Mode().IsRegular() {
		_ = curRoot.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if hasMultipleHardLinksPreOpen(linfo) {
		_ = curRoot.Close()
		return nil, nil, nil, ErrHardlinkBlocked
	}
	if linfo.Size() > maxBytes {
		_ = curRoot.Close()
		return nil, nil, nil, ErrFileTooLarge
	}

	file, err := openRootFileNonBlocking(curRoot, leaf)
	if err != nil {
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if !info.Mode().IsRegular() || !os.SameFile(linfo, info) {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if err := verifyOpenedFileHandle(file, info); err != nil {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, err
	}
	if info.Size() > maxBytes {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, ErrFileTooLarge
	}
	return curRoot, file, info, nil
}

func validateHomeDirectory(rawHome string) (string, error) {
	homeDir := strings.TrimSpace(rawHome)
	if homeDir == "" {
		return "", errors.New("home directory is required")
	}
	if hasControlOrNUL(homeDir) {
		return "", errors.New("home directory contains invalid control characters")
	}
	realHome, err := filepath.EvalSymlinks(homeDir)
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", sanitizeReadError(err))
	}
	realHome = filepath.Clean(realHome)
	info, err := os.Stat(realHome)
	if err != nil {
		return "", fmt.Errorf("stat home directory: %w", sanitizeReadError(err))
	}
	if !info.IsDir() {
		return "", errors.New("home directory must be a directory")
	}
	return realHome, nil
}

func dedupeSourceKinds(sources []SourceKind) []SourceKind {
	seen := make(map[SourceKind]bool, len(sources))
	out := make([]SourceKind, 0, len(sources))
	for _, src := range sources {
		if seen[src] {
			continue
		}
		seen[src] = true
		out = append(out, src)
	}
	return out
}

func canonicalCollisionKey(slashRel string) string {
	if isASCII(slashRel) {
		return strings.ToLower(slashRel)
	}
	return strings.ToLower(norm.NFC.String(slashRel))
}

func sanitizeDisplayText(s string) string {
	clean, _ := sanitizeUntrustedText(s)
	return clean
}

func stripNULAndInvalidUTF8(s string) string {
	if strings.IndexByte(s, 0) >= 0 {
		s = strings.ReplaceAll(s, "\x00", "")
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	return s
}

func replaceNULAndInvalidUTF8WithSpace(s string) string {
	if strings.IndexByte(s, 0) >= 0 {
		s = strings.ReplaceAll(s, "\x00", " ")
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, " ")
	}
	return s
}

// sanitizeUntrustedText redacts secrets BEFORE stripping NUL/invalid UTF-8 so
// word boundaries adjacent to NUL or invalid UTF-8 bytes are preserved, then
// strips NUL/invalid UTF-8 and runs a second redaction pass so removing bad
// bytes can never assemble or expose a raw secret.
func sanitizeUntrustedText(s string) (string, int) {
	first := RedactSecrets(s)
	cleaned := first.Text
	if strings.IndexByte(cleaned, 0) < 0 && utf8.ValidString(cleaned) {
		return cleaned, first.Count
	}
	// Guard against tokens bounded by invalid UTF-8 bytes that might not split
	// on regex word boundaries before normalization.
	spaced := replaceNULAndInvalidUTF8WithSpace(cleaned)
	mid := RedactSecrets(spaced)
	if mid.Count > 0 {
		cleaned = mid.Text
	} else {
		cleaned = stripNULAndInvalidUTF8(cleaned)
	}
	second := RedactSecrets(cleaned)
	return second.Text, first.Count + mid.Count + second.Count
}

func sanitizePathSegments(slashRel string) string {
	parts := strings.Split(slashRel, "/")
	changed := false
	for i, part := range parts {
		if part == "" {
			continue
		}
		cleaned, _ := sanitizeUntrustedText(part)
		if cleaned != part {
			parts[i] = cleaned
			changed = true
		}
	}
	if !changed {
		return slashRel
	}
	return strings.Join(parts, "/")
}

func isSafeImportedRelativePath(rel string) bool {
	if rel == "" || hasControlOrNUL(rel) || !utf8.ValidString(rel) {
		return false
	}
	if escapesRoot(rel) || hasWindowsDriveOrUNC(rel) {
		return false
	}
	slashed := strings.ReplaceAll(rel, "\\", "/")
	for _, seg := range strings.Split(slashed, "/") {
		normSeg := normalizeSensitiveToken(seg)
		if normSeg == ".." {
			return false
		}
	}
	return true
}

func appendUniqueBoundedWarning(warnings []string, msg string, limit int) []string {
	clean := sanitizeDisplayText(msg)
	if slices.Contains(warnings, clean) {
		return warnings
	}
	if len(warnings) >= limit {
		return warnings
	}
	return append(warnings, clean)
}

// sanitizeCandidateForApply redacts and cleans a local copy of the selected
// candidate so caller-supplied or round-tripped ImportPreview structs can never
// smuggle raw secrets, NUL bytes, invalid UTF-8, or path traversals past the
// ApplyImport boundary, without mutating opts.Preview.
func sanitizeCandidateForApply(selected ImportCandidate) ImportCandidate {
	cand := selected
	extraRedactions := 0

	var n int
	cand.ID, n = sanitizeUntrustedText(cand.ID)
	extraRedactions += n

	cleanSource, srcN := sanitizeUntrustedText(string(cand.Source))
	cand.Source = SourceKind(cleanSource)
	extraRedactions += srcN

	cand.Name, n = sanitizeUntrustedText(cand.Name)
	extraRedactions += n

	cand.Description, n = sanitizeUntrustedText(cand.Description)
	extraRedactions += n

	cand.CompiledInstructions, n = sanitizeUntrustedText(cand.CompiledInstructions)
	extraRedactions += n

	cand.MemorySeed, n = sanitizeUntrustedText(cand.MemorySeed)
	extraRedactions += n

	if len(selected.Files) > 0 {
		cleanFiles := make([]ImportedFilePreview, 0, len(selected.Files))
		for _, f := range selected.Files {
			if !isSafeImportedRelativePath(f.RelativePath) {
				continue
			}
			fCopy := f
			fCopy.RelativePath = sanitizePathSegments(fCopy.RelativePath)
			fCopy.PreviewSnippet, n = sanitizeUntrustedText(fCopy.PreviewSnippet)
			extraRedactions += n
			fCopy.Content, n = sanitizeUntrustedText(fCopy.Content)
			extraRedactions += n
			cleanFiles = append(cleanFiles, fCopy)
		}
		cand.Files = cleanFiles
	} else {
		cand.Files = slices.Clone(selected.Files)
	}

	if len(selected.SkippedSensitiveFiles) > 0 {
		cleanSkipped := make([]string, len(selected.SkippedSensitiveFiles))
		for i, s := range selected.SkippedSensitiveFiles {
			cleanSkipped[i] = sanitizePathSegments(s)
		}
		cand.SkippedSensitiveFiles = cleanSkipped
	} else {
		cand.SkippedSensitiveFiles = slices.Clone(selected.SkippedSensitiveFiles)
	}

	if len(selected.Warnings) > 0 {
		warnings := make([]string, len(selected.Warnings))
		for i, w := range selected.Warnings {
			warnings[i], n = sanitizeUntrustedText(w)
			extraRedactions += n
		}
		cand.Warnings = warnings
	} else {
		cand.Warnings = slices.Clone(selected.Warnings)
	}
	cand.TotalRedactions += extraRedactions
	return cand
}
