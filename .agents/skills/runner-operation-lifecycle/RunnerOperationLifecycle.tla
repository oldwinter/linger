----------------------- MODULE RunnerOperationLifecycle -----------------------
EXTENDS Integers, FiniteSets

CONSTANT MaxEpoch

VARIABLES
  connectCount,
  gwCachedEpoch,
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
  bgProbeActive,
  liveWaiter,
  liveWorkKilledByStaleDisconnect

vars == <<
  connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
  daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
  daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
  daemonExecCount, execAfterAccept, wireStartEpoch,
  gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
  opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
  probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
  gateState, gateHalfOpen, chainKept, bgProbeActive,
  liveWaiter, liveWorkKilledByStaleDisconnect
>>

Init ==
  /\ connectCount = 0
  /\ gwCachedEpoch = 0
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
  /\ qStrategy \in {"latency", "batch_tps"}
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
  /\ bgProbeActive = 0
  /\ liveWaiter = "none"
  /\ liveWorkKilledByStaleDisconnect = FALSE

(* Helper: whether ModelQueue.#drain may admit liveWaiter when a slot frees *)
CanAdmitLiveWaiter(afterActive, gState, gHalfOpen) ==
  /\ liveWaiter = "waiting"
  /\ afterActive < 1
  /\ (gState = "none" \/ (gState = "half_open" /\ gHalfOpen = "none"))

(* Daemon.connectionHello -> RunnerConnections.#acceptConnectionInternal -> #nextConnectionEpochFor -> Daemon.acceptRunnerWelcome *)
ConnectFresh ==
  /\ connPhase = "offline"
  /\ connectCount < MaxEpoch
  /\ LET nextEpoch == gwCachedEpoch + 1 IN
     /\ connectCount' = connectCount + 1
     /\ gwCachedEpoch' = nextEpoch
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
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* RunnerConnections.#pruneTimestampedRunnerMap / #nextConnectionEpochFor TTL expiry or LRU eviction drops runnerId from #connectionEpochs *)
EvictConnectionEpochCache ==
  /\ gwCachedEpoch > 0
  /\ gwCachedEpoch' = 0
  /\ UNCHANGED <<
       connectCount, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* RunnerConnections.#replaceConnection installs a new socket, cleans up previous's in-flight calls (outcome="disconnected"), and closes previous.peer asynchronously *)
ReplaceConnection ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ connectCount < MaxEpoch
  /\ LET nextEpoch == gwCachedEpoch + 1
         afterActive == qActive - bgProbeActive
         nextHalfOpen == IF bgProbeActive > 0 /\ gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
         admitWaiter == (bgProbeActive > 0 /\ CanAdmitLiveWaiter(afterActive, gateState, nextHalfOpen))
         latencyProbeCleared ==
           \/ probeWave = "none"
           \/ probeWave = "filled"
           \/ admitWaiter
           \/ liveWaiter = "waiting"
           \/ qActiveNonBg > 0
           \/ (afterActive = 0 /\ qSuspended = 0)
         batchCohortCleared ==
           \/ batchCohort = "none"
           \/ bgProbeActive > 0
           \/ admitWaiter
           \/ liveWaiter = "waiting"
           \/ qActiveNonBg > 0
           \/ (afterActive = 0 /\ qSuspended = 0)
     IN
     /\ connectCount' = connectCount + 1
     /\ gwCachedEpoch' = nextEpoch
     /\ connEpoch' = nextEpoch
     /\ connPhase' = "reconciling"
     /\ staleConnClosing' = TRUE
     /\ helloReportedActive' = (daemonLedger = "running")
     /\ daemonConnEpoch' = nextEpoch
     /\ daemonWelcomedEpochs' = daemonWelcomedEpochs \cup {nextEpoch}
     /\ wireStartEpoch' = 0
     /\ bgProbeActive' = 0
     /\ probeWaveLeases' = 0
     /\ IF qStrategy = "latency"
          THEN
            /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
            /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
          ELSE
            /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
            /\ probeWave' = "none"
            /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
            /\ cohortLeases' = 0
            /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
     /\ IF admitWaiter
          THEN
            /\ liveWaiter' = "admitted"
            /\ qActive' = afterActive + 1
            /\ qActiveNonBg' = qActiveNonBg + 1
            /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE nextHalfOpen
          ELSE
            /\ liveWaiter' = liveWaiter
            /\ qActive' = afterActive
            /\ qActiveNonBg' = qActiveNonBg
            /\ gateHalfOpen' = nextHalfOpen
  /\ UNCHANGED <<
       daemonBoot,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, gateState, chainKept, liveWorkKilledByStaleDisconnect
     >>

(* RunnerOperations.completeOperationReconciliation + RunnerOperationState.reconnectCommands (keeps original connection_epoch immutable) *)
ReconcileComplete ==
  /\ connPhase = "reconciling"
  /\ connPhase' = "ready"
  /\ IF gwOpState = "running"
       THEN
         /\ gwOpEpoch' = gwOpEpoch
         /\ wireStartEpoch' = gwOpEpoch
       ELSE
         /\ gwOpEpoch' = gwOpEpoch
         /\ wireStartEpoch' = 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* RunnerOperations.completeOperationReconciliation: !places && hasAssignedPlacement && !retainedByDaemon -> operation.abandon("host_restart") + #retireOperation *)
ReconcileAbandonHostRestart ==
  /\ connPhase = "reconciling"
  /\ gwOpState = "running"
  /\ ~helloReportedActive
  /\ LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
         releasedSusp == IF opLeaseState = "suspended" THEN 1 ELSE 0
         afterActive == qActive - releasedActive
         afterSusp == qSuspended - releasedSusp
         afterNonBg == qActiveNonBg - releasedActive
         nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == CanAdmitLiveWaiter(afterActive, gateState, nextHalfOpen)
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
     IN
     /\ connPhase' = "ready"
     /\ wireStartEpoch' = 0
     /\ gwOpState' = "retired"
     /\ opLeaseState' = "none"
     /\ qSuspended' = afterSusp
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
                 ELSE
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpAccepted, gwOpEpoch, gwOpPhase,
       qStrategy, gateState, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* Current connection drops: RunnerConnections.disconnect(current) -> rejectInFlightForConnection + ModelQueue.rejectWaiters (clears kept + gate) *)
ConnectionDrop ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ LET afterActive == qActive - bgProbeActive
         latencyProbeCleared ==
           \/ probeWave = "none"
           \/ probeWave = "filled"
           \/ liveWaiter = "waiting"
           \/ qActiveNonBg > 0
           \/ (afterActive = 0 /\ qSuspended = 0)
         batchCohortCleared ==
           \/ batchCohort = "none"
           \/ bgProbeActive > 0
           \/ liveWaiter = "waiting"
           \/ qActiveNonBg > 0
           \/ (afterActive = 0 /\ qSuspended = 0)
     IN
     /\ connPhase' = "offline"
     /\ helloReportedActive' = FALSE
     /\ daemonConnEpoch' = 0
     /\ wireStartEpoch' = 0
     /\ qActive' = afterActive
     /\ bgProbeActive' = 0
     /\ probeWaveLeases' = 0
     /\ gateState' = "none"
     /\ gateHalfOpen' = "none"
     /\ chainKept' = FALSE
     /\ IF qStrategy = "latency"
          THEN
            /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
            /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
          ELSE
            /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
            /\ probeWave' = "none"
            /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
            /\ cohortLeases' = 0
            /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
     /\ liveWaiter' = IF liveWaiter = "waiting" THEN "none" ELSE liveWaiter
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, staleConnClosing,
       daemonBoot, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg, liveWorkKilledByStaleDisconnect
     >>

(* Delayed WebSocket close on superseded socket runs RunnerConnections.disconnect(previous), which cleans only previous-epoch waiters and returns when #connections.get(runnerId) /= previous *)
StaleDisconnectFires ==
  /\ staleConnClosing
  /\ staleConnClosing' = FALSE
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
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
             latencyProbeCleared ==
               \/ probeWave = "none"
               \/ probeWave = "filled"
               \/ liveWaiter = "waiting"
               \/ qActiveNonBg > 0
               \/ (afterActive = 0 /\ qSuspended = 0)
             batchCohortCleared ==
               \/ batchCohort = "none"
               \/ bgProbeActive > 0
               \/ liveWaiter = "waiting"
               \/ qActiveNonBg > 0
               \/ (afterActive = 0 /\ qSuspended = 0)
         IN
         /\ connPhase' = "offline"
         /\ helloReportedActive' = FALSE
         /\ qActive' = afterActive
         /\ bgProbeActive' = 0
         /\ probeWaveLeases' = 0
         /\ gateState' = "none"
         /\ gateHalfOpen' = "none"
         /\ chainKept' = FALSE
         /\ IF qStrategy = "latency"
              THEN
                /\ qProbing' = IF latencyProbeCleared THEN FALSE ELSE qProbing
                /\ probeWave' = IF latencyProbeCleared THEN "none" ELSE probeWave
                /\ batchCohort' = "none"
                /\ cohortLeases' = 0
                /\ cohortCompleted' = 0
              ELSE
                /\ qProbing' = IF batchCohortCleared THEN FALSE ELSE qProbing
                /\ probeWave' = "none"
                /\ batchCohort' = IF batchCohortCleared THEN "none" ELSE batchCohort
                /\ cohortLeases' = 0
                /\ cohortCompleted' = IF batchCohortCleared THEN 0 ELSE cohortCompleted
         /\ liveWaiter' = IF liveWaiter = "waiting" THEN "none" ELSE liveWaiter
       ELSE
         UNCHANGED <<
           connPhase, helloReportedActive, qActive, bgProbeActive,
           qProbing, probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateState, gateHalfOpen, chainKept, liveWaiter
         >>
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, staleConnClosing,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg, liveWorkKilledByStaleDisconnect
     >>

(* RunnerOperations.startOperation -> ModelQueue.acquire -> #drain (#abortProbe / #abortBatchCohort) -> #startReservedOperation *)
GatewayStartOp ==
  /\ connPhase = "ready"
  /\ gwOpState = "none"
  /\ qActive < 1
  /\ (gateState = "none" \/ (gateState = "half_open" /\ gateHalfOpen = "none"))
  /\ gwOpState' = "running"
  /\ gwOpAccepted' = FALSE
  /\ gwOpEpoch' = connEpoch
  /\ gwOpPhase' = "running"
  /\ opLeaseState' = "active"
  /\ qActive' = qActive + 1
  /\ qActiveNonBg' = qActiveNonBg + 1
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ gateHalfOpen' = IF gateState = "half_open" THEN "op" ELSE gateHalfOpen
  /\ chainKept' = IF gateState /= "none" THEN FALSE ELSE chainKept
  /\ wireStartEpoch' = connEpoch
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept,
       qStrategy, qSuspended, gateState, bgProbeActive, liveWaiter, liveWorkKilledByStaleDisconnect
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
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
              gateHalfOpen, liveWaiter
            >>
       ELSE IF gwOpState = "terminal_retained"
       THEN
         LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
             releasedSusp == IF opLeaseState = "suspended" THEN 1 ELSE 0
             afterActive == qActive - releasedActive
             afterSusp == qSuspended - releasedSusp
             afterNonBg == qActiveNonBg - releasedActive
             nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
             admitWaiter == CanAdmitLiveWaiter(afterActive, gateState, nextHalfOpen)
             keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
             keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
         IN
         /\ gwOpState' = "retired"
         /\ opLeaseState' = "none"
         /\ qSuspended' = afterSusp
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
                     ELSE
                       /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                       /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                       /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
         /\ UNCHANGED <<gwOpAccepted>>
       ELSE
         UNCHANGED <<
           gwOpState, gwOpAccepted, opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
           probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateHalfOpen, liveWaiter
         >>
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpEpoch, gwOpPhase, qStrategy, gateState, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* Daemon.finishOperation commits terminal in MemoryLedger *)
DaemonCompleteOp ==
  /\ daemonLedger = "running"
  /\ daemonLedger' = "terminal"
  /\ daemonTerminalPending' = TRUE
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* Daemon delivers terminal -> RunnerOperations.receiveOperation -> #retireOperation -> ModelLease.release (#releaseHalfOpenLease clears gate on operation.completed) *)
DeliverTerminal ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ daemonTerminalPending
  /\ ~daemonAcceptedPending
  /\ daemonTerminalPending' = FALSE
  /\ IF gwOpState \in {"running", "terminal_retained"}
       THEN
         \E opSucceeded \in {TRUE, FALSE} :
         LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
             releasedSusp == IF opLeaseState = "suspended" THEN 1 ELSE 0
             afterActive == qActive - releasedActive
             afterSusp == qSuspended - releasedSusp
             afterNonBg == qActiveNonBg - releasedActive
             clearedGate == (gateHalfOpen = "op" /\ opSucceeded)
             nextGateState == IF clearedGate THEN "none" ELSE gateState
             nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
             admitWaiter == CanAdmitLiveWaiter(afterActive, nextGateState, nextHalfOpen)
             keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
             keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ nextGateState = "none"
         IN
         /\ gwOpState' = "retired"
         /\ opLeaseState' = "none"
         /\ qSuspended' = afterSusp
         /\ gateState' = nextGateState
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
                     ELSE
                       /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                       /\ probeWave' = "none"
                       /\ probeWaveLeases' = 0
                       /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                       /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                       /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
       ELSE
         UNCHANGED <<
           gwOpState, opLeaseState, qActive, qSuspended, qActiveNonBg, qProbing,
           probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
           gateState, gateHalfOpen, liveWaiter
         >>
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpAccepted, gwOpEpoch, gwOpPhase, qStrategy, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* Non-task RunnerOperationState.#cancel times out -> #complete -> #onSchedulingChange -> #retireOperation -> ModelLease.release (outcome="retired") *)
GatewayCancelTimeout ==
  /\ gwOpState = "running"
  /\ LET releasedActive == IF opLeaseState = "active" THEN 1 ELSE 0
         releasedSusp == IF opLeaseState = "suspended" THEN 1 ELSE 0
         afterActive == qActive - releasedActive
         afterSusp == qSuspended - releasedSusp
         afterNonBg == qActiveNonBg - releasedActive
         nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == CanAdmitLiveWaiter(afterActive, gateState, nextHalfOpen)
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ afterNonBg = 0 /\ liveWaiter /= "waiting" /\ (afterActive > 0 \/ afterSusp > 0) /\ gateState = "none"
     IN
     /\ gwOpState' = "retired"
     /\ opLeaseState' = "none"
     /\ qSuspended' = afterSusp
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
                 ELSE
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpAccepted, gwOpEpoch, gwOpPhase, qStrategy, gateState, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* run.background_waiting -> RunnerOperations.receiveOperation -> ModelLease.suspend (clears halfOpenLeaseId if held) -> ModelQueue.#drain *)
DeliverBgWaiting ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ gwOpState = "running"
  /\ gwOpAccepted
  /\ daemonLedger = "running"
  /\ gwOpPhase = "running"
  /\ opLeaseState = "active"
  /\ gwOpPhase' = "waiting_background"
  /\ opLeaseState' = "suspended"
  /\ qSuspended' = qSuspended + 1
  /\ LET afterActive == qActive - 1
         afterNonBg == qActiveNonBg - 1
         nextHalfOpen == IF gateHalfOpen = "op" THEN "none" ELSE gateHalfOpen
         admitWaiter == CanAdmitLiveWaiter(afterActive, gateState, nextHalfOpen)
     IN
     IF admitWaiter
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, qStrategy, gateState, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* run.background_resumed -> RunnerOperations.receiveOperation -> ModelLease.resume -> #abortBatchCohort / #abortProbe + #drain *)
DeliverBgResumed ==
  /\ connPhase \in {"reconciling", "ready"}
  /\ daemonConnEpoch = connEpoch
  /\ gwOpState = "running"
  /\ gwOpAccepted
  /\ daemonLedger = "running"
  /\ gwOpPhase = "waiting_background"
  /\ opLeaseState = "suspended"
  /\ gwOpPhase' = "running"
  /\ opLeaseState' = "active"
  /\ qSuspended' = qSuspended - 1
  /\ qActive' = qActive + 1
  /\ qActiveNonBg' = qActiveNonBg + 1
  /\ qProbing' = FALSE
  /\ probeWave' = "none"
  /\ probeWaveLeases' = 0
  /\ batchCohort' = "none"
  /\ cohortLeases' = 0
  /\ cohortCompleted' = 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, qStrategy, gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* Latency strategy: ModelQueue.#drain starts a full silent background probe wave (confirmed=1 -> probing=2, filled=true, releasing kept) *)
StartBackgroundProbe ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ liveWaiter /= "waiting"
  /\ bgProbeActive < 2
  /\ LET added == 2 - bgProbeActive IN
     /\ qProbing' = TRUE
     /\ probeWave' = "filled"
     /\ probeWaveLeases' = 2
     /\ bgProbeActive' = 2
     /\ qActive' = qActive + added
     /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen,
       liveWaiter, liveWorkKilledByStaleDisconnect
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, chainKept, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* Latency strategy: ModelQueue.#drain starts a partial silent background probe wave (1 waiter admitted, probeWave.filled=false) *)
StartBackgroundProbePartial ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ liveWaiter /= "waiting"
  /\ bgProbeActive = 0
  /\ qProbing' = TRUE
  /\ probeWave' = "filling"
  /\ probeWaveLeases' = 1
  /\ bgProbeActive' = 1
  /\ qActive' = qActive + 1
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* Latency strategy: ModelQueue.#drain admits a second background call into an unfilled probe wave, marking probeWave.filled=true at target=2 *)
FillBackgroundProbeWave ==
  /\ qStrategy = "latency"
  /\ connPhase = "ready"
  /\ qProbing
  /\ probeWave = "filling"
  /\ qActiveNonBg = 0
  /\ liveWaiter /= "waiting"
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg, qProbing,
       batchCohort, cohortLeases, cohortCompleted, gateState, gateHalfOpen, chainKept,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* BYOK batch_tps strategy: ModelQueue.#drain starts a trial BatchCohort (probing=2, targetSize=2, concurrency=2, releasing kept) *)
StartBatchCohortTrial ==
  /\ qStrategy = "batch_tps"
  /\ connPhase = "ready"
  /\ gateState = "none"
  /\ batchCohort = "none"
  /\ ~qProbing
  /\ qActiveNonBg = 0
  /\ liveWaiter /= "waiting"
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qActiveNonBg,
       probeWave, probeWaveLeases, gateState, gateHalfOpen,
       liveWaiter, liveWorkKilledByStaleDisconnect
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
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg,
       probeWave, probeWaveLeases, bgProbeActive, liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* BYOK batch_tps strategy: cooldown timer fires (now >= cooldownUntil) -> enters half_open and admits at most one waiting probe *)
GateCooldownExpire ==
  /\ qStrategy = "batch_tps"
  /\ gateState = "cooldown"
  /\ gateState' = "half_open"
  /\ IF liveWaiter = "waiting" /\ qActive < 1
       THEN
         /\ liveWaiter' = "admitted"
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ gateHalfOpen' = "live"
       ELSE
         /\ liveWaiter' = liveWaiter
         /\ qActive' = qActive
         /\ qActiveNonBg' = qActiveNonBg
         /\ gateHalfOpen' = "none"
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* One background model_invoke completes -> ModelLease.release -> #releaseHalfOpenLease / #releaseBatchCohortLease / #releaseProbeWaveLease / #keepForChain -> #drain / #prune *)
FinishBackgroundProbe ==
  /\ bgProbeActive > 0
  /\ \E bgSucceeded \in {TRUE, FALSE}, isChainCall \in {TRUE, FALSE} :
     LET afterBg == bgProbeActive - 1
         afterActive == qActive - 1
         clearedGate == (gateHalfOpen = "bg" /\ bgSucceeded)
         nextGateState == IF clearedGate THEN "none" ELSE gateState
         nextHalfOpen == IF gateHalfOpen = "bg" THEN "none" ELSE gateHalfOpen
         admitWaiter == CanAdmitLiveWaiter(afterActive, nextGateState, nextHalfOpen)
         (* Latency probeWave release *)
         afterWaveLeases == IF probeWaveLeases > 0 THEN probeWaveLeases - 1 ELSE 0
         waveDrained == (probeWave = "filled" /\ afterWaveLeases = 0)
         keepLatencyProbe ==
           /\ qStrategy = "latency"
           /\ qProbing
           /\ ~waveDrained
           /\ qActiveNonBg = 0
           /\ liveWaiter /= "waiting"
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
           /\ qActiveNonBg = 0
           /\ liveWaiter /= "waiting"
           /\ (afterActive > 0 \/ qSuspended > 0)
         (* #keepForChain runs after #release* and before #drain when single-slot, no probe/cohort/gate *)
         canKeepChain ==
           /\ bgSucceeded
           /\ isChainCall
           /\ nextGateState = "none"
           /\ IF qStrategy = "latency" THEN ~keepLatencyProbe ELSE ~keepBatchCohort
     IN
     /\ bgProbeActive' = afterBg
     /\ gateState' = nextGateState
     /\ chainKept' = IF canKeepChain THEN TRUE ELSE IF nextGateState /= "none" THEN FALSE ELSE chainKept
     /\ IF admitWaiter
          THEN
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
                 ELSE
                   /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
                   /\ probeWave' = "none"
                   /\ probeWaveLeases' = 0
                   /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
                   /\ cohortLeases' = IF keepBatchCohort THEN afterCohortLeases ELSE 0
                   /\ cohortCompleted' = IF keepBatchCohort THEN afterCohortCompleted ELSE 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, liveWorkKilledByStaleDisconnect
     >>

(* CHAIN_NEXT_STEP_MS timer expires or chain AbortSignal aborts -> state.kept.release() -> #drain/#prune *)
ChainKeepExpire ==
  /\ chainKept
  /\ chainKept' = FALSE
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qActive, qSuspended, qActiveNonBg, qProbing,
       probeWave, probeWaveLeases, batchCohort, cohortLeases, cohortCompleted,
       gateState, gateHalfOpen, bgProbeActive,
       liveWaiter, liveWorkKilledByStaleDisconnect
     >>

(* A second interactive Run queues on ModelQueue.acquire while ready (#drain aborts active probe/cohort; priority < kept.priority bypasses kept) *)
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
  /\ chainKept' = IF gateState /= "none" THEN FALSE ELSE chainKept
  /\ IF qActive < 1 /\ (gateState = "none" \/ (gateState = "half_open" /\ gateHalfOpen = "none"))
       THEN
         /\ liveWaiter' = "admitted"
         /\ qActive' = qActive + 1
         /\ qActiveNonBg' = qActiveNonBg + 1
         /\ gateHalfOpen' = IF gateState = "half_open" THEN "live" ELSE gateHalfOpen
       ELSE
         /\ liveWaiter' = "waiting"
         /\ qActive' = qActive
         /\ qActiveNonBg' = qActiveNonBg
         /\ gateHalfOpen' = gateHalfOpen
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, gateState, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* The admitted second interactive Run finishes and releases its ModelLease *)
ReleaseLiveWaiter ==
  /\ liveWaiter = "admitted"
  /\ \E liveSucceeded \in {TRUE, FALSE} :
     LET afterActive == qActive - 1
         afterNonBg == qActiveNonBg - 1
         clearedGate == (gateHalfOpen = "live" /\ liveSucceeded)
         nextGateState == IF clearedGate THEN "none" ELSE gateState
         nextHalfOpen == IF gateHalfOpen = "live" THEN "none" ELSE gateHalfOpen
         keepLatencyProbe == qStrategy = "latency" /\ qProbing /\ afterNonBg = 0 /\ (afterActive > 0 \/ qSuspended > 0)
         keepBatchCohort == qStrategy = "batch_tps" /\ batchCohort /= "none" /\ afterNonBg = 0 /\ (afterActive > 0 \/ qSuspended > 0) /\ nextGateState = "none"
     IN
     /\ liveWaiter' = "none"
     /\ qActive' = afterActive
     /\ qActiveNonBg' = afterNonBg
     /\ gateState' = nextGateState
     /\ gateHalfOpen' = nextHalfOpen
     /\ IF qStrategy = "latency"
          THEN
            /\ qProbing' = keepLatencyProbe
            /\ probeWave' = IF keepLatencyProbe THEN probeWave ELSE "none"
            /\ probeWaveLeases' = IF keepLatencyProbe THEN probeWaveLeases ELSE 0
            /\ batchCohort' = "none"
            /\ cohortLeases' = 0
            /\ cohortCompleted' = 0
          ELSE
            /\ qProbing' = (keepBatchCohort /\ batchCohort = "trial")
            /\ probeWave' = "none"
            /\ probeWaveLeases' = 0
            /\ batchCohort' = IF keepBatchCohort THEN batchCohort ELSE "none"
            /\ cohortLeases' = IF keepBatchCohort THEN cohortLeases ELSE 0
            /\ cohortCompleted' = IF keepBatchCohort THEN cohortCompleted ELSE 0
  /\ UNCHANGED <<
       connectCount, gwCachedEpoch, connEpoch, connPhase, staleConnClosing, helloReportedActive,
       daemonBoot, daemonConnEpoch, daemonWelcomedEpochs,
       daemonLedger, daemonLedgerEpoch, daemonAcceptedPending, daemonTerminalPending,
       daemonExecCount, execAfterAccept, wireStartEpoch,
       gwOpState, gwOpAccepted, gwOpEpoch, gwOpPhase,
       opLeaseState, qStrategy, qSuspended, chainKept, bgProbeActive, liveWorkKilledByStaleDisconnect
     >>

(* Settled end state: no operation or waiter is stuck; protocol may idle *)
Quiescent ==
  /\ gwOpState \in {"none", "retired"}
  /\ liveWaiter = "none"
  /\ bgProbeActive = 0
  /\ wireStartEpoch = 0
  /\ ~staleConnClosing
  /\ ~chainKept
  /\ daemonLedger /= "running"
  /\ (connPhase = "ready" => (~daemonAcceptedPending /\ ~daemonTerminalPending))
  /\ connPhase \in {"offline", "ready"}
  /\ UNCHANGED vars

Next ==
  \/ ConnectFresh
  \/ EvictConnectionEpochCache
  \/ ReplaceConnection
  \/ ReconcileComplete
  \/ ReconcileAbandonHostRestart
  \/ ConnectionDrop
  \/ StaleDisconnectFires
  \/ DaemonCrashRestart
  \/ GatewayStartOp
  \/ DaemonHandleStart
  \/ DaemonDrainRejectStart
  \/ DeliverAccepted
  \/ DaemonCompleteOp
  \/ DeliverTerminal
  \/ GatewayCancelTimeout
  \/ DeliverBgWaiting
  \/ DeliverBgResumed
  \/ StartBackgroundProbe
  \/ ObserveEndProbe
  \/ StartBackgroundProbePartial
  \/ FillBackgroundProbeWave
  \/ StartBatchCohortTrial
  \/ ObserveByokOverload
  \/ GateCooldownExpire
  \/ FinishBackgroundProbe
  \/ ChainKeepExpire
  \/ QueueLiveWaiter
  \/ ReleaseLiveWaiter
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ModelQueue counters always equal the exact sum of active and suspended leases *)
LeaseCountersConsistent ==
  /\ qActive = (IF opLeaseState = "active" THEN 1 ELSE 0)
               + bgProbeActive
               + (IF liveWaiter = "admitted" THEN 1 ELSE 0)
  /\ qSuspended = (IF opLeaseState = "suspended" THEN 1 ELSE 0)
  /\ qActiveNonBg = (IF opLeaseState = "active" THEN 1 ELSE 0)
                    + (IF liveWaiter = "admitted" THEN 1 ELSE 0)
  /\ qActive >= 0 /\ qSuspended >= 0 /\ qActiveNonBg >= 0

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

(* Silent background concurrency probing never runs while non-background work holds an active slot *)
ProbeIsolation ==
  qProbing => (qActiveNonBg = 0)

(* Probe wave / BYOK batch cohort state stays synchronized with AdaptiveLimit.probing, clears on wave drain or cooldown gate, and clears when idle *)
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

=============================================================================
