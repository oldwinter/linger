---------------- MODULE TraceQuietWakeDelivery ----------------
EXTENDS QuietWakeDelivery, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

(*
 * Pure live-observable state schema: intentionally omits TLC-only search bounds
 * stepCount and deliverOps. Every key is projected directly from live PostgreSQL
 * table/lock snapshots, pgx.QueryTracer observations, and real Go return values.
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
  "roomQuiet", "deferredDue", "grantActive", "roomArchived", "agentActive",
  "dPhase", "dTarget", "dTargetIsRoutine",
  "dWantItems", "dWantRebuild", "dWantRoutine",
  "dCheckedItems", "dOpenItems", "dHeldLocks", "dRetries",
  "tPhase", "tOp", "tTargets", "tCheckedItems", "tExpectedRevOK", "tHeldLocks",
  "lastAction", "lastResult", "lastDeliveredSeq", "lastDeliveredPlanItems"
}

TraceInit ==
  /\ Init
  /\ i = 1

SeqToSet(seq) == {seq[k] : k \in 1..Len(seq)}

StateMatches(e) ==
  /\ itemState' = [ti \in Items |-> IF ti = "t1" THEN e.itemStateT1 ELSE e.itemStateT2]
  /\ itemRev' = [ti \in Items |-> IF ti = "t1" THEN e.itemRevT1 ELSE e.itemRevT2]
  /\ routineState' = e.routineState
  /\ wakeState' = [w \in Wakes |-> IF w = "w1" THEN e.wakeStateW1 ELSE e.wakeStateW2]
  /\ wakeKind' = [w \in Wakes |-> IF w = "w1" THEN e.wakeKindW1 ELSE e.wakeKindW2]
  /\ wakeRunState' = [w \in Wakes |-> IF w = "w1" THEN e.wakeRunStateW1 ELSE e.wakeRunStateW2]
  /\ deliverCount' = [w \in Wakes |-> IF w = "w1" THEN e.deliverCountW1 ELSE e.deliverCountW2]
  /\ roomQuiet' = e.roomQuiet
  /\ deferredDue' = e.deferredDue
  /\ grantActive' = e.grantActive
  /\ roomArchived' = e.roomArchived
  /\ agentActive' = e.agentActive
  /\ dPhase' = e.dPhase
  /\ dTarget' = e.dTarget
  /\ dTargetIsRoutine' = e.dTargetIsRoutine
  /\ dWantItems' = SeqToSet(e.dWantItems)
  /\ dWantRebuild' = e.dWantRebuild
  /\ dWantRoutine' = e.dWantRoutine
  /\ dCheckedItems' = SeqToSet(e.dCheckedItems)
  /\ dOpenItems' = SeqToSet(e.dOpenItems)
  /\ dHeldLocks' = SeqToSet(e.dHeldLocks)
  /\ dRetries' = e.dRetries
  /\ tPhase' = e.tPhase
  /\ tOp' = e.tOp
  /\ tTargets' = SeqToSet(e.tTargets)
  /\ tCheckedItems' = SeqToSet(e.tCheckedItems)
  /\ tExpectedRevOK' = e.tExpectedRevOK
  /\ tHeldLocks' = SeqToSet(e.tHeldLocks)
  /\ lastAction' = e.lastAction
  /\ lastResult' = e.lastResult
  /\ lastDeliveredSeq' = e.lastDeliveredSeq
  /\ lastDeliveredPlanItems' = SeqToSet(e.lastDeliveredPlanItems)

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
  \/ (e.action = "DeliverLockItem"
        /\ DOMAIN e = BaseKeys \cup {"item"}
        /\ e.item \in Items
        /\ DeliverLockItemFor(e.item))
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
        /\ e.expectedRevOK \in BOOLEAN
        /\ TrackingStartApplyFor(e.op, SeqToSet(e.targets), e.expectedRevOK))
  \/ (e.action = "TrackingStartDone"
        /\ DOMAIN e = BaseKeys \cup {"item", "expectedRevOK"}
        /\ e.item \in Items /\ e.expectedRevOK \in BOOLEAN
        /\ TrackingStartDoneFor(e.item, e.expectedRevOK))
  \/ (e.action = "TrackingLockItem"
        /\ DOMAIN e = BaseKeys \cup {"item"}
        /\ e.item \in Items
        /\ TrackingLockItemFor(e.item))
  \/ (e.action = "TrackingLockRoutine"
        /\ DOMAIN e = BaseKeys
        /\ TrackingLockRoutine)
  \/ (e.action = "TrackingLockRoom"
        /\ DOMAIN e = BaseKeys
        /\ TrackingLockRoom)
  \/ (e.action = "TrackingCommit"
        /\ DOMAIN e = BaseKeys
        /\ TrackingCommit)
  \/ (e.action = "RoomQuietChange"
        /\ DOMAIN e = BaseKeys \cup {"quiet"}
        /\ e.quiet \in BOOLEAN
        /\ RoomQuietChangeFor(e.quiet))
  \/ (e.action = "MorningArrives"
        /\ DOMAIN e = BaseKeys
        /\ MorningArrives)
  \/ (e.action = "AuthorityChange"
        /\ DOMAIN e = BaseKeys \cup {"active"}
        /\ e.active \in BOOLEAN
        /\ AuthorityChangeFor(e.active))
  \/ (e.action = "RoomArchiveChange"
        /\ DOMAIN e = BaseKeys \cup {"archived", "clearWakes"}
        /\ e.archived \in BOOLEAN /\ e.clearWakes \in BOOLEAN
        /\ RoomArchiveChangeFor(e.archived, e.clearWakes))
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
