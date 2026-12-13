package document

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Validation and capacity bounds for multi-agent Personal Wiki write proposals.
const (
	// MaxWikiProposalBodyBytes bounds HTTP request payloads for proposal endpoints.
	MaxWikiProposalBodyBytes = 64 << 10
	// MaxPendingWikiProposalsPerOwner caps unreviewed agent proposals per Wiki owner.
	MaxPendingWikiProposalsPerOwner = 200
	// MaxWikiProposalListLimit bounds how many proposals a single list query returns.
	MaxWikiProposalListLimit = 200
	// MaxWikiProposalTitleRunes caps the concise proposal title.
	MaxWikiProposalTitleRunes = 200
	// MaxWikiProposalContentRunes caps the submitted proposal body.
	MaxWikiProposalContentRunes = 4000
	// MaxWikiProposalDecisionNoteRunes caps the Human owner's optional decision note.
	MaxWikiProposalDecisionNoteRunes = 1000
	// MaxWikiProposalSourceRefs caps how many citations a single proposal can attach.
	MaxWikiProposalSourceRefs = 20
	// MaxWikiProposalSourceRefRunes caps each citation string length.
	MaxWikiProposalSourceRefRunes = 512
)

// WikiProposalKind classifies an Agent-submitted Personal Wiki write proposal.
type WikiProposalKind string

// Supported Personal Wiki write proposal kinds.
const (
	// WikiProposalAddFact proposes adding a cited factual claim to a Wiki page.
	WikiProposalAddFact WikiProposalKind = "add_fact"
	// WikiProposalUpdateClaim proposes revising an existing claim with newer evidence.
	WikiProposalUpdateClaim WikiProposalKind = "update_claim"
	// WikiProposalAddADR proposes recording an Architecture Decision Record entry.
	WikiProposalAddADR WikiProposalKind = "add_adr"
	// WikiProposalAddRunbook proposes recording an operational runbook procedure.
	WikiProposalAddRunbook WikiProposalKind = "add_runbook"
	// WikiProposalAddIdea proposes capturing an idea or hypothesis for tracking.
	WikiProposalAddIdea WikiProposalKind = "add_idea"
	// WikiProposalCorrection proposes fixing an inaccuracy on a Wiki page.
	WikiProposalCorrection WikiProposalKind = "correction"
)

// Valid reports whether k is a supported Personal Wiki proposal kind.
func (k WikiProposalKind) Valid() bool {
	switch k {
	case WikiProposalAddFact,
		WikiProposalUpdateClaim,
		WikiProposalAddADR,
		WikiProposalAddRunbook,
		WikiProposalAddIdea,
		WikiProposalCorrection:
		return true
	default:
		return false
	}
}

// WikiProposalStatus names the review lifecycle state of one Wiki proposal.
type WikiProposalStatus string

// Supported Personal Wiki proposal lifecycle states.
const (
	// WikiProposalPending indicates the proposal awaits Human owner review.
	WikiProposalPending WikiProposalStatus = "pending"
	// WikiProposalAccepted indicates the Human owner merged the proposal into Wiki curation.
	WikiProposalAccepted WikiProposalStatus = "accepted"
	// WikiProposalRejected indicates the Human owner declined the proposal.
	WikiProposalRejected WikiProposalStatus = "rejected"
)

// Valid reports whether s is a supported Personal Wiki proposal status.
func (s WikiProposalStatus) Valid() bool {
	return s == WikiProposalPending || s == WikiProposalAccepted || s == WikiProposalRejected
}

// WikiProposalDecision names the Human owner's review action on a pending proposal.
type WikiProposalDecision string

// Supported Human review decisions for pending Wiki proposals.
const (
	// WikiProposalDecisionAccept merges the proposal into Wiki curation annotations and queues a refresh.
	WikiProposalDecisionAccept WikiProposalDecision = "accept"
	// WikiProposalDecisionReject marks the proposal rejected without modifying Wiki curation.
	WikiProposalDecisionReject WikiProposalDecision = "reject"
)

// Valid reports whether d is a supported proposal review decision.
func (d WikiProposalDecision) Valid() bool {
	return d == WikiProposalDecisionAccept || d == WikiProposalDecisionReject
}

// WikiProposal represents one Agent-submitted Personal Wiki write proposal.
type WikiProposal struct {
	ID                  string
	TenantID            string
	OwnerActorID        string
	ProposerActorID     string
	ProposerDisplayName string
	PageKey             string
	Kind                WikiProposalKind
	Title               string
	TargetSection       string
	Content             string
	SourceRefs          []string
	Status              WikiProposalStatus
	DecisionNote        string
	DecidedByActorID    string
	DecidedAt           *time.Time
	MergedAnnotationID  string
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// CreateWikiProposalInput carries validated parameters for queueing an Agent Wiki proposal.
type CreateWikiProposalInput struct {
	TenantID        string
	OwnerActorID    string
	ProposerActorID string
	PageKey         string
	Kind            WikiProposalKind
	Title           string
	TargetSection   string
	Content         string
	SourceRefs      []string
}

// ListWikiProposalsInput filters listed Wiki proposals for one signed-in Human.
type ListWikiProposalsInput struct {
	Status  WikiProposalStatus
	PageKey string
}

// ListWikiProposalsResult returns proposals and the owner's current pending count.
type ListWikiProposalsResult struct {
	Items        []WikiProposal
	PendingCount int
}

// DecideWikiProposalInput records the Human owner's accept/reject decision.
type DecideWikiProposalInput struct {
	ProposalID   string
	Decision     WikiProposalDecision
	DecisionNote string
}

// DecideWikiProposalResult returns the decided proposal, optional merged annotation,
// and whether a targeted incremental Wiki refresh was queued.
type DecideWikiProposalResult struct {
	Proposal      WikiProposal
	Annotation    *WikiPageAnnotation
	RefreshQueued bool
}

// NormalizeWikiProposalInput validates and canonicalizes a proposal creation payload.
func NormalizeWikiProposalInput(input CreateWikiProposalInput) (CreateWikiProposalInput, error) {
	if !wikiCandidateIDPattern.MatchString(strings.TrimSpace(input.TenantID)) ||
		!wikiCandidateIDPattern.MatchString(strings.TrimSpace(input.OwnerActorID)) ||
		!wikiCandidateIDPattern.MatchString(strings.TrimSpace(input.ProposerActorID)) {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	pageKey, err := NormalizeWikiPageKey(input.PageKey)
	if err != nil {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	if !input.Kind.Valid() {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	title, err := normalizeProposalSingleLine(input.Title, 1, MaxWikiProposalTitleRunes)
	if err != nil {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	targetSection, err := normalizeAnnotationTargetSection(input.TargetSection)
	if err != nil {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	content, err := normalizeProposalMultiline(input.Content, 1, MaxWikiProposalContentRunes)
	if err != nil {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	sourceRefs, err := normalizeWikiProposalSourceRefs(input.SourceRefs)
	if err != nil {
		return CreateWikiProposalInput{}, ErrInvalidInput
	}
	return CreateWikiProposalInput{
		TenantID:        strings.TrimSpace(input.TenantID),
		OwnerActorID:    strings.TrimSpace(input.OwnerActorID),
		ProposerActorID: strings.TrimSpace(input.ProposerActorID),
		PageKey:         pageKey,
		Kind:            input.Kind,
		Title:           title,
		TargetSection:   targetSection,
		Content:         content,
		SourceRefs:      sourceRefs,
	}, nil
}

// ComposeWikiProposalAnnotation maps an accepted proposal into the high-priority
// WikiPageAnnotation kind and bounded text persisted into wiki_page_annotations.
func ComposeWikiProposalAnnotation(proposal WikiProposal) (WikiPageAnnotationKind, string) {
	annotationKind := WikiAnnotationPinnedFact
	if proposal.Kind == WikiProposalCorrection || proposal.Kind == WikiProposalUpdateClaim {
		annotationKind = WikiAnnotationCorrection
	}
	var b strings.Builder
	fmt.Fprintf(&b, "[%s] %s\n%s", proposal.Kind, strings.TrimSpace(proposal.Title), strings.TrimSpace(proposal.Content))
	if len(proposal.SourceRefs) > 0 {
		b.WriteString("\nSources: ")
		b.WriteString(strings.Join(proposal.SourceRefs, ", "))
	}
	text := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(text) <= MaxWikiAnnotationContentRunes {
		return annotationKind, text
	}
	// Preserve citations suffix when truncating long proposal bodies.
	suffix := ""
	if len(proposal.SourceRefs) > 0 {
		candidateSuffix := "\nSources: " + strings.Join(proposal.SourceRefs, ", ")
		if utf8.RuneCountInString(candidateSuffix) <= 400 {
			suffix = candidateSuffix
		}
	}
	budget := MaxWikiAnnotationContentRunes - utf8.RuneCountInString(suffix) - 1
	if budget < 32 {
		return annotationKind, truncateProposalRunes(text, MaxWikiAnnotationContentRunes)
	}
	prefix := fmt.Sprintf("[%s] %s\n%s", proposal.Kind, strings.TrimSpace(proposal.Title), strings.TrimSpace(proposal.Content))
	return annotationKind, truncateProposalRunes(prefix, budget) + "…" + suffix
}

// CreateWikiProposal queues a new Agent-submitted Personal Wiki write proposal
// for the bound Human owner to review.
func (s *Service) CreateWikiProposal(
	ctx context.Context,
	input CreateWikiProposalInput,
) (WikiProposal, error) {
	normalized, err := NormalizeWikiProposalInput(input)
	if err != nil {
		return WikiProposal{}, err
	}
	if s == nil || s.pool == nil {
		return WikiProposal{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return WikiProposal{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	pendingCount, err := queries.CountPendingWikiProposals(ctx, store.CountPendingWikiProposalsParams{
		TenantID:     normalized.TenantID,
		OwnerActorID: normalized.OwnerActorID,
	})
	if err != nil {
		return WikiProposal{}, err
	}
	if int(pendingCount) >= MaxPendingWikiProposalsPerOwner {
		return WikiProposal{}, ErrConflict
	}
	row, err := queries.CreateWikiProposal(ctx, store.CreateWikiProposalParams{
		ID:              idgen.New("wprop"),
		TenantID:        normalized.TenantID,
		OwnerActorID:    normalized.OwnerActorID,
		ProposerActorID: normalized.ProposerActorID,
		PageKey:         normalized.PageKey,
		Kind:            string(normalized.Kind),
		Title:           normalized.Title,
		TargetSection:   normalized.TargetSection,
		Content:         normalized.Content,
		SourceRefs:      normalized.SourceRefs,
	})
	if err != nil {
		return WikiProposal{}, err
	}
	proposerName := ""
	if actor, actorErr := queries.GetActor(ctx, store.GetActorParams{
		ID:       normalized.ProposerActorID,
		TenantID: normalized.TenantID,
	}); actorErr == nil {
		proposerName = actor.DisplayName
	}
	if err := tx.Commit(ctx); err != nil {
		return WikiProposal{}, err
	}
	return wikiProposalFromStoreRow(row, proposerName), nil
}

// ListWikiProposals lists Personal Wiki write proposals for the signed-in Human,
// optionally filtered by status and normalized page key.
func (s *Service) ListWikiProposals(
	ctx context.Context,
	accountID, tenantID string,
	input ListWikiProposalsInput,
) (ListWikiProposalsResult, error) {
	var filterStatus pgtype.Text
	if input.Status != "" {
		if !input.Status.Valid() {
			return ListWikiProposalsResult{}, ErrInvalidInput
		}
		filterStatus = pgtype.Text{String: string(input.Status), Valid: true}
	}
	var filterPageKey pgtype.Text
	if strings.TrimSpace(input.PageKey) != "" {
		normalized, err := NormalizeWikiPageKey(input.PageKey)
		if err != nil {
			return ListWikiProposalsResult{}, ErrInvalidInput
		}
		filterPageKey = pgtype.Text{String: normalized, Valid: true}
	}
	readOnlyTxOpts := pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	}
	tx, err := s.pool.BeginTx(ctx, readOnlyTxOpts)
	if err != nil {
		return ListWikiProposalsResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return ListWikiProposalsResult{}, err
	}
	queries := store.New(tx)
	rows, err := queries.ListWikiProposals(ctx, store.ListWikiProposalsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Status:       filterStatus,
		PageKey:      filterPageKey,
		RowLimit:     MaxWikiProposalListLimit,
	})
	if err != nil {
		return ListWikiProposalsResult{}, err
	}
	pendingCount, err := queries.CountPendingWikiProposals(ctx, store.CountPendingWikiProposalsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return ListWikiProposalsResult{}, err
	}
	items := make([]WikiProposal, 0, len(rows))
	for _, row := range rows {
		items = append(items, wikiProposalFromListRow(row))
	}
	return ListWikiProposalsResult{
		Items:        items,
		PendingCount: int(pendingCount),
	}, nil
}

// DecideWikiProposal records the signed-in Human owner's accept or reject
// decision on a pending Wiki proposal. Accepting atomically creates a
// high-priority WikiPageAnnotation and triggers a best-effort targeted
// incremental refresh for the affected page key.
func (s *Service) DecideWikiProposal(
	ctx context.Context,
	accountID, tenantID string,
	input DecideWikiProposalInput,
) (DecideWikiProposalResult, error) {
	if !wikiCandidateIDPattern.MatchString(strings.TrimSpace(input.ProposalID)) || !input.Decision.Valid() {
		return DecideWikiProposalResult{}, ErrInvalidInput
	}
	decisionNote, err := normalizeProposalMultiline(input.DecisionNote, 0, MaxWikiProposalDecisionNoteRunes)
	if err != nil {
		return DecideWikiProposalResult{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return DecideWikiProposalResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return DecideWikiProposalResult{}, err
	}
	queries := store.New(tx)
	existing, err := queries.GetWikiProposal(ctx, store.GetWikiProposalParams{
		ID:           strings.TrimSpace(input.ProposalID),
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DecideWikiProposalResult{}, ErrNotFound
	}
	if err != nil {
		return DecideWikiProposalResult{}, err
	}
	if WikiProposalStatus(existing.Status) != WikiProposalPending {
		return DecideWikiProposalResult{}, ErrConflict
	}

	nextStatus := WikiProposalRejected
	var mergedAnnotation *WikiPageAnnotation
	var mergedAnnotationID pgtype.Text
	if input.Decision == WikiProposalDecisionAccept {
		nextStatus = WikiProposalAccepted
		var annCount int
		if err := tx.QueryRow(ctx, `SELECT count(*)::int FROM wiki_page_annotations
			WHERE tenant_id=$1 AND owner_actor_id=$2`, tenantID, ownerActorID).Scan(&annCount); err != nil {
			return DecideWikiProposalResult{}, err
		}
		if annCount >= MaxWikiAnnotationsPerOwner {
			return DecideWikiProposalResult{}, ErrConflict
		}
		proposalDomain := wikiProposalFromGetRow(existing)
		annKind, annContent := ComposeWikiProposalAnnotation(proposalDomain)
		createdAnn, err := queries.CreateWikiPageAnnotation(ctx, store.CreateWikiPageAnnotationParams{
			ID:               idgen.New("wanno"),
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			PageKey:          existing.PageKey,
			Kind:             string(annKind),
			TargetSection:    existing.TargetSection,
			Content:          annContent,
			CreatedByActorID: ownerActorID,
		})
		if err != nil {
			return DecideWikiProposalResult{}, err
		}
		ann := wikiPageAnnotationFromStore(createdAnn)
		mergedAnnotation = &ann
		mergedAnnotationID = pgtype.Text{String: createdAnn.ID, Valid: true}
	}

	decided, err := queries.DecideWikiProposal(ctx, store.DecideWikiProposalParams{
		Status:             string(nextStatus),
		DecisionNote:       decisionNote,
		DecidedByActorID:   pgtype.Text{String: ownerActorID, Valid: true},
		MergedAnnotationID: mergedAnnotationID,
		ID:                 existing.ID,
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DecideWikiProposalResult{}, ErrConflict
	}
	if err != nil {
		return DecideWikiProposalResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return DecideWikiProposalResult{}, err
	}

	refreshQueued := false
	if input.Decision == WikiProposalDecisionAccept {
		_, refreshErr := s.RequestMemoryWikiRefresh(ctx, RequestMemoryWikiRefreshInput{
			TenantID:       tenantID,
			OwnerActorID:   ownerActorID,
			Date:           time.Now().UTC().Format(time.DateOnly),
			TargetPageKeys: []string{decided.PageKey},
		})
		if refreshErr == nil {
			refreshQueued = true
		} else if !errors.Is(refreshErr, ErrNotFound) {
			slog.Default().WarnContext(ctx, "document.wiki_proposal_refresh_failed",
				"tenant_id", tenantID, "owner_actor_id", ownerActorID, "proposal_id", decided.ID, "error", refreshErr)
		}
	}

	return DecideWikiProposalResult{
		Proposal:      wikiProposalFromStoreRow(decided, existing.ProposerDisplayName),
		Annotation:    mergedAnnotation,
		RefreshQueued: refreshQueued,
	}, nil
}

func normalizeProposalSingleLine(raw string, minRunes, maxRunes int) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !utf8.ValidString(trimmed) {
		return "", ErrInvalidInput
	}
	count := utf8.RuneCountInString(trimmed)
	if count < minRunes || count > maxRunes {
		return "", ErrInvalidInput
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalidInput
		}
	}
	return trimmed, nil
}

func normalizeProposalMultiline(raw string, minRunes, maxRunes int) (string, error) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if !utf8.ValidString(trimmed) {
		return "", ErrInvalidInput
	}
	count := utf8.RuneCountInString(trimmed)
	if count < minRunes || count > maxRunes {
		return "", ErrInvalidInput
	}
	for _, r := range trimmed {
		if (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f {
			return "", ErrInvalidInput
		}
	}
	return trimmed, nil
}

func normalizeWikiProposalSourceRefs(refs []string) ([]string, error) {
	if len(refs) == 0 {
		return []string{}, nil
	}
	if len(refs) > MaxWikiProposalSourceRefs {
		return nil, ErrInvalidInput
	}
	cleaned := make([]string, 0, len(refs))
	for _, raw := range refs {
		ref, err := normalizeProposalSingleLine(raw, 1, MaxWikiProposalSourceRefRunes)
		if err != nil {
			return nil, ErrInvalidInput
		}
		if !slices.Contains(cleaned, ref) {
			cleaned = append(cleaned, ref)
		}
	}
	return cleaned, nil
}

func truncateProposalRunes(text string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	var b strings.Builder
	count := 0
	for _, r := range text {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

func wikiProposalFromStoreRow(row store.WikiProposal, proposerName string) WikiProposal {
	refs := row.SourceRefs
	if refs == nil {
		refs = []string{}
	}
	var decidedAt *time.Time
	if row.DecidedAt.Valid {
		t := row.DecidedAt.Time.UTC()
		decidedAt = &t
	}
	return WikiProposal{
		ID:                  row.ID,
		TenantID:            row.TenantID,
		OwnerActorID:        row.OwnerActorID,
		ProposerActorID:     row.ProposerActorID,
		ProposerDisplayName: proposerName,
		PageKey:             row.PageKey,
		Kind:                WikiProposalKind(row.Kind),
		Title:               row.Title,
		TargetSection:       row.TargetSection,
		Content:             row.Content,
		SourceRefs:          refs,
		Status:              WikiProposalStatus(row.Status),
		DecisionNote:        row.DecisionNote,
		DecidedByActorID:    row.DecidedByActorID.String,
		DecidedAt:           decidedAt,
		MergedAnnotationID:  row.MergedAnnotationID.String,
		CreatedAt:           row.CreatedAt.Time.UTC(),
		UpdatedAt:           row.UpdatedAt.Time.UTC(),
	}
}

func wikiProposalFromListRow(row store.ListWikiProposalsRow) WikiProposal {
	refs := row.SourceRefs
	if refs == nil {
		refs = []string{}
	}
	var decidedAt *time.Time
	if row.DecidedAt.Valid {
		t := row.DecidedAt.Time.UTC()
		decidedAt = &t
	}
	return WikiProposal{
		ID:                  row.ID,
		TenantID:            row.TenantID,
		OwnerActorID:        row.OwnerActorID,
		ProposerActorID:     row.ProposerActorID,
		ProposerDisplayName: row.ProposerDisplayName,
		PageKey:             row.PageKey,
		Kind:                WikiProposalKind(row.Kind),
		Title:               row.Title,
		TargetSection:       row.TargetSection,
		Content:             row.Content,
		SourceRefs:          refs,
		Status:              WikiProposalStatus(row.Status),
		DecisionNote:        row.DecisionNote,
		DecidedByActorID:    row.DecidedByActorID.String,
		DecidedAt:           decidedAt,
		MergedAnnotationID:  row.MergedAnnotationID.String,
		CreatedAt:           row.CreatedAt.Time.UTC(),
		UpdatedAt:           row.UpdatedAt.Time.UTC(),
	}
}

func wikiProposalFromGetRow(row store.GetWikiProposalRow) WikiProposal {
	refs := row.SourceRefs
	if refs == nil {
		refs = []string{}
	}
	var decidedAt *time.Time
	if row.DecidedAt.Valid {
		t := row.DecidedAt.Time.UTC()
		decidedAt = &t
	}
	return WikiProposal{
		ID:                  row.ID,
		TenantID:            row.TenantID,
		OwnerActorID:        row.OwnerActorID,
		ProposerActorID:     row.ProposerActorID,
		ProposerDisplayName: row.ProposerDisplayName,
		PageKey:             row.PageKey,
		Kind:                WikiProposalKind(row.Kind),
		Title:               row.Title,
		TargetSection:       row.TargetSection,
		Content:             row.Content,
		SourceRefs:          refs,
		Status:              WikiProposalStatus(row.Status),
		DecisionNote:        row.DecisionNote,
		DecidedByActorID:    row.DecidedByActorID.String,
		DecidedAt:           decidedAt,
		MergedAnnotationID:  row.MergedAnnotationID.String,
		CreatedAt:           row.CreatedAt.Time.UTC(),
		UpdatedAt:           row.UpdatedAt.Time.UTC(),
	}
}
