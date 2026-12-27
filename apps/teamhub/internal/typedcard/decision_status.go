package typedcard

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// AgentConfirmationLookup scopes a confirmation status lookup to the exact
// authenticated Agent identity, Tenant, Sponsor, and optional Task context.
type AgentConfirmationLookup struct {
	TenantID       string
	AgentActorID   string
	SponsorActorID string
	AlterEgoTaskID string
	DecisionID     string
}

// AgentConfirmationStatus is the sanitized status projection returned for one
// caller-owned confirmation decision.
type AgentConfirmationStatus struct {
	RequestID       string
	Action          string
	Status          string
	CreatedAt       time.Time
	DecidedAt       *time.Time
	ExpiresAt       *time.Time
	ExecutionStatus string
	Summary         string
}

// GetAgentConfirmationStatus reads one confirmation decision strictly scoped
// to the initiating Agent's Tenant, Actor, Sponsor, and Task context. Any
// ownership or scope mismatch fails closed with ErrNotFound so cross-tenant or
// cross-actor probes cannot detect existence.
func (s *Service) GetAgentConfirmationStatus(
	ctx context.Context,
	lookup AgentConfirmationLookup,
) (AgentConfirmationStatus, error) {
	if s == nil || s.pool == nil {
		return AgentConfirmationStatus{}, ErrNotFound
	}
	return getAgentConfirmationStatus(ctx, s.pool, time.Now().UTC(), lookup)
}

func getAgentConfirmationStatus(
	ctx context.Context,
	q cliActionOwnershipQuerier,
	now time.Time,
	lookup AgentConfirmationLookup,
) (AgentConfirmationStatus, error) {
	lookup.TenantID = strings.TrimSpace(lookup.TenantID)
	lookup.AgentActorID = strings.TrimSpace(lookup.AgentActorID)
	lookup.SponsorActorID = strings.TrimSpace(lookup.SponsorActorID)
	lookup.AlterEgoTaskID = strings.TrimSpace(lookup.AlterEgoTaskID)
	lookup.DecisionID = strings.TrimSpace(lookup.DecisionID)
	if q == nil || lookup.TenantID == "" || lookup.AgentActorID == "" || lookup.DecisionID == "" {
		return AgentConfirmationStatus{}, ErrNotFound
	}

	var (
		id                 string
		tenantID           string
		kind               string
		requestedByActorID string
		deciderActorID     string
		alterEgoTaskID     pgtype.Text
		rawStatus          string
		requestJSON        []byte
		viewJSON           []byte
		resultJSON         []byte
		createdAt          pgtype.Timestamptz
		decidedAt          pgtype.Timestamptz
		expiresAt          pgtype.Timestamptz
	)
	err := q.QueryRow(ctx, `SELECT id, tenant_id, kind, requested_by_actor_id, decider_actor_id,
       alter_ego_task_id, status, request, view, result,
       created_at, decided_at, expires_at
  FROM decisions
 WHERE id=$1 AND tenant_id=$2`,
		lookup.DecisionID, lookup.TenantID,
	).Scan(
		&id, &tenantID, &kind, &requestedByActorID, &deciderActorID,
		&alterEgoTaskID, &rawStatus, &requestJSON, &viewJSON, &resultJSON,
		&createdAt, &decidedAt, &expiresAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentConfirmationStatus{}, ErrNotFound
	}
	if err != nil {
		return AgentConfirmationStatus{}, err
	}

	// Strict fail-closed caller isolation: Tenant, initiating Agent actor,
	// Task context, and Sponsor decider scope must all match exactly.
	if subtle.ConstantTimeCompare([]byte(tenantID), []byte(lookup.TenantID)) != 1 ||
		subtle.ConstantTimeCompare([]byte(requestedByActorID), []byte(lookup.AgentActorID)) != 1 ||
		subtle.ConstantTimeCompare([]byte(alterEgoTaskID.String), []byte(lookup.AlterEgoTaskID)) != 1 {
		return AgentConfirmationStatus{}, ErrNotFound
	}
	if lookup.SponsorActorID == "" ||
		subtle.ConstantTimeCompare([]byte(deciderActorID), []byte(lookup.SponsorActorID)) != 1 {
		return AgentConfirmationStatus{}, ErrNotFound
	}
	if kind == DecisionKindCliActionConfirmation {
		var cliReq CliActionConfirmationRequest
		if json.Unmarshal(requestJSON, &cliReq) != nil ||
			strings.TrimSpace(cliReq.SponsorActorID) == "" ||
			subtle.ConstantTimeCompare([]byte(cliReq.SponsorActorID), []byte(lookup.SponsorActorID)) != 1 {
			return AgentConfirmationStatus{}, ErrNotFound
		}
	}

	var (
		decidedPtr *time.Time
		expiresPtr *time.Time
	)
	if decidedAt.Valid {
		ts := decidedAt.Time.UTC()
		decidedPtr = &ts
	}
	if expiresAt.Valid {
		ts := expiresAt.Time.UTC()
		expiresPtr = &ts
	}
	created := now
	if createdAt.Valid {
		created = createdAt.Time.UTC()
	}

	status, execStatus, outcome := normalizeAgentConfirmationStatus(rawStatus, resultJSON, expiresPtr, now)
	action, summary := extractAgentConfirmationSummary(kind, requestJSON, viewJSON, outcome)
	return AgentConfirmationStatus{
		RequestID:       id,
		Action:          action,
		Status:          status,
		CreatedAt:       created,
		DecidedAt:       decidedPtr,
		ExpiresAt:       expiresPtr,
		ExecutionStatus: execStatus,
		Summary:         summary,
	}, nil
}

func normalizeAgentConfirmationStatus(
	rawStatus string,
	resultJSON []byte,
	expiresAt *time.Time,
	now time.Time,
) (status, executionStatus, outcome string) {
	var stored decisionStoredResult
	if len(resultJSON) > 0 {
		_ = json.Unmarshal(resultJSON, &stored)
	}
	outcome = strings.TrimSpace(stored.Outcome)
	switch rawStatus {
	case "pending", "authorizing":
		if expiresAt != nil && !expiresAt.After(now) {
			return "expired", "", outcome
		}
		return "pending", "pending", outcome
	case "approved":
		return "approved", "pending", outcome
	case "executing":
		return "approved", "executing", outcome
	case "succeeded", "answered", "consumed":
		return "approved", "succeeded", outcome
	case "failed":
		return "approved", "failed", outcome
	case "unknown":
		return "approved", "unknown", outcome
	case "denied":
		return "rejected", "", outcome
	case "expired":
		if stored.OutcomeCode == OutcomeCodeWithdrawnByAgent || stored.OutcomeCode == OutcomeCodeStoppedByUser {
			return "cancelled", "", outcome
		}
		return "expired", "", outcome
	default:
		return "expired", "", outcome
	}
}

func extractAgentConfirmationSummary(kind string, requestJSON, viewJSON []byte, outcome string) (action, summary string) {
	action = strings.TrimSpace(kind)
	if action == "" {
		action = "confirmation"
	}
	switch kind {
	case DecisionKindCliActionConfirmation:
		var view CliActionConfirmationView
		if len(viewJSON) > 0 && json.Unmarshal(viewJSON, &view) == nil {
			if strings.TrimSpace(view.ActionCode) != "" {
				action = strings.TrimSpace(view.ActionCode)
			}
			if outcome != "" {
				summary = outcome
			} else if strings.TrimSpace(view.TargetSummary) != "" {
				summary = strings.TrimSpace(view.TargetSummary)
			} else if strings.TrimSpace(view.ActionCode) != "" {
				summary = cliActionConfirmationTitle(view)
			}
		} else if len(requestJSON) > 0 {
			var req CliActionConfirmationRequest
			if json.Unmarshal(requestJSON, &req) == nil && strings.TrimSpace(req.ActionCode) != "" {
				action = strings.TrimSpace(req.ActionCode)
			}
		}
	default:
		if outcome != "" {
			summary = outcome
		} else if len(viewJSON) > 0 {
			var generic struct {
				Title      string `json:"title"`
				ActionCode string `json:"action_code"`
				Prompt     string `json:"prompt"`
			}
			if json.Unmarshal(viewJSON, &generic) == nil {
				if strings.TrimSpace(generic.ActionCode) != "" {
					action = strings.TrimSpace(generic.ActionCode)
				}
				switch {
				case strings.TrimSpace(generic.Title) != "":
					summary = strings.TrimSpace(generic.Title)
				case strings.TrimSpace(generic.Prompt) != "":
					summary = strings.TrimSpace(generic.Prompt)
				}
			}
		}
	}
	summary = SanitizeCliActionOutcome(summary)
	return action, summary
}
