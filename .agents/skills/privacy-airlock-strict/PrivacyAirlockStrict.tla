----------------------- MODULE PrivacyAirlockStrict -----------------------
EXTENDS Integers

CONSTANTS MaxRequests

Sessions == {"s1", "s2"}
OptSessions == {"none", "s1", "s2"}
PolicyModes == {"strict", "standard", "off"}
VaultStates == {"empty", "live", "expired"}
OpaqueTokenStates == {"none", "live", "expired"}

ReqPhases == {
  "idle",
  "boundary_check",
  "proto_resolve",
  "framing_decode",
  "policy_eval",
  "strict_opaque_check",
  "upstream_inflight",
  "sse_streaming"
}

ReqKinds == {"none", "readonly", "unsupported_proto", "inference"}
ReqDefects == {
  "none",
  "boundary_transport",
  "boundary_meta",
  "framing_reject",
  "post_drain_trailer"
}
ReqSecrets == {"none", "mutable_med", "mutable_high", "unrewritable"}
ReqOpaques == {"none", "opaque_payload", "tok_self", "tok_other"}
SsePendingStates == {"none", "partial"}
SseOpaqueStates == {"none", "buffered", "tainted"}
EchoKinds == {"none", "self", "forged"}

Outcomes == {
  "none",
  "rejected_boundary",
  "rejected_proto",
  "passthrough_ok",
  "rejected_framing",
  "rejected_trailer",
  "blocked_policy",
  "blocked_org_override",
  "blocked_unrewritable",
  "rejected_opaque",
  "rejected_untrusted_token",
  "upstream_error",
  "resp_json_oversized",
  "resp_json_clean",
  "resp_json_rehydrated",
  "resp_json_opaque",
  "resp_sse_done",
  "resp_sse_aborted"
}

VARIABLES
  policyMode, orgLocked, orgDisallowOverride, downgradeAttempted,
  vaultSecret, opaqueToken,
  reqCount, reqPhase, reqSession, reqKind, reqDefect, reqSecret, reqOpaque,
  scanDone, rewrittenClean,
  upstreamCount, upstreamHasRawSecret,
  ssePending, sseOpaquePending,
  lastRehydratedFrom, lastEchoKind, lastOutcome

vars == <<
  policyMode, orgLocked, orgDisallowOverride, downgradeAttempted,
  vaultSecret, opaqueToken,
  reqCount, reqPhase, reqSession, reqKind, reqDefect, reqSecret, reqOpaque,
  scanDone, rewrittenClean,
  upstreamCount, upstreamHasRawSecret,
  ssePending, sseOpaquePending,
  lastRehydratedFrom, lastEchoKind, lastOutcome
>>

policyVars == <<policyMode, orgLocked, orgDisallowOverride, downgradeAttempted>>
vaultVars == <<vaultSecret, opaqueToken>>
reqAttrVars == <<reqSession, reqKind, reqDefect, reqSecret, reqOpaque>>
scanVars == <<scanDone, rewrittenClean>>
upstreamVars == <<upstreamCount, upstreamHasRawSecret>>
sseVars == <<ssePending, sseOpaquePending>>
resultVars == <<lastRehydratedFrom, lastEchoKind, lastOutcome>>

Active == reqCount < MaxRequests \/ reqPhase /= "idle"

OtherSession(s) == IF s = "s1" THEN "s2" ELSE "s1"

(* Mirrors Vault.sweepExpiredLocked (vault.go:367) called on GetOrCreatePlaceholder (L115). *)
SweepExpiredSecrets(vs) ==
  [s \in Sessions |-> IF vs[s] = "expired" THEN "empty" ELSE vs[s]]

(* Mirrors opaqueTokenStore.sweepExpiredLocked (airlock_opaque_tokens.go:206) called on record (L108). *)
SweepExpiredTokens(ot) ==
  [s \in Sessions |-> IF ot[s] = "expired" THEN "none" ELSE ot[s]]

(* Mirrors opaqueTokenStore.has lazy per-session TTL eviction (airlock_opaque_tokens.go:158-162). *)
CheckOpaqueHas(ot, s) ==
  [ot EXCEPT ![s] = IF ot[s] = "expired" THEN "none" ELSE ot[s]]

(* Valid factored request shapes covering all Airlock transport, framing, policy, and Strict gates. *)
ValidRequestParams(s, kind, defect, secret, opaque) ==
  /\ s \in Sessions
  /\ kind \in {"readonly", "unsupported_proto", "inference"}
  /\ \/ /\ kind = "readonly"
        /\ defect \in {"none", "boundary_transport", "boundary_meta"}
        /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "unsupported_proto"
        /\ defect = "none" /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "inference"
        /\ defect \in {"boundary_transport", "boundary_meta", "framing_reject", "post_drain_trailer"}
        /\ secret = "none" /\ opaque = "none"
     \/ /\ kind = "inference"
        /\ defect = "none"
        /\ secret \in {"none", "mutable_med", "mutable_high"}
        /\ opaque \in ReqOpaques
     \/ /\ kind = "inference"
        /\ defect = "none"
        /\ secret = "unrewritable"
        /\ opaque = "none"

(*
 * Grounded line-for-line in:
 * - apps/computer/local-daemon/internal/privacy/airlock_proxy.go
 * - apps/computer/local-daemon/internal/privacy/airlock_http_boundary.go
 * - apps/computer/local-daemon/internal/privacy/airlock_query_guard.go
 * - apps/computer/local-daemon/internal/privacy/airlock_json_strict.go
 * - apps/computer/local-daemon/internal/privacy/airlock_content_slots.go
 * - apps/computer/local-daemon/internal/privacy/airlock_multimodal_strict.go
 * - apps/computer/local-daemon/internal/privacy/airlock_strict_opaque_tree.go
 * - apps/computer/local-daemon/internal/privacy/airlock_strict_encoded_scan.go
 * - apps/computer/local-daemon/internal/privacy/airlock_data_uri_sanitize.go
 * - apps/computer/local-daemon/internal/privacy/airlock_opaque_tokens.go
 * - apps/computer/local-daemon/internal/privacy/airlock_3187_helpers.go
 * - apps/computer/local-daemon/internal/privacy/airlock_3187_binary_zw_helpers.go
 * - apps/computer/local-daemon/internal/privacy/policy.go
 * - apps/computer/local-daemon/internal/privacy/org_regex.go
 * - apps/computer/local-daemon/internal/privacy/vault.go
 * - apps/computer/local-daemon/internal/privacy/stream_rehydrator.go
 * - apps/computer/local-daemon/internal/localmodels/byok_proxy.go
 * - apps/computer/local-daemon/internal/localmodels/external_gateway_proxy.go
 *)

Init ==
  /\ policyMode = "strict"
  /\ orgLocked = TRUE
  /\ orgDisallowOverride \in BOOLEAN
  /\ downgradeAttempted = FALSE
  /\ vaultSecret = [s \in Sessions |-> "empty"]
  /\ opaqueToken = [s \in Sessions |-> "none"]
  /\ reqCount = 0
  /\ reqPhase = "idle"
  /\ reqSession = "none" /\ reqKind = "none" /\ reqDefect = "none"
  /\ reqSecret = "none" /\ reqOpaque = "none"
  /\ scanDone = FALSE /\ rewrittenClean = FALSE
  /\ upstreamCount = 0 /\ upstreamHasRawSecret = FALSE
  /\ ssePending = "none" /\ sseOpaquePending = "none"
  /\ lastRehydratedFrom = "none" /\ lastEchoKind = "none" /\ lastOutcome = "none"

(* ---- Asynchronous Vault & Org-Policy Lifecycle Actions ---- *)

(* Vault.Purge(s) (vault.go:264; ExternalGatewayProxy.revokeToken -> purgeVaultSessions L594,625):
   immediately clears both placeholder mappings and captured opaque tokens for session s. *)
VaultPurgeFor(s) ==
  /\ Active /\ s \in Sessions
  /\ (vaultSecret[s] /= "empty" \/ opaqueToken[s] /= "none")
  /\ vaultSecret' = [vaultSecret EXCEPT ![s] = "empty"]
  /\ opaqueToken' = [opaqueToken EXCEPT ![s] = "none"]
  /\ UNCHANGED <<policyVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

VaultPurge ==
  /\ Active
  /\ \E s \in Sessions : VaultPurgeFor(s)

(* Wall clock advances past SessionTTL (vault.go:346, airlock_opaque_tokens.go:158):
   placeholder vault and opaqueTokenStore track lastAccessed independently, so either or
   both can expire for session s. *)
VaultExpireFor(s, target) ==
  /\ Active /\ s \in Sessions /\ target \in {"secret", "opaque", "both"}
  /\ \/ /\ target = "secret" /\ vaultSecret[s] = "live"
        /\ vaultSecret' = [vaultSecret EXCEPT ![s] = "expired"]
        /\ opaqueToken' = opaqueToken
     \/ /\ target = "opaque" /\ opaqueToken[s] = "live"
        /\ vaultSecret' = vaultSecret
        /\ opaqueToken' = [opaqueToken EXCEPT ![s] = "expired"]
     \/ /\ target = "both" /\ vaultSecret[s] = "live" /\ opaqueToken[s] = "live"
        /\ vaultSecret' = [vaultSecret EXCEPT ![s] = "expired"]
        /\ opaqueToken' = [opaqueToken EXCEPT ![s] = "expired"]
  /\ UNCHANGED <<policyVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

VaultExpire ==
  /\ Active
  /\ \E s \in Sessions, target \in {"secret", "opaque", "both"} : VaultExpireFor(s, target)

(* Vault.SweepExpired() (vault.go:287): evicts all expired placeholder and opaque-token sessions. *)
VaultSweep ==
  /\ Active
  /\ \E s \in Sessions : vaultSecret[s] = "expired" \/ opaqueToken[s] = "expired"
  /\ vaultSecret' = SweepExpiredSecrets(vaultSecret)
  /\ opaqueToken' = SweepExpiredTokens(opaqueToken)
  /\ UNCHANGED <<policyVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

(* PolicyEngine.UpdatePersonalConfig / ValidatePersonalPolicyUpdate (org_regex.go:845,1027)
   and UpdateConfig -> mergePolicyConfigWithLock (policy.go:127): attempting to downgrade
   below an org-locked Strict floor fails closed and preserves policyMode = "strict". *)
PolicyDowngradeAttempt ==
  /\ Active /\ ~downgradeAttempted
  /\ downgradeAttempted' = TRUE
  /\ policyMode' = IF orgLocked THEN "strict" ELSE "off"
  /\ UNCHANGED <<orgLocked, orgDisallowOverride, vaultVars, reqCount, reqPhase,
                 reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

(* ---- Outbound Request Admission & Inspection Pipeline ---- *)

(* Request enters AirlockRoundTripper.RoundTrip / AirlockHandler.ServeHTTP (airlock_proxy.go:731,910)
   with server-resolved trusted session s (resolveSessionID ignores client X-Linger-Privacy-Session). *)
RequestArriveWithParams(s, kind, defect, secret, opaque) ==
  /\ reqPhase = "idle" /\ reqCount < MaxRequests
  /\ ValidRequestParams(s, kind, defect, secret, opaque)
  /\ reqCount' = reqCount + 1
  /\ reqPhase' = "boundary_check"
  /\ reqSession' = s /\ reqKind' = kind /\ reqDefect' = defect
  /\ reqSecret' = secret /\ reqOpaque' = opaque
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ ssePending' = "none" /\ sseOpaquePending' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, upstreamVars>>

RequestArrive ==
  /\ reqPhase = "idle" /\ reqCount < MaxRequests
  /\ \E s \in Sessions, kind \in {"readonly", "unsupported_proto", "inference"},
        defect \in ReqDefects, secret \in ReqSecrets, opaque \in ReqOpaques :
        RequestArriveWithParams(s, kind, defect, secret, opaque)

(* guardHTTPBoundary (airlock_http_boundary.go:420-476) and PrepareServerRequest (L171-225):
   rejects Upgrade (403, Connection: close), declared Trailer (403, Connection: close),
   non-POST on inference endpoints (405), framed/non-empty read-only body (403), and
   Content-Encoding on read-only methods (415) with zero upstream dispatch. *)
BoundaryRejectTransport ==
  /\ reqPhase = "boundary_check"
  /\ reqDefect = "boundary_transport"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "rejected_boundary"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* guardHTTPBoundary (airlock_http_boundary.go:444,477-484): rejects oversized, malformed,
   sensitive, or Strict-opaque URL path, query string (>3 percent layers, malformed query
   data: URI, oversized base64), or request headers (duplicate CT on read-only, disallowed
   CT params, sensitive/opaque headers) with zero upstream dispatch. *)
BoundaryRejectMeta ==
  /\ reqPhase = "boundary_check"
  /\ reqDefect = "boundary_meta"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "rejected_boundary"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* guardHTTPBoundary succeeds when no transport or path/query/header boundary defect exists. *)
BoundaryPass ==
  /\ reqPhase = "boundary_check"
  /\ reqDefect \notin {"boundary_transport", "boundary_meta"}
  /\ reqPhase' = "proto_resolve"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

(* resolveWireProtocol == ProtocolUnknown + isSafeReadOnlyMethod (airlock_proxy.go:749-752,923-926):
   forwards empty-body read-only request (GET/HEAD/OPTIONS on non-inference path) via
   clonePassthroughRequest after passing all boundary checks. *)
ReadOnlyPassthrough ==
  /\ reqPhase = "proto_resolve"
  /\ reqKind = "readonly"
  /\ upstreamCount' = upstreamCount + 1
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "passthrough_ok"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamHasRawSecret, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* rejectUnsupportedProtocol (airlock_proxy.go:698-728,753-755,927-930): fails closed (403)
   on non-read-only requests targeting unsupported wire protocols (e.g. Gemini /v1beta/...). *)
RejectUnsupportedProto ==
  /\ reqPhase = "proto_resolve"
  /\ reqKind = "unsupported_proto"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "rejected_proto"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* resolveWireProtocol matches OpenAI Chat, OpenAI Responses, or Anthropic Messages POST. *)
ProtoResolvedInference ==
  /\ reqPhase = "proto_resolve"
  /\ reqKind = "inference"
  /\ reqPhase' = "framing_decode"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

(* inspectAndRewriteRequest (airlock_proxy.go:335-399): fails closed on Content-Encoding (415),
   duplicate Content-Type (403 + Connection: close), non-JSON / disallowed-param Content-Type (415),
   nil body (400), oversized body > maxPayloadBytes (413), or malformed / non-object / trailing /
   depth>512 JSON (400). *)
FramingReject ==
  /\ reqPhase = "framing_decode"
  /\ reqDefect = "framing_reject"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "rejected_framing"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* inspectAndRewriteRequest (airlock_proxy.go:383) and RoundTrip (L763): rejects undeclared
   HTTP/1.1 chunked trailers and HTTP/2 trailing headers detected after body drain (403,
   Connection: close) with zero upstream dispatch (PR #3229 B2). *)
PostDrainTrailerReject ==
  /\ reqPhase = "framing_decode"
  /\ reqDefect = "post_drain_trailer"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ lastOutcome' = "rejected_trailer"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, scanVars, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* decodeStrictJSONObject + collectPromptSlots (with shadowed duplicate-key strings, nested JSON,
   base64/data-URI/ZW/number views, and opaqueTokenStore.has provenance lookup) + HybridDetector
   + OrgLock + PolicyEngine.Evaluate (airlock_proxy.go:390-450). *)
DecodeAndScanPass ==
  /\ reqPhase = "framing_decode"
  /\ reqDefect = "none"
  /\ reqPhase' = "policy_eval"
  /\ scanDone' = TRUE
  /\ opaqueToken' =
       IF reqOpaque \in {"tok_self", "tok_other"}
         THEN CheckOpaqueHas(opaqueToken, reqSession)
         ELSE opaqueToken
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, reqAttrVars, rewrittenClean,
                 upstreamVars, sseVars, resultVars>>

(* PolicyEngine.Evaluate -> ActionAllow when zero protected findings exist (policy.go:142). *)
PolicyAllowClean ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "none"
  /\ reqPhase' = "strict_opaque_check"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, scanVars, upstreamVars, sseVars, resultVars>>

(* PolicyEngine.Evaluate -> ActionPseudonymize on medium-risk finding in mutable slot:
   pseudonymizeFilteredSlots (airlock_proxy.go:502) mints session-scoped placeholder in Vault. *)
PolicyPseudonymizeMedium ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_med"
  /\ vaultSecret' = [SweepExpiredSecrets(vaultSecret) EXCEPT ![reqSession] = "live"]
  /\ rewrittenClean' = TRUE
  /\ reqPhase' = "strict_opaque_check"
  /\ UNCHANGED <<policyVars, opaqueToken, reqCount, reqAttrVars, scanDone, upstreamVars, sseVars, resultVars>>

(* PolicyEngine.Evaluate -> ActionBlock on high/critical finding in Strict mode (policy.go:296)
   with no DecisionResolver, DecisionAbort, or DecisionFallbackLocal -> 403/428, 0 upstream. *)
PolicyBlockHighRisk ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastOutcome' = "blocked_policy"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* PolicyEngine.ApplyDecision (policy.go:237-263): when org policy sets DisallowCloudOverride,
   an owner DecisionPseudonymizeAndSend attempt is rejected fail-closed -> ActionBlock. *)
PolicyOrgRejectOverride ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ orgDisallowOverride
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastOutcome' = "blocked_org_override"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* Authenticated DecisionResolver selects DecisionPseudonymizeAndSend when ~orgDisallowOverride
   (airlock_proxy.go:454-496, policy.go:265-272; client X-Linger-Privacy-Decision header ignored):
   masks the high-risk secret in mutable slot into reqSession's Vault before dispatch. *)
PolicyOwnerOverrideMask ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "mutable_high"
  /\ ~orgDisallowOverride
  /\ vaultSecret' = [SweepExpiredSecrets(vaultSecret) EXCEPT ![reqSession] = "live"]
  /\ rewrittenClean' = TRUE
  /\ reqPhase' = "strict_opaque_check"
  /\ UNCHANGED <<policyVars, opaqueToken, reqCount, reqAttrVars, scanDone, upstreamVars, sseVars, resultVars>>

(* Unrewritable-slot fail-closed guard (airlock_proxy.go:493-499): whenever a detected finding
   resides in a read-only / decoded slot (slot.set == nil, e.g. decoded base64, data: URI, or
   immutable metadata), ActionPseudonymize upgrades to ActionBlock BEFORE mutating Vault. *)
PolicyBlockUnrewritable ==
  /\ reqPhase = "policy_eval"
  /\ reqSecret = "unrewritable"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastOutcome' = "blocked_unrewritable"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* findOpaqueMultimodalField (airlock_proxy.go:504-513): in Strict mode, blocks opaque
   multimodal payloads, binary base64, image_generation_call.result, strict opaque data: URIs,
   oversized base64 (>2 MiB or >256 candidates), nested JSON depth >4, and encoding depth >4. *)
StrictRejectOpaquePayload ==
  /\ reqPhase = "strict_opaque_check"
  /\ policyMode = "strict"
  /\ reqOpaque = "opaque_payload"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastOutcome' = "rejected_opaque"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* findOpaqueMultimodalField -> checkOpaqueTokensOnMap (airlock_strict_opaque_tree.go:408):
   in Strict mode, blocks forged, cross-session (tok_other), purged, expired, or uncommitted
   opaque reasoning tokens (redacted_thinking.data, encrypted_content, signature, etc.). *)
StrictRejectUntrustedToken ==
  /\ reqPhase = "strict_opaque_check"
  /\ policyMode = "strict"
  /\ (reqOpaque = "tok_other" \/ (reqOpaque = "tok_self" /\ opaqueToken[reqSession] /= "live"))
  /\ opaqueToken' = CheckOpaqueHas(opaqueToken, reqSession)
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastOutcome' = "rejected_untrusted_token"
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, upstreamVars, sseVars,
                 lastRehydratedFrom, lastEchoKind>>

(* sanitizeNonStrictDataURIs + encodeCanonicalJSON + cloneRewrittenRequest + next.RoundTrip
   (airlock_proxy.go:510-523,788): dispatches canonical rewritten bytes upstream only after
   passing framing, scan, masking, and Strict opaque/token provenance checks. *)
StrictPassAndDispatch ==
  /\ reqPhase = "strict_opaque_check"
  /\ scanDone
  /\ (reqSecret /= "none" => rewrittenClean)
  /\ (policyMode = "strict" =>
        (reqOpaque = "none" \/ (reqOpaque = "tok_self" /\ opaqueToken[reqSession] = "live")))
  /\ reqPhase' = "upstream_inflight"
  /\ upstreamCount' = upstreamCount + 1
  /\ upstreamHasRawSecret' = (upstreamHasRawSecret \/ (reqSecret /= "none" /\ ~rewrittenClean))
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, scanVars, sseVars, resultVars>>

(* ---- Inbound Upstream Response, Token Capture & Rehydration ---- *)

(* Upstream transport error or non-2xx HTTP status (airlock_proxy.go:788-806,1063,1136):
   never captures opaque tokens from error responses. *)
UpstreamError ==
  /\ reqPhase = "upstream_inflight"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastRehydratedFrom' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "upstream_error"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars>>

(* Oversized 2xx JSON response (> maxPayloadBytes, airlock_proxy.go:847-856): streams raw
   bytes through without buffering OOM, opaque token capture, or placeholder rehydration. *)
UpstreamJsonOversized ==
  /\ reqPhase = "upstream_inflight"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastRehydratedFrom' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "resp_json_oversized"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars, sseVars>>

(* 2xx JSON response with no placeholder echoed (airlock_proxy.go:858-870): optionally
   captures an upstream opaque reasoning token into reqSession's opaqueTokenStore. *)
UpstreamJsonCleanWithCapture(capTok) ==
  /\ reqPhase = "upstream_inflight" /\ capTok \in BOOLEAN
  /\ opaqueToken' =
       IF capTok
         THEN [SweepExpiredTokens(opaqueToken) EXCEPT ![reqSession] = "live"]
         ELSE opaqueToken
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ lastRehydratedFrom' = "none" /\ lastEchoKind' = "none" /\ lastOutcome' = "resp_json_clean"
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, upstreamVars, sseVars>>

UpstreamJsonClean ==
  /\ reqPhase = "upstream_inflight"
  /\ \E capTok \in BOOLEAN : UpstreamJsonCleanWithCapture(capTok)

(* 2xx JSON response echoing a placeholder belonging to reqSession (airlock_proxy.go:631-668):
   restores reqSession's raw secret IFF vaultSecret[reqSession] = "live"; if purged or expired
   while upstream was in flight, leaves the placeholder verbatim opaque. *)
UpstreamJsonEchoSelfWithCapture(capTok) ==
  /\ reqPhase = "upstream_inflight" /\ capTok \in BOOLEAN
  /\ opaqueToken' =
       IF capTok
         THEN [SweepExpiredTokens(opaqueToken) EXCEPT ![reqSession] = "live"]
         ELSE opaqueToken
  /\ IF vaultSecret[reqSession] = "live"
       THEN /\ lastRehydratedFrom' = reqSession
            /\ lastOutcome' = "resp_json_rehydrated"
       ELSE /\ lastRehydratedFrom' = "none"
            /\ lastOutcome' = "resp_json_opaque"
  /\ lastEchoKind' = "self"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, upstreamVars, sseVars>>

UpstreamJsonEchoSelf ==
  /\ reqPhase = "upstream_inflight"
  /\ \E capTok \in BOOLEAN : UpstreamJsonEchoSelfWithCapture(capTok)

(* 2xx JSON response echoing a forged, unknown, or other-session placeholder: Vault.Lookup
   scopes strictly to reqSession, so unknown/cross-session tokens ALWAYS remain opaque. *)
UpstreamJsonEchoForgedWithCapture(capTok) ==
  /\ reqPhase = "upstream_inflight" /\ capTok \in BOOLEAN
  /\ opaqueToken' =
       IF capTok
         THEN [SweepExpiredTokens(opaqueToken) EXCEPT ![reqSession] = "live"]
         ELSE opaqueToken
  /\ lastRehydratedFrom' = "none"
  /\ lastEchoKind' = "forged"
  /\ lastOutcome' = "resp_json_opaque"
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, upstreamVars, sseVars>>

UpstreamJsonEchoForged ==
  /\ reqPhase = "upstream_inflight"
  /\ \E capTok \in BOOLEAN : UpstreamJsonEchoForgedWithCapture(capTok)

(* Upstream returns 2xx text/event-stream (airlock_proxy.go:808-839,1059-1075). *)
UpstreamSseStart ==
  /\ reqPhase = "upstream_inflight"
  /\ reqPhase' = "sse_streaming"
  /\ ssePending' = "none" /\ sseOpaquePending' = "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqAttrVars, scanVars, upstreamVars, resultVars>>

(* StreamRehydrator.Process (stream_rehydrator.go:71-130): while reqSession holds a live Vault
   session, holds an incomplete trailing placeholder prefix (e.g. "{{EMAIL_") in pending. *)
SseChunkPartialPlaceholder ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "none"
  /\ vaultSecret[reqSession] = "live"
  /\ ssePending' = "partial"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars,
                 sseOpaquePending, resultVars>>

(* StreamRehydrator.Process (stream_rehydrator.go:71-125): completes a buffered placeholder
   across chunk boundaries. Restores reqSession's secret IFF isSelf /\ vaultSecret[reqSession] = "live";
   if forged or if VaultPurge/VaultExpire ran mid-stream, emits the literal placeholder opaque. *)
SseChunkCompletePlaceholderWithKind(isSelf) ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "partial"
  /\ isSelf \in BOOLEAN
  /\ ssePending' = "none"
  /\ lastEchoKind' = IF isSelf THEN "self" ELSE "forged"
  /\ lastRehydratedFrom' =
       IF isSelf /\ vaultSecret[reqSession] = "live" THEN reqSession ELSE "none"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars,
                 sseOpaquePending, lastOutcome>>

SseChunkCompletePlaceholder ==
  /\ reqPhase = "sse_streaming"
  /\ ssePending = "partial"
  /\ \E isSelf \in BOOLEAN : SseChunkCompletePlaceholderWithKind(isSelf)

(* opaqueTokenSSEObserver.processAnthropicFrame (airlock_opaque_tokens.go:667-710):
   content_block_start / signature_delta buffers an opaque token without recording it yet. *)
SseOpaqueDeltaBuffer ==
  /\ reqPhase = "sse_streaming"
  /\ sseOpaquePending = "none"
  /\ sseOpaquePending' = "buffered"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars,
                 ssePending, resultVars>>

(* opaqueTokenSSEObserver.markBlockTainted / taintActiveBlocks (airlock_opaque_tokens.go:783,885):
   oversized SSE line/event or signature accumulation limit taints the pending block. *)
SseOpaqueBlockTaint ==
  /\ reqPhase = "sse_streaming"
  /\ sseOpaquePending = "buffered"
  /\ sseOpaquePending' = "tainted"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars,
                 ssePending, resultVars>>

(* opaqueTokenSSEObserver.commitBlockIndex (airlock_opaque_tokens.go:902-925):
   content_block_stop records buffered token into reqSession's opaqueTokenStore ONLY if untainted;
   tainted blocks are discarded without mutating opaqueTokenStore. *)
SseOpaqueBlockStopCommit ==
  /\ reqPhase = "sse_streaming"
  /\ sseOpaquePending \in {"buffered", "tainted"}
  /\ opaqueToken' =
       IF sseOpaquePending = "buffered"
         THEN [SweepExpiredTokens(opaqueToken) EXCEPT ![reqSession] = "live"]
         ELSE opaqueToken
  /\ sseOpaquePending' = "none"
  /\ UNCHANGED <<policyVars, vaultSecret, reqCount, reqPhase, reqAttrVars, scanVars, upstreamVars,
                 ssePending, resultVars>>

(* SSERehydrator.Flush + opaqueTokenSSEObserver.Finish (stream_rehydrator.go:142,423;
   airlock_opaque_tokens.go:526): flushes any partial placeholder prefix verbatim (never
   rehydrating) and discards any uncommitted opaque block without recording it. *)
SseFinishWithEOF(cleanEOF) ==
  /\ reqPhase = "sse_streaming" /\ cleanEOF \in BOOLEAN
  /\ reqPhase' = "idle"
  /\ reqSession' = "none" /\ reqKind' = "none" /\ reqDefect' = "none"
  /\ reqSecret' = "none" /\ reqOpaque' = "none"
  /\ scanDone' = FALSE /\ rewrittenClean' = FALSE
  /\ ssePending' = "none" /\ sseOpaquePending' = "none"
  /\ lastRehydratedFrom' = "none" /\ lastEchoKind' = "none"
  /\ lastOutcome' = IF cleanEOF THEN "resp_sse_done" ELSE "resp_sse_aborted"
  /\ UNCHANGED <<policyVars, vaultVars, reqCount, upstreamVars>>

SseFinish ==
  /\ reqPhase = "sse_streaming"
  /\ \E cleanEOF \in BOOLEAN : SseFinishWithEOF(cleanEOF)

(* Settled idle state: no request is wedged in inspection, upstream, or SSE streaming phases. *)
Quiescent ==
  /\ reqPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ VaultPurge \/ VaultExpire \/ VaultSweep \/ PolicyDowngradeAttempt
  \/ RequestArrive
  \/ BoundaryRejectTransport \/ BoundaryRejectMeta \/ BoundaryPass
  \/ ReadOnlyPassthrough \/ RejectUnsupportedProto \/ ProtoResolvedInference
  \/ FramingReject \/ PostDrainTrailerReject \/ DecodeAndScanPass
  \/ PolicyAllowClean \/ PolicyPseudonymizeMedium \/ PolicyBlockHighRisk
  \/ PolicyOrgRejectOverride \/ PolicyOwnerOverrideMask \/ PolicyBlockUnrewritable
  \/ StrictRejectOpaquePayload \/ StrictRejectUntrustedToken \/ StrictPassAndDispatch
  \/ UpstreamError \/ UpstreamJsonOversized
  \/ UpstreamJsonClean \/ UpstreamJsonEchoSelf \/ UpstreamJsonEchoForged \/ UpstreamSseStart
  \/ SseChunkPartialPlaceholder \/ SseChunkCompletePlaceholder
  \/ SseOpaqueDeltaBuffer \/ SseOpaqueBlockTaint \/ SseOpaqueBlockStopCommit \/ SseFinish
  \/ Quiescent

Spec == Init /\ [][Next]_vars

(* ---- Safety Properties & Invariants ---- *)

(* 1. Every upstream dispatch completes the full Strict gate:
      - Inference dispatches MUST pass boundary, framing, post-drain trailer, decode/scan,
        policy evaluation, and Strict opaque/token provenance checks.
      - Read-only pass-through MUST pass boundary checks with zero defect.
      - Unsupported protocols, defect requests, unrewritable slots, and unverified opaque
        payloads NEVER increment upstreamCount. *)
StrictScanCompleteBeforeUpstream ==
  [][(upstreamCount' > upstreamCount) =>
       (\/ (/\ reqPhase = "proto_resolve" /\ reqPhase' = "idle"
            /\ reqKind = "readonly" /\ reqDefect = "none")
        \/ (/\ reqPhase = "strict_opaque_check" /\ reqPhase' = "upstream_inflight"
            /\ policyMode = "strict" /\ reqKind = "inference" /\ reqDefect = "none"
            /\ scanDone /\ reqSecret /= "unrewritable"
            /\ (reqOpaque = "none" \/ (reqOpaque = "tok_self" /\ opaqueToken[reqSession] = "live"))))]_vars

(* 2. Zero raw secret egress: upstream NEVER receives raw secret bytes; every inference dispatch
      carrying a detected secret MUST have masked it into reqSession's live Vault (and high-risk
      override MUST respect ~orgDisallowOverride). *)
ZeroRawSecretEgress ==
  /\ ~upstreamHasRawSecret
  /\ (reqPhase = "upstream_inflight" =>
        (reqSecret = "none" \/ (rewrittenClean /\ reqSecret \in {"mutable_med", "mutable_high"}
                                /\ (reqSecret = "mutable_high" => ~orgDisallowOverride))))

(* 3. Cross-session & lifecycle isolation for both Vault placeholders and opaque reasoning tokens:
      - Rehydration restores ONLY reqSession's own secret when reqSession's Vault is live and the
        echoed placeholder is a genuine self placeholder (never cross-session, purged, expired,
        or forged).
      - Capturing an opaque reasoning token occurs ONLY for reqSession on a 2xx JSON response or
        an untainted Anthropic SSE content_block_stop (never on upstream error, oversized JSON,
        tainted block, or uncommitted stream abort/finish). *)
SessionVaultAndTokenIsolation ==
  [][((((lastRehydratedFrom' /= "none" /\ lastRehydratedFrom' /= lastRehydratedFrom)
        \/ (reqPhase = "upstream_inflight" /\ reqPhase' = "idle" /\ lastRehydratedFrom' /= "none")
        \/ (reqPhase = "sse_streaming" /\ ssePending = "partial" /\ ssePending' = "none" /\ lastRehydratedFrom' /= "none"))
          => (lastRehydratedFrom' = reqSession /\ vaultSecret[reqSession] = "live" /\ lastEchoKind' = "self")))
     /\ (\A s \in Sessions :
           (opaqueToken'[s] = "live" /\ opaqueToken[s] /= "live") =>
             (s = reqSession
              /\ (\/ (reqPhase = "upstream_inflight" /\ reqPhase' = "idle"
                      /\ lastOutcome' \in {"resp_json_clean", "resp_json_rehydrated", "resp_json_opaque"})
                  \/ (reqPhase = "sse_streaming" /\ reqPhase' = "sse_streaming"
                      /\ sseOpaquePending = "buffered" /\ sseOpaquePending' = "none"))))]_vars

(* 4. Streaming SSE chunk-boundary and incremental-block safety:
      - Outside sse_streaming, no partial placeholder or uncommitted opaque token buffer leaks.
      - Entering ssePending = "partial" requires a live session Vault.
      - SseFinish never rehydrates a truncated partial prefix and never records an uncommitted
        opaque token block. *)
SseStreamBoundarySafety ==
  [][((reqPhase' /= "sse_streaming") => (ssePending' = "none" /\ sseOpaquePending' = "none"))
     /\ ((ssePending = "none" /\ ssePending' = "partial") =>
           (reqPhase = "sse_streaming" /\ vaultSecret[reqSession] = "live"))
     /\ ((reqPhase = "sse_streaming" /\ reqPhase' = "idle") =>
           (lastRehydratedFrom' = "none" /\ opaqueToken' = opaqueToken))]_vars

(* 5. Organization-locked Strict mode monotonicity: personal downgrade attempts never weaken
      policyMode below strict. *)
StrictModeNeverDowngrades ==
  orgLocked => policyMode = "strict"

=============================================================================
