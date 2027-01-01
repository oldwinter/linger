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
