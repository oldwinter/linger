package localskills

import (
	yaml "gopkg.in/yaml.v3"

	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"golang.org/x/text/unicode/norm"
)

const (
	maxFiles                      = 256
	maxFileBytes                  = 8 * 1024 * 1024
	maxTotalBytes                 = 32 * 1024 * 1024
	maxImportArchiveBytes         = 2_700_000
	maxPathBytes                  = 1024
	maxDepth                      = 16
	maxManifestExcerptBytes       = 16 * 1024
	maxManifestExcerptRunes       = 4096
	maxHarnessNativeManifestBytes = 64 * 1024
	maxShebangInspectBytes        = 256
	maxLocalSkillScanEntries      = workspace.MaxCodexSkillScanEntries
	skillDirReadBatchSize         = 256
	unsafeCandidateDescription    = "This local Skill cannot be imported safely."
)

// isUnsafeCandidateErrorCode reports whether an inspection failure represents a
// security boundary violation (permissions, hardlinks, ownership, symlinks,
// path confinement, or special files) where no content or frontmatter from the
// rejected target may be exposed in candidate metadata.
func isUnsafeCandidateErrorCode(code string) bool {
	switch code {
	case "LOCAL_SKILL_PERMISSIONS_UNSAFE",
		"LOCAL_SKILL_OWNER_UNSAFE",
		"LOCAL_SKILL_SYMLINK_UNSUPPORTED",
		"LOCAL_SKILL_UNSAFE_PATH",
		"LOCAL_SKILL_PATH_UNSAFE",
		"LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED":
		return true
	default:
		return false
	}
}

var packageNamePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)

var supportedFrontmatterKeys = map[string]bool{
	"name": true, "description": true, "license": true, "compatibility": true,
	"metadata": true, "allowed-tools": true,
}

type SkillFile struct {
	RelativePath string
	Content      []byte
	Executable   bool
	SHA256       string
}

type InspectedSkill struct {
	Name, Description, PackageSHA256 string
	Files                            []SkillFile
	SizeBytes                        int64
	Normalizations                   []string
	RiskFlags                        []string
}

// Native Skill roots follow the installed tools' public directory conventions.
func skillRoots(home, runtimeType, piAgentDir string) []string {
	switch runtimeType {
	case "codex":
		return []string{filepath.Join(home, ".agents", "skills"), filepath.Join(home, ".codex", "skills")}
	case "claude":
		return []string{filepath.Join(home, ".claude", "skills")}
	default:
		return workspace.HarnessSkillRoots(runtimeType, home, piAgentDir)
	}
}

func immediateDirectoriesBounded(root string, maxEntries int) ([]string, int, bool, error) {
	dirRoot, err := openSkillRoot(root)
	if errors.Is(err, os.ErrNotExist) {
		return []string{}, 0, false, nil
	}
	if err != nil {
		return nil, 0, false, err
	}
	defer dirRoot.Close()
	f, err := dirRoot.Open(".")
	if err != nil {
		return nil, 0, false, err
	}
	defer f.Close()
	if maxEntries < 0 {
		return nil, 0, true, nil
	}
	var entries []os.DirEntry
	for len(entries) <= maxEntries {
		remaining := maxEntries + 1 - len(entries)
		batch := min(remaining, skillDirReadBatchSize)
		chunk, readErr := f.ReadDir(batch)
		entries = append(entries, chunk...)
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, 0, false, readErr
		}
		if len(chunk) == 0 {
			break
		}
	}
	if len(entries) > maxEntries {
		return nil, len(entries), true, nil
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})
	result := make([]string, 0, len(entries))
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		if entry.IsDir() || entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			result = append(result, filepath.Join(root, entry.Name()))
		}
	}
	return result, len(entries), false, nil
}

// readSkillDirEntriesBounded reads entries from a pinned skillDir handle in
// fixed-size batches and stops with LOCAL_SKILL_LIMIT_EXCEEDED if the
// directory exceeds maxEntries, shared identically by Unix and Windows.
func readSkillDirEntriesBounded(file *os.File, maxEntries int) ([]os.DirEntry, error) {
	if maxEntries < 0 {
		return nil, &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill contains too many files"}
	}
	var entries []os.DirEntry
	for len(entries) <= maxEntries {
		remaining := maxEntries + 1 - len(entries)
		batch := min(remaining, skillDirReadBatchSize)
		chunk, readErr := file.ReadDir(batch)
		entries = append(entries, chunk...)
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, readErr
		}
		if len(chunk) == 0 {
			break
		}
	}
	if len(entries) > maxEntries {
		return nil, &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill contains too many files"}
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(a.Name(), b.Name())
	})
	return entries, nil
}

type candidateInspection struct {
	candidate       *Candidate
	manifestTrusted bool
	manifestBytes   []byte
	permErr         error
}

func isPermissionError(err error) bool {
	return err != nil && (errors.Is(err, os.ErrPermission) || os.IsPermission(err))
}

func inspectCandidateWithHook(root, source string, currentUID int, onManifestRead func(string)) candidateInspection {
	candidateRef, err := newCandidateRef()
	if err != nil {
		return candidateInspection{}
	}
	fallbackName := safeCandidateName(filepath.Base(source))
	sourceInfo, sourceInfoErr := lstatSkillPath(source)
	if isPermissionError(sourceInfoErr) {
		return candidateInspection{permErr: sourceInfoErr}
	}
	irregularSource := sourceInfoErr == nil && sourceInfo.Mode()&os.ModeIrregular != 0 && !isDirectoryJunction(source, sourceInfo)
	canonicalRoot, rootErr := resolveCanonicalPath(root)
	if isPermissionError(rootErr) {
		return candidateInspection{permErr: rootErr}
	}
	canonicalSource, sourceErr := resolveCanonicalPath(source)
	if isPermissionError(sourceErr) {
		return candidateInspection{permErr: sourceErr}
	}
	var (
		dir           *skillDir
		dirErr        error
		inspectErr    error
		manifestBytes []byte
		pathValidated = !irregularSource && rootErr == nil && sourceErr == nil && isPathInside(canonicalRoot, canonicalSource)
	)
	if pathValidated {
		if isUnsafeSkillPathSegment(filepath.Base(source)) {
			dirErr = &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
		} else {
			dir, dirErr = openOwnedAndPrivateSkillDir(canonicalRoot, canonicalSource, currentUID)
			if dirErr == nil {
				defer dir.Close()
				var inspected *InspectedSkill
				inspected, manifestBytes, inspectErr = inspectSkillDirWithHook(dir, currentUID, onManifestRead)
				if inspectErr == nil && !matchesPackageLookupName(root, source, canonicalSource, inspected.Name) {
					inspectErr = &catalogError{Code: "LOCAL_SKILL_NAME_MISMATCH", Message: "Local Skill name does not match its directory"}
				}
				if inspectErr == nil {
					return candidateInspection{
						candidate: &Candidate{
							CandidateRef: candidateRef, Name: inspected.Name, Description: inspected.Description,
							PackageSHA256: inspected.PackageSHA256, FileCount: len(inspected.Files), SizeBytes: inspected.SizeBytes,
							Normalizations: append([]string{}, inspected.Normalizations...),
							RiskFlags:      append([]string{}, inspected.RiskFlags...), Importability: "ready",
						},
						manifestTrusted: true,
						manifestBytes:   manifestBytes,
					}
				}
			}
		}
	}
	var permErr error
	if isPermissionError(dirErr) {
		permErr = dirErr
	} else if isPermissionError(inspectErr) {
		permErr = inspectErr
	}
	var hasManifest bool
	if dir != nil {
		hasManifest = dir.hasRegularFile("SKILL.md") || dir.hasLinkEntry("SKILL.md")
	} else {
		hasManifest = containsSkillManifest(source)
	}
	if !hasManifest {
		return candidateInspection{permErr: permErr}
	}
	errorCode, errorDetail := "LOCAL_SKILL_INVALID", "Local Skill does not satisfy the import contract"
	if !pathValidated {
		errorCode, errorDetail = "LOCAL_SKILL_UNSAFE_PATH", "Skill source resolves outside an allowed Skill root"
	} else if dirErr != nil {
		if typed := asCatalogError(dirErr); typed != nil {
			errorCode, errorDetail = typed.Code, typed.Message
		}
	} else if inspectErr != nil {
		if typed := asCatalogError(inspectErr); typed != nil {
			errorCode, errorDetail = typed.Code, typed.Message
		}
	}
	// Verify SKILL.md on the pinned directory handle before allowing any
	// manifest excerpt or native frontmatter metadata on an unsupported
	// candidate, so an alphabetically earlier non-security failure (such as
	// LICENSE.txt) can never mask an unsafe or hard-linked SKILL.md. When a
	// security error has already been detected (for example in a nested
	// subdirectory), skip opening SKILL.md completely.
	var (
		manifestExcerpt string
		manifestTrusted bool
	)
	if dir != nil && !isUnsafeCandidateErrorCode(errorCode) {
		if manifestBytes != nil {
			manifestTrusted = true
			manifestExcerpt = formatSafeManifestExcerpt(manifestBytes)
		} else {
			if onManifestRead != nil {
				onManifestRead(dir.path)
			}
			manifestFile, _, manifestErr := dir.openChildFile("SKILL.md", currentUID)
			if manifestErr != nil {
				if isPermissionError(manifestErr) && permErr == nil {
					permErr = manifestErr
				}
				if typed := asCatalogError(manifestErr); typed != nil && isUnsafeCandidateErrorCode(typed.Code) {
					errorCode, errorDetail = typed.Code, typed.Message
				}
			} else {
				raw, readErr := io.ReadAll(io.LimitReader(manifestFile, maxHarnessNativeManifestBytes+1))
				_ = manifestFile.Close()
				if readErr == nil {
					manifestBytes = raw
					manifestTrusted = true
					manifestExcerpt = formatSafeManifestExcerpt(raw)
				}
			}
		}
	}
	return candidateInspection{
		candidate: &Candidate{
			CandidateRef: candidateRef, Name: fallbackName,
			Description:   unsafeCandidateDescription,
			PackageSHA256: strings.Repeat("0", 64), FileCount: 1, SizeBytes: 1,
			Normalizations: []string{}, RiskFlags: []string{}, Importability: "unsupported",
			ErrorCode: errorCode, ErrorDetail: errorDetail,
			ManifestExcerpt: manifestExcerpt,
		},
		manifestTrusted: manifestTrusted,
		manifestBytes:   manifestBytes,
		permErr:         permErr,
	}
}

func inspectSkill(source string, currentUID int) (*InspectedSkill, error) {
	dir, err := openSkillDir(source, currentUID)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	return inspectSkillDir(dir, currentUID)
}

func inspectSkillDir(dir *skillDir, currentUID int) (*InspectedSkill, error) {
	inspected, _, err := inspectSkillDirWithHook(dir, currentUID, nil)
	return inspected, err
}

func inspectSkillDirWithHook(dir *skillDir, currentUID int, onManifestRead func(string)) (*InspectedSkill, []byte, error) {
	if isUnsafeSkillPathSegment(filepath.Base(dir.path)) {
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	files := make([]SkillFile, 0)
	total := int64(0)
	scannedEntries := 0
	if err := collectFilesFromDir(dir.path, dir, currentUID, &files, &total, &scannedEntries, onManifestRead); err != nil {
		return nil, nil, err
	}
	sort.Slice(files, func(i, j int) bool {
		return bytes.Compare([]byte(files[i].RelativePath), []byte(files[j].RelativePath)) < 0
	})
	var manifest *SkillFile
	for index := range files {
		if files[index].RelativePath == "SKILL.md" {
			manifest = &files[index]
			break
		}
	}
	if manifest == nil {
		return nil, nil, &catalogError{Code: "LOCAL_SKILL_MANIFEST_MISSING", Message: "Local Skill does not contain SKILL.md"}
	}
	name, description, err := parseSkillFrontmatter(manifest.Content)
	if err != nil {
		return nil, manifest.Content, err
	}
	if filepath.Base(dir.path) != name {
		return nil, manifest.Content, &catalogError{Code: "LOCAL_SKILL_NAME_MISMATCH", Message: "Local Skill name does not match its directory"}
	}
	risks := make([]string, 0, 2)
	containsScripts, containsExecutables := false, false
	for _, file := range files {
		containsScripts = containsScripts || isScriptDirectoryPath(file.RelativePath)
		containsExecutables = containsExecutables || file.Executable
	}
	if containsScripts {
		risks = append(risks, "contains_scripts")
	}
	if containsExecutables {
		risks = append(risks, "contains_executables")
	}
	return &InspectedSkill{
		Name: name, Description: description, Files: files, SizeBytes: total,
		PackageSHA256: canonicalPackageDigest(files), Normalizations: []string{}, RiskFlags: risks,
	}, manifest.Content, nil
}

func isSecurityTreeError(err error) bool {
	if err == nil {
		return false
	}
	if typed := asCatalogError(err); typed != nil {
		return isUnsafeCandidateErrorCode(typed.Code)
	}
	return isPermissionError(err)
}

func collectFilesFromDir(root string, dir *skillDir, currentUID int, files *[]SkillFile, total *int64, scannedEntries *int, onManifestRead func(string)) error {
	entries, err := dir.readDirBounded(maxLocalSkillScanEntries - *scannedEntries)
	if err != nil {
		return err
	}
	*scannedEntries += len(entries)

	type pendingEntry struct {
		entry    os.DirEntry
		relative string
		relErr   error
	}
	pending := make([]pendingEntry, 0, len(entries))
	var firstNonSecurityErr error
	recordNonSecurityErr := func(err error) {
		if firstNonSecurityErr == nil && err != nil {
			firstNonSecurityErr = err
		}
	}

	// Pass A: validate every entry name and type metadata in this directory
	// before opening any child or reading SKILL.md so unsafe filenames,
	// control characters, symlinks, and special files fail immediately.
	for _, entry := range entries {
		absolute := filepath.Join(dir.path, entry.Name())
		relative, relPathErr := filepath.Rel(root, absolute)
		if relPathErr != nil {
			return relPathErr
		}
		relative = filepath.ToSlash(relative)
		relErr := validateRelativePath(relative)
		if relErr != nil {
			if isSecurityTreeError(relErr) {
				return relErr
			}
			recordNonSecurityErr(relErr)
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
		}
		if entry.Type()&(os.ModeNamedPipe|os.ModeSocket|os.ModeDevice|os.ModeCharDevice|os.ModeIrregular) != 0 {
			return &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
		}
		if dir.path == root && entry.Name() == "SKILL.md" && entry.Type() == 0 && dir.hasLinkEntry("SKILL.md") {
			return &catalogError{Code: "LOCAL_SKILL_SYMLINK_UNSUPPORTED", Message: "Local Skill contains a symbolic link"}
		}
		pending = append(pending, pendingEntry{entry: entry, relative: relative, relErr: relErr})
	}

	// Pass B: validate and traverse all subdirectories before reading any
	// regular file (including SKILL.md), ensuring nested unsafe entries always
	// take precedence and never trigger manifest reads.
	for _, item := range pending {
		if item.relErr != nil || !item.entry.IsDir() {
			continue
		}
		file, subDir, _, openErr := dir.openChild(item.entry.Name(), currentUID)
		if openErr != nil {
			return openErr
		}
		if file != nil {
			_ = file.Close()
			return &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
		}
		walkErr := collectFilesFromDir(root, subDir, currentUID, files, total, scannedEntries, onManifestRead)
		closeErr := subDir.Close()
		if isSecurityTreeError(walkErr) {
			return walkErr
		}
		if walkErr != nil {
			recordNonSecurityErr(walkErr)
		}
		if closeErr != nil {
			return closeErr
		}
	}

	// Pass C: inspect regular files (and DT_UNKNOWN entries), deferring root
	// SKILL.md until every non-manifest entry in the Skill tree has passed.
	var deferredManifest *pendingEntry
	for idx := range pending {
		item := pending[idx]
		if item.entry.IsDir() {
			continue
		}
		if dir.path == root && item.entry.Name() == "SKILL.md" {
			deferredManifest = &pending[idx]
			continue
		}
		if item.relErr != nil {
			recordNonSecurityErr(item.relErr)
			continue
		}
		if err := collectSingleFileEntry(root, dir, item.entry.Name(), item.relative, currentUID, files, total, scannedEntries, onManifestRead, false); err != nil {
			if isSecurityTreeError(err) {
				return err
			}
			recordNonSecurityErr(err)
		}
	}
	if firstNonSecurityErr != nil {
		return firstNonSecurityErr
	}
	if deferredManifest != nil {
		if deferredManifest.relErr != nil {
			return deferredManifest.relErr
		}
		return collectSingleFileEntry(root, dir, deferredManifest.entry.Name(), deferredManifest.relative, currentUID, files, total, scannedEntries, onManifestRead, true)
	}
	return nil
}

func collectSingleFileEntry(root string, dir *skillDir, name, relative string, currentUID int, files *[]SkillFile, total *int64, scannedEntries *int, onManifestRead func(string), isRootManifest bool) error {
	if len(*files) >= maxFiles {
		return &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill contains too many files"}
	}
	if isRootManifest && onManifestRead != nil {
		onManifestRead(root)
	}
	file, subDir, info, err := dir.openChild(name, currentUID)
	if err != nil {
		return err
	}
	if subDir != nil {
		walkErr := collectFilesFromDir(root, subDir, currentUID, files, total, scannedEntries, onManifestRead)
		closeErr := subDir.Close()
		if walkErr != nil {
			return walkErr
		}
		return closeErr
	}
	if !isSupportedPackagePath(relative) {
		_ = file.Close()
		return &catalogError{Code: "LOCAL_SKILL_FILE_UNSUPPORTED", Message: "Local Skill contains a file outside supported package directories"}
	}
	if info.Size() > maxFileBytes {
		_ = file.Close()
		return &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill contains an oversized file"}
	}
	content, readErr := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	closeErr := file.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	if len(content) > maxFileBytes {
		return &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill contains an oversized file"}
	}
	if isCompiledBinaryFile(relative, content) {
		return &catalogError{Code: "LOCAL_SKILL_BINARY_UNSUPPORTED", Message: "Local Skill contains a compiled binary executable and cannot be imported"}
	}
	if *total+int64(len(content)) > maxTotalBytes {
		return &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill exceeds the total size limit"}
	}
	*total += int64(len(content))
	digest := sha256.Sum256(content)
	*files = append(*files, SkillFile{
		RelativePath: relative, Content: content, Executable: skillFileExecutable(relative, info, content),
		SHA256: hex.EncodeToString(digest[:]),
	})
	return nil
}

// parseHarnessSkillFrontmatter parses native harness Skill frontmatter from
// already-verified SKILL.md bytes using the same bounds and component rules as
// workspace.DiscoverHarnessSkills without re-reading the file.
func parseHarnessSkillFrontmatter(raw []byte) (string, string, bool) {
	if len(raw) == 0 || len(raw) > maxHarnessNativeManifestBytes {
		return "", "", false
	}
	lines := strings.Split(string(raw), "\n")
	start := 0
	for start < len(lines) && strings.TrimSpace(strings.TrimSuffix(lines[start], "\r")) == "" {
		start++
	}
	if len(lines)-start < 3 || strings.TrimSpace(strings.TrimSuffix(lines[start], "\r")) != "---" {
		return "", "", false
	}
	var fmLines []string
	foundClose := false
	for _, rawLine := range lines[start+1:] {
		line := strings.TrimSuffix(rawLine, "\r")
		if strings.TrimSpace(line) == "---" {
			foundClose = true
			break
		}
		fmLines = append(fmLines, line)
	}
	if !foundClose || len(fmLines) == 0 {
		return "", "", false
	}
	var meta struct {
		Name        string
		Description string
	}
	if yaml.Unmarshal([]byte(strings.Join(fmLines, "\n")+"\n"), &meta) != nil {
		return "", "", false
	}
	meta.Description = strings.TrimSpace(meta.Description)
	if meta.Name == "" || meta.Name != strings.TrimSpace(meta.Name) || meta.Description == "" || len([]rune(meta.Name)) > 64 {
		return "", "", false
	}
	if strings.HasPrefix(meta.Name, ".") || workspace.IsUnsafeWindowsPathSegment(meta.Name) {
		return "", "", false
	}
	if descRunes := []rune(meta.Description); len(descRunes) > 1024 {
		meta.Description = string(descRunes[:1024])
	}
	return meta.Name, meta.Description, true
}

func parseSkillFrontmatter(content []byte) (string, string, error) {
	if !utf8.Valid(content) {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md must be valid UTF-8"}
	}
	text := strings.ReplaceAll(string(content), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter is missing"}
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end < 0 {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter is missing"}
	}
	var document yaml.Node
	if err := yaml.Unmarshal([]byte(text[4:4+end]), &document); err != nil || len(document.Content) != 1 {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter is invalid"}
	}
	mapping := document.Content[0]
	if mapping.Kind != yaml.MappingNode {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter must be an object"}
	}
	if !uniqueMappingKeys(mapping) {
		return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter is invalid"}
	}
	values := make(map[string]*yaml.Node)
	for index := 0; index < len(mapping.Content); index += 2 {
		key, value := mapping.Content[index], mapping.Content[index+1]
		if key.Kind != yaml.ScalarNode || values[key.Value] != nil {
			return "", "", &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter is invalid"}
		}
		if !supportedFrontmatterKeys[key.Value] {
			return "", "", &catalogError{Code: "LOCAL_SKILL_FRONTMATTER_UNSUPPORTED", Message: "SKILL.md contains unsupported frontmatter fields"}
		}
		values[key.Value] = value
	}
	nameNode, descriptionNode := values["name"], values["description"]
	if nameNode == nil || descriptionNode == nil || nameNode.Kind != yaml.ScalarNode || descriptionNode.Kind != yaml.ScalarNode ||
		nameNode.Tag != "!!str" || descriptionNode.Tag != "!!str" {
		return "", "", invalidManifestContract()
	}
	name, description := nameNode.Value, strings.TrimSpace(descriptionNode.Value)
	if !validPackageName(name) || description == "" || len([]rune(description)) > 1024 {
		return "", "", invalidManifestContract()
	}
	if metadata := values["metadata"]; metadata != nil {
		if metadata.Kind != yaml.MappingNode {
			return "", "", invalidManifestContract()
		}
		for index := 0; index < len(metadata.Content); index += 2 {
			if metadata.Content[index].Kind != yaml.ScalarNode || metadata.Content[index+1].Kind != yaml.ScalarNode || metadata.Content[index+1].Tag != "!!str" {
				return "", "", invalidManifestContract()
			}
		}
	}
	return name, description, nil
}

func openOwnedAndPrivateSkillDir(root, source string, currentUID int) (*skillDir, error) {
	if root == "" || source == "" || !isPathInside(root, source) {
		return nil, &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"}
	}
	relative, err := filepath.Rel(root, source)
	if err != nil {
		return nil, err
	}
	if hasUnsafeSkillPathInRelPath(relative) {
		return nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	dir, err := openSkillDir(root, currentUID)
	if err != nil {
		return nil, err
	}
	for _, segment := range strings.Split(relative, string(filepath.Separator)) {
		if segment == "" || segment == "." {
			continue
		}
		file, subDir, _, err := dir.openChild(segment, currentUID)
		if err != nil {
			_ = dir.Close()
			return nil, err
		}
		if file != nil {
			_ = file.Close()
			_ = dir.Close()
			return nil, &catalogError{Code: "LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED", Message: "Local Skill contains an unsupported file type"}
		}
		_ = dir.Close()
		dir = subDir
	}
	return dir, nil
}

func isScriptDirectoryPath(relativePath string) bool {
	normalized := strings.ReplaceAll(relativePath, `\`, "/")
	cleaned := strings.TrimPrefix(path.Clean(normalized), "/")
	segments := strings.Split(cleaned, "/")
	if len(segments) < 2 {
		return false
	}
	for _, segment := range segments[:len(segments)-1] {
		if strings.EqualFold(segment, "scripts") {
			return true
		}
	}
	return false
}

func hasRunnableScriptExtension(filePath string) bool {
	normalized := strings.ReplaceAll(filePath, `\`, "/")
	switch strings.ToLower(path.Ext(normalized)) {
	case ".sh", ".bash", ".zsh", ".ksh", ".csh", ".fish", ".command",
		".py", ".rb", ".pl", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts",
		".ps1", ".psm1", ".bat", ".cmd", ".vbs", ".wsf", ".exe", ".com":
		return true
	default:
		return false
	}
}

func hasShebangPrefix(content []byte) bool {
	prefix := content
	if len(prefix) > maxShebangInspectBytes {
		prefix = prefix[:maxShebangInspectBytes]
	}
	prefix = bytes.TrimPrefix(prefix, []byte{0xef, 0xbb, 0xbf})
	if !bytes.HasPrefix(prefix, []byte("#!")) {
		return false
	}
	firstLine := prefix
	if nl := bytes.IndexByte(firstLine, '\n'); nl >= 0 {
		firstLine = firstLine[:nl]
	}
	return bytes.IndexByte(firstLine, 0) < 0
}

func isScriptOrExecutableFile(filePath string, content []byte) bool {
	return hasRunnableScriptExtension(filePath) || hasShebangPrefix(content)
}

func validateRelativePath(relativePath string) error {
	unsafe := relativePath == "" ||
		strings.ContainsAny(relativePath, `<>:"\|?*`) ||
		norm.NFC.String(relativePath) != relativePath ||
		len([]byte(relativePath)) > maxPathBytes
	segments := strings.Split(relativePath, "/")
	if len(segments) > maxDepth {
		unsafe = true
	}
	for index := range len(relativePath) {
		if relativePath[index] < ' ' || relativePath[index] > '~' {
			unsafe = true
			break
		}
	}
	for _, segment := range segments {
		if isUnsafeSkillPathSegment(segment) {
			unsafe = true
		}
	}
	if unsafe {
		return &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	}
	for _, segment := range segments {
		if strings.HasPrefix(segment, ".") || isSecretFileName(segment) {
			return &catalogError{Code: "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED", Message: "Local Skill contains a hidden or secret file that cannot be imported"}
		}
	}
	return nil
}

func isSecretFileName(segment string) bool {
	lower := strings.ToLower(segment)
	switch lower {
	case "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
		"credentials.json", "service-account.json",
		"secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml",
		"authorized_keys", "known_hosts":
		return true
	}
	switch path.Ext(lower) {
	case ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx":
		return true
	}
	return false
}

func isCompiledBinaryFile(relativePath string, content []byte) bool {
	switch strings.ToLower(path.Ext(relativePath)) {
	case ".exe", ".dll", ".dylib", ".so", ".com", ".msi", ".bin", ".elf", ".macho", ".class", ".wasm":
		return true
	}
	if len(content) >= 4 {
		// ELF executable / shared library.
		if bytes.HasPrefix(content, []byte{0x7f, 'E', 'L', 'F'}) {
			return true
		}
		// Mach-O 32/64-bit and universal binary headers.
		magic := binary.BigEndian.Uint32(content[:4])
		switch magic {
		case 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe:
			return true
		}
	}
	// Windows PE executable (DOS header + PE\0\0 signature).
	if len(content) >= 64 && content[0] == 'M' && content[1] == 'Z' {
		offset := binary.LittleEndian.Uint32(content[60:64])
		if offset <= uint32(len(content)-4) && bytes.Equal(content[offset:offset+4], []byte{'P', 'E', 0, 0}) {
			return true
		}
	}
	return false
}

func isSupportedPackagePath(relativePath string) bool {
	if relativePath == "SKILL.md" {
		return true
	}
	firstSegment, rest, hasSlash := strings.Cut(relativePath, "/")
	if !hasSlash || rest == "" {
		return false
	}
	if strings.EqualFold(firstSegment, "scripts") {
		return true
	}
	switch firstSegment {
	case "agents", "references", "assets":
		return true
	default:
		return false
	}
}

func validPackageName(value string) bool {
	return len([]rune(value)) <= 64 && packageNamePattern.MatchString(value) && !strings.Contains(value, "--") && !isWindowsReservedDeviceName(value)
}

func safeCandidateName(value string) string {
	runes := []rune(value)
	if len(runes) > 64 {
		runes = runes[:64]
	}
	if len(runes) == 0 {
		return "local-skill"
	}
	return string(runes)
}

func isPathInside(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	return err == nil && relative != "." && relative != ".." && !filepath.IsAbs(relative) && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

// matchesPackageLookupName ensures scan only advertises ready when
// packageSkill's lookup at filepath.Join(root, skillName) resolves to the same
// validated canonical directory (exact match on case-sensitive filesystems, or
// verified same-target case-only match on case-insensitive filesystems).
func matchesPackageLookupName(root, source, canonicalSource, skillName string) bool {
	base := filepath.Base(source)
	if base == skillName {
		return true
	}
	if !strings.EqualFold(base, skillName) {
		return false
	}
	lookupPath := filepath.Join(root, skillName)
	lookupInfo, err := lstatSkillPath(lookupPath)
	if err != nil {
		return false
	}
	if !lookupInfo.IsDir() && lookupInfo.Mode()&os.ModeSymlink == 0 && !isDirectoryJunction(lookupPath, lookupInfo) {
		return false
	}
	resolvedLookup, err := resolveCanonicalPath(lookupPath)
	return err == nil && filepath.Clean(resolvedLookup) == filepath.Clean(canonicalSource)
}

func containsSkillManifest(source string) bool {
	info, err := lstatSkillPath(filepath.Join(source, "SKILL.md"))
	return err == nil && (info.Mode().IsRegular() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0)
}

func readSafeManifestExcerptFromDir(dir *skillDir, currentUID int) string {
	if dir == nil {
		return ""
	}
	file, _, err := dir.openChildFile("SKILL.md", currentUID)
	if err != nil {
		return ""
	}
	defer file.Close()
	return readSafeManifestExcerptFromFile(file)
}

func readSafeManifestExcerptFromFile(file *os.File) string {
	content, err := io.ReadAll(io.LimitReader(file, maxManifestExcerptBytes))
	if err != nil {
		return ""
	}
	read := len(content)
	text := strings.ToValidUTF8(string(content[:read]), "�")
	if normalized := strings.ReplaceAll(text, "\r\n", "\n"); strings.HasPrefix(normalized, "---\n") {
		if end := strings.Index(normalized[4:], "\n---\n"); end >= 0 {
			text = normalized[:4+end+5]
		}
	}
	runes := []rune(text)
	if len(runes) > maxManifestExcerptRunes {
		runes = runes[:maxManifestExcerptRunes]
	}
	return string(runes)
}

func formatSafeManifestExcerpt(content []byte) string {
	if len(content) > maxManifestExcerptBytes {
		content = content[:maxManifestExcerptBytes]
	}
	text := strings.ToValidUTF8(string(content), "\ufffd")
	if normalized := strings.ReplaceAll(text, "\r\n", "\n"); strings.HasPrefix(normalized, "---\n") {
		if end := strings.Index(normalized[4:], "\n---\n"); end >= 0 {
			text = normalized[:4+end+5]
		}
	}
	runes := []rune(text)
	if len(runes) > maxManifestExcerptRunes {
		runes = runes[:maxManifestExcerptRunes]
	}
	return string(runes)
}

func invalidManifestContract() error {
	return &catalogError{Code: "LOCAL_SKILL_MANIFEST_INVALID", Message: "SKILL.md frontmatter does not satisfy the import contract"}
}

func uniqueMappingKeys(node *yaml.Node) bool {
	if node.Kind == yaml.MappingNode {
		seen := make(map[string]bool, len(node.Content)/2)
		for index := 0; index < len(node.Content); index += 2 {
			key, value := node.Content[index], node.Content[index+1]
			if key.Kind != yaml.ScalarNode || seen[key.Value] || !uniqueMappingKeys(value) {
				return false
			}
			seen[key.Value] = true
		}
		return true
	}
	for _, child := range node.Content {
		if !uniqueMappingKeys(child) {
			return false
		}
	}
	return true
}

func asCatalogError(err error) *catalogError {
	var typed *catalogError
	if errors.As(err, &typed) {
		return typed
	}
	return nil
}
