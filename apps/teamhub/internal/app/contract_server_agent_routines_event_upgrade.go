package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) reportAgentRoutineSourceFailure(c *gin.Context) {
	raw, request, ok := decodeAgentRoutineBody[teamhubagentapi.AgentReportRoutineSourceFailureRequest](c)
	if !ok {
		return
	}
	authority, ok := a.authorizeAgentRoutineContext(c, "report_routine_source_failure")
	if !ok {
		return
	}
	invocationID := request.InvocationId
	if invocationID == "" {
		invocationID = c.GetHeader("Idempotency-Key")
	}
	var (
		run reminder.RoutineRun
		err error
	)
	crossTarget, isCrossAgent := crossAgentRoutineTarget(authority, request.TargetAgentId)
	if isCrossAgent {
		run, err = a.reminders.ReportSourceFailureForTargetAgent(c.Request.Context(), authority, crossTarget, request.RoutineId, request.Source, request.Reason, invocationID, hashRoutineBody(raw))
	} else {
		room, roomOK := a.resolveAgentRoutineRoom(c, authority)
		if !roomOK {
			return
		}
		run, err = a.reminders.ReportSourceFailure(c.Request.Context(), room, request.RoutineId, request.Source, request.Reason, invocationID, hashRoutineBody(raw))
	}
	if a.writeAgentRoutineError(c, err) {
		return
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentReportRoutineSourceFailureResponse{
		Run: agentRoutineRunModel(run),
	})
}

func agentEventUpgradeSuggestionModel(s *eventupgrade.Suggestion) *teamhubagentapi.RoutineEventUpgradeSuggestion {
	if s == nil {
		return nil
	}
	// Never expose raw webhook IDs or sensitive tokens to Agent responses.
	rule := teamhubagentapi.RoutineEventUpgradeRuleDescriptor{
		Source: s.RecommendedEventRule.Source,
		Event:  s.RecommendedEventRule.Event,
	}
	if len(s.RecommendedEventRule.In) > 0 {
		in := append([]string(nil), s.RecommendedEventRule.In...)
		rule.In = &in
	}
	if s.RecommendedEventRule.Subject != "" {
		subj := agentruntimestate.RedactRoutineRunText(s.RecommendedEventRule.Subject)
		rule.Subject = &subj
	}
	model := &teamhubagentapi.RoutineEventUpgradeSuggestion{
		ReasonCode:              teamhubagentapi.RoutineEventUpgradeReasonCode(s.ReasonCode),
		SourceKind:              teamhubagentapi.RoutineEventUpgradeSuggestionSourceKind(s.SourceKind),
		SourceLabel:             agentruntimestate.RedactRoutineRunText(s.SourceLabel),
		MatchedTarget:           agentruntimestate.RedactRoutineRunText(s.MatchedTarget),
		WaitEventSource:         teamhubagentapi.RoutineWaitEventSource(s.WaitEventSource),
		WaitEventKey:            agentruntimestate.RedactRoutineRunText(s.WaitEventKey),
		EstimatedDailyRunsSaved: s.EstimatedDailyRunsSaved,
		RecommendedEventRule:    rule,
	}
	if len(s.WaitEventKinds) > 0 {
		kinds := append([]string(nil), s.WaitEventKinds...)
		model.WaitEventKinds = &kinds
	}
	return model
}
