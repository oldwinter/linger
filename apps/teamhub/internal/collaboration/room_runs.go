package collaboration

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// RoomRunStatuses lists the Run statuses of a Room the Account can see. It
// reports pgx.ErrNoRows without Room access.
func (s *Service) RoomRunStatuses(ctx context.Context, accountID, roomID string) ([]httpapi.RoomRunStatus, error) {
	if _, err := s.AuthorizedRoom(ctx, accountID, roomID); err != nil {
		return nil, err
	}
	rows, err := s.queries.ListVisibleRoomRunStatusesForAccount(ctx, store.ListVisibleRoomRunStatusesForAccountParams{AccountID: accountID, RoomID: roomID})
	if err != nil {
		return nil, err
	}
	items := make([]httpapi.RoomRunStatus, 0, len(rows))
	for _, row := range rows {
		items = append(items, agentruntimestate.RoomRunStatus(agentruntimestate.RoomRunStatusFields{
			RunID: row.RunID, RoomID: roomID, RunStatus: row.Status, Replied: row.Replied,
			AgentActorID: row.AgentActorID, AgentKind: row.AgentKind, AgentDisplayName: row.AgentDisplayName,
			EventOrdinal: row.EventOrdinal, StopReason: row.StopReason,
			AttemptCount: agentruntimestate.OptionalAttemptCount(row.AttemptCount), FinishedAt: row.FinishedAt, Terminal: row.Terminal, Usage: row.Usage,
			VisibilityKind: row.VisibilityKind, QueueAhead: agentruntimestate.OptionalQueueAhead(row.QueueAhead), VisibilityTitle: row.VisibilityTitle,
			CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		}))
	}
	if err := s.enrichRoomRunRecoveryMetadata(ctx, items); err != nil {
		return nil, err
	}
	runStatusMeta := make(map[string]roomRunGoalLookupMeta, len(rows))
	for _, row := range rows {
		runStatusMeta[row.RunID] = roomRunGoalLookupMeta{status: row.Status, finishedAt: row.FinishedAt}
	}
	if err := s.enrichRoomRunGoalStates(ctx, items, runStatusMeta); err != nil {
		return nil, err
	}
	return items, nil
}

// RuntimePresentationRuns lists the Room's Runs with Runtime presentation,
// limited to the listed Messages or the one Run when given. It reports
// pgx.ErrNoRows without Room access.
func (s *Service) RuntimePresentationRuns(ctx context.Context, accountID, roomID string, messageIDs []string, runID string) ([]httpapi.RoomRunStatus, error) {
	if _, err := s.AuthorizedRoom(ctx, accountID, roomID); err != nil {
		return nil, err
	}
	rows, err := s.queries.ListRuntimePresentationRunsForAccountByRoom(ctx, store.ListRuntimePresentationRunsForAccountByRoomParams{
		AccountID: accountID, RoomID: roomID, MessageIds: messageIDs, RunID: runID,
	})
	if err != nil {
		return nil, internal("list Runtime presentation Runs", err)
	}
	items := make([]httpapi.RoomRunStatus, 0, len(rows))
	for _, row := range rows {
		items = append(items, agentruntimestate.RoomRunStatus(agentruntimestate.RoomRunStatusFields{
			RunID: row.RunID, RoomID: roomID, RunStatus: row.Status, Replied: row.Replied,
			AgentActorID: row.AgentActorID, AgentKind: row.AgentKind, AgentDisplayName: row.AgentDisplayName,
			EventOrdinal: row.EventOrdinal, StopReason: row.StopReason,
			AttemptCount: agentruntimestate.OptionalAttemptCount(row.AttemptCount), FinishedAt: row.FinishedAt, Terminal: row.Terminal, Usage: row.Usage,
			VisibilityKind: row.VisibilityKind, QueueAhead: agentruntimestate.OptionalQueueAhead(row.QueueAhead), VisibilityTitle: row.VisibilityTitle,
			CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		}))
	}
	if err := s.enrichRoomRunRecoveryMetadata(ctx, items); err != nil {
		return nil, internal("enrich Runtime presentation recovery metadata", err)
	}
	runStatusMeta := make(map[string]roomRunGoalLookupMeta, len(rows))
	for _, row := range rows {
		runStatusMeta[row.RunID] = roomRunGoalLookupMeta{status: row.Status, finishedAt: row.FinishedAt}
	}
	if err := s.enrichRoomRunGoalStates(ctx, items, runStatusMeta); err != nil {
		return nil, internal("enrich Runtime presentation goal states", err)
	}
	return items, nil
}

type roomRunGoalLookupMeta struct {
	status     string
	finishedAt pgtype.Timestamptz
}

func (s *Service) enrichRoomRunGoalStates(ctx context.Context, items []httpapi.RoomRunStatus, meta map[string]roomRunGoalLookupMeta) error {
	if len(items) == 0 {
		return nil
	}
	runIDs := make([]string, 0, len(items))
	for _, item := range items {
		if item.RunId != "" {
			runIDs = append(runIDs, item.RunId)
		}
	}
	if len(runIDs) == 0 {
		return nil
	}
	rows, err := s.queries.ListLatestAgentRuntimeGoalStateEventsByRunIDs(ctx, runIDs)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return nil
	}
	byRunID := make(map[string][]byte, len(rows))
	for _, row := range rows {
		byRunID[row.LocalRunID] = row.Payload
	}
	for i := range items {
		payload, ok := byRunID[items[i].RunId]
		if !ok {
			continue
		}
		info := meta[items[i].RunId]
		if goalState := agentruntimestate.ExtractGoalStateFromEventPayload(payload, info.status, info.finishedAt); goalState != nil {
			items[i].GoalState = goalState
		}
	}
	return nil
}

func (s *Service) enrichRoomRunRecoveryMetadata(ctx context.Context, items []httpapi.RoomRunStatus) error {
	if len(items) == 0 {
		return nil
	}
	runIDs := make([]string, 0, len(items))
	for _, item := range items {
		if item.RunId != "" {
			runIDs = append(runIDs, item.RunId)
		}
	}
	if len(runIDs) == 0 {
		return nil
	}
	projections, err := s.queries.ListRestartRecoveryProjectionsByRunIDs(ctx, runIDs)
	if err != nil {
		return err
	}
	byRunID := make(map[string]store.ListRestartRecoveryProjectionsByRunIDsRow, len(projections))
	for _, proj := range projections {
		byRunID[proj.RunID] = proj
	}
	for i := range items {
		proj, ok := byRunID[items[i].RunId]
		if !ok {
			continue
		}
		if proj.RecoveryOrigin != "" {
			origin := httpapi.RoomRunRecoveryOrigin(proj.RecoveryOrigin)
			items[i].RecoveryOrigin = &origin
		}
		if proj.ResumedFromRunID != "" {
			fromID := proj.ResumedFromRunID
			items[i].ResumedFromRunId = &fromID
		}
		if proj.ResumeAvailable {
			available := true
			items[i].ResumeAvailable = &available
		}
		if proj.RecoverySuppressionReason != "" {
			reason := proj.RecoverySuppressionReason
			items[i].RecoverySuppressionReason = &reason
		}
		if proj.RecoveryInterruptedCause != "" {
			cause := proj.RecoveryInterruptedCause
			items[i].RecoveryInterruptedCause = &cause
		}
		if proj.RecoveryAttemptNumber > 0 {
			attempt := proj.RecoveryAttemptNumber
			items[i].RecoveryAttemptNumber = &attempt
		}
		if proj.RecoveryMaxAttempts > 0 {
			maxAttempts := proj.RecoveryMaxAttempts
			items[i].RecoveryMaxAttempts = &maxAttempts
		}
	}
	return nil
}

// RoomContextTelemetry returns per-Agent context occupancy, cumulative session
// token usage, compaction state, and resolved context window metadata for a
// Room or one of its Side Chats. It reports pgx.ErrNoRows when the caller does
// not have access to the Room (or when sideChatID does not belong to roomID).
func (s *Service) RoomContextTelemetry(ctx context.Context, accountID, roomID, sideChatID string) (httpapi.RoomContextTelemetryList, error) {
	room, err := s.AuthorizedRoom(ctx, accountID, roomID)
	if err != nil {
		return httpapi.RoomContextTelemetryList{}, err
	}
	effectiveRoomID := room.ID
	if trimmedSideChat := strings.TrimSpace(sideChatID); trimmedSideChat != "" {
		sideChat, sideChatErr := s.AuthorizedRoom(ctx, accountID, trimmedSideChat)
		if sideChatErr != nil {
			return httpapi.RoomContextTelemetryList{}, sideChatErr
		}
		if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != room.ID ||
			sideChat.DeletedAt.Valid || sideChat.DeletionStartedAt.Valid {
			return httpapi.RoomContextTelemetryList{}, pgx.ErrNoRows
		}
		effectiveRoomID = sideChat.ID
	}

	baseRows, err := s.queries.ListRoomAgentContextTelemetryBaseForAccount(ctx, store.ListRoomAgentContextTelemetryBaseForAccountParams{
		AccountID: accountID,
		RoomID:    effectiveRoomID,
	})
	if err != nil {
		return httpapi.RoomContextTelemetryList{}, internal("list Room context telemetry agents", err)
	}

	contextKeys := make([]string, 0, len(baseRows))
	for _, row := range baseRows {
		if row.ContextKey != "" {
			contextKeys = append(contextKeys, row.ContextKey)
		}
	}

	runsByContext := make(map[string][]agentruntimestate.RoomContextRunUsageRow, len(contextKeys))
	latestRunIDByContext := make(map[string]string, len(contextKeys))
	latestUsageRunIDByContext := make(map[string]string, len(contextKeys))
	if len(contextKeys) > 0 {
		usageRows, usageErr := s.queries.ListAgentLocalRunUsagesByContextKeys(ctx, contextKeys)
		if usageErr != nil {
			return httpapi.RoomContextTelemetryList{}, internal("list Room context telemetry run usages", usageErr)
		}
		for _, usageRow := range usageRows {
			runsByContext[usageRow.ContextKey] = append(runsByContext[usageRow.ContextKey], agentruntimestate.RoomContextRunUsageRow{
				RunID:                     usageRow.RunID,
				Status:                    usageRow.Status,
				Usage:                     usageRow.Usage,
				EstimatedContextBreakdown: usageRow.EstimatedContextBreakdown,
				CreatedAt:                 usageRow.CreatedAt,
				FinishedAt:                usageRow.FinishedAt,
				UpdatedAt:                 usageRow.UpdatedAt,
			})
			if usageRow.RunID != "" {
				latestRunIDByContext[usageRow.ContextKey] = usageRow.RunID
				if agentruntimestate.HasRunUsageEntries(usageRow.Usage) {
					latestUsageRunIDByContext[usageRow.ContextKey] = usageRow.RunID
				}
			}
		}
	}

	latestUsageUpdatedByRunID := make(map[string][]byte, len(latestRunIDByContext)+len(latestUsageRunIDByContext))
	if len(latestRunIDByContext) > 0 || len(latestUsageRunIDByContext) > 0 {
		seenRunIDs := make(map[string]struct{}, len(latestRunIDByContext)+len(latestUsageRunIDByContext))
		runIDsToFetch := make([]string, 0, len(latestRunIDByContext)+len(latestUsageRunIDByContext))
		addRunID := func(runID string) {
			if runID == "" {
				return
			}
			if _, ok := seenRunIDs[runID]; ok {
				return
			}
			seenRunIDs[runID] = struct{}{}
			runIDsToFetch = append(runIDsToFetch, runID)
		}
		for _, row := range baseRows {
			addRunID(latestUsageRunIDByContext[row.ContextKey])
		}
		for _, row := range baseRows {
			addRunID(latestRunIDByContext[row.ContextKey])
		}
		if len(runIDsToFetch) > 0 {
			eventRows, eventErr := s.queries.ListLatestAgentRuntimeUsageUpdatedByRunIDs(ctx, runIDsToFetch)
			if eventErr != nil {
				return httpapi.RoomContextTelemetryList{}, internal("list Room context telemetry usage events", eventErr)
			}
			for _, ev := range eventRows {
				latestUsageUpdatedByRunID[ev.LocalRunID] = ev.Payload
			}
		}
	}

	items := make([]httpapi.RoomAgentContextTelemetry, 0, len(baseRows))
	for _, row := range baseRows {
		latestUsageRunID := latestUsageRunIDByContext[row.ContextKey]
		entry := agentruntimestate.BuildRoomAgentContextTelemetry(agentruntimestate.RoomAgentContextTelemetryInput{
			AgentActorID:              row.AgentActorID,
			AgentDisplayName:          row.AgentDisplayName,
			RuntimeType:               row.RuntimeType,
			RuntimeModel:              row.RuntimeModel,
			RuntimeDiagnostics:        row.RuntimeDiagnostics,
			LocalModelSnapshot:        row.LocalModelSnapshot,
			HasContext:                row.ContextKey != "",
			HasSession:                row.HasSession,
			SessionUpdatedAt:          row.SessionUpdatedAt,
			CompactionState:           row.CompactionState,
			ContextUpdatedAt:          row.ContextUpdatedAt,
			Runs:                      runsByContext[row.ContextKey],
			LatestUsageUpdatedPayload: latestUsageUpdatedByRunID[latestUsageRunID],
			UsageUpdatedByRunID:       latestUsageUpdatedByRunID,
		})
		entry.CanManageCompaction = &row.CanManageCompaction
		items = append(items, entry)
	}

	return httpapi.RoomContextTelemetryList{
		RoomId: effectiveRoomID,
		Items:  items,
	}, nil
}

// RoomRun reads a Room Run the Account can see. It reports pgx.ErrNoRows
// otherwise.
func (s *Service) RoomRun(ctx context.Context, accountID, roomID, runID string) (store.GetRoomRunStatusForAccountRow, error) {
	return s.queries.GetRoomRunStatusForAccount(ctx, store.GetRoomRunStatusForAccountParams{
		AccountID: accountID, RoomID: roomID, RunID: runID,
	})
}

// RuntimePresentationEvents reads up to limit published presentation events
// of a Run after an ordinal.
func (s *Service) RuntimePresentationEvents(ctx context.Context, run store.GetRoomRunStatusForAccountRow, after int64, limit int) (httpapi.RuntimePresentationEventPage, error) {
	rows, err := s.queries.ListPublishedAgentRuntimePresentationEvents(ctx, store.ListPublishedAgentRuntimePresentationEventsParams{
		LocalRunID: run.RunID, AfterOrdinal: after,
		PublishedThroughOrdinal: run.EventOrdinal, ResultLimit: int32(limit + 1),
	})
	if err != nil {
		return httpapi.RuntimePresentationEventPage{}, internal("list Runtime presentation events", err)
	}
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	items := make([]httpapi.RuntimePresentationEventRecord, 0, len(rows))
	for _, row := range rows {
		var event httpapi.AgentRuntimePersistedPresentationEvent
		if err := json.Unmarshal(row.Payload, &event); err != nil {
			return httpapi.RuntimePresentationEventPage{}, internal("decode Runtime presentation event", err)
		}
		record := httpapi.RuntimePresentationEventRecord{
			EventOrdinal: strconv.FormatInt(row.EventOrdinal, 10), SegmentId: row.SegmentID, Event: event,
		}
		if row.MessageID.Valid {
			messageID := row.MessageID.String
			record.MessageId = &messageID
		}
		if row.MessageRoomID != "" {
			messageRoomID := row.MessageRoomID
			record.MessageRoomId = &messageRoomID
		}
		if row.CreatedAt.Valid {
			createdAt := row.CreatedAt.Time.UTC()
			record.CreatedAt = &createdAt
		}
		items = append(items, record)
	}
	return httpapi.RuntimePresentationEventPage{
		Items: items, HasMore: hasMore,
		PublishedThroughOrdinal: strconv.FormatInt(run.EventOrdinal, 10),
	}, nil
}

const tenantUsageRawRunsLimit = 5000

func mapDailyRunBucketsToUsageRows(rows []store.ListTenantUsageDailyBucketsFromRunsForAccountRow) []agentruntimestate.TenantUsageBucketRow {
	buckets := make([]agentruntimestate.TenantUsageBucketRow, 0, len(rows))
	for _, row := range rows {
		buckets = append(buckets, agentruntimestate.TenantUsageBucketRow{
			BucketDay:             row.BucketDay,
			AgentActorID:          row.AgentActorID,
			AgentDisplayName:      row.AgentDisplayName,
			RoomID:                row.RoomID,
			WorkloadKind:          row.WorkloadKind,
			Provider:              row.Provider,
			Model:                 row.Model,
			RuntimeType:           row.RuntimeType,
			RuntimeModel:          row.RuntimeModel,
			InputTokens:           row.InputTokens,
			CacheReadTokens:       row.CacheReadTokens,
			CacheWriteTokens:      row.CacheWriteTokens,
			OutputTokens:          row.OutputTokens,
			ReasoningTokens:       row.ReasoningTokens,
			LocalTokens:           row.LocalTokens,
			CloudTokens:           row.CloudTokens,
			RunCount:              row.RunCount,
			SucceededCount:        row.SucceededCount,
			FailedCount:           row.FailedCount,
			CanceledCount:         row.CanceledCount,
			CompactionCount:       row.CompactionCount,
			EstimatedCostMicrousd: row.EstimatedCostMicrousd,
		})
	}
	return buckets
}

func (s *Service) buildBucketedTenantUsageSummary(
	ctx context.Context,
	accountID, tenantID string,
	normalizedRange httpapi.TenantUsageSummaryRange,
	now, since time.Time,
	trimmedAgent, trimmedRoom string,
	buckets []agentruntimestate.TenantUsageBucketRow,
) (httpapi.TenantUsageSummary, error) {
	sinceTS := pgtype.Timestamptz{Time: since, Valid: true}
	recentRows, recentErr := s.queries.ListTenantUsageRecentRunsForAccount(ctx, store.ListTenantUsageRecentRunsForAccountParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		Since:        sinceTS,
		AgentActorID: trimmedAgent,
		RoomID:       trimmedRoom,
	})
	if recentErr != nil {
		return httpapi.TenantUsageSummary{}, internal("list Tenant recent usage runs", recentErr)
	}
	failureRows, failureErr := s.queries.ListTenantUsageFailureCodesForAccount(ctx, store.ListTenantUsageFailureCodesForAccountParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		Since:        sinceTS,
		AgentActorID: trimmedAgent,
		RoomID:       trimmedRoom,
	})
	if failureErr != nil {
		return httpapi.TenantUsageSummary{}, internal("list Tenant usage failure codes", failureErr)
	}
	durationRows, durationErr := s.queries.ListTenantUsageAgentAvgDurationForAccount(ctx, store.ListTenantUsageAgentAvgDurationForAccountParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		Since:        sinceTS,
		AgentActorID: trimmedAgent,
		RoomID:       trimmedRoom,
	})
	if durationErr != nil {
		return httpapi.TenantUsageSummary{}, internal("list Tenant usage durations", durationErr)
	}

	recentRuns := make([]agentruntimestate.TenantUsageRunRow, 0, len(recentRows))
	for _, row := range recentRows {
		recentRuns = append(recentRuns, agentruntimestate.TenantUsageRunRow{
			RunID:            row.RunID,
			AgentActorID:     row.AgentActorID,
			AgentDisplayName: row.AgentDisplayName,
			EffectiveRoomID:  row.EffectiveRoomID,
			RuntimeType:      row.RuntimeType,
			RuntimeModel:     row.RuntimeModel,
			Status:           row.Status,
			Usage:            row.Usage,
			Terminal:         row.Terminal,
			CreatedAt:        row.CreatedAt,
			StartedAt:        row.StartedAt,
			FinishedAt:       row.FinishedAt,
			UpdatedAt:        row.UpdatedAt,
		})
	}
	failureCodes := make([]agentruntimestate.TenantUsageFailureCodeRow, 0, len(failureRows))
	for _, row := range failureRows {
		failureCodes = append(failureCodes, agentruntimestate.TenantUsageFailureCodeRow{
			Code:  row.FailureCode,
			Count: row.FailureCount,
		})
	}
	durations := make([]agentruntimestate.TenantUsageAgentDurationRow, 0, len(durationRows))
	for _, row := range durationRows {
		durations = append(durations, agentruntimestate.TenantUsageAgentDurationRow{
			AgentActorID:  row.AgentActorID,
			AvgDurationMs: row.AvgDurationMs,
		})
	}

	return agentruntimestate.BuildTenantUsageSummaryFromBuckets(agentruntimestate.TenantUsageBucketSummaryInput{
		TenantID:       tenantID,
		Range:          normalizedRange,
		Now:            now,
		Buckets:        buckets,
		RecentRuns:     recentRuns,
		FailureCodes:   failureCodes,
		AgentDurations: durations,
	}), nil
}

// TenantUsageSummary aggregates tenant-scoped Agent usage visible to the
// signed-in Account across the requested lookback window (7d, 30d, or 90d) and
// optional filters, preferring durable daily agent_usage_buckets rollups with
// SQL-aggregated pre-bucket backfill across the full 371-day heatmap window
// and an uncapped rollup fallback whenever raw history exceeds 5000 runs.
func (s *Service) TenantUsageSummary(
	ctx context.Context,
	accountID, tenantID string,
	rangeVal httpapi.TenantUsageSummaryRange,
	agentActorID, roomID string,
) (httpapi.TenantUsageSummary, error) {
	now := time.Now().UTC()
	normalizedRange := agentruntimestate.NormalizeTenantUsageRange(rangeVal)
	days := agentruntimestate.TenantUsageRangeDays(normalizedRange)
	todayStart := agentruntimestate.StartOfUTCDay(now)
	since := todayStart.AddDate(0, 0, -(days - 1))
	sinceHeatmap := todayStart.AddDate(0, 0, -(agentruntimestate.TenantUsageHeatmapDays - 1))
	trimmedAgent := strings.TrimSpace(agentActorID)
	trimmedRoom := strings.TrimSpace(roomID)

	bucketRows, err := s.queries.ListTenantUsageBucketsForAccount(ctx, store.ListTenantUsageBucketsForAccountParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		SinceDay:     pgtype.Date{Time: sinceHeatmap, Valid: true},
		AgentActorID: trimmedAgent,
		RoomID:       trimmedRoom,
	})
	if err != nil {
		return httpapi.TenantUsageSummary{}, internal("list Tenant usage buckets", err)
	}

	if len(bucketRows) > 0 {
		buckets := make([]agentruntimestate.TenantUsageBucketRow, 0, len(bucketRows))
		var earliestBucketDay time.Time
		for _, row := range bucketRows {
			if row.BucketDay.Valid {
				day := agentruntimestate.StartOfUTCDay(row.BucketDay.Time)
				if earliestBucketDay.IsZero() || day.Before(earliestBucketDay) {
					earliestBucketDay = day
				}
			}
			buckets = append(buckets, agentruntimestate.TenantUsageBucketRow{
				BucketDay:             row.BucketDay,
				AgentActorID:          row.AgentActorID,
				AgentDisplayName:      row.AgentDisplayName,
				RoomID:                row.RoomID,
				WorkloadKind:          row.WorkloadKind,
				Provider:              row.Provider,
				Model:                 row.Model,
				RuntimeType:           row.RuntimeType,
				RuntimeModel:          row.RuntimeModel,
				InputTokens:           row.InputTokens,
				CacheReadTokens:       row.CacheReadTokens,
				CacheWriteTokens:      row.CacheWriteTokens,
				OutputTokens:          row.OutputTokens,
				ReasoningTokens:       row.ReasoningTokens,
				LocalTokens:           row.LocalTokens,
				CloudTokens:           row.CloudTokens,
				RunCount:              row.RunCount,
				SucceededCount:        row.SucceededCount,
				FailedCount:           row.FailedCount,
				CanceledCount:         row.CanceledCount,
				CompactionCount:       row.CompactionCount,
				EstimatedCostMicrousd: row.EstimatedCostMicrousd,
			})
		}

		// Migration 00976 only backfilled 90 days into agent_usage_buckets.
		// Whenever existing buckets start after sinceHeatmap, aggregate older
		// agent_local_runs strictly before earliestBucketDay in SQL (with no
		// 5000-row cap) so pre-bucket days in the 53-week heatmap are never
		// fabricated as zero.
		if !earliestBucketDay.IsZero() && earliestBucketDay.After(sinceHeatmap) {
			supplementalRows, suppErr := s.queries.ListTenantUsageDailyBucketsFromRunsForAccount(ctx, store.ListTenantUsageDailyBucketsFromRunsForAccountParams{
				AccountID:    accountID,
				TenantID:     tenantID,
				Since:        pgtype.Timestamptz{Time: sinceHeatmap, Valid: true},
				Until:        pgtype.Timestamptz{Time: earliestBucketDay, Valid: true},
				AgentActorID: trimmedAgent,
				RoomID:       trimmedRoom,
			})
			if suppErr != nil {
				return httpapi.TenantUsageSummary{}, internal("list Tenant supplemental usage buckets", suppErr)
			}
			buckets = append(buckets, mapDailyRunBucketsToUsageRows(supplementalRows)...)
		}

		return s.buildBucketedTenantUsageSummary(ctx, accountID, tenantID, normalizedRange, now, since, trimmedAgent, trimmedRoom, buckets)
	}

	rows, err := s.queries.ListTenantUsageRunsForAccount(ctx, store.ListTenantUsageRunsForAccountParams{
		AccountID:    accountID,
		TenantID:     tenantID,
		Since:        pgtype.Timestamptz{Time: sinceHeatmap, Valid: true},
		AgentActorID: trimmedAgent,
		RoomID:       trimmedRoom,
	})
	if err != nil {
		return httpapi.TenantUsageSummary{}, internal("list Tenant usage runs", err)
	}

	// If raw history hits the 5000-row query ceiling, aggregate the full
	// 371-day window directly in SQL so older heatmap days are not truncated
	// into fabricated zero cells.
	if len(rows) >= tenantUsageRawRunsLimit {
		aggregatedRows, aggErr := s.queries.ListTenantUsageDailyBucketsFromRunsForAccount(ctx, store.ListTenantUsageDailyBucketsFromRunsForAccountParams{
			AccountID:    accountID,
			TenantID:     tenantID,
			Since:        pgtype.Timestamptz{Time: sinceHeatmap, Valid: true},
			Until:        pgtype.Timestamptz{Time: todayStart.AddDate(0, 0, 1), Valid: true},
			AgentActorID: trimmedAgent,
			RoomID:       trimmedRoom,
		})
		if aggErr != nil {
			return httpapi.TenantUsageSummary{}, internal("aggregate Tenant usage runs", aggErr)
		}
		return s.buildBucketedTenantUsageSummary(ctx, accountID, tenantID, normalizedRange, now, since, trimmedAgent, trimmedRoom, mapDailyRunBucketsToUsageRows(aggregatedRows))
	}

	runRows := make([]agentruntimestate.TenantUsageRunRow, 0, len(rows))
	for _, row := range rows {
		runRows = append(runRows, agentruntimestate.TenantUsageRunRow{
			RunID:            row.RunID,
			AgentActorID:     row.AgentActorID,
			AgentDisplayName: row.AgentDisplayName,
			EffectiveRoomID:  row.EffectiveRoomID,
			RuntimeType:      row.RuntimeType,
			RuntimeModel:     row.RuntimeModel,
			Status:           row.Status,
			Usage:            row.Usage,
			Terminal:         row.Terminal,
			CreatedAt:        row.CreatedAt,
			StartedAt:        row.StartedAt,
			FinishedAt:       row.FinishedAt,
			UpdatedAt:        row.UpdatedAt,
		})
	}

	return agentruntimestate.BuildTenantUsageSummary(agentruntimestate.TenantUsageSummaryInput{
		TenantID: tenantID,
		Range:    normalizedRange,
		Now:      now,
		Runs:     runRows,
	}), nil
}
