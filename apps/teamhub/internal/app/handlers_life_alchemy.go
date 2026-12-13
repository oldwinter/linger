package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxLifeAlchemyRequestBytes = 16 * 1024

func (a *App) getLifeAlchemyOverview(c *gin.Context) {
	tenantID, ownerID, ok := a.lifeAlchemyOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.GetLifeAlchemyOverviewParams](c)
	// Strong editorial redaction is strictly ON by default.
	redact := true
	if params.Redact != nil {
		redact = *params.Redact
	}
	months := lifealchemy.DefaultOverviewMonths
	if params.Months != nil {
		months = *params.Months
	}
	day := ""
	if params.Day != nil {
		day = *params.Day
	}

	result, err := a.lifeAlchemy.GetOverview(c.Request.Context(), tenantID, ownerID, lifealchemy.OverviewInput{
		Redact: redact,
		Months: months,
		Day:    day,
	})
	if a.writeLifeAlchemyError(c, "get life alchemy overview", err) {
		return
	}
	tickets := make([]httpapi.LifeTicket, 0, len(result.Tickets))
	for _, t := range result.Tickets {
		tickets = append(tickets, toPublicLifeTicket(t))
	}
	resp := httpapi.LifeAlchemyOverviewResponse{
		ReferenceDay:  result.ReferenceDay,
		Redacted:      result.Redacted,
		SamplePreview: result.SamplePreview,
		MaxTickets:    result.MaxTickets,
		Tickets:       tickets,
		Undercurrent:  toPublicLifeUndercurrentSummary(result.Undercurrent),
	}
	if result.SlowFlashback != nil {
		fb := toPublicLifeSlowFlashback(*result.SlowFlashback)
		resp.SlowFlashback = &fb
	}
	setLifeAlchemySecurityHeaders(c)
	c.JSON(http.StatusOK, resp)
}

func (a *App) generateLifeAlchemyTicket(c *gin.Context) {
	tenantID, ownerID, ok := a.lifeAlchemyOwner(c)
	if !ok {
		return
	}
	var req httpapi.GenerateLifeTicketRequest
	if c.Request.Body != nil {
		body := http.MaxBytesReader(c.Writer, c.Request.Body, maxLifeAlchemyRequestBytes)
		if err := decodeOptionalStrictJSON(body, &req); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Life alchemy payload exceeds maximum allowed size")
				return
			}
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Life alchemy generate request body is invalid")
			return
		}
	}
	monthKey := ""
	if req.MonthKey != nil {
		monthKey = *req.MonthKey
	}
	redact := true
	if req.Redact != nil {
		redact = *req.Redact
	}
	ticket, err := a.lifeAlchemy.GenerateTicket(c.Request.Context(), tenantID, ownerID, lifealchemy.GenerateTicketInput{
		MonthKey: monthKey,
		Redact:   redact,
	})
	if a.writeLifeAlchemyError(c, "generate life alchemy ticket", err) {
		return
	}
	setLifeAlchemySecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicLifeTicket(ticket))
}

func (a *App) updateLifeAlchemyTicket(c *gin.Context) {
	tenantID, ownerID, ok := a.lifeAlchemyOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdateLifeTicketRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxLifeAlchemyRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Life alchemy payload exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Life alchemy ticket update request body is invalid")
		return
	}
	var stampKind *string
	if req.StampKind != nil {
		v := string(*req.StampKind)
		stampKind = &v
	}
	redact := true
	if req.Redact != nil {
		redact = *req.Redact
	}
	ticket, err := a.lifeAlchemy.UpdateTicket(c.Request.Context(), tenantID, ownerID, c.Param("ticketId"), lifealchemy.UpdateTicketInput{
		FlippedNote: req.FlippedNote,
		StampKind:   stampKind,
		Redact:      redact,
	})
	if a.writeLifeAlchemyError(c, "update life alchemy ticket", err) {
		return
	}
	setLifeAlchemySecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicLifeTicket(ticket))
}

func (a *App) recordLifeAlchemyFlashbackAction(c *gin.Context) {
	tenantID, ownerID, ok := a.lifeAlchemyOwner(c)
	if !ok {
		return
	}
	var req httpapi.LifeFlashbackActionRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxLifeAlchemyRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Life alchemy payload exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Flashback action request body is invalid")
		return
	}
	fbDate := ""
	if req.FlashbackDate != nil {
		fbDate = *req.FlashbackDate
	}
	noteExcerpt := ""
	if req.NoteExcerpt != nil {
		noteExcerpt = *req.NoteExcerpt
	}
	res, err := a.lifeAlchemy.RecordFlashbackAction(c.Request.Context(), tenantID, ownerID, lifealchemy.FlashbackActionInput{
		SourceRef:     req.SourceRef,
		Action:        string(req.Action),
		FlashbackDate: fbDate,
		NoteExcerpt:   noteExcerpt,
	})
	if a.writeLifeAlchemyError(c, "record life alchemy flashback action", err) {
		return
	}
	setLifeAlchemySecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.LifeFlashbackActionResponse{
		SourceRef:     res.SourceRef,
		Action:        httpapi.LifeFlashbackActionKind(res.Action),
		FlashbackDate: res.FlashbackDate,
		SavedToPocket: res.SavedToPocket,
	})
}

func (a *App) applyLifeAlchemyUndercurrentAction(c *gin.Context) {
	tenantID, ownerID, ok := a.lifeAlchemyOwner(c)
	if !ok {
		return
	}
	var req httpapi.LifeUndercurrentActionRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxLifeAlchemyRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Life alchemy payload exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Undercurrent action request body is invalid")
		return
	}
	updated, err := a.lifeAlchemy.ApplyUndercurrentAction(c.Request.Context(), tenantID, ownerID, c.Param("experimentId"), lifealchemy.UndercurrentActionInput{
		Action:       string(req.Action),
		FeedbackNote: req.FeedbackNote,
	})
	if a.writeLifeAlchemyError(c, "apply life alchemy undercurrent action", err) {
		return
	}
	setLifeAlchemySecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicLifeUndercurrentExperiment(updated))
}

func decodeOptionalStrictJSON(body io.Reader, dst any) error {
	err := decodeStrictJSON(body, dst, "request body must contain one JSON object")
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func (a *App) lifeAlchemyOwner(c *gin.Context) (string, string, bool) {
	principal := currentPrincipal(c)
	if !principal.inSpace(c.Param("tenantId")) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Tenant membership was not found")
		return "", "", false
	}
	if a.lifeAlchemy == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Life alchemy service is unavailable")
		return "", "", false
	}
	return principal.Session.HumanTenantID, principal.Session.HumanActorID, true
}

func (a *App) writeLifeAlchemyError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, lifealchemy.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, lifealchemy.ErrSensitiveInput):
		a.writeError(c, http.StatusUnprocessableEntity, "SENSITIVE_INPUT_BLOCKED", "Text must not contain credentials or sensitive secrets")
	case errors.Is(err, lifealchemy.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "LIFE_ALCHEMY_NOT_FOUND", "Life alchemy record was not found")
	case errors.Is(err, lifealchemy.ErrUndercurrentLocked):
		a.writeError(c, http.StatusConflict, "UNDERCURRENT_COLLECTING", "At least 14 evidence days are required before trying this observation")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func setLifeAlchemySecurityHeaders(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
}

func toPublicLifeTicket(t lifealchemy.Ticket) httpapi.LifeTicket {
	highlights := make([]httpapi.LifeTicketHighlight, 0, len(t.Highlights))
	for _, h := range t.Highlights {
		item := httpapi.LifeTicketHighlight{
			Id:         h.ID,
			Text:       h.Text,
			SourceKind: httpapi.LifeTicketSourceKind(h.SourceKind),
			SourceDate: h.SourceDate,
		}
		if h.SourceRef != "" {
			ref := h.SourceRef
			item.SourceRef = &ref
		}
		highlights = append(highlights, item)
	}
	refs := make([]httpapi.LifeTicketSourceRef, 0, len(t.SourceRefs))
	for _, r := range t.SourceRefs {
		refs = append(refs, httpapi.LifeTicketSourceRef{
			SourceKind: httpapi.LifeTicketSourceKind(r.SourceKind),
			SourceDate: r.SourceDate,
			SourceRef:  r.SourceRef,
		})
	}
	return httpapi.LifeTicket{
		Id:            t.ID,
		TenantId:      t.TenantID,
		OwnerActorId:  t.OwnerActorID,
		MonthKey:      t.MonthKey,
		SerialNo:      t.SerialNo,
		Title:         t.Title,
		RedactedTitle: t.RedactedTitle,
		Subtitle:      t.Subtitle,
		StampKind:     httpapi.LifeTicketStampKind(t.StampKind),
		StatsJson: httpapi.LifeTicketStats{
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

func toPublicLifeSlowFlashback(fb lifealchemy.SlowFlashback) httpapi.LifeSlowFlashback {
	out := httpapi.LifeSlowFlashback{
		SourceRef:      fb.SourceRef,
		SourceKind:     httpapi.LifeTicketSourceKind(fb.SourceKind),
		SourceDate:     fb.SourceDate,
		DistanceKind:   httpapi.LifeFlashbackDistanceKind(fb.DistanceKind),
		DaysAgo:        fb.DaysAgo,
		Excerpt:        fb.Excerpt,
		Redacted:       fb.Redacted,
		RedactionCount: fb.RedactionCount,
	}
	if fb.Title != "" {
		title := fb.Title
		out.Title = &title
	}
	return out
}

func toPublicLifeUndercurrentExperiment(e lifealchemy.UndercurrentExperiment) httpapi.LifeUndercurrentExperiment {
	sig := httpapi.LifeUndercurrentSignal{
		Metric:       e.Signal.Metric,
		RequiredDays: e.Signal.RequiredDays,
		EvidenceDays: e.Signal.EvidenceDays,
	}
	if e.Signal.Ratio != nil {
		r := float32(*e.Signal.Ratio)
		sig.Ratio = &r
	}
	if e.Signal.PeakLabel != "" {
		p := e.Signal.PeakLabel
		sig.PeakLabel = &p
	}
	return httpapi.LifeUndercurrentExperiment{
		Id:              e.ID,
		PatternKey:      e.PatternKey,
		Title:           e.Title,
		Hypothesis:      e.Hypothesis,
		EvidenceSummary: e.EvidenceSummary,
		EvidenceDays:    e.EvidenceDays,
		RequiredDays:    e.RequiredDays,
		Status:          httpapi.LifeUndercurrentStatus(e.Status),
		Signal:          sig,
		StartedAt:       e.StartedAt,
		EndsAt:          e.EndsAt,
		FeedbackNote:    e.FeedbackNote,
		UpdatedAt:       e.UpdatedAt,
	}
}

func toPublicLifeUndercurrentSummary(s lifealchemy.UndercurrentSummary) httpapi.LifeUndercurrentSummary {
	out := httpapi.LifeUndercurrentSummary{
		Status:       httpapi.LifeUndercurrentStatus(s.Status),
		EvidenceDays: s.EvidenceDays,
		RequiredDays: s.RequiredDays,
	}
	if s.MutedExperimentID != "" {
		id := s.MutedExperimentID
		out.MutedExperimentId = &id
	}
	if s.Experiment != nil {
		exp := toPublicLifeUndercurrentExperiment(*s.Experiment)
		out.Experiment = &exp
	}
	return out
}
