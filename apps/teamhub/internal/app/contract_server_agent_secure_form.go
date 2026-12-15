package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// requestAgentSecureForm posts a secure_form decision card asking the owner of
// the Agent's Local Computer to fill sensitive fields directly into the
// verified site on their local machine. No field values ever pass through this
// request, TeamHub storage, or the card.
func (a *App) requestAgentSecureForm(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	auth, err := a.agentAuth.Authorize(ctx, token, "request_secure_form")
	if a.writeAgentAuthError(c, "request secure form", err) {
		return
	}
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Secure form requires an Agent identity")
		return
	}
	var req api.RequestAgentSecureFormJSONRequestBody
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "request body must contain one JSON object"); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Secure form request is invalid")
		return
	}
	computerID, ownerID, err := a.agents.LocalComputerPlacement(
		ctx,
		auth.TenantID,
		auth.AgentActorID,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeOperationForbidden, "This Agent does not run on a Local Computer, so it cannot request a local secure form fill")
		return
	}
	if err != nil {
		a.logger.Error("read secure form placement", "error", err)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Secure form is temporarily unavailable")
		return
	}
	roomID, err := a.humanConfirmationRoom(ctx, auth, ownerID)
	if err != nil || roomID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "The Computer owner has no chat with this Agent to show the secure form card")
		return
	}
	if auth.ParticipantTaskID == "" && auth.RoomID != "" && roomID != auth.RoomID {
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeOperationForbidden, "The owner of this Computer is not in this chat, so they cannot complete the secure form here")
		return
	}

	fields := make([]typedcard.SecureFormField, 0, len(req.Fields))
	for _, f := range req.Fields {
		item := typedcard.SecureFormField{
			ID:        f.Id,
			Label:     f.Label,
			FieldType: string(f.FieldType),
		}
		if f.Required != nil {
			item.Required = *f.Required
		}
		if f.BrowserRef != nil {
			item.BrowserRef = *f.BrowserRef
		}
		if f.VaultField != nil {
			item.VaultField = *f.VaultField
		}
		if f.Placeholder != nil {
			item.Placeholder = *f.Placeholder
		}
		fields = append(fields, item)
	}

	allowSave := true
	if req.AllowSaveToVault != nil {
		allowSave = *req.AllowSaveToVault
	}
	decision := typedcard.SecureFormDecision{
		ComputerID:       computerID,
		AgentID:          auth.AgentID,
		TargetDomain:     req.TargetDomain,
		AllowSaveToVault: allowSave,
		Fields:           fields,
	}
	if req.Prompt != nil {
		decision.Prompt = *req.Prompt
	}
	if req.TargetUrlOrigin != nil {
		decision.TargetURLOrigin = *req.TargetUrlOrigin
	}
	if req.VaultKind != nil {
		decision.VaultKind = string(*req.VaultKind)
	}
	if req.SuggestedVaultTitle != nil {
		decision.SuggestedVaultTitle = *req.SuggestedVaultTitle
	}

	payloadHashBytes, _ := json.Marshal(req)
	digest := sha256.Sum256(append([]byte(roomID+"\x00"+auth.AgentActorID+"\x00"+computerID+"\x00"+strings.ToLower(strings.TrimSpace(req.TargetDomain))+"\x00"), payloadHashBytes...))
	result, err := a.typedCards.CreateDecision(ctx, roomID, auth.AgentID, "secure-form-"+idgen.New("request"), digest[:], typedcard.DecisionCommand{
		Principal:      auth.Principal,
		DeciderActorID: ownerID,
		AlterEgoTaskID: auth.ParticipantTaskID,
		SecureForm:     &decision,
	})
	if a.writeAgentDecisionCardError(c, "create secure form card", "Secure form cards are unavailable in this chat", "Secure form is temporarily unavailable", err) {
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"status":         "secure_form_requested",
		"room_id":        roomID,
		"message_id":     result.MessageID,
		"interaction_id": result.DecisionID,
	})
}
