package typedcard

import (
	"context"
	"encoding/json"
	"strings"
	"unicode"
	"unicode/utf8"
)

func isValidAutonomyCategory(cat string) bool {
	if cat == "" || utf8.RuneCountInString(cat) > 128 || !utf8.ValidString(cat) {
		return false
	}
	for _, r := range cat {
		if r == 0 || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// GraduatedAutonomyRequiredStreak is the number of consecutive clean human
// approvals after which an eligible low/medium-risk category suggests
// upgrading to automatic approval (Track T07).
const GraduatedAutonomyRequiredStreak = 3

// ActionAutonomyView carries structured 3-tier approval and 3-run graduated
// autonomy metadata on runtime_permission and connector_write cards.
// It is strictly orthogonal to T01 payload hash locks.
type ActionAutonomyView struct {
	ActionCategory       string `json:"action_category"`
	RiskTier             string `json:"risk_tier"`
	IrreversibleBoundary string `json:"irreversible_boundary,omitempty"`
	CanRemember          bool   `json:"can_remember"`
	CleanApprovalStreak  int    `json:"clean_approval_streak"`
	RequiredStreak       int    `json:"required_streak"`
	SuggestAutoAllow     bool   `json:"suggest_auto_allow"`
	EnterpriseLocked     bool   `json:"enterprise_locked,omitempty"`
	ReviewEngine         string `json:"review_engine,omitempty"`
	LocalZeroEgress      bool   `json:"local_zero_egress,omitempty"`
}

// IsIrreversibleActionCategory reports whether category or boundary represents
// a permanently locked Ask-First boundary (outbound send, destructive delete,
// payment/spend, or core security policy mutation).
func IsIrreversibleActionCategory(category, boundary string) bool {
	if strings.TrimSpace(boundary) != "" {
		return true
	}
	c := strings.ToLower(strings.TrimSpace(category))
	return strings.Contains(c, "outbound_send") ||
		strings.Contains(c, "destructive_delete") ||
		strings.Contains(c, "payment_spend") ||
		strings.Contains(c, "payment_submit") ||
		strings.Contains(c, "security_policy") ||
		strings.Contains(c, "sensitive_path") ||
		strings.Contains(c, "outbound_submit") ||
		strings.Contains(c, "destructive_click") ||
		strings.HasSuffix(c, ".delete")
}

// CanRememberRuntimePermission reports whether approving card may persist a
// remembered category rule ("Remember rule for this type"). High-risk,
// irreversible, or enterprise-locked cards are strictly forbidden.
func CanRememberRuntimePermission(card RuntimePermissionCard) bool {
	if card.Autonomy == nil {
		return false
	}
	a := card.Autonomy
	if !a.CanRemember || a.EnterpriseLocked {
		return false
	}
	if strings.TrimSpace(a.ActionCategory) == "" {
		return false
	}
	if a.RiskTier == "high" || a.RiskTier == "irreversible" {
		return false
	}
	return !IsIrreversibleActionCategory(a.ActionCategory, a.IrreversibleBoundary)
}

func validateRememberForDecision(kind string, view []byte, decision string) bool {
	if decision != "approve" {
		return false
	}
	switch kind {
	case DecisionKindConnectorWrite:
		var stored ConnectorWriteView
		if err := json.Unmarshal(view, &stored); err != nil || !stored.CanRemember {
			return false
		}
		if stored.Autonomy != nil && (stored.Autonomy.EnterpriseLocked ||
			!stored.Autonomy.CanRemember ||
			stored.Autonomy.RiskTier == "high" ||
			stored.Autonomy.RiskTier == "irreversible" ||
			IsIrreversibleActionCategory(stored.Autonomy.ActionCategory, stored.Autonomy.IrreversibleBoundary)) {
			return false
		}
		return true
	case DecisionKindRuntimePermission:
		var stored RuntimePermissionCard
		if err := json.Unmarshal(view, &stored); err != nil {
			return false
		}
		return CanRememberRuntimePermission(stored)
	default:
		return false
	}
}

// CategoryAutonomySummary summarizes persisted consecutive clean approvals and
// remembered auto-allow state for one action category.
type CategoryAutonomySummary struct {
	ActionCategory      string
	CleanApprovalStreak int
	AutoAllowed         bool
}

// RuntimeCategoryAutonomyStatus computes durable consecutive clean approvals
// and active remembered auto-allow status for (tenantID, deciderActorID, category)
// directly from the decisions table without requiring extra schema migrations.
func (s *Service) RuntimeCategoryAutonomyStatus(
	ctx context.Context,
	tenantID, deciderActorID, actionCategory string,
) (CategoryAutonomySummary, error) {
	cat := strings.ToLower(strings.TrimSpace(actionCategory))
	if !isValidAutonomyCategory(cat) {
		return CategoryAutonomySummary{}, ErrInvalid
	}
	if s == nil || s.pool == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(deciderActorID) == "" {
		return CategoryAutonomySummary{ActionCategory: cat}, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT status,
		coalesce(answer->>'remember', 'false') = 'true' AS remembered,
		coalesce(answer->>'remember_revoked', 'false') = 'true' AS revoked
		FROM decisions
		WHERE tenant_id=$1
		  AND decider_actor_id=$2
		  AND kind IN ('runtime_permission', 'connector_write')
		  AND lower(coalesce(view->'autonomy'->>'action_category', '')) = $3
		  AND status IN ('approved', 'consumed', 'succeeded', 'denied', 'failed')
		ORDER BY coalesce(decided_at, finished_at, created_at) DESC
		LIMIT 20`, tenantID, deciderActorID, cat)
	if err != nil {
		return CategoryAutonomySummary{}, err
	}
	defer rows.Close()

	summary := CategoryAutonomySummary{ActionCategory: cat}
	for rows.Next() {
		var status string
		var remembered, revoked bool
		if err := rows.Scan(&status, &remembered, &revoked); err != nil {
			return CategoryAutonomySummary{}, err
		}
		if status == "denied" || status == "failed" || revoked {
			break
		}
		summary.CleanApprovalStreak++
		if remembered {
			summary.AutoAllowed = true
		}
	}
	if err := rows.Err(); err != nil {
		return CategoryAutonomySummary{}, err
	}
	return summary, nil
}

func connectorAppKeyFromCategory(cat string) (appKey string, isConnector bool) {
	if !strings.HasPrefix(cat, "connected_app.") {
		return "", false
	}
	parts := strings.Split(cat, ".")
	if len(parts) >= 3 && strings.TrimSpace(parts[1]) != "" {
		return strings.TrimSpace(parts[1]), true
	}
	return "", true
}

// RevokeRuntimeCategoryAutonomy revokes remembered automatic approval and
// breaks the current clean-approval streak for actionCategory in PostgreSQL.
// For connector categories, it also resets matching active connector grants
// from write_policy='always_allow' back to 'auto'.
func (s *Service) RevokeRuntimeCategoryAutonomy(
	ctx context.Context,
	tenantID, deciderActorID, actionCategory string,
) (int64, error) {
	cat := strings.ToLower(strings.TrimSpace(actionCategory))
	if !isValidAutonomyCategory(cat) {
		return 0, ErrInvalid
	}
	if s == nil || s.pool == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(deciderActorID) == "" {
		return 0, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)

	tag, err := tx.Exec(ctx, `UPDATE decisions
		SET answer = coalesce(answer, '{}'::jsonb) || '{"remember_revoked":true}'::jsonb
		WHERE tenant_id=$1
		  AND decider_actor_id=$2
		  AND kind IN ('runtime_permission', 'connector_write')
		  AND lower(coalesce(view->'autonomy'->>'action_category', '')) = $3
		  AND status IN ('approved', 'consumed', 'succeeded')
		  AND coalesce(answer->>'remember_revoked', 'false') <> 'true'`, tenantID, deciderActorID, cat)
	if err != nil {
		return 0, err
	}
	revokedCount := tag.RowsAffected()

	appKey, isConnectorCat := connectorAppKeyFromCategory(cat)
	grantTag, err := tx.Exec(ctx, `UPDATE external_connection_agent_grants g
		SET write_policy = 'auto',
		    updated_at = now()
		WHERE g.tenant_id = $1
		  AND g.status = 'active'
		  AND g.write_policy = 'always_allow'
		  AND (
		      g.represented_human_actor_id = $2
		      OR EXISTS (
		          SELECT 1
		          FROM external_connections c
		          JOIN actors a ON a.account_id = c.account_id
		          WHERE c.id = g.connection_id
		            AND a.id = $2
		            AND a.tenant_id = $1
		      )
		  )
		  AND (
		      EXISTS (
		          SELECT 1
		          FROM decisions d
		          WHERE d.tenant_id = $1
		            AND d.decider_actor_id = $2
		            AND d.kind = 'connector_write'
		            AND lower(coalesce(d.view->'autonomy'->>'action_category', '')) = $3
		            AND d.request->>'connection_id' = g.connection_id
		            AND d.requested_by_actor_id = g.agent_actor_id
		      )
		      OR (
		          $4::boolean
		          AND (
		              $5 = ''
		              OR EXISTS (
		                  SELECT 1
		                  FROM external_connections c
		                  WHERE c.id = g.connection_id
		                    AND (lower(c.provider) = $5 OR lower(coalesce(c.toolkit_slug, '')) = $5)
		              )
		          )
		      )
		  )`, tenantID, deciderActorID, cat, isConnectorCat, appKey)
	if err != nil {
		return 0, err
	}
	revokedCount += grantTag.RowsAffected()

	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return revokedCount, nil
}
