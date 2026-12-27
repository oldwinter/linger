package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// structuralExternalURIPattern detects explicit network/egress schemes in handoff
// templates (language-agnostic structural detection of external endpoints).
var structuralExternalURIPattern = regexp.MustCompile(`(?i)\b(?:https?|wss?|mailto|ftp|slack)://[^\s"'<>]+`)

// EvaluateHandoffRisk runs the explicit, fail-closed owner-approval and
// cross-trust-domain gate before any live handoff wire may dispatch.
// Even when wire.RequireOwnerApproval is false, any external-channel target,
// cross-trust-domain crossing, external URI/webhook reference, Enterprise
// Policy Lock, or risk evaluator failure forces suspension into awaiting_approval.
func EvaluateHandoffRisk(
	ctx context.Context,
	assessor HandoffRiskAssessor,
	lockChecker EnterpriseAutoReviewLockChecker,
	req HandoffRiskRequest,
) HandoffRiskDecision {
	decision := HandoffRiskDecision{
		Flags: []string{},
	}
	addFlag := func(flag, reasonCode, explanation string) {
		decision.RequiresOwnerApproval = true
		decision.Flags = appendUnique(decision.Flags, flag)
		if decision.ReasonCode == "" && reasonCode != "" {
			decision.ReasonCode = reasonCode
		}
		if decision.Explanation == "" && explanation != "" {
			decision.Explanation = explanation
		}
	}

	// 1. Explicit owner-configured approval requirement (safe default true).
	if req.Wire.RequireOwnerApproval {
		addFlag(
			"owner_approval_required",
			"owner_approval_required",
			"Owner approval is required before dispatching this handoff wire",
		)
	}

	// 2. Enterprise Policy Lock overrides auto-dispatch across all handoffs or outbound sends (FAIL CLOSED on lookup errors!).
	if lockChecker != nil {
		locked, disableGraduated, err := lockChecker(ctx, req.TenantID, "handoff.dispatch")
		if err != nil {
			addFlag(
				"policy_lock_error",
				"policy_evaluation_failed",
				"Organization policy evaluation failed closed; explicit owner approval is required",
			)
		} else if locked || disableGraduated {
			addFlag(
				"enterprise_policy_locked",
				"policy_approval_required",
				"Organization policy requires explicit owner approval for live handoff dispatch",
			)
		}
		lockedOutbound, _, outboundErr := lockChecker(ctx, req.TenantID, "outbound_send")
		if outboundErr != nil {
			addFlag(
				"policy_lock_error",
				"policy_evaluation_failed",
				"Organization outbound policy evaluation failed closed; explicit owner approval is required",
			)
		} else if lockedOutbound {
			addFlag(
				"enterprise_outbound_locked",
				"policy_approval_required",
				"Organization outbound policy requires owner approval before handoff dispatch",
			)
		}
	}

	// 3. Structural external URI / webhook reference in prompt template forces owner gate.
	if structuralExternalURIPattern.MatchString(req.Wire.HandoffPromptTemplate) {
		addFlag(
			"external_url_reference",
			"external_egress_risk",
			"Handoff prompt references an external URI or webhook and requires owner approval",
		)
	}

	// 4. Real database / trust-boundary / external-channel assessor (FAIL CLOSED when nil or on error!).
	if assessor == nil {
		addFlag(
			"risk_assessor_unavailable",
			"risk_evaluation_failed",
			"Risk assessor is unavailable; failing closed and requiring explicit owner approval",
		)
		return decision
	}

	assessed, err := assessor.AssessHandoffRisk(ctx, req)
	if err != nil {
		addFlag(
			"risk_assessor_error",
			"risk_evaluation_failed",
			"Risk evaluation failed closed; explicit owner approval is required",
		)
		return decision
	}
	if assessed.RequiresOwnerApproval {
		decision.RequiresOwnerApproval = true
		for _, f := range assessed.Flags {
			decision.Flags = appendUnique(decision.Flags, f)
		}
		// Prioritize higher-severity external/cross-trust reason codes over the generic default.
		if assessed.ReasonCode != "" && (decision.ReasonCode == "" || decision.ReasonCode == "owner_approval_required") {
			decision.ReasonCode = assessed.ReasonCode
		}
		if assessed.Explanation != "" && (decision.Explanation == "" || decision.ReasonCode == assessed.ReasonCode) {
			decision.Explanation = SanitizeSingleLine(assessed.Explanation, MaxSummaryRunes)
		}
	}

	return decision
}

// pgHandoffRiskAssessor inspects real TeamHub PostgreSQL tables for external
// channel bridges, IM outbound bindings, cross-owner agent sponsorship,
// private-to-shared room trust crossings, and cross-computer boundaries.
type pgHandoffRiskAssessor struct {
	pool *pgxpool.Pool
}

func newPostgresHandoffRiskAssessor(pool *pgxpool.Pool) HandoffRiskAssessor {
	if pool == nil {
		return nil
	}
	return &pgHandoffRiskAssessor{pool: pool}
}

// AssessHandoffRisk evaluates real persisted external-send and trust-boundary signals.
func (a *pgHandoffRiskAssessor) AssessHandoffRisk(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
	if a == nil || a.pool == nil {
		return HandoffRiskDecision{}, fmt.Errorf("%w: handoff risk assessor database pool is nil", ErrUnavailable)
	}
	out := HandoffRiskDecision{Flags: []string{}}
	mark := func(flag, reasonCode, explanation string) {
		out.RequiresOwnerApproval = true
		out.Flags = appendUnique(out.Flags, flag)
		if out.ReasonCode == "" {
			out.ReasonCode = reasonCode
		}
		if out.Explanation == "" {
			out.Explanation = explanation
		}
	}

	target := req.Wire.Target.Normalize()
	source := req.Wire.Source.Normalize()
	tenantID := strings.TrimSpace(req.TenantID)
	ownerActorID := strings.TrimSpace(req.HumanActorID)

	// A. External channel / IM bridge detection on target Room or Agent.
	switch target.Kind {
	case HandoffEndpointKindRoom:
		var hasExternalBridge bool
		if err := a.pool.QueryRow(ctx, `
SELECT (
    EXISTS (
        SELECT 1 FROM external_channel_bindings
        WHERE tenant_id = $1 AND enabled = true AND default_room_id = $2
    )
    OR EXISTS (
        SELECT 1 FROM external_conversation_links
        WHERE tenant_id = $1 AND room_id = $2
    )
    OR EXISTS (
        SELECT 1 FROM im_channel_bindings
        WHERE tenant_id = $1 AND enabled = true AND outbound_room_id = $2
    )
)::boolean`, tenantID, target.ID).Scan(&hasExternalBridge); err != nil {
			return HandoffRiskDecision{}, fmt.Errorf("check target room external channel bindings: %w", err)
		}
		if hasExternalBridge {
			mark(
				"external_channel_target",
				"external_channel_target",
				"Target room is connected to an external channel bridge; owner approval is required",
			)
		}

		// Check private-to-shared trust crossing when the source room OR any ancestor
		// along parent_room_id / side_chat_of_room_id is a private /btw cabin or direct
		// DM room, and the target room contains other human members beyond the wire owner.
		if source.Kind == HandoffEndpointKindRoom {
			var sourcePrivate bool
			err := a.pool.QueryRow(ctx, `
WITH RECURSIVE ancestry AS (
    SELECT rm.id,
           rm.parent_room_id,
           rm.side_chat_of_room_id,
           coalesce(rm.side_chat_kind, '')::text AS side_chat_kind,
           rm.direct_human_actor_id,
           0 AS depth,
           ARRAY[rm.id]::text[] AS path
    FROM rooms rm
    WHERE rm.tenant_id = $1
      AND rm.id = $2
      AND rm.deleted_at IS NULL
    UNION ALL
    SELECT anc.id,
           anc.parent_room_id,
           anc.side_chat_of_room_id,
           coalesce(anc.side_chat_kind, '')::text AS side_chat_kind,
           anc.direct_human_actor_id,
           a.depth + 1 AS depth,
           a.path || anc.id
    FROM ancestry a
    JOIN rooms anc
      ON anc.tenant_id = $1
     AND anc.deleted_at IS NULL
     AND anc.id IN (a.parent_room_id, a.side_chat_of_room_id)
    WHERE a.depth < 16
      AND NOT (anc.id = ANY(a.path))
)
SELECT EXISTS (
    SELECT 1
    FROM ancestry
    WHERE side_chat_kind = 'btw'
       OR direct_human_actor_id IS NOT NULL
)::boolean`, tenantID, source.ID).Scan(&sourcePrivate)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return HandoffRiskDecision{}, fmt.Errorf("check source room trust zone: %w", err)
			}
			if sourcePrivate {
				var targetHasOtherHumans bool
				if err := a.pool.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1
    FROM rooms rm
    JOIN active_room_members m
      ON m.room_id = COALESCE(rm.parent_room_id, rm.id)
     AND m.tenant_id = $1
    JOIN actors act
      ON act.id = m.actor_id
     AND act.tenant_id = $1
     AND act.kind = 'human'
    WHERE rm.tenant_id = $1
      AND rm.id = $2
      AND rm.deleted_at IS NULL
      AND m.actor_id <> $3
)::boolean`, tenantID, target.ID, ownerActorID).Scan(&targetHasOtherHumans); err != nil {
					return HandoffRiskDecision{}, fmt.Errorf("check target room human membership: %w", err)
				}
				if targetHasOtherHumans {
					mark(
						"cross_trust_domain",
						"cross_trust_domain",
						"Handoff crosses from a private room into a multi-human shared room; owner approval is required",
					)
				}
			}
		}

	case HandoffEndpointKindAgent:
		var hasExternalBridge bool
		if err := a.pool.QueryRow(ctx, `
SELECT (
    EXISTS (
        SELECT 1 FROM external_channel_bindings
        WHERE tenant_id = $1 AND enabled = true AND agent_actor_id = $2
    )
    OR EXISTS (
        SELECT 1 FROM external_conversation_links
        WHERE tenant_id = $1 AND agent_actor_id = $2
    )
)::boolean`, tenantID, target.ID).Scan(&hasExternalBridge); err != nil {
			return HandoffRiskDecision{}, fmt.Errorf("check target agent external channel bindings: %w", err)
		}
		if hasExternalBridge {
			mark(
				"external_channel_target",
				"external_channel_target",
				"Target agent has an active external channel bridge; owner approval is required",
			)
		}

		// Check cross-owner / cross-computer trust boundary on target agent.
		var createdBy, artifactOwner, targetComputerID, computerOwner string
		err := a.pool.QueryRow(ctx, `
SELECT coalesce(reg.created_by_actor_id, '')::text,
       coalesce(reg.user_artifact_owner_actor_id, '')::text,
       coalesce(reg.computer_id, '')::text,
       coalesce(comp.owner_actor_id, '')::text
FROM agent_registrations reg
LEFT JOIN runtime_local_computers comp
  ON comp.computer_id = reg.computer_id
 AND comp.status <> 'removed'
WHERE reg.tenant_id = $1 AND reg.actor_id = $2`, tenantID, target.ID).Scan(
			&createdBy, &artifactOwner, &targetComputerID, &computerOwner,
		)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return HandoffRiskDecision{}, fmt.Errorf("check target agent trust boundary: %w", err)
		}
		if err == nil {
			ownedByCaller := (createdBy != "" && createdBy == ownerActorID) ||
				(artifactOwner != "" && artifactOwner == ownerActorID)
			if !ownedByCaller || (computerOwner != "" && computerOwner != ownerActorID) {
				mark(
					"cross_trust_domain",
					"cross_trust_domain",
					"Target agent crosses ownership or computer trust boundary; owner approval is required",
				)
			}
			// Check cross-computer crossing when source is an agent on a different host computer.
			if source.Kind == HandoffEndpointKindAgent && targetComputerID != "" {
				var sourceComputerID string
				srcErr := a.pool.QueryRow(ctx, `
SELECT coalesce(computer_id, '')::text
FROM agent_registrations
WHERE tenant_id = $1 AND actor_id = $2`, tenantID, source.ID).Scan(&sourceComputerID)
				if srcErr != nil && !errors.Is(srcErr, pgx.ErrNoRows) {
					return HandoffRiskDecision{}, fmt.Errorf("check source agent computer boundary: %w", srcErr)
				}
				if sourceComputerID != "" && sourceComputerID != targetComputerID {
					mark(
						"cross_trust_domain",
						"cross_trust_domain",
						"Handoff crosses between different host computers; owner approval is required",
					)
				}
			}
		}
	}

	return out, nil
}
