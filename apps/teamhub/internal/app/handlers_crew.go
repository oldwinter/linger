package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Public Human API handlers for Another Me crew diagnosis, dry-run preview,
// human-confirmed apply/undo, preferences, runtime scenario dispatch, and
// retrospective before/after comparison.

func (a *App) getCrewOverview(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	overview, err := a.crew.GetOverviewForOwner(c.Request.Context(), tenantID, ownerActorID)
	if a.writeCrewPublicError(c, "get crew overview", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, overview)
}

func (a *App) diagnoseCrew(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewDiagnoseRequest
	if err := decodeOptionalJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew diagnosis request is invalid")
		return
	}
	if req.Async != nil && *req.Async {
		accepted, err := a.crew.StartDiagnosisForOwner(c.Request.Context(), tenantID, ownerActorID, httpapi.CrewSuggestionOriginManual, req)
		if a.writeCrewPublicError(c, "start crew diagnosis", err) {
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusAccepted, accepted)
		return
	}
	resp, err := a.crew.DiagnoseForOwner(c.Request.Context(), tenantID, ownerActorID, httpapi.CrewSuggestionOriginManual, req)
	if a.writeCrewPublicError(c, "diagnose crew", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) cancelCrewDiagnosis(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewDiagnoseCancelRequest
	if err := decodeOptionalJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew diagnosis cancel request is invalid")
		return
	}
	resp, err := a.crew.CancelDiagnosisForOwner(c.Request.Context(), tenantID, ownerActorID, req)
	if a.writeCrewPublicError(c, "cancel crew diagnosis", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) dryRunCrewPlan(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewDryRunRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew dry-run request is invalid")
		return
	}
	resp, err := a.crew.DryRunForOwner(c.Request.Context(), tenantID, ownerActorID, req)
	if a.writeCrewPublicError(c, "dry-run crew plan", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) applyCrewSuggestion(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewApplyRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew apply request is invalid")
		return
	}
	res, err := a.crew.ApplySuggestion(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, ownerActorID, c.Param("suggestionId"), c.GetHeader("Idempotency-Key"), req)
	if a.writeCrewPublicError(c, "apply crew suggestion", err) {
		return
	}
	if res.Replay {
		c.Header("Idempotent-Replay", "true")
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res.Response)
}

func (a *App) actOnCrewSuggestion(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewSuggestionActionRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew suggestion action request is invalid")
		return
	}
	resp, err := a.crew.ActOnSuggestion(c.Request.Context(), tenantID, ownerActorID, c.Param("suggestionId"), req)
	if a.writeCrewPublicError(c, "act on crew suggestion", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) undoCrewRevision(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewUndoRequest
	if err := decodeOptionalJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew undo request is invalid")
		return
	}
	res, err := a.crew.UndoRevision(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, ownerActorID, c.Param("revisionId"), c.GetHeader("Idempotency-Key"), req)
	if a.writeCrewPublicError(c, "undo crew revision", err) {
		return
	}
	if res.Replay {
		c.Header("Idempotent-Replay", "true")
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res.Response)
}

func (a *App) getCrewRevisionReview(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	review, err := a.crew.GetRevisionReview(c.Request.Context(), tenantID, ownerActorID, c.Param("revisionId"))
	if a.writeCrewPublicError(c, "get crew revision review", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, review)
}

func (a *App) submitCrewRevisionFeedback(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewFeedbackRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew feedback request is invalid")
		return
	}
	resp, err := a.crew.SubmitRevisionFeedback(c.Request.Context(), tenantID, ownerActorID, c.Param("revisionId"), req)
	if a.writeCrewPublicError(c, "submit crew revision feedback", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) updateCrewPreferences(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewPreferencesUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew preferences request is invalid")
		return
	}
	prefs, err := a.crew.UpdatePreferences(c.Request.Context(), tenantID, ownerActorID, req)
	if a.writeCrewPublicError(c, "update crew preferences", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, prefs)
}

func (a *App) dispatchCrewScenarioTask(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewScenarioDispatchRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew scenario dispatch request is invalid")
		return
	}
	res, err := a.crew.DispatchScenarioTask(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, ownerActorID, c.Param("scenarioId"), c.GetHeader("Idempotency-Key"), req)
	if a.writeCrewPublicError(c, "dispatch crew scenario task", err) {
		return
	}
	if res.Replay {
		c.Header("Idempotent-Replay", "true")
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res.Response)
}

func (a *App) recordCrewTaskObservationOutcome(c *gin.Context) {
	tenantID := c.Param("tenantId")
	ownerActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	var req httpapi.CrewTaskObservationOutcomeRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Crew observation outcome request is invalid")
		return
	}
	resp, err := a.crew.RecordObservationOutcome(c.Request.Context(), tenantID, ownerActorID, c.Param("observationId"), req)
	if a.writeCrewPublicError(c, "record crew observation outcome", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

// Agent API handlers (strictly AnotherMe-only; never expose apply or undo).

func (a *App) authorizeAnotherMeCrew(c *gin.Context, action string) (tenantID, ownerActorID string, ok bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return "", "", false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, action)
	if err == nil && (auth.Principal == nil || auth.AgentType != "anotherme" || auth.UserArtifactOwnerActorID == "") {
		err = agentauth.ErrForbidden
	}
	if a.writeAgentAuthError(c, "authorize AnotherMe crew action", err) {
		return "", "", false
	}
	return auth.TenantID, auth.UserArtifactOwnerActorID, true
}

func (a *App) getAgentCliCrewOverview(c *gin.Context) {
	tenantID, ownerActorID, ok := a.authorizeAnotherMeCrew(c, "get_crew_overview")
	if !ok {
		return
	}
	overview, err := a.crew.GetOverviewForOwner(c.Request.Context(), tenantID, ownerActorID)
	if a.writeCrewAgentError(c, "get agent crew overview", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, overview)
}

func (a *App) diagnoseAgentCliCrew(c *gin.Context) {
	tenantID, ownerActorID, ok := a.authorizeAnotherMeCrew(c, "diagnose_crew")
	if !ok {
		return
	}
	var agentReq api.AgentCrewDiagnoseRequest
	if !a.decodeOptionalAgentRequest(c, &agentReq) {
		return
	}
	req := httpapi.CrewDiagnoseRequest{
		FocusPrompt:        agentReq.FocusPrompt,
		ReopenSuggestionId: agentReq.ReopenSuggestionId,
		WindowDays:         agentReq.WindowDays,
	}
	if agentReq.TemplateLens != nil {
		lens := httpapi.CrewTemplateLens(*agentReq.TemplateLens)
		req.TemplateLens = &lens
	}
	if agentReq.FocusAreas != nil {
		areas := make([]httpapi.CrewLifeWheelArea, 0, len(*agentReq.FocusAreas))
		for _, area := range *agentReq.FocusAreas {
			areas = append(areas, httpapi.CrewLifeWheelArea(area))
		}
		req.FocusAreas = &areas
	}
	resp, err := a.crew.DiagnoseForOwner(c.Request.Context(), tenantID, ownerActorID, httpapi.CrewSuggestionOriginManual, req)
	if a.writeCrewAgentError(c, "diagnose agent crew", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) dryRunAgentCliCrew(c *gin.Context) {
	tenantID, ownerActorID, ok := a.authorizeAnotherMeCrew(c, "dry_run_crew")
	if !ok {
		return
	}
	var req httpapi.CrewDryRunRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	resp, err := a.crew.DryRunForOwner(c.Request.Context(), tenantID, ownerActorID, req)
	if a.writeCrewAgentError(c, "dry-run agent crew", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) resolveAgentCliCrewRoute(c *gin.Context) {
	tenantID, ownerActorID, ok := a.authorizeAnotherMeCrew(c, "resolve_crew_route")
	if !ok {
		return
	}
	var req api.CrewResolveRouteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	resp, err := a.crew.ResolveRouteForOwner(c.Request.Context(), tenantID, ownerActorID, req)
	if a.writeCrewAgentError(c, "resolve agent crew route", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

// Internal proactive crew check endpoint called by Node Services after a proactive review window.

func (a *App) checkProactiveCrew(c *gin.Context) {
	resp, err := a.crew.CheckProactiveCrew(c.Request.Context(), c.Param("agentId"), c.Param("roomId"))
	if errors.Is(err, crew.ErrNotFound) {
		msg := "The Agent is not the active AnotherMe of this Room"
		a.writeError(c, http.StatusNotFound, "ANOTHERME_ROOM_NOT_FOUND", msg)
		return
	}
	if err != nil {
		a.internalError(c, "check proactive crew", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) decodeOptionalAgentRequest(c *gin.Context, target any) bool {
	if c.Request.Body == nil || c.Request.ContentLength == 0 {
		return true
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
	err := decodeStrictJSON(body, target, "request body must contain one JSON object")
	if err == nil || errors.Is(err, io.EOF) {
		return true
	}
	if a.writeAgentExecutionClaimError(c, err) {
		return false
	}
	a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Crew request is invalid")
	return false
}

func (a *App) writeCrewPublicError(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, crew.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, crew.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", err.Error())
	case errors.Is(err, crew.ErrSuggestionNotFound):
		a.writeError(c, http.StatusNotFound, "CREW_SUGGESTION_NOT_FOUND", "Crew suggestion was not found")
	case errors.Is(err, crew.ErrRevisionNotFound):
		a.writeError(c, http.StatusNotFound, "CREW_REVISION_NOT_FOUND", "Crew revision was not found")
	case errors.Is(err, crew.ErrScenarioNotFound):
		a.writeError(c, http.StatusNotFound, "CREW_SCENARIO_NOT_FOUND", "Crew scenario was not found")
	case errors.Is(err, crew.ErrObservationNotFound):
		a.writeError(c, http.StatusNotFound, "CREW_OBSERVATION_NOT_FOUND", "Crew task observation was not found")
	case errors.Is(err, crew.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Resource was not found")
	case errors.Is(err, crew.ErrVersionConflict):
		a.writeError(c, http.StatusConflict, "CREW_VERSION_CONFLICT", err.Error())
	case errors.Is(err, crew.ErrSuggestionExpired):
		a.writeError(c, http.StatusConflict, "CREW_SUGGESTION_EXPIRED", "Crew suggestion expired; run a fresh diagnosis")
	case errors.Is(err, crew.ErrSuggestionStale):
		a.writeError(c, http.StatusConflict, "CREW_SUGGESTION_STALE", "Crew suggestion is no longer active; run a fresh diagnosis")
	case errors.Is(err, crew.ErrHelperArchived):
		a.writeError(c, http.StatusConflict, "CREW_HELPER_ARCHIVED", err.Error())
	case errors.Is(err, crew.ErrHelperUnavailable):
		a.writeError(c, http.StatusConflict, "CREW_HELPER_UNAVAILABLE", err.Error())
	case errors.Is(err, crew.ErrUndoConflict):
		a.writeError(c, http.StatusConflict, "CREW_UNDO_CONFLICT", err.Error())
	case errors.Is(err, crew.ErrRevisionAlreadyUndone):
		a.writeError(c, http.StatusConflict, "CREW_REVISION_ALREADY_UNDONE", "Crew revision has already been undone")
	case errors.Is(err, crew.ErrIdempotencyConflict), errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was reused with a different request payload")
	case errors.Is(err, crew.ErrInvalidModelOutput):
		a.writeError(c, http.StatusBadGateway, "CREW_DIAGNOSIS_INVALID_OUTPUT", "Another Me diagnosis output failed evidence verification")
	case errors.Is(err, crew.ErrModelUnconfigured):
		a.writeError(c, http.StatusServiceUnavailable, "CREW_MODEL_UNCONFIGURED", "Crew diagnosis requires a configured model runtime")
	case errors.Is(err, crew.ErrComputerOffline):
		a.writeError(c, http.StatusServiceUnavailable, "CREW_COMPUTER_OFFLINE", "Local Computer is offline; reconnect to run crew diagnosis")
	case errors.Is(err, crew.ErrDiagnosisTimeout):
		a.writeError(c, http.StatusServiceUnavailable, "CREW_DIAGNOSIS_TIMEOUT", "Crew diagnosis took longer than expected; please try again")
	case errors.Is(err, crew.ErrDiagnosisCancelled):
		a.writeError(c, http.StatusConflict, "CREW_DIAGNOSIS_CANCELLED", "Crew diagnosis was cancelled")
	case errors.Is(err, crew.ErrRuntimeUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "CREW_RUNTIME_UNAVAILABLE", "Crew diagnosis runtime is temporarily unavailable")
	default:
		a.internalError(c, operation, err)
	}
	return true
}

func (a *App) writeCrewAgentError(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	switch {
	case errors.Is(err, crew.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, msg)
	case errors.Is(err, crew.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, msg)
	case errors.Is(err, crew.ErrNotFound), errors.Is(err, crew.ErrSuggestionNotFound), errors.Is(err, crew.ErrScenarioNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, msg)
	case errors.Is(err, crew.ErrVersionConflict), errors.Is(err, crew.ErrSuggestionExpired), errors.Is(err, crew.ErrSuggestionStale),
		errors.Is(err, crew.ErrHelperArchived), errors.Is(err, crew.ErrHelperUnavailable), errors.Is(err, crew.ErrDiagnosisCancelled):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeVersionConflict, msg)
	case errors.Is(err, crew.ErrInvalidModelOutput):
		a.writeAgentAPIError(c, http.StatusBadGateway, api.AgentApiErrorCodeIncompleteResponse, "Crew diagnosis output failed evidence verification")
	case errors.Is(err, crew.ErrModelUnconfigured), errors.Is(err, crew.ErrComputerOffline), errors.Is(err, crew.ErrRuntimeUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, msg)
	default:
		return a.writeAgentAuthError(c, operation, err)
	}
	return true
}
