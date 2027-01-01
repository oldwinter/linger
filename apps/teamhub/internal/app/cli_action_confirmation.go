package app

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// ErrCliActionStateConflict reports that the live target state drifted between
// confirmation card creation and Sponsor approval.
var ErrCliActionStateConflict = errors.New("cli action target state changed before execution")

// ErrCliActionStorageUnavailable reports that the local target trust store is
// corrupted or unavailable (distinct from live state drift or offline target).
var ErrCliActionStorageUnavailable = errors.New("cli action target storage is unavailable")

// ErrCliActionTargetOffline reports that the target Local Computer is offline.
var ErrCliActionTargetOffline = errors.New("cli action target computer is offline")

// ErrCliActionTargetUnavailable reports a transient lookup, timeout, or
// dispatch failure reaching the target Local Computer (distinct from storage corruption).
var ErrCliActionTargetUnavailable = errors.New("cli action target computer is temporarily unavailable")

// CliActionHandler validates live state (TOCTOU) and executes one registered
// Tier C CLI action after Sponsor approval.
type CliActionHandler interface {
	CheckTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error
	Execute(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error)
}

// CliActionRegistry holds the static, typed handlers for Tier C
// cli_action_confirmation decisions.
type CliActionRegistry struct {
	mu           sync.RWMutex
	handlers     map[string]CliActionHandler
	replayLookup func(
		ctx context.Context,
		roomID, agentID, key string,
		requestHash []byte,
		principal *agentcredential.Principal,
		sharedKey *idempotency.Key,
	) (typedcard.CreateResult, bool, error)
}

// NewCliActionRegistry constructs an empty CliActionRegistry.
func NewCliActionRegistry() *CliActionRegistry {
	return &CliActionRegistry{handlers: make(map[string]CliActionHandler)}
}

// Register binds handler to a validated canonical actionCode. Duplicate or
// malformed registrations fail closed.
func (r *CliActionRegistry) Register(actionCode string, handler CliActionHandler) error {
	if r == nil || handler == nil || !typedcard.ValidCliActionCode(actionCode) {
		return fmt.Errorf("invalid cli action handler registration for %q", actionCode)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.handlers == nil {
		r.handlers = make(map[string]CliActionHandler)
	}
	if _, exists := r.handlers[actionCode]; exists {
		return fmt.Errorf("cli action handler already registered for %q", actionCode)
	}
	r.handlers[actionCode] = handler
	return nil
}

// Lookup returns the registered CliActionHandler for actionCode.
func (r *CliActionRegistry) Lookup(actionCode string) (CliActionHandler, bool) {
	if r == nil {
		return nil, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	handler, ok := r.handlers[actionCode]
	return handler, ok
}

// RegisteredActions returns a sorted copy of every registered action code.
func (r *CliActionRegistry) RegisteredActions() []string {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	codes := make([]string, 0, len(r.handlers))
	for code := range r.handlers {
		codes = append(codes, code)
	}
	slices.Sort(codes)
	return codes
}

func (a *App) cliActionRegistry() *CliActionRegistry {
	if a == nil {
		return nil
	}
	return a.cliActions
}

func (a *App) verifyCliActionOwnership(ctx context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
	if a.cliOwnershipVerifier != nil {
		return a.cliOwnershipVerifier(ctx, tenantID, agentActorID, sponsorActorID, computerID)
	}
	if a.typedCards == nil {
		return typedcard.ErrForbidden
	}
	return a.typedCards.VerifyCliActionExecutionOwnership(ctx, tenantID, agentActorID, sponsorActorID, computerID)
}

func (a *App) resolveDeploymentHostOwnerAccountID(ctx context.Context) (string, error) {
	if a.hostOwnerAccountResolver != nil {
		return a.hostOwnerAccountResolver(ctx)
	}
	if a.sessions == nil {
		return "", errors.New("session service is unavailable")
	}
	return a.sessions.OwnerAccountID(ctx)
}

// runCliActionConfirmationDecision enforces the mandatory 5-step fail-closed
// security gate before dispatching an approved cli_action_confirmation card to
// its registered CliActionHandler.
func (a *App) runCliActionConfirmationDecision(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
) (typedcard.DecisionResult, error) {
	// Step 1: Parse frozen request and verify ActionCode is registered.
	var req typedcard.CliActionConfirmationRequest
	if json.Unmarshal(decision.Request, &req) != nil {
		return a.failCliActionDecision(ctx, decision, req, "invalid_request", "invalid_request: confirmation payload could not be decoded")
	}
	registry := a.cliActionRegistry()
	handler, ok := registry.Lookup(req.ActionCode)
	if !ok || handler == nil {
		return a.failCliActionDecision(ctx, decision, req, "unregistered_action", "unregistered_action: action is not registered for execution")
	}

	// Step 2: Recompute canonical SHA-256 ActionDigest and verify in constant time.
	if !typedcard.VerifyCliActionDigest(req) {
		return a.failCliActionDecision(ctx, decision, req, "digest_mismatch", "digest_mismatch: confirmation payload integrity check failed")
	}

	// Step 3: Re-verify decider matches SponsorActorID and active Sponsor ownership.
	if strings.TrimSpace(req.SponsorActorID) == "" ||
		subtle.ConstantTimeCompare([]byte(decision.DeciderActorID), []byte(req.SponsorActorID)) != 1 {
		return a.failCliActionDecision(ctx, decision, req, "decider_not_sponsor", "authorization_failed: decider does not match the Agent Sponsor")
	}
	if decision.RequestedByActorID == decision.DeciderActorID &&
		req.ActionCode != typedcard.HumanInitiatedCliActionCodeMcpToolsBaselineApprove {
		return a.failCliActionDecision(ctx, decision, req, "human_action_not_allowed", "authorization_failed: this action requires an active Agent Sponsor binding")
	}

	// Step 4: Dual-ownership re-verification (active Sponsor + optional Computer owner + optional Host owner).
	if err := a.verifyCliActionOwnership(ctx, decision.TenantID, decision.RequestedByActorID, req.SponsorActorID, req.ComputerID); err != nil {
		reason := "ownership_verification_failed"
		if errors.Is(err, typedcard.ErrForbidden) || errors.Is(err, typedcard.ErrNotFound) {
			reason = "ownership_mismatch"
		}
		return a.failCliActionDecision(ctx, decision, req, reason, "ownership_failed: Sponsor or Local Computer ownership could not be verified")
	}
	if req.HostOwnerRequired {
		if strings.TrimSpace(req.SponsorAccountID) == "" {
			return a.failCliActionDecision(ctx, decision, req, "host_owner_account_missing", "host_owner_mismatch: Sponsor account identity is required for host-owner actions")
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if err != nil || strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(req.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			reason := "host_owner_mismatch"
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				reason = "host_owner_lookup_failed"
			}
			return a.failCliActionDecision(ctx, decision, req, reason, "host_owner_mismatch: Sponsor is not the deployment host owner")
		}
	}

	// Step 5: TOCTOU check against current live state version before execution.
	if err := handler.CheckTOCTOU(ctx, req); err != nil {
		outcome := typedcard.SanitizeCliActionOutcome(err.Error())
		switch {
		case errors.Is(err, ErrCliActionStorageUnavailable):
			if outcome == "" {
				outcome = "target trust store is unavailable"
			}
			return a.failCliActionDecision(ctx, decision, req, "storage_unavailable", "storage_unavailable: "+outcome)
		case errors.Is(err, ErrCliActionTargetOffline):
			if outcome == "" {
				outcome = "target local computer is offline"
			}
			return a.failCliActionDecision(ctx, decision, req, "computer_offline", "computer_offline: "+outcome)
		case errors.Is(err, ErrCliActionTargetUnavailable):
			if outcome == "" {
				outcome = "target local computer is temporarily unavailable"
			}
			return a.failCliActionDecision(ctx, decision, req, "dispatch_unavailable", "dispatch_unavailable: "+outcome)
		}
		if outcome == "" {
			outcome = "target state drifted before approval"
		}
		return a.failCliActionDecision(ctx, decision, req, "state_conflict", "state_conflict: "+outcome)
	}

	// Execute once and record structured audit telemetry without leaking params or secrets.
	result, err := handler.Execute(ctx, decision, req)
	if err != nil {
		a.auditCliActionDecision(ctx, decision, req, "error", "execution_error")
		return typedcard.DecisionResult{}, err
	}
	if result.Outcome != "" {
		result.Outcome = typedcard.SanitizeCliActionOutcome(result.Outcome)
	}
	if result.Data != nil {
		result.Data = SanitizeJSONHostPaths(result.Data)
	}
	result = typedcard.NormalizeApprovedNoOp(result)
	a.auditCliActionDecision(ctx, decision, req, result.Status, "executed")
	return result, nil
}

func (a *App) failCliActionDecision(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
	reason, outcome string,
) (typedcard.DecisionResult, error) {
	a.auditCliActionDecision(ctx, decision, req, "failed", reason)
	return typedcard.DecisionResult{
		Status:  "failed",
		Outcome: outcome,
	}, nil
}

func (a *App) auditCliActionDecision(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
	status, reason string,
) {
	logger := a.log()
	attrs := []any{
		"decision_id", decision.ID,
		"tenant_id", decision.TenantID,
		"room_id", decision.RoomID,
		"agent_actor_id", decision.RequestedByActorID,
		"decider_actor_id", decision.DeciderActorID,
		"sponsor_actor_id", req.SponsorActorID,
		"action_code", req.ActionCode,
		"domain", req.Domain,
		"action_digest", req.ActionDigest,
		"computer_id", req.ComputerID,
		"host_owner_required", req.HostOwnerRequired,
		"status", status,
		"reason", reason,
	}
	if status == "succeeded" {
		logger.InfoContext(ctx, "cli_action_confirmation.executed", attrs...)
		return
	}
	logger.WarnContext(ctx, "cli_action_confirmation.settled", attrs...)
}
