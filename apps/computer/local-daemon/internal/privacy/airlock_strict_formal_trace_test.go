//go:build formal_trace

package privacy

import (
	"fmt"
	"math/rand/v2"
	"os"
	"testing"
	"time"
)

func TestPrivacyAirlockStrictFormalTrace(t *testing.T) {
	outDir := os.Getenv("PRIVACY_AIRLOCK_FORMAL_TRACE_DIR")
	if outDir == "" {
		outDir = t.TempDir()
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", outDir, err)
	}

	curated := []struct {
		name string
		fn   func(*testing.T) []airlockTraceStep
	}{
		{"01_readonly_passthrough_clean", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", useHandler: true})
			h.record("Quiescent")
			return h.steps
		}},
		{"02_boundary_reject_upgrade_and_declared_trailer", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "upgrade"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "declared_trailer", useHandler: true})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_transport", defectVariant: "readonly_body"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_transport", defectVariant: "readonly_encoding"})
			return h.steps
		}},
		{"03_boundary_reject_method_and_meta_vectors", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_transport", defectVariant: "method_not_allowed"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly", defect: "boundary_meta", defectVariant: "sensitive_path"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_meta", defectVariant: "query_depth"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "readonly", defect: "boundary_meta", defectVariant: "query_dup_base64"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "readonly", defect: "boundary_meta", defectVariant: "readonly_dup_ct"})
			return h.steps
		}},
		{"04_boundary_reject_sensitive_header_query_and_ct_param", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_meta", defectVariant: "sensitive_header"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "boundary_meta", defectVariant: "sensitive_query", useHandler: true})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "boundary_meta", defectVariant: "disallowed_ct_param"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "boundary_meta", defectVariant: "origin_secret"})
			return h.steps
		}},
		{"05_unsupported_protocol_gemini_fail_closed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "unsupported_proto"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "unsupported_proto", useHandler: true})
			return h.steps
		}},
		{"06_framing_reject_encoding_ct_oversized_malformed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "content_encoding"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "dup_content_type"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "non_json_ct"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "oversized"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "framing_reject", defectVariant: "malformed_json"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "framing_reject", defectVariant: "nil_body", useHandler: true})
			return h.steps
		}},
		{"07_early_vs_late_post_drain_trailers_and_vault_effects", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Early trailer (L383) with mutable_med MUST fail before decode/policy and leave Vault empty.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "early_trailer", secret: "mutable_med"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "early_trailer", defectVariant: "inbound_h2_early", secret: "mutable_med"})
			// Late trailer (L763) misses shallow copy at L383, mints email_1 in Vault, then rejects 403 with 0 upstream.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", defect: "late_trailer", secret: "mutable_med"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", defect: "late_trailer", defectVariant: "inbound_h2_late", secret: "none"})
			return h.steps
		}},
		{"08_clean_inference_json_all_protocols", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, upstreamMode: "json"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, upstreamMode: "json"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", protocol: ProtocolAnthropicMessages, upstreamMode: "json", useHandler: true})
			return h.steps
		}},
		{"09_medium_secret_pseudonymize_and_self_rehydrate", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", protocol: ProtocolOpenAIChat, upstreamMode: "json", echoKey: "email_1"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", protocol: ProtocolAnthropicMessages, upstreamMode: "json", echoKey: "email_1", useHandler: true})
			return h.steps
		}},
		{"10_high_risk_secret_blocked_strict_default_abort_and_fallback", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", spoofHeaders: true})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", decisionChoice: DecisionAbort})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_high", decisionChoice: DecisionFallbackLocal, useHandler: true})
			return h.steps
		}},
		{"11_high_risk_owner_override_masks_and_rehydrates", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:        "s1",
				kind:           "inference",
				secret:         "mutable_high",
				protocol:       ProtocolOpenAIResponses,
				decisionChoice: DecisionPseudonymizeAndSend,
				upstreamMode:   "json",
				echoKey:        "secret_1",
			})
			return h.steps
		}},
		{"12_org_disallow_cloud_override_blocks_high_risk", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, true)
			h.runRequest(airlockReqPlan{
				session:        "s1",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
			})
			h.runRequest(airlockReqPlan{
				session:        "s2",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
				useHandler:     true,
			})
			return h.steps
		}},
		{"13_unrewritable_base64_email_blocked_fail_closed", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "unrewritable"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "unrewritable", decisionChoice: DecisionPseudonymizeAndSend, useHandler: true})
			return h.steps
		}},
		{"14_strict_reject_opaque_multimodal_variants", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "binary_pdf"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image_gen_result"})
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", opaque: "opaque_payload", opaqueVariant: "nested_depth"})
			return h.steps
		}},
		{"15_medium_secret_plus_opaque_payload_rejects_after_mask", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Verifies exact real-code ordering (airlock_proxy.go:502-513): pseudonymize mints email_1, then Strict opaque check rejects 403.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", opaque: "opaque_payload", opaqueVariant: "image"})
			return h.steps
		}},
		{"16_cross_session_vault_key_ownership_and_spoofed_headers", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// s1 mints email_1; s2 mints only secret_1.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json"})
			h.runRequest(airlockReqPlan{
				session:        "s2",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
				upstreamMode:   "json",
			})
			// s2 (holding only secret_1) receives {{EMAIL_1}} with spoofed session header -> MUST stay opaque (never reads s1's email_1)!
			h.runRequest(airlockReqPlan{
				session:      "s2",
				kind:         "inference",
				spoofHeaders: true,
				upstreamMode: "json",
				echoKey:      "email_1",
			})
			// Now s2 mints its OWN {{EMAIL_1}} -> resolves strictly to s2's own email, never s1's!
			h.runRequest(airlockReqPlan{
				session:      "s2",
				kind:         "inference",
				secret:       "mutable_med",
				spoofHeaders: true,
				upstreamMode: "json",
				echoKey:      "email_1",
			})
			return h.steps
		}},
		{"17_forged_unknown_placeholder_stays_opaque", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json", echoKey: "unknown"})
			return h.steps
		}},
		{"18_inflight_vault_purge_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				upstreamMode: "json",
				echoKey:      "email_1",
				inFlightHook: func(h *airlockTraceHarness) { h.vaultPurge("s1", nil) },
			})
			return h.steps
		}},
		{"19_inflight_vault_expire_blocks_rehydration_then_sweep", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				upstreamMode: "json",
				echoKey:      "email_1",
				inFlightHook: func(h *airlockTraceHarness) { h.vaultExpire("s1", "secret") },
			})
			h.vaultSweep()
			return h.steps
		}},
		{"20_opaque_token_kind_isolation_and_cross_session_reject", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Turn 1: s1 captures k1 (redacted_thinking).
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, upstreamMode: "json", captureKind: "k1"})
			// Turn 2: s1 tries to echo k1's string inside a k2 signature field -> digest mismatch -> 403 rejected!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_self_k2", opaqueVariant: "cross_kind_k1_as_sig"})
			// Turn 3: s1 echoes k1 in redacted_thinking -> 200 OK AND captures k2 (signature) into the same session!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_self_k1", upstreamMode: "json", captureKind: "k2"})
			// Turn 4: s1 echoes k2 -> 200 OK!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_self_k2", upstreamMode: "json"})
			// Turn 5: s2 tries to echo s1's k1 with spoofed session header -> 403 rejected!
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", protocol: ProtocolAnthropicMessages, opaque: "tok_other", spoofHeaders: true})
			return h.steps
		}},
		{"21_two_lock_vault_purge_and_pre_send_interleaving", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Populate BOTH secret (email_1) and opaque token (k1) in s1.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", protocol: ProtocolOpenAIResponses, upstreamMode: "json", captureKind: "k1"})
			// Real two-lock purge observes VaultPurgeSecret then VaultPurgeOpaque.
			h.vaultPurge("s1", nil)
			// Echoing purged k1 is now rejected 403.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, opaque: "tok_self_k1"})
			// Re-capture k1, then validate k1 and purge opaque token right in the ready_to_send lock-release window before DispatchUpstream!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIResponses, upstreamMode: "json", captureKind: "k1"})
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolOpenAIResponses,
				opaque:       "tok_self_k1",
				upstreamMode: "json",
				preSendHook:  func(h *airlockTraceHarness) { h.vaultPurge("s1", nil) },
			})
			return h.steps
		}},
		{"22_opaque_token_expired_then_echo_rejected_lazy_evict", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, upstreamMode: "json", captureKind: "k1"})
			h.vaultExpire("s1", "opaque")
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", protocol: ProtocolOpenAIChat, opaque: "tok_self_k1"})
			return h.steps
		}},
		{"23_opaque_token_and_secret_both_expire_together", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json", captureKind: "k1"})
			h.vaultExpire("s1", "both")
			h.vaultSweep()
			return h.steps
		}},
		{"24_non2xx_500_never_captures_token_and_rehydrates_live_self", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// 500 with empty vault: zero rehydration, zero opaque token capture.
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "non2xx"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "tok_self_k1"})
			// Mint email_1 in s1, then receive 500 JSON echoing {{EMAIL_1}} + opaque token:
			// verifies real Airlock rehydrates s1's own live email_1 on non-2xx while NEVER capturing the opaque token!
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "non2xx", echoKey: "email_1"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "tok_self_k1"})
			return h.steps
		}},
		{"25_upstream_json_oversized_streams_raw_no_capture_no_rehydrate", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json_oversized"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "tok_self_k1"})
			return h.steps
		}},
		{"26_sse_chunk_split_placeholder_rehydrates_cleanly", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}, {kind: sseOpCompleteEmail}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"27_sse_chunk_split_forged_placeholder_stays_opaque", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}, {kind: sseOpCompleteForged}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"28_sse_midstream_vault_purge_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpPartial},
					{kind: sseOpPurgeSecret},
					{kind: sseOpCompleteEmail},
				},
				sseCleanEOF: true,
			})
			return h.steps
		}},
		{"29_sse_midstream_vault_expire_blocks_rehydration", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpPartial},
					{kind: sseOpExpireSecret},
					{kind: sseOpCompleteEmail},
				},
				sseCleanEOF: true,
			})
			return h.steps
		}},
		{"30_sse_truncated_partial_flushes_verbatim_on_eof", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolOpenAIChat,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpPartial}},
				sseCleanEOF:  true,
			})
			return h.steps
		}},
		{"31_sse_anthropic_opaque_signature_commit_then_echo", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpOpaqueBuffer}, {kind: sseOpOpaqueStop}},
				sseCleanEOF:  true,
			})
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				opaque:       "tok_self_k2",
				upstreamMode: "json",
			})
			return h.steps
		}},
		{"32_sse_anthropic_tainted_block_never_commits", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps: []sseScriptOp{
					{kind: sseOpOpaqueBuffer},
					{kind: sseOpOpaqueTaint},
					{kind: sseOpOpaqueStop},
				},
				sseCleanEOF: true,
			})
			h.runRequest(airlockReqPlan{
				session:  "s1",
				kind:     "inference",
				protocol: ProtocolAnthropicMessages,
				opaque:   "tok_self_k2",
			})
			return h.steps
		}},
		{"33_sse_aborted_uncommitted_opaque_block_discarded", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpOpaqueBuffer}},
				sseCleanEOF:  false,
			})
			h.runRequest(airlockReqPlan{
				session:  "s1",
				kind:     "inference",
				protocol: ProtocolAnthropicMessages,
				opaque:   "tok_self_k2",
			})
			return h.steps
		}},
		{"34_org_locked_downgrade_attempt_rejected", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, true)
			h.policyDowngradeAttempt()
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", opaque: "opaque_payload", opaqueVariant: "image"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_high", decisionChoice: DecisionPseudonymizeAndSend})
			return h.steps
		}},
		{"35_independent_session_expiry_s1_vs_s2", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json"})
			h.advanceClock(10 * time.Minute)
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", upstreamMode: "json"})
			// Advancing 21m puts s1 at 31m (expired) and s2 at 21m (still live).
			h.vaultExpireWithDelta("s1", "secret", 21*time.Minute)
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", upstreamMode: "json", echoKey: "email_1"})
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "json", echoKey: "email_1"})
			return h.steps
		}},
		{"36_json_echo_self_and_distinct_k1_k2_capture_combined", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "json",
				echoKey:      "email_1",
				captureKind:  "k1",
			})
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolAnthropicMessages,
				opaque:       "tok_self_k1",
				upstreamMode: "json",
				echoKey:      "unknown",
				captureKind:  "k2",
			})
			return h.steps
		}},
		{"37_handler_path_high_override_and_sse_combined", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// Turn 1: AirlockHandler high-risk owner override + JSON self rehydration.
			h.runRequest(airlockReqPlan{
				session:        "s2",
				kind:           "inference",
				secret:         "mutable_high",
				decisionChoice: DecisionPseudonymizeAndSend,
				upstreamMode:   "json",
				echoKey:        "secret_1",
				useHandler:     true,
			})
			// Turn 2: AirlockHandler SSE streaming with partial placeholder rehydration + Anthropic signature commit.
			h.runRequest(airlockReqPlan{
				session:      "s2",
				kind:         "inference",
				secret:       "mutable_med",
				protocol:     ProtocolAnthropicMessages,
				upstreamMode: "sse",
				useHandler:   true,
				sseOps: []sseScriptOp{
					{kind: sseOpOpaqueBuffer},
					{kind: sseOpPartial},
					{kind: sseOpCompleteEmail},
					{kind: sseOpOpaqueStop},
				},
				sseCleanEOF: true,
			})
			h.vaultPurge("s2", nil)
			// Turn 3: Post-purge AirlockHandler echo stays opaque.
			h.runRequest(airlockReqPlan{
				session:      "s2",
				kind:         "inference",
				upstreamMode: "json",
				echoKey:      "secret_1",
				useHandler:   true,
			})
			return h.steps
		}},
		{"38_get_or_create_sweeps_other_expired_secret", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", secret: "mutable_med", upstreamMode: "json"})
			h.vaultExpire("s1", "secret")
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", secret: "mutable_med", upstreamMode: "json"})
			return h.steps
		}},
		{"39_record_opaque_sweeps_other_expired_token", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			h.runRequest(airlockReqPlan{session: "s1", kind: "inference", upstreamMode: "json", captureKind: "k1"})
			h.vaultExpire("s1", "opaque")
			h.runRequest(airlockReqPlan{session: "s2", kind: "inference", upstreamMode: "json", captureKind: "k1"})
			return h.steps
		}},
		{"40_sse_openai_direct_capture_and_clean_vs_aborted_eof_flush", func(t *testing.T) []airlockTraceStep {
			h := newAirlockTraceHarness(t, false)
			// OpenAI Responses SSE direct capture (SseOpaqueDirectCapture) -> echo tok_self_k1 passes!
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolOpenAIResponses,
				upstreamMode: "sse",
				sseOps:       []sseScriptOp{{kind: sseOpOpaqueDirect}},
				sseCleanEOF:  true,
			})
			h.runRequest(airlockReqPlan{
				session:      "s1",
				kind:         "inference",
				protocol:     ProtocolOpenAIResponses,
				opaque:       "tok_self_k1",
				upstreamMode: "json",
			})
			// OpenAI Chat SSE trailing unterminated event flushed on clean EOF -> captures k1 in s2!
			h.runRequest(airlockReqPlan{
				session:           "s2",
				kind:              "inference",
				protocol:          ProtocolOpenAIChat,
				upstreamMode:      "sse",
				sseOps:            []sseScriptOp{{kind: sseOpTrailingOpenAI}},
				sseCleanEOF:       true,
				sseFlushDirectTok: true,
			})
			h.runRequest(airlockReqPlan{
				session:      "s2",
				kind:         "inference",
				protocol:     ProtocolOpenAIChat,
				opaque:       "tok_self_k1",
				upstreamMode: "json",
			})
			// Same trailing unterminated event on ABORTED EOF after purge -> MUST NOT capture k1!
			h.vaultPurge("s2", nil)
			h.runRequest(airlockReqPlan{
				session:           "s2",
				kind:              "inference",
				protocol:          ProtocolOpenAIChat,
				upstreamMode:      "sse",
				sseOps:            []sseScriptOp{{kind: sseOpTrailingOpenAI}},
				sseCleanEOF:       false,
				sseFlushDirectTok: false,
			})
			h.record("Quiescent")
			return h.steps
		}},
	}

	for _, tc := range curated {
		t.Run(tc.name, func(t *testing.T) {
			steps := tc.fn(t)
			h := &airlockTraceHarness{t: t, steps: steps}
			h.writeJSONL(outDir, tc.name)
		})
	}

	// Deterministic seeded randomized multi-request traces exercising interleaved
	// sessions, defects (including early/late trailers), secrets, opaque tokens,
	// two-lock vault purges, TTL expiries, non-2xx responses, and SSE streams.
	for seedIdx := range 10 {
		name := fmt.Sprintf("41_rand_%02d", seedIdx+1)
		t.Run(name, func(t *testing.T) {
			rng := rand.New(rand.NewPCG(uint64(20261230+seedIdx), uint64(seedIdx*97+13)))
			h := newAirlockTraceHarness(t, seedIdx%2 == 1)
			if rng.IntN(2) == 0 {
				h.policyDowngradeAttempt()
			}
			nReqs := 3 + rng.IntN(4) // 3..6 requests within MaxRequests=6
			for range nReqs {
				snap := h.captureSnapshot()
				s := "s1"
				if rng.IntN(2) == 1 {
					s = "s2"
				}
				if rng.IntN(5) == 0 && (snap.vaultState[s] != "empty" || snap.opaqueTokState[s] != "none") {
					h.vaultPurge(s, nil)
					continue
				}
				if rng.IntN(6) == 0 && snap.vaultState[s] == "live" && snap.opaqueTokState[s] == "none" &&
					snap.vaultState[otherSessionID(s)] != "live" && snap.opaqueTokState[otherSessionID(s)] != "live" {
					h.vaultExpire(s, "secret")
					continue
				}
				switch rng.IntN(12) {
				case 0:
					h.runRequest(airlockReqPlan{session: s, kind: "readonly"})
				case 1:
					h.runRequest(airlockReqPlan{session: s, kind: "unsupported_proto"})
				case 2:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "boundary_transport", defectVariant: "upgrade"})
				case 3:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "early_trailer", secret: "mutable_med"})
				case 4:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "late_trailer", secret: "mutable_med"})
				case 5:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", defect: "framing_reject", defectVariant: "dup_content_type"})
				case 6:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "unrewritable"})
				case 7:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "mutable_high", decisionChoice: DecisionPseudonymizeAndSend, upstreamMode: "json", echoKey: "secret_1"})
				case 8:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", opaque: "opaque_payload", opaqueVariant: "binary_pdf"})
				case 9:
					capKind := "none"
					if rng.IntN(2) == 0 {
						capKind = "k1"
					}
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "mutable_med", upstreamMode: "json", echoKey: "email_1", captureKind: capKind})
				case 10:
					h.runRequest(airlockReqPlan{session: s, kind: "inference", secret: "mutable_med", upstreamMode: "non2xx", echoKey: "email_1"})
				default:
					h.runRequest(airlockReqPlan{
						session:      s,
						kind:         "inference",
						secret:       "mutable_med",
						protocol:     ProtocolAnthropicMessages,
						upstreamMode: "sse",
						sseOps:       []sseScriptOp{{kind: sseOpPartial}, {kind: sseOpCompleteEmail}},
						sseCleanEOF:  true,
					})
				}
			}
			h.record("Quiescent")
			h.writeJSONL(outDir, name)
		})
	}
}

func TestOpaqueTokenStorePerSessionLRUCap(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)
	store := newOpaqueTokenStore(time.Hour, 4, func() time.Time { return now })
	if store.maxPerSess != defaultMaxOpaqueTokensPerSession {
		t.Fatalf("maxPerSess = %d, want %d", store.maxPerSess, defaultMaxOpaqueTokensPerSession)
	}
	for i := range defaultMaxOpaqueTokensPerSession + 2 {
		store.record("sess-1", opaqueTokenRedactedThinking, fmt.Sprintf("tok-%04d", i))
	}
	if store.has("sess-1", opaqueTokenRedactedThinking, "tok-0000") ||
		store.has("sess-1", opaqueTokenRedactedThinking, "tok-0001") {
		t.Fatalf("expected oldest 2 opaque tokens evicted once cap %d exceeded", defaultMaxOpaqueTokensPerSession)
	}
	if !store.has("sess-1", opaqueTokenRedactedThinking, fmt.Sprintf("tok-%04d", defaultMaxOpaqueTokensPerSession+1)) {
		t.Fatalf("expected newest opaque token retained")
	}
}
