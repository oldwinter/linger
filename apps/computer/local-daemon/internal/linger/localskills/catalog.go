package localskills

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxCandidates        = 256
	packageDigestVersion = "teamhub.skill-package.v1\x00"
)

type Command struct {
	Type                  string    `json:"type"`
	Kind                  string    `json:"kind"`
	ProtocolVersion       string    `json:"protocol_version"`
	CommandID             string    `json:"command_id"`
	RunnerID              string    `json:"runner_id"`
	TenantID              string    `json:"tenant_id"`
	OwnerActorID          string    `json:"owner_actor_id"`
	ConnectionEpoch       uint64    `json:"connection_epoch"`
	ExpiresAt             time.Time `json:"expires_at"`
	ScanID                string    `json:"scan_id,omitempty"`
	RuntimeType           string    `json:"runtime_type,omitempty"`
	SkillName             string    `json:"skill_name,omitempty"`
	ExpectedPackageSHA256 string    `json:"expected_package_sha256,omitempty"`
}

type Candidate struct {
	NativeSource    string   `json:"native_source,omitempty"`
	NativeEnabled   *bool    `json:"native_enabled,omitempty"`
	CandidateRef    string   `json:"candidate_ref"`
	Name            string   `json:"name"`
	Description     string   `json:"description"`
	PackageSHA256   string   `json:"package_sha256"`
	FileCount       int      `json:"file_count"`
	SizeBytes       int64    `json:"size_bytes"`
	Normalizations  []string `json:"normalizations"`
	RiskFlags       []string `json:"risk_flags"`
	Importability   string   `json:"importability"`
	ErrorCode       string   `json:"error_code,omitempty"`
	ErrorDetail     string   `json:"error_detail,omitempty"`
	ManifestExcerpt string   `json:"manifest_excerpt,omitempty"`
}

type commandIdentity struct {
	ProtocolVersion string    `json:"protocol_version"`
	CommandID       string    `json:"command_id"`
	RunnerID        string    `json:"runner_id"`
	TenantID        string    `json:"tenant_id"`
	OwnerActorID    string    `json:"owner_actor_id"`
	ConnectionEpoch uint64    `json:"connection_epoch"`
	ExpiresAt       time.Time `json:"expires_at"`
}

type scannedOutcome struct {
	commandIdentity
	Type        string      `json:"type"`
	Kind        string      `json:"kind"`
	Outcome     string      `json:"outcome"`
	ScanID      string      `json:"scan_id"`
	RuntimeType string      `json:"runtime_type"`
	Items       []Candidate `json:"items"`
}

type packagedOutcome struct {
	commandIdentity
	Type             string   `json:"type"`
	Kind             string   `json:"kind"`
	Outcome          string   `json:"outcome"`
	RuntimeType      string   `json:"runtime_type"`
	SkillName        string   `json:"skill_name"`
	Description      string   `json:"description"`
	PackageSHA256    string   `json:"package_sha256"`
	FileCount        int      `json:"file_count"`
	SizeBytes        int64    `json:"size_bytes"`
	RiskFlags        []string `json:"risk_flags"`
	ArchiveZIPBase64 string   `json:"archive_zip_base64"`
}

type failedOutcome struct {
	commandIdentity
	Type      string       `json:"type"`
	Kind      string       `json:"kind"`
	Outcome   string       `json:"outcome"`
	Stage     string       `json:"stage"`
	ScanID    string       `json:"scan_id,omitempty"`
	SkillName string       `json:"skill_name,omitempty"`
	Error     outcomeError `json:"error"`
}

type outcomeError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

type Options struct {
	PluginSkillRoot func() string
	HomeDirectory   string
	CodexHome       string
	PiAgentDir      string
	CurrentUID      int
	Now             func() time.Time
}

// nativeSkill is the Runtime-independent shape of an inherited Skill. Each
// Runtime discovers its own Skill trees; the scan only needs the metadata a
// candidate carries and its deterministic selection order.
type nativeSkill struct {
	Name, Description, Path, Source string
	Enabled                         bool
	Order                           int
}

// Catalog scans the Computer user's Skill trees. A scan only reads local
// files, so a repeated command is scanned again rather than replayed.
type Catalog struct {
	pluginSkillRoot func() string
	home            string
	codexHome       string
	piAgentDir      string
	currentUID      int
	now             func() time.Time
	onManifestRead  func(string)
}

func Open(options Options) (*Catalog, error) {
	if options.HomeDirectory == "" {
		var err error
		options.HomeDirectory, err = os.UserHomeDir()
		if err != nil {
			return nil, err
		}
	}
	if options.CurrentUID < 0 {
		options.CurrentUID = os.Geteuid()
	}
	catalog := &Catalog{pluginSkillRoot: options.PluginSkillRoot, home: options.HomeDirectory, codexHome: options.CodexHome, piAgentDir: options.PiAgentDir, currentUID: options.CurrentUID, now: options.Now}
	if catalog.now == nil {
		catalog.now = func() time.Time { return time.Now().UTC() }
	}
	return catalog, nil
}

func (c *Catalog) Handle(ctx context.Context, encoded json.RawMessage) (json.RawMessage, error) {
	var command Command
	if err := json.Unmarshal(encoded, &command); err != nil {
		return nil, fmt.Errorf("decode Local Skill command: %w", err)
	}
	var outcome any
	if err := validateCommand(command, c.now()); err != nil {
		outcome = failure(command, err)
	} else {
		switch command.Kind {
		case wire.KindSkillsScan:
			value, scanErr := c.scan(ctx, command)
			if scanErr != nil {
				outcome = failure(command, scanErr)
			} else {
				outcome = value
			}
		case wire.KindSkillsPackage:
			value, packageErr := c.packageSkill(ctx, command)
			if packageErr != nil {
				outcome = failure(command, packageErr)
			} else {
				outcome = value
			}
		default:
			outcome = failure(command, &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Local Skill command kind is invalid"})
		}
	}
	return json.Marshal(outcome)
}

func (c *Catalog) skillRootsForRuntime(runtimeType string) []string {
	if runtimeType == "codex" && c.codexHome != "" {
		return []string{filepath.Join(c.home, ".agents", "skills"), filepath.Join(c.codexHome, "skills")}
	}
	return skillRoots(c.home, runtimeType, c.piAgentDir)
}

func (c *Catalog) packageSkill(_ context.Context, command Command) (packagedOutcome, error) {
	if !validPackageName(command.SkillName) {
		return packagedOutcome{}, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill name is invalid"}
	}
	if command.ExpectedPackageSHA256 != "" && !isLowerHexSHA256(command.ExpectedPackageSHA256) {
		return packagedOutcome{}, &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Expected Skill package digest is invalid"}
	}
	var (
		matchedMismatch bool
		firstErr        error
	)
	recordErr := func(err error) bool {
		if command.ExpectedPackageSHA256 == "" {
			return true
		}
		if firstErr == nil {
			firstErr = err
		}
		return false
	}
	roots := c.skillRootsForRuntime(command.RuntimeType)
	canonicalRoots := make([]string, len(roots))
	for i, root := range roots {
		if resolved, err := resolveCanonicalPath(root); err == nil {
			canonicalRoots[i] = filepath.Clean(resolved)
		}
	}
	for rootIdx, root := range roots {
		source := filepath.Join(root, command.SkillName)
		sourceInfo, sourceInfoErr := lstatSkillPath(source)
		if errors.Is(sourceInfoErr, os.ErrNotExist) {
			continue
		}
		isJunction := sourceInfoErr == nil && isDirectoryJunction(source, sourceInfo)
		if sourceInfoErr != nil || (sourceInfo.Mode()&os.ModeIrregular != 0 && !isJunction) {
			unsafeErr := &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"}
			if recordErr(unsafeErr) {
				return packagedOutcome{}, unsafeErr
			}
			continue
		}
		if !sourceInfo.IsDir() && sourceInfo.Mode()&os.ModeSymlink == 0 && !isJunction {
			continue
		}
		canonicalRoot := canonicalRoots[rootIdx]
		if canonicalRoot == "" {
			if resolved, rootErr := resolveCanonicalPath(root); rootErr == nil {
				canonicalRoot = filepath.Clean(resolved)
			}
		}
		canonicalSource, sourceErr := resolveCanonicalPath(source)
		if canonicalRoot == "" || sourceErr != nil || !isPathInside(canonicalRoot, canonicalSource) {
			if sourceErr == nil && canonicalSource != "" && isOwnedCrossRootSkillTarget(roots, canonicalRoots, rootIdx, canonicalSource, command.SkillName) {
				continue
			}
			unsafeErr := &catalogError{Code: "LOCAL_SKILL_UNSAFE_PATH", Message: "Skill source resolves outside an allowed Skill root"}
			if recordErr(unsafeErr) {
				return packagedOutcome{}, unsafeErr
			}
			continue
		}
		dir, err := openOwnedAndPrivateSkillDir(canonicalRoot, canonicalSource, c.currentUID)
		if err != nil {
			if recordErr(err) {
				return packagedOutcome{}, err
			}
			continue
		}
		inspected, inspectErr := inspectSkillDir(dir, c.currentUID)
		closeErr := dir.Close()
		if inspectErr != nil {
			if recordErr(inspectErr) {
				return packagedOutcome{}, inspectErr
			}
			continue
		}
		if closeErr != nil {
			if recordErr(closeErr) {
				return packagedOutcome{}, closeErr
			}
			continue
		}
		if inspected.Name != command.SkillName {
			mismatchErr := &catalogError{Code: "LOCAL_SKILL_NAME_MISMATCH", Message: "Local Skill name does not match its directory"}
			if recordErr(mismatchErr) {
				return packagedOutcome{}, mismatchErr
			}
			continue
		}
		// When packaging with an expected digest, continue checking remaining
		// roots for a validated same-name candidate matching that digest (P2-2).
		if command.ExpectedPackageSHA256 != "" && inspected.PackageSHA256 != command.ExpectedPackageSHA256 {
			matchedMismatch = true
			continue
		}
		archive, err := archiveInspectedSkillZIP(inspected.Name, inspected.Files)
		if err != nil {
			return packagedOutcome{}, err
		}
		if len(archive) > maxImportArchiveBytes {
			return packagedOutcome{}, &catalogError{Code: "LOCAL_SKILL_LIMIT_EXCEEDED", Message: "Local Skill archive exceeds the import size limit"}
		}
		riskFlags := make([]string, len(inspected.RiskFlags))
		copy(riskFlags, inspected.RiskFlags)
		return packagedOutcome{
			commandIdentity:  identity(command),
			Type:             wire.TypeExecuted,
			Kind:             wire.KindSkillsPackage,
			Outcome:          wire.OutcomeSucceeded,
			RuntimeType:      command.RuntimeType,
			SkillName:        inspected.Name,
			Description:      inspected.Description,
			PackageSHA256:    inspected.PackageSHA256,
			FileCount:        len(inspected.Files),
			SizeBytes:        inspected.SizeBytes,
			RiskFlags:        riskFlags,
			ArchiveZIPBase64: base64.StdEncoding.EncodeToString(archive),
		}, nil
	}
	if matchedMismatch {
		return packagedOutcome{}, &catalogError{Code: "LOCAL_SKILL_CHANGED", Message: "Local Skill changed since it was scanned; rescan and try again"}
	}
	if firstErr != nil {
		return packagedOutcome{}, firstErr
	}
	return packagedOutcome{}, &catalogError{Code: "LOCAL_SKILL_NOT_FOUND", Message: "Local Skill was not found in allowed runtime directories"}
}

// isOwnedCrossRootSkillTarget reports whether canonicalSource resolves inside a
// later owned root and matches that root's same-name Skill directory entry, so
// packageSkill can defer cross-root aliases to their owning root for full
// validation.
func isOwnedCrossRootSkillTarget(roots, canonicalRoots []string, currentIdx int, canonicalSource, skillName string) bool {
	if canonicalSource == "" || filepath.Base(canonicalSource) != skillName {
		return false
	}
	for otherIdx := currentIdx + 1; otherIdx < len(roots); otherIdx++ {
		otherRoot := canonicalRoots[otherIdx]
		if otherRoot == "" || !isPathInside(otherRoot, canonicalSource) {
			continue
		}
		otherSource := filepath.Join(roots[otherIdx], skillName)
		otherInfo, lstatErr := lstatSkillPath(otherSource)
		if lstatErr != nil {
			continue
		}
		if !otherInfo.IsDir() && otherInfo.Mode()&os.ModeSymlink == 0 && !isDirectoryJunction(otherSource, otherInfo) {
			continue
		}
		resolvedOther, err := resolveCanonicalPath(otherSource)
		if err != nil || filepath.Clean(resolvedOther) != canonicalSource {
			continue
		}
		if targetInfo, statErr := os.Stat(canonicalSource); statErr == nil && targetInfo.IsDir() {
			return true
		}
	}
	return false
}

func archiveInspectedSkillZIP(packageName string, files []SkillFile) ([]byte, error) {
	if !validPackageName(packageName) {
		return nil, &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill name is invalid"}
	}
	ordered := append([]SkillFile(nil), files...)
	sort.Slice(ordered, func(i, j int) bool {
		return bytes.Compare([]byte(ordered[i].RelativePath), []byte(ordered[j].RelativePath)) < 0
	})
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	fixedTime := time.Date(1980, time.January, 1, 0, 0, 0, 0, time.UTC)
	for _, file := range ordered {
		if err := validateRelativePath(file.RelativePath); err != nil {
			_ = writer.Close()
			return nil, err
		}
		header := &zip.FileHeader{
			Name:     packageName + "/" + file.RelativePath,
			Method:   zip.Deflate,
			Modified: fixedTime,
		}
		header.SetMode(0o644)
		entry, err := writer.CreateHeader(header)
		if err != nil {
			_ = writer.Close()
			return nil, err
		}
		if _, err := entry.Write(file.Content); err != nil {
			_ = writer.Close()
			return nil, err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

func isLowerHexSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	for index := range len(value) {
		ch := value[index]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

func classifyNativeScanError(err error, allowConfigError bool) error {
	if errors.Is(err, workspace.ErrSkillScanLimitExceeded) || errors.Is(err, workspace.ErrCodexConfigLimitExceeded) {
		return &catalogError{
			Code:    "LOCAL_SKILL_LIMIT_EXCEEDED",
			Message: "Local Skill scan exceeds safety limits",
		}
	}
	if allowConfigError && errors.Is(err, workspace.ErrCodexConfigUnreadable) {
		return &catalogError{
			Code:    "LOCAL_SKILL_CONFIG_UNREADABLE",
			Message: "Codex Skill configuration could not be read",
		}
	}
	if errors.Is(err, workspace.ErrSkillDirectoryUnreadable) {
		return &catalogError{
			Code:    "LOCAL_SKILL_DIRECTORY_UNREADABLE",
			Message: "Local Skill directory could not be read",
		}
	}
	if allowConfigError {
		return &catalogError{
			Code:    "LOCAL_SKILL_OPERATION_FAILED",
			Message: "Local Skill operation failed",
		}
	}
	return nil
}

func isHarnessRuntime(runtimeType string) bool {
	return runtimeType != "codex" && runtimeType != "claude"
}

func (c *Catalog) harnessSourceForRoot(runtimeType, root string, rootIdx, rootCount int) string {
	if rootIdx == rootCount-1 && c.home != "" &&
		filepath.Clean(root) == filepath.Clean(filepath.Join(c.home, ".agents", "skills")) {
		return "user"
	}
	return runtimeType
}

func (c *Catalog) scan(ctx context.Context, command Command) (scannedOutcome, error) {
	// Native inheritance metadata is additive, except bounded scan/config cap
	// and permission errors which must be reported explicitly with sanitized
	// messages rather than silently falling back without native_enabled=false.
	nativeByPath := map[string]nativeSkill{}
	nativeEnabledCount := 0
	var pluginRoot string
	if c.pluginSkillRoot != nil {
		pluginRoot = c.pluginSkillRoot()
	}
	harnessRuntime := isHarnessRuntime(command.RuntimeType)
	switch command.RuntimeType {
	case "codex":
		source := c.codexHome
		if source == "" {
			source = filepath.Join(c.home, ".codex")
		}
		native, nativeErr := workspace.DiscoverCodexSkills(source, c.home, pluginRoot)
		if nativeErr != nil {
			return scannedOutcome{}, classifyNativeScanError(nativeErr, true)
		}
		for idx, skill := range native {
			nativeByPath[filepath.Dir(skill.Path)] = nativeSkill{
				Name: skill.Name, Description: skill.Description,
				Path: skill.Path, Source: skill.Source, Enabled: skill.Enabled,
				Order: idx,
			}
			if skill.Enabled {
				nativeEnabledCount++
			}
		}
	case "claude":
		native, nativeErr := workspace.DiscoverClaudeSkills(filepath.Join(c.home, ".claude"), pluginRoot)
		if nativeErr != nil {
			if classified := classifyNativeScanError(nativeErr, false); classified != nil {
				return scannedOutcome{}, classified
			}
		} else {
			for idx, skill := range native {
				nativeByPath[filepath.Dir(skill.Path)] = nativeSkill{
					Name: skill.Name, Description: skill.Description,
					Path: skill.Path, Source: skill.Source, Enabled: skill.Enabled,
					Order: idx,
				}
				if skill.Enabled {
					nativeEnabledCount++
				}
			}
		}
	default:
		// External harness runtimes share the exact roots scanned below.
		// Derive native metadata only after nested directory/file tree safety
		// passes inside inspectCandidateWithHook so unsafe nested trees never
		// trigger SKILL.md opens or reads.
	}

	type prioritizedCandidate struct {
		candidate Candidate
		order     int
		path      string
	}
	var (
		selectedEnabled  []prioritizedCandidate
		otherReady       []prioritizedCandidate
		nativeDisabled   []prioritizedCandidate
		otherUnsupported []prioritizedCandidate
	)

	roots := c.skillRootsForRuntime(command.RuntimeType)
	canonicalRoots := make([]string, len(roots))
	for i, root := range roots {
		if resolved, err := resolveCanonicalPath(root); err == nil {
			canonicalRoots[i] = filepath.Clean(resolved)
		}
	}
	seenReadyDirs := map[string]bool{}
	firstHarnessSource := map[string]string{}
	type deferredUnsupportedEntry struct {
		item            Candidate
		source          string
		manifestTrusted bool
		manifestBytes   []byte
		harnessSource   string
	}
	deferredUnsupported := map[string]deferredUnsupportedEntry{}
	var deferredUnsupportedOrder []string
	scannedEntries := 0
	// When native discovery already selected 256 enabled Skills, all 256
	// output slots are reserved for them so disabled or invalid leading
	// entries never crowd out projected Skills.
	slotsFullByNativeEnabled := nativeEnabledCount >= maxCandidates

	for rootIdx, root := range roots {
		rootCap := maxLocalSkillScanEntries - scannedEntries
		if command.RuntimeType == "codex" {
			// Apply the 4096 cap per Codex root while keeping total scanned entries bounded.
			rootCap = min(maxLocalSkillScanEntries, workspace.MaxCodexSkillTotalScanEntries-scannedEntries)
		}
		var directories []string
		count, exceeded, err := 0, false, error(nil)
		if f, openErr := workspace.OpenSkillDirectoryNonBlocking(root); openErr == nil {
			_ = f.Close()
			directories, count, exceeded, err = immediateDirectoriesBounded(root, rootCap)
		} else if !errors.Is(openErr, os.ErrNotExist) && !os.IsNotExist(openErr) {
			err = openErr
		}
		if err != nil {
			return scannedOutcome{}, &catalogError{
				Code:    "LOCAL_SKILL_DIRECTORY_UNREADABLE",
				Message: "Local Skill directory could not be read",
			}
		}
		if exceeded {
			return scannedOutcome{}, &catalogError{
				Code:    "LOCAL_SKILL_LIMIT_EXCEEDED",
				Message: fmt.Sprintf("Local Skill directory scan exceeds %d entries", maxLocalSkillScanEntries),
			}
		}
		scannedEntries += count
		rootSource := c.harnessSourceForRoot(command.RuntimeType, root, rootIdx, len(roots))
		for _, source := range directories {
			inCurrentRoot := false
			nativePath, evalErr := resolveCanonicalPath(source)
			if harnessRuntime && isPermissionError(evalErr) {
				return scannedOutcome{}, &catalogError{
					Code:    "LOCAL_SKILL_DIRECTORY_UNREADABLE",
					Message: "Local Skill directory could not be read",
				}
			}
			if evalErr == nil && nativePath != "" {
				nativePath = filepath.Clean(nativePath)
				if seenReadyDirs[nativePath] {
					continue
				}
				// Defer cross-root aliases (e.g., ~/.agents/skills/alias ->
				// ~/.codex/skills/report) to their owning root so an alias
				// never preempts the real validated candidate with unsupported
				// status and a zero digest.
				inCurrentRoot = canonicalRoots[rootIdx] != "" && isPathInside(canonicalRoots[rootIdx], nativePath)
				if !inCurrentRoot {
					ownedByOtherRoot := false
					for otherIdx, otherRoot := range canonicalRoots {
						if otherIdx != rootIdx && otherRoot != "" && isPathInside(otherRoot, nativePath) {
							ownedByOtherRoot = true
							break
						}
					}
					if ownedByOtherRoot {
						if harnessRuntime && !isUnsafeSkillPathSegment(filepath.Base(source)) {
							if _, exists := firstHarnessSource[nativePath]; !exists {
								firstHarnessSource[nativePath] = rootSource
							}
						}
						continue
					}
				}
			}
			native, hasNative := nativeByPath[nativePath]
			if slotsFullByNativeEnabled && (!hasNative || !native.Enabled) {
				continue
			}
			inspected := inspectCandidateWithHook(root, source, c.currentUID, c.onManifestRead)
			if harnessRuntime && inspected.permErr != nil {
				return scannedOutcome{}, &catalogError{
					Code:    "LOCAL_SKILL_DIRECTORY_UNREADABLE",
					Message: "Local Skill directory could not be read",
				}
			}
			item, manifestTrusted := inspected.candidate, inspected.manifestTrusted
			if item == nil {
				continue
			}
			effectiveHarnessSource := rootSource
			if harnessRuntime && nativePath != "" {
				if priorSource, ok := firstHarnessSource[nativePath]; ok {
					effectiveHarnessSource = priorSource
				}
			}
			if item.Importability == "ready" {
				if nativePath != "" {
					seenReadyDirs[nativePath] = true
					delete(deferredUnsupported, nativePath)
				}
				if harnessRuntime && len(inspected.manifestBytes) <= maxHarnessNativeManifestBytes {
					item.NativeSource = effectiveHarnessSource
					enabled := true
					item.NativeEnabled = &enabled
					selectedEnabled = append(selectedEnabled, prioritizedCandidate{candidate: *item, path: nativePath})
					continue
				}
				if hasNative {
					if command.RuntimeType == "codex" {
						item.Description = strings.Join(strings.Fields(item.Description), " ")
					}
					item.NativeSource = native.Source
					enabled := native.Enabled
					item.NativeEnabled = &enabled
					delete(nativeByPath, nativePath)
					entry := prioritizedCandidate{candidate: *item, order: native.Order, path: nativePath}
					if native.Enabled {
						selectedEnabled = append(selectedEnabled, entry)
					} else {
						nativeDisabled = append(nativeDisabled, entry)
					}
					continue
				}
				otherReady = append(otherReady, prioritizedCandidate{candidate: *item, path: source})
				continue
			}
			// Defer unsupported candidates within the current root keyed by
			// canonical path so a later canonical-name entry can replace an
			// alias as ready. Escaping entries (outside all allowed roots) are
			// emitted directly so distinct unsafe entries pointing to the same
			// outside target are never silently collapsed.
			if nativePath != "" && inCurrentRoot {
				entry := deferredUnsupportedEntry{
					item: *item, source: source, manifestTrusted: manifestTrusted,
					manifestBytes: inspected.manifestBytes, harnessSource: effectiveHarnessSource,
				}
				if prior, exists := deferredUnsupported[nativePath]; !exists {
					deferredUnsupportedOrder = append(deferredUnsupportedOrder, nativePath)
					deferredUnsupported[nativePath] = entry
				} else if filepath.Base(prior.source) != filepath.Base(nativePath) && filepath.Base(source) == filepath.Base(nativePath) {
					deferredUnsupported[nativePath] = entry
				}
				continue
			}
			otherUnsupported = append(otherUnsupported, prioritizedCandidate{candidate: *item, path: source})
		}
	}

	for _, nativePath := range deferredUnsupportedOrder {
		deferred, ok := deferredUnsupported[nativePath]
		if !ok {
			continue
		}
		item := deferred.item
		if harnessRuntime {
			if deferred.manifestTrusted && !isUnsafeCandidateErrorCode(item.ErrorCode) &&
				!strings.HasPrefix(filepath.Base(deferred.source), ".") && !workspace.IsUnsafeWindowsPathSegment(filepath.Base(deferred.source)) &&
				!strings.HasPrefix(filepath.Base(nativePath), ".") && !workspace.IsUnsafeWindowsPathSegment(filepath.Base(nativePath)) {
				if name, description, ok := parseHarnessSkillFrontmatter(deferred.manifestBytes); ok {
					item.Name = name
					item.Description = description
					item.NativeSource = deferred.harnessSource
					enabled := true
					item.NativeEnabled = &enabled
					selectedEnabled = append(selectedEnabled, prioritizedCandidate{candidate: item, path: nativePath})
					continue
				}
			}
			if !deferred.manifestTrusted || isUnsafeCandidateErrorCode(item.ErrorCode) {
				item.Description = unsafeCandidateDescription
				item.ManifestExcerpt = ""
			}
			otherUnsupported = append(otherUnsupported, prioritizedCandidate{candidate: item, path: deferred.source})
			continue
		}
		if native, hasNative := nativeByPath[nativePath]; hasNative {
			delete(nativeByPath, nativePath)
			if deferred.manifestTrusted && !isUnsafeCandidateErrorCode(item.ErrorCode) {
				item.Name = native.Name
				item.Description = native.Description
				item.NativeSource = native.Source
				enabled := native.Enabled
				item.NativeEnabled = &enabled
				entry := prioritizedCandidate{candidate: item, order: native.Order, path: nativePath}
				if native.Enabled {
					selectedEnabled = append(selectedEnabled, entry)
				} else {
					nativeDisabled = append(nativeDisabled, entry)
				}
				continue
			}
			// Never leak untrusted frontmatter Name/Description or excerpt from
			// a security-rejected Skill; keep the static wire-valid placeholder.
			item.Description = unsafeCandidateDescription
			item.ManifestExcerpt = ""
		}
		otherUnsupported = append(otherUnsupported, prioritizedCandidate{candidate: item, path: deferred.source})
	}

	remainingNative := make([]nativeSkill, 0, len(nativeByPath))
	for _, native := range nativeByPath {
		remainingNative = append(remainingNative, native)
	}
	sort.Slice(remainingNative, func(i, j int) bool {
		if remainingNative[i].Enabled != remainingNative[j].Enabled {
			return remainingNative[i].Enabled
		}
		if remainingNative[i].Order != remainingNative[j].Order {
			return remainingNative[i].Order < remainingNative[j].Order
		}
		if remainingNative[i].Name != remainingNative[j].Name {
			return remainingNative[i].Name < remainingNative[j].Name
		}
		if remainingNative[i].Source != remainingNative[j].Source {
			return remainingNative[i].Source < remainingNative[j].Source
		}
		return remainingNative[i].Path < remainingNative[j].Path
	})
	for _, native := range remainingNative {
		if slotsFullByNativeEnabled && !native.Enabled {
			continue
		}
		ref, err := newCandidateRef()
		if err != nil {
			return scannedOutcome{}, err
		}
		enabled := native.Enabled
		candidate := Candidate{
			CandidateRef: ref, Name: native.Name, Description: native.Description,
			PackageSHA256: strings.Repeat("0", 64), FileCount: 1, SizeBytes: 1,
			Normalizations: []string{}, RiskFlags: []string{},
			Importability: "unsupported", ErrorCode: "LOCAL_SKILL_NATIVE_ONLY",
			ErrorDetail:  "Inherited directly from this Computer; no package import is required",
			NativeSource: native.Source, NativeEnabled: &enabled,
		}
		// Plugin-cache and Codex `.system` Skills are inherited in place, so the
		// package contract must not decide whether the Runtime reports them. When
		// the tree does satisfy it the digest, size and risk flags are the real
		// ones; when it does not -- a top-level LICENSE.txt is enough -- the Skill
		// is still inherited and still listed. Security/permission/link failures
		// on the Skill directory or SKILL.md must never leak untrusted frontmatter.
		skillDirPath := filepath.Dir(native.Path)
		var unsafeRelativeErr *catalogError
		for _, root := range canonicalRoots {
			if root != "" && isPathInside(root, skillDirPath) {
				if rel, relErr := filepath.Rel(root, skillDirPath); relErr == nil && hasUnsafeSkillPathInRelPath(rel) {
					unsafeRelativeErr = &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill contains an unsafe path"}
					break
				}
			}
		}
		var (
			inspected  *InspectedSkill
			inspectErr error
		)
		if unsafeRelativeErr != nil {
			inspectErr = unsafeRelativeErr
		} else {
			inspected, inspectErr = inspectSkill(skillDirPath, c.currentUID)
		}
		if inspectErr == nil {
			candidate.PackageSHA256 = inspected.PackageSHA256
			candidate.FileCount = len(inspected.Files)
			candidate.SizeBytes = inspected.SizeBytes
			candidate.Normalizations = append([]string{}, inspected.Normalizations...)
			candidate.RiskFlags = append([]string{}, inspected.RiskFlags...)
		} else {
			var unsafeErr *catalogError
			if typed := asCatalogError(inspectErr); typed != nil && isUnsafeCandidateErrorCode(typed.Code) {
				unsafeErr = typed
			} else if manifestFile, _, manifestErr := openSkillFile(native.Path, c.currentUID); manifestErr != nil {
				if typed := asCatalogError(manifestErr); typed != nil {
					unsafeErr = typed
				} else {
					unsafeErr = &catalogError{Code: "LOCAL_SKILL_PERMISSIONS_UNSAFE", Message: "Local Skill ownership or permissions are unsafe"}
				}
			} else {
				_ = manifestFile.Close()
			}
			if unsafeErr != nil {
				candidate.Name = safeCandidateName(filepath.Base(skillDirPath))
				candidate.Description = unsafeCandidateDescription
				candidate.ErrorCode = unsafeErr.Code
				candidate.ErrorDetail = unsafeErr.Message
				candidate.ManifestExcerpt = ""
				candidate.NativeSource = ""
				candidate.NativeEnabled = nil
				otherUnsupported = append(otherUnsupported, prioritizedCandidate{candidate: candidate, path: native.Path})
				continue
			}
		}
		entry := prioritizedCandidate{candidate: candidate, order: native.Order, path: native.Path}
		if native.Enabled {
			selectedEnabled = append(selectedEnabled, entry)
		} else {
			nativeDisabled = append(nativeDisabled, entry)
		}
	}

	sort.Slice(selectedEnabled, func(i, j int) bool {
		if selectedEnabled[i].order != selectedEnabled[j].order {
			return selectedEnabled[i].order < selectedEnabled[j].order
		}
		if selectedEnabled[i].candidate.Name != selectedEnabled[j].candidate.Name {
			return selectedEnabled[i].candidate.Name < selectedEnabled[j].candidate.Name
		}
		return selectedEnabled[i].path < selectedEnabled[j].path
	})
	sortByCandidateName := func(list []prioritizedCandidate) {
		sort.Slice(list, func(i, j int) bool {
			if list[i].candidate.Name != list[j].candidate.Name {
				return list[i].candidate.Name < list[j].candidate.Name
			}
			if list[i].candidate.NativeSource != list[j].candidate.NativeSource {
				return list[i].candidate.NativeSource < list[j].candidate.NativeSource
			}
			return list[i].path < list[j].path
		})
	}
	sortByCandidateName(otherReady)
	sortByCandidateName(nativeDisabled)
	sortByCandidateName(otherUnsupported)

	items := make([]Candidate, 0, maxCandidates)
	appendUpToCap := func(list []prioritizedCandidate) {
		for _, entry := range list {
			if len(items) >= maxCandidates {
				return
			}
			items = append(items, entry.candidate)
		}
	}
	appendUpToCap(selectedEnabled)
	appendUpToCap(otherReady)
	appendUpToCap(nativeDisabled)
	appendUpToCap(otherUnsupported)

	sort.Slice(items, func(i, j int) bool {
		if items[i].Name != items[j].Name {
			return items[i].Name < items[j].Name
		}
		return items[i].NativeSource < items[j].NativeSource
	})
	return scannedOutcome{
		commandIdentity: identity(command), Type: wire.TypeExecuted, Kind: wire.KindSkillsScan,
		Outcome: wire.OutcomeSucceeded, ScanID: command.ScanID,
		RuntimeType: command.RuntimeType, Items: items,
	}, nil
}

func canonicalPackageDigest(files []SkillFile) string {
	hash := sha256.New()
	_, _ = hash.Write([]byte(packageDigestVersion))
	for _, file := range files {
		pathBytes := []byte(file.RelativePath)
		_ = binary.Write(hash, binary.BigEndian, uint64(len(pathBytes)))
		_, _ = hash.Write(pathBytes)
		_ = binary.Write(hash, binary.BigEndian, uint64(len(file.Content)))
		decoded, _ := hex.DecodeString(file.SHA256)
		_, _ = hash.Write(decoded)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func newCandidateRef() (string, error) {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	value[6] = value[6]&0x0f | 0x40
	value[8] = value[8]&0x3f | 0x80
	encoded := hex.EncodeToString(value[:])
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:], nil
}

func validateCommand(command Command, now time.Time) error {
	if command.Type != wire.TypeExecute || (command.Kind != wire.KindSkillsScan && command.Kind != wire.KindSkillsPackage) {
		return &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Local Skill command type is invalid"}
	}
	if command.ProtocolVersion == "" || command.CommandID == "" || command.RunnerID == "" || command.TenantID == "" ||
		command.OwnerActorID == "" || command.ConnectionEpoch < 1 || !command.ExpiresAt.After(now) {
		return &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Local Skill command identity is invalid"}
	}
	if !isSupportedLocalSkillRuntime(command.RuntimeType) {
		return &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Local Skill Runtime type is invalid"}
	}
	if command.Kind == wire.KindSkillsScan && command.ScanID == "" {
		return &catalogError{Code: "LOCAL_SKILL_COMMAND_INVALID", Message: "Local Skill scan command identity is invalid"}
	}
	if command.Kind == wire.KindSkillsPackage && !validPackageName(command.SkillName) {
		return &catalogError{Code: "LOCAL_SKILL_PATH_UNSAFE", Message: "Local Skill name is invalid"}
	}
	return nil
}

func isSupportedLocalSkillRuntime(runtimeType string) bool {
	switch runtimeType {
	case "codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh":
		return true
	default:
		return false
	}
}

func identity(command Command) commandIdentity {
	return commandIdentity{
		ProtocolVersion: command.ProtocolVersion, CommandID: command.CommandID,
		RunnerID: command.RunnerID, TenantID: command.TenantID, OwnerActorID: command.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch, ExpiresAt: command.ExpiresAt,
	}
}

type catalogError struct {
	Code, Message string
	Retryable     bool
}

func (e *catalogError) Error() string { return e.Message }

func failure(command Command, err error) failedOutcome {
	failure := &catalogError{Code: "LOCAL_SKILL_OPERATION_FAILED", Message: "Local Skill operation failed"}
	var typed *catalogError
	if errors.As(err, &typed) {
		failure = typed
	}
	kind := wire.KindSkillsScan
	stage := "scan"
	scanID := command.ScanID
	skillName := ""
	if command.Kind == wire.KindSkillsPackage {
		kind = wire.KindSkillsPackage
		stage = "package"
		scanID = ""
		if len(command.SkillName) <= 64 {
			skillName = command.SkillName
		}
	}
	return failedOutcome{
		commandIdentity: identity(command), Type: wire.TypeExecuted, Kind: kind,
		Outcome: wire.OutcomeFailed, Stage: stage, ScanID: scanID, SkillName: skillName,
		Error: outcomeError{Code: failure.Code, Message: failure.Message, Retryable: failure.Retryable},
	}
}
