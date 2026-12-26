------------------- MODULE TraceRunnerOperationLifecycle -------------------
EXTENDS RunnerOperationLifecycle, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

TraceInit ==
  /\ Init
  /\ qStrategy = Trace[1].qStrategy
  /\ i = 1

(*
 * Real-code observable state projection asserted on every logged step.
 * Values come directly from RunnerGateway (welcome epoch, operation.start,
 * queueHealthSummary, Antigravity recovery), ModelQueue (healthSummary), and
 * the test Daemon ledger mirror.
 *)
StateMatches(e) ==
  /\ qStrategy' = e.qStrategy
  /\ gwLastEpoch' = e.gwLastEpoch
  /\ connEpoch' = e.connEpoch
  /\ connPhase' = e.connPhase
  /\ staleConnClosing' = e.staleConnClosing
  /\ daemonBoot' = e.daemonBoot
  /\ daemonLedger' = e.daemonLedger
  /\ daemonExecCount' = e.daemonExecCount
  /\ execAfterAccept' = e.execAfterAccept
  /\ gwOpState' = e.gwOpState
  /\ gwOpAccepted' = e.gwOpAccepted
  /\ gwOpEpoch' = e.gwOpEpoch
  /\ gwOpPhase' = e.gwOpPhase
  /\ opLeaseState' = e.opLeaseState
  /\ qActive' = e.qActive
  /\ qSuspended' = e.qSuspended
  /\ qActiveNonBg' = e.qActiveNonBg
  /\ qProbing' = e.qProbing
  /\ gateState' = e.gateState
  /\ chainKept' = e.chainKept
  /\ fgQuiet' = e.fgQuiet
  /\ bgProbeActive' = e.bgProbeActive
  /\ liveWaiter' = e.liveWaiter
  /\ liveWorkKilledByStaleDisconnect' = e.liveWorkKilledByStaleDisconnect
  /\ opRecoveryPhase' = e.opRecoveryPhase
  /\ opRecoveryCount' = e.opRecoveryCount
  /\ opRecoveryEpoch' = e.opRecoveryEpoch

ActionStep(e) ==
  \/ (e.action = "ConnectFresh" /\ ConnectFresh)
  \/ (e.action = "ReplaceConnection" /\ ReplaceConnection)
  \/ (e.action = "ReconcileComplete" /\ ReconcileComplete)
  \/ (e.action = "ReconcileAbandonHostRestart" /\ ReconcileAbandonHostRestart)
  \/ (e.action = "ConnectionDrop" /\ ConnectionDrop)
  \/ (e.action = "StaleDisconnectFires" /\ StaleDisconnectFires)
  \/ (e.action = "DaemonCrashRestart" /\ DaemonCrashRestart)
  \/ (e.action = "GatewayPreflightRecover" /\ GatewayPreflightRecover)
  \/ (e.action = "GatewayPreflightRecoverFinish" /\ GatewayPreflightRecoverFinish)
  \/ (e.action = "GatewayStartOpRecover" /\ GatewayStartOpRecover)
  \/ (e.action = "GatewayStartOpRecoverSucceed" /\ GatewayStartOpRecoverSucceed)
  \/ (e.action = "GatewayStartOpRecoverAbort" /\ GatewayStartOpRecoverAbort)
  \/ (e.action = "GatewayStartOpRetryFail" /\ GatewayStartOpRetryFail)
  \/ (e.action = "GatewayStartOp" /\ GatewayStartOp)
  \/ (e.action = "DaemonHandleStart" /\ DaemonHandleStart)
  \/ (e.action = "DaemonDrainRejectStart" /\ DaemonDrainRejectStart)
  \/ (e.action = "DeliverAccepted" /\ DeliverAccepted)
  \/ (e.action = "DaemonCompleteOp" /\ DaemonCompleteOp)
  \/ (e.action = "DeliverTerminal"
        /\ "opSucceeded" \in DOMAIN e
        /\ e.opSucceeded \in BOOLEAN
        /\ DeliverTerminalWithOutcome(e.opSucceeded))
  \/ (e.action = "GatewayCancelTimeout" /\ GatewayCancelTimeout)
  \/ (e.action = "DeliverBgWaiting" /\ DeliverBgWaiting)
  \/ (e.action = "DeliverBgResumed" /\ DeliverBgResumed)
  \/ (e.action = "StartBackgroundCall" /\ StartBackgroundCall)
  \/ (e.action = "StartBackgroundProbe" /\ StartBackgroundProbe)
  \/ (e.action = "ObserveEndProbe" /\ ObserveEndProbe)
  \/ (e.action = "StartBackgroundProbePartial" /\ StartBackgroundProbePartial)
  \/ (e.action = "FillBackgroundProbeWave" /\ FillBackgroundProbeWave)
  \/ (e.action = "StartBatchCohortTrial" /\ StartBatchCohortTrial)
  \/ (e.action = "ObserveByokOverload" /\ ObserveByokOverload)
  \/ (e.action = "GateCooldownExpire" /\ GateCooldownExpire)
  \/ (e.action = "FinishBackgroundProbe"
        /\ "bgSucceeded" \in DOMAIN e
        /\ e.bgSucceeded \in BOOLEAN
        /\ "isChainCall" \in DOMAIN e
        /\ e.isChainCall \in BOOLEAN
        /\ FinishBackgroundProbeWithOutcome(e.bgSucceeded, e.isChainCall))
  \/ (e.action = "ChainKeepExpire" /\ ChainKeepExpire)
  \/ (e.action = "FgQuietExpire" /\ FgQuietExpire)
  \/ (e.action = "QueueLiveWaiter" /\ QueueLiveWaiter)
  \/ (e.action = "ReleaseLiveWaiter"
        /\ "liveSucceeded" \in DOMAIN e
        /\ e.liveSucceeded \in BOOLEAN
        /\ ReleaseLiveWaiterWithOutcome(e.liveSucceeded))
  \/ (e.action = "Quiescent" /\ Quiescent)

Logged(e) ==
  /\ ActionStep(e)
  /\ StateMatches(e)

(* Zero silent transitions: every step in Trace must match an explicit logged action. *)
Silent == FALSE

TraceNext ==
  \/ (i <= Len(Trace) /\ Logged(Trace[i]) /\ i' = i + 1)
  \/ (i <= Len(Trace) /\ Silent /\ UNCHANGED i)

(*
 * Violating TraceUnfinished (COUNTEREXAMPLE) means TLC found a valid model path
 * reproducing every logged step and observable state projection (AGREES).
 * Exhausting all states without violating TraceUnfinished (PASS) means the real
 * trace is forbidden by RunnerOperationLifecycle (DISAGREES).
 *)
TraceUnfinished == i <= Len(Trace)

=============================================================================
