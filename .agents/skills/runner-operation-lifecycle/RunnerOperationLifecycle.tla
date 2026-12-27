----------------------- MODULE RunnerOperationLifecycle -----------------------
EXTENDS Integers, FiniteSets

CONSTANT MaxEpoch

VARIABLES
  connectCount,
  gwLastEpoch,
  connEpoch,
  connPhase,
  staleConnClosing,
  helloReportedActive,
  daemonBoot,
  daemonConnEpoch,
  daemonWelcomedEpochs,
  daemonLedger,
  daemonLedgerEpoch,
  daemonAcceptedPending,
  daemonTerminalPending,
  daemonExecCount,
  execAfterAccept,
  wireStartEpoch,
  gwOpState,
  gwOpAccepted,
  gwOpEpoch,
  gwOpPhase,
  opLeaseState,
  qStrategy,
  qActive,
  qSuspended,
  qActiveNonBg,
  qProbing,
  probeWave,
  probeWaveLeases,
  batchCohort,
  cohortLeases,
  cohortCompleted,
  gateState,
  gateHalfOpen,
  chainKept,
  fgQuiet,
  bgProbeActive,
  liveWaiter,
  liveWorkKilledByStaleDisconnect,
  opRecoveryPhase,
  opRecoveryCount,
  opRecoveryEpoch

vars == <<
  connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
  daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
  daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
  daemonExecCount, execAfterAccept, wireStartEpoch,
  gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
  opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
  probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
  gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
  liveWaiter, liveWorkKilledByStaleDisconnect,
  opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
>>

Init ==
  /\ connectCount = 0
  /\ gwLastEpoch = 0
  /\ connEpoch = 0
  /\ connPhase = "offline"
  /\ staleConnClosing = FALSE
  /\ helloReportedActive = FALSE
  /\ daemonBoot = 1
  /\ daemonConnEpoch = 0
  /\ daemonWelcomedEpochs = {}
  /\ daemonLedger = "none"
  /\ daemonLedgerEpoch = 0
  /\ daemonAcceptedPending = FALSE
  /\ daemonTerminalPending = FALSE
  /\ daemonExecCount = 0
  /\ execAfterAccept = FALSE
  /\ wireStartEpoch = 0
  /\ gwOpState = "none"
  /\ gwOpAccepted = FALSE
  /\ gwOpEpoch = 0
  /\ gwOpPhase = "running"
  /\ opLeaseState = "none"
  /\ qStrategy \in {"latency", "batch_tps", "pinned_local", "passthrough"}
  /\ qActive = 0
  /\ qSuspended = 0
  /\ qActiveNonBg = 0
  /\ qProbing = FALSE
  /\ probeWave = "none"
  /\ probeWaveLeases = 0
  /\ batchCohort = "none"
  /\ cohortLeases = 0
  /\ cohortCompleted = 0
  /\ gateState = "none"
  /\ gateHalfOpen = "none"
  /\ chainKept = FALSE
  /\ fgQuiet = FALSE
  /\ bgProbeActive = 0
  /\ liveWaiter = "none"
  /\ liveWorkKilledByStaleDisconnect = FALSE
  /\ opRecoveryPhase = "idle"
  /\ opRecoveryCount = 0
  /\ opRecoveryEpoch = 0

(* Helper: whether ModelQueue.#drain may admit one non-background waiter (op1 resuming or liveWaiter) *)
CanAdmitNonBg(afterActive, gState, gHalfOpen) ==
  \/ qStrategy = "passthrough"
  \/ /\ afterActive < 1
     /\ (gState = "none" \/ (gState = "half_open" /\ gHalfOpen = "none"))

(* Helper: whether any non-background waiter is queued in ModelQueue.waiting *)
HasNonBgWaiter(opLease, waiter) ==
  opLease = "resuming" \/ waiter = "waiting"

(* Helper: nondeterministic choice over eligible non-background waiters reflecting relative RunPriority/seq *)
AdmitCandidates(opLease, waiter, afterActive, gState, gHalfOpen) ==
  IF ~CanAdmitNonBg(afterActive, gState, gHalfOpen)
    THEN {"none"}
    ELSE IF opLease = "resuming" /\ waiter = "waiting"
      THEN {"op", "live"}
    ELSE IF opLease = "resuming"
      THEN {"op"}
    ELSE IF waiter = "waiting"
      THEN {"live"}
    ELSE {"none"}

(* Daemon.connectionHello -> RunnerConnections.#acceptConnectionInternal -> #nextConnectionEpoch (strictly monotonic) -> Daemon.acceptRunnerWelcome *)
ConnectFresh ==
  /\ connPhase = "offline"
  /\ connectCount < MaxEpoch
  /\ LET nextEpoch == gwLastEpoch + 1 IN
     /\ connectCount' = connectCount + 1
     /\ gwLastEpoch' = nextEpoch
     /\ connEpoch' = nextEpoch
     /\ connPhase' = "reconciling"
     /\ helloReportedActive' = (daemonLedger = "running")
     /\ daemonConnEpoch' = nextEpoch
     /\ daemonWelcomedEpochs' = daemonWelcomedEpochs \cup {nextEpoch}
     /\ wireStartEpoch' = 0
  /\ UNCHANGED <<
       staleConnClosing, daemonBoot,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* RunnerConnections.#replaceConnection installs a new socket with strictly monotonic epoch, cleans up previous's in-flight calls (#cleanupConnectionWaiters), rejects remaining old ModelQueue waiters + clears kept/gate/fgQuiet (rejectWaitersForComputer), and closes previous.peer asynchronously *)
ReplaceConnection ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ connectCount < MaxEpoch
  /\ LET nextEpoch == gwLastEpoch + 1
         afterActive == qActive - bgProbeActive
         afterHalfOpen == IF bgProbeActive > 0 /\ gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
         candidates ==
           IF bgProbeActive > 0
             THEN AdmitCandidates(opLeaseState, liveWaiter, afterActive, gateState, afterHalfOpen)
             ELSE {"none"}
     IN
     \E admitted \in candidates :
       LET finalActive == IF admitted /= "none" THEN afterActive + 1 ELSE afterActive
           finalSusp == IF admitted = "op" THEN qSuspended - 1 ELSE qSuspended
           finalNonBg == IF admitted /= "none" THEN qActiveNonBg + 1 ELSE qActiveNonBg
           nextOpLease ==
             IF admitted = "op" THEN "active"
             ELSE IF opLeaseState = "resuming" THEN "suspended"
             ELSE opLeaseState
           nextLiveWaiter ==
             IF admitted = "live" THEN "admitted"
             ELSE IF liveWaiter = "waiting" THEN "none"
             ELSE liveWaiter
           latencyProbeCleared ==
             \/ probeWave = "none"
             \/ probeWave = "filled"
             \/ admitted /= "none"
             \/ (bgProbeActive > 0 /\ HasNonBgWaiter(opLeaseState, liveWaiter))
             \/ finalNonBg > 0
             \/ (finalActive = 0 /\ finalSusp = 0)
           batchCohortCleared ==
             \/ batchCohort = "none"
             \/ bgProbeActive > 0
             \/ admitted /= "none"
             \/ finalNonBg > 0
             \/ (finalActive = 0 /\ finalSusp = 0)
       IN
       /\ connectCount' = connectCount + 1
       /\ gwLastEpoch' = nextEpoch
       /\ connEpoch' = nextEpoch
       /\ connPhase' = "reconciling"
       /\ staleConnClosing' = TRUE
       /\ helloReportedActive' = (daemonLedger = "running")
       /\ daemonConnEpoch' = nextEpoch
       /\ daemonWelcomedEpochs' = daemonWelcomedEpochs \cup {nextEpoch}
       /\ wireStartEpoch' = 0
       /\ opLeaseState' = nextOpLease
       /\ liveWaiter' = nextLiveWaiter
       /\ qActive' = finalActive
       /\ qSuspended' = finalSusp
       /\ qActiveNonBg' = finalNonBg
       /\ bgProbeActive' = 0
       /\ probeWaveLeases' = 0
       /\ gateState' = "none"
       /\ gateHalfOpen' = "none"
       /\ chainKept' = FALSE
       /\ fgQuiet' = FALSE
       /\ IF qStrategy = "latency"
            THEN
              /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
              /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
            ELSE IF qStrategy = "batch_tps"
            THEN
              /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
              /\ probeWave' = "none"
              /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
              /\ cohortLeases' = 0
              /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
            ELSE
              /\ qProbing' = FALSE
              /\ probeWave' = "none"
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       daemonBoot,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* RunnerOperations.completeOperationReconciliation + RunnerOperationState.reconnectCommands (keeps original connection_epoch immutable) + retries #resumeModelLease for retained running Operations whose resume wait was dropped by disconnect/replacement *)
ReconcileComplete ==
  /\ connPhase = "reconciling"
  /\ connPhase' = "ready"
  /\ wireStartEpoch' = IF gwOpState = "running" THEN gwOpEpoch ELSE 0
  /\ LET needsResume == (gwOpState = "running" /\ gwOpPhase = "running" /\ opLeaseState = "suspended")
         candidates ==
           IF needsResume
             THEN AdmitCandidates("resuming", liveWaiter, qActive, gateState, gateHalfOpen)
             ELSE {"none"}
     IN
     \E admitted \in candidates :
       IF needsResume
         THEN
           /\ qProbing' = FALSE
           /\ probeWave' = "none"
           /\ probeWaveLeases' = 0
           /\ batchCohort' = "none"
           /\ cohortLeases' = 0
           /\ cohortCompleted' = 0
           /\ chainKept' = IF admitted /= "none" \/ gateState /= "none" THEN FALSE ELSE chainKept
           /\ fgQuiet' = IF admitted /= "none" THEN FALSE ELSE fgQuiet
           /\ IF admitted = "op"
                THEN
                  /\ opLeaseState' = "active"
                  /\ qSuspended' = qSuspended - 1
                  /\ qActive' = qActive + 1
                  /\ qActiveNonBg' = qActiveNonBg + 1
                  /\ liveWaiter' = liveWaiter
                  /\ gateHalfOpen' = IF gateState = "half_open" THEN "op" ELSE gateHalfOpen
                ELSE IF admitted = "live"
                THEN
                  /\ opLeaseState' = "resuming"
                  /\ qSuspended' = qSuspended
                  /\ qActive' = qActive + 1
                  /\ qActiveNonBg' = qActiveNonBg + 1
                  /\ liveWaiter' = "admitted"
                  /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE gateHalfOpen
                ELSE
                  /\ opLeaseState' = "resuming"
                  /\ qSuspended' = qSuspended
                  /\ qActive' = qActive
                  /\ qActiveNonBg' = qActiveNonBg
                  /\ liveWaiter' = liveWaiter
                  /\ gateHalfOpen' = gateHalfOpen
         ELSE
           UNCHANGED <<
             opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
             probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
             gateHalfOpen, chainKept, fgQuiet, liveWaiter
           >>
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* RunnerOperations.completeOperationReconciliation: !places && hasAssignedPlacement && !retainedByDaemon -> operation.abandon("host_restart") + #retireOperation -> lease.release (cancels pendingResume; outcome="abandoned" never extends fgQuiet; admitted waiter occupies any warm place) *)
ReconcileAbandonHostRestart ==
  /\ connPhase = "reconciling"
  /\ gwOpState = "running"
  /\ ~helloReportedActive
  /\ LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
         releasedSusp == IF opLeaseState \in {"suspended", "resuming"} THEN 1 ELSE 0
         afterActive == qActive - releasedActive
         afterSusp == qSuspended - releasedSusp
         afterNonBg == qActiveNonBg - releasedActive
         nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == (liveWaiter = "waiting" /\ CanAdmitNonBg(afterActive, gateState, nextHalfOpen))
         nextFgQuiet == IF admitWaiter THEN FALSE ELSE fgQuiet
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
     IN
     /\ connPhase' = "ready"
     /\ wireStartEpoch' = 0
     /\ gwOpState' = "retired"
     /\ opLeaseState' = "none"
     /\ qSuspended' = afterSusp
     /\ fgQuiet' = nextFgQuiet
     /\ chainKept' = IF admitWaiter THEN FALSE ELSE chainKept
     /\ IF admitWaiter
          THEN
            /\ liveWaiter' = "admitted"
            /\ qActive' = afterActive + 1
            /\ qActiveNonBg' = afterNonBg + 1
            /\ qProbing' = FALSE
            /\ probeWave' = "none"
            /\ probeWaveLeases' = 0
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
            /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE nextHalfOpen
          ELSE
            /\ liveWaiter' = liveWaiter
            /\ qActive' = afterActive
            /\ qActiveNonBg' = afterNonBg
            /\ gateHalfOpen' = nextHalfOpen
            /\ IF qStrategy = "latency"
                 THEN
                   /\ qProbing' = keepLatencyProbe
                   /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                   /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
                 ELSE IF qStrategy = "batch_tps"
                 THEN
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
                 ELSE
                   /\ qProbing' = FALSE
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Current connection drops: RunnerConnections.disconnect(current) -> #cleanupConnectionWaiters (rejectInFlightForConnection -> #drain) + rejectWaitersForComputer (rejectWaiters -> clears remaining waiters, kept, gate, fgQuiet, #prune) *)
ConnectionDrop ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ LET afterActive == qActive - bgProbeActive
         afterHalfOpen == IF bgProbeActive > 0 /\ gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
         candidates ==
           IF bgProbeActive > 0
             THEN AdmitCandidates(opLeaseState, liveWaiter, afterActive, gateState, afterHalfOpen)
             ELSE {"none"}
     IN
     \E admitted \in candidates :
       LET finalActive == IF admitted /= "none" THEN afterActive + 1 ELSE afterActive
           finalSusp == IF admitted = "op" THEN qSuspended - 1 ELSE qSuspended
           finalNonBg == IF admitted /= "none" THEN qActiveNonBg + 1 ELSE qActiveNonBg
           nextOpLease ==
             IF admitted = "op" THEN "active"
             ELSE IF opLeaseState = "resuming" THEN "suspended"
             ELSE opLeaseState
           nextLiveWaiter ==
             IF admitted = "live" THEN "admitted"
             ELSE IF liveWaiter = "waiting" THEN "none"
             ELSE liveWaiter
           latencyProbeCleared ==
             \/ probeWave = "none"
             \/ probeWave = "filled"
             \/ admitted /= "none"
             \/ (bgProbeActive > 0 /\ HasNonBgWaiter(opLeaseState, liveWaiter))
             \/ finalNonBg > 0
             \/ (finalActive = 0 /\ finalSusp = 0)
           batchCohortCleared ==
             \/ batchCohort = "none"
             \/ bgProbeActive > 0
             \/ admitted /= "none"
             \/ finalNonBg > 0
             \/ (finalActive = 0 /\ finalSusp = 0)
       IN
       /\ connPhase' = "offline"
       /\ helloReportedActive' = FALSE
       /\ daemonConnEpoch' = 0
       /\ wireStartEpoch' = 0
       /\ opLeaseState' = nextOpLease
       /\ liveWaiter' = nextLiveWaiter
       /\ qActive' = finalActive
       /\ qSuspended' = finalSusp
       /\ qActiveNonBg' = finalNonBg
       /\ bgProbeActive' = 0
       /\ probeWaveLeases' = 0
       /\ gateState' = "none"
       /\ gateHalfOpen' = "none"
       /\ chainKept' = FALSE
       /\ fgQuiet' = FALSE
       /\ IF qStrategy = "latency"
            THEN
              /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
              /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
            ELSE IF qStrategy = "batch_tps"
            THEN
              /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
              /\ probeWave' = "none"
              /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
              /\ cohortLeases' = 0
              /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
            ELSE
              /\ qProbing' = FALSE
              /\ probeWave' = "none"
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, staleConnClosing,
       daemonBoot, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Delayed WebSocket close on superseded socket runs RunnerConnections.disconnect(previous), which cleans only previous-epoch waiters and returns when #connections.get(runnerId) /= previous *)
StaleDisconnectFires ==
  /\ staleConnClosing
  /\ staleConnClosing' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Daemon process crashes and restarts with an empty MemoryLedger and welcomedEpochs *)
DaemonCrashRestart ==
  /\ daemonBoot = 1
  /\ daemonBoot' = 2
  /\ daemonConnEpoch' = 0
  /\ daemonWelcomedEpochs' = {}
  /\ daemonLedger' = "none"
  /\ daemonLedgerEpoch' = 0
  /\ daemonAcceptedPending' = FALSE
  /\ daemonTerminalPending' = FALSE
  /\ wireStartEpoch' = 0
  /\ IF connPhase \in {"reconciling", "ready"}
       THEN
         LET afterActive == qActive - bgProbeActive
             afterHalfOpen == IF bgProbeActive > 0 /\ gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
             candidates ==
               IF bgProbeActive > 0
                 THEN AdmitCandidates(opLeaseState, liveWaiter, afterActive, gateState, afterHalfOpen)
                 ELSE {"none"}
         IN
         \E admitted \in candidates :
           LET finalActive == IF admitted /= "none" THEN afterActive + 1 ELSE afterActive
               finalSusp == IF admitted = "op" THEN qSuspended - 1 ELSE qSuspended
               finalNonBg == IF admitted /= "none" THEN qActiveNonBg + 1 ELSE qActiveNonBg
               nextOpLease ==
                 IF admitted = "op" THEN "active"
                 ELSE IF opLeaseState = "resuming" THEN "suspended"
                 ELSE opLeaseState
               nextLiveWaiter ==
                 IF admitted = "live" THEN "admitted"
                 ELSE IF liveWaiter = "waiting" THEN "none"
                 ELSE liveWaiter
               latencyProbeCleared ==
                 \/ probeWave = "none"
                 \/ probeWave = "filled"
                 \/ admitted /= "none"
                 \/ (bgProbeActive > 0 /\ HasNonBgWaiter(opLeaseState, liveWaiter))
                 \/ finalNonBg > 0
                 \/ (finalActive = 0 /\ finalSusp = 0)
               batchCohortCleared ==
                 \/ batchCohort = "none"
                 \/ bgProbeActive > 0
                 \/ admitted /= "none"
                 \/ finalNonBg > 0
                 \/ (finalActive = 0 /\ finalSusp = 0)
           IN
           /\ connPhase' = "offline"
           /\ helloReportedActive' = FALSE
           /\ opLeaseState' = nextOpLease
           /\ liveWaiter' = nextLiveWaiter
           /\ qActive' = finalActive
           /\ qSuspended' = finalSusp
           /\ qActiveNonBg' = finalNonBg
           /\ bgProbeActive' = 0
           /\ probeWaveLeases' = 0
           /\ gateState' = "none"
           /\ gateHalfOpen' = "none"
           /\ chainKept' = FALSE
           /\ fgQuiet' = FALSE
           /\ IF qStrategy = "latency"
                THEN
                  /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
                  /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
                  /\ batchCohort' = "none"
                  /\ cohortLeases' = 0
                  /\ cohortCompleted' = 0
                ELSE IF qStrategy = "batch_tps"
                THEN
                  /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
                  /\ probeWave' = "none"
                  /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
                  /\ cohortLeases' = 0
                  /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
                ELSE
                  /\ qProbing' = FALSE
                  /\ probeWave' = "none"
                  /\ batchCohort' = "none"
                  /\ cohortLeases' = 0
                  /\ cohortCompleted' = 0
       ELSE
         UNCHANGED <<
           connPhase, helloReportedActive, opLeaseState, liveWaiter,
           qActive, qSuspended, qActiveNonBg, bgProbeActive,
           qProbing, probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateState, gateHalfOpen, chainKept, fgQuiet
         >>
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, staleConnClosing,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* LocalBackend cold-start preflight or prepareNextRun (resolveInstructionTier) misses an Antigravity model and enters one bounded same-epoch recoverAntigravityModelCatalog wait sharing the Run's single recovery budget *)
GatewayPreflightRecover ==
  /\ connPhase = "ready"
  /\ gwOpState = "none"
  /\ opRecoveryPhase = "idle"
  /\ opRecoveryCount = 0
  /\ opRecoveryPhase' = "waiting_preflight"
  /\ opRecoveryCount' = opRecoveryCount + 1
  /\ opRecoveryEpoch' = connEpoch
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* Preflight recoverAntigravityModelCatalog finishes (recovered on same epoch, timed out, aborted early, or disconnected/replaced); the shared Run budget stays consumed so prepareNextRun and startOperation cannot wait a second time *)
GatewayPreflightRecoverFinish ==
  /\ opRecoveryPhase = "waiting_preflight"
  /\ opRecoveryPhase' = "idle"
  /\ opRecoveryEpoch' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryCount
     >>

(* RunnerGateway.startOperation -> #operations.startOperation acquires lease (aborting probes) -> #startReservedOperation throws LocalComputerModelError -> lease.release(not_sent) & permit.release() -> recoverAntigravityModelCatalog consumes the shared Run budget *)
GatewayStartOpRecover ==
  /\ connPhase = "ready"
  /\ gwOpState = "none"
  /\ opRecoveryPhase = "idle"
  /\ opRecoveryCount = 0
  /\ qActive < 1
  /\ (gateState = "none" \/ (gateState = "half_open" /\ gateHalfOpen = "none"))
  /\ opRecoveryPhase' = "waiting_start"
  /\ opRecoveryCount' = opRecoveryCount + 1
  /\ opRecoveryEpoch' = connEpoch
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ chainKept' = FALSE
  /\ fgQuiet' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg,
       gateState, gateHalfOpen, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* recoverAntigravityModelCatalog during startOperation observes refreshed diagnostics + placement readiness on the same connection epoch and authorizes one bounded retry *)
GatewayStartOpRecoverSucceed ==
  /\ opRecoveryPhase = "waiting_start"
  /\ connPhase = "ready"
  /\ connEpoch = opRecoveryEpoch
  /\ opRecoveryPhase' = "retry_ready"
  /\ opRecoveryEpoch' = opRecoveryEpoch
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryCount
     >>

(* recoverAntigravityModelCatalog during startOperation aborts on timeout, unchanged-account vault check, disconnect, or epoch change without retrying *)
GatewayStartOpRecoverAbort ==
  /\ opRecoveryPhase = "waiting_start"
  /\ opRecoveryPhase' = "idle"
  /\ opRecoveryEpoch' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryCount
     >>

(* The single bounded startOperation retry fails before dispatch (e.g. disconnect, epoch change, or model still absent) without re-entering recovery *)
GatewayStartOpRetryFail ==
  /\ opRecoveryPhase = "retry_ready"
  /\ opRecoveryPhase' = "idle"
  /\ opRecoveryEpoch' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryCount
     >>

(* RunnerOperations.startOperation (initial dispatch or single bounded post-recovery retry) -> ModelQueue.acquire -> #drain (#abortProbe / #abortBatchCohort; eligible during fgQuiet) -> #startReservedOperation *)
GatewayStartOp ==
  /\ connPhase = "ready"
  /\ gwOpState = "none"
  /\ opRecoveryPhase \in {"idle", "retry_ready"}
  /\ (opRecoveryPhase = "retry_ready" => connEpoch = opRecoveryEpoch)
  /\ CanAdmitNonBg(qActive, gateState, gateHalfOpen)
  /\ gwOpState' = "running"
  /\ gwOpAccepted' = FALSE
  /\ gwOpEpoch' = connEpoch
  /\ gwOpPhase' = "running"
  /\ opLeaseState' = "active"
  /\ opRecoveryPhase' = "idle"
  /\ opRecoveryEpoch' = opRecoveryEpoch
  /\ qActive' = qActive + 1
  /\ qActiveNonBg' = qActiveNonBg + 1
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ gateHalfOpen' = IF gateState = "half_open" THEN "op" ELSE gateHalfOpen
  /\ chainKept' = FALSE
  /\ fgQuiet' = FALSE
  /\ wireStartEpoch' = connEpoch
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       qStrategy, qSuspended, gateState, bgProbeActive, liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryCount
     >>

(* Daemon.handleOperationStart -> MemoryLedger.Begin -> finishStaleEpochStart / startAcceptedOperation *)
DaemonHandleStart ==
  /\ wireStartEpoch /= 0
  /\ daemonConnEpoch = connEpoch
  /\ daemonConnEpoch /= 0
  /\ wireStartEpoch' = 0
  /\ IF daemonLedger /= "none"
       THEN
         UNCHANGED <<
           daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
           daemonExecCount, execAfterAccept
         >>
       ELSE IF wireStartEpoch /= daemonConnEpoch
       THEN
         /\ daemonLedger' = "terminal"
         /\ daemonLedgerEpoch' = wireStartEpoch
         /\ daemonTerminalPending' = TRUE
         /\ UNCHANGED <<daemonAcceptedPending, daemonExecCount, execAfterAccept>>
       ELSE
         /\ daemonLedger' = "running"
         /\ daemonLedgerEpoch' = wireStartEpoch
         /\ daemonAcceptedPending' = TRUE
         /\ daemonExecCount' = daemonExecCount + 1
         /\ execAfterAccept' = (execAfterAccept \/ gwOpAccepted)
         /\ UNCHANGED <<daemonTerminalPending>>
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Daemon.handleOperationStart while d.draining (update_install/host_restart): refuses start with retryable EXECUTION_NOT_ADMITTED without mutating ledger or executing *)
DaemonDrainRejectStart ==
  /\ wireStartEpoch /= 0
  /\ daemonConnEpoch = connEpoch
  /\ daemonConnEpoch /= 0
  /\ daemonLedger = "none"
  /\ wireStartEpoch' = 0
  /\ daemonTerminalPending' = TRUE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Daemon delivers operation.accepted -> RunnerOperations.receiveOperation -> RunnerOperationState.#acceptEnvelope *)
DeliverAccepted ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ daemonAcceptedPending
  /\ daemonAcceptedPending' = FALSE
  /\ IF gwOpState = "running"
       THEN
         /\ gwOpAccepted' = TRUE
         /\ UNCHANGED <<
              gwOpState, opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
              probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
              gateHalfOpen, chainKept, fgQuiet, liveWaiter
            >>
       ELSE IF gwOpState = "terminal_retained"
       THEN
         LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
             releasedSusp == IF opLeaseState \in {"suspended", "resuming"} THEN 1 ELSE 0
             afterActive == qActive - releasedActive
             afterSusp == qSuspended - releasedSusp
             afterNonBg == qActiveNonBg - releasedActive
             nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
             admitWaiter == (liveWaiter = "waiting" /\ CanAdmitNonBg(afterActive, gateState, nextHalfOpen))
             nextFgQuiet == IF admitWaiter THEN FALSE ELSE fgQuiet
             keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
             keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
         IN
         /\ gwOpState' = "retired"
         /\ opLeaseState' = "none"
         /\ qSuspended' = afterSusp
         /\ fgQuiet' = nextFgQuiet
         /\ chainKept' = IF admitWaiter THEN FALSE ELSE chainKept
         /\ IF admitWaiter
              THEN
                /\ liveWaiter' = "admitted"
                /\ qActive' = afterActive + 1
                /\ qActiveNonBg' = afterNonBg + 1
                /\ qProbing' = FALSE
                /\ probeWave' = "none"
                /\ probeWaveLeases' = 0
                /\ batchCohort' = "none"
                /\ cohortLeases' = 0
                /\ cohortCompleted' = 0
                /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE nextHalfOpen
              ELSE
                /\ liveWaiter' = liveWaiter
                /\ qActive' = afterActive
                /\ qActiveNonBg' = afterNonBg
                /\ gateHalfOpen' = nextHalfOpen
                /\ IF qStrategy = "latency"
                     THEN
                       /\ qProbing' = keepLatencyProbe
                       /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                       /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
                       /\ batchCohort' = "none"
                       /\ cohortLeases' = 0
                       /\ cohortCompleted' = 0
                     ELSE IF qStrategy = "batch_tps"
                     THEN
                       /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                       /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                       /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
                     ELSE
                       /\ qProbing' = FALSE
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = "none"
                       /\ cohortLeases' = 0
                       /\ cohortCompleted' = 0
         /\ UNCHANGED <<gwOpAccepted>>
       ELSE
         UNCHANGED <<
           gwOpState, gwOpAccepted, opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
           probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateHalfOpen, chainKept, fgQuiet, liveWaiter
         >>
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpEpoch, gwOpPhase, qStrategy, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Daemon.finishOperation commits terminal in MemoryLedger *)
DaemonCompleteOp ==
  /\ daemonLedger = "running"
  /\ daemonLedger' = "terminal"
  /\ daemonTerminalPending' = TRUE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Daemon delivers terminal -> RunnerOperations.receiveOperation -> #retireOperation -> ModelLease.release (cancels pendingResume, clears gate on operation.completed, extends fgQuiet only if active and succeeded) *)
DeliverTerminalWithOutcome(opSucceeded) ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ daemonTerminalPending
  /\ ~daemonAcceptedPending
  /\ daemonTerminalPending' = FALSE
  /\ IF gwOpState \in {"running", "terminal_retained"}
       THEN
         LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
             releasedSusp == IF opLeaseState \in {"suspended", "resuming"} THEN 1 ELSE 0
             afterActive == qActive - releasedActive
             afterSusp == qSuspended - releasedSusp
             afterNonBg == qActiveNonBg - releasedActive
             clearedGate == (gateHalfOpen = "op" /\ opSucceeded)
             nextGateState == IF clearedGate THEN "none" ELSE gateState
             nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
             admitWaiter == (liveWaiter = "waiting" /\ CanAdmitNonBg(afterActive, nextGateState, nextHalfOpen))
             nextFgQuiet == IF admitWaiter THEN FALSE ELSE IF opSucceeded /\ opLeaseState = "active" /\ qStrategy \in {"latency", "pinned_local"} THEN TRUE ELSE fgQuiet
             keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
             keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ nextGateState = "none"
         IN
         /\ gwOpState' = "retired"
         /\ opLeaseState' = "none"
         /\ qSuspended' = afterSusp
         /\ gateState' = nextGateState
         /\ fgQuiet' = nextFgQuiet
         /\ chainKept' = IF admitWaiter \/ nextFgQuiet THEN FALSE ELSE chainKept
         /\ IF admitWaiter
              THEN
                /\ liveWaiter' = "admitted"
                /\ qActive' = afterActive + 1
                /\ qActiveNonBg' = afterNonBg + 1
                /\ qProbing' = FALSE
                /\ probeWave' = "none"
                /\ probeWaveLeases' = 0
                /\ batchCohort' = "none"
                /\ cohortLeases' = 0
                /\ cohortCompleted' = 0
                /\ gateHalfOpen' = IF nextGateState = "half_open" THEN "live" ELSE nextHalfOpen
              ELSE
                /\ liveWaiter' = liveWaiter
                /\ qActive' = afterActive
                /\ qActiveNonBg' = afterNonBg
                /\ gateHalfOpen' = nextHalfOpen
                /\ IF qStrategy = "latency"
                     THEN
                       /\ qProbing' = keepLatencyProbe
                       /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                       /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
                       /\ batchCohort' = "none"
                       /\ cohortLeases' = 0
                       /\ cohortCompleted' = 0
                     ELSE IF qStrategy = "batch_tps"
                     THEN
                       /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                       /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                       /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
                     ELSE
                       /\ qProbing' = FALSE
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = "none"
                       /\ cohortLeases' = 0
                       /\ cohortCompleted' = 0
       ELSE
         UNCHANGED <<
           gwOpState, opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
           probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateState, gateHalfOpen, chainKept, fgQuiet, liveWaiter
         >>
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpAccepted, gwOpEpoch, gwOpPhase, qStrategy, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

DeliverTerminal ==
  /\ daemonTerminalPending
  /\ IF gwOpState \in {"running", "terminal_retained"}
       THEN \E opSucceeded \in {TRUE, FALSE} : DeliverTerminalWithOutcome(opSucceeded)
       ELSE DeliverTerminalWithOutcome(FALSE)

(* Non-task RunnerOperationState.#cancel times out -> #complete -> #onSchedulingChange -> #retireOperation -> ModelLease.release (outcome="retired", cancels pendingResume, never extends fgQuiet; admitted waiter occupies any warm place) *)
GatewayCancelTimeout ==
  /\ gwOpState = "running"
  /\ LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
         releasedSusp == IF opLeaseState \in {"suspended", "resuming"} THEN 1 ELSE 0
         afterActive == qActive - releasedActive
         afterSusp == qSuspended - releasedSusp
         afterNonBg == qActiveNonBg - releasedActive
         nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == (liveWaiter = "waiting" /\ CanAdmitNonBg(afterActive, gateState, nextHalfOpen))
         nextFgQuiet == IF admitWaiter THEN FALSE ELSE fgQuiet
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ ~nextFgQuiet /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
     IN
     /\ gwOpState' = "retired"
     /\ opLeaseState' = "none"
     /\ qSuspended' = afterSusp
     /\ fgQuiet' = nextFgQuiet
     /\ chainKept' = IF admitWaiter THEN FALSE ELSE chainKept
     /\ IF admitWaiter
          THEN
            /\ liveWaiter' = "admitted"
            /\ qActive' = afterActive + 1
            /\ qActiveNonBg' = afterNonBg + 1
            /\ qProbing' = FALSE
            /\ probeWave' = "none"
            /\ probeWaveLeases' = 0
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
            /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE nextHalfOpen
          ELSE
            /\ liveWaiter' = liveWaiter
            /\ qActive' = afterActive
            /\ qActiveNonBg' = afterNonBg
            /\ gateHalfOpen' = nextHalfOpen
            /\ IF qStrategy = "latency"
                 THEN
                   /\ qProbing' = keepLatencyProbe
                   /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                   /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
                 ELSE IF qStrategy = "batch_tps"
                 THEN
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
                 ELSE
                   /\ qProbing' = FALSE
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpAccepted, gwOpEpoch, gwOpPhase, qStrategy, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* run.background_waiting -> RunnerOperations.receiveOperation -> ModelLease.suspend (frees active slot OR cancels pendingResume; never extends fgQuiet) -> ModelQueue.#drain *)
DeliverBgWaiting ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ gwOpState = "running"
  /\ gwOpAccepted
  /\ daemonLedger = "running"
  /\ gwOpPhase = "running"
  /\ opLeaseState \in {"active", "resuming", "suspended"}
  /\ gwOpPhase' = "waiting_background"
  /\ opLeaseState' = "suspended"
  /\ LET wasActive == (opLeaseState = "active")
         afterActive == IF wasActive THEN qActive - 1 ELSE qActive
         afterNonBg == IF wasActive THEN qActiveNonBg - 1 ELSE qActiveNonBg
         afterSusp == IF wasActive THEN qSuspended + 1 ELSE qSuspended
         nextHalfOpen == IF wasActive /\ gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == (opLeaseState \in {"active", "resuming"} /\ liveWaiter = "waiting" /\ CanAdmitNonBg(afterActive, gateState, nextHalfOpen))
     IN
     /\ qSuspended' = afterSusp
     /\ fgQuiet' = IF admitWaiter THEN FALSE ELSE fgQuiet
     /\ chainKept' = IF admitWaiter THEN FALSE ELSE chainKept
     /\ IF admitWaiter
          THEN
            /\ liveWaiter' = "admitted"
            /\ qActive' = afterActive + 1
            /\ qActiveNonBg' = afterNonBg + 1
            /\ qProbing' = FALSE
            /\ probeWave' = "none"
            /\ probeWaveLeases' = 0
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
            /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE nextHalfOpen
          ELSE
            /\ liveWaiter' = liveWaiter
            /\ qActive' = afterActive
            /\ qActiveNonBg' = afterNonBg
            /\ qProbing' = qProbing
            /\ probeWave' = probeWave
            /\ probeWaveLeases' = probeWaveLeases
            /\ batchCohort' = batchCohort
            /\ cohortLeases' = cohortLeases
            /\ cohortCompleted' = cohortCompleted
            /\ gateHalfOpen' = nextHalfOpen
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, qStrategy, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* run.background_resumed -> RunnerOperations.receiveOperation -> #resumeModelLease -> async ModelLease.resume (enqueues waiter with resumeLeaseId -> #drain aborts active probe/cohort and admits only within capacity & gate) *)
DeliverBgResumed ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ gwOpState = "running"
  /\ gwOpAccepted
  /\ daemonLedger = "running"
  /\ gwOpPhase = "waiting_background"
  /\ opLeaseState = "suspended"
  /\ gwOpPhase' = "running"
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ \E admitted \in AdmitCandidates("resuming", liveWaiter, qActive, gateState, gateHalfOpen) :
     /\ chainKept' = IF admitted /= "none" \/ gateState /= "none" THEN FALSE ELSE chainKept
     /\ fgQuiet' = IF admitted /= "none" THEN FALSE ELSE fgQuiet
     /\ IF admitted = "op"
       THEN
         /\ opLeaseState' = "active"
         /\ qSuspended' = qSuspended - 1
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ liveWaiter' = liveWaiter
         /\ gateHalfOpen' = IF gateState = "half_open" THEN "op" ELSE gateHalfOpen
       ELSE IF admitted = "live"
       THEN
         /\ opLeaseState' = "resuming"
         /\ qSuspended' = qSuspended
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ liveWaiter' = "admitted"
         /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE gateHalfOpen
       ELSE
         /\ opLeaseState' = "resuming"
         /\ qSuspended' = qSuspended
         /\ qActive' = qActive
         /\ qActiveNonBg' = qActiveNonBg
         /\ liveWaiter' = liveWaiter
         /\ gateHalfOpen' = gateHalfOpen
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, qStrategy, gateState, bgProbeActive,
       liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Single non-probe background model_invoke admitted at confirmed=1 on protected lanes, or concurrently without waiting on passthrough lanes *)
StartBackgroundCall ==
  /\ connPhase = "ready"
  /\ ~fgQuiet
  /\ ~qProbing
  /\ batchCohort = "none"
  /\ IF qStrategy = "passthrough"
       THEN bgProbeActive < 1
       ELSE /\ qActive < 1
            /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
            /\ (gateState = "none" \/ (gateState = "half_open" /\ gateHalfOpen = "none"))
  /\ bgProbeActive' = bgProbeActive + 1
  /\ qActive' = qActive + 1
  /\ gateHalfOpen' = IF gateState = "half_open" THEN "bg" ELSE gateHalfOpen
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, fgQuiet, liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Latency strategy: ModelQueue.#drain starts a full silent background probe wave (confirmed=1 -> probing=2, filled=true, releasing kept; blocked by fgQuiet or resuming/waiting non-bg) *)
StartBackgroundProbe ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ ~fgQuiet
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
  /\ bgProbeActive < 2
  /\ LET added == 2 - bgProbeActive IN
     /\ qProbing' = TRUE
     /\ probeWave' = "filled"
     /\ probeWaveLeases' = 2
     /\ bgProbeActive' = 2
     /\ qActive' = qActive + added
     /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, fgQuiet,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Latency strategy: ModelQueue.observe(..., { deferDrain: true }) ends limit.probing via promotion or failure before lease.release *)
ObserveEndProbe ==
  /\ qStrategy = "latency"
  /\ qProbing
  /\ bgProbeActive > 0
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, chainKept, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Latency strategy: ModelQueue.#drain starts a partial silent background probe wave (1 waiter admitted, probeWave.filled=false) *)
StartBackgroundProbePartial ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ ~fgQuiet
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
  /\ bgProbeActive = 0
  /\ qProbing' = TRUE
  /\ probeWave' = "filling"
  /\ probeWaveLeases' = 1
  /\ bgProbeActive' = 1
  /\ qActive' = qActive + 1
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, fgQuiet,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* Latency strategy: ModelQueue.#drain admits a second background call into an unfilled probe wave, marking probeWave.filled=true at target=2 *)
FillBackgroundProbeWave ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ ~fgQuiet
  /\ qProbing
  /\ probeWave = "filling"
  /\ qActiveNonBg = 0
  /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
  /\ qActive < 2
  /\ bgProbeActive < 2
  /\ LET nextActive == qActive + 1
         nextWaveLeases == probeWaveLeases + 1
     IN
     /\ bgProbeActive' = bgProbeActive + 1
     /\ qActive' = nextActive
     /\ probeWaveLeases' = nextWaveLeases
     /\ probeWave' = IF nextActive >= 2 THEN "filled" ELSE "filling"
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg, qProbing,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, chainKept, fgQuiet,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* BYOK batch_tps strategy: ModelQueue.#drain starts a trial BatchCohort (probing=2, targetSize=2, concurrency=2, releasing kept) *)
StartBatchCohortTrial ==
  /\ qStrategy = "batch_tps"
  /\ connPhase = "ready"
  /\ ~fgQuiet
  /\ gateState = "none"
  /\ batchCohort = "none"
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
  /\ bgProbeActive < 2
  /\ LET added == 2 - bgProbeActive IN
     /\ qProbing' = TRUE
     /\ batchCohort' = "trial"
     /\ cohortLeases' = 2
     /\ cohortCompleted' = 0
     /\ bgProbeActive' = 2
     /\ qActive' = qActive + added
     /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       probeWave, probeWaveLeases, gateState, gateHalfOpen, fgQuiet,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* BYOK batch_tps strategy: ModelQueue.observe(..., { type: "overload" }) aborts trial cohort/probe, releases kept, and activates shared EndpointCooldownGate *)
ObserveByokOverload ==
  /\ qStrategy = "batch_tps"
  /\ qActive > 0
  /\ gateState' = "cooldown"
  /\ gateHalfOpen' = "none"
  /\ qProbing' = FALSE
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg,
       probeWave, probeWaveLeases, fgQuiet, bgProbeActive, liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* BYOK batch_tps strategy: cooldown timer fires (now >= cooldownUntil) -> enters half_open and admits at most one waiting probe (op1 resuming or liveWaiter) *)
GateCooldownExpire ==
  /\ qStrategy = "batch_tps"
  /\ gateState = "cooldown"
  /\ gateState' = "half_open"
  /\ \E admitted \in AdmitCandidates(opLeaseState, liveWaiter, qActive, "half_open", "none") :
     IF admitted = "op"
       THEN
         /\ opLeaseState' = "active"
         /\ qSuspended' = qSuspended - 1
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ liveWaiter' = liveWaiter
         /\ gateHalfOpen' = "op"
       ELSE IF admitted = "live"
       THEN
         /\ opLeaseState' = opLeaseState
         /\ qSuspended' = qSuspended
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ liveWaiter' = "admitted"
         /\ gateHalfOpen' = "live"
       ELSE
         /\ opLeaseState' = opLeaseState
         /\ qSuspended' = qSuspended
         /\ qActive' = qActive
         /\ qActiveNonBg' = qActiveNonBg
         /\ liveWaiter' = liveWaiter
         /\ gateHalfOpen' = "none"
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       chainKept, fgQuiet, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* One background model_invoke completes -> ModelLease.release -> #releaseHalfOpenLease / #releaseBatchCohortLease / #releaseProbeWaveLease / #keepForChain -> #drain / #prune *)
FinishBackgroundProbeWithOutcome(bgSucceeded, isChainCall) ==
  /\ bgProbeActive > 0
  /\ LET afterBg == bgProbeActive - 1
         afterActive == qActive - 1
         clearedGate == (gateHalfOpen = "bg" /\ bgSucceeded)
         nextGateState == IF clearedGate THEN "none" ELSE gateState
         nextHalfOpen == IF gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
         (* Latency probeWave release *)
         afterWaveLeases == IF probeWaveLeases > 0 THEN probeWaveLeases - 1 ELSE 0
         waveDrained == (probeWave = "filled" /\ afterWaveLeases = 0)
         keepLatencyProbe ==
           /\ qStrategy = "latency"
           /\ qProbing
           /\ ~waveDrained
           /\ ~fgQuiet
           /\ qActiveNonBg = 0
           /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
           /\ (afterActive > 0 \/ qSuspended > 0)
         (* BYOK batch_tps BatchCohort release *)
         afterCohortLeases == IF cohortLeases > 0 THEN cohortLeases - 1 ELSE 0
         afterCohortCompleted == IF cohortLeases > 0 THEN cohortCompleted + 1 ELSE cohortCompleted
         cohortDoneOrAborted ==
           \/ batchCohort = "none"
           \/ (cohortLeases > 0 /\ (~bgSucceeded \/ (afterCohortCompleted = 2 /\ afterCohortLeases = 0)))
           \/ nextGateState /= "none"
         keepBatchCohort ==
           /\ qStrategy = "batch_tps"
           /\ ~cohortDoneOrAborted
           /\ ~fgQuiet
           /\ qActiveNonBg = 0
           /\ ~HasNonBgWaiter(opLeaseState, liveWaiter)
           /\ (afterActive > 0 \/ qSuspended > 0)
         (* #warmHoldMs runs before #release* / #drain when single-slot, no active gate/probe/cohort; an immediately admitted waiter occupies and clears the warm place *)
         canKeepChain ==
           /\ qStrategy /= "passthrough"
           /\ bgSucceeded
           /\ isChainCall
           /\ gateState = "none"
           /\ ~qProbing
           /\ batchCohort = "none"
     IN
     \E admitted \in AdmitCandidates(opLeaseState, liveWaiter, afterActive, nextGateState, nextHalfOpen) :
       /\ bgProbeActive' = afterBg
       /\ gateState' = nextGateState
       /\ chainKept' = IF admitted /= "none" THEN FALSE ELSE IF canKeepChain THEN TRUE ELSE IF nextGateState /= "none" THEN FALSE ELSE chainKept
       /\ fgQuiet' = IF admitted /= "none" THEN FALSE ELSE fgQuiet
       /\ IF admitted = "op"
            THEN
              /\ opLeaseState' = "active"
              /\ qSuspended' = qSuspended - 1
              /\ liveWaiter' = liveWaiter
              /\ qActive' = afterActive + 1
              /\ qActiveNonBg' = qActiveNonBg + 1
              /\ qProbing' = FALSE
              /\ probeWave' = "none"
              /\ probeWaveLeases' = 0
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
              /\ gateHalfOpen' = IF nextGateState = "half_open" THEN "op" ELSE nextHalfOpen
            ELSE IF admitted = "live"
            THEN
              /\ opLeaseState' = opLeaseState
              /\ qSuspended' = qSuspended
              /\ liveWaiter' = "admitted"
              /\ qActive' = afterActive + 1
              /\ qActiveNonBg' = qActiveNonBg + 1
              /\ qProbing' = FALSE
              /\ probeWave' = "none"
              /\ probeWaveLeases' = 0
              /\ batchCohort' = "none"
              /\ cohortLeases' = 0
              /\ cohortCompleted' = 0
              /\ gateHalfOpen' = IF nextGateState = "half_open" THEN "live" ELSE nextHalfOpen
            ELSE
              /\ opLeaseState' = opLeaseState
              /\ qSuspended' = qSuspended
              /\ liveWaiter' = liveWaiter
              /\ qActive' = afterActive
              /\ qActiveNonBg' = qActiveNonBg
              /\ gateHalfOpen' = nextHalfOpen
              /\ IF qStrategy = "latency"
                   THEN
                     /\ qProbing' = keepLatencyProbe
                     /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                     /\ probeWaveLeases' = IF keepLatencyProbe THEN afterWaveLeases ELSE 0
                     /\ batchCohort' = "none"
                     /\ cohortLeases' = 0
                     /\ cohortCompleted' = 0
                   ELSE IF qStrategy = "batch_tps"
                   THEN
                     /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                     /\ probeWave' = "none"
                     /\ probeWaveLeases' = 0
                     /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                     /\ cohortLeases' = IF keepBatchCohort THEN afterCohortLeases ELSE 0
                     /\ cohortCompleted' = IF keepBatchCohort THEN afterCohortCompleted ELSE 0
                   ELSE
                     /\ qProbing' = FALSE
                     /\ probeWave' = "none"
                     /\ probeWaveLeases' = 0
                     /\ batchCohort' = "none"
                     /\ cohortLeases' = 0
                     /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

FinishBackgroundProbe ==
  /\ bgProbeActive > 0
  /\ \E bgSucceeded \in {TRUE, FALSE}, isChainCall \in {TRUE, FALSE} :
       FinishBackgroundProbeWithOutcome(bgSucceeded, isChainCall)

(* CHAIN_NEXT_STEP_MS timer expires or chain AbortSignal aborts -> state.kept.release() -> #drain/#prune *)
ChainKeepExpire ==
  /\ chainKept
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, fgQuiet, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS (20s) timer/clock expires -> #foregroundQuietUntil cleared -> #drain *)
FgQuietExpire ==
  /\ fgQuiet
  /\ fgQuiet' = FALSE
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* A second interactive Run queues on ModelQueue.acquire while ready (#drain aborts active probe/cohort; eligible during fgQuiet; priority < kept.priority bypasses kept) *)
QueueLiveWaiter ==
  /\ connPhase = "ready"
  /\ liveWaiter = "none"
  /\ gwOpState /= "none"
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ IF CanAdmitNonBg(qActive, gateState, gateHalfOpen)
       THEN
         /\ liveWaiter' = "admitted"
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE gateHalfOpen
         /\ chainKept' = FALSE
         /\ fgQuiet' = FALSE
       ELSE
         /\ liveWaiter' = "waiting"
         /\ qActive' = qActive
         /\ qActiveNonBg' = qActiveNonBg
         /\ gateHalfOpen' = gateHalfOpen
         /\ chainKept' = IF gateState /= "none" THEN FALSE ELSE chainKept
         /\ fgQuiet' = fgQuiet
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

(* The admitted second interactive Run finishes and releases its ModelLease -> extends fgQuiet on constrained local endpoints only on completed outcomes when no resuming op immediately occupies the place -> #drain *)
ReleaseLiveWaiterWithOutcome(liveSucceeded) ==
  /\ liveWaiter = "admitted"
  /\ LET afterActive == qActive - 1
         afterNonBg == qActiveNonBg - 1
         clearedGate == (gateHalfOpen = "live" /\ liveSucceeded)
         nextGateState == IF clearedGate THEN "none" ELSE gateState
         nextHalfOpen == IF gateHalfOpen = "live" THEN "none" ELSE gateHalfOpen
         admitOp == (opLeaseState = "resuming" /\ CanAdmitNonBg(afterActive, nextGateState, nextHalfOpen))
         nextFgQuiet == IF admitOp THEN FALSE ELSE IF liveSucceeded /\ qStrategy \in {"latency", "pinned_local"} THEN TRUE ELSE fgQuiet
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ ~nextFgQuiet /\ afterNonBg = 0 /\ opLeaseState /= "resuming" /\ (afterActive > 0 \/ qSuspended > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ ~nextFgQuiet /\ afterNonBg = 0 /\ opLeaseState /= "resuming" /\ (afterActive > 0 \/ qSuspended > 0) /\ nextGateState = "none"
     IN
     /\ liveWaiter' = "none"
     /\ gateState' = nextGateState
     /\ fgQuiet' = nextFgQuiet
     /\ IF admitOp
          THEN
            /\ opLeaseState' = "active"
            /\ qSuspended' = qSuspended - 1
            /\ qActive' = afterActive + 1
            /\ qActiveNonBg' = afterNonBg + 1
            /\ qProbing' = FALSE
            /\ probeWave' = "none"
            /\ probeWaveLeases' = 0
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
            /\ gateHalfOpen' = IF nextGateState = "half_open" THEN "op" ELSE nextHalfOpen
          ELSE
            /\ opLeaseState' = opLeaseState
            /\ qSuspended' = qSuspended
            /\ qActive' = afterActive
            /\ qActiveNonBg' = afterNonBg
            /\ gateHalfOpen' = nextHalfOpen
            /\ IF qStrategy = "latency"
                 THEN
                   /\ qProbing' = keepLatencyProbe
                   /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
                   /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
                 ELSE IF qStrategy = "batch_tps"
                 THEN
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
                 ELSE
                   /\ qProbing' = FALSE
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = "none"
                   /\ cohortLeases' = 0
                   /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwLastEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect, opRecoveryPhase, opRecoveryCount, opRecoveryEpoch
     >>

ReleaseLiveWaiter ==
  /\ liveWaiter = "admitted"
  /\ \E liveSucceeded \in {TRUE, FALSE} : ReleaseLiveWaiterWithOutcome(liveSucceeded)

(* Settled end state: no operation or waiter is stuck; protocol may idle *)
Quiescent ==
  /\ gwOpState \in {"none", "retired"}
  /\ opRecoveryPhase = "idle"
  /\ liveWaiter = "none"
  /\ bgProbeActive = 0
  /\ wireStartEpoch = 0
  /\ ~staleConnClosing
  /\ ~chainKept
  /\ ~fgQuiet
  /\ daemonLedger /= "running"
  /\ (connPhase = "ready" => (~daemonAcceptedPending /\ ~daemonTerminalPending))
  /\ connPhase \in {"offline", "ready"}
  /\ UNCHANGED vars

Next ==
  \/ ConnectFresh
  \/ ReplaceConnection
  \/ ReconcileComplete
  \/ ReconcileAbandonHostRestart
  \/ ConnectionDrop
  \/ StaleDisconnectFires
  \/ DaemonCrashRestart
  \/ GatewayPreflightRecover
  \/ GatewayPreflightRecoverFinish
  \/ GatewayStartOpRecover
  \/ GatewayStartOpRecoverSucceed
  \/ GatewayStartOpRecoverAbort
  \/ GatewayStartOpRetryFail
  \/ GatewayStartOp
  \/ DaemonHandleStart
  \/ DaemonDrainRejectStart
  \/ DeliverAccepted
  \/ DaemonCompleteOp
  \/ DeliverTerminal
  \/ GatewayCancelTimeout
  \/ DeliverBgWaiting
  \/ DeliverBgResumed
  \/ StartBackgroundCall
  \/ StartBackgroundProbe
  \/ ObserveEndProbe
  \/ StartBackgroundProbePartial
  \/ FillBackgroundProbeWave
  \/ StartBatchCohortTrial
  \/ ObserveByokOverload
  \/ GateCooldownExpire
  \/ FinishBackgroundProbe
  \/ ChainKeepExpire
  \/ FgQuietExpire
  \/ QueueLiveWaiter
  \/ ReleaseLiveWaiter
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ModelQueue counters always equal the exact sum of active and suspended leases; single-slot protected lanes cap non-background work at 1, while passthrough lanes never block on acquire or resume *)
LeaseCountersConsistent ==
  /\ qActive = (IF opLeaseState = "active" THEN 1 ELSE 0)
               + bgProbeActive
               + (IF liveWaiter = "admitted" THEN 1 ELSE 0)
  /\ qSuspended = (IF opLeaseState \in {"suspended", "resuming"} THEN 1 ELSE 0)
  /\ qActiveNonBg = (IF opLeaseState = "active" THEN 1 ELSE 0)
                    + (IF liveWaiter = "admitted" THEN 1 ELSE 0)
  /\ qActive >= 0 /\ qSuspended >= 0 /\ qActiveNonBg >= 0
  /\ (qStrategy = "passthrough" => (opLeaseState /= "resuming" /\ liveWaiter /= "waiting"))
  /\ (qStrategy /= "passthrough" => qActiveNonBg <= 1)

(* Once Gateway has received operation.accepted, neither reconnect replay nor Daemon restart re-executes op1 *)
NoExecutionAfterAcceptance ==
  ~execAfterAccept

(* Across all reconnects and Daemon crashes, one operation_id launches native execution at most once *)
AtMostOneNativeExecution ==
  daemonExecCount <= 1

(* Any Operation marked terminal on the Gateway has released its ModelQueue lease *)
TerminalOperationReleasesLease ==
  (gwOpState \in {"terminal_retained", "retired"}) => (opLeaseState = "none")

(* Closing a replaced WebSocket never rejects waiters or kills in-flight calls on the live replacement connection *)
ReplacementConnectionIsolated ==
  ~liveWorkKilledByStaleDisconnect

(* Silent background concurrency probing never runs while non-background work holds an active slot, waits/resumes, or during foreground quiet window *)
ProbeIsolation ==
  qProbing => (qActiveNonBg = 0 /\ ~fgQuiet /\ opLeaseState /= "resuming" /\ liveWaiter /= "waiting")

(* Probe wave / BYOK batch cohort / pinned local state stays synchronized with AdaptiveLimit.probing, clears on wave drain or cooldown gate, and clears when idle *)
ProbeWaveConsistent ==
  /\ (qStrategy = "latency" =>
        /\ (qProbing <=> probeWave /= "none")
        /\ probeWaveLeases <= bgProbeActive
        /\ (probeWave = "none" => probeWaveLeases = 0)
        /\ (probeWave = "filled" => probeWaveLeases > 0)
        /\ batchCohort = "none" /\ cohortLeases = 0 /\ gateState = "none" /\ gateHalfOpen = "none"
        /\ ((qActive = 0 /\ qSuspended = 0 /\ liveWaiter /= "waiting") => ~qProbing))
  /\ (qStrategy = "batch_tps" =>
        /\ (qProbing <=> batchCohort = "trial")
        /\ cohortLeases <= bgProbeActive
        /\ (batchCohort = "none" => cohortLeases = 0)
        /\ (batchCohort = "trial" => cohortLeases > 0)
        /\ probeWave = "none" /\ probeWaveLeases = 0
        /\ (gateState /= "none" => (~qProbing /\ batchCohort = "none"))
        /\ (gateState \in {"none", "cooldown"} => gateHalfOpen = "none")
        /\ ((qActive = 0 /\ qSuspended = 0 /\ liveWaiter /= "waiting") => (~qProbing /\ batchCohort = "none")))
  /\ (qStrategy = "pinned_local" =>
        /\ ~qProbing /\ probeWave = "none" /\ probeWaveLeases = 0
        /\ batchCohort = "none" /\ cohortLeases = 0
        /\ gateState = "none" /\ gateHalfOpen = "none")
  /\ (qStrategy = "passthrough" =>
        /\ ~qProbing /\ probeWave = "none" /\ probeWaveLeases = 0
        /\ batchCohort = "none" /\ cohortLeases = 0
        /\ gateState = "none" /\ gateHalfOpen = "none"
        /\ ~fgQuiet /\ ~chainKept)

(* Across cold-start preflight, prepareNextRun, and startOperation, one Run performs at most one bounded Antigravity catalog recovery wait, holding no ModelQueue lease and sending no wire start while recovering *)
BoundedAntigravityRecovery ==
  /\ opRecoveryCount <= 1
  /\ (opRecoveryPhase /= "idle" => (gwOpState = "none" /\ opLeaseState = "none" /\ wireStartEpoch = 0))
  /\ (opRecoveryPhase \in {"waiting_preflight", "waiting_start", "retry_ready"} => opRecoveryEpoch > 0)
  /\ (opRecoveryPhase = "idle" /\ opRecoveryEpoch > 0 => gwOpEpoch = opRecoveryEpoch)

=============================================================================
