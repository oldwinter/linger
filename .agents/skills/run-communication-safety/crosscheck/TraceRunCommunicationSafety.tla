------------------- MODULE TraceRunCommunicationSafety -------------------
EXTENDS RunCommunicationSafety, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

TraceInit ==
  /\ Init
  /\ reviewMode = Trace[1].reviewMode
  /\ i = 1

(*
 * Real-code observable state projection asserted on every logged step.
 * Every field comes directly from codexOperation, permission.Reviewer,
 * runcommunication.Client, and the httptest.Server TeamHub fixture.
 * Zero shadow witness booleans and zero unconstrained \E variables.
 *)
StateMatches(e) ==
  /\ reviewMode' = e.reviewMode
  /\ gateLive' = e.gateLive
  /\ streamCancelled' = e.streamCancelled
  /\ callCtxCancelled' = e.callCtxCancelled
  /\ grantState' = e.grantState
  /\ snapGrant' = e.snapGrant
  /\ renewCount' = e.renewCount
  /\ slotDigest' = e.slotDigest
  /\ inflightWriteDigest' = e.inflightWriteDigest
  /\ runToolDenied' = e.runToolDenied
  /\ runWriteUncertain' = e.runWriteUncertain
  /\ unrelatedDeclineSeen' = e.unrelatedDeclineSeen
  /\ callCount' = e.callCount
  /\ callPhase' = e.callPhase
  /\ callAction' = e.callAction
  /\ callDigest' = e.callDigest
  /\ httpWritePosts' = e.httpWritePosts
  /\ httpReceiptPosts' = e.httpReceiptPosts
  /\ reviewCount' = e.reviewCount
  /\ writesAtCallStart' = e.writesAtCallStart
  /\ receiptsAtCallStart' = e.receiptsAtCallStart
  /\ lastResult' = e.lastResult
  /\ lastResultAction' = e.lastResultAction
  /\ lastWriteDigest' = e.lastWriteDigest

ActionStep(e) ==
  \/ (e.action = "GateClose" /\ GateClose)
  \/ (e.action = "StreamCancel" /\ StreamCancel)
  \/ (e.action = "CliDeclineLatch" /\ CliDeclineLatch)
  \/ (e.action = "UnrelatedCliDecline" /\ UnrelatedCliDecline)
  \/ (e.action = "GrantExpire" /\ GrantExpire)
  \/ (e.action = "RenewFail" /\ RenewFail)
  \/ (e.action = "RenewSuccess" /\ RenewSuccess)
  \/ (e.action = "CompetingSlotCommit"
        /\ "digest" \in DOMAIN e
        /\ e.digest \in WriteDigests
        /\ CompetingSlotCommitWithDigest(e.digest))
  \/ (e.action = "LateWriteCommit" /\ LateWriteCommit)
  \/ (e.action = "CallRejectedGateClosed"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallRejectedGateClosedWithAction(e.stepAction))
  \/ (e.action = "CallAdmit"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ "digest" \in DOMAIN e
        /\ e.digest \in SlotDigests
        /\ CallAdmitWithParams(e.stepAction, e.digest))
  \/ (e.action = "ExecRejectDeniedLatch" /\ ExecRejectDeniedLatch)
  \/ (e.action = "ExecRejectInvalidPayload" /\ ExecRejectInvalidPayload)
  \/ (e.action = "ExecBlockUncertainWrite" /\ ExecBlockUncertainWrite)
  \/ (e.action = "ExecPreReviewPass" /\ ExecPreReviewPass)
  \/ (e.action = "ExecReviewCtxCancelled" /\ ExecReviewCtxCancelled)
  \/ (e.action = "ExecReviewCtxCheckPass" /\ ExecReviewCtxCheckPass)
  \/ (e.action = "ReviewerDispatch" /\ ReviewerDispatch)
  \/ (e.action = "ExecStandardToPostCheck" /\ ExecStandardToPostCheck)
  \/ (e.action = "ReviewResolveDeny" /\ ReviewResolveDeny)
  \/ (e.action = "ReviewResolveNeedsApproval" /\ ReviewResolveNeedsApproval)
  \/ (e.action = "ReviewResolveUnavailable" /\ ReviewResolveUnavailable)
  \/ (e.action = "ReviewResolveAllow" /\ ReviewResolveAllow)
  \/ (e.action = "PostCheckRejectGateOrDenied" /\ PostCheckRejectGateOrDenied)
  \/ (e.action = "PostCheckPass" /\ PostCheckPass)
  \/ (e.action = "ClientRejectGrantInvalid" /\ ClientRejectGrantInvalid)
  \/ (e.action = "ClientAcquireGrant" /\ ClientAcquireGrant)
  \/ (e.action = "ClientAbortCtxBeforeHttp" /\ ClientAbortCtxBeforeHttp)
  \/ (e.action = "ClientSendHttp" /\ ClientSendHttp)
  \/ (e.action = "WriteHttpConfirmed" /\ WriteHttpConfirmed)
  \/ (e.action = "WriteHttpDenied" /\ WriteHttpDenied)
  \/ (e.action = "WriteHttpConflict" /\ WriteHttpConflict)
  \/ (e.action = "WriteHttpUncertain"
        /\ "committed" \in DOMAIN e
        /\ e.committed \in BOOLEAN
        /\ WriteHttpUncertainWithCommit(e.committed))
  \/ (e.action = "ReceiptAcquireGrant" /\ ReceiptAcquireGrant)
  \/ (e.action = "ReceiptSkipInvalidCtxOrGrant" /\ ReceiptSkipInvalidCtxOrGrant)
  \/ (e.action = "ReceiptAbortCtxBeforeHttp" /\ ReceiptAbortCtxBeforeHttp)
  \/ (e.action = "ReceiptSendHttp" /\ ReceiptSendHttp)
  \/ (e.action = "ReceiptHttpConfirmed" /\ ReceiptHttpConfirmed)
  \/ (e.action = "ReceiptHttpMismatchOrEmpty" /\ ReceiptHttpMismatchOrEmpty)
  \/ (e.action = "ReceiptHttpTransportError" /\ ReceiptHttpTransportError)
  \/ (e.action = "StatusHttpConfirmed" /\ StatusHttpConfirmed)
  \/ (e.action = "StatusHttpDenied" /\ StatusHttpDenied)
  \/ (e.action = "StatusHttpNonConfirm"
        /\ "httpState" \in DOMAIN e
        /\ e.httpState \in {"unknown", "conflict"}
        /\ StatusHttpNonConfirmWithState(e.httpState))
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
 * trace is forbidden by RunCommunicationSafety (DISAGREES).
 *)
TraceUnfinished == i <= Len(Trace)

=============================================================================
