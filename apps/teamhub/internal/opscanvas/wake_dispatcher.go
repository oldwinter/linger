package opscanvas

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RoutineRunner triggers a Room Routine immediately on behalf of the rule owner
// when a queue-after predecessor completes.
type RoutineRunner func(ctx context.Context, tenantID, accountID, humanActorID, routineID, idempotencyKey string, requestHash []byte) error

// WakeDispatcherConfig configures the production queue-after WakeDispatcher.
type WakeDispatcherConfig struct {
	Pool           *pgxpool.Pool
	RoutineRunner  RoutineRunner
	EventPublisher EventPublisher
	Logger         *slog.Logger
}

// WakeDispatcher translates an OpsCanvas WakeEvent into a real TeamHub wake
// action (agent_runtime handoff message for tasks/agents/rooms, RunNow for
// automations, and durable realtime invalidation). Any transient delivery error
// is returned so the queue-after engine leaves the rule in ready state for retry.
type WakeDispatcher struct {
	pool          *pgxpool.Pool
	routineRunner RoutineRunner
	publisher     EventPublisher
	logger        *slog.Logger
}

// NewWakeDispatcher constructs a production WakeDispatcher.
func NewWakeDispatcher(cfg WakeDispatcherConfig) *WakeDispatcher {
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &WakeDispatcher{
		pool:          cfg.Pool,
		routineRunner: cfg.RoutineRunner,
		publisher:     cfg.EventPublisher,
		logger:        logger,
	}
}

// Dispatch executes the downstream wake action for event.QueuedNodeID.
func (d *WakeDispatcher) Dispatch(ctx context.Context, event WakeEvent) error {
	if d == nil {
		return fmt.Errorf("%w: wake dispatcher is nil", ErrUnavailable)
	}
	kindStr, rawID, ok := strings.Cut(strings.TrimSpace(event.QueuedNodeID), ":")
	if !ok || rawID == "" {
		return fmt.Errorf("%w: malformed queuedNodeId %q", ErrInvalidInput, event.QueuedNodeID)
	}

	switch NodeKind(kindStr) {
	case NodeKindAutomation:
		return d.dispatchAutomation(ctx, event, rawID)
	case NodeKindTask:
		return d.dispatchTask(ctx, event, rawID)
	case NodeKindAgent:
		return d.dispatchAgent(ctx, event, rawID)
	case NodeKindRoom, NodeKindSideChat:
		return d.dispatchRoom(ctx, event, rawID)
	default:
		if d.publisher != nil {
			d.publisher(ctx, event.TenantID)
		}
		return nil
	}
}

func (d *WakeDispatcher) dispatchAutomation(ctx context.Context, event WakeEvent, routineID string) error {
	if d.routineRunner == nil {
		return fmt.Errorf("%w: routine runner is not configured for automation wake", ErrUnavailable)
	}
	key := "opscanvas-wake:" + event.RuleID
	sum := sha256.Sum256([]byte(event.TenantID + "\x00" + event.RuleID + "\x00" + routineID))
	if err := d.routineRunner(ctx, event.TenantID, event.AccountID, event.HumanActorID, routineID, key, sum[:]); err != nil {
		return fmt.Errorf("trigger queued automation %s: %w", routineID, err)
	}
	if d.publisher != nil {
		d.publisher(ctx, event.TenantID)
	}
	return nil
}

func (d *WakeDispatcher) dispatchTask(ctx context.Context, event WakeEvent, taskID string) error {
	if d.pool == nil {
		return fmt.Errorf("%w: database pool is not configured for task wake", ErrUnavailable)
	}
	tx, err := d.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin task wake tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		number         int64
		title          string
		state          string
		archived       bool
		createdByActor string
	)
	err = tx.QueryRow(ctx, `
SELECT number, title, state, (archived_at IS NOT NULL)::boolean, created_by_actor_id
FROM work_items
WHERE tenant_id = $1 AND id = $2`, event.TenantID, taskID).Scan(&number, &title, &state, &archived, &createdByActor)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load queued task %s: %w", taskID, err)
	}
	if archived || state == "resolved" {
		return nil
	}

	queries := store.New(tx)
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		authorID = createdByActor
	}

	// Resolve an active assigned Agent for the task, if any.
	var agentActorID string
	_ = tx.QueryRow(ctx, `
SELECT a.actor_id
FROM work_item_assignments a
JOIN agent_registrations reg
  ON reg.actor_id = a.actor_id
 AND reg.tenant_id = $1
 AND reg.status = 'active'
WHERE a.work_item_id = $2
ORDER BY a.assigned_at ASC, a.actor_id ASC
LIMIT 1`, event.TenantID, taskID).Scan(&agentActorID)

	// Prefer the task's work room, then origin room, then the agent's direct room.
	var roomID string
	_ = tx.QueryRow(ctx, `
SELECT l.room_id
FROM work_item_room_links l
JOIN rooms rm ON rm.id = l.room_id
WHERE l.tenant_id = $1
  AND l.work_item_id = $2
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
ORDER BY (l.link_type = 'work') DESC, l.created_at ASC
LIMIT 1`, event.TenantID, taskID).Scan(&roomID)

	if roomID == "" && agentActorID != "" {
		roomID = lookupDirectOrSharedRoomTx(ctx, tx, event.TenantID, agentActorID, authorID)
	}

	if agentActorID != "" && roomID != "" && authorID != "" {
		if wakeErr := publishAgentRuntimeWakeTx(ctx, queries, event.TenantID, roomID, authorID, agentActorID, formatWakeMessage(event, fmt.Sprintf("Task #%d (%s)", number, SanitizeSingleLine(title, 80)))); wakeErr != nil {
			return wakeErr
		}
	}

	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: event.TenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       event.TenantID,
	}); err != nil {
		return fmt.Errorf("invalidate work items on task wake: %w", err)
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: event.TenantID,
		Resource: realtime.InvalidateOpsCanvas,
		ID:       event.TenantID,
	}); err != nil {
		return fmt.Errorf("invalidate ops canvas on task wake: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit task wake tx: %w", err)
	}
	return nil
}

func (d *WakeDispatcher) dispatchAgent(ctx context.Context, event WakeEvent, agentActorID string) error {
	if d.pool == nil {
		return fmt.Errorf("%w: database pool is not configured for agent wake", ErrUnavailable)
	}
	tx, err := d.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin agent wake tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var status string
	err = tx.QueryRow(ctx, `
SELECT status
FROM agent_registrations
WHERE tenant_id = $1 AND actor_id = $2`, event.TenantID, agentActorID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) || status != "active" {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load queued agent %s: %w", agentActorID, err)
	}

	queries := store.New(tx)
	authorID := strings.TrimSpace(event.HumanActorID)
	roomID := lookupDirectOrSharedRoomTx(ctx, tx, event.TenantID, agentActorID, authorID)
	if roomID != "" && authorID != "" {
		if wakeErr := publishAgentRuntimeWakeTx(ctx, queries, event.TenantID, roomID, authorID, agentActorID, formatWakeMessage(event, "Queued agent work")); wakeErr != nil {
			return wakeErr
		}
	}

	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: event.TenantID,
		Resource: realtime.InvalidateAgents,
		ID:       event.TenantID,
	}); err != nil {
		return fmt.Errorf("invalidate agents on agent wake: %w", err)
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: event.TenantID,
		Resource: realtime.InvalidateOpsCanvas,
		ID:       event.TenantID,
	}); err != nil {
		return fmt.Errorf("invalidate ops canvas on agent wake: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit agent wake tx: %w", err)
	}
	return nil
}

func (d *WakeDispatcher) dispatchRoom(ctx context.Context, event WakeEvent, roomID string) error {
	if d.pool == nil {
		return fmt.Errorf("%w: database pool is not configured for room wake", ErrUnavailable)
	}
	tx, err := d.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin room wake tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		directAgentID string
		archived      bool
	)
	err = tx.QueryRow(ctx, `
SELECT coalesce(direct_agent_actor_id, '')::text, (archived_at IS NOT NULL)::boolean
FROM rooms
WHERE tenant_id = $1
  AND id = $2
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL`, event.TenantID, roomID).Scan(&directAgentID, &archived)
	if errors.Is(err, pgx.ErrNoRows) || archived {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load queued room %s: %w", roomID, err)
	}

	agentActorID := directAgentID
	if agentActorID == "" {
		_ = tx.QueryRow(ctx, `
SELECT m.actor_id
FROM active_room_members m
JOIN agent_registrations reg
  ON reg.actor_id = m.actor_id
 AND reg.tenant_id = $1
 AND reg.status = 'active'
WHERE m.room_id = $2
ORDER BY m.actor_id ASC
LIMIT 1`, event.TenantID, roomID).Scan(&agentActorID)
	}

	queries := store.New(tx)
	authorID := strings.TrimSpace(event.HumanActorID)
	if agentActorID != "" && authorID != "" {
		if wakeErr := publishAgentRuntimeWakeTx(ctx, queries, event.TenantID, roomID, authorID, agentActorID, formatWakeMessage(event, "Queued room handoff")); wakeErr != nil {
			return wakeErr
		}
	}

	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: event.TenantID,
		Resource: realtime.InvalidateOpsCanvas,
		ID:       event.TenantID,
	}); err != nil {
		return fmt.Errorf("invalidate ops canvas on room wake: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit room wake tx: %w", err)
	}
	return nil
}

func lookupDirectOrSharedRoomTx(ctx context.Context, tx pgx.Tx, tenantID, agentActorID, humanActorID string) string {
	var roomID string
	if humanActorID != "" {
		_ = tx.QueryRow(ctx, `
SELECT id
FROM rooms
WHERE tenant_id = $1
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL
  AND archived_at IS NULL
  AND direct_agent_actor_id = $2
  AND direct_human_actor_id = $3
ORDER BY updated_at DESC, id ASC
LIMIT 1`, tenantID, agentActorID, humanActorID).Scan(&roomID)
		if roomID != "" {
			return roomID
		}
		_ = tx.QueryRow(ctx, `
SELECT rm.id
FROM rooms rm
JOIN active_room_members m_agent ON m_agent.room_id = rm.id AND m_agent.actor_id = $2
JOIN active_room_members m_human ON m_human.room_id = rm.id AND m_human.actor_id = $3
WHERE rm.tenant_id = $1
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
ORDER BY rm.updated_at DESC, rm.id ASC
LIMIT 1`, tenantID, agentActorID, humanActorID).Scan(&roomID)
	}
	return roomID
}

func publishAgentRuntimeWakeTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID, authorActorID, agentActorID, text string,
) error {
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: authorActorID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load wake author actor %s: %w", authorActorID, err)
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load wake target agent %s: %w", agentActorID, err)
	}
	persisted, err := messagecreation.CardHandoff(ctx, queries, messagecreation.Draft{
		TenantID:     tenantID,
		RoomID:       roomID,
		Author:       author,
		DeliveryMode: "queue",
	}, agent, text)
	if err != nil {
		return fmt.Errorf("persist queue-after wake message: %w", err)
	}
	if _, err := messagecreation.Publish(ctx, queries, persisted); err != nil {
		return fmt.Errorf("publish queue-after wake message: %w", err)
	}
	return nil
}

func formatWakeMessage(event WakeEvent, targetLabel string) string {
	base := fmt.Sprintf(" [Ops Canvas queue-after] Predecessor %s completed; %s is now ready to start.",
		SanitizeSingleLine(event.WaitForNodeID, MaxNodeIDLength),
		SanitizeSingleLine(targetLabel, 120),
	)
	if note := SanitizeSingleLine(event.Note, 200); note != "" {
		base += " Note: " + note
	}
	return base
}
