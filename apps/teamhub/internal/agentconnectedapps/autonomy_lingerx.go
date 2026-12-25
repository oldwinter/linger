package agentconnectedapps

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type skipAutonomyStreakQueryKey struct{}

type autonomyStreakLookupKey struct{}

type autonomyStreakLookupFunc func(ctx context.Context, tenantID string, connection externalsource.AgentToolConnection, category string) int

func withSkipAutonomyStreakQuery(ctx context.Context) context.Context {
	return context.WithValue(ctx, skipAutonomyStreakQueryKey{}, true)
}

func skipAutonomyStreakQuery(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	skip, _ := ctx.Value(skipAutonomyStreakQueryKey{}).(bool)
	return skip
}

func withAutonomyStreakLookup(ctx context.Context, lookup autonomyStreakLookupFunc) context.Context {
	return context.WithValue(ctx, autonomyStreakLookupKey{}, lookup)
}

func autonomyStreakLookup(ctx context.Context) autonomyStreakLookupFunc {
	if ctx == nil {
		return nil
	}
	lookup, _ := ctx.Value(autonomyStreakLookupKey{}).(autonomyStreakLookupFunc)
	return lookup
}

func isSafeNonDefaultBranchDeleteAction(action confirmationAction) bool {
	switch strings.ToUpper(strings.TrimSpace(action.ToolSlug)) {
	case githubDeleteReferenceTool:
		return githubDeleteReferenceIsSafeBranch(action.Arguments)
	case githubDeleteBranchTool:
		return githubDeleteBranchIsSafe(action.Arguments)
	default:
		return false
	}
}

func (s *Service) attachConnectorAutonomy(
	ctx context.Context,
	connection externalsource.AgentToolConnection,
	action confirmationAction,
	tier toolTier,
	card *typedcard.ConnectorWriteView,
) (enterpriseLocked, disableAutonomy bool) {
	if card == nil {
		return false, false
	}
	slugLower := strings.ToLower(strings.TrimSpace(action.ToolSlug))
	appLower := strings.ToLower(strings.TrimSpace(connection.AppKey))
	if appLower == "" {
		appLower = "app"
	}

	riskTier := "medium"
	boundary := ""
	category := "connected_app." + appLower + ".workspace_write"
	exemptSafeDelete := tier == tierDirectWrite || (tier == tierWorkspaceWrite && isSafeNonDefaultBranchDeleteAction(action))

	switch {
	case strings.Contains(slugLower, "pay") || strings.Contains(slugLower, "charge") || strings.Contains(slugLower, "purchase") || strings.Contains(slugLower, "billing") || strings.Contains(slugLower, "refund") || strings.Contains(slugLower, "transfer"):
		boundary = "payment_spend"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".payment_spend"
	case !exemptSafeDelete && (strings.Contains(slugLower, "delete") || strings.Contains(slugLower, "remove") || strings.Contains(slugLower, "trash") || strings.Contains(slugLower, "purge") || strings.Contains(slugLower, "drop")):
		boundary = "destructive_delete"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".destructive_delete"
	case tier != tierDirectWrite && ((card.Kind == "message" && tier == tierConfirmStrict) || strings.Contains(slugLower, "send") || strings.Contains(slugLower, "reply") || strings.Contains(slugLower, "post_message") || strings.Contains(slugLower, "publish") || strings.Contains(slugLower, "broadcast") || strings.Contains(slugLower, "forward") || strings.Contains(slugLower, "invite")):
		boundary = "outbound_send"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".outbound_send"
	case strings.Contains(slugLower, "permission") || strings.Contains(slugLower, "acl") || strings.Contains(slugLower, "security") || strings.Contains(slugLower, "grant"):
		boundary = "security_policy_mutation"
		riskTier = "irreversible"
		category = "connected_app." + appLower + ".security_policy_mutation"
	case tier == tierConfirmStrict:
		riskTier = "high"
		category = "connected_app." + appLower + ".strict_confirm"
	}

	if tier == tierConfirmStrict {
		card.CanRemember = false
	}

	tenantID := routeTenantID(ctx)
	if s != nil && s.enterpriseAutoReviewLock != nil {
		enterpriseLocked, disableAutonomy = s.enterpriseAutoReviewLock(ctx, tenantID, category)
	}
	locked := enterpriseLocked || disableAutonomy
	if boundary != "" || locked {
		card.CanRemember = false
	}
	if boundary == "" && !locked && !card.CanRemember {
		riskTier = "high"
		category = "connected_app." + appLower + ".strict_confirm"
	}

	eligible := boundary == "" && !locked && card.CanRemember
	streak := 0
	if eligible && !skipAutonomyStreakQuery(ctx) && tenantID != "" {
		if lookup := autonomyStreakLookup(ctx); lookup != nil {
			streak = lookup(ctx, tenantID, connection, category)
		} else if s != nil && s.pool != nil {
			deciderActorID := s.resolveConnectorDeciderActorID(ctx, tenantID, connection)
			if deciderActorID != "" {
				streak = s.queryCleanApprovalStreak(ctx, tenantID, deciderActorID, category)
			}
		}
	}

	card.Autonomy = &typedcard.ActionAutonomyView{
		ActionCategory:       category,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
		CanRemember:          eligible,
		CleanApprovalStreak:  streak,
		RequiredStreak:       typedcard.GraduatedAutonomyRequiredStreak,
		SuggestAutoAllow:     eligible && streak >= typedcard.GraduatedAutonomyRequiredStreak,
		EnterpriseLocked:     locked,
	}
	return enterpriseLocked, disableAutonomy
}

func (s *Service) evaluateConnectorAutonomyBeforeExecute(
	ctx context.Context,
	connection externalsource.AgentToolConnection,
	action confirmationAction,
	tier toolTier,
	canRemember bool,
) (irreversible, enterpriseLocked, disableAutonomy bool) {
	probe := &typedcard.ConnectorWriteView{CanRemember: canRemember}
	enterpriseLocked, disableAutonomy = s.attachConnectorAutonomy(
		withSkipAutonomyStreakQuery(ctx),
		connection,
		action,
		tier,
		probe,
	)
	irreversible = probe.Autonomy != nil && probe.Autonomy.IrreversibleBoundary != ""
	return irreversible, enterpriseLocked, disableAutonomy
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
