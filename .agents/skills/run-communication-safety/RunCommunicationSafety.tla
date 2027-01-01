----------------------- MODULE RunCommunicationSafety -----------------------
EXTENDS Integers

CONSTANTS MaxCalls, MaxRenews

Actions == {"write", "status"}
(* Model scopes to one write-action slot (e.g. "reply"); TeamHub allocates independent
   durable slots per action ("reply", "progress", "decision") in agentauth/run_communication.go:93-106 (returns at L94, L103, L105). *)
WriteDigests == {"d1", "d2"}
SlotDigests == {"none", "d1", "d2"}
ReviewModes == {"reviewed", "standard"}
GrantStates == {"valid", "expired", "revoked"}
SnapGrants == {"none", "valid", "stale_valid", "expired"}
CallPhases == {
  "idle", "admitted", "review_entering", "review_dispatching", "reviewing", "post_review",
  "client_entering", "client_dispatching",
  "write_inflight", "write_receipt_check", "receipt_dispatching", "receipt_inflight",
  "status_inflight"
}
Results == {
  "none", "confirmed", "denied", "gate_rejected",
  "needs_approval", "unknown", "conflict"
}

VARIABLES
  reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, snapGrant, renewCount,
  slotDigest, inflightWriteDigest,
  runToolDenied, runWriteUncertain, unrelatedDeclineSeen,
  callCount, callPhase, callAction, callDigest,
  httpWritePosts, httpReceiptPosts, reviewCount,
  writesAtCallStart, receiptsAtCallStart,
  lastResult, lastResultAction, lastWriteDigest

vars == <<
  reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, snapGrant, renewCount,
  slotDigest, inflightWriteDigest,
  runToolDenied, runWriteUncertain, unrelatedDeclineSeen,
  callCount, callPhase, callAction, callDigest,
  httpWritePosts, httpReceiptPosts, reviewCount,
  writesAtCallStart, receiptsAtCallStart,
  lastResult, lastResultAction, lastWriteDigest
>>

envVars == <<reviewMode, gateLive, streamCancelled, grantState, renewCount, slotDigest, inflightWriteDigest>>
latchVars == <<runToolDenied, runWriteUncertain, unrelatedDeclineSeen>>
counterVars == <<callCount, httpWritePosts, httpReceiptPosts, reviewCount, writesAtCallStart, receiptsAtCallStart>>
callVars == <<callCount, callPhase, callAction, callDigest, httpWritePosts, httpReceiptPosts,
              reviewCount, writesAtCallStart, receiptsAtCallStart,
              lastResult, lastResultAction, lastWriteDigest>>

Active == callCount < MaxCalls \/ callPhase /= "idle"

(* Logical pre-handoff admission gate in preHandoffRoundTripper.RoundTrip (client.go:95-119):
   checks req.Context().Err() (callCtxCancelled \/ streamCancelled), allowSend() ->
   op.canDispatchRunTool under op.mu (liveRunCallLocked including !op.transportDead() and
   !op.runToolDenied), and rechecks req.Context().Err() after allowSend() returns true before
   setting handedOff and invoking base.RoundTrip. Separate from callCtxCancelled so the brief
   interval between close(t.dead) (codex_transport.go:128) and deadHook running closeRunTools()
   (L132) is modeled honestly without collapsing ClientAcquireGrant and pre-handoff admission. *)
PreHandoffBlocked == callCtxCancelled \/ streamCancelled \/ ~gateLive \/ runToolDenied

(*
 * Grounded line-for-line in:
 * - apps/computer/local-daemon/internal/runcommunication/client.go
 * - apps/computer/local-daemon/internal/provider/native/codex_communication.go
 * - apps/computer/local-daemon/internal/provider/native/codex_events.go
 * - apps/computer/local-daemon/internal/provider/native/codex_operation.go
 * - apps/computer/local-daemon/internal/provider/native/codex_runtime.go
 * - apps/computer/local-daemon/internal/permission/reviewer.go
 * - apps/teamhub/internal/runcommunication/service.go
 * - apps/teamhub/internal/agentauth/run_communication.go (per-action slot keys)
 *
 * Explicit unlock-to-call phases modeled without flattening:
 * - review_entering: between executeRunTool entry check and reviewer.go:315 (W1a window)
 * - review_dispatching: between reviewer.go:315 (ctx.Err check) and reviewer.go:328
 *                       (Requester.Request, across reviewID/ObserveReview L318-326) (W1b window)
 * - client_entering: between beginRunToolCall unlocking op.mu and Client.once locking c.mu
 * - client_dispatching: between Client.once unlocking c.mu (with stack snapGrant distinct from
 *                       live grantState) and preHandoffRoundTripper.RoundTrip (which checks
 *                       req.Context().Err() and op.canDispatchRunTool under op.mu before
 *                       invoking base.RoundTrip; pre-handoff cancel returns Denied without
 *                       latching runWriteUncertain, while RenewFail/GrantExpire after c.mu
 *                       unlock leave snapGrant distinct from live grantState as W4)
 * - receipt_dispatching: between automatic receipt Client.once unlocking c.mu (with fresh
 *                        snapGrant) and preHandoffRoundTripper.RoundTrip (W4 receipt window)
 *)

Init ==
  /\ reviewMode \in ReviewModes
  /\ gateLive = TRUE /\ streamCancelled = FALSE /\ callCtxCancelled = FALSE
  /\ grantState = "valid" /\ snapGrant = "none" /\ renewCount = 0
  /\ slotDigest = "none" /\ inflightWriteDigest = "none"
  /\ runToolDenied = FALSE /\ runWriteUncertain = FALSE /\ unrelatedDeclineSeen = FALSE
  /\ callCount = 0 /\ callPhase = "idle" /\ callAction = "none" /\ callDigest = "none"
  /\ httpWritePosts = 0 /\ httpReceiptPosts = 0 /\ reviewCount = 0
  /\ writesAtCallStart = 0 /\ receiptsAtCallStart = 0
  /\ lastResult = "none" /\ lastResultAction = "none" /\ lastWriteDigest = "none"

(* Synchronous gate/fence closure under op.mu (admit turn/completed, turnFinished,
   recordTurnFailure, timeoutFailure, finish) cancels active derived callCtx entries
   strictly before publishing closure; async transport.dead (codex_transport.go:128)
   marks gateLive = FALSE before deadHook (L132) runs op.closeRunTools() to cancel
   active derived callCtx entries. *)
GateClose ==
  /\ Active
  /\ \/ /\ gateLive
        /\ gateLive' = FALSE
        /\ callCtxCancelled' = TRUE
     \/ /\ gateLive
        /\ gateLive' = FALSE
        /\ callCtxCancelled' = callCtxCancelled
     \/ /\ ~gateLive /\ ~callCtxCancelled
        /\ gateLive' = FALSE
        /\ callCtxCancelled' = TRUE
  /\ UNCHANGED <<reviewMode, streamCancelled, grantState, snapGrant, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* cancelStream cancels op.streamCtx and child derived callCtx entries *)
StreamCancel ==
  /\ Active /\ ~streamCancelled
  /\ streamCancelled' = TRUE /\ gateLive' = FALSE /\ callCtxCancelled' = TRUE
  /\ UNCHANGED <<reviewMode, grantState, snapGrant, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* declined TeamHub CLI message write: cancels active derived callCtx strictly before storing runToolDenied under op.mu *)
CliDeclineLatch ==
  /\ Active /\ ~runToolDenied
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, callVars>>

(* unrelated CLI decline never latches runToolDenied *)
UnrelatedCliDecline ==
  /\ Active /\ ~unrelatedDeclineSeen /\ ~runToolDenied
  /\ unrelatedDeclineSeen' = TRUE
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, runToolDenied, runWriteUncertain, callVars>>

(* wall clock passes ExpiresAt on live grant (and any same-generation stack snapshot),
   or independently expires a detached older-generation stack snapGrant ("stale_valid") *)
GrantExpire ==
  /\ Active
  /\ \/ /\ grantState = "valid"
        /\ grantState' = "expired"
        /\ snapGrant' = IF snapGrant = "valid" THEN "expired" ELSE snapGrant
     \/ /\ snapGrant = "stale_valid"
        /\ grantState' = grantState
        /\ snapGrant' = "expired"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* Client.Renew(invalid) clears live c.bearer/c.grant under c.mu without mutating stack snapGrant;
   an active same-generation snapGrant becomes detached ("stale_valid") *)
RenewFail ==
  /\ Active /\ grantState \in {"valid", "expired"}
  /\ grantState' = "revoked"
  /\ snapGrant' = IF snapGrant = "valid" THEN "stale_valid" ELSE snapGrant
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* Client.Renew(valid) installs a fresh live c.bearer/c.grant generation under c.mu
   (both half-TTL valid-to-valid renewal from operation_start.go:329-354 and recovery
   after expiry/revocation) without mutating an in-flight stack snapGrant *)
RenewSuccess ==
  /\ Active /\ grantState \in {"valid", "expired", "revoked"} /\ renewCount < MaxRenews
  /\ grantState' = "valid" /\ renewCount' = renewCount + 1
  /\ snapGrant' = IF snapGrant = "valid" THEN "stale_valid" ELSE snapGrant
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* competing writer wins slot with digest d *)
CompetingSlotCommitWithDigest(d) ==
  /\ Active /\ slotDigest = "none" /\ d \in WriteDigests
  /\ slotDigest' = d
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, snapGrant, renewCount,
                 inflightWriteDigest, latchVars, callVars>>

CompetingSlotCommit ==
  /\ Active /\ slotDigest = "none"
  /\ \E d \in WriteDigests : CompetingSlotCommitWithDigest(d)

(* previously dispatched uncertain write commits late on TeamHub *)
LateWriteCommit ==
  /\ Active /\ inflightWriteDigest /= "none" /\ slotDigest = "none"
  /\ slotDigest' = inflightWriteDigest
  /\ inflightWriteDigest' = "none"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, snapGrant, renewCount,
                 latchVars, callVars>>

(* !op.liveRunCall(call) returns Denied early without latching *)
CallRejectedGateClosedWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls /\ act \in Actions
  /\ (~gateLive \/ streamCancelled)
  /\ callCount' = callCount + 1
  /\ writesAtCallStart' = httpWritePosts /\ receiptsAtCallStart' = httpReceiptPosts
  /\ lastResult' = "gate_rejected" /\ lastResultAction' = act /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callPhase, callAction, callDigest,
                 httpWritePosts, httpReceiptPosts, reviewCount>>

CallRejectedGateClosed ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallRejectedGateClosedWithAction(act)

(* op.runToolMu.Lock() + liveRunCall(call) passes + emit(EventToolCall).
   d = "none" for status calls or invalid write payloads before digest computation; d \in {"d1","d2"} for valid writes. *)
CallAdmitWithParams(act, d) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls /\ act \in Actions
  /\ gateLive /\ ~streamCancelled
  /\ (act = "write" => d \in SlotDigests)
  /\ (act = "status" => d = "none")
  /\ callCount' = callCount + 1
  /\ callPhase' = "admitted" /\ callAction' = act /\ callDigest' = d
  /\ writesAtCallStart' = httpWritePosts /\ receiptsAtCallStart' = httpReceiptPosts
  /\ lastResult' = "none" /\ lastResultAction' = "none" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, httpWritePosts, httpReceiptPosts, reviewCount>>

CallAdmit ==
  /\ callPhase = "idle"
  /\ \/ \E d \in SlotDigests : CallAdmitWithParams("write", d)
     \/ CallAdmitWithParams("status", "none")

(* op.runToolDenied.Load() rejects immediately with 0 review and 0 HTTP *)
ExecRejectDeniedLatch ==
  /\ callPhase = "admitted"
  /\ runToolDenied
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* invalid payload (!ok) has unset digest ("none") and latches runToolDenied *)
ExecRejectInvalidPayload ==
  /\ callPhase = "admitted"
  /\ ~runToolDenied
  /\ callDigest = "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* runWriteUncertain blocks valid writes before review and HTTP *)
ExecBlockUncertainWrite ==
  /\ callPhase = "admitted"
  /\ ~runToolDenied
  /\ callAction = "write" /\ callDigest \in WriteDigests /\ runWriteUncertain
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* passes entry latch/uncertain checks and enters PermissionReviewer.Review *)
ExecPreReviewPass ==
  /\ callPhase = "admitted"
  /\ reviewMode = "reviewed"
  /\ ~runToolDenied
  /\ (callAction = "write" => (callDigest \in WriteDigests /\ ~runWriteUncertain))
  /\ callPhase' = "review_entering"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* reviewer.go:315: streamCtx cancelled before L315 -> Unavailable *)
ExecReviewCtxCancelled ==
  /\ callPhase = "review_entering"
  /\ streamCancelled
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* reviewer.go:315-326: ctx.Err() == nil passes; enters reviewID/ObserveReview before Requester.Request *)
ExecReviewCtxCheckPass ==
  /\ callPhase = "review_entering"
  /\ ~streamCancelled
  /\ callPhase' = "review_dispatching"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* reviewer.go:328: Requester.Request dispatches review (W1a: CliDeclineLatch in review_entering;
   W1b: StreamCancel in review_dispatching still invokes Request before select <-ctx.Done calls Forget) *)
ReviewerDispatch ==
  /\ callPhase = "review_dispatching"
  /\ callPhase' = "reviewing"
  /\ reviewCount' = reviewCount + 1
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callCount, callAction, callDigest,
                 httpWritePosts, httpReceiptPosts, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* standard mode (PermissionReviewer == nil) skips review to post-check *)
ExecStandardToPostCheck ==
  /\ callPhase = "admitted"
  /\ reviewMode = "standard"
  /\ ~runToolDenied
  /\ (callAction = "write" => (callDigest \in WriteDigests /\ ~runWriteUncertain))
  /\ callPhase' = "post_review"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* permission.Deny latches runToolDenied *)
ReviewResolveDeny ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* permission.NeedsApproval preserves retryability without latching *)
ReviewResolveNeedsApproval ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = runToolDenied
  /\ runWriteUncertain' = runWriteUncertain
  /\ lastResult' = "needs_approval" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, unrelatedDeclineSeen, counterVars>>

(* Unavailable / timeout / ctx.Done *)
ReviewResolveUnavailable ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* permission.Allow proceeds to beginRunToolCall post-review TOCTOU check *)
ReviewResolveAllow ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "post_review"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* beginRunToolCall rejects closed gate, closed run-tool fence, dead transport, cancelled ctx, or denied latch *)
PostCheckRejectGateOrDenied ==
  /\ callPhase = "post_review"
  /\ (~gateLive \/ streamCancelled \/ runToolDenied)
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* beginRunToolCall verifies live gate & !runToolDenied under op.mu, derives and registers callCtx,
   unlocks op.mu, and enters Client.ExecuteGuarded(callCtx, r, canDispatchRunTool) *)
PostCheckPass ==
  /\ callPhase = "post_review"
  /\ gateLive /\ ~streamCancelled
  /\ ~runToolDenied
  /\ callPhase' = "client_entering"
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* Client.once validates grant under c.mu and rejects cancelled callCtx or invalid/expired grant before HTTP *)
ClientRejectGrantInvalid ==
  /\ callPhase = "client_entering"
  /\ (callCtxCancelled \/ grantState /= "valid")
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, snapGrant, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* Client.once validates grant/expiry under c.mu, captures stack snapGrant = "valid", unlocks c.mu,
   and verifies callCtx.Err() == nil. Note: in the brief interval between close(t.dead) and
   deadHook running closeRunTools(), gateLive may already be FALSE while callCtxCancelled is
   still FALSE; preHandoffRoundTripper.RoundTrip rejects the send before base.RoundTrip. *)
ClientAcquireGrant ==
  /\ callPhase = "client_entering"
  /\ ~callCtxCancelled
  /\ grantState = "valid"
  /\ callPhase' = "client_dispatching"
  /\ snapGrant' = "valid"
  /\ UNCHANGED <<envVars, callCtxCancelled, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* preHandoffRoundTripper.RoundTrip rejects cancelled callCtx or !canDispatchRunTool (including
   transport.dead before deadHook runs) before setting handedOff / invoking base.RoundTrip ->
   Denied (latches runToolDenied, never latches runWriteUncertain even on Client.Timeout) *)
ClientAbortCtxBeforeHttp ==
  /\ callPhase = "client_dispatching"
  /\ PreHandoffBlocked
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* preHandoffRoundTripper.RoundTrip verifies req.Context().Err() == nil, op.canDispatchRunTool(call)
   under op.mu (including !op.transportDead()), and post-allowSend req.Context().Err() == nil,
   then marks handedOff and invokes base.RoundTrip (W4 snapGrant vs live grantState) *)
ClientSendHttp ==
  /\ callPhase = "client_dispatching"
  /\ ~PreHandoffBlocked
  /\ snapGrant /= "none"
  /\ IF callAction = "write"
       THEN
         /\ callPhase' = "write_inflight"
         /\ httpWritePosts' = httpWritePosts + 1
         /\ httpReceiptPosts' = httpReceiptPosts
       ELSE
         /\ callPhase' = "status_inflight"
         /\ httpWritePosts' = httpWritePosts
         /\ httpReceiptPosts' = httpReceiptPosts + 1
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callCount, callAction, callDigest,
                 reviewCount, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* write POST commits callDigest (or matches idempotently) -> 200 confirmed *)
WriteHttpConfirmed ==
  /\ callPhase = "write_inflight"
  /\ slotDigest \in {"none", callDigest}
  /\ slotDigest' = callDigest
  /\ inflightWriteDigest' = IF inflightWriteDigest = callDigest THEN "none" ELSE inflightWriteDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, renewCount,
                 latchVars, counterVars>>

(* write POST gets 400/401/403/404/405 -> Denied *)
WriteHttpDenied ==
  /\ callPhase = "write_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* competing digest in slot -> 409 Conflict *)
WriteHttpConflict ==
  /\ callPhase = "write_inflight"
  /\ slotDigest /= "none" /\ slotDigest /= callDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "conflict" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* post-handoff write POST returns Unknown (5xx/307/timeout/truncated/inflight ctx abort);
   drops write stack snapGrant and transitions to automatic receipt check *)
WriteHttpUncertainWithCommit(committed) ==
  /\ callPhase = "write_inflight" /\ committed \in BOOLEAN
  /\ (committed => slotDigest \in {"none", callDigest})
  /\ slotDigest' = IF committed THEN callDigest ELSE slotDigest
  /\ inflightWriteDigest' =
       IF ~committed /\ slotDigest = "none" THEN callDigest
       ELSE IF committed THEN "none"
       ELSE inflightWriteDigest
  /\ callPhase' = "write_receipt_check"
  /\ snapGrant' = "none"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, callCtxCancelled, grantState, renewCount,
                 latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

WriteHttpUncertain ==
  /\ callPhase = "write_inflight"
  /\ \E committed \in BOOLEAN : WriteHttpUncertainWithCommit(committed)

(* automatic receipt lookup validates live grant under c.mu, captures fresh snapGrant = "valid",
   and verifies callCtx.Err() == nil (if transport.dead closes between ExecuteGuarded's allowSend
   check and Client.once L155, preHandoffRoundTripper rejects before base.RoundTrip) *)
ReceiptAcquireGrant ==
  /\ callPhase = "write_receipt_check"
  /\ ~callCtxCancelled /\ grantState = "valid"
  /\ callPhase' = "receipt_dispatching"
  /\ snapGrant' = "valid"
  /\ UNCHANGED <<envVars, callCtxCancelled, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* cancelled callCtx, closed gate/transport, or invalid grant skips receipt query -> Unknown *)
ReceiptSkipInvalidCtxOrGrant ==
  /\ callPhase = "write_receipt_check"
  /\ (PreHandoffBlocked \/ grantState /= "valid")
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* automatic receipt preHandoffRoundTripper rejects cancelled callCtx or !canDispatchRunTool ->
   once returns Denied, ExecuteGuarded keeps Unknown for the earlier uncertain write *)
ReceiptAbortCtxBeforeHttp ==
  /\ callPhase = "receipt_dispatching"
  /\ PreHandoffBlocked
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* automatic receipt preHandoffRoundTripper verifies callCtx and canDispatchRunTool under op.mu,
   then marks handedOff and invokes base.RoundTrip *)
ReceiptSendHttp ==
  /\ callPhase = "receipt_dispatching"
  /\ ~PreHandoffBlocked
  /\ snapGrant /= "none"
  /\ callPhase' = "receipt_inflight"
  /\ httpReceiptPosts' = httpReceiptPosts + 1
  /\ UNCHANGED <<envVars, callCtxCancelled, snapGrant, latchVars, callCount, callAction, callDigest,
                 httpWritePosts, reviewCount, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* 200 confirmed only when winning slot == callDigest *)
ReceiptHttpConfirmed ==
  /\ callPhase = "receipt_inflight"
  /\ slotDigest = callDigest /\ callDigest /= "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, latchVars, counterVars>>

(* 200 unknown when slot empty or competing digest /= callDigest *)
ReceiptHttpMismatchOrEmpty ==
  /\ callPhase = "receipt_inflight"
  /\ slotDigest /= callDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* non-200 receipt HTTP failure (5xx/4xx/transport err) regardless of slot -> Unknown *)
ReceiptHttpTransportError ==
  /\ callPhase = "receipt_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, callCtxCancelled, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* explicit status call confirms committed receipt *)
StatusHttpConfirmed ==
  /\ callPhase = "status_inflight" /\ slotDigest /= "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, latchVars, counterVars>>

(* explicit status call gets 4xx Denied -> latches runToolDenied *)
StatusHttpDenied ==
  /\ callPhase = "status_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ runToolDenied' = TRUE /\ callCtxCancelled' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* explicit status Unknown/Conflict never sets runWriteUncertain *)
StatusHttpNonConfirmWithState(st) ==
  /\ callPhase = "status_inflight" /\ st \in {"unknown", "conflict"}
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ snapGrant' = "none"
  /\ lastResult' = st /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, callCtxCancelled, latchVars, counterVars>>

StatusHttpNonConfirm ==
  /\ callPhase = "status_inflight"
  /\ \E st \in {"unknown", "conflict"} : StatusHttpNonConfirmWithState(st)

(* Settled idle state: no call is stuck in admitted, review, client, or HTTP inflight phases *)
Quiescent ==
  /\ callPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ GateClose \/ StreamCancel \/ CliDeclineLatch \/ UnrelatedCliDecline
  \/ GrantExpire \/ RenewFail \/ RenewSuccess
  \/ CompetingSlotCommit \/ LateWriteCommit
  \/ CallRejectedGateClosed \/ CallAdmit
  \/ ExecRejectDeniedLatch \/ ExecRejectInvalidPayload \/ ExecBlockUncertainWrite
  \/ ExecPreReviewPass \/ ExecReviewCtxCancelled \/ ExecReviewCtxCheckPass \/ ReviewerDispatch \/ ExecStandardToPostCheck
  \/ ReviewResolveDeny \/ ReviewResolveNeedsApproval \/ ReviewResolveUnavailable \/ ReviewResolveAllow
  \/ PostCheckRejectGateOrDenied \/ PostCheckPass
  \/ ClientRejectGrantInvalid \/ ClientAcquireGrant \/ ClientAbortCtxBeforeHttp \/ ClientSendHttp
  \/ WriteHttpConfirmed \/ WriteHttpDenied \/ WriteHttpConflict \/ WriteHttpUncertain
  \/ ReceiptAcquireGrant \/ ReceiptSkipInvalidCtxOrGrant \/ ReceiptAbortCtxBeforeHttp \/ ReceiptSendHttp
  \/ ReceiptHttpConfirmed \/ ReceiptHttpMismatchOrEmpty \/ ReceiptHttpTransportError
  \/ StatusHttpConfirmed \/ StatusHttpDenied \/ StatusHttpNonConfirm
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* 1. Once runToolDenied is latched, no call passes entry into review/post_review, no call
      passes beginRunToolCall into Client.ExecuteGuarded, no call passes Client.once grant
      acquisition, and zero write, explicit status, or automatic receipt HTTP POSTs cross
      preHandoffRoundTripper into transport (W3 closed; pre-review W1a and post-handoff
      flight documented in SKILL.md) *)
ZeroWriteAfterDeniedLatch ==
  [][(((callPhase = "admitted" /\ callPhase' \in {"review_entering", "post_review"})
        \/ (callPhase = "post_review" /\ callPhase' = "client_entering")
        \/ (callPhase = "client_entering" /\ callPhase' = "client_dispatching")
        \/ (callPhase = "client_dispatching" /\ callPhase' = "status_inflight")
        \/ (callPhase = "write_receipt_check" /\ callPhase' = "receipt_dispatching")
        \/ (callPhase = "receipt_dispatching" /\ callPhase' = "receipt_inflight"))
          => ~runToolDenied)
     /\ ((httpWritePosts' > httpWritePosts)
          => (callPhase = "client_dispatching" /\ ~runToolDenied))]_vars

(* 2. Once runWriteUncertain is latched, zero write reviews or write HTTP POSTs run;
      pre-handoff cancellation in client_dispatching settles as denied without latching
      runWriteUncertain; any write settling as unknown or conflict latches runWriteUncertain *)
ReceiptOnlyAfterUncertainWrite ==
  [][(((httpWritePosts' > httpWritePosts)
        \/ (callPhase' \in {"review_entering", "review_dispatching", "reviewing"} /\ callAction' = "write"))
          => ~runWriteUncertain)
     /\ ((callPhase = "client_dispatching" /\ callPhase' = "idle")
          => (lastResult' = "denied" /\ runWriteUncertain' = runWriteUncertain))
     /\ ((lastResultAction' = "write" /\ lastResult' \in {"unknown", "conflict"}
          /\ callPhase /= "idle" /\ callPhase' = "idle")
          => runWriteUncertain')]_vars

(* 3. At most 1 write POST and at most 1 receipt POST per write execution;
      confirmed write requires exact canonical digest match on this write-action slot (d1 vs d2) *)
NoWriteBodyReplayAndDigestExactReceipt ==
  /\ (callAction = "write" => (httpWritePosts - writesAtCallStart <= 1 /\ httpReceiptPosts - receiptsAtCallStart <= 1))
  /\ ((lastResultAction = "write" /\ callPhase = "idle") => (httpWritePosts - writesAtCallStart <= 1 /\ httpReceiptPosts - receiptsAtCallStart <= 1))
  /\ ((lastResultAction = "write" /\ lastResult = "confirmed") => (lastWriteDigest \in WriteDigests /\ slotDigest = lastWriteDigest))
  /\ ((lastResultAction = "status" /\ lastResult = "confirmed") => slotDigest /= "none")

(* 4. Passing beginRunToolCall requires live turn gate, active streamCtx, and uncancelled callCtx;
      passing Client.once grant acquisition (write, status, or automatic receipt) requires
      uncancelled callCtx, active streamCtx, and valid live grantState (capturing stack
      snapGrant = "valid" -- honestly allowing the brief transport.dead-before-deadHook window
      where gateLive = FALSE while callCtxCancelled = FALSE); crossing preHandoffRoundTripper
      into write_inflight, status_inflight, or receipt_inflight enforces the locked
      canDispatchRunTool + ctx.Err() admission point: live turn gate, active streamCtx,
      uncancelled callCtx, and non-empty snapGrant (W2 closed at pre-handoff admission;
      W4 snapGrant vs live grantState and post-handoff flight documented in SKILL.md) *)
NoWriteWhenGateClosedOrGrantInvalid ==
  [][((callPhase = "post_review" /\ callPhase' = "client_entering")
        => (gateLive /\ ~streamCancelled /\ ~callCtxCancelled))
     /\ ((callPhase = "client_entering" /\ callPhase' = "client_dispatching")
        => (~callCtxCancelled /\ ~streamCancelled /\ grantState = "valid" /\ snapGrant' = "valid"))
     /\ (((httpWritePosts' > httpWritePosts) \/ (callPhase = "client_dispatching" /\ callPhase' = "status_inflight"))
        => (callPhase = "client_dispatching" /\ gateLive /\ ~streamCancelled /\ ~callCtxCancelled /\ snapGrant /= "none"))
     /\ ((callPhase = "write_receipt_check" /\ callPhase' = "receipt_dispatching")
        => (~callCtxCancelled /\ ~streamCancelled /\ grantState = "valid" /\ snapGrant' = "valid"))
     /\ ((callPhase = "receipt_dispatching" /\ callPhase' = "receipt_inflight")
        => (gateLive /\ ~streamCancelled /\ ~callCtxCancelled /\ snapGrant /= "none"))]_vars

(* 5. NeedsApproval never mutates denied/uncertain latches, while hard denied settlement latches runToolDenied *)
NeedsApprovalPreservesRetryability ==
  [][((callPhase = "reviewing" /\ callPhase' = "idle" /\ lastResult' = "needs_approval")
        => (runToolDenied' = runToolDenied /\ runWriteUncertain' = runWriteUncertain))
     /\ ((callPhase /= "idle" /\ callPhase' = "idle" /\ lastResult' = "denied")
        => runToolDenied')]_vars

=============================================================================
