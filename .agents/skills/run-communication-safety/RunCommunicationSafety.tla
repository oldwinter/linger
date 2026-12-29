----------------------- MODULE RunCommunicationSafety -----------------------
EXTENDS Integers

CONSTANTS MaxCalls, MaxRenews

Actions == {"write", "status"}
(* Model scopes to one write-action slot (e.g. "reply"); TeamHub allocates independent
   durable slots per action ("reply", "progress", "decision") in agentauth/run_communication.go:91-106. *)
WriteDigests == {"d1", "d2"}
SlotDigests == {"none", "d1", "d2"}
ReviewModes == {"reviewed", "standard"}
GrantStates == {"valid", "expired", "revoked"}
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
  reviewMode, gateLive, streamCancelled, grantState, renewCount,
  slotDigest, inflightWriteDigest,
  runToolDenied, runWriteUncertain, unrelatedDeclineSeen,
  callCount, callPhase, callAction, callDigest,
  httpWritePosts, httpReceiptPosts, reviewCount,
  writesAtCallStart, receiptsAtCallStart,
  lastResult, lastResultAction, lastWriteDigest

vars == <<
  reviewMode, gateLive, streamCancelled, grantState, renewCount,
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

(* Derived per-call context created under op.mu in beginRunToolCall (codex_communication.go:145-168)
   is cancelled immediately on StreamCancel (parent op.streamCtx), GateClose (admit L169-170 /
   turnFinished L306-308), or CliDeclineLatch (latchRunToolDenied L135-140, codex_events.go:384). *)
CallCtxCancelled == streamCancelled \/ ~gateLive \/ runToolDenied

(*
 * Grounded line-for-line in:
 * - apps/computer/local-daemon/internal/runcommunication/client.go (L56-152)
 * - apps/computer/local-daemon/internal/provider/native/codex_communication.go (L14-272)
 * - apps/computer/local-daemon/internal/provider/native/codex_events.go (L146-174, L300-343, L376-385)
 * - apps/computer/local-daemon/internal/provider/native/codex_operation.go (L86-88, L128-129, L188-191, L248)
 * - apps/computer/local-daemon/internal/provider/native/codex_runtime.go (L103, L322)
 * - apps/computer/local-daemon/internal/permission/reviewer.go (L136-375)
 * - apps/teamhub/internal/runcommunication/service.go (L80-165)
 * - apps/teamhub/internal/agentauth/run_communication.go (L91-104: per-action slot keys)
 *
 * Explicit unlock-to-call phases modeled without flattening:
 * - review_entering: between codex_communication.go:224-235 and reviewer.go:315 (W1a window)
 * - review_dispatching: between reviewer.go:315 (ctx.Err check) and reviewer.go:328
 *                       (Requester.Request, across reviewID/ObserveReview L318-326) (W1b window)
 * - client_entering: between codex_communication.go:249 (beginRunToolCall unlocks op.mu L161
 *                    after registering derived callCtx) and client.go:112-115 (c.mu grant/ctx check;
 *                    W2/W3 closed because GateClose and CliDeclineLatch cancel callCtx under op.mu)
 * - client_dispatching: between client.go:114-115 (c.mu unlocked after grant snapshot)
 *                       and client.go:132 (c.http.Do; W2/W3 closed by callCtx, W4 token window remains)
 * - receipt_dispatching: between automatic receipt's client.go:114-115 (c.mu unlocked)
 *                        and client.go:132 (c.http.Do; W2/W3 closed by callCtx, W4 receipt window remains)
 *)

Init ==
  /\ reviewMode \in ReviewModes
  /\ gateLive = TRUE /\ streamCancelled = FALSE
  /\ grantState = "valid" /\ renewCount = 0
  /\ slotDigest = "none" /\ inflightWriteDigest = "none"
  /\ runToolDenied = FALSE /\ runWriteUncertain = FALSE /\ unrelatedDeclineSeen = FALSE
  /\ callCount = 0 /\ callPhase = "idle" /\ callAction = "none" /\ callDigest = "none"
  /\ httpWritePosts = 0 /\ httpReceiptPosts = 0 /\ reviewCount = 0
  /\ writesAtCallStart = 0 /\ receiptsAtCallStart = 0
  /\ lastResult = "none" /\ lastResultAction = "none" /\ lastWriteDigest = "none"

(* codex_events.go:165-172,300-308: turn/completed closes turn gate, clears steerable,
   and cancels active derived callCtx entries under op.mu *)
GateClose ==
  /\ Active /\ gateLive
  /\ gateLive' = FALSE
  /\ UNCHANGED <<reviewMode, streamCancelled, grantState, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* codex_operation.go:189,248 & codex_runtime.go:103: cancelStream cancels op.streamCtx *)
StreamCancel ==
  /\ Active /\ ~streamCancelled
  /\ streamCancelled' = TRUE /\ gateLive' = FALSE
  /\ UNCHANGED <<reviewMode, grantState, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* codex_events.go:382-385 & codex_communication.go:135-140: declined TeamHub CLI message write
   latches op.runToolDenied and cancels active derived callCtx entries under op.mu *)
CliDeclineLatch ==
  /\ Active /\ ~runToolDenied
  /\ runToolDenied' = TRUE
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, callVars>>

(* codex_events.go:382-385 & codex_communication_test.go:180-190: unrelated CLI decline never latches *)
UnrelatedCliDecline ==
  /\ Active /\ ~unrelatedDeclineSeen /\ ~runToolDenied
  /\ unrelatedDeclineSeen' = TRUE
  /\ UNCHANGED <<envVars, runToolDenied, runWriteUncertain, callVars>>

(* client.go:115: wall clock passes c.expires *)
GrantExpire ==
  /\ Active /\ grantState = "valid"
  /\ grantState' = "expired"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* client.go:74-82: Client.Renew(invalid) clears bearer and grant under c.mu *)
RenewFail ==
  /\ Active /\ grantState \in {"valid", "expired"}
  /\ grantState' = "revoked"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, renewCount,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* client.go:74-85 & cli_run_context.go:244-267: Client.Renew(valid) installs fresh bearer/grant *)
RenewSuccess ==
  /\ Active /\ grantState \in {"expired", "revoked"} /\ renewCount < MaxRenews
  /\ grantState' = "valid" /\ renewCount' = renewCount + 1
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled,
                 slotDigest, inflightWriteDigest, latchVars, callVars>>

(* client.go:95-96 & teamhub/service.go:140-165: competing writer wins slot with digest d *)
CompetingSlotCommitWithDigest(d) ==
  /\ Active /\ slotDigest = "none" /\ d \in WriteDigests
  /\ slotDigest' = d
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 inflightWriteDigest, latchVars, callVars>>

CompetingSlotCommit ==
  /\ Active /\ slotDigest = "none"
  /\ \E d \in WriteDigests : CompetingSlotCommitWithDigest(d)

(* client_test.go:131-172: previously dispatched uncertain write commits late on TeamHub *)
LateWriteCommit ==
  /\ Active /\ inflightWriteDigest /= "none" /\ slotDigest = "none"
  /\ slotDigest' = inflightWriteDigest
  /\ inflightWriteDigest' = "none"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, callVars>>

(* codex_communication.go:185-187: !op.liveRunCall(call) returns Denied early without latching *)
CallRejectedGateClosedWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls /\ act \in Actions
  /\ (~gateLive \/ streamCancelled)
  /\ callCount' = callCount + 1
  /\ writesAtCallStart' = httpWritePosts /\ receiptsAtCallStart' = httpReceiptPosts
  /\ lastResult' = "gate_rejected" /\ lastResultAction' = act /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, latchVars, callPhase, callAction, callDigest,
                 httpWritePosts, httpReceiptPosts, reviewCount>>

CallRejectedGateClosed ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallRejectedGateClosedWithAction(act)

(* codex_communication.go:183-195: op.runToolMu.Lock() + liveRunCall(call) passes + emit(EventToolCall).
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
  /\ UNCHANGED <<envVars, latchVars, httpWritePosts, httpReceiptPosts, reviewCount>>

CallAdmit ==
  /\ callPhase = "idle"
  /\ \/ \E d \in SlotDigests : CallAdmitWithParams("write", d)
     \/ CallAdmitWithParams("status", "none")

(* codex_communication.go:224,206: op.runToolDenied.Load() rejects immediately with 0 review and 0 HTTP *)
ExecRejectDeniedLatch ==
  /\ callPhase = "admitted"
  /\ runToolDenied
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:223-226,206: invalid payload (!ok) has unset digest ("none") and latches runToolDenied *)
ExecRejectInvalidPayload ==
  /\ callPhase = "admitted"
  /\ ~runToolDenied
  /\ callDigest = "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:228-230,209-212: runWriteUncertain blocks valid writes before review and HTTP *)
ExecBlockUncertainWrite ==
  /\ callPhase = "admitted"
  /\ ~runToolDenied
  /\ callAction = "write" /\ callDigest \in WriteDigests /\ runWriteUncertain
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:224-235: passes entry latch/uncertain checks and enters PermissionReviewer.Review *)
ExecPreReviewPass ==
  /\ callPhase = "admitted"
  /\ reviewMode = "reviewed"
  /\ ~runToolDenied
  /\ (callAction = "write" => (callDigest \in WriteDigests /\ ~runWriteUncertain))
  /\ callPhase' = "review_entering"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* reviewer.go:315 & codex_communication.go:245-246: streamCtx cancelled before L315 -> Unavailable *)
ExecReviewCtxCancelled ==
  /\ callPhase = "review_entering"
  /\ streamCancelled
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* reviewer.go:315-326: ctx.Err() == nil passes; enters reviewID/ObserveReview before Requester.Request *)
ExecReviewCtxCheckPass ==
  /\ callPhase = "review_entering"
  /\ ~streamCancelled
  /\ callPhase' = "review_dispatching"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* reviewer.go:328: Requester.Request dispatches review (W1a: CliDeclineLatch in review_entering;
   W1b: StreamCancel in review_dispatching still invokes Request before select <-ctx.Done calls Forget) *)
ReviewerDispatch ==
  /\ callPhase = "review_dispatching"
  /\ callPhase' = "reviewing"
  /\ reviewCount' = reviewCount + 1
  /\ UNCHANGED <<envVars, latchVars, callCount, callAction, callDigest,
                 httpWritePosts, httpReceiptPosts, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* codex_communication.go:231,249: standard mode (PermissionReviewer == nil) skips review to post-check *)
ExecStandardToPostCheck ==
  /\ callPhase = "admitted"
  /\ reviewMode = "standard"
  /\ ~runToolDenied
  /\ (callAction = "write" => (callDigest \in WriteDigests /\ ~runWriteUncertain))
  /\ callPhase' = "post_review"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* codex_communication.go:241-242,206: permission.Deny latches runToolDenied *)
ReviewResolveDeny ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:243-244,203-204: permission.NeedsApproval preserves retryability without latching *)
ReviewResolveNeedsApproval ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = runToolDenied
  /\ runWriteUncertain' = runWriteUncertain
  /\ lastResult' = "needs_approval" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:245-246,209-212 & reviewer.go:370-374: Unavailable / timeout / ctx.Done *)
ReviewResolveUnavailable ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:240: permission.Allow proceeds to L249 beginRunToolCall post-review TOCTOU check *)
ReviewResolveAllow ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "post_review"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* codex_communication.go:145-153,249-252,206: beginRunToolCall rejects closed gate, cancelled ctx, or denied latch *)
PostCheckRejectGateOrDenied ==
  /\ callPhase = "post_review"
  /\ (~gateLive \/ streamCancelled \/ runToolDenied)
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* codex_communication.go:145-168,249-254: beginRunToolCall verifies live gate & !runToolDenied under op.mu,
   derives and registers callCtx before unlocking op.mu (L161), and enters Client.Execute(callCtx, r) *)
PostCheckPass ==
  /\ callPhase = "post_review"
  /\ gateLive /\ ~streamCancelled
  /\ ~runToolDenied
  /\ callPhase' = "client_entering"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* client.go:112-116: Client.once rejects cancelled derived callCtx (StreamCancel, GateClose, or
   CliDeclineLatch) or invalid/expired grant before HTTP *)
ClientRejectGrantInvalid ==
  /\ callPhase = "client_entering"
  /\ (CallCtxCancelled \/ grantState /= "valid")
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* client.go:112-115: Client.once snapshots valid bearer/grant under c.mu, unlocks c.mu, checks callCtx.Err() == nil.
   W2/W3 closed: GateClose and CliDeclineLatch cancel callCtx under op.mu, so neither can pass L115. *)
ClientAcquireGrant ==
  /\ callPhase = "client_entering"
  /\ ~CallCtxCancelled
  /\ grantState = "valid"
  /\ callPhase' = "client_dispatching"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* client.go:123,132-135,99: derived callCtx cancelled after L115 (StreamCancel, GateClose, or CliDeclineLatch)
   aborts http.Do before wire write -> Unknown *)
ClientAbortCtxBeforeHttp ==
  /\ callPhase = "client_dispatching"
  /\ CallCtxCancelled
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ lastWriteDigest' = IF callAction = "write" THEN callDigest ELSE "none"
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:132: c.http.Do dispatches 1 HTTP POST with snapshotted token/grant (W2/W3 closed by callCtx;
   W4 token-snapshot window and post-socket flight documented in SKILL.md) *)
ClientSendHttp ==
  /\ callPhase = "client_dispatching"
  /\ ~CallCtxCancelled
  /\ IF callAction = "write"
       THEN
         /\ callPhase' = "write_inflight"
         /\ httpWritePosts' = httpWritePosts + 1
         /\ httpReceiptPosts' = httpReceiptPosts
       ELSE
         /\ callPhase' = "status_inflight"
         /\ httpWritePosts' = httpWritePosts
         /\ httpReceiptPosts' = httpReceiptPosts + 1
  /\ UNCHANGED <<envVars, latchVars, callCount, callAction, callDigest,
                 reviewCount, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* client.go:92,142-148: write POST commits callDigest (or matches idempotently) -> 200 confirmed *)
WriteHttpConfirmed ==
  /\ callPhase = "write_inflight"
  /\ slotDigest \in {"none", callDigest}
  /\ slotDigest' = callDigest
  /\ inflightWriteDigest' = IF inflightWriteDigest = callDigest THEN "none" ELSE inflightWriteDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, counterVars>>

(* client.go:138-139 & codex_communication.go:206: write POST gets 400/401/403/404/405 -> Denied *)
WriteHttpDenied ==
  /\ callPhase = "write_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* client.go:140-141 & codex_communication.go:209-212: competing digest in slot -> 409 Conflict *)
WriteHttpConflict ==
  /\ callPhase = "write_inflight"
  /\ slotDigest /= "none" /\ slotDigest /= callDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "conflict" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:92,133-151: write POST returns Unknown (5xx/307/timeout/truncated/ctx abort); transitions to receipt check *)
WriteHttpUncertainWithCommit(committed) ==
  /\ callPhase = "write_inflight" /\ committed \in BOOLEAN
  /\ (committed => slotDigest \in {"none", callDigest})
  /\ slotDigest' = IF committed THEN callDigest ELSE slotDigest
  /\ inflightWriteDigest' =
       IF ~committed /\ slotDigest = "none" THEN callDigest
       ELSE IF committed THEN "none"
       ELSE inflightWriteDigest
  /\ callPhase' = "write_receipt_check"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

WriteHttpUncertain ==
  /\ callPhase = "write_inflight"
  /\ \E committed \in BOOLEAN : WriteHttpUncertainWithCommit(committed)

(* client.go:99,112-115: automatic receipt lookup checks callCtx.Err() == nil and snapshots valid grant under c.mu *)
ReceiptAcquireGrant ==
  /\ callPhase = "write_receipt_check"
  /\ ~CallCtxCancelled /\ grantState = "valid"
  /\ callPhase' = "receipt_dispatching"
  /\ UNCHANGED <<envVars, latchVars, callAction, callDigest, counterVars,
                 lastResult, lastResultAction, lastWriteDigest>>

(* client.go:99,115 & codex_communication.go:211: cancelled callCtx or invalid grant skips receipt query -> Unknown *)
ReceiptSkipInvalidCtxOrGrant ==
  /\ callPhase = "write_receipt_check"
  /\ (CallCtxCancelled \/ grantState /= "valid")
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:99,123,132-135: derived callCtx cancelled after receipt L115 aborts http.Do before wire write -> Unknown *)
ReceiptAbortCtxBeforeHttp ==
  /\ callPhase = "receipt_dispatching"
  /\ CallCtxCancelled
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:99,132: uncertain write dispatches at most 1 SHA-256 digest-bound receipt POST (W2/W3 closed by callCtx;
   W4 receipt window documented in SKILL.md) *)
ReceiptSendHttp ==
  /\ callPhase = "receipt_dispatching"
  /\ ~CallCtxCancelled
  /\ callPhase' = "receipt_inflight"
  /\ httpReceiptPosts' = httpReceiptPosts + 1
  /\ UNCHANGED <<envVars, latchVars, callCount, callAction, callDigest,
                 httpWritePosts, reviewCount, writesAtCallStart, receiptsAtCallStart,
                 lastResult, lastResultAction, lastWriteDigest>>

(* client.go:99-100 & teamhub/service.go:108-123: 200 confirmed only when winning slot == callDigest *)
ReceiptHttpConfirmed ==
  /\ callPhase = "receipt_inflight"
  /\ slotDigest = callDigest /\ callDigest /= "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, latchVars, counterVars>>

(* client.go:99-102 & teamhub/service.go:108-123: 200 unknown when slot empty or competing digest /= callDigest *)
ReceiptHttpMismatchOrEmpty ==
  /\ callPhase = "receipt_inflight"
  /\ slotDigest /= callDigest
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:99-102,133-151: non-200 receipt HTTP failure (5xx/4xx/transport err) regardless of slot -> Unknown *)
ReceiptHttpTransportError ==
  /\ callPhase = "receipt_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write" /\ lastWriteDigest' = callDigest
  /\ UNCHANGED <<envVars, runToolDenied, unrelatedDeclineSeen, counterVars>>

(* client.go:104-106,142-148 & teamhub/service.go:107-135: explicit status call confirms committed receipt *)
StatusHttpConfirmed ==
  /\ callPhase = "status_inflight" /\ slotDigest /= "none"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, latchVars, counterVars>>

(* client.go:138-139 & codex_communication.go:206: explicit status call gets 4xx Denied -> latches runToolDenied *)
StatusHttpDenied ==
  /\ callPhase = "status_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, runWriteUncertain, unrelatedDeclineSeen, counterVars>>

(* client.go:133-151 & codex_communication.go:209-212: explicit status Unknown/Conflict never sets runWriteUncertain *)
StatusHttpNonConfirmWithState(st) ==
  /\ callPhase = "status_inflight" /\ st \in {"unknown", "conflict"}
  /\ callPhase' = "idle" /\ callAction' = "none" /\ callDigest' = "none"
  /\ lastResult' = st /\ lastResultAction' = "status" /\ lastWriteDigest' = "none"
  /\ UNCHANGED <<envVars, latchVars, counterVars>>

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

(* 1. Once runToolDenied is latched, no call passes L224 into review/post_review, no call
      passes L249 beginRunToolCall into Client.Execute, no call passes Client.once's ctx/grant
      check, and zero write HTTP POSTs or automatic receipt POSTs dispatch (W3 closed via
      derived callCtx cancellation; pre-review W1a remains documented in SKILL.md) *)
ZeroWriteAfterDeniedLatch ==
  [][(((callPhase = "admitted" /\ callPhase' \in {"review_entering", "post_review"})
        \/ (callPhase = "post_review" /\ callPhase' = "client_entering")
        \/ (callPhase = "client_entering" /\ callPhase' = "client_dispatching")
        \/ (callPhase = "write_receipt_check" /\ callPhase' = "receipt_dispatching")
        \/ (callPhase = "receipt_dispatching" /\ callPhase' = "receipt_inflight"))
          => ~runToolDenied)
     /\ ((httpWritePosts' > httpWritePosts)
          => (callPhase = "client_dispatching" /\ ~runToolDenied))]_vars

(* 2. Once runWriteUncertain is latched, zero write reviews or write HTTP POSTs run;
      any write settling as unknown or conflict latches runWriteUncertain *)
ReceiptOnlyAfterUncertainWrite ==
  [][(((httpWritePosts' > httpWritePosts)
        \/ (callPhase' \in {"review_entering", "review_dispatching", "reviewing"} /\ callAction' = "write"))
          => ~runWriteUncertain)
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

(* 4. Passing L249 beginRunToolCall requires live turn gate and active streamCtx; passing
      client.go:115 (write, status, or automatic receipt) requires live turn gate, active
      derived callCtx, and valid grant; dispatching HTTP at client.go:132 requires having
      passed prior checks plus live turn gate and active derived callCtx (W2 closed via
      derived callCtx cancellation; W4 token-snapshot window and post-socket flight documented in SKILL.md) *)
NoWriteWhenGateClosedOrGrantInvalid ==
  [][((callPhase = "post_review" /\ callPhase' = "client_entering")
        => (gateLive /\ ~streamCancelled))
     /\ ((callPhase = "client_entering" /\ callPhase' = "client_dispatching")
        => (gateLive /\ ~streamCancelled /\ grantState = "valid"))
     /\ ((httpWritePosts' > httpWritePosts)
        => (callPhase = "client_dispatching" /\ gateLive /\ ~streamCancelled))
     /\ ((callPhase = "write_receipt_check" /\ callPhase' = "receipt_dispatching")
        => (gateLive /\ ~streamCancelled /\ grantState = "valid"))
     /\ ((callPhase = "receipt_dispatching" /\ callPhase' = "receipt_inflight")
        => (gateLive /\ ~streamCancelled))]_vars

(* 5. NeedsApproval never mutates denied/uncertain latches, while hard denied settlement latches runToolDenied *)
NeedsApprovalPreservesRetryability ==
  [][((callPhase = "reviewing" /\ callPhase' = "idle" /\ lastResult' = "needs_approval")
        => (runToolDenied' = runToolDenied /\ runWriteUncertain' = runWriteUncertain))
     /\ ((callPhase /= "idle" /\ callPhase' = "idle" /\ lastResult' = "denied")
        => runToolDenied')]_vars

=============================================================================
