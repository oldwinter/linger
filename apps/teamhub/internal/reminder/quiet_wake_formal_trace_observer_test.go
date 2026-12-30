//go:build formal_trace

package reminder

import (
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// observeLiveLocks queries PostgreSQL pg_locks + tuple xmax for exact live advisory and row locks
// currently held by backend PIDs dPID (Deliver) and tPID (TrackingService).
// Returns raw live lock observations with ZERO rank sorting and ZERO silent deduplication
// (fails closed if PostgreSQL ever reports a duplicate lock name for the same transaction).
func (e *quietWakeTraceEnv) observeLiveLocks(dPID, tPID uint32) ([]string, []string) {
	e.t.Helper()
	if dPID == 0 && tPID == 0 {
		return []string{}, []string{}
	}
	ctx := e.t.Context()
	dLocks := []string{}
	tLocks := []string{}
	seenD := map[string]bool{}
	seenT := map[string]bool{}
	recordLock := func(pid uint32, name string) {
		if name == "" {
			return
		}
		if pid == dPID {
			if seenD[name] {
				e.t.Fatalf("fail-closed: duplicate live pg_locks entry %q for D pid=%d", name, dPID)
			}
			seenD[name] = true
			dLocks = append(dLocks, name)
		}
		if pid == tPID {
			if seenT[name] {
				e.t.Fatalf("fail-closed: duplicate live pg_locks entry %q for T pid=%d", name, tPID)
			}
			seenT[name] = true
			tLocks = append(tLocks, name)
		}
	}

	rows, err := e.obsPool.Query(ctx, `
		WITH keys AS (
			SELECT
				hashtextextended('tracking_items:' || $3::text || ':' || $4::text, 0) AS owner_key,
				hashtextextended('room-mutation|' || $5::text, 0) AS exec_key,
				hashtextextended('proactive_pending_wakes:' || $5::text, 0) AS room_wake_key
		)
		SELECT l.pid,
		       CASE
		         WHEN l.classid = (((SELECT owner_key FROM keys) >> 32) & x'ffffffff'::bigint)::oid
		          AND l.objid   = ((SELECT owner_key FROM keys) & x'ffffffff'::bigint)::oid THEN 'owner_adv'
		         WHEN l.classid = (((SELECT exec_key FROM keys) >> 32) & x'ffffffff'::bigint)::oid
		          AND l.objid   = ((SELECT exec_key FROM keys) & x'ffffffff'::bigint)::oid THEN 'exec_room'
		         WHEN l.classid = (((SELECT room_wake_key FROM keys) >> 32) & x'ffffffff'::bigint)::oid
		          AND l.objid   = ((SELECT room_wake_key FROM keys) & x'ffffffff'::bigint)::oid THEN 'room_wake_adv'
		         ELSE ''
		       END AS lock_name
		FROM pg_locks l
		WHERE l.pid IN ($1, $2)
		  AND l.locktype = 'advisory'
		  AND l.objsubid = 1
		  AND l.granted = true`, int32(dPID), int32(tPID), e.tenantID, e.humanID, e.roomID)
	if err != nil {
		e.t.Fatalf("observeLiveLocks advisory query: %v", err)
	}
	for rows.Next() {
		var pid int32
		var name string
		if err := rows.Scan(&pid, &name); err != nil {
			rows.Close()
			e.t.Fatalf("observeLiveLocks advisory scan: %v", err)
		}
		recordLock(uint32(pid), name)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		e.t.Fatalf("observeLiveLocks advisory rows err: %v", err)
	}

	// Row-level locks: join active transactionid locks in pg_locks against live xmax on tracking_items
	// (ordered strictly by PostgreSQL SQL ORDER BY i.id ASC within a batch query) and room_reminders.
	rowLocks, err := e.obsPool.Query(ctx, `
		WITH xids AS (
			SELECT pid, transactionid::text::bigint AS xid
			FROM pg_locks
			WHERE pid IN ($1, $2)
			  AND locktype = 'transactionid'
			  AND granted = true
		)
		SELECT pid, lock_name FROM (
			SELECT x.pid,
			       CASE WHEN i.id = $3 THEN 'item_t1' ELSE 'item_t2' END AS lock_name,
			       i.id AS sort_id
			FROM memory_index.tracking_items i
			JOIN xids x ON x.xid = i.xmax::text::bigint
			WHERE i.id IN ($3, $4) AND i.tenant_id = $6 AND (x.pid = $2 OR i.status = 'open')
			ORDER BY i.id ASC
		) item_locks
		UNION ALL
		SELECT x.pid, 'routine_r1' AS lock_name
		FROM room_reminders r
		JOIN xids x ON x.xid = r.xmax::text::bigint
		WHERE r.id = $5 AND r.tenant_id = $6`,
		int32(dPID), int32(tPID), e.t1ID, e.t2ID, e.r1ID, e.tenantID)
	if err != nil {
		e.t.Fatalf("observeLiveLocks row xmax query: %v", err)
	}
	for rowLocks.Next() {
		var pid int32
		var name string
		if err := rowLocks.Scan(&pid, &name); err != nil {
			rowLocks.Close()
			e.t.Fatalf("observeLiveLocks row xmax scan: %v", err)
		}
		recordLock(uint32(pid), name)
	}
	rowLocks.Close()
	if err := rowLocks.Err(); err != nil {
		e.t.Fatalf("observeLiveLocks row xmax rows err: %v", err)
	}

	return dLocks, tLocks
}

type liveDBState struct {
	itemStateT1    string
	itemStateT2    string
	itemRevT1      int
	itemRevT2      int
	revSeq         int
	rawRevT1       int64
	rawRevT2       int64
	routineState   string
	wakeStateW1    string
	wakeStateW2    string
	wakeKindW1     string
	wakeKindW2     string
	wakeRunStateW1 string
	wakeRunStateW2 string
	deliverCountW1 int
	deliverCountW2 int
	pendingOrder   []string
	roomQuiet      bool
	deferredDue    bool
	grantAuth      string
	computerActive bool
	webhookActive  bool
	roomState      string
	agentActive    bool
}

func (e *quietWakeTraceEnv) classifyWakeRow(
	source string,
	urgent bool,
	deliverAt pgtype.Timestamptz,
	localCompID pgtype.Text,
	webhookID pgtype.Text,
	firedRoutineID pgtype.Text,
	routineRunID pgtype.Text,
	trackingItemID pgtype.Text,
	planItemIDs []string,
) string {
	switch source {
	case SourceReview:
		return "review"
	case SourceEvent:
		if localCompID.Valid && localCompID.String != "" {
			return "event_computer"
		}
		if webhookID.Valid && webhookID.String != "" {
			return "event_webhook"
		}
		if urgent {
			return "event_urgent"
		}
		if deliverAt.Valid {
			return "event_deferred"
		}
		return "event_urgent"
	case SourceRoutine:
		if firedRoutineID.Valid && firedRoutineID.String != "" {
			if routineRunID.Valid && routineRunID.String != "" {
				return "routine_t1"
			}
			return "routine_legacy"
		}
		if trackingItemID.Valid && trackingItemID.String == e.t2ID {
			return "tracking_t2"
		}
		return "routine_legacy"
	case SourcePlan:
		if len(planItemIDs) > 0 {
			return "plan_both"
		}
		return "plan_legacy"
	default:
		e.t.Fatalf("unexpected wake source in DB: %q", source)
		return "none"
	}
}

func (e *quietWakeTraceEnv) readLiveDBState() liveDBState {
	e.t.Helper()
	ctx := e.t.Context()
	now, wakeIDs, wakeRunIDs := e.snapshotWakeMeta()
	q := store.New(e.obsPool)

	readItem := func(id string) (string, int, int64) {
		var status string
		var rev int64
		var futureDue bool
		var expired bool
		err := e.obsPool.QueryRow(ctx, `
			SELECT status,
			       revision,
			       (due_at IS NOT NULL AND due_at > now()),
			       (updated_at + interval '3 months' <= now())
			FROM memory_index.tracking_items
			WHERE id=$1 AND tenant_id=$2`, id, e.tenantID).Scan(&status, &rev, &futureDue, &expired)
		if errors.Is(err, pgx.ErrNoRows) {
			return "deleted", 0, 0
		}
		if err != nil {
			e.t.Fatalf("read tracking item %s: %v", id, err)
		}
		modelRev := int(rev - e.revBase)
		if modelRev < 1 {
			e.t.Fatalf("tracking item %s revision %d <= revBase %d", id, rev, e.revBase)
		}
		switch status {
		case "open":
			if futureDue {
				return "open_future", modelRev, rev
			}
			return "open", modelRev, rev
		case "done":
			if expired {
				return "done_expired", modelRev, rev
			}
			return "done_recent", modelRev, rev
		default:
			e.t.Fatalf("unexpected tracking item status %q", status)
			return "", 0, 0
		}
	}
	st1, rev1, rawRev1 := readItem(e.t1ID)
	st2, rev2, rawRev2 := readItem(e.t2ID)

	var lastSeqVal int64
	if err := e.obsPool.QueryRow(ctx, `SELECT last_value FROM memory_index.tracking_item_revision_seq`).Scan(&lastSeqVal); err != nil {
		e.t.Fatalf("read tracking_item_revision_seq: %v", err)
	}
	revSeq := int(lastSeqVal - e.revBase)

	routineState := "deleted"
	{
		var enabled bool
		var lastStatus pgtype.Text
		var lastDetail string
		err := e.obsPool.QueryRow(ctx,
			`SELECT enabled, last_fire_status, coalesce(last_fire_detail,'') FROM room_reminders WHERE id=$1 AND tenant_id=$2`,
			e.r1ID, e.tenantID).Scan(&enabled, &lastStatus, &lastDetail)
		if err == nil {
			rec := store.RoomReminder{Enabled: enabled, LastFireStatus: lastStatus, LastFireDetail: lastDetail}
			if suspendedForAccess(rec) || !enabled {
				routineState = "suspended"
			} else {
				routineState = "enabled"
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			e.t.Fatalf("read routine %s: %v", e.r1ID, err)
		}
	}

	var observedDeferredAt pgtype.Timestamptz
	readProvenance := func(wID string) (string, pgtype.Timestamptz, pgtype.Text) {
		var source string
		var urgent bool
		var deliverAt pgtype.Timestamptz
		var localCompID, webhookID, firedRoutineID, routineRunID, trackingItemID, msgID pgtype.Text
		var planItemIDs []string
		err := e.obsPool.QueryRow(ctx, `
			SELECT source, urgent, deliver_at, local_computer_id, webhook_endpoint_id,
			       fired_routine_id, routine_run_id, tracking_item_id,
			       coalesce(plan_item_ids, ARRAY[]::text[]), message_id
			FROM public._formal_trace_wake_provenance WHERE id=$1`, wID).Scan(
			&source, &urgent, &deliverAt, &localCompID, &webhookID,
			&firedRoutineID, &routineRunID, &trackingItemID, &planItemIDs, &msgID,
		)
		if err != nil {
			e.t.Fatalf("fail-closed: wake %s missing from PostgreSQL _formal_trace_wake_provenance: %v", wID, err)
		}
		kind := e.classifyWakeRow(source, urgent, deliverAt, localCompID, webhookID, firedRoutineID, routineRunID, trackingItemID, planItemIDs)
		return kind, deliverAt, msgID
	}

	readWake := func(slot string) (string, string, string, int) {
		wID := wakeIDs[slot]
		if wID == "" {
			return "absent", "none", "none", 0
		}
		var source string
		var urgent bool
		var deliverAt, deliveredAt pgtype.Timestamptz
		var localCompID, webhookID, firedRoutineID, routineRunID, trackingItemID, msgID pgtype.Text
		var planItemIDs []string
		err := e.obsPool.QueryRow(ctx, `
			SELECT w.source, w.urgent, w.deliver_at, w.local_computer_id, w.webhook_endpoint_id,
			       w.fired_routine_id, COALESCE(w.routine_run_id, p.routine_run_id), w.tracking_item_id,
			       coalesce(w.plan_item_ids, ARRAY[]::text[]), w.delivered_at, w.message_id
			FROM proactive_pending_wakes w
			JOIN public._formal_trace_wake_provenance p ON p.id = w.id
			WHERE w.id=$1`, wID).Scan(
			&source, &urgent, &deliverAt, &localCompID, &webhookID,
			&firedRoutineID, &routineRunID, &trackingItemID, &planItemIDs, &deliveredAt, &msgID,
		)
		var wState, wKind, recordedMsgID string
		var wakeDeliverAt pgtype.Timestamptz
		switch {
		case err == nil && !deliveredAt.Valid:
			wState = "pending"
			wKind = e.classifyWakeRow(source, urgent, deliverAt, localCompID, webhookID, firedRoutineID, routineRunID, trackingItemID, planItemIDs)
			wakeDeliverAt = deliverAt
		case err == nil && deliveredAt.Valid:
			wState = "delivered"
			pKind, pDeliverAt, pMsgID := readProvenance(wID)
			wKind = pKind
			wakeDeliverAt = pDeliverAt
			if msgID.Valid && msgID.String != "" {
				recordedMsgID = msgID.String
			} else if pMsgID.Valid && pMsgID.String != "" {
				recordedMsgID = pMsgID.String
			}
		case errors.Is(err, pgx.ErrNoRows):
			wState = "deleted"
			pKind, pDeliverAt, pMsgID := readProvenance(wID)
			wKind = pKind
			wakeDeliverAt = pDeliverAt
			if pMsgID.Valid && pMsgID.String != "" {
				recordedMsgID = pMsgID.String
			}
		default:
			e.t.Fatalf("read wake %s: %v", wID, err)
		}
		if wakeDeliverAt.Valid && (!observedDeferredAt.Valid || wakeDeliverAt.Time.Before(observedDeferredAt.Time)) {
			observedDeferredAt = wakeDeliverAt
		}

		rState := "none"
		if runID := wakeRunIDs[slot]; runID != "" {
			var status string
			var runMsgID pgtype.Text
			err := e.obsPool.QueryRow(ctx,
				`SELECT status, message_id FROM routine_runs WHERE id=$1 AND tenant_id=$2`,
				runID, e.tenantID).Scan(&status, &runMsgID)
			if errors.Is(err, pgx.ErrNoRows) {
				rState = "deleted"
			} else if err != nil {
				e.t.Fatalf("read routine_run %s: %v", runID, err)
			} else if status == RunStatusRunning && runMsgID.Valid && runMsgID.String != "" {
				rState = "delivered"
			} else {
				rState = status
			}
		}

		dCount := 0
		if recordedMsgID != "" {
			var cnt int
			if err := e.obsPool.QueryRow(ctx,
				`SELECT count(*) FROM messages WHERE id=$1 AND tenant_id=$2`,
				recordedMsgID, e.tenantID).Scan(&cnt); err != nil {
				e.t.Fatalf("count delivered messages for %s: %v", slot, err)
			}
			dCount = cnt
		}
		return wState, wKind, rState, dCount
	}
	ws1, wk1, rs1, dc1 := readWake("w1")
	ws2, wk2, rs2, dc2 := readWake("w2")

	// Read live pending queue order strictly from PostgreSQL ORDER BY created_at, id.
	pendingOrder := []string{}
	poRows, err := e.obsPool.Query(ctx, `
		SELECT id FROM proactive_pending_wakes
		WHERE room_id=$1 AND delivered_at IS NULL
		ORDER BY created_at ASC, id ASC`, e.roomID)
	if err != nil {
		e.t.Fatalf("read pendingOrder: %v", err)
	}
	for poRows.Next() {
		var wID string
		if err := poRows.Scan(&wID); err != nil {
			poRows.Close()
			e.t.Fatalf("scan pendingOrder: %v", err)
		}
		slot := ""
		for _, cand := range []string{"w1", "w2"} {
			if wakeIDs[cand] == wID {
				slot = cand
				break
			}
		}
		if slot == "" {
			poRows.Close()
			e.t.Fatalf("pendingOrder found untracked wake ID %s", wID)
		}
		pendingOrder = append(pendingOrder, slot)
	}
	poRows.Close()
	if err := poRows.Err(); err != nil {
		e.t.Fatalf("iterate pendingOrder: %v", err)
	}

	deferredDue := observedDeferredAt.Valid && !observedDeferredAt.Time.After(now)

	var archivedAt, deletedAt pgtype.Timestamptz
	if err := e.obsPool.QueryRow(ctx, `SELECT archived_at, deleted_at FROM rooms WHERE id=$1`, e.roomID).Scan(&archivedAt, &deletedAt); err != nil {
		e.t.Fatalf("read room state: %v", err)
	}
	roomState := "active"
	if deletedAt.Valid {
		roomState = "deleted"
	} else if archivedAt.Valid {
		roomState = "archived"
	}

	var agentStatus string
	if err := e.obsPool.QueryRow(ctx, `SELECT status FROM agent_registrations WHERE actor_id=$1`, e.agentID).Scan(&agentStatus); err != nil {
		e.t.Fatalf("read agent status: %v", err)
	}

	var grantStatus string
	var grantRev int64
	var connAccountID string
	if err := e.obsPool.QueryRow(ctx, `
		SELECT g.status, g.revision, c.account_id
		FROM external_connection_agent_grants g
		JOIN external_connections c ON c.id = g.connection_id
		WHERE g.id = $1`, e.grant.ID).Scan(&grantStatus, &grantRev, &connAccountID); err != nil {
		e.t.Fatalf("read grant auth state: %v", err)
	}
	grantAuth := "active"
	if grantStatus != "active" {
		grantAuth = "revoked"
	} else if grantRev != e.grant.Revision {
		grantAuth = "rev_mismatch"
	} else if connAccountID != e.humanID {
		grantAuth = "owner_mismatch"
	}

	var computerActive bool
	if err := e.obsPool.QueryRow(ctx, `
		SELECT (removed_at IS NULL AND owner_tenant_id = $2 AND owner_actor_id = $3)
		FROM runtime_local_computers WHERE computer_id = $1`,
		e.compID, e.tenantID, e.humanID).Scan(&computerActive); err != nil {
		e.t.Fatalf("read computerActive: %v", err)
	}

	var webhookActive bool
	if err := e.obsPool.QueryRow(ctx, `
		SELECT enabled FROM webhook_endpoints WHERE id = $1 AND tenant_id = $2 AND owner_actor_id = $3`,
		e.webhookID, e.tenantID, e.humanID).Scan(&webhookActive); err != nil {
		e.t.Fatalf("read webhookActive: %v", err)
	}

	lastConv, err := q.GetRoomLastConversationAt(ctx, e.roomID)
	if err != nil {
		e.t.Fatalf("GetRoomLastConversationAt: %v", err)
	}
	roomQuiet := Wait(lastConv, now, Window) == 0

	return liveDBState{
		itemStateT1:    st1,
		itemStateT2:    st2,
		itemRevT1:      rev1,
		itemRevT2:      rev2,
		revSeq:         revSeq,
		rawRevT1:       rawRev1,
		rawRevT2:       rawRev2,
		routineState:   routineState,
		wakeStateW1:    ws1,
		wakeStateW2:    ws2,
		wakeKindW1:     wk1,
		wakeKindW2:     wk2,
		wakeRunStateW1: rs1,
		wakeRunStateW2: rs2,
		deliverCountW1: dc1,
		deliverCountW2: dc2,
		pendingOrder:   pendingOrder,
		roomQuiet:      roomQuiet,
		deferredDue:    deferredDue,
		grantAuth:      grantAuth,
		computerActive: computerActive,
		webhookActive:  webhookActive,
		roomState:      roomState,
		agentActive:    agentStatus == "active",
	}
}
