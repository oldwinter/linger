package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const wikiProposeAction = "wiki_propose"

// createAgentWikiProposal queues a structured, cited Personal Wiki write
// proposal from a specialized Agent (in a Room or background Task) for the
// bound Sponsor Human to review.
func (a *App) createAgentWikiProposal(c *gin.Context) {
	auth, ownerActorID, ok := a.authorizeAgentWikiSync(c, wikiProposeAction)
	if !ok {
		return
	}
	var req api.AgentCreateWikiProposalRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiProposalBodyBytes),
		&req,
		"request body must contain one JSON object",
	); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Wiki proposal request is invalid")
		return
	}
	targetSection := ""
	if req.TargetSection != nil {
		targetSection = *req.TargetSection
	}
	var sourceRefs []string
	if req.SourceRefs != nil {
		sourceRefs = *req.SourceRefs
	}
	created, err := a.documents.CreateWikiProposal(c.Request.Context(), document.CreateWikiProposalInput{
		TenantID:        auth.TenantID,
		OwnerActorID:    ownerActorID,
		ProposerActorID: auth.AgentActorID,
		PageKey:         req.PageKey,
		Kind:            document.WikiProposalKind(req.Kind),
		Title:           req.Title,
		TargetSection:   targetSection,
		Content:         req.Content,
		SourceRefs:      sourceRefs,
	})
	if err != nil {
		switch {
		case errors.Is(err, document.ErrInvalidInput):
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Wiki proposal fields are invalid")
		case errors.Is(err, document.ErrConflict):
			a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeAgentLimitReached, "Pending Personal Wiki proposal queue is full")
		default:
			a.logger.ErrorContext(c.Request.Context(), "agent wiki proposal failed", "error", err)
			a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Could not create Personal Wiki proposal")
		}
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, api.AgentCreateWikiProposalResponse{
		Proposal: agentWikiProposalModel(created),
	})
}

// listPersonalWikiProposals returns Agent-submitted Personal Wiki write
// proposals for the signed-in Human, optionally filtered by status or page_key.
func (a *App) listPersonalWikiProposals(c *gin.Context) {
	params := contractParams[httpapi.ListPersonalWikiProposalsParams](c)
	input := document.ListWikiProposalsInput{}
	if params.Status != nil {
		input.Status = document.WikiProposalStatus(*params.Status)
	}
	if params.PageKey != nil {
		input.PageKey = *params.PageKey
	}
	result, err := a.documents.ListWikiProposals(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		input,
	)
	if a.writePersonalWikiProposalError(c, "list Personal Wiki proposals", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiProposalListResponseModel(result))
}

// decidePersonalWikiProposal records the signed-in Human owner's accept or
// reject decision on a pending Agent Wiki write proposal.
func (a *App) decidePersonalWikiProposal(c *gin.Context) {
	var req httpapi.DecideWikiProposalRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiProposalBodyBytes),
		&req,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki proposal decision exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki proposal decision request is invalid")
		return
	}
	decisionNote := ""
	if req.DecisionNote != nil {
		decisionNote = *req.DecisionNote
	}
	result, err := a.documents.DecideWikiProposal(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		document.DecideWikiProposalInput{
			ProposalID:   c.Param("proposalId"),
			Decision:     document.WikiProposalDecision(req.Decision),
			DecisionNote: decisionNote,
		},
	)
	if a.writePersonalWikiProposalError(c, "decide Personal Wiki proposal", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, decideWikiProposalResponseModel(result))
}

func (a *App) writePersonalWikiProposalError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, document.ErrWikiAnnotationLimitReached) {
		a.writeError(c, http.StatusConflict, "ANNOTATION_LIMIT_REACHED", "Personal Wiki annotation limit reached")
		return true
	}
	if errors.Is(err, document.ErrConflict) {
		a.writeError(c, http.StatusConflict, "CONFLICT", "Personal Wiki proposal cannot be decided in its current state")
		return true
	}
	return a.writePersonalWikiError(c, action, err)
}

func agentWikiProposalModel(item document.WikiProposal) api.AgentWikiProposal {
	refs := item.SourceRefs
	if refs == nil {
		refs = []string{}
	}
	return api.AgentWikiProposal{
		Id:              item.ID,
		PageKey:         item.PageKey,
		Kind:            api.AgentWikiProposalKind(item.Kind),
		Title:           item.Title,
		TargetSection:   item.TargetSection,
		Content:         item.Content,
		SourceRefs:      refs,
		Status:          api.AgentWikiProposalStatus(item.Status),
		ProposerActorId: item.ProposerActorID,
		CreatedAt:       item.CreatedAt,
	}
}

func wikiProposalModel(item document.WikiProposal) httpapi.WikiProposal {
	refs := item.SourceRefs
	if refs == nil {
		refs = []string{}
	}
	model := httpapi.WikiProposal{
		Id:                  item.ID,
		TenantId:            item.TenantID,
		OwnerActorId:        item.OwnerActorID,
		ProposerActorId:     item.ProposerActorID,
		ProposerDisplayName: item.ProposerDisplayName,
		PageKey:             item.PageKey,
		Kind:                httpapi.WikiProposalKind(item.Kind),
		Title:               item.Title,
		TargetSection:       item.TargetSection,
		Content:             item.Content,
		SourceRefs:          refs,
		Status:              httpapi.WikiProposalStatus(item.Status),
		DecisionNote:        item.DecisionNote,
		CreatedAt:           item.CreatedAt,
		UpdatedAt:           item.UpdatedAt,
	}
	if item.DecidedByActorID != "" {
		decidedBy := item.DecidedByActorID
		model.DecidedByActorId = &decidedBy
	}
	if item.DecidedAt != nil {
		decidedAt := *item.DecidedAt
		model.DecidedAt = &decidedAt
	}
	if item.MergedAnnotationID != "" {
		annotationID := item.MergedAnnotationID
		model.MergedAnnotationId = &annotationID
	}
	return model
}

func wikiProposalListResponseModel(res document.ListWikiProposalsResult) httpapi.WikiProposalListResponse {
	items := make([]httpapi.WikiProposal, 0, len(res.Items))
	for _, item := range res.Items {
		items = append(items, wikiProposalModel(item))
	}
	return httpapi.WikiProposalListResponse{
		Items:        items,
		PendingCount: res.PendingCount,
	}
}

func decideWikiProposalResponseModel(res document.DecideWikiProposalResult) httpapi.DecideWikiProposalResponse {
	resp := httpapi.DecideWikiProposalResponse{
		Proposal:      wikiProposalModel(res.Proposal),
		RefreshQueued: res.RefreshQueued,
	}
	if res.Annotation != nil {
		ann := wikiAnnotationModel(*res.Annotation)
		resp.Annotation = &ann
	}
	return resp
}
