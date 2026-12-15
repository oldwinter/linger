package agentconnectedapps

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func (s *Service) attachConnectorAutonomy(
	ctx context.Context,
	connection externalsource.AgentToolConnection,
	action confirmationAction,
	card *typedcard.ConnectorWriteView,
) {
	if card == nil {
		return
	}
	slugLower := strings.ToLower(strings.TrimSpace(action.ToolSlug))
	appLower := strings.ToLower(strings.TrimSpace(connection.AppKey))
	if appLower == "" {
		appLower = "app"
	}

	boundary := ""
	riskTier := "medium"
	category := "connected_app." + appLower + ".workspace_write"

	switch {
	case strings.Contains(slugLower, "pay") || strings.Contains(slugLower, "charge") || strings.Contains(slugLower, "purchase") || strings.Contains(slugLower, "billing"):
		boundary = "payment_spend"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".payment_spend"
	case strings.Contains(slugLower, "delete") || strings.Contains(slugLower, "remove") || strings.Contains(slugLower, "trash") || strings.Contains(slugLower, "purge"):
		boundary = "destructive_delete"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".destructive_delete"
	case card.Kind == "message" || strings.Contains(slugLower, "send") || strings.Contains(slugLower, "reply") || strings.Contains(slugLower, "post_message"):
		boundary = "outbound_send"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".outbound_send"
	case strings.Contains(slugLower, "permission") || strings.Contains(slugLower, "acl") || strings.Contains(slugLower, "security"):
		boundary = "security_policy_mutation"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".security_policy_mutation"
	}

	if boundary != "" {
		card.CanRemember = false
	}

	streak := 0
	tenantID := routeTenantID(ctx)
	if s != nil && s.pool != nil && tenantID != "" && strings.TrimSpace(connection.AgentActorID) != "" {
		streak = s.queryCleanApprovalStreak(ctx, tenantID, connection.AgentActorID, category)
	}

	eligible := boundary == "" && card.CanRemember
	card.Autonomy = &typedcard.ActionAutonomyView{
		ActionCategory:       category,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
		CanRemember:          eligible,
		CleanApprovalStreak:  streak,
		RequiredStreak:       typedcard.GraduatedAutonomyRequiredStreak,
		SuggestAutoAllow:     eligible && streak >= typedcard.GraduatedAutonomyRequiredStreak,
		ReviewEngine:         "deterministic_fallback",
		LocalZeroEgress:      true,
	}
}

func (s *Service) queryCleanApprovalStreak(ctx context.Context, tenantID, agentActorID, category string) int {
	rows, err := s.pool.Query(ctx, `SELECT status, coalesce(answer->>'remember_revoked', 'false') = 'true'
		FROM decisions
		WHERE tenant_id=$1
		  AND requested_by_actor_id=$2
		  AND kind='connector_write'
		  AND lower(coalesce(view->'autonomy'->>'action_category', '')) = $3
		  AND status IN ('approved', 'consumed', 'succeeded', 'denied', 'failed')
		ORDER BY coalesce(decided_at, finished_at, created_at) DESC
		LIMIT 10`, tenantID, agentActorID, strings.ToLower(strings.TrimSpace(category)))
	if err != nil {
		return 0
	}
	defer rows.Close()
	streak := 0
	for rows.Next() {
		var status string
		var revoked bool
		if rows.Scan(&status, &revoked) != nil {
			return streak
		}
		if status == "denied" || status == "failed" || revoked {
			break
		}
		streak++
	}
	return streak
}
