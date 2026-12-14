package app

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	agentAlchemyDayPattern   = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	agentAlchemyMonthPattern = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)
)

type agentLifeAlchemyService interface {
	GetOverview(context.Context, string, string, lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error)
	GenerateTicket(context.Context, string, string, lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error)
	UpdateTicket(context.Context, string, string, string, lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error)
	RecordFlashbackAction(context.Context, string, string, lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error)
	ApplyUndercurrentAction(context.Context, string, string, string, lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error)
}

func (a *App) requireLifeAlchemyService(c *gin.Context) (agentLifeAlchemyService, bool) {
	if a.agentLifeAlchemy != nil {
		return a.agentLifeAlchemy, true
	}
	if a.lifeAlchemy != nil {
		return a.lifeAlchemy, true
	}
	a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Life Alchemy service is unavailable")
	return nil, false
}

func (a *App) getAgentAlchemyStatus(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "alchemy_status", "Life Alchemy")
	if !ok {
		return
	}
	reqRedact, validBool := parseOptionalQueryBool(c, "redact")
	if !validBool {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "redact must be true or false")
		return
	}
	redact, allowed := a.resolveAgentRedactFlag(c, auth, reqRedact)
	if !allowed {
		return
	}
	months := lifealchemy.DefaultOverviewMonths
	if rawMonths := strings.TrimSpace(c.Query("months")); rawMonths != "" {
		parsed, err := strconv.Atoi(rawMonths)
		if err != nil || parsed < 1 || parsed > 24 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "months must be an integer between 1 and 24")
			return
		}
		months = parsed
	}
	day := strings.TrimSpace(c.Query("day"))
	if day != "" && !agentAlchemyDayPattern.MatchString(day) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "day must match YYYY-MM-DD")
		return
	}
	svc, ok := a.requireLifeAlchemyService(c)
	if !ok {
		return
	}
	result, err := svc.GetOverview(c.Request.Context(), auth.TenantID, ownerActorID, lifealchemy.OverviewInput{
		Redact: redact,
		Months: months,
		Day:    day,
	})
	if a.writeAgentAlchemyError(c, "get agent Life Alchemy overview", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentAlchemyOverview(result))
}

func (a *App) generateAgentAlchemyTicket(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "alchemy_tickets_generate", "Life Alchemy ticket generate")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentAlchemyGenerateTicketRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	monthKey := strings.TrimSpace(derefString(req.MonthKey))
	if monthKey != "" && !agentAlchemyMonthPattern.MatchString(monthKey) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "month_key must match YYYY-MM")
		return
	}
	redact, allowed := a.resolveAgentRedactFlag(c, auth, req.Redact)
	if !allowed {
		return
	}
	svc, ok := a.requireLifeAlchemyService(c)
	if !ok {
		return
	}
	ticket, err := svc.GenerateTicket(c.Request.Context(), auth.TenantID, ownerActorID, lifealchemy.GenerateTicketInput{
		MonthKey: monthKey,
		Redact:   redact,
	})
	if a.writeAgentAlchemyError(c, "generate agent Life Alchemy ticket", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentAlchemyTicket(ticket))
}

func (a *App) updateAgentAlchemyTicket(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "alchemy_tickets_update", "Life Alchemy ticket update")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentAlchemyUpdateTicketRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	ticketID := strings.TrimSpace(req.TicketId)
	if ticketID == "" || len(ticketID) > 128 || strings.ContainsAny(ticketID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "ticket_id is required")
		return
	}
	if req.FlippedNote == nil && req.StampKind == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Provide flipped_note or stamp_kind to update the ticket")
		return
	}
	redact, allowed := a.resolveAgentRedactFlag(c, auth, req.Redact)
	if !allowed {
		return
	}
	var stampKind *string
	if req.StampKind != nil {
		val := string(*req.StampKind)
		stampKind = &val
	}
	svc, ok := a.requireLifeAlchemyService(c)
	if !ok {
		return
	}
	ticket, err := svc.UpdateTicket(c.Request.Context(), auth.TenantID, ownerActorID, ticketID, lifealchemy.UpdateTicketInput{
		FlippedNote: req.FlippedNote,
		StampKind:   stampKind,
		Redact:      redact,
	})
	if a.writeAgentAlchemyError(c, "update agent Life Alchemy ticket", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentAlchemyTicket(ticket))
}

func (a *App) actAgentAlchemyFlashback(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "alchemy_flashback_act", "Life Alchemy flashback action")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentAlchemyFlashbackActionRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	sourceRef := strings.TrimSpace(req.SourceRef)
	if sourceRef == "" || len(sourceRef) > 160 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "source_ref is required")
		return
	}
	if req.Action != teamhubagentapi.AgentAlchemyFlashbackActionKindSkip &&
		req.Action != teamhubagentapi.AgentAlchemyFlashbackActionKindSaveNote {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "action must be skip or save_note")
		return
	}
	fbDate := strings.TrimSpace(derefString(req.FlashbackDate))
	if fbDate != "" && !agentAlchemyDayPattern.MatchString(fbDate) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "flashback_date must match YYYY-MM-DD")
		return
	}
	svc, ok := a.requireLifeAlchemyService(c)
	if !ok {
		return
	}
	res, err := svc.RecordFlashbackAction(c.Request.Context(), auth.TenantID, ownerActorID, lifealchemy.FlashbackActionInput{
		SourceRef:     sourceRef,
		Action:        string(req.Action),
		FlashbackDate: fbDate,
		NoteExcerpt:   derefString(req.NoteExcerpt),
	})
	if a.writeAgentAlchemyError(c, "record agent Life Alchemy flashback action", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentAlchemyFlashbackActionResponse{
		SourceRef:     res.SourceRef,
		Action:        teamhubagentapi.AgentAlchemyFlashbackActionKind(res.Action),
		FlashbackDate: res.FlashbackDate,
		SavedToPocket: res.SavedToPocket,
	})
}

func (a *App) actAgentAlchemyUndercurrent(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "alchemy_undercurrents_act", "Life Alchemy undercurrent action")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentAlchemyUndercurrentActionRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	expID := strings.TrimSpace(req.ExperimentId)
	if expID == "" || len(expID) > 128 || strings.ContainsAny(expID, " \t\r\n") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "experiment_id is required")
		return
	}
	switch req.Action {
	case teamhubagentapi.AgentAlchemyUndercurrentActionKindTry,
		teamhubagentapi.AgentAlchemyUndercurrentActionKindDismiss,
		teamhubagentapi.AgentAlchemyUndercurrentActionKindMute,
		teamhubagentapi.AgentAlchemyUndercurrentActionKindUnmute:
	default:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "action must be try, dismiss, mute, or unmute")
		return
	}
	svc, ok := a.requireLifeAlchemyService(c)
	if !ok {
		return
	}
	exp, err := svc.ApplyUndercurrentAction(c.Request.Context(), auth.TenantID, ownerActorID, expID, lifealchemy.UndercurrentActionInput{
		Action:       string(req.Action),
		FeedbackNote: req.FeedbackNote,
	})
	if a.writeAgentAlchemyError(c, "apply agent Life Alchemy undercurrent action", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentAlchemyExperiment(exp))
}

func (a *App) writeAgentAlchemyError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, lifealchemy.ErrInvalidInput):
		a.writeAgentAPIError(
			c,
			http.StatusBadRequest,
			teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			err.Error(),
		)
	case errors.Is(err, lifealchemy.ErrSensitiveInput):
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, teamhubagentapi.AgentApiErrorCodeInvalidInput, "Life Alchemy text must not contain credentials or sensitive secrets")
	case errors.Is(err, lifealchemy.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Life Alchemy record was not found")
	case errors.Is(err, lifealchemy.ErrUndercurrentLocked):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "At least 14 evidence days are required before trying this undercurrent observation")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Life Alchemy operation could not complete")
	}
	return true
}

func projectAgentAlchemyOverview(src lifealchemy.OverviewResult) teamhubagentapi.AgentAlchemyOverviewResponse {
	tickets := make([]teamhubagentapi.AgentAlchemyTicket, 0, len(src.Tickets))
	for _, t := range src.Tickets {
		tickets = append(tickets, projectAgentAlchemyTicket(t))
	}
	undercurrent := teamhubagentapi.AgentAlchemyUndercurrentSummary{
		Status:       teamhubagentapi.AgentAlchemyUndercurrentStatus(src.Undercurrent.Status),
		EvidenceDays: src.Undercurrent.EvidenceDays,
		RequiredDays: src.Undercurrent.RequiredDays,
	}
	if src.Undercurrent.MutedExperimentID != "" {
		val := src.Undercurrent.MutedExperimentID
		undercurrent.MutedExperimentId = &val
	}
	if src.Undercurrent.Experiment != nil {
		exp := projectAgentAlchemyExperiment(*src.Undercurrent.Experiment)
		undercurrent.Experiment = &exp
	}
	out := teamhubagentapi.AgentAlchemyOverviewResponse{
		ReferenceDay:  src.ReferenceDay,
		Redacted:      src.Redacted,
		SamplePreview: src.SamplePreview,
		MaxTickets:    src.MaxTickets,
		Tickets:       tickets,
		Undercurrent:  undercurrent,
	}
	if src.SlowFlashback != nil {
		fb := teamhubagentapi.AgentAlchemySlowFlashback{
			SourceRef:      src.SlowFlashback.SourceRef,
			SourceKind:     teamhubagentapi.AgentAlchemySourceKind(src.SlowFlashback.SourceKind),
			SourceDate:     src.SlowFlashback.SourceDate,
			DistanceKind:   teamhubagentapi.AgentAlchemyFlashbackDistanceKind(src.SlowFlashback.DistanceKind),
			DaysAgo:        src.SlowFlashback.DaysAgo,
			Excerpt:        src.SlowFlashback.Excerpt,
			Redacted:       src.SlowFlashback.Redacted,
			RedactionCount: src.SlowFlashback.RedactionCount,
		}
		if src.SlowFlashback.Title != "" {
			val := src.SlowFlashback.Title
			fb.Title = &val
		}
		out.SlowFlashback = &fb
	}
	return out
}

func projectAgentAlchemyTicket(t lifealchemy.Ticket) teamhubagentapi.AgentAlchemyTicket {
	highlights := make([]teamhubagentapi.AgentAlchemyHighlight, 0, len(t.Highlights))
	for _, h := range t.Highlights {
		entry := teamhubagentapi.AgentAlchemyHighlight{
			Id:         h.ID,
			Text:       h.Text,
			SourceKind: teamhubagentapi.AgentAlchemySourceKind(h.SourceKind),
			SourceDate: h.SourceDate,
		}
		if h.SourceRef != "" {
			val := h.SourceRef
			entry.SourceRef = &val
		}
		highlights = append(highlights, entry)
	}
	refs := make([]teamhubagentapi.AgentAlchemySourceRef, 0, len(t.SourceRefs))
	for _, r := range t.SourceRefs {
		refs = append(refs, teamhubagentapi.AgentAlchemySourceRef{
			SourceKind: teamhubagentapi.AgentAlchemySourceKind(r.SourceKind),
			SourceDate: r.SourceDate,
			SourceRef:  r.SourceRef,
		})
	}
	return teamhubagentapi.AgentAlchemyTicket{
		Id:            t.ID,
		TenantId:      t.TenantID,
		OwnerActorId:  t.OwnerActorID,
		MonthKey:      t.MonthKey,
		SerialNo:      t.SerialNo,
		Title:         t.Title,
		RedactedTitle: t.RedactedTitle,
		Subtitle:      t.Subtitle,
		StampKind:     teamhubagentapi.AgentAlchemyStampKind(t.StampKind),
		StatsJson: teamhubagentapi.AgentAlchemyTicketStats{
			ActiveDays:    t.Stats.ActiveDays,
			DailyReports:  t.Stats.DailyReports,
			WeeklyReports: t.Stats.WeeklyReports,
			PocketNotes:   t.Stats.PocketNotes,
			Meetings:      t.Stats.Meetings,
			TasksResolved: t.Stats.TasksResolved,
			TrackingDone:  t.Stats.TrackingDone,
		},
		Highlights:     highlights,
		SourceRefs:     refs,
		RedactionCount: t.RedactionCount,
		FlippedNote:    t.FlippedNote,
		IsSample:       t.IsSample,
		Redacted:       t.Redacted,
		GeneratedAt:    t.GeneratedAt,
		UpdatedAt:      t.UpdatedAt,
	}
}

func projectAgentAlchemyExperiment(e lifealchemy.UndercurrentExperiment) teamhubagentapi.AgentAlchemyUndercurrentExperiment {
	signal := teamhubagentapi.AgentAlchemyUndercurrentSignal{
		Metric:       e.Signal.Metric,
		RequiredDays: e.Signal.RequiredDays,
		EvidenceDays: e.Signal.EvidenceDays,
	}
	if e.Signal.Ratio != nil {
		val := float32(*e.Signal.Ratio)
		signal.Ratio = &val
	}
	if e.Signal.PeakLabel != "" {
		val := e.Signal.PeakLabel
		signal.PeakLabel = &val
	}
	return teamhubagentapi.AgentAlchemyUndercurrentExperiment{
		Id:              e.ID,
		PatternKey:      e.PatternKey,
		Title:           e.Title,
		Hypothesis:      e.Hypothesis,
		EvidenceSummary: e.EvidenceSummary,
		EvidenceDays:    e.EvidenceDays,
		RequiredDays:    e.RequiredDays,
		Status:          teamhubagentapi.AgentAlchemyUndercurrentStatus(e.Status),
		Signal:          signal,
		StartedAt:       e.StartedAt,
		EndsAt:          e.EndsAt,
		FeedbackNote:    e.FeedbackNote,
		UpdatedAt:       e.UpdatedAt,
	}
}
