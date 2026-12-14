package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	// ErrCliComputerNotBound reports that the authenticated Agent is not placed
	// on a Local Computer.
	ErrCliComputerNotBound = errors.New("agent is not placed on a local computer")
	// ErrCliComputerOwnershipForbidden reports that the Agent Sponsor does not
	// own the bound Local Computer or is not the deployment host owner.
	ErrCliComputerOwnershipForbidden = errors.New("agent sponsor does not own the bound computer or host")
	// ErrCliComputerUnavailable reports a transient failure resolving the
	// Agent's Local Computer or host ownership.
	ErrCliComputerUnavailable = errors.New("local computer service is temporarily unavailable")
)

// CliConfirmationSpec carries the server-side inputs required to open (or
// reuse) a Tier C cli_action_confirmation card and emit a unified
// pending_confirmation receipt.
type CliConfirmationSpec struct {
	ActionCode           string
	Domain               string
	RiskLevel            string
	ComputerID           string
	HostOwnerRequired    bool
	ExpectedStateVersion string
	Params               json.RawMessage
	FrozenDiff           []typedcard.CliActionDiffItem
	AgentRationale       string
	TargetSummary        string
	ActionSummary        string
	CommandPreview       string
	RiskFlags            []string
	OperationID          string
}

// CliPendingConfirmationResponse is the unified HTTP 200 receipt returned when
// a Tier C Agent CLI action posts or reuses a cli_action_confirmation card.
type CliPendingConfirmationResponse struct {
	Status            string `json:"status"`
	ApprovalRequestID string `json:"approval_request_id"`
	RoomID            string `json:"room_id"`
	MessageID         string `json:"message_id"`
	ExpiresAt         string `json:"expires_at"`
	ActionCode        string `json:"action_code"`
	ActionSummary     string `json:"action_summary"`
}

// authorizeCliFacadeAction extracts a strict Agent bearer credential, authorizes
// action through ActionPolicyTable, writes a structured audit record, and maps
// failures strictly onto canonical teamhubagentapi error envelopes (401/403/400/503).
func (a *App) authorizeCliFacadeAction(c *gin.Context, action string) (agentauth.Authorization, bool) {
	token, ok := strictAgentBearer(c)
	if !ok {
		a.log().WarnContext(c.Request.Context(), "cli_facade.auth_denied",
			"request_id", requestIDOrNew(c),
			"action", action,
			"error_code", string(teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid),
		)
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
		return agentauth.Authorization{}, false
	}
	if a.agentAuth == nil {
		a.log().WarnContext(c.Request.Context(), "cli_facade.auth_unavailable",
			"request_id", requestIDOrNew(c),
			"action", action,
			"error_code", string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable),
		)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Authorization service is temporarily unavailable")
		return agentauth.Authorization{}, false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, action)
	if err != nil {
		a.writeCliFacadeAuthError(c, action, err)
		return agentauth.Authorization{}, false
	}
	if auth.Principal == nil {
		a.writeCliFacadeAuthError(c, action, agentauth.ErrForbidden)
		return agentauth.Authorization{}, false
	}
	a.log().InfoContext(c.Request.Context(), "cli_facade.authorized",
		"request_id", requestIDOrNew(c),
		"action", action,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"agent_type", auth.AgentType,
		"policy_mode", auth.PolicyMode,
		"external_non_owner", auth.ExternalAttribution.ExternalNonOwner,
	)
	return auth, true
}

func (a *App) writeCliFacadeAuthError(c *gin.Context, action string, err error) {
	ctx := c.Request.Context()
	reqID := requestIDOrNew(c)
	switch {
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid))
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
	case errors.Is(err, agentauth.ErrInvalid):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeInvalidRequest))
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent command target is invalid")
	case errors.Is(err, agentauth.ErrReadOnlySweepForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "read_only_sweep")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden under read_only_sweep policy")
	case errors.Is(err, agentauth.ErrExternalNonOwnerForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "external_non_owner")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden in an external non-Owner context")
	case errors.Is(err, agentauth.ErrTaskContextForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "task_context")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, agentauth.TaskContextForbiddenMessage)
	case errors.Is(err, agentauth.ErrForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden))
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent operation is not allowed")
	default:
		a.log().ErrorContext(ctx, "cli_facade.auth_error", "request_id", reqID, "action", action, "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Authorization service is temporarily unavailable")
	}
}

// resolveAgentOwnedComputer resolves the Agent's bound LocalComputer strictly
// from server-side placement records (never trusting caller-supplied computerId
// or tenantId), verifies Computer Owner == SponsorActorID, and when
// requireHostOwner is true verifies SponsorAccountID matches the deployment
// host owner account ID.
func (a *App) resolveAgentOwnedComputer(
	ctx context.Context,
	auth agentauth.Authorization,
	requireHostOwner bool,
) (agentruntimestate.LocalComputer, error) {
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.AgentActorID) == "" ||
		strings.TrimSpace(auth.SponsorActorID) == "" {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	computerID, ownerActorID, err := a.resolveAgentLocalComputerPlacement(ctx, auth.TenantID, auth.AgentActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return agentruntimestate.LocalComputer{}, ErrCliComputerNotBound
	}
	if err != nil {
		return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
	}
	if strings.TrimSpace(computerID) == "" ||
		subtle.ConstantTimeCompare([]byte(ownerActorID), []byte(auth.SponsorActorID)) != 1 {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	computer, err := a.lookupLocalComputer(ctx, computerID)
	if errors.Is(err, agentruntimestate.ErrNotFound) {
		return agentruntimestate.LocalComputer{}, ErrCliComputerNotBound
	}
	if err != nil {
		return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
	}
	if computer.Status == "removed" ||
		computer.Owner.TenantID != auth.TenantID ||
		subtle.ConstantTimeCompare([]byte(computer.Owner.OwnerActorID), []byte(auth.SponsorActorID)) != 1 {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	if requireHostOwner {
		if strings.TrimSpace(auth.SponsorAccountID) == "" {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
		if err != nil {
			return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
		}
		if strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(auth.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
	}
	return computer, nil
}

func (a *App) resolveAgentLocalComputerPlacement(ctx context.Context, tenantID, agentActorID string) (string, string, error) {
	if a.agentPlacementResolver != nil {
		return a.agentPlacementResolver(ctx, tenantID, agentActorID)
	}
	if a.agents == nil {
		return "", "", errors.New("agent registry service is unavailable")
	}
	return a.agents.LocalComputerPlacement(ctx, tenantID, agentActorID)
}

func (a *App) lookupLocalComputer(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
	if a.localComputerGetter != nil {
		return a.localComputerGetter(ctx, computerID)
	}
	if a.agentRuntimeState == nil {
		return agentruntimestate.LocalComputer{}, errors.New("agent runtime state service is unavailable")
	}
	return a.agentRuntimeState.GetLocalComputer(ctx, computerID)
}

// authorizeUserArtifactOwnerAction authorizes an Agent CLI action scoped to a
// bound Human's personal artifacts (Personal Wiki, Personal Memory, Life
// Alchemy, Live Studio, Pinned Widgets, Needs You inbox). It strictly requires
// a bound UserArtifactOwnerActorID and UserArtifactOwnerAccountID and fails
// closed on unbound General Agents or cross-Human Sponsor/owner conflicts.
func (a *App) authorizeUserArtifactOwnerAction(
	c *gin.Context,
	action, domainLabel string,
) (agentauth.Authorization, string, string, bool) {
	auth, ok := a.authorizeCliFacadeAction(c, action)
	if !ok {
		return agentauth.Authorization{}, "", "", false
	}
	if auth.Principal == nil || strings.TrimSpace(auth.TenantID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" requires a bound Human owner")
		return agentauth.Authorization{}, "", "", false
	}
	ownerActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
	ownerAccountID := strings.TrimSpace(auth.UserArtifactOwnerAccountID)
	if ownerActorID == "" || (sponsorActorID != "" && ownerActorID != sponsorActorID) || ownerAccountID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" requires a bound Human owner")
		return agentauth.Authorization{}, "", "", false
	}
	return auth, ownerActorID, ownerAccountID, true
}

var agentSensitiveSecretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?is)-----begin [a-z0-9 -]*private key(?: block)?-----[\s\S]*?-----end [a-z0-9 -]*private key(?: block)?-----`),
	regexp.MustCompile(`(?i)-----begin [a-z0-9 -]*private key(?: block)?-----`),
	regexp.MustCompile(`(?i)/hooks/v1/[^\s"'<>)}\]]+`),
	regexp.MustCompile(`(?i)\bwh_[0-9a-f]{16,32}\b`),
	regexp.MustCompile(`(?i)\bwhsec_[A-Za-z0-9+/=_-]{6,}`),
	regexp.MustCompile(`(?i)\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}`),
	regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b`),
	regexp.MustCompile(`(?i)\bakia[a-z0-9_-]{8,}`),
	regexp.MustCompile(`\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b`),
	regexp.MustCompile(`(?i)\b(?:github_pat_[a-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,})`),
	regexp.MustCompile(`(?i)\bsk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`),
	regexp.MustCompile(`(?i)\b(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`),
	regexp.MustCompile(`\bth_(?:agent|run)_[A-Za-z0-9._-]{16,}\b`),
}

// SanitizeAgentSensitiveText strips NUL/invalid UTF-8 bytes, local host
// filesystem paths, and embedded credentials/secrets from Agent-visible text.
func SanitizeAgentSensitiveText(value string) string {
	if value == "" {
		return ""
	}
	cleaned := strings.ToValidUTF8(value, "")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	cleaned = StripHostPaths(cleaned)
	for _, pat := range agentSensitiveSecretPatterns {
		cleaned = pat.ReplaceAllString(cleaned, webhook.RedactedPreviewValue)
	}
	if webhook.RedactAgentText(cleaned) == webhook.RedactedPreviewValue {
		return webhook.RedactedPreviewValue
	}
	return cleaned
}

// SanitizeAgentRationale strips ASCII/C1 control characters and Unicode bidi
// override/isolate characters, redacts host paths and file:// URLs, collapses
// whitespace to single spaces, trims, and truncates to at most 240 runes.
func SanitizeAgentRationale(raw string) string {
	return typedcard.SanitizeCliActionRationale(raw)
}

// StripHostPaths redacts local host filesystem paths (/Users/..., /home/...,
// /private/..., home dotdirs/Library, file:// URLs, C:\Users\...) before
// returning data to Agents or confirmation card views.
func StripHostPaths(value string) string {
	return typedcard.StripHostPaths(value)
}

// SanitizeJSONHostPaths recursively redacts host filesystem paths and file://
// URLs from any JSON-compatible Go value (strings, slices, maps,
// json.RawMessage, and JSON-serializable structs).
func SanitizeJSONHostPaths(v any) any {
	return typedcard.SanitizeJSONHostPaths(v)
}

// ResolveEffectiveRedact resolves whether sensitive fields must be redacted
// in a CLI facade response. Redaction defaults to true, and requesting
// redact=false is permitted only for anotherme Agents outside read_only_sweep,
// external non-Owner taint, and Task alter_ego contexts.
func ResolveEffectiveRedact(auth agentauth.Authorization, requested *bool) (bool, error) {
	if requested == nil || *requested {
		return true, nil
	}
	if auth.Principal == nil || auth.AgentType != "anotherme" {
		return true, agentauth.ErrForbidden
	}
	if auth.IsReadOnlySweep() {
		return true, agentauth.ErrReadOnlySweepForbidden
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		return true, agentauth.ErrExternalNonOwnerForbidden
	}
	if auth.ParticipantTaskID != "" {
		return true, agentauth.ErrTaskContextForbidden
	}
	return false, nil
}

// createAndWriteCliConfirmation enforces hard pre-card security gates, creates
// (or reuses an identical pending) Sponsor-locked cli_action_confirmation card,
// emits an audit log, and writes the unified HTTP 200 pending_confirmation
// receipt.
func (a *App) createAndWriteCliConfirmation(
	c *gin.Context,
	auth agentauth.Authorization,
	spec CliConfirmationSpec,
) bool {
	ctx := c.Request.Context()
	// Hard pre-card security gates: external non-Owner, read_only_sweep, and
	// alter_ego Task contexts must fail closed with HTTP 403 and NEVER open a card.
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrExternalNonOwnerForbidden)
		return false
	}
	if auth.IsReadOnlySweep() {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrReadOnlySweepForbidden)
		return false
	}
	if auth.ParticipantTaskID != "" {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrTaskContextForbidden)
		return false
	}
	if auth.Principal == nil || strings.TrimSpace(auth.SponsorActorID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires a Human Sponsor")
		return false
	}
	if spec.HostOwnerRequired {
		if strings.TrimSpace(auth.SponsorAccountID) == "" {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
		if err != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
			return false
		}
		if strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(auth.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
	}

	roomID, err := a.resolveCliConfirmationRoom(ctx, auth)
	if err != nil || strings.TrimSpace(roomID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Run this command from a chat its sponsor can see to request confirmation")
		return false
	}

	req := typedcard.CliActionConfirmationRequest{
		ActionCode:           spec.ActionCode,
		Domain:               spec.Domain,
		ComputerID:           spec.ComputerID,
		HostOwnerRequired:    spec.HostOwnerRequired,
		ExpectedStateVersion: spec.ExpectedStateVersion,
		SponsorActorID:       auth.SponsorActorID,
		SponsorAccountID:     auth.SponsorAccountID,
		Params:               spec.Params,
	}
	digest, err := typedcard.ComputeCliActionDigest(req)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request parameters are invalid")
		return false
	}
	req.ActionDigest = digest

	sanitizedRationale := SanitizeAgentRationale(spec.AgentRationale)
	sanitizedTarget := SanitizeAgentRationale(StripHostPaths(spec.TargetSummary))
	sanitizedSummary := SanitizeAgentRationale(StripHostPaths(spec.ActionSummary))
	if sanitizedSummary == "" {
		if sanitizedTarget != "" {
			sanitizedSummary = sanitizedTarget
		} else {
			sanitizedSummary = req.ActionCode
		}
	}
	view := typedcard.CliActionConfirmationView{
		ActionCode:     req.ActionCode,
		Domain:         req.Domain,
		RiskLevel:      spec.RiskLevel,
		FrozenDiff:     spec.FrozenDiff,
		AgentRationale: sanitizedRationale,
		TargetSummary:  sanitizedTarget,
		ActionDigest:   digest,
		CanRemember:    false,
		CommandPreview: SanitizeAgentRationale(StripHostPaths(spec.CommandPreview)),
		RiskFlags:      spec.RiskFlags,
	}

	var runID string
	if a.typedCards != nil && a.cliCreateDecision == nil {
		claimedRun, runErr := a.typedCards.RunClaim(ctx, auth.TenantID, auth.AgentActorID, auth.RoomID)
		if runErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
			return false
		}
		runID = claimedRun.String
	}

	key := strings.TrimSpace(spec.OperationID)
	if key == "" {
		key = strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	}
	if key == "" {
		key = "cli-action-confirmation-" + idgen.New("request")
	}
	hash := sha256.Sum256([]byte(roomID + "\x00" + digest))
	cardCtx := messagecreation.WithRunClaim(ctx, "")
	card, err := a.createCliConfirmationDecision(cardCtx, roomID, auth.AgentID, key, hash[:], typedcard.DecisionCommand{
		Principal:      auth.Principal,
		DeciderActorID: auth.SponsorActorID,
		RunID:          runID,
		AlterEgoTaskID: auth.ParticipantTaskID,
		CliActionConfirmation: &typedcard.CliActionConfirmationDecision{
			Request: req,
			View:    view,
		},
	})
	if errors.Is(err, typedcard.ErrInvalid) && !errors.Is(err, typedcard.ErrAssigneeNotMember) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request is invalid")
		return false
	}
	if a.writeDecisionRequestError(c, err) {
		return false
	}

	expiresAt := ""
	if card.ExpiresAt != nil && !card.ExpiresAt.IsZero() {
		expiresAt = card.ExpiresAt.UTC().Format(time.RFC3339)
	}
	a.log().InfoContext(ctx, "cli_action_confirmation.issued",
		"request_id", requestIDOrNew(c),
		"decision_id", card.DecisionID,
		"room_id", roomID,
		"message_id", card.MessageID,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"sponsor_actor_id", auth.SponsorActorID,
		"action_code", req.ActionCode,
		"domain", req.Domain,
		"risk_level", view.RiskLevel,
		"action_digest", digest,
		"computer_id", req.ComputerID,
		"host_owner_required", req.HostOwnerRequired,
		"replay", card.Replay,
	)

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, CliPendingConfirmationResponse{
		Status:            "pending_confirmation",
		ApprovalRequestID: card.DecisionID,
		RoomID:            roomID,
		MessageID:         card.MessageID,
		ExpiresAt:         expiresAt,
		ActionCode:        req.ActionCode,
		ActionSummary:     sanitizedSummary,
	})
	return true
}

func (a *App) resolveCliConfirmationRoom(ctx context.Context, auth agentauth.Authorization) (string, error) {
	if a.cliConfirmationRoom != nil {
		return a.cliConfirmationRoom(ctx, auth)
	}
	if a.typedCards == nil {
		return "", errors.New("typed card service is unavailable")
	}
	return a.sponsorConfirmationRoom(ctx, auth)
}

func (a *App) createCliConfirmationDecision(
	ctx context.Context,
	roomID, agentID, key string,
	digest []byte,
	command typedcard.DecisionCommand,
) (typedcard.CreateResult, error) {
	if a.cliCreateDecision != nil {
		return a.cliCreateDecision(ctx, roomID, agentID, key, digest, command)
	}
	if a.typedCards == nil {
		return typedcard.CreateResult{}, errors.New("typed card service is unavailable")
	}
	return a.typedCards.CreateDecision(ctx, roomID, agentID, key, digest, command)
}
