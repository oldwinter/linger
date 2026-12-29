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
 * runcommunication.Client, and the httptest.NewServer TeamHub fixture.
 * Zero unconstrained \E variables on observable actions or outcomes.
 *)
StateMatches(e) ==
  /\ reviewMode' = e.reviewMode
  /\ gateLive' = e.gateLive
  /\ streamCancelled' = e.streamCancelled
  /\ grantState' = e.grantState
  /\ renewCount' = e.renewCount
  /\ slotDigest' = e.slotDigest
  /\ runToolDenied' = e.runToolDenied
  /\ runWriteUncertain' = e.runWriteUncertain
  /\ callCount' = e.callCount
  /\ callPhase' = e.callPhase
  /\ callAction' = e.callAction
  /\ httpWritePosts' = e.httpWritePosts
  /\ httpReceiptPosts' = e.httpReceiptPosts
  /\ reviewCount' = e.reviewCount
  /\ callWritePosts' = e.callWritePosts
  /\ callReceiptPosts' = e.callReceiptPosts
  /\ lastResult' = e.lastResult
  /\ lastResultAction' = e.lastResultAction
  /\ writeAfterDenied' = e.writeAfterDenied
  /\ reviewAfterDenied' = e.reviewAfterDenied
  /\ writeOrReviewAfterUncertain' = e.writeOrReviewAfterUncertain
  /\ writeWithBadGateOrGrant' = e.writeWithBadGateOrGrant
  /\ needsApprovalPoisoned' = e.needsApprovalPoisoned

ActionStep(e) ==
  \/ (e.action = "GateClose" /\ GateClose)
  \/ (e.action = "StreamCancel" /\ StreamCancel)
  \/ (e.action = "CliDeclineLatch" /\ CliDeclineLatch)
  \/ (e.action = "GrantExpire" /\ GrantExpire)
  \/ (e.action = "RenewFail" /\ RenewFail)
  \/ (e.action = "RenewSuccess" /\ RenewSuccess)
  \/ (e.action = "CompetingSlotCommit" /\ CompetingSlotCommit)
  \/ (e.action = "LateWriteCommit" /\ LateWriteCommit)
  \/ (e.action = "CallRejectedGateClosed"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallRejectedGateClosedWithAction(e.stepAction))
  \/ (e.action = "CallRejectedDeniedLatch"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallRejectedDeniedLatchWithAction(e.stepAction))
  \/ (e.action = "CallRejectedInvalidPayload"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallRejectedInvalidPayloadWithAction(e.stepAction))
  \/ (e.action = "CallBlockedWriteUncertain" /\ CallBlockedWriteUncertain)
  \/ (e.action = "CallStartReview"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallStartReviewWithAction(e.stepAction))
  \/ (e.action = "CallStandardGrantDenied"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallStandardGrantDeniedWithAction(e.stepAction))
  \/ (e.action = "CallStandardSendHttp"
        /\ "stepAction" \in DOMAIN e
        /\ e.stepAction \in Actions
        /\ CallStandardSendHttpWithAction(e.stepAction))
  \/ (e.action = "ReviewResolveDeny" /\ ReviewResolveDeny)
  \/ (e.action = "ReviewResolveNeedsApproval" /\ ReviewResolveNeedsApproval)
  \/ (e.action = "ReviewResolveUnavailable" /\ ReviewResolveUnavailable)
  \/ (e.action = "ReviewResolveAllowPostCheckReject" /\ ReviewResolveAllowPostCheckReject)
  \/ (e.action = "ReviewResolveAllowSendHttp" /\ ReviewResolveAllowSendHttp)
  \/ (e.action = "WriteHttpConfirmed" /\ WriteHttpConfirmed)
  \/ (e.action = "WriteHttpDenied" /\ WriteHttpDenied)
  \/ (e.action = "WriteHttpConflict" /\ WriteHttpConflict)
  \/ (e.action = "WriteHttpUncertainStartReceipt"
        /\ "committed" \in DOMAIN e
        /\ e.committed \in BOOLEAN
        /\ WriteHttpUncertainStartReceiptWithCommit(e.committed))
  \/ (e.action = "WriteHttpUncertainSkipReceipt"
        /\ "committed" \in DOMAIN e
        /\ e.committed \in BOOLEAN
        /\ WriteHttpUncertainSkipReceiptWithCommit(e.committed))
  \/ (e.action = "ReceiptHttpConfirmed" /\ ReceiptHttpConfirmed)
  \/ (e.action = "ReceiptHttpNotConfirmed" /\ ReceiptHttpNotConfirmed)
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
