package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxKnowledgeTitleRunes   = 200
	maxKnowledgeContentRunes = 8000
	maxKnowledgeLabelRunes   = 200
	maxKnowledgeWikiKeyRunes = 512
)

// ListHelperKnowledgeSources lists curated notes, linked Documents, and
// explicitly attached Personal Wiki pages scoped to one Helper.
func (s *Service) ListHelperKnowledgeSources(
	ctx context.Context,
	accountID, tenantID, actorID string,
) (httpapi.HelperKnowledgeSourceListResponse, error) {
	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.HelperKnowledgeSourceListResponse{}, err
	}
	defer tx.Rollback(ctx)

	_, _, err = checkVisibleHelper(ctx, queries, accountID, tenantID, actorID)
	if err != nil {
		return httpapi.HelperKnowledgeSourceListResponse{}, err
	}
	rows, err := queries.ListAgentKnowledgeSources(ctx, store.ListAgentKnowledgeSourcesParams{
		TenantID: tenantID, AgentActorID: actorID, RowLimit: 100,
	})
	if err != nil {
		return httpapi.HelperKnowledgeSourceListResponse{}, err
	}
	items := make([]httpapi.HelperKnowledgeSource, 0, len(rows))
	for _, row := range rows {
		items = append(items, knowledgeSourceModel(row))
	}
	return httpapi.HelperKnowledgeSourceListResponse{Items: items}, nil
}

// CreateHelperKnowledgeSource attaches one curated note, authorized Document,
// or Sponsor-owned single Personal Wiki page to an active Helper.
func (s *Service) CreateHelperKnowledgeSource(
	ctx context.Context,
	accountID, tenantID, actorID, key string,
	request httpapi.HelperKnowledgeSourceCreateRequest,
) (idempotency.Result, error) {
	if strings.TrimSpace(key) == "" {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	idemKey := idempotency.AccountKey(accountID, "createHelperKnowledge:"+tenantID+":"+actorID, key)
	requestHash := idempotency.HashRequest(request)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return idempotency.Result{}, err
	}
	record, found, err := lookupIdempotentRecord(ctx, tx, idemKey, requestHash)
	if isIdempotencyConflict(err) {
		return idempotency.Result{}, idempotency.ErrConflict
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if found {
		if err := tx.Commit(ctx); err != nil {
			return idempotency.Result{}, err
		}
		return idempotentReplay(record), nil
	}

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if reg.CreatedByActorID != caller.ID {
		return idempotency.Result{}, collaboration.ErrAgentSponsorRequired
	}
	if reg.Status != "active" {
		return idempotency.Result{}, ErrAgentUpdateUnavailable
	}

	provenance := strings.TrimSpace(optionalString(request.ProvenanceLabel))
	if !utf8.ValidString(provenance) || utf8.RuneCountInString(provenance) > maxKnowledgeLabelRunes {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	title := strings.TrimSpace(optionalString(request.Title))
	if !utf8.ValidString(title) || utf8.RuneCountInString(title) > maxKnowledgeTitleRunes {
		return idempotency.Result{}, ErrHelperInvalidInput
	}

	params := store.CreateAgentKnowledgeSourceParams{
		ID:               idgen.New("aks"),
		TenantID:         tenantID,
		AgentActorID:     actorID,
		SourceKind:       string(request.SourceKind),
		ProvenanceLabel:  provenance,
		CreatedByActorID: caller.ID,
	}

	switch request.SourceKind {
	case httpapi.HelperKnowledgeSourceKindNote:
		if request.DocumentId != nil || request.WikiPageKey != nil {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		content := strings.TrimSpace(optionalString(request.Content))
		if title == "" || content == "" || !utf8.ValidString(content) || utf8.RuneCountInString(content) > maxKnowledgeContentRunes {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		params.Title = title
		params.Content = content
	case httpapi.HelperKnowledgeSourceKindDocument:
		if request.DocumentId == nil || strings.TrimSpace(*request.DocumentId) == "" || request.WikiPageKey != nil {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		doc, docErr := queries.GetAuthorizedDocumentForHelperKnowledge(ctx, store.GetAuthorizedDocumentForHelperKnowledgeParams{
			AccountID:  accountID,
			DocumentID: strings.TrimSpace(*request.DocumentId),
			TenantID:   tenantID,
		})
		if errors.Is(docErr, pgx.ErrNoRows) {
			return idempotency.Result{}, ErrHelperNotFound
		}
		if docErr != nil {
			return idempotency.Result{}, docErr
		}
		if title == "" {
			title = truncateKnowledgeExcerpt(doc.Title, maxKnowledgeTitleRunes)
		}
		params.Title = title
		params.DocumentID = textValue(doc.ID)
	case httpapi.HelperKnowledgeSourceKindWikiPage:
		if request.WikiPageKey == nil || request.DocumentId != nil {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		pageKey := strings.ToLower(strings.TrimSpace(*request.WikiPageKey))
		if pageKey == "" || utf8.RuneCountInString(pageKey) > maxKnowledgeWikiKeyRunes ||
			strings.Contains(pageKey, "*") || strings.Contains(pageKey, "..") {
			return idempotency.Result{}, ErrHelperInvalidInput
		}
		page, pageErr := queries.GetSponsorWikiPageForHelperKnowledge(ctx, store.GetSponsorWikiPageForHelperKnowledgeParams{
			TenantID:     tenantID,
			OwnerActorID: caller.ID,
			PageKey:      pageKey,
		})
		if errors.Is(pageErr, pgx.ErrNoRows) {
			return idempotency.Result{}, ErrHelperNotFound
		}
		if pageErr != nil {
			return idempotency.Result{}, pageErr
		}
		if title == "" {
			title = truncateKnowledgeExcerpt(page.Title, maxKnowledgeTitleRunes)
		}
		params.Title = title
		params.WikiPageKey = textValue(page.PageKey)
	default:
		return idempotency.Result{}, ErrHelperInvalidInput
	}

	created, err := insertKnowledgeSource(ctx, queries, params)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return idempotency.Result{}, ErrHelperKnowledgeDuplicate
		}
		return idempotency.Result{}, err
	}
	model := knowledgeSourceModel(created)
	body, err := json.Marshal(model)
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, requestHash, idempotency.Record{
		ResourceID: created.ID, Status: http.StatusCreated, Body: body,
	}); err != nil {
		return idempotency.Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}
	return idempotency.Result{Status: http.StatusCreated, Body: body}, nil
}

// DeleteHelperKnowledgeSource detaches a single knowledge source from an active
// Sponsor-owned Helper without deleting the underlying Document or Wiki page.
func (s *Service) DeleteHelperKnowledgeSource(
	ctx context.Context,
	accountID, tenantID, actorID, sourceID string,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrHelperNotFound
	}
	if err != nil {
		return err
	}
	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return ErrHelperNotFound
	}
	if err != nil {
		return err
	}
	if reg.CreatedByActorID != caller.ID {
		return collaboration.ErrAgentSponsorRequired
	}
	if reg.Status != "active" {
		return ErrAgentUpdateUnavailable
	}
	deleted, err := queries.DeleteAgentKnowledgeSource(ctx, store.DeleteAgentKnowledgeSourceParams{
		ID: sourceID, TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return err
	}
	if deleted != 1 {
		return ErrHelperNotFound
	}
	return tx.Commit(ctx)
}

func knowledgeSourceModel(row store.AgentKnowledgeSource) httpapi.HelperKnowledgeSource {
	item := httpapi.HelperKnowledgeSource{
		Id:           row.ID,
		AgentActorId: row.AgentActorID,
		SourceKind:   httpapi.HelperKnowledgeSourceKind(row.SourceKind),
		Title:        row.Title,
		CreatedAt:    row.CreatedAt.Time,
		UpdatedAt:    row.UpdatedAt.Time,
	}
	if row.SourceKind == string(httpapi.HelperKnowledgeSourceKindNote) && row.Content != "" {
		content := row.Content
		item.Content = &content
	}
	if row.DocumentID.Valid && row.DocumentID.String != "" {
		docID := row.DocumentID.String
		item.DocumentId = &docID
	}
	if row.WikiPageKey.Valid && row.WikiPageKey.String != "" {
		pageKey := row.WikiPageKey.String
		item.WikiPageKey = &pageKey
	}
	if row.ProvenanceLabel != "" {
		label := row.ProvenanceLabel
		item.ProvenanceLabel = &label
	}
	if row.SourceHandoffID.Valid && row.SourceHandoffID.String != "" {
		hid := row.SourceHandoffID.String
		item.SourceHandoffId = &hid
	}
	if row.SourceAgentActorID.Valid && row.SourceAgentActorID.String != "" {
		sid := row.SourceAgentActorID.String
		item.SourceAgentActorId = &sid
	}
	if row.SourceWorkItemID.Valid && row.SourceWorkItemID.String != "" {
		wid := row.SourceWorkItemID.String
		item.SourceWorkItemId = &wid
	}
	return item
}
