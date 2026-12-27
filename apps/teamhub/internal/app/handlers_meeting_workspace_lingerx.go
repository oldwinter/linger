package app

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getMeetingMemo(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	memo, err := a.meetingWorkspace.GetMemo(c.Request.Context(), tenantID, ownerActorID, c.Param("captureSessionId"))
	if a.writeMeetingWorkspaceError(c, "read meeting memo", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingMemoModel(memo))
}

func (a *App) putMeetingMemo(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdateMeetingMemoRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 512<<10), &req, "invalid meeting memo request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting memo request is invalid")
		return
	}
	var expectedUpdatedAt *time.Time
	if req.ExpectedUpdatedAt != nil && strings.TrimSpace(*req.ExpectedUpdatedAt) != "" {
		parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(*req.ExpectedUpdatedAt))
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "expected_updated_at must be a valid RFC 3339 timestamp")
			return
		}
		expectedUpdatedAt = &parsed
	}
	memo, err := a.meetingWorkspace.PutMemo(
		c.Request.Context(),
		tenantID,
		ownerActorID,
		c.Param("captureSessionId"),
		req.MemoMarkdown,
		req.ExpectedVersion,
		expectedUpdatedAt,
	)
	if a.writeMeetingWorkspaceError(c, "save meeting memo", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingMemoModel(memo))
}

func (a *App) shareMeetingSummary(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.MeetingShareRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 512<<10), &req, "invalid meeting share request"); err != nil && !errors.Is(err, io.EOF) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting share request is invalid")
		return
	}
	format := "markdown"
	if req.Format != nil {
		format = string(*req.Format)
	}
	includeMemo := false
	if req.IncludeMemo != nil && *req.IncludeMemo {
		includeMemo = true
	}
	targetRoomID := ""
	if req.TargetRoomId != nil {
		targetRoomID = strings.TrimSpace(*req.TargetRoomId)
	}
	summaryMarkdown := ""
	if req.SummaryMarkdown != nil {
		summaryMarkdown = *req.SummaryMarkdown
	}
	title := ""
	if req.Title != nil {
		title = *req.Title
	}
	result, err := a.meetingWorkspace.ShareMeetingSummary(c.Request.Context(), meetingworkspace.ShareInput{
		AccountID:       currentPrincipal(c).Session.AccountID,
		TenantID:        tenantID,
		OwnerActorID:    ownerActorID,
		CaptureID:       c.Param("captureSessionId"),
		Format:          format,
		IncludeMemo:     includeMemo,
		TargetRoomID:    targetRoomID,
		SummaryMarkdown: summaryMarkdown,
		Title:           title,
	})
	if a.writeMeetingWorkspaceError(c, "share meeting summary", err) {
		return
	}
	resp := httpapi.MeetingShareResult{
		CaptureSessionId: result.CaptureSessionID,
		Title:            result.Title,
		SummaryMarkdown:  result.SummaryMarkdown,
		MemoIncluded:     result.MemoIncluded,
		ExportedMarkdown: result.ExportedMarkdown,
		Format:           httpapi.MeetingShareFormat(result.Format),
	}
	if result.MemoExcludedFromSummary {
		excluded := true
		resp.MemoExcludedFromSummary = &excluded
	}
	if len(result.ExportedJSON) > 0 {
		copied := result.ExportedJSON
		resp.ExportedJson = &copied
	}
	if result.SharedMessageID != "" {
		id := result.SharedMessageID
		resp.SharedMessageId = &id
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getMeetingTranscript(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	ws, err := a.meetingWorkspace.GetTranscript(c.Request.Context(), tenantID, ownerActorID, c.Param("captureSessionId"))
	if a.writeMeetingWorkspaceError(c, "read meeting transcript", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingTranscriptWorkspaceModel(ws))
}

func (a *App) applyMeetingTranscriptEdit(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.MeetingTranscriptEditRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 256<<10), &req, "invalid transcript edit request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting transcript edit request is invalid")
		return
	}
	input := meetingworkspace.TranscriptEditInput{
		Operation:       string(req.Operation),
		ExpectedVersion: req.ExpectedVersion,
		SplitOffsetMS:   req.SplitOffsetMs,
	}
	if req.SegmentId != nil {
		input.SegmentID = *req.SegmentId
	}
	if req.SegmentIds != nil {
		input.SegmentIDs = *req.SegmentIds
	}
	if req.Text != nil {
		input.Text = *req.Text
	}
	if req.FirstText != nil {
		input.FirstText = *req.FirstText
	}
	if req.SecondText != nil {
		input.SecondText = *req.SecondText
	}
	if req.SpeakerId != nil {
		input.SpeakerID = *req.SpeakerId
	}
	if req.FirstSpeakerId != nil {
		input.FirstSpeakerID = *req.FirstSpeakerId
	}
	if req.SecondSpeakerId != nil {
		input.SecondSpeakerID = *req.SecondSpeakerId
	}

	ws, err := a.meetingWorkspace.ApplyTranscriptEdit(c.Request.Context(), tenantID, ownerActorID, c.Param("captureSessionId"), input)
	if a.writeMeetingWorkspaceError(c, "apply meeting transcript edit", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingTranscriptWorkspaceModel(ws))
}

func (a *App) upsertMeetingSpeaker(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpsertMeetingSpeakerRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 32<<10), &req, "invalid speaker binding request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Speaker binding request is invalid")
		return
	}
	input := meetingworkspace.UpsertSpeakerInput{
		SpeakerID:         c.Param("speakerId"),
		DisplayName:       req.DisplayName,
		SaveAsSelfProfile: req.SaveAsSelfProfile,
	}
	if req.WikiContactId != nil {
		input.WikiContactID = *req.WikiContactId
	}
	if req.ContactDocumentId != nil {
		input.ContactDocumentID = *req.ContactDocumentId
	}
	if req.IsSelf != nil {
		input.IsSelf = *req.IsSelf
	}
	speaker, selfProfile, err := a.meetingWorkspace.UpsertSpeaker(c.Request.Context(), tenantID, ownerActorID, c.Param("captureSessionId"), input)
	if a.writeMeetingWorkspaceError(c, "upsert meeting speaker", err) {
		return
	}
	resp := httpapi.UpsertMeetingSpeakerResponse{
		Speaker:            meetingSpeakerBindingModel(speaker),
		SelfSpeakerProfile: meetingSelfSpeakerProfileModel(selfProfile),
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) deleteMeetingSpeaker(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	err := a.meetingWorkspace.DeleteSpeaker(c.Request.Context(), tenantID, ownerActorID, c.Param("captureSessionId"), c.Param("speakerId"))
	if a.writeMeetingWorkspaceError(c, "delete meeting speaker", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) getMeetingWorkspacePreferences(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	prefs, err := a.meetingWorkspace.GetPreferences(c.Request.Context(), tenantID, ownerActorID)
	if a.writeMeetingWorkspaceError(c, "read meeting workspace preferences", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingWorkspacePreferencesModel(prefs))
}

func (a *App) updateMeetingWorkspacePreferences(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdateMeetingWorkspacePreferencesRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "invalid meeting preferences request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting preferences request is invalid")
		return
	}
	input := meetingworkspace.UpdatePreferencesInput{
		AutoSummarizeMeetings:    req.AutoSummarizeMeetings,
		AutoPrepareMeetingBriefs: req.AutoPrepareMeetingBriefs,
		DefaultTemplateID:        req.DefaultTemplateId,
	}
	if req.DefaultLengthMode != nil {
		v := string(*req.DefaultLengthMode)
		input.DefaultLengthMode = &v
	}
	if req.AutoFormatPreference != nil {
		input.AutoFormatSet = true
		input.AutoFormatInstruction = req.AutoFormatPreference.Instructions
		input.AutoFormatVariables = req.AutoFormatPreference.Variables
	}
	if req.SelfSpeakerProfile != nil {
		input.SelfSpeakerProfileSet = true
		p := &meetingworkspace.SelfSpeakerProfile{}
		if req.SelfSpeakerProfile.DisplayName != nil {
			p.DisplayName = *req.SelfSpeakerProfile.DisplayName
		}
		if req.SelfSpeakerProfile.DefaultSpeakerId != nil {
			p.DefaultSpeakerID = *req.SelfSpeakerProfile.DefaultSpeakerId
		}
		if req.SelfSpeakerProfile.WikiContactId != nil {
			p.WikiContactID = *req.SelfSpeakerProfile.WikiContactId
		}
		input.SelfSpeakerProfile = p
	}
	prefs, err := a.meetingWorkspace.UpdatePreferences(c.Request.Context(), tenantID, ownerActorID, input)
	if a.writeMeetingWorkspaceError(c, "update meeting workspace preferences", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, meetingWorkspacePreferencesModel(prefs))
}

func (a *App) listMeetingSummaryTemplates(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	templates, seriesDefaults, err := a.meetingWorkspace.ListTemplates(c.Request.Context(), tenantID, ownerActorID)
	if a.writeMeetingWorkspaceError(c, "list meeting summary templates", err) {
		return
	}
	items := make([]httpapi.MeetingSummaryTemplate, 0, len(templates))
	for _, tpl := range templates {
		items = append(items, meetingSummaryTemplateModel(tpl))
	}
	defaults := make([]httpapi.MeetingSeriesTemplateDefault, 0, len(seriesDefaults))
	for _, d := range seriesDefaults {
		defaults = append(defaults, meetingSeriesTemplateDefaultModel(d))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.MeetingSummaryTemplateListResponse{
		Items:                    items,
		SeriesDefaults:           defaults,
		AllowedTemplateVariables: append([]string(nil), meetingworkspace.AllowedTemplateVariables...),
	})
}

func (a *App) createMeetingSummaryTemplate(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.CreateMeetingSummaryTemplateRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "invalid summary template request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Summary template request is invalid")
		return
	}
	input := meetingworkspace.CreateTemplateInput{
		Slug:   req.Slug,
		NameEn: req.NameEn,
	}
	if req.NameZhCn != nil {
		input.NameZhCN = *req.NameZhCn
	}
	if req.DescriptionEn != nil {
		input.DescriptionEn = *req.DescriptionEn
	}
	if req.DescriptionZhCn != nil {
		input.DescriptionZhCN = *req.DescriptionZhCn
	}
	if req.Sections != nil {
		input.Sections = toDomainTemplateSections(*req.Sections)
	}
	if req.PromptInstructions != nil {
		input.PromptInstructions = *req.PromptInstructions
	}
	if req.AllowedVariables != nil {
		input.AllowedVariables = *req.AllowedVariables
	}
	if req.DefaultLengthMode != nil {
		input.DefaultLengthMode = string(*req.DefaultLengthMode)
	}
	if req.IsFavorite != nil {
		input.IsFavorite = *req.IsFavorite
	}
	tpl, err := a.meetingWorkspace.CreateTemplate(c.Request.Context(), tenantID, ownerActorID, input)
	if a.writeMeetingWorkspaceError(c, "create meeting summary template", err) {
		return
	}
	c.JSON(http.StatusCreated, meetingSummaryTemplateModel(tpl))
}

func (a *App) updateMeetingSummaryTemplate(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdateMeetingSummaryTemplateRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &req, "invalid summary template update request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Summary template update request is invalid")
		return
	}
	input := meetingworkspace.UpdateTemplateInput{
		NameEn:             req.NameEn,
		NameZhCN:           req.NameZhCn,
		DescriptionEn:      req.DescriptionEn,
		DescriptionZhCN:    req.DescriptionZhCn,
		PromptInstructions: req.PromptInstructions,
		AllowedVariables:   req.AllowedVariables,
		IsFavorite:         req.IsFavorite,
	}
	if req.Sections != nil {
		secs := toDomainTemplateSections(*req.Sections)
		input.Sections = &secs
	}
	if req.DefaultLengthMode != nil {
		v := string(*req.DefaultLengthMode)
		input.DefaultLengthMode = &v
	}
	tpl, err := a.meetingWorkspace.UpdateTemplate(c.Request.Context(), tenantID, ownerActorID, c.Param("templateId"), input)
	if a.writeMeetingWorkspaceError(c, "update meeting summary template", err) {
		return
	}
	c.JSON(http.StatusOK, meetingSummaryTemplateModel(tpl))
}

func (a *App) deleteMeetingSummaryTemplate(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	err := a.meetingWorkspace.DeleteTemplate(c.Request.Context(), tenantID, ownerActorID, c.Param("templateId"))
	if a.writeMeetingWorkspaceError(c, "delete meeting summary template", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) setMeetingSummaryTemplateFavorite(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.SetMeetingSummaryTemplateFavoriteRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8<<10), &req, "invalid template favorite request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Template favorite request is invalid")
		return
	}
	tpl, err := a.meetingWorkspace.SetTemplateFavorite(c.Request.Context(), tenantID, ownerActorID, c.Param("templateId"), req.IsFavorite)
	if a.writeMeetingWorkspaceError(c, "set meeting summary template favorite", err) {
		return
	}
	c.JSON(http.StatusOK, meetingSummaryTemplateModel(tpl))
}

func (a *App) putMeetingSeriesTemplateDefault(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.PutMeetingSeriesTemplateDefaultRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &req, "invalid series template default request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Series template default request is invalid")
		return
	}
	lengthMode := ""
	if req.LengthMode != nil {
		lengthMode = string(*req.LengthMode)
	}
	defaultFolderID := ""
	if req.DefaultFolderId != nil {
		defaultFolderID = strings.TrimSpace(*req.DefaultFolderId)
	}
	saved, err := a.meetingWorkspace.PutSeriesDefault(c.Request.Context(), tenantID, ownerActorID, c.Param("calendarSeriesId"), req.TemplateId, lengthMode, defaultFolderID)
	if a.writeMeetingWorkspaceError(c, "set series default template", err) {
		return
	}
	c.JSON(http.StatusOK, meetingSeriesTemplateDefaultModel(saved))
}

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

func (a *App) resumeMeetingCapture(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ResumeMeetingCaptureParams](c)
	var req httpapi.ResumeMeetingCaptureRequest
	if c.Request.Body != nil {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4<<20), &req, "invalid resume-capture request"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Resume capture request is invalid")
			return
		}
	}
	idemKey, keyOK := a.resolveOptionalIdempotencyKey(c, params.IdempotencyKey, req.IdempotencyKey, true)
	if !keyOK {
		return
	}
	input := meetingworkspace.ResumeCaptureInput{
		AccountID:      currentPrincipal(c).Session.AccountID,
		TenantID:       tenantID,
		OwnerActorID:   ownerActorID,
		MeetingID:      c.Param("meetingId"),
		IdempotencyKey: idemKey,
		Audio:          continuationAudioFromResumeReq(req),
	}
	if req.ContinuationCaptureSessionId != nil {
		input.ContinuationCaptureSessionID = *req.ContinuationCaptureSessionId
	}
	if req.Complete != nil {
		input.Complete = *req.Complete
	}
	if req.TranscriptSegments != nil {
		input.TranscriptSegments = toDomainContinuationUtterances(*req.TranscriptSegments)
	}
	res, err := a.meetingWorkspace.ResumeMeetingCapture(c.Request.Context(), input)
	if a.writeMeetingWorkspaceError(c, "resume meeting capture", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resumeMeetingCaptureResultModel(res))
}

func (a *App) completeResumedMeetingCapture(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.CompleteResumedMeetingCaptureParams](c)
	var req httpapi.CompleteResumedMeetingCaptureRequest
	if c.Request.Body != nil {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4<<20), &req, "invalid complete-resumed-capture request"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Complete resumed capture request is invalid")
			return
		}
	}
	idemKey, keyOK := a.resolveOptionalIdempotencyKey(c, params.IdempotencyKey, req.IdempotencyKey, true)
	if !keyOK {
		return
	}
	input := meetingworkspace.CompleteResumedSegmentInput{
		AccountID:      currentPrincipal(c).Session.AccountID,
		TenantID:       tenantID,
		OwnerActorID:   ownerActorID,
		MeetingID:      c.Param("meetingId"),
		SegmentID:      c.Param("segmentId"),
		IdempotencyKey: idemKey,
		Audio:          continuationAudioFromCompleteReq(req),
	}
	if req.ContinuationCaptureSessionId != nil {
		input.ContinuationCaptureSessionID = *req.ContinuationCaptureSessionId
	}
	if req.TranscriptSegments != nil {
		input.TranscriptSegments = toDomainContinuationUtterances(*req.TranscriptSegments)
	}
	res, err := a.meetingWorkspace.CompleteResumedCaptureSegment(c.Request.Context(), input)
	if a.writeMeetingWorkspaceError(c, "complete resumed meeting capture", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resumeMeetingCaptureResultModel(res))
}

func (a *App) getMeetingAudioRetentionStatus(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	status, err := a.meetingWorkspace.GetAudioRetentionStatus(c.Request.Context(), tenantID, ownerActorID, c.Param("meetingId"))
	if a.writeMeetingWorkspaceError(c, "read meeting audio retention status", err) {
		return
	}
	resp := httpapi.MeetingAudioRetentionStatus{
		MeetingId:             status.MeetingID,
		Policy:                httpapi.VoiceAudioRetentionPolicy(status.Policy),
		AudioRetained:         status.AudioRetained,
		AudioDeletedAt:        status.AudioDeletedAt,
		AudioDeletionFailedAt: status.AudioDeletionFailedAt,
		AudioDeletionAttempts: status.AudioDeletionAttempts,
		SegmentCount:          status.SegmentCount,
		RetainedSegmentCount:  status.RetainedSegmentCount,
	}
	if status.AudioDeletionLastError != "" {
		v := status.AudioDeletionLastError
		resp.AudioDeletionLastError = &v
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) retranscribeMeeting(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.RetranscribeMeetingParams](c)
	var req httpapi.RetranscribeMeetingRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &req, "invalid retranscribe request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting retranscribe request is invalid")
		return
	}
	idemKey, keyOK := a.resolveOptionalIdempotencyKey(c, params.IdempotencyKey, req.IdempotencyKey, true)
	if !keyOK {
		return
	}
	res, err := a.meetingWorkspace.RetranscribeMeeting(c.Request.Context(), meetingworkspace.RetranscribeMeetingInput{
		AccountID:                currentPrincipal(c).Session.AccountID,
		TenantID:                 tenantID,
		OwnerActorID:             ownerActorID,
		MeetingID:                c.Param("meetingId"),
		ConfirmReplaceTranscript: req.ConfirmReplaceTranscript,
		IdempotencyKey:           idemKey,
	})
	if a.writeMeetingWorkspaceError(c, "retranscribe meeting", err) {
		return
	}
	resp := httpapi.RetranscribeMeetingResult{
		MeetingId:             res.MeetingID,
		RetranscribeCount:     res.RetranscribeCount,
		RetranscribedAt:       res.RetranscribedAt,
		SttProvider:           res.STTProvider,
		SpokenLanguages:       nonNilStringSlice(res.SpokenLanguages),
		CustomVocabularyCount: res.CustomVocabularyCount,
		SegmentCount:          res.SegmentCount,
		RevisionVersion:       res.RevisionVersion,
		MemoPreserved:         res.MemoPreserved,
		SummaryTriggered:      res.SummaryTriggered,
	}
	if res.STTModelID != "" {
		v := res.STTModelID
		resp.SttModelId = &v
	}
	if res.SummaryStatus != "" {
		v := res.SummaryStatus
		resp.SummaryStatus = &v
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) exportMeetingAudioClip(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	var req httpapi.ExportMeetingAudioClipRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20), &req, "invalid audio-export request"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting audio export request is invalid")
		return
	}
	ranges := make([]meetingworkspace.AudioTrimRange, 0, len(req.Ranges))
	for _, r := range req.Ranges {
		item := meetingworkspace.AudioTrimRange{
			StartOffsetMS: r.StartOffsetMs,
			EndOffsetMS:   r.EndOffsetMs,
		}
		if r.Text != nil {
			item.Text = *r.Text
		}
		ranges = append(ranges, item)
	}
	res, err := a.meetingWorkspace.ExportMeetingAudioClip(c.Request.Context(), meetingworkspace.ExportAudioClipInput{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		MeetingID:    c.Param("meetingId"),
		Ranges:       ranges,
	})
	if a.writeMeetingWorkspaceError(c, "export meeting audio clip", err) {
		return
	}
	slicesOut := make([]httpapi.MeetingAudioExportSlice, 0, len(res.Slices))
	for _, sl := range res.Slices {
		slicesOut = append(slicesOut, httpapi.MeetingAudioExportSlice{
			SegmentId:      sl.SegmentID,
			SegmentIndex:   sl.SegmentIndex,
			MeetingStartMs: sl.MeetingStartMS,
			MeetingEndMs:   sl.MeetingEndMS,
			LocalStartMs:   sl.LocalStartMS,
			LocalEndMs:     sl.LocalEndMS,
		})
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.ExportMeetingAudioClipResult{
		MeetingId:  res.MeetingID,
		DurationMs: res.DurationMS,
		SampleRate: res.SampleRate,
		Channels:   res.Channels,
		WavBase64:  res.WAVBase64,
		WavSha256:  res.WAVSHA256,
		Webvtt:     res.WebVTT,
		Slices:     slicesOut,
	})
}

func (a *App) resolveOptionalIdempotencyKey(c *gin.Context, headerKey, bodyKey *string, required bool) (string, bool) {
	headerVal := ""
	if headerKey != nil {
		headerVal = strings.TrimSpace(*headerKey)
	}
	if headerVal == "" {
		headerVal = strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	}
	bodyVal := ""
	if bodyKey != nil {
		bodyVal = strings.TrimSpace(*bodyKey)
	}
	if headerVal != "" && bodyVal != "" && headerVal != bodyVal {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key header and body idempotency_key must match")
		return "", false
	}
	resolved := headerVal
	if resolved == "" {
		resolved = bodyVal
	}
	if resolved == "" {
		if required {
			a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "a valid Idempotency-Key is required")
			return "", false
		}
		return "", true
	}
	if !idempotencyKeyPattern.MatchString(resolved) {
		a.writeError(c, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "a valid Idempotency-Key is required")
		return "", false
	}
	return resolved, true
}

func (a *App) deleteMeetingSeriesTemplateDefault(c *gin.Context) {
	tenantID, ownerActorID, ok := a.meetingWorkspaceOwner(c)
	if !ok {
		return
	}
	err := a.meetingWorkspace.DeleteSeriesDefault(c.Request.Context(), tenantID, ownerActorID, c.Param("calendarSeriesId"))
	if a.writeMeetingWorkspaceError(c, "delete series default template", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) meetingWorkspaceOwner(c *gin.Context) (string, string, bool) {
	if a.meetingWorkspace == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Meeting workspace service is unavailable")
		return "", "", false
	}
	session := currentPrincipal(c).Session
	if !currentPrincipal(c).inSpace(c.Param("tenantId")) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Tenant membership was not found")
		return "", "", false
	}
	return session.HumanTenantID, session.HumanActorID, true
}

func (a *App) writeMeetingWorkspaceError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, meetingworkspace.ErrNotFound), errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "MEETING_NOT_FOUND", "Meeting workspace resource was not found")
	case errors.Is(err, meetingworkspace.ErrMemoConflict):
		a.writeError(c, http.StatusConflict, "MEETING_MEMO_CONFLICT", "Meeting memo changed on the server; refresh before saving")
	case errors.Is(err, meetingworkspace.ErrTranscriptConflict):
		a.writeError(c, http.StatusConflict, "MEETING_TRANSCRIPT_CONFLICT", "Meeting transcript changed on the server; refresh before editing")
	case errors.Is(err, meetingworkspace.ErrTemplateSlugConflict):
		a.writeError(c, http.StatusConflict, "TEMPLATE_SLUG_CONFLICT", "A summary template with this slug already exists")
	case errors.Is(err, meetingworkspace.ErrMeetingNotEligible):
		a.writeError(c, http.StatusConflict, "MEETING_SUMMARY_REGENERATION_UNAVAILABLE", "Meeting summary cannot be regenerated for this recording")
	case errors.Is(err, meetingworkspace.ErrMeetingArchived):
		a.writeError(c, http.StatusConflict, "MEETING_ARCHIVED", "Meeting is archived or hidden and cannot be modified")
	case errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress):
		a.writeError(c, http.StatusConflict, "MEETING_CAPTURE_IN_PROGRESS", "Meeting capture is currently in progress")
	case errors.Is(err, meetingworkspace.ErrAudioNotRetained):
		a.writeError(c, http.StatusConflict, "AUDIO_NOT_RETAINED", "Meeting raw audio is no longer retained")
	case errors.Is(err, meetingworkspace.ErrIdempotencyConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was reused with different input")
	case errors.Is(err, meetingworkspace.ErrConfirmationRequired):
		a.writeError(c, http.StatusBadRequest, "CONFIRMATION_REQUIRED", "Explicit confirm_replace_transcript confirmation is required")
	case errors.Is(err, meetingworkspace.ErrAirgapBlocked):
		a.writeError(c, http.StatusForbidden, "AIRGAP_BLOCKED", "Cloud model or cloud speech is blocked in Air-Gap offline mode")
	case errors.Is(err, meetingworkspace.ErrSTTUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "STT_PROVIDER_UNAVAILABLE", "Speech-to-text provider is currently unavailable")
	case errors.Is(err, meetingworkspace.ErrBuiltinTemplateImmutable):
		a.writeError(c, http.StatusForbidden, "BUILTIN_TEMPLATE_IMMUTABLE", "Built-in summary templates cannot be modified or deleted")
	case errors.Is(err, meetingworkspace.ErrInvalidTemplateVariable):
		a.writeError(c, http.StatusBadRequest, "INVALID_TEMPLATE_VARIABLE", err.Error())
	case errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit):
		a.writeError(c, http.StatusBadRequest, "INVALID_TRANSCRIPT_EDIT", err.Error())
	case errors.Is(err, meetingworkspace.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before sharing messages")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func meetingMemoModel(memo meetingworkspace.Memo) httpapi.MeetingMemo {
	return httpapi.MeetingMemo{
		CaptureSessionId: memo.CaptureSessionID,
		MemoMarkdown:     memo.MemoMarkdown,
		Version:          memo.Version,
		UpdatedAt:        memo.UpdatedAt,
	}
}

func meetingSelfSpeakerProfileModel(profile *meetingworkspace.SelfSpeakerProfile) *httpapi.MeetingSelfSpeakerProfile {
	if profile == nil {
		return nil
	}
	out := &httpapi.MeetingSelfSpeakerProfile{}
	if profile.DisplayName != "" {
		v := profile.DisplayName
		out.DisplayName = &v
	}
	if profile.DefaultSpeakerID != "" {
		v := profile.DefaultSpeakerID
		out.DefaultSpeakerId = &v
	}
	if profile.WikiContactID != "" {
		v := profile.WikiContactID
		out.WikiContactId = &v
	}
	return out
}

func meetingSpeakerBindingModel(b meetingworkspace.SpeakerBinding) httpapi.MeetingSpeakerBinding {
	out := httpapi.MeetingSpeakerBinding{
		SpeakerId:     b.SpeakerID,
		FallbackLabel: b.FallbackLabel,
		DisplayName:   b.DisplayName,
		IsSelf:        b.IsSelf,
		SegmentCount:  b.SegmentCount,
		UpdatedAt:     b.UpdatedAt,
	}
	if b.WikiContactID != "" {
		v := b.WikiContactID
		out.WikiContactId = &v
	}
	if b.ContactDocumentID != "" {
		v := b.ContactDocumentID
		out.ContactDocumentId = &v
	}
	return out
}

func meetingTranscriptWorkspaceModel(ws meetingworkspace.TranscriptWorkspace) httpapi.MeetingTranscriptWorkspace {
	segments := make([]httpapi.MeetingTranscriptSegment, 0, len(ws.Segments))
	for _, seg := range ws.Segments {
		item := httpapi.MeetingTranscriptSegment{
			Id:               seg.ID,
			SourceSegmentIds: nonNilStringSlice(seg.SourceSegmentIDs),
			StartOffsetMs:    seg.StartOffsetMS,
			EndOffsetMs:      seg.EndOffsetMS,
			Text:             seg.Text,
			Edited:           seg.Edited,
			SpeakerIsSelf:    seg.SpeakerIsSelf,
		}
		if seg.SpeakerID != "" {
			v := seg.SpeakerID
			item.SpeakerId = &v
		}
		if seg.SpeakerName != "" {
			v := seg.SpeakerName
			item.SpeakerName = &v
		}
		if seg.WikiContactID != "" {
			v := seg.WikiContactID
			item.WikiContactId = &v
		}
		if seg.ContactDocumentID != "" {
			v := seg.ContactDocumentID
			item.ContactDocumentId = &v
		}
		if seg.SplitFromID != "" {
			v := seg.SplitFromID
			item.SplitFromId = &v
		}
		if len(seg.MergedFromIDs) > 0 {
			cp := append([]string(nil), seg.MergedFromIDs...)
			item.MergedFromIds = &cp
		}
		capSegIdx := seg.CaptureSegmentIndex
		item.CaptureSegmentIndex = &capSegIdx
		segments = append(segments, item)
	}
	originals := make([]httpapi.MeetingOriginalTranscriptSegment, 0, len(ws.OriginalSegments))
	for _, seg := range ws.OriginalSegments {
		item := httpapi.MeetingOriginalTranscriptSegment{
			Id:            seg.ID,
			StartOffsetMs: seg.StartOffsetMS,
			EndOffsetMs:   seg.EndOffsetMS,
			Text:          seg.Text,
		}
		if seg.SpeakerID != "" {
			v := seg.SpeakerID
			item.SpeakerId = &v
		}
		originals = append(originals, item)
	}
	speakers := make([]httpapi.MeetingSpeakerBinding, 0, len(ws.Speakers))
	for _, spk := range ws.Speakers {
		speakers = append(speakers, meetingSpeakerBindingModel(spk))
	}
	var captureSegmentsPtr *[]httpapi.MeetingCaptureSegment
	if len(ws.CaptureSegments) > 0 {
		capSegs := make([]httpapi.MeetingCaptureSegment, 0, len(ws.CaptureSegments))
		for _, cs := range ws.CaptureSegments {
			capSegs = append(capSegs, meetingCaptureSegmentModel(cs))
		}
		captureSegmentsPtr = &capSegs
	}
	return httpapi.MeetingTranscriptWorkspace{
		CaptureSessionId:   ws.CaptureSessionID,
		RevisionVersion:    ws.RevisionVersion,
		UpdatedAt:          ws.UpdatedAt,
		BaseOffsetMs:       ws.BaseOffsetMS,
		HasEdits:           ws.HasEdits,
		Segments:           segments,
		OriginalSegments:   originals,
		CaptureSegments:    captureSegmentsPtr,
		Speakers:           speakers,
		SelfSpeakerProfile: meetingSelfSpeakerProfileModel(ws.SelfSpeakerProfile),
		RenderedMarkdown:   ws.RenderedMarkdown,
		OriginalMarkdown:   ws.OriginalMarkdown,
	}
}

func meetingWorkspacePreferencesModel(prefs meetingworkspace.WorkspacePreferences) httpapi.MeetingWorkspacePreferences {
	vars := prefs.AutoFormatVariables
	if vars == nil {
		vars = []string{}
	}
	autoPrepare := prefs.AutoPrepareMeetingBriefs
	return httpapi.MeetingWorkspacePreferences{
		AutoSummarizeMeetings:    prefs.AutoSummarizeMeetings,
		AutoPrepareMeetingBriefs: &autoPrepare,
		DefaultTemplateId:        prefs.DefaultTemplateID,
		DefaultLengthMode:        httpapi.MeetingSummaryLengthMode(prefs.DefaultLengthMode),
		AutoFormatPreference: httpapi.MeetingAutoFormatPreference{
			Instructions: prefs.AutoFormatInstructions,
			Variables:    vars,
		},
		SelfSpeakerProfile:       meetingSelfSpeakerProfileModel(prefs.SelfSpeakerProfile),
		AllowedTemplateVariables: append([]string(nil), meetingworkspace.AllowedTemplateVariables...),
		UpdatedAt:                prefs.UpdatedAt,
	}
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

func meetingCaptureSegmentModel(cs meetingworkspace.CaptureSegmentSummary) httpapi.MeetingCaptureSegment {
	out := httpapi.MeetingCaptureSegment{
		SegmentId:         cs.SegmentID,
		SegmentIndex:      cs.SegmentIndex,
		Status:            httpapi.MeetingCaptureSegmentStatus(cs.Status),
		TimelineOffsetMs:  cs.TimelineOffsetMS,
		DurationMs:        cs.DurationMS,
		AudioRetained:     cs.AudioRetained,
		AudioDeletedAt:    cs.AudioDeletedAt,
		StartedAt:         cs.StartedAt,
		EndedAt:           cs.EndedAt,
		TranscriptEntries: cs.TranscriptEntries,
	}
	if cs.AudioObjectKey != "" {
		v := cs.AudioObjectKey
		out.AudioObjectKey = &v
	}
	if cs.AudioDocumentID != "" {
		v := cs.AudioDocumentID
		out.AudioDocumentId = &v
	}
	if cs.AudioVersionID != "" {
		v := cs.AudioVersionID
		out.AudioDocumentVersionId = &v
	}
	if cs.AudioFilename != "" {
		v := cs.AudioFilename
		out.AudioFilename = &v
	}
	return out
}

func resumeMeetingCaptureResultModel(res meetingworkspace.ResumeCaptureResult) httpapi.ResumeMeetingCaptureResult {
	capSegs := make([]httpapi.MeetingCaptureSegment, 0, len(res.CaptureSegments))
	for _, cs := range res.CaptureSegments {
		capSegs = append(capSegs, meetingCaptureSegmentModel(cs))
	}
	return httpapi.ResumeMeetingCaptureResult{
		MeetingId:                 res.MeetingID,
		Segment:                   meetingCaptureSegmentModel(res.Segment),
		TotalSegmentCount:         res.TotalSegmentCount,
		MergedTranscriptSegments:  res.MergedTranscriptSegments,
		MeetingTimelineDurationMs: res.MeetingTimelineDurationMS,
		SummaryRefreshTriggered:   res.SummaryRefreshTriggered,
		CaptureSegments:           capSegs,
	}
}

func meetingPreBriefResultModel(brief meetingworkspace.PreMeetingBriefResult) httpapi.MeetingPreBriefResult {
	sections := make([]httpapi.MeetingPreBriefSection, 0, len(brief.Sections))
	for _, sec := range brief.Sections {
		sections = append(sections, httpapi.MeetingPreBriefSection{
			Heading: sec.Heading,
			Bullets: nonNilStringSlice(sec.Bullets),
		})
	}
	actions := make([]httpapi.MeetingPreBriefActionItem, 0, len(brief.OpenActionItems))
	for _, act := range brief.OpenActionItems {
		item := httpapi.MeetingPreBriefActionItem{
			Source:  act.Source,
			Content: act.Content,
		}
		if act.ID != "" {
			v := act.ID
			item.Id = &v
		}
		if act.SourceMeetingID != "" {
			v := act.SourceMeetingID
			item.SourceMeetingId = &v
		}
		if act.DueText != "" {
			v := act.DueText
			item.DueText = &v
		}
		actions = append(actions, item)
	}
	attendees := make([]httpapi.MeetingPreBriefAttendeeContext, 0, len(brief.AttendeeContext))
	for _, att := range brief.AttendeeContext {
		attendees = append(attendees, httpapi.MeetingPreBriefAttendeeContext{
			DisplayName: att.DisplayName,
			PageKey:     att.PageKey,
			DocumentId:  att.DocumentID,
			Excerpt:     att.Excerpt,
		})
	}
	resp := httpapi.MeetingPreBriefResult{
		Id:               brief.ID,
		CalendarSeriesId: brief.CalendarSeriesID,
		ScheduledFor:     brief.ScheduledFor,
		Headline:         brief.Headline,
		BriefMarkdown:    brief.BriefMarkdown,
		Sections:         sections,
		SuggestedAgenda:  nonNilStringSlice(brief.SuggestedAgenda),
		OpenActionItems:  actions,
		AttendeeContext:  attendees,
		SourceMeetingIds: nonNilStringSlice(brief.SourceMeetingIDs),
		GenerationMode:   httpapi.MeetingPreBriefGenerationMode(brief.GenerationMode),
		TriggerKind:      httpapi.MeetingPreBriefTriggerKind(brief.TriggerKind),
		OfflineEnforced:  brief.OfflineEnforced,
		Skipped:          brief.Skipped,
		CreatedAt:        brief.CreatedAt,
	}
	if brief.TargetMeetingID != "" {
		v := brief.TargetMeetingID
		resp.TargetMeetingId = &v
	}
	if brief.ModelName != "" {
		v := brief.ModelName
		resp.ModelName = &v
	}
	if brief.SkipReason != "" {
		v := brief.SkipReason
		resp.SkipReason = &v
	}
	return resp
}

func nonNilStringSlice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func continuationAudioFromResumeReq(req httpapi.ResumeMeetingCaptureRequest) meetingworkspace.ContinuationAudioMetadata {
	var out meetingworkspace.ContinuationAudioMetadata
	if req.AudioObjectKey != nil {
		out.ObjectKey = *req.AudioObjectKey
	}
	if req.AudioDocumentId != nil {
		out.DocumentID = *req.AudioDocumentId
	}
	if req.AudioDocumentVersionId != nil {
		out.DocumentVersionID = *req.AudioDocumentVersionId
	}
	if req.AudioFilename != nil {
		out.Filename = *req.AudioFilename
	}
	if req.AudioMediaType != nil {
		out.MediaType = *req.AudioMediaType
	}
	if req.AudioSizeBytes != nil {
		out.SizeBytes = *req.AudioSizeBytes
	}
	if req.AudioSha256 != nil {
		out.SHA256 = *req.AudioSha256
	}
	if req.DurationMs != nil {
		out.DurationMS = *req.DurationMs
	}
	return out
}

func continuationAudioFromCompleteReq(req httpapi.CompleteResumedMeetingCaptureRequest) meetingworkspace.ContinuationAudioMetadata {
	var out meetingworkspace.ContinuationAudioMetadata
	if req.AudioObjectKey != nil {
		out.ObjectKey = *req.AudioObjectKey
	}
	if req.AudioDocumentId != nil {
		out.DocumentID = *req.AudioDocumentId
	}
	if req.AudioDocumentVersionId != nil {
		out.DocumentVersionID = *req.AudioDocumentVersionId
	}
	if req.AudioFilename != nil {
		out.Filename = *req.AudioFilename
	}
	if req.AudioMediaType != nil {
		out.MediaType = *req.AudioMediaType
	}
	if req.AudioSizeBytes != nil {
		out.SizeBytes = *req.AudioSizeBytes
	}
	if req.AudioSha256 != nil {
		out.SHA256 = *req.AudioSha256
	}
	if req.DurationMs != nil {
		out.DurationMS = *req.DurationMs
	}
	return out
}

func toDomainContinuationUtterances(items []httpapi.MeetingContinuationUtterance) []meetingworkspace.ContinuationTranscriptUtterance {
	out := make([]meetingworkspace.ContinuationTranscriptUtterance, 0, len(items))
	for _, item := range items {
		u := meetingworkspace.ContinuationTranscriptUtterance{
			StartOffsetMS: item.StartOffsetMs,
			EndOffsetMS:   item.EndOffsetMs,
			Text:          item.Text,
		}
		if item.SpeakerId != nil {
			u.SpeakerID = *item.SpeakerId
		}
		out = append(out, u)
	}
	return out
}

func meetingSummaryTemplateModel(tpl meetingworkspace.Template) httpapi.MeetingSummaryTemplate {
	sections := make([]httpapi.MeetingSummaryTemplateSection, 0, len(tpl.Sections))
	for _, s := range tpl.Sections {
		sec := httpapi.MeetingSummaryTemplateSection{
			Key:       s.Key,
			HeadingEn: s.HeadingEn,
		}
		if s.HeadingZhCN != "" {
			v := s.HeadingZhCN
			sec.HeadingZhCn = &v
		}
		if s.Guidance != "" {
			v := s.Guidance
			sec.Guidance = &v
		}
		sections = append(sections, sec)
	}
	vars := tpl.AllowedVariables
	if vars == nil {
		vars = []string{}
	}
	return httpapi.MeetingSummaryTemplate{
		Id:         tpl.ID,
		Slug:       tpl.Slug,
		IsBuiltin:  tpl.IsBuiltin,
		IsFavorite: tpl.IsFavorite,
		Name: httpapi.MeetingLocalizedText{
			En:   tpl.Name.En,
			ZhCn: tpl.Name.ZhCN,
		},
		Description: httpapi.MeetingLocalizedText{
			En:   tpl.Description.En,
			ZhCn: tpl.Description.ZhCN,
		},
		Sections:           sections,
		PromptInstructions: tpl.PromptInstructions,
		AllowedVariables:   vars,
		DefaultLengthMode:  httpapi.MeetingSummaryLengthMode(tpl.DefaultLengthMode),
	}
}

func toDomainTemplateSections(items []httpapi.MeetingSummaryTemplateSection) []meetingworkspace.TemplateSection {
	out := make([]meetingworkspace.TemplateSection, 0, len(items))
	for _, item := range items {
		sec := meetingworkspace.TemplateSection{
			Key:       item.Key,
			HeadingEn: item.HeadingEn,
		}
		if item.HeadingZhCn != nil {
			sec.HeadingZhCN = *item.HeadingZhCn
		}
		if item.Guidance != nil {
			sec.Guidance = *item.Guidance
		}
		out = append(out, sec)
	}
	return out
}
