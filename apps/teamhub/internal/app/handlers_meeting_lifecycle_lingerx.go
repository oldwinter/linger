package app

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getMeetingSeriesHistory(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.GetMeetingSeriesHistoryParams](c)
	cursor := ""
	if params.Cursor != nil {
		cursor = *params.Cursor
	}
	limit := meetingworkspace.DefaultSeriesHistoryLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	page, err := a.meetingWorkspace.GetSeriesHistory(c.Request.Context(), tenantID, ownerActorID, c.Param("seriesId"), cursor, limit)
	if a.writeMeetingWorkspaceError(c, "list meeting series history", err) {
		return
	}
	items := make([]httpapi.MeetingSeriesHistoryItem, 0, len(page.Items))
	for _, item := range page.Items {
		out := httpapi.MeetingSeriesHistoryItem{
			MeetingId:             item.MeetingID,
			RoomId:                item.RoomID,
			RoomName:              item.RoomName,
			Status:                item.Status,
			CalendarSeriesId:      item.CalendarSeriesID,
			Title:                 item.Title,
			SummaryAvailable:      item.SummaryAvailable,
			DurationMs:            item.DurationMS,
			HasAudioRetained:      item.HasAudioRetained,
			AudioDeletedAt:        item.AudioDeletedAt,
			AudioDeletionFailedAt: item.AudioDeletionFailedAt,
			AudioDeletionAttempts: item.AudioDeletionAttempts,
			CaptureSegmentCount:   item.CaptureSegmentCount,
			RetranscribeCount:     item.RetranscribeCount,
			LastRetranscribedAt:   item.LastRetranscribedAt,
			CreatedAt:             item.CreatedAt,
			UpdatedAt:             item.UpdatedAt,
		}
		if item.SummaryExcerpt != "" {
			v := item.SummaryExcerpt
			out.SummaryExcerpt = &v
		}
		if item.AudioDeletionLastError != "" {
			v := item.AudioDeletionLastError
			out.AudioDeletionLastError = &v
		}
		items = append(items, out)
	}
	resp := httpapi.MeetingSeriesHistoryResponse{
		CalendarSeriesId: page.CalendarSeriesID,
		Items:            items,
	}
	if page.NextCursor != "" {
		v := page.NextCursor
		resp.NextCursor = &v
	}
	if page.SeriesDefaults != nil {
		d := meetingSeriesTemplateDefaultModel(*page.SeriesDefaults)
		resp.SeriesDefaults = &d
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) setMeetingSeries(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.SetMeetingSeriesRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &req, "invalid meeting series request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting series request is invalid")
		return
	}
	seriesID := ""
	if req.CalendarSeriesId != nil {
		seriesID = strings.TrimSpace(*req.CalendarSeriesId)
	}
	linked, err := a.meetingWorkspace.SetMeetingSeries(c.Request.Context(), tenantID, ownerActorID, c.Param("meetingId"), seriesID)
	if a.writeMeetingWorkspaceError(c, "set meeting series", err) {
		return
	}
	resp := httpapi.MeetingSeriesLinkResult{
		MeetingId:        linked.MeetingID,
		CalendarSeriesId: linked.CalendarSeriesID,
		UpdatedAt:        linked.UpdatedAt,
	}
	if linked.SeriesDefaultTemplateID != "" {
		v := linked.SeriesDefaultTemplateID
		resp.SeriesDefaultTemplateId = &v
	}
	if linked.SeriesDefaultLengthMode != "" {
		v := httpapi.MeetingSummaryLengthMode(linked.SeriesDefaultLengthMode)
		resp.SeriesDefaultLengthMode = &v
	}
	if linked.SeriesDefaultFolderID != "" {
		v := linked.SeriesDefaultFolderID
		resp.SeriesDefaultFolderId = &v
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) generateMeetingPreBrief(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.GenerateMeetingPreBriefParams](c)
	var req httpapi.GenerateMeetingPreBriefRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "invalid pre-brief request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Pre-meeting brief request is invalid")
		return
	}
	idemKey, keyOK := a.resolveOptionalIdempotencyKey(c, params.IdempotencyKey, req.IdempotencyKey, false)
	if !keyOK {
		return
	}
	input := meetingworkspace.GeneratePreBriefInput{
		AccountID:        currentPrincipal(c).Session.AccountID,
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: req.CalendarSeriesId,
		ScheduledFor:     req.ScheduledFor,
		IdempotencyKey:   idemKey,
	}
	if req.MeetingTitle != nil {
		input.MeetingTitle = *req.MeetingTitle
	}
	if req.TargetMeetingId != nil {
		input.TargetMeetingID = *req.TargetMeetingId
	}
	if req.Attendees != nil {
		input.Attendees = *req.Attendees
	}
	if req.MaxPriorMeetings != nil {
		input.MaxPriorMeetings = *req.MaxPriorMeetings
	}
	if req.TriggerKind != nil {
		input.TriggerKind = string(*req.TriggerKind)
	}
	if req.ForceRegenerate != nil {
		input.ForceRegenerate = *req.ForceRegenerate
	}
	if req.LocalOnly != nil {
		input.LocalOnly = *req.LocalOnly
	}
	if req.OutputLanguage != nil {
		input.OutputLanguage = *req.OutputLanguage
	}
	brief, err := a.meetingWorkspace.GeneratePreMeetingBrief(c.Request.Context(), input)
	if a.writeMeetingWorkspaceError(c, "generate pre-meeting brief", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingPreBriefResultModel(brief))
}

func (a *App) resolveOptionalIdempotencyKey(c *gin.Context, headerKey, bodyKey *string, required bool) (string, bool) {
	rawHeaderVals := c.Request.Header.Values("Idempotency-Key")
	if len(rawHeaderVals) > 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Multiple Idempotency-Key headers are not allowed")
		return "", false
	}
	headerPresent := headerKey != nil || len(rawHeaderVals) > 0
	hk := ""
	if headerKey != nil {
		hk = strings.TrimSpace(*headerKey)
	} else if len(rawHeaderVals) == 1 {
		hk = strings.TrimSpace(rawHeaderVals[0])
	}
	bodyPresent := bodyKey != nil
	bk := ""
	if bodyKey != nil {
		bk = strings.TrimSpace(*bodyKey)
	}
	if headerPresent && hk == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key header cannot be empty")
		return "", false
	}
	if bodyPresent && bk == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "idempotency_key cannot be empty")
		return "", false
	}
	if headerPresent && bodyPresent && hk != bk {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Header and body idempotency keys must match")
		return "", false
	}
	key := hk
	if key == "" {
		key = bk
	}
	if required && key == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key is required")
		return "", false
	}
	return key, true
}

func meetingSeriesTemplateDefaultModel(d meetingworkspace.SeriesTemplateDefault) httpapi.MeetingSeriesTemplateDefault {
	out := httpapi.MeetingSeriesTemplateDefault{
		CalendarSeriesId: d.CalendarSeriesID,
		TemplateId:       d.TemplateID,
		LengthMode:       httpapi.MeetingSummaryLengthMode(d.LengthMode),
		UpdatedAt:        d.UpdatedAt,
	}
	if d.DefaultFolderID != "" {
		v := d.DefaultFolderID
		out.DefaultFolderId = &v
	}
	return out
}

func meetingPreBriefResultModel(b meetingworkspace.PreMeetingBriefResult) httpapi.MeetingPreBriefResult {
	sections := make([]httpapi.MeetingPreBriefSection, 0, len(b.Sections))
	for _, sec := range b.Sections {
		sections = append(sections, httpapi.MeetingPreBriefSection{
			Heading: sec.Heading,
			Bullets: nonNilStringSlice(sec.Bullets),
		})
	}
	actions := make([]httpapi.MeetingPreBriefActionItem, 0, len(b.OpenActionItems))
	for _, item := range b.OpenActionItems {
		out := httpapi.MeetingPreBriefActionItem{
			Source:  item.Source,
			Content: item.Content,
		}
		if item.ID != "" {
			v := item.ID
			out.Id = &v
		}
		if item.SourceMeetingID != "" {
			v := item.SourceMeetingID
			out.SourceMeetingId = &v
		}
		if item.DueText != "" {
			v := item.DueText
			out.DueText = &v
		}
		actions = append(actions, out)
	}
	attendees := make([]httpapi.MeetingPreBriefAttendeeContext, 0, len(b.AttendeeContext))
	for _, att := range b.AttendeeContext {
		attendees = append(attendees, httpapi.MeetingPreBriefAttendeeContext{
			DisplayName: att.DisplayName,
			PageKey:     att.PageKey,
			DocumentId:  att.DocumentID,
			Excerpt:     att.Excerpt,
		})
	}
	resp := httpapi.MeetingPreBriefResult{
		Id:               b.ID,
		CalendarSeriesId: b.CalendarSeriesID,
		ScheduledFor:     b.ScheduledFor,
		Headline:         b.Headline,
		BriefMarkdown:    b.BriefMarkdown,
		Sections:         sections,
		SuggestedAgenda:  nonNilStringSlice(b.SuggestedAgenda),
		OpenActionItems:  actions,
		AttendeeContext:  attendees,
		SourceMeetingIds: nonNilStringSlice(b.SourceMeetingIDs),
		GenerationMode:   httpapi.MeetingPreBriefGenerationMode(b.GenerationMode),
		TriggerKind:      httpapi.MeetingPreBriefTriggerKind(b.TriggerKind),
		OfflineEnforced:  b.OfflineEnforced,
		Skipped:          b.Skipped,
		CreatedAt:        b.CreatedAt,
	}
	if b.TargetMeetingID != "" {
		v := b.TargetMeetingID
		resp.TargetMeetingId = &v
	}
	if b.ModelName != "" {
		v := b.ModelName
		resp.ModelName = &v
	}
	if b.SkipReason != "" {
		v := b.SkipReason
		resp.SkipReason = &v
	}
	return resp
}

func nonNilStringSlice(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	return out
}
