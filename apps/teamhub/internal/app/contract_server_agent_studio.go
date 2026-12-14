package app

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentStudioService interface {
	Snapshot(context.Context, string, string, string) (httpapi.LiveStudioSnapshotResponse, error)
	Timelapse(context.Context, string, string, string, time.Time, time.Time, bool) (httpapi.LiveStudioTimelapseResponse, error)
}

func (a *App) studioService() agentStudioService {
	if a.agentStudio != nil {
		return a.agentStudio
	}
	if svc := a.optionalLiveStudioService(); svc != nil {
		return svc
	}
	return nil
}

// resolveAgentRedactFlag enforces redact=true by default and forbids redact=false
// in restricted contexts (read_only_sweep, alter_ego Task, or General Agent).
func (a *App) resolveAgentRedactFlag(
	c *gin.Context,
	auth agentauth.Authorization,
	requested *bool,
) (bool, bool) {
	redact := true
	if requested != nil {
		redact = *requested
	}
	if !redact && (auth.IsReadOnlySweep() || auth.ParticipantTaskID != "" || auth.AgentType != "anotherme") {
		a.writeAgentAPIError(
			c,
			http.StatusForbidden,
			teamhubagentapi.AgentApiErrorCodeOperationForbidden,
			"Unredacted output is forbidden in restricted Agent contexts; omit redact or set redact=true",
		)
		return false, false
	}
	return redact, true
}

func parseOptionalQueryBool(c *gin.Context, name string) (*bool, bool) {
	raw := strings.TrimSpace(c.Query(name))
	if raw == "" {
		return nil, true
	}
	parsed, err := strconv.ParseBool(raw)
	if err != nil {
		return nil, false
	}
	return &parsed, true
}

func (a *App) getAgentStudioSnapshot(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "studio_snapshot", "Live Studio")
	if !ok {
		return
	}
	reqRedact, validBool := parseOptionalQueryBool(c, "redact")
	if !validBool {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "redact query flag must be true or false")
		return
	}
	redact, allowed := a.resolveAgentRedactFlag(c, auth, reqRedact)
	if !allowed {
		return
	}
	svc := a.studioService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Live Studio service is unavailable")
		return
	}
	snap, err := svc.Snapshot(c.Request.Context(), auth.SponsorAccountID, auth.TenantID, auth.SponsorActorID)
	if err != nil {
		if a.logger != nil {
			a.logger.Error("load agent Live Studio snapshot", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Live Studio snapshot could not be loaded")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentStudioSnapshot(snap, redact))
}

func (a *App) getAgentStudioTimelapse(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "studio_timelapse", "Live Studio timelapse")
	if !ok {
		return
	}
	reqRedact, validBool := parseOptionalQueryBool(c, "redact")
	if !validBool {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "redact query flag must be true or false")
		return
	}
	redact, allowed := a.resolveAgentRedactFlag(c, auth, reqRedact)
	if !allowed {
		return
	}
	windowEnd := studioNow().UTC()
	if rawTo := strings.TrimSpace(c.Query("to")); rawTo != "" {
		parsed, err := time.Parse(time.RFC3339, rawTo)
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "to must be an RFC3339 timestamp")
			return
		}
		windowEnd = parsed.UTC()
	}
	windowStart := windowEnd.Add(-studio.DefaultTimelapseWindow)
	if rawFrom := strings.TrimSpace(c.Query("from")); rawFrom != "" {
		parsed, err := time.Parse(time.RFC3339, rawFrom)
		if err != nil {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "from must be an RFC3339 timestamp")
			return
		}
		windowStart = parsed.UTC()
	}
	if windowStart.After(windowEnd) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "from timestamp must not be later than to timestamp")
		return
	}
	if windowEnd.Sub(windowStart) > studio.MaxTimelapseWindow {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Live Studio timelapse window cannot exceed 72 hours")
		return
	}
	svc := a.studioService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Live Studio service is unavailable")
		return
	}
	tl, err := svc.Timelapse(c.Request.Context(), auth.SponsorAccountID, auth.TenantID, auth.SponsorActorID, windowStart, windowEnd, redact)
	if err != nil {
		if a.logger != nil {
			a.logger.Error("load agent Live Studio timelapse", "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Live Studio timelapse could not be loaded")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentStudioTimelapse(tl, windowStart, windowEnd, redact))
}

func projectAgentStudioSnapshot(src httpapi.LiveStudioSnapshotResponse, redact bool) teamhubagentapi.AgentStudioSnapshotResponse {
	lighting := teamhubagentapi.AgentStudioLightingDay
	if src.StudioLighting == httpapi.StudioLightingNightQuotaWait {
		lighting = teamhubagentapi.AgentStudioLightingNightQuotaWait
	}
	generatedAt := src.GeneratedAt.UTC()
	if generatedAt.IsZero() {
		generatedAt = studioNow().UTC()
	}
	agents := make([]teamhubagentapi.AgentStudioAgentEntry, 0, len(src.Agents))
	for _, item := range src.Agents {
		entry := teamhubagentapi.AgentStudioAgentEntry{
			ActorId:       item.ActorId,
			DisplayName:   item.DisplayName,
			AvatarKey:     item.AvatarKey,
			Role:          item.Role,
			State:         teamhubagentapi.AgentStudioAgentState(item.State),
			RoomId:        item.RoomId,
			WorkItemId:    item.WorkItemId,
			DecisionId:    item.DecisionId,
			ErrorStreak:   item.ErrorStreak,
			Compacting:    item.Compacting,
			QuotaResetAt:  item.QuotaResetAt,
			ContextWindow: item.ContextWindow,
			UpdatedAt:     item.UpdatedAt,
		}
		if item.ContextOccupancyPct != nil {
			val := float32(*item.ContextOccupancyPct)
			entry.ContextOccupancyPct = &val
		}
		if !redact && item.ActivityLabel != nil {
			cleaned := truncateRunesStr(StripHostPaths(*item.ActivityLabel), 240)
			if cleaned != "" {
				entry.ActivityLabel = &cleaned
			}
		}
		agents = append(agents, entry)
	}
	edges := make([]teamhubagentapi.AgentStudioHandoffEdge, 0, len(src.HandoffEdges))
	for _, edge := range src.HandoffEdges {
		projected := teamhubagentapi.AgentStudioHandoffEdge{
			FromActorId: edge.FromActorId,
			ToActorId:   edge.ToActorId,
			RoomId:      edge.RoomId,
			Kind:        teamhubagentapi.AgentStudioHandoffEdgeKind(edge.Kind),
			OccurredAt:  edge.OccurredAt,
		}
		if !redact && edge.Label != nil {
			cleaned := truncateRunesStr(StripHostPaths(*edge.Label), 240)
			if cleaned != "" {
				projected.Label = &cleaned
			}
		}
		edges = append(edges, projected)
	}
	return teamhubagentapi.AgentStudioSnapshotResponse{
		GeneratedAt:    generatedAt,
		StudioLighting: lighting,
		Redacted:       redact,
		QuotaResetAt:   src.QuotaResetAt,
		Agents:         agents,
		HandoffEdges:   edges,
	}
}

func projectAgentStudioTimelapse(
	src httpapi.LiveStudioTimelapseResponse,
	fallbackStart, fallbackEnd time.Time,
	redact bool,
) teamhubagentapi.AgentStudioTimelapseResponse {
	start := src.WindowStart.UTC()
	if start.IsZero() {
		start = fallbackStart
	}
	end := src.WindowEnd.UTC()
	if end.IsZero() {
		end = fallbackEnd
	}
	summary := teamhubagentapi.AgentStudioTimelapseSummary{
		ActiveDurationSec:  src.Summary.ActiveDurationSec,
		CompletedWorkItems: src.Summary.CompletedWorkItems,
		MergedPrs:          src.Summary.MergedPrs,
		LookAroundSweeps:   src.Summary.LookAroundSweeps,
		QuotaWaits:         src.Summary.QuotaWaits,
		TokensProcessed:    src.Summary.TokensProcessed,
	}
	if src.Summary.LocalSavingsUsd != nil && *src.Summary.LocalSavingsUsd > 0 {
		val := *src.Summary.LocalSavingsUsd
		summary.LocalSavingsUsd = &val
	}
	events := make([]teamhubagentapi.AgentStudioTimelapseEvent, 0, len(src.Events))
	for _, ev := range src.Events {
		label := ev.RedactedLabel
		if !redact && strings.TrimSpace(ev.Label) != "" {
			label = truncateRunesStr(StripHostPaths(ev.Label), 240)
		}
		events = append(events, teamhubagentapi.AgentStudioTimelapseEvent{
			Id:            ev.Id,
			OccurredAt:    ev.OccurredAt.UTC(),
			ActorId:       ev.ActorId,
			DisplayName:   ev.DisplayName,
			AvatarKey:     ev.AvatarKey,
			EventKind:     teamhubagentapi.AgentStudioTimelapseEventKind(ev.EventKind),
			Label:         label,
			RedactedLabel: ev.RedactedLabel,
			TargetActorId: ev.TargetActorId,
		})
	}
	return teamhubagentapi.AgentStudioTimelapseResponse{
		WindowStart: start,
		WindowEnd:   end,
		Redacted:    redact,
		Summary:     summary,
		Events:      events,
	}
}
