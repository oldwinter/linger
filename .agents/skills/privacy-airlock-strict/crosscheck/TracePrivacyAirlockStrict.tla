------------------- MODULE TracePrivacyAirlockStrict -------------------
EXTENDS PrivacyAirlockStrict, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

TraceInit ==
  /\ Init
  /\ orgDisallowOverride = Trace[1].orgDisallowOverride
  /\ i = 1

(*
 * Real-code observable state projection asserted on every logged step.
 * Every field comes directly from PolicyEngine, Vault, opaqueTokenStore,
 * AirlockRoundTripper / AirlockHandler, SSERehydrator, and the mock upstream
 * transport. Zero shadow witness booleans and zero unconstrained \E variables.
 *)
StateMatches(e) ==
  /\ policyMode' = e.policyMode
  /\ orgLocked' = e.orgLocked
  /\ orgDisallowOverride' = e.orgDisallowOverride
  /\ downgradeAttempted' = e.downgradeAttempted
  /\ vaultSecret' = e.vaultSecret
  /\ opaqueToken' = e.opaqueToken
  /\ reqCount' = e.reqCount
  /\ reqPhase' = e.reqPhase
  /\ reqSession' = e.reqSession
  /\ reqKind' = e.reqKind
  /\ reqDefect' = e.reqDefect
  /\ reqSecret' = e.reqSecret
  /\ reqOpaque' = e.reqOpaque
  /\ scanDone' = e.scanDone
  /\ rewrittenClean' = e.rewrittenClean
  /\ upstreamCount' = e.upstreamCount
  /\ upstreamHasRawSecret' = e.upstreamHasRawSecret
  /\ ssePending' = e.ssePending
  /\ sseOpaquePending' = e.sseOpaquePending
  /\ lastRehydratedFrom' = e.lastRehydratedFrom
  /\ lastEchoKind' = e.lastEchoKind
  /\ lastOutcome' = e.lastOutcome

ActionStep(e) ==
  \/ (e.action = "VaultPurge"
        /\ "session" \in DOMAIN e
        /\ e.session \in Sessions
        /\ VaultPurgeFor(e.session))
  \/ (e.action = "VaultExpire"
        /\ "session" \in DOMAIN e
        /\ e.session \in Sessions
        /\ "target" \in DOMAIN e
        /\ e.target \in {"secret", "opaque", "both"}
        /\ VaultExpireFor(e.session, e.target))
  \/ (e.action = "VaultSweep" /\ VaultSweep)
  \/ (e.action = "PolicyDowngradeAttempt" /\ PolicyDowngradeAttempt)
  \/ (e.action = "RequestArrive"
        /\ "session" \in DOMAIN e
        /\ e.session \in Sessions
        /\ "kind" \in DOMAIN e
        /\ "defect" \in DOMAIN e
        /\ "secret" \in DOMAIN e
        /\ "opaque" \in DOMAIN e
        /\ RequestArriveWithParams(e.session, e.kind, e.defect, e.secret, e.opaque))
  \/ (e.action = "BoundaryRejectTransport" /\ BoundaryRejectTransport)
  \/ (e.action = "BoundaryRejectMeta" /\ BoundaryRejectMeta)
  \/ (e.action = "BoundaryPass" /\ BoundaryPass)
  \/ (e.action = "ReadOnlyPassthrough" /\ ReadOnlyPassthrough)
  \/ (e.action = "RejectUnsupportedProto" /\ RejectUnsupportedProto)
  \/ (e.action = "ProtoResolvedInference" /\ ProtoResolvedInference)
  \/ (e.action = "FramingReject" /\ FramingReject)
  \/ (e.action = "PostDrainTrailerReject" /\ PostDrainTrailerReject)
  \/ (e.action = "DecodeAndScanPass" /\ DecodeAndScanPass)
  \/ (e.action = "PolicyAllowClean" /\ PolicyAllowClean)
  \/ (e.action = "PolicyPseudonymizeMedium" /\ PolicyPseudonymizeMedium)
  \/ (e.action = "PolicyBlockHighRisk" /\ PolicyBlockHighRisk)
  \/ (e.action = "PolicyOrgRejectOverride" /\ PolicyOrgRejectOverride)
  \/ (e.action = "PolicyOwnerOverrideMask" /\ PolicyOwnerOverrideMask)
  \/ (e.action = "PolicyBlockUnrewritable" /\ PolicyBlockUnrewritable)
  \/ (e.action = "StrictRejectOpaquePayload" /\ StrictRejectOpaquePayload)
  \/ (e.action = "StrictRejectUntrustedToken" /\ StrictRejectUntrustedToken)
  \/ (e.action = "StrictPassAndDispatch" /\ StrictPassAndDispatch)
  \/ (e.action = "UpstreamError" /\ UpstreamError)
  \/ (e.action = "UpstreamJsonOversized" /\ UpstreamJsonOversized)
  \/ (e.action = "UpstreamJsonClean"
        /\ "captureToken" \in DOMAIN e
        /\ e.captureToken \in BOOLEAN
        /\ UpstreamJsonCleanWithCapture(e.captureToken))
  \/ (e.action = "UpstreamJsonEchoSelf"
        /\ "captureToken" \in DOMAIN e
        /\ e.captureToken \in BOOLEAN
        /\ UpstreamJsonEchoSelfWithCapture(e.captureToken))
  \/ (e.action = "UpstreamJsonEchoForged"
        /\ "captureToken" \in DOMAIN e
        /\ e.captureToken \in BOOLEAN
        /\ UpstreamJsonEchoForgedWithCapture(e.captureToken))
  \/ (e.action = "UpstreamSseStart" /\ UpstreamSseStart)
  \/ (e.action = "SseChunkPartialPlaceholder" /\ SseChunkPartialPlaceholder)
  \/ (e.action = "SseChunkCompletePlaceholder"
        /\ "isSelf" \in DOMAIN e
        /\ e.isSelf \in BOOLEAN
        /\ SseChunkCompletePlaceholderWithKind(e.isSelf))
  \/ (e.action = "SseOpaqueDeltaBuffer" /\ SseOpaqueDeltaBuffer)
  \/ (e.action = "SseOpaqueBlockTaint" /\ SseOpaqueBlockTaint)
  \/ (e.action = "SseOpaqueBlockStopCommit" /\ SseOpaqueBlockStopCommit)
  \/ (e.action = "SseFinish"
        /\ "cleanEOF" \in DOMAIN e
        /\ e.cleanEOF \in BOOLEAN
        /\ SseFinishWithEOF(e.cleanEOF))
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
 * trace is forbidden by PrivacyAirlockStrict (DISAGREES).
 *)
TraceUnfinished == i <= Len(Trace)

=============================================================================
