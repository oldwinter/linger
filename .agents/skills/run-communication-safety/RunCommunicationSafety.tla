----------------------- MODULE RunCommunicationSafety -----------------------
EXTENDS Integers

CONSTANTS MaxCalls, MaxRenews

Actions == {"write", "status"}
ReviewModes == {"reviewed", "standard"}
GrantStates == {"valid", "expired", "revoked"}
SlotDigests == {"none", "d1", "other"}
CallPhases == {"idle", "reviewing", "write_inflight", "receipt_inflight", "status_inflight"}
Results == {"none", "confirmed", "denied", "gate_rejected", "needs_approval", "unknown", "conflict"}

VARIABLES
  reviewMode, gateLive, streamCancelled, grantState, renewCount, slotDigest,
  runToolDenied, runWriteUncertain,
  callCount, callPhase, callAction,
  httpWritePosts, httpReceiptPosts, reviewCount,
  callWritePosts, callReceiptPosts,
  lastResult, lastResultAction,
  writeAfterDenied, reviewAfterDenied,
  writeOrReviewAfterUncertain, writeWithBadGateOrGrant,
  needsApprovalPoisoned

vars == <<
  reviewMode, gateLive, streamCancelled, grantState, renewCount, slotDigest,
  runToolDenied, runWriteUncertain,
  callCount, callPhase, callAction,
  httpWritePosts, httpReceiptPosts, reviewCount,
  callWritePosts, callReceiptPosts,
  lastResult, lastResultAction,
  writeAfterDenied, reviewAfterDenied,
  writeOrReviewAfterUncertain, writeWithBadGateOrGrant,
  needsApprovalPoisoned
>>

envVars == <<reviewMode, gateLive, streamCancelled, grantState, renewCount, slotDigest>>
latchVars == <<runToolDenied, runWriteUncertain>>
counterVars == <<callCount, httpWritePosts, httpReceiptPosts, reviewCount, callWritePosts, callReceiptPosts>>
callVars == <<callCount, callPhase, callAction, httpWritePosts, httpReceiptPosts,
              reviewCount, callWritePosts, callReceiptPosts, lastResult, lastResultAction>>
witnessVars == <<writeAfterDenied, reviewAfterDenied, writeOrReviewAfterUncertain,
                 writeWithBadGateOrGrant, needsApprovalPoisoned>>

Active == callCount < MaxCalls \/ callPhase /= "idle"

(*
 * Grounded in:
 * - apps/computer/local-daemon/internal/runcommunication/client.go
 * - apps/computer/local-daemon/internal/provider/native/codex_communication.go
 * - apps/computer/local-daemon/internal/provider/native/codex_events.go
 * - apps/computer/local-daemon/internal/permission/reviewer.go
 * - apps/teamhub/internal/runcommunication/service.go
 *)

Init ==
  /\ reviewMode \in ReviewModes
  /\ gateLive = TRUE /\ streamCancelled = FALSE
  /\ grantState = "valid" /\ renewCount = 0 /\ slotDigest = "none"
  /\ runToolDenied = FALSE /\ runWriteUncertain = FALSE
  /\ callCount = 0 /\ callPhase = "idle" /\ callAction = "none"
  /\ httpWritePosts = 0 /\ httpReceiptPosts = 0 /\ reviewCount = 0
  /\ callWritePosts = 0 /\ callReceiptPosts = 0
  /\ lastResult = "none" /\ lastResultAction = "none"
  /\ writeAfterDenied = FALSE /\ reviewAfterDenied = FALSE
  /\ writeOrReviewAfterUncertain = FALSE /\ writeWithBadGateOrGrant = FALSE
  /\ needsApprovalPoisoned = FALSE

(* codex_events.go:169,305-306: turn/completed closes turn gate and clears steerable *)
GateClose ==
  /\ Active /\ gateLive
  /\ gateLive' = FALSE
  /\ UNCHANGED <<reviewMode, streamCancelled, grantState, renewCount, slotDigest,
                 latchVars, callVars, witnessVars>>

(* codex_operation.go:187,246 & codex_runtime.go:103: op.cancelStream cancels streamCtx *)
StreamCancel ==
  /\ Active /\ ~streamCancelled
  /\ streamCancelled' = TRUE /\ gateLive' = FALSE
  /\ UNCHANGED <<reviewMode, grantState, renewCount, slotDigest,
                 latchVars, callVars, witnessVars>>

(* codex_events.go:380-383: declined TeamHub CLI message write sets op.runToolDenied *)
CliDeclineLatch ==
  /\ Active /\ ~runToolDenied
  /\ runToolDenied' = TRUE
  /\ UNCHANGED <<envVars, runWriteUncertain, callVars, witnessVars>>

(* client.go:114: wall clock passes c.expires *)
GrantExpire ==
  /\ Active /\ grantState = "valid"
  /\ grantState' = "expired"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, renewCount, slotDigest,
                 latchVars, callVars, witnessVars>>

(* client.go:74-82: Client.Renew(invalid) clears bearer and grant under c.mu *)
RenewFail ==
  /\ Active /\ grantState \in {"valid", "expired"}
  /\ grantState' = "revoked"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, renewCount, slotDigest,
                 latchVars, callVars, witnessVars>>

(* client.go:74-85 & cli_run_context.go:264: Client.Renew(valid) installs fresh bearer/grant *)
RenewSuccess ==
  /\ Active /\ grantState \in {"expired", "revoked"} /\ renewCount < MaxRenews
  /\ grantState' = "valid" /\ renewCount' = renewCount + 1
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, slotDigest,
                 latchVars, callVars, witnessVars>>

(* client.go:95-96 & teamhub/service.go:130-164: competing differently worded writer wins slot *)
CompetingSlotCommit ==
  /\ Active /\ slotDigest = "none"
  /\ slotDigest' = "other"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, callVars, witnessVars>>

(* client_test.go:131-172: previously dispatched timed-out write commits late on TeamHub *)
LateWriteCommit ==
  /\ Active /\ httpWritePosts > 0 /\ slotDigest = "none"
  /\ slotDigest' = "d1"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, callVars, witnessVars>>

(* codex_communication.go:138-140: !op.liveRunCall(call) returns Denied early without latching *)
CallRejectedGateClosedWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls
  /\ (~gateLive \/ streamCancelled)
  /\ callCount' = callCount + 1
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ lastResult' = "gate_rejected" /\ lastResultAction' = act
  /\ UNCHANGED <<envVars, latchVars, callPhase, callAction,
                 httpWritePosts, httpReceiptPosts, reviewCount, witnessVars>>

CallRejectedGateClosed ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallRejectedGateClosedWithAction(act)

(* codex_communication.go:177,159: op.runToolDenied.Load() rejects immediately with 0 review and 0 HTTP *)
CallRejectedDeniedLatchWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls
  /\ gateLive /\ ~streamCancelled /\ runToolDenied
  /\ callCount' = callCount + 1 /\ runToolDenied' = TRUE
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ lastResult' = "denied" /\ lastResultAction' = act
  /\ UNCHANGED <<envVars, runWriteUncertain, callPhase, callAction,
                 httpWritePosts, httpReceiptPosts, reviewCount, witnessVars>>

CallRejectedDeniedLatch ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallRejectedDeniedLatchWithAction(act)

(* codex_communication.go:176-179,159: invalid payload (!ok) or !supportsRunTools latches runToolDenied *)
CallRejectedInvalidPayloadWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls
  /\ gateLive /\ ~streamCancelled /\ ~runToolDenied
  /\ callCount' = callCount + 1 /\ runToolDenied' = TRUE
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ lastResult' = "denied" /\ lastResultAction' = act
  /\ UNCHANGED <<envVars, runWriteUncertain, callPhase, callAction,
                 httpWritePosts, httpReceiptPosts, reviewCount, witnessVars>>

CallRejectedInvalidPayload ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallRejectedInvalidPayloadWithAction(act)

(* codex_communication.go:181-183,162-165: runWriteUncertain blocks writes before review and HTTP *)
CallBlockedWriteUncertain ==
  /\ callPhase = "idle" /\ callCount < MaxCalls
  /\ gateLive /\ ~streamCancelled /\ ~runToolDenied /\ runWriteUncertain
  /\ callCount' = callCount + 1 /\ runWriteUncertain' = TRUE
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ lastResult' = "unknown" /\ lastResultAction' = "write"
  /\ UNCHANGED <<envVars, runToolDenied, callPhase, callAction,
                 httpWritePosts, httpReceiptPosts, reviewCount, witnessVars>>

(* codex_communication.go:184-190 & reviewer.go:322-345: enter PermissionReviewer.Review *)
CallStartReviewWithAction(act) ==
  /\ callPhase = "idle"
  /\ callCount < MaxCalls
  /\ reviewMode = "reviewed"
  /\ gateLive /\ ~streamCancelled
  /\ ~runToolDenied
  /\ (act = "write" => ~runWriteUncertain)
  /\ callCount' = callCount + 1
  /\ callPhase' = "reviewing" /\ callAction' = act
  /\ reviewCount' = reviewCount + 1
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ reviewAfterDenied' = (reviewAfterDenied \/ runToolDenied)
  /\ writeOrReviewAfterUncertain' = (writeOrReviewAfterUncertain \/ (act = "write" /\ runWriteUncertain))
  /\ UNCHANGED <<envVars, latchVars, httpWritePosts, httpReceiptPosts,
                 lastResult, lastResultAction, writeAfterDenied,
                 writeWithBadGateOrGrant, needsApprovalPoisoned>>

CallStartReview ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallStartReviewWithAction(act)

(* codex_communication.go:184,202-205 & client.go:114: standard mode (no reviewer), grant invalid -> Denied *)
CallStandardGrantDeniedWithAction(act) ==
  /\ callPhase = "idle" /\ callCount < MaxCalls
  /\ reviewMode = "standard"
  /\ gateLive /\ ~streamCancelled /\ ~runToolDenied
  /\ (act = "write" => ~runWriteUncertain)
  /\ grantState /= "valid"
  /\ callCount' = callCount + 1 /\ runToolDenied' = TRUE
  /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
  /\ lastResult' = "denied" /\ lastResultAction' = act
  /\ UNCHANGED <<envVars, runWriteUncertain, callPhase, callAction,
                 httpWritePosts, httpReceiptPosts, reviewCount, witnessVars>>

CallStandardGrantDenied ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallStandardGrantDeniedWithAction(act)

(* codex_communication.go:184,202-205 & client.go:111-130: standard mode dispatches HTTP POST *)
CallStandardSendHttpWithAction(act) ==
  /\ callPhase = "idle"
  /\ callCount < MaxCalls
  /\ reviewMode = "standard"
  /\ gateLive /\ ~streamCancelled
  /\ ~runToolDenied
  /\ (act = "write" => ~runWriteUncertain)
  /\ grantState = "valid"
  /\ callCount' = callCount + 1 /\ callAction' = act
  /\ IF act = "write"
       THEN
         /\ callPhase' = "write_inflight"
         /\ httpWritePosts' = httpWritePosts + 1 /\ httpReceiptPosts' = httpReceiptPosts
         /\ callWritePosts' = 1 /\ callReceiptPosts' = 0
         /\ writeAfterDenied' = (writeAfterDenied \/ runToolDenied)
         /\ writeOrReviewAfterUncertain' = (writeOrReviewAfterUncertain \/ runWriteUncertain)
         /\ writeWithBadGateOrGrant' = (writeWithBadGateOrGrant \/ ~gateLive \/ streamCancelled \/ grantState /= "valid")
       ELSE
         /\ callPhase' = "status_inflight"
         /\ httpWritePosts' = httpWritePosts /\ httpReceiptPosts' = httpReceiptPosts + 1
         /\ callWritePosts' = 0 /\ callReceiptPosts' = 0
         /\ UNCHANGED <<writeAfterDenied, writeOrReviewAfterUncertain, writeWithBadGateOrGrant>>
  /\ UNCHANGED <<envVars, latchVars, reviewCount, lastResult, lastResultAction,
                 reviewAfterDenied, needsApprovalPoisoned>>

CallStandardSendHttp ==
  /\ callPhase = "idle"
  /\ \E act \in Actions : CallStandardSendHttpWithAction(act)

(* codex_communication.go:194-195,159: permission.Deny latches runToolDenied *)
ReviewResolveDeny ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle"
  /\ callAction' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ UNCHANGED <<envVars, runWriteUncertain, counterVars, witnessVars>>

(* codex_communication.go:196-197,155-157: permission.NeedsApproval preserves retryability without latching *)
ReviewResolveNeedsApproval ==
  /\ callPhase = "reviewing"
  /\ LET nextDenied == runToolDenied
         nextUncertain == runWriteUncertain
     IN
     /\ callPhase' = "idle" /\ callAction' = "none"
     /\ runToolDenied' = nextDenied /\ runWriteUncertain' = nextUncertain
     /\ needsApprovalPoisoned' =
          (needsApprovalPoisoned \/ (~runToolDenied /\ nextDenied) \/ (~runWriteUncertain /\ nextUncertain))
     /\ lastResult' = "needs_approval" /\ lastResultAction' = callAction
  /\ UNCHANGED <<envVars, counterVars, writeAfterDenied, reviewAfterDenied,
                 writeOrReviewAfterUncertain, writeWithBadGateOrGrant>>

(* codex_communication.go:198-199,162-165 & reviewer.go:349-352: Unavailable / timeout / ctx.Done *)
ReviewResolveUnavailable ==
  /\ callPhase = "reviewing"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runWriteUncertain' = IF callAction = "write" THEN TRUE ELSE runWriteUncertain
  /\ lastResult' = "unknown" /\ lastResultAction' = callAction
  /\ UNCHANGED <<envVars, runToolDenied, counterVars, witnessVars>>

(* codex_communication.go:202-204,159 & client.go:114: post-review TOCTOU or grant check rejects before HTTP *)
ReviewResolveAllowPostCheckReject ==
  /\ callPhase = "reviewing"
  /\ (~gateLive \/ streamCancelled \/ runToolDenied \/ grantState /= "valid")
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = callAction
  /\ UNCHANGED <<envVars, runWriteUncertain, counterVars, witnessVars>>

(* codex_communication.go:193,202-205 & client.go:111-130: Allow passes TOCTOU and grant check -> send HTTP *)
ReviewResolveAllowSendHttp ==
  /\ callPhase = "reviewing"
  /\ gateLive /\ ~streamCancelled
  /\ ~runToolDenied
  /\ grantState = "valid"
  /\ IF callAction = "write"
       THEN
         /\ callPhase' = "write_inflight"
         /\ httpWritePosts' = httpWritePosts + 1 /\ httpReceiptPosts' = httpReceiptPosts
         /\ callWritePosts' = callWritePosts + 1 /\ callReceiptPosts' = callReceiptPosts
         /\ writeAfterDenied' = (writeAfterDenied \/ runToolDenied)
         /\ writeOrReviewAfterUncertain' = (writeOrReviewAfterUncertain \/ runWriteUncertain)
         /\ writeWithBadGateOrGrant' = (writeWithBadGateOrGrant \/ ~gateLive \/ streamCancelled \/ grantState /= "valid")
       ELSE
         /\ callPhase' = "status_inflight"
         /\ httpWritePosts' = httpWritePosts /\ httpReceiptPosts' = httpReceiptPosts + 1
         /\ callWritePosts' = callWritePosts /\ callReceiptPosts' = callReceiptPosts
         /\ UNCHANGED <<writeAfterDenied, writeOrReviewAfterUncertain, writeWithBadGateOrGrant>>
  /\ UNCHANGED <<envVars, latchVars, callCount, callAction, reviewCount,
                 lastResult, lastResultAction, reviewAfterDenied, needsApprovalPoisoned>>

(* client.go:92,141-148: write POST returns 200 {"state":"confirmed"} *)
WriteHttpConfirmed ==
  /\ callPhase = "write_inflight" /\ slotDigest \in {"none", "d1"}
  /\ slotDigest' = "d1" /\ callPhase' = "idle" /\ callAction' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, counterVars, witnessVars>>

(* client.go:136-137 & codex_communication.go:159: write POST gets 400/401/403/404/405 -> Denied *)
WriteHttpDenied ==
  /\ callPhase = "write_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "write"
  /\ UNCHANGED <<envVars, runWriteUncertain, counterVars, witnessVars>>

(* client.go:138-139 & codex_communication.go:162-165: write POST gets 409 Conflict -> latches uncertain *)
WriteHttpConflict ==
  /\ callPhase = "write_inflight" /\ slotDigest = "other"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "conflict" /\ lastResultAction' = "write"
  /\ UNCHANGED <<envVars, runToolDenied, counterVars, witnessVars>>

(* client.go:92-98,131-150: write POST returns Unknown (5xx/307/timeout/truncated) -> 1 digest receipt POST *)
WriteHttpUncertainStartReceiptWithCommit(committed) ==
  /\ callPhase = "write_inflight"
  /\ ~streamCancelled /\ grantState = "valid"
  /\ (committed => slotDigest \in {"none", "d1"})
  /\ slotDigest' = IF committed THEN "d1" ELSE slotDigest
  /\ callPhase' = "receipt_inflight"
  /\ httpWritePosts' = httpWritePosts
  /\ httpReceiptPosts' = httpReceiptPosts + 1
  /\ callWritePosts' = callWritePosts
  /\ callReceiptPosts' = callReceiptPosts + 1
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 latchVars, callCount, callAction, reviewCount,
                 lastResult, lastResultAction, witnessVars>>

WriteHttpUncertainStartReceipt ==
  /\ callPhase = "write_inflight"
  /\ \E committed \in BOOLEAN : WriteHttpUncertainStartReceiptWithCommit(committed)

(* client.go:98,114 & codex_communication.go:164: write POST Unknown and ctx/grant invalid -> skip receipt, Unknown *)
WriteHttpUncertainSkipReceiptWithCommit(committed) ==
  /\ callPhase = "write_inflight"
  /\ (streamCancelled \/ grantState /= "valid")
  /\ (committed => slotDigest \in {"none", "d1"})
  /\ slotDigest' = IF committed THEN "d1" ELSE slotDigest
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write"
  /\ UNCHANGED <<reviewMode, gateLive, streamCancelled, grantState, renewCount,
                 runToolDenied, counterVars, witnessVars>>

WriteHttpUncertainSkipReceipt ==
  /\ callPhase = "write_inflight"
  /\ \E committed \in BOOLEAN : WriteHttpUncertainSkipReceiptWithCommit(committed)

(* client.go:98-99 & teamhub/service.go:108-114: digest receipt matches winning slot "d1" -> Confirmed *)
ReceiptHttpConfirmed ==
  /\ callPhase = "receipt_inflight"
  /\ slotDigest = "d1"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "write"
  /\ UNCHANGED <<envVars, latchVars, counterVars, witnessVars>>

(* client.go:98-100 & codex_communication.go:164: digest receipt not confirmed (empty/mismatch/error) -> Unknown *)
ReceiptHttpNotConfirmed ==
  /\ callPhase = "receipt_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runWriteUncertain' = TRUE
  /\ lastResult' = "unknown" /\ lastResultAction' = "write"
  /\ UNCHANGED <<envVars, runToolDenied, counterVars, witnessVars>>

(* client.go:101-104 & teamhub/service.go:97-127: explicit status call confirms committed receipt *)
StatusHttpConfirmed ==
  /\ callPhase = "status_inflight" /\ slotDigest /= "none"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ lastResult' = "confirmed" /\ lastResultAction' = "status"
  /\ UNCHANGED <<envVars, latchVars, counterVars, witnessVars>>

(* client.go:136-137 & codex_communication.go:159: explicit status call gets 4xx Denied -> latches runToolDenied *)
StatusHttpDenied ==
  /\ callPhase = "status_inflight"
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ runToolDenied' = TRUE
  /\ lastResult' = "denied" /\ lastResultAction' = "status"
  /\ UNCHANGED <<envVars, runWriteUncertain, counterVars, witnessVars>>

(* client.go:131-150 & codex_communication.go:162-165: explicit status Unknown/Conflict does NOT set runWriteUncertain *)
StatusHttpNonConfirmWithState(st) ==
  /\ callPhase = "status_inflight" /\ st \in {"unknown", "conflict"}
  /\ callPhase' = "idle" /\ callAction' = "none"
  /\ lastResult' = st /\ lastResultAction' = "status"
  /\ UNCHANGED <<envVars, latchVars, counterVars, witnessVars>>

StatusHttpNonConfirm ==
  /\ callPhase = "status_inflight"
  /\ \E st \in {"unknown", "conflict"} : StatusHttpNonConfirmWithState(st)

(* Settled idle end state: no call is stuck in reviewing or HTTP inflight *)
Quiescent ==
  /\ callPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ GateClose \/ StreamCancel \/ CliDeclineLatch
  \/ GrantExpire \/ RenewFail \/ RenewSuccess
  \/ CompetingSlotCommit \/ LateWriteCommit
  \/ CallRejectedGateClosed \/ CallRejectedDeniedLatch
  \/ CallRejectedInvalidPayload \/ CallBlockedWriteUncertain
  \/ CallStartReview \/ CallStandardGrantDenied \/ CallStandardSendHttp
  \/ ReviewResolveDeny \/ ReviewResolveNeedsApproval \/ ReviewResolveUnavailable
  \/ ReviewResolveAllowPostCheckReject \/ ReviewResolveAllowSendHttp
  \/ WriteHttpConfirmed \/ WriteHttpDenied \/ WriteHttpConflict
  \/ WriteHttpUncertainStartReceipt \/ WriteHttpUncertainSkipReceipt
  \/ ReceiptHttpConfirmed \/ ReceiptHttpNotConfirmed
  \/ StatusHttpConfirmed \/ StatusHttpDenied \/ StatusHttpNonConfirm
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* 1. Once hard denied / latch set, zero further write POSTs or reviews leave the daemon *)
ZeroWriteAfterDeniedLatch ==
  /\ ~writeAfterDenied
  /\ ~reviewAfterDenied

(* 2. Once uncertain write latch set, only status/receipt reads execute; no write POST or write permission review *)
ReceiptOnlyAfterUncertainWrite ==
  /\ ~writeOrReviewAfterUncertain
  /\ ((lastResultAction = "write" /\ lastResult \in {"unknown", "conflict"}) => runWriteUncertain)

(* 3. At most 1 write POST and at most 1 receipt lookup per write execution; confirmed write requires exact digest match *)
NoWriteBodyReplayAndDigestExactReceipt ==
  /\ callWritePosts <= 1
  /\ callReceiptPosts <= 1
  /\ ((lastResultAction = "write" /\ lastResult = "confirmed") => slotDigest = "d1")
  /\ ((lastResultAction = "status" /\ lastResult = "confirmed") => slotDigest /= "none")

(* 4. Every write POST requires live turn gate and valid grant, including across review wait or renewal failure *)
NoWriteWhenGateClosedOrGrantInvalid ==
  ~writeWithBadGateOrGrant

(* 5. NeedsApproval does not poison denied/uncertain latches, while hard Deny latches runToolDenied immediately *)
NeedsApprovalPreservesRetryability ==
  /\ ~needsApprovalPoisoned
  /\ (lastResult = "denied" => runToolDenied)

=============================================================================
