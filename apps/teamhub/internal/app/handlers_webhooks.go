package app

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	webhookManagementMaxBytes    = 64 << 10
	agentWebhookUIOnlyHint       = "hidden — copy from the Webhook card in LingerX UI"
	agentWebhookHandleSalt       = "simplexai/webhook-agent-handle/v1"
	agentWebhookHandleInfoPrefix = "webhook-agent-handle"
)

// receiveInboundWebhook handles public POST /hooks/v1/:hookId deliveries.
// It enforces the 1 MiB body limit before delegating cryptographic signature
// verification, replay protection, rate limiting, filtering, and routing to
// the webhook service.
func (a *App) receiveInboundWebhook(c *gin.Context) {
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Webhook request body is required")
		return
	}
	rawBody, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, webhook.MaxInboundBodyBytes))
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds the 1 MiB limit")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Failed to read webhook request body")
		return
	}
	result, err := a.webhooks.Receive(c.Request.Context(), webhook.ReceiveInput{
		HookID:  c.Param("hookId"),
		Headers: c.Request.Header,
		RawBody: rawBody,
	})
	if a.writePublicWebhookError(c, "receive inbound webhook", err) {
		return
	}
	c.JSON(http.StatusAccepted, publicWebhookReceiveModel(result))
}

func (a *App) listTenantWebhooks(c *gin.Context) {
	params := contractParams[httpapi.ListTenantWebhooksParams](c)
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	limit := webhook.DefaultListLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	items, err := a.webhooks.List(c.Request.Context(), auth, limit)
	if a.writePublicWebhookError(c, "list webhooks", err) {
		return
	}
	out := make([]httpapi.WebhookEndpoint, 0, len(items))
	for _, item := range items {
		out = append(out, publicWebhookEndpointModel(item))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.WebhookEndpointList{Items: out})
}

func (a *App) createTenantWebhook(c *gin.Context) {
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	var request httpapi.WebhookCreateRequest
	if decodeJSONWithNumbers(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Webhook input is invalid")
		return
	}
	created, err := a.webhooks.Create(c.Request.Context(), auth, publicWebhookCreateInput(request))
	if a.writePublicWebhookError(c, "create webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, httpapi.WebhookEndpointWithSecret{
		Endpoint: publicWebhookEndpointModel(created.Endpoint),
		Secret:   created.Secret,
	})
}

func (a *App) getTenantWebhook(c *gin.Context) {
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	ep, err := a.webhooks.Get(c.Request.Context(), auth, c.Param("hookId"))
	if a.writePublicWebhookError(c, "get webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicWebhookEndpointModel(ep))
}

func (a *App) updateTenantWebhook(c *gin.Context) {
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	payload, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, webhookManagementMaxBytes))
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Webhook update payload exceeds the maximum size limit")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Webhook update input is invalid")
		return
	}
	var request httpapi.WebhookUpdateRequest
	if decodeStrictJSONWithNumbers(bytes.NewReader(payload), &request, "request body must contain one JSON object") != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Webhook update input is invalid")
		return
	}
	input, err := publicWebhookUpdateInput(request, payload)
	if a.writePublicWebhookError(c, "update webhook", err) {
		return
	}
	updated, err := a.webhooks.Update(c.Request.Context(), auth, c.Param("hookId"), input)
	if a.writePublicWebhookError(c, "update webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicWebhookEndpointModel(updated))
}

func (a *App) rotateTenantWebhookSecret(c *gin.Context) {
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	rotated, err := a.webhooks.RotateSecret(c.Request.Context(), auth, c.Param("hookId"))
	if a.writePublicWebhookError(c, "rotate webhook secret", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.WebhookEndpointWithSecret{
		Endpoint: publicWebhookEndpointModel(rotated.Endpoint),
		Secret:   rotated.Secret,
	})
}

func (a *App) deleteTenantWebhook(c *gin.Context) {
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	if err := a.webhooks.Delete(c.Request.Context(), auth, c.Param("hookId")); a.writePublicWebhookError(c, "delete webhook", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) listTenantWebhookDeliveries(c *gin.Context) {
	params := contractParams[httpapi.ListTenantWebhookDeliveriesParams](c)
	auth, ok := a.publicWebhookAuthority(c)
	if !ok {
		return
	}
	limit := webhook.DefaultListLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	deliveries, err := a.webhooks.ListDeliveries(c.Request.Context(), auth, c.Param("hookId"), limit)
	if a.writePublicWebhookError(c, "list webhook deliveries", err) {
		return
	}
	out := make([]httpapi.WebhookDelivery, 0, len(deliveries))
	for _, delivery := range deliveries {
		out = append(out, publicWebhookDeliveryModel(delivery))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.WebhookDeliveryList{Items: out})
}

func (a *App) createAgentWebhook(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionCreateWebhook)
	if !ok {
		return
	}
	var request teamhubapi.WebhookCreateRequest
	if decodeStrictJSONWithNumbers(http.MaxBytesReader(c.Writer, c.Request.Body, webhookManagementMaxBytes), &request, "one webhook create object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook create request is invalid")
		return
	}
	if _, err := a.agentWebhookHandleKey(auth); a.writeAgentWebhookError(c, "create agent webhook", err) {
		return
	}
	created, err := a.webhooks.Create(c.Request.Context(), auth, agentWebhookCreateInput(request))
	if a.writeAgentWebhookError(c, "create agent webhook", err) {
		return
	}
	endpointModel, err := a.agentWebhookEndpointModel(auth, created.Endpoint)
	if a.writeAgentWebhookError(c, "create agent webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, teamhubapi.WebhookEndpointWithSecret{
		Endpoint: endpointModel,
		Secret:   agentWebhookUIOnlyHint,
	})
}

func (a *App) listAgentWebhooks(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionListWebhooks)
	if !ok {
		return
	}
	var request teamhubapi.AgentWebhookListRequest
	if c.Request.Body != nil {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &request, "optional webhook list object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook list request is invalid")
			return
		}
	}
	limit := webhook.DefaultListLimit
	if request.Limit != nil {
		limit = *request.Limit
	}
	items, err := a.webhooks.List(c.Request.Context(), auth, limit)
	if a.writeAgentWebhookError(c, "list agent webhooks", err) {
		return
	}
	out := make([]teamhubapi.WebhookEndpoint, 0, len(items))
	for _, item := range items {
		model, err := a.agentWebhookEndpointModel(auth, item)
		if a.writeAgentWebhookError(c, "list agent webhooks", err) {
			return
		}
		out = append(out, model)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.WebhookEndpointList{Items: out})
}

func (a *App) getAgentWebhook(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionGetWebhook)
	if !ok {
		return
	}
	var request teamhubapi.AgentWebhookIdRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &request, "one webhook_id object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook get request is invalid")
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "get agent webhook", err) {
		return
	}
	ep, err := a.webhooks.Get(c.Request.Context(), auth, hookID)
	if a.writeAgentWebhookError(c, "get agent webhook", err) {
		return
	}
	model, err := a.agentWebhookEndpointModel(auth, ep)
	if a.writeAgentWebhookError(c, "get agent webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, model)
}

func (a *App) updateAgentWebhook(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionUpdateWebhook)
	if !ok {
		return
	}
	payload, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, webhookManagementMaxBytes))
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook update request exceeds maximum size limit")
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook update request is invalid")
		return
	}
	var request teamhubapi.AgentWebhookUpdateRequest
	if decodeStrictJSONWithNumbers(bytes.NewReader(payload), &request, "one webhook update object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook update request is invalid")
		return
	}
	input, err := agentWebhookUpdateInput(request, payload)
	if a.writeAgentWebhookError(c, "update agent webhook", err) {
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "update agent webhook", err) {
		return
	}
	updated, err := a.webhooks.Update(c.Request.Context(), auth, hookID, input)
	if a.writeAgentWebhookError(c, "update agent webhook", err) {
		return
	}
	model, err := a.agentWebhookEndpointModel(auth, updated)
	if a.writeAgentWebhookError(c, "update agent webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, model)
}

func (a *App) rotateAgentWebhookSecret(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionRotateWebhook)
	if !ok {
		return
	}
	var request teamhubapi.AgentWebhookIdRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &request, "one webhook_id object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook rotate-secret request is invalid")
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "rotate agent webhook secret", err) {
		return
	}
	rotated, err := a.webhooks.RotateSecret(c.Request.Context(), auth, hookID)
	if a.writeAgentWebhookError(c, "rotate agent webhook secret", err) {
		return
	}
	endpointModel, err := a.agentWebhookEndpointModel(auth, rotated.Endpoint)
	if a.writeAgentWebhookError(c, "rotate agent webhook secret", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.WebhookEndpointWithSecret{
		Endpoint: endpointModel,
		Secret:   agentWebhookUIOnlyHint,
	})
}

func (a *App) deleteAgentWebhook(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionDeleteWebhook)
	if !ok {
		return
	}
	var request teamhubapi.AgentWebhookIdRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &request, "one webhook_id object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook delete request is invalid")
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "delete agent webhook", err) {
		return
	}
	if err := a.webhooks.Delete(c.Request.Context(), auth, hookID); a.writeAgentWebhookError(c, "delete agent webhook", err) {
		return
	}
	c.JSON(http.StatusOK, teamhubapi.AgentWebhookDeleteResponse{
		Deleted:   true,
		WebhookId: strings.TrimSpace(request.WebhookId),
	})
}

type agentWebhookDeliveriesRunner func(ctx context.Context, auth webhook.Authority, hookID string, limit int) (webhook.Endpoint, []webhook.Delivery, error)

func (a *App) listAgentWebhookDeliveries(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionWebhookDeliveries)
	if !ok {
		return
	}
	a.listAgentWebhookDeliveriesWithRunner(c, auth, a.webhooks.ListDeliveriesWithEndpoint)
}

func (a *App) listAgentWebhookDeliveriesWithRunner(c *gin.Context, auth webhook.Authority, runList agentWebhookDeliveriesRunner) {
	var request teamhubapi.AgentWebhookDeliveriesRequest
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &request, "one webhook deliveries query object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook deliveries request is invalid")
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "list agent webhook deliveries", err) {
		return
	}
	limit := webhook.DefaultListLimit
	if request.Limit != nil {
		limit = *request.Limit
	}
	ep, deliveries, err := runList(c.Request.Context(), auth, hookID, limit)
	if a.writeAgentWebhookError(c, "list agent webhook deliveries", err) {
		return
	}
	out := make([]teamhubapi.WebhookDelivery, 0, len(deliveries))
	for _, delivery := range deliveries {
		agentHookID, err := a.encodeAgentWebhookID(auth, delivery.WebhookID)
		if a.writeAgentWebhookError(c, "list agent webhook deliveries", err) {
			return
		}
		out = append(out, agentWebhookDeliveryModel(delivery, agentHookID, ep.Filters.SubjectFrom))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubapi.WebhookDeliveryList{Items: out})
}

type agentWebhookCheckRunner func(ctx context.Context, auth webhook.Authority, hookID string, input webhook.CheckInput) (webhook.CheckResult, error)

func (a *App) checkAgentWebhook(c *gin.Context) {
	auth, ok := a.agentWebhookAuthority(c, webhook.ActionCheckWebhook)
	if !ok {
		return
	}
	a.checkAgentWebhookWithRunner(c, auth, a.webhooks.Check)
}

func (a *App) checkAgentWebhookWithRunner(c *gin.Context, auth webhook.Authority, runCheck agentWebhookCheckRunner) {
	rawBody, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, webhook.MaxCheckRequestBytes))
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubapi.AgentApiErrorCodePayloadTooLarge, "Webhook check request exceeds the 256 KiB limit")
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook check request is invalid")
		return
	}
	var request teamhubapi.AgentWebhookCheckRequest
	if decodeStrictJSONWithNumbers(bytes.NewReader(rawBody), &request, "one webhook check object is required") != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook check request is invalid")
		return
	}
	hookID, err := a.decodeAgentWebhookID(auth, request.WebhookId)
	if a.writeAgentWebhookError(c, "check agent webhook", err) {
		return
	}
	checkInput := webhook.CheckInput{
		Limit: request.Limit,
	}
	if request.SampleHeaders != nil {
		checkInput.SampleHeaders = *request.SampleHeaders
	}
	if request.Filters != nil {
		filters := agentWebhookFiltersToDomain(*request.Filters)
		checkInput.Filters = &filters
	}
	if rawPayload, hasPayload := extractRawJSONField(rawBody, "payload"); hasPayload {
		if len(rawPayload) > webhook.MaxCheckPayloadBytes {
			a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook check sample payload exceeds the 64 KiB limit", []teamhubapi.AgentApiErrorIssue{{
				Path:    "payload",
				Code:    "out_of_range",
				Message: "Sample payload must be at most 65536 bytes (64 KiB).",
			}})
			return
		}
		checkInput.RawPayload = rawPayload
	}
	result, err := runCheck(c.Request.Context(), auth, hookID, checkInput)
	if errors.Is(err, webhook.ErrPayloadTooLarge) {
		a.writeAgentAPIErrorWithIssues(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook check sample payload exceeds the 64 KiB limit", []teamhubapi.AgentApiErrorIssue{{
			Path:    "payload",
			Code:    "out_of_range",
			Message: "Sample payload must be at most 65536 bytes (64 KiB).",
		}})
		return
	}
	if a.writeAgentWebhookError(c, "check agent webhook", err) {
		return
	}
	draftSubjectFrom := ""
	if checkInput.Filters != nil {
		draftSubjectFrom = checkInput.Filters.SubjectFrom
	}
	model, err := a.agentWebhookCheckModel(auth, result, draftSubjectFrom)
	if a.writeAgentWebhookError(c, "check agent webhook", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, model)
}

func extractRawJSONField(body []byte, field string) ([]byte, bool) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, false
	}
	raw, ok := envelope[field]
	trimmed := bytes.TrimSpace(raw)
	if !ok || len(trimmed) == 0 || string(trimmed) == "null" {
		return nil, false
	}
	return trimmed, true
}

func (a *App) publicWebhookAuthority(c *gin.Context) (webhook.Authority, bool) {
	tenantID, actorID, ok := a.pocketNoteOwner(c)
	if !ok {
		return webhook.Authority{}, false
	}
	return webhook.Authority{
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CreatedByActorID: actorID,
	}, true
}

func (a *App) agentWebhookAuthority(c *gin.Context, action string) (webhook.Authority, bool) {
	token, ok := a.enterpriseAgentWebhookBearer(c, action)
	if !ok {
		return webhook.Authority{}, false
	}
	auth, err := a.webhooks.AgentAuthority(c.Request.Context(), a.agentAuth, token, action)
	if a.writeAgentAuthError(c, "authorize agent webhook "+action, err) {
		return webhook.Authority{}, false
	}
	return auth, true
}

func (a *App) writePublicWebhookError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, webhook.ErrPayloadTooLarge):
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Webhook payload exceeds the 1 MiB limit")
	case errors.Is(err, webhook.ErrTimestampReplay):
		a.writeError(c, http.StatusUnauthorized, "WEBHOOK_TIMESTAMP_REPLAY", "Webhook timestamp is outside the allowed replay window")
	case errors.Is(err, webhook.ErrSignatureInvalid):
		a.writeError(c, http.StatusUnauthorized, "WEBHOOK_SIGNATURE_INVALID", "Webhook signature verification failed")
	case errors.Is(err, webhook.ErrDisabled):
		a.writeError(c, http.StatusForbidden, "WEBHOOK_DISABLED", "Webhook endpoint is disabled")
	case errors.Is(err, webhook.ErrManagedWebhookForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Managed OAuth webhooks cannot be inspected or mutated manually")
	case errors.Is(err, webhook.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Webhook operation is not allowed")
	case errors.Is(err, webhook.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Webhook endpoint was not found")
	case errors.Is(err, webhook.ErrRateLimited):
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "Webhook hourly rate limit exceeded")
	case errors.Is(err, webhook.ErrPayloadInvalid), errors.Is(err, webhook.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Webhook input is invalid")
	case errors.Is(err, webhook.ErrSecretStorageUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "WEBHOOK_SECRET_STORAGE_UNAVAILABLE", "Webhook secret encryption storage is unavailable")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writeAgentWebhookError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, webhook.ErrPayloadTooLarge):
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook payload exceeds maximum size limit")
	case errors.Is(err, webhook.ErrInvalid), errors.Is(err, webhook.ErrPayloadInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubapi.AgentApiErrorCodeInvalidInput, "Webhook input is invalid")
	case errors.Is(err, webhook.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubapi.AgentApiErrorCodeNotFound, "Webhook endpoint was not found")
	case errors.Is(err, webhook.ErrManagedWebhookForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubapi.AgentApiErrorCodeOperationForbidden, "Managed OAuth webhooks cannot be inspected or mutated manually")
	case errors.Is(err, webhook.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubapi.AgentApiErrorCodeOperationForbidden, "Webhook operation is not allowed")
	case errors.Is(err, webhook.ErrSecretStorageUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubapi.AgentApiErrorCodeDependencyUnavailable, "Webhook secret encryption storage is unavailable")
	default:
		a.writeAgentAuthError(c, action, err)
	}
	return true
}

func publicWebhookCreateInput(req httpapi.WebhookCreateRequest) webhook.CreateInput {
	input := webhook.CreateInput{
		Name:             req.Name,
		Adapter:          webhook.Adapter(req.Adapter),
		TargetRoomID:     req.TargetRoomId,
		TargetAgentID:    req.TargetAgentId,
		RateLimitPerHour: req.RateLimitPerHour,
		Enabled:          req.Enabled,
	}
	if req.Filters != nil {
		input.Filters = publicWebhookFiltersToDomain(*req.Filters)
	}
	return input
}

func agentWebhookCreateInput(req teamhubapi.WebhookCreateRequest) webhook.CreateInput {
	input := webhook.CreateInput{
		Name:             req.Name,
		Adapter:          webhook.Adapter(req.Adapter),
		TargetRoomID:     req.TargetRoomId,
		TargetAgentID:    req.TargetAgentId,
		RateLimitPerHour: req.RateLimitPerHour,
		Enabled:          req.Enabled,
	}
	if req.Filters != nil {
		input.Filters = agentWebhookFiltersToDomain(*req.Filters)
	}
	return input
}

func publicWebhookUpdateInput(req httpapi.WebhookUpdateRequest, payload []byte) (webhook.UpdateInput, error) {
	input := webhook.UpdateInput{
		Name:             req.Name,
		RateLimitPerHour: req.RateLimitPerHour,
		Enabled:          req.Enabled,
	}
	if req.Filters != nil && req.FilterPatch != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	}
	if req.Filters != nil {
		filters := publicWebhookFiltersToDomain(*req.Filters)
		input.Filters = &filters
	} else if patch, ok, err := parseWebhookFilterPatch(payload); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.FilterPatch = patch
	}
	if targetRoom, ok, err := nullableStringPatch(payload, "target_room_id"); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.TargetRoomID = &targetRoom
	}
	if targetAgent, ok, err := nullableStringPatch(payload, "target_agent_id"); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.TargetAgentID = &targetAgent
	}
	return input, nil
}

func agentWebhookUpdateInput(req teamhubapi.AgentWebhookUpdateRequest, payload []byte) (webhook.UpdateInput, error) {
	input := webhook.UpdateInput{
		Name:             req.Name,
		RateLimitPerHour: req.RateLimitPerHour,
		Enabled:          req.Enabled,
	}
	if req.Filters != nil && req.FilterPatch != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	}
	if req.Filters != nil {
		filters := agentWebhookFiltersToDomain(*req.Filters)
		input.Filters = &filters
	} else if patch, ok, err := parseWebhookFilterPatch(payload); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.FilterPatch = patch
	}
	if targetRoom, ok, err := nullableStringPatch(payload, "target_room_id"); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.TargetRoomID = &targetRoom
	}
	if targetAgent, ok, err := nullableStringPatch(payload, "target_agent_id"); err != nil {
		return webhook.UpdateInput{}, webhook.ErrInvalid
	} else if ok {
		input.TargetAgentID = &targetAgent
	}
	return input, nil
}

// nullableStringPatch distinguishes an omitted JSON property from an explicit
// null clearing it or a non-empty string value.
func nullableStringPatch(payload []byte, field string) (*string, bool, error) {
	var body map[string]json.RawMessage
	if err := json.Unmarshal(payload, &body); err != nil {
		return nil, false, err
	}
	raw, found := body[field]
	if !found {
		return nil, false, nil
	}
	if string(bytes.TrimSpace(raw)) == "null" {
		return nil, true, nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil || value == "" {
		return nil, false, webhook.ErrInvalid
	}
	return &value, true, nil
}

func parseWebhookFilterPatch(payload []byte) (*webhook.FilterPatch, bool, error) {
	var body map[string]json.RawMessage
	if err := json.Unmarshal(payload, &body); err != nil {
		return nil, false, err
	}
	rawPatch, found := body["filter_patch"]
	if !found {
		return nil, false, nil
	}
	trimmed := bytes.TrimSpace(rawPatch)
	if string(trimmed) == "null" {
		return nil, false, webhook.ErrInvalid
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return nil, false, webhook.ErrInvalid
	}
	patch := &webhook.FilterPatch{}
	if rawWhere, ok := fields["where"]; ok {
		if string(bytes.TrimSpace(rawWhere)) == "null" {
			empty := []webhook.WhereRule{}
			patch.Where = &empty
		} else {
			var rules []httpapi.WebhookWhereRule
			if err := decodeStrictJSONWithNumbers(bytes.NewReader(rawWhere), &rules, "filter_patch.where must be one JSON array"); err != nil {
				return nil, false, webhook.ErrInvalid
			}
			domainRules := make([]webhook.WhereRule, 0, len(rules))
			for _, rule := range rules {
				item := webhook.WhereRule{
					Path:  rule.Path,
					Op:    string(rule.Op),
					Value: rule.Value,
				}
				if rule.Values != nil {
					item.Values = append([]any(nil), (*rule.Values)...)
				}
				domainRules = append(domainRules, item)
			}
			patch.Where = &domainRules
		}
	}
	if rawPick, ok := fields["pick"]; ok {
		if string(bytes.TrimSpace(rawPick)) == "null" {
			empty := []string{}
			patch.Pick = &empty
		} else {
			var pick []string
			if err := json.Unmarshal(rawPick, &pick); err != nil {
				return nil, false, webhook.ErrInvalid
			}
			patch.Pick = &pick
		}
	}
	if rawSubject, ok := fields["subject_from"]; ok {
		if string(bytes.TrimSpace(rawSubject)) == "null" {
			empty := ""
			patch.SubjectFrom = &empty
		} else {
			var subject string
			if err := json.Unmarshal(rawSubject, &subject); err != nil || strings.TrimSpace(subject) == "" {
				return nil, false, webhook.ErrInvalid
			}
			patch.SubjectFrom = &subject
		}
	}
	if rawContains, ok := fields["contains"]; ok {
		if string(bytes.TrimSpace(rawContains)) == "null" {
			empty := ""
			patch.Contains = &empty
		} else {
			var contains string
			if err := json.Unmarshal(rawContains, &contains); err != nil || strings.TrimSpace(contains) == "" {
				return nil, false, webhook.ErrInvalid
			}
			patch.Contains = &contains
		}
	}
	return patch, true, nil
}

func publicWebhookFiltersToDomain(filters httpapi.WebhookFilters) webhook.FilterConfig {
	out := webhook.FilterConfig{}
	if filters.SubjectFrom != nil {
		out.SubjectFrom = *filters.SubjectFrom
	}
	if filters.Contains != nil {
		out.Contains = *filters.Contains
	}
	if filters.Pick != nil {
		out.Pick = append([]string(nil), (*filters.Pick)...)
	}
	if filters.Where != nil {
		out.Where = make([]webhook.WhereRule, 0, len(*filters.Where))
		for _, rule := range *filters.Where {
			item := webhook.WhereRule{
				Path:  rule.Path,
				Op:    string(rule.Op),
				Value: rule.Value,
			}
			if rule.Values != nil {
				item.Values = append([]any(nil), (*rule.Values)...)
			}
			out.Where = append(out.Where, item)
		}
	}
	return out
}

func agentWebhookFiltersToDomain(filters teamhubapi.WebhookFilters) webhook.FilterConfig {
	out := webhook.FilterConfig{}
	if filters.SubjectFrom != nil {
		out.SubjectFrom = *filters.SubjectFrom
	}
	if filters.Contains != nil {
		out.Contains = *filters.Contains
	}
	if filters.Pick != nil {
		out.Pick = append([]string(nil), (*filters.Pick)...)
	}
	if filters.Where != nil {
		out.Where = make([]webhook.WhereRule, 0, len(*filters.Where))
		for _, rule := range *filters.Where {
			item := webhook.WhereRule{
				Path:  rule.Path,
				Op:    string(rule.Op),
				Value: rule.Value,
			}
			if rule.Values != nil {
				item.Values = append([]any(nil), (*rule.Values)...)
			}
			out.Where = append(out.Where, item)
		}
	}
	return out
}

func publicWebhookEndpointModel(ep webhook.Endpoint) httpapi.WebhookEndpoint {
	return httpapi.WebhookEndpoint{
		Id:               ep.ID,
		TenantId:         ep.TenantID,
		OwnerActorId:     ep.OwnerActorID,
		Name:             ep.Name,
		IngestPath:       "/hooks/v1/" + ep.ID,
		TargetRoomId:     ep.TargetRoomID,
		TargetAgentId:    ep.TargetAgentID,
		Adapter:          httpapi.WebhookAdapter(ep.Adapter),
		SecretEpoch:      ep.SecretEpoch,
		Filters:          publicWebhookFiltersModel(ep.Filters),
		RateLimitPerHour: ep.RateLimitPerHour,
		Enabled:          ep.Enabled,
		CreatedByActorId: ep.CreatedByActorID,
		CreatedAt:        ep.CreatedAt,
		UpdatedAt:        ep.UpdatedAt,
	}
}

// agentWebhookHandleKey derives a tenant- and owner-scoped 128-bit key used to
// bijectively map real inbound webhook IDs to opaque Agent API handles so Agent
// callers can manage endpoints without learning or reconstructing /hooks/v1/<id>.
func (a *App) agentWebhookHandleKey(auth webhook.Authority) ([]byte, error) {
	ikm := a.cfg.ExternalApps.SecretEncryptionKey
	if ikm == "" {
		ikm = a.cfg.SigningKey
	}
	if ikm == "" {
		return nil, webhook.ErrSecretStorageUnavailable
	}
	info := agentWebhookHandleInfoPrefix + ":" + auth.TenantID + ":" + auth.OwnerActorID
	return hkdf.Key(sha256.New, []byte(ikm), []byte(agentWebhookHandleSalt), info, aes.BlockSize)
}

func parseWebhookIDBytes(id string) ([]byte, bool) {
	hexPart, ok := strings.CutPrefix(strings.TrimSpace(id), "wh_")
	if !ok || len(hexPart) < 16 || len(hexPart) > 32 || len(hexPart)%2 != 0 {
		return nil, false
	}
	for i := range len(hexPart) {
		c := hexPart[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return nil, false
		}
	}
	raw, err := hex.DecodeString(hexPart)
	if err != nil {
		return nil, false
	}
	return raw, true
}

func permuteWebhookIDBytes(key, raw []byte, encrypt bool) ([]byte, error) {
	if len(raw) == aes.BlockSize {
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		out := make([]byte, aes.BlockSize)
		if encrypt {
			block.Encrypt(out, raw)
		} else {
			block.Decrypt(out, raw)
		}
		return out, nil
	}
	// Bijective 8-round Feistel permutation for shorter even-byte webhook IDs (8..15 bytes).
	out := append([]byte(nil), raw...)
	leftLen := len(out) / 2
	left := out[:leftLen]
	right := out[leftLen:]
	applyRound := func(round byte) {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte{round})
		if round%2 == 0 {
			mac.Write(right)
			mask := mac.Sum(nil)
			for i := range left {
				left[i] ^= mask[i]
			}
		} else {
			mac.Write(left)
			mask := mac.Sum(nil)
			for i := range right {
				right[i] ^= mask[i]
			}
		}
	}
	if encrypt {
		for r := byte(0); r < 8; r++ {
			applyRound(r)
		}
	} else {
		for r := 7; r >= 0; r-- {
			applyRound(byte(r))
		}
	}
	return out, nil
}

func (a *App) encodeAgentWebhookID(auth webhook.Authority, realID string) (string, error) {
	key, err := a.agentWebhookHandleKey(auth)
	if err != nil {
		return "", err
	}
	raw, ok := parseWebhookIDBytes(realID)
	if !ok {
		return "", webhook.ErrInvalid
	}
	enc, err := permuteWebhookIDBytes(key, raw, true)
	if err != nil {
		return "", err
	}
	return "wh_" + hex.EncodeToString(enc), nil
}

func (a *App) decodeAgentWebhookID(auth webhook.Authority, handle string) (string, error) {
	key, err := a.agentWebhookHandleKey(auth)
	if err != nil {
		return "", err
	}
	raw, ok := parseWebhookIDBytes(handle)
	if !ok {
		return "", webhook.ErrNotFound
	}
	dec, err := permuteWebhookIDBytes(key, raw, false)
	if err != nil {
		return "", err
	}
	return "wh_" + hex.EncodeToString(dec), nil
}

func (a *App) agentWebhookEndpointModel(auth webhook.Authority, ep webhook.Endpoint) (teamhubapi.WebhookEndpoint, error) {
	agentID, err := a.encodeAgentWebhookID(auth, ep.ID)
	if err != nil {
		return teamhubapi.WebhookEndpoint{}, err
	}
	realHookID := ""
	if ep.ID != "" && ep.ID != agentID {
		realHookID = ep.ID
	}
	return teamhubapi.WebhookEndpoint{
		Id:               agentID,
		TenantId:         ep.TenantID,
		OwnerActorId:     ep.OwnerActorID,
		Name:             webhook.RedactAgentText(ep.Name, realHookID),
		IngestPath:       agentWebhookUIOnlyHint,
		TargetRoomId:     ep.TargetRoomID,
		TargetAgentId:    ep.TargetAgentID,
		Adapter:          teamhubapi.WebhookAdapter(ep.Adapter),
		SecretEpoch:      ep.SecretEpoch,
		Filters:          agentWebhookFiltersModel(ep.Filters, realHookID),
		RateLimitPerHour: ep.RateLimitPerHour,
		Enabled:          ep.Enabled,
		CreatedByActorId: ep.CreatedByActorID,
		CreatedAt:        ep.CreatedAt,
		UpdatedAt:        ep.UpdatedAt,
	}, nil
}

func publicWebhookFiltersModel(filters webhook.FilterConfig) httpapi.WebhookFilters {
	out := httpapi.WebhookFilters{}
	if filters.SubjectFrom != "" {
		subject := filters.SubjectFrom
		out.SubjectFrom = &subject
	}
	if filters.Contains != "" {
		contains := filters.Contains
		out.Contains = &contains
	}
	if len(filters.Pick) > 0 {
		pick := append([]string(nil), filters.Pick...)
		out.Pick = &pick
	}
	if len(filters.Where) > 0 {
		rules := make([]httpapi.WebhookWhereRule, 0, len(filters.Where))
		for _, rule := range filters.Where {
			item := httpapi.WebhookWhereRule{
				Path:  rule.Path,
				Op:    httpapi.WebhookWhereOp(rule.Op),
				Value: rule.Value,
			}
			if len(rule.Values) > 0 {
				vals := append([]any(nil), rule.Values...)
				item.Values = &vals
			}
			rules = append(rules, item)
		}
		out.Where = &rules
	}
	return out
}

func agentWebhookFiltersModel(filters webhook.FilterConfig, realHookID string) teamhubapi.WebhookFilters {
	out := teamhubapi.WebhookFilters{}
	if filters.SubjectFrom != "" {
		subject := webhook.RedactAgentText(filters.SubjectFrom, realHookID)
		out.SubjectFrom = &subject
	}
	if filters.Contains != "" {
		contains := webhook.RedactAgentText(filters.Contains, realHookID)
		out.Contains = &contains
	}
	if len(filters.Pick) > 0 {
		pick := make([]string, len(filters.Pick))
		for i, p := range filters.Pick {
			pick[i] = webhook.RedactAgentText(p, realHookID)
		}
		out.Pick = &pick
	}
	if len(filters.Where) > 0 {
		rules := make([]teamhubapi.WebhookWhereRule, 0, len(filters.Where))
		for _, rule := range filters.Where {
			sensitivePath := webhook.IsSensitivePreviewKey(rule.Path)
			item := teamhubapi.WebhookWhereRule{
				Path:  webhook.RedactAgentText(rule.Path, realHookID),
				Op:    teamhubapi.WebhookWhereOp(rule.Op),
				Value: redactAgentWebhookFilterValue(rule.Value, sensitivePath, realHookID),
			}
			if len(rule.Values) > 0 {
				vals := make([]any, len(rule.Values))
				for i, val := range rule.Values {
					vals[i] = redactAgentWebhookFilterValue(val, sensitivePath, realHookID)
				}
				item.Values = &vals
			}
			rules = append(rules, item)
		}
		out.Where = &rules
	}
	return out
}

func redactAgentWebhookFilterValue(v any, sensitivePath bool, realHookID string) any {
	if v == nil {
		return nil
	}
	if sensitivePath {
		return webhook.RedactedPreviewValue
	}
	switch x := v.(type) {
	case string:
		return webhook.RedactAgentText(x, realHookID)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = redactAgentWebhookFilterValue(elem, false, realHookID)
		}
		return out
	case map[string]any:
		return webhook.RedactSensitiveTokenInMap(webhook.RedactPreviewMap(x), realHookID)
	default:
		return v
	}
}

func publicWebhookDeliveryModel(d webhook.Delivery) httpapi.WebhookDelivery {
	summary := d.PayloadSummary
	if summary == nil {
		summary = map[string]any{}
	}
	model := httpapi.WebhookDelivery{
		Id:             d.ID,
		WebhookId:      d.WebhookID,
		Adapter:        httpapi.WebhookAdapter(d.Adapter),
		Status:         httpapi.WebhookDeliveryStatus(d.Status),
		HttpStatus:     d.HTTPStatus,
		PayloadSummary: summary,
		ReceivedAt:     d.ReceivedAt,
	}
	if d.EventType != "" {
		eventType := d.EventType
		model.EventType = &eventType
	}
	if d.SubjectKey != "" {
		subjectKey := d.SubjectKey
		model.SubjectKey = &subjectKey
	}
	if d.ErrorCode != "" {
		errorCode := d.ErrorCode
		model.ErrorCode = &errorCode
	}
	if len(d.SanitizedHeaders) > 0 {
		headers := webhook.SanitizeWebhookHeaderMap(d.SanitizedHeaders)
		if len(headers) > 0 {
			model.SanitizedHeaders = &headers
		}
	}
	return model
}

func agentWebhookDeliveryModel(d webhook.Delivery, agentWebhookID string, subjectFromHints ...string) teamhubapi.WebhookDelivery {
	realHookID := ""
	if d.WebhookID != "" && d.WebhookID != agentWebhookID {
		realHookID = d.WebhookID
	}
	summary := webhook.RedactSensitiveTokenInMap(webhook.RedactPreviewMap(d.PayloadSummary), realHookID)
	model := teamhubapi.WebhookDelivery{
		Id:             d.ID,
		WebhookId:      agentWebhookID,
		Adapter:        teamhubapi.WebhookAdapter(d.Adapter),
		Status:         teamhubapi.WebhookDeliveryStatus(d.Status),
		HttpStatus:     d.HTTPStatus,
		PayloadSummary: summary,
		ReceivedAt:     d.ReceivedAt,
	}
	if len(d.SanitizedHeaders) > 0 {
		headers := webhook.SanitizeWebhookHeaderMap(d.SanitizedHeaders)
		redactedHeaders := make(map[string]string, len(headers))
		for k, v := range headers {
			safeKey := webhook.RedactAgentText(k, realHookID)
			if safeKey != k {
				redactedHeaders[safeKey] = webhook.RedactedPreviewValue
				continue
			}
			redactedHeaders[safeKey] = webhook.RedactAgentText(webhook.RedactSensitiveToken(v, realHookID), realHookID)
		}
		if len(redactedHeaders) > 0 {
			model.SanitizedHeaders = &redactedHeaders
		}
	}
	if d.EventType != "" {
		eventType := webhook.RedactAgentText(webhook.RedactSensitiveToken(webhook.RedactSubjectKey(d.EventType), realHookID), realHookID)
		model.EventType = &eventType
	}
	if d.SubjectKey != "" {
		subjectKey := webhook.RedactAgentText(webhook.RedactSensitiveToken(webhook.RedactSubjectKey(d.SubjectKey, subjectFromHints...), realHookID), realHookID)
		model.SubjectKey = &subjectKey
	}
	if d.ErrorCode != "" {
		errorCode := d.ErrorCode
		model.ErrorCode = &errorCode
	}
	return model
}

func (a *App) agentWebhookCheckModel(auth webhook.Authority, result webhook.CheckResult, subjectFromHints ...string) (teamhubapi.AgentWebhookCheckResponse, error) {
	agentHookID, err := a.encodeAgentWebhookID(auth, result.Endpoint.ID)
	if err != nil {
		return teamhubapi.AgentWebhookCheckResponse{}, err
	}
	realHookID := ""
	if result.Endpoint.ID != "" && result.Endpoint.ID != agentHookID {
		realHookID = result.Endpoint.ID
	}
	allSubjectHints := make([]string, 0, 1+len(subjectFromHints))
	allSubjectHints = append(allSubjectHints, result.Endpoint.Filters.SubjectFrom)
	allSubjectHints = append(allSubjectHints, subjectFromHints...)
	items := make([]teamhubapi.AgentWebhookCheckItem, 0, len(result.Items))
	for _, item := range result.Items {
		failedRules := make([]teamhubapi.AgentWebhookCheckRuleFailure, 0, len(item.FailedRules))
		for _, failure := range item.FailedRules {
			failedRules = append(failedRules, teamhubapi.AgentWebhookCheckRuleFailure{
				RuleIndex: failure.RuleIndex,
				Path:      webhook.RedactAgentText(failure.Path, realHookID),
				Op:        teamhubapi.WebhookWhereOp(failure.Op),
				Reason:    webhook.RedactAgentText(failure.Reason, realHookID),
			})
		}
		preview := webhook.RedactSensitiveTokenInMap(webhook.RedactPreviewMap(item.PickedPreview), realHookID)
		entry := teamhubapi.AgentWebhookCheckItem{
			Matched:       item.Matched,
			Indeterminate: item.Indeterminate,
			FailedRules:   failedRules,
			PickedPreview: preview,
		}
		if item.DeliveryID != "" {
			id := item.DeliveryID
			entry.DeliveryId = &id
		}
		if item.OriginalStatus != "" {
			status := teamhubapi.WebhookDeliveryStatus(item.OriginalStatus)
			entry.OriginalStatus = &status
		}
		if item.ReceivedAt != nil {
			ts := item.ReceivedAt.UTC()
			entry.ReceivedAt = &ts
		}
		if item.SubjectKey != "" {
			subj := webhook.RedactAgentText(webhook.RedactSensitiveToken(webhook.RedactSubjectKey(item.SubjectKey, allSubjectHints...), realHookID), realHookID)
			entry.SubjectKey = &subj
		}
		if item.Note != "" {
			note := webhook.RedactAgentText(item.Note, realHookID)
			entry.Note = &note
		}
		items = append(items, entry)
	}
	return teamhubapi.AgentWebhookCheckResponse{
		WebhookId:          agentHookID,
		WebhookName:        webhook.RedactAgentText(result.Endpoint.Name, realHookID),
		Adapter:            teamhubapi.WebhookAdapter(result.Endpoint.Adapter),
		Enabled:            result.Endpoint.Enabled,
		Mode:               teamhubapi.AgentWebhookCheckResponseMode(result.Mode),
		TotalCount:         result.TotalCount,
		MatchedCount:       result.MatchedCount,
		UnmatchedCount:     result.UnmatchedCount,
		IndeterminateCount: result.IndeterminateCount,
		Items:              items,
	}, nil
}

func publicWebhookReceiveModel(result webhook.ReceiveResult) httpapi.WebhookReceiveResponse {
	resp := httpapi.WebhookReceiveResponse{
		DeliveryId: result.DeliveryID,
		Status:     httpapi.WebhookDeliveryStatus(result.Status),
	}
	if result.EventType != "" {
		eventType := result.EventType
		resp.EventType = &eventType
	}
	if result.SubjectKey != "" {
		subjectKey := result.SubjectKey
		resp.SubjectKey = &subjectKey
	}
	if len(result.MatchedTaskIDs) > 0 {
		matched := append([]string(nil), result.MatchedTaskIDs...)
		resp.MatchedTaskIds = &matched
	}
	if result.TriggeredRoutineID != "" {
		routineID := result.TriggeredRoutineID
		resp.TriggeredRoutineId = &routineID
	}
	if result.MessageID != "" {
		messageID := result.MessageID
		resp.MessageId = &messageID
	}
	if result.Duplicate {
		dup := true
		resp.Duplicate = &dup
	}
	return resp
}
