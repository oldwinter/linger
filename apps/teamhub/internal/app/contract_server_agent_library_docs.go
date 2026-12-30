package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/keywordsearch"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentLibraryDocsDefaultLimit    = 50
	agentLibraryDocsMaxLimit        = 100
	agentLibraryDocsMaxCursorBytes  = 4096
	agentLibraryDocsMaxRationaleLen = 240
)

type agentLibraryDocsService interface {
	Search(ctx context.Context, input document.SearchInput) (document.Page[document.Document], error)
	GetStorageSummary(ctx context.Context, input document.StorageSummaryInput) (document.StorageSummary, error)
	ListTrash(ctx context.Context, input document.ListTrashInput) (document.TrashPage, error)
	PlanMoveLibraryDocumentsToTrash(ctx context.Context, input document.PlanMoveLibraryDocumentsToTrashInput) (document.LibraryTrashMovePlan, error)
	MoveAgentLibraryDocumentsToTrash(ctx context.Context, input document.MoveAgentLibraryDocumentsToTrashInput) (document.MoveAgentLibraryDocumentsToTrashResult, error)
	InspectLibraryTrashRestoreDocument(ctx context.Context, input document.InspectLibraryTrashRestoreInput) (document.LibraryTrashRestorePlan, error)
	RestoreAgentLibraryTrashDocument(ctx context.Context, input document.RestoreAgentLibraryTrashInput) (document.RestoreAgentLibraryTrashResult, error)
	PlanPurgeTrash(ctx context.Context, input document.PlanPurgeTrashInput) (document.PurgeTrashPlan, error)
	PurgeTrash(ctx context.Context, input document.PurgeTrashInput) (document.PurgeTrashResult, error)
}

var _ agentLibraryDocsService = (*document.Service)(nil)

func (a *App) libraryDocsService() agentLibraryDocsService {
	if a.agentLibraryDocs != nil {
		return a.agentLibraryDocs
	}
	if a.documents != nil {
		return a.documents
	}
	return nil
}

func (a *App) requireLibraryDocsService(c *gin.Context) (agentLibraryDocsService, bool) {
	svc := a.libraryDocsService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Library Document service is unavailable")
		return nil, false
	}
	return svc, true
}

func (a *App) searchAgentLibraryDocuments(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_docs_search", "Library Document search")
	if !ok {
		return
	}
	input, ok := a.parseAgentLibrarySearchInput(c, ownerAccountID, auth.TenantID)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}
	page, err := svc.Search(c.Request.Context(), input)
	if a.writeAgentLibraryDocsError(c, "search agent Library Documents", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentLibrarySearchPage(page))
}

func (a *App) getAgentLibraryStorageSummary(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_storage_summary", "Library Storage summary")
	if !ok {
		return
	}
	if !a.validateAgentLibraryQueryParams(c, nil) {
		return
	}
	if !validAgentGalleryOpaqueID(auth.TenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Storage summary requires a bound Tenant")
		return
	}
	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}
	// Hard invariant: never expose host-wide PostgreSQL database size or
	// single-vs-multi-tenant host topology to Agents.
	summary, err := svc.GetStorageSummary(c.Request.Context(), document.StorageSummaryInput{
		AccountID:           ownerAccountID,
		TenantID:            auth.TenantID,
		IncludeDatabaseSize: false,
	})
	if a.writeAgentLibraryDocsError(c, "get agent Library Storage summary", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentLibraryStorageSummary(summary))
}

func (a *App) listAgentLibraryTrash(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "library_trash_list", "Library Trash list")
	if !ok {
		return
	}
	input, ok := a.parseAgentLibraryTrashListInput(c, ownerAccountID, auth.TenantID)
	if !ok {
		return
	}
	svc, ok := a.requireLibraryDocsService(c)
	if !ok {
		return
	}
	page, err := svc.ListTrash(c.Request.Context(), input)
	if a.writeAgentLibraryDocsError(c, "list agent Library Trash Documents", err) {
		return
	}
	c.JSON(http.StatusOK, projectAgentLibraryTrashPage(page))
}

func (a *App) validateAgentLibraryQueryParams(c *gin.Context, allowedKeys map[string]struct{}) bool {
	queryValues := c.Request.URL.Query()
	for key, values := range queryValues {
		if !utf8.ValidString(key) || strings.ContainsRune(key, '\x00') {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library query parameters contain invalid characters")
			return false
		}
		folded := strings.ToLower(key)
		if folded == "tenant_id" || folded == "account_id" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Caller-supplied "+folded+" is not allowed")
			return false
		}
		if allowedKeys != nil {
			if _, ok := allowedKeys[key]; !ok {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library query contains an unknown parameter")
				return false
			}
		} else {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Storage summary does not accept query parameters")
			return false
		}
		if len(values) > 1 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, key+" must be specified at most once")
			return false
		}
		for _, value := range values {
			if !utf8.ValidString(value) || strings.ContainsRune(value, '\x00') {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library query parameters contain invalid characters")
				return false
			}
		}
	}
	return true
}

func (a *App) parseAgentLibrarySearchInput(c *gin.Context, ownerAccountID, tenantID string) (document.SearchInput, bool) {
	if !validAgentGalleryOpaqueID(tenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Document search requires a bound Tenant")
		return document.SearchInput{}, false
	}
	allowed := map[string]struct{}{"q": {}, "cursor": {}, "limit": {}}
	if !a.validateAgentLibraryQueryParams(c, allowed) {
		return document.SearchInput{}, false
	}
	queryValues := c.Request.URL.Query()
	var (
		rawQuery string
		cursor   string
		limit    = agentLibraryDocsDefaultLimit
	)
	if rawParams, exists := c.Get(contractParamsKey); exists {
		params := rawParams.(teamhubagentapi.SearchAgentLibraryDocumentsParams)
		rawQuery = params.Q
		if params.Cursor != nil {
			cursor = *params.Cursor
		}
		if params.Limit != nil {
			limit = *params.Limit
		}
	} else {
		rawQuery = queryValues.Get("q")
		cursor = queryValues.Get("cursor")
		if rawLimit, present := queryValues["limit"]; present {
			parsed, err := strconv.Atoi(rawLimit[0])
			if err != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
				return document.SearchInput{}, false
			}
			limit = parsed
		}
	}
	normalized, ok := keywordsearch.Normalize(rawQuery, keywordsearch.HumanQueryChars)
	if !ok {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "q must be 1 to 200 valid UTF-8 characters without NUL bytes")
		return document.SearchInput{}, false
	}
	if _, present := queryValues["cursor"]; present && (cursor == "" || len(cursor) > agentLibraryDocsMaxCursorBytes) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 4096 bytes")
		return document.SearchInput{}, false
	}
	if cursor != "" && len(cursor) > agentLibraryDocsMaxCursorBytes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 4096 bytes")
		return document.SearchInput{}, false
	}
	if limit < 1 || limit > agentLibraryDocsMaxLimit {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 100")
		return document.SearchInput{}, false
	}
	return document.SearchInput{
		AccountID: ownerAccountID,
		TenantID:  tenantID,
		Query:     normalized,
		Cursor:    cursor,
		Limit:     limit,
	}, true
}

func (a *App) parseAgentLibraryTrashListInput(c *gin.Context, ownerAccountID, tenantID string) (document.ListTrashInput, bool) {
	if !validAgentGalleryOpaqueID(tenantID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Library Trash list requires a bound Tenant")
		return document.ListTrashInput{}, false
	}
	allowed := map[string]struct{}{"cursor": {}, "limit": {}}
	if !a.validateAgentLibraryQueryParams(c, allowed) {
		return document.ListTrashInput{}, false
	}
	queryValues := c.Request.URL.Query()
	var (
		cursor string
		limit  = agentLibraryDocsDefaultLimit
	)
	if rawParams, exists := c.Get(contractParamsKey); exists {
		params := rawParams.(teamhubagentapi.ListAgentLibraryTrashParams)
		if params.Cursor != nil {
			cursor = *params.Cursor
		}
		if params.Limit != nil {
			limit = *params.Limit
		}
	} else {
		cursor = queryValues.Get("cursor")
		if rawLimit, present := queryValues["limit"]; present {
			parsed, err := strconv.Atoi(rawLimit[0])
			if err != nil {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be an integer between 1 and 100")
				return document.ListTrashInput{}, false
			}
			limit = parsed
		}
	}
	if _, present := queryValues["cursor"]; present && (cursor == "" || len(cursor) > agentLibraryDocsMaxCursorBytes) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 4096 bytes")
		return document.ListTrashInput{}, false
	}
	if cursor != "" && len(cursor) > agentLibraryDocsMaxCursorBytes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor must be 1 to 4096 bytes")
		return document.ListTrashInput{}, false
	}
	if limit < 1 || limit > agentLibraryDocsMaxLimit {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 100")
		return document.ListTrashInput{}, false
	}
	return document.ListTrashInput{
		AccountID: ownerAccountID,
		TenantID:  tenantID,
		Cursor:    cursor,
		Limit:     limit,
	}, true
}

// decodeAgentLibraryJSONObject enforces strict token-level JSON object parsing:
// rejects non-object top-level JSON, trailing tokens, duplicate or
// case-folded-duplicate keys, unknown or wrong-case keys, explicit null at any
// nesting depth, forbidden execution-authority claims, NUL bytes, invalid
// UTF-8, and oversized bodies.
func (a *App) decodeAgentLibraryJSONObject(c *gin.Context, allowedKeys map[string]struct{}, target any) bool {
	if c.Request == nil || c.Request.Body == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, agentregistry.AgentRequestMaxBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Request body exceeds maximum allowed size")
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body could not be read")
		return false
	}
	if !utf8.Valid(data) || jsonContainsNUL(data) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body contains invalid characters")
		return false
	}
	tokDec := json.NewDecoder(bytes.NewReader(data))
	openTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '{' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	seenKeys := make(map[string]struct{}, len(allowedKeys))
	seenFolded := make(map[string]struct{}, len(allowedKeys))
	for tokDec.More() {
		keyTok, err := tokDec.Token()
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
			return false
		}
		key, ok := keyTok.(string)
		if !ok {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
			return false
		}
		folded := strings.ToLower(key)
		for _, forbidden := range agentExecutionClaimKeys {
			if folded == forbidden {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent commands cannot supply execution authority: "+forbidden)
				return false
			}
		}
		if _, allowed := allowedKeys[key]; !allowed {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request contains an unknown or improperly cased field")
			return false
		}
		if _, dup := seenKeys[key]; dup {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request contains duplicate fields")
			return false
		}
		if _, dupFold := seenFolded[folded]; dupFold {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request contains duplicate fields")
			return false
		}
		seenKeys[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		var rawVal json.RawMessage
		if err := tokDec.Decode(&rawVal); err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
			return false
		}
		if jsonValueContainsNull(rawVal) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request fields must not be null")
			return false
		}
	}
	closeTok, err := tokDec.Token()
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
		return false
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
		return false
	}
	if _, err := tokDec.Token(); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}

	typedDec := json.NewDecoder(bytes.NewReader(data))
	typedDec.DisallowUnknownFields()
	if err := typedDec.Decode(target); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library request body is invalid")
		return false
	}
	if err := typedDec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}
	return true
}

func jsonValueContainsNull(raw []byte) bool {
	dec := json.NewDecoder(bytes.NewReader(raw))
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return false
		}
		if err != nil {
			return true
		}
		if tok == nil {
			return true
		}
	}
}

func sanitizeAgentLibraryText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	cleaned := typedcard.StripControlAndBidi(strings.ToValidUTF8(raw, ""))
	cleaned = SanitizeAgentSensitiveText(cleaned)
	cleaned = typedcard.StripControlAndBidi(cleaned)
	collapsed := strings.Join(strings.Fields(cleaned), " ")
	return truncateRunesStr(collapsed, maxRunes)
}

func clampNonNegativeInt(v int) int {
	if v < 0 {
		return 0
	}
	return v
}

func clampNonNegativeInt64(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func projectAgentLibraryActor(actor document.Actor) teamhubagentapi.AgentLibraryActor {
	kind := teamhubagentapi.AgentLibraryActorKindHuman
	if actor.Kind == "agent" {
		kind = teamhubagentapi.AgentLibraryActorKindAgent
	}
	return teamhubagentapi.AgentLibraryActor{
		Id:          actor.ID,
		Kind:        kind,
		DisplayName: sanitizeAgentLibraryText(actor.DisplayName, 120),
	}
}

func projectAgentLibrarySearchPage(page document.Page[document.Document]) teamhubagentapi.AgentLibraryDocumentSearchResponse {
	items := make([]teamhubagentapi.AgentLibrarySearchDocument, 0, len(page.Items))
	for _, item := range page.Items {
		sources := make([]teamhubagentapi.AgentLibraryDocumentSource, 0, len(item.From))
		for _, src := range item.From {
			mapped := teamhubagentapi.AgentLibraryDocumentSource{
				BindingKind: sanitizeAgentLibraryText(src.BindingKind, 64),
				ContextId:   src.ContextID,
				Label:       sanitizeAgentLibraryText(src.Label, 200),
			}
			if cleanKey := sanitizeAgentLibraryText(src.PageKey, 256); cleanKey != "" {
				mapped.PageKey = &cleanKey
			}
			sources = append(sources, mapped)
		}
		var searchMatch *teamhubagentapi.AgentLibrarySearchMatch
		if item.SearchMatch != nil {
			m := &teamhubagentapi.AgentLibrarySearchMatch{
				BodyIndexStatus: sanitizeAgentLibraryText(item.SearchMatch.BodyIndexStatus, 64),
			}
			if cleanSnippet := sanitizeAgentLibraryText(item.SearchMatch.BodySnippet, 500); cleanSnippet != "" {
				m.BodySnippet = &cleanSnippet
			}
			searchMatch = m
		}
		items = append(items, teamhubagentapi.AgentLibrarySearchDocument{
			Id:                   item.ID,
			Title:                sanitizeAgentLibraryText(item.Title, 255),
			Format:               sanitizeAgentLibraryText(item.Format, 64),
			RepresentationFormat: sanitizeAgentLibraryText(item.RepresentationFormat, 120),
			SizeBytes:            clampNonNegativeInt64(item.SizeBytes),
			UpdatedAt:            item.UpdatedAt.UTC(),
			Owner:                projectAgentLibraryActor(item.Owner),
			Creator:              projectAgentLibraryActor(item.Creator),
			From:                 sources,
			Capabilities: teamhubagentapi.AgentLibraryDocumentCapabilities{
				Read:         item.Capabilities.Read,
				Write:        item.Capabilities.Write,
				Manage:       item.Capabilities.Manage,
				Delete:       item.Capabilities.Delete,
				CanRestore:   item.Capabilities.CanRestore,
				Duplicate:    item.Capabilities.Duplicate,
				Export:       item.Capabilities.Export,
				Comment:      item.Capabilities.Comment,
				UseAsContext: item.Capabilities.UseAsContext,
			},
			SearchMatch: searchMatch,
		})
	}
	resp := teamhubagentapi.AgentLibraryDocumentSearchResponse{
		Items:   items,
		HasMore: page.HasMore,
	}
	if page.NextCursor != "" {
		next := page.NextCursor
		resp.NextCursor = &next
	}
	return resp
}

func projectAgentLibraryStorageScope(scope document.StorageDocumentScope) teamhubagentapi.AgentLibraryStorageScope {
	if scope == document.StorageDocumentScopeOwned {
		return teamhubagentapi.AgentLibraryStorageScopeOwned
	}
	return teamhubagentapi.AgentLibraryStorageScopeShared
}

func projectAgentLibraryStorageSummary(summary document.StorageSummary) teamhubagentapi.AgentLibraryStorageSummaryResponse {
	topDocs := make([]teamhubagentapi.AgentLibraryStorageLargeDocument, 0, len(summary.TopLargeDocuments))
	for _, doc := range summary.TopLargeDocuments {
		topDocs = append(topDocs, teamhubagentapi.AgentLibraryStorageLargeDocument{
			Id:                   doc.ID,
			Title:                sanitizeAgentLibraryText(doc.Title, 255),
			Format:               sanitizeAgentLibraryText(doc.Format, 64),
			RepresentationFormat: sanitizeAgentLibraryText(doc.RepresentationFormat, 120),
			SizeBytes:            clampNonNegativeInt64(doc.SizeBytes),
			UpdatedAt:            doc.UpdatedAt.UTC(),
			Owner:                projectAgentLibraryActor(doc.Owner),
			Scope:                projectAgentLibraryStorageScope(doc.Scope),
			Capabilities: teamhubagentapi.AgentLibraryStorageLargeDocumentCapabilities{
				Delete:     doc.Capabilities.Delete,
				CanRestore: doc.Capabilities.CanRestore,
			},
		})
	}
	byOwner := make([]teamhubagentapi.AgentLibraryStorageOwnerBreakdown, 0, len(summary.ByOwner))
	for _, owner := range summary.ByOwner {
		byOwner = append(byOwner, teamhubagentapi.AgentLibraryStorageOwnerBreakdown{
			Owner:          projectAgentLibraryActor(owner.Owner),
			Scope:          projectAgentLibraryStorageScope(owner.Scope),
			DocumentsCount: clampNonNegativeInt(owner.DocumentsCount),
			LogicalBytes:   clampNonNegativeInt64(owner.LogicalBytes),
			UniqueBytes:    clampNonNegativeInt64(owner.UniqueBytes),
		})
	}
	return teamhubagentapi.AgentLibraryStorageSummaryResponse{
		ActiveDocumentsCount: clampNonNegativeInt(summary.ActiveDocumentsCount),
		ActiveLogicalBytes:   clampNonNegativeInt64(summary.ActiveLogicalBytes),
		ActiveUniqueBytes:    clampNonNegativeInt64(summary.ActiveUniqueBytes),
		Owned: teamhubagentapi.AgentLibraryStorageScopeBreakdown{
			DocumentsCount: clampNonNegativeInt(summary.Owned.DocumentsCount),
			LogicalBytes:   clampNonNegativeInt64(summary.Owned.LogicalBytes),
			UniqueBytes:    clampNonNegativeInt64(summary.Owned.UniqueBytes),
		},
		Shared: teamhubagentapi.AgentLibraryStorageScopeBreakdown{
			DocumentsCount: clampNonNegativeInt(summary.Shared.DocumentsCount),
			LogicalBytes:   clampNonNegativeInt64(summary.Shared.LogicalBytes),
			UniqueBytes:    clampNonNegativeInt64(summary.Shared.UniqueBytes),
		},
		TrashDocumentsCount:   clampNonNegativeInt(summary.TrashDocumentsCount),
		TrashReclaimableBytes: clampNonNegativeInt64(summary.TrashReclaimableBytes),
		TrashLogicalBytes:     clampNonNegativeInt64(summary.TrashLogicalBytes),
		TrashSnapshotToken:    summary.TrashSnapshotToken,
		TopLargeDocuments:     topDocs,
		ByOwner:               byOwner,
	}
}

func projectAgentLibraryTrashPage(page document.TrashPage) teamhubagentapi.AgentLibraryTrashListResponse {
	items := make([]teamhubagentapi.AgentLibraryTrashItem, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, teamhubagentapi.AgentLibraryTrashItem{
			Id:                   item.ID,
			Title:                sanitizeAgentLibraryText(item.Title, 255),
			Format:               sanitizeAgentLibraryText(item.Format, 64),
			RepresentationFormat: sanitizeAgentLibraryText(item.RepresentationFormat, 120),
			Owner:                projectAgentLibraryActor(item.Owner),
			SizeBytes:            clampNonNegativeInt64(item.SizeBytes),
			TrashedAt:            item.TrashedAt.UTC(),
		})
	}
	resp := teamhubagentapi.AgentLibraryTrashListResponse{
		Items:            items,
		TotalCount:       clampNonNegativeInt(page.TotalCount),
		ReclaimableBytes: clampNonNegativeInt64(page.TotalSizeBytes),
		LogicalBytes:     clampNonNegativeInt64(page.LogicalSizeBytes),
		SnapshotToken:    page.SnapshotToken,
		HasMore:          page.HasMore,
	}
	if page.NextCursor != "" {
		next := page.NextCursor
		resp.NextCursor = &next
	}
	return resp
}

func (a *App) writeAgentLibraryVersionConflict(c *gin.Context, resourceLabel, currentVersion string) {
	a.log().WarnContext(
		c.Request.Context(),
		"agent_api.version_conflict",
		"request_id", requestIDOrNew(c),
		"resource", resourceLabel,
	)
	var details *teamhubagentapi.AgentApiErrorDetails
	if currentVersion != "" {
		cv := currentVersion
		details = &teamhubagentapi.AgentApiErrorDetails{CurrentStateVersion: &cv}
	}
	a.writeAgentAPIErrorWithDetails(
		c,
		http.StatusConflict,
		teamhubagentapi.AgentApiErrorCodeVersionConflict,
		resourceLabel+" state changed since the plan was computed; rerun with --dry-run to inspect the current state",
		details,
	)
}

func (a *App) writeAgentLibraryDocsError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var vcErr *document.VersionConflictError
	switch {
	case keywordsearch.TimedOut(c.Request.Context(), err):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Library Document search timed out; narrow the query and retry")
	case errors.Is(err, document.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Library Document request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Library Document resource was not found")
	case errors.As(err, &vcErr):
		a.writeAgentLibraryVersionConflict(c, "Library Trash", vcErr.CurrentStateVersion)
	case errors.Is(err, document.ErrVersionConflict), errors.Is(err, document.ErrTrashSnapshotChanged), errors.Is(err, document.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Library Trash state changed since the plan was computed; rerun with --dry-run to inspect the current state")
	case errors.Is(err, document.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "This operation_id was already used with different Library Trash input")
	case errors.Is(err, document.ErrObjectStoreUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Library storage service is temporarily unavailable")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Library Document operation could not complete")
	}
	return true
}
