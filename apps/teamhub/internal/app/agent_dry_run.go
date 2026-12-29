package app

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var expectedStateVersionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`)

type agentDryRunPlanSpec struct {
	Action               string
	RequiresConfirmation bool
	AffectedCount        int
	ExpectedStateVersion string
	RiskFlags            []teamhubagentapi.AgentDryRunRiskFlag
	ResourceType         string
	TargetID             string
	TargetName           string
	StateBefore          string
	StateAfter           string
	Summary              string
	Changes              []teamhubagentapi.AgentDryRunDiffChange
}

func (a *App) parseOptionalExpectedStateVersion(c *gin.Context, raw *string) (string, bool) {
	if raw == nil {
		return "", true
	}
	value := *raw
	if value == "" ||
		len(value) > 256 ||
		strings.TrimSpace(value) != value ||
		!utf8.ValidString(value) ||
		!expectedStateVersionPattern.MatchString(value) {
		a.writeAgentAPIError(
			c,
			http.StatusBadRequest,
			teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			"expected_state_version must be 1 to 256 ASCII token characters starting with a letter or digit",
		)
		return "", false
	}
	return value, true
}

func (a *App) verifyAgentExpectedStateVersion(
	c *gin.Context,
	expected string,
	current string,
	resourceLabel string,
) bool {
	if expected == "" {
		return true
	}
	if current != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(current)) == 1 {
		return true
	}
	a.log().WarnContext(
		c.Request.Context(),
		"agent_api.version_conflict",
		"request_id", requestIDOrNew(c),
		"resource", resourceLabel,
	)
	a.writeAgentAPIError(
		c,
		http.StatusConflict,
		teamhubagentapi.AgentApiErrorCodeVersionConflict,
		fmt.Sprintf("%s state changed since the plan was computed; rerun with --dry-run to inspect the current state", resourceLabel),
	)
	return false
}

func (a *App) writeAgentDryRunPlan(
	c *gin.Context,
	auth agentauth.Authorization,
	spec agentDryRunPlanSpec,
) bool {
	ctx := c.Request.Context()
	// Fail-closed defensive gates matching real writes so dry_run never acts as
	// an authorization bypass or unauthorized read oracle.
	if auth.Principal == nil {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent operation is not allowed")
		return false
	}
	if auth.IsReadOnlySweep() {
		a.writeCliFacadeAuthError(c, spec.Action, agentauth.ErrReadOnlySweepForbidden)
		return false
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeCliFacadeAuthError(c, spec.Action, agentauth.ErrExternalNonOwnerForbidden)
		return false
	}
	if auth.ParticipantTaskID != "" {
		a.writeCliFacadeAuthError(c, spec.Action, agentauth.ErrTaskContextForbidden)
		return false
	}

	policy, ok := agentauth.LookupActionPolicy(spec.Action)
	if !ok {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Dry-run plan could not resolve action policy")
		return false
	}
	var tier teamhubagentapi.AgentDryRunTier
	switch policy.Tier {
	case agentauth.ActionTierB:
		tier = teamhubagentapi.AgentDryRunTierB
	case agentauth.ActionTierC:
		tier = teamhubagentapi.AgentDryRunTierC
	default:
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Dry-run plan requires a Tier B or Tier C action")
		return false
	}

	requiresConfirmation := spec.RequiresConfirmation || policy.RequiresConfirmationCard || tier == teamhubagentapi.AgentDryRunTierC
	affectedCount := spec.AffectedCount
	if affectedCount < 0 {
		affectedCount = 0
	}

	riskFlags := normalizeDryRunRiskFlags(spec.RiskFlags, requiresConfirmation, affectedCount)
	changes := make([]teamhubagentapi.AgentDryRunDiffChange, 0, len(spec.Changes))
	for _, change := range spec.Changes {
		field := strings.TrimSpace(change.Field)
		if field == "" {
			continue
		}
		sanitized := teamhubagentapi.AgentDryRunDiffChange{
			Field: field,
		}
		if change.Before != nil {
			val := sanitizeDryRunFieldText(*change.Before, 240)
			sanitized.Before = &val
		}
		if change.After != nil {
			val := sanitizeDryRunFieldText(*change.After, 240)
			sanitized.After = &val
		}
		changes = append(changes, sanitized)
	}

	summary := sanitizeDryRunFieldText(spec.Summary, 320)
	if summary == "" {
		summary = fmt.Sprintf("Dry-run plan for %s", spec.Action)
	}

	frozenDiff := teamhubagentapi.AgentDryRunFrozenDiff{
		ResourceType: spec.ResourceType,
		TargetId:     strings.TrimSpace(spec.TargetID),
		Summary:      summary,
		Changes:      changes,
	}
	if name := sanitizeDryRunFieldText(spec.TargetName, 200); name != "" {
		frozenDiff.TargetName = &name
	}
	if before := sanitizeDryRunFieldText(spec.StateBefore, 64); before != "" {
		frozenDiff.StateBefore = &before
	}
	if after := sanitizeDryRunFieldText(spec.StateAfter, 64); after != "" {
		frozenDiff.StateAfter = &after
	}

	plan := teamhubagentapi.AgentDryRunPlan{
		DryRun:               true,
		Action:               spec.Action,
		Tier:                 tier,
		RequiresConfirmation: requiresConfirmation,
		AffectedCount:        affectedCount,
		ExpectedStateVersion: spec.ExpectedStateVersion,
		RiskFlags:            riskFlags,
		FrozenDiff:           frozenDiff,
	}

	a.log().InfoContext(
		ctx,
		"agent_api.dry_run_planned",
		"request_id", requestIDOrNew(c),
		"action", plan.Action,
		"tier", string(plan.Tier),
		"requires_confirmation", plan.RequiresConfirmation,
		"affected_count", plan.AffectedCount,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"resource_type", frozenDiff.ResourceType,
		"target_id", frozenDiff.TargetId,
	)

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, plan)
	return true
}

func normalizeDryRunRiskFlags(
	input []teamhubagentapi.AgentDryRunRiskFlag,
	requiresConfirmation bool,
	affectedCount int,
) []teamhubagentapi.AgentDryRunRiskFlag {
	out := make([]teamhubagentapi.AgentDryRunRiskFlag, 0, len(input)+2)
	seen := make(map[teamhubagentapi.AgentDryRunRiskFlag]struct{}, len(input)+2)
	add := func(flag teamhubagentapi.AgentDryRunRiskFlag) {
		if !flag.Valid() {
			return
		}
		if _, exists := seen[flag]; exists {
			return
		}
		seen[flag] = struct{}{}
		out = append(out, flag)
	}
	for _, flag := range input {
		add(flag)
	}
	if requiresConfirmation {
		add(teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired)
	}
	if affectedCount > 1 {
		add(teamhubagentapi.AgentDryRunRiskFlagMultiItem)
	}
	return out
}

func sanitizeDryRunFieldText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	cleaned := stripGalleryControlAndBidi(raw)
	cleaned = SanitizeAgentSensitiveText(cleaned)
	var b strings.Builder
	b.Grow(len(cleaned))
	for _, r := range cleaned {
		if unicode.IsControl(r) || isBidiControlRune(r) {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	collapsed := strings.Join(strings.Fields(b.String()), " ")
	return truncateRunesStr(collapsed, maxRunes)
}

func isBidiControlRune(r rune) bool {
	return r == '\u061c' ||
		r == '\u200e' ||
		r == '\u200f' ||
		(r >= '\u202a' && r <= '\u202e') ||
		(r >= '\u2066' && r <= '\u2069')
}

func dryRunDiffChange(field, before, after string) teamhubagentapi.AgentDryRunDiffChange {
	b := before
	a := after
	return teamhubagentapi.AgentDryRunDiffChange{
		Field:  field,
		Before: &b,
		After:  &a,
	}
}
