package agentconnectedapps

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func classifyConnectorAutonomy(appKey, toolSlug, cardKind string) (category, riskTier, boundary string) {
	slugLower := strings.ToLower(strings.TrimSpace(toolSlug))
	appLower := strings.ToLower(strings.TrimSpace(appKey))
	if appLower == "" {
		appLower = "app"
	}

	riskTier = "medium"
	category = "connected_app." + appLower + ".workspace_write"

	switch {
	case strings.Contains(slugLower, "pay") || strings.Contains(slugLower, "charge") || strings.Contains(slugLower, "purchase") || strings.Contains(slugLower, "billing") || strings.Contains(slugLower, "refund") || strings.Contains(slugLower, "transfer"):
		boundary = "payment_spend"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".payment_spend"
	case strings.Contains(slugLower, "delete") || strings.Contains(slugLower, "remove") || strings.Contains(slugLower, "trash") || strings.Contains(slugLower, "purge") || strings.Contains(slugLower, "drop"):
		boundary = "destructive_delete"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".destructive_delete"
	case cardKind == "message" || strings.Contains(slugLower, "send") || strings.Contains(slugLower, "reply") || strings.Contains(slugLower, "post_message") || strings.Contains(slugLower, "publish") || strings.Contains(slugLower, "broadcast") || strings.Contains(slugLower, "forward") || strings.Contains(slugLower, "invite"):
		boundary = "outbound_send"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".outbound_send"
	case strings.Contains(slugLower, "permission") || strings.Contains(slugLower, "acl") || strings.Contains(slugLower, "security") || strings.Contains(slugLower, "grant"):
		boundary = "security_policy_mutation"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".security_policy_mutation"
	}
	return category, riskTier, boundary
}

func (s *Service) attachConnectorAutonomy(
	ctx context.Context,
	connection externalsource.AgentToolConnection,
	action confirmationAction,
	card *typedcard.ConnectorWriteView,
) {
	if card == nil {
		return
	}
	category, riskTier, boundary := classifyConnectorAutonomy(connection.AppKey, action.ToolSlug, card.Kind)

	tenantID := routeTenantID(ctx)
	enterpriseLocked := false
	disableAutonomy := false
	if s != nil && s.enterpriseAutoReviewLock != nil {
		enterpriseLocked, disableAutonomy = s.enterpriseAutoReviewLock(ctx, tenantID, category)
	}
	locked := enterpriseLocked || disableAutonomy
	if boundary != "" || locked {
		card.CanRemember = false
	}

	streak := 0
	if s != nil && s.pool != nil && tenantID != "" {
		deciderActorID := s.resolveConnectorDeciderActorID(ctx, tenantID, connection)
		if deciderActorID != "" {
			streak = s.queryCleanApprovalStreak(ctx, tenantID, deciderActorID, category)
		}
	}

	eligible := boundary == "" && !locked && card.CanRemember
	card.Autonomy = &typedcard.ActionAutonomyView{
		ActionCategory:       category,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
		CanRemember:          eligible,
		CleanApprovalStreak:  streak,
		RequiredStreak:       typedcard.GraduatedAutonomyRequiredStreak,
		SuggestAutoAllow:     eligible && streak >= typedcard.GraduatedAutonomyRequiredStreak,
		EnterpriseLocked:     locked,
		ReviewEngine:         "deterministic_fallback",
		LocalZeroEgress:      true,
	}
}

func (s *Service) resolveConnectorDeciderActorID(ctx context.Context, tenantID string, connection externalsource.AgentToolConnection) string {
	if s == nil || s.pool == nil {
		return ""
	}
	if accountID := strings.TrimSpace(connection.AccountID); accountID != "" {
		var humanActorID string
		if err := s.pool.QueryRow(ctx, `SELECT id FROM actors WHERE tenant_id=$1 AND account_id=$2 AND kind='human' LIMIT 1`, tenantID, accountID).Scan(&humanActorID); err == nil && strings.TrimSpace(humanActorID) != "" {
			return strings.TrimSpace(humanActorID)
		}
	}
	if agentActorID := strings.TrimSpace(connection.AgentActorID); agentActorID != "" {
		var sponsorActorID string
		if err := s.pool.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) FROM agent_registrations WHERE tenant_id=$1 AND actor_id=$2 LIMIT 1`, tenantID, agentActorID).Scan(&sponsorActorID); err == nil && strings.TrimSpace(sponsorActorID) != "" {
			return strings.TrimSpace(sponsorActorID)
		}
	}
	return ""
}

func (s *Service) queryCleanApprovalStreak(ctx context.Context, tenantID, deciderActorID, category string) int {
	rows, err := s.pool.Query(ctx, `SELECT status, coalesce(answer->>'remember_revoked', 'false') = 'true'
		FROM decisions
		WHERE tenant_id=$1
		  AND decider_actor_id=$2
		  AND kind='connector_write'
		  AND lower(coalesce(view->'autonomy'->>'action_category', '')) = $3
		  AND status IN ('approved', 'consumed', 'succeeded', 'denied', 'failed')
		ORDER BY coalesce(decided_at, finished_at, created_at) DESC
		LIMIT 10`, tenantID, deciderActorID, strings.ToLower(strings.TrimSpace(category)))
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
