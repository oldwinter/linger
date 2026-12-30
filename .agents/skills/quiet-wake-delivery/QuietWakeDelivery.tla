---------------- MODULE QuietWakeDelivery ----------------
EXTENDS Integers, Sequences

CONSTANTS MaxSteps, MaxDeliverOps, MaxLockRetries

Items == {"t1", "t2"}
Wakes == {"w1", "w2"}
OptWakes == {"none", "w1", "w2"}
WakeStates == {"absent", "pending", "delivered", "deleted"}
WakeKinds == {
  "none", "review", "event_urgent", "event_deferred",
  "event_computer", "event_webhook",
  "routine_t1", "routine_legacy", "tracking_t2", "plan_both", "plan_legacy"
}
ItemStates == {"open", "open_future", "done_recent", "done_expired", "deleted"}
RoutineStates == {"enabled", "suspended", "deleted"}
RunStates == {"none", "running", "delivered", "skipped_inactive", "canceled", "deleted"}
RoomStates == {"active", "archived", "deleted"}
GrantAuthStates == {"active", "revoked", "rev_mismatch", "owner_mismatch"}
RejectReasons == {"event_no_authority", "multiple_authorities", "unknown_source"}
Locks == {"owner_adv", "item_t1", "item_t2", "exec_room", "routine_r1", "room_wake_adv"}

PendingOrderSeqs == {<<>>, <<"w1">>, <<"w2">>, <<"w1", "w2">>, <<"w2", "w1">>}
RebuildOwnerSeqs == {<<>>, <<"owner">>, <<"owner", "owner">>}

DeliverPhases == {
  "idle", "tx_begin", "locks_ready", "exec_locked", "routine_locked",
  "room_locked", "suspending_unavail", "suspending_exec",
  "suspending_routine", "suspending_room"
}
TrackingPhases == {"idle", "locking_items", "items_locked", "routine_locked", "room_locked"}
TrackingOps == {
  "none", "apply_update_open", "apply_update_done",
  "apply_close_idle", "apply_delete", "apply_prune", "done_single"
}
ApplyTargetSets == {{"t1"}, {"t2"}, {"t1", "t2"}}

ActionKinds == {
  "none", "enqueue", "enqueue_rejected", "deliver_start", "deliver_lock",
  "deliver_unavailable", "deliver_snooze", "deliver_locks_changed",
  "deliver_commit", "deliver_suspend_unavail",
  "tracking_start", "tracking_lock", "tracking_commit",
  "env_change", "resume_routine", "quiescent"
}

ActionResults == {
  "none", "enqueued", "rejected_no_auth", "rejected_multi_auth", "rejected_unknown_src",
  "started", "noop_already_delivered", "noop_unavailable", "locked",
  "unavailable", "snoozed", "locks_changed",
  "delivered", "delivered_and_snoozed", "delivered_zero", "suspended_unavail",
  "committed", "conflict", "idle_blocked", "env_updated", "resumed", "quiescent"
}

VARIABLES
  itemState, itemRev, revSeq, routineState,
  wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder,
  roomQuiet, deferredDue, grantAuth, computerActive, webhookActive, roomState, agentActive,
  dPhase, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine,
  dCheckedItems, dOpenItems, dHeldLocks, dRetries,
  tPhase, tOp, tTargets, tCheckedItems, tExpectedRevOK, tHeldLocks,
  stepCount, deliverOps,
  lastAction, lastResult, lastDeliveredSeq, lastDeliveredPlanItems

vars == <<
  itemState, itemRev, revSeq, routineState,
  wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder,
  roomQuiet, deferredDue, grantAuth, computerActive, webhookActive, roomState, agentActive,
  dPhase, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine,
  dCheckedItems, dOpenItems, dHeldLocks, dRetries,
  tPhase, tOp, tTargets, tCheckedItems, tExpectedRevOK, tHeldLocks,
  stepCount, deliverOps,
  lastAction, lastResult, lastDeliveredSeq, lastDeliveredPlanItems
>>

dbVars == <<itemState, itemRev, revSeq, routineState, wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder>>
envVars == <<roomQuiet, deferredDue, grantAuth, computerActive, webhookActive, roomState, agentActive>>
dVars == <<dPhase, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine, dCheckedItems, dOpenItems, dHeldLocks, dRetries>>
tVars == <<tPhase, tOp, tTargets, tCheckedItems, tExpectedRevOK, tHeldLocks>>
witnessVars == <<lastAction, lastResult, lastDeliveredSeq, lastDeliveredPlanItems>>

(* Exact bisimulation quotient: witnessVars are strictly write-only across Next. *)
CoreView == <<dbVars, envVars, dVars, tVars, stepCount, deliverOps>>

LockRank(l) ==
  CASE l = "owner_adv"     -> 1
    [] l = "item_t1"       -> 2
    [] l = "item_t2"       -> 3
    [] l = "exec_room"     -> 4
    [] l = "routine_r1"    -> 5
    [] l = "room_wake_adv" -> 6

ItemLock(ti) == IF ti = "t1" THEN "item_t1" ELSE "item_t2"
HasHigherOrEqRank(held, l) == \E h \in held : LockRank(h) >= LockRank(l)
IsItemOpen(s) == s \in {"open", "open_future"}
IsItemDone(s) == s \in {"done_recent", "done_expired"}

RemoveFromSeq(seq, dropSet) ==
  LET s1 == IF Len(seq) >= 1 /\ seq[1] \notin dropSet THEN <<seq[1]>> ELSE <<>>
      s2 == IF Len(seq) >= 2 /\ seq[2] \notin dropSet THEN <<seq[2]>> ELSE <<>>
  IN s1 \o s2

(* Live queue visibility matching GetPendingWakeRoom / ListUndeliveredWakes (quiet_wake.sql:13-37). *)
RoomQueueLive == (roomState = "active") /\ agentActive
PendingWakes == {w \in Wakes : wakeState[w] = "pending"}
LivePendingWakes == IF RoomQueueLive THEN PendingWakes ELSE {}
LivePendingOrder == IF RoomQueueLive THEN pendingOrder ELSE <<>>

IsWakeDue(k) == IF k = "event_deferred" THEN deferredDue ELSE k /= "none"
IsUrgent(k) == k = "event_urgent"
IsEventKind(k) == k \in {"event_urgent", "event_deferred", "event_computer", "event_webhook"}
IsGrantKind(k) == k \in {"event_urgent", "event_deferred", "routine_t1", "routine_legacy"}
IsRoutineKind(k) == k \in {"routine_t1", "routine_legacy"}

(* Authority predicate matching CheckPendingWakeAuthorized & GrantReference.CheckForOwner (computer_authority.go:66-106). *)
GrantAuthorized == grantAuth = "active"
WakeAuthValid(k) ==
  CASE IsGrantKind(k)       -> GrantAuthorized
    [] k = "event_computer" -> computerActive
    [] k = "event_webhook"  -> webhookActive
    [] OTHER                -> TRUE

WakeTrackingItem(k) ==
  IF IsRoutineKind(k) THEN "t1" ELSE IF k = "tracking_t2" THEN "t2" ELSE "none"

(* Mirrors deliveryLocks ordered/duplicate slice collection following ORDER BY created_at, id (quiet_wake.go:404-420). *)
WakeLockIdSeq(k) ==
  CASE IsRoutineKind(k)  -> <<"t1">>
    [] k = "tracking_t2" -> <<"t2">>
    [] k = "plan_both"   -> <<"t1", "t2">>
    [] OTHER             -> <<>>

RequiredLockIds(ord) ==
  LET a == IF Len(ord) >= 1 /\ IsWakeDue(wakeKind[ord[1]]) THEN WakeLockIdSeq(wakeKind[ord[1]]) ELSE <<>>
      b == IF Len(ord) >= 2 /\ IsWakeDue(wakeKind[ord[2]]) THEN WakeLockIdSeq(wakeKind[ord[2]]) ELSE <<>>
  IN a \o b

RequiredRebuildOwners(ord) ==
  LET a == IF Len(ord) >= 1 /\ IsWakeDue(wakeKind[ord[1]]) /\ wakeKind[ord[1]] = "plan_legacy" THEN <<"owner">> ELSE <<>>
      b == IF Len(ord) >= 2 /\ IsWakeDue(wakeKind[ord[2]]) /\ wakeKind[ord[2]] = "plan_legacy" THEN <<"owner">> ELSE <<>>
  IN a \o b

(* Mirrors dueWakeRoutines (wake_guard.go:19-29). *)
RequiredRoutine(pending) ==
  \E w \in pending : IsWakeDue(wakeKind[w]) /\ IsRoutineKind(wakeKind[w])

(* Mirrors deliverWait (quiet_wake.go:444-459). *)
DeliverWaitPositive(pending) ==
  IF pending = {} THEN FALSE
  ELSE IF \E w \in pending : IsWakeDue(wakeKind[w]) THEN ~roomQuiet
  ELSE TRUE

(* Mirrors LockDeliveryTrackingItems WHERE id = ANY(ids) OR owner = ANY(rebuild_owners) (quiet_wake.sql:327-330). *)
DeliverNeededItems ==
  IF Len(dWantRebuildOwners) > 0 THEN Items
  ELSE IF Len(dWantIds) = 0 THEN {}
  ELSE {dWantIds[k] : k \in 1..Len(dWantIds)}

PendingOrderMatchesPending ==
  CASE pendingOrder = <<>>           -> wakeState["w1"] /= "pending" /\ wakeState["w2"] /= "pending"
    [] pendingOrder = <<"w1">>       -> wakeState["w1"] = "pending" /\ wakeState["w2"] /= "pending"
    [] pendingOrder = <<"w2">>       -> wakeState["w1"] /= "pending" /\ wakeState["w2"] = "pending"
    [] pendingOrder = <<"w1", "w2">> -> wakeState["w1"] = "pending" /\ wakeState["w2"] = "pending"
    [] pendingOrder = <<"w2", "w1">> -> wakeState["w1"] = "pending" /\ wakeState["w2"] = "pending"
    [] OTHER                         -> FALSE

(* Mirrors Prune SELECT criteria (tracking_items.go:320-328). *)
PruneSelected(ti) ==
  \/ itemState[ti] = "done_expired"
  \/ ( itemState[ti] = "done_recent"
       /\ ( (ti = "t1" /\ routineState /= "deleted")
            \/ \E w \in PendingWakes : WakeTrackingItem(wakeKind[w]) = ti ) )

(*
 * Does T's operation acquire RoutineLock(r1) FOR UPDATE (tracking_items.go:143-145,297-428,
 * service.go:1114-1142, reminder.sql:227-233)?
 * For CloseIfIdle on t1:
 *   - When roomState /= "deleted", trackingRoutineSource (tracking_items.go:143-145) matches r1,
 *     so PG17's uncorrelated InitPlan FOR UPDATE OF r (tracking_items.go:304-306) locks r1 even if
 *     t1 is open_future or done_recent.
 *   - When roomState = "deleted", trackingRoutineSource (room.deletion_started_at IS NULL AND
 *     room.deleted_at IS NULL) excludes r1 so L304 acquires 0 routine locks: if t1 /= "open",
 *     RowsAffected() = 0 so stopTrackingTx is skipped (0 routine locks); if t1 = "open", L300
 *     closes t1 (RowsAffected() = 1, L311-314) and stopTrackingTx (L349) ->
 *     DeleteTrackingItemRoutinesTx (service.go:1119) -> LockTrackingItemRoomRemindersForDelete
 *     (reminder.sql:227-233, no deleted_at filter) locks r1 FOR UPDATE and deletes r1.
 *)
TrackingNeedsRoutineLock ==
  /\ routineState /= "deleted"
  /\ ( \/ (tOp = "apply_update_done" /\ tExpectedRevOK /\ "t1" \in tTargets /\ (\A ti \in tTargets : IsItemOpen(itemState[ti])))
       \/ (tOp = "apply_close_idle" /\ "t1" \in tTargets /\ (roomState /= "deleted" \/ itemState["t1"] = "open"))
       \/ (tOp = "apply_delete" /\ "t1" \in tTargets)
       \/ (tOp = "apply_prune" /\ "t1" \in tTargets /\ IsItemDone(itemState["t1"]))
       \/ (tOp = "done_single" /\ tExpectedRevOK /\ "t1" \in tTargets /\ itemState["t1"] /= "deleted") )

(* Does T's stopTrackingTx acquire LockRoomPendingWakes via cancelRoutineWakesTx (service.go:1144-1159)? *)
TrackingStopsRoutine ==
  /\ TrackingNeedsRoutineLock
  /\ (tOp /= "apply_close_idle" \/ (itemState["t1"] = "open" /\ (routineState = "suspended" \/ roomState = "deleted")))

TrackingNeedsRoomLock ==
  /\ TrackingStopsRoutine
  /\ \E w \in PendingWakes : IsRoutineKind(wakeKind[w])

(* Routine admission & suspension predicates mirroring admitRoutineWake (wake_guard.go:62-97). *)
RoutineWakeBlocked(w) ==
  /\ IsRoutineKind(wakeKind[w]) /\ IsWakeDue(wakeKind[w]) /\ routineState /= "deleted"
  /\ ( \/ routineState = "suspended"
       \/ ( (wakeKind[w] = "routine_legacy" \/ wakeRunState[w] = "running")
            /\ (~GrantAuthorized \/ ~RoomQueueLive) ) )

BatchBlocksRoutine(pending) == \E w \in pending : RoutineWakeBlocked(w)

(* Mirrors planWakeDelivery + routine/event authorization (quiet_wake.go:316-344, wake_guard.go:62-97). *)
WakeAdmitted(w, pending) ==
  /\ w \in pending /\ IsWakeDue(wakeKind[w])
  /\ CASE wakeKind[w] = "review" -> TRUE
       [] wakeKind[w] = "event_urgent" -> WakeAuthValid("event_urgent")
       [] wakeKind[w] = "event_deferred" -> WakeAuthValid("event_deferred")
       [] wakeKind[w] = "event_computer" -> WakeAuthValid("event_computer")
       [] wakeKind[w] = "event_webhook" -> WakeAuthValid("event_webhook")
       [] wakeKind[w] = "routine_t1" ->
            routineState /= "deleted" /\ wakeRunState[w] = "running" /\ ~BatchBlocksRoutine(pending)
       [] wakeKind[w] = "routine_legacy" ->
            routineState /= "deleted" /\ ~BatchBlocksRoutine(pending)
       [] wakeKind[w] = "tracking_t2" -> TRUE
       [] wakeKind[w] = "plan_both" -> TRUE
       [] wakeKind[w] = "plan_legacy" -> TRUE
       [] OTHER -> FALSE

FirstAdmittedLegacy(ord, pending) ==
  IF Len(ord) >= 1 /\ WakeAdmitted(ord[1], pending) /\ wakeKind[ord[1]] = "plan_legacy" THEN ord[1]
  ELSE IF Len(ord) >= 2 /\ WakeAdmitted(ord[2], pending) /\ wakeKind[ord[2]] = "plan_legacy" THEN ord[2]
  ELSE "none"

WakeReadyForDelivery(w, ord, pending) ==
  /\ WakeAdmitted(w, pending)
  /\ CASE IsRoutineKind(wakeKind[w]) -> "t1" \in dOpenItems
       [] wakeKind[w] = "tracking_t2" -> "t2" \in dOpenItems
       [] wakeKind[w] = "plan_both" -> ({"t1", "t2"} \cap dOpenItems) /= {}
       [] wakeKind[w] = "plan_legacy" ->
            /\ dOpenItems /= {}
            /\ w = FirstAdmittedLegacy(ord, pending)
       [] OTHER -> TRUE

WakeDeletedInCommit(w, ord, pending) ==
  /\ w \in pending /\ IsWakeDue(wakeKind[w]) /\ ~WakeReadyForDelivery(w, ord, pending)
  /\ CASE IsEventKind(wakeKind[w]) -> ~WakeAuthValid(wakeKind[w])
       [] IsRoutineKind(wakeKind[w]) ->
            routineState = "deleted" \/ (WakeAdmitted(w, pending) /\ "t1" \notin dOpenItems)
       [] wakeKind[w] = "tracking_t2" -> "t2" \notin dOpenItems
       [] wakeKind[w] = "plan_both" -> ({"t1", "t2"} \cap dOpenItems) = {}
       [] wakeKind[w] = "plan_legacy" -> (dOpenItems = {} \/ FirstAdmittedLegacy(ord, pending) \notin {"none", w})
       [] OTHER -> FALSE

(* Urgent-before-normal ordering preserving actual (created_at, id) queue order within each partition. *)
OrderedReadySeq(ord, ready) ==
  LET u1 == IF Len(ord) >= 1 /\ ord[1] \in ready /\ IsUrgent(wakeKind[ord[1]]) THEN <<ord[1]>> ELSE <<>>
      u2 == IF Len(ord) >= 2 /\ ord[2] \in ready /\ IsUrgent(wakeKind[ord[2]]) THEN <<ord[2]>> ELSE <<>>
      n1 == IF Len(ord) >= 1 /\ ord[1] \in ready /\ ~IsUrgent(wakeKind[ord[1]]) THEN <<ord[1]>> ELSE <<>>
      n2 == IF Len(ord) >= 2 /\ ord[2] \in ready /\ ~IsUrgent(wakeKind[ord[2]]) THEN <<ord[2]>> ELSE <<>>
  IN u1 \o u2 \o n1 \o n2

DeliveredPlanItems(ready) ==
  UNION {
    IF wakeKind[w] = "plan_both" THEN ({"t1", "t2"} \cap dOpenItems)
    ELSE IF wakeKind[w] = "plan_legacy" THEN dOpenItems
    ELSE {}
    : w \in ready
  }

ResetDeliver ==
  /\ dPhase' = "idle" /\ dTarget' = "none" /\ dTargetIsRoutine' = FALSE
  /\ dWantIds' = <<>> /\ dWantRebuildOwners' = <<>> /\ dWantRoutine' = FALSE
  /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0

ResetTracking ==
  /\ tPhase' = "idle" /\ tOp' = "none" /\ tTargets' = {}
  /\ tCheckedItems' = {} /\ tExpectedRevOK' = TRUE /\ tHeldLocks' = {}

SetWitness(act, res, seq, planItems) ==
  /\ lastAction' = act /\ lastResult' = res
  /\ lastDeliveredSeq' = seq /\ lastDeliveredPlanItems' = planItems

DWaitingOnT ==
  \/ (dPhase = "tx_begin" /\ DeliverNeededItems /= {} /\ \E ti \in DeliverNeededItems : ItemLock(ti) \in tHeldLocks)
  \/ (dPhase \in {"exec_locked", "suspending_exec"} /\ routineState /= "deleted" /\ "routine_r1" \in tHeldLocks)
  \/ (dPhase \in {"tx_begin", "locks_ready"} /\ DeliverNeededItems = dCheckedItems /\ ~dWantRoutine /\ "room_wake_adv" \in tHeldLocks)
  \/ (dPhase = "routine_locked" /\ "room_wake_adv" \in tHeldLocks)
  \/ (dPhase = "suspending_routine" /\ routineState /= "deleted" /\ "room_wake_adv" \in tHeldLocks)

TWaitingOnD ==
  \/ (tPhase = "locking_items" /\ tTargets /= {} /\ \E ti \in tTargets : ItemLock(ti) \in dHeldLocks)
  \/ (tPhase = "items_locked" /\ TrackingNeedsRoutineLock /\ "routine_r1" \in dHeldLocks)
  \/ (tPhase = "routine_locked" /\ TrackingNeedsRoomLock /\ "room_wake_adv" \in dHeldLocks)

MaxRevBound == 2 + 2 * MaxSteps

TypeOK ==
  /\ itemState \in [Items -> ItemStates] /\ revSeq \in 2..MaxRevBound /\ itemRev \in [Items -> 0..MaxRevBound]
  /\ \A ti \in Items : ((itemState[ti] = "deleted") <=> (itemRev[ti] = 0)) /\ (itemRev[ti] <= revSeq)
  /\ routineState \in RoutineStates
  /\ wakeState \in [Wakes -> WakeStates] /\ wakeKind \in [Wakes -> WakeKinds]
  /\ wakeRunState \in [Wakes -> RunStates] /\ deliverCount \in [Wakes -> 0..2]
  /\ pendingOrder \in PendingOrderSeqs
  /\ PendingOrderMatchesPending
  /\ \A w \in Wakes :
       /\ (wakeState[w] = "absent") <=> (wakeKind[w] = "none")
       /\ (wakeKind[w] /= "routine_t1") => (wakeRunState[w] = "none")
       /\ (wakeKind[w] = "routine_t1") => (wakeRunState[w] /= "none")
       /\ (wakeState[w] = "absent") => (deliverCount[w] = 0)
  /\ roomQuiet \in BOOLEAN /\ deferredDue \in BOOLEAN
  /\ grantAuth \in GrantAuthStates /\ computerActive \in BOOLEAN /\ webhookActive \in BOOLEAN
  /\ roomState \in RoomStates /\ agentActive \in BOOLEAN
  /\ dPhase \in DeliverPhases /\ dTarget \in OptWakes /\ dTargetIsRoutine \in BOOLEAN
  /\ (dWantIds = <<>> \/ (Len(dWantIds) <= 4 /\ \A k \in 1..Len(dWantIds) : dWantIds[k] \in Items))
  /\ dWantRebuildOwners \in RebuildOwnerSeqs /\ dWantRoutine \in BOOLEAN
  /\ dCheckedItems \subseteq Items /\ dOpenItems \subseteq dCheckedItems
  /\ dHeldLocks \subseteq (Locks \ {"owner_adv"}) /\ dRetries \in 0..MaxLockRetries
  /\ (dPhase = "idle") <=> (dTarget = "none")
  /\ (dPhase = "idle") => (dHeldLocks = {} /\ dWantIds = <<>> /\ dWantRebuildOwners = <<>> /\ ~dWantRoutine /\ dCheckedItems = {} /\ dOpenItems = {} /\ dRetries = 0 /\ ~dTargetIsRoutine)
  /\ tPhase \in TrackingPhases /\ tOp \in TrackingOps /\ tTargets \subseteq Items /\ tCheckedItems \subseteq tTargets
  /\ tExpectedRevOK \in BOOLEAN /\ tHeldLocks \subseteq (Locks \ {"exec_room"})
  /\ (tPhase = "idle") <=> (tOp = "none")
  /\ (tPhase = "idle") => (tHeldLocks = {} /\ tTargets = {} /\ tCheckedItems = {})
  /\ stepCount \in 0..MaxSteps /\ deliverOps \in 0..MaxDeliverOps
  /\ lastAction \in ActionKinds /\ lastResult \in ActionResults
  /\ lastDeliveredSeq \in PendingOrderSeqs
  /\ lastDeliveredPlanItems \subseteq Items

Init ==
  /\ itemState = [ti \in Items |-> "open"] /\ itemRev = [ti \in Items |-> IF ti = "t1" THEN 1 ELSE 2] /\ revSeq = 2
  /\ routineState = "enabled"
  /\ wakeState = [w \in Wakes |-> "absent"] /\ wakeKind = [w \in Wakes |-> "none"]
  /\ wakeRunState = [w \in Wakes |-> "none"] /\ deliverCount = [w \in Wakes |-> 0] /\ pendingOrder = <<>>
  /\ roomQuiet = TRUE /\ deferredDue = FALSE
  /\ grantAuth = "active" /\ computerActive = TRUE /\ webhookActive = TRUE
  /\ roomState = "active" /\ agentActive = TRUE
  /\ dPhase = "idle" /\ dTarget = "none" /\ dTargetIsRoutine = FALSE
  /\ dWantIds = <<>> /\ dWantRebuildOwners = <<>> /\ dWantRoutine = FALSE
  /\ dCheckedItems = {} /\ dOpenItems = {} /\ dHeldLocks = {} /\ dRetries = 0
  /\ tPhase = "idle" /\ tOp = "none" /\ tTargets = {} /\ tCheckedItems = {} /\ tExpectedRevOK = TRUE /\ tHeldLocks = {}
  /\ stepCount = 0 /\ deliverOps = 0
  /\ lastAction = "none" /\ lastResult = "none" /\ lastDeliveredSeq = <<>> /\ lastDeliveredPlanItems = {}

(* ---- 1. Wake Enqueue (quiet_wake.go:102-175) ---- *)

EnqueueWakeFor(w, kind) ==
  /\ stepCount < MaxSteps /\ w \in Wakes /\ kind \in (WakeKinds \ {"none"}) /\ wakeState[w] = "absent"
  /\ (IsRoutineKind(kind) => (IsItemOpen(itemState["t1"]) /\ routineState = "enabled"))
  /\ (kind = "tracking_t2" => itemState["t2"] /= "deleted")
  /\ (kind = "plan_both" => (agentActive /\ IsItemOpen(itemState["t1"]) /\ IsItemOpen(itemState["t2"])))
  /\ (kind = "plan_legacy" => (agentActive /\ (IsItemOpen(itemState["t1"]) \/ IsItemOpen(itemState["t2"]))))
  /\ wakeState' = [wakeState EXCEPT ![w] = "pending"]
  /\ wakeKind' = [wakeKind EXCEPT ![w] = kind]
  /\ wakeRunState' = [wakeRunState EXCEPT ![w] = IF kind = "routine_t1" THEN "running" ELSE "none"]
  /\ pendingOrder' = Append(pendingOrder, w)
  /\ stepCount' = stepCount + 1
  /\ SetWitness("enqueue", "enqueued", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, revSeq, routineState, deliverCount, envVars, dVars, tVars, deliverOps>>

EnqueueWake ==
  /\ stepCount < MaxSteps
  /\ \E w \in Wakes, kind \in (WakeKinds \ {"none"}) : EnqueueWakeFor(w, kind)

EnqueueRejectInvalidFor(reason) ==
  /\ stepCount < MaxSteps /\ reason \in RejectReasons
  /\ stepCount' = stepCount + 1
  /\ SetWitness("enqueue_rejected",
       CASE reason = "event_no_authority"   -> "rejected_no_auth"
         [] reason = "multiple_authorities" -> "rejected_multi_auth"
         [] reason = "unknown_source"       -> "rejected_unknown_src",
       <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tVars, deliverOps>>

EnqueueRejectInvalid ==
  /\ stepCount < MaxSteps
  /\ \E reason \in RejectReasons : EnqueueRejectInvalidFor(reason)

(* ---- 2. Deliver Worker D: 1-to-1 SQL callback steps (quiet_wake.go:239-399, wake_guard.go:19-213) ---- *)

DeliverStartFor(w) ==
  /\ deliverOps < MaxDeliverOps /\ dPhase = "idle" /\ w \in Wakes /\ wakeState[w] /= "absent"
  /\ LET isRoutineRun == (wakeKind[w] = "routine_t1")
     IN
       IF w \in LivePendingWakes THEN
         /\ dPhase' = "tx_begin" /\ dTarget' = w /\ dTargetIsRoutine' = isRoutineRun
         /\ dWantIds' = <<>> /\ dWantRebuildOwners' = <<>> /\ dWantRoutine' = FALSE
         /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0
         /\ SetWitness("deliver_start", "started", <<>>, {})
       ELSE IF wakeState[w] = "delivered" /\ RoomQueueLive THEN
         /\ UNCHANGED dVars
         /\ SetWitness("deliver_start", "noop_already_delivered", <<>>, {})
       ELSE IF isRoutineRun /\ wakeRunState[w] = "running" /\ routineState /= "deleted" THEN
         /\ dPhase' = "suspending_unavail" /\ dTarget' = w /\ dTargetIsRoutine' = TRUE
         /\ dWantIds' = <<>> /\ dWantRebuildOwners' = <<>> /\ dWantRoutine' = FALSE
         /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0
         /\ SetWitness("deliver_start", "started", <<>>, {})
       ELSE
         /\ UNCHANGED dVars
         /\ SetWitness("deliver_start", "noop_unavailable", <<>>, {})
  /\ deliverOps' = deliverOps + 1
  /\ UNCHANGED <<dbVars, envVars, tVars, stepCount>>

DeliverStart ==
  /\ deliverOps < MaxDeliverOps /\ dPhase = "idle"
  /\ \E w \in Wakes : DeliverStartFor(w)

(* Single batch SQL LockDeliveryTrackingItems WHERE status='open' ... ORDER BY id FOR SHARE (quiet_wake.sql:324-330). *)
DeliverLockItems ==
  /\ dPhase = "tx_begin"
  /\ DeliverNeededItems /= {}
  /\ dCheckedItems = {}
  /\ \A ti \in DeliverNeededItems : ItemLock(ti) \notin tHeldLocks
  /\ LET openLocked == {ti \in DeliverNeededItems : IsItemOpen(itemState[ti])}
     IN
       /\ dCheckedItems' = DeliverNeededItems
       /\ dOpenItems' = openLocked
       /\ dHeldLocks' = dHeldLocks \cup {ItemLock(ti) : ti \in openLocked}
       /\ dPhase' = "locks_ready"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine, dRetries, tVars, stepCount, deliverOps>>

(* Single SQL AcquireRoomMutationFence inside lockExecutionRoom (execution_guard.go:65, collaboration.sql:397). *)
DeliverLockExecRoom ==
  /\ \/ (dPhase \in {"tx_begin", "locks_ready"} /\ dCheckedItems = DeliverNeededItems /\ dWantRoutine)
     \/ (dPhase = "suspending_unavail" /\ roomState /= "deleted")
  /\ "exec_room" \notin dHeldLocks
  /\ dHeldLocks' = dHeldLocks \cup {"exec_room"}
  /\ dPhase' = IF dPhase = "suspending_unavail" THEN "suspending_exec" ELSE "exec_locked"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine, dCheckedItems, dOpenItems, dRetries, tVars, stepCount, deliverOps>>

(* Single SQL LockRoomReminder FOR NO KEY UPDATE inside lockWakeRoutines (wake_guard.go:45, reminder.sql:302). *)
DeliverLockRoutine ==
  /\ dPhase \in {"exec_locked", "suspending_exec"}
  /\ (routineState = "deleted" \/ "routine_r1" \notin tHeldLocks)
  /\ dHeldLocks' = IF routineState /= "deleted" THEN dHeldLocks \cup {"routine_r1"} ELSE dHeldLocks
  /\ dPhase' = IF dPhase = "suspending_exec" THEN "suspending_routine" ELSE "routine_locked"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine, dCheckedItems, dOpenItems, dRetries, tVars, stepCount, deliverOps>>

(* Single SQL LockRoomPendingWakes exclusive advisory lock (quiet_wake.go:294, wake_guard.go:176, quiet_wake.sql:10). *)
DeliverLockRoom ==
  /\ \/ (dPhase \in {"tx_begin", "locks_ready"} /\ dCheckedItems = DeliverNeededItems /\ ~dWantRoutine)
     \/ (dPhase = "routine_locked")
     \/ (dPhase = "suspending_routine" /\ routineState /= "deleted")
  /\ "room_wake_adv" \notin dHeldLocks
  /\ "room_wake_adv" \notin tHeldLocks
  /\ dHeldLocks' = dHeldLocks \cup {"room_wake_adv"}
  /\ dPhase' = IF dPhase = "suspending_routine" THEN "suspending_room" ELSE "room_locked"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantIds, dWantRebuildOwners, dWantRoutine, dCheckedItems, dOpenItems, dRetries, tVars, stepCount, deliverOps>>

DeliverRecheckUnavailable ==
  /\ dPhase = "room_locked" /\ dTarget \notin LivePendingWakes
  /\ IF dTargetIsRoutine /\ wakeRunState[dTarget] = "running" /\ routineState /= "deleted" THEN
       /\ dPhase' = "suspending_unavail"
       /\ dWantIds' = <<>> /\ dWantRebuildOwners' = <<>> /\ dWantRoutine' = FALSE
       /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0
       /\ UNCHANGED <<dTarget, dTargetIsRoutine>>
     ELSE ResetDeliver
  /\ SetWitness("deliver_unavailable", "unavailable", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, tVars, stepCount, deliverOps>>

DeliverRecheckSnooze ==
  /\ dPhase = "room_locked" /\ dTarget \in LivePendingWakes /\ DeliverWaitPositive(LivePendingWakes)
  /\ ResetDeliver
  /\ SetWitness("deliver_snooze", "snoozed", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, tVars, stepCount, deliverOps>>

DeliverRecheckLocksChanged ==
  /\ dPhase = "room_locked" /\ dTarget \in LivePendingWakes /\ ~DeliverWaitPositive(LivePendingWakes)
  /\ LET reqIds == RequiredLockIds(LivePendingOrder)
         reqRebuild == RequiredRebuildOwners(LivePendingOrder)
         reqRoutine == RequiredRoutine(LivePendingWakes)
     IN
       /\ (reqIds /= dWantIds \/ reqRebuild /= dWantRebuildOwners \/ reqRoutine /= dWantRoutine)
       /\ dRetries < MaxLockRetries
       /\ dPhase' = "tx_begin"
       /\ dWantIds' = reqIds
       /\ dWantRebuildOwners' = reqRebuild
       /\ dWantRoutine' = reqRoutine
       /\ dCheckedItems' = {} /\ dOpenItems' = {}
       /\ dHeldLocks' = {}
       /\ dRetries' = dRetries + 1
  /\ SetWitness("deliver_locks_changed", "locks_changed", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, tVars, stepCount, deliverOps>>

DeliverCommit ==
  /\ dPhase = "room_locked" /\ dTarget \in LivePendingWakes /\ ~DeliverWaitPositive(LivePendingWakes)
  /\ RequiredLockIds(LivePendingOrder) = dWantIds
  /\ RequiredRebuildOwners(LivePendingOrder) = dWantRebuildOwners
  /\ RequiredRoutine(LivePendingWakes) = dWantRoutine
  /\ LET pending == LivePendingWakes
         ord == LivePendingOrder
         blocksRoutine == BatchBlocksRoutine(pending)
         ready == {w \in pending : WakeReadyForDelivery(w, ord, pending)}
         deleted == {w \in pending : WakeDeletedInCommit(w, ord, pending)}
         ordered == OrderedReadySeq(ord, ready)
         planItems == DeliveredPlanItems(ready)
         targetDeferred == ~IsWakeDue(wakeKind[dTarget])
         nextWakeState == [w \in Wakes |->
            IF w \in ready THEN "delivered"
            ELSE IF w \in deleted THEN "deleted"
            ELSE wakeState[w]]
     IN
       /\ wakeState' = nextWakeState
       /\ pendingOrder' = RemoveFromSeq(pendingOrder, {w \in Wakes : nextWakeState[w] /= "pending"})
       /\ deliverCount' = [w \in Wakes |-> IF w \in ready THEN deliverCount[w] + 1 ELSE deliverCount[w]]
       /\ routineState' = IF blocksRoutine /\ routineState = "enabled" THEN "suspended" ELSE routineState
       /\ wakeRunState' = [w \in Wakes |->
            IF w \in ready /\ wakeKind[w] = "routine_t1" THEN "delivered"
            ELSE IF blocksRoutine /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running" THEN "skipped_inactive"
            ELSE wakeRunState[w]]
       /\ SetWitness("deliver_commit",
            IF targetDeferred THEN "delivered_and_snoozed"
            ELSE IF ready /= {} THEN "delivered"
            ELSE "delivered_zero",
            ordered, planItems)
  /\ ResetDeliver
  /\ UNCHANGED <<itemState, itemRev, revSeq, wakeKind, envVars, tVars, stepCount, deliverOps>>

DeliverSuspendUnavailable ==
  /\ \/ (dPhase = "suspending_room")
     \/ (dPhase = "suspending_routine" /\ routineState = "deleted")
     \/ (dPhase = "suspending_unavail" /\ roomState = "deleted")
  /\ LET shouldSuspend ==
       /\ dPhase = "suspending_room"
       /\ routineState /= "deleted" /\ wakeRunState[dTarget] = "running" /\ roomState /= "deleted"
       /\ (routineState = "suspended" \/ roomState = "archived" \/ ~agentActive \/ ~GrantAuthorized)
     IN
       /\ routineState' = IF shouldSuspend /\ routineState = "enabled" THEN "suspended" ELSE routineState
       /\ wakeRunState' = [w \in Wakes |->
            IF shouldSuspend /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running"
            THEN "skipped_inactive"
            ELSE wakeRunState[w]]
  /\ ResetDeliver
  /\ SetWitness("deliver_suspend_unavail", "suspended_unavail", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, revSeq, wakeState, wakeKind, deliverCount, pendingOrder, envVars, tVars, stepCount, deliverOps>>

(* ---- 3. Tracking Worker T: 1-to-1 SQL callback steps (tracking_items.go:200-434, service.go:1114-1159) ---- *)

TrackingStartApplyFor(op, targets, expectedRevOK) ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ op \in {"apply_update_open", "apply_update_done", "apply_close_idle", "apply_delete", "apply_prune"}
  /\ expectedRevOK \in BOOLEAN
  /\ (op = "apply_prune" => (targets = {} /\ expectedRevOK = TRUE))
  /\ (op = "apply_close_idle" => (targets \in {{"t1"}, {"t2"}} /\ expectedRevOK = TRUE))
  /\ (op \in {"apply_update_open", "apply_update_done", "apply_delete"} => targets \in ApplyTargetSets)
  /\ (~expectedRevOK => targets \in {{"t1"}, {"t2"}})
  /\ LET effectiveTargets == IF op = "apply_prune" THEN {ti \in Items : PruneSelected(ti)} ELSE targets
     IN
       /\ tOp' = op /\ tTargets' = effectiveTargets /\ tCheckedItems' = {}
       /\ tExpectedRevOK' = expectedRevOK /\ tHeldLocks' = {"owner_adv"}
       /\ tPhase' = IF effectiveTargets = {} THEN "items_locked" ELSE "locking_items"
  /\ stepCount' = stepCount + 1
  /\ SetWitness("tracking_start", "started", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, deliverOps>>

TrackingStartApply ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ \/ (\E op \in {"apply_update_open", "apply_update_done", "apply_delete"}, targets \in ApplyTargetSets :
           TrackingStartApplyFor(op, targets, TRUE))
     \/ (\E op \in {"apply_update_open", "apply_update_done", "apply_delete"}, targets \in {{"t1"}, {"t2"}} :
           TrackingStartApplyFor(op, targets, FALSE))
     \/ (\E targets \in {{"t1"}, {"t2"}} : TrackingStartApplyFor("apply_close_idle", targets, TRUE))
     \/ TrackingStartApplyFor("apply_prune", {}, TRUE)

TrackingStartDoneFor(ti, expectedRevOK) ==
  /\ stepCount < MaxSteps /\ tPhase = "idle" /\ ti \in Items /\ expectedRevOK \in BOOLEAN
  /\ tPhase' = "locking_items" /\ tOp' = "done_single" /\ tTargets' = {ti}
  /\ tCheckedItems' = {} /\ tExpectedRevOK' = expectedRevOK /\ tHeldLocks' = {}
  /\ stepCount' = stepCount + 1
  /\ SetWitness("tracking_start", "started", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, deliverOps>>

TrackingStartDone ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ \E ti \in Items, expectedRevOK \in BOOLEAN : TrackingStartDoneFor(ti, expectedRevOK)

(* Single batch SQL ORDER BY id FOR NO KEY UPDATE / CompleteTrackingItem (tracking_items.go:254,328,414). *)
TrackingLockItems ==
  /\ tPhase = "locking_items"
  /\ tTargets /= {}
  /\ tCheckedItems = {}
  /\ \A ti \in tTargets : ItemLock(ti) \notin dHeldLocks
  /\ LET locked == {ti \in tTargets : (itemState[ti] /= "deleted") /\ (tOp /= "done_single" \/ tExpectedRevOK)}
     IN
       /\ tCheckedItems' = tTargets
       /\ tHeldLocks' = tHeldLocks \cup {ItemLock(ti) : ti \in locked}
       /\ tPhase' = "items_locked"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tExpectedRevOK, stepCount, deliverOps>>

TrackingLockRoutine ==
  /\ tPhase = "items_locked" /\ TrackingNeedsRoutineLock /\ "routine_r1" \notin dHeldLocks
  /\ tHeldLocks' = tHeldLocks \cup {"routine_r1"} /\ tPhase' = "routine_locked"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tCheckedItems, tExpectedRevOK, stepCount, deliverOps>>

TrackingLockRoom ==
  /\ tPhase = "routine_locked"
  /\ TrackingNeedsRoomLock
  /\ "room_wake_adv" \notin dHeldLocks
  /\ tHeldLocks' = tHeldLocks \cup {"room_wake_adv"} /\ tPhase' = "room_locked"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tCheckedItems, tExpectedRevOK, stepCount, deliverOps>>

TrackingCommit ==
  /\ \/ (tPhase = "items_locked" /\ ~TrackingNeedsRoutineLock)
     \/ (tPhase = "routine_locked" /\ ~TrackingNeedsRoomLock)
     \/ (tPhase = "room_locked")
  /\ LET conflict ==
       CASE tOp \in {"apply_update_open", "apply_update_done"} ->
              (~tExpectedRevOK \/ \E ti \in tTargets : ~IsItemOpen(itemState[ti]))
         [] tOp \in {"apply_delete", "done_single"} ->
              (~tExpectedRevOK \/ \E ti \in tTargets : itemState[ti] = "deleted")
         [] OTHER -> FALSE
         idleBlocked ==
           (tOp = "apply_close_idle" /\
            (\A ti \in tTargets :
               itemState[ti] /= "open" \/ (ti = "t1" /\ routineState = "enabled" /\ roomState /= "deleted")))
         stoppedItems ==
           IF conflict \/ idleBlocked THEN {}
           ELSE IF tOp \in {"apply_update_done", "apply_close_idle", "apply_delete", "apply_prune", "done_single"} THEN tTargets
           ELSE {}
         hardDeletedItems ==
           IF conflict THEN {}
           ELSE IF tOp = "apply_delete" THEN tTargets
           ELSE IF tOp = "apply_prune" THEN {ti \in tTargets : itemState[ti] = "done_expired"}
           ELSE {}
         revBumpedT1 ==
           /\ ~conflict /\ ~idleBlocked /\ "t1" \in tTargets /\ itemState["t1"] /= "deleted"
           /\ (tOp \in {"apply_update_open", "apply_update_done", "done_single"} \/ (tOp = "apply_close_idle" /\ "t1" \in stoppedItems))
         revBumpedT2 ==
           /\ ~conflict /\ ~idleBlocked /\ "t2" \in tTargets /\ itemState["t2"] /= "deleted"
           /\ (tOp \in {"apply_update_open", "apply_update_done", "done_single"} \/ (tOp = "apply_close_idle" /\ "t2" \in stoppedItems))
         partialConflictSeqBump ==
           conflict /\ tOp \in {"apply_update_open", "apply_update_done"} /\ tTargets = {"t1", "t2"} /\ tExpectedRevOK /\ IsItemOpen(itemState["t1"]) /\ ~IsItemOpen(itemState["t2"])
         seqDelta == IF partialConflictSeqBump THEN 1 ELSE (IF revBumpedT1 THEN 1 ELSE 0) + (IF revBumpedT2 THEN 1 ELSE 0)
         stopR1 == ("t1" \in stoppedItems /\ routineState /= "deleted")
         nextWakeState == [w \in Wakes |->
            IF wakeState[w] /= "absent" /\ WakeTrackingItem(wakeKind[w]) \in hardDeletedItems THEN "deleted"
            ELSE IF wakeState[w] = "pending" /\ (
                      WakeTrackingItem(wakeKind[w]) \in stoppedItems \/
                      (stopR1 /\ IsRoutineKind(wakeKind[w]))) THEN "deleted"
            ELSE wakeState[w]]
     IN
       IF conflict THEN
         /\ revSeq' = revSeq + seqDelta
         /\ UNCHANGED <<itemState, itemRev, routineState, wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder>>
         /\ SetWitness("tracking_commit", "conflict", <<>>, {})
       ELSE IF idleBlocked THEN
         /\ UNCHANGED dbVars
         /\ SetWitness("tracking_commit", "idle_blocked", <<>>, {})
       ELSE
         /\ itemState' = [ti \in Items |->
              IF ti \in hardDeletedItems THEN "deleted"
              ELSE IF ti \in stoppedItems /\ tOp = "apply_prune" THEN itemState[ti]
              ELSE IF ti \in stoppedItems THEN "done_recent"
              ELSE IF tOp = "apply_update_open" /\ ti \in tTargets THEN (IF itemState[ti] = "open_future" THEN "open_future" ELSE "open")
              ELSE itemState[ti]]
         /\ itemRev' = [ti \in Items |->
              IF ti \in hardDeletedItems THEN 0
              ELSE IF ti = "t1" /\ revBumpedT1 THEN revSeq + 1
              ELSE IF ti = "t2" /\ revBumpedT2 THEN revSeq + (IF revBumpedT1 THEN 2 ELSE 1)
              ELSE itemRev[ti]]
         /\ revSeq' = revSeq + seqDelta
         /\ routineState' = IF stopR1 THEN "deleted" ELSE routineState
         /\ wakeState' = nextWakeState
         /\ pendingOrder' = RemoveFromSeq(pendingOrder, {w \in Wakes : nextWakeState[w] /= "pending"})
         /\ wakeRunState' = [w \in Wakes |-> IF stopR1 /\ wakeKind[w] = "routine_t1" THEN "deleted" ELSE wakeRunState[w]]
         /\ UNCHANGED <<wakeKind, deliverCount>>
         /\ SetWitness("tracking_commit", "committed", <<>>, {})
  /\ ResetTracking
  /\ UNCHANGED <<envVars, dVars, stepCount, deliverOps>>

(* ---- 4. Environment, Item Aging/Due, Authority, Room, Agent & Resume ---- *)

ItemDueChangeFor(ti, future) ==
  /\ stepCount < MaxSteps /\ ti \in Items /\ future \in BOOLEAN /\ IsItemOpen(itemState[ti])
  /\ (future <=> (itemState[ti] = "open")) /\ ItemLock(ti) \notin (dHeldLocks \cup tHeldLocks)
  /\ itemState' = [itemState EXCEPT ![ti] = IF future THEN "open_future" ELSE "open"]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<itemRev, revSeq, routineState, wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder, envVars, dVars, tVars, deliverOps>>

ItemDueChange == /\ stepCount < MaxSteps /\ \E ti \in Items, future \in BOOLEAN : ItemDueChangeFor(ti, future)

ItemExpireFor(ti) ==
  /\ stepCount < MaxSteps /\ ti \in Items /\ itemState[ti] = "done_recent" /\ ItemLock(ti) \notin (dHeldLocks \cup tHeldLocks)
  /\ itemState' = [itemState EXCEPT ![ti] = "done_expired"]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<itemRev, revSeq, routineState, wakeState, wakeKind, wakeRunState, deliverCount, pendingOrder, envVars, dVars, tVars, deliverOps>>

ItemExpire == /\ stepCount < MaxSteps /\ \E ti \in Items : ItemExpireFor(ti)

RoomQuietChangeFor(quiet) ==
  /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent") /\ quiet \in BOOLEAN /\ quiet /= roomQuiet
  /\ roomQuiet' = quiet /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, deferredDue, grantAuth, computerActive, webhookActive, roomState, agentActive, dVars, tVars, deliverOps>>

RoomQuietChange == /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent") /\ RoomQuietChangeFor(~roomQuiet)

MorningArrives ==
  /\ stepCount < MaxSteps /\ ~deferredDue /\ (\E w \in Wakes : wakeKind[w] = "event_deferred")
  /\ deferredDue' = TRUE /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, grantAuth, computerActive, webhookActive, roomState, agentActive, dVars, tVars, deliverOps>>

AuthorityChangeFor(target, state) ==
  /\ stepCount < MaxSteps
  /\ CASE target = "grant" ->
            /\ state \in GrantAuthStates /\ state /= grantAuth /\ (\E w \in Wakes : IsGrantKind(wakeKind[w]))
            /\ grantAuth' = state /\ UNCHANGED <<computerActive, webhookActive>>
       [] target = "computer" ->
            /\ state \in {"active", "removed"} /\ ((state = "active") /= computerActive) /\ (\E w \in Wakes : wakeKind[w] = "event_computer")
            /\ computerActive' = (state = "active") /\ UNCHANGED <<grantAuth, webhookActive>>
       [] target = "webhook" ->
            /\ state \in {"active", "revoked"} /\ ((state = "active") /= webhookActive) /\ (\E w \in Wakes : wakeKind[w] = "event_webhook")
            /\ webhookActive' = (state = "active") /\ UNCHANGED <<grantAuth, computerActive>>
       [] OTHER -> FALSE
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, deferredDue, roomState, agentActive, dVars, tVars, deliverOps>>

AuthorityChange ==
  /\ stepCount < MaxSteps
  /\ \/ (\E st \in GrantAuthStates : AuthorityChangeFor("grant", st))
     \/ (\E st \in {"active", "removed"} : AuthorityChangeFor("computer", st))
     \/ (\E st \in {"active", "revoked"} : AuthorityChangeFor("webhook", st))

RoomStateChangeFor(state, clearWakes) ==
  /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent") /\ state \in RoomStates /\ clearWakes \in BOOLEAN
  /\ state /= roomState /\ (roomState /= "deleted") /\ (state = "active" => ~clearWakes)
  /\ "exec_room" \notin dHeldLocks /\ "room_wake_adv" \notin (dHeldLocks \cup tHeldLocks)
  /\ LET nextWakeState == [w \in Wakes |-> IF state /= "active" /\ clearWakes /\ wakeState[w] = "pending" THEN "deleted" ELSE wakeState[w]]
     IN
       /\ roomState' = state
       /\ wakeState' = nextWakeState
       /\ pendingOrder' = RemoveFromSeq(pendingOrder, {w \in Wakes : nextWakeState[w] /= "pending"})
       /\ wakeRunState' = [w \in Wakes |->
            IF state /= "active" /\ clearWakes /\ wakeState[w] = "pending" /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running"
            THEN "canceled" ELSE wakeRunState[w]]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, revSeq, routineState, wakeKind, deliverCount, roomQuiet, deferredDue, grantAuth, computerActive, webhookActive, agentActive, dVars, tVars, deliverOps>>

RoomStateChange ==
  /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent")
  /\ IF roomState = "active" THEN \E st \in {"archived", "deleted"}, clearWakes \in BOOLEAN : RoomStateChangeFor(st, clearWakes)
     ELSE IF roomState = "archived" THEN RoomStateChangeFor("active", FALSE)
     ELSE FALSE

AgentStatusChangeFor(active) ==
  /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent") /\ active \in BOOLEAN /\ active /= agentActive
  /\ agentActive' = active /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, deferredDue, grantAuth, computerActive, webhookActive, roomState, dVars, tVars, deliverOps>>

AgentStatusChange == /\ stepCount < MaxSteps /\ (\E w \in Wakes : wakeState[w] /= "absent") /\ AgentStatusChangeFor(~agentActive)

ResumeRoutine ==
  /\ stepCount < MaxSteps /\ routineState = "suspended" /\ roomState = "active" /\ agentActive
  /\ "exec_room" \notin dHeldLocks /\ "routine_r1" \notin (dHeldLocks \cup tHeldLocks) /\ "room_wake_adv" \notin (dHeldLocks \cup tHeldLocks)
  /\ LET nextWakeState == [w \in Wakes |-> IF wakeState[w] = "pending" /\ IsRoutineKind(wakeKind[w]) THEN "deleted" ELSE wakeState[w]]
     IN
       /\ routineState' = "enabled"
       /\ wakeState' = nextWakeState
       /\ pendingOrder' = RemoveFromSeq(pendingOrder, {w \in Wakes : nextWakeState[w] /= "pending"})
       /\ wakeRunState' = [w \in Wakes |-> IF wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running" THEN "skipped_inactive" ELSE wakeRunState[w]]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("resume_routine", "resumed", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, revSeq, wakeKind, deliverCount, envVars, dVars, tVars, deliverOps>>

Quiescent ==
  /\ dPhase = "idle" /\ tPhase = "idle"
  /\ SetWitness("quiescent", "quiescent", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tVars, stepCount, deliverOps>>

Next ==
  \/ EnqueueWake \/ EnqueueRejectInvalid
  \/ DeliverStart \/ DeliverLockItems \/ DeliverLockExecRoom \/ DeliverLockRoutine \/ DeliverLockRoom
  \/ DeliverRecheckUnavailable \/ DeliverRecheckSnooze \/ DeliverRecheckLocksChanged
  \/ DeliverCommit \/ DeliverSuspendUnavailable
  \/ TrackingStartApply \/ TrackingStartDone \/ TrackingLockItems \/ TrackingLockRoutine \/ TrackingLockRoom \/ TrackingCommit
  \/ ItemDueChange \/ ItemExpire \/ RoomQuietChange \/ MorningArrives
  \/ AuthorityChange \/ RoomStateChange \/ AgentStatusChange \/ ResumeRoutine \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety & Action Invariants ---- *)

LockGraphAcyclic == (dHeldLocks \cap tHeldLocks) = {} /\ ~(DWaitingOnT /\ TWaitingOnD)

LockOrderPreserved ==
  [][
    /\ \A l \in (dHeldLocks' \ dHeldLocks) : ~HasHigherOrEqRank(dHeldLocks, l)
    /\ \A l \in (tHeldLocks' \ tHeldLocks) : ~HasHigherOrEqRank(tHeldLocks, l)
  ]_vars

WakeDeliveredAtMostOnce ==
  \A w \in Wakes :
    /\ deliverCount[w] <= 1
    /\ (wakeState[w] = "delivered" => deliverCount[w] = 1)
    /\ (deliverCount[w] = 1 => wakeState[w] \in {"delivered", "deleted"})

NoGhostDeliveryAfterClosureOrRevoke ==
  [][
    /\ \A w \in Wakes :
         (deliverCount'[w] > deliverCount[w]) =>
           /\ lastAction' = "deliver_commit" /\ "room_wake_adv" \in dHeldLocks /\ roomState = "active" /\ agentActive
           /\ wakeState[w] = "pending" /\ wakeState'[w] = "delivered"
           /\ (IsGrantKind(wakeKind[w]) => grantAuth = "active")
           /\ (wakeKind[w] = "event_computer" => computerActive)
           /\ (wakeKind[w] = "event_webhook" => webhookActive)
           /\ (IsRoutineKind(wakeKind[w]) =>
                 routineState = "enabled" /\ (wakeKind[w] = "routine_t1" => wakeRunState[w] = "running")
                 /\ grantAuth = "active" /\ IsItemOpen(itemState["t1"]) /\ "item_t1" \in dHeldLocks /\ "exec_room" \in dHeldLocks /\ "routine_r1" \in dHeldLocks)
           /\ (wakeKind[w] = "tracking_t2" => (IsItemOpen(itemState["t2"]) /\ "item_t2" \in dHeldLocks))
           /\ (wakeKind[w] = "plan_both" =>
                 lastDeliveredPlanItems' /= {} /\ \A ti \in lastDeliveredPlanItems' : IsItemOpen(itemState[ti]) /\ ItemLock(ti) \in dHeldLocks)
           /\ (wakeKind[w] = "plan_legacy" =>
                 /\ lastDeliveredPlanItems' /= {}
                 /\ \A ti \in lastDeliveredPlanItems' : IsItemOpen(itemState[ti]) /\ ItemLock(ti) \in dHeldLocks
                 /\ ~(wakeKind["w1"] = "plan_legacy" /\ wakeKind["w2"] = "plan_legacy" /\
                      deliverCount'["w1"] > deliverCount["w1"] /\ deliverCount'["w2"] > deliverCount["w2"]))
    /\ \A ti \in Items : IsItemDone(itemState[ti]) => ~IsItemOpen(itemState'[ti])
    /\ (lastAction' = "tracking_commit" /\ tOp = "apply_close_idle" /\ routineState = "enabled" /\ roomState /= "deleted") => itemState'["t1"] = itemState["t1"]
    /\ (lastAction' = "tracking_commit" /\ tOp = "apply_close_idle") => \A ti \in Items : (itemState[ti] = "open_future") => (itemState'[ti] = "open_future")
    /\ (lastAction' = "tracking_commit" /\ tOp = "apply_prune") => \A ti \in Items : (itemState[ti] = "done_recent") => (itemState'[ti] = "done_recent")
    /\ (lastAction' = "deliver_commit" /\ lastDeliveredPlanItems' /= {}) => \A ti \in lastDeliveredPlanItems' : IsItemOpen(itemState[ti])
    /\ (lastAction' = "deliver_commit") =>
         \A w \in Wakes :
           (wakeState[w] = "pending" /\ wakeState'[w] = "deleted") =>
             \/ (IsGrantKind(wakeKind[w]) /\ IsEventKind(wakeKind[w]) /\ grantAuth /= "active")
             \/ (wakeKind[w] = "event_computer" /\ ~computerActive)
             \/ (wakeKind[w] = "event_webhook" /\ ~webhookActive)
             \/ (IsRoutineKind(wakeKind[w]) /\ (routineState = "deleted" \/ ~IsItemOpen(itemState["t1"])))
             \/ (wakeKind[w] = "tracking_t2" /\ ~IsItemOpen(itemState["t2"]))
             \/ (wakeKind[w] = "plan_both" /\ ~IsItemOpen(itemState["t1"]) /\ ~IsItemOpen(itemState["t2"]))
             \/ (wakeKind[w] = "plan_legacy" /\
                   ((~IsItemOpen(itemState["t1"]) /\ ~IsItemOpen(itemState["t2"])) \/
                    (FirstAdmittedLegacy(LivePendingOrder, LivePendingWakes) \notin {"none", w})))
  ]_vars

QuietWindowAndUrgentPriority ==
  [][
    /\ \A w \in Wakes : (deliverCount'[w] > deliverCount[w]) => (roomQuiet /\ (wakeKind[w] = "event_deferred" => deferredDue))
    /\ (lastAction' = "deliver_commit" /\ Len(lastDeliveredSeq') = 2) => ~( ~IsUrgent(wakeKind[lastDeliveredSeq'[1]]) /\ IsUrgent(wakeKind[lastDeliveredSeq'[2]]) )
    /\ (lastAction' = "deliver_commit" /\ dTarget /= "none" /\ wakeKind[dTarget] = "event_deferred" /\ ~deferredDue) => lastResult' = "delivered_and_snoozed"
    /\ (lastAction' = "enqueue_rejected") => (wakeState' = wakeState /\ deliverCount' = deliverCount)
  ]_vars

SuspendedRoutineNoAutoReplay ==
  [][
    /\ (routineState = "suspended" /\ routineState' = "enabled") =>
         lastAction' = "resume_routine" /\ \A w \in Wakes : IsRoutineKind(wakeKind[w]) => (wakeState'[w] /= "pending" /\ wakeRunState'[w] /= "running")
    /\ (routineState = "suspended") => \A w \in Wakes : IsRoutineKind(wakeKind[w]) => (deliverCount'[w] = deliverCount[w])
    /\ (routineState' = "suspended") => \A w \in Wakes : (wakeKind[w] = "routine_t1") => (wakeRunState'[w] /= "running")
    /\ (lastAction' = "deliver_commit" /\ BatchBlocksRoutine(LivePendingWakes)) => routineState' = "suspended"
    /\ (lastAction' = "deliver_suspend_unavail" /\ routineState /= "deleted" /\ roomState /= "deleted" /\
        wakeRunState[dTarget] = "running" /\ (roomState = "archived" \/ ~agentActive \/ grantAuth /= "active")) =>
         (routineState' = "suspended" /\ \A w \in Wakes : (wakeKind[w] = "routine_t1") => (wakeRunState'[w] /= "running"))
  ]_vars

=============================================================================
