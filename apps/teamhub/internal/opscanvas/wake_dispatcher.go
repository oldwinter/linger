package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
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
	backend        wakeStoreBackend
}

type wakeTaskMeta struct {
	Found          bool
	Number         int64
	Title          string
	State          string
	Archived       bool
	CreatedByActor string
	AgentActorID   string
}

type wakeRoomMeta struct {
	Found            bool
	Archived         bool
	MembershipRoomID string
	SideChatKind     string
	OwnerHumanID     string
	DirectAgentID    string
}

// wakeStoreBackend abstracts the transactional database queries and message
// publication performed by WakeDispatcher so production PostgreSQL execution
// and pure-Go authorization unit tests execute the exact same dispatch rules.
type wakeStoreBackend interface {
	WithTx(ctx context.Context, fn func(tx wakeTx) error) error
}

type wakeTx interface {
	LoadTaskMeta(ctx context.Context, tenantID, taskID string) (wakeTaskMeta, error)
	FindAuthorizedTaskRoom(ctx context.Context, tenantID, taskID, humanActorID, agentActorID string) (string, error)
	HasAuthorizedTaskAccess(ctx context.Context, tenantID, taskID, humanActorID string) (bool, error)
	IsAgentActive(ctx context.Context, tenantID, agentActorID string) (bool, error)
	LookupAuthorizedSharedRoom(ctx context.Context, tenantID, agentActorID, humanActorID string) (string, error)
	LoadRoomMeta(ctx context.Context, tenantID, roomID string) (wakeRoomMeta, error)
	IsParticipatingMember(ctx context.Context, tenantID, roomID, actorID string) (bool, error)
	FindParticipatingRoomAgent(ctx context.Context, tenantID, roomID, directAgentID string) (string, error)
	LockHandoffDispatch(ctx context.Context, tenantID, wireID, operationID string) error
	LookupCommittedHandoffMessage(ctx context.Context, tenantID, messageID string) (HandoffDispatchReceipt, bool, error)
	PublishAuthorizedAgentWake(ctx context.Context, tenantID, roomID, humanActorID, agentActorID, text string) (string, error)
	PublishAuthorizedAgentWakeWithID(ctx context.Context, tenantID, roomID, humanActorID, agentActorID, text, messageID string) (string, time.Time, error)
	Invalidate(ctx context.Context, tenantID, resource string) error
}

// WakeDispatcher translates an OpsCanvas WakeEvent into a real TeamHub wake
// action (authorized agent_runtime handoff message for tasks/agents/rooms,
// idempotent RunNow for automations, and durable realtime invalidation).
// Any authorization failure or transient delivery error is returned so the
// queue-after engine never silently swallows failures or marks unauthorized
// deliveries as dispatched.
type WakeDispatcher struct {
	pool          *pgxpool.Pool
	backend       wakeStoreBackend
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
	backend := cfg.backend
	if backend == nil && cfg.Pool != nil {
		backend = &pgWakeBackend{pool: cfg.Pool}
	}
	return &WakeDispatcher{
		pool:          cfg.Pool,
		backend:       backend,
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
	if d.backend == nil {
		return fmt.Errorf("%w: database pool is not configured for task wake", ErrUnavailable)
	}
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		return fmt.Errorf("%w: missing human actor identity for task wake", ErrWakeUnauthorized)
	}

	return d.backend.WithTx(ctx, func(tx wakeTx) error {
		meta, err := tx.LoadTaskMeta(ctx, event.TenantID, taskID)
		if err != nil {
			return fmt.Errorf("load queued task %s: %w", taskID, err)
		}
		if !meta.Found || meta.Archived || meta.State == "resolved" {
			return nil
		}

		if meta.AgentActorID != "" {
			// Select ONLY a room where BOTH event.HumanActorID and the assigned
			// agent are active participating members (preferring an authorized
			// work room, then origin room, then an authorized direct/shared room).
			roomID, err := tx.FindAuthorizedTaskRoom(ctx, event.TenantID, taskID, authorID, meta.AgentActorID)
			if err != nil {
				return fmt.Errorf("resolve authorized room for task %s: %w", taskID, err)
			}
			if roomID == "" {
				allowed, err := tx.HasAuthorizedTaskAccess(ctx, event.TenantID, taskID, authorID)
				if err != nil {
					return fmt.Errorf("verify task access %s: %w", taskID, err)
				}
				if !allowed && meta.CreatedByActor != authorID {
					return fmt.Errorf("%w: actor %s is no longer authorized for task %s", ErrWakeUnauthorized, authorID, taskID)
				}
				roomID, err = tx.LookupAuthorizedSharedRoom(ctx, event.TenantID, meta.AgentActorID, authorID)
				if err != nil {
					return fmt.Errorf("resolve shared room for task %s: %w", taskID, err)
				}
			}
			if roomID == "" {
				return fmt.Errorf("%w: actor %s has no authorized participating room with agent %s for task %s",
					ErrWakeUnauthorized, authorID, meta.AgentActorID, taskID)
			}
			wakeBody := formatWakeMessage(event, fmt.Sprintf("Task #%d (%s)", meta.Number, SanitizeSingleLine(meta.Title, 80)))
			if _, err := tx.PublishAuthorizedAgentWake(ctx, event.TenantID, roomID, authorID, meta.AgentActorID, wakeBody); err != nil {
				return err
			}
		} else {
			allowed, err := tx.HasAuthorizedTaskAccess(ctx, event.TenantID, taskID, authorID)
			if err != nil {
				return fmt.Errorf("verify task access %s: %w", taskID, err)
			}
			if !allowed && meta.CreatedByActor != authorID {
				return fmt.Errorf("%w: actor %s is not authorized for task %s", ErrWakeUnauthorized, authorID, taskID)
			}
		}

		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateWorkItems); err != nil {
			return fmt.Errorf("invalidate work items on task wake: %w", err)
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on task wake: %w", err)
		}
		return nil
	})
}

func (d *WakeDispatcher) dispatchAgent(ctx context.Context, event WakeEvent, agentActorID string) error {
	if d.backend == nil {
		return fmt.Errorf("%w: database pool is not configured for agent wake", ErrUnavailable)
	}
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		return fmt.Errorf("%w: missing human actor identity for agent wake", ErrWakeUnauthorized)
	}

	return d.backend.WithTx(ctx, func(tx wakeTx) error {
		active, err := tx.IsAgentActive(ctx, event.TenantID, agentActorID)
		if err != nil {
			return fmt.Errorf("load queued agent %s: %w", agentActorID, err)
		}
		if !active {
			return fmt.Errorf("%w: agent %s is not active", ErrWakeTargetUnavailable, agentActorID)
		}

		roomID, err := tx.LookupAuthorizedSharedRoom(ctx, event.TenantID, agentActorID, authorID)
		if err != nil {
			return fmt.Errorf("lookup shared room for agent %s: %w", agentActorID, err)
		}
		if roomID == "" {
			return fmt.Errorf("%w: no authorized direct or shared room for agent %s", ErrWakeTargetUnavailable, agentActorID)
		}

		if _, err := tx.PublishAuthorizedAgentWake(ctx, event.TenantID, roomID, authorID, agentActorID, formatWakeMessage(event, "Queued agent work")); err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateAgents); err != nil {
			return fmt.Errorf("invalidate agents on agent wake: %w", err)
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on agent wake: %w", err)
		}
		return nil
	})
}

func (d *WakeDispatcher) dispatchRoom(ctx context.Context, event WakeEvent, roomID string) error {
	if d.backend == nil {
		return fmt.Errorf("%w: database pool is not configured for room wake", ErrUnavailable)
	}
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		return fmt.Errorf("%w: missing human actor identity for room wake", ErrWakeUnauthorized)
	}

	return d.backend.WithTx(ctx, func(tx wakeTx) error {
		meta, err := tx.LoadRoomMeta(ctx, event.TenantID, roomID)
		if err != nil {
			return fmt.Errorf("load queued room %s: %w", roomID, err)
		}
		if !meta.Found || meta.Archived {
			return fmt.Errorf("%w: room %s is unavailable or archived", ErrWakeTargetUnavailable, roomID)
		}
		if meta.SideChatKind == "btw" && meta.OwnerHumanID != authorID {
			return fmt.Errorf("%w: actor %s does not own /btw room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		// Re-verify live room membership and participation at delivery time so
		// an actor removed after rule creation can never inject a wake.
		participating, err := tx.IsParticipatingMember(ctx, event.TenantID, roomID, authorID)
		if err != nil {
			return fmt.Errorf("verify room membership for %s: %w", roomID, err)
		}
		if !participating {
			return fmt.Errorf("%w: actor %s is no longer a participating member of room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		agentActorID, err := tx.FindParticipatingRoomAgent(ctx, event.TenantID, roomID, meta.DirectAgentID)
		if err != nil {
			return fmt.Errorf("find participating agent in room %s: %w", roomID, err)
		}
		if agentActorID != "" {
			if _, err := tx.PublishAuthorizedAgentWake(ctx, event.TenantID, roomID, authorID, agentActorID, formatWakeMessage(event, "Queued room handoff")); err != nil {
				return err
			}
		}

		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on room wake: %w", err)
		}
		return nil
	})
}

type pgWakeBackend struct {
	pool *pgxpool.Pool
}

func (b *pgWakeBackend) WithTx(ctx context.Context, fn func(tx wakeTx) error) error {
	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin wake tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	wtx := &pgWakeTx{tx: tx, queries: store.New(tx)}
	if err := fn(wtx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit wake tx: %w", err)
	}
	return nil
}

type pgWakeTx struct {
	tx      pgx.Tx
	queries *store.Queries
}

func (t *pgWakeTx) LoadTaskMeta(ctx context.Context, tenantID, taskID string) (wakeTaskMeta, error) {
	var meta wakeTaskMeta
	err := t.tx.QueryRow(ctx, `
SELECT number, title, state, (archived_at IS NOT NULL)::boolean, created_by_actor_id
FROM work_items
WHERE tenant_id = $1 AND id = $2`, tenantID, taskID).Scan(
		&meta.Number, &meta.Title, &meta.State, &meta.Archived, &meta.CreatedByActor,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return wakeTaskMeta{}, nil
	}
	if err != nil {
		return wakeTaskMeta{}, err
	}
	meta.Found = true

	var agentID string
	agentErr := t.tx.QueryRow(ctx, `
SELECT a.actor_id
FROM work_item_assignments a
JOIN agent_registrations reg
  ON reg.actor_id = a.actor_id
 AND reg.tenant_id = $1
 AND reg.status = 'active'
WHERE a.work_item_id = $2
ORDER BY a.assigned_at ASC, a.actor_id ASC
LIMIT 1`, tenantID, taskID).Scan(&agentID)
	if agentErr != nil && !errors.Is(agentErr, pgx.ErrNoRows) {
		return wakeTaskMeta{}, agentErr
	}
	meta.AgentActorID = agentID
	return meta, nil
}

func (t *pgWakeTx) FindAuthorizedTaskRoom(ctx context.Context, tenantID, taskID, humanActorID, agentActorID string) (string, error) {
	var roomID string
	err := t.tx.QueryRow(ctx, `
SELECT l.room_id
FROM work_item_room_links l
JOIN rooms rm ON rm.id = l.room_id
JOIN active_room_members m_human
  ON m_human.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_human.tenant_id = $1
 AND m_human.actor_id = $3
JOIN active_room_members m_agent
  ON m_agent.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_agent.tenant_id = $1
 AND m_agent.actor_id = $4
WHERE l.tenant_id = $1
  AND l.work_item_id = $2
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
  AND (rm.side_chat_kind <> 'btw' OR rm.owner_human_actor_id = $3)
  AND room_actor_participating(rm.id, $3)
  AND room_actor_participating(rm.id, $4)
ORDER BY (l.link_type = 'work') DESC, l.created_at ASC
LIMIT 1`, tenantID, taskID, humanActorID, agentActorID).Scan(&roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return roomID, err
}

func (t *pgWakeTx) HasAuthorizedTaskAccess(ctx context.Context, tenantID, taskID, humanActorID string) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1
    FROM work_item_room_links l
    JOIN rooms rm ON rm.id = l.room_id
    JOIN active_room_members m_human
      ON m_human.room_id = COALESCE(rm.parent_room_id, rm.id)
     AND m_human.tenant_id = $1
     AND m_human.actor_id = $3
    WHERE l.tenant_id = $1
      AND l.work_item_id = $2
      AND rm.deleted_at IS NULL
      AND rm.deletion_started_at IS NULL
      AND rm.archived_at IS NULL
      AND (rm.side_chat_kind <> 'btw' OR rm.owner_human_actor_id = $3)
      AND room_actor_participating(rm.id, $3)
)`, tenantID, taskID, humanActorID).Scan(&ok)
	return ok, err
}

func (t *pgWakeTx) IsAgentActive(ctx context.Context, tenantID, agentActorID string) (bool, error) {
	var status string
	err := t.tx.QueryRow(ctx, `
SELECT status
FROM agent_registrations
WHERE tenant_id = $1 AND actor_id = $2`, tenantID, agentActorID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return status == "active", nil
}

func (t *pgWakeTx) LookupAuthorizedSharedRoom(ctx context.Context, tenantID, agentActorID, humanActorID string) (string, error) {
	if humanActorID == "" || agentActorID == "" {
		return "", nil
	}
	var roomID string
	err := t.tx.QueryRow(ctx, `
SELECT rm.id
FROM rooms rm
JOIN active_room_members m_agent
  ON m_agent.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_agent.tenant_id = $1
 AND m_agent.actor_id = $2
JOIN active_room_members m_human
  ON m_human.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_human.tenant_id = $1
 AND m_human.actor_id = $3
WHERE rm.tenant_id = $1
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
  AND rm.direct_agent_actor_id = $2
  AND rm.direct_human_actor_id = $3
  AND (rm.side_chat_kind <> 'btw' OR rm.owner_human_actor_id = $3)
  AND room_actor_participating(rm.id, $2)
  AND room_actor_participating(rm.id, $3)
ORDER BY rm.updated_at DESC, rm.id ASC
LIMIT 1`, tenantID, agentActorID, humanActorID).Scan(&roomID)
	if err == nil && roomID != "" {
		return roomID, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}

	err = t.tx.QueryRow(ctx, `
SELECT rm.id
FROM rooms rm
JOIN active_room_members m_agent
  ON m_agent.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_agent.tenant_id = $1
 AND m_agent.actor_id = $2
JOIN active_room_members m_human
  ON m_human.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m_human.tenant_id = $1
 AND m_human.actor_id = $3
WHERE rm.tenant_id = $1
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
  AND (rm.side_chat_kind <> 'btw' OR rm.owner_human_actor_id = $3)
  AND room_actor_participating(rm.id, $2)
  AND room_actor_participating(rm.id, $3)
ORDER BY rm.updated_at DESC, rm.id ASC
LIMIT 1`, tenantID, agentActorID, humanActorID).Scan(&roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return roomID, err
}

func (t *pgWakeTx) LoadRoomMeta(ctx context.Context, tenantID, roomID string) (wakeRoomMeta, error) {
	var meta wakeRoomMeta
	err := t.tx.QueryRow(ctx, `
SELECT COALESCE(parent_room_id, id)::text,
       coalesce(side_chat_kind, '')::text,
       coalesce(owner_human_actor_id, '')::text,
       coalesce(direct_agent_actor_id, '')::text,
       (archived_at IS NOT NULL)::boolean
FROM rooms
WHERE tenant_id = $1
  AND id = $2
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL`, tenantID, roomID).Scan(
		&meta.MembershipRoomID,
		&meta.SideChatKind,
		&meta.OwnerHumanID,
		&meta.DirectAgentID,
		&meta.Archived,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return wakeRoomMeta{}, nil
	}
	if err != nil {
		return wakeRoomMeta{}, err
	}
	meta.Found = true
	return meta, nil
}

func (t *pgWakeTx) IsParticipatingMember(ctx context.Context, tenantID, roomID, actorID string) (bool, error) {
	var ok bool
	err := t.tx.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1
    FROM rooms rm
    JOIN active_room_members m
      ON m.room_id = COALESCE(rm.parent_room_id, rm.id)
     AND m.actor_id = $3
     AND m.tenant_id = $1
    WHERE rm.tenant_id = $1
      AND rm.id = $2
      AND rm.deleted_at IS NULL
      AND rm.deletion_started_at IS NULL
      AND rm.archived_at IS NULL
      AND room_actor_participating(rm.id, $3)
)`, tenantID, roomID, actorID).Scan(&ok)
	return ok, err
}

func (t *pgWakeTx) FindParticipatingRoomAgent(ctx context.Context, tenantID, roomID, directAgentID string) (string, error) {
	if directAgentID != "" {
		ok, err := t.IsParticipatingMember(ctx, tenantID, roomID, directAgentID)
		if err != nil {
			return "", err
		}
		if ok {
			active, err := t.IsAgentActive(ctx, tenantID, directAgentID)
			if err != nil {
				return "", err
			}
			if active {
				return directAgentID, nil
			}
		}
	}
	var agentActorID string
	err := t.tx.QueryRow(ctx, `
SELECT m.actor_id
FROM rooms rm
JOIN active_room_members m
  ON m.room_id = COALESCE(rm.parent_room_id, rm.id)
 AND m.tenant_id = $1
JOIN agent_registrations reg
  ON reg.actor_id = m.actor_id
 AND reg.tenant_id = $1
 AND reg.status = 'active'
WHERE rm.tenant_id = $1
  AND rm.id = $2
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND rm.archived_at IS NULL
  AND room_actor_participating(rm.id, m.actor_id)
ORDER BY m.actor_id ASC
LIMIT 1`, tenantID, roomID).Scan(&agentActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return agentActorID, err
}

// PublishAuthorizedAgentWake locks room membership before room mutation,
// re-verifies that both authorActorID and agentActorID are current active,
// participating members (and respects /btw ownership), publishes the hidden
// agent_runtime wake message, and returns the persisted message ID.
func (t *pgWakeTx) PublishAuthorizedAgentWake(
	ctx context.Context,
	tenantID, roomID, authorActorID, agentActorID, text string,
) (string, error) {
	msgID, _, err := t.PublishAuthorizedAgentWakeWithID(ctx, tenantID, roomID, authorActorID, agentActorID, text, "")
	return msgID, err
}

func (t *pgWakeTx) LockHandoffDispatch(ctx context.Context, tenantID, wireID, operationID string) error {
	key := strings.TrimSpace(tenantID) + ":" + strings.TrimSpace(wireID) + ":" + strings.TrimSpace(operationID)
	_, err := t.tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('opscanvas_handoff_dispatch'), hashtext($1))`, key)
	return err
}

func (t *pgWakeTx) LookupCommittedHandoffMessage(ctx context.Context, tenantID, messageID string) (HandoffDispatchReceipt, bool, error) {
	return queryCommittedHandoffMessage(ctx, t.tx, tenantID, messageID)
}

// PublishAuthorizedAgentWakeWithID publishes an authorized agent_runtime wake
// message using an optional deterministic messageID so retried handoff
// dispatches deduplicate against messages_pkey inside PostgreSQL.
func (t *pgWakeTx) PublishAuthorizedAgentWakeWithID(
	ctx context.Context,
	tenantID, roomID, authorActorID, agentActorID, text, messageID string,
) (string, time.Time, error) {
	if tenantID == "" || roomID == "" || authorActorID == "" || agentActorID == "" {
		return "", time.Time{}, fmt.Errorf("%w: incomplete wake publication identity", ErrWakeUnauthorized)
	}
	meta, err := t.LoadRoomMeta(ctx, tenantID, roomID)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("load target room %s: %w", roomID, err)
	}
	if !meta.Found || meta.Archived {
		return "", time.Time{}, fmt.Errorf("%w: target room %s is unavailable or archived", ErrWakeUnauthorized, roomID)
	}
	if meta.SideChatKind == "btw" && meta.OwnerHumanID != authorActorID {
		return "", time.Time{}, fmt.Errorf("%w: actor %s does not own /btw room %s", ErrWakeUnauthorized, authorActorID, roomID)
	}

	// Lock membership BEFORE room mutation, matching TeamHub's canonical lock
	// order (agentroomhandoff/service.go) so concurrent removal serializes cleanly.
	if err := roomcreation.LockMembership(ctx, t.queries, meta.MembershipRoomID); err != nil {
		return "", time.Time{}, fmt.Errorf("lock wake room membership %s: %w", meta.MembershipRoomID, err)
	}
	if activeRoomID, err := t.queries.LockActiveRoomForMutation(ctx, roomID); errors.Is(err, pgx.ErrNoRows) || (err == nil && activeRoomID != roomID) {
		return "", time.Time{}, fmt.Errorf("%w: room %s is no longer active", ErrWakeUnauthorized, roomID)
	} else if err != nil {
		return "", time.Time{}, fmt.Errorf("lock wake room %s: %w", roomID, err)
	}

	author, err := t.queries.GetRoomHandoffMember(ctx, store.GetRoomHandoffMemberParams{
		RoomID:  meta.MembershipRoomID,
		ActorID: authorActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", time.Time{}, fmt.Errorf("%w: human actor %s is not an active participating member of room %s", ErrWakeUnauthorized, authorActorID, roomID)
	}
	if err != nil {
		return "", time.Time{}, fmt.Errorf("verify wake author membership %s: %w", authorActorID, err)
	}
	if author.TenantID != tenantID || author.Kind != "human" {
		return "", time.Time{}, fmt.Errorf("%w: wake author %s tenant or kind mismatch", ErrWakeUnauthorized, authorActorID)
	}

	agent, err := t.queries.GetRoomHandoffMember(ctx, store.GetRoomHandoffMemberParams{
		RoomID:  meta.MembershipRoomID,
		ActorID: agentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", time.Time{}, fmt.Errorf("%w: agent actor %s is not an active participating member of room %s", ErrWakeUnauthorized, agentActorID, roomID)
	}
	if err != nil {
		return "", time.Time{}, fmt.Errorf("verify wake agent membership %s: %w", agentActorID, err)
	}
	if agent.TenantID != tenantID || agent.Kind != "agent" {
		return "", time.Time{}, fmt.Errorf("%w: wake agent %s tenant or kind mismatch", ErrWakeUnauthorized, agentActorID)
	}

	var bothParticipating bool
	if err := t.tx.QueryRow(ctx, `
SELECT (room_actor_participating($1, $2) AND room_actor_participating($1, $3))::boolean`,
		roomID, authorActorID, agentActorID).Scan(&bothParticipating); err != nil {
		return "", time.Time{}, fmt.Errorf("verify room_actor_participating on room %s: %w", roomID, err)
	}
	if !bothParticipating {
		return "", time.Time{}, fmt.Errorf("%w: human or agent is no longer participating in room %s", ErrWakeUnauthorized, roomID)
	}

	persisted, err := messagecreation.CardHandoff(ctx, t.queries, messagecreation.Draft{
		ID:           strings.TrimSpace(messageID),
		TenantID:     tenantID,
		RoomID:       roomID,
		Author:       author,
		DeliveryMode: "queue",
	}, agent, text)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("persist queue-after wake message: %w", err)
	}
	if _, err := messagecreation.Publish(ctx, t.queries, persisted); err != nil {
		return "", time.Time{}, fmt.Errorf("publish queue-after wake message: %w", err)
	}
	return persisted.Message.ID, persisted.Message.CreatedAt.UTC(), nil
}

type committedMessageQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func opsCanvasHandoffMessageID(tenantID, wireID, operationID string) string {
	t := strings.TrimSpace(tenantID)
	w := strings.TrimSpace(wireID)
	o := strings.TrimSpace(operationID)
	if t == "" || w == "" || o == "" {
		return ""
	}
	digest := sha256.Sum256([]byte("opscanvas-handoff-dispatch\x00" + t + "\x00" + w + "\x00" + o))
	return "message_" + hex.EncodeToString(digest[:16])
}

func opsCanvasSendBackMessageID(tenantID, wireID, operationID string, attempt int) string {
	t := strings.TrimSpace(tenantID)
	w := strings.TrimSpace(wireID)
	o := strings.TrimSpace(operationID)
	if t == "" || w == "" || o == "" {
		return ""
	}
	digest := sha256.Sum256([]byte(fmt.Sprintf("opscanvas-handoff-sendback\x00%s\x00%s\x00%s\x00%d", t, w, o, max(1, attempt))))
	return "message_" + hex.EncodeToString(digest[:16])
}

func handoffDispatchIdempotencyKeys(event HandoffDispatchEvent) (lockOpKey, deterministicMsgID string) {
	opID := strings.TrimSpace(event.OperationID)
	if opID == "" {
		return "", ""
	}
	if event.IsSendBack {
		attempt := max(1, event.SendBackAttempt)
		return fmt.Sprintf("sendback|%s|%d", opID, attempt),
			opsCanvasSendBackMessageID(event.TenantID, event.WireID, opID, attempt)
	}
	return opID, opsCanvasHandoffMessageID(event.TenantID, event.WireID, opID)
}

func queryCommittedHandoffMessage(
	ctx context.Context,
	q committedMessageQuerier,
	tenantID, messageID string,
) (HandoffDispatchReceipt, bool, error) {
	tenantID = strings.TrimSpace(tenantID)
	messageID = strings.TrimSpace(messageID)
	if q == nil || tenantID == "" || messageID == "" {
		return HandoffDispatchReceipt{}, false, nil
	}
	var (
		id        string
		roomID    string
		agentID   string
		createdAt time.Time
	)
	err := q.QueryRow(ctx, `
SELECT id, room_id, COALESCE(mentioned_actor_ids[1], '')::text, created_at
FROM messages
WHERE id = $1 AND tenant_id = $2`, messageID, tenantID).Scan(&id, &roomID, &agentID, &createdAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return HandoffDispatchReceipt{}, false, nil
	}
	if err != nil {
		return HandoffDispatchReceipt{}, false, fmt.Errorf("lookup committed handoff message %s: %w", messageID, err)
	}
	return HandoffDispatchReceipt{
		MessageID:         id,
		TargetRoomID:      roomID,
		TargetAgentID:     agentID,
		AlreadyDispatched: true,
		DispatchedAt:      createdAt.UTC(),
	}, true, nil
}

func newPostgresCommittedHandoffLookup(pool *pgxpool.Pool) handoffCommittedDispatchLookup {
	if pool == nil {
		return nil
	}
	return func(ctx context.Context, tenantID, wireID, operationID string) (HandoffDispatchReceipt, bool, error) {
		msgID := opsCanvasHandoffMessageID(tenantID, wireID, operationID)
		if msgID == "" {
			return HandoffDispatchReceipt{}, false, nil
		}
		return queryCommittedHandoffMessage(ctx, pool, tenantID, msgID)
	}
}

func (t *pgWakeTx) Invalidate(ctx context.Context, tenantID, resource string) error {
	return realtime.Invalidate(ctx, t.queries, realtime.Invalidation{
		TenantID: tenantID,
		Resource: resource,
		ID:       tenantID,
	})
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
