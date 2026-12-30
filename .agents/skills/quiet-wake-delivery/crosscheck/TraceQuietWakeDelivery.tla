---------------- MODULE TraceQuietWakeDelivery ----------------
EXTENDS QuietWakeDelivery, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

(*
 * Pure live-observable state schema: intentionally omits TLC-only search bounds
 * stepCount, deliverOps, and non-transactional sequence counter revSeq.
 * Every key is projected directly from live PostgreSQL tables, trigger-recorded
 * wake provenance, unfiltered pg_locks + xmax snapshots, pgx.QueryTracer callbacks,
 * and real Go return values. Set-valued projections enforce strict canonical ordering
 * and uniqueness so Trace cannot broaden the Next domain.
 *)
BaseKeys == {
  "action",
  "itemStateT1", "itemStateT2",
  "itemRevT1", "itemRevT2",
  "routineState",
  "wakeStateW1", "wakeStateW2",
  "wakeKindW1", "wakeKindW2",
  "wakeRunStateW1", "wakeRunStateW2",
  "deliverCountW1", "deliverCountW2",
  "pendingOrder",
  "roomQuiet", "deferredDue",
  "grantAuth", "computerActive", "webhookActive",
  "roomState", "agentActive",
  "dPhase", "dTarget", "dTargetIsRoutine",
  "dWantIds", "dWantRebuildOwners", "dWantRoutine",
  "dCheckedItems", "dOpenItems", "dHeldLocks", "dRetries",
  "tPhase", "tOp", "tTargets", "tCheckedItems", "tExpectedRevOK", "tHeldLocks",
  "lastAction", "lastResult", "lastDeliveredSeq", "lastDeliveredPlanItems"
}

TraceInit ==
  /\ Init
  /\ i = 1

(* Strict canonical sequence predicates: reject unsorted or duplicate sequences. *)
StrictSortedItemSeq(seq) ==
  seq \in {<<>>, <<"t1">>, <<"t2">>, <<"t1", "t2">>}

StrictSortedLockSeq(seq) ==
  /\ \A k \in 1..Len(seq) : seq[k] \in Locks
  /\ \A k \in 1..(Len(seq) - 1) : LockRank(seq[k]) < LockRank(seq[k + 1])

CanonicalSet(seq) == {seq[k] : k \in 1..Len(seq)}

StateMatches(e) ==
  /\ itemState' = [ti \in Items |-> IF ti = "t1" THEN e.itemStateT1 ELSE e.itemStateT2]
  /\ itemRev' = [ti \in Items |-> IF ti = "t1" THEN e.itemRevT1 ELSE e.itemRevT2]
  /\ routineState' = e.routineState
  /\ wakeState' = [w \in Wakes |-> IF w = "w1" THEN e.wakeStateW1 ELSE e.wakeStateW2]
  /\ wakeKind' = [w \in Wakes |-> IF w = "w1" THEN e.wakeKindW1 ELSE e.wakeKindW2]
  /\ wakeRunState' = [w \in Wakes |-> IF w = "w1" THEN e.wakeRunStateW1 ELSE e.wakeRunStateW2]
  /\ deliverCount' = [w \in Wakes |-> IF w = "w1" THEN e.deliverCountW1 ELSE e.deliverCountW2]
  /\ pendingOrder' = e.pendingOrder
  /\ roomQuiet' = e.roomQuiet
  /\ deferredDue' = e.deferredDue
  /\ grantAuth' = e.grantAuth
  /\ computerActive' = e.computerActive
  /\ webhookActive' = e.webhookActive
  /\ roomState' = e.roomState
  /\ agentActive' = e.agentActive
  /\ dPhase' = e.dPhase
  /\ dTarget' = e.dTarget
  /\ dTargetIsRoutine' = e.dTargetIsRoutine
  /\ dWantIds' = e.dWantIds
  /\ dWantRebuildOwners' = e.dWantRebuildOwners
  /\ dWantRoutine' = e.dWantRoutine
  /\ StrictSortedItemSeq(e.dCheckedItems) /\ dCheckedItems' = CanonicalSet(e.dCheckedItems)
  /\ StrictSortedItemSeq(e.dOpenItems) /\ dOpenItems' = CanonicalSet(e.dOpenItems)
  /\ StrictSortedLockSeq(e.dHeldLocks) /\ dHeldLocks' = CanonicalSet(e.dHeldLocks)
  /\ dRetries' = e.dRetries
  /\ tPhase' = e.tPhase
  /\ tOp' = e.tOp
  /\ StrictSortedItemSeq(e.tTargets) /\ tTargets' = CanonicalSet(e.tTargets)
  /\ StrictSortedItemSeq(e.tCheckedItems) /\ tCheckedItems' = CanonicalSet(e.tCheckedItems)
  /\ tExpectedRevOK' = e.tExpectedRevOK
  /\ StrictSortedLockSeq(e.tHeldLocks) /\ tHeldLocks' = CanonicalSet(e.tHeldLocks)
  /\ lastAction' = e.lastAction
  /\ lastResult' = e.lastResult
  /\ lastDeliveredSeq' = e.lastDeliveredSeq
  /\ StrictSortedItemSeq(e.lastDeliveredPlanItems) /\ lastDeliveredPlanItems' = CanonicalSet(e.lastDeliveredPlanItems)

ActionStep(e) ==
  \/ (e.action = "EnqueueWake"
        /\ DOMAIN e = BaseKeys \cup {"wake", "kind"}
        /\ e.wake \in Wakes /\ e.kind \in (WakeKinds \ {"none"})
        /\ EnqueueWakeFor(e.wake, e.kind))
  \/ (e.action = "EnqueueRejectInvalid"
        /\ DOMAIN e = BaseKeys \cup {"reason"}
        /\ e.reason \in RejectReasons
        /\ EnqueueRejectInvalidFor(e.reason))
  \/ (e.action = "DeliverStart"
        /\ DOMAIN e = BaseKeys \cup {"wake"}
        /\ e.wake \in Wakes
        /\ DeliverStartFor(e.wake))
  \/ (e.action = "DeliverLockItems"
        /\ DOMAIN e = BaseKeys
        /\ DeliverLockItems)
  \/ (e.action = "DeliverLockExecRoom"
        /\ DOMAIN e = BaseKeys
        /\ DeliverLockExecRoom)
  \/ (e.action = "DeliverLockRoutine"
        /\ DOMAIN e = BaseKeys
        /\ DeliverLockRoutine)
  \/ (e.action = "DeliverLockRoom"
        /\ DOMAIN e = BaseKeys
        /\ DeliverLockRoom)
  \/ (e.action = "DeliverRecheckUnavailable"
        /\ DOMAIN e = BaseKeys
        /\ DeliverRecheckUnavailable)
  \/ (e.action = "DeliverRecheckSnooze"
        /\ DOMAIN e = BaseKeys
        /\ DeliverRecheckSnooze)
  \/ (e.action = "DeliverRecheckLocksChanged"
        /\ DOMAIN e = BaseKeys
        /\ DeliverRecheckLocksChanged)
  \/ (e.action = "DeliverCommit"
        /\ DOMAIN e = BaseKeys
        /\ DeliverCommit)
  \/ (e.action = "DeliverSuspendUnavailable"
        /\ DOMAIN e = BaseKeys
        /\ DeliverSuspendUnavailable)
  \/ (e.action = "TrackingStartApply"
        /\ DOMAIN e = BaseKeys \cup {"op", "targets", "expectedRevOK"}
        /\ e.op \in {"apply_update_open", "apply_update_done", "apply_close_idle", "apply_delete", "apply_prune"}
        /\ StrictSortedItemSeq(e.targets)
        /\ e.expectedRevOK \in BOOLEAN
        /\ TrackingStartApplyFor(e.op, CanonicalSet(e.targets), e.expectedRevOK))
  \/ (e.action = "TrackingStartDone"
        /\ DOMAIN e = BaseKeys \cup {"item", "expectedRevOK"}
        /\ e.item \in Items /\ e.expectedRevOK \in BOOLEAN
        /\ TrackingStartDoneFor(e.item, e.expectedRevOK))
  \/ (e.action = "TrackingLockItems"
        /\ DOMAIN e = BaseKeys
        /\ TrackingLockItems)
  \/ (e.action = "TrackingLockRoutine"
        /\ DOMAIN e = BaseKeys
        /\ TrackingLockRoutine)
  \/ (e.action = "TrackingLockRoom"
        /\ DOMAIN e = BaseKeys
        /\ TrackingLockRoom)
  \/ (e.action = "TrackingCommit"
        /\ DOMAIN e = BaseKeys
        /\ TrackingCommit)
  \/ (e.action = "ItemDueChange"
        /\ DOMAIN e = BaseKeys \cup {"item", "future"}
        /\ e.item \in Items /\ e.future \in BOOLEAN
        /\ ItemDueChangeFor(e.item, e.future))
  \/ (e.action = "ItemExpire"
        /\ DOMAIN e = BaseKeys \cup {"item"}
        /\ e.item \in Items
        /\ ItemExpireFor(e.item))
  \/ (e.action = "RoomQuietChange"
        /\ DOMAIN e = BaseKeys \cup {"quiet"}
        /\ e.quiet \in BOOLEAN
        /\ RoomQuietChangeFor(e.quiet))
  \/ (e.action = "MorningArrives"
        /\ DOMAIN e = BaseKeys
        /\ MorningArrives)
  \/ (e.action = "AuthorityChange"
        /\ DOMAIN e = BaseKeys \cup {"target", "state"}
        /\ e.target \in {"grant", "computer", "webhook"}
        /\ AuthorityChangeFor(e.target, e.state))
  \/ (e.action = "RoomStateChange"
        /\ DOMAIN e = BaseKeys \cup {"state", "clearWakes"}
        /\ e.state \in RoomStates /\ e.clearWakes \in BOOLEAN
        /\ RoomStateChangeFor(e.state, e.clearWakes))
  \/ (e.action = "AgentStatusChange"
        /\ DOMAIN e = BaseKeys \cup {"active"}
        /\ e.active \in BOOLEAN
        /\ AgentStatusChangeFor(e.active))
  \/ (e.action = "ResumeRoutine"
        /\ DOMAIN e = BaseKeys
        /\ ResumeRoutine)
  \/ (e.action = "Quiescent"
        /\ DOMAIN e = BaseKeys
        /\ Quiescent)

Logged(e) ==
  /\ ActionStep(e)
  /\ StateMatches(e)

(* Zero silent transitions: every step in Trace must match an explicit logged action. *)
Silent == FALSE

TraceNext ==
  \/ (i <= Len(Trace) /\ Logged(Trace[i]) /\ i' = i + 1)
  \/ (i <= Len(Trace) /\ Silent /\ UNCHANGED i)

TraceUnfinished == i <= Len(Trace)

=============================================================================
