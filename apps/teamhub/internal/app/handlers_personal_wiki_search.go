package app

import (
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	wikiCollectionSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	wikiDocumentIDPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
)

const (
	maxWikiSearchQueryChars  = 500
	maxWikiSearchLimit       = 50
	maxWikiRelatedLimit      = 20
	maxWikiPageKeyChars      = 512
	maxWikiExcludeQueryBytes = 4000
	maxWikiExcludeItems      = 200
)

func (a *App) searchPersonalWiki(c *gin.Context) {
	params := contractParams[httpapi.SearchPersonalWikiParams](c)
	query := strings.TrimSpace(params.Q)
	if query == "" || utf8.RuneCountInString(query) > maxWikiSearchQueryChars {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "q must be between 1 and 500 characters")
		return
	}
	var collection *string
	if params.Collection != nil {
		trimmed := strings.TrimSpace(*params.Collection)
		if !wikiCollectionSlugPattern.MatchString(trimmed) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "collection is invalid")
			return
		}
		collection = &trimmed
	}
	var limit *int
	if params.Limit != nil {
		value := *params.Limit
		if value < 1 || value > maxWikiSearchLimit {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 50")
			return
		}
		limit = &value
	}
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize Personal Wiki search", err) {
		return
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "WIKI_SEARCH_UNAVAILABLE", "Personal Wiki search is unavailable")
		return
	}
	result, err := a.memory.SearchPersonalWiki(
		c.Request.Context(),
		wiki.TenantID,
		wiki.OwnerActorID,
		query,
		collection,
		limit,
	)
	if err != nil {
		requestID, _ := c.Get("request_id")
		a.logger.Error("search Personal Wiki", "request_id", requestID, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "WIKI_SEARCH_UNAVAILABLE", "Personal Wiki search is unavailable")
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, personalWikiSearchModel(result))
}

func (a *App) listRelatedPersonalWikiPages(c *gin.Context) {
	params := contractParams[httpapi.ListRelatedPersonalWikiPagesParams](c)
	documentID := strings.TrimSpace(c.Param("documentId"))
	if !wikiDocumentIDPattern.MatchString(documentID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "documentId is invalid")
		return
	}
	var pageKey *string
	if params.PageKey != nil {
		trimmed := strings.TrimSpace(*params.PageKey)
		if trimmed == "" || len(trimmed) > maxWikiPageKeyChars {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "page_key is invalid")
			return
		}
		pageKey = &trimmed
	}
	excludes, ok := parseWikiExcludePageKeys(params.Exclude)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "exclude is invalid")
		return
	}
	var limit *int
	if params.Limit != nil {
		value := *params.Limit
		if value < 1 || value > maxWikiRelatedLimit {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 20")
			return
		}
		limit = &value
	}
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize related Personal Wiki pages", err) {
		return
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "WIKI_RELATED_UNAVAILABLE", "Related Personal Wiki pages are unavailable")
		return
	}
	result, err := a.memory.GetRelatedPersonalWikiPages(
		c.Request.Context(),
		wiki.TenantID,
		wiki.OwnerActorID,
		&documentID,
		pageKey,
		excludes,
		limit,
	)
	if err != nil {
		requestID, _ := c.Get("request_id")
		a.logger.Error("list related Personal Wiki pages", "request_id", requestID, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "WIKI_RELATED_UNAVAILABLE", "Related Personal Wiki pages are unavailable")
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, personalWikiRelatedModel(result))
}

func parseWikiExcludePageKeys(raw *string) ([]string, bool) {
	if raw == nil {
		return nil, true
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" {
		return nil, true
	}
	if len(trimmed) > maxWikiExcludeQueryBytes {
		return nil, false
	}
	parts := strings.Split(trimmed, ",")
	seen := make(map[string]struct{}, len(parts))
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		key := strings.TrimSpace(part)
		if key == "" {
			continue
		}
		if len(key) > maxWikiPageKeyChars {
			return nil, false
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, key)
		if len(out) > maxWikiExcludeItems {
			return nil, false
		}
	}
	return out, true
}

func personalWikiSearchModel(src memoryclient.PersonalWikiSearchResponse) httpapi.PersonalWikiSearchResponse {
	items := make([]httpapi.PersonalWikiSearchHit, 0, len(src.Items))
	for _, hit := range src.Items {
		item := httpapi.PersonalWikiSearchHit{
			Collection:  hit.Collection,
			MatchSource: httpapi.PersonalWikiSearchMatchSource(hit.MatchSource),
			PageKey:     hit.PageKey,
			Score:       hit.Score,
			Snippet:     hit.Snippet,
			Title:       hit.Title,
		}
		if hit.DocumentId != nil {
			value := *hit.DocumentId
			item.DocumentId = &value
		}
		if hit.Heading != nil {
			value := *hit.Heading
			item.Heading = &value
		}
		items = append(items, item)
	}
	return httpapi.PersonalWikiSearchResponse{
		Items:     items,
		LatencyMs: src.LatencyMs,
		Mode:      httpapi.PersonalWikiSearchMode(src.Mode),
		Reranked:  src.Reranked,
	}
}

func personalWikiRelatedModel(src memoryclient.PersonalWikiRelatedResponse) httpapi.PersonalWikiRelatedResponse {
	items := make([]httpapi.PersonalWikiRelatedPage, 0, len(src.Items))
	for _, page := range src.Items {
		item := httpapi.PersonalWikiRelatedPage{
			Collection: page.Collection,
			MatchMode:  httpapi.PersonalWikiRelatedMatchMode(page.MatchMode),
			PageKey:    page.PageKey,
			Similarity: page.Similarity,
			Summary:    page.Summary,
			Title:      page.Title,
		}
		if page.DocumentId != nil {
			value := *page.DocumentId
			item.DocumentId = &value
		}
		items = append(items, item)
	}
	model := httpapi.PersonalWikiRelatedResponse{
		Items: items,
		Mode:  httpapi.PersonalWikiRelatedMode(src.Mode),
	}
	if src.SourcePageKey != nil {
		value := *src.SourcePageKey
		model.SourcePageKey = &value
	}
	return model
}
