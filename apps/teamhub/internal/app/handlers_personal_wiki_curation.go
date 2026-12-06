package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// listPersonalWikiDisplayStates returns all persisted Wiki page display states
// for the signed-in Human in one Tenant.
func (a *App) listPersonalWikiDisplayStates(c *gin.Context) {
	states, err := a.documents.ListWikiPageDisplayStates(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
	)
	if a.writePersonalWikiError(c, "list Personal Wiki display states", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiDisplayStatesResponseModel(states))
}

// putPersonalWikiDisplayStates applies a batch of Wiki page display-state
// updates for the signed-in Human in one Tenant.
func (a *App) putPersonalWikiDisplayStates(c *gin.Context) {
	var request httpapi.PutWikiPageDisplayStatesRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiCurationBodyBytes),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki display-state update exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki display-state update request is invalid")
		return
	}
	updates := make([]document.WikiPageDisplayStateUpdate, len(request.Updates))
	for i, item := range request.Updates {
		var state *document.WikiPageDisplayState
		if item.State != nil {
			value := document.WikiPageDisplayState(*item.State)
			state = &value
		}
		updates[i] = document.WikiPageDisplayStateUpdate{
			PageKey: item.PageKey,
			State:   state,
		}
	}
	states, err := a.documents.PutWikiPageDisplayStates(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		updates,
	)
	if a.writePersonalWikiError(c, "put Personal Wiki display states", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiDisplayStatesResponseModel(states))
}

// listPersonalWikiAnnotations returns human-authored curation annotations for
// the signed-in Human's Personal Wiki.
func (a *App) listPersonalWikiAnnotations(c *gin.Context) {
	params := contractParams[httpapi.ListPersonalWikiAnnotationsParams](c)
	pageKey := ""
	if params.PageKey != nil {
		pageKey = *params.PageKey
	}
	items, err := a.documents.ListWikiPageAnnotations(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		pageKey,
	)
	if a.writePersonalWikiError(c, "list Personal Wiki annotations", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiAnnotationListResponseModel(items))
}

// createPersonalWikiAnnotation creates a pinned fact, correction, or archive
// exclusion on one Personal Wiki page.
func (a *App) createPersonalWikiAnnotation(c *gin.Context) {
	var request httpapi.CreateWikiPageAnnotationRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiCurationBodyBytes),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki annotation request exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki annotation request is invalid")
		return
	}
	targetSection := ""
	if request.TargetSection != nil {
		targetSection = *request.TargetSection
	}
	created, err := a.documents.CreateWikiPageAnnotation(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		document.CreateWikiPageAnnotationInput{
			PageKey:       request.PageKey,
			Kind:          document.WikiPageAnnotationKind(request.Kind),
			TargetSection: targetSection,
			Content:       request.Content,
		},
	)
	if a.writePersonalWikiError(c, "create Personal Wiki annotation", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, wikiAnnotationModel(created))
}

// updatePersonalWikiAnnotation updates an existing Personal Wiki annotation.
func (a *App) updatePersonalWikiAnnotation(c *gin.Context) {
	var request httpapi.UpdateWikiPageAnnotationRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiCurationBodyBytes),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki annotation update exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki annotation update request is invalid")
		return
	}
	input := document.UpdateWikiPageAnnotationInput{
		TargetSection: request.TargetSection,
		Content:       request.Content,
	}
	if request.Kind != nil {
		kind := document.WikiPageAnnotationKind(*request.Kind)
		input.Kind = &kind
	}
	updated, err := a.documents.UpdateWikiPageAnnotation(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("annotationId"),
		input,
	)
	if a.writePersonalWikiError(c, "update Personal Wiki annotation", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiAnnotationModel(updated))
}

// deletePersonalWikiAnnotation deletes an existing Personal Wiki annotation.
func (a *App) deletePersonalWikiAnnotation(c *gin.Context) {
	err := a.documents.DeleteWikiPageAnnotation(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		c.Param("annotationId"),
	)
	if a.writePersonalWikiError(c, "delete Personal Wiki annotation", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func wikiDisplayStatesResponseModel(states []document.WikiPageDisplayStateEntry) httpapi.WikiPageDisplayStatesResponse {
	items := make([]httpapi.WikiPageDisplayStateEntry, 0, len(states))
	for _, entry := range states {
		items = append(items, httpapi.WikiPageDisplayStateEntry{
			PageKey:   entry.PageKey,
			State:     httpapi.WikiPageDisplayState(entry.State),
			UpdatedAt: entry.UpdatedAt,
		})
	}
	return httpapi.WikiPageDisplayStatesResponse{States: items}
}

func wikiAnnotationListResponseModel(items []document.WikiPageAnnotation) httpapi.WikiPageAnnotationListResponse {
	models := make([]httpapi.WikiPageAnnotation, 0, len(items))
	for _, item := range items {
		models = append(models, wikiAnnotationModel(item))
	}
	return httpapi.WikiPageAnnotationListResponse{Items: models}
}

func wikiAnnotationModel(item document.WikiPageAnnotation) httpapi.WikiPageAnnotation {
	return httpapi.WikiPageAnnotation{
		Id:               item.ID,
		TenantId:         item.TenantID,
		OwnerActorId:     item.OwnerActorID,
		PageKey:          item.PageKey,
		Kind:             httpapi.WikiPageAnnotationKind(item.Kind),
		TargetSection:    item.TargetSection,
		Content:          item.Content,
		CreatedByActorId: item.CreatedByActorID,
		CreatedAt:        item.CreatedAt,
		UpdatedAt:        item.UpdatedAt,
	}
}
