----------------------- MODULE PrivacyAirlockStrict -----------------------
EXTENDS Integers

CONSTANTS MaxRequests

Sessions == {"s1", "s2"}
OptSessions == {"none", "s1", "s2"}
PolicyModes == {"strict", "standard", "off"}
VaultStates == {"empty", "live", "expired"}
PlaceholderKeys == {"email_1", "secret_1"}
OptPlaceholderKeys == {"none", "email_1", "secret_1"}
EchoPlaceholderKeys == {"none", "email_1", "secret_1", "unknown"}
OpaqueTokenStates == {"none", "live", "expired"}
(* k1 = redacted_thinking / encrypted_content / thought_signature; k2 = Anthropic thinking signature. *)
OpaqueTokenKinds == {"k1", "k2"}
OptOpaqueTokenKinds == {"none", "k1", "k2"}

(*
 * Every phase maps 1-to-1 to a genuinely observable Go runtime boundary:
 * - idle:              no request active
 * - inspecting:        request entered RoundTrip / ServeHTTP
 * - policy_eval:       Classifier.Classify observed after decode + collectPromptSlots
 * - ready_to_send:     inspectAndRewriteRequest finished and released vault/token locks,
 *                      observed before t.next.RoundTrip / h.next.ServeHTTP
 * - upstream_inflight: upstream RoundTrip / ServeHTTP received canonical wire bytes
 * - sse_streaming:     2xx text/event-stream response active
 *)
ReqPhases == {
  "idle",
  "inspecting",
  "policy_eval",
  "ready_to_send",
  "upstream_inflight",
  "sse_streaming"
}

ReqKinds == {"none", "readonly", "unsupported_proto", "inference"}
Protocols == {"none", "anthropic", "openai"}

(*
 * Boundary and framing defect classes:
 * - boundary_transport: Upgrade, declared Trailer, non-POST on inference, read-only body/encoding
 * - boundary_meta:      non-skipped header (excluding isSkippedAirlockRequestHeader,
 *                       airlock_http_boundary.go:778-788), disallowed CT param (L732,762),
 *                       read-only duplicate CT, or URL path / query defect
 * - framing_reject:     POST Content-Encoding, duplicate CT, non-JSON CT, nil/oversized/malformed JSON
 * - early_trailer:      chunked/inbound trailer observed at L383 before decode/policy/Vault mutation
 * - late_trailer:       late original req.Trailer or inbound H2 trailer caught at L763 after
 *                       inspectAndRewriteRequest (which may already have minted a Vault entry)
 *)
ReqDefects == {
  "none",
  "boundary_transport",
  "boundary_meta",
  "framing_reject",
  "early_trailer",
  "late_trailer"
}

(*
 * Post-policy-classification active finding classes under default Strict policy (no unprotected
 * AllowCategories exempting the matched category, org_regex.go:800-810):
 * - none:         zero active findings (or all findings allowlisted before PolicyEngine action)
 * - mutable_med:  policy-pseudonymized active finding in a rewritable slot (minting email_1)
 * - mutable_high: policy-blocked active finding (Strict RiskHigh/RiskCritical default or explicit
 *                 BlockCategories/RequiredBlockCategories, policy.go:166-188,303; minting secret_1
 *                 only on affirmative owner override when ~orgDisallowOverride)
 * - unrewritable: active finding in a read-only/decoded slot (slot.set == nil, airlock_proxy.go:493)
 *)
ReqSecrets == {"none", "mutable_med", "mutable_high", "unrewritable"}
ReqOpaques == {"none", "opaque_payload", "tok_self_k1", "tok_self_k2", "tok_other"}
ResolverChoices == {"none", "abort", "fallback_local", "override_mask"}
SsePendingStates == {"none", "partial"}
SseOpaqueStates == {"none", "buffered", "tainted"}
SseOutputStates == {
  "none",
  "prefix_held",
  "rehydrated",
  "literal_placeholder",
  "flushed_literal",
  "dropped"
}
EchoKinds == {"none", "self", "forged"}

Outcomes == {
  "none",
  "rejected_boundary",
  "rejected_proto",
  "passthrough_ok",
  "rejected_framing",
  "rejected_early_trailer",
  "rejected_late_trailer",
  "blocked_policy",
  "blocked_org_override",
  "blocked_unrewritable",
  "rejected_opaque",
  "rejected_untrusted_token",
  "upstream_error",
  "upstream_error_rehydrated",
  "resp_json_oversized",
  "resp_json_clean",
  "resp_json_rehydrated",
  "resp_json_opaque",
  "resp_sse_done",
  "resp_sse_aborted"
}

VARIABLES
  policyMode, orgLocked, orgDisallowOverride, downgradeAttempted,
  vaultState, vaultKeys, opaqueTokState, opaqueTokSet,
  reqCount, reqPhase, reqSession, reqKind, reqProtocol, reqDefect, reqSecret, reqOpaque,
  scanDone, rewrittenClean, wireHasRawSecret, opaqueValidated,
  resolverInvoked, resolverChoice,
  upstreamCount, upstreamHasRawSecret,
  ssePending, sseOpaquePending, sseLastOutput,
  lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind, lastOutcome

vars == <<
  policyMode, orgLocked, orgDisallowOverride, downgradeAttempted,
  vaultState, vaultKeys, opaqueTokState, opaqueTokSet,
  reqCount, reqPhase, reqSession, reqKind, reqProtocol, reqDefect, reqSecret, reqOpaque,
  scanDone, rewrittenClean, wireHasRawSecret, opaqueValidated,
  resolverInvoked, resolverChoice,
  upstreamCount, upstreamHasRawSecret,
  ssePending, sseOpaquePending, sseLastOutput,
  lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind, lastOutcome
>>

policyVars == <<policyMode, orgLocked, orgDisallowOverride, downgradeAttempted>>
vaultVars == <<vaultState, vaultKeys, opaqueTokState, opaqueTokSet>>
reqAttrVars == <<reqSession, reqKind, reqProtocol, reqDefect, reqSecret, reqOpaque>>
inspectVars == <<scanDone, rewrittenClean, wireHasRawSecret, opaqueValidated, resolverInvoked, resolverChoice>>
upstreamVars == <<upstreamCount, upstreamHasRawSecret>>
sseVars == <<ssePending, sseOpaquePending, sseLastOutput>>
resultVars == <<lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind, lastOutcome>>

Active == reqCount < MaxRequests \/ reqPhase /= "idle"

OtherSession(s) == IF s = "s1" THEN "s2" ELSE "s1"

SecretKeyFor(sec) ==
  IF sec = "mutable_med" THEN "email_1"
  ELSE IF sec = "mutable_high" THEN "secret_1"
  ELSE "none"

(* Mirrors Vault.sweepExpiredLocked (vault.go:367) called on GetOrCreatePlaceholder (L115). *)
SweepExpiredVaultState(vs) ==
  [s \in Sessions |-> IF vs[s] = "expired" THEN "empty" ELSE vs[s]]

SweepExpiredVaultKeys(vs, vk) ==
  [s \in Sessions |-> IF vs[s] = "expired" THEN {} ELSE vk[s]]

(* Mirrors opaqueTokenStore.sweepExpiredLocked (airlock_opaque_tokens.go:206) called on record (L108). *)
SweepExpiredTokState(ts) ==
  [s \in Sessions |-> IF ts[s] = "expired" THEN "none" ELSE ts[s]]

SweepExpiredTokSet(ts, tk) ==
  [s \in Sessions |-> IF ts[s] = "expired" THEN {} ELSE tk[s]]

(* Mirrors opaqueTokenStore.has lazy per-session TTL eviction (airlock_opaque_tokens.go:158-162). *)
CheckOpaqueState(ts, s) ==
  [ts EXCEPT ![s] = IF ts[s] = "expired" THEN "none" ELSE ts[s]]

CheckOpaqueSet(ts, tk, s) ==
  [tk EXCEPT ![s] = IF ts[s] = "expired" THEN {} ELSE tk[s]]

(* Strict opaque multimodal and kind+value+session token provenance gate (airlock_proxy.go:504-513). *)
StrictOpaqueAllowed(s, opq, ts, tk) ==
  \/ opq = "none"
  \/ (opq = "tok_self_k1" /\ ts[s] = "live" /\ "k1" \in tk[s])
  \/ (opq = "tok_self_k2" /\ ts[s] = "live" /\ "k2" \in tk[s])

(* Valid factored request shapes covering all Airlock transport, framing, trailer, policy, and Strict gates. *)
ValidRequestParams(s, kind, proto, defect, secret, opaque) ==
  /\ s \in Sessions
  /\ kind \in {"readonly", "unsupported_proto", "inference"}
  /\ \/ /\ kind = "readonly" /\ proto = "none"
        /\ defect \in {"none", "boundary_transport", "boundary_meta"}
        /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "unsupported_proto" /\ proto = "none"
        /\ defect = "none" /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "inference" /\ proto \in {"anthropic", "openai"}
        /\ defect \in {"boundary_transport", "boundary_meta", "framing_reject"}
        /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "inference" /\ proto \in {"anthropic", "openai"}
        /\ defect \in {"early_trailer", "late_trailer"}
        /\ secret \in {"none", "mutable_med"} /\ opaque = "none"
     \/ /\ kind = "inference" /\ proto \in {"anthropic", "openai"}
        /\ defect = "none"
        /\ secret \in {"none", "mutable_med", "mutable_high"}
        /\ opaque \in ReqOpaques
     \/ /\ kind = "inference" /\ proto \in {"anthropic", "openai"}
        /\ defect = "none"
        /\ secret = "unrewritable"
        /\ opaque = "none"

TypeOK ==
  /\ policyMode \in PolicyModes
  /\ orgLocked \in BOOLEAN
  /\ orgDisallowOverride \in BOOLEAN
  /\ downgradeAttempted \in BOOLEAN
  /\ vaultState \in [Sessions -> VaultStates]
  /\ vaultKeys \in [Sessions -> SUBSET PlaceholderKeys]
  /\ \A s \in Sessions : (vaultState[s] = "empty") <=> (vaultKeys[s] = {})
  /\ opaqueTokState \in [Sessions -> OpaqueTokenStates]
  /\ opaqueTokSet \in [Sessions -> SUBSET OpaqueTokenKinds]
  /\ \A s \in Sessions : (opaqueTokState[s] = "none") <=> (opaqueTokSet[s] = {})
  /\ reqCount \in 0..MaxRequests
  /\ reqPhase \in ReqPhases
  /\ reqSession \in OptSessions
  /\ reqKind \in ReqKinds
  /\ reqProtocol \in Protocols
  /\ reqDefect \in ReqDefects
  /\ reqSecret \in ReqSecrets
  /\ reqOpaque \in ReqOpaques
  /\ scanDone \in BOOLEAN
  /\ rewrittenClean \in BOOLEAN
  /\ wireHasRawSecret \in BOOLEAN
  /\ opaqueValidated \in BOOLEAN
  /\ resolverInvoked \in BOOLEAN
  /\ resolverChoice \in ResolverChoices
  /\ upstreamCount \in 0..MaxRequests
  /\ upstreamHasRawSecret \in BOOLEAN
  /\ ssePending \in SsePendingStates
  /\ sseOpaquePending \in SseOpaqueStates
  /\ sseLastOutput \in SseOutputStates
  /\ lastRehydratedFrom \in OptSessions
  /\ lastRehydratedKey \in OptPlaceholderKeys
  /\ lastCapturedToken \in OptOpaqueTokenKinds
  /\ lastEchoKind \in EchoKinds
  /\ lastOutcome \in Outcomes

Init ==
  /\ policyMode = "strict"
  /\ orgLocked = TRUE
  /\ orgDisallowOverride \in BOOLEAN
  /\ downgradeAttempted = FALSE
  /\ vaultState = [s \in Sessions |-> "empty"]
  /\ vaultKeys = [s \in Sessions |-> {}]
  /\ opaqueTokState = [s \in Sessions |-> "none"]
  /\ opaqueTokSet = [s \in Sessions |-> {}]
  /\ reqCount = 0
  /\ reqPhase = "idle"
  /\ reqSession = "none" /\ reqKind = "none" /\ reqProtocol = "none" /\ reqDefect = "none"
  /\ reqSecret = "none" /\ reqOpaque = "none"
  /\ scanDone = FALSE /\ rewrittenClean = FALSE /\ wireHasRawSecret = FALSE
  /\ opaqueValidated = FALSE /\ resolverInvoked = FALSE /\ resolverChoice = "none"
  /\ upstreamCount = 0 /\ upstreamHasRawSecret = FALSE
  /\ ssePending = "none" /\ sseOpaquePending = "none" /\ sseLastOutput = "none"
  /\ lastRehydratedFrom = "none" /\ lastRehydratedKey = "none"
  /\ lastCapturedToken = "none" /\ lastEchoKind = "none" /\ lastOutcome = "none"

(* ---- Asynchronous Vault & Org-Policy Lifecycle Actions ---- *)

ClearStepWitnesses ==
  /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "none"

(* Vault.Purge(s) lock 1 (vault.go:265-270): acquires v.mu, clears placeholder mappings,
   and releases v.mu BEFORE acquiring v.opaqueTokens.mu (separated to model cross-lock interleaving). *)
VaultPurgeSecretFor(s) ==
  /\ Active /\ s \in Sessions
  /\ vaultState[s] /= "empty"
  /\ vaultState' = [vaultState EXCEPT ![s] = "empty"]
  /\ vaultKeys' = [vaultKeys EXCEPT ![s] = {}]
  /\ ClearStepWitnesses
  /\ UNCHANGED <<policyVars, opaqueTokState, opaqueTokSet, reqCount, reqPhase, reqAttrVars,
                 inspectVars, upstreamVars, ssePending, sseOpaquePending>>

VaultPurgeSecret ==
  /\ Active
  /\ \E s \in Sessions : VaultPurgeSecretFor(s)

(* Vault.Purge(s) lock 2 (vault.go:271 -> airlock_opaque_tokens.go:173-183): acquires
   opaqueTokens.mu and clears captured opaque token digests for session s. *)
VaultPurgeOpaqueFor(s) ==
  /\ Active /\ s \in Sessions
  /\ opaqueTokState[s] /= "none"
  /\ opaqueTokState' = [opaqueTokState EXCEPT ![s] = "none"]
  /\ opaqueTokSet' = [opaqueTokSet EXCEPT ![s] = {}]
  /\ ClearStepWitnesses
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, reqPhase, reqAttrVars,
                 inspectVars, upstreamVars, ssePending, sseOpaquePending>>

VaultPurgeOpaque ==
  /\ Active
  /\ \E s \in Sessions : VaultPurgeOpaqueFor(s)

(* Wall clock advances past SessionTTL (vault.go:346, airlock_opaque_tokens.go:158):
   placeholder vault and opaqueTokenStore track lastAccessed independently. *)
VaultExpireFor(s, target) ==
  /\ Active /\ s \in Sessions /\ target \in {"secret", "opaque", "both"}
  /\ \/ /\ target = "secret" /\ vaultState[s] = "live"
        /\ vaultState' = [vaultState EXCEPT ![s] = "expired"]
        /\ opaqueTokState' = opaqueTokState
     \/ /\ target = "opaque" /\ opaqueTokState[s] = "live"
        /\ vaultState' = vaultState
        /\ opaqueTokState' = [opaqueTokState EXCEPT ![s] = "expired"]
     \/ /\ target = "both" /\ vaultState[s] = "live" /\ opaqueTokState[s] = "live"
        /\ vaultState' = [vaultState EXCEPT ![s] = "expired"]
        /\ opaqueTokState' = [opaqueTokState EXCEPT ![s] = "expired"]
  /\ ClearStepWitnesses
  /\ UNCHANGED <<policyVars, vaultKeys, opaqueTokSet, reqCount, reqPhase, reqAttrVars,
                 inspectVars, upstreamVars, ssePending, sseOpaquePending>>

VaultExpire ==
  /\ Active
  /\ \E s \in Sessions, target \in {"secret", "opaque", "both"} : VaultExpireFor(s, target)

(* Vault.SweepExpired() (vault.go:287): evicts all expired placeholder and opaque-token sessions. *)
VaultSweep ==
  /\ Active
  /\ \E s \in Sessions : vaultState[s] = "expired" \/ opaqueTokState[s] = "expired"
  /\ vaultState' = SweepExpiredVaultState(vaultState)
  /\ vaultKeys' = SweepExpiredVaultKeys(vaultState, vaultKeys)
  /\ opaqueTokState' = SweepExpiredTokState(opaqueTokState)
  /\ opaqueTokSet' = SweepExpiredTokSet(opaqueTokState, opaqueTokSet)
  /\ ClearStepWitnesses
  /\ UNCHANGED <<policyVars, reqCount, reqPhase, reqAttrVars, inspectVars, upstreamVars,
                 ssePending, sseOpaquePending>>

(* PolicyEngine.UpdatePersonalConfig / ValidatePersonalPolicyUpdate (org_regex.go:842,1026):
   downgrade below an org-locked Strict floor fails closed and preserves policyMode = "strict". *)
PolicyDowngradeAttempt ==
  /\ Active /\ reqPhase = "idle" /\ ~downgradeAttempted
  /\ downgradeAttempted' = TRUE
  /\ policyMode' = IF orgLocked THEN "strict" ELSE "off"
  /\ ClearStepWitnesses
  /\ UNCHANGED <<orgLocked, orgDisallowOverride, vaultVars, reqCount, reqPhase,
                 reqAttrVars, inspectVars, upstreamVars, ssePending, sseOpaquePending>>

(* ---- Outbound Request Admission, Inspection & Lock-Released Send Pipeline ---- *)

(* Request enters AirlockRoundTripper.RoundTrip / AirlockHandler.ServeHTTP (airlock_proxy.go:731,910)
   with server-resolved trusted session s (client X-Linger-Privacy-Session/Decision headers ignored). *)
RequestArriveWithParams(s, kind, proto, defect, secret, opaque) ==
  /\ reqPhase = "idle" /\ reqCount < MaxRequests
  /\ ValidRequestParams(s, kind, proto, defect, secret, opaque)
  /\ downgradeAttempted' = FALSE
  /\ reqCount' = reqCount + 1
  /\ reqPhase' = "inspecting"
  /\ reqSession' = s /\ reqKind' = kind /\ reqProtocol' = proto /\ reqDefect' = defect
  /\ reqSecret' = secret /\ reqOpaque' = opaque
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ wireHasRawSecret' = (secret /= "none")
  /\ opaqueValidated' = FALSE /\ resolverInvoked' = FALSE /\ resolverChoice' = "none"
  /\ ssePending' = "none" /\ sseOpaquePending' = "none" /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "none"
  /\ UNCHANGED <<policyMode, orgLocked, orgDisallowOverride, vaultVars, upstreamVars>>

RequestArrive ==
  /\ reqPhase = "idle" /\ reqCount < MaxRequests
  /\ \E s \in Sessions, kind \in {"readonly", "unsupported_proto", "inference"},
        proto \in Protocols, defect \in ReqDefects, secret \in ReqSecrets, opaque \in ReqOpaques :
        RequestArriveWithParams(s, kind, proto, defect, secret, opaque)

(* Helper clearing active request state on rejection/block/settlement. *)
ClearRequestToIdle(outcome) ==
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqProtocol' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE /\ wireHasRawSecret' = FALSE
  /\ opaqueValidated' = FALSE /\ resolverInvoked' = FALSE /\ resolverChoice' = "none"
  /\ ssePending' = "none" /\ sseOpaquePending' = "none"
  /\ lastOutcome' = outcome

(* guardHTTPBoundary (airlock_http_boundary.go:420-476): Upgrade (403), declared Trailer (403),
   non-POST inference (405), read-only body (403), read-only Content-Encoding (415). *)
BoundaryRejectTransport ==
  /\ reqPhase = "inspecting"
  /\ reqDefect = "boundary_transport"
  /\ ClearRequestToIdle("rejected_boundary")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* guardHTTPBoundary (airlock_http_boundary.go:444,477-485,732,762): sensitive/opaque/oversized
   URL path, query string, non-skipped request headers, disallowed Content-Type params (403), or
   read-only duplicate Content-Type (403). *)
BoundaryRejectMeta ==
  /\ reqPhase = "inspecting"
  /\ reqDefect = "boundary_meta"
  /\ ClearRequestToIdle("rejected_boundary")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* Safe empty-body read-only pass-through (airlock_proxy.go:749-752,923-926). *)
ReadOnlyPassthrough ==
  /\ reqPhase = "inspecting"
  /\ reqKind = "readonly"
  /\ reqDefect = "none"
  /\ upstreamCount' = upstreamCount + 1
  /\ ClearRequestToIdle("passthrough_ok")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamHasRawSecret, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* rejectUnsupportedProtocol (airlock_proxy.go:698-728): 403 on non-read-only unsupported proto. *)
RejectUnsupportedProto ==
  /\ reqPhase = "inspecting"
  /\ reqKind = "unsupported_proto"
  /\ reqDefect = "none"
  /\ ClearRequestToIdle("rejected_proto")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* inspectAndRewriteRequest framing/decode rejections (airlock_proxy.go:345-399): POST
   Content-Encoding (415), duplicate CT (403), non-JSON CT (415), nil/malformed JSON (400),
   oversized body (413). *)
FramingReject ==
  /\ reqPhase = "inspecting"
  /\ reqKind = "inference"
  /\ reqDefect = "framing_reject"
  /\ ClearRequestToIdle("rejected_framing")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* Early post-drain trailer rejection at airlock_proxy.go:383 BEFORE decode/policy/Vault mutation
   (403 trailer_not_allowed + Connection: close, Vault untouched even if secret = mutable_med). *)
EarlyTrailerReject ==
  /\ reqPhase = "inspecting"
  /\ reqKind = "inference"
  /\ reqDefect = "early_trailer"
  /\ ClearRequestToIdle("rejected_early_trailer")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* decodeStrictJSONObject + collectPromptSlots (with opaqueTokenStore.has lazy per-session TTL
   eviction) + HybridDetector.Detect (observed live via Classifier.Classify, airlock_proxy.go:429). *)
DecodeAndScanPass ==
  /\ reqPhase = "inspecting"
  /\ reqKind = "inference"
  /\ reqDefect \in {"none", "late_trailer"}
  /\ reqPhase' = "policy_eval"
  /\ scanDone' = TRUE
  /\ opaqueTokState' =
       IF reqOpaque \in {"tok_self_k1", "tok_self_k2", "tok_other"}
         THEN CheckOpaqueState(opaqueTokState, reqSession)
         ELSE opaqueTokState
  /\ opaqueTokSet' =
       IF reqOpaque \in {"tok_self_k1", "tok_self_k2", "tok_other"}
         THEN CheckOpaqueSet(opaqueTokState, opaqueTokSet, reqSession)
         ELSE opaqueTokSet
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, reqAttrVars,
                 rewrittenClean, wireHasRawSecret, opaqueValidated, resolverInvoked, resolverChoice,
                 upstreamVars, sseVars, resultVars>>

(* Authenticated DecisionResolver callback invoked when PolicyEngine.Evaluate returns ActionBlock
   (airlock_proxy.go:454-458). Records actual invocation and returned owner choice. *)
PolicyResolveDecisionWithChoice(ch) ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ ~resolverInvoked
  /\ ch \in ResolverChoices
  /\ resolverInvoked' = TRUE
  /\ resolverChoice' = ch
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars,
                 scanDone, rewrittenClean, wireHasRawSecret, opaqueValidated,
                 upstreamVars, sseVars, resultVars>>

PolicyResolveDecision ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ ~resolverInvoked
  /\ \E ch \in ResolverChoices : PolicyResolveDecisionWithChoice(ch)

(* PolicyEngine.ApplyDecision (policy.go:228-297): high-risk finding blocked when resolver returns
   none, abort, or fallback_local (403/428, 0 upstream, Vault untouched). *)
PolicyBlockHighRisk ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ resolverInvoked
  /\ resolverChoice \in {"none", "abort", "fallback_local"}
  /\ ClearRequestToIdle("blocked_policy")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* PolicyEngine.ApplyDecision (policy.go:237-263): org DisallowCloudOverride rejects owner
   override_mask attempt fail-closed (403 org_cloud_override_disallowed, Vault untouched). *)
PolicyOrgRejectOverride ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ resolverInvoked
  /\ resolverChoice = "override_mask"
  /\ orgDisallowOverride
  /\ ClearRequestToIdle("blocked_org_override")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* Unrewritable-slot fail-closed upgrade (airlock_proxy.go:493-499): active finding in a
   read-only slot (slot.set == nil) upgrades ActionPseudonymize to ActionBlock BEFORE Vault mint. *)
PolicyBlockUnrewritable ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "unrewritable"
  /\ ClearRequestToIdle("blocked_unrewritable")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* Policy allows or masks (L502) and then Strict findOpaqueMultimodalField (L505) rejects an
   opaque multimodal payload (403, 0 upstream). Mirrors L502 running before L505: if mutable_med
   or approved mutable_high was present, its placeholder is minted into reqSession's Vault. *)
StrictRejectOpaquePayload ==
  /\ reqPhase = "policy_eval"
  /\ policyMode = "strict"
  /\ reqOpaque = "opaque_payload"
  /\ reqSecret \in {"none", "mutable_med", "mutable_high"}
  /\ (reqSecret = "mutable_high" =>
        (resolverInvoked /\ resolverChoice = "override_mask" /\ ~orgDisallowOverride))
  /\ IF reqSecret \in {"mutable_med", "mutable_high"}
       THEN /\ vaultState' = [SweepExpiredVaultState(vaultState) EXCEPT ![reqSession] = "live"]
            /\ vaultKeys' = [SweepExpiredVaultKeys(vaultState, vaultKeys)
                               EXCEPT ![reqSession] = @ \cup {SecretKeyFor(reqSecret)}]
       ELSE UNCHANGED <<vaultState, vaultKeys>>
  /\ ClearRequestToIdle("rejected_opaque")
  /\ UNCHANGED <<policyVars, opaqueTokState, opaqueTokSet, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* Strict checkOpaqueTokensOnMap (airlock_strict_opaque_tree.go:408) rejects forged, wrong-kind,
   cross-session, purged, expired, or uncommitted opaque reasoning token (403, 0 upstream). *)
StrictRejectUntrustedToken ==
  /\ reqPhase = "policy_eval"
  /\ policyMode = "strict"
  /\ reqOpaque \in {"tok_self_k1", "tok_self_k2", "tok_other"}
  /\ ~StrictOpaqueAllowed(reqSession, reqOpaque, opaqueTokState, opaqueTokSet)
  /\ reqSecret \in {"none", "mutable_med", "mutable_high"}
  /\ (reqSecret = "mutable_high" =>
        (resolverInvoked /\ resolverChoice = "override_mask" /\ ~orgDisallowOverride))
  /\ IF reqSecret \in {"mutable_med", "mutable_high"}
       THEN /\ vaultState' = [SweepExpiredVaultState(vaultState) EXCEPT ![reqSession] = "live"]
            /\ vaultKeys' = [SweepExpiredVaultKeys(vaultState, vaultKeys)
                               EXCEPT ![reqSession] = @ \cup {SecretKeyFor(reqSecret)}]
       ELSE UNCHANGED <<vaultState, vaultKeys>>
  /\ opaqueTokState' = CheckOpaqueState(opaqueTokState, reqSession)
  /\ opaqueTokSet' = CheckOpaqueSet(opaqueTokState, opaqueTokSet, reqSession)
  /\ ClearRequestToIdle("rejected_untrusted_token")
  /\ UNCHANGED <<policyVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* inspectAndRewriteRequest succeeds for clean request (L504-523), releases opaqueTokens.mu,
   and enters ready_to_send BEFORE late-trailer check (L763) and next.RoundTrip (L790). *)
InspectAllowClean ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "none"
  /\ (policyMode = "strict" => StrictOpaqueAllowed(reqSession, reqOpaque, opaqueTokState, opaqueTokSet))
  /\ reqPhase' = "ready_to_send"
  /\ opaqueValidated' = TRUE
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars,
                 scanDone, rewrittenClean, wireHasRawSecret, resolverInvoked, resolverChoice,
                 upstreamVars, sseVars, resultVars>>

(* inspectAndRewriteRequest pseudonymizes medium-risk finding (L502), passes Strict check (L505),
   encodes canonical JSON (L517), releases locks, and enters ready_to_send. *)
InspectPseudonymizeMedium ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_med"
  /\ (policyMode = "strict" => StrictOpaqueAllowed(reqSession, reqOpaque, opaqueTokState, opaqueTokSet))
  /\ vaultState' = [SweepExpiredVaultState(vaultState) EXCEPT ![reqSession] = "live"]
  /\ vaultKeys' = [SweepExpiredVaultKeys(vaultState, vaultKeys)
                     EXCEPT ![reqSession] = @ \cup {"email_1"}]
  /\ rewrittenClean' = TRUE
  /\ wireHasRawSecret' = FALSE
  /\ opaqueValidated' = TRUE
  /\ reqPhase' = "ready_to_send"
  /\ UNCHANGED <<policyVars, opaqueTokState, opaqueTokSet, reqCount, reqAttrVars,
                 scanDone, resolverInvoked, resolverChoice, upstreamVars, sseVars, resultVars>>

(* inspectAndRewriteRequest masks high-risk finding ONLY after affirmative owner override_mask
   from authenticated DecisionResolver with ~orgDisallowOverride (L457-523), then enters ready_to_send. *)
InspectOwnerOverrideMask ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ resolverInvoked
  /\ resolverChoice = "override_mask"
  /\ ~orgDisallowOverride
  /\ (policyMode = "strict" => StrictOpaqueAllowed(reqSession, reqOpaque, opaqueTokState, opaqueTokSet))
  /\ vaultState' = [SweepExpiredVaultState(vaultState) EXCEPT ![reqSession] = "live"]
  /\ vaultKeys' = [SweepExpiredVaultKeys(vaultState, vaultKeys)
                     EXCEPT ![reqSession] = @ \cup {"secret_1"}]
  /\ rewrittenClean' = TRUE
  /\ wireHasRawSecret' = FALSE
  /\ opaqueValidated' = TRUE
  /\ reqPhase' = "ready_to_send"
  /\ UNCHANGED <<policyVars, opaqueTokState, opaqueTokSet, reqCount, reqAttrVars,
                 scanDone, resolverInvoked, resolverChoice, upstreamVars, sseVars, resultVars>>

(* Late post-inspection trailer rejection at airlock_proxy.go:763 (after shallow copy missed
   late origReq.Trailer allocation or inbound H2 trailer arrived after inspectAndRewriteRequest):
   rejects 403 trailer_not_allowed + Connection: close with 0 upstream dispatch, preserving any
   Vault placeholder already minted by L502. *)
LateTrailerReject ==
  /\ reqPhase = "ready_to_send"
  /\ reqDefect = "late_trailer"
  /\ ClearRequestToIdle("rejected_late_trailer")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput,
                 lastRehydratedFrom, lastRehydratedKey, lastCapturedToken, lastEchoKind>>

(* cloneRewrittenRequest + next.RoundTrip (airlock_proxy.go:788-790): sends already-encoded wire
   bytes upstream with NO phantom re-checks of scanDone, rewrittenClean, or opaqueTokenStore. *)
DispatchUpstream ==
  /\ reqPhase = "ready_to_send"
  /\ reqDefect /= "late_trailer"
  /\ reqPhase' = "upstream_inflight"
  /\ upstreamCount' = upstreamCount + 1
  /\ upstreamHasRawSecret' = (upstreamHasRawSecret \/ wireHasRawSecret)
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, inspectVars, sseVars, resultVars>>

(* ---- Inbound Upstream Response, Token Capture & Rehydration ---- *)

(* Transport error or non-2xx JSON response (airlock_proxy.go:790-809,862-867):
   NEVER captures opaque tokens; non-2xx JSON with live reqSession Vault MAY rehydrate
   strictly reqSession's own minted placeholder keys (never cross-session/expired/forged). *)
UpstreamNon2xxWithEcho(echoKey) ==
  /\ reqPhase = "upstream_inflight" /\ echoKey \in EchoPlaceholderKeys
  /\ IF echoKey \in PlaceholderKeys /\ vaultState[reqSession] = "live" /\ echoKey \in vaultKeys[reqSession]
       THEN /\ lastRehydratedFrom' = reqSession
            /\ lastRehydratedKey' = echoKey
            /\ lastEchoKind' = "self"
            /\ ClearRequestToIdle("upstream_error_rehydrated")
       ELSE /\ lastRehydratedFrom' = "none"
            /\ lastRehydratedKey' = "none"
            /\ lastEchoKind' = IF echoKey = "none" THEN "none"
                               ELSE IF echoKey = "unknown" THEN "forged"
                               ELSE "self"
            /\ ClearRequestToIdle("upstream_error")
  /\ lastCapturedToken' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput>>

UpstreamNon2xx ==
  /\ reqPhase = "upstream_inflight"
  /\ \E echoKey \in EchoPlaceholderKeys : UpstreamNon2xxWithEcho(echoKey)

(* Oversized 2xx JSON response (> maxPayloadBytes, airlock_proxy.go:849-858): streams raw bytes
   through without opaque token capture or placeholder rehydration. *)
UpstreamJsonOversized ==
  /\ reqPhase = "upstream_inflight"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none"
  /\ ClearRequestToIdle("resp_json_oversized")
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseLastOutput>>

(* 2xx JSON response (airlock_proxy.go:859-870): optionally captures opaque token kind k1 or k2
   into reqSession's opaqueTokenStore and rehydrates echoKey strictly from reqSession's live Vault. *)
UpstreamJsonResponseWith(echoKey, capKind) ==
  /\ reqPhase = "upstream_inflight"
  /\ echoKey \in EchoPlaceholderKeys /\ capKind \in OptOpaqueTokenKinds
  /\ IF capKind /= "none"
       THEN /\ opaqueTokState' = [SweepExpiredTokState(opaqueTokState) EXCEPT ![reqSession] = "live"]
            /\ opaqueTokSet' = [SweepExpiredTokSet(opaqueTokState, opaqueTokSet)
                                  EXCEPT ![reqSession] = @ \cup {capKind}]
            /\ lastCapturedToken' = capKind
       ELSE /\ opaqueTokState' = opaqueTokState
            /\ opaqueTokSet' = opaqueTokSet
            /\ lastCapturedToken' = "none"
  /\ IF echoKey = "none"
       THEN /\ lastRehydratedFrom' = "none"
            /\ lastRehydratedKey' = "none"
            /\ lastEchoKind' = "none"
            /\ ClearRequestToIdle("resp_json_clean")
       ELSE IF echoKey \in PlaceholderKeys /\ vaultState[reqSession] = "live" /\ echoKey \in vaultKeys[reqSession]
       THEN /\ lastRehydratedFrom' = reqSession
            /\ lastRehydratedKey' = echoKey
            /\ lastEchoKind' = "self"
            /\ ClearRequestToIdle("resp_json_rehydrated")
       ELSE /\ lastRehydratedFrom' = "none"
            /\ lastRehydratedKey' = "none"
            /\ lastEchoKind' = IF echoKey = "unknown" THEN "forged" ELSE "self"
            /\ ClearRequestToIdle("resp_json_opaque")
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, upstreamVars, sseLastOutput>>

UpstreamJsonResponse ==
  /\ reqPhase = "upstream_inflight"
  /\ \E echoKey \in EchoPlaceholderKeys, capKind \in OptOpaqueTokenKinds :
        UpstreamJsonResponseWith(echoKey, capKind)

(* Upstream returns 2xx text/event-stream (airlock_proxy.go:808-839,1059-1075).
   Outbound inspection attributes are settled and cleared upon entering inbound streaming;
   reqSession and reqProtocol remain active for Vault rehydration and protocol-specific SSE capture. *)
UpstreamSseStart ==
  /\ reqPhase = "upstream_inflight"
  /\ reqPhase' = "sse_streaming"
  /\ reqKind' = "none" /\ reqDefect' = "none" /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE /\ wireHasRawSecret' = FALSE
  /\ opaqueValidated' = FALSE /\ resolverInvoked' = FALSE /\ resolverChoice' = "none"
  /\ ssePending' = "none" /\ sseOpaquePending' = "none" /\ sseLastOutput' = "none"
  /\ lastCapturedToken' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqSession, reqProtocol, upstreamVars,
                 lastRehydratedFrom, lastRehydratedKey, lastEchoKind, lastOutcome>>

(* StreamRehydrator.Process (stream_rehydrator.go:71-130): while reqSession has a live Vault,
   retains incomplete trailing placeholder prefix (e.g. "{{EMAIL_") without emitting it yet. *)
SseChunkPartialPlaceholder ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "none"
  /\ vaultState[reqSession] = "live"
  /\ ssePending' = "partial"
  /\ sseLastOutput' = "prefix_held"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, inspectVars, upstreamVars,
                 sseOpaquePending, lastOutcome>>

(* StreamRehydrator.Process (stream_rehydrator.go:71-125): completes buffered placeholder across
   chunk boundary. Rehydrates strictly IFF echoKey is in reqSession's live Vault; otherwise emits
   literal placeholder text opaque. *)
SseChunkCompletePlaceholderWith(echoKey) ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "partial"
  /\ echoKey \in {"email_1", "secret_1", "unknown"}
  /\ ssePending' = "none"
  /\ lastCapturedToken' = "none"
  /\ IF echoKey \in PlaceholderKeys /\ vaultState[reqSession] = "live" /\ echoKey \in vaultKeys[reqSession]
       THEN /\ lastRehydratedFrom' = reqSession
            /\ lastRehydratedKey' = echoKey
            /\ lastEchoKind' = "self"
            /\ sseLastOutput' = "rehydrated"
       ELSE /\ lastRehydratedFrom' = "none"
            /\ lastRehydratedKey' = "none"
            /\ lastEchoKind' = IF echoKey = "unknown" THEN "forged" ELSE "self"
            /\ sseLastOutput' = "literal_placeholder"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, inspectVars, upstreamVars,
                 sseOpaquePending, lastOutcome>>

SseChunkCompletePlaceholder ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "partial"
  /\ \E echoKey \in {"email_1", "secret_1", "unknown"} : SseChunkCompletePlaceholderWith(echoKey)

(* OpenAI Chat/Responses SSE direct opaque token capture (airlock_opaque_tokens.go:657-664,737-749):
   records k1 directly on event dispatch ONLY for OpenAI wire protocols. *)
SseOpaqueDirectCapture ==
  /\ reqPhase = "sse_streaming"
  /\ reqProtocol = "openai"
  /\ opaqueTokState' = [SweepExpiredTokState(opaqueTokState) EXCEPT ![reqSession] = "live"]
  /\ opaqueTokSet' = [SweepExpiredTokSet(opaqueTokState, opaqueTokSet)
                        EXCEPT ![reqSession] = @ \cup {"k1"}]
  /\ lastCapturedToken' = "k1"
  /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none" /\ lastEchoKind' = "none"
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, reqPhase, reqAttrVars, inspectVars,
                 upstreamVars, ssePending, sseOpaquePending, lastOutcome>>

(* Anthropic SSE incremental opaque token buffering (airlock_opaque_tokens.go:667-710):
   content_block_start / signature_delta stages k2 without recording it yet. *)
SseOpaqueDeltaBuffer ==
  /\ reqPhase = "sse_streaming"
  /\ reqProtocol = "anthropic"
  /\ sseOpaquePending = "none"
  /\ sseOpaquePending' = "buffered"
  /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, inspectVars, upstreamVars,
                 ssePending, lastOutcome>>

(* opaqueTokenSSEObserver.markBlockTainted / taintActiveBlocks (airlock_opaque_tokens.go:783,885). *)
SseOpaqueBlockTaint ==
  /\ reqPhase = "sse_streaming"
  /\ reqProtocol = "anthropic"
  /\ sseOpaquePending = "buffered"
  /\ sseOpaquePending' = "tainted"
  /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none"
  /\ lastCapturedToken' = "none" /\ lastEchoKind' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, inspectVars, upstreamVars,
                 ssePending, lastOutcome>>

(* opaqueTokenSSEObserver.commitBlockIndex (airlock_opaque_tokens.go:902-925):
   content_block_stop records k2 ONLY if untainted; tainted blocks are discarded. *)
SseOpaqueBlockStopCommit ==
  /\ reqPhase = "sse_streaming"
  /\ reqProtocol = "anthropic"
  /\ sseOpaquePending \in {"buffered", "tainted"}
  /\ IF sseOpaquePending = "buffered"
       THEN /\ opaqueTokState' = [SweepExpiredTokState(opaqueTokState) EXCEPT ![reqSession] = "live"]
            /\ opaqueTokSet' = [SweepExpiredTokSet(opaqueTokState, opaqueTokSet)
                                  EXCEPT ![reqSession] = @ \cup {"k2"}]
            /\ lastCapturedToken' = "k2"
       ELSE /\ opaqueTokState' = opaqueTokState
            /\ opaqueTokSet' = opaqueTokSet
            /\ lastCapturedToken' = "none"
  /\ sseOpaquePending' = "none"
  /\ sseLastOutput' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none" /\ lastEchoKind' = "none"
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, reqPhase, reqAttrVars, inspectVars,
                 upstreamVars, ssePending, lastOutcome>>

(* SSERehydrator.Flush + opaqueTokenSSEObserver.Finish (stream_rehydrator.go:142,423;
   airlock_opaque_tokens.go:526-541):
   - On cleanEOF: flushes any partial placeholder prefix verbatim ("flushed_literal", never
     rehydrated), optionally dispatches a trailing complete OpenAI SSE event ONLY when
     reqProtocol = "openai" (flushDirectTok -> captures k1), and ALWAYS discards uncommitted
     Anthropic incremental blocks (never k2).
   - On abort (~cleanEOF): captures zero tokens and discards pending blocks. *)
SseFinishWith(cleanEOF, flushDirectTok) ==
  /\ reqPhase = "sse_streaming"
  /\ cleanEOF \in BOOLEAN /\ flushDirectTok \in BOOLEAN
  /\ (flushDirectTok => (cleanEOF /\ reqProtocol = "openai"))
  /\ IF flushDirectTok
       THEN /\ opaqueTokState' = [SweepExpiredTokState(opaqueTokState) EXCEPT ![reqSession] = "live"]
            /\ opaqueTokSet' = [SweepExpiredTokSet(opaqueTokState, opaqueTokSet)
                                  EXCEPT ![reqSession] = @ \cup {"k1"}]
            /\ lastCapturedToken' = "k1"
       ELSE /\ opaqueTokState' = opaqueTokState
            /\ opaqueTokSet' = opaqueTokSet
            /\ lastCapturedToken' = "none"
  /\ sseLastOutput' = IF cleanEOF /\ ssePending = "partial" THEN "flushed_literal" ELSE "none"
  /\ lastRehydratedFrom' = "none" /\ lastRehydratedKey' = "none" /\ lastEchoKind' = "none"
  /\ ClearRequestToIdle(IF cleanEOF THEN "resp_sse_done" ELSE "resp_sse_aborted")
  /\ UNCHANGED <<policyVars, vaultState, vaultKeys, reqCount, upstreamVars>>

SseFinish ==
  /\ reqPhase = "sse_streaming"
  /\ \E cleanEOF \in BOOLEAN, flushDirectTok \in BOOLEAN : SseFinishWith(cleanEOF, flushDirectTok)

(* Settled idle state: no request is wedged in inspection, ready_to_send, upstream, or SSE phases. *)
Quiescent ==
  /\ reqPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ VaultPurgeSecret \/ VaultPurgeOpaque \/ VaultExpire \/ VaultSweep \/ PolicyDowngradeAttempt
  \/ RequestArrive
  \/ BoundaryRejectTransport \/ BoundaryRejectMeta
  \/ ReadOnlyPassthrough \/ RejectUnsupportedProto
  \/ FramingReject \/ EarlyTrailerReject \/ DecodeAndScanPass
  \/ PolicyResolveDecision \/ PolicyBlockHighRisk \/ PolicyOrgRejectOverride \/ PolicyBlockUnrewritable
  \/ StrictRejectOpaquePayload \/ StrictRejectUntrustedToken
  \/ InspectAllowClean \/ InspectPseudonymizeMedium \/ InspectOwnerOverrideMask
  \/ LateTrailerReject \/ DispatchUpstream
  \/ UpstreamNon2xx \/ UpstreamJsonOversized \/ UpstreamJsonResponse \/ UpstreamSseStart
  \/ SseChunkPartialPlaceholder \/ SseChunkCompletePlaceholder
  \/ SseOpaqueDirectCapture \/ SseOpaqueDeltaBuffer \/ SseOpaqueBlockTaint
  \/ SseOpaqueBlockStopCommit \/ SseFinish
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety Properties & Invariants ---- *)

(* 1. Every upstream dispatch completes the full Strict gate:
      - Entering ready_to_send validates Strict opaque multimodal + exact kind/value/session
        token provenance under opaqueTokens.mu (inlined directly so mutating StrictOpaqueAllowed
        cannot weaken this property).
      - Incrementing upstreamCount is strictly either safe defect-free read-only pass-through
        or DispatchUpstream after passing scan, masking, Strict validation, and late-trailer guard. *)
StrictScanCompleteBeforeUpstream ==
  [][((reqPhase = "policy_eval" /\ reqPhase' = "ready_to_send") =>
        (/\ policyMode = "strict" /\ reqKind = "inference"
         /\ scanDone /\ reqSecret /= "unrewritable" /\ opaqueValidated'
         /\ (\/ reqOpaque = "none"
             \/ (reqOpaque = "tok_self_k1" /\ opaqueTokState[reqSession] = "live" /\ "k1" \in opaqueTokSet[reqSession])
             \/ (reqOpaque = "tok_self_k2" /\ opaqueTokState[reqSession] = "live" /\ "k2" \in opaqueTokSet[reqSession]))))
     /\ ((upstreamCount' > upstreamCount) =>
          (\/ (/\ reqPhase = "inspecting" /\ reqPhase' = "idle"
               /\ reqKind = "readonly" /\ reqDefect = "none")
           \/ (/\ reqPhase = "ready_to_send" /\ reqPhase' = "upstream_inflight"
               /\ policyMode = "strict" /\ reqKind = "inference" /\ reqDefect = "none"
               /\ scanDone /\ opaqueValidated /\ reqSecret /= "unrewritable"
               /\ ~wireHasRawSecret)))]_vars

(* 2. Zero raw secret egress: upstream NEVER receives raw secret bytes; every inference dispatch
      with a detected secret MUST have rewritten wireHasRawSecret = FALSE, and high-risk dispatch
      requires affirmative owner consent (resolverChoice = override_mask) with ~orgDisallowOverride. *)
ZeroRawSecretEgress ==
  /\ ~upstreamHasRawSecret
  /\ (reqPhase = "upstream_inflight" =>
        (reqSecret = "none"
         \/ (/\ ~wireHasRawSecret
             /\ rewrittenClean
             /\ reqSecret \in {"mutable_med", "mutable_high"}
             /\ (reqSecret = "mutable_high" =>
                   (resolverInvoked /\ resolverChoice = "override_mask" /\ ~orgDisallowOverride)))))

(* 3. Bounded session, key-ownership, and token-identity isolation:
      - Rehydration (2xx JSON, non-2xx JSON, or SSE) restores ONLY reqSession's own minted key
        while reqSession's Vault is live (never cross-session, wrong-key, purged, expired, or forged).
      - Capturing opaque token kind k occurs ONLY for reqSession via 2xx JSON, OpenAI SSE direct
        capture (k1), OpenAI SSE clean-EOF trailing flush (k1), or untainted Anthropic SSE
        content_block_stop (k2) -- never on non-2xx error, oversized JSON, tainted block, or abort. *)
SessionVaultAndTokenIsolation ==
  [][((((reqPhase = "upstream_inflight" /\ reqPhase' = "idle" /\ lastRehydratedFrom' /= "none")
        \/ (reqPhase = "sse_streaming" /\ ssePending = "partial" /\ ssePending' = "none"
            /\ lastRehydratedFrom' /= "none")
        \/ (lastRehydratedFrom' /= "none" /\ lastRehydratedFrom' /= lastRehydratedFrom))
          => (/\ lastRehydratedFrom' = reqSession
              /\ vaultState[reqSession] = "live"
              /\ lastRehydratedKey' \in PlaceholderKeys
              /\ lastRehydratedKey' \in vaultKeys[reqSession]
              /\ lastEchoKind' = "self")))
     /\ (\A s \in Sessions, k \in OpaqueTokenKinds :
           ((opaqueTokState'[s] = "live" /\ k \in opaqueTokSet'[s]
             /\ ~(opaqueTokState[s] = "live" /\ k \in opaqueTokSet[s]))
            \/ (lastCapturedToken' = k /\ s = reqSession
                /\ (lastCapturedToken' /= lastCapturedToken
                    \/ (reqPhase \in {"upstream_inflight", "sse_streaming"} /\ reqPhase' = "idle")))) =>
             (s = reqSession
              /\ (\/ (reqPhase = "upstream_inflight" /\ reqPhase' = "idle"
                      /\ lastOutcome' \in {"resp_json_clean", "resp_json_rehydrated", "resp_json_opaque"})
                  \/ (reqPhase = "sse_streaming" /\ reqPhase' = "sse_streaming"
                      /\ reqProtocol = "openai" /\ k = "k1" /\ sseOpaquePending' = sseOpaquePending)
                  \/ (reqPhase = "sse_streaming" /\ reqPhase' = "sse_streaming"
                      /\ reqProtocol = "anthropic" /\ k = "k2" /\ sseOpaquePending = "buffered" /\ sseOpaquePending' = "none")
                  \/ (reqPhase = "sse_streaming" /\ reqPhase' = "idle"
                      /\ reqProtocol = "openai" /\ k = "k1" /\ lastOutcome' = "resp_sse_done"))))]_vars

(* 4. Streaming SSE chunk-boundary, literal-output witness, and incremental-block safety:
      - Outside sse_streaming, no partial placeholder or uncommitted opaque token buffer leaks.
      - Holding a partial prefix requires live reqSession Vault and emits prefix_held.
      - SseFinish never rehydrates truncated partials, MUST flush truncated partials verbatim on
        clean EOF (flushed_literal, never dropped), captures zero tokens on abort, and never
        commits uncommitted Anthropic k2 blocks on clean EOF or abort. *)
SseStreamBoundarySafety ==
  [][((reqPhase' /= "sse_streaming") => (ssePending' = "none" /\ sseOpaquePending' = "none"))
     /\ ((ssePending = "none" /\ ssePending' = "partial") =>
           (reqPhase = "sse_streaming" /\ vaultState[reqSession] = "live" /\ sseLastOutput' = "prefix_held"))
     /\ ((reqPhase = "sse_streaming" /\ reqPhase' = "idle") =>
           (/\ lastRehydratedFrom' = "none"
            /\ lastRehydratedKey' = "none"
            /\ ((ssePending = "partial" /\ lastOutcome' = "resp_sse_done") =>
                  sseLastOutput' = "flushed_literal")
            /\ (lastOutcome' = "resp_sse_aborted" =>
                  (opaqueTokState' = opaqueTokState /\ opaqueTokSet' = opaqueTokSet
                   /\ lastCapturedToken' = "none"))
            /\ (lastOutcome' = "resp_sse_done" =>
                  (/\ (\A s \in Sessions : ("k2" \in opaqueTokSet'[s] => "k2" \in opaqueTokSet[s]))
                   /\ lastCapturedToken' /= "k2"
                   /\ (reqProtocol = "anthropic" =>
                         (opaqueTokState' = opaqueTokState /\ opaqueTokSet' = opaqueTokSet
                          /\ lastCapturedToken' = "none"))))))]_vars

(* 5. Organization-locked Strict mode monotonicity: personal downgrade attempts never weaken
      policyMode below strict. *)
StrictModeNeverDowngrades ==
  orgLocked => policyMode = "strict"

=============================================================================
