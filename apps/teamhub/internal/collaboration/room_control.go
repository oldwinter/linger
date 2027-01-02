package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagereaction"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"golang.org/x/sync/errgroup"
)

const (
	maxTenantRunningTaskSummaryRunes = 160
	maxTenantFailedRoomActivityRunes = 300
	maxTenantFailedRoomNameRunes     = 500
	maxTenantFailedRoomVisTitleRunes = 500

	// MaxDismissFailedRunIDs caps one failed-Run dismissal batch so requests stay
	// bounded and predictable.
	MaxDismissFailedRunIDs     = 200
	maxDismissFailedRunIDBytes = 256
)

// ErrInvalidDismissFailedRuns reports malformed or out-of-bounds run_ids.
var ErrInvalidDismissFailedRuns = errors.New("run_ids must contain 1 to 200 valid Run IDs")

// NormalizeDismissFailedRunIDs validates and deduplicates Run IDs before any
// database query, rejecting empty batches, oversized batches, invalid UTF-8,
// replacement characters from malformed JSON encodings, NUL/control bytes,
// whitespace, and overlong IDs.
func NormalizeDismissFailedRunIDs(raw []string) ([]string, error) {
	if len(raw) == 0 || len(raw) > MaxDismissFailedRunIDs {
		return nil, ErrInvalidDismissFailedRuns
	}
	seen := make(map[string]struct{}, len(raw))
	unique := make([]string, 0, len(raw))
	for _, id := range raw {
		if len(id) == 0 || len(id) > maxDismissFailedRunIDBytes || !utf8.ValidString(id) {
			return nil, ErrInvalidDismissFailedRuns
		}
		for _, r := range id {
			if r <= 0x20 || r == 0x7f || r == utf8.RuneError {
				return nil, ErrInvalidDismissFailedRuns
			}
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	return unique, nil
}

func normalizeBoundedSingleLine(raw string, maxRunes int) string {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return ""
	}
	collapsed := strings.Join(fields, " ")
	runes := []rune(collapsed)
	if len(runes) <= maxRunes {
		return collapsed
	}
	return string(runes[:maxRunes-1]) + "…"
}

func normalizeTenantRunningTaskSummary(raw string) string {
	return normalizeBoundedSingleLine(raw, maxTenantRunningTaskSummaryRunes)
}

func tenantFailedRoomModels(rows []store.ListFailedRoomRunsForTenantAccountRow, exclude []string) ([]string, []httpapi.TenantFailedRoomRun) {
	skip := make(map[string]struct{}, len(exclude))
	for _, id := range exclude {
		skip[id] = struct{}{}
	}
	ids := make([]string, 0, len(rows))
	items := make([]httpapi.TenantFailedRoomRun, 0, len(rows))
	for _, row := range rows {
		if _, excluded := skip[row.RoomID]; excluded {
			continue
		}
		ids = append(ids, row.RoomID)
		attemptCount := row.AttemptCount
		if attemptCount < 0 {
			attemptCount = 0
		}
		eventOrdinal := row.EventOrdinal
		if eventOrdinal < 0 {
			eventOrdinal = 0
		}
		item := httpapi.TenantFailedRoomRun{
			RoomId:           row.RoomID,
			RunId:            row.RunID,
			AgentActorId:     row.AgentActorID,
			AgentDisplayName: row.AgentDisplayName,
			FailedAt:         row.FailedAt.Time,
			AttemptCount:     attemptCount,
			EventOrdinal:     eventOrdinal,
		}
		if statusRoomID := strings.TrimSpace(row.StatusRoomID); statusRoomID != "" {
			item.StatusRoomId = &statusRoomID
		}
		if statusRoomName := normalizeBoundedSingleLine(row.StatusRoomName, maxTenantFailedRoomNameRunes); statusRoomName != "" {
			item.StatusRoomName = &statusRoomName
		}
		if kind := strings.TrimSpace(row.VisibilityKind); kind != "" {
			visKind := httpapi.RoomRunVisibilityKind(kind)
			item.VisibilityKind = &visKind
		}
		if title := normalizeBoundedSingleLine(row.VisibilityTitle, maxTenantFailedRoomVisTitleRunes); title != "" {
			item.VisibilityTitle = &title
		}
		if failure := agentruntimestate.PublicRuntimeFailureModel(agentruntimestate.ExtractPublicRuntimeFailure(row.Terminal)); failure != nil {
			item.Failure = failure
		}
		if activity := normalizeBoundedSingleLine(row.LatestActivity, maxTenantFailedRoomActivityRunes); activity != "" {
			item.LatestActivity = &activity
		}
		items = append(items, item)
	}
	return ids, items
}

func tenantRunningTaskStatus(raw string) httpapi.TenantRunningTaskStatus {
	if raw == string(httpapi.TenantRunningTaskStatusWaitingForApproval) {
		return httpapi.TenantRunningTaskStatusWaitingForApproval
	}
	return httpapi.TenantRunningTaskStatusRunning
}

func tenantRunningTaskModels(rows []store.ListTenantRunningTasksRow) []httpapi.TenantRunningTask {
	items := make([]httpapi.TenantRunningTask, 0, len(rows))
	for _, row := range rows {
		// Mirror RoomBackgroundTasks: quiet proactive or Routine tasks never
		// surface in sidebar or Action Center running indicators.
		if row.Quiet {
			continue
		}
		item := httpapi.TenantRunningTask{
			TaskId:          row.TaskID,
			Title:           row.Title,
			OriginRoomId:    row.OriginRoomID,
			AssigneeAgentId: row.AssigneeAgentID,
			StartedAt:       row.StartedAt.Time,
			WorkItemId:      row.WorkItemID,
			Status:          tenantRunningTaskStatus(row.Status),
		}
		if name := strings.TrimSpace(row.AssigneeName); name != "" {
			item.AssigneeName = &name
		}
		if roomID := strings.TrimSpace(row.AssigneeRoomID); roomID != "" {
			item.AssigneeRoomId = &roomID
		}
		if summary := normalizeTenantRunningTaskSummary(row.LatestSummary); summary != "" {
			item.LatestSummary = &summary
		}
		items = append(items, item)
	}
	return items
}

type roomEventEnvelope struct {
	EventID    string            `json:"event_id"`
	TenantID   string            `json:"tenant_id"`
	RoomID     string            `json:"room_id"`
	RoomSeq    int64             `json:"room_seq"`
	OccurredAt time.Time         `json:"occurred_at"`
	EventType  string            `json:"event_type"`
	Actor      *httpapi.ActorRef `json:"actor,omitempty"`
	Payload    json.RawMessage   `json:"payload"`
}

type roomEventPage struct {
	Items         []roomEventEnvelope `json:"items"`
	LatestRoomSeq int64               `json:"latest_room_seq"`
	HasMore       bool                `json:"has_more"`
}

func eventEnvelope(row store.ListRoomEventsForAccountRow) roomEventEnvelope {
	actor := httpapi.ActorRef{Id: row.ActorID, TenantId: row.TenantID, Kind: httpapi.ActorKind(row.ActorKind), DisplayName: row.ActorDisplayName}
	return roomEventEnvelope{EventID: row.EventID, TenantID: row.TenantID, RoomID: row.RoomID, RoomSeq: row.RoomSeq, OccurredAt: row.OccurredAt.Time, EventType: row.EventType, Actor: &actor, Payload: json.RawMessage(row.Payload)}
}

// RoomPresenceIntent distinguishes ordinary Room presence from active composer
// drafting that may trigger Layer-2 cold-Room prefix warm-up.
type RoomPresenceIntent string

const (
	// RoomPresenceIntentBrowse pre-activates a Room's Contexts without prefix warm-up.
	RoomPresenceIntentBrowse RoomPresenceIntent = "browse"
	// RoomPresenceIntentCompose requests prefix warm-up for a single-Agent Room.
	RoomPresenceIntentCompose RoomPresenceIntent = "compose"
)

// PrepareRoomPresenceContexts sends context.prepare for the preparable Meta
// Contexts of the Room's recipients, limited to agentActorIDs when non-nil.
// It returns how many prepares were sent.
func (s *Service) PrepareRoomPresenceContexts(ctx context.Context, roomID string, agentActorIDs []string) (int, error) {
	return s.PrepareRoomPresenceContextsWithIntent(ctx, roomID, agentActorIDs, RoomPresenceIntentBrowse)
}

type roomPresenceExec interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

func (s *Service) presenceNotifyDB() roomPresenceExec {
	if s.notifyDB != nil {
		return s.notifyDB
	}
	return s.pool
}

// PrepareRoomPresenceContextsWithIntent sends browse or compose presence hints.
// Compose is downgraded for Rooms with more than one matched recipient.
func (s *Service) PrepareRoomPresenceContextsWithIntent(ctx context.Context, roomID string, agentActorIDs []string, intent RoomPresenceIntent) (int, error) {
	recipients, err := s.queries.ListRoomPresenceRecipients(ctx, roomID)
	if err != nil {
		return 0, err
	}
	keys := make([]string, 0, len(recipients))
	for _, recipient := range recipients {
		if agentActorIDs == nil || slices.Contains(agentActorIDs, recipient.AgentActorID) {
			keys = append(keys, recipient.ContextKey)
		}
	}
	if len(keys) == 0 {
		return 0, nil
	}
	matchedCount := len(keys)
	keys, err = s.queries.ListPresencePreparableContextKeys(ctx, keys)
	if err != nil {
		return 0, err
	}
	if intent == RoomPresenceIntentCompose && matchedCount != 1 {
		intent = RoomPresenceIntentBrowse
	}
	return notifyRoomPresenceContexts(ctx, s.presenceNotifyDB(), roomID, keys, intent, s.logger), nil
}

func notifyRoomPresenceContexts(ctx context.Context, db roomPresenceExec, roomID string, keys []string, intent RoomPresenceIntent, logger *slog.Logger) int {
	useCompose := intent == RoomPresenceIntentCompose && len(keys) == 1
	sent := 0
	for _, key := range keys {
		var err error
		if useCompose {
			err = realtime.NotifyContextPrepareCompose(ctx, db, key)
		} else {
			err = realtime.NotifyContextPrepare(ctx, db, key)
		}
		if err != nil {
			if logger != nil {
				logger.Warn("Room presence hint was not sent", "room_id", roomID, "error", err)
			}
			continue
		}
		sent++
	}
	return sent
}

func messageSearchRoomModel(item store.SearchTenantMessagesForAccountRow) httpapi.MessageSearchRoom {
	room := httpapi.MessageSearchRoom{Id: item.RoomID, Kind: httpapi.RoomKindRoom, Name: item.RoomName}
	switch {
	case item.IsThread:
		room.Kind = httpapi.RoomKindThread
		parentRoomID, rootMessageID := item.ParentRoomID, item.RootMessageID
		room.ParentRoomId = &parentRoomID
		room.RootMessageId = &rootMessageID
	case item.IsDirect:
		room.Kind = httpapi.RoomKindDirect
		if item.DirectPeerDisplayName != "" {
			room.Name = item.DirectPeerDisplayName
		}
	}
	if item.RoomArchivedAt.Valid {
		archivedAt := item.RoomArchivedAt.Time
		room.ArchivedAt = &archivedAt
	}
	if item.ChannelKind != "" {
		channel := item.ChannelKind
		room.Channel = &channel
	}
	return room
}

// AuthorizedRoom reads a Room the Account can see. It reports pgx.ErrNoRows
// otherwise.
func (s *Service) AuthorizedRoom(ctx context.Context, accountID, roomID string) (store.Room, error) {
	return s.queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
}

func (s *Service) loadTenantRoomActivity(ctx context.Context, accountID, tenantID string) (httpapi.TenantRoomActivity, error) {
	var (
		workingIDs []string
		failedRows []store.ListFailedRoomRunsForTenantAccountRow
		taskRows   []store.ListTenantRunningTasksRow
	)
	g, groupCtx := errgroup.WithContext(ctx)
	g.Go(func() error {
		var err error
		workingIDs, err = s.queries.ListRunningRoomIDsForTenantAccount(groupCtx, store.ListRunningRoomIDsForTenantAccountParams{
			TenantID:  tenantID,
			AccountID: accountID,
		})
		if err != nil {
			return internal("load Room activity", err)
		}
		return nil
	})
	g.Go(func() error {
		var err error
		failedRows, err = s.queries.ListFailedRoomRunsForTenantAccount(groupCtx, store.ListFailedRoomRunsForTenantAccountParams{
			TenantID:  tenantID,
			AccountID: accountID,
		})
		if err != nil {
			return internal("load failed Room activity", err)
		}
		return nil
	})
	g.Go(func() error {
		var err error
		taskRows, err = s.queries.ListTenantRunningTasks(groupCtx, store.ListTenantRunningTasksParams{
			TenantID:  tenantID,
			AccountID: accountID,
		})
		if err != nil {
			return internal("load running Tasks activity", err)
		}
		return nil
	})
	if err := g.Wait(); err != nil {
		return httpapi.TenantRoomActivity{}, err
	}
	// LingerX: optional UI-ring enrichment for active shell/python tools;
	// non-canceled lookup failures degrade gracefully instead of failing GET.
	var openActivityRows []store.ListRunningRoomOpenActivitiesForTenantAccountRow
	if len(workingIDs) > 0 {
		var err error
		openActivityRows, err = s.queries.ListRunningRoomOpenActivitiesForTenantAccount(ctx, store.ListRunningRoomOpenActivitiesForTenantAccountParams{
			TenantID:  tenantID,
			AccountID: accountID,
			RoomIds:   workingIDs,
		})
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return httpapi.TenantRoomActivity{}, internal("load running Room tool activities", err)
			}
			if s.logger != nil {
				s.logger.WarnContext(ctx, "degrade tenant room activity: open tool activity lookup failed",
					"tenant_id", tenantID,
					"running_room_count", len(workingIDs),
					"error", err,
				)
			}
			openActivityRows = nil
		}
	}
	return buildTenantRoomActivity(workingIDs, failedRows, taskRows, openActivityRows), nil
}

// tenantRoomActivity runs the core activity queries sequentially so callers
// bound to a single-connection pgx.Tx (such as requireIdleSideChat under
// LockTenantDeliveryRooms) never issue concurrent queries or optional UI-ring
// enrichment lookups while holding transaction locks.
func tenantRoomActivity(ctx context.Context, queries *store.Queries, accountID, tenantID string) (httpapi.TenantRoomActivity, error) {
	workingIDs, err := queries.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{TenantID: tenantID, AccountID: accountID})
	if err != nil {
		return httpapi.TenantRoomActivity{}, internal("load Room activity", err)
	}
	failedRows, err := queries.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{TenantID: tenantID, AccountID: accountID})
	if err != nil {
		return httpapi.TenantRoomActivity{}, internal("load failed Room activity", err)
	}
	taskRows, err := queries.ListTenantRunningTasks(ctx, store.ListTenantRunningTasksParams{TenantID: tenantID, AccountID: accountID})
	if err != nil {
		return httpapi.TenantRoomActivity{}, internal("load running Tasks activity", err)
	}
	return buildTenantRoomActivity(workingIDs, failedRows, taskRows, nil), nil
}

func buildTenantRoomActivity(
	workingIDs []string,
	failedRows []store.ListFailedRoomRunsForTenantAccountRow,
	taskRows []store.ListTenantRunningTasksRow,
	openActivityRows []store.ListRunningRoomOpenActivitiesForTenantAccountRow,
) httpapi.TenantRoomActivity {
	failedIDs, failedRooms := tenantFailedRoomModels(failedRows, workingIDs)
	runningTasks := tenantRunningTaskModels(taskRows)
	activity := httpapi.TenantRoomActivity{
		RunningRoomIds: workingIDs,
		FailedRoomIds:  failedIDs,
		FailedRooms:    &failedRooms,
		RunningTasks:   &runningTasks,
	}
	if roomActivities := DeriveRunningRoomActivities(openActivityRows, workingIDs); len(roomActivities) > 0 {
		activity.RunningRoomActivities = &roomActivities
	}
	return activity
}

// DismissTenantFailedRoomRuns idempotently persists per-Human dismissals for
// exact failed Local Run IDs visible to the caller in tenantID. Every requested
// Run must belong to a non-deleted Room in tenantID where the caller is an
// active participating member (and owner for /btw cabins), otherwise it returns
// pgx.ErrNoRows without persisting any rows.
func (s *Service) DismissTenantFailedRoomRuns(ctx context.Context, accountID, tenantID string, rawRunIDs []string) (int32, error) {
	runIDs, err := NormalizeDismissFailedRunIDs(rawRunIDs)
	if err != nil {
		return 0, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, internal("begin failed Run dismissal transaction", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	authorized, err := queries.ResolveAuthorizedFailedRunsForDismissal(ctx, store.ResolveAuthorizedFailedRunsForDismissalParams{
		TenantID:  tenantID,
		AccountID: accountID,
		RunIds:    runIDs,
	})
	if err != nil {
		return 0, internal("authorize failed Runs for dismissal", err)
	}
	if len(authorized) != len(runIDs) {
		return 0, pgx.ErrNoRows
	}
	actorID := authorized[0].CallerActorID
	inserted, err := queries.InsertHumanDismissedFailedRuns(ctx, store.InsertHumanDismissedFailedRunsParams{
		TenantID: tenantID,
		ActorID:  actorID,
		RunIds:   runIDs,
	})
	if err != nil {
		return 0, internal("persist failed Run dismissals", err)
	}
	if inserted > 0 {
		roomIDSet := make(map[string]struct{}, len(authorized)*2)
		for _, row := range authorized {
			roomIDSet[row.RoomID] = struct{}{}
			if statusRoomID := strings.TrimSpace(row.StatusRoomID); statusRoomID != "" {
				roomIDSet[statusRoomID] = struct{}{}
			}
		}
		roomIDs := make([]string, 0, len(roomIDSet))
		for roomID := range roomIDSet {
			roomIDs = append(roomIDs, roomID)
		}
		slices.Sort(roomIDs)
		for _, roomID := range roomIDs {
			if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
				TenantID: tenantID,
				Resource: realtime.InvalidateRoomRunStatus,
				ID:       roomID,
			}); err != nil {
				return 0, internal("publish failed Run dismissal invalidation", err)
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, internal("commit failed Run dismissals", err)
	}
	return int32(inserted), nil
}

// RoomRunForControl finds the Run runID names in the Room after the Account's
// Room access. It reports pgx.ErrNoRows without that access or that Run.
func (s *Service) RoomRunForControl(ctx context.Context, accountID, roomID, runID string) (store.GetRoomRunForControlRow, error) {
	room, err := s.AuthorizedRoom(ctx, accountID, roomID)
	if err != nil {
		return store.GetRoomRunForControlRow{}, err
	}
	row, err := s.queries.GetRoomRunForControl(ctx, store.GetRoomRunForControlParams{RoomID: roomID, TenantID: room.TenantID, RunID: runID})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.GetRoomRunForControlRow{}, err
	}
	if err != nil {
		return store.GetRoomRunForControlRow{}, internal("load Room execution", err)
	}
	return row, nil
}

// RoomBackgroundTasks lists the visible Tasks still running for this Room, for
// the indicator above the composer: what its Meta delegated and what Live started.
func (s *Service) RoomBackgroundTasks(ctx context.Context, accountID, roomID string) ([]httpapi.RoomBackgroundTask, error) {
	room, err := s.AuthorizedRoom(ctx, accountID, roomID)
	if err != nil {
		return nil, err
	}
	var (
		visible     []store.ListRoomVisibleBackgroundTasksRow
		eventsByRun map[string][]store.ListBackgroundTaskRunLiveEventsRow
	)
	// Read the active Tasks and their presentation events in one repeatable-read
	// snapshot so Run lifecycles and event ordinals stay mutually consistent.
	if err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	}, func(tx pgx.Tx) error {
		queries := store.New(tx)
		rows, err := queries.ListRoomVisibleBackgroundTasks(ctx, store.ListRoomVisibleBackgroundTasksParams{
			RoomID: roomID, TenantID: room.TenantID,
		})
		if err != nil {
			return internal("load Room background Tasks", err)
		}
		visible = rows
		runIDs := make([]string, 0, len(rows))
		for _, row := range rows {
			if row.TaskExecutionStatus != "waiting_for_approval" && row.ActiveRunID != "" {
				runIDs = append(runIDs, row.ActiveRunID)
			}
		}
		eventsByRun = make(map[string][]store.ListBackgroundTaskRunLiveEventsRow, len(runIDs))
		if len(runIDs) > 0 {
			eventRows, err := queries.ListBackgroundTaskRunLiveEvents(ctx, runIDs)
			if err != nil {
				return internal("load Room background Task status", err)
			}
			for _, event := range eventRows {
				eventsByRun[event.LocalRunID] = append(eventsByRun[event.LocalRunID], event)
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	items := make([]httpapi.RoomBackgroundTask, 0, len(visible))
	for _, row := range visible {
		live := deriveBackgroundTaskLiveStatus(row.TaskExecutionStatus, row.ActiveRunStatus, eventsByRun[row.ActiveRunID])
		status := live.Status
		var activeRunID *string
		if row.ActiveRunID != "" {
			id := row.ActiveRunID
			activeRunID = &id
		}
		items = append(items, httpapi.RoomBackgroundTask{
			Id:            row.ID,
			Title:         row.Title,
			Requirement:   row.Description,
			CreatedAt:     row.CreatedAt.Time,
			Status:        &status,
			ActiveRunId:   activeRunID,
			EventOrdinal:  live.EventOrdinal,
			QueueAhead:    live.QueueAhead,
			ActivityPhase: live.ActivityPhase,
			ActivityKind:  live.ActivityKind,
		})
	}
	return items, nil
}

// RoomEventPage is one page of a Room's event log.
type RoomEventPage = roomEventPage

// ListRoomEvents reads the Room's events after a sequence, up to the
// watermark taken first. It reports pgx.ErrNoRows without Room access.
func (s *Service) ListRoomEvents(ctx context.Context, accountID, roomID string, after int64, limit int32) (RoomEventPage, error) {
	latest, err := s.queries.GetRoomEventWatermarkForAccount(ctx, store.GetRoomEventWatermarkForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return roomEventPage{}, err
	}
	rows, err := s.queries.ListRoomEventsForAccount(ctx, store.ListRoomEventsForAccountParams{
		RoomID: roomID, AccountID: textValue(accountID), RoomSeq: after, RoomSeq_2: latest, Limit: limit + 1,
	})
	if err != nil {
		return roomEventPage{}, internal("list room events", err)
	}
	hasMore := len(rows) > int(limit)
	if hasMore {
		rows = rows[:limit]
	}
	items := make([]roomEventEnvelope, 0, len(rows))
	for _, row := range rows {
		items = append(items, eventEnvelope(row))
	}
	return roomEventPage{Items: items, LatestRoomSeq: latest, HasMore: hasMore}, nil
}

// ListRoomMembers reads one page of a Room's members. It reports
// pgx.ErrNoRows without Room access.
func (s *Service) ListRoomMembers(ctx context.Context, accountID, roomID string, page Page) (httpapi.RoomMemberPage, error) {
	authority, err := s.queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.RoomMemberPage{}, err
	}
	rows, err := s.queries.ListRoomMembersForAccount(ctx, store.ListRoomMembersForAccountParams{
		AccountID: accountID, RoomID: roomID, Cursor: page.Cursor, PageLimit: page.Limit + 1,
	})
	if err != nil {
		return httpapi.RoomMemberPage{}, internal("list room members", err)
	}
	hasMore := len(rows) > int(page.Limit)
	if hasMore {
		rows = rows[:page.Limit]
	}
	items := make([]httpapi.RoomMember, 0, len(rows))
	for _, row := range rows {
		items = append(items, listRoomMemberModel(row, roomID))
	}
	nextCursor := ""
	if len(rows) > 0 {
		nextCursor = rows[len(rows)-1].ActorID
	}
	return httpapi.RoomMemberPage{Items: items, Page: pageMeta(hasMore, nextCursor), SnapshotRoomSeq: &authority.NextRoomSeq}, nil
}

// ErrMessageReactionUnsupported reports a Message kind that takes no Reactions.
var ErrMessageReactionUnsupported = errors.New("message does not support Reactions")

// MutateMessageReaction puts or removes the Human's official Reaction on a
// Message. It reports pgx.ErrNoRows without Message access.
func (s *Service) MutateMessageReaction(ctx context.Context, accountID, roomID, messageID, reactionID string, put bool) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return internal("begin Message Reaction transaction", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	authority, err := queries.GetHumanMessageReactionAuthority(ctx, store.GetHumanMessageReactionAuthorityParams{
		AccountID: accountID, MessageID: messageID, RoomID: roomID,
	})
	if err != nil {
		return err
	}
	if !authority.Supported {
		return ErrMessageReactionUnsupported
	}
	err = messagereaction.Apply(ctx, queries, messagereaction.Mutation{
		TenantID: authority.TenantID, RoomID: authority.RoomID, MessageID: authority.MessageID,
		ActorID: authority.ActorID, ReactionID: reactionID, Put: put,
	})
	if errors.Is(err, messagereaction.ErrCapacity) {
		return err
	}
	if err != nil {
		return internal("apply Message Reaction", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return internal("commit Message Reaction", err)
	}
	return nil
}

// ErrAttachmentUploadNotFound reports an upload the Human cannot reach.
var ErrAttachmentUploadNotFound = errors.New("message attachment upload was not found")

// CancelMessageAttachmentUpload deletes an unattached upload of the Human in
// the Room.
func (s *Service) CancelMessageAttachmentUpload(ctx context.Context, accountID, roomID, uploadID string) error {
	credential, err := s.messageAttachmentUpload(ctx, accountID, roomID, uploadID)
	if err != nil {
		return err
	}
	deleted, err := s.deleteUnattachedMessageAttachmentObject(ctx, credential.TenantID, credential.ObjectKey)
	if err != nil {
		return internal("cancel message attachment", err)
	}
	if !deleted {
		return ErrAttachmentUploadUnavailable
	}
	return nil
}

// searchTenantMessagesParams builds the sqlc arguments for one search page.
// SearchMessages asks for one row beyond the limit to tell whether more follow.
func searchTenantMessagesParams(accountID, tenantID, query, roomID, cursor string, limit int32) store.SearchTenantMessagesForAccountParams {
	return store.SearchTenantMessagesForAccountParams{
		AccountID: accountID, TenantID: tenantID, RoomID: roomID,
		Query: query, Cursor: cursor, PageLimit: limit,
	}
}

// OpenMessageAttachmentUpload reads an upload of the Human in the Room.
func (s *Service) OpenMessageAttachmentUpload(ctx context.Context, accountID, roomID, uploadID string) (io.ReadCloser, error) {
	credential, err := s.messageAttachmentUpload(ctx, accountID, roomID, uploadID)
	if err != nil {
		return nil, err
	}
	content, err := s.artifacts.Open(ctx, credential.ObjectKey)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrAttachmentUploadUnavailable
	}
	if err != nil {
		return nil, internal("open message attachment", err)
	}
	return content, nil
}

func (s *Service) messageAttachmentUpload(ctx context.Context, accountID, roomID, uploadID string) (messageAttachmentCredential, error) {
	room, err := s.queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return messageAttachmentCredential{}, ErrAttachmentUploadNotFound
		}
		return messageAttachmentCredential{}, internal("authorize message attachment upload", err)
	}
	actor, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{TenantID: room.TenantID, AccountID: textValue(accountID)})
	if err != nil {
		return messageAttachmentCredential{}, internal("resolve attachment uploader", err)
	}
	credential, ok := s.verifyMessageAttachmentCredential(uploadID, room, actor.ID)
	if !ok {
		return messageAttachmentCredential{}, ErrAttachmentUploadUnavailable
	}
	return credential, nil
}

// SearchMessages finds conversation Messages whose body contains query,
// newest first, in Rooms the Account can read today. An empty roomID searches
// every readable Room; a Room the Account cannot read matches nothing, so the
// result never reveals that Room. Hits carry the plain Message model without
// card, attachment or thread hydration. A search stopped at its statement
// timeout returns the database error, which keywordsearch.TimedOut recognizes.
func (s *Service) SearchMessages(ctx context.Context, accountID, tenantID, query, roomID string, page Page) (httpapi.MessageSearchPage, error) {
	var items []store.SearchTenantMessagesForAccountRow
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		queries := store.New(tx)
		if err := queries.LimitSearchStatementTime(ctx); err != nil {
			return err
		}
		var err error
		items, err = queries.SearchTenantMessagesForAccount(ctx, searchTenantMessagesParams(accountID, tenantID, query, roomID, page.Cursor, page.Limit+1))
		return err
	})
	if err != nil {
		return httpapi.MessageSearchPage{}, err
	}
	hasMore := len(items) > int(page.Limit)
	if hasMore {
		items = items[:page.Limit]
	}
	hits := make([]httpapi.MessageSearchHit, 0, len(items))
	for _, item := range items {
		author := store.Actor{
			ID: item.AuthorActorID, TenantID: item.TenantID, Kind: item.AuthorKind,
			DisplayName: item.AuthorDisplayName, AccountID: item.AuthorAccountID,
			Handle: item.AuthorHandle, CreatedAt: item.AuthorCreatedAt,
		}
		model, err := messageModel(item.ID, item.TenantID, item.RoomID, item.RoomSeq, item.Body, item.Segments, item.MessageKind, item.DeliveryMode, item.CardContextMessageID, item.ReplyToMessageID, item.CardTitle, item.CardKind, item.MentionEveryone, item.CreatedAt, author)
		if err != nil {
			return httpapi.MessageSearchPage{}, internal("decode message content", err)
		}
		hits = append(hits, httpapi.MessageSearchHit{Message: model, Room: messageSearchRoomModel(item)})
	}
	lastID := ""
	if len(items) > 0 {
		lastID = items[len(items)-1].ID
	}
	return httpapi.MessageSearchPage{Items: hits, Page: pageMeta(hasMore, lastID)}, nil
}

// RoomEventEnvelope is one Room Event as the Human event stream sends it.
type RoomEventEnvelope = roomEventEnvelope

// RoomEventWatermarks returns the latest Room Event sequence of each listed
// Room the Account can read; an unreadable Room is absent.
func (s *Service) RoomEventWatermarks(ctx context.Context, accountID string, roomIDs []string) (map[string]int64, error) {
	rows, err := s.queries.ListRoomEventWatermarksForAccount(ctx, store.ListRoomEventWatermarksForAccountParams{
		RoomIds: roomIDs, AccountID: accountID,
	})
	if err != nil {
		return nil, err
	}
	latest := make(map[string]int64, len(rows))
	for _, row := range rows {
		latest[row.RoomID] = row.LatestRoomSeq
	}
	return latest, nil
}

// RoomEventsThrough reads up to limit Room Events after one sequence and
// through another that the Account can read.
func (s *Service) RoomEventsThrough(ctx context.Context, accountID, roomID string, after, through int64, limit int32) ([]RoomEventEnvelope, error) {
	rows, err := s.queries.ListRoomEventsForAccount(ctx, store.ListRoomEventsForAccountParams{
		RoomID: roomID, AccountID: textValue(accountID), RoomSeq: after, RoomSeq_2: through, Limit: limit,
	})
	if err != nil {
		return nil, err
	}
	items := make([]RoomEventEnvelope, 0, len(rows))
	for _, row := range rows {
		items = append(items, eventEnvelope(row))
	}
	return items, nil
}

// RoomRealtimeVisibility describes a Room's Tenant and whether realtime hints
// for that Room are restricted to a single /btw cabin owner Account.
type RoomRealtimeVisibility struct {
	TenantID          string
	IsBtw             bool
	BtwOwnerAccountID string
}

// RoomTenants returns the Tenant of each listed Room that still exists.
func (s *Service) RoomTenants(ctx context.Context, roomIDs []string) (map[string]string, error) {
	rows, err := s.queries.ListRoomTenants(ctx, roomIDs)
	if err != nil {
		return nil, err
	}
	tenants := make(map[string]string, len(rows))
	for _, row := range rows {
		tenants[row.ID] = row.TenantID
	}
	return tenants, nil
}

// RoomRealtimeVisibilities returns Tenant and /btw owner visibility for each
// listed Room that still exists.
func (s *Service) RoomRealtimeVisibilities(ctx context.Context, roomIDs []string) (map[string]RoomRealtimeVisibility, error) {
	rows, err := s.queries.ListRoomRealtimeVisibilities(ctx, roomIDs)
	if err != nil {
		return nil, err
	}
	visibilities := make(map[string]RoomRealtimeVisibility, len(rows))
	for _, row := range rows {
		visibilities[row.ID] = RoomRealtimeVisibility{
			TenantID:          row.TenantID,
			IsBtw:             row.IsBtw,
			BtwOwnerAccountID: row.BtwOwnerAccountID,
		}
	}
	return visibilities, nil
}
