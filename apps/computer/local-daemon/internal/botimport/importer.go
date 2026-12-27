package botimport

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// SourceKind identifies a supported external Bot framework directory layout.
type SourceKind string

const (
	// SourceOpenClaw discovers ~/.openclaw, ~/.clawdbot, and ~/.moltbot layouts.
	SourceOpenClaw SourceKind = "openclaw"
	// SourceHermes discovers ~/.hermes and ~/.hermes/profiles/* layouts.
	SourceHermes SourceKind = "hermes"
	// SourceOrca discovers ~/.orca/bots/* layouts.
	SourceOrca SourceKind = "orca"
)

const (
	maxCandidatesPerRun     = 100
	maxFilesPerBot          = 64
	maxBytesPerBot          = 1024 * 1024
	maxTotalPreviewBytes    = 16 * 1024 * 1024
	maxVisitedEntriesPerBot = 2000
	maxWarningsPerBot       = 64
	maxSkippedPerBot        = 128
	maxMergedMemoryBytes    = 256 * 1024
	maxSnippetRunes         = 240
)

var (
	// ErrInvalidSource reports an unsupported source filter.
	ErrInvalidSource = errors.New("unsupported bot import source")
	// ErrConfirmationRequired reports an ApplyImport call without explicit Confirm=true.
	ErrConfirmationRequired = errors.New("explicit user confirmation is required before applying bot import")
	// ErrCandidateNotFound reports that the requested candidate ID was not discovered.
	ErrCandidateNotFound = errors.New("import candidate was not found")
)

// PreviewOptions configures read-only discovery and redacted preview generation.
type PreviewOptions struct {
	// HomeDir is the base directory scanned for .openclaw/.hermes/.orca roots.
	// Callers must set HomeDir explicitly; tests always pass t.TempDir().
	HomeDir string
	// Sources narrows discovery to a subset of frameworks. Empty scans all three.
	Sources []SourceKind
}

// ScannedRoot records one framework root checked during discovery.
type ScannedRoot struct {
	Source SourceKind `json:"source"`
	Path   string     `json:"path"`
	Found  bool       `json:"found"`
}

// ImportedFilePreview describes one non-sensitive file inspected for a Bot.
type ImportedFilePreview struct {
	RelativePath   string   `json:"relative_path"`
	Kind           string   `json:"kind"`
	CharCount      int      `json:"char_count"`
	RedactionCount int      `json:"redaction_count"`
	RedactionKinds []string `json:"redaction_kinds"`
	PreviewSnippet string   `json:"preview_snippet"`
	Content        string   `json:"-"`
}

// ImportCandidate holds the redacted preview and compiled Linger payload of
// one discovered external Bot.
type ImportCandidate struct {
	ID                    string                `json:"id"`
	Source                SourceKind            `json:"source"`
	Name                  string                `json:"name"`
	Description           string                `json:"description"`
	RootPath              string                `json:"root_path"`
	Files                 []ImportedFilePreview `json:"files"`
	TotalChars            int                   `json:"total_chars"`
	TotalRedactions       int                   `json:"total_redactions"`
	SkippedSensitiveFiles []string              `json:"skipped_sensitive_files"`
	Warnings              []string              `json:"warnings"`
	CompiledInstructions  string                `json:"compiled_instructions"`
	MemorySeed            string                `json:"memory_seed"`
}

// ImportPreview is the read-only summary shown to the user prior to explicit
// confirmation.
type ImportPreview struct {
	ScannedRoots []ScannedRoot     `json:"scanned_roots"`
	Candidates   []ImportCandidate `json:"candidates"`
	Warnings     []string          `json:"warnings"`
}

// ExistingAgentState optionally describes a target Linger Agent so ApplyImport
// can compute an incremental merge without overwriting local edits.
type ExistingAgentState struct {
	ActorID      string `json:"actor_id"`
	Name         string `json:"name"`
	Description  string `json:"description"`
	Instructions string `json:"instructions"`
	Memory       string `json:"memory"`
}

// ImportPlan classifies what will be newly imported, changed, kept as-is, or
// preserved locally during an import or incremental update.
type ImportPlan struct {
	Action  string   `json:"action"`
	Comes   []string `json:"comes"`
	Changed []string `json:"changed"`
	Already []string `json:"already"`
	Stays   []string `json:"stays"`
}

// ApplyOptions configures phase-2 confirmed import preparation.
type ApplyOptions struct {
	Preview     ImportPreview
	CandidateID string
	Confirm     bool
	Existing    *ExistingAgentState
}

// ApplyResult is the sanitized, ready-to-deploy Linger Agent create/update
// payload produced after explicit confirmation.
type ApplyResult struct {
	CandidateID     string     `json:"candidate_id"`
	Source          SourceKind `json:"source"`
	Action          string     `json:"action"`
	TargetActorID   string     `json:"target_actor_id,omitempty"`
	Name            string     `json:"name"`
	Description     string     `json:"description"`
	Instructions    string     `json:"instructions"`
	Memory          string     `json:"memory"`
	TotalRedactions int        `json:"total_redactions"`
	Plan            ImportPlan `json:"plan"`
	Warnings        []string   `json:"warnings"`
}

// ParseSourceFilter parses a CLI/API source selector ("all", "openclaw",
// "hermes", or "orca").
func ParseSourceFilter(raw string) ([]SourceKind, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "all":
		return []SourceKind{SourceOpenClaw, SourceHermes, SourceOrca}, nil
	case string(SourceOpenClaw):
		return []SourceKind{SourceOpenClaw}, nil
	case string(SourceHermes):
		return []SourceKind{SourceHermes}, nil
	case string(SourceOrca):
		return []SourceKind{SourceOrca}, nil
	default:
		return nil, fmt.Errorf("%w: %q", ErrInvalidSource, raw)
	}
}

// DiscoverAndPreview scans configured framework roots inside opts.HomeDir,
// enforces fail-closed sensitive file and symlink restrictions, redacts any
// detected secrets, and returns a read-only ImportPreview.
func DiscoverAndPreview(opts PreviewOptions) (ImportPreview, error) {
	realHome, err := validateHomeDirectory(opts.HomeDir)
	if err != nil {
		return ImportPreview{}, err
	}
	homeDir := strings.TrimSpace(opts.HomeDir)
	sources := opts.Sources
	if len(sources) == 0 {
		sources = []SourceKind{SourceOpenClaw, SourceHermes, SourceOrca}
	}
	for _, src := range sources {
		if src != SourceOpenClaw && src != SourceHermes && src != SourceOrca {
			return ImportPreview{}, fmt.Errorf("%w: %q", ErrInvalidSource, src)
		}
	}
	sources = dedupeSourceKinds(sources)

	preview := ImportPreview{
		ScannedRoots: make([]ScannedRoot, 0),
		Candidates:   make([]ImportCandidate, 0),
		Warnings:     make([]string, 0),
	}
	seenRoots := map[string]bool{}
	totalPreviewBytes := 0
discoveryLoop:
	for _, source := range sources {
		for _, root := range frameworkRoots(homeDir, source) {
			realRoot, confined := resolveConfinedDirectory(realHome, root)
			preview.ScannedRoots = append(preview.ScannedRoots, ScannedRoot{
				Source: source,
				Path:   root,
				Found:  confined,
			})
			if !confined {
				if _, lerr := os.Lstat(root); lerr == nil {
					preview.Warnings = appendUniqueBoundedWarning(
						preview.Warnings,
						fmt.Sprintf("Blocked unsafe %s framework root (%s) outside home directory", source, filepath.Base(root)),
						maxWarningsPerBot,
					)
				}
				continue
			}
			for _, botDir := range discoverBotDirectories(realHome, source, realRoot) {
				if len(preview.Candidates) >= maxCandidatesPerRun {
					preview.Warnings = appendUniqueBoundedWarning(preview.Warnings, "candidate limit reached; remaining bots omitted", maxWarningsPerBot)
					break discoveryLoop
				}
				if totalPreviewBytes >= maxTotalPreviewBytes {
					preview.Warnings = appendUniqueBoundedWarning(preview.Warnings, "preview byte budget reached; remaining bots omitted", maxWarningsPerBot)
					break discoveryLoop
				}
				realBotDir, okDir := resolveConfinedDirectory(realHome, botDir)
				if !okDir {
					preview.Warnings = appendUniqueBoundedWarning(
						preview.Warnings,
						fmt.Sprintf("Blocked unsafe %s bot directory (%s)", source, filepath.Base(botDir)),
						maxWarningsPerBot,
					)
					continue
				}
				if seenRoots[realBotDir] {
					continue
				}
				seenRoots[realBotDir] = true
				remainingBudget := maxTotalPreviewBytes - totalPreviewBytes
				candidate, bytesUsed, ok := inspectBotDirectory(source, realBotDir, min(maxBytesPerBot, remainingBudget))
				if ok {
					totalPreviewBytes += bytesUsed
					preview.Candidates = append(preview.Candidates, candidate)
				}
			}
		}
	}
	slices.SortFunc(preview.Candidates, func(a, b ImportCandidate) int {
		if a.Source != b.Source {
			return strings.Compare(string(a.Source), string(b.Source))
		}
		if a.Name != b.Name {
			return strings.Compare(a.Name, b.Name)
		}
		return strings.Compare(a.ID, b.ID)
	})
	return preview, nil
}

// BuildImportPlan compares one redacted ImportCandidate against an optional
// existing Linger Agent to report what comes in, changes, matches, or stays.
func BuildImportPlan(candidate ImportCandidate, existing *ExistingAgentState) ImportPlan {
	plan := ImportPlan{
		Action:  "create",
		Comes:   make([]string, 0),
		Changed: make([]string, 0),
		Already: make([]string, 0),
		Stays:   make([]string, 0),
	}
	if existing == nil {
		plan.Comes = append(plan.Comes, "agent_profile:"+sanitizeDisplayText(candidate.Name))
		if candidate.CompiledInstructions != "" {
			plan.Comes = append(plan.Comes, "instructions")
		}
		if candidate.MemorySeed != "" {
			plan.Comes = append(plan.Comes, "memory")
		}
		for _, f := range candidate.Files {
			if f.Kind == "skill" && isSafeImportedRelativePath(f.RelativePath) {
				plan.Comes = append(plan.Comes, "skill:"+sanitizePathSegments(f.RelativePath))
			}
		}
		return plan
	}
	plan.Action = "update"
	if strings.TrimSpace(existing.Instructions) == "" && candidate.CompiledInstructions != "" {
		plan.Comes = append(plan.Comes, "instructions")
	} else if strings.TrimSpace(existing.Instructions) == strings.TrimSpace(candidate.CompiledInstructions) {
		plan.Already = append(plan.Already, "instructions")
	} else if candidate.CompiledInstructions != "" {
		plan.Changed = append(plan.Changed, "instructions")
	}
	_, addedLines, existingOnlyLines := mergeMemoryIncremental(existing.Memory, candidate.MemorySeed)
	if addedLines > 0 {
		plan.Comes = append(plan.Comes, fmt.Sprintf("memory:%d_new_lines", addedLines))
	} else if strings.TrimSpace(candidate.MemorySeed) != "" {
		plan.Already = append(plan.Already, "memory")
	}
	if existingOnlyLines > 0 {
		plan.Stays = append(plan.Stays, fmt.Sprintf("local_memory:%d_preserved_lines", existingOnlyLines))
	}
	if strings.TrimSpace(existing.Name) != "" && existing.Name != candidate.Name {
		plan.Stays = append(plan.Stays, "agent_name:"+existing.Name)
	}
	return plan
}

// ApplyImport validates explicit confirmation and compiles a sanitized Linger
// Agent creation or incremental update payload for the chosen candidate.
func ApplyImport(opts ApplyOptions) (ApplyResult, error) {
	if !opts.Confirm {
		return ApplyResult{}, ErrConfirmationRequired
	}
	candidateID := strings.TrimSpace(opts.CandidateID)
	cleanLookupID := strings.TrimSpace(sanitizeDisplayText(candidateID))
	if candidateID == "" || cleanLookupID == "" {
		return ApplyResult{}, fmt.Errorf("%w: %q", ErrCandidateNotFound, cleanLookupID)
	}
	var selected *ImportCandidate
	for i := range opts.Preview.Candidates {
		if opts.Preview.Candidates[i].ID == candidateID {
			selected = &opts.Preview.Candidates[i]
			break
		}
	}
	if selected == nil {
		return ApplyResult{}, fmt.Errorf("%w: %q", ErrCandidateNotFound, cleanLookupID)
	}
	sanitized := sanitizeCandidateForApply(*selected)
	if strings.TrimSpace(sanitized.ID) == "" {
		return ApplyResult{}, fmt.Errorf("%w: %q", ErrCandidateNotFound, cleanLookupID)
	}
	plan := BuildImportPlan(sanitized, opts.Existing)
	name := sanitized.Name
	description := sanitized.Description
	instructions := sanitized.CompiledInstructions
	memory := sanitized.MemorySeed
	targetActorID := ""
	if opts.Existing != nil {
		targetActorID = opts.Existing.ActorID
		if strings.TrimSpace(opts.Existing.Name) != "" {
			name = opts.Existing.Name
		}
		if strings.TrimSpace(opts.Existing.Description) != "" && strings.TrimSpace(description) == "" {
			description = opts.Existing.Description
		}
		if strings.TrimSpace(instructions) == "" {
			instructions = opts.Existing.Instructions
		}
		memory, _, _ = mergeMemoryIncremental(opts.Existing.Memory, sanitized.MemorySeed)
	} else if len(memory) > maxMergedMemoryBytes {
		memory, _, _ = mergeMemoryIncremental("", memory)
	}
	return ApplyResult{
		CandidateID:     sanitized.ID,
		Source:          sanitized.Source,
		Action:          plan.Action,
		TargetActorID:   targetActorID,
		Name:            name,
		Description:     description,
		Instructions:    instructions,
		Memory:          memory,
		TotalRedactions: sanitized.TotalRedactions,
		Plan:            plan,
		Warnings:        sanitized.Warnings,
	}, nil
}

func frameworkRoots(homeDir string, source SourceKind) []string {
	switch source {
	case SourceOpenClaw:
		return []string{
			filepath.Join(homeDir, ".openclaw"),
			filepath.Join(homeDir, ".clawdbot"),
			filepath.Join(homeDir, ".moltbot"),
		}
	case SourceHermes:
		return []string{filepath.Join(homeDir, ".hermes")}
	case SourceOrca:
		return []string{filepath.Join(homeDir, ".orca", "bots")}
	default:
		return nil
	}
}

func resolveConfinedDirectory(realHome, candidate string) (string, bool) {
	if _, err := os.Lstat(candidate); err != nil {
		return "", false
	}
	realDir, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", false
	}
	realDir = filepath.Clean(realDir)
	info, err := os.Stat(realDir)
	if err != nil || !info.IsDir() {
		return "", false
	}
	rel, err := filepath.Rel(realHome, realDir)
	if err != nil || escapesRoot(rel) {
		return "", false
	}
	if rel != "." {
		for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
			if part != "" && IsSensitiveDirectoryName(part) {
				return "", false
			}
		}
	}
	return realDir, true
}

func discoverBotDirectories(realHome string, source SourceKind, root string) []string {
	dirs := make([]string, 0)
	switch source {
	case SourceOrca:
		dirs = append(dirs, listSafeSubdirectories(realHome, root)...)
	case SourceHermes:
		if hasDirectBotFiles(root) {
			dirs = append(dirs, root)
		}
		profilesDir := filepath.Join(root, "profiles")
		if realProfiles, ok := resolveConfinedDirectory(realHome, profilesDir); ok {
			dirs = append(dirs, listSafeSubdirectories(realHome, realProfiles)...)
		}
	case SourceOpenClaw:
		if hasDirectBotFiles(root) {
			dirs = append(dirs, root)
		}
		for _, sub := range []string{"agents", "bots"} {
			nested := filepath.Join(root, sub)
			if realNested, ok := resolveConfinedDirectory(realHome, nested); ok {
				dirs = append(dirs, listSafeSubdirectories(realHome, realNested)...)
			}
		}
	}
	return dirs
}

func listSafeSubdirectories(realHome, parent string) []string {
	entries, err := os.ReadDir(parent)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") || IsSensitiveDirectoryName(name) {
			continue
		}
		if entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !entry.IsDir() {
			continue
		}
		full := filepath.Join(parent, name)
		if realDir, ok := resolveConfinedDirectory(realHome, full); ok {
			out = append(out, realDir)
		}
	}
	slices.Sort(out)
	return out
}

func hasDirectBotFiles(dir string) bool {
	for _, name := range []string{"SOUL.md", "MEMORY.md", "AGENTS.md", "bot.json", "profile.json", "agent.json", "skills"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); err == nil {
			return true
		}
	}
	return false
}

type safeMetadataFile struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	TemplateID  string `json:"templateId"`
}

func inspectBotDirectory(source SourceKind, botDir string, byteBudget int) (ImportCandidate, int, bool) {
	if byteBudget <= 0 {
		byteBudget = maxBytesPerBot
	}
	baseName := filepath.Base(botDir)
	defaultName := sanitizeDisplayText(humanizeSlug(baseName))
	candidate := ImportCandidate{
		ID:                    makeCandidateID(source, botDir),
		Source:                source,
		Name:                  defaultName,
		RootPath:              botDir,
		Files:                 make([]ImportedFilePreview, 0),
		SkippedSensitiveFiles: make([]string, 0),
		Warnings:              make([]string, 0),
	}

	var soulText string
	var memoryParts []string
	var skillSections []string
	seenCanonicalPaths := map[string]string{}
	bytesUsed := 0
	visitedEntries := 0
	appendWarning := func(msg string) {
		if len(candidate.Warnings) < maxWarningsPerBot {
			candidate.Warnings = append(candidate.Warnings, sanitizeDisplayText(msg))
		}
	}
	appendSkipped := func(rel string) {
		if len(candidate.SkippedSensitiveFiles) < maxSkippedPerBot {
			candidate.SkippedSensitiveFiles = append(candidate.SkippedSensitiveFiles, sanitizePathSegments(rel))
		}
	}

	walkErr := filepath.WalkDir(botDir, func(current string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // skip unreadable entry and continue scanning remaining files
		}
		if current == botDir {
			return nil
		}
		visitedEntries++
		if visitedEntries > maxVisitedEntriesPerBot {
			appendWarning("directory scan limit reached; remaining entries skipped")
			return fs.SkipAll
		}
		rel, relErr := filepath.Rel(botDir, current)
		if relErr != nil {
			return nil //nolint:nilerr // skip entry whose relative path cannot be computed
		}
		slashRel := filepath.ToSlash(rel)
		depth := strings.Count(slashRel, "/")
		if entry.IsDir() {
			if depth > 2 || IsSensitiveDirectoryName(entry.Name()) {
				if IsSensitiveDirectoryName(entry.Name()) {
					appendSkipped(slashRel + "/")
				}
				return filepath.SkipDir
			}
			return nil
		}
		if depth > 3 {
			return nil
		}
		if IsSensitivePath(slashRel) {
			appendSkipped(slashRel)
			return nil
		}
		kind, allowed := classifyAllowedImportFile(slashRel)
		if !allowed {
			return nil
		}
		if entryType := entry.Type(); entryType != 0 && entryType&os.ModeSymlink == 0 && !entryType.IsRegular() {
			appendSkipped(slashRel)
			appendWarning(fmt.Sprintf("Blocked unsafe non-regular file %s: %v", slashRel, ErrSensitivePathBlocked))
			return nil
		}
		canonKey := canonicalCollisionKey(slashRel)
		if prev, collides := seenCanonicalPaths[canonKey]; collides {
			appendWarning(fmt.Sprintf("Skipped colliding file %s (conflicts with %s)", slashRel, prev))
			return nil
		}
		if len(candidate.Files) >= maxFilesPerBot {
			appendWarning("file limit reached; remaining files skipped")
			return fs.SkipAll
		}
		remaining := byteBudget - bytesUsed
		if remaining <= 0 {
			appendWarning("per-bot byte budget reached; remaining files skipped")
			return fs.SkipAll
		}
		readCap := min(MaxImportedFileBytes, int64(remaining))
		raw, readErr := SafeReadWithinRoot(botDir, current, readCap)
		if readErr != nil {
			cleanErr := sanitizeReadError(readErr)
			switch {
			case errors.Is(readErr, ErrSensitivePathBlocked), errors.Is(readErr, ErrSymlinkEscapeBlocked), errors.Is(readErr, ErrHardlinkBlocked):
				appendSkipped(slashRel)
				appendWarning(fmt.Sprintf("Blocked unsafe file %s: %v", slashRel, cleanErr))
			default:
				appendWarning(fmt.Sprintf("Skipped file %s: %v", slashRel, cleanErr))
			}
			return nil
		}
		bytesUsed += len(raw)
		text := string(raw)
		if kind == "metadata" {
			var meta safeMetadataFile
			if json.Unmarshal(raw, &meta) != nil {
				appendWarning(fmt.Sprintf("Skipped unreadable metadata %s", slashRel))
				return nil //nolint:nilerr // unreadable metadata is warned and skipped rather than aborting scan
			}
			seenCanonicalPaths[canonKey] = slashRel
			redactedName := RedactSecrets(strings.TrimSpace(meta.Name))
			redactedDesc := RedactSecrets(strings.TrimSpace(meta.Description))
			redactions := redactedName.Count + redactedDesc.Count
			kinds := mergeSortedStrings(redactedName.Kinds, redactedDesc.Kinds)
			if redactedName.Text != "" {
				candidate.Name = redactedName.Text
			}
			if redactedDesc.Text != "" {
				candidate.Description = redactedDesc.Text
			}
			safeRel := sanitizePathSegments(slashRel)
			summaryText := strings.TrimSpace(redactedName.Text + "\n" + redactedDesc.Text)
			candidate.Files = append(candidate.Files, ImportedFilePreview{
				RelativePath:   safeRel,
				Kind:           kind,
				CharCount:      utf8.RuneCountInString(summaryText),
				RedactionCount: redactions,
				RedactionKinds: kinds,
				PreviewSnippet: snippetOf(summaryText),
				Content:        summaryText,
			})
			candidate.TotalChars += utf8.RuneCountInString(summaryText)
			candidate.TotalRedactions += redactions
			return nil
		}

		seenCanonicalPaths[canonKey] = slashRel
		safeRel := sanitizePathSegments(slashRel)
		redacted := RedactSecrets(text)
		chars := utf8.RuneCountInString(redacted.Text)
		candidate.Files = append(candidate.Files, ImportedFilePreview{
			RelativePath:   safeRel,
			Kind:           kind,
			CharCount:      chars,
			RedactionCount: redacted.Count,
			RedactionKinds: redacted.Kinds,
			PreviewSnippet: snippetOf(redacted.Text),
			Content:        redacted.Text,
		})
		candidate.TotalChars += chars
		candidate.TotalRedactions += redacted.Count

		switch kind {
		case "soul":
			if soulText == "" {
				soulText = strings.TrimSpace(redacted.Text)
			} else {
				soulText += "\n\n" + strings.TrimSpace(redacted.Text)
			}
		case "memory":
			if trimmed := strings.TrimSpace(redacted.Text); trimmed != "" {
				memoryParts = append(memoryParts, trimmed)
			}
		case "skill":
			if trimmed := strings.TrimSpace(redacted.Text); trimmed != "" {
				skillSections = append(skillSections, fmt.Sprintf("### Imported Skill (%s)\n\n%s", safeRel, trimmed))
			}
		}
		return nil
	})
	if walkErr != nil || len(candidate.Files) == 0 {
		return ImportCandidate{}, 0, false
	}

	slices.Sort(candidate.SkippedSensitiveFiles)
	candidate.SkippedSensitiveFiles = slices.Compact(candidate.SkippedSensitiveFiles)
	if candidate.TotalRedactions > 0 {
		appendWarning(fmt.Sprintf("Redacted %d potential secret value(s) from imported text", candidate.TotalRedactions))
	}
	if len(candidate.SkippedSensitiveFiles) > 0 {
		appendWarning(fmt.Sprintf("Blocked %d sensitive file(s) or directory entry(ies) from being read", len(candidate.SkippedSensitiveFiles)))
	}
	slices.Sort(candidate.Warnings)
	candidate.Warnings = slices.Compact(candidate.Warnings)

	var instructionParts []string
	if soulText != "" {
		instructionParts = append(instructionParts, soulText)
	} else {
		instructionParts = append(instructionParts, fmt.Sprintf("You are %s, imported from %s.", candidate.Name, candidate.Source))
	}
	if len(skillSections) > 0 {
		instructionParts = append(instructionParts, "## Imported Skills\n\n"+strings.Join(skillSections, "\n\n"))
	}
	candidate.CompiledInstructions = strings.TrimSpace(strings.Join(instructionParts, "\n\n"))
	candidate.MemorySeed = strings.TrimSpace(strings.Join(memoryParts, "\n\n"))
	if candidate.Description == "" {
		candidate.Description = fmt.Sprintf("Imported from %s (%d safe file(s)).", candidate.Source, len(candidate.Files))
	}
	return candidate, bytesUsed, true
}

func classifyAllowedImportFile(slashRel string) (string, bool) {
	lower := strings.ToLower(slashRel)
	base := strings.ToLower(filepath.Base(slashRel))
	switch {
	case lower == "soul.md" || lower == "agents.md":
		return "soul", true
	case lower == "memory.md":
		return "memory", true
	case strings.HasPrefix(lower, "memory/") && (strings.HasSuffix(lower, ".md") || strings.HasSuffix(lower, ".markdown")):
		return "memory", true
	case strings.HasPrefix(lower, "skills/") && (strings.HasSuffix(lower, ".md") || strings.HasSuffix(lower, ".markdown")):
		return "skill", true
	case lower == "bot.json" || lower == "profile.json" || lower == "agent.json":
		return "metadata", true
	case !strings.Contains(lower, "/") && (base == "readme.md" || base == "instructions.md" || base == "prompt.md"):
		return "soul", true
	default:
		return "", false
	}
}

func mergeMemoryIncremental(existingMemory, importedSeed string) (merged string, addedLines int, existingOnlyLines int) {
	existingTrimmed := strings.TrimSpace(existingMemory)
	seedTrimmed := strings.TrimSpace(importedSeed)
	if seedTrimmed == "" {
		return existingMemory, 0, countNonEmptyLines(existingTrimmed)
	}
	existingSet := map[string]bool{}
	if existingTrimmed != "" {
		for _, line := range strings.Split(existingTrimmed, "\n") {
			if norm := normalizeLine(line); norm != "" {
				existingSet[norm] = true
			}
		}
	}
	seedSet := map[string]bool{}
	newLines := make([]string, 0)
	for _, line := range strings.Split(seedTrimmed, "\n") {
		norm := normalizeLine(line)
		if norm == "" || seedSet[norm] {
			continue
		}
		seedSet[norm] = true
		if !existingSet[norm] {
			newLines = append(newLines, line)
		}
	}
	for norm := range existingSet {
		if !seedSet[norm] {
			existingOnlyLines++
		}
	}
	if len(newLines) == 0 {
		return existingMemory, 0, existingOnlyLines
	}
	var b strings.Builder
	if existingTrimmed != "" {
		b.WriteString(strings.TrimRight(existingMemory, "\n"))
		b.WriteString("\n\n## Imported Memory\n\n")
	}
	kept := 0
	for _, line := range newLines {
		sepLen := 0
		if kept > 0 {
			sepLen = 1
		}
		// Account for both the inter-line separator (when kept > 0) and the final trailing newline.
		if b.Len()+sepLen+len(line)+1 > maxMergedMemoryBytes {
			break
		}
		if kept > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(line)
		kept++
	}
	if kept == 0 {
		return existingMemory, 0, existingOnlyLines
	}
	b.WriteByte('\n')
	return b.String(), kept, existingOnlyLines
}

func normalizeLine(line string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(line)), " ")
}

func countNonEmptyLines(text string) int {
	count := 0
	for _, line := range strings.Split(text, "\n") {
		if strings.TrimSpace(line) != "" {
			count++
		}
	}
	return count
}

func makeCandidateID(source SourceKind, botDir string) string {
	sum := sha256.Sum256([]byte(string(source) + ":" + filepath.ToSlash(filepath.Clean(botDir))))
	return fmt.Sprintf("%s-%s", source, hex.EncodeToString(sum[:6]))
}

func humanizeSlug(slug string) string {
	cleaned := strings.TrimLeft(slug, ".")
	parts := strings.FieldsFunc(cleaned, func(r rune) bool {
		return r == '-' || r == '_' || r == ' '
	})
	if len(parts) == 0 {
		return "Imported Agent"
	}
	for i, part := range parts {
		if part == "" {
			continue
		}
		runes := []rune(part)
		parts[i] = strings.ToUpper(string(runes[:1])) + string(runes[1:])
	}
	return strings.Join(parts, " ")
}

func snippetOf(text string) string {
	collapsed := strings.Join(strings.Fields(strings.TrimSpace(text)), " ")
	runes := []rune(collapsed)
	if len(runes) <= maxSnippetRunes {
		return collapsed
	}
	return string(runes[:maxSnippetRunes-3]) + "..."
}

func mergeSortedStrings(a, b []string) []string {
	if len(a) == 0 && len(b) == 0 {
		return []string{}
	}
	combined := append(slices.Clone(a), b...)
	slices.Sort(combined)
	return slices.Compact(combined)
}
