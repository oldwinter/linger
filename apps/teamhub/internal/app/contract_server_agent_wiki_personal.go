package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentWikiPreviewMaxBytes     = 256 * 1024
	agentWikiGraphMaxHTMLBytes   = 2 * 1024 * 1024
	agentWikiRefreshMaxPageKeys  = 50
	agentWikiRefreshMaxDocIDs    = 100
	agentWikiMemoryMaxLimit      = 100
	agentWikiMemoryMaxCursorSize = 1024
)

var agentMemoryEntryIDPattern = regexp.MustCompile(`^memory_[a-f0-9]{24}$`)

type agentWikiPersonalService interface {
	GetPersonalWiki(context.Context, string, string) (document.PersonalWiki, error)
	PersonalWikiPreview(context.Context, document.PersonalWiki, string) (map[string]string, error)
	RequestMemoryWikiRefresh(context.Context, document.RequestMemoryWikiRefreshInput) (document.MemoryWikiRefreshResult, error)
	ListWikiPageAnnotations(context.Context, string, string, string) ([]document.WikiPageAnnotation, error)
	GetWikiPageAnnotation(context.Context, string, string, string) (document.WikiPageAnnotation, error)
	CreateWikiPageAnnotation(context.Context, string, string, document.CreateWikiPageAnnotationInput) (document.WikiPageAnnotation, error)
	UpdateWikiPageAnnotation(context.Context, string, string, string, document.UpdateWikiPageAnnotationInput) (document.WikiPageAnnotation, error)
	DeleteWikiPageAnnotation(context.Context, string, string, string) error
}

var _ agentWikiPersonalService = (*document.Service)(nil)

type agentWikiMemoryService interface {
	GetPersonalKnowledgeGraphVisualization(ctx context.Context, tenantID, ownerActorID string) ([]byte, error)
	GetRelatedPersonalWikiPages(
		ctx context.Context,
		tenantID, ownerActorID string,
		documentID, pageKey *string,
		excludePageKeys []string,
		limit *int,
	) (memoryclient.PersonalWikiRelatedResponse, error)
	ListPersonalMemoryEntries(
		ctx context.Context,
		tenantID, ownerActorID string,
		kind, cursor *string,
		limit *int,
	) (memoryclient.MemoryEntryPage, error)
	GetPersonalMemoryEntry(ctx context.Context, tenantID, ownerActorID, entryID string) (memoryclient.MemoryEntry, error)
}

func (a *App) wikiPersonalService() agentWikiPersonalService {
	if a.agentWikiPersonal != nil {
		return a.agentWikiPersonal
	}
	if a.documents != nil {
		return a.documents
	}
	return nil
}

func (a *App) wikiMemoryService() agentWikiMemoryService {
	if a.agentWikiMemory != nil {
		return a.agentWikiMemory
	}
	if a.memory != nil {
		return a.memory
	}
	return nil
}

func (a *App) requireWikiPersonalService(c *gin.Context) (agentWikiPersonalService, bool) {
	svc := a.wikiPersonalService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Wiki service is unavailable")
		return nil, false
	}
	return svc, true
}

func (a *App) getAgentWikiStatus(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_status", "Personal Wiki")
	if !ok {
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "get agent Personal Wiki status", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentPersonalWikiStatus(wiki))
}

func (a *App) refreshAgentWiki(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_refresh", "Personal Wiki refresh")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWikiRefreshRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	pageKeys, validPages := normalizeAgentWikiStringList(req.PageKeys, agentWikiRefreshMaxPageKeys, maxWikiPageKeyChars)
	docIDs, validDocs := normalizeAgentWikiStringList(req.DocumentIds, agentWikiRefreshMaxDocIDs, 128)
	if !validPages || !validDocs {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Wiki refresh target page keys or document IDs are invalid")
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent Personal Wiki refresh", err) {
		return
	}
	date := time.Now().UTC().Format(time.DateOnly)
	if req.Date != nil {
		date = req.Date.String()
	}
	if wiki.State == "refreshing" && len(pageKeys) == 0 && len(docIDs) == 0 {
		resp := teamhubagentapi.AgentWikiRefreshResponse{
			Outcome: teamhubagentapi.AgentWikiRefreshOutcomeInProgress,
		}
		if wiki.LatestRefreshID != "" {
			id := wiki.LatestRefreshID
			resp.RefreshId = &id
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusAccepted, resp)
		return
	}
	result, err := svc.RequestMemoryWikiRefresh(c.Request.Context(), document.RequestMemoryWikiRefreshInput{
		TenantID:          wiki.TenantID,
		OwnerActorID:      wiki.OwnerActorID,
		Date:              date,
		TargetPageKeys:    pageKeys,
		TargetDocumentIDs: docIDs,
	})
	if a.writeAgentWikiRefreshError(c, "request agent Personal Wiki refresh", err) {
		return
	}
	outcome := teamhubagentapi.AgentWikiRefreshOutcome(result.Refresh.Status)
	status := http.StatusAccepted
	if outcome == teamhubagentapi.AgentWikiRefreshOutcomeAlreadyLatest ||
		outcome == teamhubagentapi.AgentWikiRefreshOutcomeNoSources {
		status = http.StatusOK
	}
	resp := teamhubagentapi.AgentWikiRefreshResponse{Outcome: outcome}
	if result.Refresh.ID != "" {
		id := result.Refresh.ID
		resp.RefreshId = &id
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(status, resp)
}

func (a *App) getAgentWikiPreview(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_preview", "Personal Wiki preview")
	if !ok {
		return
	}
	redact, allowed := a.parseAndResolveAgentRedactQuery(c, auth)
	if !allowed {
		return
	}
	refreshID := strings.TrimSpace(c.Query("refresh_id"))
	if len(refreshID) > 128 || strings.ContainsAny(refreshID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "refresh_id is invalid")
		return
	}
	svc, ok := a.requireWikiPersonalService(c)
	if !ok {
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent Personal Wiki preview", err) {
		return
	}
	if refreshID == "" {
		refreshID = wiki.LatestRefreshID
	}
	rawPages := map[string]string{}
	if refreshID != "" {
		rawPages, err = svc.PersonalWikiPreview(c.Request.Context(), wiki, refreshID)
		if a.writeAgentWikiPersonalError(c, "read agent Personal Wiki preview", err) {
			return
		}
	}
	keys := make([]string, 0, len(rawPages))
	for key := range rawPages {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	pages := make([]teamhubagentapi.AgentWikiPreviewPage, 0, len(keys))
	totalBytes := 0
	truncated := false
	for _, key := range keys {
		markdown := sanitizeAgentWikiText(rawPages[key], redact)
		size := len(markdown)
		if totalBytes > 0 && totalBytes+size > agentWikiPreviewMaxBytes {
			truncated = true
			break
		}
		if size > agentWikiPreviewMaxBytes {
			markdown = truncateRunesStr(markdown, agentWikiPreviewMaxBytes)
			truncated = true
		}
		totalBytes += len(markdown)
		pages = append(pages, teamhubagentapi.AgentWikiPreviewPage{
			PageKey:  key,
			Markdown: markdown,
			Bytes:    size,
		})
	}
	resp := teamhubagentapi.AgentWikiPreviewResponse{
		WikiState:       teamhubagentapi.AgentWikiState(wiki.State),
		PreviewRevision: wiki.PreviewRevision,
		Pages:           pages,
		Truncated:       truncated,
	}
	if refreshID != "" {
		id := refreshID
		resp.RefreshId = &id
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getAgentWikiGraph(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_graph", "Personal Knowledge Graph")
	if !ok {
		return
	}
	redact, allowed := a.parseAndResolveAgentRedactQuery(c, auth)
	if !allowed {
		return
	}
	includeHTML := false
	if raw := strings.TrimSpace(c.Query("include_html")); raw != "" {
		parsed, err := strconv.ParseBool(raw)
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "include_html must be a boolean")
			return
		}
		includeHTML = parsed
	}
	if includeHTML && (auth.AgentType != "anotherme" || auth.IsReadOnlySweep() || auth.ParticipantTaskID != "" || auth.ExternalAttribution.ExternalNonOwner) {
		a.writeAgentAPIError(
			c,
			http.StatusForbidden,
			teamhubagentapi.AgentApiErrorCodeOperationForbidden,
			"Raw Knowledge Graph HTML is forbidden in restricted Agent contexts; omit include_html or set include_html=false",
		)
		return
	}
	svc := a.wikiPersonalService()
	mem := a.wikiMemoryService()
	if svc == nil || mem == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Knowledge Graph is unavailable")
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent Personal Knowledge Graph", err) {
		return
	}
	htmlBytes, err := mem.GetPersonalKnowledgeGraphVisualization(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID)
	if errors.Is(err, memoryclient.ErrVisualizationNotFound) {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Personal Knowledge Graph has not been generated yet")
		return
	}
	if err != nil {
		if a.logger != nil {
			a.logger.Error("get agent Personal Knowledge Graph visualization", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Knowledge Graph is unavailable")
		return
	}
	if includeHTML && len(htmlBytes) > agentWikiGraphMaxHTMLBytes {
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Personal Knowledge Graph HTML exceeds maximum allowed size")
		return
	}
	payloadBytes := htmlBytes
	var htmlStr string
	if includeHTML {
		htmlStr = sanitizeAgentWikiText(string(htmlBytes), redact)
		payloadBytes = []byte(htmlStr)
	}
	sum := sha256.Sum256(payloadBytes)
	resp := teamhubagentapi.AgentWikiGraphResponse{
		Available:    true,
		ContentType:  "text/html; charset=utf-8",
		Bytes:        len(payloadBytes),
		Sha256:       hex.EncodeToString(sum[:]),
		HtmlIncluded: includeHTML,
	}
	if includeHTML {
		resp.Html = &htmlStr
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) listAgentWikiRelated(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_related", "Personal Wiki related pages")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWikiRelatedRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	docID := strings.TrimSpace(req.DocumentId)
	if !wikiDocumentIDPattern.MatchString(docID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "document_id is invalid")
		return
	}
	var pageKey *string
	if req.PageKey != nil {
		trimmed := strings.TrimSpace(*req.PageKey)
		if trimmed == "" || len(trimmed) > maxWikiPageKeyChars {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "page_key is invalid")
			return
		}
		pageKey = &trimmed
	}
	excludes, validExcludes := normalizeAgentWikiStringList(req.Exclude, maxWikiExcludeItems, maxWikiPageKeyChars)
	if !validExcludes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "exclude is invalid")
		return
	}
	var limit *int
	if req.Limit != nil {
		if *req.Limit < 1 || *req.Limit > maxWikiRelatedLimit {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 20")
			return
		}
		value := *req.Limit
		limit = &value
	}
	svc := a.wikiPersonalService()
	mem := a.wikiMemoryService()
	if svc == nil || mem == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Related Personal Wiki pages are unavailable")
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent related Personal Wiki pages", err) {
		return
	}
	result, err := mem.GetRelatedPersonalWikiPages(
		c.Request.Context(),
		wiki.TenantID,
		wiki.OwnerActorID,
		&docID,
		pageKey,
		excludes,
		limit,
	)
	if err != nil {
		if a.logger != nil {
			a.logger.Error("list agent related Personal Wiki pages", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Related Personal Wiki pages are unavailable")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentWikiRelated(result))
}

func (a *App) listAgentWikiMemory(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_memory_list", "Personal Memory")
	if !ok {
		return
	}
	redact, allowed := a.parseAndResolveAgentRedactQuery(c, auth)
	if !allowed {
		return
	}
	var kind *string
	if rawKind := strings.TrimSpace(c.Query("kind")); rawKind != "" {
		switch teamhubagentapi.AgentWikiMemoryEntryKind(rawKind) {
		case teamhubagentapi.AgentWikiMemoryEntryKindDaily,
			teamhubagentapi.AgentWikiMemoryEntryKindWeekly,
			teamhubagentapi.AgentWikiMemoryEntryKindMeeting:
			value := rawKind
			kind = &value
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "kind must be daily, weekly, or meeting")
			return
		}
	}
	var cursor *string
	if rawCursor := strings.TrimSpace(c.Query("cursor")); rawCursor != "" {
		if len(rawCursor) > agentWikiMemoryMaxCursorSize {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "cursor is too long")
			return
		}
		value := rawCursor
		cursor = &value
	}
	var limit *int
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > agentWikiMemoryMaxLimit {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Memory entry limit must be an integer between 1 and 100")
			return
		}
		limit = &parsed
	}
	svc := a.wikiPersonalService()
	mem := a.wikiMemoryService()
	if svc == nil || mem == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is unavailable")
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent Personal Memory list", err) {
		return
	}
	page, err := mem.ListPersonalMemoryEntries(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, kind, cursor, limit)
	if errors.Is(err, memoryclient.ErrMemoryEntryNotFound) {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Personal Memory was not found")
		return
	}
	if err != nil {
		if a.logger != nil {
			a.logger.Error("list agent Personal Memory entries", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is unavailable")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentWikiMemoryPage(page, redact))
}

func (a *App) getAgentWikiMemory(c *gin.Context) {
	auth, _, ownerAccountID, ok := a.authorizeUserArtifactOwnerAction(c, "wiki_memory_get", "Personal Memory")
	if !ok {
		return
	}
	redact, allowed := a.parseAndResolveAgentRedactQuery(c, auth)
	if !allowed {
		return
	}
	var req teamhubagentapi.AgentWikiMemoryGetRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	entryID := strings.TrimSpace(req.EntryId)
	if !agentMemoryEntryIDPattern.MatchString(entryID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "entry_id must match memory_<24 hex characters>")
		return
	}
	svc := a.wikiPersonalService()
	mem := a.wikiMemoryService()
	if svc == nil || mem == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is unavailable")
		return
	}
	wiki, err := svc.GetPersonalWiki(c.Request.Context(), ownerAccountID, auth.TenantID)
	if a.writeAgentWikiPersonalError(c, "authorize agent Personal Memory entry", err) {
		return
	}
	entry, err := mem.GetPersonalMemoryEntry(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, entryID)
	if errors.Is(err, memoryclient.ErrMemoryEntryNotFound) {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Personal Memory entry was not found")
		return
	}
	if err != nil {
		if a.logger != nil {
			a.logger.Error("get agent Personal Memory entry", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal Memory is unavailable")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentWikiMemoryEntry(entry, redact))
}

func normalizeAgentWikiStringList(raw *[]string, maxItems, maxBytes int) ([]string, bool) {
	if raw == nil || len(*raw) == 0 {
		return nil, true
	}
	if len(*raw) > maxItems {
		return nil, false
	}
	seen := make(map[string]struct{}, len(*raw))
	out := make([]string, 0, len(*raw))
	for _, item := range *raw {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" || len(trimmed) > maxBytes {
			return nil, false
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out, true
}

func (a *App) writeAgentWikiPersonalError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, document.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Personal Wiki request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Personal Wiki resource was not found")
	case errors.Is(err, document.ErrVersionConflict):
		a.log().WarnContext(
			c.Request.Context(),
			"agent_api.version_conflict",
			"request_id", requestIDOrNew(c),
			"resource", "Personal Wiki annotation",
		)
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Personal Wiki annotation state changed since the plan was computed; rerun with --dry-run to inspect the current state")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Personal Wiki operation could not complete")
	}
	return true
}

func (a *App) writeAgentWikiRefreshError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var oversized *document.WikiRefreshTooLargeError
	switch {
	case errors.As(err, &oversized):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, oversized.Error())
	case errors.Is(err, document.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Wiki refresh request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Personal Wiki refresh is unavailable for this Sponsor")
	case errors.Is(err, document.ErrVersionConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Wiki refresh conflicts with current state")
	case errors.Is(err, document.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Wiki refresh conflicts with an existing refresh request")
	case errors.Is(err, document.ErrObjectStoreUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Wiki storage is currently unavailable")
	case errors.Is(err, document.ErrRuntimeUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Wiki synthesis runtime is currently unavailable")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Wiki refresh could not complete")
	}
	return true
}

func projectAgentPersonalWikiStatus(wiki document.PersonalWiki) teamhubagentapi.AgentPersonalWikiStatus {
	out := teamhubagentapi.AgentPersonalWikiStatus{
		TenantId:            wiki.TenantID,
		OwnerActorId:        wiki.OwnerActorID,
		PublishedGeneration: wiki.PublishedGeneration,
		State:               teamhubagentapi.AgentWikiState(wiki.State),
	}
	if wiki.ID != "" {
		id, createdAt, updatedAt := wiki.ID, wiki.CreatedAt, wiki.UpdatedAt
		out.Id, out.CreatedAt, out.UpdatedAt = &id, &createdAt, &updatedAt
	}
	if wiki.PreviewRevision > 0 {
		rev := wiki.PreviewRevision
		out.PreviewRevision = &rev
	}
	if wiki.LatestRefreshID != "" {
		id := wiki.LatestRefreshID
		out.LatestRefreshId = &id
	}
	if wiki.FailureReason != "" {
		reason := teamhubagentapi.AgentWikiFailureReason(wiki.FailureReason)
		out.FailureReason = &reason
	}
	if wiki.CurrentRevisionID != "" {
		id := wiki.CurrentRevisionID
		out.CurrentRevisionId = &id
	}
	if wiki.Diagnostics != nil {
		out.Diagnostics = projectAgentWikiDiagnostics(wiki.Diagnostics)
	}
	return out
}

func projectAgentWikiDiagnostics(diag *document.WikiRefreshDiagnostics) *teamhubagentapi.AgentWikiDiagnostics {
	deferred := make([]teamhubagentapi.AgentWikiDeferredSourceSample, 0, len(diag.Sources.DeferredSamples))
	for _, sample := range diag.Sources.DeferredSamples {
		deferred = append(deferred, teamhubagentapi.AgentWikiDeferredSourceSample{
			SourceId:   sample.SourceID,
			SourceKind: teamhubagentapi.AgentWikiDeferredSourceKind(sample.SourceKind),
			Title:      SanitizeAgentSensitiveText(sample.Title),
			Status:     teamhubagentapi.AgentWikiDeferredSourceStatus(sample.Status),
			Tries:      sample.Tries,
		})
	}
	excluded := make([]teamhubagentapi.AgentWikiExcludedSourceSample, 0, len(diag.Sources.ExcludedSamples))
	for _, sample := range diag.Sources.ExcludedSamples {
		item := teamhubagentapi.AgentWikiExcludedSourceSample{
			DocumentId: sample.DocumentID,
			Title:      SanitizeAgentSensitiveText(sample.Title),
			Source:     SanitizeAgentSensitiveText(sample.Source),
			Reason:     teamhubagentapi.AgentWikiSourceRejectionReason(sample.Reason),
		}
		if sample.DecidedAt != nil {
			ts := *sample.DecidedAt
			item.DecidedAt = &ts
		}
		excluded = append(excluded, item)
	}
	out := &teamhubagentapi.AgentWikiDiagnostics{
		Sources: teamhubagentapi.AgentWikiSourceDiagnostics{
			UsableCount:     diag.Sources.UsableCount,
			PublishedCount:  diag.Sources.PublishedCount,
			PendingCount:    diag.Sources.PendingCount,
			DeferredCount:   diag.Sources.DeferredCount,
			ExcludedCount:   diag.Sources.ExcludedCount,
			DeferredSamples: deferred,
			ExcludedSamples: excluded,
		},
		Collections: teamhubagentapi.AgentWikiCollectionCounts{
			Projects: diag.Collections.Projects,
			Topics:   diag.Collections.Topics,
			Contacts: diag.Collections.Contacts,
			Clients:  diag.Collections.Clients,
			Sessions: diag.Collections.Sessions,
			Adrs:     diag.Collections.Adrs,
			Runbooks: diag.Collections.Runbooks,
			Ideas:    diag.Collections.Ideas,
			Total:    diag.Collections.Total,
		},
	}
	if diag.LastSucceededAt != nil {
		ts := *diag.LastSucceededAt
		out.LastSucceededAt = &ts
	}
	if diag.LastFailedAt != nil {
		ts := *diag.LastFailedAt
		out.LastFailedAt = &ts
	}
	if diag.LatestRefresh != nil {
		latest := &teamhubagentapi.AgentWikiDiagnosticsLatestRefresh{
			Id:                diag.LatestRefresh.ID,
			Status:            teamhubagentapi.AgentWikiRefreshStatus(diag.LatestRefresh.Status),
			CreatedAt:         diag.LatestRefresh.CreatedAt,
			UpdatedAt:         diag.LatestRefresh.UpdatedAt,
			SourcesDeferred:   diag.LatestRefresh.SourcesDeferred,
			FollowupRequested: diag.LatestRefresh.FollowupRequested,
		}
		if diag.LatestRefresh.Outcome != "" {
			outcome := teamhubagentapi.AgentWikiRefreshOutcomeKind(diag.LatestRefresh.Outcome)
			latest.Outcome = &outcome
		}
		if diag.LatestRefresh.ErrorCode != "" {
			code := teamhubagentapi.AgentWikiDispatchFailureReason(diag.LatestRefresh.ErrorCode)
			latest.ErrorCode = &code
		}
		if diag.LatestRefresh.CaptureID != "" {
			captureID := diag.LatestRefresh.CaptureID
			latest.CaptureId = &captureID
		}
		out.LatestRefresh = latest
	}
	return out
}

func projectAgentWikiRelated(src memoryclient.PersonalWikiRelatedResponse) teamhubagentapi.AgentWikiRelatedResponse {
	items := make([]teamhubagentapi.AgentWikiRelatedPage, 0, len(src.Items))
	for _, page := range src.Items {
		item := teamhubagentapi.AgentWikiRelatedPage{
			PageKey:    page.PageKey,
			Collection: page.Collection,
			Title:      SanitizeAgentSensitiveText(page.Title),
			Summary:    SanitizeAgentSensitiveText(page.Summary),
			Similarity: page.Similarity,
			MatchMode:  teamhubagentapi.AgentWikiRelatedMatchMode(page.MatchMode),
		}
		if page.DocumentId != nil {
			value := *page.DocumentId
			item.DocumentId = &value
		}
		items = append(items, item)
	}
	out := teamhubagentapi.AgentWikiRelatedResponse{
		Mode:  teamhubagentapi.AgentWikiRelatedMode(src.Mode),
		Items: items,
	}
	if src.SourcePageKey != nil {
		value := *src.SourcePageKey
		out.SourcePageKey = &value
	}
	return out
}

func sanitizeAgentWikiText(value string, redact bool) string {
	if redact {
		return SanitizeAgentSensitiveText(value)
	}
	return StripHostPaths(value)
}

func sanitizeOptionalAgentWikiText(raw *string, redact bool) *string {
	if raw == nil {
		return nil
	}
	clean := sanitizeAgentWikiText(*raw, redact)
	return &clean
}

func projectAgentWikiMemoryPage(page memoryclient.MemoryEntryPage, redact bool) teamhubagentapi.AgentWikiMemoryListResponse {
	items := make([]teamhubagentapi.AgentWikiMemoryEntry, 0, len(page.Items))
	for _, entry := range page.Items {
		items = append(items, projectAgentWikiMemoryEntry(entry, redact))
	}
	out := teamhubagentapi.AgentWikiMemoryListResponse{Items: items}
	if page.NextCursor != nil {
		value := *page.NextCursor
		out.NextCursor = &value
	}
	return out
}

func projectAgentWikiMemoryEntry(entry memoryclient.MemoryEntry, redact bool) teamhubagentapi.AgentWikiMemoryEntry {
	out := teamhubagentapi.AgentWikiMemoryEntry{
		Id:        entry.Id,
		Kind:      teamhubagentapi.AgentWikiMemoryEntryKind(entry.Kind),
		Path:      sanitizeAgentWikiText(entry.Path, redact),
		Title:     sanitizeAgentWikiText(entry.Title, redact),
		Summary:   sanitizeAgentWikiText(entry.Summary, redact),
		UpdatedAt: entry.UpdatedAt,
		Date:      entry.Date,
		Content:   sanitizeAgentWikiText(entry.Content, redact),
	}
	if entry.Meeting != nil {
		out.Meeting = &teamhubagentapi.AgentWikiMemoryMeetingFiles{
			CaptureId:            entry.Meeting.CaptureId,
			StartedAt:            entry.Meeting.StartedAt,
			RecordingDocumentId:  entry.Meeting.RecordingDocumentId,
			RecordingVersionId:   entry.Meeting.RecordingVersionId,
			RecordingFilename:    sanitizeAgentWikiText(entry.Meeting.RecordingFilename, redact),
			TranscriptDocumentId: entry.Meeting.TranscriptDocumentId,
			TranscriptVersionId:  entry.Meeting.TranscriptVersionId,
			SummaryReady:         entry.Meeting.SummaryReady,
			SummaryPath:          sanitizeOptionalAgentWikiText(entry.Meeting.SummaryPath, redact),
			Title:                sanitizeOptionalAgentWikiText(entry.Meeting.Title, redact),
		}
	}
	return out
}
