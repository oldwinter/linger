package app

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const meetingSummaryConfirmTimeout = 5 * time.Second

func (a *App) getPersonalWikiPreview(c *gin.Context) {
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "get Personal Wiki", err) {
		return
	}
	params := contractParams[httpapi.GetPersonalWikiPreviewParams](c)
	pages, err := a.documents.PersonalWikiPreview(c.Request.Context(), wiki, params.RefreshId)
	if a.writePersonalWikiError(c, "get Wiki preview", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, pages)
}

func (a *App) getPersonalWiki(c *gin.Context) {
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "get Personal Wiki", err) {
		return
	}
	c.JSON(http.StatusOK, personalWikiModel(wiki))
}

// refreshPersonalWiki admits the signed-in Human's own refresh of their Wiki.
// A request while a refresh runs reports it instead of admitting another one;
// the current date scopes the intent, so unchanged sources read as latest.
func (a *App) refreshPersonalWiki(c *gin.Context) {
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize Personal Wiki refresh", err) {
		return
	}
	var request httpapi.PersonalWikiRefreshRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10), &request,
		"request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki refresh request is invalid")
		return
	}
	date := time.Now().UTC().Format(time.DateOnly)
	if request.Date != nil {
		date = request.Date.String()
	}
	input := document.RequestMemoryWikiRefreshInput{
		TenantID: wiki.TenantID, OwnerActorID: wiki.OwnerActorID, Date: date,
	}
	if request.PageKeys != nil {
		input.TargetPageKeys = *request.PageKeys
	}
	if request.DocumentIds != nil {
		input.TargetDocumentIDs = *request.DocumentIds
	}
	if wiki.State == "refreshing" && len(input.TargetPageKeys) == 0 && len(input.TargetDocumentIDs) == 0 {
		resp := httpapi.PersonalWikiRefresh{
			Outcome: httpapi.PersonalWikiRefreshOutcomeInProgress,
		}
		if wiki.LatestRefreshID != "" {
			id := wiki.LatestRefreshID
			resp.RefreshId = &id
		}
		c.JSON(http.StatusAccepted, resp)
		return
	}
	result, err := a.documents.RequestMemoryWikiRefresh(c.Request.Context(), input)
	if a.writePersonalWikiRefreshError(c, "request Personal Wiki refresh", err) {
		return
	}
	outcome := httpapi.PersonalWikiRefreshOutcome(result.Refresh.Status)
	status := http.StatusAccepted
	if outcome == httpapi.PersonalWikiRefreshOutcomeAlreadyLatest ||
		outcome == httpapi.PersonalWikiRefreshOutcomeNoSources {
		status = http.StatusOK
	}
	resp := httpapi.PersonalWikiRefresh{Outcome: outcome}
	if result.Refresh.ID != "" {
		id := result.Refresh.ID
		resp.RefreshId = &id
	}
	c.JSON(status, resp)
}

const personalWikiGraphCSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"

func (a *App) getPersonalKnowledgeGraphVisualization(c *gin.Context) {
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize Personal Knowledge Graph", err) {
		return
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "GRAPH_UNAVAILABLE", "Personal Knowledge Graph is unavailable")
		return
	}
	html, err := a.memory.GetPersonalKnowledgeGraphVisualization(
		c.Request.Context(),
		wiki.TenantID,
		wiki.OwnerActorID,
	)
	if errors.Is(err, memoryclient.ErrVisualizationNotFound) {
		a.writeError(c, http.StatusNotFound, "GRAPH_NOT_FOUND", "Personal Knowledge Graph has not been generated yet")
		return
	}
	if err != nil {
		requestID, _ := c.Get("request_id")
		a.logger.Error("get Personal Knowledge Graph visualization", "request_id", requestID, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "GRAPH_UNAVAILABLE", "Personal Knowledge Graph is unavailable")
		return
	}
	c.Header("Content-Security-Policy", personalWikiGraphCSP)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Data(http.StatusOK, "text/html; charset=utf-8", html)
}

func (a *App) listPersonalMemoryEntries(c *gin.Context) {
	params := contractParams[httpapi.ListPersonalMemoryEntriesParams](c)
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize Personal Memory", err) {
		return
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "MEMORY_UNAVAILABLE", "Personal Memory is unavailable")
		return
	}
	var kind, cursor *string
	if params.Kind != nil {
		value := string(*params.Kind)
		kind = &value
	}
	if params.Cursor != nil {
		value := *params.Cursor
		cursor = &value
	}
	var limit *int
	if params.Limit != nil {
		value := *params.Limit
		limit = &value
	}
	page, err := a.memory.ListPersonalMemoryEntries(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, kind, cursor, limit)
	if errors.Is(err, memoryclient.ErrMemoryEntryNotFound) {
		a.writeError(c, http.StatusNotFound, "MEMORY_NOT_FOUND", "Personal Memory was not found")
		return
	}
	if err != nil {
		a.internalError(c, "list Personal Memory entries", err)
		return
	}
	c.JSON(http.StatusOK, personalMemoryEntryPageModel(page))
}

// hideMeeting removes a meeting from the caller's own Meetings only. The
// Capture, its Documents and what Memory already took in are kept.
func (a *App) hideMeeting(c *gin.Context) {
	captureSessionID := c.Param("captureSessionId")
	if captureSessionID == "" || !utf8.ValidString(captureSessionID) || strings.ContainsRune(captureSessionID, 0) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting capture session ID is invalid")
		return
	}
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize meeting hide", err) {
		return
	}
	found, err := a.voice.HideMeeting(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, captureSessionID)
	if err != nil {
		a.internalError(c, "hide meeting", err)
		return
	}
	if !found {
		a.writeError(c, http.StatusNotFound, "MEETING_NOT_FOUND", "Meeting was not found")
		return
	}
	c.Status(http.StatusNoContent)
}

// regenerateMeetingSummary asks Memory to queue a fresh summary generation for
// one meeting belonging to the authenticated Human, optionally specifying a
// summary template, length_mode, calendar_series_id, or force flag.
func (a *App) regenerateMeetingSummary(c *gin.Context) {
	captureSessionID := c.Param("captureSessionId")
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize meeting summary regeneration", err) {
		return
	}
	if !agentMeetingCaptureIDPattern.MatchString(captureSessionID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting capture ID is invalid")
		return
	}
	var optsReq httpapi.MeetingSummaryRegenerateOptionsRequest
	if c.Request.Body != nil {
		if decodeErr := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10), &optsReq, "invalid regenerate meeting summary request"); decodeErr != nil && !errors.Is(decodeErr, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting summary regenerate request is invalid")
			return
		}
	}
	var (
		templateID       string
		lengthMode       string
		calendarSeriesID string
		force            bool
		memoFused        *bool
		prepared         meetingworkspace.PreparedWebSummaryRegenerate
		hasPrepared      bool
	)
	if optsReq.TemplateId != nil {
		templateID = strings.TrimSpace(*optsReq.TemplateId)
	}
	if optsReq.LengthMode != nil {
		lengthMode = strings.TrimSpace(string(*optsReq.LengthMode))
	}
	if optsReq.CalendarSeriesId != nil {
		calendarSeriesID = strings.TrimSpace(*optsReq.CalendarSeriesId)
	}
	if optsReq.Force != nil {
		force = *optsReq.Force
	}
	// Validate eligibility, ownership, finalized state, and effective Web
	// template/length strictly read-only BEFORE calling Memory (zero writes).
	if a.meetingWorkspace != nil {
		var prepErr error
		prepared, prepErr = a.meetingWorkspace.PrepareWebSummaryRegenerateOptions(
			c.Request.Context(),
			wiki.TenantID,
			wiki.OwnerActorID,
			captureSessionID,
			templateID,
			lengthMode,
			calendarSeriesID,
		)
		if a.writeMeetingWorkspaceError(c, "validate meeting summary generation", prepErr) {
			return
		}
		hasPrepared = true
		templateID = prepared.TemplateID
		lengthMode = string(prepared.LengthMode)
		fused := prepared.MemoFused
		memoFused = &fused
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "MEMORY_UNAVAILABLE", "Personal Memory is unavailable")
		return
	}
	memoryOpts := memoryclient.MeetingSummaryRegenerateOptions{
		OptionsExplicit: hasPrepared || templateID != "" || lengthMode != "",
		TemplateID:      templateID,
		LengthMode:      lengthMode,
		Force:           force,
	}
	if hasPrepared && !prepared.Template.IsBuiltin {
		memoryOpts.TemplateNameEn = prepared.Template.Name.En
		memoryOpts.TemplatePromptInstructions = prepared.Template.PromptInstructions
		memoryOpts.TemplateAllowedVariables = prepared.Template.AllowedVariables
		if len(prepared.Template.Sections) > 0 {
			sections := make([]memoryclient.MeetingSummaryTemplateSection, 0, len(prepared.Template.Sections))
			for _, sec := range prepared.Template.Sections {
				item := memoryclient.MeetingSummaryTemplateSection{
					Key:       sec.Key,
					HeadingEn: sec.HeadingEn,
				}
				if sec.HeadingZhCN != "" {
					zh := sec.HeadingZhCN
					item.HeadingZhCn = &zh
				}
				if sec.Guidance != "" {
					g := sec.Guidance
					item.Guidance = &g
				}
				sections = append(sections, item)
			}
			memoryOpts.TemplateSections = sections
		}
	}
	result, err := a.memory.RegenerateMeetingSummaryWithOptions(
		c.Request.Context(),
		wiki.TenantID,
		wiki.OwnerActorID,
		captureSessionID,
		memoryOpts,
	)
	if err != nil {
		switch {
		case errors.Is(err, memoryclient.ErrInvalidMeetingRequest):
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Meeting capture ID is invalid")
		case errors.Is(err, memoryclient.ErrMemoryEntryNotFound):
			a.writeError(c, http.StatusNotFound, "MEETING_NOT_FOUND", "Meeting was not found")
		case errors.Is(err, memoryclient.ErrMeetingRegenerationUnavailable):
			a.writeError(c, http.StatusConflict, "MEETING_SUMMARY_REGENERATION_UNAVAILABLE", "Meeting summary cannot be regenerated for this recording")
		default:
			requestID, _ := c.Get("request_id")
			if a.logger != nil {
				a.logger.Error("regenerate meeting summary", "request_id", requestID, "error", err)
			}
			a.writeError(c, http.StatusServiceUnavailable, "MEMORY_UNAVAILABLE", "Personal Memory is unavailable")
		}
		return
	}
	if result.SummaryStatus != nodeservicesinternal.MeetingSummaryStatusPending {
		c.JSON(http.StatusOK, httpapi.MeetingSummaryRegenerateResult{
			CaptureId:     result.CaptureId,
			SummaryStatus: httpapi.MeetingSummaryStatus(result.SummaryStatus),
		})
		return
	}
	if a.meetingWorkspace != nil && hasPrepared {
		confirmCtx, cancel := context.WithTimeout(context.WithoutCancel(c.Request.Context()), meetingSummaryConfirmTimeout)
		defer cancel()
		if _, confirmErr := a.meetingWorkspace.ConfirmWebSummaryConfig(
			confirmCtx,
			wiki.TenantID,
			wiki.OwnerActorID,
			captureSessionID,
			prepared,
			result.AcceptedAt,
		); confirmErr != nil {
			a.internalError(c, "confirm meeting summary config", confirmErr)
			return
		}
	}
	if a.voice != nil && a.voiceQuickNotes != nil && force {
		if qnErr := a.voice.TriggerManualQuickNotes(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, captureSessionID); qnErr != nil && a.logger != nil {
			a.logger.Warn("trigger manual quick notes", "capture_session_id", captureSessionID, "error", qnErr)
		}
	}
	resp := httpapi.MeetingSummaryRegenerateResult{
		CaptureId:     result.CaptureId,
		SummaryStatus: httpapi.MeetingSummaryStatus(result.SummaryStatus),
		MemoFused:     memoFused,
	}
	if templateID != "" {
		v := templateID
		resp.TemplateId = &v
	}
	if lengthMode != "" {
		v := httpapi.MeetingSummaryLengthMode(lengthMode)
		resp.LengthMode = &v
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) getPersonalMemoryEntry(c *gin.Context) {
	wiki, err := a.currentPersonalWiki(c)
	if a.writePersonalWikiError(c, "authorize Personal Memory", err) {
		return
	}
	if a.memory == nil {
		a.writeError(c, http.StatusServiceUnavailable, "MEMORY_UNAVAILABLE", "Personal Memory is unavailable")
		return
	}
	entry, err := a.memory.GetPersonalMemoryEntry(c.Request.Context(), wiki.TenantID, wiki.OwnerActorID, c.Param("entryId"))
	if errors.Is(err, memoryclient.ErrMemoryEntryNotFound) {
		a.writeError(c, http.StatusNotFound, "MEMORY_NOT_FOUND", "Personal Memory entry was not found")
		return
	}
	if err != nil {
		a.internalError(c, "get Personal Memory entry", err)
		return
	}
	c.JSON(http.StatusOK, personalMemoryEntryModel(entry))
}

func personalMemoryEntryPageModel(page memoryclient.MemoryEntryPage) httpapi.MemoryEntryPage {
	model := httpapi.MemoryEntryPage{Items: make([]httpapi.MemoryEntry, 0, len(page.Items))}
	for _, entry := range page.Items {
		model.Items = append(model.Items, personalMemoryEntryModel(entry))
	}
	if page.NextCursor != nil {
		value := *page.NextCursor
		model.NextCursor = &value
	}
	return model
}

func personalMemoryEntryModel(entry memoryclient.MemoryEntry) httpapi.MemoryEntry {
	model := httpapi.MemoryEntry{
		Content: entry.Content,
		Date:    entry.Date,
		Id:      entry.Id,
		Kind:    httpapi.MemoryEntryKind(entry.Kind),

		Path:      entry.Path,
		Summary:   entry.Summary,
		Title:     entry.Title,
		UpdatedAt: entry.UpdatedAt,
	}
	if entry.Meeting != nil {
		var summaryStatus *httpapi.MeetingSummaryStatus
		if entry.Meeting.SummaryStatus != nil {
			status := httpapi.MeetingSummaryStatus(*entry.Meeting.SummaryStatus)
			summaryStatus = &status
		}
		model.Meeting = &httpapi.MeetingFiles{
			CaptureId:            entry.Meeting.CaptureId,
			StartedAt:            entry.Meeting.StartedAt,
			RecordingDocumentId:  entry.Meeting.RecordingDocumentId,
			RecordingVersionId:   entry.Meeting.RecordingVersionId,
			RecordingFilename:    entry.Meeting.RecordingFilename,
			TranscriptDocumentId: entry.Meeting.TranscriptDocumentId,
			TranscriptVersionId:  entry.Meeting.TranscriptVersionId,
			SummaryReady:         entry.Meeting.SummaryReady,
			SummaryStatus:        summaryStatus,
			CanRegenerate:        entry.Meeting.CanRegenerate,
			SummaryPath:          entry.Meeting.SummaryPath,
			Title:                entry.Meeting.Title,
		}
	}
	return model
}

// currentPersonalWiki reads the signed-in Human's Wiki in the path's Tenant;
// Memory routes read it to authorize the Human and name the owner.
func (a *App) currentPersonalWiki(c *gin.Context) (document.PersonalWiki, error) {
	return a.documents.GetPersonalWiki(c.Request.Context(), currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"))
}

func personalWikiModel(wiki document.PersonalWiki) httpapi.PersonalWiki {
	model := httpapi.PersonalWiki{
		TenantId: wiki.TenantID, OwnerActorId: wiki.OwnerActorID,
		PublishedGeneration: wiki.PublishedGeneration, State: httpapi.PersonalWikiState(wiki.State),
	}
	if wiki.ID != "" {
		model.Id, model.CreatedAt, model.UpdatedAt = &wiki.ID, &wiki.CreatedAt, &wiki.UpdatedAt
	}
	if wiki.PreviewRevision > 0 {
		model.PreviewRevision = &wiki.PreviewRevision
	}
	if wiki.LatestRefreshID != "" {
		model.LatestRefreshId = &wiki.LatestRefreshID
	}
	if wiki.FailureReason != "" {
		reason := httpapi.PersonalWikiFailureReason(wiki.FailureReason)
		model.FailureReason = &reason
	}
	if wiki.CurrentRevisionID != "" {
		model.CurrentRevisionId = &wiki.CurrentRevisionID
	}
	if wiki.Diagnostics != nil {
		model.Diagnostics = personalWikiDiagnosticsModel(wiki.Diagnostics)
	}
	return model
}

func personalWikiDiagnosticsModel(diag *document.WikiRefreshDiagnostics) *httpapi.PersonalWikiDiagnostics {
	deferredSamples := make([]httpapi.PersonalWikiDeferredSourceSample, 0, len(diag.Sources.DeferredSamples))
	for _, sample := range diag.Sources.DeferredSamples {
		deferredSamples = append(deferredSamples, httpapi.PersonalWikiDeferredSourceSample{
			SourceId:   sample.SourceID,
			SourceKind: httpapi.PersonalWikiDeferredSourceSampleSourceKind(sample.SourceKind),
			Title:      sample.Title,
			Status:     httpapi.PersonalWikiDeferredSourceSampleStatus(sample.Status),
			Tries:      sample.Tries,
		})
	}
	excludedSamples := make([]httpapi.PersonalWikiExcludedSourceSample, 0, len(diag.Sources.ExcludedSamples))
	for _, sample := range diag.Sources.ExcludedSamples {
		item := httpapi.PersonalWikiExcludedSourceSample{
			DocumentId: sample.DocumentID,
			Title:      sample.Title,
			Source:     sample.Source,
			Reason:     httpapi.PersonalWikiSourceRejectionReason(sample.Reason),
		}
		if sample.DecidedAt != nil {
			decidedAt := *sample.DecidedAt
			item.DecidedAt = &decidedAt
		}
		excludedSamples = append(excludedSamples, item)
	}
	out := &httpapi.PersonalWikiDiagnostics{
		Sources: httpapi.PersonalWikiSourceDiagnostics{
			UsableCount:     diag.Sources.UsableCount,
			PublishedCount:  diag.Sources.PublishedCount,
			PendingCount:    diag.Sources.PendingCount,
			DeferredCount:   diag.Sources.DeferredCount,
			ExcludedCount:   diag.Sources.ExcludedCount,
			DeferredSamples: deferredSamples,
			ExcludedSamples: excludedSamples,
		},
		Collections: httpapi.PersonalWikiCollectionCounts{
			Projects: diag.Collections.Projects,
			Topics:   diag.Collections.Topics,
			Contacts: diag.Collections.Contacts,
			Clients:  diag.Collections.Clients,
			Sessions: diag.Collections.Sessions,
			Adrs:     &diag.Collections.Adrs,
			Runbooks: &diag.Collections.Runbooks,
			Ideas:    &diag.Collections.Ideas,
			Total:    diag.Collections.Total,
		},
	}
	if diag.LastSucceededAt != nil {
		ts := *diag.LastSucceededAt
		out.LastSucceededAt = &ts
	}
	if diag.LastFailedAt != nil {
		ts := *diag.LastFailedAt
		out.LastFailedAt = &ts
	}
	if diag.LatestRefresh != nil {
		latest := &httpapi.PersonalWikiDiagnosticsLatestRefresh{
			Id:                diag.LatestRefresh.ID,
			Status:            httpapi.PersonalWikiRefreshStatus(diag.LatestRefresh.Status),
			CreatedAt:         diag.LatestRefresh.CreatedAt,
			UpdatedAt:         diag.LatestRefresh.UpdatedAt,
			SourcesDeferred:   diag.LatestRefresh.SourcesDeferred,
			FollowupRequested: diag.LatestRefresh.FollowupRequested,
		}
		if diag.LatestRefresh.Outcome != "" {
			outcome := httpapi.PersonalWikiRefreshOutcomeKind(diag.LatestRefresh.Outcome)
			latest.Outcome = &outcome
		}
		if diag.LatestRefresh.ErrorCode != "" {
			code := httpapi.PersonalWikiDispatchFailureReason(diag.LatestRefresh.ErrorCode)
			latest.ErrorCode = &code
		}
		if diag.LatestRefresh.CaptureID != "" {
			captureID := diag.LatestRefresh.CaptureID
			latest.CaptureId = &captureID
		}
		out.LatestRefresh = latest
	}
	return out
}

func (a *App) writePersonalWikiRefreshError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var oversizedRefresh *document.WikiRefreshTooLargeError
	switch {
	case errors.As(err, &oversizedRefresh):
		a.writeError(c, http.StatusBadRequest, "WIKI_REFRESH_TOO_LARGE", oversizedRefresh.Error())
	case errors.Is(err, document.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki refresh request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Personal Wiki refresh is unavailable for this account")
	case errors.Is(err, document.ErrVersionConflict), errors.Is(err, document.ErrIdempotencyConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "Wiki refresh conflicts with current state")
	case errors.Is(err, document.ErrObjectStoreUnavailable), errors.Is(err, document.ErrRuntimeUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Wiki refresh is unavailable")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func (a *App) writePersonalWikiError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, document.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Personal Wiki request is invalid")
	case errors.Is(err, document.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Personal Wiki resource was not found")
	default:
		a.internalError(c, action, err)
	}
	return true
}
