---------------- MODULE QuietWakeDelivery ----------------
EXTENDS Integers, Sequences

CONSTANTS MaxSteps, MaxDeliverOps, MaxLockRetries

Items == {"t1", "t2"}
OptItems == {"none", "t1", "t2"}
Wakes == {"w1", "w2"}
OptWakes == {"none", "w1", "w2"}
WakeStates == {"absent", "pending", "delivered", "deleted"}
WakeKinds == {
  "none", "review", "event_urgent", "event_deferred",
  "routine_t1", "routine_legacy", "tracking_t2", "plan_both", "plan_legacy"
}
ItemStates == {"open", "done", "deleted"}
RoutineStates == {"enabled", "suspended", "deleted"}
RunStates == {"none", "running", "delivered", "skipped_inactive", "canceled", "deleted"}
RejectReasons == {"event_no_authority", "multiple_authorities", "unknown_source"}

Locks == {"owner_adv", "item_t1", "item_t2", "exec_room", "routine_r1", "room_wake_adv"}

DeliverPhases == {"idle", "tx_begin", "locks_ready", "room_locked", "suspending_unavail"}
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
  itemState, itemRev, routineState, wakeState, wakeKind, wakeRunState, deliverCount,
  roomQuiet, deferredDue, grantActive, roomArchived, agentActive,
  dPhase, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine,
  dCheckedItems, dOpenItems, dHeldLocks, dRetries,
  tPhase, tOp, tTargets, tCheckedItems, tExpectedRevOK, tHeldLocks,
  stepCount, deliverOps,
  lastAction, lastResult, lastDeliveredSeq, lastDeliveredPlanItems

vars == <<
  itemState, itemRev, routineState, wakeState, wakeKind, wakeRunState, deliverCount,
  roomQuiet, deferredDue, grantActive, roomArchived, agentActive,
  dPhase, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine,
  dCheckedItems, dOpenItems, dHeldLocks, dRetries,
  tPhase, tOp, tTargets, tCheckedItems, tExpectedRevOK, tHeldLocks,
  stepCount, deliverOps,
  lastAction, lastResult, lastDeliveredSeq, lastDeliveredPlanItems
>>

dbVars == <<itemState, itemRev, routineState, wakeState, wakeKind, wakeRunState, deliverCount>>
envVars == <<roomQuiet, deferredDue, grantActive, roomArchived, agentActive>>
dVars == <<
  dPhase, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine,
  dCheckedItems, dOpenItems, dHeldLocks, dRetries
>>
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

(* Live queue visibility predicate matching GetPendingWakeRoom / ListUndeliveredWakes (quiet_wake.sql:13-37). *)
RoomQueueLive == ~roomArchived /\ agentActive

PendingWakes == {w \in Wakes : wakeState[w] = "pending"}
LivePendingWakes == IF RoomQueueLive THEN PendingWakes ELSE {}

IsWakeDue(k) == IF k = "event_deferred" THEN deferredDue ELSE k /= "none"
IsUrgent(k) == k = "event_urgent"
IsEventKind(k) == k \in {"event_urgent", "event_deferred"}
IsRoutineKind(k) == k \in {"routine_t1", "routine_legacy"}

WakeTrackingItem(k) ==
  IF IsRoutineKind(k) THEN "t1"
  ELSE IF k = "tracking_t2" THEN "t2"
  ELSE "none"

WakePlanItems(k) == IF k = "plan_both" THEN {"t1", "t2"} ELSE {}

(* Mirrors deliveryLocks (quiet_wake.go:404-420). *)
RequiredItems(pending) ==
  UNION {
    (IF WakeTrackingItem(wakeKind[w]) /= "none" THEN {WakeTrackingItem(wakeKind[w])} ELSE {})
    \cup WakePlanItems(wakeKind[w])
    : w \in {x \in pending : IsWakeDue(wakeKind[x])}
  }

RequiredRebuild(pending) ==
  \E w \in pending : IsWakeDue(wakeKind[w]) /\ wakeKind[w] = "plan_legacy"

(* Mirrors dueWakeRoutines (wake_guard.go:19-29). *)
RequiredRoutine(pending) ==
  \E w \in pending : IsWakeDue(wakeKind[w]) /\ IsRoutineKind(wakeKind[w])

(* Mirrors deliverWait (quiet_wake.go:440-453). *)
DeliverWaitPositive(pending) ==
  IF pending = {} THEN FALSE
  ELSE IF \E w \in pending : IsWakeDue(wakeKind[w]) THEN ~roomQuiet
  ELSE TRUE

(* Mirrors LockDeliveryTrackingItems WHERE id = ANY(ids) OR owner = ANY(rebuild_owners) (quiet_wake.sql:327-330). *)
DeliverNeededItems == IF dWantRebuild THEN Items ELSE dWantItems

NextDeliverItem ==
  IF "t1" \in (DeliverNeededItems \ dCheckedItems) THEN "t1"
  ELSE IF "t2" \in (DeliverNeededItems \ dCheckedItems) THEN "t2"
  ELSE "none"

NextTrackingItem ==
  IF "t1" \in (tTargets \ tCheckedItems) THEN "t1"
  ELSE IF "t2" \in (tTargets \ tCheckedItems) THEN "t2"
  ELSE "none"

(* Does T's operation need RoutineLock(r1) FOR UPDATE (tracking_items.go:263-421)? *)
TrackingNeedsRoutineLock ==
  /\ routineState /= "deleted"
  /\ ( \/ (tOp = "apply_update_done" /\ tExpectedRevOK /\ "t1" \in tTargets /\ (\A ti \in tTargets : itemState[ti] = "open"))
       \/ (tOp = "apply_close_idle" /\ "t1" \in tTargets /\ itemState["t1"] = "open")
       \/ (tOp = "apply_delete" /\ "t1" \in tTargets)
       \/ (tOp = "apply_prune" /\ "t1" \in tTargets /\ itemState["t1"] = "done")
       \/ (tOp = "done_single" /\ tExpectedRevOK /\ "t1" \in tTargets /\ itemState["t1"] /= "deleted") )

(* Does T's stopTrackingTx acquire LockRoomPendingWakes via cancelRoutineWakesTx (service.go:1142-1155)? *)
TrackingStopsRoutine ==
  /\ TrackingNeedsRoutineLock
  /\ (tOp /= "apply_close_idle" \/ routineState = "suspended")

TrackingNeedsRoomLock ==
  /\ TrackingStopsRoutine
  /\ \E w \in PendingWakes : IsRoutineKind(wakeKind[w])

(* Routine admission & suspension predicates mirroring admitRoutineWake (wake_guard.go:62-97). *)
RoutineWakeBlocked(w) ==
  /\ IsRoutineKind(wakeKind[w])
  /\ IsWakeDue(wakeKind[w])
  /\ routineState /= "deleted"
  /\ ( \/ routineState = "suspended"
       \/ ( (wakeKind[w] = "routine_legacy" \/ wakeRunState[w] = "running")
            /\ (~grantActive \/ ~RoomQueueLive) ) )

BatchBlocksRoutine(pending) == \E w \in pending : RoutineWakeBlocked(w)

(* Mirrors planWakeDelivery + routine/event authorization (quiet_wake.go:316-344, wake_guard.go:62-97). *)
WakeAdmitted(w, pending) ==
  /\ w \in pending
  /\ IsWakeDue(wakeKind[w])
  /\ CASE wakeKind[w] = "review" -> TRUE
       [] wakeKind[w] = "event_urgent" -> grantActive
       [] wakeKind[w] = "event_deferred" -> grantActive
       [] wakeKind[w] = "routine_t1" ->
            /\ routineState /= "deleted"
            /\ wakeRunState[w] = "running"
            /\ ~BatchBlocksRoutine(pending)
       [] wakeKind[w] = "routine_legacy" ->
            /\ routineState /= "deleted"
            /\ ~BatchBlocksRoutine(pending)
       [] wakeKind[w] = "tracking_t2" -> TRUE
       [] wakeKind[w] = "plan_both" -> TRUE
       [] wakeKind[w] = "plan_legacy" -> TRUE
       [] OTHER -> FALSE

(* Mirrors tracking-item open filter + plan refresh/legacy single-reconcile (quiet_wake.go:355-389). *)
LegacyConsumedByW1(pending) ==
  WakeAdmitted("w1", pending) /\ wakeKind["w1"] = "plan_legacy"

WakeReadyForDelivery(w, pending) ==
  /\ WakeAdmitted(w, pending)
  /\ CASE IsRoutineKind(wakeKind[w]) -> "t1" \in dOpenItems
       [] wakeKind[w] = "tracking_t2" -> "t2" \in dOpenItems
       [] wakeKind[w] = "plan_both" -> ({"t1", "t2"} \cap dOpenItems) /= {}
       [] wakeKind[w] = "plan_legacy" ->
            /\ dOpenItems /= {}
            /\ (w = "w1" \/ ~LegacyConsumedByW1(pending))
       [] OTHER -> TRUE

WakeDeletedInCommit(w, pending) ==
  /\ w \in pending
  /\ IsWakeDue(wakeKind[w])
  /\ ~WakeReadyForDelivery(w, pending)
  /\ CASE wakeKind[w] = "event_urgent" -> ~grantActive
       [] wakeKind[w] = "event_deferred" -> ~grantActive
       [] IsRoutineKind(wakeKind[w]) ->
            \/ routineState = "deleted"
            \/ (WakeAdmitted(w, pending) /\ "t1" \notin dOpenItems)
       [] wakeKind[w] = "tracking_t2" -> "t2" \notin dOpenItems
       [] wakeKind[w] = "plan_both" -> ({"t1", "t2"} \cap dOpenItems) = {}
       [] wakeKind[w] = "plan_legacy" -> (dOpenItems = {} \/ (w = "w2" /\ LegacyConsumedByW1(pending)))
       [] OTHER -> FALSE

(* Urgent-before-normal ordering preserving (w1 before w2) within each partition (quiet_wake.go:453-485). *)
OrderedReadySeq(ready) ==
  LET u1 == IF "w1" \in ready /\ IsUrgent(wakeKind["w1"]) THEN <<"w1">> ELSE <<>>
      u2 == IF "w2" \in ready /\ IsUrgent(wakeKind["w2"]) THEN <<"w2">> ELSE <<>>
      n1 == IF "w1" \in ready /\ ~IsUrgent(wakeKind["w1"]) THEN <<"w1">> ELSE <<>>
      n2 == IF "w2" \in ready /\ ~IsUrgent(wakeKind["w2"]) THEN <<"w2">> ELSE <<>>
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
  /\ dWantItems' = {} /\ dWantRebuild' = FALSE /\ dWantRoutine' = FALSE
  /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0

ResetTracking ==
  /\ tPhase' = "idle" /\ tOp' = "none" /\ tTargets' = {}
  /\ tCheckedItems' = {} /\ tExpectedRevOK' = TRUE /\ tHeldLocks' = {}

SetWitness(act, res, seq, planItems) ==
  /\ lastAction' = act /\ lastResult' = res
  /\ lastDeliveredSeq' = seq /\ lastDeliveredPlanItems' = planItems

(* Lock wait-for predicates between concurrent Deliver (D) and Tracking (T). *)
DWaitingOnT ==
  \/ (dPhase = "tx_begin" /\ NextDeliverItem /= "none" /\ ItemLock(NextDeliverItem) \in tHeldLocks)
  \/ (dPhase = "locks_ready" /\ dWantRoutine /\ "routine_r1" \in tHeldLocks)
  \/ (dPhase = "locks_ready" /\ ~dWantRoutine /\ "room_wake_adv" \in tHeldLocks)
  \/ (dPhase = "suspending_unavail" /\ ("routine_r1" \in tHeldLocks \/ "room_wake_adv" \in tHeldLocks))

TWaitingOnD ==
  \/ (tPhase = "locking_items" /\ NextTrackingItem /= "none" /\ ItemLock(NextTrackingItem) \in dHeldLocks)
  \/ (tPhase = "items_locked" /\ TrackingNeedsRoutineLock /\ "routine_r1" \in dHeldLocks)
  \/ (tPhase = "routine_locked" /\ TrackingNeedsRoomLock /\ "room_wake_adv" \in dHeldLocks)

TypeOK ==
  /\ itemState \in [Items -> ItemStates]
  /\ itemRev \in [Items -> 0..(MaxSteps + 1)]
  /\ \A ti \in Items : (itemState[ti] = "deleted") <=> (itemRev[ti] = 0)
  /\ routineState \in RoutineStates
  /\ wakeState \in [Wakes -> WakeStates]
  /\ wakeKind \in [Wakes -> WakeKinds]
  /\ wakeRunState \in [Wakes -> RunStates]
  /\ deliverCount \in [Wakes -> 0..2]
  /\ \A w \in Wakes :
       /\ (wakeState[w] = "absent") <=> (wakeKind[w] = "none")
       /\ (wakeKind[w] /= "routine_t1") => (wakeRunState[w] = "none")
       /\ (wakeKind[w] = "routine_t1") => (wakeRunState[w] /= "none")
       /\ (wakeState[w] = "absent") => (deliverCount[w] = 0)
  /\ roomQuiet \in BOOLEAN /\ deferredDue \in BOOLEAN /\ grantActive \in BOOLEAN
  /\ roomArchived \in BOOLEAN /\ agentActive \in BOOLEAN
  /\ dPhase \in DeliverPhases /\ dTarget \in OptWakes /\ dTargetIsRoutine \in BOOLEAN
  /\ dWantItems \subseteq Items /\ dWantRebuild \in BOOLEAN /\ dWantRoutine \in BOOLEAN
  /\ dCheckedItems \subseteq Items /\ dOpenItems \subseteq dCheckedItems
  /\ dHeldLocks \subseteq (Locks \ {"owner_adv"}) /\ dRetries \in 0..MaxLockRetries
  /\ (dPhase = "idle") <=> (dTarget = "none")
  /\ (dPhase = "idle") => (dHeldLocks = {} /\ dWantItems = {} /\ ~dWantRebuild /\ ~dWantRoutine /\ dCheckedItems = {} /\ dOpenItems = {} /\ dRetries = 0 /\ ~dTargetIsRoutine)
  /\ tPhase \in TrackingPhases /\ tOp \in TrackingOps
  /\ tTargets \subseteq Items /\ tCheckedItems \subseteq tTargets
  /\ tExpectedRevOK \in BOOLEAN /\ tHeldLocks \subseteq (Locks \ {"exec_room"})
  /\ (tPhase = "idle") <=> (tOp = "none")
  /\ (tPhase = "idle") => (tHeldLocks = {} /\ tTargets = {} /\ tCheckedItems = {})
  /\ stepCount \in 0..MaxSteps /\ deliverOps \in 0..MaxDeliverOps
  /\ lastAction \in ActionKinds /\ lastResult \in ActionResults
  /\ lastDeliveredSeq \in {<<>>, <<"w1">>, <<"w2">>, <<"w1", "w2">>, <<"w2", "w1">>}
  /\ lastDeliveredPlanItems \subseteq Items

Init ==
  /\ itemState = [ti \in Items |-> "open"]
  /\ itemRev = [ti \in Items |-> 1]
  /\ routineState = "enabled"
  /\ wakeState = [w \in Wakes |-> "absent"]
  /\ wakeKind = [w \in Wakes |-> "none"]
  /\ wakeRunState = [w \in Wakes |-> "none"]
  /\ deliverCount = [w \in Wakes |-> 0]
  /\ roomQuiet = TRUE /\ deferredDue = FALSE /\ grantActive = TRUE
  /\ roomArchived = FALSE /\ agentActive = TRUE
  /\ dPhase = "idle" /\ dTarget = "none" /\ dTargetIsRoutine = FALSE
  /\ dWantItems = {} /\ dWantRebuild = FALSE /\ dWantRoutine = FALSE
  /\ dCheckedItems = {} /\ dOpenItems = {} /\ dHeldLocks = {} /\ dRetries = 0
  /\ tPhase = "idle" /\ tOp = "none" /\ tTargets = {} /\ tCheckedItems = {}
  /\ tExpectedRevOK = TRUE /\ tHeldLocks = {}
  /\ stepCount = 0 /\ deliverOps = 0
  /\ lastAction = "none" /\ lastResult = "none"
  /\ lastDeliveredSeq = <<>> /\ lastDeliveredPlanItems = {}

(* ---- 1. Wake Enqueue (quiet_wake.go:102-177) ---- *)

EnqueueWakeFor(w, kind) ==
  /\ stepCount < MaxSteps
  /\ w \in Wakes /\ kind \in (WakeKinds \ {"none"})
  /\ wakeState[w] = "absent"
  /\ (w = "w2" => wakeState["w1"] /= "absent")
  /\ (IsRoutineKind(kind) => (itemState["t1"] = "open" /\ routineState = "enabled"))
  /\ (kind = "tracking_t2" => itemState["t2"] /= "deleted")
  /\ (kind = "plan_both" => (agentActive /\ itemState["t1"] = "open" /\ itemState["t2"] = "open"))
  /\ (kind = "plan_legacy" => (agentActive /\ (itemState["t1"] = "open" \/ itemState["t2"] = "open")))
  /\ wakeState' = [wakeState EXCEPT ![w] = "pending"]
  /\ wakeKind' = [wakeKind EXCEPT ![w] = kind]
  /\ wakeRunState' = [wakeRunState EXCEPT ![w] = IF kind = "routine_t1" THEN "running" ELSE "none"]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("enqueue", "enqueued", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, routineState, deliverCount, envVars, dVars, tVars, deliverOps>>

EnqueueWake ==
  /\ stepCount < MaxSteps
  /\ \E w \in Wakes, kind \in (WakeKinds \ {"none"}) : EnqueueWakeFor(w, kind)

(* EnqueueTx validation rejection (quiet_wake.go:103-125): no DB mutation. *)
EnqueueRejectInvalidFor(reason) ==
  /\ stepCount < MaxSteps /\ reason \in RejectReasons
  /\ stepCount' = stepCount + 1
  /\ SetWitness(
       "enqueue_rejected",
       CASE reason = "event_no_authority"   -> "rejected_no_auth"
         [] reason = "multiple_authorities" -> "rejected_multi_auth"
         [] reason = "unknown_source"       -> "rejected_unknown_src",
       <<>>,
       {}
     )
  /\ UNCHANGED <<dbVars, envVars, dVars, tVars, deliverOps>>

EnqueueRejectInvalid ==
  /\ stepCount < MaxSteps
  /\ \E reason \in RejectReasons : EnqueueRejectInvalidFor(reason)

(* ---- 2. Deliver Worker D (quiet_wake.go:240-399, wake_guard.go:19-213) ---- *)

DeliverStartFor(w) ==
  /\ deliverOps < MaxDeliverOps /\ dPhase = "idle" /\ w \in Wakes /\ wakeState[w] /= "absent"
  /\ LET isRoutineRun == (wakeKind[w] = "routine_t1")
     IN
       IF w \in LivePendingWakes THEN
         /\ dPhase' = "tx_begin" /\ dTarget' = w /\ dTargetIsRoutine' = isRoutineRun
         /\ dWantItems' = {} /\ dWantRebuild' = FALSE /\ dWantRoutine' = FALSE
         /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0
         /\ SetWitness("deliver_start", "started", <<>>, {})
       ELSE IF wakeState[w] = "delivered" /\ RoomQueueLive THEN
         /\ UNCHANGED dVars
         /\ SetWitness("deliver_start", "noop_already_delivered", <<>>, {})
       ELSE IF isRoutineRun /\ wakeRunState[w] = "running" /\ routineState /= "deleted" THEN
         /\ dPhase' = "suspending_unavail" /\ dTarget' = w /\ dTargetIsRoutine' = TRUE
         /\ dWantItems' = {} /\ dWantRebuild' = FALSE /\ dWantRoutine' = FALSE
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

(* Acquires FOR SHARE on memory_index.tracking_items in canonical ORDER BY id (quiet_wake.sql:327-330). *)
DeliverLockItemFor(ti) ==
  /\ dPhase = "tx_begin"
  /\ ti \in Items /\ ti = NextDeliverItem
  /\ ItemLock(ti) \notin tHeldLocks
  /\ LET checkedNext == dCheckedItems \cup {ti}
         isOpen == (itemState[ti] = "open")
     IN
       /\ dCheckedItems' = checkedNext
       /\ dOpenItems' = IF isOpen THEN dOpenItems \cup {ti} ELSE dOpenItems
       /\ dHeldLocks' = IF isOpen THEN dHeldLocks \cup {ItemLock(ti)} ELSE dHeldLocks
       /\ dPhase' = IF checkedNext = DeliverNeededItems THEN "locks_ready" ELSE "tx_begin"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine, dRetries, tVars, stepCount, deliverOps>>

DeliverLockItem ==
  /\ dPhase = "tx_begin" /\ NextDeliverItem /= "none"
  /\ DeliverLockItemFor(NextDeliverItem)

(* Acquires ExecRoomLock + RoutineLock(r1) FOR NO KEY UPDATE (wake_guard.go:32-54). *)
DeliverLockRoutine ==
  /\ dPhase \in {"tx_begin", "locks_ready"}
  /\ dCheckedItems = DeliverNeededItems
  /\ dWantRoutine
  /\ "exec_room" \notin dHeldLocks
  /\ "routine_r1" \notin tHeldLocks
  /\ dHeldLocks' = dHeldLocks \cup {"exec_room", "routine_r1"}
  /\ dPhase' = "locks_ready"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine, dCheckedItems, dOpenItems, dRetries, tVars, stepCount, deliverOps>>

(* Acquires LockRoomPendingWakes exclusive advisory lock (quiet_wake.go:294, quiet_wake.sql:10). *)
DeliverLockRoom ==
  /\ dPhase \in {"tx_begin", "locks_ready"}
  /\ dCheckedItems = DeliverNeededItems
  /\ (~dWantRoutine \/ "routine_r1" \in dHeldLocks)
  /\ "room_wake_adv" \notin dHeldLocks
  /\ "room_wake_adv" \notin tHeldLocks
  /\ dHeldLocks' = dHeldLocks \cup {"room_wake_adv"}
  /\ dPhase' = "room_locked"
  /\ SetWitness("deliver_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, dWantItems, dWantRebuild, dWantRoutine, dCheckedItems, dOpenItems, dRetries, tVars, stepCount, deliverOps>>

(* Target wake vanished from live queue before commit: errWakeUnavailable (quiet_wake.go:301-303). *)
DeliverRecheckUnavailable ==
  /\ dPhase = "room_locked"
  /\ dTarget \notin LivePendingWakes
  /\ IF dTargetIsRoutine /\ wakeRunState[dTarget] = "running" /\ routineState /= "deleted" THEN
       /\ dPhase' = "suspending_unavail"
       /\ dWantItems' = {} /\ dWantRebuild' = FALSE /\ dWantRoutine' = FALSE
       /\ dCheckedItems' = {} /\ dOpenItems' = {} /\ dHeldLocks' = {} /\ dRetries' = 0
       /\ UNCHANGED <<dTarget, dTargetIsRoutine>>
     ELSE
       ResetDeliver
  /\ SetWitness("deliver_unavailable", "unavailable", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, tVars, stepCount, deliverOps>>

(* Room not quiet or all wakes still deferred: deliverWait > 0 -> rollback & snooze (quiet_wake.go:308-310). *)
DeliverRecheckSnooze ==
  /\ dPhase = "room_locked"
  /\ dTarget \in LivePendingWakes
  /\ DeliverWaitPositive(LivePendingWakes)
  /\ ResetDeliver
  /\ SetWitness("deliver_snooze", "snoozed", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, tVars, stepCount, deliverOps>>

(* Required lock set changed: rollback, release all locks, retry in canonical order (quiet_wake.go:311-315). *)
DeliverRecheckLocksChanged ==
  /\ dPhase = "room_locked"
  /\ dTarget \in LivePendingWakes
  /\ ~DeliverWaitPositive(LivePendingWakes)
  /\ LET reqItems == RequiredItems(LivePendingWakes)
         reqRebuild == RequiredRebuild(LivePendingWakes)
         reqRoutine == RequiredRoutine(LivePendingWakes)
     IN
       /\ (reqItems /= dWantItems \/ reqRebuild /= dWantRebuild \/ reqRoutine /= dWantRoutine)
       /\ dRetries < MaxLockRetries
       /\ dPhase' = "tx_begin"
       /\ dWantItems' = reqItems
       /\ dWantRebuild' = reqRebuild
       /\ dWantRoutine' = reqRoutine
       /\ dCheckedItems' = {}
       /\ dOpenItems' = {}
       /\ dHeldLocks' = {}
       /\ dRetries' = dRetries + 1
  /\ SetWitness("deliver_locks_changed", "locks_changed", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dTarget, dTargetIsRoutine, tVars, stepCount, deliverOps>>

(* Plan, suspend blocked routines, reconcile tracking/plans, deliver ready wakes, commit (quiet_wake.go:316-398). *)
DeliverCommit ==
  /\ dPhase = "room_locked"
  /\ dTarget \in LivePendingWakes
  /\ ~DeliverWaitPositive(LivePendingWakes)
  /\ RequiredItems(LivePendingWakes) = dWantItems
  /\ RequiredRebuild(LivePendingWakes) = dWantRebuild
  /\ RequiredRoutine(LivePendingWakes) = dWantRoutine
  /\ LET pending == LivePendingWakes
         blocksRoutine == BatchBlocksRoutine(pending)
         ready == {w \in pending : WakeReadyForDelivery(w, pending)}
         deleted == {w \in pending : WakeDeletedInCommit(w, pending)}
         ordered == OrderedReadySeq(ready)
         planItems == DeliveredPlanItems(ready)
         targetDeferred == ~IsWakeDue(wakeKind[dTarget])
     IN
       /\ wakeState' = [w \in Wakes |->
            IF w \in ready THEN "delivered"
            ELSE IF w \in deleted THEN "deleted"
            ELSE wakeState[w]]
       /\ deliverCount' = [w \in Wakes |->
            IF w \in ready THEN deliverCount[w] + 1 ELSE deliverCount[w]]
       /\ routineState' = IF blocksRoutine /\ routineState = "enabled" THEN "suspended" ELSE routineState
       /\ wakeRunState' = [w \in Wakes |->
            IF w \in ready /\ wakeKind[w] = "routine_t1" THEN "delivered"
            ELSE IF blocksRoutine /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running" THEN "skipped_inactive"
            ELSE wakeRunState[w]]
       /\ SetWitness(
            "deliver_commit",
            IF targetDeferred THEN "delivered_and_snoozed"
            ELSE IF ready /= {} THEN "delivered"
            ELSE "delivered_zero",
            ordered,
            planItems
          )
  /\ ResetDeliver
  /\ UNCHANGED <<itemState, itemRev, wakeKind, envVars, tVars, stepCount, deliverOps>>

(* suspendUnavailableWake (wake_guard.go:151-213): locks ExecRoom -> Routine -> RoomWakeAdv, settles sibling runs. *)
DeliverSuspendUnavailable ==
  /\ dPhase = "suspending_unavail"
  /\ "routine_r1" \notin tHeldLocks
  /\ "room_wake_adv" \notin tHeldLocks
  /\ LET shouldSuspend ==
       /\ routineState /= "deleted"
       /\ wakeRunState[dTarget] = "running"
       /\ (routineState = "suspended" \/ roomArchived \/ ~agentActive \/ ~grantActive)
     IN
       /\ routineState' = IF shouldSuspend /\ routineState = "enabled" THEN "suspended" ELSE routineState
       /\ wakeRunState' = [w \in Wakes |->
            IF shouldSuspend /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running"
            THEN "skipped_inactive"
            ELSE wakeRunState[w]]
  /\ ResetDeliver
  /\ SetWitness("deliver_suspend_unavail", "suspended_unavail", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, wakeState, wakeKind, deliverCount, envVars, tVars, stepCount, deliverOps>>

(* ---- 3. Tracking Worker T (tracking_items.go:196-428, service.go:1114-1155) ---- *)

TrackingStartApplyFor(op, targets, expectedRevOK) ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ op \in {"apply_update_open", "apply_update_done", "apply_close_idle", "apply_delete", "apply_prune"}
  /\ expectedRevOK \in BOOLEAN
  /\ (op = "apply_prune" => (targets = {} /\ expectedRevOK = TRUE))
  /\ (op = "apply_close_idle" => (targets \in {{"t1"}, {"t2"}} /\ expectedRevOK = TRUE))
  /\ (op \in {"apply_update_open", "apply_update_done", "apply_delete"} => targets \in ApplyTargetSets)
  /\ (~expectedRevOK => targets \in {{"t1"}, {"t2"}})
  /\ LET effectiveTargets ==
       IF op = "apply_prune" THEN {ti \in Items : itemState[ti] = "done"} ELSE targets
     IN
       /\ tOp' = op
       /\ tTargets' = effectiveTargets
       /\ tCheckedItems' = {}
       /\ tExpectedRevOK' = expectedRevOK
       /\ tHeldLocks' = {"owner_adv"}
       /\ tPhase' = IF effectiveTargets = {} THEN "items_locked" ELSE "locking_items"
  /\ stepCount' = stepCount + 1
  /\ SetWitness("tracking_start", "started", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, deliverOps>>

TrackingStartApply ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ \/ (\E op \in {"apply_update_open", "apply_update_done", "apply_delete"},
            targets \in ApplyTargetSets :
              TrackingStartApplyFor(op, targets, TRUE))
     \/ (\E op \in {"apply_update_open", "apply_update_done", "apply_delete"},
            targets \in {{"t1"}, {"t2"}} :
              TrackingStartApplyFor(op, targets, FALSE))
     \/ (\E targets \in {{"t1"}, {"t2"}} :
          TrackingStartApplyFor("apply_close_idle", targets, TRUE))
     \/ TrackingStartApplyFor("apply_prune", {}, TRUE)

(* TrackingService.Done (tracking_items.go:406-428): single item, NO OwnerAdvLock. *)
TrackingStartDoneFor(ti, expectedRevOK) ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ ti \in Items /\ expectedRevOK \in BOOLEAN
  /\ tPhase' = "locking_items"
  /\ tOp' = "done_single"
  /\ tTargets' = {ti}
  /\ tCheckedItems' = {}
  /\ tExpectedRevOK' = expectedRevOK
  /\ tHeldLocks' = {}
  /\ stepCount' = stepCount + 1
  /\ SetWitness("tracking_start", "started", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, deliverOps>>

TrackingStartDone ==
  /\ stepCount < MaxSteps /\ tPhase = "idle"
  /\ \E ti \in Items, expectedRevOK \in BOOLEAN : TrackingStartDoneFor(ti, expectedRevOK)

(* Locks tracking_items rows in canonical ORDER BY id FOR NO KEY UPDATE (tracking_items.go:246,321,415). *)
TrackingLockItemFor(ti) ==
  /\ tPhase = "locking_items"
  /\ ti \in Items /\ ti = NextTrackingItem
  /\ ItemLock(ti) \notin dHeldLocks
  /\ LET checkedNext == tCheckedItems \cup {ti}
         rowExists == (itemState[ti] /= "deleted")
     IN
       /\ tCheckedItems' = checkedNext
       /\ tHeldLocks' = IF rowExists THEN tHeldLocks \cup {ItemLock(ti)} ELSE tHeldLocks
       /\ tPhase' = IF checkedNext = tTargets THEN "items_locked" ELSE "locking_items"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tExpectedRevOK, stepCount, deliverOps>>

TrackingLockItem ==
  /\ tPhase = "locking_items" /\ NextTrackingItem /= "none"
  /\ TrackingLockItemFor(NextTrackingItem)

(* Acquires RoutineLock(r1) FOR UPDATE in CloseIfIdle / DeleteTrackingItemRoutinesTx (tracking_items.go:296, reminder.sql:232). *)
TrackingLockRoutine ==
  /\ tPhase = "items_locked"
  /\ TrackingNeedsRoutineLock
  /\ "routine_r1" \notin dHeldLocks
  /\ tHeldLocks' = tHeldLocks \cup {"routine_r1"}
  /\ tPhase' = "routine_locked"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tCheckedItems, tExpectedRevOK, stepCount, deliverOps>>

(* Acquires LockRoomPendingWakes in cancelRoutineWakesTx when stopping r1 with undelivered wakes (service.go:1153). *)
TrackingLockRoom ==
  /\ tPhase = "routine_locked"
  /\ TrackingNeedsRoomLock
  /\ "room_wake_adv" \notin dHeldLocks
  /\ tHeldLocks' = tHeldLocks \cup {"room_wake_adv"}
  /\ tPhase' = "room_locked"
  /\ SetWitness("tracking_lock", "locked", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tOp, tTargets, tCheckedItems, tExpectedRevOK, stepCount, deliverOps>>

(* Commits tracking batch + stopTrackingTx or rolls back on ErrTrackingConflict (tracking_items.go:263-428). *)
TrackingCommit ==
  /\ \/ (tPhase = "items_locked" /\ ~TrackingNeedsRoutineLock)
     \/ (tPhase = "routine_locked" /\ ~TrackingNeedsRoomLock)
     \/ (tPhase = "room_locked")
  /\ LET conflict ==
       CASE tOp \in {"apply_update_open", "apply_update_done"} ->
              (~tExpectedRevOK \/ \E ti \in tTargets : itemState[ti] /= "open")
         [] tOp \in {"apply_delete", "done_single"} ->
              (~tExpectedRevOK \/ \E ti \in tTargets : itemState[ti] = "deleted")
         [] OTHER -> FALSE
         idleBlocked ==
           (tOp = "apply_close_idle" /\
            (\A ti \in tTargets :
               itemState[ti] /= "open" \/ (ti = "t1" /\ routineState = "enabled")))
         stoppedItems ==
           IF conflict \/ idleBlocked THEN {}
           ELSE IF tOp \in {"apply_update_done", "apply_close_idle", "apply_delete", "apply_prune", "done_single"} THEN tTargets
           ELSE {}
         hardDeletedItems ==
           IF conflict THEN {}
           ELSE IF tOp \in {"apply_delete", "apply_prune"} THEN tTargets
           ELSE {}
         stopR1 == ("t1" \in stoppedItems /\ routineState /= "deleted")
     IN
       IF conflict THEN
         /\ UNCHANGED dbVars
         /\ SetWitness("tracking_commit", "conflict", <<>>, {})
       ELSE IF idleBlocked THEN
         /\ UNCHANGED dbVars
         /\ SetWitness("tracking_commit", "idle_blocked", <<>>, {})
       ELSE
         /\ itemState' = [ti \in Items |->
              IF ti \in hardDeletedItems THEN "deleted"
              ELSE IF ti \in stoppedItems THEN "done"
              ELSE IF tOp = "apply_update_open" /\ ti \in tTargets THEN "open"
              ELSE itemState[ti]]
         /\ itemRev' = [ti \in Items |->
              IF ti \in hardDeletedItems THEN 0
              ELSE IF ti \in tTargets /\ tOp \in {"apply_update_open", "apply_update_done", "done_single"} /\ itemState[ti] /= "deleted"
              THEN itemRev[ti] + 1
              ELSE IF ti \in stoppedItems /\ tOp = "apply_close_idle"
              THEN itemRev[ti] + 1
              ELSE itemRev[ti]]
         /\ routineState' = IF stopR1 THEN "deleted" ELSE routineState
         /\ wakeState' = [w \in Wakes |->
              IF wakeState[w] /= "absent" /\ WakeTrackingItem(wakeKind[w]) \in hardDeletedItems THEN "deleted"
              ELSE IF wakeState[w] = "pending" /\ (
                        WakeTrackingItem(wakeKind[w]) \in stoppedItems \/
                        (stopR1 /\ IsRoutineKind(wakeKind[w]))) THEN "deleted"
              ELSE wakeState[w]]
         /\ wakeRunState' = [w \in Wakes |->
              IF stopR1 /\ wakeKind[w] = "routine_t1" THEN "deleted" ELSE wakeRunState[w]]
         /\ UNCHANGED <<wakeKind, deliverCount>>
         /\ SetWitness("tracking_commit", "committed", <<>>, {})
  /\ ResetTracking
  /\ UNCHANGED <<envVars, dVars, stepCount, deliverOps>>

(* ---- 4. Environment, Authority, Archive, Agent & Human Resume Transitions ---- *)

RoomQuietChangeFor(quiet) ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ quiet \in BOOLEAN /\ quiet /= roomQuiet
  /\ roomQuiet' = quiet
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, deferredDue, grantActive, roomArchived, agentActive, dVars, tVars, deliverOps>>

RoomQuietChange ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ RoomQuietChangeFor(~roomQuiet)

MorningArrives ==
  /\ stepCount < MaxSteps /\ ~deferredDue
  /\ \E w \in Wakes : wakeKind[w] = "event_deferred"
  /\ deferredDue' = TRUE
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, grantActive, roomArchived, agentActive, dVars, tVars, deliverOps>>

AuthorityChangeFor(active) ==
  /\ stepCount < MaxSteps
  /\ \E w \in Wakes : IsEventKind(wakeKind[w]) \/ IsRoutineKind(wakeKind[w])
  /\ active \in BOOLEAN /\ active /= grantActive
  /\ grantActive' = active
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, deferredDue, roomArchived, agentActive, dVars, tVars, deliverOps>>

AuthorityChange ==
  /\ stepCount < MaxSteps
  /\ \E w \in Wakes : IsEventKind(wakeKind[w]) \/ IsRoutineKind(wakeKind[w])
  /\ AuthorityChangeFor(~grantActive)

RoomArchiveChangeFor(archived, clearWakes) ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ archived \in BOOLEAN /\ clearWakes \in BOOLEAN
  /\ archived /= roomArchived
  /\ (~archived => ~clearWakes)
  /\ "exec_room" \notin dHeldLocks
  /\ "room_wake_adv" \notin (dHeldLocks \cup tHeldLocks)
  /\ roomArchived' = archived
  /\ wakeState' = [w \in Wakes |->
       IF archived /\ clearWakes /\ wakeState[w] = "pending" THEN "deleted" ELSE wakeState[w]]
  /\ wakeRunState' = [w \in Wakes |->
       IF archived /\ clearWakes /\ wakeState[w] = "pending" /\ wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running"
       THEN "canceled" ELSE wakeRunState[w]]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, routineState, wakeKind, deliverCount, roomQuiet, deferredDue, grantActive, agentActive, dVars, tVars, deliverOps>>

RoomArchiveChange ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ IF ~roomArchived THEN
       \E clearWakes \in BOOLEAN : RoomArchiveChangeFor(TRUE, clearWakes)
     ELSE
       RoomArchiveChangeFor(FALSE, FALSE)

AgentStatusChangeFor(active) ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ active \in BOOLEAN /\ active /= agentActive
  /\ agentActive' = active
  /\ stepCount' = stepCount + 1
  /\ SetWitness("env_change", "env_updated", <<>>, {})
  /\ UNCHANGED <<dbVars, roomQuiet, deferredDue, grantActive, roomArchived, dVars, tVars, deliverOps>>

AgentStatusChange ==
  /\ stepCount < MaxSteps /\ wakeState["w1"] /= "absent"
  /\ AgentStatusChangeFor(~agentActive)

(* Explicit human resume via retireUndispatchedTx (wake_guard.go:101-111). *)
ResumeRoutine ==
  /\ stepCount < MaxSteps
  /\ routineState = "suspended"
  /\ ~roomArchived /\ agentActive
  /\ "exec_room" \notin dHeldLocks /\ "routine_r1" \notin (dHeldLocks \cup tHeldLocks)
  /\ "room_wake_adv" \notin (dHeldLocks \cup tHeldLocks)
  /\ routineState' = "enabled"
  /\ wakeState' = [w \in Wakes |->
       IF wakeState[w] = "pending" /\ IsRoutineKind(wakeKind[w]) THEN "deleted" ELSE wakeState[w]]
  /\ wakeRunState' = [w \in Wakes |->
       IF wakeKind[w] = "routine_t1" /\ wakeRunState[w] = "running" THEN "skipped_inactive" ELSE wakeRunState[w]]
  /\ stepCount' = stepCount + 1
  /\ SetWitness("resume_routine", "resumed", <<>>, {})
  /\ UNCHANGED <<itemState, itemRev, wakeKind, deliverCount, envVars, dVars, tVars, deliverOps>>

(* Terminal idle stutter: disabled whenever either D or T is mid-transaction so any lock deadlock fails NoDeadlock. *)
Quiescent ==
  /\ dPhase = "idle" /\ tPhase = "idle"
  /\ SetWitness("quiescent", "quiescent", <<>>, {})
  /\ UNCHANGED <<dbVars, envVars, dVars, tVars, stepCount, deliverOps>>

Next ==
  \/ EnqueueWake
  \/ EnqueueRejectInvalid
  \/ DeliverStart
  \/ DeliverLockItem
  \/ DeliverLockRoutine
  \/ DeliverLockRoom
  \/ DeliverRecheckUnavailable
  \/ DeliverRecheckSnooze
  \/ DeliverRecheckLocksChanged
  \/ DeliverCommit
  \/ DeliverSuspendUnavailable
  \/ TrackingStartApply
  \/ TrackingStartDone
  \/ TrackingLockItem
  \/ TrackingLockRoutine
  \/ TrackingLockRoom
  \/ TrackingCommit
  \/ RoomQuietChange
  \/ MorningArrives
  \/ AuthorityChange
  \/ RoomArchiveChange
  \/ AgentStatusChange
  \/ ResumeRoutine
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety & Action Invariants ---- *)

(* Mutual exclusion on incompatible lock modes + zero cyclic wait-for edges between D and T. *)
LockGraphAcyclic ==
  /\ (dHeldLocks \cap tHeldLocks) = {}
  /\ ~(DWaitingOnT /\ TWaitingOnD)

(* Strict monotonic ascending lock-tier acquisition within every transaction,
   plus lock-conflict exclusion on DeliverSuspendUnavailable. *)
LockOrderPreserved ==
  [][
    /\ \A l \in (dHeldLocks' \ dHeldLocks) : ~HasHigherOrEqRank(dHeldLocks, l)
    /\ \A l \in (tHeldLocks' \ tHeldLocks) : ~HasHigherOrEqRank(tHeldLocks, l)
    /\ (lastAction' = "deliver_suspend_unavail") =>
         ("routine_r1" \notin tHeldLocks /\ "room_wake_adv" \notin tHeldLocks)
  ]_vars

(* Every wake delivers at most once; completed delivery rows are never re-delivered. *)
WakeDeliveredAtMostOnce ==
  \A w \in Wakes :
    /\ deliverCount[w] <= 1
    /\ (wakeState[w] = "delivered" => deliverCount[w] = 1)
    /\ (deliverCount[w] = 1 => wakeState[w] \in {"delivered", "deleted"})

(* No ghost delivery after closure, revocation, archive, or suspension; no reopen of done items;
   delivery must hold all required tracking/routine/room locks at commit. *)
NoGhostDeliveryAfterClosureOrRevoke ==
  [][
    /\ \A w \in Wakes :
         (deliverCount'[w] > deliverCount[w]) =>
           /\ lastAction' = "deliver_commit"
           /\ "room_wake_adv" \in dHeldLocks
           /\ ~roomArchived /\ agentActive
           /\ wakeState[w] = "pending" /\ wakeState'[w] = "delivered"
           /\ (IsEventKind(wakeKind[w]) => grantActive)
           /\ (IsRoutineKind(wakeKind[w]) =>
                 /\ routineState = "enabled"
                 /\ (wakeKind[w] = "routine_t1" => wakeRunState[w] = "running")
                 /\ grantActive
                 /\ itemState["t1"] = "open"
                 /\ "item_t1" \in dHeldLocks
                 /\ "routine_r1" \in dHeldLocks)
           /\ (wakeKind[w] = "tracking_t2" =>
                 /\ itemState["t2"] = "open"
                 /\ "item_t2" \in dHeldLocks)
           /\ (wakeKind[w] = "plan_both" =>
                 /\ lastDeliveredPlanItems' /= {}
                 /\ \A ti \in lastDeliveredPlanItems' : itemState[ti] = "open" /\ ItemLock(ti) \in dHeldLocks)
           /\ (wakeKind[w] = "plan_legacy" =>
                 /\ lastDeliveredPlanItems' /= {}
                 /\ \A ti \in lastDeliveredPlanItems' : itemState[ti] = "open" /\ ItemLock(ti) \in dHeldLocks
                 /\ ~(wakeKind["w1"] = "plan_legacy" /\ wakeKind["w2"] = "plan_legacy" /\
                      deliverCount'["w1"] > deliverCount["w1"] /\ deliverCount'["w2"] > deliverCount["w2"]))
    /\ \A ti \in Items : (itemState[ti] = "done") => (itemState'[ti] /= "open")
    /\ (lastAction' = "tracking_commit" /\ tOp = "apply_close_idle" /\ routineState = "enabled") =>
         itemState'["t1"] = itemState["t1"]
    /\ (lastAction' = "deliver_commit" /\ lastDeliveredPlanItems' /= {}) =>
         \A ti \in lastDeliveredPlanItems' : itemState[ti] = "open"
    /\ (lastAction' = "deliver_commit") =>
         \A w \in Wakes :
           (wakeState[w] = "pending" /\ wakeState'[w] = "deleted") =>
             \/ (IsEventKind(wakeKind[w]) /\ ~grantActive)
             \/ (IsRoutineKind(wakeKind[w]) /\ (routineState = "deleted" \/ itemState["t1"] /= "open"))
             \/ (wakeKind[w] = "tracking_t2" /\ itemState["t2"] /= "open")
             \/ (wakeKind[w] = "plan_both" /\ itemState["t1"] /= "open" /\ itemState["t2"] /= "open")
             \/ (wakeKind[w] = "plan_legacy" /\
                   ((itemState["t1"] /= "open" /\ itemState["t2"] /= "open") \/
                    (w = "w2" /\ wakeKind["w1"] = "plan_legacy" /\ wakeState["w1"] = "pending")))
  ]_vars

(* Quiet-window enforcement, deferred non-flush, urgent-before-normal ordering, and target-deferred snooze. *)
QuietWindowAndUrgentPriority ==
  [][
    /\ \A w \in Wakes :
         (deliverCount'[w] > deliverCount[w]) =>
           /\ roomQuiet
           /\ (wakeKind[w] = "event_deferred" => deferredDue)
    /\ (lastAction' = "deliver_commit" /\ Len(lastDeliveredSeq') = 2) =>
         ~( ~IsUrgent(wakeKind[lastDeliveredSeq'[1]]) /\ IsUrgent(wakeKind[lastDeliveredSeq'[2]]) )
    /\ (lastAction' = "deliver_commit" /\ dTarget /= "none" /\ wakeKind[dTarget] = "event_deferred" /\ ~deferredDue) =>
         lastResult' = "delivered_and_snoozed"
    /\ (lastAction' = "enqueue_rejected") =>
         (wakeState' = wakeState /\ deliverCount' = deliverCount)
  ]_vars

(* Suspended routines never auto-replay after permission restore, settle all sibling running runs,
   and only explicit ResumeRoutine re-enables r1 after cancelling pending wakes. *)
SuspendedRoutineNoAutoReplay ==
  [][
    /\ (routineState = "suspended" /\ routineState' = "enabled") =>
         /\ lastAction' = "resume_routine"
         /\ \A w \in Wakes :
              IsRoutineKind(wakeKind[w]) =>
                (wakeState'[w] /= "pending" /\ wakeRunState'[w] /= "running")
    /\ (routineState = "suspended") =>
         \A w \in Wakes : IsRoutineKind(wakeKind[w]) => (deliverCount'[w] = deliverCount[w])
    /\ (routineState' = "suspended") =>
         \A w \in Wakes : (wakeKind[w] = "routine_t1") => (wakeRunState'[w] /= "running")
    /\ (lastAction' = "deliver_commit" /\ BatchBlocksRoutine(LivePendingWakes)) =>
         routineState' = "suspended"
    /\ (lastAction' = "deliver_suspend_unavail" /\ routineState /= "deleted" /\
        wakeRunState[dTarget] = "running" /\ (roomArchived \/ ~agentActive \/ ~grantActive)) =>
         (routineState' = "suspended" /\
          \A w \in Wakes : (wakeKind[w] = "routine_t1") => (wakeRunState'[w] /= "running"))
  ]_vars

=============================================================================
