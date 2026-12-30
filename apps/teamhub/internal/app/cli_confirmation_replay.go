package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// authorizeCliConfirmationAccess enforces hard pre-card security gates and
// resolves the Sponsor-visible confirmation room before any confirmation
// idempotency lookup or decision creation.
func (a *App) authorizeCliConfirmationAccess(
	c *gin.Context,
	auth agentauth.Authorization,
	spec CliConfirmationSpec,
) (string, bool) {
	ctx := c.Request.Context()
	// Hard pre-card security gates: external non-Owner, read_only_sweep, and
	// alter_ego Task contexts must fail closed with HTTP 403 and NEVER open a card.
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrExternalNonOwnerForbidden)
		return "", false
	}
	if auth.IsReadOnlySweep() {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrReadOnlySweepForbidden)
		return "", false
	}
	if auth.ParticipantTaskID != "" {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrTaskContextForbidden)
		return "", false
	}
	if auth.Principal == nil || strings.TrimSpace(auth.SponsorActorID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires a Human Sponsor")
		return "", false
	}
	if spec.HostOwnerRequired {
		if strings.TrimSpace(auth.SponsorAccountID) == "" {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return "", false
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return "", false
		}
		if err != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
			return "", false
		}
		if strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(auth.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return "", false
		}
	}

	roomID, err := a.resolveCliConfirmationRoom(ctx, auth)
	if err != nil || strings.TrimSpace(roomID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Run this command from a chat its sponsor can see to request confirmation")
		return "", false
	}
	return roomID, true
}

func computeCliConfirmationRequestHash(
	roomID string,
	auth agentauth.Authorization,
	spec CliConfirmationSpec,
	frozenDigest string,
) ([32]byte, error) {
	hashDigest := frozenDigest
	if spec.ExcludeExpectedStateVersionFromIdempotencyHash || len(spec.IdempotencyParams) > 0 || hashDigest == "" {
		hashParams := spec.Params
		if len(spec.IdempotencyParams) > 0 {
			hashParams = spec.IdempotencyParams
		}
		hashReq := typedcard.CliActionConfirmationRequest{
			ActionCode:        spec.ActionCode,
			Domain:            spec.Domain,
			ComputerID:        spec.ComputerID,
			HostOwnerRequired: spec.HostOwnerRequired,
			SponsorActorID:    auth.SponsorActorID,
			SponsorAccountID:  auth.SponsorAccountID,
			Params:            hashParams,
		}
		if !spec.ExcludeExpectedStateVersionFromIdempotencyHash {
			hashReq.ExpectedStateVersion = spec.ExpectedStateVersion
		}
		var err error
		hashDigest, err = typedcard.ComputeCliActionDigest(hashReq)
		if err != nil {
			return [32]byte{}, err
		}
	}
	hashInput := roomID + "\x00" + hashDigest
	if spec.RequestFingerprint != "" {
		hashInput += "\x00" + spec.RequestFingerprint
	}
	return sha256.Sum256([]byte(hashInput)), nil
}

func sanitizedCliConfirmationSummary(spec CliConfirmationSpec) string {
	sanitizedSummary := SanitizeAgentRationale(spec.ActionSummary)
	if sanitizedSummary != "" {
		return sanitizedSummary
	}
	if sanitizedTarget := SanitizeAgentRationale(spec.TargetSummary); sanitizedTarget != "" {
		return sanitizedTarget
	}
	return spec.ActionCode
}

// tryWriteCliConfirmationReplay checks for an existing idempotency entry before
// live state validation runs. It returns true when a replay receipt or error
// response has been written, and false when no prior record exists.
func (a *App) tryWriteCliConfirmationReplay(
	c *gin.Context,
	auth agentauth.Authorization,
	spec CliConfirmationSpec,
) bool {
	key := strings.TrimSpace(spec.OperationID)
	if key == "" {
		key = strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	}
	if key == "" {
		return false
	}
	if !utf8.ValidString(key) || !cliOperationIDPattern.MatchString(key) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be 1 to 128 ASCII identifier characters without NUL or control bytes")
		return true
	}

	roomID, ok := a.authorizeCliConfirmationAccess(c, auth, spec)
	if !ok {
		return true
	}
	hash, err := computeCliConfirmationRequestHash(roomID, auth, spec, "")
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request parameters are invalid")
		return true
	}
	card, found, err := a.lookupCliConfirmationReplay(
		c.Request.Context(),
		roomID,
		auth.AgentID,
		key,
		hash[:],
		auth.Principal,
		spec.SharedIdempotencyKey,
	)
	if errors.Is(err, typedcard.ErrInvalid) && !errors.Is(err, typedcard.ErrAssigneeNotMember) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request is invalid")
		return true
	}
	if a.writeDecisionRequestError(c, err) {
		return true
	}
	if !found {
		return false
	}

	summary := sanitizedCliConfirmationSummary(spec)
	riskLevel := spec.RiskLevel
	actionDigest := ""
	if len(card.DecisionView) > 0 {
		var view typedcard.CliActionConfirmationView
		if json.Unmarshal(card.DecisionView, &view) == nil {
			if s := SanitizeAgentRationale(view.TargetSummary); s != "" {
				summary = s
			}
			if view.RiskLevel != "" {
				riskLevel = view.RiskLevel
			}
			actionDigest = view.ActionDigest
		}
	}
	a.writeCliConfirmationReceipt(
		c,
		auth,
		roomID,
		spec.ActionCode,
		spec.Domain,
		riskLevel,
		actionDigest,
		spec.ComputerID,
		spec.HostOwnerRequired,
		summary,
		card,
	)
	return true
}

func (a *App) lookupCliConfirmationReplay(
	ctx context.Context,
	roomID, agentID, key string,
	requestHash []byte,
	principal *agentcredential.Principal,
	sharedKey *idempotency.Key,
) (typedcard.CreateResult, bool, error) {
	if a.cliActions != nil && a.cliActions.replayLookup != nil {
		return a.cliActions.replayLookup(ctx, roomID, agentID, key, requestHash, principal, sharedKey)
	}
	if a.cliCreateDecision != nil {
		return typedcard.CreateResult{}, false, nil
	}
	if a.typedCards == nil {
		return typedcard.CreateResult{}, false, errors.New("typed card service is unavailable")
	}
	return a.typedCards.LookupCliActionConfirmationReplay(ctx, roomID, agentID, key, requestHash, principal, sharedKey)
}

func (a *App) writeCliConfirmationReceipt(
	c *gin.Context,
	auth agentauth.Authorization,
	roomID, actionCode, domain, riskLevel, actionDigest, computerID string,
	hostOwnerRequired bool,
	actionSummary string,
	card typedcard.CreateResult,
) {
	expiresAt := ""
	if card.ExpiresAt != nil && !card.ExpiresAt.IsZero() {
		expiresAt = card.ExpiresAt.UTC().Format(time.RFC3339)
	}
	a.log().InfoContext(c.Request.Context(), "cli_action_confirmation.issued",
		"request_id", requestIDOrNew(c),
		"decision_id", card.DecisionID,
		"room_id", roomID,
		"message_id", card.MessageID,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"sponsor_actor_id", auth.SponsorActorID,
		"action_code", actionCode,
		"domain", domain,
		"risk_level", riskLevel,
		"action_digest", actionDigest,
		"computer_id", computerID,
		"host_owner_required", hostOwnerRequired,
		"replay", card.Replay,
	)

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, CliPendingConfirmationResponse{
		Status:            "pending_confirmation",
		ApprovalRequestID: card.DecisionID,
		RoomID:            roomID,
		MessageID:         card.MessageID,
		ExpiresAt:         expiresAt,
		ActionCode:        actionCode,
		ActionSummary:     actionSummary,
	})
}
