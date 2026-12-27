package app

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentBriefDefaultWindowHours   = 24
	agentBriefMinWindowHours       = 1
	agentBriefMaxWindowHours       = 168
	agentBriefDefaultLimit         = 10
	agentBriefMinLimit             = 1
	agentBriefMaxLimit             = 25
	agentCatchupDefaultSinceHours  = 24
	agentCatchupMinSinceHours      = 1
	agentCatchupMaxSinceHours      = 168
	agentCatchupDefaultLimit       = 30
	agentCatchupMinLimit           = 1
	agentCatchupMaxLimit           = 100
	agentCatchupSubSectionMaxItems = 25
	agentCatchupFutureSkewGrace    = 5 * time.Second
	agentCatchupWindowSkewGrace    = time.Minute
)

type agentCompositeViewReader interface {
	ListAgentBriefActiveWorkItems(ctx context.Context, scope collaboration.AgentBriefScope, limit int) (collaboration.AgentBriefWorkItemsPage, error)
	ListAgentBriefFailedRuns(ctx context.Context, scope collaboration.AgentBriefScope, since, until time.Time, limit int) (collaboration.AgentBriefFailedRunsPage, error)
	GetAgentCatchupRoom(ctx context.Context, tenantID, agentActorID, roomID string) (collaboration.AgentCatchupRoomInfo, error)
	ListAgentRoomCatchupMessages(ctx context.Context, tenantID, agentActorID, roomID string, since, until time.Time, limit int) (collaboration.AgentCatchupHighlightsPage, error)
	ListAgentRoomCatchupWorkItems(ctx context.Context, tenantID, agentActorID, roomID string, limit int) ([]collaboration.AgentBriefWorkItemRecord, error)
	ListAgentRoomCatchupRuns(ctx context.Context, tenantID, agentActorID, roomID string, since, until time.Time, limit int) ([]collaboration.AgentCatchupRunRecord, error)
}

var _ agentCompositeViewReader = (*collaboration.Service)(nil)

type agentPendingConfirmationsReader interface {
	ListAgentPendingConfirmations(ctx context.Context, filter typedcard.AgentPendingConfirmationsFilter) (typedcard.AgentPendingConfirmationsPage, error)
}

var _ agentPendingConfirmationsReader = (*typedcard.Service)(nil)

func (a *App) compositeViewReader() agentCompositeViewReader {
	if a.agentCompositeViewReader != nil {
		return a.agentCompositeViewReader
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

func (a *App) pendingConfirmationsReader() agentPendingConfirmationsReader {
	if a.agentPendingConfirmationsReader != nil {
		return a.agentPendingConfirmationsReader
	}
	if a.typedCards != nil {
		return a.typedCards
	}
	return nil
}

func (a *App) getAgentTodayBrief(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "brief_today")
	if !ok {
		return
	}

	params := contractParams[teamhubagentapi.GetAgentTodayBriefParams](c)
	windowHours := agentBriefDefaultWindowHours
	if params.WindowHours != nil {
		windowHours = *params.WindowHours
		if windowHours < agentBriefMinWindowHours || windowHours > agentBriefMaxWindowHours {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "window_hours must be between 1 and 168")
			return
		}
	}
	limit := agentBriefDefaultLimit
	if params.Limit != nil {
		limit = *params.Limit
		if limit < agentBriefMinLimit || limit > agentBriefMaxLimit {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 25")
			return
		}
	}

	tenantID := strings.TrimSpace(auth.TenantID)
	agentActorID := strings.TrimSpace(auth.AgentActorID)
	sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
	taskID := strings.TrimSpace(auth.ParticipantTaskID)
	if auth.Principal == nil || tenantID == "" || agentActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent identity is not bound to a Tenant")
		return
	}

	var confinedRoomID string
	if taskID != "" {
		confinedRoomID = strings.TrimSpace(auth.RoomID)
		if confinedRoomID == "" {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Task context has no bound Room for daily brief")
			return
		}
	}

	viewReader := a.compositeViewReader()
	if viewReader == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Composite brief service is temporarily unavailable")
		return
	}

	ctx := c.Request.Context()
	now := time.Now().UTC()
	since := now.Add(-time.Duration(windowHours) * time.Hour)

	scope := collaboration.AgentBriefScope{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		RoomID:         confinedRoomID,
		AlterEgoTaskID: taskID,
	}

	var confPage typedcard.AgentPendingConfirmationsPage
	if confReader := a.pendingConfirmationsReader(); confReader != nil && sponsorActorID != "" {
		var err error
		confPage, err = confReader.ListAgentPendingConfirmations(ctx, typedcard.AgentPendingConfirmationsFilter{
			TenantID:       tenantID,
			AgentActorID:   agentActorID,
			SponsorActorID: sponsorActorID,
			AlterEgoTaskID: taskID,
			RoomID:         confinedRoomID,
			Limit:          limit,
		})
		if err != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Pending confirmations lookup is temporarily unavailable")
			return
		}
	}

	workItemsPage, err := viewReader.ListAgentBriefActiveWorkItems(ctx, scope, limit)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Active work items lookup is temporarily unavailable")
		return
	}

	failedRunsPage, err := viewReader.ListAgentBriefFailedRuns(ctx, scope, since, now, limit)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Recent failed runs lookup is temporarily unavailable")
		return
	}

	activeGoals := []teamhubagentapi.AgentBriefGoal{}
	totalGoals := 0
	goalsTruncated := false
	ownerActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	if taskID == "" &&
		ownerActorID != "" &&
		(sponsorActorID == "" || ownerActorID == sponsorActorID) &&
		a.personalPulse != nil &&
		agentauth.AllowsAction(auth, "get_personal_goals") {
		goalRes, goalErr := a.personalPulse.ListGoals(ctx, tenantID, ownerActorID, personalpulse.ListGoalsInput{
			StatusFilter:   "active",
			AcceptLanguage: c.GetHeader("Accept-Language"),
		})
		if goalErr != nil {
			a.log().WarnContext(ctx, "agent_brief.goals_unavailable",
				"request_id", requestIDOrNew(c),
				"tenant_id", tenantID,
				"error", goalErr,
			)
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Personal goals lookup is temporarily unavailable")
			return
		}
		totalGoals = len(goalRes.Items)
		if totalGoals > limit {
			goalsTruncated = true
		}
		activeGoals = make([]teamhubagentapi.AgentBriefGoal, 0, min(totalGoals, limit))
		for idx, g := range goalRes.Items {
			if idx >= limit {
				break
			}
			progress := g.ProgressPercent
			if progress < 0 {
				progress = 0
			} else if progress > 100 {
				progress = 100
			}
			goalItem := teamhubagentapi.AgentBriefGoal{
				Id:              sanitizeCompositeIdentifier(g.ID),
				Title:           sanitizeCompositeText(g.Title, 240),
				Status:          sanitizeCompositeStatus(g.Status, "active"),
				Health:          sanitizeCompositeStatus(g.Health, "on_track"),
				ProgressPercent: progress,
			}
			if td := sanitizeCompositeText(g.TargetDate, 64); td != "" {
				goalItem.TargetDate = &td
			}
			activeGoals = append(activeGoals, goalItem)
		}
	}

	confirmations := projectAgentBriefConfirmations(confPage.Items)
	workItems := projectAgentBriefWorkItems(workItemsPage.Items)
	failedRuns := projectAgentBriefFailedRuns(failedRunsPage.Items)

	resp := teamhubagentapi.AgentTodayBriefResponse{
		GeneratedAt:          now,
		WindowHours:          windowHours,
		PendingConfirmations: confirmations,
		ActiveWorkItems:      workItems,
		RecentFailedRuns:     failedRuns,
		ActiveGoals:          activeGoals,
		SummaryCounts: teamhubagentapi.AgentBriefSummaryCounts{
			PendingConfirmations: confPage.TotalCount,
			ActiveWorkItems:      workItemsPage.TotalCount,
			RecentFailedRuns:     failedRunsPage.TotalCount,
			ActiveGoals:          totalGoals,
			Truncated:            confPage.Truncated || workItemsPage.Truncated || failedRunsPage.Truncated || goalsTruncated,
		},
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getAgentRoomCatchup(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "room_catchup")
	if !ok {
		return
	}

	roomID := strings.TrimSpace(c.Param("roomId"))
	if !cliOperationIDPattern.MatchString(roomID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "roomId must be a valid identifier")
		return
	}

	params := contractParams[teamhubagentapi.GetAgentRoomCatchupParams](c)
	if params.SinceHours != nil && params.Since != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify either since_hours or since, not both")
		return
	}

	now := time.Now().UTC()
	until := now
	since := until.Add(-time.Duration(agentCatchupDefaultSinceHours) * time.Hour)
	if params.SinceHours != nil {
		hours := *params.SinceHours
		if hours < agentCatchupMinSinceHours || hours > agentCatchupMaxSinceHours {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "since_hours must be between 1 and 168")
			return
		}
		since = until.Add(-time.Duration(hours) * time.Hour)
	} else if params.Since != nil {
		parsedSince := params.Since.UTC()
		if parsedSince.IsZero() || parsedSince.After(until.Add(agentCatchupFutureSkewGrace)) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "since must be a valid RFC3339 timestamp not in the future")
			return
		}
		if until.Sub(parsedSince) > time.Duration(agentCatchupMaxSinceHours)*time.Hour+agentCatchupWindowSkewGrace {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "since must be within the last 168 hours")
			return
		}
		if parsedSince.After(until) {
			parsedSince = until
		}
		since = parsedSince
	}

	limit := agentCatchupDefaultLimit
	if params.Limit != nil {
		limit = *params.Limit
		if limit < agentCatchupMinLimit || limit > agentCatchupMaxLimit {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "limit must be between 1 and 100")
			return
		}
	}

	tenantID := strings.TrimSpace(auth.TenantID)
	agentActorID := strings.TrimSpace(auth.AgentActorID)
	sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
	taskID := strings.TrimSpace(auth.ParticipantTaskID)
	if auth.Principal == nil || tenantID == "" || agentActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent identity is not bound to a Tenant")
		return
	}

	if taskID != "" {
		ctxRoomID := strings.TrimSpace(auth.RoomID)
		if ctxRoomID == "" || roomID != ctxRoomID {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Task context may read catchup only for its bound Room")
			return
		}
	}

	viewReader := a.compositeViewReader()
	if viewReader == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room catchup service is temporarily unavailable")
		return
	}

	ctx := c.Request.Context()

	// Strict fail-closed Room & Tenant membership authorization BEFORE reading
	// any messages, work items, runs, or confirmations.
	roomInfo, err := viewReader.GetAgentCatchupRoom(ctx, tenantID, agentActorID, roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
		return
	}
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room authorization lookup is temporarily unavailable")
		return
	}

	highlightsPage, err := viewReader.ListAgentRoomCatchupMessages(ctx, tenantID, agentActorID, roomID, since, until, limit)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room highlights lookup is temporarily unavailable")
		return
	}

	workItemsRaw, err := viewReader.ListAgentRoomCatchupWorkItems(ctx, tenantID, agentActorID, roomID, agentCatchupSubSectionMaxItems)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room work items lookup is temporarily unavailable")
		return
	}

	runsRaw, err := viewReader.ListAgentRoomCatchupRuns(ctx, tenantID, agentActorID, roomID, since, until, agentCatchupSubSectionMaxItems)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room runs lookup is temporarily unavailable")
		return
	}

	var confItems []typedcard.AgentPendingConfirmationSummary
	if confReader := a.pendingConfirmationsReader(); confReader != nil && sponsorActorID != "" {
		confPage, confErr := confReader.ListAgentPendingConfirmations(ctx, typedcard.AgentPendingConfirmationsFilter{
			TenantID:       tenantID,
			AgentActorID:   agentActorID,
			SponsorActorID: sponsorActorID,
			AlterEgoTaskID: taskID,
			RoomID:         roomID,
			Limit:          agentCatchupSubSectionMaxItems,
		})
		if confErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room confirmations lookup is temporarily unavailable")
			return
		}
		confItems = confPage.Items
	}

	roomKind := teamhubagentapi.AgentCatchupRoomKind(strings.TrimSpace(roomInfo.Kind))
	if !roomKind.Valid() {
		roomKind = teamhubagentapi.AgentCatchupRoomKindRoom
	}

	highlights := make([]teamhubagentapi.AgentCatchupHighlight, 0, len(highlightsPage.Items))
	for _, h := range highlightsPage.Items {
		excerpt := sanitizeCompositeText(h.Excerpt, 400)
		if excerpt == "" {
			continue
		}
		authorName := sanitizeCompositeText(h.AuthorDisplayName, 120)
		if authorName == "" {
			authorName = "Unknown"
		}
		authorKind := sanitizeCompositeStatus(h.AuthorKind, "human")
		msgKind := sanitizeCompositeStatus(h.MessageKind, "conversation")
		highlights = append(highlights, teamhubagentapi.AgentCatchupHighlight{
			MessageId:         sanitizeCompositeIdentifier(h.MessageID),
			AuthorActorId:     sanitizeCompositeIdentifier(h.AuthorActorID),
			AuthorDisplayName: authorName,
			AuthorKind:        authorKind,
			MessageKind:       msgKind,
			Excerpt:           excerpt,
			CreatedAt:         h.CreatedAt.UTC(),
		})
	}

	recentRuns := make([]teamhubagentapi.AgentCatchupRunSummary, 0, len(runsRaw))
	for _, r := range runsRaw {
		runSummary := teamhubagentapi.AgentCatchupRunSummary{
			RunId:     sanitizeCompositeIdentifier(r.RunID),
			Status:    sanitizeCompositeStatus(r.Status, "unknown"),
			UpdatedAt: r.UpdatedAt.UTC(),
		}
		if actorID := sanitizeCompositeIdentifier(r.AgentActorID); actorID != "" {
			runSummary.AgentActorId = &actorID
		}
		if summary := sanitizeCompositeText(r.Summary, 240); summary != "" {
			runSummary.Summary = &summary
		}
		recentRuns = append(recentRuns, runSummary)
	}

	resp := teamhubagentapi.AgentRoomCatchupResponse{
		Room: teamhubagentapi.AgentCatchupRoom{
			Id:   sanitizeCompositeIdentifier(roomInfo.ID),
			Name: sanitizeCompositeText(roomInfo.Name, 200),
			Kind: roomKind,
		},
		Window: teamhubagentapi.AgentCatchupWindow{
			Since:        since.UTC(),
			Until:        until.UTC(),
			MessageCount: highlightsPage.TotalCount,
			Truncated:    highlightsPage.Truncated,
		},
		Highlights:           highlights,
		OpenWorkItems:        projectAgentBriefWorkItems(workItemsRaw),
		PendingConfirmations: projectAgentBriefConfirmations(confItems),
		RecentRuns:           recentRuns,
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func projectAgentBriefConfirmations(items []typedcard.AgentPendingConfirmationSummary) []teamhubagentapi.AgentBriefConfirmationItem {
	out := make([]teamhubagentapi.AgentBriefConfirmationItem, 0, len(items))
	for _, item := range items {
		action := sanitizeCompositeText(item.Action, 128)
		if action == "" {
			action = "confirmation"
		}
		status := teamhubagentapi.AgentConfirmationStatus(strings.TrimSpace(item.Status))
		if !status.Valid() {
			status = teamhubagentapi.AgentConfirmationStatusPending
		}
		projected := teamhubagentapi.AgentBriefConfirmationItem{
			RequestId: sanitizeCompositeIdentifier(item.RequestID),
			Action:    action,
			RoomId:    sanitizeCompositeIdentifier(item.RoomID),
			Status:    status,
		}
		if summary := sanitizeCompositeText(item.Summary, 512); summary != "" {
			projected.Summary = &summary
		}
		if item.ExpiresAt != nil && !item.ExpiresAt.IsZero() {
			ts := item.ExpiresAt.UTC()
			projected.ExpiresAt = &ts
		}
		out = append(out, projected)
	}
	return out
}

func projectAgentBriefWorkItems(items []collaboration.AgentBriefWorkItemRecord) []teamhubagentapi.AgentBriefWorkItem {
	out := make([]teamhubagentapi.AgentBriefWorkItem, 0, len(items))
	for _, item := range items {
		projected := teamhubagentapi.AgentBriefWorkItem{
			Id:        sanitizeCompositeIdentifier(item.ID),
			Title:     sanitizeCompositeText(item.Title, 240),
			Status:    sanitizeCompositeStatus(item.Status, "open"),
			UpdatedAt: item.UpdatedAt.UTC(),
		}
		if roomID := sanitizeCompositeIdentifier(item.RoomID); roomID != "" {
			projected.RoomId = &roomID
		}
		out = append(out, projected)
	}
	return out
}

func projectAgentBriefFailedRuns(items []collaboration.AgentBriefFailedRunRecord) []teamhubagentapi.AgentBriefFailedRun {
	out := make([]teamhubagentapi.AgentBriefFailedRun, 0, len(items))
	for _, item := range items {
		projected := teamhubagentapi.AgentBriefFailedRun{
			RunId:     sanitizeCompositeIdentifier(item.RunID),
			Status:    sanitizeCompositeStatus(item.Status, "failed"),
			UpdatedAt: item.UpdatedAt.UTC(),
		}
		if roomID := sanitizeCompositeIdentifier(item.RoomID); roomID != "" {
			projected.RoomId = &roomID
		}
		if summary := sanitizeCompositeText(item.ErrorSummary, 240); summary != "" {
			projected.ErrorSummary = &summary
		}
		out = append(out, projected)
	}
	return out
}

func sanitizeCompositeIdentifier(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 128 {
		return ""
	}
	cleaned := strings.ReplaceAll(strings.ToValidUTF8(trimmed, ""), "\x00", "")
	return truncateRunesStr(cleaned, 128)
}

func sanitizeCompositeStatus(raw, fallback string) string {
	cleaned := sanitizeCompositeText(raw, 64)
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

func sanitizeCompositeText(raw string, maxRunes int) string {
	cleaned := SanitizeAgentSensitiveText(raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateRunesStr(cleaned, maxRunes)
}
