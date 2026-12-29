------------------- MODULE TracePrivacyAirlockStrict -------------------
EXTENDS PrivacyAirlockStrict, Sequences, TraceData

VARIABLE i

traceVars == <<vars, i>>

BaseKeys == {
  "action",
  "policyMode", "orgLocked", "orgDisallowOverride", "downgradeAttempted",
  "vaultStateS1", "vaultStateS2", "vaultKeysS1", "vaultKeysS2",
  "opaqueTokStateS1", "opaqueTokStateS2", "opaqueTokSetS1", "opaqueTokSetS2",
  "reqCount", "reqPhase", "reqSession", "reqKind", "reqProtocol", "reqDefect", "reqSecret", "reqOpaque",
  "scanDone", "rewrittenClean", "wireHasRawSecret", "opaqueValidated",
  "resolverInvoked", "resolverChoice",
  "upstreamCount", "upstreamHasRawSecret",
  "ssePending", "sseOpaquePending", "sseLastOutput",
  "lastRehydratedFrom", "lastRehydratedKey", "lastCapturedToken", "lastEchoKind", "lastOutcome"
}

TraceInit ==
  /\ Init
  /\ orgDisallowOverride = Trace[1].orgDisallowOverride
  /\ i = 1

SeqToSet(seq) == {seq[k] : k \in 1..Len(seq)}

(*
 * Real-code observable state projection asserted on every logged step.
 * Every variable comes directly from live Go runtime observations
 * (PolicyEngine, Vault.sessions placeholder entries, opaqueTokenStore SHA-256
 * digests & access sequence, Classifier.Classify, DecisionResolver,
 * inboundTrailerCheck, upstream wire bytes, AuditSink, SSERehydrator, and
 * opaqueTokenSSEObserver). Zero synthesized phases, zero silent steps, and
 * exact per-action DOMAIN enforcement on every trace entry.
 *)
StateMatches(e) ==
  /\ policyMode' = e.policyMode
  /\ orgLocked' = e.orgLocked
  /\ orgDisallowOverride' = e.orgDisallowOverride
  /\ downgradeAttempted' = e.downgradeAttempted
  /\ vaultState' = [s \in Sessions |-> IF s = "s1" THEN e.vaultStateS1 ELSE e.vaultStateS2]
  /\ vaultKeys' = [s \in Sessions |-> SeqToSet(IF s = "s1" THEN e.vaultKeysS1 ELSE e.vaultKeysS2)]
  /\ opaqueTokState' = [s \in Sessions |-> IF s = "s1" THEN e.opaqueTokStateS1 ELSE e.opaqueTokStateS2]
  /\ opaqueTokSet' = [s \in Sessions |-> SeqToSet(IF s = "s1" THEN e.opaqueTokSetS1 ELSE e.opaqueTokSetS2)]
  /\ reqCount' = e.reqCount
  /\ reqPhase' = e.reqPhase
  /\ reqSession' = e.reqSession
  /\ reqKind' = e.reqKind
  /\ reqProtocol' = e.reqProtocol
  /\ reqDefect' = e.reqDefect
  /\ reqSecret' = e.reqSecret
  /\ reqOpaque' = e.reqOpaque
  /\ scanDone' = e.scanDone
  /\ rewrittenClean' = e.rewrittenClean
  /\ wireHasRawSecret' = e.wireHasRawSecret
  /\ opaqueValidated' = e.opaqueValidated
  /\ resolverInvoked' = e.resolverInvoked
  /\ resolverChoice' = e.resolverChoice
  /\ upstreamCount' = e.upstreamCount
  /\ upstreamHasRawSecret' = e.upstreamHasRawSecret
  /\ ssePending' = e.ssePending
  /\ sseOpaquePending' = e.sseOpaquePending
  /\ sseLastOutput' = e.sseLastOutput
  /\ lastRehydratedFrom' = e.lastRehydratedFrom
  /\ lastRehydratedKey' = e.lastRehydratedKey
  /\ lastCapturedToken' = e.lastCapturedToken
  /\ lastEchoKind' = e.lastEchoKind
  /\ lastOutcome' = e.lastOutcome

ActionStep(e) ==
  \/ (e.action = "VaultPurgeSecret"
        /\ DOMAIN e = BaseKeys \cup {"session"}
        /\ e.session \in Sessions
        /\ VaultPurgeSecretFor(e.session))
  \/ (e.action = "VaultPurgeOpaque"
        /\ DOMAIN e = BaseKeys \cup {"session"}
        /\ e.session \in Sessions
        /\ VaultPurgeOpaqueFor(e.session))
  \/ (e.action = "VaultExpire"
        /\ DOMAIN e = BaseKeys \cup {"session", "target"}
        /\ e.session \in Sessions
        /\ e.target \in {"secret", "opaque", "both"}
        /\ VaultExpireFor(e.session, e.target))
  \/ (e.action = "VaultSweep"
        /\ DOMAIN e = BaseKeys
        /\ VaultSweep)
  \/ (e.action = "PolicyDowngradeAttempt"
        /\ DOMAIN e = BaseKeys
        /\ PolicyDowngradeAttempt)
  \/ (e.action = "RequestArrive"
        /\ DOMAIN e = BaseKeys \cup {"session", "kind", "protocol", "defect", "secret", "opaque"}
        /\ e.session \in Sessions
        /\ RequestArriveWithParams(e.session, e.kind, e.protocol, e.defect, e.secret, e.opaque))
  \/ (e.action = "BoundaryRejectTransport"
        /\ DOMAIN e = BaseKeys
        /\ BoundaryRejectTransport)
  \/ (e.action = "BoundaryRejectMeta"
        /\ DOMAIN e = BaseKeys
        /\ BoundaryRejectMeta)
  \/ (e.action = "ReadOnlyPassthrough"
        /\ DOMAIN e = BaseKeys
        /\ ReadOnlyPassthrough)
  \/ (e.action = "RejectUnsupportedProto"
        /\ DOMAIN e = BaseKeys
        /\ RejectUnsupportedProto)
  \/ (e.action = "FramingReject"
        /\ DOMAIN e = BaseKeys
        /\ FramingReject)
  \/ (e.action = "EarlyTrailerReject"
        /\ DOMAIN e = BaseKeys
        /\ EarlyTrailerReject)
  \/ (e.action = "DecodeAndScanPass"
        /\ DOMAIN e = BaseKeys
        /\ DecodeAndScanPass)
  \/ (e.action = "PolicyResolveDecision"
        /\ DOMAIN e = BaseKeys \cup {"choice"}
        /\ e.choice \in ResolverChoices
        /\ PolicyResolveDecisionWithChoice(e.choice))
  \/ (e.action = "PolicyBlockHighRisk"
        /\ DOMAIN e = BaseKeys
        /\ PolicyBlockHighRisk)
  \/ (e.action = "PolicyOrgRejectOverride"
        /\ DOMAIN e = BaseKeys
        /\ PolicyOrgRejectOverride)
  \/ (e.action = "PolicyBlockUnrewritable"
        /\ DOMAIN e = BaseKeys
        /\ PolicyBlockUnrewritable)
  \/ (e.action = "StrictRejectOpaquePayload"
        /\ DOMAIN e = BaseKeys
        /\ StrictRejectOpaquePayload)
  \/ (e.action = "StrictRejectUntrustedToken"
        /\ DOMAIN e = BaseKeys
        /\ StrictRejectUntrustedToken)
  \/ (e.action = "InspectAllowClean"
        /\ DOMAIN e = BaseKeys
        /\ InspectAllowClean)
  \/ (e.action = "InspectPseudonymizeMedium"
        /\ DOMAIN e = BaseKeys
        /\ InspectPseudonymizeMedium)
  \/ (e.action = "InspectOwnerOverrideMask"
        /\ DOMAIN e = BaseKeys
        /\ InspectOwnerOverrideMask)
  \/ (e.action = "LateTrailerReject"
        /\ DOMAIN e = BaseKeys
        /\ LateTrailerReject)
  \/ (e.action = "DispatchUpstream"
        /\ DOMAIN e = BaseKeys
        /\ DispatchUpstream)
  \/ (e.action = "UpstreamNon2xx"
        /\ DOMAIN e = BaseKeys \cup {"echoKey"}
        /\ e.echoKey \in EchoPlaceholderKeys
        /\ UpstreamNon2xxWithEcho(e.echoKey))
  \/ (e.action = "UpstreamJsonOversized"
        /\ DOMAIN e = BaseKeys
        /\ UpstreamJsonOversized)
  \/ (e.action = "UpstreamJsonResponse"
        /\ DOMAIN e = BaseKeys \cup {"echoKey", "captureKind"}
        /\ e.echoKey \in EchoPlaceholderKeys
        /\ e.captureKind \in OptOpaqueTokenKinds
        /\ UpstreamJsonResponseWith(e.echoKey, e.captureKind))
  \/ (e.action = "UpstreamSseStart"
        /\ DOMAIN e = BaseKeys
        /\ UpstreamSseStart)
  \/ (e.action = "SseChunkPartialPlaceholder"
        /\ DOMAIN e = BaseKeys
        /\ SseChunkPartialPlaceholder)
  \/ (e.action = "SseChunkCompletePlaceholder"
        /\ DOMAIN e = BaseKeys \cup {"echoKey"}
        /\ e.echoKey \in {"email_1", "secret_1", "unknown"}
        /\ SseChunkCompletePlaceholderWith(e.echoKey))
  \/ (e.action = "SseOpaqueDirectCapture"
        /\ DOMAIN e = BaseKeys
        /\ SseOpaqueDirectCapture)
  \/ (e.action = "SseOpaqueDeltaBuffer"
        /\ DOMAIN e = BaseKeys
        /\ SseOpaqueDeltaBuffer)
  \/ (e.action = "SseOpaqueBlockTaint"
        /\ DOMAIN e = BaseKeys
        /\ SseOpaqueBlockTaint)
  \/ (e.action = "SseOpaqueBlockStopCommit"
        /\ DOMAIN e = BaseKeys
        /\ SseOpaqueBlockStopCommit)
  \/ (e.action = "SseFinish"
        /\ DOMAIN e = BaseKeys \cup {"cleanEOF", "flushDirectTok"}
        /\ e.cleanEOF \in BOOLEAN
        /\ e.flushDirectTok \in BOOLEAN
        /\ SseFinishWith(e.cleanEOF, e.flushDirectTok))
  \/ (e.action = "Quiescent"
        /\ DOMAIN e = BaseKeys
        /\ Quiescent)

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
