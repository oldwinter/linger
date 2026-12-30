package localskills

import (
	"io"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type deferredCrossRootHarnessEntry struct {
	source        string
	owningRoot    string
	canonicalPath string
	harnessSource string
}

type harnessNativeTracker struct {
	enabled         bool
	firstSource     map[string]string
	crossRootByPath map[string]deferredCrossRootHarnessEntry
	crossRootOrder  []string
}

func newHarnessNativeTracker(enabled bool) *harnessNativeTracker {
	if !enabled {
		return &harnessNativeTracker{}
	}
	return &harnessNativeTracker{
		enabled:         true,
		firstSource:     map[string]string{},
		crossRootByPath: map[string]deferredCrossRootHarnessEntry{},
	}
}

func isHarnessRuntime(runtimeType string) bool {
	return runtimeType != "codex" && runtimeType != "claude"
}

func isSafeHarnessDiscoverySegment(segment string) bool {
	return !strings.HasPrefix(segment, ".") && !workspace.IsUnsafeWindowsPathSegment(segment)
}

func (c *Catalog) harnessSourceForRoot(runtimeType, root string, rootIdx, rootCount int) string {
	if rootIdx == rootCount-1 && c.home != "" &&
		filepath.Clean(root) == filepath.Clean(filepath.Join(c.home, ".agents", "skills")) {
		return "user"
	}
	return runtimeType
}

// isDirectVisibleChild reports whether canonicalTarget sits directly beneath
// canonicalRoot as a non-hidden immediate child that the owning root's
// bounded directory scan will visit on its own.
func isDirectVisibleChild(canonicalRoot, canonicalTarget string) bool {
	rel, err := filepath.Rel(canonicalRoot, canonicalTarget)
	if err != nil || rel == "" || rel == "." || rel == ".." {
		return false
	}
	return !strings.Contains(rel, string(filepath.Separator)) && !strings.HasPrefix(rel, ".")
}

func (t *harnessNativeTracker) recordCrossRoot(source, owningRoot, nativePath, rootSource string) {
	if !t.enabled || !isSafeHarnessDiscoverySegment(filepath.Base(source)) {
		return
	}
	if _, exists := t.firstSource[nativePath]; !exists {
		t.firstSource[nativePath] = rootSource
	}
	if isDirectVisibleChild(owningRoot, nativePath) {
		return
	}
	if _, queued := t.crossRootByPath[nativePath]; !queued {
		t.crossRootOrder = append(t.crossRootOrder, nativePath)
		t.crossRootByPath[nativePath] = deferredCrossRootHarnessEntry{
			source:        source,
			owningRoot:    owningRoot,
			canonicalPath: nativePath,
			harnessSource: t.firstSource[nativePath],
		}
	}
}

func (t *harnessNativeTracker) effectiveSource(nativePath, fallback string) string {
	if t.enabled && nativePath != "" {
		if prior, ok := t.firstSource[nativePath]; ok {
			return prior
		}
	}
	return fallback
}

func (t *harnessNativeTracker) applyReady(item *Candidate, source, nativePath, harnessSource string, manifestBytes []byte) bool {
	if !t.enabled ||
		!isSafeHarnessDiscoverySegment(filepath.Base(source)) ||
		!isSafeHarnessDiscoverySegment(filepath.Base(nativePath)) {
		return false
	}
	if _, _, ok := workspace.ParseHarnessSkillManifest(manifestBytes); !ok {
		return false
	}
	item.NativeSource = harnessSource
	enabled := true
	item.NativeEnabled = &enabled
	return true
}

func (t *harnessNativeTracker) applyDeferredUnsupported(item *Candidate, source, nativePath, harnessSource string, manifestTrusted bool, manifestBytes []byte) bool {
	if manifestTrusted && !isUnsafeCandidateErrorCode(item.ErrorCode) &&
		isSafeHarnessDiscoverySegment(filepath.Base(source)) &&
		isSafeHarnessDiscoverySegment(filepath.Base(nativePath)) {
		if name, description, ok := workspace.ParseHarnessSkillManifest(manifestBytes); ok {
			item.Name = name
			item.Description = description
			item.NativeSource = harnessSource
			enabled := true
			item.NativeEnabled = &enabled
			return true
		}
	}
	if !manifestTrusted || isUnsafeCandidateErrorCode(item.ErrorCode) {
		item.Description = unsafeCandidateDescription
		item.ManifestExcerpt = ""
	}
	return false
}

// inspectCrossRootHarnessEntry validates a cross-root symlinked harness Skill
// target (such as ~/.cursor/skills/architect -> ~/.agents/skills/vendor/architect)
// without pre-reading unrelated sibling directories. Nested tree safety runs
// before SKILL.md is ever opened, matching Catalog.scan zero-read guarantees.
func (c *Catalog) inspectCrossRootHarnessEntry(entry deferredCrossRootHarnessEntry) (Candidate, bool, bool, error) {
	if !isSafeHarnessDiscoverySegment(filepath.Base(entry.source)) ||
		!isSafeHarnessDiscoverySegment(filepath.Base(entry.canonicalPath)) {
		return Candidate{}, false, false, nil
	}
	rel, relErr := filepath.Rel(entry.owningRoot, entry.canonicalPath)
	if relErr != nil {
		return Candidate{}, false, false, nil
	}
	var (
		dir           *skillDir
		dirErr        error
		inspected     *InspectedSkill
		manifestBytes []byte
		inspectErr    error
	)
	if hasUnsafeSkillPathInRelPath(rel) {
		dirErr = &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
	} else {
		dir, dirErr = openOwnedAndPrivateSkillDir(entry.owningRoot, entry.canonicalPath, c.currentUID)
		if dirErr == nil {
			defer dir.Close()
			hasManifest, manifestLookupErr := dir.hasRegularOrLinkEntry("SKILL.md")
			if manifestLookupErr != nil {
				if isPermissionError(manifestLookupErr) {
					return Candidate{}, false, false, manifestLookupErr
				}
				return Candidate{}, false, false, nil
			}
			if !hasManifest {
				return Candidate{}, false, false, nil
			}
			inspected, manifestBytes, inspectErr = inspectSkillDirWithHook(dir, c.currentUID, c.onManifestRead)
		}
	}
	if isPermissionError(dirErr) {
		return Candidate{}, false, false, dirErr
	}
	if isPermissionError(inspectErr) {
		return Candidate{}, false, false, inspectErr
	}

	var unsafeErr *catalogError
	if dirErr != nil {
		if typed := asCatalogError(dirErr); typed != nil && isUnsafeCandidateErrorCode(typed.Code) {
			unsafeErr = typed
		}
	} else if inspectErr != nil {
		if typed := asCatalogError(inspectErr); typed != nil && isUnsafeCandidateErrorCode(typed.Code) {
			unsafeErr = typed
		} else if asCatalogError(inspectErr) == nil {
			return Candidate{}, false, false, nil
		}
	}

	if unsafeErr != nil {
		var (
			hasManifest bool
			lookupErr   error
		)
		if dir != nil {
			hasManifest, lookupErr = dir.hasRegularOrLinkEntry("SKILL.md")
		} else {
			hasManifest, lookupErr = containsSkillManifest(entry.canonicalPath)
		}
		if isPermissionError(lookupErr) {
			return Candidate{}, false, false, lookupErr
		}
		if !hasManifest {
			return Candidate{}, false, false, nil
		}
		ref, err := newCandidateRef()
		if err != nil {
			return Candidate{}, false, false, err
		}
		return Candidate{
			CandidateRef: ref, Name: safeCandidateName(filepath.Base(entry.canonicalPath)),
			Description:   unsafeCandidateDescription,
			PackageSHA256: strings.Repeat("0", 64), FileCount: 1, SizeBytes: 1,
			Normalizations: []string{}, RiskFlags: []string{}, Importability: "unsupported",
			ErrorCode: unsafeErr.Code, ErrorDetail: unsafeErr.Message,
		}, true, false, nil
	}
	if dir == nil {
		return Candidate{}, false, false, nil
	}
	if manifestBytes == nil {
		hasManifest, lookupErr := dir.hasRegularOrLinkEntry("SKILL.md")
		if isPermissionError(lookupErr) {
			return Candidate{}, false, false, lookupErr
		}
		if lookupErr != nil || !hasManifest {
			return Candidate{}, false, false, nil
		}
		if c.onManifestRead != nil {
			c.onManifestRead(dir.path)
		}
		manifestFile, _, manifestErr := dir.openChildFile("SKILL.md", c.currentUID)
		if isPermissionError(manifestErr) {
			return Candidate{}, false, false, manifestErr
		}
		if manifestErr != nil {
			if typed := asCatalogError(manifestErr); typed != nil && isUnsafeCandidateErrorCode(typed.Code) {
				ref, err := newCandidateRef()
				if err != nil {
					return Candidate{}, false, false, err
				}
				return Candidate{
					CandidateRef: ref, Name: safeCandidateName(filepath.Base(entry.canonicalPath)),
					Description:   unsafeCandidateDescription,
					PackageSHA256: strings.Repeat("0", 64), FileCount: 1, SizeBytes: 1,
					Normalizations: []string{}, RiskFlags: []string{}, Importability: "unsupported",
					ErrorCode: typed.Code, ErrorDetail: typed.Message,
				}, true, false, nil
			}
			return Candidate{}, false, false, nil
		}
		raw, readErr := io.ReadAll(io.LimitReader(manifestFile, maxHarnessNativeManifestBytes+1))
		_ = manifestFile.Close()
		if readErr != nil {
			return Candidate{}, false, false, nil
		}
		manifestBytes = raw
	}

	name, description, ok := workspace.ParseHarnessSkillManifest(manifestBytes)
	if !ok {
		return Candidate{}, false, false, nil
	}
	ref, err := newCandidateRef()
	if err != nil {
		return Candidate{}, false, false, err
	}
	enabled := true
	candidate := Candidate{
		CandidateRef: ref, Name: name, Description: description,
		PackageSHA256: strings.Repeat("0", 64), FileCount: 1, SizeBytes: 1,
		Normalizations: []string{}, RiskFlags: []string{},
		Importability: "unsupported", ErrorCode: "LOCAL_SKILL_NATIVE_ONLY",
		ErrorDetail:  "Inherited directly from this Computer; no package import is required",
		NativeSource: entry.harnessSource, NativeEnabled: &enabled,
	}
	if inspectErr == nil && inspected != nil {
		candidate.PackageSHA256 = inspected.PackageSHA256
		candidate.FileCount = len(inspected.Files)
		candidate.SizeBytes = inspected.SizeBytes
		candidate.Normalizations = append([]string{}, inspected.Normalizations...)
		candidate.RiskFlags = append([]string{}, inspected.RiskFlags...)
	}
	return candidate, true, true, nil
}
