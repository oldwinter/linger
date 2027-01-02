package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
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

func (a *App) fetchEffectiveMeetingTranscript(c *gin.Context) {
	if a.meetingWorkspace == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Meeting workspace service is unavailable")
		return
	}
	tenantID := c.Param("tenantId")
	captureSessionID := c.Param("captureSessionId")
	params := contractParams[teamhubinternal.FetchEffectiveMeetingTranscriptParams](c)
	ownerActorID := strings.TrimSpace(params.OwnerActorId)
	if ownerActorID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "owner_actor_id is required")
		return
	}
	ws, err := a.meetingWorkspace.GetTranscript(c.Request.Context(), tenantID, ownerActorID, captureSessionID)
	if a.writeMeetingWorkspaceError(c, "fetch effective meeting transcript", err) {
		return
	}
	payload := []byte(ws.RenderedMarkdown)
	digest := sha256.Sum256(payload)
	hexDigest := hex.EncodeToString(digest[:])
	sendAsStored(c)
	c.Header("ETag", `"`+hexDigest+`"`)
	c.Header("X-Content-SHA256", hexDigest)
	c.Header("Content-Type", "text/markdown; charset=utf-8")
	c.Header("Content-Disposition", `attachment; filename="effective-transcript.md"`)
	c.Header("Content-Length", fmt.Sprintf("%d", len(payload)))
	c.Data(http.StatusOK, "text/markdown; charset=utf-8", payload)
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
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, len(in))
	copy(out, in)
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
