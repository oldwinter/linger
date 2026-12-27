package document

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxWikiDisplayStateUpdates bounds a single batch display-state write.
	MaxWikiDisplayStateUpdates = 200
	// MaxWikiAnnotationsPerOwner caps active curation annotations per Wiki owner.
	MaxWikiAnnotationsPerOwner = 1000
	// MaxWikiCurationBodyBytes bounds HTTP request payloads for Wiki curation APIs.
	MaxWikiCurationBodyBytes = 256 << 10
	// MaxWikiPageKeyBytes caps normalized Wiki page key byte length.
	MaxWikiPageKeyBytes = 512
	// MaxWikiAnnotationTargetSectionRunes caps optional target section labels.
	MaxWikiAnnotationTargetSectionRunes = 200
	// MaxWikiAnnotationContentRunes caps pinned fact or correction bodies.
	MaxWikiAnnotationContentRunes = 2000
)

// WikiPageDisplayState names a Human's persisted visibility preference for one
// Personal Wiki page.
type WikiPageDisplayState string

const (
	// WikiPageDisplayKeep marks a page as explicitly kept visible.
	WikiPageDisplayKeep WikiPageDisplayState = "keep"
	// WikiPageDisplayHidden hides a page from default UI views and search.
	WikiPageDisplayHidden WikiPageDisplayState = "hidden"
	// WikiPageDisplayArchived archives a page out of active UI views and search.
	WikiPageDisplayArchived WikiPageDisplayState = "archived"
)

// Valid reports whether the display state is a supported enum member.
func (s WikiPageDisplayState) Valid() bool {
	return s == WikiPageDisplayKeep || s == WikiPageDisplayHidden || s == WikiPageDisplayArchived
}

// WikiPageDisplayStateEntry is one persisted display-state override for a page.
type WikiPageDisplayStateEntry struct {
	PageKey   string
	State     WikiPageDisplayState
	UpdatedAt time.Time
}

// WikiPageDisplayStateUpdate requests setting or clearing (when State is nil)
// one page's display state.
type WikiPageDisplayStateUpdate struct {
	PageKey string
	State   *WikiPageDisplayState
}

// WikiPageAnnotationKind classifies a human-authored Wiki curation constraint.
type WikiPageAnnotationKind string

const (
	// WikiAnnotationPinnedFact declares an authoritative fact that refreshes must preserve.
	WikiAnnotationPinnedFact WikiPageAnnotationKind = "pinned_fact"
	// WikiAnnotationCorrection overrides inaccurate automated synthesis with a human directive.
	WikiAnnotationCorrection WikiPageAnnotationKind = "correction"
	// WikiAnnotationArchiveExclude prevents automated refreshes from repopulating a page.
	WikiAnnotationArchiveExclude WikiPageAnnotationKind = "archive_exclude"
)

// Valid reports whether the annotation kind is a supported enum member.
func (k WikiPageAnnotationKind) Valid() bool {
	return k == WikiAnnotationPinnedFact || k == WikiAnnotationCorrection || k == WikiAnnotationArchiveExclude
}

// WikiPageAnnotation is a persisted human curation rule attached to a Wiki page.
type WikiPageAnnotation struct {
	ID               string
	TenantID         string
	OwnerActorID     string
	PageKey          string
	Kind             WikiPageAnnotationKind
	TargetSection    string
	Content          string
	CreatedByActorID string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// CreateWikiPageAnnotationInput validates and creates a Wiki curation annotation.
type CreateWikiPageAnnotationInput struct {
	PageKey       string
	Kind          WikiPageAnnotationKind
	TargetSection string
	Content       string
}

// UpdateWikiPageAnnotationInput updates one or more mutable fields of an annotation.
type UpdateWikiPageAnnotationInput struct {
	Kind                 *WikiPageAnnotationKind
	TargetSection        *string
	Content              *string
	ExpectedStateVersion string
}

// WikiAnnotationStateVersion computes the deterministic state version token
// for one Personal Wiki curation annotation (used for TOCTOU protection on
// update and Tier C delete confirmation execution).
func WikiAnnotationStateVersion(item WikiPageAnnotation) string {
	payload := strings.Join([]string{
		item.ID,
		item.TenantID,
		item.OwnerActorID,
		item.PageKey,
		string(item.Kind),
		item.TargetSection,
		item.Content,
		item.UpdatedAt.UTC().Format(time.RFC3339Nano),
	}, "|")
	sum := sha256.Sum256([]byte(payload))
	return "wannov1:" + hex.EncodeToString(sum[:16])
}

// NormalizeUpdateWikiPageAnnotationInput validates and normalizes all mutable
// fields of a Wiki annotation update so dry-run planning and transactional
// writes enforce identical constraints and values.
func NormalizeUpdateWikiPageAnnotationInput(input UpdateWikiPageAnnotationInput) (UpdateWikiPageAnnotationInput, error) {
	if input.Kind == nil && input.TargetSection == nil && input.Content == nil {
		return UpdateWikiPageAnnotationInput{}, ErrInvalidInput
	}
	normalized := UpdateWikiPageAnnotationInput{
		ExpectedStateVersion: input.ExpectedStateVersion,
	}
	if input.Kind != nil {
		if !input.Kind.Valid() {
			return UpdateWikiPageAnnotationInput{}, ErrInvalidInput
		}
		k := *input.Kind
		normalized.Kind = &k
	}
	if input.TargetSection != nil {
		section, err := normalizeAnnotationTargetSection(*input.TargetSection)
		if err != nil {
			return UpdateWikiPageAnnotationInput{}, ErrInvalidInput
		}
		normalized.TargetSection = &section
	}
	if input.Content != nil {
		content, err := normalizeAnnotationContent(*input.Content)
		if err != nil {
			return UpdateWikiPageAnnotationInput{}, ErrInvalidInput
		}
		normalized.Content = &content
	}
	return normalized, nil
}

// WikiCandidateAnnotation carries one curation constraint into LLM Wiki
// candidate generation.
type WikiCandidateAnnotation struct {
	ID            string
	PageKey       string
	Kind          WikiPageAnnotationKind
	TargetSection string
	Content       string
}

// NormalizeWikiPageKey converts any Wiki page path (such as `/projects/foo.md`,
// `projects/foo/index.md`, `Projects/Foo.md/`, or `projects/foo`) into its
// lowercase canonical key (`projects/foo`). It rejects path traversal,
// backslashes, control characters, degenerate `.md` stems, and empty or
// overlong keys.
func NormalizeWikiPageKey(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, '\\') {
		return "", ErrInvalidInput
	}
	for _, r := range trimmed {
		if r <= 0x1f || r == 0x7f {
			return "", ErrInvalidInput
		}
	}
	trimmed = strings.ToLower(strings.Trim(trimmed, "/"))
	if trimmed == "" || len(trimmed) > MaxWikiPageKeyBytes {
		return "", ErrInvalidInput
	}
	if trimmed == ".md" || strings.HasSuffix(trimmed, "/.md") {
		return "", ErrInvalidInput
	}
	if strings.HasSuffix(trimmed, ".md") {
		trimmed = strings.TrimRight(trimmed[:len(trimmed)-3], "/")
	}
	if strings.HasSuffix(trimmed, "/index") {
		trimmed = strings.TrimRight(trimmed[:len(trimmed)-len("/index")], "/")
	}
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" || len(trimmed) > MaxWikiPageKeyBytes {
		return "", ErrInvalidInput
	}
	for _, segment := range strings.Split(trimmed, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return "", ErrInvalidInput
		}
	}
	return trimmed, nil
}

func normalizeAnnotationTargetSection(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxWikiAnnotationTargetSectionRunes {
		return "", ErrInvalidInput
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalidInput
		}
	}
	return trimmed, nil
}

func normalizeAnnotationContent(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxWikiAnnotationContentRunes {
		return "", ErrInvalidInput
	}
	for _, r := range trimmed {
		if (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f {
			return "", ErrInvalidInput
		}
	}
	return trimmed, nil
}

// ListWikiPageDisplayStates returns all persisted display states for the
// signed-in Human's Personal Wiki in one Tenant.
func (s *Service) ListWikiPageDisplayStates(
	ctx context.Context,
	accountID, tenantID string,
) ([]WikiPageDisplayStateEntry, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return nil, err
	}
	rows, err := store.New(tx).ListWikiPageDisplayStates(ctx, store.ListWikiPageDisplayStatesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}
	return wikiDisplayStateEntriesFromRows(rows), nil
}

// PutWikiPageDisplayStates applies a batch of display-state upserts or clears
// atomically and returns the caller's updated Personal Wiki display states.
func (s *Service) PutWikiPageDisplayStates(
	ctx context.Context,
	accountID, tenantID string,
	updates []WikiPageDisplayStateUpdate,
) ([]WikiPageDisplayStateEntry, error) {
	if len(updates) == 0 || len(updates) > MaxWikiDisplayStateUpdates {
		return nil, ErrInvalidInput
	}
	normalized := make([]WikiPageDisplayStateUpdate, len(updates))
	for i, update := range updates {
		pageKey, err := NormalizeWikiPageKey(update.PageKey)
		if err != nil {
			return nil, ErrInvalidInput
		}
		if update.State != nil && !update.State.Valid() {
			return nil, ErrInvalidInput
		}
		normalized[i] = WikiPageDisplayStateUpdate{
			PageKey: pageKey,
			State:   update.State,
		}
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return nil, err
	}
	queries := store.New(tx)
	for _, update := range normalized {
		if update.State == nil {
			if err := queries.DeleteWikiPageDisplayState(ctx, store.DeleteWikiPageDisplayStateParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				PageKey:      update.PageKey,
			}); err != nil {
				return nil, err
			}
			continue
		}
		if _, err := queries.UpsertWikiPageDisplayState(ctx, store.UpsertWikiPageDisplayStateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			PageKey:      update.PageKey,
			State:        string(*update.State),
		}); err != nil {
			return nil, err
		}
	}
	rows, err := queries.ListWikiPageDisplayStates(ctx, store.ListWikiPageDisplayStatesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return wikiDisplayStateEntriesFromRows(rows), nil
}

// ListWikiPageAnnotations returns curation annotations for the signed-in
// Human's Personal Wiki, optionally scoped to one normalized page key.
func (s *Service) ListWikiPageAnnotations(
	ctx context.Context,
	accountID, tenantID, rawPageKey string,
) ([]WikiPageAnnotation, error) {
	var filterPageKey pgtype.Text
	if strings.TrimSpace(rawPageKey) != "" {
		normalized, err := NormalizeWikiPageKey(rawPageKey)
		if err != nil {
			return nil, ErrInvalidInput
		}
		filterPageKey = pgtype.Text{String: normalized, Valid: true}
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return nil, err
	}
	rows, err := store.New(tx).ListWikiPageAnnotations(ctx, store.ListWikiPageAnnotationsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		PageKey:      filterPageKey,
	})
	if err != nil {
		return nil, err
	}
	items := make([]WikiPageAnnotation, 0, len(rows))
	for _, row := range rows {
		items = append(items, wikiPageAnnotationFromStore(row))
	}
	return items, nil
}

// GetWikiPageAnnotation returns one curation annotation owned by the signed-in
// Human in one Tenant.
func (s *Service) GetWikiPageAnnotation(
	ctx context.Context,
	accountID, tenantID, annotationID string,
) (WikiPageAnnotation, error) {
	if !wikiCandidateIDPattern.MatchString(annotationID) {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	row, err := store.New(tx).GetWikiPageAnnotation(ctx, store.GetWikiPageAnnotationParams{
		ID:           annotationID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return WikiPageAnnotation{}, ErrNotFound
	}
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	return wikiPageAnnotationFromStore(row), nil
}

// CreateWikiPageAnnotation stores a new pinned fact, correction, or archive
// exclusion on one Personal Wiki page for the signed-in Human.
func (s *Service) CreateWikiPageAnnotation(
	ctx context.Context,
	accountID, tenantID string,
	input CreateWikiPageAnnotationInput,
) (WikiPageAnnotation, error) {
	pageKey, err := NormalizeWikiPageKey(input.PageKey)
	if err != nil || !input.Kind.Valid() {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	targetSection, err := normalizeAnnotationTargetSection(input.TargetSection)
	if err != nil {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	content, err := normalizeAnnotationContent(input.Content)
	if err != nil {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*)::int FROM wiki_page_annotations
		WHERE tenant_id=$1 AND owner_actor_id=$2`, tenantID, ownerActorID).Scan(&count); err != nil {
		return WikiPageAnnotation{}, err
	}
	if count >= MaxWikiAnnotationsPerOwner {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	row, err := store.New(tx).CreateWikiPageAnnotation(ctx, store.CreateWikiPageAnnotationParams{
		ID:               idgen.New("wanno"),
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		PageKey:          pageKey,
		Kind:             string(input.Kind),
		TargetSection:    targetSection,
		Content:          content,
		CreatedByActorID: ownerActorID,
	})
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return WikiPageAnnotation{}, err
	}
	return wikiPageAnnotationFromStore(row), nil
}

// UpdateWikiPageAnnotation updates an existing curation annotation owned by
// the signed-in Human, optionally enforcing ExpectedStateVersion atomically
// under a row-level FOR UPDATE lock inside the write transaction.
func (s *Service) UpdateWikiPageAnnotation(
	ctx context.Context,
	accountID, tenantID, annotationID string,
	input UpdateWikiPageAnnotationInput,
) (WikiPageAnnotation, error) {
	if !wikiCandidateIDPattern.MatchString(annotationID) {
		return WikiPageAnnotation{}, ErrInvalidInput
	}
	normalized, err := NormalizeUpdateWikiPageAnnotationInput(input)
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	updated, err := updateWikiPageAnnotationInTx(ctx, tx, accountID, tenantID, annotationID, normalized)
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return WikiPageAnnotation{}, err
	}
	return updated, nil
}

func updateWikiPageAnnotationInTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, annotationID string,
	normalized UpdateWikiPageAnnotationInput,
) (WikiPageAnnotation, error) {
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	var existing store.WikiPageAnnotation
	err = tx.QueryRow(ctx, `SELECT id, tenant_id, owner_actor_id, page_key, kind, target_section, content, created_by_actor_id, created_at, updated_at
		FROM wiki_page_annotations
		WHERE id=$1 AND tenant_id=$2 AND owner_actor_id=$3
		FOR UPDATE`, annotationID, tenantID, ownerActorID).Scan(
		&existing.ID,
		&existing.TenantID,
		&existing.OwnerActorID,
		&existing.PageKey,
		&existing.Kind,
		&existing.TargetSection,
		&existing.Content,
		&existing.CreatedByActorID,
		&existing.CreatedAt,
		&existing.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return WikiPageAnnotation{}, ErrNotFound
	}
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	if normalized.ExpectedStateVersion != "" {
		currentVersion := WikiAnnotationStateVersion(wikiPageAnnotationFromStore(existing))
		if subtle.ConstantTimeCompare([]byte(normalized.ExpectedStateVersion), []byte(currentVersion)) != 1 {
			return WikiPageAnnotation{}, ErrVersionConflict
		}
	}
	nextKind := WikiPageAnnotationKind(existing.Kind)
	if normalized.Kind != nil {
		nextKind = *normalized.Kind
	}
	nextSection := existing.TargetSection
	if normalized.TargetSection != nil {
		nextSection = *normalized.TargetSection
	}
	nextContent := existing.Content
	if normalized.Content != nil {
		nextContent = *normalized.Content
	}
	updated, err := store.New(tx).UpdateWikiPageAnnotation(ctx, store.UpdateWikiPageAnnotationParams{
		ID:            annotationID,
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		Kind:          string(nextKind),
		TargetSection: nextSection,
		Content:       nextContent,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return WikiPageAnnotation{}, ErrNotFound
	}
	if err != nil {
		return WikiPageAnnotation{}, err
	}
	return wikiPageAnnotationFromStore(updated), nil
}

// DeleteWikiPageAnnotation deletes one curation annotation owned by the
// signed-in Human.
func (s *Service) DeleteWikiPageAnnotation(
	ctx context.Context,
	accountID, tenantID, annotationID string,
) error {
	if !wikiCandidateIDPattern.MatchString(annotationID) {
		return ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	ownerActorID, err := resolveActiveHumanActorTx(ctx, tx, accountID, tenantID)
	if err != nil {
		return err
	}
	deleted, err := store.New(tx).DeleteWikiPageAnnotation(ctx, store.DeleteWikiPageAnnotationParams{
		ID:           annotationID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return err
	}
	if deleted == 0 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}

func wikiDisplayStateEntriesFromRows(rows []store.ListWikiPageDisplayStatesRow) []WikiPageDisplayStateEntry {
	entries := make([]WikiPageDisplayStateEntry, 0, len(rows))
	for _, row := range rows {
		entries = append(entries, WikiPageDisplayStateEntry{
			PageKey:   row.PageKey,
			State:     WikiPageDisplayState(row.State),
			UpdatedAt: row.UpdatedAt.Time.UTC(),
		})
	}
	return entries
}

func wikiPageAnnotationFromStore(row store.WikiPageAnnotation) WikiPageAnnotation {
	return WikiPageAnnotation{
		ID:               row.ID,
		TenantID:         row.TenantID,
		OwnerActorID:     row.OwnerActorID,
		PageKey:          row.PageKey,
		Kind:             WikiPageAnnotationKind(row.Kind),
		TargetSection:    row.TargetSection,
		Content:          row.Content,
		CreatedByActorID: row.CreatedByActorID,
		CreatedAt:        row.CreatedAt.Time.UTC(),
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}
}
