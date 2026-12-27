---------------------- MODULE TraceDocumentDurability ----------------------
EXTENDS DocumentDurability, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

TraceInit ==
  /\ Init
  /\ i = 1

(*
 * Real-code observable state projection asserted on every logged step.
 * Every field comes directly from MemoryDocumentBodies, DocumentDurabilityCoordinator,
 * DocumentSessionManager, and DocumentChangeCoordinator in TypeScript.
 *)
StateMatches(e) ==
  /\ dbSeq' = e.dbSeq
  /\ dbEdits' = e.dbEdits
  /\ opRecorded' = e.opRecorded
  /\ opSavedSeq' = e.opSavedSeq
  /\ resOpen' = e.resOpen
  /\ resSeq' = e.resSeq
  /\ resEdits' = e.resEdits
  /\ hasOpenClient' = e.hasOpenClient
  /\ pendingOpen' = e.pendingOpen
  /\ ackedSeq' = e.ackedSeq
  /\ ackedEdits' = e.ackedEdits
  /\ appliedSeq' = e.appliedSeq
  /\ appliedEdits' = e.appliedEdits
  /\ pending' = e.pending
  /\ drainPhase' = e.drainPhase
  /\ changePhase' = e.changePhase

ActionStep(e) ==
  \/ (e.action = "SessionOpenLoad" /\ SessionOpenLoad)
  \/ (e.action = "SessionOpenRegisterWarm" /\ SessionOpenRegisterWarm)
  \/ (e.action = "SessionOpenColdRegister" /\ SessionOpenColdRegister)
  \/ (e.action = "SessionOpenColdReloadRegister" /\ SessionOpenColdReloadRegister)
  \/ (e.action = "SessionOpenEstablish" /\ SessionOpenEstablish)
  \/ (e.action = "SessionOpenAbortRelease" /\ SessionOpenAbortRelease)
  \/ (e.action = "SessionCloseUnload" /\ SessionCloseUnload)
  \/ (e.action = "ClientMutate" /\ ClientMutate)
  \/ (e.action = "DrainStart" /\ DrainStart)
  \/ (e.action = "DrainSaveSuccess" /\ DrainSaveSuccess)
  \/ (e.action = "DrainSaveLostReply" /\ DrainSaveLostReply)
  \/ (e.action = "DrainSaveStale" /\ DrainSaveStale)
  \/ (e.action = "DrainAdopt" /\ DrainAdopt)
  \/ (e.action = "ChangeStartFindOp" /\ ChangeStartFindOp)
  \/ (e.action = "ChangeReadBase" /\ ChangeReadBase)
  \/ (e.action = "ChangeReconcileAppliedDone" /\
        (ChangeReconcileAppliedFinish \/ (ChangeReconcileAppliedLoad /\ changePhase' = "applied")))
  \/ (e.action = "ChangeSaveCommit" /\ ChangeSaveCommit)
  \/ (e.action = "ChangeSaveLostReply" /\ ChangeSaveLostReply)
  \/ (e.action = "ChangeSaveStale" /\ ChangeSaveStale)
  \/ (e.action = "ChangeReconcileStaleDone" /\
        (ChangeReconcileStaleFinish \/ (ChangeReconcileStaleLoad /\ changePhase' \in {"retry_loop", "exhausted"})))

Logged(e) ==
  /\ ActionStep(e)
  /\ StateMatches(e)

(*
 * Strictly acyclic internal sub-steps that occur inside a single awaited
 * TypeScript operation without changing any externally observable variable.
 *)
Silent ==
  \/ SessionOpenColdReloadStart
  \/ SessionOpenColdReloadLoad
  \/ (ChangeReconcileAppliedLoad /\ changePhase' = "reconciling_applied_loaded")
  \/ (ChangeReconcileStaleLoad /\ changePhase' = "reconciling_stale_loaded")

TraceNext ==
  \/ (i <= Len(Trace) /\ Logged(Trace[i]) /\ i' = i + 1)
  \/ (i <= Len(Trace) /\ Silent /\ UNCHANGED i)

(*
 * Violating TraceUnfinished (COUNTEREXAMPLE) means TLC found a valid model path
 * reproducing every logged step and observable state projection (AGREES).
 * Exhausting all states without violating TraceUnfinished (PASS) means the real
 * trace is forbidden by DocumentDurability (DISAGREES).
 *)
TraceUnfinished == i <= Len(Trace)

=============================================================================
