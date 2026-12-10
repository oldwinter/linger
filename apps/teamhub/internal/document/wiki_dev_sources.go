package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxWikiDevSourcePolicyBodyBytes bounds HTTP payloads for policy updates.
	MaxWikiDevSourcePolicyBodyBytes = 64 << 10
	// MaxWikiDevSourceBodyBytes bounds HTTP payloads for dev source ingestion.
	MaxWikiDevSourceBodyBytes = 4 << 20
	// MinWikiDevSourceContentBytes is the lowest allowed per-policy content cap.
	MinWikiDevSourceContentBytes = 1024
	// MaxWikiDevSourceContentBytes is the highest allowed per-policy content cap.
	MaxWikiDevSourceContentBytes = 4 << 20
	// DefaultWikiDevSourceMaxContentBytes caps adapted source content at 512 KiB by default.
	DefaultWikiDevSourceMaxContentBytes = 512 << 10
	// DefaultWikiDevSourceMinProseBytes filters empty or stub inputs by default.
	DefaultWikiDevSourceMinProseBytes = 40
	// MaxWikiDevSourceMinProseBytes caps the minimum prose threshold.
	MaxWikiDevSourceMinProseBytes = 10000
	// MaxWikiDevSourcePolicyListEntries bounds each allowlist/denylist array.
	MaxWikiDevSourcePolicyListEntries = 200
)

// WikiDevSourceKind classifies developer and creator inputs admitted into Personal Wiki ingestion.
type WikiDevSourceKind string

const (
	// WikiDevSourceAgentReport represents a finalized Markdown deliverable authored by a specialized agent.
	WikiDevSourceAgentReport WikiDevSourceKind = "agent_report"
	// WikiDevSourceGitHubPR represents a structured GitHub pull request summary.
	WikiDevSourceGitHubPR WikiDevSourceKind = "github_pr"
	// WikiDevSourceGitHubIssue represents a structured GitHub issue summary.
	WikiDevSourceGitHubIssue WikiDevSourceKind = "github_issue"
	// WikiDevSourceWebClip represents a curated web article or documentation clipping.
	WikiDevSourceWebClip WikiDevSourceKind = "web_clip"
)

// Valid reports whether the developer source kind is supported.
func (k WikiDevSourceKind) Valid() bool {
	switch k {
	case WikiDevSourceAgentReport, WikiDevSourceGitHubPR, WikiDevSourceGitHubIssue, WikiDevSourceWebClip:
		return true
	default:
		return false
	}
}

// WikiDevSourceIngestOutcome classifies the evaluation and storage result of one dev source.
type WikiDevSourceIngestOutcome string

const (
	// WikiDevSourceOutcomeIngested indicates a new or updated Wiki source document version was written.
	WikiDevSourceOutcomeIngested WikiDevSourceIngestOutcome = "ingested"
	// WikiDevSourceOutcomeUnchanged indicates the normalized source matched the stored version hash.
	WikiDevSourceOutcomeUnchanged WikiDevSourceIngestOutcome = "unchanged"
	// WikiDevSourceOutcomeRejected indicates the whitelist policy or noise filter kept the source out.
	WikiDevSourceOutcomeRejected WikiDevSourceIngestOutcome = "rejected"
)

// WikiDevSourceRejectionReason names why a developer source was kept out of the Wiki.
type WikiDevSourceRejectionReason string

// Standard rejection reasons returned when a developer source fails whitelist or noise checks.
const (
	// WikiDevRejectKindDisabled indicates the source kind is not enabled in the owner's whitelist policy.
	WikiDevRejectKindDisabled WikiDevSourceRejectionReason = "kind_disabled"
	// WikiDevRejectBlockedExtension indicates the source filename uses a denylisted file extension.
	WikiDevRejectBlockedExtension WikiDevSourceRejectionReason = "blocked_extension"
	// WikiDevRejectNotFinalized indicates an agent report is still a draft while finalized reports are required.
	WikiDevRejectNotFinalized WikiDevSourceRejectionReason = "not_finalized"
	// WikiDevRejectNoisePatchOrBinary indicates the content looks like a raw diff, patch, binary payload, or weight file.
	WikiDevRejectNoisePatchOrBinary WikiDevSourceRejectionReason = "noise_patch_or_binary"
	// WikiDevRejectContentTooLarge indicates the content exceeds the policy maximum byte limit.
	WikiDevRejectContentTooLarge WikiDevSourceRejectionReason = "content_too_large"
	// WikiDevRejectInsufficientProse indicates the normalized text falls below the policy minimum prose length.
	WikiDevRejectInsufficientProse WikiDevSourceRejectionReason = "insufficient_prose"
	// WikiDevRejectRepoNotAllowed indicates a GitHub repository is not in the configured allowlist.
	WikiDevRejectRepoNotAllowed WikiDevSourceRejectionReason = "repo_not_allowed"
	// WikiDevRejectDomainNotAllowed indicates a web clip host is not in the configured allowlist.
	WikiDevRejectDomainNotAllowed WikiDevSourceRejectionReason = "domain_not_allowed"
)

// WikiDevSourcePolicy persists one Human owner's developer source whitelist configuration.
type WikiDevSourcePolicy struct {
	TenantID                string
	OwnerActorID            string
	EnabledKinds            []WikiDevSourceKind
	AllowedGitHubRepos      []string
	AllowedWebDomains       []string
	BlockedExtensions       []string
	MaxContentBytes         int32
	MinProseBytes           int32
	RequireFinalizedReports bool
	UpdatedAt               time.Time
}

// UpdateWikiDevSourcePolicyInput updates all persisted whitelist policy fields.
type UpdateWikiDevSourcePolicyInput struct {
	EnabledKinds            []WikiDevSourceKind
	AllowedGitHubRepos      []string
	AllowedWebDomains       []string
	BlockedExtensions       []string
	MaxContentBytes         int32
	MinProseBytes           int32
	RequireFinalizedReports bool
}

// IngestWikiDevSourceInput describes one developer/creator source candidate for Wiki ingestion.
type IngestWikiDevSourceInput struct {
	Kind         WikiDevSourceKind
	SourceID     string
	Title        string
	Filename     string
	Content      string
	SourceURL    string
	Author       string
	ProjectSlug  string
	GitHubRepo   string
	GitHubNumber int
	GitHubState  string
	Labels       []string
	Finalized    *bool
}

// IngestWikiDevSourceResult reports whether a developer source was ingested, unchanged, or rejected.
type IngestWikiDevSourceResult struct {
	Outcome         WikiDevSourceIngestOutcome
	SourceKey       string
	RejectionReason WikiDevSourceRejectionReason
	DocumentID      string
	VersionID       string
	WikiID          string
}

// AdaptedWikiDevSource is the deterministic evaluation output before persistence.
type AdaptedWikiDevSource struct {
	Admitted        bool
	RejectionReason WikiDevSourceRejectionReason
	SourceKey       string
	Filename        string
	Markdown        string
}

var (
	githubRepoPattern         = regexp.MustCompile(`^[a-z0-9._-]+/[a-z0-9._-]+$`)
	webDomainPattern          = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)
	extensionPattern          = regexp.MustCompile(`^[a-z0-9]{1,32}$`)
	diffCodeFencePattern      = regexp.MustCompile("(?ms)^```(?:diff|patch)[^\\n]*\\n.*?^```\\s*$")
	scriptStyleBlockPattern   = regexp.MustCompile(`(?is)<(script|style|noscript)[^>]*>.*?</(?:script|style|noscript)>`)
	devSourceHTMLTagPattern   = regexp.MustCompile(`<[^>]+>`)
	draftFilenameTokenPattern = regexp.MustCompile(`(?i)(?:^|[._/-])(draft|wip|scratch|tmp|temp)(?:$|[._/-])`)
	draftFrontmatterPattern   = regexp.MustCompile(`(?im)^(?:status\s*:\s*draft|finalized\s*:\s*false)\s*$`)
	yamlFrontmatterPattern    = regexp.MustCompile(`(?s)^---\r?\n(.*?)\r?\n---(?:\r?\n|$)`)
	markdownFencePattern      = regexp.MustCompile("(?ms)^(?:```|~~~)[^\\n]*\\n.*?^(?:```|~~~)\\s*$")
	nonSlugPattern            = regexp.MustCompile(`[^a-z0-9]+`)
)

// defaultBlockedDevExtensions mirrors public.wiki_reads_file_format noise rejections.
var defaultBlockedDevExtensions = map[string]struct{}{
	"patch": {}, "diff": {}, "rej": {}, "orig": {}, "tmp": {}, "temp": {}, "bak": {},
	"swp": {}, "swo": {}, "part": {}, "download": {}, "bin": {}, "exe": {}, "dll": {},
	"dylib": {}, "so": {}, "o": {}, "a": {}, "wasm": {}, "lock": {}, "map": {},
	"pyc": {}, "pyo": {}, "class": {}, "jar": {}, "war": {}, "dmg": {}, "pkg": {},
	"deb": {}, "rpm": {}, "iso": {}, "sqlite": {}, "db": {}, "parquet": {}, "pickle": {},
	"pkl": {}, "safetensors": {}, "gguf": {}, "log": {}, "json": {}, "yaml": {}, "yml": {},
	"toml": {}, "xml": {}, "sql": {}, "csv": {}, "tsv": {}, "zip": {}, "tar": {}, "gz": {},
	"tgz": {}, "7z": {}, "rar": {}, "png": {}, "jpg": {}, "jpeg": {}, "gif": {}, "webp": {},
	"svg": {}, "pdf": {}, "go": {}, "ts": {}, "tsx": {}, "js": {}, "jsx": {}, "py": {},
	"rs": {}, "c": {}, "cpp": {}, "h": {}, "hpp": {}, "java": {}, "sh": {}, "css": {},
	"scss": {}, "less": {},
}

// DefaultWikiDevSourcePolicy returns the standard whitelist policy before any custom save.
func DefaultWikiDevSourcePolicy(tenantID, ownerActorID string) WikiDevSourcePolicy {
	return WikiDevSourcePolicy{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		EnabledKinds: []WikiDevSourceKind{
			WikiDevSourceAgentReport,
			WikiDevSourceGitHubPR,
			WikiDevSourceGitHubIssue,
			WikiDevSourceWebClip,
		},
		AllowedGitHubRepos:      []string{},
		AllowedWebDomains:       []string{},
		BlockedExtensions:       []string{},
		MaxContentBytes:         DefaultWikiDevSourceMaxContentBytes,
		MinProseBytes:           DefaultWikiDevSourceMinProseBytes,
		RequireFinalizedReports: true,
		UpdatedAt:               time.Unix(0, 0).UTC(),
	}
}

// GetWikiDevSourcePolicy returns the persisted or default dev source whitelist policy for the signed-in Human.
func (s *Service) GetWikiDevSourcePolicy(
	ctx context.Context,
	accountID, tenantID string,
) (WikiDevSourcePolicy, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	return loadWikiDevSourcePolicyTx(ctx, tx, tenantID, ownerActorID)
}

// PutWikiDevSourcePolicy validates and persists the signed-in Human's developer source whitelist policy.
func (s *Service) PutWikiDevSourcePolicy(
	ctx context.Context,
	accountID, tenantID string,
	input UpdateWikiDevSourcePolicyInput,
) (WikiDevSourcePolicy, error) {
	normalized, err := normalizeWikiDevSourcePolicyInput(input)
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	enabled := make([]string, len(normalized.EnabledKinds))
	for i, kind := range normalized.EnabledKinds {
		enabled[i] = string(kind)
	}
	row, err := store.New(tx).UpsertWikiDevSourcePolicy(ctx, store.UpsertWikiDevSourcePolicyParams{
		TenantID:                tenantID,
		OwnerActorID:            ownerActorID,
		EnabledKinds:            enabled,
		AllowedGithubRepos:      normalized.AllowedGitHubRepos,
		AllowedWebDomains:       normalized.AllowedWebDomains,
		BlockedExtensions:       normalized.BlockedExtensions,
		MaxContentBytes:         normalized.MaxContentBytes,
		MinProseBytes:           normalized.MinProseBytes,
		RequireFinalizedReports: normalized.RequireFinalizedReports,
	})
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return WikiDevSourcePolicy{}, err
	}
	return wikiDevSourcePolicyFromStore(row), nil
}

// IngestWikiDevSource evaluates a developer/creator source against the owner's whitelist policy
// and, if admitted, stores it as an internal Wiki source document keyed under dev:<kind>:...
func (s *Service) IngestWikiDevSource(
	ctx context.Context,
	accountID, tenantID string,
	input IngestWikiDevSourceInput,
) (IngestWikiDevSourceResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return IngestWikiDevSourceResult{}, err
	}
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		_ = tx.Rollback(ctx)
		return IngestWikiDevSourceResult{}, err
	}
	policy, err := loadWikiDevSourcePolicyTx(ctx, tx, tenantID, ownerActorID)
	_ = tx.Rollback(ctx)
	if err != nil {
		return IngestWikiDevSourceResult{}, err
	}
	return s.IngestWikiDevSourceForActor(ctx, policy, input)
}

// IngestWikiDevSourceForActor evaluates and ingests one dev source using an already-resolved owner policy.
func (s *Service) IngestWikiDevSourceForActor(
	ctx context.Context,
	policy WikiDevSourcePolicy,
	input IngestWikiDevSourceInput,
) (IngestWikiDevSourceResult, error) {
	adapted, err := EvaluateAndAdaptWikiDevSource(policy, input)
	if err != nil {
		return IngestWikiDevSourceResult{}, err
	}
	if !adapted.Admitted {
		return IngestWikiDevSourceResult{
			Outcome:         WikiDevSourceOutcomeRejected,
			SourceKey:       adapted.SourceKey,
			RejectionReason: adapted.RejectionReason,
		}, nil
	}
	stored, err := s.upsertWikiSourceDocument(ctx, UpsertWikiSourceInput{
		TenantID:     policy.TenantID,
		OwnerActorID: policy.OwnerActorID,
		SourceKey:    adapted.SourceKey,
		Filename:     adapted.Filename,
		Content:      []byte(adapted.Markdown),
	}, devWikiSourceStorage)
	if err != nil {
		return IngestWikiDevSourceResult{}, err
	}
	outcome := WikiDevSourceOutcomeUnchanged
	if stored.Changed {
		outcome = WikiDevSourceOutcomeIngested
	}
	return IngestWikiDevSourceResult{
		Outcome:    outcome,
		SourceKey:  adapted.SourceKey,
		DocumentID: stored.DocumentID,
		VersionID:  stored.VersionID,
		WikiID:     stored.WikiID,
	}, nil
}

// EvaluateAndAdaptWikiDevSource validates structural input fields, enforces the owner's
// whitelist policy and noise filters, and renders clean normalized Markdown for admission.
func EvaluateAndAdaptWikiDevSource(
	policy WikiDevSourcePolicy,
	input IngestWikiDevSourceInput,
) (AdaptedWikiDevSource, error) {
	if !input.Kind.Valid() {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	title := strings.TrimSpace(input.Title)
	if title == "" || !utf8.ValidString(title) || utf8.RuneCountInString(title) > 300 || hasDisallowedControlChars(title, false) {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	if len(input.Content) == 0 || len(input.Content) > MaxWikiDevSourceBodyBytes {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	filename := strings.TrimSpace(input.Filename)
	if filename != "" && (strings.ContainsAny(filename, "\\\x00") || len(filename) > 255) {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	author := strings.TrimSpace(input.Author)
	if hasDisallowedControlChars(author, false) || utf8.RuneCountInString(author) > 200 {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	projectSlug := strings.TrimSpace(input.ProjectSlug)
	if hasDisallowedControlChars(projectSlug, false) || utf8.RuneCountInString(projectSlug) > 120 {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	githubState := strings.TrimSpace(input.GitHubState)
	if hasDisallowedControlChars(githubState, false) || utf8.RuneCountInString(githubState) > 40 {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}
	sourceURL := strings.TrimSpace(input.SourceURL)
	if hasDisallowedControlChars(sourceURL, false) || len(sourceURL) > 2048 {
		return AdaptedWikiDevSource{}, ErrInvalidInput
	}

	var (
		sourceKey  string
		githubRepo string
		webHost    string
	)
	switch input.Kind {
	case WikiDevSourceAgentReport:
		keyBasis := strings.TrimSpace(input.SourceID)
		if keyBasis == "" {
			keyBasis = filename
		}
		if keyBasis == "" {
			keyBasis = title
		}
		sourceKey = buildDevSourceKey(input.Kind, keyBasis)
	case WikiDevSourceGitHubPR, WikiDevSourceGitHubIssue:
		repo, ok := normalizeGitHubRepo(input.GitHubRepo)
		if !ok || input.GitHubNumber <= 0 {
			return AdaptedWikiDevSource{}, ErrInvalidInput
		}
		githubRepo = repo
		sourceKey = fmt.Sprintf("dev:%s:%s#%d", input.Kind, githubRepo, input.GitHubNumber)
	case WikiDevSourceWebClip:
		parsed, err := parseAllowedWebClipURL(sourceURL)
		if err != nil {
			return AdaptedWikiDevSource{}, ErrInvalidInput
		}
		webHost = strings.ToLower(parsed.Hostname())
		canonical := parsed.String()
		if strings.TrimSpace(input.SourceID) != "" {
			sourceKey = buildDevSourceKey(input.Kind, webHost+":"+strings.TrimSpace(input.SourceID))
		} else {
			sourceKey = buildDevSourceKey(input.Kind, canonical)
		}
		sourceURL = canonical
	}

	if !slices.Contains(policy.EnabledKinds, input.Kind) {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectKindDisabled,
			SourceKey:       sourceKey,
		}, nil
	}
	if len(input.Content) > int(policy.MaxContentBytes) {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectContentTooLarge,
			SourceKey:       sourceKey,
		}, nil
	}
	if !utf8.ValidString(input.Content) || strings.IndexByte(input.Content, 0) >= 0 {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectNoisePatchOrBinary,
			SourceKey:       sourceKey,
		}, nil
	}

	ext := lowerFilenameExtension(filename)
	if ext != "" && isBlockedDevExtension(ext, input.Kind, policy.BlockedExtensions) {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectBlockedExtension,
			SourceKey:       sourceKey,
		}, nil
	}

	switch input.Kind {
	case WikiDevSourceAgentReport:
		if policy.RequireFinalizedReports && isUnfinalizedAgentReport(input.Finalized, filename, input.Content) {
			return AdaptedWikiDevSource{
				Admitted:        false,
				RejectionReason: WikiDevRejectNotFinalized,
				SourceKey:       sourceKey,
			}, nil
		}
		if looksLikeRawPatchOrDiff(input.Content) {
			return AdaptedWikiDevSource{
				Admitted:        false,
				RejectionReason: WikiDevRejectNoisePatchOrBinary,
				SourceKey:       sourceKey,
			}, nil
		}
	case WikiDevSourceGitHubPR, WikiDevSourceGitHubIssue:
		if len(policy.AllowedGitHubRepos) > 0 && !slices.Contains(policy.AllowedGitHubRepos, githubRepo) {
			return AdaptedWikiDevSource{
				Admitted:        false,
				RejectionReason: WikiDevRejectRepoNotAllowed,
				SourceKey:       sourceKey,
			}, nil
		}
	case WikiDevSourceWebClip:
		if len(policy.AllowedWebDomains) > 0 && !matchesAllowedDomain(webHost, policy.AllowedWebDomains) {
			return AdaptedWikiDevSource{
				Admitted:        false,
				RejectionReason: WikiDevRejectDomainNotAllowed,
				SourceKey:       sourceKey,
			}, nil
		}
	}

	adaptedBody := adaptDevSourceBody(input, githubRepo, webHost, sourceURL, author, projectSlug)
	proseBytes := countSubstantiveProseBytes(adaptedBody.bodyForProseCheck)
	if proseBytes < int(policy.MinProseBytes) {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectInsufficientProse,
			SourceKey:       sourceKey,
		}, nil
	}
	if len(adaptedBody.markdown) > int(policy.MaxContentBytes) {
		return AdaptedWikiDevSource{
			Admitted:        false,
			RejectionReason: WikiDevRejectContentTooLarge,
			SourceKey:       sourceKey,
		}, nil
	}

	return AdaptedWikiDevSource{
		Admitted:  true,
		SourceKey: sourceKey,
		Filename:  adaptedBody.filename,
		Markdown:  adaptedBody.markdown,
	}, nil
}

type adaptedMarkdownPayload struct {
	filename          string
	markdown          string
	bodyForProseCheck string
}

func adaptDevSourceBody(
	input IngestWikiDevSourceInput,
	githubRepo, webHost, sourceURL, author, projectSlug string,
) adaptedMarkdownPayload {
	title := strings.TrimSpace(input.Title)
	switch input.Kind {
	case WikiDevSourceAgentReport:
		cleanBody := strings.TrimSpace(strings.ReplaceAll(input.Content, "\r\n", "\n"))
		var header strings.Builder
		header.WriteString("# ")
		header.WriteString(title)
		header.WriteString("\n\n")
		header.WriteString("- Source Kind: agent_report\n")
		if author != "" {
			header.WriteString("- Author: ")
			header.WriteString(author)
			header.WriteString("\n")
		}
		if projectSlug != "" {
			header.WriteString("- Project: ")
			header.WriteString(projectSlug)
			header.WriteString("\n")
		}
		if sourceURL != "" {
			header.WriteString("- Reference: ")
			header.WriteString(sourceURL)
			header.WriteString("\n")
		}
		header.WriteString("\n")
		header.WriteString(cleanBody)
		header.WriteString("\n")
		return adaptedMarkdownPayload{
			filename:          safeDevMarkdownFilename(input.Filename, "agent-report-"+slugifyFilename(title)),
			markdown:          header.String(),
			bodyForProseCheck: cleanBody,
		}
	case WikiDevSourceGitHubPR, WikiDevSourceGitHubIssue:
		rawBody := strings.ReplaceAll(input.Content, "\r\n", "\n")
		cleanBody := strings.TrimSpace(diffCodeFencePattern.ReplaceAllString(rawBody, ""))
		tag := "PR"
		kindPrefix := "github-pr"
		if input.Kind == WikiDevSourceGitHubIssue {
			tag = "Issue"
			kindPrefix = "github-issue"
		}
		var doc strings.Builder
		fmt.Fprintf(&doc, "# [%s #%d] %s\n\n", tag, input.GitHubNumber, title)
		fmt.Fprintf(&doc, "- Source Kind: %s\n", input.Kind)
		fmt.Fprintf(&doc, "- Repository: %s\n", githubRepo)
		fmt.Fprintf(&doc, "- Number: #%d\n", input.GitHubNumber)
		if state := strings.TrimSpace(input.GitHubState); state != "" {
			fmt.Fprintf(&doc, "- State: %s\n", state)
		}
		if author != "" {
			fmt.Fprintf(&doc, "- Author: %s\n", author)
		}
		if projectSlug != "" {
			fmt.Fprintf(&doc, "- Project: %s\n", projectSlug)
		}
		if cleanLabels := cleanStringList(input.Labels, 50, 80); len(cleanLabels) > 0 {
			fmt.Fprintf(&doc, "- Labels: %s\n", strings.Join(cleanLabels, ", "))
		}
		if sourceURL != "" {
			fmt.Fprintf(&doc, "- URL: %s\n", sourceURL)
		}
		doc.WriteString("\n")
		doc.WriteString(cleanBody)
		doc.WriteString("\n")
		repoSlug := strings.ReplaceAll(githubRepo, "/", "-")
		return adaptedMarkdownPayload{
			filename:          safeDevMarkdownFilename("", fmt.Sprintf("%s-%s-%d", kindPrefix, repoSlug, input.GitHubNumber)),
			markdown:          doc.String(),
			bodyForProseCheck: cleanBody,
		}
	default: // WikiDevSourceWebClip
		cleanBody := normalizeWebClipText(input.Content)
		var doc strings.Builder
		doc.WriteString("# ")
		doc.WriteString(title)
		doc.WriteString("\n\n")
		doc.WriteString("- Source Kind: web_clip\n")
		fmt.Fprintf(&doc, "- Domain: %s\n", webHost)
		fmt.Fprintf(&doc, "- Source URL: %s\n", sourceURL)
		if author != "" {
			fmt.Fprintf(&doc, "- Author: %s\n", author)
		}
		if projectSlug != "" {
			fmt.Fprintf(&doc, "- Project: %s\n", projectSlug)
		}
		doc.WriteString("\n")
		doc.WriteString(cleanBody)
		doc.WriteString("\n")
		return adaptedMarkdownPayload{
			filename:          safeDevMarkdownFilename("", "web-clip-"+slugifyFilename(webHost+"-"+title)),
			markdown:          doc.String(),
			bodyForProseCheck: cleanBody,
		}
	}
}

func loadWikiDevSourcePolicyTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, ownerActorID string,
) (WikiDevSourcePolicy, error) {
	row, err := store.New(tx).GetWikiDevSourcePolicy(ctx, store.GetWikiDevSourcePolicyParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DefaultWikiDevSourcePolicy(tenantID, ownerActorID), nil
	}
	if err != nil {
		return WikiDevSourcePolicy{}, err
	}
	return wikiDevSourcePolicyFromStore(row), nil
}

func wikiDevSourcePolicyFromStore(row store.WikiDevSourcePolicy) WikiDevSourcePolicy {
	kinds := make([]WikiDevSourceKind, 0, len(row.EnabledKinds))
	for _, raw := range row.EnabledKinds {
		kind := WikiDevSourceKind(raw)
		if kind.Valid() {
			kinds = append(kinds, kind)
		}
	}
	return WikiDevSourcePolicy{
		TenantID:                row.TenantID,
		OwnerActorID:            row.OwnerActorID,
		EnabledKinds:            kinds,
		AllowedGitHubRepos:      nonNilStrings(row.AllowedGithubRepos),
		AllowedWebDomains:       nonNilStrings(row.AllowedWebDomains),
		BlockedExtensions:       nonNilStrings(row.BlockedExtensions),
		MaxContentBytes:         row.MaxContentBytes,
		MinProseBytes:           row.MinProseBytes,
		RequireFinalizedReports: row.RequireFinalizedReports,
		UpdatedAt:               row.UpdatedAt.Time.UTC(),
	}
}

func normalizeWikiDevSourcePolicyInput(input UpdateWikiDevSourcePolicyInput) (UpdateWikiDevSourcePolicyInput, error) {
	if input.MaxContentBytes < MinWikiDevSourceContentBytes || input.MaxContentBytes > MaxWikiDevSourceContentBytes {
		return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
	}
	if input.MinProseBytes < 0 || input.MinProseBytes > MaxWikiDevSourceMinProseBytes {
		return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
	}
	if len(input.EnabledKinds) > 4 ||
		len(input.AllowedGitHubRepos) > MaxWikiDevSourcePolicyListEntries ||
		len(input.AllowedWebDomains) > MaxWikiDevSourcePolicyListEntries ||
		len(input.BlockedExtensions) > MaxWikiDevSourcePolicyListEntries {
		return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
	}
	seenKinds := make(map[WikiDevSourceKind]struct{}, len(input.EnabledKinds))
	kinds := make([]WikiDevSourceKind, 0, len(input.EnabledKinds))
	for _, kind := range input.EnabledKinds {
		if !kind.Valid() {
			return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
		}
		if _, dup := seenKinds[kind]; !dup {
			seenKinds[kind] = struct{}{}
			kinds = append(kinds, kind)
		}
	}
	repos := make([]string, 0, len(input.AllowedGitHubRepos))
	seenRepos := make(map[string]struct{}, len(input.AllowedGitHubRepos))
	for _, raw := range input.AllowedGitHubRepos {
		repo, ok := normalizeGitHubRepo(raw)
		if !ok {
			return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
		}
		if _, dup := seenRepos[repo]; !dup {
			seenRepos[repo] = struct{}{}
			repos = append(repos, repo)
		}
	}
	domains := make([]string, 0, len(input.AllowedWebDomains))
	seenDomains := make(map[string]struct{}, len(input.AllowedWebDomains))
	for _, raw := range input.AllowedWebDomains {
		domain, ok := normalizeWebDomain(raw)
		if !ok {
			return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
		}
		if _, dup := seenDomains[domain]; !dup {
			seenDomains[domain] = struct{}{}
			domains = append(domains, domain)
		}
	}
	exts := make([]string, 0, len(input.BlockedExtensions))
	seenExts := make(map[string]struct{}, len(input.BlockedExtensions))
	for _, raw := range input.BlockedExtensions {
		ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(raw), "."))
		if !extensionPattern.MatchString(ext) {
			return UpdateWikiDevSourcePolicyInput{}, ErrInvalidInput
		}
		if _, dup := seenExts[ext]; !dup {
			seenExts[ext] = struct{}{}
			exts = append(exts, ext)
		}
	}
	return UpdateWikiDevSourcePolicyInput{
		EnabledKinds:            kinds,
		AllowedGitHubRepos:      repos,
		AllowedWebDomains:       domains,
		BlockedExtensions:       exts,
		MaxContentBytes:         input.MaxContentBytes,
		MinProseBytes:           input.MinProseBytes,
		RequireFinalizedReports: input.RequireFinalizedReports,
	}, nil
}

func normalizeGitHubRepo(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	cleaned = strings.TrimPrefix(cleaned, "https://github.com/")
	cleaned = strings.TrimPrefix(cleaned, "http://github.com/")
	cleaned = strings.TrimSuffix(cleaned, ".git")
	cleaned = strings.Trim(cleaned, "/")
	if len(cleaned) < 3 || len(cleaned) > 200 || !githubRepoPattern.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func normalizeWebDomain(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if strings.Contains(cleaned, "://") {
		if parsed, err := url.Parse(cleaned); err == nil && parsed.Hostname() != "" {
			cleaned = strings.ToLower(parsed.Hostname())
		}
	}
	cleaned = strings.TrimPrefix(cleaned, ".")
	cleaned = strings.TrimSuffix(cleaned, ".")
	if len(cleaned) == 0 || len(cleaned) > 253 || !webDomainPattern.MatchString(cleaned) {
		return "", false
	}
	return cleaned, true
}

func parseAllowedWebClipURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 {
		return nil, ErrInvalidInput
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, ErrInvalidInput
	}
	scheme := strings.ToLower(parsed.Scheme)
	if (scheme != "http" && scheme != "https") || parsed.Hostname() == "" {
		return nil, ErrInvalidInput
	}
	parsed.Fragment = ""
	return parsed, nil
}

func matchesAllowedDomain(host string, allowed []string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, entry := range allowed {
		entry = strings.ToLower(strings.TrimPrefix(strings.TrimSuffix(entry, "."), "."))
		if host == entry || strings.HasSuffix(host, "."+entry) {
			return true
		}
	}
	return false
}

func lowerFilenameExtension(filename string) string {
	base := path.Base(strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/"))
	if base == "" || base == "." || base == "/" {
		return ""
	}
	dot := strings.LastIndexByte(base, '.')
	if dot <= 0 || dot == len(base)-1 {
		return ""
	}
	return strings.ToLower(base[dot+1:])
}

func isBlockedDevExtension(ext string, kind WikiDevSourceKind, customBlocked []string) bool {
	if slices.Contains(customBlocked, ext) {
		return true
	}
	if _, blocked := defaultBlockedDevExtensions[ext]; blocked {
		return true
	}
	if kind == WikiDevSourceAgentReport {
		switch ext {
		case "md", "markdown", "txt":
			return false
		default:
			return true
		}
	}
	return false
}

func isUnfinalizedAgentReport(finalized *bool, filename, content string) bool {
	if finalized != nil && !*finalized {
		return true
	}
	if filename != "" && draftFilenameTokenPattern.MatchString(path.Base(filename)) {
		return true
	}
	if match := yamlFrontmatterPattern.FindStringSubmatch(content); len(match) == 2 {
		if draftFrontmatterPattern.MatchString(match[1]) {
			return true
		}
	}
	return false
}

func looksLikeRawPatchOrDiff(content string) bool {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	var nonEmpty, diffLines int
	hasGitDiffHeader := false
	hasHunkHeader := false
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		nonEmpty++
		switch {
		case strings.HasPrefix(line, "diff --git "):
			hasGitDiffHeader = true
			diffLines++
		case strings.HasPrefix(line, "@@ ") && strings.Contains(line[3:], "@@"):
			hasHunkHeader = true
			diffLines++
		case strings.HasPrefix(line, "+++ "), strings.HasPrefix(line, "--- "),
			strings.HasPrefix(line, "index "), strings.HasPrefix(line, "+"), strings.HasPrefix(line, "-"):
			diffLines++
		}
	}
	if nonEmpty == 0 {
		return false
	}
	if hasGitDiffHeader && hasHunkHeader && diffLines*2 >= nonEmpty {
		return true
	}
	return hasHunkHeader && nonEmpty >= 6 && diffLines*3 >= nonEmpty*2
}

func normalizeWebClipText(raw string) string {
	text := strings.ReplaceAll(raw, "\r\n", "\n")
	if strings.Contains(text, "<") && strings.Contains(text, ">") {
		text = scriptStyleBlockPattern.ReplaceAllString(text, "\n")
		text = devSourceHTMLTagPattern.ReplaceAllString(text, " ")
		text = html.UnescapeString(text)
	}
	rawLines := strings.Split(text, "\n")
	cleaned := make([]string, 0, len(rawLines))
	blankStreak := 0
	for _, line := range rawLines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			blankStreak++
			if blankStreak <= 1 && len(cleaned) > 0 {
				cleaned = append(cleaned, "")
			}
			continue
		}
		blankStreak = 0
		cleaned = append(cleaned, trimmed)
	}
	return strings.TrimSpace(strings.Join(cleaned, "\n"))
}

func countSubstantiveProseBytes(text string) int {
	withoutFrontmatter := yamlFrontmatterPattern.ReplaceAllString(text, "")
	withoutFences := markdownFencePattern.ReplaceAllString(withoutFrontmatter, " ")
	var count int
	for _, r := range withoutFences {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			count += utf8.RuneLen(r)
		}
	}
	return count
}

func buildDevSourceKey(kind WikiDevSourceKind, rawKey string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(rawKey)))
	slug := slugifyFilename(rawKey)
	if len(slug) > 48 {
		slug = slug[:48]
	}
	digest := hex.EncodeToString(sum[:8])
	if slug == "" {
		return fmt.Sprintf("dev:%s:%s", kind, digest)
	}
	return fmt.Sprintf("dev:%s:%s-%s", kind, slug, digest)
}

func safeDevMarkdownFilename(provided, fallbackStem string) string {
	base := path.Base(strings.ReplaceAll(strings.TrimSpace(provided), "\\", "/"))
	if base != "" && base != "." && base != ".." && base != "/" && !strings.ContainsAny(base, "/\\\x00") {
		ext := lowerFilenameExtension(base)
		if ext == "md" || ext == "markdown" {
			return truncateFilename(base)
		}
		stem := strings.TrimSuffix(base, "."+ext)
		if stem != "" {
			return truncateFilename(stem + ".md")
		}
	}
	stem := slugifyFilename(fallbackStem)
	if stem == "" {
		stem = "dev-source"
	}
	return truncateFilename(stem + ".md")
}

func slugifyFilename(value string) string {
	lower := strings.ToLower(strings.TrimSpace(value))
	slug := nonSlugPattern.ReplaceAllString(lower, "-")
	return strings.Trim(slug, "-")
}

func truncateFilename(name string) string {
	if len(name) <= 180 {
		return name
	}
	return name[:177] + ".md"
}

func cleanStringList(items []string, maxItems, maxRunes int) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		if len(out) >= maxItems {
			break
		}
		trimmed := strings.TrimSpace(item)
		if trimmed == "" || !utf8.ValidString(trimmed) || hasDisallowedControlChars(trimmed, false) || utf8.RuneCountInString(trimmed) > maxRunes {
			continue
		}
		out = append(out, trimmed)
	}
	return out
}

func hasDisallowedControlChars(value string, allowNewline bool) bool {
	for _, r := range value {
		if r == 0x7f {
			return true
		}
		if r < 0x20 {
			if allowNewline && (r == '\n' || r == '\t' || r == '\r') {
				continue
			}
			return true
		}
	}
	return false
}

func nonNilStrings(items []string) []string {
	if items == nil {
		return []string{}
	}
	return items
}
